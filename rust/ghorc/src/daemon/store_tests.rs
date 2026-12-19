//! One suite for both stores (`both!`), then what only SQLite can show: WAL, a reopened
//! database, and a process that is killed at every write point.

use std::cell::Cell;
use std::io::Write;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};

use super::check::rfc3339;
use super::store::*;
use super::store_memory::MemoryStore;
use super::store_sqlite::{CRASH_AT, CRASH_EXIT_CODE, SqliteStore};
use crate::proto::*;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub(super) struct TempDir(pub(super) PathBuf);

impl TempDir {
    pub(super) fn new() -> TempDir {
        static N: AtomicU32 = AtomicU32::new(0);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        let name = format!(
            "ghorc-store-{}-{}-{nanos}",
            std::process::id(),
            N.fetch_add(1, Ordering::SeqCst)
        );
        let dir = std::env::temp_dir().join(name);
        std::fs::create_dir_all(&dir).unwrap();
        TempDir(dir)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub(super) fn rec(project: &str, run_id: &str) -> RunRecord {
    RunRecord {
        project: project.into(),
        run_id: run_id.into(),
        task: Some("task".into()),
        cmd: vec!["mock:sleep".into(), "1".into()],
        cwd: "C:\\work".into(),
        slot: SlotClass::Normal,
        priority: 0,
        limits: Limits::default().effective(),
        timeout_s: 60,
        start_within_s: None,
        silence_s: 600,
        uses: Vec::new(),
        fingerprint: format!("fp-{run_id}"),
        state: RunState::Queued,
        wait_reason: None,
        silent: false,
        silent_since: None,
        outcome: None,
        submitted_at: rfc3339(0),
        started_at: None,
        deadline_at: None,
        finished_at: None,
        cancel_requested_at: None,
        pid: None,
        peak_memory_mib: None,
        peak_processes: None,
        memory_mib: None,
        processes: None,
        cpu_percent: None,
        log: LogInfo {
            stdout_bytes: 0,
            stderr_bytes: 0,
            truncated: false,
        },
    }
}

fn submit<S: Store>(s: &mut S, run_id: &str) -> bool {
    s.submit_run(rec("p", run_id), None, None).unwrap() == Submit::Created
}

fn row<S: Store>(s: &S, run_id: &str) -> RunRow {
    s.run("p", run_id).unwrap().expect("run is stored")
}

fn kinds<S: Store>(s: &S) -> Vec<String> {
    let events = s.events_after(0, usize::MAX).unwrap();
    let kind = |e: &Event| {
        serde_json::to_value(e).unwrap()["kind"]
            .as_str()
            .unwrap()
            .to_string()
    };
    events.iter().map(kind).collect()
}

fn alert(id: &str) -> Alert {
    Alert {
        id: id.into(),
        kind: AlertKind::QueueStuck,
        since: rfc3339(0),
        project: None,
        run_id: None,
        message: "stuck".into(),
        notified: None,
        acked: None,
    }
}

fn lease(key: &str, order: u64) -> LeaseRow {
    let lease = Lease {
        key: key.into(),
        class: SlotClass::Heavy,
        label: "cargo test".into(),
        pid: 10,
        pid_created_at: 5,
        priority: 0,
        state: LeaseState::Waiting,
        wait_reason: None,
        requested_at: rfc3339(0),
        granted_at: None,
    };
    LeaseRow { lease, order }
}

// ---------------------------------------------------------------- the common suite

type Make<'a, S> = &'a dyn Fn(usize) -> S;

fn keys_stay_taken<S: Store>(make: Make<S>) {
    let mut s = make(100);
    assert!(submit(&mut s, "a"));
    assert!(!submit(&mut s, "a"), "a taken key is refused");
    let key = s.key("p", "a").unwrap().unwrap();
    assert_eq!(key.state(), KeyState::Run);
    assert_eq!(key.fingerprint.as_deref(), Some("fp-a"));
    assert!(s.close_key("p", "z", 5).unwrap());
    assert!(
        !s.close_key("p", "z", 9).unwrap(),
        "closing twice changes nothing"
    );
    let closed = s.key("p", "z").unwrap().unwrap();
    assert_eq!(
        (closed.state(), closed.closed_at_ms),
        (KeyState::Closed, Some(5))
    );
    assert!(!submit(&mut s, "z"), "a closed key takes no run");
    assert!(
        !s.close_key("p", "a", 1).unwrap(),
        "a key with a run is not closed"
    );
    assert!(s.run("p", "z").unwrap().is_none());
}

fn start_order<S: Store>(make: Make<S>) {
    let mut s = make(100);
    let env = EnvSpec {
        inherit: vec!["PATH".into()],
        ..Default::default()
    };
    assert_eq!(
        s.submit_run(rec("p", "a"), Some(env.clone()), None)
            .unwrap(),
        Submit::Created
    );
    assert_eq!(row(&s, "a").env, Some(env));
    assert!(
        s.set_wait_reason("p", "a", WaitReason::MachineSlots, 10)
            .unwrap()
    );
    assert!(
        !s.set_wait_reason("p", "a", WaitReason::HeavySlot, 11)
            .unwrap()
    );
    assert_eq!(row(&s, "a").rec.wait_reason, Some(WaitReason::HeavySlot));
    assert!(
        !s.mark_running("p", "a", 12, 1, "D").unwrap(),
        "not from queued"
    );
    assert!(s.begin_start("p", "a").unwrap());
    assert!(!s.begin_start("p", "a").unwrap(), "a run starts once");
    let r = row(&s, "a");
    assert_eq!(
        (r.rec.state, r.rec.wait_reason, r.expire_at_ms),
        (RunState::Starting, None, None)
    );
    assert!(s.mark_running("p", "a", 20, 4242, "D").unwrap());
    assert!(!s.mark_running("p", "a", 21, 1, "D").unwrap());
    let r = row(&s, "a");
    assert_eq!(
        (r.rec.pid, r.rec.started_at),
        (Some(4242), Some(rfc3339(20)))
    );
    let done = s.finish_run("p", "a", 30, Outcome::Succeeded).unwrap();
    assert_eq!(done, Some(Outcome::Succeeded));
    assert_eq!(
        s.finish_run("p", "a", 31, Outcome::Failed { exit_code: 1 })
            .unwrap(),
        None
    );
    let r = row(&s, "a");
    assert_eq!(
        r.rec.outcome,
        Some(Outcome::Succeeded),
        "the first outcome stays"
    );
    assert_eq!(
        (r.rec.state, r.finished_ms, r.env),
        (RunState::Finished, Some(30), None)
    );
    assert_eq!(kinds(&s), ["run_queued", "run_started", "run_finished"]);
    assert!(
        !s.begin_start("p", "a").unwrap(),
        "a finished run does not start"
    );
    assert!(!s.begin_start("p", "nope").unwrap());
}

fn cancel_is_first<S: Store>(make: Make<S>) {
    let mut s = make(100);
    submit(&mut s, "a");
    assert!(
        !s.request_cancel("p", "a", 5, None).unwrap(),
        "a queued run is finished directly"
    );
    s.begin_start("p", "a").unwrap();
    s.mark_running("p", "a", 10, 7, "D").unwrap();
    assert!(s.request_cancel("p", "a", 30, Some("stop".into())).unwrap());
    assert!(
        !s.request_cancel("p", "a", 31, Some("again".into()))
            .unwrap()
    );
    let late = s.finish_run("p", "a", 40, Outcome::Succeeded).unwrap();
    let cancelled = Outcome::Cancelled {
        reason: Some("stop".into()),
    };
    assert_eq!(
        late,
        Some(cancelled.clone()),
        "cancel written first beats the exit"
    );
    assert_eq!(row(&s, "a").rec.cancel_requested_at, Some(rfc3339(30)));
    assert_eq!(
        kinds(&s),
        ["run_started", "run_cancel_requested", "run_finished"]
    );
    submit(&mut s, "b");
    s.begin_start("p", "b").unwrap();
    s.request_cancel("p", "b", 50, None).unwrap();
    let failed = Outcome::StartFailed {
        code: StartFailure::CreateFailed,
        message: "x".into(),
    };
    let got = s.finish_run("p", "b", 51, failed).unwrap();
    assert_eq!(got, Some(Outcome::Cancelled { reason: None }));
}

fn events_are_gapless<S: Store>(make: Make<S>) {
    let mut s = make(3);
    assert_eq!((s.oldest_seq().unwrap(), s.latest_seq().unwrap()), (1, 0));
    for i in 1..=5 {
        let body = EventBody::DaemonState {
            state: DaemonState::Running,
        };
        assert_eq!(s.emit(i, body).unwrap(), i);
    }
    assert_eq!((s.oldest_seq().unwrap(), s.latest_seq().unwrap()), (3, 5));
    let seqs = |after, limit| -> Vec<u64> {
        s.events_after(after, limit)
            .unwrap()
            .iter()
            .map(|e| e.seq)
            .collect()
    };
    assert_eq!(seqs(0, 100), [3, 4, 5], "the window keeps the newest");
    assert_eq!(
        (seqs(3, 100), seqs(0, 1), seqs(5, 9)),
        (vec![4, 5], vec![3], vec![])
    );
}

fn atomic_undoes_everything<S: Store>(make: Make<S>) {
    let mut s = make(100);
    let failing = s.atomic(|s| {
        s.submit_run(rec("p", "a"), None, None)?;
        s.emit(
            1,
            EventBody::DaemonState {
                state: DaemonState::Draining,
            },
        )?;
        s.put_alert(&alert("x"))?;
        Err::<(), _>(StoreError("no".into()))
    });
    assert!(failing.is_err());
    assert!(s.run("p", "a").unwrap().is_none() && s.key("p", "a").unwrap().is_none());
    assert_eq!((s.latest_seq().unwrap(), s.alerts().unwrap().len()), (0, 0));
    let nested = s.atomic(|s| {
        s.submit_run(rec("p", "a"), None, None)?;
        let inner = s.atomic(|s| {
            s.submit_run(rec("p", "b"), None, None)?;
            Err::<(), _>(StoreError("inner".into()))
        });
        assert!(inner.is_err());
        Ok(())
    });
    assert!(
        nested.is_ok() && s.run("p", "a").unwrap().is_some() && s.run("p", "b").unwrap().is_none()
    );
    let caught = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = s.atomic(|s| -> Result<()> {
            s.submit_run(rec("p", "c"), None, None)?;
            panic!("boom");
        });
    }));
    assert!(
        caught.is_err() && s.run("p", "c").unwrap().is_none(),
        "a panic undoes the writes"
    );
}

fn restart_pass<S: Store>(make: Make<S>) {
    let mut s = make(100);
    for id in ["a", "b", "c", "d", "e", "f"] {
        let mut r = rec("p", id);
        // "a" has no deadline; "b" is due at 5000, "c" at 8000.
        r.start_within_s = (id != "a").then_some(5);
        r.submitted_at = rfc3339(if id == "c" { 3000 } else { 0 });
        s.submit_run(r, None, None).unwrap();
    }
    for id in ["d", "e", "f"] {
        s.begin_start("p", id).unwrap();
    }
    s.mark_running("p", "e", 10, 1, "D").unwrap();
    s.mark_running("p", "f", 10, 2, "D").unwrap();
    s.finish_run("p", "f", 20, Outcome::Succeeded).unwrap();
    let start = s.start_daemon(6000, 0).unwrap();
    assert_eq!(
        start,
        DaemonStart {
            start_no: 1,
            interrupted: 2,
            expired: 1
        }
    );
    let state = |id| (row(&s, id).rec.state, row(&s, id).rec.outcome);
    assert_eq!(state("a").0, RunState::Queued);
    assert_eq!(
        state("c").0,
        RunState::Queued,
        "a queued run not yet expired stays"
    );
    assert_eq!(state("b").1, Some(Outcome::Expired { start_within_s: 5 }));
    let restart = Outcome::Interrupted {
        reason: InterruptReason::DaemonRestart,
    };
    let stopped = Outcome::Interrupted {
        reason: InterruptReason::DaemonStopped,
    };
    assert_eq!(
        state("d").1,
        Some(restart),
        "starting: the process may exist"
    );
    assert_eq!(state("e").1, Some(stopped));
    assert_eq!(state("f").1, Some(Outcome::Succeeded));
    assert_eq!(row(&s, "d").rec.finished_at, Some(rfc3339(6000)));
    let tail = kinds(&s).split_off(kinds(&s).len() - 3);
    assert_eq!(tail, ["run_finished"; 3]);
    assert!(
        !s.begin_start("p", "d").unwrap(),
        "no second start of an interrupted run"
    );
    assert_eq!(s.restarts_24h(6000).unwrap(), 0, "the first start");
    assert_eq!(
        s.start_daemon(7000, 0).unwrap(),
        DaemonStart {
            start_no: 2,
            interrupted: 0,
            expired: 0
        }
    );
    assert_eq!(s.restarts_24h(7000).unwrap(), 1, "no drain before it");
}

fn drain<S: Store>(s: &mut S, at_ms: u64) {
    let state = DaemonState::Draining;
    s.emit(at_ms, EventBody::DaemonState { state }).unwrap();
}

fn a_start_before_the_logon_is_no_crash<S: Store>(make: Make<S>) {
    let mut s = make(100);
    s.start_daemon(1000, 0).unwrap();
    s.start_daemon(9000, 5000).unwrap();
    assert_eq!(s.restarts_24h(9000).unwrap(), 0);
}

fn only_crashes_are_counted<S: Store>(make: Make<S>) {
    let mut s = make(100);
    // (moment of the start, moment of the logon) -> crashes afterwards.
    let start = |s: &mut S, at, boot| {
        s.start_daemon(at, boot).unwrap();
        s.restarts_24h(at).unwrap()
    };
    assert_eq!(start(&mut s, 1000, 0), 0, "the first start");
    drain(&mut s, 1500);
    assert_eq!(start(&mut s, 2000, 0), 0, "after a drain");
    assert_eq!(
        start(&mut s, 3000, 0),
        1,
        "the drain of an older instance does not count"
    );
    assert_eq!(start(&mut s, 9000, 5000), 1, "started before the logon");
    assert_eq!(start(&mut s, 10_000, 5000), 2, "no drain since the logon");
    assert_eq!(s.restarts_24h(3001 + START_KEEP_MS).unwrap(), 1);
    assert_eq!(s.restarts_24h(10_001 + START_KEEP_MS).unwrap(), 0);
}

fn prune_keeps_keys<S: Store>(make: Make<S>) {
    let mut s = make(100);
    let now = 5_000 + KEEP_MS;
    for (id, at) in [("old", 4_999), ("edge", now - KEEP_MS), ("new", now - 10)] {
        submit(&mut s, id);
        s.finish_run("p", id, at, Outcome::Cancelled { reason: None })
            .unwrap();
    }
    submit(&mut s, "live");
    s.close_key("p", "gone", 4_000).unwrap();
    s.close_key("p", "fresh", now - 5).unwrap();
    assert_eq!(s.prune(now).unwrap(), Pruned { runs: 1, keys: 1 });
    assert!(s.run("p", "old").unwrap().is_none());
    let key = s.key("p", "old").unwrap().unwrap();
    assert_eq!(
        (key.state(), key.fingerprint.as_deref()),
        (KeyState::Pruned, Some("fp-old"))
    );
    assert!(!submit(&mut s, "old"), "a pruned key is never free");
    for kept in ["edge", "new", "live"] {
        assert!(s.run("p", kept).unwrap().is_some(), "{kept}");
    }
    assert_eq!(
        s.key("p", "gone").unwrap().unwrap().state(),
        KeyState::Pruned
    );
    assert_eq!(
        s.key("p", "fresh").unwrap().unwrap().state(),
        KeyState::Closed
    );
    assert_eq!(s.prune(now).unwrap(), Pruned::default());
}

fn queries<S: Store>(make: Make<S>) {
    let mut s = make(100);
    submit(&mut s, "a");
    submit(&mut s, "b");
    s.submit_run(rec("q", "c"), None, None).unwrap();
    s.finish_run("p", "b", 1, Outcome::Succeeded).unwrap();
    let ids = |q: RunQuery| -> Vec<String> {
        s.query_runs(&q)
            .unwrap()
            .iter()
            .map(|r| r.rec.run_id.clone())
            .collect()
    };
    assert_eq!(ids(RunQuery::ALL), ["a", "b", "c"]);
    let newest = RunQuery {
        newest_first: true,
        ..RunQuery::ALL
    };
    assert_eq!(ids(newest), ["c", "b", "a"]);
    assert_eq!(ids(RunQuery { limit: 2, ..newest }), ["c", "b"]);
    assert_eq!(
        ids(RunQuery {
            project: Some("p"),
            ..RunQuery::ALL
        }),
        ["a", "b"]
    );
    let queued = [RunState::Queued];
    assert_eq!(
        ids(RunQuery {
            states: Some(&queued),
            ..RunQuery::ALL
        }),
        ["a", "c"]
    );
    assert!(
        ids(RunQuery {
            states: Some(&[]),
            ..RunQuery::ALL
        })
        .is_empty()
    );
    assert_eq!(s.count_runs(RunState::Queued).unwrap(), 2);
    let (a, b) = (row(&s, "a").order, row(&s, "b").order);
    assert!(a < b && b < s.next_order().unwrap());
}

fn documents<S: Store>(make: Make<S>) {
    let mut s = make(100);
    let (first, second) = (s.next_order().unwrap(), s.next_order().unwrap());
    s.atomic(|s| s.put_lease(&lease("z", first))).unwrap();
    s.atomic(|s| s.put_lease(&lease("a", second))).unwrap();
    let keys: Vec<String> = s
        .leases()
        .unwrap()
        .iter()
        .map(|l| l.lease.key.clone())
        .collect();
    assert_eq!(keys, ["z", "a"], "leases come in arrival order");
    assert!(s.atomic(|s| s.remove_lease("z")).unwrap());
    assert!(!s.atomic(|s| s.remove_lease("z")).unwrap());
    assert!(s.lease("z").unwrap().is_none() && s.lease("a").unwrap().is_some());
    let engine = EngineRow {
        project: "p".into(),
        engine: Some("e".into()),
        interval_s: 30,
        last_ms: 7,
        ready: 2,
        running: 1,
        stopping: false,
    };
    s.atomic(|s| s.put_engine(&engine)).unwrap();
    assert_eq!(s.engines().unwrap(), std::slice::from_ref(&engine));
    let info = SessionInfo {
        session_id: "s1".into(),
        cwd: "C:\\w".into(),
        project: None,
        title: None,
        pane: None,
        status: SessionStatus::Working,
        hook_event: None,
        message: None,
        updated_at: rfc3339(1),
        last_seen: rfc3339(2),
        nudged_at: None,
        limit: None,
        ladder: None,
    };
    let row = SessionRow {
        info,
        last_ms: 2,
        nudges: 0,
        prompt_ms: None,
        limit: None,
        limit_runs: 0,
        stopped_ms: None,
        reported_ms: None,
        done_ms: None,
        terminal: None,
        lost: false,
        ladder: None,
        idle_since_ms: None,
    };
    s.atomic(|s| s.put_session(&row)).unwrap();
    assert_eq!(s.session("s1").unwrap().unwrap().last_ms, 2);
    assert!(s.atomic(|s| s.remove_session("s1")).unwrap() && s.sessions().unwrap().is_empty());
    assert!(s.atomic(|s| s.remove_engine("p")).unwrap() && s.engine("p").unwrap().is_none());
    assert!(s.raise_alert(&alert("a1"), 5).unwrap());
    assert!(!s.raise_alert(&alert("a1"), 6).unwrap());
    assert!(s.clear_alert("a1", 7).unwrap() && !s.clear_alert("a1", 8).unwrap());
    assert_eq!(kinds(&s), ["alert_raised", "alert_cleared"]);
}

fn emit_leaves_no_gap<S: Store>(make: Make<S>) {
    let body = || EventBody::DaemonState {
        state: DaemonState::Running,
    };
    let mut s = make(100);
    assert_eq!(s.emit(1, body()).unwrap(), 1);
    // The counter moves, then the event cannot be stored: nothing of it may stay.
    FAIL_PUSH_EVENT.set(true);
    assert!(s.emit(2, body()).is_err());
    let late = Event {
        seq: 9,
        at: rfc3339(2),
        body: body(),
    };
    assert!(s.push_event(&late).is_err());
    FAIL_PUSH_EVENT.set(false);
    assert_eq!(s.latest_seq().unwrap(), 1, "the counter did not move");
    assert_eq!(s.emit(3, body()).unwrap(), 2);
    let events = s.events_after(0, 100).unwrap();
    let seqs: Vec<u64> = events.iter().map(|e| e.seq).collect();
    assert_eq!(seqs, [1, 2], "no hole in seq");
    // The same through a domain method: a failed run_started leaves the run `starting`.
    submit(&mut s, "a");
    s.begin_start("p", "a").unwrap();
    FAIL_PUSH_EVENT.set(true);
    assert!(s.mark_running("p", "a", 4, 1, "D").is_err());
    FAIL_PUSH_EVENT.set(false);
    assert_eq!(row(&s, "a").rec.state, RunState::Starting);
    assert_eq!(s.latest_seq().unwrap(), 2);
}

fn queue_expiry_is_computed<S: Store>(make: Make<S>) {
    let mut s = make(100);
    let mut put = |id: &str, within: Option<u64>, at: u64| {
        let mut r = rec("p", id);
        r.start_within_s = within;
        r.submitted_at = rfc3339(at);
        s.submit_run(r, None, None).unwrap();
        row(&s, id).expire_at_ms
    };
    let cap = START_WITHIN_CAP_S * 1000;
    assert_eq!(
        put("a", Some(1), 1000),
        Some(2000),
        "submitted_at + start_within_s"
    );
    assert_eq!(put("b", None, 1000), None, "no start_within_s: no deadline");
    assert_eq!(put("c", Some(0), 1000), Some(1000));
    assert_eq!(
        put("d", Some(u64::MAX), 1000),
        Some(1000 + cap),
        "seven days at most"
    );
    assert_eq!(put("e", Some(START_WITHIN_CAP_S), 5), Some(5 + cap));
    // The case of the review: a deadline of one second is honoured after a restart.
    let start = s.start_daemon(2000, 0).unwrap();
    assert_eq!(start.expired, 2, "a and c");
    assert_eq!(
        row(&s, "a").rec.outcome,
        Some(Outcome::Expired { start_within_s: 1 })
    );
    assert_eq!(row(&s, "b").rec.state, RunState::Queued);
    assert_eq!(row(&s, "d").rec.state, RunState::Queued);
    let mut bad = rec("p", "f");
    bad.start_within_s = Some(1);
    bad.submitted_at = "yesterday".into();
    assert!(s.submit_run(bad, None, None).is_err());
    assert!(
        s.key("p", "f").unwrap().is_none(),
        "a refused submit takes no key"
    );
}

fn submit_answers_from_its_transaction<S: Store>(make: Make<S>) {
    let mut s = make(100);
    let created = s.submit_run(rec("p", "a"), None, None).unwrap();
    assert_eq!(created, Submit::Created);
    let key = |fp: Option<&str>, closed, pruned| KeyRow {
        fingerprint: fp.map(String::from),
        closed_at_ms: closed,
        pruned,
    };
    let again = s.submit_run(rec("p", "a"), None, None).unwrap();
    assert_eq!(again, Submit::Exists(key(Some("fp-a"), None, false)));
    s.close_key("p", "gone", 100).unwrap();
    assert_eq!(
        s.submit_run(rec("p", "gone"), None, None).unwrap(),
        Submit::Exists(key(None, Some(100), false))
    );
    s.finish_run("p", "a", 200, Outcome::Succeeded).unwrap();
    s.prune(200 + KEEP_MS + 1).unwrap();
    assert_eq!(
        s.submit_run(rec("p", "a"), None, None).unwrap(),
        Submit::Exists(key(Some("fp-a"), None, true))
    );
    assert!(
        s.run("p", "a").unwrap().is_none(),
        "a refused submit stores nothing"
    );
}

/// A cancel written before the restart wins (protocol 4.1, 5.4: the first one written wins,
/// a cancel before the exit is `cancelled`), for a `running` and for a `starting` run; without
/// a cancel the outcomes stay `daemon_stopped` and `daemon_restart`.
fn restart_keeps_a_written_cancel<S: Store>(make: Make<S>) {
    let mut s = make(100);
    for id in ["run", "start", "plain", "plainstart"] {
        submit(&mut s, id);
        s.begin_start("p", id).unwrap();
    }
    for id in ["run", "plain"] {
        s.mark_running("p", id, 10, 1, "D").unwrap();
    }
    assert!(
        s.request_cancel("p", "run", 11, Some("why".into()))
            .unwrap()
    );
    assert!(s.request_cancel("p", "start", 11, None).unwrap());
    let boot = s.start_daemon(100, 0).unwrap();
    assert_eq!((boot.interrupted, boot.expired), (2, 0));
    let why = Outcome::Cancelled {
        reason: Some("why".into()),
    };
    assert_eq!(row(&s, "run").rec.outcome, Some(why));
    assert_eq!(
        row(&s, "start").rec.outcome,
        Some(Outcome::Cancelled { reason: None })
    );
    let stopped = Outcome::Interrupted {
        reason: InterruptReason::DaemonStopped,
    };
    let restart = Outcome::Interrupted {
        reason: InterruptReason::DaemonRestart,
    };
    assert_eq!(row(&s, "plain").rec.outcome, Some(stopped));
    assert_eq!(row(&s, "plainstart").rec.outcome, Some(restart));
    assert!(row(&s, "run").rec.cancel_requested_at.is_some());
    let r = row(&s, "run");
    assert!(r.env.is_none() && r.finished_ms == Some(100));
    assert_eq!(r.rec.finished_at, Some(rfc3339(100)));
}

/// What the scheduler reads of the queue is what the full rows say, in the same order, on
/// both stores (SQLite reads it from the JSON without decoding the records).
fn queued_view_matches_the_rows<S: Store>(make: Make<S>) {
    let mut s = make(100);
    for (i, id) in ["a", "b", "c", "d", "e"].iter().enumerate() {
        let mut r = rec("p", id);
        r.priority = i as i32 - 2;
        r.slot = if i % 2 == 0 {
            SlotClass::Heavy
        } else {
            SlotClass::Normal
        };
        r.limits.memory_mib = 1000 * (i as u64 + 1);
        r.start_within_s = (i > 2).then_some(30 + i as u64);
        s.submit_run(r, None, None).unwrap();
    }
    s.set_wait_reason("p", "b", WaitReason::ProjectLimit, 5)
        .unwrap();
    s.begin_start("p", "c").unwrap();
    let states = [RunState::Queued];
    let q = RunQuery {
        states: Some(&states),
        ..RunQuery::ALL
    };
    let want: Vec<QueuedRun> = s
        .query_runs(&q)
        .unwrap()
        .iter()
        .map(QueuedRun::of)
        .collect();
    assert_eq!(want.len(), 4);
    assert!(
        want.iter()
            .any(|r| r.expire_at_ms.is_some() && r.start_within_s.is_some())
    );
    assert_eq!(s.queued_runs().unwrap(), want);
}

macro_rules! both {
    ($($name:ident),* $(,)?) => {
        mod memory {
            use super::*;
            $(#[test] fn $name() { super::$name(&|w| MemoryStore::new("mem", w)); })*
        }
        mod sqlite {
            use super::*;
            $(#[test] fn $name() {
                let dir = TempDir::new();
                let n = Cell::new(0);
                super::$name(&|w| {
                    n.set(n.get() + 1);
                    let path = dir.0.join(format!("{}.db", n.get()));
                    SqliteStore::open(&path, w, 1000).unwrap()
                });
            })*
        }
    };
}

both!(
    a_start_before_the_logon_is_no_crash,
    only_crashes_are_counted,
    keys_stay_taken,
    start_order,
    cancel_is_first,
    events_are_gapless,
    atomic_undoes_everything,
    restart_pass,
    prune_keeps_keys,
    queries,
    documents,
    emit_leaves_no_gap,
    queue_expiry_is_computed,
    submit_answers_from_its_transaction,
    restart_keeps_a_written_cancel,
    queued_view_matches_the_rows,
);

// ---------------------------------------------------------------- SQLite only

#[test]
fn journal_mode_is_wal() {
    let dir = TempDir::new();
    let path = dir.0.join("s.db");
    let s = SqliteStore::open(&path, 10, 1).unwrap();
    assert_eq!(s.journal_mode().unwrap(), "wal");
    let other = rusqlite::Connection::open(&path).unwrap();
    let mode: String = other
        .query_row("PRAGMA journal_mode", [], |r| r.get(0))
        .unwrap();
    assert_eq!(
        mode, "wal",
        "the mode belongs to the file, not to one connection"
    );
}

/// The same with the file closed and opened again between the cancel and the restart.
#[test]
fn a_cancel_written_before_the_file_was_closed_wins() {
    let dir = TempDir::new();
    let path = dir.0.join("s.db");
    let mut s = SqliteStore::open(&path, 100, 1000).unwrap();
    s.start_daemon(1000, 0).unwrap();
    for id in ["run", "start"] {
        submit(&mut s, id);
        s.begin_start("p", id).unwrap();
    }
    s.mark_running("p", "run", 1001, 1, "D").unwrap();
    assert!(
        s.request_cancel("p", "run", 1002, Some("why".into()))
            .unwrap()
    );
    assert!(s.request_cancel("p", "start", 1002, None).unwrap());
    drop(s);
    let mut s = SqliteStore::open(&path, 100, 5000).unwrap();
    let boot = s.start_daemon(5000, 0).unwrap();
    assert_eq!(boot.interrupted, 0);
    let why = Outcome::Cancelled {
        reason: Some("why".into()),
    };
    assert_eq!(row(&s, "run").rec.outcome, Some(why));
    assert_eq!(
        row(&s, "start").rec.outcome,
        Some(Outcome::Cancelled { reason: None })
    );
    assert_eq!(row(&s, "run").rec.finished_at, Some(rfc3339(5000)));
    assert_eq!(row(&s, "start").finished_ms, Some(5000));
    assert_eq!(kinds(&s).iter().filter(|k| *k == "run_finished").count(), 2);
}

#[test]
fn epoch_seq_and_order_survive_a_restart() {
    let dir = TempDir::new();
    let path = dir.0.join("s.db");
    let mut s = SqliteStore::open(&path, 100, 1000).unwrap();
    let epoch = s.epoch().to_string();
    assert!(epoch.len() <= 64);
    assert_eq!(s.start_daemon(1000, 0).unwrap().start_no, 1);
    submit(&mut s, "a");
    s.set_wait_reason("p", "a", WaitReason::MachineSlots, 1001)
        .unwrap();
    let order = row(&s, "a").order;
    drop(s);
    let mut s = SqliteStore::open(&path, 100, 2000).unwrap();
    assert_eq!(
        s.epoch(),
        epoch,
        "the epoch is the database's, not the start's"
    );
    assert_eq!(s.latest_seq().unwrap(), 1);
    assert_eq!(s.start_daemon(2000, 0).unwrap().start_no, 2);
    submit(&mut s, "b");
    assert!(row(&s, "b").order > order);
    let seq = s
        .emit(
            3,
            EventBody::DaemonState {
                state: DaemonState::Draining,
            },
        )
        .unwrap();
    assert_eq!(seq, 2, "no gap and no reuse across the restart");
    assert_eq!(s.restarts_24h(2000).unwrap(), 1);
    assert_eq!(row(&s, "a").rec.wait_reason, Some(WaitReason::MachineSlots));
}

/// The database of 2.0.2 after an install and three updates: no `crashes` table, four starts.
#[test]
fn old_starts_of_a_2_0_2_database_are_not_crashes() {
    let dir = TempDir::new();
    let path = dir.0.join("s.db");
    let mut s = SqliteStore::open(&path, 100, 1000).unwrap();
    for n in 1..=4 {
        s.atomic(|s| s.write_start(n, n * 1000)).unwrap();
        drain(&mut s, n * 1000 + 500);
    }
    drop(s);
    let old = rusqlite::Connection::open(&path).unwrap();
    old.execute_batch("DROP TABLE crashes").unwrap();
    drop(old);
    let mut s = SqliteStore::open(&path, 100, 5000).unwrap();
    assert_eq!(s.restarts_24h(5000).unwrap(), 0, "before the new start");
    s.start_daemon(5000, 0).unwrap();
    assert_eq!(s.restarts_24h(5000).unwrap(), 0, "after it");
}

#[test]
fn a_start_removes_starts_and_crashes_older_than_a_day() {
    let dir = TempDir::new();
    let path = dir.0.join("s.db");
    let mut s = SqliteStore::open(&path, 100, 1000).unwrap();
    for at in [1000, 2000, 3000 + START_KEEP_MS] {
        s.start_daemon(at, 0).unwrap();
    }
    drop(s);
    let db = rusqlite::Connection::open(&path).unwrap();
    for table in ["starts", "crashes"] {
        let sql = format!("SELECT COUNT(*) FROM {table}");
        let rows: i64 = db.query_row(&sql, [], |r| r.get(0)).unwrap();
        assert_eq!(rows, 1, "{table}");
    }
}

#[test]
fn another_schema_is_refused_untouched() {
    let dir = TempDir::new();
    let path = dir.0.join("s.db");
    drop(SqliteStore::open(&path, 10, 1).unwrap());
    let conn = rusqlite::Connection::open(&path).unwrap();
    conn.execute("UPDATE meta SET value = 2 WHERE name = 'schema'", [])
        .unwrap();
    drop(conn);
    let err = SqliteStore::open(&path, 10, 1).err().expect("refused");
    assert!(err.0.contains("schema"), "{err}");
    let conn = rusqlite::Connection::open(&path).unwrap();
    let v: i64 = conn
        .query_row("SELECT value FROM meta WHERE name = 'schema'", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(v, 2);
}

/// Bytes 18-19 of a database file are the file format versions: 1 means a rollback journal,
/// 2 means WAL. What we refuse must come out byte for byte as it went in.
#[test]
fn a_database_that_is_not_ours_is_refused_untouched() {
    let dir = TempDir::new();
    let make = |name: &str, sql: &str| {
        let path = dir.0.join(name);
        let conn = rusqlite::Connection::open(&path).unwrap();
        let mode: String = conn
            .query_row("PRAGMA journal_mode = DELETE", [], |r| r.get(0))
            .unwrap();
        assert_eq!(mode, "delete");
        conn.execute_batch(sql).unwrap();
        drop(conn);
        path
    };
    let other_schema = "CREATE TABLE meta(name TEXT PRIMARY KEY, value NOT NULL) WITHOUT ROWID; \
                        INSERT INTO meta VALUES ('schema', 2), ('epoch', 'e');";
    let foreign = "CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT); \
                   INSERT INTO notes(body) VALUES ('keep me');";
    let cases = [
        (
            "other-schema.db",
            make("other-schema.db", other_schema),
            "schema",
        ),
        ("foreign.db", make("foreign.db", foreign), "meta"),
    ];
    for (name, path, word) in cases {
        let before = std::fs::read(&path).unwrap();
        assert_eq!(
            before[18..20],
            [1, 1],
            "{name}: starts in rollback-journal mode"
        );
        let err = SqliteStore::open(&path, 10, 1).err().expect("refused");
        assert!(err.0.contains(word), "{name}: {err}");
        let after = std::fs::read(&path).unwrap();
        assert_eq!(
            after[18..20],
            [1, 1],
            "{name}: header bytes 18-19 are untouched"
        );
        assert_eq!(after, before, "{name}: the file is byte for byte the same");
        let conn = rusqlite::Connection::open(&path).unwrap();
        let objects: i64 = conn
            .query_row("SELECT COUNT(*) FROM sqlite_master", [], |r| r.get(0))
            .unwrap();
        assert_eq!(objects, 1, "{name}: no table of ours was added");
    }
    // An empty file is still ours to make.
    let empty = dir.0.join("empty.db");
    std::fs::write(&empty, b"").unwrap();
    let s = SqliteStore::open(&empty, 10, 1).unwrap();
    assert_eq!(s.journal_mode().unwrap(), "wal");
}

#[test]
fn the_checkpoint_empties_the_write_ahead_log() {
    let dir = TempDir::new();
    let path = dir.0.join("s.db");
    let wal = dir.0.join("s.db-wal");
    let mut s = SqliteStore::open(&path, 10, 1).unwrap();
    for n in 0..20 {
        submit(&mut s, &format!("r{n}"));
    }
    assert!(
        std::fs::metadata(&wal).unwrap().len() > 0,
        "the log has the frames"
    );
    s.checkpoint().unwrap();
    assert_eq!(std::fs::metadata(&wal).unwrap().len(), 0);
    submit(&mut s, "after");
    assert!(s.run("p", "after").unwrap().is_some());
}

#[test]
fn a_panic_leaves_no_open_transaction() {
    let dir = TempDir::new();
    let path = dir.0.join("s.db");
    let mut s = SqliteStore::open(&path, 10, 1).unwrap();
    let caught = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = s.atomic(|s| -> Result<()> {
            submit(s, "a");
            panic!("boom");
        });
    }));
    assert!(caught.is_err());
    submit(&mut s, "b");
    drop(s);
    let s = SqliteStore::open(&path, 10, 1).unwrap();
    assert!(s.run("p", "a").unwrap().is_none() && s.run("p", "b").unwrap().is_some());
}

// ---------------------------------------------------------------- killed at every write point

const KEYS: [&str; 5] = ["a", "b", "c", "d", "gone"];
const STEPS: usize = 16;

/// Everything the store shows, except the epoch.
fn snapshot<S: Store>(s: &S) -> String {
    let keys: Vec<_> = KEYS.iter().map(|k| s.key("p", k).unwrap()).collect();
    format!(
        "{:?}|{keys:?}|{:?}|{:?}|{}|{}|{}|{}|{:?}",
        s.query_runs(&RunQuery::ALL).unwrap(),
        s.events_after(0, usize::MAX).unwrap(),
        s.alerts().unwrap(),
        s.oldest_seq().unwrap(),
        s.latest_seq().unwrap(),
        s.counter(Counter::Order).unwrap(),
        s.counter(Counter::Start).unwrap(),
        s.last_start().unwrap(),
    )
}

/// The writes of a daemon's first life, one public operation per step; `mark` runs after each.
fn script<S: Store>(s: &mut S, mark: &mut dyn FnMut(&S)) {
    macro_rules! step {
        ($e:expr) => {
            $e.unwrap();
            mark(s);
        };
    }
    let mut expiring = rec("p", "d");
    expiring.start_within_s = Some(1);
    expiring.submitted_at = rfc3339(1500);
    let env = EnvSpec {
        inherit: vec!["PATH".into()],
        ..Default::default()
    };
    step!(s.start_daemon(1000, 0));
    step!(s.submit_run(rec("p", "a"), Some(env), None));
    step!(s.set_wait_reason("p", "a", WaitReason::MachineSlots, 1100));
    step!(s.submit_run(rec("p", "b"), None, None));
    step!(s.begin_start("p", "a"));
    step!(s.mark_running("p", "a", 1200, 77, "D"));
    step!(s.request_cancel("p", "a", 1300, Some("r".into())));
    step!(s.finish_run("p", "a", 1400, Outcome::Succeeded));
    step!(s.begin_start("p", "b"));
    step!(s.start_daemon(2000, 0));
    step!(s.close_key("p", "gone", 2100));
    step!(s.submit_run(expiring, None, None));
    step!(s.start_daemon(3000, 0));
    step!(s.raise_alert(&alert("alert-1"), 3100));
    step!(s.clear_alert("alert-1", 3200));
    step!(s.prune(10_000 + KEEP_MS));
}

fn count<S: Store>(s: &S, kind: &str, rec: &RunRecord) -> usize {
    let events = s.events_after(0, usize::MAX).unwrap();
    let same = |e: &&Event| {
        let v = serde_json::to_value(e).unwrap();
        v["kind"] == kind
            && v["project"] == rec.project.as_str()
            && v["run_id"] == rec.run_id.as_str()
    };
    events.iter().filter(same).count()
}

/// What must hold in any stored state, committed at any moment.
fn check_whole<S: Store>(s: &S) {
    let events = s.events_after(0, usize::MAX).unwrap();
    let latest = s.latest_seq().unwrap();
    assert!(
        events.windows(2).all(|w| w[1].seq == w[0].seq + 1),
        "gap in seq"
    );
    assert_eq!(
        events.last().map_or(0, |e| e.seq),
        latest,
        "seq counter and last event differ"
    );
    assert_eq!(
        events.first().map_or(latest + 1, |e| e.seq),
        s.oldest_seq().unwrap()
    );
    for r in s.query_runs(&RunQuery::ALL).unwrap() {
        let rec = &r.rec;
        let finished = rec.state == RunState::Finished;
        assert_eq!(rec.outcome.is_some(), finished, "{}", rec.run_id);
        assert_eq!(r.finished_ms.is_some(), finished);
        assert_eq!(
            count(s, "run_finished", rec),
            usize::from(finished),
            "lost or doubled run_finished"
        );
        assert_eq!(
            count(s, "run_started", rec),
            usize::from(rec.started_at.is_some()),
            "run_started"
        );
        assert!(rec.state != RunState::Running || rec.pid.is_some());
        assert!(s.key(&rec.project, &rec.run_id).unwrap().is_some());
    }
}

#[test]
fn crash_child() {
    let (Ok(dir), Ok(at)) = (
        std::env::var("GHORC_STORE_CRASH_DIR"),
        std::env::var("GHORC_STORE_CRASH_AT"),
    ) else {
        return;
    };
    let dir = PathBuf::from(dir);
    CRASH_AT.store(at.parse().unwrap(), Ordering::SeqCst);
    let mut progress = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("progress"))
        .unwrap();
    let mut s = SqliteStore::open(&dir.join("s.db"), 1000, 500).unwrap();
    script(&mut s, &mut |_| progress.write_all(b"x").unwrap());
}

#[test]
fn killed_at_every_write_point_the_store_is_whole() {
    let mut model = MemoryStore::new("model", 1000);
    let mut snaps = vec![snapshot(&model)];
    script(&mut model, &mut |m| {
        check_whole(m);
        snaps.push(snapshot(m));
    });
    assert_eq!(snaps.len(), STEPS + 1);
    let exe = std::env::current_exe().unwrap();
    // Test names carry no crate name: `daemon::store_tests::crash_child`.
    let (_, in_crate) = module_path!().split_once("::").unwrap();
    let filter = format!("{in_crate}::crash_child");
    let mut points = 0;
    for at in 1..5000 {
        let dir = TempDir::new();
        let status = Command::new(&exe)
            .args([filter.as_str(), "--exact", "--test-threads=1"])
            .env("GHORC_STORE_CRASH_DIR", &dir.0)
            .env("GHORC_STORE_CRASH_AT", at.to_string())
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap();
        let acked = std::fs::metadata(dir.0.join("progress")).map_or(0, |m| m.len() as usize);
        if status.success() {
            assert_eq!(acked, STEPS, "the child ran to the end");
            points = at;
            break;
        }
        assert_eq!(
            status.code(),
            Some(CRASH_EXIT_CODE as i32),
            "child failed at point {at}"
        );
        let mut s = SqliteStore::open(&dir.0.join("s.db"), 1000, 9_000).unwrap();
        let snap = snapshot(&s);
        let after = snaps.get(acked + 1);
        assert!(
            snap == snaps[acked] || after == Some(&snap),
            "point {at}: not the state of step {acked} or the next"
        );
        check_whole(&s);
        s.start_daemon(20_000, 0).unwrap();
        check_whole(&s);
        let states = [RunState::Starting, RunState::Running];
        let q = RunQuery {
            states: Some(&states),
            ..RunQuery::ALL
        };
        assert!(
            s.query_runs(&q).unwrap().is_empty(),
            "point {at}: a run in flight after the restart pass"
        );
    }
    println!("write points killed: {}", points - 1);
    assert!(
        points > 60,
        "only {points} write points: the script no longer covers the writes"
    );
}

/// 2.0.12 made schema 1 without `reports` and `wakes`, and its sessions have fewer fields.
#[test]
fn a_database_of_2_0_12_opens_with_nothing_lost() {
    let dir = TempDir::new();
    let path = dir.0.join("ghorc.db");
    let epoch = SqliteStore::open(&path, 8, 1).unwrap().epoch().to_string();
    let session = concat!(
        r#"{"info":{"session_id":"s1","cwd":"C:/w","project":"p","title":"lead-x","#,
        r#""pane":"w1:p1","status":"idle","updated_at":"2026-12-19T00:00:00.000Z","#,
        r#""last_seen":"2026-12-19T00:00:00.000Z"},"last_ms":7,"nudges":2,"prompt_ms":5}"#
    );
    let conn = rusqlite::Connection::open(&path).unwrap();
    conn.execute_batch("DROP TABLE reports; DROP TABLE wakes;")
        .unwrap();
    conn.execute(
        "INSERT INTO sessions(id, data) VALUES ('s1', ?1)",
        [session],
    )
    .unwrap();
    drop(conn);

    let mut s = SqliteStore::open(&path, 8, 2).unwrap();
    assert_eq!(s.epoch(), epoch);
    let row = s.session("s1").unwrap().unwrap();
    assert_eq!((row.info.title.as_deref(), row.nudges), (Some("lead-x"), 2));
    assert_eq!(
        (row.stopped_ms, row.reported_ms, &row.terminal),
        (None, None, &None)
    );
    assert!(s.reports().unwrap().is_empty() && s.wakes().unwrap().is_empty());
    let wake = WakeRow {
        project: "p".into(),
        ..WakeRow::default()
    };
    s.atomic(|s| s.put_wake(&wake)).unwrap();
    assert_eq!(s.wake("p").unwrap(), Some(wake));
}
