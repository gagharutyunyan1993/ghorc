//! Tests of the core on both stores: the criterion of D2 (a repeated `submit` starts one
//! attempt, a restart, `project_limit`, `memory`, leases, `drain`) and the rules of the stores
//! that the core relies on.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};

use super::check::rfc3339;
use super::core::*;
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
    /// Attempts with an outcome whose tree is still alive.
    linger: Vec<SlotClass>,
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

    fn lingering(&self) -> Vec<SlotClass> {
        self.linger.clone()
    }
}

/// A host the test controls: which wrappers live, and how much memory is free.
#[derive(Clone, Default)]
struct Machine {
    /// pid -> creation time of the processes that are alive.
    alive: Arc<Mutex<BTreeMap<u32, u64>>>,
    free_mib: Arc<Mutex<Option<u64>>>,
    total_mib: Arc<Mutex<Option<u64>>>,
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
    assert_eq!(status["result"]["daemon"]["restarts_24h"], 2);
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

/// D4: the slot of an attempt is taken until its tree is gone, not until its outcome.
fn a_slot_stays_taken_while_the_tree_lives<S: Store>(make: Make<S>) {
    let mut c = boot(make(), &Machine::default(), opts(4), T0);
    let mut first = run_args("p", "h1");
    first["slot"] = json!("heavy");
    call(&mut c, 0, "submit", first);
    c.exec.linger.push(SlotClass::Heavy);
    c.finish("p", "h1", T0 + 1000, Outcome::Succeeded).unwrap();
    let mut second = run_args("p", "h2");
    second["slot"] = json!("heavy");
    call(&mut c, 2, "submit", second);
    assert_eq!(
        state_of(&c, "p", "h2").wait_reason,
        Some(WaitReason::HeavySlot)
    );
    c.exec.linger.clear();
    c.tick(T0 + 3000).unwrap();
    assert_eq!(state_of(&c, "p", "h2").state, RunState::Running);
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
    assert!(!c.drained().unwrap());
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
    assert!(!c.drained().unwrap());
    c.finish("p", "a", T0 + 4000, Outcome::Succeeded).unwrap();
    assert!(c.drained().unwrap());
    assert_eq!(state_of(&c, "p", "b").state, RunState::Queued);
    assert_eq!(c.exec.started, ["a"]);
    // The next daemon on this database starts it.
    let next = boot(c.store, &Machine::default(), opts(1), T0 + 9000);
    assert_eq!(next.exec.started, ["b"]);
    assert!(!next.drained().unwrap());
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
        env: None,
        stdin: None,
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
    a_slot_stays_taken_while_the_tree_lives,
    a_threshold_over_half_of_the_memory_is_halved,
    lease_ends_with_its_wrapper,
    restart_sweeps_leases,
    drain_stops_the_queue,
    deadlines_have_a_ceiling,
    writes_need_atomic,
);
