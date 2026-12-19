//! The one way from the page to the service (window-plan.md, section 2): seven methods of protocol 1
//! (reads, `cancel`, `set_limits`), their keys and page sizes checked here, sent over the owner-checked pipe of `ghorc`.
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use ghorc::proto::{MAX_FRAME_BYTES, PROTO, Request, defaults};
use ghorc::transport::{CallError, call_with};
use serde_json::{Value, json};

use crate::strings;

const METHODS: [&str; 7] = [
    "status",
    "events",
    "list",
    "logs",
    "cancel",
    "limits",
    "set_limits",
];
/// Together under 5 s, so that a silent service is an error and not a waiting page.
const CONNECT_WAIT: Duration = Duration::from_secs(1);
const REPLY_WAIT: Duration = Duration::from_secs(3);

fn allowed(method: &str, args: &Value) -> bool {
    let key = |name: &str, max: usize| match args.get(name) {
        None => true,
        Some(value) => value.as_str().is_some_and(|s| s.len() <= max),
    };
    let page = match args.get("max_bytes") {
        Some(value) if method == "logs" => value
            .as_u64()
            .is_some_and(|n| n <= defaults::LOGS_MAX_BYTES_MAX),
        _ => true,
    };
    METHODS.contains(&method)
        && args.is_object()
        && key("project", defaults::PROJECT_MAX_BYTES)
        && key("run_id", defaults::RUN_ID_MAX_BYTES)
        && page
}

/// The response frame of the service as it is; `Err` is `{code, message?}` when there is none.
fn call(pipe: &str, method: String, args: Value) -> Result<Value, Value> {
    static ID: AtomicU64 = AtomicU64::new(1);
    let refused = || json!({"code": "refused", "message": strings::get("bridge.refused")});
    if !allowed(&method, &args) {
        return Err(refused());
    }
    let request = Request {
        proto: PROTO,
        id: format!("app-{}", ID.fetch_add(1, Ordering::Relaxed)),
        cmd: method,
        args,
    };
    let lost = |why: String| json!({"code": "lost", "message": why});
    let frame = serde_json::to_vec(&request).map_err(|e| lost(e.to_string()))?;
    if frame.len() > MAX_FRAME_BYTES {
        return Err(refused());
    }
    let answer =
        call_with(pipe, &frame, CONNECT_WAIT, REPLY_WAIT).map_err(|error| match error {
            CallError::NoDaemon => json!({"code": "no_daemon"}),
            CallError::Busy => json!({"code": "busy"}),
            // The window is elevated, so only a pipe of another account refuses it.
            CallError::Denied => lost(CallError::Denied.to_string()),
            CallError::Lost(why) => lost(why),
        })?;
    serde_json::from_slice(&answer).map_err(|e| lost(e.to_string()))
}

/// The method name of the page as the journal takes it: at most 64 bytes.
pub fn clip_name(name: &str) -> &str {
    let end = (0..=name.len().min(64))
        .rev()
        .find(|i| name.is_char_boundary(*i));
    &name[..end.unwrap_or(0)]
}

/// The journal line of an outcome: a refusal is the page's, every change of the service's is noted once.
pub fn journal(outcome: &str, last: &mut String) -> Option<String> {
    if outcome == "refused" {
        return Some("refused".to_string());
    }
    if last == outcome {
        return None;
    }
    *last = outcome.to_string();
    Some(format!("service: {outcome}"))
}

/// `call` on the blocking pool: the main thread never waits for the pipe.
pub async fn send(pipe: String, method: String, args: Value) -> Result<Value, Value> {
    tauri::async_runtime::spawn_blocking(move || call(&pipe, method, args))
        .await
        .unwrap_or_else(|e| Err(json!({"code": "lost", "message": e.to_string()})))
}
