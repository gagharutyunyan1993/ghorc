//! The message `session` of the hook to the daemon (`docs/v2/hooks-plan.md`, section 5): only the
//! main session sends it (no `agent_id`, no `GHORC_RUN_ID`), after the decision is printed and
//! flushed, with the attempt marked in `<tmp>/<session>/status` before the send (F7). No pipe means
//! an immediate return; every error is silent.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::read_guard::safe;
use crate::proto::{PROTO, SessionArgs, SessionStatus};
use crate::transport;

/// A busy pipe is waited for this long.
const BUSY_WAIT: Duration = Duration::from_millis(50);
/// Request and answer together: status events, and `PreToolUse` (the hot path).
const TOTAL: Duration = Duration::from_millis(150);
const TOTAL_HOT: Duration = Duration::from_millis(30);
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
        ("PreToolUse", _) => SessionStatus::Working,
        ("PermissionRequest", _) => SessionStatus::WaitingPermission,
        ("Notification", Some("idle_prompt")) | ("Stop", _) => SessionStatus::Idle,
        (
            "Notification",
            Some("permission_prompt" | "elicitation_dialog" | "elicitation_request"),
        ) => SessionStatus::WaitingPermission,
        ("StopFailure", _) => {
            let kind = text("error").or_else(|| text("error_type")).unwrap_or("");
            message = Some(clip(
                if kind.is_empty() { "unknown" } else { kind },
                MESSAGE_MAX,
            ));
            SessionStatus::Error
        }
        ("SessionEnd", _) => SessionStatus::Ended,
        _ => return None,
    };
    let name = root.file_name().map(|n| n.to_string_lossy().into_owned());
    Some(Report {
        event: event.to_string(),
        session_id: session_id.to_string(),
        args: SessionArgs {
            session_id: session_id.to_string(),
            cwd: clip(cwd, CWD_MAX).to_string(),
            project: name.map(|n| clip(&n, PROJECT_MAX).to_string()),
            status,
            hook_event: Some(event.to_string()),
            message: message.map(str::to_string),
        },
    })
}

fn status_name(s: SessionStatus) -> String {
    json!(s).as_str().unwrap_or_default().to_string()
}

/// `<tmp>/<session>`; `None` for a name made of dots only (`..` must never reach the parent).
fn session_dir(tmp: &Path, session_id: &str) -> Option<PathBuf> {
    let name = safe(session_id, 80);
    (!name.trim_matches('.').is_empty()).then(|| tmp.join(name))
}

/// Marks the attempt, then sends. `PreToolUse` sends only when the file holds another status and
/// the mark could be written, so the hot path makes at most one attempt per transition.
pub fn send(r: &Report, tmp: &Path) {
    let Some(dir) = session_dir(tmp, &r.session_id) else {
        return;
    };
    let file = dir.join("status");
    let name = status_name(r.args.status);
    let hot = r.event == "PreToolUse";
    if hot && super::read_private(&file).is_ok_and(|b| b == name.as_bytes()) {
        return;
    }
    let marked = super::write_private(&file, name.as_bytes()).is_ok();
    if marked || !hot {
        transmit(&r.args, if hot { TOTAL_HOT } else { TOTAL });
    }
    // only the file of this module: the other records of the session (`confine-on.json`, read counters)
    // keep working if the session is resumed
    if r.event == "SessionEnd" {
        let _ = std::fs::remove_file(&file);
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
        assert!(st("Stop", sub).is_none(), "a subagent does not report");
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
    fn dots_never_name_a_directory() {
        let tmp = Path::new("C:/t");
        assert!(session_dir(tmp, "..").is_none());
        assert!(session_dir(tmp, ".").is_none());
        assert!(session_dir(tmp, "a..").is_some());
    }
}
