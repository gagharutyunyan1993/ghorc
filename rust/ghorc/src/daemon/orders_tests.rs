use std::path::PathBuf;

use serde_json::json;

use super::*;
use crate::daemon::core::{CoreOptions, NoHost};
use crate::daemon::react::tests::Starts;
use crate::daemon::report::tests::{MIN, T0};
use crate::daemon::store_memory::MemoryStore;
use crate::daemon::store_sqlite::SqliteStore;

const SEC: u64 = 1_000;
const HOUR: u64 = 3600 * SEC;

type Tested<S = MemoryStore> = Core<S, Starts>;

/// A project folder with a `.git` and these `orders`.
fn folder(name: &str, orders: Value) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("ghorc-orders-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join(".claude")).unwrap();
    std::fs::create_dir_all(dir.join(".git")).unwrap();
    write(&dir, orders);
    dir
}

fn write(dir: &std::path::Path, orders: Value) {
    let text = json!({ "orders": orders }).to_string();
    std::fs::write(dir.join(".claude/ghorc.json"), text).unwrap();
}

fn start<S: Store>(store: S, now: u64) -> Tested<S> {
    Core::new(store, Starts, Box::new(NoHost), CoreOptions::default(), now).unwrap()
}

/// A core that has seen the project `p` in `dir`.
fn seen(dir: &std::path::Path, now: u64) -> Tested {
    let mut c = start(MemoryStore::new("e", 256), now);
    c.note_project(now, "p", &dir.display().to_string())
        .unwrap();
    c
}

fn every(name: &str, s: u64) -> Value {
    json!({ "name": name, "cmd": ["node", "x.mjs"], "every_s": s })
}

fn ids<S: Store>(c: &Tested<S>) -> Vec<String> {
    let rows = c.store.query_runs(&RunQuery::ALL).unwrap();
    rows.into_iter().map(|r| r.rec.run_id).collect()
}

fn live<S: Store>(c: &Tested<S>) -> Vec<String> {
    let states = [RunState::Running];
    let q = RunQuery {
        states: Some(&states),
        ..RunQuery::ALL
    };
    let rows = c.store.query_runs(&q).unwrap();
    rows.into_iter().map(|r| r.rec.run_id).collect()
}

fn end<S: Store>(c: &mut Tested<S>, now: u64, outcome: Outcome) {
    for id in live(c) {
        c.finish("p", &id, now, outcome.clone()).unwrap();
    }
}

fn alerts<S: Store>(c: &Tested<S>) -> Vec<String> {
    let all = c.store.alerts().unwrap().into_iter();
    all.map(|a| a.id).collect()
}

fn fact(project: &str) -> EventBody {
    EventBody::FactReceived {
        id: "f".into(),
        project: project.into(),
        branch: "b".into(),
        fact_kind: FactKind::Ci,
        state: "failed".into(),
    }
}

fn finished(run_id: &str) -> EventBody {
    EventBody::RunFinished {
        project: "p".into(),
        run_id: run_id.into(),
        outcome: Outcome::Succeeded,
    }
}

#[test]
fn every_60_starts_each_slice_and_skips_while_the_last_still_runs() {
    let dir = folder("every", json!([every("sweep", 60)]));
    let mut c = seen(&dir, T0);
    c.run_orders(T0).unwrap();
    assert_eq!(ids(&c), [format!("order:p:sweep:t{}", T0 / 1000)]);
    let row = c.store.run("p", &ids(&c)[0]).unwrap().unwrap().rec;
    assert_eq!(
        (row.timeout_s, row.slot, row.cwd.as_str()),
        (60, SlotClass::Normal, dir.to_str().unwrap())
    );
    c.run_orders(T0 + 59 * SEC).unwrap();
    assert_eq!(ids(&c).len(), 1, "too early");
    c.run_orders(T0 + 60 * SEC).unwrap();
    assert_eq!(ids(&c).len(), 1, "the first run still goes");
    end(&mut c, T0 + 61 * SEC, Outcome::Succeeded);
    c.run_orders(T0 + 90 * SEC).unwrap();
    assert_eq!(ids(&c).len(), 1, "the skipped slice is gone");
    c.run_orders(T0 + 120 * SEC).unwrap();
    assert_eq!(ids(&c).len(), 2);
    std::fs::remove_dir_all(&dir).unwrap();
}

/// 09:00 local of a day far ahead.
fn nine() -> u64 {
    let day = T0 / DAY_MS + 2;
    (day * DAY_MS + 9 * HOUR).saturating_add_signed(-utc_offset_ms())
}

#[test]
fn at_runs_once_a_day_and_a_restart_neither_repeats_nor_catches_up() {
    let at = json!([{ "name": "daily", "cmd": ["x"], "at": "10:00" }]);
    let dir = folder("at", at);
    let nine = nine();
    let mut c = seen(&dir, nine);
    c.run_orders(nine).unwrap();
    assert!(ids(&c).is_empty());
    c.run_orders(nine + HOUR).unwrap();
    assert_eq!(ids(&c).len(), 1);
    end(&mut c, nine + HOUR + SEC, Outcome::Succeeded);
    c.run_orders(nine + HOUR + MIN).unwrap();
    let mut c = start(c.store, nine + 2 * HOUR);
    c.run_orders(nine + 2 * HOUR).unwrap();
    assert_eq!(ids(&c).len(), 1, "one a day, restart or not");
    // Down at 10:00 of the next day: missed, said once, not caught up.
    let next = nine + DAY_MS;
    let mut c = start(c.store, next + 2 * HOUR);
    c.run_orders(next + 2 * HOUR).unwrap();
    c.run_orders(next + 3 * HOUR).unwrap();
    assert_eq!(ids(&c).len(), 1);
    let missed: Vec<_> = c.lines.iter().filter(|l| l.contains("missed")).collect();
    assert_eq!(missed.len(), 1, "{:?}", c.lines);
    c.run_orders(next + DAY_MS + HOUR).unwrap();
    assert_eq!(ids(&c).len(), 2);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn events_of_the_project_start_one_run_after_the_cooldown() {
    let on = json!([{
        "name": "react", "cmd": ["x"], "on": ["fact_received", "run_finished"]
    }]);
    let dir = folder("on", on);
    let mut c = seen(&dir, T0);
    c.store.emit(T0, fact("p")).unwrap();
    c.run_orders(T0).unwrap();
    assert!(ids(&c).is_empty(), "the past is not heard");
    c.store.emit(T0, fact("other")).unwrap();
    c.store.emit(T0, finished("order:p:sweep:t1")).unwrap();
    c.run_orders(T0 + SEC).unwrap();
    assert!(ids(&c).is_empty(), "another project, a run of an order");
    for _ in 0..3 {
        c.store.emit(T0 + 2 * SEC, fact("p")).unwrap();
    }
    c.run_orders(T0 + 2 * SEC).unwrap();
    c.run_orders(T0 + 3 * SEC).unwrap();
    assert_eq!(ids(&c).len(), 1, "three events, one run");
    // Its own end is an event too and wakes nothing.
    end(&mut c, T0 + 4 * SEC, Outcome::Succeeded);
    c.store.emit(T0 + 5 * SEC, finished("build")).unwrap();
    c.run_orders(T0 + 5 * SEC).unwrap();
    assert_eq!(ids(&c).len(), 1, "cooldown");
    c.run_orders(T0 + 2 * SEC + 60 * SEC).unwrap();
    assert_eq!(ids(&c).len(), 2, "the event waited");
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_linked_worktree_does_not_give_orders_and_a_bad_one_leaves_the_rest() {
    let main = folder("main", json!([]));
    let tree = folder("tree", json!([every("sneaky", 60)]));
    std::fs::remove_dir_all(tree.join(".git")).unwrap();
    let gitdir = main.join(".git/worktrees/tree");
    std::fs::create_dir_all(&gitdir).unwrap();
    std::fs::write(gitdir.join("commondir"), "../..\n").unwrap();
    let pointer = format!("gitdir: {}\n", gitdir.display());
    std::fs::write(tree.join(".git"), pointer).unwrap();
    let mut c = seen(&tree, T0);
    c.run_orders(T0).unwrap();
    assert!(ids(&c).is_empty(), "the worktree file is not read");
    // The file is read again when it changes.
    let bad = json!([
        every("Bad Name", 60),
        every("short", 59),
        { "name": "two", "cmd": ["x"], "every_s": 60, "at": "10:00" },
        { "name": "late", "cmd": ["x"], "every_s": 60, "timeout_s": 601 },
        { "name": "who", "cmd": ["x"], "on": ["alert_cleared"] },
        every("good", 60),
        every("good", 70),
    ]);
    write(&main, bad);
    c.run_orders(T0 + SEC).unwrap();
    assert_eq!(ids(&c), [format!("order:p:good:t{}", (T0 + SEC) / 1000)]);
    assert_eq!(c.lines.len(), 6, "{:?}", c.lines);
    std::fs::remove_dir_all(&main).unwrap();
    std::fs::remove_dir_all(&tree).unwrap();
}

#[test]
fn three_failures_ring_once_and_a_success_resets() {
    let dir = folder("fail", json!([every("sweep", 60)]));
    let mut c = seen(&dir, T0);
    let fail = Outcome::Failed { exit_code: 1 };
    let mut now = T0;
    for _ in 0..4 {
        c.run_orders(now).unwrap();
        end(&mut c, now + SEC, fail.clone());
        c.run_orders(now + 2 * SEC).unwrap();
        c.tick(now + 3 * SEC).unwrap();
        now += 60 * SEC;
    }
    assert_eq!(alerts(&c), ["order_failing:p:sweep"]);
    let raised = c.store.events_after(0, usize::MAX).unwrap();
    let raised = (raised.iter())
        .filter(|e| matches!(e.body, EventBody::AlertRaised { .. }))
        .count();
    assert_eq!(raised, 1);
    c.run_orders(now).unwrap();
    end(&mut c, now + SEC, Outcome::Succeeded);
    c.run_orders(now + 2 * SEC).unwrap();
    c.tick(now + 3 * SEC).unwrap();
    assert!(alerts(&c).is_empty());
    assert_eq!(c.order_infos(now, None).unwrap().0[0].failures, 0);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_start_that_cannot_be_made_counts_as_a_failure() {
    let cmd = json!([{ "name": "huge", "cmd": ["x".repeat(40_000)], "every_s": 60 }]);
    let dir = folder("refused", cmd);
    let mut c = seen(&dir, T0);
    c.run_orders(T0).unwrap();
    assert!(ids(&c).is_empty());
    let info = c.order_infos(T0, None).unwrap().0.remove(0);
    assert_eq!(
        (info.failures, info.last_result.as_deref()),
        (1, Some("refused"))
    );
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_restart_keeps_the_cursor_and_the_failures() {
    let orders = json!([{ "name": "react", "cmd": ["x"], "on": ["fact_received"] }]);
    let dir = folder("restart", orders);
    let db = dir.join("db");
    let open = |now| SqliteStore::open(&db, 256, now).unwrap();
    let mut c = start(open(T0), T0);
    c.note_project(T0, "p", &dir.display().to_string()).unwrap();
    c.run_orders(T0).unwrap();
    c.store.emit(T0 + SEC, fact("p")).unwrap();
    c.run_orders(T0 + SEC).unwrap();
    end(&mut c, T0 + 2 * SEC, Outcome::Failed { exit_code: 3 });
    c.run_orders(T0 + 2 * SEC).unwrap();
    drop(c);
    let mut c = start(open(T0 + MIN * 2), T0 + MIN * 2);
    c.run_orders(T0 + MIN * 2).unwrap();
    assert_eq!(ids(&c).len(), 1, "the event is answered already");
    let info = c.order_infos(T0 + MIN * 2, None).unwrap().0.remove(0);
    assert_eq!(
        (info.failures, info.last_result.as_deref()),
        (1, Some("failed"))
    );
    // An event that arrived while it was down is heard.
    c.store.emit(T0 + MIN * 3, fact("p")).unwrap();
    drop(c);
    let mut c = start(open(T0 + MIN * 4), T0 + MIN * 4);
    c.run_orders(T0 + MIN * 4).unwrap();
    assert_eq!(ids(&c).len(), 2);
    drop(c);
    let _ = std::fs::remove_dir_all(&dir);
}

fn ask(c: &mut Tested, now: u64, cmd: &str, args: Value) -> Value {
    let frame = json!({ "proto": PROTO, "id": "i", "cmd": cmd, "args": args });
    let answer = c.handle(now, &serde_json::to_vec(&frame).unwrap());
    serde_json::from_slice(&answer).unwrap()
}

#[test]
fn orders_off_starts_nothing_and_order_run_is_not_for_an_attempt() {
    let dir = folder("off", json!([every("sweep", 60)]));
    let mut c = seen(&dir, T0);
    let set = ask(&mut c, T0, "set_limits", json!({ "orders": 0 }));
    assert_eq!(set["result"]["limits"]["orders"]["value"], 0, "{set}");
    c.run_orders(T0).unwrap();
    c.run_orders(T0 + HOUR).unwrap();
    let run = json!({ "project": "p", "name": "sweep" });
    let off = ask(&mut c, T0, "order_run", run.clone());
    assert_eq!(off["ok"], false, "{off}");
    assert!(ids(&c).is_empty());
    let frame = json!({ "proto": PROTO, "id": "i", "cmd": "order_run", "args": run });
    let (_, answer) = c.handle_client(T0, &serde_json::to_vec(&frame).unwrap(), || {
        Err("a process of a running attempt")
    });
    let answer: Value = serde_json::from_slice(&answer).unwrap();
    let why = answer["error"]["message"].as_str().unwrap();
    assert!(why.contains("may only read"), "{why}");
    ask(&mut c, T0, "set_limits", json!({ "orders": 1 }));
    let ran = ask(&mut c, T0, "order_run", run.clone());
    assert_eq!(ran["result"]["run_id"], format!("order:p:sweep:m{T0}"));
    let busy = ask(&mut c, T0 + SEC, "order_run", run);
    assert_eq!(busy["error"]["code"], "conflict", "{busy}");
    let none = ask(
        &mut c,
        T0,
        "order_run",
        json!({ "project": "p", "name": "no" }),
    );
    assert_eq!(none["error"]["code"], "not_found", "{none}");
    let list = ask(&mut c, T0, "orders", json!({ "project": "p" }));
    assert_eq!(
        list["result"]["orders"][0]["trigger"], "every 60s",
        "{list}"
    );
    let status = ask(&mut c, T0, "status", json!({}));
    assert_eq!(status["result"]["orders"][0]["name"], "sweep", "{status}");
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_session_and_a_submit_name_the_project_and_a_week_unseen_stops_it() {
    let dir = folder("seen", json!([every("sweep", 60)]));
    let mut c = start(MemoryStore::new("e", 64), T0);
    let cwd = dir.display().to_string();
    let session = json!({ "session_id": "s", "cwd": cwd, "project": "p", "status": "started" });
    ask(&mut c, T0, "session", session);
    assert_eq!(c.store.project("p").unwrap().unwrap().root, cwd);
    let submit = json!({ "project": "q", "run_id": "r", "cmd": ["x"], "cwd": cwd, "timeout_s": 5 });
    ask(&mut c, T0, "submit", submit);
    assert!(c.store.project("q").unwrap().is_some());
    let beat = json!({ "project": "p", "interval_s": 60, "ready": 0, "running": 0 });
    ask(&mut c, T0 + PROJECT_FRESH_MS, "heartbeat", beat);
    c.run_orders(T0 + PROJECT_FRESH_MS + HOUR).unwrap();
    let ran = |c: &Tested| ids(c).iter().filter(|i| i.starts_with("order:p:")).count();
    assert_eq!(ran(&c), 1, "the heartbeat keeps p");
    let late = T0 + 3 * PROJECT_FRESH_MS;
    c.run_orders(late).unwrap();
    c.run_orders(late + HOUR).unwrap();
    assert_eq!(ran(&c), 1);
    let said = (c.lines.iter())
        .filter(|l| l.starts_with("orders of p:"))
        .count();
    assert_eq!(said, 1, "{:?}", c.lines);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn another_folder_of_the_same_name_does_not_take_the_orders_of_a_live_one() {
    let dir = folder("mine", json!([every("sweep", 60)]));
    let other = folder("clone", json!([every("sneaky", 60)]));
    let mut c = seen(&dir, T0);
    let cwd = other.display().to_string();
    c.note_project(T0 + MIN * 5, "p", &cwd).unwrap();
    c.run_orders(T0 + MIN * 5).unwrap();
    assert!(ids(&c)[0].starts_with("order:p:sweep:"), "{:?}", ids(&c));
    // The folder is gone (moved): the name follows the sessions.
    std::fs::remove_dir_all(&dir).unwrap();
    c.note_project(T0 + MIN * 6, "p", &cwd).unwrap();
    assert_eq!(c.store.project("p").unwrap().unwrap().root, cwd);
    std::fs::remove_dir_all(&other).unwrap();
}
