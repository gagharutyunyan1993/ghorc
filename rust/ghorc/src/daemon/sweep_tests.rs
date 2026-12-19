//! The sweep of the processes of dead sessions (protocol 4.20), on a process table the test
//! writes: no real process is read for a candidate and none is ended.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};

use super::super::core::*;
use super::super::store::RunRow;
use super::super::store_memory::MemoryStore;
use super::*;
use crate::proto::PROTO;

const T0: u64 = 1_765_000_000_000;
const SEC: u64 = 1000;
const ME: &str = "S-1-5-21-1-1001";
const OTHER: &str = "S-1-5-21-1-1002";
/// PIDs far from those of this test process.
const CLAUDE_PID: u32 = 9_000_100;
const HOOK: u32 = 9_000_200;

fn p(pid: u32, ppid: u32, created_ms: u64, image: &str) -> Proc {
    Proc {
        pid,
        ppid,
        created_ms,
        image: image.into(),
        win_session: 1,
    }
}

fn row(pid: u32, created_ms: u64, herdr: bool) -> ClaudeRow {
    ClaudeRow {
        pid,
        created_ms,
        session_id: format!("s{pid}"),
        title: Some("lead-x".into()),
        herdr,
        win_session: 1,
        user: ME.into(),
        seen_ms: created_ms,
    }
}

/// Every process belongs to `ME` but those named in `others`.
fn found_with(procs: &[Proc], rows: &[ClaudeRow], held: &[u32], others: &[u32]) -> Vec<u32> {
    let held = |pid: u32| held.contains(&pid);
    let user = |x: &Proc| Some(if others.contains(&x.pid) { OTHER } else { ME }.to_string());
    let g = Guard {
        own_pid: std::process::id(),
        held: &held,
        user: &user,
    };
    let mut pids: Vec<u32> = candidates(procs, rows, &g)
        .iter()
        .map(|f| f.proc.pid)
        .collect();
    pids.sort();
    pids
}

fn found(procs: &[Proc], rows: &[ClaudeRow]) -> Vec<u32> {
    found_with(procs, rows, &[], &[])
}

/// a) The PID of a dead `claude.exe` is reused by an unrelated process: the children of the new
/// one are not candidates, those of the old one are, with their descendants.
#[test]
fn a_reused_claude_pid_gives_only_the_children_of_the_old_claude() {
    let rows = [row(100, T0, true)];
    let table = [
        p(100, 1, T0 + 50 * SEC, "notepad.exe"),
        p(201, 100, T0 + 10 * SEC, "node.exe"),
        p(202, 201, T0 + 11 * SEC, "node.exe"),
        p(301, 100, T0 + 60 * SEC, "cmd.exe"),
        p(302, 301, T0 + 61 * SEC, "conhost.exe"),
    ];
    assert_eq!(found(&table, &rows), [201, 202]);
    let g = Guard {
        own_pid: std::process::id(),
        held: &|_| false,
        user: &|_| Some(ME.into()),
    };
    let rules: BTreeMap<u32, SweepRule> = (candidates(&table, &rows, &g).iter())
        .map(|f| (f.proc.pid, f.rule))
        .collect();
    assert_eq!(rules[&201], SweepRule::ClaudePidReused);
    assert_eq!(rules[&202], SweepRule::Descendant);
    // The PID names no process: the old children are candidates as `claude_gone`.
    let gone: Vec<Proc> = table[1..3].to_vec();
    let f = candidates(&gone, &rows, &g);
    assert!(
        f.iter()
            .any(|f| f.proc.pid == 201 && f.rule == SweepRule::ClaudeGone)
    );
    // A descendant whose own parent PID was reused is not one.
    let reused_mid = [
        p(201, 100, T0 + 10 * SEC, "node.exe"),
        p(203, 201, T0 + 5 * SEC, "x.exe"),
    ];
    assert_eq!(found(&reused_mid, &rows), [201]);
}

/// b) A session without a pane, a live `claude.exe`, a process of an attempt's Job, herdr and
/// `claude.exe` are never candidates, nor anything under them; nor a process of another account
/// or Windows session.
#[test]
fn what_is_never_a_candidate() {
    let dead = |pid| {
        [
            p(pid + 1, pid, T0 + SEC, "node.exe"),
            p(pid + 2, pid + 1, T0 + 2 * SEC, "node.exe"),
        ]
    };
    // No pane: never swept, even with its claude dead.
    assert!(found(&dead(100), &[row(100, T0, false)]).is_empty());
    // Alive: the same PID with the same creation time.
    let mut live = dead(100).to_vec();
    live.push(p(100, 1, T0, "claude.exe"));
    assert!(found(&live, &[row(100, T0, true)]).is_empty());
    let rows = [row(100, T0, true)];
    let table = [
        p(101, 100, T0 + SEC, "node.exe"),
        p(102, 101, T0 + 2 * SEC, "node.exe"),
        p(110, 100, T0 + SEC, "claude.exe"),
        p(111, 110, T0 + 2 * SEC, "node.exe"),
        p(120, 100, T0 + SEC, "herdr.exe"),
        p(121, 120, T0 + 2 * SEC, "node.exe"),
        p(130, 100, T0 + SEC, "ghorcd.exe"),
        p(140, 100, T0 + SEC, "cmd.exe"),
        p(150, 100, T0 + SEC, "cmd.exe"),
        Proc {
            win_session: 2,
            ..p(160, 100, T0 + SEC, "cmd.exe")
        },
        p(0, 100, T0 + SEC, "Idle"),
        p(4, 100, T0 + SEC, "System"),
    ];
    // 101 is held by an attempt's Job: it and 102 under it stay; 150 is of another account.
    assert_eq!(found_with(&table, &rows, &[101], &[150]), [140]);
    assert_eq!(found_with(&table, &rows, &[], &[150]), [101, 102, 140]);
    // An unreadable account keeps the process.
    let g = Guard {
        own_pid: std::process::id(),
        held: &|_| false,
        user: &|_| None,
    };
    assert!(candidates(&table, &rows, &g).is_empty());
    // The service and everything under it.
    let me = std::process::id();
    let mine = [
        p(me, 100, T0 + SEC, "x.exe"),
        p(170, me, T0 + 2 * SEC, "node.exe"),
    ];
    assert!(found(&mine, &rows).is_empty());
}

/// c) A process with the PID of the claude as its parent, but older than the recorded claude,
/// is not its child.
#[test]
fn a_process_older_than_the_claude_is_not_its_child() {
    let rows = [row(100, T0, true)];
    let table = [
        p(101, 100, T0 - SEC, "node.exe"),
        p(102, 101, T0 + SEC, "node.exe"),
        p(103, 100, T0, "node.exe"),
    ];
    assert_eq!(found(&table, &rows), [103]);
}

#[test]
fn the_orphans_are_the_scripts_whose_parent_is_gone() {
    let table = [
        p(1, 0, T0 - 100 * SEC, "wininit.exe"),
        p(10, 1, T0, "node.exe"),
        p(11, 999, T0 + SEC, "node.exe"),
        p(12, 999, T0 + 2 * SEC, "Code.exe"),
        p(13, 10, T0 - SEC, "PWSH.EXE"),
        p(14, 1, T0, "cmd.exe"),
    ];
    let (list, cut) = orphans(&table, T0 + 10 * SEC);
    let pids: Vec<(u32, u64)> = list.iter().map(|o| (o.pid, o.age_s)).collect();
    // 13: its parent PID names a younger process. Oldest first.
    assert_eq!(pids, [(13, 11), (11, 9)]);
    assert!(!cut);
}

// ---------------------------------------------------------------- the service

#[derive(Clone, Default)]
struct Table {
    procs: Arc<Mutex<Vec<Proc>>>,
    others: Arc<Mutex<BTreeSet<u32>>>,
    killed: Arc<Mutex<Vec<u32>>>,
}

impl Table {
    fn set(&self, procs: Vec<Proc>) {
        *self.procs.lock().unwrap() = procs;
    }
    fn remove(&self, pid: u32) {
        self.procs.lock().unwrap().retain(|p| p.pid != pid);
    }
}

impl Host for Table {
    fn is_alive(&self, _: u32, _: u64) -> bool {
        true
    }
    fn creation_ms(&self, _: u32) -> Option<u64> {
        None
    }
    fn free_memory_mib(&self) -> Option<u64> {
        None
    }
    fn processes(&self) -> Option<Vec<Proc>> {
        Some(self.procs.lock().unwrap().clone())
    }
    fn user_of(&self, pid: u32, created_ms: u64) -> Option<String> {
        let procs = self.procs.lock().unwrap();
        procs
            .iter()
            .find(|p| p.pid == pid && p.created_ms == created_ms)?;
        let other = self.others.lock().unwrap().contains(&pid);
        Some(if other { OTHER } else { ME }.into())
    }
    fn terminate(&self, pid: u32, created_ms: u64) -> std::result::Result<(), String> {
        let mut procs = self.procs.lock().unwrap();
        let at = (procs
            .iter()
            .position(|p| p.pid == pid && p.created_ms == created_ms))
        .ok_or("gone")?;
        procs.remove(at);
        self.killed.lock().unwrap().push(pid);
        Ok(())
    }
}

/// An executor whose attempts hold the PIDs in `held`.
#[derive(Default)]
struct Jobs {
    held: BTreeSet<u32>,
}

impl Executor for Jobs {
    fn start(&mut self, _: &RunRow, _: u64) -> std::result::Result<Launched, StartError> {
        unreachable!("no run in these tests")
    }
    fn cancel(&mut self, _: &str, _: &str, _: u64) {}
    fn holds_process(&self, pid: u32) -> bool {
        self.held.contains(&pid)
    }
}

type Tested = Core<MemoryStore, Jobs>;

fn boot(table: &Table, sweep: u64) -> Tested {
    let opts = CoreOptions {
        min_free_memory_mib: 0,
        sweep,
        ..CoreOptions::default()
    };
    let store = MemoryStore::new("e", 1000);
    Core::new(store, Jobs::default(), Box::new(table.clone()), opts, T0).unwrap()
}

fn call(c: &mut Tested, at: u64, cmd: &str, args: Value) -> Value {
    let frame = json!({"proto": PROTO, "id": "t-1", "cmd": cmd, "args": args});
    let out = c.handle(at, &serde_json::to_vec(&frame).unwrap());
    let v: Value = serde_json::from_slice(&out).unwrap();
    assert_eq!(v["ok"], true, "{v}");
    v["result"].clone()
}

/// The hook of session `sid` reports from under `CLAUDE_PID`, with or without a pane.
fn report(c: &mut Tested, at: u64, sid: &str, pane: bool, claude: (u32, u64)) {
    c.client = Some(HOOK);
    let mut args = json!({"session_id": sid, "cwd": "C:/w/p", "status": "started",
        "hook_event": "SessionStart", "title": "lead-p",
        "claude_pid": claude.0, "claude_created_at": claude.1});
    if pane {
        args["pane"] = json!("w1:p1");
    }
    call(c, at, "session", args);
}

/// A claude under a shell, the hook under that, and an MCP server with its child.
fn machine() -> Vec<Proc> {
    vec![
        p(CLAUDE_PID, 1, T0, "claude.exe"),
        p(9_000_150, CLAUDE_PID, T0 + SEC, "bash.exe"),
        p(HOOK, 9_000_150, T0 + 2 * SEC, "ghorc.exe"),
        p(9_000_300, CLAUDE_PID, T0 + SEC, "cmd.exe"),
        p(9_000_301, 9_000_300, T0 + 2 * SEC, "node.exe"),
    ]
}

#[test]
fn the_service_keeps_only_a_claude_it_has_checked() {
    let table = Table::default();
    table.set(machine());
    let mut c = boot(&table, 1);
    report(&mut c, T0 + 5 * SEC, "s1", true, (CLAUDE_PID, T0));
    let rows = c.store.claudes().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!((rows[0].herdr, rows[0].user.as_str()), (true, ME));
    // A later report without a pane: that claude is never swept.
    report(&mut c, T0 + 6 * SEC, "s1", false, (CLAUDE_PID, T0));
    assert!(!c.store.claudes().unwrap()[0].herdr);
    // Another creation time, an image that is not claude.exe, a claude not above the hook.
    let mut c = boot(&table, 1);
    report(&mut c, T0 + 5 * SEC, "s1", true, (CLAUDE_PID, T0 + 1));
    report(&mut c, T0 + 5 * SEC, "s1", true, (9_000_150, T0 + SEC));
    let mut far = machine();
    far.push(p(9_000_900, 1, T0, "claude.exe"));
    table.set(far);
    report(&mut c, T0 + 5 * SEC, "s1", true, (9_000_900, T0));
    assert!(c.store.claudes().unwrap().is_empty());
    let lines = c.lines.join("\n");
    assert!(lines.contains("no such process"), "{lines}");
    assert!(lines.contains("the image is bash.exe"), "{lines}");
    assert!(lines.contains("not the claude above the client"), "{lines}");
}

#[test]
fn mode_one_reports_and_kills_nothing() {
    let table = Table::default();
    table.set(machine());
    let mut c = boot(&table, 1);
    report(&mut c, T0 + 5 * SEC, "s1", true, (CLAUDE_PID, T0));
    c.sweep_pass(T0 + 10 * SEC).unwrap();
    assert!(c.sweep.candidates.is_empty(), "the claude is alive");
    for pid in [CLAUDE_PID, HOOK, 9_000_150] {
        table.remove(pid);
    }
    // Not due before 5 minutes.
    c.sweep_pass(T0 + 60 * SEC).unwrap();
    assert!(c.sweep.candidates.is_empty());
    let at = T0 + 10 * SEC + PASS_EVERY_MS;
    c.sweep_pass(at).unwrap();
    let status = call(&mut c, at, "status", json!({}));
    let listed = &status["sweep"]["candidates"];
    assert_eq!(listed.as_array().map(Vec::len), Some(2), "{status}");
    assert_eq!(listed[0]["pid"], 9_000_300);
    assert_eq!(listed[0]["rule"], "claude_gone");
    assert_eq!(listed[0]["session_id"], "s1");
    assert_eq!(listed[0]["title"], "lead-p");
    assert_eq!(listed[1]["rule"], "descendant");
    assert_eq!(status["sweep"]["limit"], 1);
    assert!(table.killed.lock().unwrap().is_empty());
    assert_eq!(table.procs.lock().unwrap().len(), 2);
    // The command reads the same, and the orphans on request; it ends nothing either.
    let r = call(&mut c, at, "sweep", json!({"orphans": true}));
    assert_eq!(r["candidates"].as_array().map(Vec::len), Some(2));
    assert_eq!(r["orphans"][0]["pid"], 9_000_300, "{r}");
    let r = call(&mut c, at, "sweep", json!({}));
    assert!(r.get("orphans").is_none());
    assert!(table.killed.lock().unwrap().is_empty());
    // The record stays while it has something to show.
    assert_eq!(c.store.claudes().unwrap().len(), 1);
}

#[test]
fn mode_two_ends_the_tree_from_the_bottom_and_then_forgets_the_claude() {
    let table = Table::default();
    let mut tree = machine();
    tree.push(p(9_000_400, CLAUDE_PID, T0 + SEC, "node.exe"));
    table.set(tree);
    let mut c = boot(&table, 2);
    c.exec.held.insert(9_000_400);
    report(&mut c, T0 + 5 * SEC, "s1", true, (CLAUDE_PID, T0));
    for pid in [CLAUDE_PID, HOOK, 9_000_150] {
        table.remove(pid);
    }
    c.sweep_pass(T0 + 10 * SEC).unwrap();
    assert_eq!(*table.killed.lock().unwrap(), [9_000_301, 9_000_300]);
    let lines = c.lines.join("\n");
    assert!(
        lines.contains("sweep: killed pid=9000301 image=node.exe session=s1"),
        "{lines}"
    );
    let events = call(&mut c, T0 + 10 * SEC, "events", json!({"after": 0}));
    let killed: Vec<&Value> = (events["events"].as_array().unwrap().iter())
        .filter(|e| e["kind"] == "sweep_killed")
        .collect();
    assert_eq!(killed.len(), 2, "{events}");
    assert_eq!(killed[0]["pid"], 9_000_301);
    // The process of the attempt stays; the claude has nothing left to show and is forgotten.
    assert_eq!(table.procs.lock().unwrap().len(), 1);
    assert!(c.store.claudes().unwrap().is_empty());
    let status = call(&mut c, T0 + 10 * SEC, "status", json!({}));
    assert_eq!(status["sweep"]["killed"], 2);
    assert_eq!(status["sweep"]["candidates"], json!([]));
}

#[test]
fn mode_zero_has_no_pass_and_no_status() {
    let table = Table::default();
    table.set(machine());
    let mut c = boot(&table, 0);
    report(&mut c, T0 + 5 * SEC, "s1", true, (CLAUDE_PID, T0));
    table.remove(CLAUDE_PID);
    c.sweep_pass(T0 + 10 * SEC).unwrap();
    assert!(c.sweep.last_pass_ms.is_none());
    let status = call(&mut c, T0 + 10 * SEC, "status", json!({}));
    assert!(status.get("sweep").is_none(), "{status}");
    assert!(table.killed.lock().unwrap().is_empty());
    let limits = call(&mut c, T0, "limits", json!({}));
    assert_eq!(limits["limits"]["sweep"]["value"], 0);
}

#[test]
fn the_limit_sweep_is_0_to_2() {
    let table = Table::default();
    let mut c = boot(&table, 1);
    let frame = json!({"proto": PROTO, "id": "t", "cmd": "set_limits", "args": {"sweep": 3}});
    let v: Value = serde_json::from_slice(&c.handle(T0, &frame.to_string().into_bytes())).unwrap();
    assert_eq!(v["ok"], false, "{v}");
    let r = call(&mut c, T0, "set_limits", json!({"sweep": 2}));
    assert_eq!(r["limits"]["sweep"]["value"], 2);
    assert_eq!(c.opts.sweep, 2);
}
