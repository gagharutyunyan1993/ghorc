//! Tests of what holds the service back (protocol 4.12 and 4.13): the limit of the
//! subscription, the fuse of the watch pass, the troubles of herdr, the storms and a restart.

use std::cell::{Cell, RefCell};
use std::collections::BTreeSet;
use std::sync::Mutex;

use serde_json::{Value, json};

use super::core::*;
use super::herdr::{self, Guarded, Herdr};
use super::holds;
use super::nudge::tests::Idle;
use super::react::tests::Starts;
use super::report::tests::{MIN, T0, core, report, session};
use super::store::*;
use super::store_memory::MemoryStore;
use super::store_sqlite::SqliteStore;
use super::wake;
use crate::proto::*;

const SEC: u64 = 1_000;
const HOUR: u64 = 60 * MIN;
const STALE: u64 = defaults::SESSION_TTL_S * 1000 + SEC;

const LATE: &str = "herdr did not answer in 5 s";
const GONE: &str = r#"herdr failed: {"error":{"code":"pane_not_found"},"id":"cli:pane:get"}"#;
const ODD: &str = r#"herdr failed: {"error":{"code":"weird_thing"},"id":"cli:pane:get"}"#;

/// What `herdr status server --json` says of a running server.
macro_rules! running {
    ($version:literal) => {
        concat!(
            r#"{"status":"running","running":true,"version":""#,
            $version,
            r#"","compatible":true,"endpoint_compatible":true}"#
        )
    };
}
const STOPPED: &str = r#"{"status":"not_running","running":false}"#;

/// A herdr that answers every call the same way and counts the calls.
struct Says {
    answer: Cell<std::result::Result<&'static str, &'static str>>,
    calls: Cell<u32>,
    last: RefCell<String>,
}

impl Says {
    fn new(answer: std::result::Result<&'static str, &'static str>) -> Says {
        Says {
            answer: Cell::new(answer),
            calls: Cell::new(0),
            last: RefCell::default(),
        }
    }
}

impl Herdr for Says {
    fn call(&self, args: &[&str]) -> std::result::Result<String, String> {
        self.calls.set(self.calls.get() + 1);
        *self.last.borrow_mut() = args.join(" ");
        let answer = self.answer.get();
        answer.map(str::to_string).map_err(str::to_string)
    }
}

fn send<S: Store, E: Executor>(c: &mut Core<S, E>, now: u64, cmd: &str, args: Value) -> Value {
    let frame = json!({"proto": PROTO, "id": "t-1", "cmd": cmd, "args": args});
    let out = c.handle(now, &serde_json::to_vec(&frame).unwrap());
    serde_json::from_slice(&out).unwrap()
}

fn starts<S: Store>(store: S) -> Core<S, Starts> {
    let opts = CoreOptions::default();
    Core::new(store, Starts, Box::new(NoHost), opts, T0).unwrap()
}

fn memory() -> Core<MemoryStore, Starts> {
    starts(MemoryStore::new("e", 64))
}

fn submit<S: Store>(c: &mut Core<S, Starts>, now: u64, id: &str, claude: bool) {
    submit_as(c, now, id, claude, None);
}

fn submit_as<S: Store>(
    c: &mut Core<S, Starts>,
    now: u64,
    id: &str,
    claude: bool,
    task: Option<&str>,
) {
    let mut args = json!({"project": "p", "run_id": id, "cmd": ["x"], "cwd": "C:/w",
                          "timeout_s": 36000});
    if let Some(task) = task {
        args["task"] = json!(task);
    }
    if claude {
        args["uses"] = json!([USES_CLAUDE]);
    }
    let said = send(c, now, "submit", args);
    assert_eq!(said["ok"], true, "{said}");
}

/// A run with `uses: claude` that starts at `at` and ends by itself `ran` later.
fn ran<S: Store>(c: &mut Core<S, Starts>, id: &str, at: u64, ran: u64) {
    submit(c, at, id, true);
    let outcome = Outcome::Failed { exit_code: 1 };
    c.finish("p", id, at + ran, outcome).unwrap();
}

fn record<S: Store, E: Executor>(c: &Core<S, E>, id: &str) -> RunRecord {
    c.store.run("p", id).unwrap().unwrap().rec
}

fn source<S: Store, E: Executor>(c: &Core<S, E>) -> Option<ResetSource> {
    c.store.holds().unwrap().limit.map(|l| l.source)
}

/// How often each alarm has been raised.
fn raised<S: Store, E: Executor>(c: &Core<S, E>, id: &str) -> usize {
    let events = c.store.events_after(0, usize::MAX).unwrap();
    (events.iter())
        .filter(|e| matches!(&e.body, EventBody::AlertRaised { alert } if alert.id == id))
        .count()
}

fn burns<S: Store, E: Executor>(c: &Core<S, E>, id: &str) -> bool {
    c.store.alerts().unwrap().iter().any(|a| a.id == id)
}

#[test]
fn a_screen_limit_holds_the_claude_runs_until_its_reset() {
    let mut c = memory();
    c.screen_limit(T0 + HOUR).unwrap();
    submit(&mut c, T0, "with", true);
    submit(&mut c, T0, "without", false);
    let with = record(&c, "with");
    assert_eq!(with.state, RunState::Queued);
    assert_eq!(with.wait_reason, Some(WaitReason::SubscriptionLimit));
    assert_eq!(record(&c, "without").state, RunState::Running);
    let shown = send(&mut c, T0, "status", json!({}));
    let limit = &shown["result"]["limit"];
    assert_eq!(
        (&limit["kind"], &limit["source"]),
        (&json!("subscription"), &json!("screen"))
    );
    c.tick(T0 + HOUR - 1).unwrap();
    assert_eq!(record(&c, "with").state, RunState::Queued);
    c.tick(T0 + HOUR).unwrap();
    assert_eq!(record(&c, "with").state, RunState::Running);
}

#[test]
fn two_short_runs_in_a_row_are_a_guessed_limit() {
    let mut c = memory();
    ran(&mut c, "a", T0, 5 * SEC);
    assert_eq!(source(&c), None);
    ran(&mut c, "b", T0 + 6 * SEC, 3 * SEC);
    assert_eq!(source(&c), Some(ResetSource::Guess));
    c.tick(T0 + 10 * SEC).unwrap();
    assert!(burns(&c, "subscription_limit_guess"));
    submit(&mut c, T0 + 11 * SEC, "c", true);
    let held = record(&c, "c").wait_reason;
    assert_eq!(held, Some(WaitReason::SubscriptionLimit));

    // A long run between two short ones: nothing.
    let mut c = memory();
    ran(&mut c, "a", T0, 5 * SEC);
    ran(&mut c, "b", T0 + 6 * SEC, 11 * SEC);
    ran(&mut c, "c", T0 + 20 * SEC, 5 * SEC);
    assert_eq!(source(&c), None);
}

#[test]
fn clear_takes_a_guess_and_leaves_a_screen_limit() {
    let mut c = memory();
    ran(&mut c, "a", T0, SEC);
    ran(&mut c, "b", T0 + 2 * SEC, SEC);
    let said = send(&mut c, T0 + 4 * SEC, "clear", json!({"limit": true}));
    assert_eq!(said["result"]["limit"], true, "{said}");
    assert_eq!(source(&c), None);

    c.screen_limit(T0 + HOUR).unwrap();
    let said = send(&mut c, T0 + 5 * SEC, "clear", json!({"limit": true}));
    assert_eq!(said["result"]["limit"], false, "{said}");
    assert_eq!(source(&c), Some(ResetSource::Screen));
}

/// A short run of task `task` that starts at `at`.
fn short_of(c: &mut Core<MemoryStore, Starts>, id: &str, task: &str, at: u64) {
    submit_as(c, at, id, true, Some(task));
    let outcome = Outcome::Failed { exit_code: 1 };
    c.finish("p", id, at + SEC, outcome).unwrap();
}

#[test]
fn two_short_runs_of_one_work_or_of_the_review_are_no_limit() {
    let mut c = memory();
    short_of(&mut c, "a:1", "a", T0);
    short_of(&mut c, "a:2", "a", T0 + 2 * SEC);
    assert_eq!(source(&c), None);
    short_of(&mut c, "b:1", "b", T0 + 4 * SEC);
    assert_eq!(source(&c), Some(ResetSource::Guess), "another work");

    let mut c = memory();
    short_of(&mut c, "review:x:1", "review", T0);
    short_of(&mut c, "review:y:1", "review", T0 + 2 * SEC);
    short_of(&mut c, "a:1", "a", T0 + 4 * SEC);
    short_of(&mut c, "review:z:1", "review", T0 + 6 * SEC);
    assert_eq!(source(&c), None);
}

#[test]
fn two_short_runs_more_than_ten_minutes_apart_are_no_limit() {
    let mut c = memory();
    short_of(&mut c, "a", "a", T0);
    short_of(&mut c, "b", "b", T0 + 11 * MIN);
    assert_eq!(source(&c), None);
    short_of(&mut c, "c", "c", T0 + 20 * MIN);
    assert_eq!(source(&c), Some(ResetSource::Guess), "nine minutes");
}

#[test]
fn a_later_reading_of_a_screen_replaces_also_with_an_earlier_reset() {
    let mut c = memory();
    c.screen_limit(T0 + 24 * HOUR).unwrap();
    c.screen_limit(T0 + MIN).unwrap();
    let until = c.store.holds().unwrap().limit.unwrap().until_ms;
    assert_eq!(until, T0 + MIN);
}

#[test]
fn clear_with_screen_takes_a_screen_limit_from_the_lead_only() {
    let mut c = memory();
    let worker = session("s1", "a1", Some("p1"));
    c.store.atomic(|s| s.put_session(&worker)).unwrap();
    c.screen_limit(T0 + HOUR).unwrap();
    let both = json!({"limit": true, "screen": true, "pane": "p1"});
    let said = send(&mut c, T0, "clear", both);
    assert_eq!(said["error"]["code"], "invalid_request", "{said}");
    assert_eq!(source(&c), Some(ResetSource::Screen));
    let said = send(&mut c, T0, "clear", json!({"screen": true}));
    assert_eq!(said["error"]["code"], "invalid_request", "{said}");
    let said = send(&mut c, T0, "clear", json!({"limit": true, "screen": true}));
    assert_eq!(said["result"]["limit"], true, "{said}");
    assert_eq!(source(&c), None);
}

#[test]
fn a_clock_that_went_back_stretches_neither_a_guess_nor_a_pause() {
    let mut c = memory();
    ran(&mut c, "a", T0, SEC);
    ran(&mut c, "b", T0 + 2 * SEC, SEC);
    for _ in 0..3 {
        c.herdr_called(T0, true, None).unwrap();
    }
    let back = T0 - 5 * HOUR;
    c.tick(back).unwrap();
    let until = c.store.holds().unwrap().limit.unwrap().until_ms;
    assert_eq!(until, back + HOUR);
    assert_eq!(c.herdr_paused(back + MIN - 1), Some(3));
    assert_eq!(c.herdr_paused(back + MIN), None);
}

/// Six sessions, the first `stale` of them past their time to live.
fn six(stale: usize) -> Core<MemoryStore, Idle> {
    let rows: Vec<SessionRow> = (0..6)
        .map(|i| {
            let mut r = session(&format!("s{i}"), &format!("a{i}"), Some(&format!("p{i}")));
            if i < stale {
                r.last_ms = T0 - STALE;
            }
            r
        })
        .collect();
    core(MemoryStore::new("e", 64), &rows)
}

fn lost(c: &Core<MemoryStore, Idle>) -> usize {
    let rows = c.store.sessions().unwrap();
    rows.iter().filter(|r| r.lost).count()
}

#[test]
fn a_pass_that_would_mark_most_sessions_changes_nothing() {
    let mut c = six(4);
    c.tick(T0).unwrap();
    assert_eq!(lost(&c), 0);
    assert!(burns(&c, "probe_suspect"));

    let mut c = six(2);
    c.tick(T0).unwrap();
    assert_eq!(lost(&c), 2);
    assert!(!burns(&c, "probe_suspect"));
}

#[test]
fn clear_probe_applies_one_pass() {
    let mut c = six(4);
    c.tick(T0).unwrap();
    let said = send(&mut c, T0 + SEC, "clear", json!({"probe": true}));
    assert_eq!(said["result"]["probe"], true, "{said}");
    assert_eq!(lost(&c), 4);
    assert!(!burns(&c, "probe_suspect"));
    // A day later the four are forgotten: they were marked, so the fuse does not count them.
    let later = T0 + STALE + (defaults::SESSION_LOST_KEEP_S + 1) * 1000;
    for mut row in c.store.sessions().unwrap() {
        if !row.lost {
            row.last_ms = later;
            c.store.atomic(|s| s.put_session(&row)).unwrap();
        }
    }
    c.tick(later).unwrap();
    assert_eq!(c.store.sessions().unwrap().len(), 2);
    assert!(!burns(&c, "probe_suspect"));
}

/// The sessions of a base of 2.0.14: quiet longer than their time to live and not marked.
#[test]
fn the_first_start_over_an_older_base_marks_without_a_word() {
    let mut store = MemoryStore::new("e", 64);
    for i in 0..6 {
        let mut row = session(&format!("s{i}"), &format!("a{i}"), Some(&format!("p{i}")));
        row.last_ms = if i < 5 { T0 - STALE } else { T0 };
        // Stopped long ago without a report: the silent worker of the watch pass.
        row.stopped_ms = Some(T0 - STALE);
        row.info.status = SessionStatus::Idle;
        store.atomic(|s| s.put_session(&row)).unwrap();
    }
    let opts = CoreOptions::default();
    let mut c = Core::new(store, Idle, Box::new(NoHost), opts, T0).unwrap();
    c.tick(T0 + SEC).unwrap();
    assert_eq!(lost(&c), 5);
    assert!(!burns(&c, "probe_suspect"));
    let events = c.store.events_after(0, usize::MAX).unwrap();
    let told = |e: &Event| matches!(e.body, EventBody::SessionStatus { .. });
    assert!(!events.iter().any(told), "{events:?}");
    // Only the one that lives may be reported silent.
    let reports = c.store.reports().unwrap();
    assert!(
        reports.iter().all(|r| r.info.session_id == "s5"),
        "{reports:?}"
    );
}

#[test]
fn the_fuse_rings_once_an_hour() {
    let mut c = six(4);
    c.tick(T0).unwrap();
    let ages = |c: &mut Core<MemoryStore, Idle>, last: u64| {
        for mut row in c.store.sessions().unwrap().into_iter().take(4) {
            row.last_ms = last;
            c.store.atomic(|s| s.put_session(&row)).unwrap();
        }
    };
    ages(&mut c, T0);
    c.tick(T0 + SEC).unwrap();
    assert!(!burns(&c, "probe_suspect"));
    ages(&mut c, T0 - STALE);
    c.tick(T0 + 2 * SEC).unwrap();
    assert!(!burns(&c, "probe_suspect"));
    c.tick(T0 + HOUR).unwrap();
    assert_eq!(raised(&c, "probe_suspect"), 2);
}

#[test]
fn a_lost_session_is_an_event_and_is_shown_lost() {
    let mut c = six(1);
    c.tick(T0).unwrap();
    let events = c.store.events_after(0, usize::MAX).unwrap();
    let seen = events.iter().any(|e| {
        matches!(&e.body, EventBody::SessionStatus { session_id, status, .. }
            if session_id == "s0" && *status == SessionStatus::Lost)
    });
    assert!(seen, "{events:?}");
    let shown = send(&mut c, T0 + SEC, "status", json!({}));
    let sessions = shown["result"]["sessions"].as_array().unwrap();
    let s0 = sessions.iter().find(|s| s["session_id"] == "s0").unwrap();
    assert_eq!(s0["status"], "lost");
}

#[test]
fn a_session_that_waits_for_a_limit_is_not_lost() {
    let mut c = six(1);
    let mut row = c.store.session("s0").unwrap().unwrap();
    row.info.status = SessionStatus::Error;
    row.info.message = Some("rate_limit".into());
    c.store.atomic(|s| s.put_session(&row)).unwrap();
    c.screen_limit(T0 + HOUR).unwrap();
    c.tick(T0).unwrap();
    assert_eq!(lost(&c), 0);
    c.tick(T0 + HOUR).unwrap();
    assert_eq!(lost(&c), 1);
}

/// A lead, a worker and its blocked report: one line waits for the pane of the lead.
fn line_due() -> Mutex<Core<MemoryStore, Idle>> {
    let rows = [
        session("s1", "lead-x", Some("p")),
        session("s3", "a1", Some("p3")),
    ];
    let mut c = core(MemoryStore::new("e", 64), &rows);
    report(&mut c, T0, "s3", ReportState::Blocked, "no key").unwrap();
    Mutex::new(c)
}

fn line_after(said: &'static str) -> (NudgeLineState, u32) {
    let core = line_due();
    let herdr = Says::new(Err(said));
    wake::pass(&core, &herdr, T0 + MIN, &mut BTreeSet::new(), &|_| {});
    assert!(herdr.calls.get() > 0);
    let line = core.lock().unwrap().nudge_lines().0.remove(0);
    (line.state, line.tries)
}

#[test]
fn a_gone_pane_takes_the_line_and_a_broken_link_does_not() {
    // Given up at once: a report line otherwise waits for as long as it takes.
    assert_eq!(line_after(GONE).0, NudgeLineState::GaveUp);
    assert_eq!(line_after(LATE), (NudgeLineState::Waiting, 0));
}

/// A core behind `Guarded` with a clock of its own.
macro_rules! guarded {
    ($core:ident, $herdr:ident, $now:ident, $call:ident) => {
        let $core = line_due();
        let $now = Cell::new(T0);
        let clock = || $now.get();
        let guarded = Guarded {
            inner: &$herdr,
            core: &$core,
            now: &clock,
            log: &|_| {},
        };
        let $call = || guarded.call(&["pane", "get", "p"]);
    };
}

#[test]
fn three_broken_links_open_the_breaker_and_one_probe_closes_it() {
    let herdr = Says::new(Err(LATE));
    guarded!(core, herdr, now, call);
    for _ in 0..3 {
        assert!(call().is_err());
    }
    let paused = call().unwrap_err();
    assert_eq!(herdr.calls.get(), 3, "{paused}");
    // A paused call is a broken link too: a line costs no try for it.
    assert_eq!(herdr::classify(&paused), herdr::Trouble::Link);
    // The first probe: 15 s after, and only one.
    now.set(T0 + 15 * SEC - 1);
    let _ = call();
    assert_eq!(herdr.calls.get(), 3);
    now.set(T0 + 15 * SEC);
    let _ = call();
    let _ = call();
    assert_eq!(herdr.calls.get(), 4);
    // The later ones: the backoff, never more than a minute.
    for _ in 0..8 {
        let from = now.get();
        now.set(from + 15 * SEC - 1);
        let before = herdr.calls.get();
        let _ = call();
        assert_eq!(herdr.calls.get(), before);
        now.set(from + MIN);
        let _ = call();
        assert_eq!(herdr.calls.get(), before + 1);
    }
    // A probe that is answered closes it, and the version is asked at once.
    now.set(now.get() + MIN);
    herdr.answer.set(Ok(running!("0.9.6")));
    let before = herdr.calls.get();
    assert!(call().is_ok());
    assert_eq!(herdr.calls.get(), before + 2);
    assert_eq!(*herdr.last.borrow(), "status server --json");
    assert!(!core.lock().unwrap().may_press(), "the new version");
    assert!(call().is_ok());
    assert_eq!(herdr.calls.get(), before + 3);
}

#[test]
fn an_answer_that_is_an_error_is_no_broken_link() {
    let herdr = Says::new(Err("herdr failed: no such option"));
    guarded!(core, herdr, now, call);
    for _ in 0..7 {
        let _ = call();
    }
    assert_eq!(herdr.calls.get(), 7);
    assert_eq!(core.lock().unwrap().herdr_paused(now.get()), None);
}

#[test]
fn a_breaker_open_for_two_minutes_rings_once() {
    let herdr = Says::new(Err(LATE));
    guarded!(core, herdr, now, call);
    let tick = || core.lock().unwrap().tick(now.get()).unwrap();
    for _ in 0..3 {
        let _ = call();
    }
    now.set(T0 + 2 * MIN - 1);
    tick();
    assert!(!burns(&core.lock().unwrap(), "herdr_failing"));
    now.set(T0 + 2 * MIN);
    tick();
    assert!(burns(&core.lock().unwrap(), "herdr_failing"));
    let shown = send(&mut core.lock().unwrap(), now.get(), "status", json!({}));
    let since = &shown["result"]["herdr"]["failing_since"];
    assert_eq!(since, &json!(super::check::rfc3339(T0)), "{shown}");
    for _ in 0..3 {
        now.set(now.get() + MIN);
        let _ = call();
        tick();
    }
    assert_eq!(raised(&core.lock().unwrap(), "herdr_failing"), 1);
    now.set(now.get() + MIN);
    herdr.answer.set(Ok(""));
    assert!(call().is_ok());
    tick();
    assert!(!burns(&core.lock().unwrap(), "herdr_failing"));
}

#[test]
fn the_version_is_asked_every_ten_minutes_and_not_right_after_the_breaker_opens() {
    let core = Mutex::new(memory());
    let herdr = Says::new(Ok(running!("0.9.5")));
    let pass = |now: u64| herdr::version_pass(&core, &herdr, now, &|_| {});
    pass(T0);
    pass(T0 + 10 * MIN - 1);
    assert_eq!(herdr.calls.get(), 1);
    herdr.answer.set(Ok(running!("0.9.6")));
    pass(T0 + 10 * MIN);
    assert_eq!(herdr.calls.get(), 2);
    assert!(!core.lock().unwrap().may_press());
    for _ in 0..3 {
        let mut c = core.lock().unwrap();
        c.herdr_called(T0 + 10 * MIN, true, None).unwrap();
    }
    pass(T0 + 10 * MIN + 15 * SEC - 1);
    assert_eq!(herdr.calls.get(), 2);
}

#[test]
fn an_open_breaker_with_nothing_to_call_is_closed_by_the_version() {
    let herdr = Says::new(Err(LATE));
    guarded!(core, herdr, now, call);
    let pass = |now: u64| herdr::version_pass(&core, &herdr, now, &|_| {});
    for _ in 0..3 {
        let _ = call();
    }
    // Nothing before the probe is due.
    let due = T0 + 15 * SEC;
    core.lock().unwrap().version_asked = Some(T0);
    pass(due - 1);
    assert_eq!(herdr.calls.get(), 3);
    // Not answered: a failure like any other, and the next probe is put off.
    pass(due);
    pass(due + SEC);
    assert_eq!(herdr.calls.get(), 4);
    assert_eq!(core.lock().unwrap().store.holds().unwrap().herdr.fails, 4);
    herdr.answer.set(Ok(running!("0.9.5")));
    let later = due + MIN;
    pass(later);
    assert_eq!(herdr.calls.get(), 5);
    assert_eq!(*herdr.last.borrow(), "status server --json");
    let mut c = core.lock().unwrap();
    c.tick(later + HOUR).unwrap();
    assert_eq!(c.store.holds().unwrap().herdr.fails, 0);
    assert!(!burns(&c, "herdr_failing"));
}

#[test]
fn a_version_not_answered_at_the_start_is_asked_again_and_gets_no_key() {
    let core = Mutex::new(memory());
    let herdr = Says::new(Err(LATE));
    let pass = |now: u64| herdr::version_pass(&core, &herdr, now, &|_| {});
    pass(T0);
    assert!(!core.lock().unwrap().may_press());
    pass(T0 + 250);
    pass(T0 + 500);
    assert_eq!(herdr.calls.get(), 3);
    // Still nothing: not on every cycle any more.
    pass(T0 + 750);
    assert_eq!(herdr.calls.get(), 3);
    assert!(!core.lock().unwrap().may_press());
    herdr.answer.set(Ok(running!("0.9.5")));
    pass(T0 + 500 + 15 * SEC);
    assert_eq!(herdr.calls.get(), 4);
    assert!(core.lock().unwrap().may_press());
}

#[test]
fn a_server_that_was_not_reached_leaves_the_version() {
    for answer in [
        Ok(STOPPED),
        Err("herdr failed: server is not running"),
        Ok("herdr 0.9.6"),
    ] {
        let core = Mutex::new(memory());
        let ask = |says: &Says| herdr::check_version(&core, says, T0, &|_| {});
        ask(&Says::new(Ok(running!("0.9.5"))));
        for _ in 0..3 {
            ask(&Says::new(answer));
        }
        let c = core.lock().unwrap();
        assert!(c.may_press(), "{answer:?}");
        assert!(c.herdr_paused(T0).is_some(), "{answer:?}");
    }
}

#[test]
fn a_probe_of_a_stopped_server_keeps_the_breaker_open() {
    let core = Mutex::new(memory());
    let herdr = Says::new(Ok(STOPPED));
    for step in 0..16 {
        let now = T0 + step * 15 * SEC;
        herdr::version_pass(&core, &herdr, now, &|_| {});
        core.lock().unwrap().tick(now).unwrap();
    }
    let c = core.lock().unwrap();
    assert!(c.store.holds().unwrap().herdr.fails > holds::FAILS);
    assert!(burns(&c, "herdr_failing"));
    assert_eq!(raised(&c, "herdr_failing"), 1);
}

#[test]
fn a_version_that_cannot_be_read_is_not_verified() {
    let incompatible =
        r#"{"running":true,"version":"0.9.5","compatible":true,"endpoint_compatible":false}"#;
    let old = r#"{"running":true,"version":"0.9.5","compatible":false,"endpoint_compatible":true}"#;
    let nameless = r#"{"running":true,"compatible":true,"endpoint_compatible":true}"#;
    for answer in [incompatible, old, nameless] {
        let core = Mutex::new(memory());
        herdr::check_version(&core, &Says::new(Ok(running!("0.9.5"))), T0, &|_| {});
        // No answer changes nothing.
        herdr::check_version(&core, &Says::new(Err(LATE)), T0, &|_| {});
        assert!(core.lock().unwrap().may_press());
        herdr::check_version(&core, &Says::new(Ok(answer)), T0, &|_| {});
        let mut c = core.lock().unwrap();
        assert!(!c.may_press(), "{answer:?}");
        let list = json!({"herdr_verified": ["0.9.5", "unknown"]});
        send(&mut c, T0, "set_screen", list);
        assert!(!c.may_press(), "{answer:?}");
        c.tick(T0).unwrap();
        c.tick(T0 + SEC).unwrap();
        assert_eq!(raised(&c, "herdr_unverified:unknown"), 1);
    }
}

#[test]
fn an_unknown_code_is_logged_once_and_is_no_failure() {
    let core = line_due();
    let herdr = Says::new(Err(ODD));
    let logged = RefCell::new(Vec::new());
    let log = |m: &str| logged.borrow_mut().push(m.to_string());
    let guarded = Guarded {
        inner: &herdr,
        core: &core,
        now: &|| T0,
        log: &log,
    };
    for _ in 0..7 {
        let _ = guarded.call(&["pane", "get", "p"]);
    }
    assert_eq!(herdr.calls.get(), 7);
    assert_eq!(logged.borrow().len(), 1, "{:?}", logged.borrow());
}

#[test]
fn an_unverified_version_rings_once() {
    let core = Mutex::new(memory());
    herdr::check_version(
        &core,
        &Says::new(Ok(concat!(running!("0.9.6"), "\n"))),
        T0,
        &|_| {},
    );
    let mut c = core.lock().unwrap();
    c.tick(T0).unwrap();
    assert!(burns(&c, "herdr_unverified:0.9.6"));
    assert!(!c.may_press());
    let shown = send(&mut c, T0, "status", json!({}));
    let herdr = &shown["result"]["herdr"];
    assert_eq!(
        (&herdr["version"], &herdr["verified"]),
        (&json!("0.9.6"), &json!(false))
    );
    let mut verify = |now: u64, list: Value| {
        let said = send(&mut c, now, "set_screen", json!({"herdr_verified": list}));
        assert_eq!(said["ok"], true, "{said}");
        c.tick(now).unwrap();
        (c.may_press(), burns(&c, "herdr_unverified:0.9.6"))
    };
    assert_eq!(verify(T0 + SEC, json!(["0.9.5", "0.9.6"])), (true, false));
    assert_eq!(verify(T0 + 2 * SEC, json!(["0.9.5"])), (false, false));
    assert_eq!(raised(&c, "herdr_unverified:0.9.6"), 1);
}

fn expect<S: Store, E: Executor>(c: &mut Core<S, E>, now: u64, pane: &str) -> Value {
    let args = json!({"pane": pane, "cwd": "C:/w", "title": "a9"});
    send(c, now, "expect", args)
}

#[test]
fn three_expects_of_one_title_are_a_storm() {
    let mut c = memory();
    for (n, pane) in ["p1", "p2", "p3"].into_iter().enumerate() {
        let said = expect(&mut c, T0 + n as u64 * MIN, pane);
        assert_eq!(said["ok"], true, "{said}");
    }
    assert!(burns(&c, "spawn_storm:a9"));
    let refused = expect(&mut c, T0 + 3 * MIN, "p4");
    assert_eq!(refused["error"]["code"], "conflict", "{refused}");
    let said = send(&mut c, T0 + 4 * MIN, "clear", json!({"storm": "a9"}));
    assert_eq!(said["result"]["storm"], true, "{said}");
    assert!(!burns(&c, "spawn_storm:a9"));
    assert_eq!(expect(&mut c, T0 + 5 * MIN, "p4")["ok"], true);
}

#[test]
fn a_repeated_expect_is_one_start() {
    let mut c = memory();
    for n in 0..4 {
        let said = expect(&mut c, T0 + n * SEC, "p1");
        assert_eq!(said["ok"], true, "{said}");
    }
    assert!(!burns(&c, "spawn_storm:a9"));
}

#[test]
fn a_restart_keeps_what_holds_and_rings_nothing_twice() {
    let dir = std::env::temp_dir().join(format!("ghorc-holds-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("ghorc.db");
    let _ = std::fs::remove_file(&db);
    let open = || SqliteStore::open(&db, 64, T0).unwrap();
    let ids = [
        "subscription_limit_guess",
        "probe_suspect",
        "herdr_unverified:0.9.6",
        "herdr_failing",
        "spawn_storm:a9",
    ];
    {
        let mut c = starts(open());
        ran(&mut c, "a", T0, SEC);
        ran(&mut c, "b", T0 + 2 * SEC, SEC);
        for i in 0..6 {
            let mut row = session(&format!("s{i}"), &format!("a{i}"), None);
            row.last_ms = T0 - STALE;
            c.store.atomic(|s| s.put_session(&row)).unwrap();
        }
        for pane in ["p1", "p2", "p3"] {
            expect(&mut c, T0 + 4 * SEC, pane);
        }
        let core = Mutex::new(c);
        herdr::check_version(&core, &Says::new(Ok(running!("0.9.6"))), T0, &|_| {});
        let late = Says::new(Err(LATE));
        let guarded = Guarded {
            inner: &late,
            core: &core,
            now: &|| T0 + 4 * SEC,
            log: &|_| {},
        };
        for _ in 0..5 {
            let _ = guarded.call(&["pane", "get", "p"]);
        }
        let mut c = core.lock().unwrap();
        // The alarm of herdr rings after two minutes of an open breaker.
        c.tick(T0 + 3 * MIN).unwrap();
        for id in ids {
            assert_eq!(raised(&c, id), 1, "{id}");
        }
    }
    let mut c = starts(open());
    assert_eq!(c.herdr_paused(T0 + 6 * SEC), Some(3));
    c.tick(T0 + 3 * MIN + SEC).unwrap();
    for id in ids {
        assert!(burns(&c, id), "{id}");
        assert_eq!(raised(&c, id), 1, "{id}");
    }
    assert_eq!(source(&c), Some(ResetSource::Guess));
    let refused = expect(&mut c, T0 + 3 * MIN + SEC, "p4");
    assert_eq!(refused["error"]["code"], "conflict", "{refused}");
    drop(c);
    let _ = std::fs::remove_dir_all(&dir);
}
