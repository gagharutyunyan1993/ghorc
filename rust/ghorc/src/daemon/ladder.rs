//! The ladder of a silent worker (protocol 4.15). A worker whose turn ended with no report gets a
//! line in its pane 90 s after the `Stop`, then after 3, 6, 12, 24, 48, 60 and 60 minutes. Mode 2
//! types; mode 1 counts the same steps and only says what it would type. `decide` is pure. The
//! count starts over on progress: a report, a turn of 10 minutes, or a prompt that is not the
//! line itself coming back.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Mutex;

use super::check::rfc3339;
use super::core::{Core, Executor};
use super::herdr::{self, Trouble};
use super::notice::live_pane;
use super::nudge::{Herdr, input_line, look, type_line};
use super::report::{self, worker_name};
use super::store::{LadderRow, Result, SessionRow, Store};
use crate::proto::*;

const FIRST_MS: u64 = 90_000;
const BASE_MS: u64 = 3 * 60_000;
const MAX_MS: u64 = 60 * 60_000;
/// The lead is told when the step after this one is due.
const ESCALATE_STEP: u32 = 3;
/// And when a line has not gone for this long: the ladder cannot help then.
const OVERDUE_MS: u64 = 10 * 60_000;
/// A prompt this soon after a line is the line itself being submitted.
const ECHO_MS: u64 = 60_000;
/// A turn this long is work.
const LONG_TURN_MS: u64 = 10 * 60_000;
/// The third line of the file; `{n}` is the step.
const LINES: &str = include_str!("nudge.ru.txt");

pub(super) fn line_of(step: u32) -> String {
    let line = LINES.lines().nth(2).unwrap_or_default();
    line.replace("{n}", &step.to_string())
}

/// From step `n` (from 1) to the next one.
fn gap(n: u32) -> u64 {
    (BASE_MS << n.saturating_sub(1).min(5)).min(MAX_MS)
}

/// What the pass knows that the session does not.
#[derive(Debug, Clone, Copy)]
pub(super) struct When {
    pub now: u64,
    /// The start of the service: no line goes in the 90 s after it.
    pub started_ms: u64,
    pub frozen: bool,
    /// 0 off, 1 events only, 2 lines.
    pub mode: u64,
    pub max: u32,
}

/// What is to be done for one session now.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(super) struct Action {
    /// The number of the step that is due.
    pub step: Option<u32>,
    /// The `silent` report to the lead.
    pub escalate: bool,
    /// `ladder_max` was lowered to the steps taken or below.
    pub exhausted: bool,
    /// The ladder is dropped for progress after this many steps.
    pub reset: Option<u32>,
}

/// The ladder of `row` after this look, and what is due. A step is not counted here: `stepped`
/// does that once the line has gone.
pub(super) fn decide(row: &SessionRow, at: When) -> (Option<LadderRow>, Action) {
    let mut act = Action::default();
    let Some(mut l) = row.ladder.clone().filter(|_| at.mode > 0) else {
        return (None, act);
    };
    if l.closed {
        return (Some(l), act);
    }
    let status = row.info.status;
    let long = row
        .prompt_ms
        .is_some_and(|p| at.now >= p.saturating_add(LONG_TURN_MS));
    if status == SessionStatus::Working && long {
        act.reset = (l.step > 0).then_some(l.step);
        return (None, act);
    }
    if at.frozen {
        l.frozen = true;
        return (Some(l), act);
    }
    if std::mem::take(&mut l.frozen) {
        l.due_ms = l.due_ms.max(at.now.saturating_add(FIRST_MS));
    }
    // Steps that typed nothing do not count once lines go, unless a line has gone before them.
    // What the lead has been told and a spent ladder stay.
    if at.mode == 2 && l.would && l.lines == 0 {
        l = LadderRow {
            since_ms: l.since_ms,
            due_ms: at.now.saturating_add(FIRST_MS),
            escalated: l.escalated,
            exhausted: l.exhausted,
            prompt_ms: l.prompt_ms,
            ..LadderRow::default()
        };
    }
    let quiet = matches!(status, SessionStatus::Idle | SessionStatus::Error) && !row.lost;
    // After a restart an overdue step is one line, not at once and not a pile of them.
    let due = l.due_ms.max(at.started_ms.saturating_add(FIRST_MS));
    if !quiet || at.now < due {
        return (Some(l), act);
    }
    let late = at.now >= due.saturating_add(OVERDUE_MS);
    if at.mode == 2 && !l.escalated && (l.step >= ESCALATE_STEP.min(at.max) || late) {
        (l.escalated, act.escalate) = (true, true);
    }
    if !l.exhausted {
        if l.step >= at.max {
            (l.exhausted, act.exhausted) = (true, true);
        } else {
            act.step = Some(l.step + 1);
        }
    }
    (Some(l), act)
}

/// `l` with one more step taken at `now`. `would`: nothing was typed.
pub(super) fn stepped(l: &LadderRow, now: u64, max: u32, would: bool) -> LadderRow {
    let step = l.step.saturating_add(1);
    LadderRow {
        step,
        lines: l.lines.saturating_add(u32::from(!would)),
        last_ms: Some(now),
        due_ms: now.saturating_add(gap(step)),
        exhausted: step >= max,
        would,
        ..l.clone()
    }
}

/// What a report of the hooks tells about the turn.
#[derive(Debug, Clone, Copy)]
pub(super) struct Turn {
    /// When it started.
    pub prompt_ms: Option<u64>,
    /// This report is its `Stop` or `StopFailure`.
    pub ended: bool,
    /// The ladder is not off.
    pub on: bool,
}

/// The ladder of a session after its report `a`.
pub(super) fn after_session(
    a: &SessionArgs,
    known: Option<&SessionRow>,
    turn: Turn,
    now: u64,
) -> Option<LadderRow> {
    if !turn.on {
        return None;
    }
    let mut ladder = known.and_then(|k| k.ladder.clone());
    if a.hook_event.as_deref() == Some("UserPromptSubmit") {
        // A line comes back as a prompt; anything else is someone who wrote.
        let echo = |at: u64| now < at.saturating_add(ECHO_MS);
        ladder = ladder.filter(|l| !l.closed && l.tried_ms.is_some_and(echo));
    }
    if !turn.ended {
        return ladder;
    }
    let Some(started) = turn.prompt_ms else {
        return ladder;
    };
    // The worker has had its say in this turn.
    if (ladder.as_ref()).is_some_and(|l| l.closed && l.prompt_ms == turn.prompt_ms) {
        return ladder;
    }
    let title = (a.title.as_deref()).or_else(|| known?.info.title.as_deref());
    worker_name(title, a.pane.as_deref(), a.terminal.as_deref())?;
    a.project.as_ref()?;
    let long = now >= started.saturating_add(LONG_TURN_MS);
    let first = now.saturating_add(FIRST_MS);
    Some(match ladder.filter(|l| !l.closed && !long) {
        // A turn that answered a line and ended with nothing said is no progress.
        Some(l) => LadderRow {
            due_ms: l.due_ms.max(first),
            prompt_ms: turn.prompt_ms,
            ..l
        },
        None => LadderRow {
            since_ms: now,
            due_ms: first,
            prompt_ms: turn.prompt_ms,
            ..LadderRow::default()
        },
    })
}

/// The ladder after a `report` of the session. Any state but `checkpoint` closes the turn; a
/// checkpoint after a line is progress too.
pub(super) fn after_report(row: &SessionRow, state: ReportState) -> Option<LadderRow> {
    if state == ReportState::Checkpoint {
        return row.ladder.clone().filter(|l| l.step == 0);
    }
    Some(LadderRow {
        closed: true,
        prompt_ms: row.prompt_ms,
        ..LadderRow::default()
    })
}

/// The steps that progress has just thrown away, if any: the `reset` event.
pub(super) fn reset_of(was: Option<&LadderRow>, is: Option<&LadderRow>) -> Option<u32> {
    let steps = was.map(|l| l.step).filter(|&n| n > 0)?;
    is.is_none_or(|l| l.step == 0).then_some(steps)
}

pub(super) fn event(session_id: &str, project: &str, step: u32, action: LadderAction) -> EventBody {
    EventBody::LadderStep {
        session_id: session_id.to_string(),
        project: project.to_string(),
        step,
        action,
    }
}

/// What `status` shows of it.
pub(super) fn view(l: &LadderRow) -> Option<LadderInfo> {
    let state = match l {
        l if l.closed => return None,
        l if l.exhausted => LadderState::Exhausted,
        l if l.frozen => LadderState::Frozen,
        l if l.escalated => LadderState::Escalated,
        _ => LadderState::Waiting,
    };
    Some(LadderInfo {
        step: l.step,
        next_at: (!l.exhausted).then(|| rfc3339(l.due_ms)),
        state,
    })
}

/// A line to type.
struct Due {
    session_id: String,
    project: String,
    pane: String,
    step: u32,
}

impl<S: Store, E: Executor> Core<S, E> {
    /// The mode the ladder acts in: with `screen_act` off or herdr not verified no line goes.
    pub(super) fn ladder_mode(&self) -> u64 {
        match self.opts.ladder {
            2 if !self.may_press() => 1,
            mode => mode,
        }
    }

    /// Decides over every ladder, writes what needs no key and returns the lines to type.
    fn ladder_round(
        &mut self,
        now: u64,
        taken: &BTreeSet<String>,
        log: &mut Vec<String>,
    ) -> Result<Vec<Due>> {
        let sessions = self.store.sessions()?;
        let holds = self.store.holds()?;
        let mode = self.ladder_mode();
        let max = self.opts.ladder_max as u32;
        let frozen = holds.frozen(now);
        self.ladder_typed.retain(|pane, id| {
            sessions.iter().any(|s| {
                s.info.session_id == *id
                    && s.ladder.is_some()
                    && live_pane(s, &sessions) == Some(pane.as_str())
            })
        });
        let mut due = Vec::new();
        let mut changed = Vec::new();
        for s in sessions.iter().filter(|s| s.ladder.is_some()) {
            let (Some(project), Some(pane)) = (s.info.project.as_deref(), live_pane(s, &sessions))
            else {
                continue;
            };
            let quarantined = (s.info.title.as_deref())
                .is_some_and(|t| holds.storm.quarantined(t, now).is_some());
            let at = When {
                now,
                started_ms: self.started_ms,
                frozen: frozen || quarantined,
                mode,
                max,
            };
            let (mut next, act) = decide(s, at);
            let id = s.info.session_id.as_str();
            let steps = s.ladder.as_ref().map_or(0, |l| l.step);
            let mut events = Vec::new();
            let mut say = |step, action| events.push(event(id, project, step, action));
            if let Some(n) = act.reset {
                say(n, LadderAction::Reset);
            }
            if act.escalate {
                say(steps, LadderAction::Escalate);
            }
            if act.exhausted {
                say(steps, LadderAction::Exhausted);
            }
            match act.step {
                Some(n) if mode == 1 => {
                    next = next.map(|l| stepped(&l, now, max, true));
                    say(n, LadderAction::Would);
                    if n >= max {
                        say(n, LadderAction::Exhausted);
                    }
                    log.push(format!(
                        "ladder {id} pane {pane}: would type the line, step {n}"
                    ));
                }
                // The pane lock of the nudges, the alert lines and `expect`.
                Some(n)
                    if !taken.contains(pane)
                        && !self.line_waits(pane)
                        && !self.notice_line_typed(pane)
                        && !self.expected(pane) =>
                {
                    due.push(Due {
                        session_id: id.to_string(),
                        project: project.to_string(),
                        pane: pane.to_string(),
                        step: n,
                    });
                }
                _ => {}
            }
            let silent = act.escalate.then(|| ReportInfo {
                session_id: id.to_string(),
                title: s.info.title.clone(),
                project: project.to_string(),
                state: ReportState::Silent,
                text: format!("no report after {steps} ladder lines"),
                at: rfc3339(now),
            });
            if next != s.ladder || silent.is_some() || !events.is_empty() {
                let mut row = s.clone();
                row.ladder = next;
                if silent.is_some() {
                    row.reported_ms = Some(now);
                }
                changed.push((row, events, silent));
            }
        }
        if !changed.is_empty() {
            self.store.atomic(|t| {
                for (row, events, silent) in changed {
                    t.put_session(&row)?;
                    for body in events {
                        t.emit(now, body)?;
                    }
                    if let Some(info) = silent {
                        report::add(t, now, info)?;
                    }
                }
                Ok(())
            })?;
        }
        Ok(due)
    }

    /// The last look before a key: the step is still due. The try is written first, so that
    /// the prompt the line makes is known as its echo.
    fn ladder_going(&mut self, now: u64, d: &Due) -> Result<bool> {
        if self.ladder_mode() != 2 || self.store.holds()?.frozen(now) {
            return Ok(false);
        }
        let Some(mut row) = self.store.session(&d.session_id)? else {
            return Ok(false);
        };
        let waits = |l: &&mut LadderRow| !l.closed && l.step + 1 == d.step;
        let Some(l) = row.ladder.as_mut().filter(waits) else {
            return Ok(false);
        };
        l.tried_ms = Some(now);
        self.store.atomic(|s| s.put_session(&row))?;
        Ok(true)
    }

    /// The line has gone: the step counts.
    fn ladder_sent(&mut self, now: u64, d: &Due) -> Result<()> {
        let max = self.opts.ladder_max as u32;
        let Some(mut row) = self.store.session(&d.session_id)? else {
            return Ok(());
        };
        // A report that came meanwhile has dropped the ladder or closed it.
        let waits = |l: &&LadderRow| !l.closed && l.step + 1 == d.step;
        let Some(l) = row.ladder.as_ref().filter(waits) else {
            return Ok(());
        };
        let next = stepped(l, now, max, false);
        let exhausted = next.exhausted;
        row.ladder = Some(next);
        self.store.atomic(|s| {
            s.put_session(&row)?;
            let say = |action| event(&d.session_id, &d.project, d.step, action);
            s.emit(now, say(LadderAction::Nudge))?;
            if exhausted {
                s.emit(now, say(LadderAction::Exhausted))?;
            }
            Ok(())
        })
    }
}

/// One try of a line: only into the pane that shows this session idle, with an empty input or
/// with the line itself left there when Enter failed. `false`: the step is not due any more.
fn deliver(
    herdr: &dyn Herdr,
    d: &Due,
    going: &mut dyn FnMut() -> bool,
    typed: &mut dyn FnMut(),
) -> std::result::Result<bool, String> {
    let pane = d.pane.as_str();
    let seen = look(herdr, pane)?;
    if seen.session.as_deref() != Some(d.session_id.as_str()) {
        return Err("the pane does not show the session".to_string());
    }
    seen.idle()?;
    let screen = herdr.call(&["pane", "read", pane, "--source", "recent", "--lines", "15"])?;
    let text = line_of(d.step);
    let input = input_line(&screen);
    let left = input == Some(text.as_str());
    if !left && input != Some("") {
        return Err("the input of the pane is not empty".to_string());
    }
    if !going() {
        return Ok(false);
    }
    if left {
        typed();
        herdr.call(&["pane", "send-keys", pane, "enter"])?;
    } else {
        type_line(herdr, pane, &text, typed)?;
    }
    Ok(true)
}

/// One round, after the nudges and the alert lines. `taken`: the panes they have typed into;
/// those typed into here are added. `said` keeps the last failure of a session, so that one that
/// lasts is logged once.
pub fn pass<S: Store, E: Executor>(
    core: &Mutex<Core<S, E>>,
    herdr: &dyn Herdr,
    now: u64,
    taken: &mut BTreeSet<String>,
    said: &mut BTreeMap<String, String>,
    log: &dyn Fn(&str),
) {
    let lock = || core.lock().unwrap_or_else(|e| e.into_inner());
    let mut lines = Vec::new();
    let due = lock().ladder_round(now, taken, &mut lines);
    lines.iter().for_each(|m| log(m));
    let due = match due {
        Ok(due) => due,
        Err(e) => return log(&format!("ladder: {e}")),
    };
    for d in due {
        let who = format!("ladder {} pane {}", d.session_id, d.pane);
        let mut going = || {
            lock().ladder_going(now, &d).unwrap_or_else(|e| {
                log(&format!("{who}: {e}"));
                false
            })
        };
        let mut typed = || {
            taken.insert(d.pane.clone());
            (lock().ladder_typed).insert(d.pane.clone(), d.session_id.clone());
        };
        match deliver(herdr, &d, &mut going, &mut typed) {
            Ok(true) => {
                lock().ladder_typed.remove(&d.pane);
                said.remove(&d.session_id);
                log(&format!("{who}: step {} sent", d.step));
                if let Err(e) = lock().ladder_sent(now, &d) {
                    log(&format!("{who}: {e}"));
                }
            }
            Ok(false) => {}
            // No step: the next round tries again.
            Err(e) => {
                if herdr::classify(&e) == Trouble::Gone {
                    lock().ladder_typed.remove(&d.pane);
                }
                if said.insert(d.session_id.clone(), e.clone()).as_ref() != Some(&e) {
                    log(&format!("{who}: {e}"));
                }
            }
        }
    }
}
