//! Checks and small helpers shared by the stand-in and the daemon: the rules of the request
//! (sections 4.7, 5.1, 5.2 of `docs/v2/protocol.md`), the fingerprint of a request, and time.

use std::collections::BTreeSet;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{Value, json};

use super::store::StoreError;
use crate::proto::*;

/// Room left in a frame for the envelope, the `id`, the scalar result fields and the newline.
pub const RESULT_BUDGET: usize = MAX_FRAME_BYTES - 4096;

/// An answer to a command: the result, or the error body of the protocol.
pub type Reply<T> = std::result::Result<T, ErrorBody>;

impl From<StoreError> for ErrorBody {
    fn from(e: StoreError) -> Self {
        ErrorBody::new(ErrorCode::Internal, e.to_string())
    }
}

pub fn invalid(message: impl Into<String>, field: &str) -> ErrorBody {
    ErrorBody::new(ErrorCode::InvalidRequest, message).with_details(json!({ "field": field }))
}

pub fn to_value<T: Serialize>(v: &T) -> Result<Value, ErrorBody> {
    serde_json::to_value(v).map_err(|e| ErrorBody::new(ErrorCode::Internal, e.to_string()))
}

/// How many leading items fit into one response frame; at least one, so a reader always
/// moves on (`docs/v2/protocol.md`, section 2).
pub fn fitting<T: Serialize>(items: &[T]) -> usize {
    let mut used = 0;
    for (n, item) in items.iter().enumerate() {
        used += serde_json::to_vec(item).map_or(0, |v| v.len()) + 1;
        if used > RESULT_BUDGET {
            return n.max(1);
        }
    }
    items.len()
}

/// Environment rules of section 5.2: a name is printable ASCII without `=` and compares
/// without regard to ASCII case, a bare `*` is refused, `GHORC_*` cannot be set, `ANTHROPIC*`
/// needs `allow_anthropic`, `set` holds at most 32 KiB.
pub fn check_env(env: Option<&EnvSpec>) -> Result<(), ErrorBody> {
    let Some(env) = env else { return Ok(()) };
    let allow = env.allow_anthropic == Some(true);
    for name in &env.inherit {
        let stem = name.strip_suffix('*').unwrap_or(name);
        if !env_name_ok(stem) || stem.contains('*') {
            return Err(invalid(
                format!(
                    "env.inherit: {:?} is not a name or NAME_* prefix (printable ASCII \
                     without =); a bare * is refused",
                    clip(name)
                ),
                "env.inherit",
            ));
        }
        let upper = stem.to_ascii_uppercase();
        if upper.starts_with(ENV_GHORC_PREFIX) {
            return Err(invalid(
                "env.inherit: GHORC_* is set by ghorc",
                "env.inherit",
            ));
        }
        if !name.ends_with('*') && upper.starts_with(ENV_ANTHROPIC_PREFIX) && !allow {
            return Err(invalid(
                format!("env.inherit: {} needs env.allow_anthropic", clip(name)),
                "env.inherit",
            ));
        }
    }
    let mut seen = BTreeSet::new();
    let mut bytes = 0;
    for (name, value) in &env.set {
        if !env_name_ok(name) {
            return Err(invalid(
                format!(
                    "env.set: {:?} is not a name (printable ASCII without =)",
                    clip(name)
                ),
                "env.set",
            ));
        }
        bytes += name.len() + value.len();
        let upper = name.to_ascii_uppercase();
        if !seen.insert(upper.clone()) {
            return Err(invalid(
                format!("env.set: {} given twice (names ignore case)", clip(name)),
                "env.set",
            ));
        }
        if upper.starts_with(ENV_GHORC_PREFIX) {
            return Err(invalid("env.set: GHORC_* is set by ghorc", "env.set"));
        }
        if upper.starts_with(ENV_ANTHROPIC_PREFIX) && !allow {
            return Err(invalid(
                format!("env.set: {} needs env.allow_anthropic", clip(name)),
                "env.set",
            ));
        }
    }
    if bytes > defaults::ENV_SET_MAX_BYTES {
        return Err(invalid(
            format!(
                "env.set: {bytes} bytes of names and values, at most {}",
                defaults::ENV_SET_MAX_BYTES
            ),
            "env.set",
        ));
    }
    Ok(())
}

/// Size caps of section 5.1: the record of the largest accepted request fits into a frame.
pub fn check_sizes(req: &RunRequest) -> Result<(), ErrorBody> {
    let over = |field: &str, size: usize, max: usize, unit: &str| {
        invalid(format!("{field} is {size} {unit}, at most {max}"), field)
    };
    if req.project.len() > defaults::PROJECT_MAX_BYTES {
        let n = req.project.len();
        return Err(over("project", n, defaults::PROJECT_MAX_BYTES, "bytes"));
    }
    if req.run_id.len() > defaults::RUN_ID_MAX_BYTES {
        let n = req.run_id.len();
        return Err(over("run_id", n, defaults::RUN_ID_MAX_BYTES, "bytes"));
    }
    if let Some(task) = &req.task
        && task.len() > defaults::TASK_MAX_BYTES
    {
        return Err(over("task", task.len(), defaults::TASK_MAX_BYTES, "bytes"));
    }
    // The terminating null counts, as for CreateProcess.
    let line = command_line(&req.cmd).encode_utf16().count() + 1;
    if line > defaults::CMD_LINE_MAX_UNITS {
        let max = defaults::CMD_LINE_MAX_UNITS;
        return Err(over("cmd", line, max, "UTF-16 units as a command line"));
    }
    let cwd = req.cwd.encode_utf16().count();
    if cwd > defaults::CWD_MAX_UNITS {
        return Err(over("cwd", cwd, defaults::CWD_MAX_UNITS, "UTF-16 units"));
    }
    Ok(())
}

/// A string cap in UTF-8 bytes (section 4): over it is `invalid_request` naming the field.
pub fn check_bytes(field: &str, text: &str, max: usize) -> Result<(), ErrorBody> {
    if text.len() > max {
        return Err(invalid(
            format!("{field} is {} bytes, at most {max}", text.len()),
            field,
        ));
    }
    Ok(())
}

/// A key over the `submit` caps cannot exist: `get`, `cancel` and `logs` refuse it before the
/// lookup, so `cancel` never closes it.
pub fn check_key(project: &str, run_id: &str) -> Result<(), ErrorBody> {
    check_bytes("project", project, defaults::PROJECT_MAX_BYTES)?;
    check_bytes("run_id", run_id, defaults::RUN_ID_MAX_BYTES)
}

pub fn check_interval(interval_s: u64) -> Result<(), ErrorBody> {
    let (min, max) = (
        defaults::HEARTBEAT_INTERVAL_MIN_S,
        defaults::HEARTBEAT_INTERVAL_MAX_S,
    );
    if !(min..=max).contains(&interval_s) {
        return Err(invalid(
            format!("interval_s is {interval_s}, from {min} to {max}"),
            "interval_s",
        ));
    }
    Ok(())
}

pub fn check_session(a: &SessionArgs) -> Result<(), ErrorBody> {
    check_bytes("session_id", &a.session_id, defaults::SESSION_ID_MAX_BYTES)?;
    check_bytes("cwd", &a.cwd, defaults::SESSION_CWD_MAX_BYTES)?;
    if let Some(project) = &a.project {
        check_bytes("project", project, defaults::PROJECT_MAX_BYTES)?;
    }
    if let Some(hook_event) = &a.hook_event {
        check_bytes("hook_event", hook_event, defaults::HOOK_EVENT_MAX_BYTES)?;
    }
    if let Some(message) = &a.message {
        check_bytes("message", message, defaults::SESSION_MESSAGE_MAX_BYTES)?;
    }
    Ok(())
}

/// The first `max` items; `true` when some were left out.
pub fn capped<T>(mut items: Vec<T>, max: usize) -> (Vec<T>, bool) {
    let cut = items.len() > max;
    items.truncate(max);
    (items, cut)
}

/// `timeout_s` and `start_within_s` are at most `cap_s` (plan, section 6.1): above it the
/// request is `invalid_request` and nothing is written. A run without a deadline cannot exist.
pub fn check_time_caps(req: &RunRequest, cap_s: u64) -> Result<(), ErrorBody> {
    let over =
        |field: &str, secs: u64| invalid(format!("{field} is {secs} s, at most {cap_s} s"), field);
    if req.timeout_s > cap_s {
        return Err(over("timeout_s", req.timeout_s));
    }
    match req.start_within_s {
        Some(within) if within > cap_s => Err(over("start_within_s", within)),
        _ => Ok(()),
    }
}

// ---------------------------------------------------------------- fingerprint

/// Digest of the request as sent: canonical JSON of `submit.args` (keys sorted at every level,
/// since `serde_json` maps are ordered; no whitespace), with no defaults filled in. An absent
/// field and an explicit default are different requests; array order is kept. 64-bit FNV-1a,
/// 16 hex digits.
pub fn fingerprint(args: &Value) -> String {
    let text = serde_json::to_string(args).expect("canonical form serializes");
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

// ---------------------------------------------------------------- time

/// 9999-12-31T23:59:59.999Z, the last moment RFC 3339 can write.
const TIME_MAX_MS: u64 = 253_402_300_799_999;

/// `seconds` after `now_ms`; saturates, so no request can overflow the clock.
pub fn later(now_ms: u64, seconds: u64) -> u64 {
    now_ms.saturating_add(seconds.saturating_mul(1000))
}

pub fn now_ms() -> u64 {
    unix_ms(SystemTime::now())
}

pub fn unix_ms(t: SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// `2026-12-11T09:30:00.120Z` from Unix milliseconds.
pub fn rfc3339(ms: u64) -> String {
    let ms = ms.min(TIME_MAX_MS);
    let secs = ms / 1000;
    let (days, rem) = ((secs / 86_400) as i64, secs % 86_400);
    // Civil date from day count (proleptic Gregorian, days since 1970-01-01).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60,
        ms % 1000
    )
}
