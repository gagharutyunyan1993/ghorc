//! Tests of the core on both stores: the criterion of D2 (a repeated `submit` starts one
//! attempt, a restart, `project_limit`, `memory`, leases, `drain`) and the rules of the stores
//! that the core relies on.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};

use super::alarm::Alarm;
use super::check::rfc3339;
use super::core::*;
use super::core_sched::{AGING_MS, MAX_CPU_PERCENT, MAX_CPU_URGENT_PERCENT, MAX_POOL_MIB, aged};
use super::core_watch::{PRESSURE_ALARM_S, RECOVER_ALARM_S};
use super::store::*;
use super::store_memory::MemoryStore;
use super::store_sqlite::SqliteStore;
use super::store_tests::{TempDir, rec};
use crate::proto::*;

const T0: u64 = 1_000_000_000_000;

type Make<'a, S> = &'a dyn Fn() -> S;

/// An executor that starts everything and ends nothing by itself: attempts run until the
/// test finishes them, as with a real process.
#[derive(Default)]
struct Quiet {
    started: Vec<String>,
    cancelled: Vec<String>,
    /// Ends of virtual-time attempts a test schedules (`peek_due`).
    due: Vec<Due>,
    /// Behaves as a real executor: nothing starts in a moment already gone.
    real: bool,
    /// An outcome is decided and not written yet.
    decided: bool,
}

impl Executor for Quiet {
    fn start(&mut self, row: &RunRow, now_ms: u64) -> std::result::Result<Launched, StartError> {
        self.started.push(row.rec.run_id.clone());
        Ok(Launched {
            pid: 1000 + self.started.len() as u32,
            deadline_ms: now_ms + row.rec.timeout_s * 1000,
            started_ms: None,
        })
    }

    fn cancel(&mut self, _project: &str, run_id: &str, _now_ms: u64) {
        self.cancelled.push(run_id.to_string());
    }

    fn peek_due(&self, now_ms: u64) -> Option<Due> {
        let due = self.due.iter().filter(|d| d.at_ms <= now_ms);
        due.min_by_key(|d| (d.at_ms, d.order)).cloned()
    }

    fn forget(&mut self, project: &str, run_id: &str) {
        self.due
            .retain(|d| !(d.project == project && d.run_id == run_id));
    }

    fn real_time(&self) -> bool {
        self.real
    }

    fn decided(&self, _project: &str, _run_id: &str) -> bool {
        self.decided
    }
}

/// A host the test controls: which wrappers live, and how much memory is free.
#[derive(Clone, Default)]
struct Machine {
    /// pid -> creation time of the processes that are alive.
    alive: Arc<Mutex<BTreeMap<u32, u64>>>,
    free_mib: Arc<Mutex<Option<u64>>>,
    total_mib: Arc<Mutex<Option<u64>>>,
    load: Arc<Mutex<Option<Load>>>,
}

impl Machine {
    fn loaded(&self, processes: u64, spawn_ms: Option<u64>) {
        *self.load.lock().unwrap() = Some(Load {
            processes,
            spawn_ms,
            ..Load::default()
        });
    }
}

impl Host for Machine {
    fn is_alive(&self, pid: u32, created_ms: u64) -> bool {
        self.alive.lock().unwrap().get(&pid) == Some(&created_ms)
    }
    fn creation_ms(&self, pid: u32) -> Option<u64> {
        self.alive.lock().unwrap().get(&pid).copied()
    }
    fn free_memory_mib(&self) -> Option<u64> {
        *self.free_mib.lock().unwrap()
    }
    fn total_memory_mib(&self) -> Option<u64> {
        *self.total_mib.lock().unwrap()
    }
    fn load(&self) -> Option<Load> {
        *self.load.lock().unwrap()
    }
}

fn opts(slots: u32) -> CoreOptions {
    CoreOptions {
        slots,
        project_limit: u32::MAX,
        min_free_memory_mib: 0,
        ..CoreOptions::default()
    }
}

fn boot<S: Store>(store: S, machine: &Machine, o: CoreOptions, now: u64) -> Core<S, Quiet> {
    Core::new(store, Quiet::default(), Box::new(machine.clone()), o, now).unwrap()
}

fn call<S: Store>(c: &mut Core<S, Quiet>, at_s: u64, cmd: &str, args: Value) -> Value {
    let frame = json!({"proto": PROTO, "id": "t-1", "cmd": cmd, "args": args});
    let out = c.handle(T0 + at_s * 1000, &serde_json::to_vec(&frame).unwrap());
    serde_json::from_slice(&out).unwrap()
}

fn run_args(project: &str, id: &str) -> Value {
    json!({"project": project, "run_id": id, "cmd": ["mock:sleep", "30"],
           "cwd": "C:/work", "timeout_s": 3600})
}

fn state_of<S: Store>(c: &Core<S, Quiet>, project: &str, id: &str) -> RunRecord {
    c.store.run(project, id).unwrap().expect("run exists").rec
}

fn kinds<S: Store>(c: &Core<S, Quiet>) -> Vec<String> {
    let events = c.store.events_after(0, usize::MAX).unwrap();
    let json: Vec<Value> = events
        .iter()
        .map(|e| serde_json::to_value(e).unwrap())
        .collect();
    json.iter()
        .map(|e| {
            format!(
                "{}:{}",
                e["kind"].as_str().unwrap(),
                e["run_id"].as_str().unwrap_or("")
            )
        })
        .collect()
}

// ---------------------------------------------------------------- the report of an attempt

/// (session_id, title, state, text) of the reports stored.
fn told<S: Store>(c: &Core<S, Quiet>) -> Vec<(String, String, ReportState, String)> {
    (c.store.reports().unwrap().into_iter())
        .map(|r| {
            let i = r.info;
            (i.session_id, i.title.unwrap_or_default(), i.state, i.text)
        })
        .collect()
}

fn reported(id: &str, more: Value) -> Value {
    let mut a = run_args("p", id);
    a.as_object_mut()
        .unwrap()
        .extend(more.as_object().unwrap().clone());
    a
}

fn every_outcome_of_an_attempt_makes_its_report<S: Store>(make: Make<S>) {
    use ReportState::{Blocked, Done};
    let mut c = boot(make(), &Machine::default(), opts(16), T0);
    let message = String::from("no such program");
    let table: [(Outcome, &str, ReportState); 7] = [
        (Outcome::Succeeded, "succeeded exit=0", Done),
        (Outcome::Failed { exit_code: 3 }, "failed exit=3", Blocked),
        (Outcome::TimedOut { timeout_s: 9 }, "timed_out", Blocked),
        (
            Outcome::Killed {
                limit: KillLimit::Memory,
                ceiling: 1,
            },
            "killed",
            Blocked,
        ),
        (
            Outcome::StartFailed {
                code: StartFailure::ProgramNotFound,
                message,
            },
            "start_failed",
            Blocked,
        ),
        (Outcome::Expired { start_within_s: 1 }, "expired", Blocked),
        (
            Outcome::Interrupted {
                reason: InterruptReason::DaemonStopped,
            },
            "interrupted",
            Blocked,
        ),
    ];
    let mut want = Vec::new();
    for (i, (outcome, words, state)) in table.into_iter().enumerate() {
        let id = format!("r{i}");
        // A task names the report; without one the run_id does.
        let (args, name) = match i {
            0 => (json!({"report": true, "task": "T7"}), "T7".to_string()),
            _ => (json!({"report": true}), id.clone()),
        };
        call(&mut c, 0, "submit", reported(&id, args));
        c.finish("p", &id, T0 + 1000, outcome).unwrap();
        // The first outcome wins: a second one says nothing.
        c.finish("p", &id, T0 + 2000, Outcome::Succeeded).unwrap();
        let text = format!("{name} {words}: ghorc logs --project p --run-id {id}");
        want.push((format!("run:{id}"), name, state, text));
    }
    assert_eq!(told(&c), want);
    let events = kinds(&c);
    let received = events.iter().filter(|k| k.starts_with("report_received"));
    assert_eq!(received.count(), 7);
}

fn only_an_asked_attempt_that_was_not_cancelled_reports<S: Store>(make: Make<S>) {
    let mut c = boot(make(), &Machine::default(), opts(16), T0);
    let asked = json!({"report": true});
    for (id, more) in [
        ("plain", json!({})),
        ("no", json!({"report": false})),
        ("order:p:x:t1", asked.clone()),
        ("review:b:1", json!({"uses": ["claude"], "report": true})),
        ("gone", asked.clone()),
        ("claude", json!({"uses": ["claude"]})),
    ] {
        call(&mut c, 0, "submit", reported(id, more));
    }
    let cancel = json!({"project": "p", "run_id": "gone"});
    call(&mut c, 1, "cancel", cancel);
    for id in [
        "plain",
        "no",
        "order:p:x:t1",
        "review:b:1",
        "gone",
        "claude",
    ] {
        c.finish("p", id, T0 + 100_000, Outcome::Succeeded).unwrap();
    }
    // Cancelled while still queued.
    let later = json!({"report": true, "start_within_s": 60});
    let mut c = boot(c.store, &Machine::default(), opts(0), T0 + 200_000);
    call(&mut c, 200, "submit", reported("queued", later));
    let cancel = json!({"project": "p", "run_id": "queued"});
    call(&mut c, 201, "cancel", cancel);
    assert_eq!(state_of(&c, "p", "queued").state, RunState::Finished);
    let ids: Vec<String> = told(&c).into_iter().map(|r| r.0).collect();
    assert_eq!(ids, ["run:claude"]);
}

fn report_is_part_of_the_request<S: Store>(make: Make<S>) {
    let mut c = boot(make(), &Machine::default(), opts(4), T0);
    let bare = run_args("p", "a");
    let first = call(&mut c, 0, "submit", bare.clone());
    // Left out, the request is the one of 2.2.0, byte for byte.
    assert_eq!(
        first["result"]["run"]["fingerprint"],
        super::check::fingerprint(&bare)
    );
    let again = call(&mut c, 1, "submit", bare);
    assert_eq!(again["result"]["created"], false, "{again}");
    let other = call(&mut c, 2, "submit", reported("a", json!({"report": true})));
    assert_eq!(other["error"]["code"], "conflict", "{other}");
    let with = reported("b", json!({"report": true}));
    call(&mut c, 3, "submit", with.clone());
    let again = call(&mut c, 4, "submit", with);
    assert_eq!(again["result"]["created"], false, "{again}");
    let other = call(&mut c, 5, "submit", run_args("p", "b"));
    assert_eq!(other["error"]["code"], "conflict", "{other}");
}

fn a_restart_loses_no_report_and_doubles_none<S: Store>(make: Make<S>) {
    let machine = Machine::default();
    let mut c = boot(make(), &machine, opts(2), T0);
    for id in ["ended", "running", "other"] {
        call(&mut c, 0, "submit", reported(id, json!({"report": true})));
    }
    let late = json!({"report": true, "start_within_s": 30});
    call(&mut c, 0, "submit", reported("late", late));
    c.finish("p", "ended", T0 + 1000, Outcome::Succeeded)
        .unwrap();
    // "running" and "other" die with the service, "late" runs out of time meanwhile.
    let c = boot(c.store, &machine, opts(0), T0 + 60_000);
    let c = boot(c.store, &machine, opts(0), T0 + 90_000);
    let mut said: Vec<(String, ReportState)> = told(&c).into_iter().map(|r| (r.0, r.2)).collect();
    said.sort_by(|a, b| a.0.cmp(&b.0));
    let want = [
        ("run:ended", ReportState::Done),
        ("run:late", ReportState::Blocked),
        ("run:other", ReportState::Blocked),
        ("run:running", ReportState::Blocked),
    ];
    assert_eq!(said, want.map(|(id, s)| (id.to_string(), s)));
}

fn run_reports_zero_says_nothing<S: Store>(make: Make<S>) {
    let machine = Machine::default();
    let mut c = boot(make(), &machine, opts(4), T0);
    let shown = call(&mut c, 0, "limits", json!({}));
    assert_eq!(limit(&shown, "run_reports"), (1, "default".to_string()));
    let over = call(&mut c, 0, "set_limits", json!({"run_reports": 2}));
    assert_eq!(over["error"]["code"], "invalid_request", "{over}");
    let set = call(&mut c, 0, "set_limits", json!({"run_reports": 0}));
    assert_eq!(limit(&set, "run_reports"), (0, "saved".to_string()));
    for id in ["a", "b"] {
        let args = json!({"report": true, "uses": ["claude"]});
        call(&mut c, 1, "submit", reported(id, args));
    }
    c.finish("p", "a", T0 + 100_000, Outcome::Succeeded)
        .unwrap();
    // The saved value holds for the pass of the next start too.
    let mut c = boot(c.store, &machine, opts(4), T0 + 200_000);
    assert_eq!(state_of(&c, "p", "b").state, RunState::Finished);
    assert!(told(&c).is_empty());
    call(&mut c, 200, "set_limits", json!({"run_reports": 1}));
    call(
        &mut c,
        201,
        "submit",
        reported("c", json!({"report": true})),
    );
    c.finish("p", "c", T0 + 202_000, Outcome::Succeeded)
        .unwrap();
    assert_eq!(told(&c).len(), 1);
}

// ---------------------------------------------------------------- sessions

fn a_session_keeps_its_pane_and_its_nudges<S: Store>(make: Make<S>) {
    let mut c = boot(make(), &Machine::default(), opts(4), T0);
    let report = |status: &str, event: &str, more: Value| {
        let mut a = json!({"session_id": "s1", "cwd": "C:/w", "status": status,
                           "hook_event": event});
        a.as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        a
    };
    let first = json!({"pane": "w1:p1", "message": "rate_limit", "title": "lead-n1"});
    call(&mut c, 0, "session", report("error", "StopFailure", first));
    c.nudged(T0 + 1000, "s1", 2).unwrap();
    // The idle notification after a failed turn leaves the error.
    let same = json!({"pane": "w1:p1"});
    call(&mut c, 2, "session", report("idle", "Notification", same));
    let SessionRow {
        info: i, nudges, ..
    } = c.store.session("s1").unwrap().unwrap();
    assert_eq!(i.pane.as_deref(), Some("w1:p1"));
    assert_eq!(
        (i.status, i.message.as_deref()),
        (SessionStatus::Error, Some("rate_limit"))
    );
    assert_eq!((i.nudged_at.clone(), nudges), (Some(rfc3339(T0 + 1000)), 2));
    let shown = call(&mut c, 3, "status", json!({}));
    let shown = &shown["result"]["sessions"][0];
    assert_eq!(
        (&shown["pane"], &shown["nudged_at"]),
        (&json!("w1:p1"), &json!(rfc3339(T0 + 1000)))
    );
    call(
        &mut c,
        70,
        "session",
        report("working", "UserPromptSubmit", json!({})),
    );
    let row = c.store.session("s1").unwrap().unwrap();
    assert_eq!((row.nudges, row.prompt_ms), (0, Some(T0 + 70_000)));
    // A report without a pane forgets it; the start of the turn stays.
    let empty = json!({"pane": ""});
    call(&mut c, 80, "session", report("idle", "Stop", empty));
    let row = c.store.session("s1").unwrap().unwrap();
    assert_eq!((row.info.pane, row.prompt_ms), (None, Some(T0 + 70_000)));
    // A session that is gone takes no note.
    c.nudged(T0, "s2", 1).unwrap();
    assert!(c.store.session("s2").unwrap().is_none());
}

// ---------------------------------------------------------------- idempotence

fn repeats_start_once<S: Store>(make: Make<S>) {
    let mut c = boot(make(), &Machine::default(), opts(4), T0);
    let mut created = 0;
    for n in 0..100 {
        let r = call(&mut c, n, "submit", run_args("p", "a"));
        assert_eq!(r["ok"], true, "{r}");
        created += usize::from(r["result"]["created"] == true);
        assert_eq!(r["result"]["run"]["run_id"], "a");
    }
    assert_eq!(created, 1);
    assert_eq!(c.exec.started, ["a"], "one process for 100 submits");
    let runs = call(&mut c, 101, "list", json!({}));
    assert_eq!(runs["result"]["runs"].as_array().unwrap().len(), 1);
    assert_eq!(
        kinds(&c)
            .iter()
            .filter(|k| k.starts_with("run_started"))
            .count(),
        1
    );
    // The same key with another request is a conflict, and still starts nothing.
    let mut other = run_args("p", "a");
    other["cmd"] = json!(["mock:sleep", "99"]);
    let r = call(&mut c, 102, "submit", other);
    assert_eq!(r["error"]["code"], "conflict");
    assert_eq!(c.exec.started.len(), 1);
}

fn parallel_repeats_start_once<S: Store + Send + 'static>(make: Make<S>) {
    let core = boot(make(), &Machine::default(), opts(4), T0);
    let core = Arc::new(Mutex::new(core));
    let created = Arc::new(Mutex::new(0));
    let threads: Vec<_> = (0..10)
        .map(|t| {
            let (core, created) = (core.clone(), created.clone());
            std::thread::spawn(move || {
                for n in 0..12 {
                    let mut c = core.lock().unwrap();
                    let r = call(&mut c, t + n, "submit", run_args("p", "same"));
                    assert_eq!(r["ok"], true, "{r}");
                    if r["result"]["created"] == true {
                        *created.lock().unwrap() += 1;
                    }
                }
            })
        })
        .collect();
    for t in threads {
        t.join().unwrap();
    }
    assert_eq!(
        *created.lock().unwrap(),
        1,
        "120 parallel repeats, one record"
    );
    let c = core.lock().unwrap();
    assert_eq!(c.exec.started, ["same"]);
}

/// The store itself answers a race: of many `submit_run` for one key, one creates.
fn store_answers_the_race<S: Store>(make: Make<S>) {
    let mut s = make();
    let mut made = 0;
    for _ in 0..100 {
        if s.submit_run(rec("p", "k"), None, None).unwrap() == Submit::Created {
            made += 1;
        }
    }
    assert_eq!(made, 1);
    assert_eq!(s.query_runs(&RunQuery::ALL).unwrap().len(), 1);
}

// ---------------------------------------------------------------- restart

fn restart_pass<S: Store>(make: Make<S>) {
    let mut s = make();
    // queued, and will start; `starting` (intent written, no process known); `running`;
    // a queued run whose `start_within_s` ran out while the daemon was down.
    s.submit_run(rec("p", "queued"), None, None).unwrap();
    s.submit_run(rec("p", "starting"), None, None).unwrap();
    s.begin_start("p", "starting").unwrap();
    s.submit_run(rec("p", "running"), None, None).unwrap();
    s.begin_start("p", "running").unwrap();
    s.mark_running("p", "running", 2000, 77, "d").unwrap();
    let mut late = rec("p", "late");
    late.start_within_s = Some(5);
    late.submitted_at = rfc3339(1000);
    s.submit_run(late, None, None).unwrap();

    let now = T0;
    let c = boot(s, &Machine::default(), opts(8), now);
    assert_eq!((c.boot.interrupted, c.boot.expired), (2, 1));
    let by = |c: &Core<S, Quiet>, id: &str| state_of(c, "p", id).outcome;
    let restart = Outcome::Interrupted {
        reason: InterruptReason::DaemonRestart,
    };
    let stopped = Outcome::Interrupted {
        reason: InterruptReason::DaemonStopped,
    };
    assert_eq!(by(&c, "starting"), Some(restart));
    assert_eq!(by(&c, "running"), Some(stopped.clone()));
    assert_eq!(by(&c, "late"), Some(Outcome::Expired { start_within_s: 5 }));
    for id in ["starting", "running", "late"] {
        assert_eq!(
            state_of(&c, "p", id).finished_at,
            Some(rfc3339(now)),
            "{id}"
        );
    }
    // The queued run stayed, and starts once; the interrupted ones are not started again.
    assert_eq!(state_of(&c, "p", "queued").state, RunState::Running);
    assert_eq!(c.exec.started, ["queued"]);
    // One run_finished each, before any request.
    let kinds_now = kinds(&c);
    for id in ["starting", "running", "late"] {
        let n = kinds_now
            .iter()
            .filter(|k| **k == format!("run_finished:{id}"))
            .count();
        assert_eq!(n, 1, "{id}: {kinds_now:?}");
    }
    // A second restart interrupts what the first one started, and starts nothing twice.
    let restarted = Core::new(
        c.store,
        Quiet::default(),
        Box::new(Machine::default()),
        opts(8),
        now + 1000,
    )
    .unwrap();
    assert_eq!(restarted.boot.interrupted, 1);
    assert_eq!(by(&restarted, "queued"), Some(stopped));
    assert!(
        restarted.exec.started.is_empty(),
        "{:?}",
        restarted.exec.started
    );
    let mut restarted = restarted;
    let status = call(&mut restarted, 2, "status", json!({}));
    assert_eq!(status["result"]["daemon"]["restarts_24h"], 1);
}

// ---------------------------------------------------------------- queue

fn project_limit_waits<S: Store>(make: Make<S>) {
    let o = CoreOptions {
        project_limit: 2,
        ..opts(10)
    };
    let mut c = boot(make(), &Machine::default(), o, T0);
    for id in ["a", "b", "c"] {
        call(&mut c, 0, "submit", run_args("p", id));
    }
    call(&mut c, 0, "submit", run_args("q", "x"));
    assert_eq!(
        c.exec.started,
        ["a", "b", "x"],
        "c waits, another project does not"
    );
    let waiting = state_of(&c, "p", "c");
    assert_eq!(
        (waiting.state, waiting.wait_reason),
        (RunState::Queued, Some(WaitReason::ProjectLimit))
    );
    assert!(kinds(&c).contains(&"run_queued:c".to_string()));
    // A slot of the project frees: the waiting run starts, the limit holds again.
    call(&mut c, 1, "cancel", json!({"project": "p", "run_id": "a"}));
    c.finish("p", "a", T0 + 1000, Outcome::Succeeded).unwrap();
    assert_eq!(state_of(&c, "p", "c").state, RunState::Running);
    call(&mut c, 2, "submit", run_args("p", "d"));
    assert_eq!(
        state_of(&c, "p", "d").wait_reason,
        Some(WaitReason::ProjectLimit)
    );
}

fn reasons_come_in_order<S: Store>(make: Make<S>) {
    // Machine slots first, then the project limit, the heavy slot, memory.
    let o = CoreOptions {
        project_limit: 1,
        min_free_memory_mib: 24 * 1024,
        ..opts(2)
    };
    let machine = Machine::default();
    *machine.free_mib.lock().unwrap() = Some(100_000);
    let mut c = boot(make(), &machine, o, T0);
    call(&mut c, 0, "submit", run_args("p", "a"));
    call(&mut c, 0, "submit", run_args("p", "b"));
    let mut heavy = run_args("q", "h");
    heavy["slot"] = json!("heavy");
    call(&mut c, 0, "submit", heavy);
    let mut heavy2 = run_args("r", "h2");
    heavy2["slot"] = json!("heavy");
    call(&mut c, 0, "submit", heavy2);
    // a and h run (slots 2); b: machine full wins over the project limit.
    assert_eq!(c.exec.started, ["a", "h"]);
    assert_eq!(
        state_of(&c, "p", "b").wait_reason,
        Some(WaitReason::MachineSlots)
    );
    assert_eq!(
        state_of(&c, "r", "h2").wait_reason,
        Some(WaitReason::MachineSlots)
    );
}

fn memory_waits_while_low<S: Store>(make: Make<S>) {
    let o = CoreOptions {
        min_free_memory_mib: 24 * 1024,
        ..opts(4)
    };
    let machine = Machine::default();
    *machine.free_mib.lock().unwrap() = Some(8 * 1024);
    let mut c = boot(make(), &machine, o, T0);
    let r = call(&mut c, 0, "submit", run_args("p", "a"));
    assert_eq!(r["result"]["run"]["state"], "queued");
    assert_eq!(r["result"]["run"]["wait_reason"], "memory");
    assert!(c.exec.started.is_empty());
    // Memory frees up: the next request starts it, nothing is asked of the run.
    *machine.free_mib.lock().unwrap() = Some(40 * 1024);
    let got = call(&mut c, 5, "get", json!({"project": "p", "run_id": "a"}));
    assert_eq!(got["result"]["run"]["state"], "running", "{got}");
    // Unknown free memory waits for nothing.
    *machine.free_mib.lock().unwrap() = None;
    call(&mut c, 6, "submit", run_args("p", "b"));
    assert_eq!(state_of(&c, "p", "b").state, RunState::Running);
}

fn limited(project: &str, id: &str, mib: u64) -> Value {
    let mut args = run_args(project, id);
    args["limits"] = json!({ "memory_mib": mib });
    args
}

fn memory_boot<S: Store>(make: Make<S>, free_gib: u64) -> (Core<S, Quiet>, Machine) {
    let o = CoreOptions {
        min_free_memory_mib: 24 * 1024,
        ..opts(32)
    };
    let machine = Machine::default();
    *machine.free_mib.lock().unwrap() = Some(free_gib * 1024);
    (boot(make(), &machine, o, T0), machine)
}

fn waiting_for_memory<S: Store>(c: &Core<S, Quiet>, n: usize) -> usize {
    let ids = (0..n).map(|i| format!("r{i}"));
    let waits = |id: String| state_of(c, "p", &id).wait_reason == Some(WaitReason::Memory);
    ids.filter(|id| waits(id.clone())).count()
}

/// Free memory less what the attempts started a moment ago will still take must cover the
/// larger of the threshold and the limit of the attempt: separate requests one after another
/// start no more than fit (25 GiB free, 24 GiB threshold, 8000 MiB each: one), and after a
/// minute the measurement is trusted again.
fn memory_counts_the_limit_of_each_attempt<S: Store>(make: Make<S>) {
    let (mut c, _machine) = memory_boot(make, 25);
    for i in 0..11 {
        call(&mut c, i, "submit", limited("p", &format!("r{i}"), 8000));
    }
    assert_eq!(c.exec.started, ["r0"]);
    assert_eq!(waiting_for_memory(&c, 11), 10);
    // A request that changes nothing starts nothing more.
    call(&mut c, 30, "get", json!({"project": "p", "run_id": "r5"}));
    assert_eq!(c.exec.started, ["r0"]);
    // 60 s on, the first is in the measurement: the next one starts.
    call(&mut c, 62, "get", json!({"project": "p", "run_id": "r5"}));
    assert_eq!(c.exec.started, ["r0", "r1"]);
    assert_eq!(waiting_for_memory(&c, 11), 9);
}

/// The same in one pass: eleven queued while memory was short, then one request.
fn memory_counts_the_limit_in_one_pass<S: Store>(make: Make<S>) {
    let (mut c, machine) = memory_boot(make, 8);
    for i in 0..11 {
        call(&mut c, 0, "submit", limited("p", &format!("r{i}"), 8000));
    }
    assert!(c.exec.started.is_empty());
    *machine.free_mib.lock().unwrap() = Some(25 * 1024);
    call(&mut c, 1, "get", json!({"project": "p", "run_id": "r5"}));
    assert_eq!(c.exec.started, ["r0"]);
    assert_eq!(waiting_for_memory(&c, 11), 10);
}

/// The default limit (12 GiB) fits in 37 GiB free over the 24 GiB floor twice, not three times.
fn memory_default_limit_starts_two_of_three<S: Store>(make: Make<S>) {
    let (mut c, _machine) = memory_boot(make, 37);
    for i in 0..3 {
        call(&mut c, i, "submit", run_args("p", &format!("r{i}")));
    }
    assert_eq!(c.exec.started, ["r0", "r1"]);
    assert_eq!(waiting_for_memory(&c, 3), 1);
    assert_eq!(
        state_of(&c, "p", "r2").wait_reason,
        Some(WaitReason::Memory)
    );
}

fn memory_waits_for_the_limit_of_the_attempt<S: Store>(make: Make<S>) {
    // 25 GiB free over a 24 GiB threshold: 1000 MiB fit, 60000 MiB does not.
    let (mut c, _machine) = memory_boot(make, 25);
    call(&mut c, 0, "submit", limited("p", "big", 60_000));
    call(&mut c, 0, "submit", limited("p", "small", 1000));
    assert_eq!(
        state_of(&c, "p", "big").wait_reason,
        Some(WaitReason::Memory)
    );
    assert_eq!(state_of(&c, "p", "small").state, RunState::Running);
}

/// A tick that comes late finds an end and an expiry of an hour ago: the end frees the slot
/// of then, and the memory of now is not the memory of then, so the queued attempt does not
/// start in the past; it expires at its moment, and no stamp runs backwards.
fn a_late_tick_does_not_start_in_the_past<S: Store>(make: Make<S>) {
    let o = CoreOptions {
        min_free_memory_mib: 24 * 1024,
        ..opts(1)
    };
    let machine = Machine::default();
    *machine.free_mib.lock().unwrap() = Some(100 * 1024);
    let mut c = boot(make(), &machine, o, T0);
    call(&mut c, 0, "submit", limited("p", "a", 1000));
    c.exec.due.push(Due {
        at_ms: T0 + 50_000,
        order: 0,
        project: "p".into(),
        run_id: "a".into(),
        outcome: Outcome::Succeeded,
    });
    let mut b = limited("p", "b", 1000);
    b["start_within_s"] = json!(100);
    call(&mut c, 1, "submit", b);
    assert_eq!(
        state_of(&c, "p", "b").wait_reason,
        Some(WaitReason::MachineSlots)
    );
    let got = call(&mut c, 3600, "get", json!({"project": "p", "run_id": "b"}));
    let run = &got["result"]["run"];
    assert_eq!(run["state"], "finished", "{got}");
    assert_eq!(
        run["outcome"],
        json!({"kind": "expired", "start_within_s": 100})
    );
    assert_eq!(run["finished_at"], rfc3339(T0 + 101_000));
    assert_eq!(c.exec.started, ["a"]);
    let events = c.store.events_after(0, usize::MAX).unwrap();
    assert!(
        events.windows(2).all(|w| w[0].at <= w[1].at),
        "stamps go back: {events:?}"
    );
}

/// D4: with a real executor a moment gone starts nothing, whatever the memory: the lease of a
/// dead wrapper goes, `x` expires at its moment, and `w` starts at `now` (threshold 0, the
/// case of `c_past_start_threshold_zero`).
fn a_real_executor_starts_nothing_in_the_past<S: Store>(make: Make<S>) {
    let machine = Machine::default();
    machine.alive.lock().unwrap().insert(4242, 5000);
    let mut c = boot(make(), &machine, opts(1), T0);
    c.exec.real = true;
    call(&mut c, 0, "hold", hold_args("w1", 4242, 5000));
    let mut x = run_args("p", "x");
    x["start_within_s"] = json!(10);
    call(&mut c, 1, "submit", x);
    call(&mut c, 2, "submit", run_args("p", "w"));
    machine.alive.lock().unwrap().remove(&4242);
    call(&mut c, 3600, "status", json!({}));
    let x = state_of(&c, "p", "x");
    assert_eq!(x.finished_at, Some(rfc3339(T0 + 11_000)), "{x:?}");
    let w = state_of(&c, "p", "w");
    assert_eq!(w.state, RunState::Running);
    assert_eq!(w.started_at, Some(rfc3339(T0 + 3_600_000)), "{w:?}");
}

/// D4: a `cancel` that comes after the outcome is decided changes nothing.
fn a_cancel_after_the_decided_outcome_is_not_recorded<S: Store>(make: Make<S>) {
    let mut c = boot(make(), &Machine::default(), opts(4), T0);
    call(&mut c, 0, "submit", run_args("p", "a"));
    c.exec.decided = true;
    call(&mut c, 1, "cancel", json!({"project": "p", "run_id": "a"}));
    assert_eq!(state_of(&c, "p", "a").cancel_requested_at, None);
    assert!(c.exec.cancelled.is_empty());
    c.finish("p", "a", T0 + 1000, Outcome::Succeeded).unwrap();
    assert_eq!(state_of(&c, "p", "a").outcome, Some(Outcome::Succeeded));
}

fn a_threshold_over_half_of_the_memory_is_halved<S: Store>(make: Make<S>) {
    let machine = Machine::default();
    *machine.free_mib.lock().unwrap() = Some(10 * 1024);
    *machine.total_mib.lock().unwrap() = Some(16 * 1024);
    let o = CoreOptions {
        min_free_memory_mib: 24 * 1024,
        ..opts(4)
    };
    let mut c = boot(make(), &machine, o, T0);
    assert_eq!(c.warnings.len(), 1, "{:?}", c.warnings);
    assert!(c.warnings[0].contains("24576") && c.warnings[0].contains("8192"));
    // 10 GiB free over an 8 GiB threshold: 1000 MiB start (the whole 24 GiB would hold it).
    call(&mut c, 0, "submit", limited("p", "a", 1000));
    assert_eq!(state_of(&c, "p", "a").state, RunState::Running);
    call(&mut c, 0, "submit", limited("p", "b", 10_000));
    assert_eq!(state_of(&c, "p", "b").wait_reason, Some(WaitReason::Memory));
    // A threshold within half of the memory, or none, is left alone and says nothing.
    for floor in [8 * 1024, 0] {
        let o = CoreOptions {
            min_free_memory_mib: floor,
            ..opts(4)
        };
        assert!(boot(make(), &machine, o, T0).warnings.is_empty());
    }
}

/// Measure, not a rule of the suite: SQLite with 2000 queued runs, `get` and `submit` each.
/// Before the change (review of d762c52, debug build): get 86 ms, submit 175 ms; after: 8.5 and 18.8.
/// Run with `cargo test --lib -- --ignored queue_of_2000 --nocapture`.
#[test]
#[ignore = "timing"]
fn queue_of_2000_is_cheap_on_sqlite() {
    let dir = TempDir::new();
    let store = SqliteStore::open(&dir.0.join("q.db"), 100, 1).unwrap();
    let mut c = boot(store, &Machine::default(), opts(0), T0);
    for i in 0..2000 {
        let id = format!("r{i}");
        c.store.submit_run(rec("p", &id), None, None).unwrap();
    }
    call(&mut c, 0, "get", json!({"project": "p", "run_id": "r0"}));
    let timed = |c: &mut Core<SqliteStore, Quiet>, at: u64, cmd: &str, args: Value| {
        let t = std::time::Instant::now();
        call(c, at, cmd, args);
        t.elapsed().as_secs_f64() * 1000.0
    };
    let get = timed(&mut c, 1, "get", json!({"project": "p", "run_id": "r1"}));
    let submit = timed(&mut c, 2, "submit", run_args("p", "extra"));
    eprintln!("2000 queued, SQLite: get {get:.1} ms, submit {submit:.1} ms");
    // `get` reads the queue once (8 ms of a debug build); `submit` ticks twice. Guards a return
    // of the per-record cost; the aim for `submit` is 15 ms (see the report of the round).
    assert!(
        get <= 15.0 && submit <= 25.0,
        "get {get} ms, submit {submit} ms"
    );
}

// ---------------------------------------------------------------- leases

fn hold_args(key: &str, pid: u32, created: u64) -> Value {
    json!({"class": "heavy", "label": "cargo test", "pid": pid, "pid_created_at": created, "key": key})
}

fn lease_ends_with_its_wrapper<S: Store>(make: Make<S>) {
    let machine = Machine::default();
    machine.alive.lock().unwrap().insert(4242, 5000);
    let mut c = boot(make(), &machine, opts(4), T0);
    let held = call(&mut c, 0, "hold", hold_args("w1", 4242, 5000));
    assert_eq!(held["result"]["lease"]["state"], "held");
    let mut heavy = run_args("p", "h");
    heavy["slot"] = json!("heavy");
    let r = call(&mut c, 1, "submit", heavy);
    assert_eq!(r["result"]["run"]["wait_reason"], "heavy_slot");
    // A wrapper that asks without a creation time gets the one the host reads.
    machine.alive.lock().unwrap().insert(4343, 6000);
    let mut bare = hold_args("w2", 4343, 0);
    bare.as_object_mut().unwrap().remove("pid_created_at");
    let second = call(&mut c, 2, "hold", bare);
    assert_eq!(second["result"]["lease"]["pid_created_at"], 6000);
    assert_eq!(second["result"]["lease"]["wait_reason"], "heavy_slot");
    // The wrapper dies without `unhold`: its lease goes at the next pass, the queue moves on.
    machine.alive.lock().unwrap().remove(&4242);
    call(&mut c, 3, "get", json!({"project": "p", "run_id": "h"}));
    assert!(c.store.lease("w1").unwrap().is_none());
    assert_eq!(state_of(&c, "p", "h").state, RunState::Running);
    // A PID that is reused (another creation time) is another process: the lease is gone.
    machine.alive.lock().unwrap().insert(4343, 9999);
    call(&mut c, 4, "status", json!({}));
    assert!(
        c.store.lease("w2").unwrap().is_none(),
        "waiting leases end too"
    );
    let again = call(&mut c, 5, "unhold", json!({"key": "w2"}));
    assert_eq!(again["result"]["unheld"], false);
}

fn restart_sweeps_leases<S: Store>(make: Make<S>) {
    let machine = Machine::default();
    machine.alive.lock().unwrap().insert(10, 111);
    let mut s = make();
    for (key, pid, created) in [("alive", 10, 111), ("dead", 11, 222)] {
        s.atomic(|s| {
            let order = s.next_order()?;
            s.put_lease(&LeaseRow {
                lease: Lease {
                    key: key.into(),
                    class: SlotClass::Heavy,
                    label: "w".into(),
                    pid,
                    pid_created_at: created,
                    priority: 0,
                    state: LeaseState::Held,
                    wait_reason: None,
                    requested_at: rfc3339(0),
                    granted_at: Some(rfc3339(0)),
                },
                order,
            })
        })
        .unwrap();
    }
    let c = boot(s, &machine, opts(4), T0);
    let keys: Vec<String> = c
        .store
        .leases()
        .unwrap()
        .into_iter()
        .map(|l| l.lease.key)
        .collect();
    assert_eq!(
        keys,
        ["alive"],
        "the wrapper that outlived the daemon keeps its lease"
    );
}

// ---------------------------------------------------------------- drain

fn drain_stops_the_queue<S: Store>(make: Make<S>) {
    let mut c = boot(make(), &Machine::default(), opts(1), T0);
    call(&mut c, 0, "submit", run_args("p", "a"));
    call(&mut c, 0, "submit", run_args("p", "b"));
    assert!(!c.drained(T0).unwrap());
    let d = call(&mut c, 1, "drain", json!({}));
    assert_eq!(
        d["result"],
        json!({"state": "draining", "running": 1, "queued": 1})
    );
    call(&mut c, 2, "drain", json!({}));
    let drains = kinds(&c)
        .iter()
        .filter(|k| k.starts_with("daemon_state"))
        .count();
    assert_eq!(drains, 1, "one event for two drains");
    // New keys are refused, an old key still answers, a repeat of `hold` too.
    let new = call(&mut c, 3, "submit", run_args("p", "c"));
    assert_eq!(new["error"]["code"], "draining");
    let old = call(&mut c, 3, "submit", run_args("p", "b"));
    assert_eq!(old["result"]["created"], false);
    let lease = call(&mut c, 3, "hold", hold_args("w", 1, 1));
    assert_eq!(lease["error"]["code"], "draining");
    assert_eq!(
        state_of(&c, "p", "b").wait_reason,
        Some(WaitReason::Draining)
    );
    // The last attempt ends: the daemon may exit; the queued run did not start and is kept.
    assert!(!c.drained(T0 + 9000).unwrap());
    c.finish("p", "a", T0 + 4000, Outcome::Succeeded).unwrap();
    // With nothing running it still stays 5 s from the `drain`, so a hidden window sees it.
    assert!(!c.drained(T0 + 5999).unwrap());
    assert!(c.drained(T0 + 6000).unwrap());
    assert_eq!(state_of(&c, "p", "b").state, RunState::Queued);
    assert_eq!(c.exec.started, ["a"]);
    // The next daemon on this database starts it.
    let next = boot(c.store, &Machine::default(), opts(1), T0 + 9000);
    assert_eq!(next.exec.started, ["b"]);
    assert!(!next.drained(T0 + 20_000).unwrap());
}

// ---------------------------------------------------------------- limits of time

fn deadlines_have_a_ceiling<S: Store>(make: Make<S>) {
    let mut c = boot(make(), &Machine::default(), opts(4), T0);
    let week = 7 * 24 * 3600;
    for (field, value) in [
        ("timeout_s", json!(week + 1)),
        ("timeout_s", json!(u64::MAX)),
        ("start_within_s", json!(week + 1)),
        ("start_within_s", json!(u64::MAX)),
    ] {
        let mut args = run_args("p", "big");
        args[field] = value;
        let r = call(&mut c, 0, "submit", args);
        assert_eq!(r["error"]["code"], "invalid_request", "{field}: {r}");
        assert_eq!(r["error"]["details"]["field"], field);
    }
    // Nothing was written: the key is free, and the ceiling itself is accepted.
    assert!(c.store.key("p", "big").unwrap().is_none());
    assert_eq!(c.store.latest_seq().unwrap(), 0);
    let mut ok = run_args("p", "big");
    ok["timeout_s"] = json!(week);
    ok["start_within_s"] = json!(week);
    assert_eq!(call(&mut c, 0, "submit", ok)["result"]["created"], true);
}

// ---------------------------------------------------------------- the stores

fn writes_need_atomic<S: Store>(make: Make<S>) {
    let mut s = make();
    let r = rec("p", "a");
    let row = RunRow {
        rec: r,
        order: 1,
        expire_at_ms: None,
        finished_ms: None,
        cancel_reason: None,
        decided: None,
        env: None,
        stdin: None,
        pin: None,
        report: false,
        result_file: None,
        claim_file: None,
    };
    let ev = Event {
        seq: 1,
        at: rfc3339(0),
        body: EventBody::DaemonState {
            state: DaemonState::Running,
        },
    };
    let key = KeyRow {
        fingerprint: None,
        closed_at_ms: None,
        pruned: false,
    };
    assert!(s.bump(Counter::Seq).is_err());
    assert!(s.put_run(&row).is_err());
    assert!(s.delete_run("p", "a").is_err());
    assert!(s.put_key("p", "a", &key).is_err());
    assert!(s.write_event(&ev).is_err());
    assert!(s.write_start(1, 1).is_err());
    assert!(s.doc_put(Doc::Alerts, "x", "{}").is_err());
    assert!(s.doc_del(Doc::Alerts, "x").is_err());
    assert_eq!(s.counter(Counter::Seq).unwrap(), 0, "nothing changed");
    // Inside `atomic` every one of them works.
    s.atomic(|s| {
        s.bump(Counter::Seq)?;
        s.put_run(&row)?;
        s.put_key("p", "a", &key)
    })
    .unwrap();
    assert_eq!(s.counter(Counter::Seq).unwrap(), 1);
}

/// What `atomic` costs is the size of its changes, not of the state: with 10 000 runs stored
/// a `submit_run` took 15.9 ms when `atomic` copied the state; here it must stay far below.
#[test]
fn memory_atomic_does_not_copy_the_state() {
    let mut s = MemoryStore::new("mem", 100);
    for n in 0..10_000 {
        assert_eq!(
            s.submit_run(rec("p", &format!("r{n}")), None, None)
                .unwrap(),
            Submit::Created
        );
    }
    let started = std::time::Instant::now();
    for n in 0..200 {
        s.submit_run(rec("p", &format!("x{n}")), None, None)
            .unwrap();
        s.emit(
            T0,
            EventBody::DaemonState {
                state: DaemonState::Running,
            },
        )
        .unwrap();
    }
    let each = started.elapsed() / 200;
    assert!(
        each < std::time::Duration::from_millis(2),
        "{each:?} per submit with 10k runs"
    );
    // A failure still undoes everything, the event window included.
    let before = s.events_after(0, usize::MAX).unwrap();
    let failed: Result<()> = s.atomic(|s| {
        for _ in 0..150 {
            s.emit(
                T0,
                EventBody::DaemonState {
                    state: DaemonState::Running,
                },
            )?;
        }
        s.submit_run(rec("p", "doomed"), None, None)?;
        Err(StoreError("no".into()))
    });
    assert!(failed.is_err());
    assert_eq!(s.events_after(0, usize::MAX).unwrap(), before);
    assert!(s.run("p", "doomed").unwrap().is_none() && s.key("p", "doomed").unwrap().is_none());
    assert_eq!(s.latest_seq().unwrap(), before.last().unwrap().seq);
}

/// The primitives that write are called inside `atomic` only: the core and the stand-in use
/// the domain methods and `atomic`, never a bare `bump` or `write_*` (a runtime check of the
/// same rule is in `writes_need_atomic`).
#[test]
fn the_core_does_not_call_write_primitives() {
    let sources = [
        ("core.rs", include_str!("core.rs")),
        ("core_cmds.rs", include_str!("core_cmds.rs")),
        ("core_sched.rs", include_str!("core_sched.rs")),
        ("mock.rs", include_str!("../mock.rs")),
    ];
    let bare = [
        ".bump(",
        ".write_event(",
        ".write_start(",
        ".put_run(",
        ".put_key(",
        ".delete_run(",
        ".doc_put(",
        ".doc_del(",
    ];
    for (name, text) in sources {
        for call in bare {
            assert!(!text.contains(call), "{name} calls {call} directly");
        }
        // The typed documents are written only inside an `atomic` closure.
        for (n, line) in text.lines().enumerate() {
            let writes = [
                ".put_lease(",
                ".put_engine(",
                ".put_session(",
                ".remove_lease(",
                ".remove_session(",
                ".remove_engine(",
                ".put_alert(",
            ]
            .iter()
            .any(|w| line.contains(w));
            if writes {
                let from = text.lines().take(n + 1).collect::<Vec<_>>();
                let window = from[from.len().saturating_sub(12)..].join("\n");
                assert!(
                    window.contains("atomic("),
                    "{name}:{}: write outside atomic: {line}",
                    n + 1
                );
            }
        }
    }
}

// ---------------------------------------------------------------- watchers and the alarm command

fn alert_ids<S: Store>(c: &Core<S, Quiet>) -> Vec<String> {
    c.store
        .alerts()
        .unwrap()
        .into_iter()
        .map(|a| a.id)
        .collect()
}

fn count_kind<S: Store>(c: &Core<S, Quiet>, kind: &str) -> usize {
    kinds(c).iter().filter(|k| k.starts_with(kind)).count()
}

fn beat<S: Store>(c: &mut Core<S, Quiet>, at_s: u64, ready: u32, running: u32) {
    let args = json!({"project": "p", "interval_s": 10, "ready": ready, "running": running});
    assert_eq!(call(c, at_s, "heartbeat", args)["ok"], true);
}

fn missed_heartbeat_burns_and_goes<S: Store>(make: Make<S>) {
    let mut c = boot(make(), &Machine::default(), opts(4), T0);
    beat(&mut c, 0, 0, 0);
    c.tick(T0 + 30_000).unwrap();
    assert!(alert_ids(&c).is_empty(), "three periods are not over yet");
    c.tick(T0 + 31_000).unwrap();
    assert_eq!(alert_ids(&c), ["engine_heartbeat_missed:p"]);
    let a = c.store.alerts().unwrap().remove(0);
    assert_eq!((a.since, a.notified), (rfc3339(T0 + 30_000), None));
    // Burning for a long time is one alert, one event.
    c.tick(T0 + 900_000).unwrap();
    assert_eq!(count_kind(&c, "alert_raised"), 1);
    // The restart does not raise it again, and does not clear it.
    let mut c = Core::new(
        c.store,
        Quiet::default(),
        Box::new(Machine::default()),
        opts(4),
        T0 + 901_000,
    )
    .unwrap();
    assert_eq!(alert_ids(&c), ["engine_heartbeat_missed:p"]);
    assert_eq!(
        (
            count_kind(&c, "alert_raised"),
            count_kind(&c, "alert_cleared")
        ),
        (1, 0)
    );
    // A heartbeat takes it away; a planned stop is not a miss.
    beat(&mut c, 1000, 0, 0);
    c.tick(T0 + 1_001_000).unwrap();
    assert!(alert_ids(&c).is_empty());
    assert_eq!(count_kind(&c, "alert_cleared"), 1);
    let stop =
        json!({"project": "p", "interval_s": 10, "ready": 0, "running": 0, "state": "stopping"});
    call(&mut c, 2000, "heartbeat", stop);
    c.tick(T0 + 9_000_000).unwrap();
    assert!(alert_ids(&c).is_empty(), "a stopping engine is not watched");
}

fn a_vanished_engine_is_forgotten_after_a_day<S: Store>(make: Make<S>) {
    const DAY_S: u64 = 24 * 3600;
    let mut c = boot(make(), &Machine::default(), opts(4), T0);
    beat(&mut c, 0, 0, 0);
    c.tick(T0 + (DAY_S - 1) * 1000).unwrap();
    assert!(c.store.engine("p").unwrap().is_some());
    assert_eq!(alert_ids(&c), ["engine_heartbeat_missed:p"]);
    assert_eq!(c.awake_inputs().unwrap(), (0, true));
    c.tick(T0 + (DAY_S + 1) * 1000).unwrap();
    let status = call(&mut c, DAY_S + 1, "status", json!({}));
    assert_eq!(status["result"]["engines"], json!([]));
    assert!(alert_ids(&c).is_empty());
    assert_eq!(count_kind(&c, "alert_cleared"), 1);
    assert_eq!(c.awake_inputs().unwrap(), (0, false));
    beat(&mut c, DAY_S + 2, 0, 0);
    c.tick(T0 + (DAY_S + 2) * 1000).unwrap();
    assert!(c.store.engine("p").unwrap().is_some());
    assert!(alert_ids(&c).is_empty());
}

fn a_restart_counts_a_heartbeat_from_the_saved_one<S: Store>(make: Make<S>) {
    let mut c = boot(make(), &Machine::default(), opts(4), T0);
    beat(&mut c, 0, 0, 0);
    let c = Core::new(
        c.store,
        Quiet::default(),
        Box::new(Machine::default()),
        opts(4),
        T0 + 40_000,
    )
    .unwrap();
    assert_eq!(
        alert_ids(&c),
        ["engine_heartbeat_missed:p"],
        "40 s after the saved 0 s"
    );
}

fn a_stuck_queue_burns_after_its_time<S: Store>(make: Make<S>) {
    let (mut c, machine) = memory_boot(make, 10);
    call(&mut c, 0, "submit", run_args("p", "a"));
    assert_eq!(state_of(&c, "p", "a").wait_reason, Some(WaitReason::Memory));
    c.tick(T0 + 1000).unwrap();
    c.tick(T0 + 59_000).unwrap();
    assert!(
        alert_ids(&c).is_empty(),
        "60 s from the first tick that saw it: not yet"
    );
    c.tick(T0 + 61_000).unwrap();
    assert_eq!(alert_ids(&c), ["queue_stuck"]);
    // A restart keeps it at once, with no new wait.
    let mut c = Core::new(
        c.store,
        Quiet::default(),
        Box::new(machine.clone()),
        CoreOptions {
            min_free_memory_mib: 24 * 1024,
            ..opts(32)
        },
        T0 + 62_000,
    )
    .unwrap();
    assert_eq!(
        (alert_ids(&c), count_kind(&c, "alert_raised")),
        (vec!["queue_stuck".to_string()], 1)
    );
    // Memory comes back, the run starts, the alert goes.
    *machine.free_mib.lock().unwrap() = Some(64 * 1024);
    c.tick(T0 + 63_000).unwrap();
    assert!(alert_ids(&c).is_empty());
    assert_eq!(count_kind(&c, "alert_cleared"), 1);
}

fn a_drain_is_not_a_stall<S: Store>(make: Make<S>) {
    let (mut c, _machine) = memory_boot(make, 10);
    call(&mut c, 0, "submit", run_args("p", "a"));
    beat(&mut c, 0, 3, 0);
    call(&mut c, 1, "drain", json!({}));
    c.tick(T0 + 5_000_000).unwrap();
    // The engine is silent by now, but no stall alert burns while draining.
    assert_eq!(alert_ids(&c), ["engine_heartbeat_missed:p"]);
}

fn an_idle_engine_burns_after_ten_minutes<S: Store>(make: Make<S>) {
    let mut c = boot(make(), &Machine::default(), opts(4), T0);
    for s in (0..=700).step_by(5) {
        beat(&mut c, s, 2, 0);
    }
    assert_eq!(
        alert_ids(&c),
        ["engine_idle:p"],
        "ready work, nothing of the project, 10 min"
    );
    // Work of the project in the daemon ends it.
    call(&mut c, 701, "submit", run_args("p", "a"));
    beat(&mut c, 702, 2, 0);
    assert!(alert_ids(&c).is_empty());
    // The engine counting work as running is not idle either.
    c.finish("p", "a", T0 + 703_000, Outcome::Succeeded)
        .unwrap();
    for s in (703..=1400).step_by(5) {
        beat(&mut c, s, 2, 1);
    }
    assert!(alert_ids(&c).is_empty());
}

fn silent_and_busy_runs_burn_while_they_run<S: Store>(make: Make<S>) {
    let mut c = boot(make(), &Machine::default(), opts(4), T0);
    call(&mut c, 0, "submit", run_args("p", "a"));
    let key = ("p".to_string(), "a".to_string());
    c.watch.high.insert(key, 120);
    c.store
        .edit_run("p", "a", |_, row| {
            row.rec.silent = true;
            row.rec.silent_since = Some(rfc3339(T0 + 500));
            Ok(Some(()))
        })
        .unwrap();
    c.tick(T0 + 1000).unwrap();
    assert_eq!(alert_ids(&c), ["run_processes_high:p:a", "run_silent:p:a"]);
    c.finish("p", "a", T0 + 2000, Outcome::Succeeded).unwrap();
    c.tick(T0 + 3000).unwrap();
    assert!(alert_ids(&c).is_empty(), "a run that ended burns nothing");
    assert!(c.watch.high.is_empty());
}

fn alarm_over<S: Store>(
    make: Make<S>,
    dir: &TempDir,
    program: &[&str],
    repeat_ms: u64,
) -> (Core<S, Quiet>, Alarm) {
    let mut c = boot(make(), &Machine::default(), opts(4), T0);
    beat(&mut c, 0, 0, 0);
    let cmd = program.iter().map(|s| s.to_string()).collect();
    (c, Alarm::new(cmd, dir.0.join("alarm"), repeat_ms))
}

/// Steps the alarm at the fake moment `at_ms` until no command is in flight.
fn settle_alarm<S: Store>(c: &mut Core<S, Quiet>, alarm: &mut Alarm, at_ms: u64) {
    let end = std::time::Instant::now() + std::time::Duration::from_secs(20);
    c.tick(at_ms).unwrap();
    loop {
        alarm.step(c, at_ms, &|m| eprintln!("{m}")).unwrap();
        if alarm.in_flight() == 0 {
            return;
        }
        assert!(std::time::Instant::now() < end, "the command never ended");
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}

fn the_alarm_command_repeats_while_the_alert_burns<S: Store>(make: Make<S>) {
    let dir = TempDir::new();
    let calls = dir.0.join("calls.txt").to_string_lossy().into_owned();
    let (mut c, mut alarm) = alarm_over(
        make,
        &dir,
        &["cmd.exe", "/c", "more", ">>", &calls],
        3_600_000,
    );
    let t = |min: u64| T0 + 31_000 + min * 60_000;
    let said = || {
        std::fs::read_to_string(&calls)
            .unwrap_or_default()
            .matches("engine_heartbeat_missed")
            .count()
    };
    settle_alarm(&mut c, &mut alarm, t(0));
    let a = c.store.alerts().unwrap().remove(0);
    let n = a.notified.unwrap();
    assert_eq!(
        (n.count, n.last_at, n.last_exit_code),
        (1, rfc3339(t(0)), Some(0))
    );
    assert_eq!(said(), 1);
    // A restart of the daemon does not call it again at once.
    let store = c.store;
    c = Core::new(
        store,
        Quiet::default(),
        Box::new(Machine::default()),
        opts(4),
        t(10),
    )
    .unwrap();
    alarm = Alarm::new(
        vec![
            "cmd.exe".into(),
            "/c".into(),
            "more".into(),
            ">>".into(),
            calls.clone(),
        ],
        dir.0.join("alarm"),
        3_600_000,
    );
    settle_alarm(&mut c, &mut alarm, t(10));
    settle_alarm(&mut c, &mut alarm, t(59));
    assert_eq!(said(), 1, "not before the hour");
    settle_alarm(&mut c, &mut alarm, t(60));
    assert_eq!(said(), 2);
    assert!(
        std::fs::read_to_string(&calls)
            .unwrap()
            .contains("\"count\":2")
    );
    assert_eq!(
        c.store.alerts().unwrap()[0]
            .notified
            .as_ref()
            .unwrap()
            .count,
        2
    );
    // The condition goes: the alert is cleared and the command is never called again.
    beat(&mut c, 61 * 60 + 31, 0, 0);
    settle_alarm(&mut c, &mut alarm, t(61));
    assert!(alert_ids(&c).is_empty());
    // The engine keeps beating for two more hours: nothing burns, the command is not called.
    for sec in (0..7200).step_by(20) {
        beat(&mut c, 61 * 60 + 31 + sec, 0, 0);
        settle_alarm(&mut c, &mut alarm, t(61) + sec * 1000);
    }
    assert_eq!(said(), 2);
    assert_eq!(
        (
            count_kind(&c, "alert_raised"),
            count_kind(&c, "alert_cleared")
        ),
        (1, 1)
    );
}

fn a_hung_command_is_killed_and_does_not_hold_the_next<S: Store>(make: Make<S>) {
    let dir = TempDir::new();
    let (mut c, mut alarm) = alarm_over(
        make,
        &dir,
        &["cmd.exe", "/c", "ping", "-n", "60", "127.0.0.1"],
        3_600_000,
    );
    alarm.timeout_s = 2;
    let t0 = std::time::Instant::now();
    settle_alarm(&mut c, &mut alarm, T0 + 31_000);
    let took = t0.elapsed();
    assert!(
        took > std::time::Duration::from_secs(1) && took < std::time::Duration::from_secs(10),
        "{took:?}"
    );
    // The killed command is an alert of its own too: the first one is found by its kind.
    let beat = |c: &Core<S, Quiet>| {
        let all = c.store.alerts().unwrap().into_iter();
        let mut beat = all.filter(|a| a.kind == AlertKind::EngineHeartbeatMissed);
        beat.next().unwrap().notified.unwrap()
    };
    let n = beat(&c);
    assert_eq!(
        (n.count, n.last_exit_code),
        (1, Some(-1)),
        "killed by its time: no exit code"
    );
    // The next one is not held: an hour later it is called again.
    settle_alarm(&mut c, &mut alarm, T0 + 31_000 + 3_600_000);
    assert_eq!(beat(&c).count, 2);
}

fn a_failing_command_is_written_down<S: Store>(make: Make<S>) {
    let dir = TempDir::new();
    let (mut c, mut alarm) = alarm_over(make, &dir, &["cmd.exe", "/c", "exit", "7"], 0);
    settle_alarm(&mut c, &mut alarm, T0 + 31_000);
    let n = c.store.alerts().unwrap()[0].notified.clone().unwrap();
    assert_eq!((n.count, n.last_exit_code), (1, Some(7)));
    // `repeat_min` 0: once. Within the day that the record is kept.
    settle_alarm(&mut c, &mut alarm, T0 + 31_000 + 82_800_000);
    assert_eq!(
        c.store.alerts().unwrap()[0]
            .notified
            .as_ref()
            .unwrap()
            .count,
        1
    );
}

fn a_flapping_alert_is_not_called_again_before_the_repeat<S: Store>(make: Make<S>) {
    let dir = TempDir::new();
    let calls = dir.0.join("calls.txt").to_string_lossy().into_owned();
    let (mut c, mut alarm) = alarm_over(
        make,
        &dir,
        &["cmd.exe", "/c", "more", ">>", &calls],
        3_600_000,
    );
    // A heartbeat every 32 s at `interval_s` 10: missed for 2 s of each 32, again and again.
    for s in 0..=320 {
        if s % 32 == 0 {
            beat(&mut c, s, 0, 0);
        }
        settle_alarm(&mut c, &mut alarm, T0 + s * 1000);
    }
    assert!(count_kind(&c, "alert_raised") >= 9, "the alert did flap");
    let said = std::fs::read_to_string(&calls).unwrap_or_default();
    assert_eq!(said.matches("engine_heartbeat_missed").count(), 1, "{said}");
}

// ---------------------------------------------------------------- limits

/// `(value, source)` of one limit in an answer of `limits` or `set_limits`.
fn limit(answer: &Value, name: &str) -> (u64, String) {
    let l = &answer["result"]["limits"][name];
    let source = l["source"].as_str().unwrap_or_else(|| panic!("{answer}"));
    (l["value"].as_u64().unwrap(), source.to_string())
}

fn running<S: Store>(c: &Core<S, Quiet>) -> u32 {
    c.store.count_runs(RunState::Running).unwrap()
}

fn fewer_slots_stop_nothing_and_more_start_the_waiting<S: Store>(make: Make<S>) {
    let mut c = boot(make(), &Machine::default(), opts(2), T0);
    for id in ["a", "b", "c", "d"] {
        call(&mut c, 0, "submit", run_args("p", id));
    }
    assert_eq!(running(&c), 2);
    let r = call(
        &mut c,
        1,
        "set_limits",
        json!({"slots": 1, "project_limit": 1}),
    );
    assert_eq!(limit(&r, "slots"), (1, "saved".to_string()));
    assert_eq!((running(&c), c.exec.cancelled.len()), (2, 0));
    c.finish("p", "a", T0 + 2000, Outcome::Succeeded {})
        .unwrap();
    // One still runs: the lowered limit holds, the waiting one says why.
    assert_eq!(running(&c), 1);
    let waits = state_of(&c, "p", "c").wait_reason;
    assert_eq!(waits, Some(WaitReason::MachineSlots));
    // The answer comes after the pass: nobody has to restart or to tick.
    call(
        &mut c,
        3,
        "set_limits",
        json!({"slots": 4, "project_limit": 4}),
    );
    assert_eq!(running(&c), 3);
    assert_eq!(c.exec.started, ["a", "b", "c", "d"]);
}

fn a_refused_write_changes_nothing<S: Store>(make: Make<S>) {
    let machine = Machine::default();
    *machine.total_mib.lock().unwrap() = Some(1000);
    let o = CoreOptions {
        project_limit: 3,
        pinned: vec!["min_free_memory_mib"],
        ..opts(4)
    };
    let mut c = boot(make(), &machine, o, T0);
    let before = call(&mut c, 0, "limits", json!({}));
    assert_eq!(limit(&before, "slots"), (4, "default".to_string()));
    assert_eq!(
        limit(&before, "min_free_memory_mib"),
        (0, "flag".to_string())
    );
    assert_eq!(before["result"]["memory_total_mib"], 1000);
    assert_eq!(limit(&before, "flow"), (1, "default".to_string()));
    let listed = before["result"]["limits"].as_object().unwrap().len();
    assert_eq!(listed, LIMITS.len(), "{before}");
    assert_eq!(before["result"].get("warning"), None);
    for (args, field) in [
        (json!({"slots": 0}), "slots"),
        (json!({"slots": 257}), "slots"),
        // The project limit left as it is (3) is over the new slots.
        (json!({"slots": 2}), "project_limit"),
        (json!({"heavy_slots": 5}), "heavy_slots"),
        (
            json!({"project_limit": 0, "heavy_slots": 2}),
            "project_limit",
        ),
        (json!({"min_free_memory_mib": 1}), "min_free_memory_mib"),
        (json!({"slots": 8, "slotz": 1}), "args"),
        (json!({"slots": -1}), "args"),
        (json!({"flow": 3}), "flow"),
    ] {
        let r = call(&mut c, 1, "set_limits", args.clone());
        assert_eq!(r["error"]["code"], "invalid_request", "{args}: {r}");
        assert_eq!(r["error"]["details"]["field"], field, "{args}: {r}");
        assert_eq!(c.store.saved_limits().unwrap(), BTreeMap::new(), "{args}");
    }
    let after = call(&mut c, 2, "limits", json!({}));
    assert_eq!(after["result"], before["result"]);
}

#[test]
fn saved_limits_survive_a_restart_and_a_start_flag_wins() {
    let dir = TempDir::new();
    let path = dir.0.join("limits.db");
    let machine = Machine::default();
    *machine.total_mib.lock().unwrap() = Some(1000);
    let open = |pinned: Vec<&'static str>, now| {
        let store = SqliteStore::open(&path, 100, now).unwrap();
        let o = CoreOptions {
            slots: 4,
            pinned,
            ..CoreOptions::default()
        };
        boot(store, &machine, o, now)
    };
    let mut c = open(Vec::new(), T0);
    let new = json!({"slots": 50, "heavy_slots": 2, "min_free_memory_mib": 900,
                     "max_processes": 2000, "max_spawn_ms": 0});
    assert_eq!(call(&mut c, 0, "set_limits", new)["ok"], true);
    drop(c);
    let mut c = open(Vec::new(), T0 + 1000);
    let r = call(&mut c, 2, "limits", json!({}));
    assert_eq!(limit(&r, "slots"), (50, "saved".to_string()));
    assert_eq!(limit(&r, "heavy_slots"), (2, "saved".to_string()));
    assert_eq!(limit(&r, "project_limit"), (3, "default".to_string()));
    assert_eq!(limit(&r, "max_processes"), (2000, "saved".to_string()));
    assert_eq!(limit(&r, "max_spawn_ms"), (0, "saved".to_string()));
    // Over half of the memory: a saved threshold stands and is warned about.
    assert_eq!(limit(&r, "min_free_memory_mib"), (900, "saved".to_string()));
    let warning = r["result"]["warning"].as_str().unwrap();
    assert!(warning.contains("over half"), "{warning}");
    drop(c);
    let mut c = open(vec!["slots"], T0 + 3000);
    let r = call(&mut c, 4, "limits", json!({}));
    assert_eq!(limit(&r, "slots"), (4, "flag".to_string()));
    let r = call(&mut c, 5, "set_limits", json!({"slots": 8}));
    assert_eq!(r["error"]["details"]["field"], "slots", "{r}");
    // The other limits are still writable, and the saved `slots` is kept for a start without the flag.
    let r = call(&mut c, 6, "set_limits", json!({"project_limit": 4}));
    assert_eq!(limit(&r, "project_limit"), (4, "saved".to_string()));
    assert_eq!(c.store.saved_limits().unwrap()["slots"], 50);
}

#[test]
fn saved_limits_that_cannot_stand_give_the_defaults_and_a_warning() {
    let dir = TempDir::new();
    let path = dir.0.join("limits.db");
    let machine = Machine::default();
    *machine.total_mib.lock().unwrap() = Some(1000);
    let open = |now| {
        let store = SqliteStore::open(&path, 100, now).unwrap();
        let o = CoreOptions {
            min_free_memory_mib: 100,
            project_limit: 3,
            ..opts(4)
        };
        boot(store, &machine, o, now)
    };
    drop(open(T0));
    let write = |value: &str| {
        let sql = "INSERT OR REPLACE INTO meta(name, value) VALUES ('limits', ?1)";
        let db = rusqlite::Connection::open(&path).unwrap();
        db.execute(sql, [value]).unwrap();
    };
    for (now, broken) in [(1, r#"{"slots":"#), (2, r#"{"slots":-1}"#)] {
        write(broken);
        let mut c = open(T0 + now);
        assert!(c.warnings[0].contains("unreadable"), "{:?}", c.warnings);
        let r = call(&mut c, now, "limits", json!({}));
        assert_eq!(limit(&r, "slots"), (4, "default".to_string()), "{broken}");
    }
    // `set_limits` writes over what cannot be read.
    let mut c = open(T0 + 3);
    let r = call(&mut c, 3, "set_limits", json!({"slots": 8}));
    assert_eq!(limit(&r, "slots"), (8, "saved".to_string()), "{r}");
    drop(c);

    write(r#"{"slots":0,"heavy_slots":9,"project_limit":4,"min_free_memory_mib":1001}"#);
    let mut c = open(T0 + 4);
    assert_eq!(c.warnings.len(), 3, "{:?}", c.warnings);
    let r = call(&mut c, 4, "limits", json!({}));
    assert_eq!(limit(&r, "slots"), (4, "default".to_string()));
    assert_eq!(limit(&r, "heavy_slots"), (1, "default".to_string()));
    assert_eq!(limit(&r, "project_limit"), (4, "saved".to_string()));
    assert_eq!(
        limit(&r, "min_free_memory_mib"),
        (100, "default".to_string())
    );
    let r = call(&mut c, 5, "set_limits", json!({"slots": 2}));
    let why = r["error"]["message"].as_str().unwrap();
    assert!(why.ends_with("lower it in the same request"), "{why}");
}

/// Too many processes or a slow process start holds new attempts and leases back; the running
/// one is not touched, `status` and `list` give the numbers, and all starts once it is over.
fn a_loaded_machine_holds_new_starts_and_leaves_the_running<S: Store>(make: Make<S>) {
    let machine = Machine::default();
    machine.alive.lock().unwrap().insert(4242, 5000);
    let mut c = boot(make(), &machine, opts(8), T0);
    call(&mut c, 0, "submit", run_args("p", "a"));
    fn waits<S: Store>(c: &Core<S, Quiet>, id: &str) -> Option<WaitReason> {
        state_of(c, "p", id).wait_reason
    }
    for (at, processes, spawn_ms) in [(1, MAX_PROCESSES, Some(11)), (2, 100, Some(MAX_SPAWN_MS))] {
        machine.loaded(processes, spawn_ms);
        call(&mut c, at, "submit", run_args("p", &format!("b{at}")));
        assert_eq!(
            waits(&c, &format!("b{at}")),
            Some(WaitReason::MachinePressure)
        );
    }
    let lease = call(&mut c, 3, "hold", hold_args("w1", 4242, 5000));
    assert_eq!(
        lease["result"]["lease"]["wait_reason"], "machine_pressure",
        "{lease}"
    );
    assert_eq!((running(&c), c.exec.cancelled.len()), (1, 0));
    for cmd in ["status", "list"] {
        let r = call(&mut c, 4, cmd, json!({}));
        let load = &r["result"]["load"];
        assert_eq!(load["pressure"], true, "{r}");
        assert_eq!(load["spawn_ms"], MAX_SPAWN_MS, "{r}");
        assert_eq!(load["max_processes"], MAX_PROCESSES, "{r}");
    }
    machine.loaded(
        MAX_PROCESSES - MAX_PROCESSES / 20 - 1,
        Some(MAX_SPAWN_MS - 1),
    );
    c.tick(T0 + 5000).unwrap();
    assert_eq!(c.exec.started, ["a", "b1", "b2"]);
    let r = call(&mut c, 6, "list", json!({}));
    assert_eq!(r["result"].get("load"), None, "{r}");
    // 0 switches a check off; above the range is refused.
    machine.loaded(5000, Some(9000));
    for (args, field) in [
        (json!({"max_processes": 1_000_001}), "max_processes"),
        (json!({"max_spawn_ms": 10_001}), "max_spawn_ms"),
    ] {
        let r = call(&mut c, 7, "set_limits", args);
        assert_eq!(r["error"]["details"]["field"], field, "{r}");
    }
    call(&mut c, 8, "submit", run_args("p", "d"));
    assert_eq!(waits(&c, "d"), Some(WaitReason::MachinePressure));
    let off = json!({"max_processes": 0, "max_spawn_ms": 0});
    assert_eq!(call(&mut c, 9, "set_limits", off)["ok"], true);
    assert_eq!(waits(&c, "d"), None);
}

/// The processor and the pools hold like the count of processes: from the limit, let go 5 % below
/// it, and ring if it lasts.
fn a_busy_processor_or_full_pools_hold<S: Store>(make: Make<S>) {
    for (max, cpu, part) in [
        (MAX_CPU_PERCENT, true, "CPU 70% (max 70)"),
        (MAX_POOL_MIB, false, "kernel pools 14336 MiB (max 14336)"),
    ] {
        let machine = Machine::default();
        let measured = |value: u64| {
            *machine.load.lock().unwrap() = Some(Load {
                cpu_percent: cpu.then_some(value),
                pool_mib: if cpu { 0 } else { value },
                ..Load::default()
            });
        };
        measured(max - 1);
        let mut c = boot(make(), &machine, opts(8), T0);
        call(&mut c, 1, "submit", run_args("p", "a"));
        assert_eq!(c.exec.started, ["a"]);
        measured(max);
        call(&mut c, 2, "submit", run_args("p", "b"));
        let waits = state_of(&c, "p", "b").wait_reason;
        assert_eq!(waits, Some(WaitReason::MachinePressure));
        assert_eq!((running(&c), c.exec.cancelled.len()), (1, 0));
        let load = call(&mut c, 3, "status", json!({}))["result"]["load"].clone();
        assert_eq!(load["pressure"], true, "{load}");
        let field = if cpu { "cpu_percent" } else { "pool_mib" };
        assert_eq!(load[field], max, "{load}");
        c.tick(T0 + (3 + PRESSURE_ALARM_S) * 1000).unwrap();
        let message = c.store.alerts().unwrap().remove(0).message;
        assert!(message.contains(part), "{message}");
        measured(max - max / 20);
        c.tick(T0 + 70_000).unwrap();
        assert_eq!(c.exec.started, ["a"]);
        measured(max - max / 20 - 1);
        c.tick(T0 + 71_000).unwrap();
        assert_eq!(c.exec.started, ["a", "b"]);
        assert!(c.store.alerts().unwrap().is_empty());
    }
}

/// The processor and the pools are of the whole machine: with nothing of its own going, the
/// service still starts one run or lease. Memory and the count of processes hold even then.
fn a_busy_machine_lets_one_of_its_own_start<S: Store>(make: Make<S>) {
    let machine = Machine::default();
    *machine.load.lock().unwrap() = Some(Load {
        cpu_percent: Some(100),
        pool_mib: MAX_POOL_MIB,
        ..Load::default()
    });
    // The wrappers of the two leases live.
    machine
        .alive
        .lock()
        .unwrap()
        .extend([(4242, 5000), (4343, 5000)]);
    let mut c = boot(make(), &machine, opts(8), T0);
    call(&mut c, 1, "submit", run_args("p", "a"));
    call(&mut c, 2, "submit", run_args("p", "b"));
    assert_eq!(c.exec.started, ["a"]);
    let waits = state_of(&c, "p", "b").wait_reason;
    assert_eq!(waits, Some(WaitReason::MachinePressure));
    let lease = call(&mut c, 3, "hold", hold_args("w1", 4242, 5000));
    assert_eq!(
        lease["result"]["lease"]["wait_reason"], "machine_pressure",
        "{lease}"
    );
    let cancel = json!({"project": "p", "run_id": "b"});
    call(&mut c, 4, "cancel", cancel);
    call(&mut c, 5, "unhold", json!({"key": "w1"}));
    c.finish("p", "a", T0 + 7000, Outcome::Succeeded).unwrap();
    // Nothing is going: a lease is given, and it holds the next run.
    let lease = call(&mut c, 8, "hold", hold_args("w2", 4343, 5000));
    assert_eq!(lease["result"]["lease"]["state"], "held", "{lease}");
    call(&mut c, 9, "submit", run_args("p", "d"));
    assert_eq!(c.exec.started, ["a"]);
    call(&mut c, 10, "unhold", json!({"key": "w2"}));
    assert_eq!(c.exec.started, ["a", "d"]);

    let machine = Machine::default();
    machine.loaded(MAX_PROCESSES, None);
    let mut c = boot(make(), &machine, opts(8), T0);
    call(&mut c, 1, "submit", run_args("p", "a"));
    assert!(c.exec.started.is_empty());
}

/// A quick start right after a slow one: the wait goes on while the slow one still counts.
fn a_slow_start_that_still_counts_holds<S: Store>(make: Make<S>) {
    let machine = Machine::default();
    let held = |held_ms| {
        *machine.load.lock().unwrap() = Some(Load {
            spawn_ms: Some(12),
            held_ms: Some(held_ms),
            ..Load::default()
        });
    };
    held(MAX_SPAWN_MS);
    let mut c = boot(make(), &machine, opts(8), T0);
    call(&mut c, 1, "submit", run_args("p", "a"));
    let waits = state_of(&c, "p", "a").wait_reason;
    assert_eq!(waits, Some(WaitReason::MachinePressure));
    let load = call(&mut c, 2, "status", json!({}))["result"]["load"].clone();
    assert_eq!(
        (&load["pressure"], &load["spawn_ms"]),
        (&json!(true), &json!(12))
    );
    held(MAX_SPAWN_MS - 1);
    c.tick(T0 + 3000).unwrap();
    assert_eq!(c.exec.started, ["a"]);
}

/// The wait after a slow start holds quietly: only a machine that is slow now rings.
fn only_a_machine_that_is_slow_now_rings<S: Store>(make: Make<S>) {
    let machine = Machine::default();
    let measured = |spawn_ms, held_ms| {
        *machine.load.lock().unwrap() = Some(Load {
            spawn_ms: Some(spawn_ms),
            held_ms: Some(held_ms),
            ..Load::default()
        });
    };
    measured(MAX_SPAWN_MS, MAX_SPAWN_MS);
    let mut c = boot(make(), &machine, opts(8), T0);
    call(&mut c, 1, "submit", run_args("p", "a"));
    let alerts = |c: &mut Core<S, Quiet>, at_s: u64| {
        c.tick(T0 + at_s * 1000).unwrap();
        c.store.alerts().unwrap().len()
    };
    // One slow start, measured again quickly a minute later: quiet, and the wait goes on.
    measured(12, MAX_SPAWN_MS);
    for at in [60, 62, 130] {
        assert_eq!(alerts(&mut c, at), 0, "{at}");
        let waits = state_of(&c, "p", "a").wait_reason;
        assert_eq!(waits, Some(WaitReason::MachinePressure), "{at}");
    }
    // The third quick one: over.
    measured(12, 0);
    assert_eq!(alerts(&mut c, 180), 0);
    assert_eq!(c.exec.started, ["a"]);
    // Two slow ones a minute apart ring; the first quick one after them ends the ringing.
    measured(MAX_SPAWN_MS, MAX_SPAWN_MS);
    assert_eq!(alerts(&mut c, 200), 0);
    assert_eq!(alerts(&mut c, 260), 0);
    assert_eq!(alerts(&mut c, 200 + PRESSURE_ALARM_S), 1);
    measured(12, MAX_SPAWN_MS);
    assert_eq!(alerts(&mut c, 320), 0);
    call(&mut c, 321, "submit", run_args("p", "b"));
    let waits = state_of(&c, "p", "b").wait_reason;
    assert_eq!(waits, Some(WaitReason::MachinePressure));
}

/// A wait that does not end rings, whatever the starts do: neither slow enough for the alarm of
/// a slow machine, nor calm enough to end the wait.
fn a_wait_that_does_not_end_rings<S: Store>(make: Make<S>) {
    // The start measured in each minute, the slowest still held being 1500 ms.
    let run = |spawn_ms: fn(u64) -> u64| {
        let machine = Machine::default();
        let measured = |spawn_ms| {
            *machine.load.lock().unwrap() = Some(Load {
                spawn_ms: Some(spawn_ms),
                held_ms: Some(1500),
                ..Load::default()
            });
        };
        measured(spawn_ms(0));
        let mut c = boot(make(), &machine, opts(8), T0);
        for at in 0..=600 {
            measured(spawn_ms(at / 60));
            c.tick(T0 + at * 1000).unwrap();
            let alerts = c.store.alerts().unwrap();
            assert_eq!(alerts.len(), usize::from(at >= RECOVER_ALARM_S), "{at}");
        }
        c.store.alerts().unwrap().remove(0).message
    };
    let message = run(|_| 400);
    for part in ["waited 5 min", "takes 400 ms", "3 in a row under 300 ms"] {
        assert!(message.contains(part), "{message}");
    }
    // Slow and quick by turns: each slow one is gone before the alarm of a slow machine.
    run(|minute| if minute % 2 == 0 { 1500 } else { 50 });
}

/// One slow start and three quick ones: the wait is over long before it would ring.
fn a_wait_that_ends_in_time_is_quiet<S: Store>(make: Make<S>) {
    let machine = Machine::default();
    let mut c = boot(make(), &machine, opts(8), T0);
    for at in 0..=600 {
        let minute = at / 60;
        *machine.load.lock().unwrap() = Some(Load {
            spawn_ms: Some(if minute == 0 { 1500 } else { 50 }),
            held_ms: Some(if minute < 3 { 1500 } else { 0 }),
            ..Load::default()
        });
        c.tick(T0 + at * 1000).unwrap();
        assert!(c.store.alerts().unwrap().is_empty(), "{at}");
    }
}

fn pressure_that_holds_rings_and_goes<S: Store>(make: Make<S>) {
    let machine = Machine::default();
    machine.loaded(1527, None);
    let mut c = boot(make(), &machine, opts(4), T0);
    let alerts = |c: &Core<S, Quiet>| c.store.alerts().unwrap();
    c.tick(T0 + 61_000).unwrap();
    assert!(alerts(&c).is_empty());
    c.tick(T0 + PRESSURE_ALARM_S * 1000).unwrap();
    let a = &alerts(&c)[0];
    assert_eq!(a.kind, AlertKind::MachinePressure);
    assert!(
        a.message.contains("1527 processes (max 1500)"),
        "{}",
        a.message
    );
    machine.loaded(1000, Some(12));
    c.tick(T0 + 70_000).unwrap();
    assert!(alerts(&c).is_empty());
}

/// Waiting starts at the limit of processes and ends 5 % below it; a count that jitters at the
/// limit does not restart the clock of the alarm. A new limit is judged without the old band.
fn a_count_at_the_limit_holds_until_five_percent_below<S: Store>(make: Make<S>) {
    let machine = Machine::default();
    machine.loaded(MAX_PROCESSES - 1, None);
    let mut c = boot(make(), &machine, opts(8), T0);
    let pressed = |c: &mut Core<S, Quiet>, at: u64| {
        c.tick(T0 + at).unwrap();
        call(c, at / 1000, "status", json!({}))["result"]["load"]["pressure"] == true
    };
    assert!(!pressed(&mut c, 1000));
    let floor = MAX_PROCESSES - MAX_PROCESSES / 20;
    for (at, processes) in [
        (2000, MAX_PROCESSES),
        (30_000, floor),
        (50_000, MAX_PROCESSES - 1),
    ] {
        machine.loaded(processes, None);
        assert!(pressed(&mut c, at), "{processes}");
    }
    assert!(c.store.alerts().unwrap().is_empty());
    assert!(pressed(&mut c, 2000 + PRESSURE_ALARM_S * 1000));
    assert_eq!(c.store.alerts().unwrap().len(), 1);
    machine.loaded(floor - 1, None);
    assert!(!pressed(&mut c, 70_000));
    assert!(c.store.alerts().unwrap().is_empty());
    machine.loaded(MAX_PROCESSES, None);
    assert!(pressed(&mut c, 71_000));
    machine.loaded(MAX_PROCESSES - 1, None);
    let raised = json!({"max_processes": MAX_PROCESSES + 1});
    assert_eq!(call(&mut c, 72, "set_limits", raised)["ok"], true);
    assert!(!pressed(&mut c, 73_000));
}

// ---------------------------------------------------------------- priority classes

/// `hold_args` with a priority, for a wrapper that lives.
fn ranked(machine: &Machine, key: &str, pid: u32, priority: i32) -> Value {
    machine.alive.lock().unwrap().insert(pid, 5000);
    let mut args = hold_args(key, pid, 5000);
    args["priority"] = json!(priority);
    args
}

fn lease_of<S: Store>(c: &Core<S, Quiet>, key: &str) -> Lease {
    c.store.lease(key).unwrap().expect("lease exists").lease
}

fn heavy_run(id: &str, priority: i32) -> Value {
    let mut args = run_args("p", id);
    args["slot"] = json!("heavy");
    args["priority"] = json!(priority);
    args
}

fn two_heavy() -> CoreOptions {
    CoreOptions {
        heavy_slots: 2,
        ..opts(8)
    }
}

#[test]
fn a_wait_raises_the_rank_by_classes_up_to_k1() {
    let min = 60_000;
    assert_eq!(aged(priority::K3, AGING_MS - 1), priority::K3);
    assert_eq!(aged(priority::K3, 50 * min), priority::K2);
    assert_eq!(aged(priority::K4, AGING_MS), priority::K3);
    assert_eq!(aged(priority::K4, 180 * min), priority::K1);
    assert_eq!(aged(priority::K2, AGING_MS), priority::K1);
    // Never above K1 by waiting, never below what was asked.
    assert_eq!(aged(priority::K1, 600 * min), priority::K1);
    assert_eq!(aged(priority::K0, 600 * min), priority::K0);
    assert_eq!(aged(25, 600 * min), 25);
    assert_eq!(aged(i32::MIN, 0), i32::MIN);
    assert_eq!(aged(i32::MIN, u64::MAX), priority::K1);
    assert_eq!(aged(i32::MAX, u64::MAX), i32::MAX);
}

/// Pre-mortem: K4 asked first, K2 later, one heavy slot free of two with a reserve of one.
fn the_reserved_heavy_slot_goes_to_k2_past_an_earlier_k4<S: Store>(make: Make<S>) {
    let machine = Machine::default();
    let mut c = boot(make(), &machine, two_heavy(), T0);
    call(&mut c, 0, "submit", heavy_run("going", 0));
    assert_eq!(c.exec.started, ["going"]);
    let k4 = call(&mut c, 1, "hold", ranked(&machine, "k4", 11, priority::K4));
    assert_eq!(k4["result"]["lease"]["state"], "waiting", "{k4}");
    assert_eq!(
        k4["result"]["lease"]["wait_reason"], "heavy_reserved",
        "{k4}"
    );
    // A run of work (K3) does not take it either.
    call(&mut c, 2, "submit", heavy_run("work", 0));
    let waits = state_of(&c, "p", "work").wait_reason;
    assert_eq!(waits, Some(WaitReason::HeavyReserved));
    let k2 = call(&mut c, 3, "hold", ranked(&machine, "k2", 12, priority::K2));
    assert_eq!(k2["result"]["lease"]["state"], "held", "{k2}");
    assert_eq!(lease_of(&c, "k4").wait_reason, Some(WaitReason::HeavySlot));
    let status = call(&mut c, 4, "status", json!({}));
    let waiting = &status["result"]["slots"]["heavy"]["waiting"];
    assert_eq!(waiting.as_array().map(Vec::len), Some(1), "{status}");
    assert_eq!(waiting[0]["key"], "k4");
    assert_eq!(
        (&waiting[0]["priority"], &waiting[0]["priority_class"]),
        (&json!(-10), &json!("K4"))
    );
    call(&mut c, 5, "unhold", json!({"key": "k2"}));
    assert_eq!(
        lease_of(&c, "k4").wait_reason,
        Some(WaitReason::HeavyReserved)
    );
    // Both slots free: background takes one, the other stays kept.
    c.finish("p", "going", T0 + 6000, Outcome::Succeeded)
        .unwrap();
    assert_eq!(c.exec.started, ["going", "work"]);
    assert_eq!(lease_of(&c, "k4").state, LeaseState::Waiting);
    c.finish("p", "work", T0 + 7000, Outcome::Succeeded)
        .unwrap();
    assert_eq!(lease_of(&c, "k4").state, LeaseState::Held);
}

/// Pre-mortem: at 80 % with one run going K2 starts and K3 waits; at 90 % both wait.
fn a_busy_processor_holds_work_from_70_and_k2_from_85<S: Store>(make: Make<S>) {
    let machine = Machine::default();
    let cpu = |percent: u64| {
        *machine.load.lock().unwrap() = Some(Load {
            cpu_percent: Some(percent),
            ..Load::default()
        });
    };
    let run = |id: &str, priority: i32| {
        let mut args = run_args("p", id);
        args["priority"] = json!(priority);
        args
    };
    cpu(10);
    let mut c = boot(make(), &machine, opts(8), T0);
    call(&mut c, 0, "submit", run("going", 0));
    cpu(80);
    call(&mut c, 1, "submit", run("work", 0));
    call(&mut c, 2, "submit", run("check", priority::K2));
    assert_eq!(c.exec.started, ["going", "check"]);
    let waits = state_of(&c, "p", "work").wait_reason;
    assert_eq!(waits, Some(WaitReason::MachinePressure));
    cpu(90);
    call(&mut c, 3, "submit", run("check2", priority::K2));
    let waits = state_of(&c, "p", "check2").wait_reason;
    assert_eq!(waits, Some(WaitReason::MachinePressure));
    // The same band as at 70 %: held down to 5 % below the limit.
    cpu(MAX_CPU_URGENT_PERCENT - MAX_CPU_URGENT_PERCENT / 20);
    c.tick(T0 + 4000).unwrap();
    assert_eq!(c.exec.started, ["going", "check"]);
    cpu(80);
    c.tick(T0 + 5000).unwrap();
    assert_eq!(c.exec.started, ["going", "check", "check2"]);
    assert_eq!(state_of(&c, "p", "work").state, RunState::Queued);
}

/// A `submit` priority outside the classes is clamped, not refused: 500 is stored and gated as
/// 30, -500 as -10.
fn a_submit_priority_is_clamped_to_the_classes<S: Store>(make: Make<S>) {
    let machine = Machine::default();
    let cpu = |percent: u64| {
        *machine.load.lock().unwrap() = Some(Load {
            cpu_percent: Some(percent),
            ..Load::default()
        });
    };
    let run = |id: &str, priority: i32| {
        let mut args = run_args("p", id);
        args["priority"] = json!(priority);
        args
    };
    cpu(10);
    let mut c = boot(make(), &machine, opts(8), T0);
    call(&mut c, 0, "submit", run("going", 0));
    cpu(80);
    for (id, asked) in [("over", 500), ("top", priority::K0), ("under", -500)] {
        let r = call(&mut c, 1, "submit", run(id, asked));
        assert_eq!(r["ok"], true, "{r}");
    }
    assert_eq!(state_of(&c, "p", "over").priority, priority::K0);
    assert_eq!(state_of(&c, "p", "under").priority, priority::K4);
    assert_eq!(c.exec.started, ["going", "over", "top"]);
    let status = call(&mut c, 2, "status", json!({}));
    let load = &status["result"]["load"];
    assert_eq!(
        (&load["max_cpu_percent"], &load["max_cpu_urgent_percent"]),
        (&json!(MAX_CPU_PERCENT), &json!(MAX_CPU_URGENT_PERCENT)),
        "{status}"
    );
    cpu(90);
    for (id, asked) in [("over2", 500), ("top2", priority::K0)] {
        call(&mut c, 3, "submit", run(id, asked));
        let waits = state_of(&c, "p", id).wait_reason;
        assert_eq!(waits, Some(WaitReason::MachinePressure), "{id}");
    }
}

/// Background never starts on a busy processor, also when nothing of the service runs.
fn background_waits_for_a_quiet_processor<S: Store>(make: Make<S>) {
    let machine = Machine::default();
    let cpu = |percent: u64| {
        *machine.load.lock().unwrap() = Some(Load {
            cpu_percent: Some(percent),
            ..Load::default()
        });
    };
    cpu(MAX_CPU_PERCENT);
    let mut c = boot(make(), &machine, opts(8), T0);
    let k4 = call(&mut c, 0, "hold", ranked(&machine, "k4", 11, priority::K4));
    assert_eq!(
        k4["result"]["lease"]["wait_reason"], "machine_pressure",
        "{k4}"
    );
    let work = call(
        &mut c,
        1,
        "hold",
        ranked(&machine, "work", 12, priority::K3),
    );
    assert_eq!(work["result"]["lease"]["state"], "held", "{work}");
    call(&mut c, 2, "unhold", json!({"key": "work"}));
    assert_eq!(lease_of(&c, "k4").state, LeaseState::Waiting);
    cpu(MAX_CPU_PERCENT - MAX_CPU_PERCENT / 20 - 1);
    c.tick(T0 + 3000).unwrap();
    assert_eq!(lease_of(&c, "k4").state, LeaseState::Held);
}

/// Pre-mortem: K3 after 50 min ranks as K2, so it and a fresh K2 go by arrival; K4 after 3 h
/// ranks K1, above a fresh K2 and below a fresh K0.
fn a_long_wait_changes_the_order_only<S: Store>(make: Make<S>) {
    let machine = Machine::default();
    let mut c = boot(make(), &machine, opts(8), T0);
    call(
        &mut c,
        0,
        "hold",
        ranked(&machine, "first", 10, priority::K3),
    );
    call(
        &mut c,
        0,
        "hold",
        ranked(&machine, "work", 11, priority::K3),
    );
    call(
        &mut c,
        3000,
        "hold",
        ranked(&machine, "k2", 12, priority::K2),
    );
    let status = call(&mut c, 3000, "status", json!({}));
    let work = status["result"]["slots"]["heavy"]["waiting"][0].clone();
    assert_eq!(work["key"], "work", "{status}");
    assert_eq!(
        (&work["priority"], &work["rank"], &work["rank_class"]),
        (&json!(0), &json!(10), &json!("K2"))
    );
    call(&mut c, 3001, "unhold", json!({"key": "first"}));
    assert_eq!(lease_of(&c, "work").state, LeaseState::Held);
    assert_eq!(lease_of(&c, "work").priority, priority::K3);
    assert_eq!(lease_of(&c, "k2").state, LeaseState::Waiting);

    let machine = Machine::default();
    let mut c = boot(make(), &machine, opts(8), T0);
    call(
        &mut c,
        0,
        "hold",
        ranked(&machine, "first", 10, priority::K3),
    );
    call(&mut c, 0, "hold", ranked(&machine, "old", 11, priority::K4));
    let later = 3 * 3600;
    call(
        &mut c,
        later,
        "hold",
        ranked(&machine, "k2", 12, priority::K2),
    );
    call(
        &mut c,
        later,
        "hold",
        ranked(&machine, "k0", 13, priority::K0),
    );
    call(&mut c, later, "unhold", json!({"key": "first"}));
    assert_eq!(lease_of(&c, "k0").state, LeaseState::Held);
    assert_eq!(lease_of(&c, "old").state, LeaseState::Waiting);
    call(&mut c, later + 1, "unhold", json!({"key": "k0"}));
    assert_eq!(lease_of(&c, "old").state, LeaseState::Held);
    assert_eq!(lease_of(&c, "old").priority, priority::K4);
}

/// Runs age like leases, and an aged item takes the reserved heavy slot.
fn an_aged_run_goes_first_and_may_take_the_reserve<S: Store>(make: Make<S>) {
    let mut c = boot(make(), &Machine::default(), opts(8), T0);
    call(&mut c, 0, "submit", heavy_run("going", 0));
    call(&mut c, 0, "submit", heavy_run("work", 0));
    call(&mut c, 3000, "submit", heavy_run("check", priority::K2));
    c.finish("p", "going", T0 + 3_001_000, Outcome::Succeeded)
        .unwrap();
    assert_eq!(c.exec.started, ["going", "work"]);
    assert_eq!(state_of(&c, "p", "work").priority, priority::K3);

    let mut c = boot(make(), &Machine::default(), two_heavy(), T0);
    call(&mut c, 0, "submit", heavy_run("going", 0));
    call(&mut c, 0, "submit", heavy_run("work", 0));
    c.tick(T0 + AGING_MS - 1000).unwrap();
    let waits = state_of(&c, "p", "work").wait_reason;
    assert_eq!(waits, Some(WaitReason::HeavyReserved));
    c.tick(T0 + AGING_MS).unwrap();
    assert_eq!(c.exec.started, ["going", "work"]);
}

/// Pre-mortem: `hold` without `priority` is priority 0, and with `heavy_reserve` 0 (or one
/// heavy slot) it takes the last heavy slot as before.
fn a_hold_without_priority_behaves_as_before<S: Store>(make: Make<S>) {
    let machine = Machine::default();
    machine.alive.lock().unwrap().insert(11, 5000);
    let off = CoreOptions {
        heavy_reserve: 0,
        ..two_heavy()
    };
    for o in [off, opts(8)] {
        let two = o.heavy_slots == 2;
        let mut c = boot(make(), &machine, o, T0);
        if two {
            call(&mut c, 0, "submit", heavy_run("going", 0));
        }
        let old = call(&mut c, 1, "hold", hold_args("old", 11, 5000));
        assert_eq!(old["result"]["lease"]["state"], "held", "{old}");
        assert_eq!(old["result"]["lease"].get("priority"), None, "{old}");
        // The same without a priority and with 0 is one holder.
        let mut zero = hold_args("old", 11, 5000);
        zero["priority"] = json!(0);
        assert_eq!(call(&mut c, 2, "hold", zero)["ok"], true);
        let mut other = hold_args("old", 11, 5000);
        other["priority"] = json!(10);
        let r = call(&mut c, 3, "hold", other);
        assert_eq!(r["error"]["code"], "conflict", "{r}");
    }
}

fn priority_and_reserve_are_bounded<S: Store>(make: Make<S>) {
    let machine = Machine::default();
    let mut c = boot(make(), &machine, opts(8), T0);
    for bad in [priority::K0 + 1, priority::K4 - 1] {
        let r = call(&mut c, 0, "hold", ranked(&machine, "w", 11, bad));
        assert_eq!(r["error"]["details"]["field"], "priority", "{r}");
    }
    let r = call(&mut c, 1, "set_limits", json!({"heavy_reserve": 1}));
    assert_eq!(r["error"]["details"]["field"], "heavy_reserve", "{r}");
    let r = call(
        &mut c,
        2,
        "set_limits",
        json!({"heavy_slots": 4, "heavy_reserve": 3}),
    );
    assert_eq!(r["result"]["limits"]["heavy_reserve"]["value"], 3, "{r}");
    // Fewer heavy slots with the reserve kept: it counts up to `heavy_slots - 1`.
    let r = call(&mut c, 3, "set_limits", json!({"heavy_slots": 2}));
    assert_eq!(r["ok"], true, "{r}");
    call(&mut c, 4, "submit", heavy_run("a", 0));
    call(&mut c, 5, "submit", heavy_run("b", 0));
    assert_eq!(c.exec.started, ["a"]);
    let off = call(&mut c, 6, "set_limits", json!({"heavy_reserve": 0}));
    assert_eq!(off["ok"], true, "{off}");
    assert_eq!(c.exec.started, ["a", "b"]);
}

macro_rules! both {
    ($($name:ident),* $(,)?) => {
        mod memory {
            use super::*;
            $(#[test] fn $name() { super::$name(&|| MemoryStore::new("mem", 1000)); })*
        }
        mod sqlite {
            use super::*;
            $(#[test] fn $name() {
                let dir = TempDir::new();
                let n = std::cell::Cell::new(0);
                super::$name(&|| {
                    n.set(n.get() + 1);
                    let path = dir.0.join(format!("{}.db", n.get()));
                    SqliteStore::open(&path, 1000, T0).unwrap()
                });
            })*
        }
    };
}

both!(
    repeats_start_once,
    parallel_repeats_start_once,
    store_answers_the_race,
    restart_pass,
    project_limit_waits,
    reasons_come_in_order,
    memory_waits_while_low,
    memory_counts_the_limit_of_each_attempt,
    memory_counts_the_limit_in_one_pass,
    memory_waits_for_the_limit_of_the_attempt,
    memory_default_limit_starts_two_of_three,
    a_late_tick_does_not_start_in_the_past,
    a_real_executor_starts_nothing_in_the_past,
    a_cancel_after_the_decided_outcome_is_not_recorded,
    a_threshold_over_half_of_the_memory_is_halved,
    lease_ends_with_its_wrapper,
    restart_sweeps_leases,
    drain_stops_the_queue,
    deadlines_have_a_ceiling,
    writes_need_atomic,
    missed_heartbeat_burns_and_goes,
    a_vanished_engine_is_forgotten_after_a_day,
    a_restart_counts_a_heartbeat_from_the_saved_one,
    a_stuck_queue_burns_after_its_time,
    a_drain_is_not_a_stall,
    an_idle_engine_burns_after_ten_minutes,
    silent_and_busy_runs_burn_while_they_run,
    the_alarm_command_repeats_while_the_alert_burns,
    a_hung_command_is_killed_and_does_not_hold_the_next,
    a_failing_command_is_written_down,
    a_flapping_alert_is_not_called_again_before_the_repeat,
    fewer_slots_stop_nothing_and_more_start_the_waiting,
    a_refused_write_changes_nothing,
    a_loaded_machine_holds_new_starts_and_leaves_the_running,
    a_slow_start_that_still_counts_holds,
    a_busy_processor_or_full_pools_hold,
    a_busy_machine_lets_one_of_its_own_start,
    the_reserved_heavy_slot_goes_to_k2_past_an_earlier_k4,
    a_busy_processor_holds_work_from_70_and_k2_from_85,
    a_submit_priority_is_clamped_to_the_classes,
    background_waits_for_a_quiet_processor,
    a_long_wait_changes_the_order_only,
    an_aged_run_goes_first_and_may_take_the_reserve,
    a_hold_without_priority_behaves_as_before,
    priority_and_reserve_are_bounded,
    only_a_machine_that_is_slow_now_rings,
    a_wait_that_does_not_end_rings,
    a_wait_that_ends_in_time_is_quiet,
    pressure_that_holds_rings_and_goes,
    a_count_at_the_limit_holds_until_five_percent_below,
    a_session_keeps_its_pane_and_its_nudges,
    every_outcome_of_an_attempt_makes_its_report,
    only_an_asked_attempt_that_was_not_cancelled_reports,
    report_is_part_of_the_request,
    a_restart_loses_no_report_and_doubles_none,
    run_reports_zero_says_nothing,
);
