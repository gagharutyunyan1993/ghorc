//! herdr as the service uses it (protocol 4.13): the program, what its errors mean, the breaker
//! that opens after failures of the link and the check of its version.

use std::io::Read;
use std::os::windows::process::CommandExt;
use std::process::{Command, Stdio};
use std::sync::{Mutex, mpsc};
use std::time::{Duration, Instant};

use serde_json::Value;
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

use super::core::{Core, Executor};
use super::holds::{UNKNOWN, VersionAsk};
use super::store::Store;

/// One call of herdr.
const CALL: Duration = Duration::from_secs(5);
/// What a call that was not made says, while the service holds off.
const PAUSED: &str = "herdr paused";
const NO_START: &str = "cannot start herdr";
const NO_ANSWER: &str = "herdr did not answer";
const FAILED: &str = "herdr failed: ";

pub trait Herdr {
    /// One `herdr` command; the standard output.
    fn call(&self, args: &[&str]) -> Result<String, String>;
}

/// The `herdr` of PATH, with no shell and no window.
pub struct Cli;

impl Herdr for Cli {
    fn call(&self, args: &[&str]) -> Result<String, String> {
        let mut herdr = Command::new("herdr");
        herdr.args(args);
        run(herdr, CALL)
    }
}

/// What a failed call says.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Trouble {
    /// herdr answered: there is no such pane or agent.
    Gone,
    /// No answer: herdr did not start or was late, its server is stopped, or the service holds
    /// off. Nothing is taken away for this, and it costs no try.
    Link,
    /// herdr answered with a code the service does not know.
    Code(String),
    /// Anything else.
    Other,
}

pub fn classify(error: &str) -> Trouble {
    if [PAUSED, NO_START, NO_ANSWER]
        .iter()
        .any(|p| error.starts_with(p))
    {
        return Trouble::Link;
    }
    let said = error.strip_prefix(FAILED).unwrap_or_default();
    let answer = said.find('{').and_then(|at| {
        let mut values = serde_json::Deserializer::from_str(&said[at..]).into_iter::<Value>();
        values.next()?.ok()
    });
    match answer.as_ref().and_then(|v| v["error"]["code"].as_str()) {
        Some("pane_not_found" | "agent_not_found") => Trouble::Gone,
        Some("server_not_running") => Trouble::Link,
        Some(code) => Trouble::Code(code.chars().take(64).collect()),
        None => Trouble::Other,
    }
}

/// The calls of the passes, all through one breaker: after `holds::FAILS` failures of the link in
/// a row only a probe goes to herdr, and the call that closes it asks for the version at once, so
/// that no key follows on a herdr that was changed meanwhile. Never call it with the core locked.
pub struct Guarded<'a, S: Store, E: Executor> {
    pub inner: &'a dyn Herdr,
    pub core: &'a Mutex<Core<S, E>>,
    /// Unix milliseconds.
    pub now: &'a dyn Fn() -> u64,
    pub log: &'a dyn Fn(&str),
}

impl<S: Store, E: Executor> Herdr for Guarded<'_, S, E> {
    fn call(&self, args: &[&str]) -> Result<String, String> {
        let lock = || self.core.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(fails) = lock().herdr_paused((self.now)()) {
            return Err(format!("{PAUSED}: {fails} failures in a row"));
        }
        let done = self.inner.call(args);
        let trouble = done.as_ref().err().map(|e| classify(e));
        // An answer of any kind: herdr is there.
        let failed = trouble == Some(Trouble::Link);
        let code = match &trouble {
            Some(Trouble::Code(code)) => Some(code.as_str()),
            _ => None,
        };
        let new = lock().herdr_called((self.now)(), failed, code);
        match new {
            Ok(said) => {
                if said.new_code {
                    let why = done.as_ref().err().map_or("", |e| e.as_str());
                    (self.log)(&format!("herdr: an unknown error code: {why}"));
                }
                if said.closed {
                    check_version(self.core, self.inner, self.log);
                }
            }
            Err(e) => (self.log)(&format!("herdr: {e}")),
        }
        done
    }
}

/// The version in the answer of `herdr --version`: the first word that starts with a digit.
fn version_of(answer: &str) -> Option<String> {
    let mut words = answer.split_whitespace();
    let word = words.find(|w| w.starts_with(|c: char| c.is_ascii_digit()))?;
    Some(word.chars().take(32).collect())
}

/// Asks `herdr` for its version, with the core unlocked; not through `Guarded`: this call says
/// nothing of the server. No answer changes nothing; an error of herdr, or an answer with no
/// version in it, is the version `unknown`.
pub fn check_version<S: Store, E: Executor>(
    core: &Mutex<Core<S, E>>,
    herdr: &dyn Herdr,
    log: &dyn Fn(&str),
) {
    let done = herdr.call(&["--version"]);
    keep_version(core, done, log);
}

/// What `herdr --version` came to, kept in the core.
fn keep_version<S: Store, E: Executor>(
    core: &Mutex<Core<S, E>>,
    done: Result<String, String>,
    log: &dyn Fn(&str),
) {
    let version = match &done {
        Ok(answer) => Some(version_of(answer).unwrap_or_else(|| UNKNOWN.to_string())),
        Err(e) => {
            log(&format!("herdr --version: {e}"));
            (classify(e) != Trouble::Link).then(|| UNKNOWN.to_string())
        }
    };
    let mut core = core.lock().unwrap_or_else(|e| e.into_inner());
    match core.herdr_version(version) {
        Ok(Some(v)) => log(&format!("herdr: version {v}")),
        Ok(None) => {}
        Err(e) => log(&format!("herdr: {e}")),
    }
}

/// `check_version` when it is due (`Core::version_due`). As the probe of an open breaker, the
/// answer also closes it or puts the next probe off.
pub fn version_pass<S: Store, E: Executor>(
    core: &Mutex<Core<S, E>>,
    herdr: &dyn Herdr,
    now: u64,
    log: &dyn Fn(&str),
) {
    let due = core
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .version_due(now);
    match due {
        None => {}
        Some(VersionAsk::Plain) => check_version(core, herdr, log),
        Some(VersionAsk::Probe) => {
            let done = herdr.call(&["--version"]);
            let failed = done.as_ref().err().map(|e| classify(e)) == Some(Trouble::Link);
            let called = core
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .herdr_called(now, failed, None);
            if let Err(e) = called {
                log(&format!("herdr: {e}"));
            }
            keep_version(core, done, log);
        }
    }
}

/// Reads a pipe of a child to its end on a thread: a child that fills the pipe must not wait
/// for its own exit to be read.
fn drain(pipe: Option<impl Read + Send + 'static>) -> mpsc::Receiver<Vec<u8>> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        if let Some(mut pipe) = pipe {
            let _ = pipe.read_to_end(&mut bytes);
        }
        let _ = tx.send(bytes);
    });
    rx
}

/// The standard output of `command`, which is killed after `limit`.
fn run(mut command: Command, limit: Duration) -> Result<String, String> {
    let mut child = command
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("{NO_START}: {e}"))?;
    let (out, err) = (drain(child.stdout.take()), drain(child.stderr.take()));
    let late = || format!("{NO_ANSWER} in {} s", limit.as_secs());
    let end = Instant::now() + limit;
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            break status;
        }
        if Instant::now() >= end {
            let _ = child.kill();
            let _ = child.wait();
            return Err(late());
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    // A grandchild may hold the pipes after the exit: no endless wait for their end.
    let read = |rx: mpsc::Receiver<Vec<u8>>| {
        let left = end.saturating_duration_since(Instant::now());
        rx.recv_timeout(left.max(Duration::from_secs(1)))
            .map_err(|_| late())
    };
    if status.success() {
        return Ok(String::from_utf8_lossy(&read(out)?).into_owned());
    }
    let said = read(err)?;
    Err(format!("{FAILED}{}", String::from_utf8_lossy(&said).trim()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_big_answer_is_read_while_the_call_runs() {
        let file = std::env::temp_dir().join(format!("ghorc-big-{}.txt", std::process::id()));
        std::fs::write(&file, "x".repeat(300_000)).unwrap();
        let mut cmd = Command::new("cmd");
        cmd.args(["/d", "/c", "type"]).arg(&file);
        let out = run(cmd, CALL);
        let _ = std::fs::remove_file(&file);
        assert_eq!(out.map(|o| o.len()), Ok(300_000));
    }
}
