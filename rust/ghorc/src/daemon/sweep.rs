//! The sweep of the processes of dead sessions (protocol 4.20). The hook names the `claude.exe`
//! of its session; the service checks it against the process table and keeps it (`claudes`).
//! While that `claude.exe` lives, every pass remembers its children; when it is gone, those of
//! them still running, and what runs under them, are the candidates. Its PID alone never names a
//! child: once the `claude.exe` is dead, the PID says nothing about who started a process. Who
//! came first is told by the sequence numbers Windows gives processes, never by the clock alone,
//! which can step back. Rules
//! 2 and 3 of the section are the contract; `candidates` is all of them, and a fake table tests
//! it. No command line is read, stored or logged.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::check::{Reply, rfc3339, to_value};
use super::core::{Core, Executor};
use super::store::{Result, Store};
use crate::procs::{CLAUDE, HERDR, Proc};
use crate::proto::{
    EventBody, SessionArgs, SweepArgs, SweepCandidate, SweepOrphan, SweepResult, SweepRule,
};

/// A pass every 5 minutes.
pub const PASS_EVERY_MS: u64 = 5 * 60_000;
/// The hook looks this many steps up for its `claude.exe` (a shell may stand between).
pub const CLAUDE_DEPTH: usize = 4;
/// A session is in herdr only if `herdr.exe` is the parent or the grandparent of its
/// `claude.exe` (the pane shell between): a terminal started from a pane is one step more.
pub const HERDR_DEPTH: usize = 2;
const CANDIDATES_MAX: usize = 64;
/// The children a pass remembers of one live `claude.exe`.
pub const CHILDREN_MAX: usize = 256;
/// The `not recorded` lines the service remembers having written (one per `pid:created`).
const NOT_RECORDED_MAX: usize = 1024;
const ORPHANS_MAX: usize = 256;
/// The images `sweep --orphans` reports: what MCP servers and scripts run as.
const ORPHAN_IMAGES: [&str; 4] = ["node.exe", "cmd.exe", "powershell.exe", "pwsh.exe"];
/// Never a candidate, nor anything under it (rule 3).
const KEPT_IMAGES: [&str; 3] = [CLAUDE, HERDR, "ghorcd.exe"];

/// The `claude.exe` of a session, as the service checked it when the hook first named it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ClaudeRow {
    pub pid: u32,
    pub created_ms: u64,
    /// The last session id the hook sent from it (`/clear` makes a new one in the same process).
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Every report from it named a herdr pane. A session outside herdr is never swept.
    pub herdr: bool,
    /// The Windows session and the account it ran in.
    pub win_session: u32,
    pub user: String,
    pub seen_ms: u64,
}

impl ClaudeRow {
    pub fn id(&self) -> String {
        format!("{}:{}", self.pid, self.created_ms)
    }
}

/// What the passes saw of a recorded `claude.exe` while it was alive. Kept in memory only: a
/// restart of the service forgets it, which only misses processes, never ends a wrong one.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Seen {
    /// Its direct children, `(pid, created_ms)`, each created after it (sequence numbers); at most
    /// `CHILDREN_MAX`, and only those still running at the last pass that saw it alive.
    pub children: Vec<(u32, u64)>,
    /// The last pass that saw it alive.
    pub last_alive_ms: u64,
}

/// The sequence number of a process (`Host::sequence_of`); `None`: not readable.
pub type Sequence<'a> = &'a dyn Fn(u32, u64) -> Option<u64>;

/// Whether `child` was created after `parent`: by the sequence numbers, which a clock step does
/// not reorder, and by the clock too. Either number not readable: no.
fn after(seq: Sequence, parent: &Proc, child: &Proc) -> bool {
    child.created_ms >= parent.created_ms
        && seq(parent.pid, parent.created_ms)
            .is_some_and(|p| seq(child.pid, child.created_ms).is_some_and(|c| c > p))
}

/// One pass looks at the live recorded `claude.exe` (of a session with a pane) and remembers
/// their direct children: the PID names that `claude.exe` now, so a child created after it (by
/// the sequence numbers) is its own.
pub fn remember(
    procs: &[Proc],
    rows: &[ClaudeRow],
    memory: &mut BTreeMap<String, Seen>,
    now: u64,
    seq: Sequence,
) {
    for row in rows.iter().filter(|r| r.herdr && alive(procs, r)) {
        let seen = memory.entry(row.id()).or_default();
        seen.last_alive_ms = now;
        (seen.children).retain(|&(pid, at)| exists(procs, pid, at));
        let Some(claude) = procs
            .iter()
            .find(|p| p.pid == row.pid && p.created_ms == row.created_ms)
        else {
            continue;
        };
        for c in procs
            .iter()
            .filter(|c| c.ppid == row.pid && c.pid != row.pid)
        {
            let key = (c.pid, c.created_ms);
            if seen.children.len() < CHILDREN_MAX
                && !seen.children.contains(&key)
                && after(seq, claude, c)
            {
                seen.children.push(key);
            }
        }
    }
}

fn exists(procs: &[Proc], pid: u32, created_ms: u64) -> bool {
    procs
        .iter()
        .any(|p| p.pid == pid && p.created_ms == created_ms)
}

/// What the machine says besides the table.
pub struct Guard<'a> {
    /// The service itself: it and every process under it are kept.
    pub own_pid: u32,
    /// A process of an attempt's Job (or one that cannot be told).
    pub held: &'a dyn Fn(u32) -> bool,
    /// The account of a process; `None`: not readable, so kept.
    pub user: &'a dyn Fn(&Proc) -> Option<String>,
    /// The sequence number of a process: a descendant counts only if created after its parent.
    pub seq: Sequence<'a>,
}

/// A candidate with what the pass needs to end it.
#[derive(Debug, Clone, PartialEq)]
pub struct Found {
    pub proc: Proc,
    /// 0: a child of the `claude.exe`; the tree is ended from the deepest up.
    pub depth: u32,
    pub rule: SweepRule,
    pub session_id: String,
    pub title: Option<String>,
    /// `ClaudeRow::id` of the row it was found under.
    pub row: String,
}

/// Whether the `claude.exe` of `row` still runs: its PID names the process of its creation time.
fn alive(procs: &[Proc], row: &ClaudeRow) -> bool {
    exists(procs, row.pid, row.created_ms)
}

/// The processes under `root` (itself not included) by the parent links alone, whatever the
/// clock says of their creation times: this set only keeps processes, so a clock step back
/// (a child that looks older than its parent) must not hide one.
fn under(procs: &[Proc], root: u32) -> BTreeSet<u32> {
    let mut out = BTreeSet::new();
    let mut next = vec![root];
    while let Some(pid) = next.pop() {
        for c in procs.iter().filter(|c| c.ppid == pid && c.pid != pid) {
            if out.insert(c.pid) {
                next.push(c.pid);
            }
        }
    }
    out
}

/// Rules 2 and 3 of protocol 4.20.
///
/// 2. The `claude.exe` of a session with a pane is dead: its PID names no process, or names one
///    of another creation time. The roots are its children that a pass saw while it was alive
///    (`remember`) and that still run with the same PID and creation time; nothing else, its PID
///    alone never picks one. Then the descendants of a root, each created after its parent (by
///    the sequence numbers and by the clock).
/// 3. Never: a process of an attempt's Job, the service and what runs under it, herdr, any
///    `claude.exe`, PIDs 0 and 4, a process of another account or Windows session, anything
///    created before the recorded `claude.exe`; nor anything under a process kept so, nor a
///    process with a kept one anywhere under it (nor then its subtree).
pub fn candidates(
    procs: &[Proc],
    rows: &[ClaudeRow],
    memory: &BTreeMap<String, Seen>,
    g: &Guard,
) -> Vec<Found> {
    let service = under(procs, g.own_pid);
    let kept = |p: &Proc| {
        p.pid == 0
            || p.pid == 4
            || p.pid == g.own_pid
            || service.contains(&p.pid)
            || KEPT_IMAGES.iter().any(|i| p.is(i))
            || (g.held)(p.pid)
    };
    let holds_kept = |x: &Proc| {
        under(procs, x.pid)
            .iter()
            .any(|pid| procs.iter().filter(|p| p.pid == *pid).any(kept))
    };
    let mut out = Vec::new();
    let mut seen = BTreeSet::new();
    for row in rows.iter().filter(|r| r.herdr) {
        let rule = match procs.iter().find(|p| p.pid == row.pid) {
            None => SweepRule::ClaudeGone,
            Some(q) if q.created_ms != row.created_ms => SweepRule::ClaudePidReused,
            Some(_) => continue,
        };
        let Some(was) = memory.get(&row.id()) else {
            continue;
        };
        let mut walk = vec![];
        for x in procs.iter().filter(|x| {
            was.children.contains(&(x.pid, x.created_ms))
                && x.created_ms >= row.created_ms
                && x.created_ms <= was.last_alive_ms
        }) {
            walk.push((x, 0u32, rule));
        }
        while let Some((x, depth, rule)) = walk.pop() {
            if !seen.insert(x.pid)
                || kept(x)
                || x.win_session != row.win_session
                || x.created_ms < row.created_ms
                || (g.user)(x).as_deref() != Some(row.user.as_str())
                || holds_kept(x)
            {
                continue;
            }
            out.push(Found {
                proc: x.clone(),
                depth,
                rule,
                session_id: row.session_id.clone(),
                title: row.title.clone(),
                row: row.id(),
            });
            for y in procs
                .iter()
                .filter(|y| y.ppid == x.pid && y.pid != x.pid && after(g.seq, x, y))
            {
                walk.push((y, depth + 1, SweepRule::Descendant));
            }
        }
    }
    out
}

/// Processes of sessions recorded before 2.3.4: the parent is gone and the image is one MCP
/// servers and scripts run as. Report only, the oldest first.
pub fn orphans(procs: &[Proc], now: u64) -> (Vec<SweepOrphan>, bool) {
    let mut out: Vec<&Proc> = procs
        .iter()
        .filter(|p| p.pid != 0 && p.pid != 4 && ORPHAN_IMAGES.iter().any(|i| p.is(i)))
        .filter(|p| {
            !procs
                .iter()
                .any(|q| q.pid == p.ppid && q.pid != p.pid && q.created_ms <= p.created_ms)
        })
        .collect();
    out.sort_by_key(|p| (p.created_ms, p.pid));
    let truncated = out.len() > ORPHANS_MAX;
    let list = out.into_iter().take(ORPHANS_MAX).map(|p| SweepOrphan {
        pid: p.pid,
        image: p.image.clone(),
        age_s: age_s(p, now),
        ppid: p.ppid,
    });
    (list.collect(), truncated)
}

fn age_s(p: &Proc, now: u64) -> u64 {
    now.saturating_sub(p.created_ms) / 1000
}

/// What the report shows: the oldest first, at most `CANDIDATES_MAX`.
fn shown(found: &[Found]) -> Vec<&Found> {
    let mut all: Vec<&Found> = found.iter().collect();
    all.sort_by_key(|f| (f.proc.created_ms, f.proc.pid));
    all.truncate(CANDIDATES_MAX);
    all
}

/// The rows of the report, the oldest first, at most `CANDIDATES_MAX`.
fn listed(found: &[Found], now: u64) -> (Vec<SweepCandidate>, bool) {
    let rows = shown(found).into_iter().map(|f| SweepCandidate {
        pid: f.proc.pid,
        image: f.proc.image.clone(),
        age_s: age_s(&f.proc, now),
        session_id: f.session_id.clone(),
        title: f.title.clone(),
        rule: f.rule,
    });
    (rows.collect(), found.len() > CANDIDATES_MAX)
}

/// What the passes of this start keep.
#[derive(Debug, Default)]
pub struct SweepState {
    pub last_pass_ms: Option<u64>,
    /// The mode of the last pass.
    pub last_mode: Option<u64>,
    /// The candidates the report of the last good pass showed (not those cut by `truncated`),
    /// `(pid, created_ms)`: mode 2 ends only those. A failed pass and any change of the limit
    /// `sweep` clear it.
    pub listed: BTreeSet<(u32, u64)>,
    /// What the passes saw of each live recorded `claude.exe`, by `ClaudeRow::id`.
    pub memory: BTreeMap<String, Seen>,
    /// The `claude.exe` (`pid:created`) whose `not recorded` line was written.
    pub not_recorded: BTreeSet<String>,
    pub candidates: Vec<SweepCandidate>,
    pub truncated: bool,
    pub killed: u64,
}

impl<S: Store, E: Executor> Core<S, E> {
    /// `session` named its `claude.exe`: keep it, once checked against the table. The PID must
    /// name a `claude.exe` of that creation time above the client of the pipe (the hook); else
    /// nothing is kept or changed, and the service log says why, once per `claude.exe`. The
    /// check runs on every report, also for a known one. Mode 0 keeps nothing: no pass would use
    /// it.
    pub(super) fn note_claude(&mut self, now: u64, a: &SessionArgs) {
        let (Some(pid), Some(created_ms)) = (a.claude_pid, a.claude_created_at) else {
            return;
        };
        if self.opts.sweep == 0 {
            return;
        }
        let id = format!("{pid}:{created_ms}");
        let checked = match self.checked_claude(pid, created_ms) {
            Ok(c) => c,
            Err(why) => {
                if self.sweep.not_recorded.len() >= NOT_RECORDED_MAX {
                    self.sweep.not_recorded.clear();
                }
                if self.sweep.not_recorded.insert(id) {
                    let sid = &a.session_id;
                    self.lines.push(format!(
                        "sweep: claude pid={pid} of session {sid} not recorded: {why}"
                    ));
                }
                return;
            }
        };
        let (win_session, user, herdr_seen) = checked;
        // A pane the client names and a herdr.exe the service sees above the claude.
        let herdr = a.pane.is_some() && herdr_seen;
        let known = match self.store.claude(&id) {
            Ok(k) => k,
            Err(e) => return self.lines.push(format!("sweep: {e}")),
        };
        let row = match known {
            Some(mut row) => {
                row.session_id = a.session_id.clone();
                row.title = a.title.clone().or(row.title);
                row.herdr &= herdr;
                row.seen_ms = now;
                row
            }
            None => ClaudeRow {
                pid,
                created_ms,
                session_id: a.session_id.clone(),
                title: a.title.clone(),
                herdr,
                win_session,
                user,
                seen_ms: now,
            },
        };
        if let Err(e) = self.store.atomic(|s| s.put_claude(&row)) {
            self.lines.push(format!("sweep: {e}"));
        }
    }

    /// The Windows session and the account of the `claude.exe`, once it is shown to be one, and
    /// whether a `herdr.exe` stands above it.
    fn checked_claude(
        &self,
        pid: u32,
        created_ms: u64,
    ) -> std::result::Result<(u32, String, bool), String> {
        let procs = self.host.processes().ok_or("no process table")?;
        let claude = (procs.iter())
            .find(|p| p.pid == pid && p.created_ms == created_ms)
            .ok_or("no such process")?;
        if !claude.is(CLAUDE) {
            return Err(format!("the image is {}, not {CLAUDE}", claude.image));
        }
        let client = self.client.ok_or("the client of the pipe is not known")?;
        let above = crate::procs::claude_above(&procs, client, CLAUDE_DEPTH);
        if above.is_none_or(|c| c.pid != pid || c.created_ms != created_ms) {
            return Err(format!("not the claude above the client {client}"));
        }
        let user = (self.host.user_of(pid, created_ms)).ok_or("the account is not readable")?;
        let herdr = crate::procs::herdr_above(&procs, pid, HERDR_DEPTH);
        Ok((claude.win_session, user, herdr))
    }

    fn found(&self, procs: &[Proc]) -> Result<Vec<Found>> {
        let rows = self.store.claudes()?;
        let user = |p: &Proc| self.host.user_of(p.pid, p.created_ms);
        let held = |pid: u32| self.exec.holds_process(pid);
        let seq = |pid: u32, created_ms: u64| self.host.sequence_of(pid, created_ms);
        let guard = Guard {
            own_pid: std::process::id(),
            held: &held,
            user: &user,
            seq: &seq,
        };
        Ok(candidates(procs, &rows, &self.sweep.memory, &guard))
    }

    /// One pass, when due: forget the `claude.exe` older than the boot, remember the children
    /// of the live ones, find, end in mode 2 (the deepest first) what the previous pass of mode 2
    /// listed too, forget the dead `claude.exe` none of whose remembered children is left.
    pub fn sweep_pass(&mut self, now: u64) -> Result<()> {
        let mode = self.opts.sweep;
        let previous = self.sweep.last_pass_ms;
        // The clock went back past the last pass: how long ago that list was made is unknown.
        // This pass runs at once, lists afresh and ends nothing.
        let stepped_back = previous.is_some_and(|at| now < at);
        let due = stepped_back || previous.is_none_or(|at| now >= at + PASS_EVERY_MS);
        if mode == 0 || !due {
            return Ok(());
        }
        self.sweep.last_pass_ms = Some(now);
        // Taken now: a pass that fails on the way leaves nothing listed, so mode 2 needs two good
        // passes in a row again.
        let before = std::mem::take(&mut self.sweep.listed);
        let Some(procs) = self.host.processes() else {
            self.lines.push("sweep: no process table".into());
            return Ok(());
        };
        // A `claude.exe` created before the boot is gone, whatever its PID names now.
        let boot = self.host.boot_ms(now);
        let rows = self.store.claudes()?;
        let stale: Vec<String> = (rows.iter())
            .filter(|r| boot.is_some_and(|b| r.created_ms < b))
            .map(ClaudeRow::id)
            .collect();
        self.forget(&stale)?;
        let mut rows = self.store.claudes()?;
        // A live claude is in herdr only while a herdr.exe stands within `HERDR_DEPTH` above it
        // (a row of 2.3.4 may say so from 4 steps): a row only ever loses `herdr`.
        let lost: Vec<ClaudeRow> = (rows.iter_mut())
            .filter(|r| r.herdr && alive(&procs, r))
            .filter(|r| !crate::procs::herdr_above(&procs, r.pid, HERDR_DEPTH))
            .map(|r| {
                r.herdr = false;
                r.clone()
            })
            .collect();
        if !lost.is_empty() {
            self.store.atomic(|s| {
                for r in &lost {
                    s.put_claude(r)?;
                }
                Ok(())
            })?;
        }
        let ids: BTreeSet<String> = rows.iter().map(ClaudeRow::id).collect();
        self.sweep.memory.retain(|id, _| ids.contains(id));
        let seq = |pid: u32, created_ms: u64| self.host.sequence_of(pid, created_ms);
        remember(&procs, &rows, &mut self.sweep.memory, now, &seq);
        let mut found = self.found(&procs)?;
        // Mode 2 ends only what the previous pass, of mode 2 and not long ago, listed too: the
        // first pass after a start or a change to mode 2 ends nothing.
        let armed = mode >= 2
            && !stepped_back
            && self.sweep.last_mode == Some(2)
            && previous.is_some_and(|at| now < at + 2 * PASS_EVERY_MS);
        let mut ended = BTreeSet::new();
        if armed {
            found.sort_by_key(|f| std::cmp::Reverse(f.depth));
            let mut left = Vec::new();
            for f in found {
                let p = &f.proc;
                if !before.contains(&(p.pid, p.created_ms)) {
                    left.push(f);
                    continue;
                }
                let (pid, image, sid) = (p.pid, &p.image, &f.session_id);
                match self.host.terminate(pid, p.created_ms) {
                    Ok(()) => {
                        self.lines.push(format!(
                            "sweep: killed pid={pid} image={image} session={sid}"
                        ));
                        self.sweep.killed += 1;
                        ended.insert((pid, p.created_ms));
                        let body = EventBody::SweepKilled {
                            pid,
                            image: image.clone(),
                            session_id: sid.clone(),
                            rule: f.rule,
                        };
                        self.store.emit(now, body)?;
                    }
                    Err(e) => {
                        self.lines.push(format!(
                            "sweep: not killed pid={pid} image={image} session={sid}: {e}"
                        ));
                        left.push(f);
                    }
                }
            }
            found = left;
        }
        let memory = &self.sweep.memory;
        let left_of = |r: &ClaudeRow| {
            memory.get(&r.id()).is_some_and(|m| {
                (m.children.iter())
                    .any(|&(pid, at)| exists(&procs, pid, at) && !ended.contains(&(pid, at)))
            })
        };
        let spent: Vec<String> = (rows.iter())
            .filter(|r| !alive(&procs, r) && !left_of(r))
            .map(ClaudeRow::id)
            .collect();
        self.forget(&spent)?;
        // Only what the report shows: never a process `truncated` hides.
        self.sweep.listed = (shown(&found).iter())
            .map(|f| (f.proc.pid, f.proc.created_ms))
            .collect();
        self.sweep.last_mode = Some(mode);
        (self.sweep.candidates, self.sweep.truncated) = listed(&found, now);
        Ok(())
    }

    fn forget(&mut self, ids: &[String]) -> Result<()> {
        for id in ids {
            self.sweep.memory.remove(id);
        }
        self.store.atomic(|s| {
            for id in ids {
                s.remove_claude(id)?;
            }
            Ok(())
        })
    }

    /// `status.sweep`: what the last pass found; absent while the sweep is off.
    pub(super) fn sweep_status(&self) -> Option<SweepResult> {
        (self.opts.sweep > 0).then(|| SweepResult {
            limit: self.opts.sweep,
            last_pass_at: self.sweep.last_pass_ms.map(rfc3339),
            candidates: self.sweep.candidates.clone(),
            killed: (self.sweep.killed > 0).then_some(self.sweep.killed),
            orphans: None,
            truncated: self.sweep.truncated.then_some(true),
        })
    }

    /// `sweep`: the candidates as of now, read here and then; never ends anything.
    pub(super) fn sweep_cmd(&mut self, now: u64, a: SweepArgs) -> Reply<Value> {
        let mut result = SweepResult {
            limit: self.opts.sweep,
            last_pass_at: self.sweep.last_pass_ms.map(rfc3339),
            candidates: Vec::new(),
            killed: (self.sweep.killed > 0).then_some(self.sweep.killed),
            orphans: None,
            truncated: None,
        };
        if let Some(procs) = self.host.processes() {
            let (rows, cut) = listed(&self.found(&procs)?, now);
            result.candidates = rows;
            let (orphans, cut_too) = orphans(&procs, now);
            if a.orphans {
                result.orphans = Some(orphans);
            }
            result.truncated = (cut || (a.orphans && cut_too)).then_some(true);
        }
        to_value(&result)
    }
}

#[cfg(test)]
#[path = "sweep_tests.rs"]
mod tests;
