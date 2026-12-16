//! The service wakes a lead that stopped (protocol 4.5): a handoff written and nobody typed
//! `/clear`, or a turn ended by a usage limit. `decide` is pure; `send` types into the herdr
//! pane of the session, and only while herdr shows that pane idle.

use std::collections::BTreeMap;
use std::io::Read;
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};

use serde_json::Value;
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

use super::check::{now_ms, rfc3339};
use super::core::{Core, Executor};
use super::store::*;
use crate::proto::*;

/// No report of the session for this long before it is nudged.
const QUIET_MS: u64 = 10 * 60_000;
/// Between a nudge and its repeat.
const AGAIN_MS: u64 = 30 * 60_000;
/// Nudges of one stop.
const MAX_NUDGES: u32 = 48;
/// `working` this soon after a nudge is the nudge itself being submitted.
const ECHO_MS: u64 = 60_000;
/// One call of herdr.
const CALL: Duration = Duration::from_secs(5);
/// Between `/clear` and the next line, and between the looks at the pane after it.
pub const PAUSE: Duration = Duration::from_secs(3);
const HEADER_BYTES: u64 = 8192;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum What {
    Handoff,
    Limit,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Nudge {
    pub session_id: String,
    pub pane: String,
    pub what: What,
    /// Which nudge of this stop it is.
    pub count: u32,
}

/// A session the service may type into, whatever its files say.
fn candidate(s: &SessionRow, now: u64) -> bool {
    let i = &s.info;
    i.title.as_deref().is_some_and(|t| t.starts_with("lead-"))
        && i.pane.is_some()
        && matches!(i.status, SessionStatus::Idle | SessionStatus::Error)
        && now.saturating_sub(s.last_ms) >= QUIET_MS
}

/// `handoffs`: by session id, when the `HANDOFF.md` that this session has sent was written.
pub fn decide(rows: &[SessionRow], handoffs: &BTreeMap<String, u64>, now: u64) -> Vec<Nudge> {
    let due = |s: &SessionRow| {
        let i = &s.info;
        // A later session of the same pane owns it: typing would reach that one.
        let taken = (rows.iter()).any(|o| o.info.pane == i.pane && o.last_ms > s.last_ms);
        if !candidate(s, now) || taken {
            return None;
        }
        let nudged = i.nudged_at.as_deref().and_then(parse_rfc3339);
        let again = s.nudges > 0
            && s.nudges < MAX_NUDGES
            && nudged.is_some_and(|n| now.saturating_sub(n) >= AGAIN_MS);
        let written = handoffs.get(&i.session_id);
        let limit = i.status == SessionStatus::Error && i.message.as_deref() == Some("rate_limit");
        let (what, count) = if written.is_some_and(|&w| nudged.is_none_or(|n| w > n)) {
            (What::Handoff, 1)
        } else if limit && (s.nudges == 0 || again) {
            (What::Limit, s.nudges + 1)
        } else if written.is_some() && again {
            (What::Handoff, s.nudges + 1)
        } else {
            return None;
        };
        Some(Nudge {
            session_id: i.session_id.clone(),
            pane: i.pane.clone()?,
            what,
            count,
        })
    };
    rows.iter().filter_map(due).collect()
}

/// The nudges of the current stop after the report `a`: a turn that ended well, or work that is
/// not the echo of the nudge, starts the count over.
pub(super) fn count_after(a: &SessionArgs, known: Option<&SessionRow>, now: u64) -> u32 {
    let Some(k) = known else { return 0 };
    let nudged = k.info.nudged_at.as_deref().and_then(parse_rfc3339);
    let worked = a.status == SessionStatus::Working
        && nudged.is_none_or(|n| now >= n.saturating_add(ECHO_MS));
    if worked || a.hook_event.as_deref() == Some("Stop") {
        0
    } else {
        k.nudges
    }
}

/// The first value of `key` in the header (the fields may share a line).
fn field<'a>(text: &'a str, key: &str) -> Option<&'a str> {
    let mut words = text.split_whitespace();
    while let Some(word) = words.next() {
        if let Some(rest) = word.strip_prefix(key) {
            let value = if rest.is_empty() { words.next()? } else { rest };
            return Some(value.trim_end_matches([',', ';', '.']));
        }
    }
    None
}

/// `status: SENT` with this session as `old_session_id`, as `handoffSentBy` of the hooks reads it.
pub fn handoff_sent(text: &str, session_id: &str) -> bool {
    let text = text.trim_start_matches('\u{feff}').replace(['*', '`'], "");
    field(&text, "status:").is_some_and(|s| s.eq_ignore_ascii_case("SENT"))
        && field(&text, "old_session_id:") == Some(session_id)
}

fn handoff_written(cwd: &str, session_id: &str) -> Option<u64> {
    let file = std::fs::File::open(Path::new(cwd).join("HANDOFF.md")).ok()?;
    let written = file.metadata().ok()?.modified().ok()?;
    let mut header = Vec::new();
    file.take(HEADER_BYTES).read_to_end(&mut header).ok()?;
    let ms = written.duration_since(SystemTime::UNIX_EPOCH).ok()?;
    handoff_sent(&String::from_utf8_lossy(&header), session_id).then_some(ms.as_millis() as u64)
}

pub trait Herdr {
    /// One `herdr` command; the standard output.
    fn call(&self, args: &[&str]) -> std::result::Result<String, String>;
}

/// The `herdr` of PATH, with no shell and no window.
pub struct Cli;

impl Herdr for Cli {
    fn call(&self, args: &[&str]) -> std::result::Result<String, String> {
        let mut child = Command::new("herdr")
            .args(args)
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("cannot start herdr: {e}"))?;
        let end = Instant::now() + CALL;
        while !matches!(child.try_wait(), Ok(Some(_))) {
            if Instant::now() >= end {
                let _ = child.kill();
                let _ = child.wait();
                return Err("herdr did not answer in 5 s".to_string());
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let out = child.wait_with_output().map_err(|e| e.to_string())?;
        let text = String::from_utf8_lossy(&out.stdout).into_owned();
        if out.status.success() {
            return Ok(text);
        }
        let said = String::from_utf8_lossy(&out.stderr);
        Err(format!("herdr failed: {}", said.trim()))
    }
}

/// `Ok` only for a pane that herdr shows `idle` or `done`: nothing is typed into any other.
fn ready(herdr: &dyn Herdr, pane: &str) -> std::result::Result<(), String> {
    let text = herdr.call(&["pane", "get", pane])?;
    let answer: Value = serde_json::from_str(&text).map_err(|e| format!("pane get: {e}"))?;
    let result = &answer["result"];
    let state = result["pane"]["agent_status"]
        .as_str()
        .or_else(|| result["agent_status"].as_str());
    match state {
        Some("idle" | "done") => Ok(()),
        other => Err(format!("the pane is {}", other.unwrap_or("not known"))),
    }
}

fn type_line(
    herdr: &dyn Herdr,
    pane: &str,
    text: &str,
    typed: &mut dyn FnMut(),
) -> std::result::Result<(), String> {
    herdr.call(&["pane", "send-text", pane, text])?;
    typed();
    herdr.call(&["pane", "send-keys", pane, "enter"]).map(drop)
}

/// `typed` is called as soon as text has reached the pane.
pub fn send(
    herdr: &dyn Herdr,
    n: &Nudge,
    pause: &dyn Fn(),
    typed: &mut dyn FnMut(),
) -> std::result::Result<(), String> {
    let pane = n.pane.as_str();
    // The pane id is an argument of herdr: it must not read as a flag.
    if pane.starts_with('-') {
        return Err("not a pane id".to_string());
    }
    ready(herdr, pane)?;
    if n.what == What::Limit {
        return type_line(herdr, pane, "продолжай", typed);
    }
    type_line(herdr, pane, "/clear", typed)?;
    let mut look = Err(String::new());
    for _ in 0..5 {
        pause();
        look = ready(herdr, pane);
        if look.is_ok() {
            let next = "прочитай STATE.md и HANDOFF.md и продолжай";
            return type_line(herdr, pane, next, typed);
        }
    }
    look.map_err(|e| format!("after /clear: {e}"))
}

impl<S: Store, E: Executor> Core<S, E> {
    pub(super) fn nudged(&mut self, now: u64, session_id: &str, count: u32) -> Result<()> {
        // After `/clear` the old session is gone already: nothing to write.
        let Some(mut row) = self.store.session(session_id)? else {
            return Ok(());
        };
        row.info.nudged_at = Some(rfc3339(now));
        row.nudges = count;
        self.store.atomic(|s| s.put_session(&row))
    }
}

/// One round: decides over the sessions, then types with the core unlocked. `said` keeps the
/// last failure of each session, so that one that lasts is logged once.
pub fn pass<S: Store, E: Executor>(
    core: &Mutex<Core<S, E>>,
    herdr: &dyn Herdr,
    pause: &dyn Fn(),
    said: &mut BTreeMap<String, String>,
    log: &dyn Fn(&str),
) {
    let lock = || core.lock().unwrap_or_else(|e| e.into_inner());
    let rows = match lock().store.sessions() {
        Ok(rows) => rows,
        Err(e) => return log(&format!("nudge: {e}")),
    };
    let now = now_ms();
    // The files are read without the lock: a slow disk must not stop the service.
    let handoffs: BTreeMap<String, u64> = (rows.iter())
        .filter(|s| candidate(s, now))
        .filter_map(|s| {
            let written = handoff_written(&s.info.cwd, &s.info.session_id)?;
            Some((s.info.session_id.clone(), written))
        })
        .collect();
    for n in decide(&rows, &handoffs, now) {
        let mut sent = false;
        let done = send(herdr, &n, pause, &mut || {
            sent = true;
            if let Err(e) = lock().nudged(now_ms(), &n.session_id, n.count) {
                log(&format!("nudge: {e}"));
            }
        });
        let who = format!("nudge {} pane {}: {:?}", n.session_id, n.pane, n.what);
        if sent {
            log(&format!("{who} #{}", n.count));
        }
        match done {
            Ok(()) => {
                said.remove(&n.session_id);
            }
            Err(e) => {
                if said.insert(n.session_id.clone(), e.clone()).as_ref() != Some(&e) {
                    log(&format!("{who} failed: {e}"));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;

    const NOW: u64 = 1_000_000_000_000;
    const MIN: u64 = 60_000;

    fn row(id: &str, status: SessionStatus, quiet_min: u64) -> SessionRow {
        SessionRow {
            info: SessionInfo {
                session_id: id.into(),
                cwd: "C:\\w".into(),
                project: None,
                title: Some("lead-n1".into()),
                pane: Some(format!("w1:{id}")),
                status,
                hook_event: None,
                message: None,
                updated_at: rfc3339(NOW),
                last_seen: rfc3339(NOW),
                nudged_at: None,
            },
            last_ms: NOW - quiet_min * MIN,
            nudges: 0,
        }
    }

    fn limited(quiet_min: u64) -> SessionRow {
        let mut r = row("s1", SessionStatus::Error, quiet_min);
        r.info.hook_event = Some("StopFailure".into());
        r.info.message = Some("rate_limit".into());
        r
    }

    fn nudged(mut r: SessionRow, ago_min: u64, count: u32) -> SessionRow {
        r.info.nudged_at = Some(rfc3339(NOW - ago_min * MIN));
        r.nudges = count;
        r
    }

    fn got(rows: &[SessionRow], written_ago_min: Option<u64>) -> Vec<(What, u32)> {
        let files = written_ago_min.map(|m| ("s1".to_string(), NOW - m * MIN));
        let nudges = decide(rows, &files.into_iter().collect(), NOW);
        nudges.into_iter().map(|n| (n.what, n.count)).collect()
    }

    #[test]
    fn only_a_quiet_lead_with_a_pane() {
        let base = limited(10);
        assert_eq!(got(std::slice::from_ref(&base), None), [(What::Limit, 1)]);
        assert!(got(&[limited(9)], None).is_empty());
        for change in [
            (|r| r.info.title = Some("a1-implementer".into())) as fn(&mut SessionRow),
            |r| r.info.title = None,
            |r| r.info.pane = None,
            |r| r.info.status = SessionStatus::Working,
            |r| r.info.status = SessionStatus::WaitingPermission,
            |r| r.info.message = Some("server_error".into()),
        ] {
            let mut r = base.clone();
            change(&mut r);
            assert!(got(&[r.clone()], None).is_empty(), "{:?}", r.info);
        }
        // A later session of the pane owns it, whatever the old one says.
        let mut later = row("s2", SessionStatus::Started, 1);
        later.info.pane = base.info.pane.clone();
        assert!(got(&[base, later], Some(20)).is_empty());
    }

    #[test]
    fn a_handoff_and_its_repeats() {
        let idle = row("s1", SessionStatus::Idle, 11);
        assert!(got(std::slice::from_ref(&idle), None).is_empty());
        let one = |r: SessionRow, written| got(&[r], Some(written));
        assert_eq!(one(idle.clone(), 15), [(What::Handoff, 1)]);
        // It goes before the limit.
        assert_eq!(one(limited(11), 15), [(What::Handoff, 1)]);
        // Nothing happened since the nudge: again after 30 min, 48 times in all.
        assert!(one(nudged(idle.clone(), 29, 1), 50).is_empty());
        assert_eq!(one(nudged(idle.clone(), 30, 1), 50), [(What::Handoff, 2)]);
        assert!(one(nudged(idle.clone(), 30, 48), 2000).is_empty());
        // The session has worked since: the same file is not acted on, a newer one is.
        assert!(one(nudged(idle.clone(), 40, 0), 50).is_empty());
        assert_eq!(one(nudged(idle, 40, 0), 20), [(What::Handoff, 1)]);
    }

    #[test]
    fn a_limit_and_its_repeats() {
        let one = |r: SessionRow| got(&[r], None);
        assert!(one(nudged(limited(11), 29, 1)).is_empty());
        assert_eq!(one(nudged(limited(29), 30, 1)), [(What::Limit, 2)]);
        assert_eq!(one(nudged(limited(29), 30, 47)), [(What::Limit, 48)]);
        assert!(one(nudged(limited(29), 30, 48)).is_empty());
        // A limit after a turn that worked: no wait for the old nudge.
        assert_eq!(one(nudged(limited(10), 12, 0)), [(What::Limit, 1)]);
    }

    #[test]
    fn what_starts_the_count_over() {
        let known = nudged(limited(0), 0, 3);
        let report = |status, event: &str| SessionArgs {
            session_id: "s1".into(),
            cwd: "C:\\w".into(),
            project: None,
            title: None,
            pane: None,
            status,
            hook_event: Some(event.into()),
            message: None,
        };
        let count = |a: &SessionArgs, after: u64| count_after(a, Some(&known), NOW + after);
        let working = report(SessionStatus::Working, "UserPromptSubmit");
        assert_eq!(count(&working, 5_000), 3, "the echo of the nudge");
        assert_eq!(count(&working, ECHO_MS), 0);
        assert_eq!(count(&report(SessionStatus::Error, "StopFailure"), MIN), 3);
        assert_eq!(count(&report(SessionStatus::Idle, "Stop"), 5_000), 0);
    }

    #[test]
    fn the_header_of_a_handoff() {
        let head =
            "# HANDOFF h1\nhandoff_id: h1   status: SENT   old_session_id: s1   created_at: x\n";
        assert!(handoff_sent(head, "s1"));
        assert!(handoff_sent(
            "\u{feff}**status:** SENT\nold_session_id: `s1`,\n",
            "s1"
        ));
        assert!(!handoff_sent(head, "s2"));
        assert!(!handoff_sent(&head.replace("SENT", "DRAFT"), "s1"));
        assert!(!handoff_sent(
            "status: DRAFT\nold_session_id: s1\nstatus: SENT",
            "s1"
        ));
    }

    /// Answers `pane get` from a list (the last one stays) and records every call.
    struct Fake {
        states: RefCell<Vec<&'static str>>,
        calls: RefCell<Vec<String>>,
    }

    impl Herdr for Fake {
        fn call(&self, args: &[&str]) -> std::result::Result<String, String> {
            self.calls.borrow_mut().push(args.join(" "));
            if args[1] != "get" {
                return Ok(String::new());
            }
            let mut states = self.states.borrow_mut();
            let state = if states.len() > 1 {
                states.remove(0)
            } else {
                states[0]
            };
            Ok(format!(
                r#"{{"result":{{"pane":{{"agent_status":"{state}"}}}}}}"#
            ))
        }
    }

    fn sent(what: What, states: &[&'static str]) -> (bool, Vec<String>) {
        let fake = Fake {
            states: RefCell::new(states.to_vec()),
            calls: RefCell::default(),
        };
        let n = Nudge {
            session_id: "s1".into(),
            pane: "p".into(),
            what,
            count: 1,
        };
        let done = send(&fake, &n, &|| {}, &mut || {});
        let mut calls = fake.calls.into_inner();
        calls.retain(|c| !c.starts_with("pane get"));
        (done.is_ok(), calls)
    }

    #[test]
    fn typed_only_into_an_idle_pane() {
        for state in ["working", "blocked", "unknown"] {
            assert_eq!(sent(What::Limit, &[state]), (false, vec![]), "{state}");
            assert_eq!(sent(What::Handoff, &[state]), (false, vec![]), "{state}");
        }
        let limit = ["pane send-text p продолжай", "pane send-keys p enter"];
        assert_eq!(
            sent(What::Limit, &["done"]),
            (true, limit.map(String::from).to_vec())
        );
        let (ok, calls) = sent(What::Handoff, &["idle", "working", "idle"]);
        assert!(ok);
        assert_eq!(
            calls,
            [
                "pane send-text p /clear",
                "pane send-keys p enter",
                "pane send-text p прочитай STATE.md и HANDOFF.md и продолжай",
                "pane send-keys p enter",
            ]
        );
        // The pane stays busy after `/clear`: the second line is never typed.
        let (ok, calls) = sent(What::Handoff, &["idle", "working"]);
        assert!(!ok);
        assert_eq!(calls.len(), 2, "{calls:?}");
    }
}
