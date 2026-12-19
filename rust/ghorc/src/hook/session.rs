//! The message `session` of the hook to the daemon (`docs/v2/hooks-plan.md`, section 5): only the
//! main session sends it (no `agent_id`, no `GHORC_RUN_ID`), after the decision is printed and
//! flushed, with the attempt marked in `<tmp>/<session>/status` before the send (F7). No pipe means
//! an immediate return; every error is silent.

use std::path::Path;
use std::time::{Duration, Instant, SystemTime};

use serde_json::{Value, json};

use super::read_guard::session_dir;
use crate::proto::{PROTO, SessionArgs, SessionStatus};
use crate::transport;

/// A busy pipe is waited for this long.
const BUSY_WAIT: Duration = Duration::from_millis(50);
/// Request and answer together: status events, and `PreToolUse` (the hot path).
const TOTAL: Duration = Duration::from_millis(150);
const TOTAL_HOT: Duration = Duration::from_millis(30);
/// `hello` of `SessionStart`: inside the 2 s of the decision.
const HELLO: (Duration, Duration) = (Duration::from_millis(100), Duration::from_millis(500));
/// Field limits of the protocol (4.7): the hook cuts, so that `ended` is never refused whole.
const MESSAGE_MAX: usize = 2048;
const CWD_MAX: usize = 1024;
const PROJECT_MAX: usize = 128;
const SESSION_ID_MAX: usize = 128;

/// What one hook call tells the daemon.
pub struct Report {
    pub event: String,
    pub session_id: String,
    pub args: SessionArgs,
}

/// The longest prefix of `s` of at most `max` bytes that ends on a character boundary.
fn clip(s: &str, max: usize) -> &str {
    let mut end = max.min(s.len());
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// The report of one call, or `None`: not the main session, no session id, or an event without one.
pub fn plan(
    event: &str,
    input: &Value,
    root: &Path,
    cwd: &str,
    var: &dyn Fn(&str) -> Option<String>,
) -> Option<Report> {
    if super::rules::truthy(input.get("agent_id")) || var("GHORC_RUN_ID").is_some() {
        return None;
    }
    let session_id = input.get("session_id")?.as_str()?;
    if session_id.is_empty() || session_id.len() > SESSION_ID_MAX {
        return None;
    }
    let text = |k: &str| input.get(k).and_then(Value::as_str);
    let mut message = None;
    let status = match (event, text("notification_type")) {
        ("SessionStart", _) => SessionStatus::Started,
        ("PreToolUse" | "UserPromptSubmit", _) => SessionStatus::Working,
        ("PermissionRequest", _) => SessionStatus::WaitingPermission,
        ("Notification", Some("idle_prompt")) | ("Stop", _) => SessionStatus::Idle,
        (
            "Notification",
            Some("permission_prompt" | "elicitation_dialog" | "elicitation_request"),
        ) => SessionStatus::WaitingPermission,
        ("StopFailure", _) => {
            let kind = text("error")
                .or_else(|| text("error_type"))
                .filter(|k| !k.is_empty());
            message = Some(clip(kind.unwrap_or("unknown"), MESSAGE_MAX));
            SessionStatus::Error
        }
        ("SessionEnd", _) => SessionStatus::Ended,
        _ => return None,
    };
    // The name of the session, else the id of its terminal pane; only where Claude Code sends it.
    let own = text("session_title").map(str::to_string);
    let title = [own, var("HERDR_PANE_ID"), var("HC_TERMINAL_ID")]
        .into_iter()
        .flatten()
        .find(|t| !t.is_empty())
        .filter(|_| matches!(event, "SessionStart" | "UserPromptSubmit"));
    Some(Report {
        event: event.to_string(),
        session_id: session_id.to_string(),
        args: SessionArgs {
            session_id: session_id.to_string(),
            cwd: clip(cwd, CWD_MAX).to_string(),
            project: super::config::project_name(root).map(|n| clip(&n, PROJECT_MAX).to_string()),
            title: title.map(|t| clip(&t, PROJECT_MAX).to_string()),
            pane: var("HERDR_PANE_ID")
                .filter(|p| !p.is_empty())
                .map(|p| clip(&p, PROJECT_MAX).to_string()),
            terminal: var("HC_TERMINAL_ID")
                .filter(|p| !p.is_empty())
                .map(|p| clip(&p, PROJECT_MAX).to_string()),
            status,
            hook_event: Some(event.to_string()),
            message: message.map(str::to_string),
            claude_pid: None,
            claude_created_at: None,
        },
    })
}

/// Whether the report names the `claude.exe` of the session (protocol 4.20): the events that
/// carry the title, off the hot path.
fn names_claude(event: &str) -> bool {
    matches!(event, "SessionStart" | "UserPromptSubmit")
}

/// The `claude.exe` above this hook (its parent, or above a shell), by the image name in the
/// process table: PID and creation time. `None`: not found, and nothing is named.
fn own_claude() -> Option<(u32, u64)> {
    let procs = crate::procs::snapshot()?;
    let depth = crate::daemon::sweep::CLAUDE_DEPTH;
    let claude = crate::procs::claude_above(&procs, std::process::id(), depth)?;
    Some((claude.pid, claude.created_ms))
}

fn status_name(s: SessionStatus) -> String {
    json!(s).as_str().unwrap_or_default().to_string()
}

/// A session id as Claude Code makes it: a UUID.
fn is_session_id(name: &str) -> bool {
    name.len() == 36
        && name.char_indices().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => c == '-',
            _ => c.is_ascii_hexdigit(),
        })
}

/// 1.3, at `SessionStart`: the session directories (`<tmp>/<uuid>`) in which nothing has been
/// touched for 7 days go, at most 200 per start. Links are not followed, every error is silent.
fn sweep(tmp: &Path) {
    let Some(old) = SystemTime::now().checked_sub(Duration::from_secs(7 * 86_400)) else {
        return;
    };
    let untouched = |dir: &Path| {
        let inside = std::fs::read_dir(dir).into_iter().flatten().flatten();
        inside
            .map(|e| e.path())
            .chain([dir.to_path_buf()])
            .all(|p| {
                std::fs::symlink_metadata(p)
                    .and_then(|m| m.modified())
                    .is_ok_and(|t| t < old)
            })
    };
    let mut removed = 0;
    for e in std::fs::read_dir(tmp).into_iter().flatten().flatten() {
        let named = e.file_name().to_str().is_some_and(is_session_id);
        if removed < 200
            && named
            && e.file_type().is_ok_and(|t| t.is_dir())
            && untouched(&e.path())
            && std::fs::remove_dir_all(e.path()).is_ok()
        {
            removed += 1;
        }
    }
}

/// The line `SessionStart` adds when the service is not there or is of another build. Text only:
/// the guards work without the service. A busy pipe is a service that is there.
pub fn service_note(pipe: &str) -> Option<String> {
    let hello = json!({"proto": PROTO, "id": "hook", "cmd": "hello", "args": {}});
    match transport::call_with(pipe, hello.to_string().as_bytes(), HELLO.0, HELLO.1) {
        Err(transport::CallError::Busy) => None,
        Err(transport::CallError::Denied) => Some(
            "ghorc: the ghorc service takes only clients with administrator rights; the guards work without it.".to_string(),
        ),
        Err(e) => {
            // With no pipe at all there may be no service yet.
            let none = matches!(e, transport::CallError::NoDaemon).then_some("; without that task run the ghorc installer, then \"C:\\Program Files\\ghorc\\ghorc.exe\" install");
            Some(format!(
                "ghorc: the ghorc service does not answer ({e}), this program is {}: run `schtasks /run /tn ghorc-daemon`{}. The guards work without it.",
                crate::VERSION,
                none.unwrap_or("")
            ))
        }
        Ok(frame) => {
            let answer: Value = serde_json::from_slice(&frame).unwrap_or_default();
            crate::version_note(&answer["result"]).map(|n| format!("ghorc: {n}"))
        }
    }
}

/// Marks the attempt, then sends. `PreToolUse` sends only when the file holds another status and
/// the mark could be written, so the hot path makes at most one attempt per transition.
pub fn send(r: &Report, tmp: &Path) {
    let file = session_dir(tmp, &r.session_id).join("status");
    let name = status_name(r.args.status);
    let hot = r.event == "PreToolUse";
    if hot && super::read_private(&file).is_ok_and(|b| b == name.as_bytes()) {
        return;
    }
    if super::write_private(&file, name.as_bytes()).is_ok() || !hot {
        let mut args = r.args.clone();
        if names_claude(&r.event)
            && let Some((pid, created)) = own_claude()
        {
            (args.claude_pid, args.claude_created_at) = (Some(pid), Some(created));
        }
        transmit(&args, if hot { TOTAL_HOT } else { TOTAL });
    }
    // only the file of this module: the other records of the session (`confine-on.json`, read counters)
    // keep working if the session is resumed
    if r.event == "SessionEnd" {
        let _ = std::fs::remove_file(&file);
    } else if r.event == "SessionStart" {
        sweep(tmp);
    }
}

fn transmit(args: &SessionArgs, total: Duration) {
    let start = Instant::now();
    let id = format!("hook-{}", std::process::id());
    let request = json!({"proto": PROTO, "id": id, "cmd": "session", "args": args});
    let Ok(bytes) = serde_json::to_vec(&request) else {
        return;
    };
    let Ok(mut pipe) = crate::pipe::connect(&transport::pipe_name(), BUSY_WAIT.min(total)) else {
        return;
    };
    pipe.set_timeout(total.saturating_sub(start.elapsed()));
    if transport::write_frame(&mut pipe, &bytes).is_ok() {
        let _ = transport::read_frame(&mut pipe); // the answer is not read for its content
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plan_of(event: &str, input: Value, env: &[(&str, &str)]) -> Option<Report> {
        let var = |k: &str| {
            env.iter()
                .find(|(n, _)| *n == k)
                .map(|(_, v)| v.to_string())
        };
        plan(
            event,
            &input,
            Path::new("C:/work/demo"),
            "C:/work/demo/sub",
            &var,
        )
    }

    #[test]
    fn who_sends_and_what() {
        let sid = json!({"session_id": "s1"});
        let st = |e: &str, i: Value| plan_of(e, i, &[]).map(|r| status_name(r.args.status));
        assert_eq!(st("SessionStart", sid.clone()).as_deref(), Some("started"));
        assert_eq!(st("Stop", sid.clone()).as_deref(), Some("idle"));
        assert_eq!(
            st("UserPromptSubmit", sid.clone()).as_deref(),
            Some("working")
        );
        assert_eq!(st("SessionEnd", sid.clone()).as_deref(), Some("ended"));
        assert_eq!(
            st("PermissionRequest", sid.clone()).as_deref(),
            Some("waiting_permission")
        );
        let note = |t: &str| json!({"session_id": "s1", "notification_type": t});
        assert_eq!(
            st("Notification", note("idle_prompt")).as_deref(),
            Some("idle")
        );
        assert_eq!(
            st("Notification", note("elicitation_dialog")).as_deref(),
            Some("waiting_permission")
        );
        assert!(st("Notification", note("auth_success")).is_none());
        assert!(st("SubagentStop", sid.clone()).is_none());
        let sub = json!({"session_id": "s1", "agent_id": "a1"});
        for e in ["Stop", "UserPromptSubmit"] {
            assert!(st(e, sub.clone()).is_none(), "a subagent does not report");
        }
        assert!(
            plan_of("Stop", sid, &[("GHORC_RUN_ID", "r1")]).is_none(),
            "a daemon attempt does not report"
        );
        assert!(st("Stop", json!({"session_id": "x".repeat(129)})).is_none());
        let r = plan_of(
            "StopFailure",
            json!({"session_id": "s1", "error": "é".repeat(2000)}),
            &[],
        )
        .unwrap();
        let m = r.args.message.unwrap();
        assert!(
            m.len() <= MESSAGE_MAX && m.len() >= MESSAGE_MAX - 1,
            "{}",
            m.len()
        );
        assert_eq!(r.args.project.as_deref(), Some("demo"));
    }

    #[test]
    fn the_title_of_a_session() {
        let title = |event: &str, input: Value, env: &[(&str, &str)]| {
            plan_of(event, input, env).unwrap().args.title
        };
        let own = json!({"session_id": "s1", "session_title": "lead-n28"});
        let bare = json!({"session_id": "s1", "session_title": ""});
        let both = [("HERDR_PANE_ID", "w9:p1"), ("HC_TERMINAL_ID", "t7")];
        for e in ["SessionStart", "UserPromptSubmit"] {
            assert_eq!(title(e, own.clone(), &both).as_deref(), Some("lead-n28"));
            assert_eq!(title(e, bare.clone(), &both).as_deref(), Some("w9:p1"));
            assert_eq!(title(e, bare.clone(), &both[1..]).as_deref(), Some("t7"));
            let empty = [("HERDR_PANE_ID", ""), ("HC_TERMINAL_ID", "")];
            assert_eq!(title(e, bare.clone(), &empty), None);
            assert_eq!(title(e, bare.clone(), &[]), None);
        }
        assert_eq!(title("Stop", own.clone(), &both), None);
        // The pane goes with every report.
        for e in ["SessionStart", "PreToolUse", "Stop", "StopFailure"] {
            let pane = |env: &[(&str, &str)]| plan_of(e, own.clone(), env).unwrap().args.pane;
            assert_eq!(pane(&both).as_deref(), Some("w9:p1"), "{e}");
            assert_eq!(pane(&[("HERDR_PANE_ID", "")]), None, "{e}");
            let terminal = plan_of(e, own.clone(), &both).unwrap().args.terminal;
            assert_eq!(terminal.as_deref(), Some("t7"), "{e}");
        }
        let long = json!({"session_id": "s1", "session_title": "é".repeat(100) + "x"});
        let cut = title("SessionStart", long, &[]).unwrap();
        assert_eq!(cut, "é".repeat(PROJECT_MAX / 2));
    }

    #[test]
    fn dots_never_name_a_directory() {
        let tmp = Path::new("C:/t");
        for id in ["..", ".", "", "..."] {
            assert_eq!(session_dir(tmp, id), tmp.join("_"), "{id:?}");
        }
        assert_eq!(session_dir(tmp, "a.."), tmp.join("a.."));
    }

    #[test]
    fn only_a_uuid_is_a_session_directory() {
        assert!(is_session_id("0f8fad5b-d9cb-469f-a165-70867728950e"));
        assert!(is_session_id("0F8FAD5B-D9CB-469F-A165-70867728950E"));
        for n in [
            "ctx",
            "",
            "0f8fad5b-d9cb-469f-a165-70867728950",
            "0f8fad5bd9cb-469f-a165-708677289500e",
            "zf8fad5b-d9cb-469f-a165-70867728950e",
        ] {
            assert!(!is_session_id(n), "{n}");
        }
    }
}
