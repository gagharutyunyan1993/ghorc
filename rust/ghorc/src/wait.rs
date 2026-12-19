//! `ghorc submit --wait` (protocol, section 7): the attempt is submitted as without the flag,
//! then asked for until it ends; the exit code tells how. A heavy check of a project goes
//! through the queue of the service as one command. A client that is stopped leaves its attempt
//! running; the same command again waits for the same one (the key is the same).

use std::io::{Read, Write};
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::proto::{Outcome, exit};

/// Exit codes of an attempt that did not end by itself; a failed one keeps its own.
pub mod code {
    /// The service stopped while it ran.
    pub const INTERRUPTED: i32 = 120;
    /// A hard limit of memory or processes.
    pub const KILLED: i32 = 121;
    /// Not started within `start_within_s`.
    pub const EXPIRED: i32 = 122;
    pub const CANCELLED: i32 = 123;
    pub const TIMED_OUT: i32 = 124;
    /// The process could not be created.
    pub const START_FAILED: i32 = 125;
}

/// The service is asked this often at first, then half as often each time, up to `PAUSE_MAX`.
const PAUSE_MIN: Duration = Duration::from_millis(200);
const PAUSE_MAX: Duration = Duration::from_secs(2);
/// A service that does not answer is waited for this long (an update restarts it).
#[cfg(not(test))]
const LOST_AFTER: Duration = Duration::from_secs(120);
#[cfg(test)]
const LOST_AFTER: Duration = Duration::from_secs(1);

/// The codes of `submit --wait` itself: `exit::LATER` and those of [`code`].
const OWN_CODES: [i32; 7] = [
    exit::LATER,
    code::INTERRUPTED,
    code::KILLED,
    code::EXPIRED,
    code::CANCELLED,
    code::TIMED_OUT,
    code::START_FAILED,
];

pub fn exit_of(outcome: &Outcome) -> i32 {
    match outcome {
        Outcome::Succeeded => exit::OK,
        // Windows codes are 32 bits. A shell that keeps 8 of them must not see a 0, and a code
        // of the program must not read as one of this command's own: both are judged on the
        // low byte.
        Outcome::Failed { exit_code } => match *exit_code as i32 {
            n if n & 0xff == 0 || OWN_CODES.contains(&(n & 0xff)) => exit::FAILED,
            n => n,
        },
        Outcome::StartFailed { .. } => code::START_FAILED,
        Outcome::Expired { .. } => code::EXPIRED,
        Outcome::TimedOut { .. } => code::TIMED_OUT,
        Outcome::Cancelled { .. } => code::CANCELLED,
        Outcome::Killed { .. } => code::KILLED,
        Outcome::Interrupted { .. } => code::INTERRUPTED,
    }
}

/// `submit` with `--wait`.
pub fn asked(argv: &[String]) -> bool {
    argv.first().is_some_and(|a| a == "submit") && argv.iter().any(|a| a == "--wait")
}

/// How one command is asked: the service through the CLI; a test stands in for it.
type Ask<'a> = dyn FnMut(&[String], &mut dyn Read, &mut dyn Write) -> (i32, String, Value) + 'a;

/// One command with `--json`: its exit code and its answer.
fn ask(argv: &[String], stdin: &mut dyn Read, stderr: &mut dyn Write) -> (i32, String, Value) {
    let mut out = Vec::new();
    let code = crate::cli::run(argv, stdin, &mut out, stderr);
    let text = String::from_utf8_lossy(&out).trim_end().to_string();
    let answer = serde_json::from_str(&text).unwrap_or(Value::Null);
    (code, text, answer)
}

/// The refusal of a command, as the command without `--wait` prints it.
fn refused(json: bool, text: &str, answer: &Value, stdout: &mut dyn Write, stderr: &mut dyn Write) {
    if json {
        if !text.is_empty() {
            let _ = writeln!(stdout, "{text}");
        }
    } else if let Some(error) = answer.get("error") {
        let word = |name| error[name].as_str().unwrap_or("?");
        let _ = writeln!(stderr, "error {}: {}", word("code"), word("message"));
    }
}

pub fn run(
    argv: &[String],
    stdin: &mut dyn Read,
    stdout: &mut dyn Write,
    stderr: &mut dyn Write,
) -> i32 {
    follow(&mut ask, argv, stdin, stdout, stderr)
}

fn follow(
    ask: &mut Ask,
    argv: &[String],
    stdin: &mut dyn Read,
    stdout: &mut dyn Write,
    stderr: &mut dyn Write,
) -> i32 {
    let json = argv.iter().any(|a| a == "--json");
    let mut submit: Vec<String> = (argv.iter())
        .filter(|a| *a != "--wait" && *a != "--json")
        .cloned()
        .collect();
    submit.push("--json".into());
    let (code, mut text, mut answer) = ask(&submit, stdin, stderr);
    if code != exit::OK {
        refused(json, &text, &answer, stdout, stderr);
        return code;
    }
    let run = &answer["result"]["run"];
    let word = |name: &str| run[name].as_str().unwrap_or_default().to_string();
    let (project, run_id) = (word("project"), word("run_id"));
    if answer["result"]["created"] == false {
        let _ = writeln!(
            stderr,
            "ghorc: {project}/{run_id} exists already: it is waited for, not run again"
        );
    }
    let get = ["get", "--project", &project, "--run-id", &run_id, "--json"].map(String::from);
    let (mut pause, mut heard) = (PAUSE_MIN, Instant::now());
    let mut run = answer["result"]["run"].take();
    while run["state"] != "finished" {
        std::thread::sleep(pause);
        pause = (pause * 2).min(PAUSE_MAX);
        // What a lost call says is told once, at the end.
        let (code, t, mut a) = ask(&get, &mut std::io::empty(), &mut std::io::sink());
        if code == exit::OK {
            heard = Instant::now();
            run = a["result"]["run"].take();
            text = t;
        } else if code != exit::LATER || heard.elapsed() >= LOST_AFTER {
            refused(json, &t, &a, stdout, stderr);
            let _ = writeln!(
                stderr,
                "ghorc: lost sight of {project}/{run_id}, it may still run: ghorc get --project {project} --run-id {run_id}"
            );
            return code;
        }
    }
    let Ok(outcome) = serde_json::from_value::<Outcome>(run["outcome"].clone()) else {
        let _ = writeln!(stderr, "ghorc: {project}/{run_id} finished with no outcome");
        return code::INTERRUPTED;
    };
    if json {
        let _ = writeln!(stdout, "{text}");
    } else {
        let _ = writeln!(stdout, "run {project}/{run_id} outcome {}", run["outcome"]);
    }
    exit_of(&outcome)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::proto::{InterruptReason, KillLimit, StartFailure};

    /// The attempt is accepted and then the service answers no more.
    #[test]
    fn a_service_that_stays_down_is_given_up_with_75() {
        let mut asked = 0;
        let mut service = |argv: &[String], _: &mut dyn Read, _: &mut dyn Write| {
            asked += 1;
            if argv[0] == "submit" {
                let run = serde_json::json!({"project": "p", "run_id": "r", "state": "running"});
                let answer = serde_json::json!({"result": {"created": true, "run": run}});
                (exit::OK, answer.to_string(), answer)
            } else {
                (exit::LATER, String::new(), Value::Null)
            }
        };
        let argv = ["submit", "--args", "x", "--wait"].map(String::from);
        let (mut out, mut said) = (Vec::new(), Vec::new());
        let from = Instant::now();
        let got = follow(
            &mut service,
            &argv,
            &mut std::io::empty(),
            &mut out,
            &mut said,
        );
        let said = String::from_utf8_lossy(&said);
        assert_eq!(got, exit::LATER, "{said}");
        assert!(from.elapsed() >= LOST_AFTER);
        assert!(asked > 2, "it asked again before it gave up: {asked}");
        assert!(out.is_empty());
        assert!(said.contains("lost sight of p/r"), "{said}");
    }

    #[test]
    fn every_outcome_has_its_code() {
        let failed = |exit_code| exit_of(&Outcome::Failed { exit_code });
        assert_eq!(failed(3), 3);
        assert_eq!(failed(0xC000_0005), 0xC000_0005_u32 as i32);
        assert_eq!(failed(256), 1);
        // 380 is 124 (`timed_out`) to a shell that keeps the low byte.
        assert_eq!(failed(380), 1);
        for own in [75, 120, 121, 122, 123, 124, 125] {
            assert_eq!(failed(own), 1, "{own}");
        }
        assert_eq!((failed(74), failed(119), failed(126)), (74, 119, 126));
        assert_eq!(exit_of(&Outcome::Succeeded), 0);
        let start = Outcome::StartFailed {
            code: StartFailure::ProgramNotFound,
            message: String::new(),
        };
        let killed = Outcome::Killed {
            limit: KillLimit::Memory,
            ceiling: 1,
        };
        let interrupted = Outcome::Interrupted {
            reason: InterruptReason::DaemonStopped,
        };
        let got = [
            start,
            Outcome::TimedOut { timeout_s: 1 },
            Outcome::Cancelled { reason: None },
            Outcome::Expired { start_within_s: 1 },
            killed,
            interrupted,
        ]
        .map(|o| exit_of(&o));
        assert_eq!(got, [125, 124, 123, 122, 121, 120]);
    }
}
