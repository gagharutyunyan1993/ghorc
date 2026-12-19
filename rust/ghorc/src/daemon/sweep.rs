//! The sweep of the processes of dead sessions (protocol 4.20). The hook names the `claude.exe`
//! of its session; the service checks it against the process table and keeps it (`claudes`).
//! When that `claude.exe` is gone, what it left behind is a candidate. Rules 2 and 3 of the
//! section are the contract; `candidates` is all of them, and a fake table tests it. No command
//! line is read, stored or logged.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::check::{Reply, rfc3339, to_value};
use super::core::{Core, Executor};
use super::store::{Result, Store};
use crate::procs::{CLAUDE, Proc};
use crate::proto::{
    EventBody, SessionArgs, SweepArgs, SweepCandidate, SweepOrphan, SweepResult, SweepRule,
};

/// A pass every 5 minutes.
pub const PASS_EVERY_MS: u64 = 5 * 60_000;
/// The hook looks this many steps up for its `claude.exe` (a shell may stand between).
pub const CLAUDE_DEPTH: usize = 4;
const CANDIDATES_MAX: usize = 64;
const ORPHANS_MAX: usize = 256;
/// The images `sweep --orphans` reports: what MCP servers and scripts run as.
const ORPHAN_IMAGES: [&str; 4] = ["node.exe", "cmd.exe", "powershell.exe", "pwsh.exe"];
/// Never a candidate, nor anything under it (rule 3).
const KEPT_IMAGES: [&str; 3] = [CLAUDE, "herdr.exe", "ghorcd.exe"];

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

/// What the machine says besides the table.
pub struct Guard<'a> {
    /// The service itself: it and every process under it are kept.
    pub own_pid: u32,
    /// A process of an attempt's Job (or one that cannot be told).
    pub held: &'a dyn Fn(u32) -> bool,
    /// The account of a process; `None`: not readable, so kept.
    pub user: &'a dyn Fn(&Proc) -> Option<String>,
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
    procs
        .iter()
        .any(|p| p.pid == row.pid && p.created_ms == row.created_ms)
}

/// The processes under `root` (itself not included), each younger than its parent.
fn under(procs: &[Proc], root: u32) -> BTreeSet<u32> {
    let mut out = BTreeSet::new();
    let mut next = vec![root];
    while let Some(pid) = next.pop() {
        let Some(parent) = procs.iter().find(|p| p.pid == pid) else {
            continue;
        };
        for c in procs
            .iter()
            .filter(|c| c.ppid == pid && c.pid != pid && c.created_ms >= parent.created_ms)
        {
            if out.insert(c.pid) {
                next.push(c.pid);
            }
        }
    }
    out
}

/// Rules 2 and 3 of protocol 4.20.
///
/// 2. A process X with parent P, where P is the recorded `claude.exe` of a session with a pane and
///    that `claude.exe` is dead: P names no process, or names one of another creation time. X is
///    created at or after the recorded one, and, when P names a process again, before that one.
///    Then the descendants of X, by the same rule against X.
/// 3. Never: a process of an attempt's Job, the service and what runs under it, herdr, any
///    `claude.exe`, PIDs 0 and 4, a process of another account or Windows session, anything
///    created before the recorded `claude.exe`; nor anything under a process kept so.
pub fn candidates(procs: &[Proc], rows: &[ClaudeRow], g: &Guard) -> Vec<Found> {
    let service = under(procs, g.own_pid);
    let kept = |p: &Proc| {
        p.pid == 0
            || p.pid == 4
            || p.pid == g.own_pid
            || service.contains(&p.pid)
            || KEPT_IMAGES.iter().any(|i| p.is(i))
            || (g.held)(p.pid)
    };
    let mut out = Vec::new();
    let mut seen = BTreeSet::new();
    for row in rows.iter().filter(|r| r.herdr) {
        let (rule, before) = match procs.iter().find(|p| p.pid == row.pid) {
            None => (SweepRule::ClaudeGone, u64::MAX),
            Some(q) if q.created_ms > row.created_ms => (SweepRule::ClaudePidReused, q.created_ms),
            // Alive, or a PID that names an older process: nothing is known to be dead.
            Some(_) => continue,
        };
        let mut walk = vec![];
        for x in procs.iter().filter(|x| {
            x.ppid == row.pid
                && x.pid != row.pid
                && x.created_ms >= row.created_ms
                && x.created_ms < before
        }) {
            walk.push((x, 0u32, rule));
        }
        while let Some((x, depth, rule)) = walk.pop() {
            if !seen.insert(x.pid)
                || kept(x)
                || x.win_session != row.win_session
                || x.created_ms < row.created_ms
                || (g.user)(x).as_deref() != Some(row.user.as_str())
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
                .filter(|y| y.ppid == x.pid && y.pid != x.pid && y.created_ms >= x.created_ms)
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

/// The rows of the report, the oldest first, at most `CANDIDATES_MAX`.
fn listed(found: &[Found], now: u64) -> (Vec<SweepCandidate>, bool) {
    let mut all: Vec<&Found> = found.iter().collect();
    all.sort_by_key(|f| (f.proc.created_ms, f.proc.pid));
    let rows = all.iter().take(CANDIDATES_MAX).map(|f| SweepCandidate {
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
    pub candidates: Vec<SweepCandidate>,
    pub truncated: bool,
    pub killed: u64,
}

impl<S: Store, E: Executor> Core<S, E> {
    /// `session` named its `claude.exe`: keep it, once checked against the table. The PID must
    /// name a `claude.exe` of that creation time above the client of the pipe (the hook); else
    /// nothing is kept, and the service log says why.
    pub(super) fn note_claude(&mut self, now: u64, a: &SessionArgs) {
        let (Some(pid), Some(created_ms)) = (a.claude_pid, a.claude_created_at) else {
            return;
        };
        let herdr = a.pane.is_some();
        let id = format!("{pid}:{created_ms}");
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
            None => match self.checked_claude(pid, created_ms) {
                Ok((win_session, user)) => ClaudeRow {
                    pid,
                    created_ms,
                    session_id: a.session_id.clone(),
                    title: a.title.clone(),
                    herdr,
                    win_session,
                    user,
                    seen_ms: now,
                },
                Err(why) => {
                    let sid = &a.session_id;
                    return self.lines.push(format!(
                        "sweep: claude pid={pid} of session {sid} not recorded: {why}"
                    ));
                }
            },
        };
        if let Err(e) = self.store.atomic(|s| s.put_claude(&row)) {
            self.lines.push(format!("sweep: {e}"));
        }
    }

    /// The Windows session and the account of the `claude.exe`, once it is shown to be one.
    fn checked_claude(
        &self,
        pid: u32,
        created_ms: u64,
    ) -> std::result::Result<(u32, String), String> {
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
        Ok((claude.win_session, user))
    }

    fn found(&self, procs: &[Proc]) -> Result<Vec<Found>> {
        let rows = self.store.claudes()?;
        let user = |p: &Proc| self.host.user_of(p.pid, p.created_ms);
        let held = |pid: u32| self.exec.holds_process(pid);
        let guard = Guard {
            own_pid: std::process::id(),
            held: &held,
            user: &user,
        };
        Ok(candidates(procs, &rows, &guard))
    }

    /// One pass, when due: find, end in mode 2 (the deepest first), forget the dead `claude.exe`
    /// that left nothing behind.
    pub fn sweep_pass(&mut self, now: u64) -> Result<()> {
        let mode = self.opts.sweep;
        let due = (self.sweep.last_pass_ms).is_none_or(|at| now >= at + PASS_EVERY_MS);
        if mode == 0 || !due {
            return Ok(());
        }
        self.sweep.last_pass_ms = Some(now);
        let Some(procs) = self.host.processes() else {
            self.lines.push("sweep: no process table".into());
            return Ok(());
        };
        let mut found = self.found(&procs)?;
        if mode >= 2 {
            found.sort_by_key(|f| std::cmp::Reverse(f.depth));
            let mut left = Vec::new();
            for f in found {
                let p = &f.proc;
                let (pid, image, sid) = (p.pid, &p.image, &f.session_id);
                match self.host.terminate(pid, p.created_ms) {
                    Ok(()) => {
                        self.lines.push(format!(
                            "sweep: killed pid={pid} image={image} session={sid}"
                        ));
                        self.sweep.killed += 1;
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
        let rows = self.store.claudes()?;
        let spent: Vec<String> = (rows.iter())
            .filter(|r| !alive(&procs, r) && !found.iter().any(|f| f.row == r.id()))
            .map(ClaudeRow::id)
            .collect();
        self.store.atomic(|s| {
            for id in &spent {
                s.remove_claude(id)?;
            }
            Ok(())
        })?;
        (self.sweep.candidates, self.sweep.truncated) = listed(&found, now);
        Ok(())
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
