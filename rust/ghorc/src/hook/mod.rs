//! `ghorc hook <Event>` (`docs/v2/hooks-plan.md`): one process per hook event, the event name
//! from the argument, the input JSON on stdin. A deny is `permissionDecision = "deny"` with exit
//! code 0; an allow is empty output with exit code 0. Exactly one output per process: whoever
//! takes the output flag first — the main thread or the 2 s deadline thread — prints it.
//! `ghorc hook <Event> --status-only` sends the `session` report and nothing else: no guard runs,
//! nothing is printed, nothing is denied. In both modes `SessionStart` also puts `ghorc` on the
//! PATH of the session's Bash commands (`env_file`), with or without a config.

pub mod cmd;
pub mod config;
mod confine;
mod confine_cmd;
mod env_file;
pub mod paths;
mod read_guard;
mod rules;
mod secret;
mod session;
pub mod shell;

use std::io::{Read, Write};
use std::panic::AssertUnwindSafe;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::daemon::check::{now_ms, rfc3339};

/// Largest stdin read whole; a bigger one is "cannot decide" (section 4).
pub const MAX_STDIN: u64 = 64 << 20;
/// Own deadline of a decision, from the start of `main`.
pub const DEADLINE: Duration = Duration::from_secs(2);
/// `denials.log` is kept under this size (`hook-io.cjs:23`).
const DENIAL_CAP: u64 = 1 << 20;

/// What one hook call answers.
#[derive(Debug, PartialEq)]
pub enum Decision {
    /// Empty output.
    Allow,
    /// A PreToolUse deny: rule number (0 = cannot decide), 1.1.x script name for the log, reason.
    Deny(u8, &'static str, String),
    /// Plain text lines (SessionStart).
    Text(String),
}

pub(crate) fn cannot_decide(what: &str) -> Decision {
    Decision::Deny(
        0,
        "ghorc-hook",
        format!("ghorc hook: cannot decide: {what}"),
    )
}

/// The single output of a process: the first `emit` writes and flushes under the lock, every
/// later one writes nothing (`decisionPrinted`, `context-guard.cjs:10-13`).
pub struct Output<W: Write> {
    taken: AtomicBool,
    sink: Mutex<W>,
}

impl<W: Write> Output<W> {
    pub fn new(sink: W) -> Self {
        Output {
            taken: AtomicBool::new(false),
            sink: Mutex::new(sink),
        }
    }

    /// True when this call won the flag (and wrote `bytes`). A loser waits on the lock, so it
    /// returns only after the winner's write and flush are done.
    pub fn emit(&self, bytes: &[u8]) -> bool {
        let mut sink = self.sink.lock().unwrap_or_else(|e| e.into_inner());
        if self
            .taken
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return false;
        }
        let _ = sink.write_all(bytes);
        let _ = sink.flush();
        true
    }

    pub fn into_inner(self) -> W {
        self.sink.into_inner().unwrap_or_else(|e| e.into_inner())
    }
}

/// What the deadline thread needs to know of the main thread's progress.
#[derive(Default)]
pub struct State {
    /// 0 not looked up yet, 1 no config (allow), 2 config found.
    config: AtomicU8,
    session: OnceLock<String>,
    /// What `session` tells the daemon after the decision is printed (plan, section 5).
    report: OnceLock<session::Report>,
    /// `GHORC_HOOK_RULE_TAG=1`: reasons start with `[P<n>] ` (tests only, F5).
    tag: bool,
    tmp: PathBuf,
    /// `--status-only`: every decision is an empty allow.
    status_only: bool,
}

/// Prints `d` if this call wins the output flag; a printed deny goes to `denials.log` (F11).
pub fn finish<W: Write>(out: &Output<W>, state: &State, d: Decision) -> bool {
    match d {
        Decision::Allow => out.emit(b""),
        Decision::Text(t) => out.emit(t.as_bytes()),
        Decision::Deny(rule, script, reason) => {
            let shown = if state.tag {
                format!("[P{rule}] {reason}")
            } else {
                reason.clone()
            };
            let body = json!({"hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "deny",
                "permissionDecisionReason": shown,
            }});
            let won = out.emit(body.to_string().as_bytes());
            if won {
                let sid = state.session.get().map_or("", String::as_str);
                log_denial(&state.tmp, sid, script, &reason);
            }
            won
        }
    }
}

/// The deadline thread's body: waits until `deadline`, then answers for the main thread (a deny
/// for a guarding event in a project with a config, else empty). True when it won the flag.
pub fn watchdog<W: Write>(out: &Output<W>, state: &State, guard: bool, deadline: Instant) -> bool {
    std::thread::sleep(deadline.saturating_duration_since(Instant::now()));
    let d = if guard && state.config.load(Ordering::Acquire) != 1 {
        match confine::deadline_text() {
            Some(t) => Decision::Deny(1, "context-guard", t),
            None => cannot_decide("no decision within 2 s"),
        }
    } else {
        Decision::Allow
    };
    finish(out, state, d)
}

/// `ghorc hook <Event>`: the process entry; returns the exit code (always 0).
pub fn main(args: &[String]) -> i32 {
    let start = Instant::now();
    let event = args.first().cloned().unwrap_or_default();
    let status_only = args.iter().skip(1).any(|a| a == "--status-only");
    let guard = event == "PreToolUse" && !status_only;
    std::panic::set_hook(Box::new(|_| {}));
    let var = |k: &str| std::env::var(k).ok().filter(|v| !v.trim().is_empty());
    let state = Arc::new(State {
        tag: var("GHORC_HOOK_RULE_TAG").as_deref() == Some("1"),
        tmp: tmp_dir(var("GHORC_TMP")),
        status_only,
        ..State::default()
    });
    let out = Arc::new(Output::new(std::io::stdout()));
    {
        let (out, state) = (Arc::clone(&out), Arc::clone(&state));
        // At the deadline the process ends with code 0 whoever printed: a winner still writing
        // `denials.log` on a hung file system is cut, never left running.
        std::thread::spawn(move || {
            let _ = std::panic::catch_unwind(AssertUnwindSafe(|| {
                watchdog(&out, &state, guard, start + DEADLINE)
            }));
            std::process::exit(0);
        });
    }
    // Nothing past this point turns a deny into an allow or the exit code into one but 0: a panic
    // anywhere (stdin, lookup, rules, output, the log) is "cannot decide" on PreToolUse.
    let done = std::panic::catch_unwind(AssertUnwindSafe(|| {
        let cwd = std::env::current_dir().unwrap_or_default();
        let mut d = decide(&event, &mut std::io::stdin().lock(), &state, &cwd, &var);
        // in a project with a config only: said once, at the start of the session
        if event == "SessionStart"
            && !state.status_only
            && state.config.load(Ordering::Acquire) == 2
            && let Some(note) = session::service_note(&crate::transport::pipe_name())
        {
            d = with_line(d, &note);
        }
        finish(&out, &state, d);
        if event == "SessionStart"
            && let Some(file) = var("CLAUDE_ENV_FILE")
            && let Ok(exe) = std::env::current_exe()
        {
            env_file::add(Path::new(&file), &exe, &state.tmp);
        }
        // after the decision is printed and flushed; no error here changes the answer or the exit code
        if let Some(r) = state.report.get() {
            let _ = std::panic::catch_unwind(AssertUnwindSafe(|| session::send(r, &state.tmp)));
        }
    }));
    if done.is_err() && guard {
        let _ = std::panic::catch_unwind(AssertUnwindSafe(|| {
            finish(&out, &state, cannot_decide("internal error"))
        }));
    }
    0
}

/// A `SessionStart` answer with one more line.
fn with_line(d: Decision, line: &str) -> Decision {
    match d {
        Decision::Allow => Decision::Text(format!("{line}\n")),
        Decision::Text(t) => Decision::Text(format!("{t}{line}\n")),
        deny => deny,
    }
}

fn read_input(stdin: &mut dyn Read) -> Result<Value, &'static str> {
    let mut buf = Vec::new();
    stdin
        .take(MAX_STDIN + 1)
        .read_to_end(&mut buf)
        .map_err(|_| "stdin not read")?;
    if buf.len() as u64 > MAX_STDIN {
        return Err("stdin over 64 MiB");
    }
    match serde_json::from_slice::<Value>(&buf) {
        Ok(v) if v.is_object() => Ok(v),
        Ok(_) => Err("stdin is not a JSON object"),
        Err(_) => Err("stdin is not JSON"),
    }
}

/// The decision of one call, without the deadline. `var` reads the environment (blank = unset).
pub fn decide(
    event: &str,
    stdin: &mut dyn Read,
    state: &State,
    proc_cwd: &Path,
    var: &dyn Fn(&str) -> Option<String>,
) -> Decision {
    // Before stdin: a stdin that hangs in a project without a config must end empty (plan, section 4).
    if let Ok(None) = config::find_config(proc_cwd, var("CLAUDE_PROJECT_DIR")) {
        state.config.store(1, Ordering::Release);
    }
    let input = read_input(stdin);
    // the early "no config" held for the process directory only: the input's cwd is looked up anew,
    // and until that lookup ends the deadline answer is a deny
    state.config.store(0, Ordering::Release);
    let cwd = input.as_ref().ok().and_then(|v| v.get("cwd")?.as_str());
    let cwd = cwd.filter(|c| !c.is_empty()).unwrap_or(".");
    let cwd = config::resolve(proc_cwd, Path::new(cwd));
    let file = match config::find_config(&cwd, var("CLAUDE_PROJECT_DIR")) {
        Ok(Some(file)) => file,
        Ok(None) => {
            // F3: a subagent of a session that has seen confinement on stays confined when the file is gone
            if event == "PreToolUse"
                && !state.status_only
                && let Ok(v) = &input
                && confine::has_record(v, &state.tmp)
            {
                state.config.store(2, Ordering::Release);
                return std::panic::catch_unwind(AssertUnwindSafe(|| {
                    confine::without_config(v, &cwd, var, &state.tmp, proc_cwd)
                }))
                .unwrap_or_else(|_| cannot_decide("internal error"));
            }
            state.config.store(1, Ordering::Release);
            return Decision::Allow;
        }
        Err(e) => {
            state.config.store(2, Ordering::Release);
            return if event == "PreToolUse" && !state.status_only {
                cannot_decide(&format!("config lookup: {e}"))
            } else {
                Decision::Allow
            };
        }
    };
    state.config.store(2, Ordering::Release);
    if state.status_only {
        // the report alone: the config is not read and no guard runs
        let root = file.parent().and_then(Path::parent);
        if let (Ok(v), Some(root)) = (&input, root)
            && let Some(r) = session::plan(event, v, root, &cwd.to_string_lossy(), var)
        {
            let _ = state.report.set(r);
        }
        return Decision::Allow;
    }
    if let Some(sid) = input
        .as_ref()
        .ok()
        .and_then(|v| v.get("session_id")?.as_str())
    {
        let _ = state.session.set(sid.to_string());
    }
    let guarded = std::panic::catch_unwind(AssertUnwindSafe(|| {
        let cfg = config::load(&file, Some(&state.tmp));
        if let Ok(v) = &input
            && let Some(r) = session::plan(event, v, &cfg.root, &cwd.to_string_lossy(), var)
        {
            let _ = state.report.set(r);
        }
        match event {
            "PreToolUse" => pre_tool_use(input, &cfg, var, &state.tmp, proc_cwd),
            "SessionStart" => session_start(&cfg),
            _ => Decision::Allow,
        }
    }));
    match guarded {
        Ok(d) => d,
        Err(_) if event == "PreToolUse" => cannot_decide("internal error"),
        Err(_) => Decision::Allow,
    }
}

fn pre_tool_use(
    input: Result<Value, &'static str>,
    cfg: &config::Config,
    var: &dyn Fn(&str) -> Option<String>,
    tmp: &Path,
    proc_cwd: &Path,
) -> Decision {
    let d = match input {
        Err(what) => cannot_decide(what),
        Ok(v) if !v.get("tool_name").is_some_and(Value::is_string) => cannot_decide("no tool_name"),
        Ok(v) if !v.get("tool_input").is_some_and(Value::is_object) => {
            cannot_decide("tool_input is not an object")
        }
        Ok(v) => rules::pre_tool_use(&v, cfg, var, tmp, proc_cwd),
    };
    match (d, &cfg.invalid) {
        (Decision::Deny(rule, script, reason), Some(why)) => {
            Decision::Deny(rule, script, format!("{reason} (config invalid: {why})"))
        }
        (d, _) => d,
    }
}

fn session_start(cfg: &config::Config) -> Decision {
    let mut lines = Vec::new();
    if let Some(why) = &cfg.invalid {
        lines.push(format!("ghorc: config invalid: {why}"));
    }
    let off = config::not_enforced(&cfg.raw);
    if !off.is_empty() {
        lines.push(format!(
            "ghorc: enabled but not enforced by ghorc 2: {}",
            off.join(", ")
        ));
    }
    if lines.is_empty() {
        Decision::Allow
    } else {
        Decision::Text(lines.join("\n") + "\n")
    }
}

/// `GHORC_TMP`, else `<tmp>/ghorc-<user>` (`tmp.cjs:12-27`).
pub fn tmp_dir(env: Option<String>) -> PathBuf {
    if let Some(t) = env {
        return PathBuf::from(t);
    }
    let user = std::env::var("USERNAME")
        .or_else(|_| std::env::var("USER"))
        .unwrap_or_default();
    std::env::temp_dir().join(format!("ghorc-{}", safe_name(&user, 40, "user")))
}

fn safe_name(s: &str, max: usize, empty: &str) -> String {
    let out = read_guard::safe(s, max);
    if out.is_empty() { empty.into() } else { out }
}

/// `<iso> <session8> <script> <reason>` into `<tmp>/denials.log` (`hook-io.cjs:23-36`): reason
/// to 300 characters on one line, the file kept under 1 MiB, never through a link. Errors skip.
pub fn log_denial(tmp: &Path, sid: &str, script: &str, reason: &str) {
    let sid8: String = safe_name(sid, 80, "nosession").chars().take(8).collect();
    let text: String = reason
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(300)
        .collect();
    let line = format!("{} {sid8} {script} {text}\n", rfc3339(now_ms()));
    let _ = append_capped(&tmp.join("denials.log"), &line, DENIAL_CAP);
}

/// `privateReady` (`tmp.cjs:58-91`): the directory is made 0700 when missing and must be a real
/// directory, not a link; on unix ours-only (a group- or world-writable one is repaired, as 1.1.x).
pub(crate) fn private_dir(dir: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        let _ = std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir);
        if let Ok(m) = std::fs::symlink_metadata(dir)
            && m.is_dir()
            && m.permissions().mode() & 0o022 != 0
        {
            let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
        }
    }
    #[cfg(not(unix))]
    let _ = std::fs::create_dir_all(dir);
    let Ok(m) = std::fs::symlink_metadata(dir) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if m.permissions().mode() & 0o022 != 0 {
            return false;
        }
    }
    m.is_dir()
}

/// Opens `file` for append without following a link: on Windows the link itself is opened
/// (`FILE_FLAG_OPEN_REPARSE_POINT`) and refused; elsewhere the opened file must be the one `lstat`
/// sees, a regular file.
fn open_plain(file: &Path) -> std::io::Result<std::fs::File> {
    open_checked(file, std::fs::OpenOptions::new().append(true).create(true))
}

/// Reads `file` whole from a private directory, with the checks of [`open_plain`]: no link, one name.
pub(crate) fn read_private(file: &Path) -> std::io::Result<Vec<u8>> {
    if !file.parent().is_some_and(private_dir) {
        return Err(std::io::Error::other("not a private directory"));
    }
    let mut bytes = Vec::new();
    open_checked(file, std::fs::OpenOptions::new().read(true))?.read_to_end(&mut bytes)?;
    Ok(bytes)
}

fn open_checked(file: &Path, opts: &mut std::fs::OpenOptions) -> std::io::Result<std::fs::File> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        opts.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let f = opts.open(file)?;
    let m = f.metadata()?;
    let refused = || std::io::Error::other("not a regular file");
    if !m.is_file() || m.file_type().is_symlink() || links(&f, &m) != Some(1) {
        return Err(refused());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let l = std::fs::symlink_metadata(file)?;
        if !l.is_file() || l.ino() != m.ino() || l.dev() != m.dev() {
            return Err(refused());
        }
    }
    Ok(f)
}

/// The hard link count of an open file: a second name is a link planted to another file.
fn links(f: &std::fs::File, m: &std::fs::Metadata) -> Option<u64> {
    #[cfg(unix)]
    {
        let _ = f;
        use std::os::unix::fs::MetadataExt;
        Some(m.nlink())
    }
    #[cfg(windows)]
    {
        let _ = m;
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
        };
        // SAFETY: a zeroed plain-data struct, filled by the call for a handle this File owns.
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        let ok = unsafe { GetFileInformationByHandle(f.as_raw_handle() as _, &mut info) };
        (ok != 0).then_some(u64::from(info.nNumberOfLinks))
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (f, m);
        Some(1)
    }
}

/// Writes `file` whole (a fresh `create_new` part, then a rename) in a private directory only.
pub(crate) fn write_private(file: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if !file.parent().is_some_and(private_dir) {
        return Err(std::io::Error::other("not a private directory"));
    }
    let part = file.with_extension(format!("part.{}", std::process::id()));
    let written = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&part)
        .and_then(|mut f| f.write_all(bytes))
        .and_then(|()| std::fs::rename(&part, file));
    if written.is_err() {
        let _ = std::fs::remove_file(&part);
    }
    written
}

fn append_capped(file: &Path, line: &str, cap: u64) -> std::io::Result<()> {
    if !file.parent().is_some_and(private_dir) {
        return Ok(());
    }
    match std::fs::symlink_metadata(file) {
        Ok(m) if !m.is_file() => return Ok(()),
        Ok(m) if m.len() > cap => {
            let buf = std::fs::read(file)?;
            let cut = buf.len().saturating_sub((cap / 2) as usize);
            let cut = buf[cut..]
                .iter()
                .position(|&b| b == b'\n')
                .map_or(buf.len(), |i| cut + i + 1);
            write_private(file, &buf[cut..])?;
        }
        _ => {}
    }
    open_plain(file)?.write_all(line.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn one_output_when_many_threads_race() {
        for _ in 0..50 {
            let out = Arc::new(Output::new(Vec::new()));
            let wins: Vec<bool> = (0..8u8)
                .map(|i| {
                    let out = Arc::clone(&out);
                    std::thread::spawn(move || out.emit(&[b'a' + i; 64]))
                })
                .collect::<Vec<_>>()
                .into_iter()
                .map(|h| h.join().unwrap())
                .collect();
            assert_eq!(wins.iter().filter(|w| **w).count(), 1);
            let bytes = Arc::try_unwrap(out).ok().unwrap().into_inner();
            assert_eq!(bytes.len(), 64, "one whole write, nothing interleaved");
            assert!(bytes.iter().all(|b| *b == bytes[0]));
        }
    }

    #[test]
    fn deadline_and_main_thread_race_for_one_output() {
        let tmp = std::env::temp_dir().join(format!("ghorc-h1-race-{}", std::process::id()));
        for i in 0..40u64 {
            let state = Arc::new(State {
                tmp: tmp.clone(),
                ..State::default()
            });
            state.config.store(2, Ordering::Release);
            let out = Arc::new(Output::new(Vec::new()));
            let deadline = Instant::now() + Duration::from_micros(i * 25);
            let dog = {
                let (out, state) = (Arc::clone(&out), Arc::clone(&state));
                std::thread::spawn(move || watchdog(&out, &state, true, deadline))
            };
            let main_won = finish(&out, &state, Decision::Allow);
            let dog_won = dog.join().unwrap();
            assert!(main_won ^ dog_won);
            let bytes = Arc::try_unwrap(out).ok().unwrap().into_inner();
            if dog_won {
                assert!(
                    String::from_utf8(bytes)
                        .unwrap()
                        .contains("no decision within 2 s")
                );
            } else {
                assert!(bytes.is_empty());
            }
        }
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn deadline_without_config_or_on_a_status_event_is_empty() {
        let state = State::default();
        state.config.store(1, Ordering::Release);
        let out = Output::new(Vec::new());
        assert!(watchdog(&out, &state, true, Instant::now()));
        assert!(out.into_inner().is_empty());
        let out = Output::new(Vec::new());
        assert!(watchdog(&out, &State::default(), false, Instant::now()));
        assert!(out.into_inner().is_empty());
    }

    fn project(name: &str, cfg: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ghorc-h1-dec-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join(".claude")).unwrap();
        std::fs::write(d.join(".claude").join("ghorc.json"), cfg).unwrap();
        d
    }

    #[test]
    fn status_only_reports_and_never_denies() {
        let none = |_: &str| None;
        let only = |event: &str, stdin: &str, cwd: &Path| {
            let state = State {
                status_only: true,
                ..State::default()
            };
            let d = decide(event, &mut stdin.as_bytes(), &state, cwd, &none);
            assert_eq!(d, Decision::Allow, "{event} {stdin}");
            state.report.get().map(|r| r.args.status)
        };
        // a config no guard could use
        let d = project("status", "{ not json");
        let env_write = json!({"session_id": "s1", "tool_name": "Write",
                               "tool_input": {"file_path": ".env", "content": "K=1"}});
        assert_eq!(
            only("PreToolUse", &env_write.to_string(), &d),
            Some(crate::proto::SessionStatus::Working)
        );
        assert_eq!(
            only("SessionStart", "{\"session_id\":\"s1\"}", &d),
            Some(crate::proto::SessionStatus::Started)
        );
        let sub = "{\"session_id\":\"s1\",\"agent_id\":\"a1\"}";
        assert_eq!(only("PreToolUse", sub, &d), None, "a subagent");
        assert_eq!(
            only("UserPromptSubmit", "{\"session_id\":\"s1\"}", &d),
            Some(crate::proto::SessionStatus::Working)
        );
        assert_eq!(only("UserPromptSubmit", sub, &d), None, "a subagent");
        assert_eq!(only("PreToolUse", "###", &d), None);
        // a directory that cannot be probed: a deny for the guards
        assert_eq!(only("PreToolUse", "{\"cwd\":\"a\\u0000b\"}", &d), None);
    }

    fn run(event: &str, stdin: &str, cwd: &Path, env: &[(&str, &str)]) -> Decision {
        let env: HashMap<String, String> = env
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        let var = |k: &str| env.get(k).cloned();
        decide(event, &mut stdin.as_bytes(), &State::default(), cwd, &var)
    }

    #[test]
    fn garbage_denies_pre_tool_use_only() {
        let d = project("garbage", "{}");
        for (input, what) in [
            ("###", "stdin is not JSON"),
            ("[1]", "stdin is not a JSON object"),
            ("{}", "no tool_name"),
            (
                "{\"tool_name\":\"Bash\",\"tool_input\":null}",
                "tool_input is not an object",
            ),
        ] {
            assert_eq!(
                run("PreToolUse", input, &d, &[]),
                Decision::Deny(
                    0,
                    "ghorc-hook",
                    format!("ghorc hook: cannot decide: {what}")
                )
            );
            for ev in ["Stop", "SessionStart", "Notification", ""] {
                assert_eq!(run(ev, input, &d, &[]), Decision::Allow, "{ev} {input}");
            }
        }
        let bare = std::env::temp_dir().join(format!("ghorc-h1-bare-{}", std::process::id()));
        std::fs::create_dir_all(&bare).unwrap();
        assert_eq!(run("PreToolUse", "###", &bare, &[]), Decision::Allow);
    }

    /// Review r3: the lookup from the process directory happens before stdin is read, so a stdin
    /// that hangs in a project without a config ends empty at the deadline, not with a deny.
    #[test]
    fn config_is_looked_up_before_stdin() {
        struct Probe<'a>(&'a State, Option<u8>);
        impl Read for Probe<'_> {
            fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
                self.1.get_or_insert(self.0.config.load(Ordering::Acquire));
                Ok(0)
            }
        }
        let bare = std::env::temp_dir().join(format!("ghorc-h1-pre-{}", std::process::id()));
        std::fs::create_dir_all(&bare).unwrap();
        let none = |_: &str| None;
        let state = State::default();
        let mut probe = Probe(&state, None);
        decide("PreToolUse", &mut probe, &state, &bare, &none);
        assert_eq!(probe.1, Some(1), "no config: the deadline answer is empty");
        let out = Output::new(Vec::new());
        watchdog(&out, &state, true, Instant::now());
        assert!(out.into_inner().is_empty());
        let d = project("pre", "{}");
        let state = State::default();
        let mut probe = Probe(&state, None);
        decide("PreToolUse", &mut probe, &state, &d, &none);
        assert_eq!(probe.1, Some(0), "a config: the deadline answer is a deny");
    }

    #[test]
    fn session_start_lines() {
        let d = project(
            "ss",
            "{\"heavyCommands\":[\"([\"],\"ciRetry\":{\"enabled\":true}}",
        );
        let Decision::Text(t) = run("SessionStart", "{}", &d, &[]) else {
            panic!("no text")
        };
        assert!(t.starts_with("ghorc: config invalid: heavyCommands[0]: regex does not compile"));
        assert!(t.ends_with("ghorc: enabled but not enforced by ghorc 2: ciRetry.enabled\n"));
        let ok = project("ss-ok", "{}");
        assert_eq!(run("SessionStart", "{}", &ok, &[]), Decision::Allow);
    }

    #[test]
    fn denial_log_line_and_cap() {
        let tmp = std::env::temp_dir().join(format!("ghorc-h1-log-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        log_denial(&tmp, "sess/1234567890", "agent-guard", "a  b\nc");
        let text = std::fs::read_to_string(tmp.join("denials.log")).unwrap();
        assert!(text.ends_with(" sess_123 agent-guard a b c\n"), "{text}");
        assert_eq!(&text[4..5], "-");
        let f = tmp.join("big.log");
        std::fs::write(&f, "x\n".repeat(1000)).unwrap();
        append_capped(&f, "last\n", 1000).unwrap();
        let len = std::fs::metadata(&f).unwrap().len();
        assert!(len <= 510, "{len}");
        #[cfg(windows)]
        {
            let victim = tmp.join("victim.txt");
            std::fs::write(&victim, "keep").unwrap();
            let link = tmp.join("link").join("denials.log");
            std::fs::create_dir_all(link.parent().unwrap()).unwrap();
            // a file symlink needs developer mode or admin: without the right the case is not testable here
            let hard = tmp.join("hard").join("denials.log");
            std::fs::create_dir_all(hard.parent().unwrap()).unwrap();
            std::fs::hard_link(&victim, &hard).unwrap();
            log_denial(hard.parent().unwrap(), "s", "x", "y");
            assert_eq!(
                std::fs::read_to_string(&victim).unwrap(),
                "keep",
                "a hard link is refused"
            );
            if std::os::windows::fs::symlink_file(&victim, &link).is_ok() {
                log_denial(link.parent().unwrap(), "s", "x", "y");
                assert_eq!(std::fs::read_to_string(&victim).unwrap(), "keep");
            }
        }
        log_denial(&tmp, "", "x", "y");
        assert!(
            std::fs::read_to_string(tmp.join("denials.log"))
                .unwrap()
                .contains(" nosessio x y\n")
        );
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn the_time_of_a_line_is_that_of_js() {
        assert_eq!(rfc3339(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(rfc3339(1_781_222_400_005), "2026-06-12T00:00:00.005Z");
        assert_eq!(rfc3339(951_868_799_999), "2000-02-29T23:59:59.999Z");
    }
}
