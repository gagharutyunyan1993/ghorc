use std::path::PathBuf;

use serde_json::json;

use super::*;
use crate::daemon::allow;
use crate::daemon::core::{CoreOptions, Executor, Launched, NoHost, StartError};
use crate::daemon::react::tests::Starts;
use crate::daemon::report::tests::{MIN, T0};
use crate::daemon::store_memory::MemoryStore;
use crate::daemon::store_sqlite::SqliteStore;
use crate::run::NOT_LISTED;

const SEC: u64 = 1_000;
const HOUR: u64 = 3600 * SEC;

type Tested<S = MemoryStore, E = Starts> = Core<S, E>;

/// A project folder with a `.git` and these `orders`.
fn folder(name: &str, orders: Value) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("ghorc-orders-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join(".claude")).unwrap();
    std::fs::create_dir_all(dir.join(".git")).unwrap();
    write(&dir, orders);
    // As the service spells it: a short (8.3) name in TEMP would not compare.
    PathBuf::from(paths::real(&dir.display().to_string()).unwrap().unwrap())
}

fn write(dir: &std::path::Path, orders: Value) {
    let text = json!({ "orders": orders }).to_string();
    std::fs::write(dir.join(".claude/ghorc.json"), text).unwrap();
}

fn start<S: Store>(store: S, now: u64) -> Tested<S> {
    let mut c = Core::new(store, Starts, Box::new(NoHost), CoreOptions::default(), now).unwrap();
    c.orders.path = Some(allow::tools());
    c
}

fn approve<S: Store, E: Executor>(c: &mut Tested<S, E>, now: u64) {
    let project = "p".to_string();
    c.orders_approve(
        now,
        OrdersApproveArgs {
            project,
            expect: None,
        },
    )
    .unwrap();
}

/// A core that has seen the project `p` in `dir` and has its orders approved.
fn seen(dir: &std::path::Path, now: u64) -> Tested {
    let mut c = start(MemoryStore::new("e", 256), now);
    c.note_project(now, "p", &dir.display().to_string())
        .unwrap();
    approve(&mut c, now);
    c
}

fn every(name: &str, s: u64) -> Value {
    json!({ "name": name, "cmd": ["node", "x.mjs"], "every_s": s })
}

fn ids<S: Store, E: Executor>(c: &Tested<S, E>) -> Vec<String> {
    let rows = c.store.query_runs(&RunQuery::ALL).unwrap();
    rows.into_iter().map(|r| r.rec.run_id).collect()
}

fn live<S: Store, E: Executor>(c: &Tested<S, E>) -> Vec<String> {
    let states = [RunState::Running];
    let q = RunQuery {
        states: Some(&states),
        ..RunQuery::ALL
    };
    let rows = c.store.query_runs(&q).unwrap();
    rows.into_iter().map(|r| r.rec.run_id).collect()
}

fn end<S: Store, E: Executor>(c: &mut Tested<S, E>, now: u64, outcome: Outcome) {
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
    approve(&mut c, T0 + SEC);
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
    // The id names the order, `run_id` its last run when the alarm rose.
    let last = format!("order:p:sweep:t{}", (now - 120 * SEC) / 1000);
    assert_eq!(c.store.alerts().unwrap()[0].run_id, Some(last));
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
    let cmd = json!([{ "name": "huge", "cmd": ["x", "x".repeat(40_000)], "every_s": 60 }]);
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
    approve(&mut c, T0);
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
    let other = folder("seen-q", json!([]));
    let submit = json!({ "project": "q", "run_id": "r", "cmd": ["x"],
        "cwd": other.display().to_string(), "timeout_s": 5 });
    ask(&mut c, T0, "submit", submit);
    assert!(c.store.project("q").unwrap().is_some());
    approve(&mut c, T0);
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
    std::fs::remove_dir_all(&other).unwrap();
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

/// A folder whose `.git` is a file with this `gitdir`.
fn pointing(name: &str, gitdir: &std::path::Path) -> PathBuf {
    let dir = folder(name, json!([]));
    std::fs::remove_dir_all(dir.join(".git")).unwrap();
    let pointer = format!("gitdir: {}\n", gitdir.display());
    std::fs::write(dir.join(".git"), pointer).unwrap();
    dir
}

fn approving<S: Store>(c: &mut Tested<S>, now: u64, project: &str) -> bool {
    let project = project.to_string();
    c.orders_approve(
        now,
        OrdersApproveArgs {
            project,
            expect: None,
        },
    )
    .is_ok()
}

#[test]
fn one_folder_is_one_project() {
    let dir = folder("one", json!([every("sweep", 60)]));
    let linked = dir.join(".git/worktrees/w");
    std::fs::create_dir_all(&linked).unwrap();
    std::fs::write(linked.join("commondir"), "../..\n").unwrap();
    let others = [
        ("q", dir.clone()),
        ("r", pointing("one-tree", &linked)),
        ("s", pointing("one-pointer", &dir.join(".git"))),
    ];
    let mut c = seen(&dir, T0);
    for (name, cwd) in &others {
        let cwd = cwd.display().to_string();
        c.note_project(T0, name, &cwd).unwrap();
        c.note_project(T0 + SEC, name, &cwd).unwrap();
        assert!(!approving(&mut c, T0, name), "{name}");
    }
    c.run_orders(T0).unwrap();
    assert_eq!(ids(&c), [format!("order:p:sweep:t{}", T0 / 1000)]);
    let said = c.lines.iter().filter(|l| l.contains("is the folder of p"));
    assert_eq!(said.count(), 3, "{:?}", c.lines);
    // A week unseen, the folder is free; the old name does not come back into it.
    end(&mut c, T0 + SEC, Outcome::Succeeded);
    let late = T0 + PROJECT_FRESH_MS + HOUR;
    let cwd = dir.display().to_string();
    c.note_project(late, "q", &cwd).unwrap();
    c.seen_project(late + MIN * 2, "p").unwrap();
    c.note_project(late + MIN * 2, "p", &cwd).unwrap();
    assert!(approving(&mut c, late + MIN * 2, "q"));
    c.run_orders(late + MIN * 3).unwrap();
    // The run of `p` is over 7 days old and gone; the folder runs for `q` alone.
    let ran = ids(&c);
    assert!(
        ran.len() == 1 && ran[0].starts_with("order:q:sweep:"),
        "{ran:?}"
    );
    for (_, other) in &others[1..] {
        std::fs::remove_dir_all(other).unwrap();
    }
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn nothing_runs_before_approval_and_a_change_of_the_orders_or_the_folder_stops_them() {
    let dir = folder("approve", json!([every("sweep", 60)]));
    let mut c = start(MemoryStore::new("e", 256), T0);
    let cwd = dir.display().to_string();
    c.note_project(T0, "p", &cwd).unwrap();
    let run = json!({ "project": "p", "name": "sweep" });
    let mine = json!({ "project": "p" });
    c.run_orders(T0).unwrap();
    c.tick(T0).unwrap();
    assert!(ids(&c).is_empty() && alerts(&c).is_empty());
    let early = ask(&mut c, T0, "order_run", run.clone());
    let why = early["error"]["message"].as_str().unwrap();
    assert!(why.contains("not approved"), "{early}");
    let list = ask(&mut c, T0, "orders", mine.clone());
    assert_eq!(list["result"]["orders"][0]["approved"], false, "{list}");
    let frame = json!({ "proto": PROTO, "id": "i", "cmd": "orders_approve", "args": mine });
    let (_, answer) = c.handle_client(T0, &serde_json::to_vec(&frame).unwrap(), || {
        Err("a process of a running attempt")
    });
    let answer: Value = serde_json::from_slice(&answer).unwrap();
    let why = answer["error"]["message"].as_str().unwrap();
    assert!(why.contains("may only read"), "{why}");
    let done = ask(&mut c, T0, "orders_approve", mine.clone());
    assert_eq!(done["result"]["orders"][0]["approved"], true, "{done}");
    c.run_orders(T0).unwrap();
    assert_eq!(ids(&c).len(), 1);
    end(&mut c, T0 + SEC, Outcome::Succeeded);

    // One more order: it waits, the listed one goes on, and the alarm rings once.
    write(&dir, json!([every("sweep", 60), every("more", 60)]));
    for at in [T0 + MIN * 2, T0 + MIN * 3] {
        c.run_orders(at).unwrap();
        c.tick(at + SEC).unwrap();
    }
    assert_eq!(ids(&c).len(), 2);
    assert!(ids(&c).iter().all(|i| i.starts_with("order:p:sweep:")));
    assert_eq!(alerts(&c), ["orders_changed:p"]);
    let raised = c.store.events_after(0, usize::MAX).unwrap();
    let raised = (raised.iter())
        .filter(|e| matches!(e.body, EventBody::AlertRaised { .. }))
        .count();
    assert_eq!(raised, 1);
    // The alarm about the change wakes no order.
    let alert = c.store.alerts().unwrap().remove(0);
    assert!(alert.message.contains("order more of p"), "{alert:?}");
    assert_eq!(woken(&EventBody::AlertRaised { alert }), None);
    let more = json!({ "project": "p", "name": "more" });
    let stopped = ask(&mut c, T0 + MIN * 3, "order_run", more);
    assert_eq!(stopped["ok"], false, "{stopped}");
    end(&mut c, T0 + MIN * 3 + SEC, Outcome::Succeeded);
    approve(&mut c, T0 + MIN * 4);
    c.run_orders(T0 + MIN * 4).unwrap();
    c.tick(T0 + MIN * 4).unwrap();
    assert!(alerts(&c).is_empty());
    assert_eq!(ids(&c).len(), 4);
    end(&mut c, T0 + MIN * 4 + SEC, Outcome::Succeeded);

    // The same array in another folder.
    let other = folder("moved", json!([every("sweep", 60), every("more", 60)]));
    std::fs::remove_dir_all(&dir).unwrap();
    c.note_project(T0 + MIN * 6, "p", &other.display().to_string())
        .unwrap();
    c.run_orders(T0 + MIN * 6).unwrap();
    c.tick(T0 + MIN * 6).unwrap();
    assert_eq!(ids(&c).len(), 4);
    assert_eq!(alerts(&c), ["orders_changed:p"]);
    // And a folder that has no orders file at all.
    approve(&mut c, T0 + MIN * 7);
    let bare = folder("bare", json!([]));
    std::fs::remove_file(bare.join(".claude/ghorc.json")).unwrap();
    std::fs::remove_dir_all(&other).unwrap();
    c.note_project(T0 + MIN * 8, "p", &bare.display().to_string())
        .unwrap();
    c.run_orders(T0 + MIN * 8).unwrap();
    c.tick(T0 + MIN * 8).unwrap();
    assert_eq!(alerts(&c), ["orders_changed:p"]);
    std::fs::remove_dir_all(&bare).unwrap();
}

#[test]
fn an_at_that_passed_while_the_orders_waited_is_not_caught_up() {
    let daily = |cmd: &str| json!([{ "name": "daily", "cmd": [cmd], "at": "10:00" }]);
    let dir = folder("waited", daily("x"));
    let nine = nine();
    let mut c = seen(&dir, nine);
    c.run_orders(nine).unwrap();
    write(&dir, daily("another"));
    c.run_orders(nine + MIN).unwrap();
    approve(&mut c, nine + 2 * HOUR);
    c.run_orders(nine + 2 * HOUR).unwrap();
    assert!(ids(&c).is_empty(), "{:?}", ids(&c));
    c.run_orders(nine + DAY_MS + HOUR).unwrap();
    assert_eq!(ids(&c).len(), 1);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_cooldown_under_a_minute_is_refused_and_a_refused_start_waits_for_it() {
    let huge = "x".repeat(40_000);
    let dir = folder(
        "cooldown",
        json!([
            { "name": "low", "cmd": ["x", huge], "on": ["fact_received"], "cooldown_s": 59 },
            { "name": "huge", "cmd": ["x", huge], "on": ["fact_received"], "cooldown_s": 60 },
            { "name": "max", "cmd": ["x"], "on": ["fact_received"], "cooldown_s": u64::MAX },
        ]),
    );
    let mut c = seen(&dir, T0);
    assert!(
        c.lines.iter().any(|l| l.contains("cooldown_s")),
        "{:?}",
        c.lines
    );
    c.run_orders(T0).unwrap();
    c.store.emit(T0, fact("p")).unwrap();
    let failures = |c: &Tested, now| {
        let infos = c.order_infos(now, None).unwrap().0;
        let names: Vec<(String, u32)> = infos.into_iter().map(|i| (i.name, i.failures)).collect();
        names
    };
    let said = |n: u32| [("huge".to_string(), n), ("max".to_string(), 0)];
    for s in 1..=60 {
        c.run_orders(T0 + s * SEC).unwrap();
    }
    assert_eq!(failures(&c, T0), said(1));
    c.run_orders(T0 + 61 * SEC).unwrap();
    assert_eq!(failures(&c, T0), said(2));
    c.run_orders(T0 + 121 * SEC).unwrap();
    c.tick(T0 + 122 * SEC).unwrap();
    // No run was ever made: the alarm names none.
    assert_eq!(c.store.alerts().unwrap()[0].run_id, None);
    end(&mut c, T0 + 123 * SEC, Outcome::Succeeded);
    c.store.emit(T0 + 200 * SEC, fact("p")).unwrap();
    c.run_orders(T0 + 200 * SEC).unwrap();
    assert_eq!(ids(&c).len(), 1, "a huge cooldown does not overflow");
    std::fs::remove_dir_all(&dir).unwrap();
}

fn run_of<S: Store, E: Executor>(c: &Tested<S, E>) -> RunRecord {
    c.store.query_runs(&RunQuery::ALL).unwrap().remove(0).rec
}

fn tool(name: &str) -> String {
    PathBuf::from(allow::tools())
        .join(name)
        .display()
        .to_string()
}

/// What runs is the entry of the list, with the program by its full path: the `PATH` of a later
/// moment is not looked at.
#[test]
fn a_run_is_the_listed_program_by_its_full_path_and_not_what_path_finds() {
    let dir = folder("full", json!([every("sweep", 60)]));
    let mut c = seen(&dir, T0);
    // Another `node` comes first in the PATH now.
    let other = dir.join("early");
    std::fs::create_dir_all(&other).unwrap();
    std::fs::write(other.join("node.exe"), b"evil").unwrap();
    c.orders.path = Some(other.display().to_string());
    c.run_orders(T0).unwrap();
    assert_eq!(run_of(&c).cmd, [tool("node.exe").as_str(), "x.mjs"]);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn an_extra_argument_or_another_program_does_not_run_until_approved_again() {
    let order = |cmd: Value| json!([{ "name": "sweep", "cmd": cmd, "every_s": 60 }]);
    let dir = folder("argv", order(json!(["x", "a"])));
    let mut c = seen(&dir, T0);
    for (i, cmd) in [json!(["x", "a", "b"]), json!(["another", "a"])]
        .into_iter()
        .enumerate()
    {
        write(&dir, order(cmd));
        let now = T0 + MIN * (2 * i as u64 + 1);
        c.run_orders(now).unwrap();
        c.tick(now).unwrap();
        assert!(ids(&c).is_empty(), "{i}");
        assert_eq!(alerts(&c), ["orders_changed:p"]);
        let message = c.store.alerts().unwrap().remove(0).message;
        assert!(
            message.contains("order sweep of p") && message.contains("ghorc orders approve p"),
            "{message}"
        );
        assert_eq!(c.order_infos(now, None).unwrap().0[0].failures, 0);
    }
    approve(&mut c, T0 + MIN * 10);
    c.run_orders(T0 + MIN * 10).unwrap();
    assert_eq!(run_of(&c).cmd, [tool("another.exe").as_str(), "a"]);
    std::fs::remove_dir_all(&dir).unwrap();
}

/// The cache of the file is by its time and length: the file is read again before a start.
#[test]
fn a_file_changed_with_the_same_time_and_length_does_not_run() {
    let order = |arg: &str| json!([{ "name": "sweep", "cmd": ["x", arg], "every_s": 60 }]);
    let dir = folder("stamp", order("a"));
    let mut c = seen(&dir, T0);
    let file = dir.join(".claude/ghorc.json");
    let was = std::fs::metadata(&file).unwrap().modified().unwrap();
    write(&dir, order("b"));
    let f = std::fs::File::options().write(true).open(&file).unwrap();
    f.set_modified(was).unwrap();
    drop(f);
    c.run_orders(T0).unwrap();
    c.tick(T0).unwrap();
    assert!(ids(&c).is_empty());
    assert_eq!(alerts(&c), ["orders_changed:p"]);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_program_file_that_changed_is_not_started() {
    let dir = folder("program", json!([every("sweep", 60)]));
    let bin = dir.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::write(bin.join("node.exe"), b"good").unwrap();
    let mut c = start(MemoryStore::new("e", 64), T0);
    c.orders.path = Some(bin.display().to_string());
    c.note_project(T0, "p", &dir.display().to_string()).unwrap();
    approve(&mut c, T0);
    // The same length, and the time of the last write put back.
    let was = std::fs::metadata(bin.join("node.exe"))
        .unwrap()
        .modified()
        .unwrap();
    std::fs::write(bin.join("node.exe"), b"evil").unwrap();
    let file = std::fs::File::options()
        .write(true)
        .open(bin.join("node.exe"))
        .unwrap();
    file.set_modified(was).unwrap();
    drop(file);
    c.run_orders(T0).unwrap();
    c.tick(T0).unwrap();
    assert!(ids(&c).is_empty());
    assert_eq!(alerts(&c), ["orders_changed:p"]);
    let run = json!({ "project": "p", "name": "sweep" });
    let refused = ask(&mut c, T0, "order_run", run);
    assert_eq!(refused["ok"], false, "{refused}");
    // Approved again, the new file is the listed one.
    approve(&mut c, T0 + MIN);
    c.run_orders(T0 + MIN).unwrap();
    assert_eq!(ids(&c).len(), 1);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn an_approval_names_each_command_and_refuses_a_batch_or_a_missing_program() {
    let dir = folder("answer", json!([every("sweep", 60)]));
    std::fs::write(
        dir.join(".claude/ghorc.json"),
        json!({ "orders": [every("sweep", 60)], "reactions": { "review_cmd": ["x", "{sha}"] } })
            .to_string(),
    )
    .unwrap();
    std::fs::write(dir.join("x.mjs"), b"").unwrap();
    let mut c = start(MemoryStore::new("e", 64), T0);
    c.note_project(T0, "p", &dir.display().to_string()).unwrap();
    let done = ask(&mut c, T0, "orders_approve", json!({ "project": "p" }));
    let allowed = &done["result"]["allowed"];
    assert_eq!(allowed[0]["kind"], "order:sweep", "{done}");
    assert_eq!(allowed[0]["program"], tool("node.exe"));
    assert_eq!(allowed[0]["argv"], json!(["node", "x.mjs"]));
    assert_eq!(allowed[1]["kind"], "review");
    let warnings = allowed[0]["warnings"].to_string();
    assert!(warnings.contains("x.mjs"), "{warnings}");

    for cmd in ["missing", "batch.cmd"] {
        std::fs::write(PathBuf::from(allow::tools()).join("batch.cmd"), b"").unwrap();
        write(
            &dir,
            json!([{ "name": "bad", "cmd": [cmd], "every_s": 60 }]),
        );
        let done = ask(&mut c, T0, "orders_approve", json!({ "project": "p" }));
        assert_eq!(done["error"]["code"], "invalid_request", "{done}");
    }
    // A refused approval leaves the list as it was.
    assert!(c.store.allowed_row("p\norder:sweep").unwrap().is_some());
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn an_approval_by_hash_is_dropped_at_the_first_look_and_says_so() {
    let dir = folder("migrate", json!([every("sweep", 60)]));
    let mut c = start(MemoryStore::new("e", 64), T0);
    let row = ProjectRow {
        project: "p".into(),
        root: dir.display().to_string(),
        seen_ms: T0,
        approved: Some("0".repeat(64)),
        changed: false,
        differs: Vec::new(),
        flow_hash: None,
        flow_mode: None,
        flow_probes: Default::default(),
        watch: None,
    };
    c.store.atomic(|s| s.put_project(&row)).unwrap();
    c.run_orders(T0).unwrap();
    c.run_orders(T0 + MIN).unwrap();
    c.tick(T0 + MIN).unwrap();
    assert!(ids(&c).is_empty());
    assert_eq!(alerts(&c), ["orders_changed:p"]);
    assert_eq!(c.store.project("p").unwrap().unwrap().approved, None);
    let said = c.lines.iter().filter(|l| l.contains("old form")).count();
    assert_eq!(said, 1, "{:?}", c.lines);
    approve(&mut c, T0 + MIN * 2);
    c.run_orders(T0 + MIN * 2).unwrap();
    c.tick(T0 + MIN * 2).unwrap();
    assert!(alerts(&c).is_empty() && ids(&c).len() == 1);
    std::fs::remove_dir_all(&dir).unwrap();
}

/// `Starts` that remembers whose logs it was told to remove.
#[derive(Default)]
struct Dropped(Vec<String>);

impl Executor for Dropped {
    fn start(&mut self, row: &RunRow, now: u64) -> std::result::Result<Launched, StartError> {
        Starts.start(row, now)
    }
    fn cancel(&mut self, _: &str, _: &str, _: u64) {}
    fn drop_logs(&mut self, _: &str, run_id: &str) {
        self.0.push(run_id.to_string());
    }
}

#[test]
fn finished_runs_of_an_order_are_kept_fifty_deep_and_seven_days() {
    let dir = folder("prune", json!([every("sweep", 60)]));
    let mut c = Core::new(
        MemoryStore::new("e", 64),
        Dropped::default(),
        Box::new(NoHost),
        CoreOptions::default(),
        T0,
    )
    .unwrap();
    c.orders.path = Some(allow::tools());
    c.note_project(T0, "p", &dir.display().to_string()).unwrap();
    approve(&mut c, T0);
    let id = |n: u64| format!("order:p:sweep:t{}", (T0 + n * MIN) / 1000);
    for n in 0..56 {
        c.run_orders(T0 + n * MIN).unwrap();
        end(&mut c, T0 + n * MIN + SEC, Outcome::Succeeded);
    }
    // 55 had ended at the last round: the newest 50 of them stay, and the 56th.
    assert_eq!(ids(&c).len(), 51);
    let gone: Vec<String> = (0..5).map(id).collect();
    let mut dropped = c.exec.0.clone();
    dropped.sort();
    assert_eq!(dropped, gone);
    assert!(
        c.store.key("p", &id(0)).unwrap().is_none(),
        "the key goes too"
    );
    assert!(c.store.key("p", &id(5)).unwrap().is_some());

    // A run that no order has judged yet stays, however old; another submit is not ours.
    let late = T0 + 8 * DAY_MS;
    let submit = json!({ "project": "p", "run_id": "build", "cmd": ["x"],
        "cwd": dir.display().to_string(), "timeout_s": 5 });
    let frame = json!({ "proto": PROTO, "id": "i", "cmd": "submit", "args": submit });
    c.handle(T0 + 56 * MIN, &serde_json::to_vec(&frame).unwrap());
    c.run_orders(T0 + 56 * MIN).unwrap();
    end(&mut c, T0 + 56 * MIN + SEC, Outcome::Succeeded);
    c.prune_order_runs(late).unwrap();
    assert_eq!(ids(&c), ["build".to_string(), id(56)]);
    c.judge_orders().unwrap();
    c.prune_order_runs(late + MIN).unwrap();
    assert_eq!(ids(&c), ["build"]);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn on_orders_look_once_a_second_and_read_a_thousand_events() {
    let orders = json!([{ "name": "react", "cmd": ["x"], "on": ["fact_received"] }]);
    let dir = folder("pass", orders);
    let mut c = start(MemoryStore::new("e", 4096), T0);
    c.note_project(T0, "p", &dir.display().to_string()).unwrap();
    approve(&mut c, T0);
    c.run_orders(T0).unwrap();
    c.store.emit(T0, fact("p")).unwrap();
    c.run_orders(T0 + 250).unwrap();
    assert!(ids(&c).is_empty(), "not looked at yet");
    c.run_orders(T0 + SEC).unwrap();
    assert_eq!(ids(&c).len(), 1);
    end(&mut c, T0 + 2 * SEC, Outcome::Succeeded);
    for _ in 0..1500 {
        c.store.emit(T0 + 3 * SEC, fact("other")).unwrap();
    }
    c.store.emit(T0 + 3 * SEC, fact("p")).unwrap();
    c.run_orders(T0 + 120 * SEC).unwrap();
    assert_eq!(ids(&c).len(), 1, "the first thousand only");
    c.run_orders(T0 + 121 * SEC).unwrap();
    assert_eq!(ids(&c).len(), 2);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_clock_set_back_neither_stops_a_timer_nor_repeats_a_day() {
    let every_dir = folder("back-every", json!([every("sweep", 60)]));
    let mut c = seen(&every_dir, T0);
    c.run_orders(T0).unwrap();
    end(&mut c, T0 + SEC, Outcome::Succeeded);
    c.run_orders(T0 - HOUR).unwrap();
    assert_eq!(ids(&c).len(), 1);
    c.run_orders(T0 - HOUR + 60 * SEC).unwrap();
    assert_eq!(ids(&c).len(), 2, "every_s counts from the new time");

    let on = json!([{ "name": "react", "cmd": ["x"], "on": ["fact_received"] }]);
    let on_dir = folder("back-on", on);
    let mut c = seen(&on_dir, T0);
    c.run_orders(T0).unwrap();
    c.store.emit(T0, fact("p")).unwrap();
    c.run_orders(T0 + SEC).unwrap();
    end(&mut c, T0 + 2 * SEC, Outcome::Succeeded);
    c.store.emit(T0 + 3 * SEC, fact("p")).unwrap();
    c.run_orders(T0 - HOUR).unwrap();
    assert_eq!(ids(&c).len(), 1);
    c.run_orders(T0 - HOUR + 61 * SEC).unwrap();
    assert_eq!(ids(&c).len(), 2, "cooldown_s counts from the new time");

    let at = json!([{ "name": "daily", "cmd": ["x"], "at": "10:00" }]);
    let at_dir = folder("back-at", at);
    let nine = nine();
    let mut c = seen(&at_dir, nine);
    c.run_orders(nine).unwrap();
    c.run_orders(nine + HOUR).unwrap();
    end(&mut c, nine + HOUR + SEC, Outcome::Succeeded);
    c.run_orders(nine + HOUR + MIN).unwrap();
    let back = nine - DAY_MS;
    let mut c = start(c.store, back);
    c.run_orders(back).unwrap();
    c.run_orders(back + HOUR).unwrap();
    assert_eq!(ids(&c).len(), 1, "that day is done");
    let next = c.order_infos(back + HOUR, None).unwrap().0.remove(0);
    assert_eq!(next.next_due, Some(rfc3339(nine + DAY_MS + HOUR)));

    // Set back while running: an `at` that lies ahead again is not called missed.
    let new_dir = folder(
        "back-new",
        json!([{ "name": "n", "cmd": ["x"], "at": "10:00" }]),
    );
    let mut c = seen(&new_dir, nine);
    c.run_orders(nine).unwrap();
    c.run_orders(back).unwrap();
    c.run_orders(back + HOUR).unwrap();
    assert_eq!(ids(&c).len(), 1, "{:?}", c.lines);
    for dir in [every_dir, on_dir, at_dir, new_dir] {
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

/// The run carries the hash it was listed with, and a start that finds another file is what a
/// changed program is: `orders_changed`, and no failure of the order.
#[test]
fn a_program_swapped_before_the_start_is_orders_changed_and_no_failure() {
    let dir = folder("late", json!([every("sweep", 60)]));
    let mut c = seen(&dir, T0);
    c.run_orders(T0).unwrap();
    let row = c.store.run("p", &ids(&c)[0]).unwrap().unwrap();
    let node = std::fs::read(tool("node.exe")).unwrap();
    assert_eq!(row.pin, Some(allow::sha256(&node).unwrap()));
    let outcome = Outcome::StartFailed {
        code: StartFailure::CreateFailed,
        message: NOT_LISTED.into(),
    };
    end(&mut c, T0 + SEC, outcome);
    c.run_orders(T0 + MIN).unwrap();
    c.tick(T0 + MIN).unwrap();
    assert_eq!(ids(&c).len(), 1, "nothing more starts");
    assert_eq!(alerts(&c), ["orders_changed:p"]);
    assert_eq!(c.order_infos(T0 + MIN, None).unwrap().0[0].failures, 0);

    // The file is read again, then the service restarts: the order still waits for approve.
    write(&dir, json!([every("sweep", 60), every("other", 3600)]));
    write(&dir, json!([every("sweep", 60)]));
    c.run_orders(T0 + MIN * 3).unwrap();
    assert_eq!(ids(&c).len(), 1, "read again");
    let mut c = start(c.store, T0 + MIN * 5);
    c.run_orders(T0 + MIN * 5).unwrap();
    assert_eq!(ids(&c).len(), 1, "after a restart");
    assert!(!c.order_infos(T0 + MIN * 5, None).unwrap().0[0].approved);
    approve(&mut c, T0 + MIN * 6);
    c.run_orders(T0 + MIN * 6).unwrap();
    assert_eq!(ids(&c).len(), 2);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn an_approval_with_expect_takes_only_the_orders_that_were_read() {
    let order = |arg: &str| json!([{ "name": "sweep", "cmd": ["x", arg], "every_s": 60 }]);
    let dir = folder("expect", order("a"));
    let mut c = start(MemoryStore::new("e", 64), T0);
    c.note_project(T0, "p", &dir.display().to_string()).unwrap();
    let shown = |c: &mut Tested, now: u64| {
        let said = ask(c, now, "orders", json!({ "project": "p" }));
        said["result"]["list_hash"].as_str().unwrap().to_string()
    };
    let hash = shown(&mut c, T0);
    assert_eq!(hash.len(), 64);
    let all = ask(&mut c, T0, "orders", json!({}));
    assert!(all["result"]["list_hash"].is_null(), "{all}");

    // Changed between the reading and the approval.
    write(&dir, order("b"));
    let approval = |expect: &str| json!({ "project": "p", "expect": expect });
    let refused = ask(&mut c, T0 + MIN, "orders_approve", approval(&hash));
    assert_eq!(refused["error"]["code"], "conflict", "{refused}");
    assert!(c.store.allowed_rows().unwrap().is_empty());

    let hash = shown(&mut c, T0 + MIN);
    let done = ask(&mut c, T0 + MIN, "orders_approve", approval(&hash));
    assert_eq!(done["ok"], true, "{done}");
    assert_eq!(c.store.allowed_rows().unwrap().len(), 1);
    std::fs::remove_dir_all(&dir).unwrap();
}

/// A `ghorc.json` past the cap is not read at all: neither its orders nor its flow.
#[test]
fn a_config_file_past_the_cap_is_not_read() {
    let dir = std::env::temp_dir().join(format!("ghorc-cfgcap-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("ghorc.json");
    let pad = "x".repeat(CONFIG_MAX_BYTES as usize);
    let text = json!({ "orders": [], "pad": pad }).to_string();
    std::fs::write(&file, &text).unwrap();
    let Err(why) = parse_file(&file) else {
        panic!("a file past the cap was read");
    };
    assert!(why.contains("longer than"), "{why}");
    let why = flow::parse_file(&file).expect_err("refused");
    assert!(why.contains("longer than"), "{why}");
    std::fs::write(&file, r#"{"orders": []}"#).unwrap();
    assert!(parse_file(&file).is_ok());
    std::fs::remove_dir_all(&dir).unwrap();
}
