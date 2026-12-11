//! `ghorc install`, `ghorc uninstall`, `ghorc doctor` and `ghorcd.exe doctor --alarm` (plan 1.5).
//!
//! Two tasks of the scheduler for the current user, registered with `schtasks /create /xml` (no
//! administrator): `<prefix>-daemon` starts `ghorcd.exe` at logon and again after a failure, and
//! `<prefix>-check` runs `ghorcd.exe doctor --alarm` every 5 minutes. Both run the program of the
//! Windows subsystem: a console program started by the scheduler would flash a window. The
//! check calls the alarm command when the service is dead or restarts too often, at most once an
//! hour (the moment of the last call is the file `doctor-alarm.txt` of the state directory).

use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

use crate::daemon::check::{now_ms, rfc3339};
use crate::daemon::server::{ServerOptions, default_alarm_cmd};
use crate::proto::{EffectiveLimits, PROTO};
use crate::run::{self, Hooks, Spec};
use crate::transport;

/// The check is silent for this long after it has called the alarm command.
const ALARM_EVERY_MS: u64 = 60 * 60 * 1000;
/// More daemon starts than this in 24 hours is a crash loop.
const RESTARTS_MAX: u64 = 1;
const CHECK_EVERY: &str = "PT5M";
const USAGE: &str = "usage: ghorc install|uninstall|doctor [--prefix NAME] [--home DIR] [--pipe NAME] [--alarm-cmd JSON_ARRAY]\n  doctor [--alarm]; --prefix names the tasks <NAME>-daemon and <NAME>-check (default ghorc)";

pub fn main(args: &[String]) -> i32 {
    let Some((verb, rest)) = args.split_first() else {
        eprintln!("{USAGE}");
        return 2;
    };
    let (mut prefix, mut alarm) = ("ghorc".to_string(), false);
    let (mut passed, mut it) = (Vec::new(), rest.iter());
    while let Some(a) = it.next() {
        match a.as_str() {
            "--alarm" if verb == "doctor" => alarm = true,
            "--prefix" => prefix = it.next().cloned().unwrap_or_default(),
            _ => passed.push(a.clone()),
        }
    }
    let options = ServerOptions::parse(&passed);
    let (Ok(o), false) = (options, prefix.is_empty()) else {
        eprintln!("ghorc {verb}: bad options\n{USAGE}");
        return 2;
    };
    let result = match verb.as_str() {
        "install" => install(&prefix, &passed),
        "uninstall" => uninstall(&prefix),
        "doctor" if alarm => check_alarm(&o, &prefix),
        "doctor" => doctor(&o, &prefix),
        _ => Err(USAGE.to_string()),
    };
    match result {
        Ok(()) => 0,
        Err(m) => {
            eprintln!("ghorc {verb}: {m}");
            1
        }
    }
}

fn tasks(prefix: &str) -> [String; 2] {
    [format!("{prefix}-daemon"), format!("{prefix}-check")]
}

fn schtasks(args: &[&str]) -> Result<String, String> {
    let out = Command::new("schtasks")
        .args(args)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("schtasks cannot be started: {e}"))?;
    let text = String::from_utf8_lossy(&[&out.stdout[..], &out.stderr[..]].concat()).to_string();
    match out.status.success() {
        true => Ok(text),
        false => Err(format!(
            "schtasks {}: {}",
            args.first().unwrap_or(&""),
            text.lines().next().unwrap_or("")
        )),
    }
}

fn exists(task: &str) -> bool {
    schtasks(&["/query", "/tn", task]).is_ok()
}

/// One argument as the command line of Windows reads it back.
fn quote_arg(s: &str) -> String {
    if !s.is_empty() && !s.contains([' ', '\t', '"']) {
        return s.to_string();
    }
    let (mut out, mut slashes) = (String::from("\""), 0);
    for c in s.chars() {
        match c {
            '\\' => slashes += 1,
            '"' => out += &"\\".repeat(slashes + 1),
            _ => slashes = 0,
        }
        if c == '"' {
            slashes = 0;
        }
        out.push(c);
    }
    out + &"\\".repeat(slashes) + "\""
}

fn xml(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// The definition of one task: `trigger` is the XML of its triggers, `restart` adds the restart
/// after a failure (one instance at a time, no time limit, no stop on the battery in both).
fn task_xml(user: &str, trigger: &str, restart: bool, exe: &Path, args: &[String]) -> String {
    let restart = match restart {
        true => "<RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>",
        false => "",
    };
    let args = args.iter().map(|a| quote_arg(a)).collect::<Vec<_>>();
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-16\"?>\n<Task version=\"1.2\" xmlns=\"http://schemas.microsoft.com/windows/2004/02/mit/task\">\
<Triggers>{trigger}</Triggers>\
<Principals><Principal id=\"Author\"><UserId>{u}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>\
<Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>\
<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><AllowStartOnDemand>true</AllowStartOnDemand><StartWhenAvailable>true</StartWhenAvailable>\
<Enabled>true</Enabled><ExecutionTimeLimit>PT0S</ExecutionTimeLimit>{restart}</Settings>\
<Actions Context=\"Author\"><Exec><Command>{c}</Command><Arguments>{a}</Arguments></Exec></Actions></Task>",
        u = xml(user),
        c = xml(&exe.to_string_lossy()),
        a = xml(&args.join(" "))
    )
}

fn register(task: &str, text: &str) -> Result<(), String> {
    let file = std::env::temp_dir().join(format!("{task}-{}.xml", std::process::id()));
    let mut bytes = vec![0xff, 0xfe];
    bytes.extend(text.encode_utf16().flat_map(u16::to_le_bytes));
    std::fs::write(&file, bytes).map_err(|e| format!("cannot write the task file: {e}"))?;
    let made = schtasks(&[
        "/create",
        "/tn",
        task,
        "/xml",
        &file.to_string_lossy(),
        "/f",
    ]);
    let _ = std::fs::remove_file(&file);
    made.map(|_| ())
}

/// `--home`, `--pipe` and `--alarm-cmd` of `passed`, with their values, for the check task.
fn check_args(prefix: &str, passed: &[String]) -> Vec<String> {
    let mut out = ["doctor", "--alarm", "--prefix", prefix]
        .map(String::from)
        .to_vec();
    for pair in passed.chunks(2) {
        if matches!(pair[0].as_str(), "--home" | "--pipe" | "--alarm-cmd") {
            out.extend(pair.iter().cloned());
        }
    }
    out
}

/// Registers both tasks; again and again without an error and without a second copy (`/f`).
fn install(prefix: &str, passed: &[String]) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| format!("own path: {e}"))?;
    let exe = exe.with_file_name("ghorcd.exe");
    if !exe.exists() {
        return Err(format!("{} is not beside this program", exe.display()));
    }
    let var = |n: &str| std::env::var(n).unwrap_or_default();
    let user = format!("{}\\{}", var("USERDOMAIN"), var("USERNAME"));
    let logon = format!(
        "<LogonTrigger><Enabled>true</Enabled><UserId>{}</UserId></LogonTrigger>",
        xml(&user)
    );
    // A start in the past, local time: the repetition runs on the grid of 5 minutes from it.
    let every = format!(
        "<TimeTrigger><Repetition><Interval>{CHECK_EVERY}</Interval></Repetition><StartBoundary>2000-01-01T00:00:00</StartBoundary><Enabled>true</Enabled></TimeTrigger>"
    );
    let [daemon, check] = tasks(prefix);
    register(&daemon, &task_xml(&user, &logon, true, &exe, passed))?;
    register(
        &check,
        &task_xml(&user, &every, false, &exe, &check_args(prefix, passed)),
    )?;
    println!("installed {daemon} and {check}");
    Ok(())
}

/// Removes both tasks (one that is not there is not an error); the data stays.
fn uninstall(prefix: &str) -> Result<(), String> {
    for task in tasks(prefix) {
        if exists(&task) {
            schtasks(&["/delete", "/tn", &task, "/f"])?;
        }
    }
    println!("removed {} and {}", tasks(prefix)[0], tasks(prefix)[1]);
    Ok(())
}

/// `hello` and `status` of the service: the number of its starts in 24 hours.
fn probe(pipe: &str) -> Result<u64, String> {
    let ask = |cmd: &str| -> Result<Value, String> {
        let req = json!({"proto": PROTO, "id": "doctor", "cmd": cmd, "args": {}});
        let wait = (Duration::from_secs(2), Duration::from_secs(5));
        let frame = transport::call_with(pipe, req.to_string().as_bytes(), wait.0, wait.1)
            .map_err(|e| e.to_string())?;
        let v: Value = serde_json::from_slice(&frame).map_err(|_| "answer is not JSON")?;
        match v["ok"] == true {
            true => Ok(v["result"].clone()),
            false => Err(format!("{cmd}: {}", v["error"]["code"])),
        }
    };
    ask("hello")?;
    Ok(ask("status")?["daemon"]["restarts_24h"]
        .as_u64()
        .unwrap_or(0))
}

/// The warnings the service wrote at its last start.
fn warnings(home: &Path) -> Vec<String> {
    let log = std::fs::read_to_string(home.join("service.log")).unwrap_or_default();
    let lines: Vec<&str> = log.lines().collect();
    let last = lines
        .iter()
        .rposition(|l| l.contains(" start pid="))
        .unwrap_or(0);
    lines[last..]
        .iter()
        .filter_map(|l| l.split_once(" warning: "))
        .map(|(_, w)| w.to_string())
        .collect()
}

fn doctor(o: &ServerOptions, prefix: &str) -> Result<(), String> {
    let mut bad: Vec<String> = Vec::new();
    let mut line = |ok: bool, text: String| {
        println!("{} {text}", if ok { "ok  " } else { "FAIL" });
        if !ok {
            bad.push(text);
        }
    };
    match probe(&o.pipe) {
        Ok(n) => line(
            n <= RESTARTS_MAX,
            format!("the service answers; {n} start(s) in 24 hours"),
        ),
        Err(e) => line(false, format!("the service does not answer: {e}")),
    }
    for task in tasks(prefix) {
        line(exists(&task), format!("task {task}"));
    }
    let profile = std::env::var_os("USERPROFILE")
        .map(PathBuf::from)
        .unwrap_or_default();
    for file in ["telegram-token.txt", "telegram-chat-id.txt"] {
        line(
            profile.join(".ghorc").join(file).is_file(),
            format!("{file} is there"),
        );
    }
    for w in warnings(&o.home) {
        line(false, format!("service warning: {w}"));
    }
    bad.first().map_or(Ok(()), |first| Err(first.clone()))
}

/// The alarm command with the alert on stdin, in the way the service calls it (no window, its own
/// Job, 60 s); its exit code, or an error.
fn call_alarm(o: &ServerOptions, kind: &str, why: &str) -> Result<(), String> {
    let dir = o.home.join("alarm");
    std::fs::create_dir_all(&dir).map_err(|e| format!("alarm directory: {e}"))?;
    let files = ["in", "out", "err"].map(|e| dir.join(format!("doctor.{e}")));
    let alert = json!({"kind": kind, "project": "", "message": why,
                       "since": rfc3339(now_ms()), "count": 1});
    std::fs::write(&files[0], alert.to_string()).map_err(|e| format!("alarm input: {e}"))?;
    let daemon: Vec<(String, String)> = std::env::vars().collect();
    let spec = Spec {
        cmd: o.alarm_cmd.clone().unwrap_or_else(default_alarm_cmd),
        cwd: dir,
        stdin: Some(files[0].clone()),
        env: run::build_env(None, "ghorc", "doctor", &daemon),
        limits: EffectiveLimits {
            memory_mib: 256,
            cpu_max_percent: 20,
            processes_warn: 16,
            processes_max: 32,
            log_max_bytes: 16 * 1024,
        },
        timeout_s: crate::daemon::alarm::COMMAND_S,
        stdout_log: files[1].clone(),
        stderr_log: files[2].clone(),
    };
    let ended = run::start(&spec, Hooks::default()).map_err(|e| e.message)?;
    let end = Instant::now() + Duration::from_secs(crate::daemon::alarm::COMMAND_S + 10);
    let done = loop {
        let s = ended.snapshot();
        if s.finished || Instant::now() > end {
            break s;
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    let code = done.exit_code;
    files.iter().for_each(|f| drop(std::fs::remove_file(f)));
    match code {
        Some(0) => Ok(()),
        c => Err(format!("the alarm command ended with {c:?}")),
    }
}

/// Whether the service ended by a `drain` (a decision, not a failure): its last log line says so.
fn drained(home: &Path) -> bool {
    let log = std::fs::read_to_string(home.join("service.log")).unwrap_or_default();
    log.lines()
        .last()
        .is_some_and(|l| l.ends_with(" stop Drained"))
}

/// From the task of the check: nothing while the service is alive and calm; else the alarm
/// command, once an hour at most. The scheduler restarts a task only when it cannot start it, not
/// when it ends with a failure (checked on this machine), so a dead service that did not end by
/// a `drain` is started again from here by running its task.
fn check_alarm(o: &ServerOptions, prefix: &str) -> Result<(), String> {
    let (kind, why) = match probe(&o.pipe) {
        Err(e) => (
            "daemon_down",
            format!("the ghorc service does not answer: {e}"),
        ),
        Ok(n) if n > RESTARTS_MAX => (
            "daemon_restarts",
            format!("the ghorc service started {n} times in 24 hours"),
        ),
        Ok(_) => return Ok(()),
    };
    if kind == "daemon_down" && !drained(&o.home) {
        let _ = schtasks(&["/run", "/tn", &tasks(prefix)[0]]);
    }
    let created = !o.home.exists();
    std::fs::create_dir_all(&o.home).map_err(|e| format!("state directory: {e}"))?;
    if created {
        crate::daemon::acl::secure_dir(&o.home, true)?;
    }
    let stamp = o.home.join("doctor-alarm.txt");
    let last = std::fs::read_to_string(&stamp)
        .ok()
        .and_then(|t| t.trim().parse::<u64>().ok());
    let now = now_ms();
    if last.is_some_and(|at| now < at.saturating_add(ALARM_EVERY_MS)) {
        return Ok(());
    }
    // The moment is written first: a command that hangs or fails is not called again at once.
    std::fs::write(&stamp, now.to_string()).map_err(|e| format!("{}: {e}", stamp.display()))?;
    call_alarm(o, kind, &why)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn arguments_are_quoted_for_the_command_line() {
        assert_eq!(quote_arg("plain"), "plain");
        assert_eq!(quote_arg("a b"), "\"a b\"");
        assert_eq!(quote_arg(r#"["x","y"]"#), r#""[\"x\",\"y\"]""#);
        assert_eq!(quote_arg("C:\\dir with\\"), "\"C:\\dir with\\\\\"");
    }

    #[test]
    fn the_check_task_gets_only_what_it_uses() {
        let passed: Vec<String> = ["--home", "H", "--slots", "2", "--pipe", "P"]
            .map(String::from)
            .to_vec();
        assert_eq!(
            check_args("x", &passed),
            [
                "doctor", "--alarm", "--prefix", "x", "--home", "H", "--pipe", "P"
            ]
        );
    }
}
