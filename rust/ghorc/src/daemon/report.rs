//! Reports of the workers (protocol 4.10): what `report` stores, the `silent` ones the service
//! writes itself, the filter that decides when a lead is woken, and what `reports` and `status`
//! say. The line to the lead and the outcome of a wake are in `wake`.

use super::check::{Reply, capped, check_bytes, invalid, rfc3339, to_value};
use super::core::{Core, Executor};
use super::ladder;
use super::store::*;
use crate::proto::{clip, *};
use serde_json::Value;

/// `needs_input`, `stuck`, `blocked` and `silent` are collected this long, then wake.
const COLLECT_MS: u64 = 20_000;
/// `done` wakes when the reports of the project have been quiet this long, ...
const QUIET_MS: u64 = 15_000;
/// ... and at the latest this long after the first of them.
const LATEST_MS: u64 = 5 * 60_000;
/// The same report of the same session inside this is one report.
const REPEAT_MS: u64 = 15 * 60_000;
/// A worker that stopped and reports nothing for this long is `silent`.
const SILENT_MS: u64 = 10 * 60_000;
/// A wake without an outcome for longer than this is warned of.
const OPEN_WARN_MS: u64 = 30 * 60_000;
/// A report is forgotten after this, taken or not.
const KEPT_MS: u64 = 7 * 24 * 3600 * 1000;
/// And no more than this many are kept: the oldest go first.
const KEPT: usize = 1000;
/// The lead and its companion are no workers: they send no report and do not go `silent`.
const LEAD: &str = "lead-";
const NOT_WORKERS: [&str; 2] = [LEAD, "talk-"];
/// The `run_id` of a review the service starts begins with this (`react`).
const REVIEW_KEY: &str = "review:";

fn no_worker(title: &str) -> bool {
    NOT_WORKERS.iter().any(|p| title.starts_with(p))
}

/// The name of a worker: not `lead-*` or `talk-*`, and not the id of its pane or terminal, which
/// is what a tab without a name of its own has as its title: that is the owner's.
pub(super) fn worker_name<'a>(
    title: Option<&'a str>,
    pane: Option<&str>,
    terminal: Option<&str>,
) -> Option<&'a str> {
    title.filter(|&t| pane != Some(t) && terminal != Some(t) && !no_worker(t))
}

/// Whether a report waits for the next wake and does not make one.
pub(super) fn held(state: ReportState) -> bool {
    matches!(state, ReportState::Checkpoint | ReportState::Waiting)
}

/// When the lead is to be woken for reports of `(state, moment)`; `None`: they ride along with
/// the next wake.
pub(super) fn wake_at(reports: &[(ReportState, u64)]) -> Option<u64> {
    use ReportState::*;
    let first = |of: &dyn Fn(ReportState) -> bool| {
        (reports.iter())
            .filter(|(s, _)| of(*s))
            .map(|&(_, at)| at)
            .min()
    };
    let urgent = first(&|s| matches!(s, NeedsInput | Stuck | Blocked | Silent));
    let last = reports.iter().map(|&(_, at)| at).max()?;
    let done = first(&|s| s == Done).map(|at| (last + QUIET_MS).min(at + LATEST_MS));
    [urgent.map(|at| at + COLLECT_MS), done]
        .into_iter()
        .flatten()
        .min()
}

/// Stores a report and its event.
pub(super) fn add<S: Store>(s: &mut S, now: u64, info: ReportInfo) -> Result<()> {
    let id = format!("{:020}", s.next_order()?);
    let event = EventBody::ReportReceived {
        session_id: info.session_id.clone(),
        project: info.project.clone(),
        state: info.state,
    };
    s.put_report(&ReportRow {
        id,
        info,
        at_ms: now,
        taken_ms: None,
    })?;
    s.emit(now, event)?;
    Ok(())
}

/// The report of the service about an attempt that ended (protocol 4.10): a headless worker
/// may only read, so it cannot send one itself. Due for a finished attempt with `uses:
/// ["claude"]` or `submit.args.report`, unless it was cancelled or is one of the service's
/// own. It is written in the transaction of the outcome. The limit `run_reports` 0 turns it
/// off; it is read from what is saved, as this runs in the store.
pub(super) fn of_run<S: Store>(s: &mut S, now: u64, row: &RunRow) -> Result<()> {
    let rec = &row.rec;
    let asked = row.report || rec.uses.iter().any(|u| u == USES_CLAUDE);
    let own = [super::orders::KEY, REVIEW_KEY, super::flow_core::KEY];
    let off = || (s.saved_limits().ok()).is_some_and(|l| l.get("run_reports") == Some(&0));
    if !asked || own.iter().any(|k| rec.run_id.starts_with(k)) || off() {
        return Ok(());
    }
    let (word, state, code) = match &rec.outcome {
        Some(Outcome::Succeeded) => ("succeeded", ReportState::Done, Some(0)),
        Some(Outcome::Failed { exit_code }) => ("failed", ReportState::Blocked, Some(*exit_code)),
        Some(Outcome::TimedOut { .. }) => ("timed_out", ReportState::Blocked, None),
        Some(Outcome::Killed { .. }) => ("killed", ReportState::Blocked, None),
        Some(Outcome::StartFailed { .. }) => ("start_failed", ReportState::Blocked, None),
        Some(Outcome::Expired { .. }) => ("expired", ReportState::Blocked, None),
        Some(Outcome::Interrupted { .. }) => ("interrupted", ReportState::Blocked, None),
        Some(Outcome::Cancelled { .. }) | None => return Ok(()),
    };
    let name = rec.task.as_deref().filter(|t| !t.is_empty());
    let name = name.unwrap_or(&rec.run_id);
    let code = code.map(|c| format!(" exit={c}")).unwrap_or_default();
    let text = format!(
        "{name} {word}{code}: ghorc logs --project {} --run-id {}",
        rec.project, rec.run_id
    );
    let info = ReportInfo {
        session_id: format!("run:{}", rec.run_id),
        title: Some(name.to_string()),
        project: rec.project.clone(),
        state,
        text,
        at: rfc3339(now),
    };
    add(s, now, info)
}

/// The `silent` report that is due for `row`: a worker that stopped `SILENT_MS` ago and has said
/// nothing in that turn. `ladder_types`: the ladder types lines, and it tells the lead of a
/// worker it can reach, not this rule.
pub(super) fn silent_report(
    row: &SessionRow,
    sessions: &[SessionRow],
    now: u64,
    ladder_types: bool,
) -> Option<ReportInfo> {
    let SessionRow { info: i, .. } = row;
    let worker = worker_name(
        i.title.as_deref(),
        i.pane.as_deref(),
        row.terminal.as_deref(),
    )
    .is_some();
    // Another session holds the pane: this one is gone, its end was not reported.
    let taken = i.pane.is_some()
        && (sessions.iter()).any(|o| o.info.pane == i.pane && o.last_ms > row.last_ms);
    let quiet = row
        .stopped_ms
        .is_some_and(|at| now >= at.saturating_add(SILENT_MS));
    // The ladder has told the lead: a turn that only answered its line is not a new silence.
    let said = (row.reported_ms).is_some_and(|at| at >= row.prompt_ms.unwrap_or(0))
        || row.ladder.as_ref().is_some_and(|l| l.escalated);
    let project = i.project.as_ref()?;
    let laddered = ladder_types && row.ladder.is_some() && i.pane.is_some();
    if !worker || taken || !quiet || said || laddered || i.status != SessionStatus::Idle {
        return None;
    }
    Some(ReportInfo {
        session_id: i.session_id.clone(),
        title: i.title.clone(),
        project: project.clone(),
        state: ReportState::Silent,
        text: "stopped 10 min ago without a report".into(),
        at: rfc3339(now),
    })
}

impl<S: Store, E: Executor> Core<S, E> {
    /// The session of `--session`, or the one that holds the pane now. An hc session has no
    /// pane: its title is the id of its terminal.
    fn session_of(&self, pane: Option<&str>, session_id: Option<&str>) -> Reply<SessionRow> {
        let not_found = |m: String| ErrorBody::new(ErrorCode::NotFound, m);
        if let Some(id) = session_id {
            let row = self.store.session(id)?;
            return row.ok_or_else(|| not_found(format!("no session {}", clip(id))));
        }
        let pane = pane.filter(|p| !p.is_empty()).ok_or_else(|| {
            let m = "no pane (HERDR_PANE_ID, HC_TERMINAL_ID): pass --pane or --session ID";
            invalid(m, "pane")
        })?;
        self.holder(pane)?.ok_or_else(|| {
            not_found(format!(
                "no session in pane {}; pass --session ID",
                clip(pane)
            ))
        })
    }

    /// The session that holds the pane now. An hc session has no pane: it goes by the id of its
    /// terminal.
    pub(super) fn holder(&self, pane: &str) -> Result<Option<SessionRow>> {
        self.holder_by(pane, true)
    }

    /// As `holder`, by the pane or the terminal only, never a title: the caller of a claim
    /// (protocol 4.16).
    pub(super) fn pane_holder(&self, pane: &str) -> Result<Option<SessionRow>> {
        self.holder_by(pane, false)
    }

    fn holder_by(&self, pane: &str, titles: bool) -> Result<Option<SessionRow>> {
        let mut rows = self.store.sessions()?;
        rows.retain(|r| r.info.status != SessionStatus::Ended);
        let holds = |r: &&SessionRow| r.info.pane.as_deref() == Some(pane);
        let terminal = |r: &&SessionRow| r.terminal.as_deref() == Some(pane);
        let titled = |r: &&SessionRow| r.info.title.as_deref() == Some(pane);
        let newest = |r: &&SessionRow| r.last_ms;
        let found = (rows.iter().filter(holds).max_by_key(newest))
            .or_else(|| rows.iter().filter(terminal).max_by_key(newest))
            .or_else(|| titles.then(|| rows.iter().filter(titled).max_by_key(newest))?);
        Ok(found.cloned())
    }

    /// `reports --take` and `wake done` are the lead's: refused from the pane of another
    /// session. No pane (the console of the owner) or no session in it: allowed.
    pub(super) fn lead_only(&self, pane: Option<&str>) -> Reply<()> {
        let Some(pane) = pane.filter(|p| !p.is_empty()) else {
            return Ok(());
        };
        let other =
            |r: &SessionRow| !(r.info.title.as_deref()).is_some_and(|t| t.starts_with(LEAD));
        if self.holder(pane)?.as_ref().is_some_and(other) {
            let m =
                "only the lead takes reports, closes a wake and clears: this session is not lead-*";
            return Err(invalid(m, "pane"));
        }
        Ok(())
    }

    /// The project a request is about; `None`: it names nothing.
    pub(super) fn scope(
        &self,
        project: Option<&str>,
        pane: Option<&str>,
        session_id: Option<&str>,
    ) -> Reply<Option<String>> {
        if let Some(p) = project {
            check_bytes("project", p, defaults::PROJECT_MAX_BYTES)?;
            return Ok(Some(p.to_string()));
        }
        if pane.is_none() && session_id.is_none() {
            return Ok(None);
        }
        let row = self.session_of(pane, session_id)?;
        match row.info.project {
            Some(p) => Ok(Some(p)),
            None => Err(invalid("the session has no project", "session_id")),
        }
    }

    pub(super) fn report(&mut self, now: u64, a: ReportArgs) -> Reply<Value> {
        if a.state == ReportState::Silent {
            return Err(invalid("silent is set by the service", "state"));
        }
        if a.text.trim().is_empty() {
            return Err(invalid("text is empty", "text"));
        }
        check_bytes("text", &a.text, defaults::REPORT_TEXT_MAX_BYTES)?;
        let mut row = self.session_of(a.pane.as_deref(), a.session_id.as_deref())?;
        // A subagent of the lead runs in the lead's session: its report would wake the lead.
        if row.info.title.as_deref().is_some_and(no_worker) {
            let m = "a lead-* or talk-* session sends no report: reports are the workers'";
            return Err(invalid(m, "session_id"));
        }
        let Some(project) = row.info.project.clone() else {
            return Err(invalid("the session has no project", "session_id"));
        };
        let repeated = self.store.reports()?.iter().any(|r| {
            r.info.session_id == row.info.session_id
                && r.info.state == a.state
                && r.info.text == a.text
                && now < r.at_ms.saturating_add(REPEAT_MS)
        });
        row.reported_ms = Some(now);
        row.done_ms = (a.state == ReportState::Done).then_some(now);
        let ladder = (self.opts.ladder > 0)
            .then(|| ladder::after_report(&row, a.state))
            .flatten();
        let reset = ladder::reset_of(row.ladder.as_ref(), ladder.as_ref());
        row.ladder = ladder;
        let session_id = row.info.session_id.clone();
        let reset = reset.map(|n| ladder::event(&session_id, &project, n, LadderAction::Reset));
        let info = ReportInfo {
            session_id: row.info.session_id.clone(),
            title: row.info.title.clone(),
            project,
            state: a.state,
            text: a.text,
            at: rfc3339(now),
        };
        self.store.atomic(|s| {
            s.put_session(&row)?;
            if let Some(body) = reset {
                s.emit(now, body)?;
            }
            if repeated {
                return Ok(());
            }
            add(s, now, info)
        })?;
        to_value(&ReportResult { repeated })
    }

    /// The reports not taken, oldest first; with `take` they are taken and a wake is open.
    pub(super) fn reports_cmd(&mut self, now: u64, a: ReportsArgs) -> Reply<Value> {
        if a.take {
            self.lead_only(a.pane.as_deref())?;
        }
        let project = self.scope(
            a.project.as_deref(),
            a.pane.as_deref(),
            a.session_id.as_deref(),
        )?;
        if a.take && project.is_none() {
            let m = "name the project: --project P, --pane or --session";
            return Err(invalid(m, "project"));
        }
        let mut rows = self.store.reports()?;
        rows.retain(|r| {
            r.taken_ms.is_none() && project.as_ref().is_none_or(|p| *p == r.info.project)
        });
        let (rows, cut) = capped(rows, defaults::REPORTS_MAX);
        if let (true, Some(project)) = (a.take && !rows.is_empty(), &project) {
            let mut wake = self.wake_row(project)?;
            wake.open_ms = wake.open_ms.or(Some(now));
            self.store.atomic(|s| {
                for row in &rows {
                    let taken = ReportRow {
                        taken_ms: Some(now),
                        ..row.clone()
                    };
                    s.put_report(&taken)?;
                }
                s.put_wake(&wake)
            })?;
        }
        to_value(&ReportsResult {
            reports: rows.into_iter().map(|r| r.info).collect(),
            truncated: cut.then_some(true),
        })
    }

    pub(super) fn wake_row(&self, project: &str) -> Result<WakeRow> {
        Ok(self.store.wake(project)?.unwrap_or_else(|| WakeRow {
            project: project.to_string(),
            ..WakeRow::default()
        }))
    }

    /// Forgets the reports that are of no use any more. A taken one stays for the repeat.
    pub(super) fn prune_reports(&mut self, now: u64) -> Result<()> {
        let rows = self.store.reports()?;
        let over = rows.len().saturating_sub(KEPT);
        let old: Vec<String> = (rows.into_iter().enumerate())
            .filter(|(i, r)| {
                let age = now.saturating_sub(r.at_ms);
                *i < over || age >= KEPT_MS || (r.taken_ms.is_some() && age >= REPEAT_MS)
            })
            .map(|(_, r)| r.id)
            .collect();
        if old.is_empty() {
            return Ok(());
        }
        self.store.atomic(|s| {
            for id in &old {
                s.remove_report(id)?;
            }
            Ok(())
        })
    }

    pub(super) fn reports_status(&self, now: u64) -> Result<Option<ReportsStatus>> {
        let mut rows = self.store.reports()?;
        rows.retain(|r| r.taken_ms.is_none());
        let held_count = rows.iter().filter(|r| held(r.info.state)).count();
        let wakes = self.store.wakes()?;
        let next = (rows.iter())
            .map(|r| &r.info.project)
            .filter_map(|p| {
                // What no lead has been told of yet.
                let wake = wakes.iter().find(|w| w.project == *p);
                let told = wake.and_then(|w| w.told.values().max());
                let fresh: Vec<(ReportState, u64)> = (rows.iter())
                    .filter(|r| r.info.project == *p && told.is_none_or(|t| r.id > *t))
                    .map(|r| (r.info.state, r.at_ms))
                    .collect();
                wake_at(&fresh)
            })
            .min();
        let open = (wakes.iter())
            .filter_map(|w| Some((w.open_ms?, &w.project)))
            .min()
            .map(|(at, project)| {
                let minutes = now.saturating_sub(at) / 60_000;
                OpenWake {
                    project: project.clone(),
                    since: rfc3339(at),
                    warning: (now.saturating_sub(at) > OPEN_WARN_MS)
                        .then(|| format!("no `ghorc wake done` for {minutes} min")),
                }
            });
        if rows.is_empty() && open.is_none() {
            return Ok(None);
        }
        Ok(Some(ReportsStatus {
            pending: (rows.len() - held_count) as u32,
            held: held_count as u32,
            next_wake_at: next.map(rfc3339),
            open_wake: open,
        }))
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::daemon::core::{CoreOptions, NoHost};
    use crate::daemon::nudge::tests::{Idle, row};
    use crate::daemon::store_memory::MemoryStore;

    pub(crate) const T0: u64 = 1_800_000_000_000;
    pub(crate) const MIN: u64 = 60_000;

    pub(crate) fn session(id: &str, title: &str, pane: Option<&str>) -> SessionRow {
        let mut r = row(id, SessionStatus::Idle, 0);
        r.info.title = Some(title.into());
        r.info.project = Some("vids".into());
        r.info.pane = pane.map(str::to_string);
        r.last_ms = T0;
        r.prompt_ms = None;
        r
    }

    pub(crate) fn core<S: Store>(store: S, sessions: &[SessionRow]) -> Core<S, Idle> {
        let opts = CoreOptions::default();
        let mut core = Core::new(store, Idle, Box::new(NoHost), opts, T0).unwrap();
        for s in sessions {
            core.store.atomic(|t| t.put_session(s)).unwrap();
        }
        core
    }

    fn memory(sessions: &[SessionRow]) -> Core<MemoryStore, Idle> {
        core(MemoryStore::new("e", 64), sessions)
    }

    pub(crate) fn report<S: Store, E: Executor>(
        c: &mut Core<S, E>,
        now: u64,
        id: &str,
        state: ReportState,
        text: &str,
    ) -> Reply<Value> {
        let a = ReportArgs {
            state,
            text: text.into(),
            pane: None,
            session_id: Some(id.into()),
        };
        c.report(now, a)
    }

    pub(crate) fn take<S: Store>(c: &mut Core<S, Idle>, now: u64) -> ReportsResult {
        let a = ReportsArgs {
            take: true,
            project: Some("vids".into()),
            pane: None,
            session_id: None,
        };
        serde_json::from_value(c.reports_cmd(now, a).unwrap()).unwrap()
    }

    fn stored(c: &Core<MemoryStore, Idle>) -> Vec<(String, ReportState)> {
        (c.store.reports().unwrap().into_iter())
            .map(|r| (r.info.session_id, r.info.state))
            .collect()
    }

    #[test]
    fn the_filter_by_state_and_time() {
        use ReportState::*;
        const S: u64 = 1_000;
        type Case = (&'static [(ReportState, u64)], Option<u64>);
        let table: [Case; 12] = [
            (&[], None),
            (&[(NeedsInput, 0)], Some(20 * S)),
            (&[(Stuck, 0)], Some(20 * S)),
            (&[(Blocked, 0)], Some(20 * S)),
            (&[(Silent, 0)], Some(20 * S)),
            // Collected from the first: a later one does not move it.
            (&[(Blocked, 0), (Stuck, 15 * S)], Some(20 * S)),
            (&[(Done, 0)], Some(15 * S)),
            // Any report of the project breaks the quiet.
            (&[(Done, 0), (Checkpoint, 10 * S)], Some(25 * S)),
            (&[(Done, 0), (Done, 290 * S)], Some(300 * S)),
            (&[(Done, 0), (Blocked, S)], Some(16 * S)),
            (&[(Checkpoint, 0)], None),
            (&[(Waiting, 0), (Checkpoint, S)], None),
        ];
        for (reports, want) in table {
            assert_eq!(wake_at(reports), want, "{reports:?}");
        }
    }

    #[test]
    fn a_repeat_inside_fifteen_minutes_is_one_report() {
        let mut c = memory(&[session("s1", "a1", Some("p1")), session("s2", "a2", None)]);
        let mut send = |now, id: &str, state, text: &str| {
            let said = report(&mut c, now, id, state, text).unwrap();
            said["repeated"].as_bool().unwrap()
        };
        assert!(!send(T0, "s1", ReportState::Done, "a.md"));
        assert!(send(T0 + 14 * MIN, "s1", ReportState::Done, "a.md"));
        // Another text, another state, another session: not the same report.
        assert!(!send(T0 + MIN, "s1", ReportState::Done, "b.md"));
        assert!(!send(T0 + MIN, "s1", ReportState::Blocked, "a.md"));
        assert!(!send(T0 + MIN, "s2", ReportState::Done, "a.md"));
        // Counted from the stored one, not from the last repeat.
        assert!(!send(T0 + 15 * MIN, "s1", ReportState::Done, "a.md"));
        assert_eq!(c.store.reports().unwrap().len(), 5);
    }

    #[test]
    fn the_session_is_the_one_in_the_pane_and_a_report_is_checked() {
        let mut hc = session("s3", "term-7", None);
        hc.last_ms = T0 - 1;
        let mut old = session("s0", "a0", Some("p1"));
        old.last_ms = T0 - 1;
        let mut nowhere = session("s4", "a4", Some("p4"));
        nowhere.info.project = None;
        let mut c = memory(&[old, session("s1", "a1", Some("p1")), hc, nowhere]);
        let mut at = |pane: Option<&str>, state, text: String| {
            let a = ReportArgs {
                state,
                text,
                pane: pane.map(str::to_string),
                session_id: None,
            };
            c.report(T0, a).map_err(|e| (e.code, e.message))
        };
        assert!(at(Some("p1"), ReportState::Done, "x".into()).is_ok());
        assert!(at(Some("term-7"), ReportState::Done, "y".into()).is_ok());
        let (code, why) = at(Some("p9"), ReportState::Done, "x".into()).unwrap_err();
        assert_eq!(code, ErrorCode::NotFound);
        assert!(why.contains("no session in pane p9"), "{why}");
        for (pane, state, text) in [
            (None, ReportState::Done, "x".to_string()),
            (Some("p4"), ReportState::Done, "x".into()),
            (Some("p1"), ReportState::Silent, "x".into()),
            (Some("p1"), ReportState::Done, " ".into()),
            (Some("p1"), ReportState::Done, "x".repeat(1001)),
        ] {
            let (code, _) = at(pane, state, text).unwrap_err();
            assert_eq!(code, ErrorCode::InvalidRequest, "{pane:?} {state:?}");
        }
        assert!(at(Some("p1"), ReportState::Done, "x".repeat(1000)).is_ok());
        let ids: Vec<String> = stored(&c).into_iter().map(|r| r.0).collect();
        assert_eq!(ids, ["s1", "s3", "s1"]);
    }

    fn hook(c: &mut Core<MemoryStore, Idle>, now: u64, id: &str, title: &str, event: &str) {
        let pane = format!("p-{id}");
        hook_in(c, now, id, title, (Some(&pane), None), event);
    }

    /// As `hook`, in the herdr pane and the hc terminal named.
    fn hook_in(
        c: &mut Core<MemoryStore, Idle>,
        now: u64,
        id: &str,
        title: &str,
        (pane, terminal): (Option<&str>, Option<&str>),
        event: &str,
    ) {
        let a = SessionArgs {
            session_id: id.into(),
            cwd: "C:/w".into(),
            project: Some("vids".into()),
            title: Some(title.into()),
            pane: pane.map(str::to_string),
            terminal: terminal.map(str::to_string),
            status: match event {
                "UserPromptSubmit" => SessionStatus::Working,
                _ => SessionStatus::Idle,
            },
            hook_event: Some(event.into()),
            message: None,
            claude_pid: None,
            claude_created_at: None,
        };
        c.session(now, a).unwrap();
    }

    #[test]
    fn a_worker_is_silent_ten_minutes_after_its_stop() {
        let mut c = memory(&[]);
        for (id, title) in [
            ("s1", "a1"),
            ("s2", "lead-x"),
            ("s3", "talk-x"),
            ("s4", "a4"),
        ] {
            hook(&mut c, T0, id, title, "UserPromptSubmit");
        }
        report(&mut c, T0 + 1, "s4", ReportState::Done, "a4.md").unwrap();
        for (id, title) in [
            ("s1", "a1"),
            ("s2", "lead-x"),
            ("s3", "talk-x"),
            ("s4", "a4"),
        ] {
            hook(&mut c, T0 + MIN, id, title, "Stop");
        }
        // The idle notification that follows a stop does not start the wait again.
        hook(&mut c, T0 + 2 * MIN, "s1", "a1", "Notification");
        let silent = |c: &Core<MemoryStore, Idle>| {
            let all = stored(c).into_iter();
            all.filter(|r| r.1 == ReportState::Silent)
                .map(|r| r.0)
                .collect::<Vec<_>>()
        };
        c.observe(T0 + 11 * MIN - 1, false).unwrap();
        assert!(silent(&c).is_empty());
        c.observe(T0 + 11 * MIN, false).unwrap();
        c.observe(T0 + 12 * MIN, false).unwrap();
        assert_eq!(silent(&c), ["s1"]);
        // A turn after that, and another stop with nothing said: silent once more.
        hook(&mut c, T0 + 20 * MIN, "s1", "a1", "UserPromptSubmit");
        c.observe(T0 + 40 * MIN, false).unwrap();
        assert_eq!(silent(&c).len(), 1, "a working session is not silent");
        hook(&mut c, T0 + 41 * MIN, "s1", "a1", "Stop");
        c.observe(T0 + 51 * MIN, false).unwrap();
        assert_eq!(silent(&c), ["s1", "s1"]);
    }

    #[test]
    fn a_tab_without_a_name_is_never_silent() {
        let mut c = memory(&[]);
        // The title of a tab without a name is its herdr pane, else its hc terminal.
        let tabs = [
            ("s1", "w1:p1", Some("w1:p1"), None),
            ("s2", "t2", None, Some("t2")),
            ("s3", "w1:p3", Some("w1:p3"), Some("t3")),
            ("s4", "a4", None, Some("t4")),
        ];
        for (id, title, pane, terminal) in tabs {
            hook_in(&mut c, T0, id, title, (pane, terminal), "UserPromptSubmit");
            hook_in(&mut c, T0 + MIN, id, title, (pane, terminal), "Stop");
        }
        c.observe(T0 + 11 * MIN, false).unwrap();
        // Only the one with a name of its own.
        assert_eq!(stored(&c), [("s4".to_string(), ReportState::Silent)]);
    }

    #[test]
    fn a_lead_and_a_companion_send_no_report() {
        let mut c = memory(&[
            session("s1", "lead-x", Some("p1")),
            session("s2", "talk-x", Some("p2")),
        ]);
        for id in ["s1", "s2"] {
            let e = report(&mut c, T0, id, ReportState::Done, "a.md").unwrap_err();
            assert_eq!(e.code, ErrorCode::InvalidRequest, "{id}");
            assert!(e.message.contains("sends no report"), "{}", e.message);
        }
        assert!(c.store.reports().unwrap().is_empty());
    }

    #[test]
    fn only_the_lead_takes_the_reports_and_closes_a_wake() {
        let mut hc = session("s3", "a3", None);
        hc.terminal = Some("t3".into());
        let mut c = memory(&[
            session("s1", "lead-x", Some("p1")),
            session("s2", "a2", Some("p2")),
            hc,
        ]);
        report(&mut c, T0, "s2", ReportState::Blocked, "no key").unwrap();
        let reports = |c: &mut Core<MemoryStore, Idle>, take, pane: Option<&str>| {
            let a = ReportsArgs {
                take,
                project: Some("vids".into()),
                pane: pane.map(str::to_string),
                session_id: None,
            };
            c.reports_cmd(T0, a).map_err(|e| e.code)
        };
        let done = |c: &mut Core<MemoryStore, Idle>, pane: Option<&str>| {
            let a = WakeDoneArgs {
                outcome: WakeOutcome::Act,
                reason: "read".into(),
                project: Some("vids".into()),
                pane: pane.map(str::to_string),
                session_id: None,
            };
            c.wake_done(T0, a).map_err(|e| e.code)
        };
        // A worker in a tab, of herdr or of hc: it may read, not take and not close.
        for pane in ["p2", "t3"] {
            let refused = Some(ErrorCode::InvalidRequest);
            assert!(reports(&mut c, false, Some(pane)).is_ok(), "{pane}");
            assert_eq!(reports(&mut c, true, Some(pane)).err(), refused, "{pane}");
            assert_eq!(done(&mut c, Some(pane)).err(), refused, "{pane}");
        }
        assert_eq!(c.reports_status(T0).unwrap().unwrap().pending, 1);
        // The lead, the console of the owner, and a tab no session has reported from.
        for pane in [Some("p1"), None, Some("p9")] {
            report(&mut c, T0, "s2", ReportState::Done, &format!("{pane:?}")).unwrap();
            assert!(reports(&mut c, true, pane).is_ok(), "{pane:?}");
            assert!(done(&mut c, pane).is_ok(), "{pane:?}");
        }
    }

    #[test]
    fn take_opens_a_wake_and_status_says_what_waits() {
        let mut c = memory(&[session("s1", "a1", Some("p1"))]);
        assert_eq!(c.reports_status(T0).unwrap(), None);
        report(&mut c, T0, "s1", ReportState::Checkpoint, "half").unwrap();
        report(&mut c, T0 + 1_000, "s1", ReportState::Blocked, "no key").unwrap();
        let said = c.reports_status(T0 + 2_000).unwrap().unwrap();
        assert_eq!((said.pending, said.held), (1, 1));
        assert_eq!(said.next_wake_at, Some(rfc3339(T0 + 21_000)));
        assert_eq!(said.open_wake, None);
        let got = take(&mut c, T0 + MIN);
        let texts: Vec<&str> = got.reports.iter().map(|r| r.text.as_str()).collect();
        assert_eq!(texts, ["half", "no key"]);
        assert!(take(&mut c, T0 + 2 * MIN).reports.is_empty());
        let said = c.reports_status(T0 + 30 * MIN).unwrap().unwrap();
        assert_eq!((said.pending, said.held, said.next_wake_at), (0, 0, None));
        let open = said.open_wake.unwrap();
        assert_eq!(
            (open.project.as_str(), open.since),
            ("vids", rfc3339(T0 + MIN))
        );
        assert_eq!(open.warning, None);
        let late = c.reports_status(T0 + 32 * MIN).unwrap().unwrap();
        let warning = late.open_wake.unwrap().warning.unwrap();
        assert!(warning.contains("31 min"), "{warning}");
        // `take` must name the project.
        let none = ReportsArgs {
            take: true,
            project: None,
            pane: None,
            session_id: None,
        };
        assert_eq!(
            c.reports_cmd(T0, none).unwrap_err().code,
            ErrorCode::InvalidRequest
        );
        // Taken ones are kept for the repeat, then forgotten.
        c.prune_reports(T0 + 14 * MIN).unwrap();
        assert_eq!(c.store.reports().unwrap().len(), 2);
        c.prune_reports(T0 + 16 * MIN).unwrap();
        assert!(c.store.reports().unwrap().is_empty());
    }
}
