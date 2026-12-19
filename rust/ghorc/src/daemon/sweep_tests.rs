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

/// A pass at `at` saw the claude of each row alive, with `table` running beside it.
fn seen_alive(rows: &[ClaudeRow], table: &[Proc], at: u64) -> BTreeMap<String, Seen> {
    let mut all: Vec<Proc> = (rows.iter())
        .map(|r| p(r.pid, 1, r.created_ms, "claude.exe"))
        .collect();
    all.extend(table.iter().cloned());
    let mut memory = BTreeMap::new();
    remember(&all, rows, &mut memory, at, &by_clock);
    memory
}

/// The sequence numbers of a machine whose clock never stepped back: in the order of creation.
fn by_clock(_: u32, created_ms: u64) -> Option<u64> {
    Some(created_ms)
}

fn guard_me() -> Guard<'static> {
    fn free(_: u32) -> bool {
        false
    }
    fn mine(_: &Proc) -> Option<String> {
        Some(ME.into())
    }
    Guard {
        own_pid: std::process::id(),
        held: &free,
        user: &mine,
        seq: &by_clock,
    }
}

/// Every process belongs to `ME` but those named in `others`.
fn found_with(
    procs: &[Proc],
    rows: &[ClaudeRow],
    memory: &BTreeMap<String, Seen>,
    held: &[u32],
    others: &[u32],
) -> Vec<u32> {
    let held = |pid: u32| held.contains(&pid);
    let user = |x: &Proc| Some(if others.contains(&x.pid) { OTHER } else { ME }.to_string());
    let g = Guard {
        own_pid: std::process::id(),
        held: &held,
        user: &user,
        seq: &by_clock,
    };
    let mut pids: Vec<u32> = candidates(procs, rows, memory, &g)
        .iter()
        .map(|f| f.proc.pid)
        .collect();
    pids.sort();
    pids
}

fn found(procs: &[Proc], rows: &[ClaudeRow], memory: &BTreeMap<String, Seen>) -> Vec<u32> {
    found_with(procs, rows, memory, &[], &[])
}

/// a) The PID of a dead `claude.exe` is reused by an unrelated process: the children of the new
/// one are not candidates, those of the old one (seen while it was alive) are, with their
/// descendants.
#[test]
fn a_reused_claude_pid_gives_only_the_children_of_the_old_claude() {
    let rows = [row(100, T0, true)];
    let old = [
        p(201, 100, T0 + 10 * SEC, "node.exe"),
        p(202, 201, T0 + 11 * SEC, "node.exe"),
    ];
    let memory = seen_alive(&rows, &old, T0 + 20 * SEC);
    let table = [
        p(100, 1, T0 + 50 * SEC, "notepad.exe"),
        old[0].clone(),
        old[1].clone(),
        p(301, 100, T0 + 60 * SEC, "cmd.exe"),
        p(302, 301, T0 + 61 * SEC, "conhost.exe"),
    ];
    assert_eq!(found(&table, &rows, &memory), [201, 202]);
    let g = guard_me();
    let rules: BTreeMap<u32, SweepRule> = (candidates(&table, &rows, &memory, &g).iter())
        .map(|f| (f.proc.pid, f.rule))
        .collect();
    assert_eq!(rules[&201], SweepRule::ClaudePidReused);
    assert_eq!(rules[&202], SweepRule::Descendant);
    // The PID names no process: the old children are candidates as `claude_gone`.
    let gone: Vec<Proc> = table[1..3].to_vec();
    let f = candidates(&gone, &rows, &memory, &g);
    assert!(
        f.iter()
            .any(|f| f.proc.pid == 201 && f.rule == SweepRule::ClaudeGone)
    );
    // A descendant whose own parent PID was reused is not one.
    let reused_mid = [
        p(201, 100, T0 + 10 * SEC, "node.exe"),
        p(203, 201, T0 + 5 * SEC, "x.exe"),
    ];
    assert_eq!(found(&reused_mid, &rows, &memory), [201]);
    // Nothing remembered (a restart of the service): nothing found.
    assert!(found(&table, &rows, &BTreeMap::new()).is_empty());
}

/// Review P0: the claude is dead, its PID was reused by a process Q that has exited too, and a
/// child of Q still runs. The PID says nothing about who started it: no candidate.
#[test]
fn a_dead_claude_pid_reused_by_a_process_that_also_exited_names_no_root() {
    let rows = [row(100, T0, true)];
    let table = [
        p(301, 100, T0 + 60 * SEC, "cmd.exe"),
        p(302, 301, T0 + 61 * SEC, "conhost.exe"),
    ];
    // The claude was seen alive with no child, or with one that has exited since.
    let memory = seen_alive(&rows, &[], T0 + 20 * SEC);
    assert!(found(&table, &rows, &memory).is_empty());
    let memory = seen_alive(
        &rows,
        &[p(201, 100, T0 + 10 * SEC, "node.exe")],
        T0 + 20 * SEC,
    );
    assert!(found(&table, &rows, &memory).is_empty());
    // A remembered child's PID now names another process: not that child.
    let reborn = [p(201, 100, T0 + 70 * SEC, "node.exe")];
    assert!(found(&reborn, &rows, &memory).is_empty());
    // Never seen alive at all.
    assert!(found(&table, &rows, &BTreeMap::new()).is_empty());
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
    let rows = [row(100, T0, false)];
    let memory = seen_alive(&rows, &dead(100), T0 + 5 * SEC);
    assert!(found(&dead(100), &rows, &memory).is_empty());
    // Alive: the same PID with the same creation time.
    let rows = [row(100, T0, true)];
    let memory = seen_alive(&rows, &dead(100), T0 + 5 * SEC);
    let mut live = dead(100).to_vec();
    live.push(p(100, 1, T0, "claude.exe"));
    assert!(found(&live, &rows, &memory).is_empty());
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
    let memory = seen_alive(&rows, &table, T0 + 5 * SEC);
    // 101 is held by an attempt's Job: it and 102 under it stay; 150 is of another account.
    assert_eq!(found_with(&table, &rows, &memory, &[101], &[150]), [140]);
    assert_eq!(
        found_with(&table, &rows, &memory, &[], &[150]),
        [101, 102, 140]
    );
    // An unreadable account keeps the process.
    let g = Guard {
        own_pid: std::process::id(),
        held: &|_| false,
        user: &|_| None,
        seq: &by_clock,
    };
    assert!(candidates(&table, &rows, &memory, &g).is_empty());
    // The service and everything under it.
    let me = std::process::id();
    let mine = [
        p(me, 100, T0 + SEC, "x.exe"),
        p(170, me, T0 + 2 * SEC, "node.exe"),
    ];
    let memory = seen_alive(&rows, &mine, T0 + 5 * SEC);
    assert!(found(&mine, &rows, &memory).is_empty());
}

/// Review P2: dead claude A -> bash.exe -> live claude.exe B (a background print-mode claude).
/// bash.exe has a kept process under it: it stays, with all under it.
#[test]
fn a_process_with_a_live_claude_under_it_is_kept() {
    let rows = [row(100, T0, true)];
    let table = [
        p(101, 100, T0 + SEC, "bash.exe"),
        p(102, 101, T0 + 2 * SEC, "claude.exe"),
        p(103, 102, T0 + 3 * SEC, "node.exe"),
        p(104, 101, T0 + 2 * SEC, "node.exe"),
        p(105, 100, T0 + SEC, "cmd.exe"),
        p(106, 105, T0 + 2 * SEC, "conhost.exe"),
    ];
    let memory = seen_alive(&rows, &table, T0 + 5 * SEC);
    assert_eq!(found(&table, &rows, &memory), [105, 106]);
    // A process of an attempt's Job under cmd.exe keeps cmd.exe too.
    assert!(found_with(&table, &rows, &memory, &[106], &[]).is_empty());
}

/// c) A process with the PID of the claude as its parent, but older than the recorded claude,
/// is not its child.
#[test]
fn a_process_older_than_the_claude_is_not_its_child() {
    let rows = [row(100, T0, true)];
    let table = [
        p(101, 100, T0 - SEC, "node.exe"),
        p(102, 101, T0 + SEC, "node.exe"),
        // The same millisecond as the claude is told apart by the sequence numbers, which
        // `by_clock` takes from the clock: one millisecond later here.
        p(103, 100, T0 + 1, "node.exe"),
    ];
    let memory = seen_alive(&rows, &table, T0 + 5 * SEC);
    assert_eq!(memory[&rows[0].id()].children, [(103, T0 + 1)]);
    assert_eq!(found(&table, &rows, &memory), [103]);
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
    boot: Arc<Mutex<Option<u64>>>,
    others: Arc<Mutex<BTreeSet<u32>>>,
    killed: Arc<Mutex<Vec<u32>>>,
    /// `processes` gives no table.
    broken: Arc<Mutex<bool>>,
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
        let broken = *self.broken.lock().unwrap();
        (!broken).then(|| self.procs.lock().unwrap().clone())
    }
    fn sequence_of(&self, pid: u32, created_ms: u64) -> Option<u64> {
        let procs = self.procs.lock().unwrap();
        procs
            .iter()
            .find(|p| p.pid == pid && p.created_ms == created_ms)?;
        Some(created_ms)
    }
    fn user_of(&self, pid: u32, created_ms: u64) -> Option<String> {
        let procs = self.procs.lock().unwrap();
        procs
            .iter()
            .find(|p| p.pid == pid && p.created_ms == created_ms)?;
        let other = self.others.lock().unwrap().contains(&pid);
        Some(if other { OTHER } else { ME }.into())
    }
    fn boot_ms(&self, _now_ms: u64) -> Option<u64> {
        *self.boot.lock().unwrap()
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
    report_from(c, HOOK, at, sid, pane, claude);
}

fn report_from(c: &mut Tested, client: u32, at: u64, sid: &str, pane: bool, claude: (u32, u64)) {
    c.client = Some(client);
    let mut args = json!({"session_id": sid, "cwd": "C:/w/p", "status": "started",
        "hook_event": "SessionStart", "title": "lead-p",
        "claude_pid": claude.0, "claude_created_at": claude.1});
    if pane {
        args["pane"] = json!("w1:p1");
    }
    call(c, at, "session", args);
}

/// A claude in a herdr pane (claude.exe <- powershell.exe <- herdr.exe <- herdr.exe), a shell
/// under it, the hook under that, and an MCP server with its child.
fn machine() -> Vec<Proc> {
    vec![
        p(9_000_001, 1, T0 - 20 * SEC, "herdr.exe"),
        p(9_000_002, 9_000_001, T0 - 10 * SEC, "herdr.exe"),
        p(9_000_003, 9_000_002, T0 - 5 * SEC, "powershell.exe"),
        p(CLAUDE_PID, 9_000_003, T0, "claude.exe"),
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

/// Review P2: `HERDR_PANE_ID` is set (the client sends a pane) but no herdr.exe stands above the
/// claude: a terminal started from a pane. Never swept.
#[test]
fn a_pane_without_a_herdr_exe_above_the_claude_is_not_herdr() {
    let table = Table::default();
    let mut m = machine();
    m.retain(|p| !p.is("herdr.exe"));
    table.set(m);
    let mut c = boot(&table, 1);
    report(&mut c, T0 + 5 * SEC, "s1", true, (CLAUDE_PID, T0));
    let rows = c.store.claudes().unwrap();
    assert_eq!(rows.len(), 1);
    assert!(!rows[0].herdr);
}

/// Review P3: a known record reported by a client that is not under its claude changes nothing;
/// the `not recorded` line is written once per claude.
#[test]
fn a_known_record_reported_by_a_wrong_client_is_unchanged() {
    let table = Table::default();
    let mut m = machine();
    m.push(p(9_000_900, 1, T0 + SEC, "ghorc.exe"));
    table.set(m);
    let mut c = boot(&table, 1);
    report(&mut c, T0 + 5 * SEC, "s1", true, (CLAUDE_PID, T0));
    let before = c.store.claudes().unwrap();
    report_from(
        &mut c,
        9_000_900,
        T0 + 6 * SEC,
        "evil",
        false,
        (CLAUDE_PID, T0),
    );
    report_from(
        &mut c,
        9_000_900,
        T0 + 7 * SEC,
        "evil",
        false,
        (CLAUDE_PID, T0),
    );
    assert_eq!(c.store.claudes().unwrap(), before);
    assert_eq!(before[0].session_id, "s1");
    assert!(before[0].herdr);
    let lines: Vec<&String> = (c.lines.iter())
        .filter(|l| l.contains("not recorded"))
        .collect();
    assert_eq!(lines.len(), 1, "{lines:?}");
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
    assert_eq!(
        table.procs.lock().unwrap().len(),
        5,
        "the herdr chain and the two candidates"
    );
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

/// Review P1: the first pass of mode 2 lists and ends nothing; the next ends what it listed,
/// from the bottom, and then forgets the claude.
#[test]
fn mode_two_first_pass_lists_and_ends_nothing_the_second_ends() {
    let table = Table::default();
    let mut tree = machine();
    tree.push(p(9_000_400, CLAUDE_PID, T0 + SEC, "node.exe"));
    table.set(tree);
    let mut c = boot(&table, 2);
    c.exec.held.insert(9_000_400);
    report(&mut c, T0 + 5 * SEC, "s1", true, (CLAUDE_PID, T0));
    // Alive: the pass remembers its children.
    c.sweep_pass(T0 + 10 * SEC).unwrap();
    for pid in [CLAUDE_PID, HOOK, 9_000_150] {
        table.remove(pid);
    }
    let second = T0 + 10 * SEC + PASS_EVERY_MS;
    c.sweep_pass(second).unwrap();
    assert!(table.killed.lock().unwrap().is_empty(), "listed first");
    assert_eq!(c.sweep.candidates.len(), 2);
    let third = second + PASS_EVERY_MS;
    c.sweep_pass(third).unwrap();
    assert_eq!(*table.killed.lock().unwrap(), [9_000_301, 9_000_300]);
    let lines = c.lines.join("\n");
    assert!(
        lines.contains("sweep: killed pid=9000301 image=node.exe session=s1"),
        "{lines}"
    );
    let events = call(&mut c, third, "events", json!({"after": 0}));
    let killed: Vec<&Value> = (events["events"].as_array().unwrap().iter())
        .filter(|e| e["kind"] == "sweep_killed")
        .collect();
    assert_eq!(killed.len(), 2, "{events}");
    assert_eq!(killed[0]["pid"], 9_000_301);
    // The process of the attempt stays, and keeps the record while it runs.
    assert!(
        table
            .procs
            .lock()
            .unwrap()
            .iter()
            .any(|p| p.pid == 9_000_400)
    );
    assert_eq!(c.store.claudes().unwrap().len(), 1);
    table.remove(9_000_400);
    let fourth = third + PASS_EVERY_MS;
    c.sweep_pass(fourth).unwrap();
    assert!(c.store.claudes().unwrap().is_empty());
    let status = call(&mut c, fourth, "status", json!({}));
    assert_eq!(status["sweep"]["killed"], 2);
    assert_eq!(status["sweep"]["candidates"], json!([]));
}

/// Review P1: after a change from mode 1 to 2 the first pass ends nothing, though mode 1 listed.
#[test]
fn mode_two_after_a_change_from_mode_one_waits_a_pass() {
    let table = Table::default();
    table.set(machine());
    let mut c = boot(&table, 1);
    report(&mut c, T0 + 5 * SEC, "s1", true, (CLAUDE_PID, T0));
    c.sweep_pass(T0 + 10 * SEC).unwrap();
    for pid in [CLAUDE_PID, HOOK, 9_000_150] {
        table.remove(pid);
    }
    let mut at = T0 + 10 * SEC + PASS_EVERY_MS;
    c.sweep_pass(at).unwrap();
    assert_eq!(c.sweep.candidates.len(), 2);
    call(&mut c, at, "set_limits", json!({"sweep": 2}));
    at += PASS_EVERY_MS;
    c.sweep_pass(at).unwrap();
    assert!(table.killed.lock().unwrap().is_empty());
    at += PASS_EVERY_MS;
    c.sweep_pass(at).unwrap();
    assert_eq!(table.killed.lock().unwrap().len(), 2);
}

/// Review P0: records left from before a reboot, or by weeks of mode 0 or a stopped service
/// (no pass saw their claude alive), then mode 2: nothing is ended and they are forgotten.
#[test]
fn stale_records_after_a_reboot_or_weeks_of_mode_zero_end_nothing() {
    let boot_at = T0 + 30 * 86_400 * SEC;
    // Children of a process that took PID 100 after the boot, and has exited.
    let after = vec![
        p(301, 100, boot_at + 60 * SEC, "cmd.exe"),
        p(302, 301, boot_at + 61 * SEC, "node.exe"),
    ];
    for reboot in [true, false] {
        let table = Table::default();
        table.set(after.clone());
        *table.boot.lock().unwrap() = reboot.then_some(boot_at);
        let mut c = boot(&table, 2);
        c.store
            .atomic(|s| s.put_claude(&row(100, T0, true)))
            .unwrap();
        let mut at = boot_at + 120 * SEC;
        for _ in 0..3 {
            c.sweep_pass(at).unwrap();
            assert!(c.sweep.candidates.is_empty(), "reboot {reboot}");
            at += PASS_EVERY_MS;
        }
        assert!(table.killed.lock().unwrap().is_empty(), "reboot {reboot}");
        assert!(c.store.claudes().unwrap().is_empty(), "reboot {reboot}");
    }
}

#[test]
fn mode_zero_has_no_pass_and_no_status() {
    let table = Table::default();
    table.set(machine());
    let mut c = boot(&table, 0);
    report(&mut c, T0 + 5 * SEC, "s1", true, (CLAUDE_PID, T0));
    assert!(
        c.store.claudes().unwrap().is_empty(),
        "mode 0 records nothing"
    );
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

/// Review N1: the clock stepped back between the birth of a child C of a process Q (PID 100)
/// and that of a herdr claude that got PID 100 after Q exited. By the clock C looks younger than
/// the claude; by the sequence numbers it is older: never remembered, never a candidate.
#[test]
fn a_clock_stepped_back_with_a_pid_coincidence_gives_no_candidate() {
    let rows = [row(100, T0, true)];
    // C was created at T0 + 30 s by the clock before the step, with sequence 400; the claude at
    // T0 by the clock after the step, with sequence 500; D under C at T0 + 40 s, sequence 410.
    let c = p(201, 100, T0 + 30 * SEC, "cmd.exe");
    let d = p(202, 201, T0 + 40 * SEC, "node.exe");
    let stepped = |pid: u32, _: u64| match pid {
        100 => Some(500),
        201 => Some(400),
        202 => Some(410),
        _ => None,
    };
    let alive = [p(100, 1, T0, "claude.exe"), c.clone(), d.clone()];
    let mut memory = BTreeMap::new();
    remember(&alive, &rows, &mut memory, T0 + 60 * SEC, &stepped);
    assert!(memory[&rows[0].id()].children.is_empty(), "{memory:?}");
    assert!(found(&[c.clone(), d.clone()], &rows, &memory).is_empty());
    // A sequence number that cannot be read, of the claude or of the child: not remembered.
    for unread in [100, 201] {
        let seq = |pid: u32, at: u64| (pid != unread).then_some(at);
        let mut memory = BTreeMap::new();
        remember(&alive, &rows, &mut memory, T0 + 60 * SEC, &seq);
        assert!(memory[&rows[0].id()].children.is_empty(), "unread {unread}");
    }
    // A remembered root whose PID was taken over the same way: the older process under it by the
    // sequence numbers is not its descendant.
    let memory = seen_alive(&rows, std::slice::from_ref(&c), T0 + 60 * SEC);
    let g = Guard {
        seq: &|pid, at| if pid == 202 { Some(1) } else { Some(at) },
        ..guard_me()
    };
    let f: Vec<u32> = (candidates(&[c, d], &rows, &memory, &g).iter())
        .map(|f| f.proc.pid)
        .collect();
    assert_eq!(f, [201]);
}

/// Review N2: a pass that fails, and any change of the limit `sweep` (also to the same value, or
/// 2 -> 0 -> 2 within one interval), clear the list: the next pass ends nothing, the one after it
/// ends what both listed.
#[test]
fn a_failed_pass_or_a_change_of_the_limit_makes_the_next_pass_end_nothing() {
    for how in ["failed", "same", "off and on"] {
        let table = Table::default();
        table.set(machine());
        let mut c = boot(&table, 2);
        report(&mut c, T0 + 5 * SEC, "s1", true, (CLAUDE_PID, T0));
        c.sweep_pass(T0 + 10 * SEC).unwrap();
        for pid in [CLAUDE_PID, HOOK, 9_000_150] {
            table.remove(pid);
        }
        let mut at = T0 + 10 * SEC + PASS_EVERY_MS;
        c.sweep_pass(at).unwrap();
        assert_eq!(c.sweep.candidates.len(), 2, "{how}: listed");
        at += PASS_EVERY_MS;
        match how {
            "failed" => {
                *table.broken.lock().unwrap() = true;
                c.sweep_pass(at).unwrap();
                *table.broken.lock().unwrap() = false;
                at += PASS_EVERY_MS;
            }
            "same" => {
                call(&mut c, at, "set_limits", json!({"sweep": 2}));
            }
            _ => {
                call(&mut c, at, "set_limits", json!({"sweep": 0}));
                call(&mut c, at, "set_limits", json!({"sweep": 2}));
            }
        }
        c.sweep_pass(at).unwrap();
        assert!(table.killed.lock().unwrap().is_empty(), "{how}");
        assert_eq!(c.sweep.candidates.len(), 2, "{how}: listed again");
        at += PASS_EVERY_MS;
        c.sweep_pass(at).unwrap();
        assert_eq!(table.killed.lock().unwrap().len(), 2, "{how}");
    }
}

/// Review N3: `start powershell` from a pane: claude.exe <- powershell.exe <- powershell.exe <-
/// herdr.exe, three steps. Not in herdr, never swept; two steps are.
#[test]
fn a_claude_three_steps_below_herdr_is_not_herdr() {
    let table = Table::default();
    let mut m = machine();
    m.push(p(9_000_004, 9_000_003, T0 - 4 * SEC, "powershell.exe"));
    let claude = m.iter_mut().find(|p| p.pid == CLAUDE_PID).unwrap();
    claude.ppid = 9_000_004;
    table.set(m);
    let mut c = boot(&table, 1);
    report(&mut c, T0 + 5 * SEC, "s1", true, (CLAUDE_PID, T0));
    let rows = c.store.claudes().unwrap();
    assert_eq!(rows.len(), 1);
    assert!(!rows[0].herdr);
    let t = machine();
    assert!(crate::procs::herdr_above(&t, CLAUDE_PID, HERDR_DEPTH));
}

/// Review N5: 70 candidates, the report shows 64 (`truncated`): mode 2 ends only those 64; the
/// other 6 only after a report has shown them.
#[test]
fn of_70_candidates_only_the_64_reported_are_ended() {
    let table = Table::default();
    let mut m = machine();
    let many: Vec<u32> = (0..70).map(|i| 9_001_000 + i).collect();
    for (i, pid) in many.iter().enumerate() {
        m.push(p(*pid, CLAUDE_PID, T0 + 3 * SEC + i as u64, "cmd.exe"));
    }
    m.retain(|p| p.pid != 9_000_300 && p.pid != 9_000_301);
    table.set(m);
    let mut c = boot(&table, 2);
    report(&mut c, T0 + 5 * SEC, "s1", true, (CLAUDE_PID, T0));
    c.sweep_pass(T0 + 10 * SEC).unwrap();
    for pid in [CLAUDE_PID, HOOK, 9_000_150] {
        table.remove(pid);
    }
    let mut at = T0 + 10 * SEC + PASS_EVERY_MS;
    c.sweep_pass(at).unwrap();
    assert_eq!(c.sweep.candidates.len(), 64);
    assert!(c.sweep.truncated);
    let reported: BTreeSet<u32> = c.sweep.candidates.iter().map(|x| x.pid).collect();
    assert_eq!(reported, many[..64].iter().copied().collect());
    at += PASS_EVERY_MS;
    c.sweep_pass(at).unwrap();
    let killed: BTreeSet<u32> = table.killed.lock().unwrap().iter().copied().collect();
    assert_eq!(killed, reported);
    let shown: Vec<u32> = c.sweep.candidates.iter().map(|x| x.pid).collect();
    assert_eq!(shown, many[64..]);
    at += PASS_EVERY_MS;
    c.sweep_pass(at).unwrap();
    assert_eq!(table.killed.lock().unwrap().len(), 70);
}

/// Review F1: dead claude A -> bash.exe X created at T0 + 30 s; the clock steps back 40 s and X
/// starts a live print-mode claude B at T0 + 10 s by the clock. B looks older than X, but it is
/// under X by the parent link: X is kept, with all under it.
#[test]
fn a_live_claude_that_looks_older_than_its_parent_still_keeps_it() {
    let rows = [row(100, T0, true)];
    let x = p(101, 100, T0 + 30 * SEC, "bash.exe");
    let memory = seen_alive(&rows, std::slice::from_ref(&x), T0 + 35 * SEC);
    assert_eq!(memory[&rows[0].id()].children, [(101, T0 + 30 * SEC)]);
    let table = [
        x,
        p(102, 101, T0 + 10 * SEC, "claude.exe"),
        p(103, 102, T0 + 11 * SEC, "node.exe"),
    ];
    assert!(found(&table, &rows, &memory).is_empty());
}

/// Review F2: a pass of mode 2 lists; the clock steps back 1 h. The next pass runs at once, ends
/// nothing and lists afresh; the one after it ends what both listed.
#[test]
fn a_clock_stepped_back_between_two_passes_ends_nothing() {
    let table = Table::default();
    table.set(machine());
    let mut c = boot(&table, 2);
    report(&mut c, T0 + 5 * SEC, "s1", true, (CLAUDE_PID, T0));
    c.sweep_pass(T0 + 10 * SEC).unwrap();
    for pid in [CLAUDE_PID, HOOK, 9_000_150] {
        table.remove(pid);
    }
    let listed = T0 + 10 * SEC + PASS_EVERY_MS;
    c.sweep_pass(listed).unwrap();
    assert_eq!(c.sweep.candidates.len(), 2);
    let back = listed + 2 * SEC - 3_600 * SEC;
    c.sweep_pass(back).unwrap();
    assert!(table.killed.lock().unwrap().is_empty());
    assert_eq!(c.sweep.last_pass_ms, Some(back));
    assert_eq!(c.sweep.candidates.len(), 2, "listed afresh");
    // Not due again until an interval after the step.
    c.sweep_pass(back + SEC).unwrap();
    assert!(table.killed.lock().unwrap().is_empty());
    c.sweep_pass(back + PASS_EVERY_MS).unwrap();
    assert_eq!(table.killed.lock().unwrap().len(), 2);
}

/// Review F3: a row stored by 2.3.4 says `herdr` for a claude three steps below herdr.exe. The
/// next pass sees it alive and clears `herdr`; a row two steps below keeps it.
#[test]
fn a_live_row_loses_herdr_when_herdr_is_not_within_two_steps() {
    for (steps, herdr) in [(3, false), (2, true)] {
        let table = Table::default();
        let mut m = machine();
        if steps == 3 {
            m.push(p(9_000_004, 9_000_003, T0 - 4 * SEC, "powershell.exe"));
            let claude = m.iter_mut().find(|p| p.pid == CLAUDE_PID).unwrap();
            claude.ppid = 9_000_004;
        }
        table.set(m);
        let mut c = boot(&table, 1);
        c.store
            .atomic(|s| s.put_claude(&row(CLAUDE_PID, T0, true)))
            .unwrap();
        c.sweep_pass(T0 + 10 * SEC).unwrap();
        let rows = c.store.claudes().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].herdr, herdr, "{steps} steps");
        // Not in herdr: its children are not remembered, so never swept.
        let remembered = c.sweep.memory.contains_key(&rows[0].id());
        assert_eq!(remembered, herdr, "{steps} steps");
    }
}
