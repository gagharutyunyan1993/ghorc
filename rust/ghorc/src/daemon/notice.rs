//! A `queue_stuck`, `engine_idle`, `session_quarantined` or `starts_idle` alert, an alert of the
//! watch and `alarm_undelivered` (protocol 4.18) as one line in the panes of the lead (`lead-*`) and of
//! the companion (`talk-*`) of its project (protocol 4.5). The line goes by the rules of a nudge,
//! and only into an empty input: a draft of the owner is not touched. The memory of what was said
//! is per alert and session, repeats as the alarm command does, and is lost with a restart.

use std::collections::BTreeSet;
use std::sync::Mutex;

use serde_json::json;

use super::alarm::due;
use super::allow;
use super::check::{Reply, invalid, now_ms, rfc3339, to_value};
use super::core::{Core, Executor};
use super::core_watch::{kind_name, ready};
use super::herdr::{self, Trouble};
use super::nudge::{
    Herdr, OFF, PANE_GONE, Step, handoff_written, look, read_input, short, type_line,
};
use super::store::*;
use super::watch::waits_for_ack;
use crate::proto::*;

/// Passes a line may fail to go before it is given up.
const TRIES: u32 = 10;
const PREFIXES: [&str; 2] = ["lead-", "talk-"];
const HANDED_OVER: &str = "the session has sent its handoff";
const GONE: &str = "the alert is gone";
/// Characters of a line: more would wrap in a narrow pane, and the check before Enter reads the
/// first screen line only.
pub(super) const LINE_CHARS: usize = 70;

/// The line of `alarm_test`, and the first part of the key of such a line.
const TEST_LINE: &str = "ghorc: alarm test, nothing to do";
const TEST: &str = "alarm_test";

/// The id of the alert (or `reports:<project>`, `wake`, `alarm_test`) and the id of the session.
type Key = (String, String);

#[derive(Debug, Clone)]
pub(super) struct Notice {
    pub(super) shown: NudgeLine,
    pub(super) text: String,
    /// Which line about this alert to this session it is.
    pub(super) count: u32,
    pub(super) queued_ms: u64,
    /// The newest report a report line covers (`wake`); empty for an alert line.
    pub(super) upto: String,
    /// The text is in the pane and only Enter is missing.
    pub(super) typed: bool,
}

/// A line to try, with what tells whether its session has handed over.
pub(super) struct Waiting {
    pub(super) key: Key,
    pub(super) notice: Notice,
    pub(super) cwd: String,
    pub(super) prompt_ms: Option<u64>,
}

/// The alarms a lead is told of in its pane; the others reach the owner only, or the lead
/// could not act on them.
fn told_in_panes(kind: AlertKind) -> bool {
    use AlertKind::*;
    waits_for_ack(kind)
        || matches!(
            kind,
            QueueStuck | EngineIdle | SessionQuarantined | StartsIdle | AlarmUndelivered
        )
}

/// The projects an alert is about. `queue_stuck` names none: those of the queued runs that
/// could start.
fn projects(a: &Alert, queued: &[QueuedRun], now: u64, busy: bool) -> BTreeSet<String> {
    match (&a.project, a.kind) {
        (Some(p), _) => BTreeSet::from([p.clone()]),
        (None, AlertKind::QueueStuck) => (queued.iter())
            .filter(|r| ready(r, now, busy))
            .map(|r| r.project.clone())
            .collect(),
        _ => BTreeSet::new(),
    }
}

/// The pane of a session that is to be told about the projects. Not one that has ended, and not
/// one whose pane a later session owns: typing would reach that one.
pub(super) fn pane_of<'a>(
    s: &'a SessionRow,
    rows: &[SessionRow],
    projects: &BTreeSet<String>,
) -> Option<&'a str> {
    let i = &s.info;
    let named = (i.title.as_deref()).is_some_and(|t| PREFIXES.iter().any(|p| t.starts_with(p)));
    let ours = i.project.as_ref().is_some_and(|p| projects.contains(p));
    live_pane(s, rows).filter(|_| named && ours)
}

/// The pane of a session, whatever it is called: not ended and not taken by a later one.
pub(super) fn live_pane<'a>(s: &'a SessionRow, rows: &[SessionRow]) -> Option<&'a str> {
    let i = &s.info;
    let gone = matches!(i.status, SessionStatus::Ended | SessionStatus::Lost);
    let taken = (rows.iter()).any(|o| o.info.pane == i.pane && o.last_ms > s.last_ms);
    // A pane id is an argument of herdr: it must not read as a flag.
    (i.pane.as_deref()).filter(|p| !gone && !taken && !p.starts_with('-'))
}

/// The text of the Telegram message, as one line that can be typed.
fn line_of(a: &Alert, count: u32) -> String {
    let body = json!({"kind": kind_name(a.kind), "project": a.project, "message": a.message,
                      "since": a.since, "count": count});
    cut_line(&crate::notify::text_of(&body))
}

/// `text` as one line of at most `LINE_CHARS`.
fn cut_line(text: &str) -> String {
    let text: Vec<char> = text.chars().filter(|c| !c.is_control()).collect();
    if text.len() <= LINE_CHARS {
        return text.into_iter().collect();
    }
    let mut cut: String = text[..LINE_CHARS - 1].iter().collect();
    cut.push('…');
    cut
}

impl<S: Store, E: Executor> Core<S, E> {
    /// Keeps the pairs whose alert still burns and whose session the store still has. The number of
    /// pairs is not bounded otherwise: a pair left out would be told again at the next round.
    fn keep_notices(&mut self, burning: &BTreeSet<&str>, sessions: &[SessionRow]) {
        self.notices.retain(|(alert, id), n| {
            // Report and CI lines are kept by `wake` and `react`.
            let here = || sessions.iter().any(|s| s.info.session_id == *id);
            match n.shown.kind {
                NudgeLineKind::Alert => burning.contains(alert.as_str()) && here(),
                NudgeLineKind::Test => here(),
                _ => true,
            }
        });
    }

    /// Queues the lines that are due, gives up those of alerts that are gone, and returns what
    /// waits to be typed. `log` gets the lines given up.
    fn queue_notices(
        &mut self,
        now: u64,
        repeat_ms: u64,
        log: &mut Vec<String>,
    ) -> Result<Vec<Waiting>> {
        let alerts: Vec<Alert> = (self.store.alerts()?.into_iter())
            .filter(|a| told_in_panes(a.kind))
            .collect();
        let burning: BTreeSet<&str> = alerts.iter().map(|a| a.id.as_str()).collect();
        for ((alert, _), n) in &mut self.notices {
            if n.shown.kind == NudgeLineKind::Alert
                && n.shown.state == NudgeLineState::Waiting
                && !burning.contains(alert.as_str())
            {
                n.shown.state = NudgeLineState::GaveUp;
                n.shown.error = Some(GONE.to_string());
                log.push(format!(
                    "notice {alert} pane {} dropped: {GONE}",
                    n.shown.pane
                ));
            }
        }
        let sessions = self.store.sessions()?;
        self.keep_notices(&burning, &sessions);
        let queued = self.store.queued_runs()?;
        let busy = self.store.count_runs(RunState::Starting)?
            + self.store.count_runs(RunState::Running)?
            > 0;
        // An acked alert is not told again; a line still waiting is left to go.
        for a in alerts.iter().filter(|a| a.acked.is_none()) {
            let undelivered = a.kind == AlertKind::AlarmUndelivered;
            // It is about the alarm channel: every project is told, once an hour for a reason.
            let projects = match undelivered {
                true => (sessions.iter())
                    .filter_map(|s| s.info.project.clone())
                    .collect(),
                false => projects(a, &queued, now, busy),
            };
            let mut said = None;
            if undelivered {
                if !(sessions.iter()).any(|s| pane_of(s, &sessions, &projects).is_some()) {
                    continue;
                }
                said = self.undelivered_line(now, &a.id)?;
                if said.is_none() {
                    continue;
                }
            }
            let repeat_ms = self.repeat_of(a, repeat_ms)?;
            for s in &sessions {
                let Some(pane) = pane_of(s, &sessions, &projects) else {
                    continue;
                };
                let key = (a.id.clone(), s.info.session_id.clone());
                let had = self.notices.get(&key);
                if had.is_some_and(|n| n.shown.state == NudgeLineState::Waiting) {
                    continue;
                }
                // Whether it is due is asked of the memory of this pair. A pair that is not in it
                // (the service has restarted) goes by the last call of the alarm command, or, where
                // there is none, by the start of the service if the alert burnt before it.
                let notified = match had {
                    Some(n) => Some(Notified {
                        count: n.count,
                        last_at: rfc3339(n.queued_ms),
                        last_exit_code: None,
                    }),
                    None if a.notified.is_none() && repeat_ms > 0 => {
                        let burnt = parse_rfc3339(&a.since).is_some_and(|s| s < self.started_ms);
                        burnt.then(|| Notified {
                            count: 0,
                            last_at: rfc3339(self.started_ms),
                            last_exit_code: None,
                        })
                    }
                    None => a.notified.clone(),
                };
                let told = Alert {
                    notified,
                    ..a.clone()
                };
                // `undelivered_line` has judged that one already.
                if said.is_none() && !due(&told, now, repeat_ms, None) {
                    continue;
                }
                let count = had.map_or(0, |n| n.count) + 1;
                let notice = Notice {
                    shown: NudgeLine {
                        kind: NudgeLineKind::Alert,
                        pane: pane.to_string(),
                        state: NudgeLineState::Waiting,
                        tries: 0,
                        error: None,
                        at: rfc3339(now),
                    },
                    text: said.as_deref().map_or_else(|| line_of(a, count), cut_line),
                    count,
                    queued_ms: now,
                    upto: String::new(),
                    typed: false,
                };
                self.notices.insert(key, notice);
            }
        }
        let waiting = (self.notices.iter())
            .filter(|(_, n)| {
                matches!(n.shown.kind, NudgeLineKind::Alert | NudgeLineKind::Test)
                    && n.shown.state == NudgeLineState::Waiting
            })
            .map(|(key, n)| {
                let row = sessions.iter().find(|s| s.info.session_id == key.1);
                Waiting {
                    key: key.clone(),
                    notice: n.clone(),
                    cwd: row.map(|s| s.info.cwd.clone()).unwrap_or_default(),
                    prompt_ms: row.and_then(|s| s.prompt_ms),
                }
            })
            .collect();
        Ok(waiting)
    }

    /// Queues the test line for the sessions an alert of `project` would reach; it goes by the
    /// rules of every alert line. No alert is recorded, so no order `on: alert_raised` wakes.
    /// With `screen_act` off or herdr not verified nothing is queued and the answer says why.
    pub(super) fn alarm_test(&mut self, now: u64, a: AlarmTestArgs) -> Reply<serde_json::Value> {
        if a.project.is_empty() || a.project.len() > defaults::PROJECT_MAX_BYTES {
            return Err(invalid("project must be 1 to 128 bytes", "project"));
        }
        let blocked = match (self.screen.screen_act, self.may_press()) {
            (false, _) => Some(OFF),
            (true, false) => Some("herdr is not verified"),
            (true, true) => None,
        };
        let mut told = Vec::new();
        let rows = self.store.sessions()?;
        let projects = BTreeSet::from([a.project.clone()]);
        for s in rows.iter().filter(|_| blocked.is_none()) {
            let Some(pane) = pane_of(s, &rows, &projects) else {
                continue;
            };
            let key = (TEST.to_string(), s.info.session_id.clone());
            let notice = Notice {
                shown: NudgeLine {
                    kind: NudgeLineKind::Test,
                    pane: pane.to_string(),
                    state: NudgeLineState::Waiting,
                    tries: 0,
                    error: None,
                    at: rfc3339(now),
                },
                text: TEST_LINE.to_string(),
                count: self.notices.get(&key).map_or(0, |n| n.count) + 1,
                queued_ms: now,
                upto: String::new(),
                typed: false,
            };
            self.notices.insert(key, notice);
            told.push(TestTarget {
                session_id: s.info.session_id.clone(),
                title: s.info.title.clone().unwrap_or_default(),
                pane: pane.to_string(),
            });
        }
        let reason = (blocked.is_none() && told.is_empty()).then(|| {
            "no lead-* or talk-* session of the project has a pane the service knows".to_string()
        });
        let notify = match self.alarm_cmd.first() {
            _ if !a.notify => "off",
            None => "not_configured",
            // Found as the alarm itself is started: by the `PATH` of the service.
            Some(program) if allow::resolve(program, None).is_ok() => "sent",
            Some(_) => "failed",
        };
        if notify == "sent" {
            self.outbox.push(
                json!({"kind": TEST, "project": a.project, "message": TEST_LINE,
                                    "since": rfc3339(now), "count": 1}),
            );
        }
        to_value(&AlarmTestResult {
            line: TEST_LINE.to_string(),
            sessions: told,
            blocked: blocked.map(str::to_string),
            reason,
            notify: notify.to_string(),
        })
    }
}

/// One try. `typed` of the notice is set as soon as the text has reached the pane; `before` is
/// called when every check has passed and the text is about to be typed.
fn deliver(
    herdr: &dyn Herdr,
    session_id: &str,
    n: &mut Notice,
    before: &mut dyn FnMut() -> bool,
) -> std::result::Result<Step, String> {
    let pane = n.shown.pane.as_str();
    let seen = look(herdr, pane)?;
    match seen.session.as_deref() {
        Some(s) if s == session_id => {}
        Some(_) => return Ok(Step::Dropped("the pane shows another session")),
        None => return Err("the pane shows no session".to_string()),
    }
    seen.idle()?;
    let input = read_input(herdr, pane)?;
    if n.typed {
        // Enter would submit whatever is in the input by now.
        if input.as_deref() != Some(n.text.as_str()) {
            return Ok(Step::Dropped(
                "the input of the pane does not hold the line",
            ));
        }
        herdr.call(&["pane", "send-keys", pane, "enter"])?;
    } else {
        if input.as_deref() != Some("") {
            return Err("the input of the pane is not empty".to_string());
        }
        if !before() {
            return Ok(Step::Dropped("the head of the branch has moved on"));
        }
        type_line(herdr, pane, &n.text, &mut || n.typed = true)?;
    }
    Ok(Step::Sent)
}

/// One round after the nudges: queues what is due and tries the waiting lines. `taken`: the
/// panes the nudges of this round have typed into; returned with those typed into here.
pub fn pass<S: Store, E: Executor>(
    core: &Mutex<Core<S, E>>,
    herdr: &dyn Herdr,
    repeat_ms: u64,
    mut taken: BTreeSet<String>,
    log: &dyn Fn(&str),
) -> BTreeSet<String> {
    let mut said = Vec::new();
    let now = now_ms();
    let lock = || core.lock().unwrap_or_else(|e| e.into_inner());
    let waiting = lock().queue_notices(now, repeat_ms, &mut said);
    said.iter().for_each(|m| log(m));
    match waiting {
        Ok(waiting) => send(core, herdr, waiting, &mut taken, now, log),
        Err(e) => log(&format!("notice: {e}")),
    }
    taken
}

/// Tries the waiting lines, one into a pane at most, with the core unlocked. An alert line is
/// given up after `TRIES`; a report or CI line waits for as long as its session works.
pub(super) fn send<S: Store, E: Executor>(
    core: &Mutex<Core<S, E>>,
    herdr: &dyn Herdr,
    waiting: Vec<Waiting>,
    taken: &mut BTreeSet<String>,
    now: u64,
    log: &dyn Fn(&str),
) {
    let lock = || core.lock().unwrap_or_else(|e| e.into_inner());
    let screen_act = || lock().screen.screen_act;
    for w in waiting {
        let (mut n, (alert, session)) = (w.notice, w.key.clone());
        let pane = n.shown.pane.clone();
        let kind = n.shown.kind;
        // Off: the line stays waiting, at no cost of a try.
        if !screen_act() {
            if n.shown.error.as_deref() != Some(OFF) {
                log(&format!(
                    "notice {alert} session {session} pane {pane}: {OFF}, would type the line"
                ));
                n.shown.error = Some(OFF.to_string());
                lock().notices.insert(w.key, n);
            }
            continue;
        }
        // A line after `/clear` goes first: this one would count as a prompt of the owner.
        if taken.contains(&pane) || lock().line_waits(&pane) {
            continue;
        }
        // A turn started now would hide the handoff from the nudge that types `/clear`.
        let handed = handoff_written(&w.cwd, &session)
            .is_some_and(|h| w.prompt_ms.is_some_and(|p| h.written > p));
        let upto = n.upto.clone();
        let mut before = || {
            let told = match kind {
                NudgeLineKind::Report => lock().wake_told(&alert, &session, &upto).map(|()| true),
                NudgeLineKind::Ci => lock().ci_told(&alert),
                _ => Ok(true),
            };
            // A store that fails to write holds no line back.
            told.unwrap_or_else(|e| {
                log(&format!("notice {alert}: {e}"));
                true
            })
        };
        let mut done = if handed {
            Ok(Step::Dropped(HANDED_OVER))
        } else {
            deliver(herdr, &session, &mut n, &mut before)
        };
        if (done.as_ref().err()).is_some_and(|e| herdr::classify(e) == Trouble::Gone) {
            done = Ok(Step::Dropped(PANE_GONE));
        }
        if n.typed {
            taken.insert(pane.clone());
        }
        let who = format!("notice {alert} session {session} pane {pane}");
        let failed = match done {
            Ok(Step::Dropped(why)) => {
                log(&format!("{who} dropped: {why}"));
                n.shown.state = NudgeLineState::GaveUp;
                Some(why.to_string())
            }
            Ok(_) => {
                n.shown.tries = n.shown.tries.saturating_add(1);
                n.shown.state = NudgeLineState::Sent;
                log(&format!("{who} #{} sent", n.count));
                None
            }
            // No answer of herdr costs no try.
            Err(e) if herdr::classify(&e) == Trouble::Link => Some(short(e)),
            Err(e) => {
                n.shown.tries = n.shown.tries.saturating_add(1);
                let limited = matches!(kind, NudgeLineKind::Alert | NudgeLineKind::Test);
                if limited && n.shown.tries >= TRIES {
                    n.shown.state = NudgeLineState::GaveUp;
                    log(&format!("{who} given up after {TRIES} tries: {e}"));
                }
                Some(short(e))
            }
        };
        n.shown.error = failed;
        n.shown.at = rfc3339(now);
        lock().notices.insert(w.key, n);
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;
    use crate::daemon::core::{CoreOptions, NoHost};
    use crate::daemon::nudge::tests::{Fake, Idle, row, shown};
    use crate::daemon::store_memory::MemoryStore;

    const HOUR: u64 = 3_600_000;

    type Tested = Mutex<Core<MemoryStore, Idle>>;

    fn session(id: &str, title: &str, project: &str, pane: Option<&str>) -> SessionRow {
        let mut r = row(id, SessionStatus::Idle, 0);
        r.info.title = Some(title.into());
        r.info.project = Some(project.into());
        r.info.pane = pane.map(str::to_string);
        r
    }

    fn idle_alert() -> Alert {
        Alert {
            id: "engine_idle:vids".into(),
            kind: AlertKind::EngineIdle,
            since: "2026-01-01T00:00:00.000Z".into(),
            project: Some("vids".into()),
            run_id: None,
            message: "vids reports 2 ready and nothing runs".into(),
            notified: None,
            acked: None,
        }
    }

    fn core(sessions: &[SessionRow]) -> Tested {
        let store = MemoryStore::new("e", 64);
        let host = Box::new(NoHost);
        let opts = CoreOptions::default();
        let mut core = Core::new(store, Idle, host, opts, now_ms()).unwrap();
        // The service has run since before the alert burnt.
        core.started_ms = 0;
        for s in sessions {
            core.store.atomic(|t| t.put_session(s)).unwrap();
        }
        core.store.raise_alert(&idle_alert(), now_ms()).unwrap();
        Mutex::new(core)
    }

    /// A core with one lead `s1` in pane `p`, and a fake pane of it with an empty input.
    fn one() -> (Tested, Fake) {
        let lead = session("s1", "lead-x", "vids", Some("p"));
        let fake = Fake::of(vec![shown("idle")]);
        *fake.screen.borrow_mut() = "● done\n❯\u{a0}\n".into();
        (core(&[lead]), fake)
    }

    fn round(core: &Tested, fake: &Fake, repeat_ms: u64) -> Vec<String> {
        let logged = RefCell::new(Vec::new());
        pass(core, fake, repeat_ms, BTreeSet::new(), &|m| {
            logged.borrow_mut().push(m.to_string())
        });
        logged.into_inner()
    }

    fn line(core: &Tested) -> NudgeLine {
        core.lock().unwrap().nudge_lines().0.remove(0)
    }

    fn typed(count: u32) -> [String; 2] {
        [
            format!("pane send-text p {}", line_of(&idle_alert(), count)),
            "pane send-keys p enter".into(),
        ]
    }

    #[test]
    fn a_watch_alert_is_typed_for_the_one_left_until_it_is_acked() {
        let (core, fake) = one();
        {
            let mut c = core.lock().unwrap();
            c.store.clear_alert("engine_idle:vids", now_ms()).unwrap();
            let alert = Alert {
                id: "talk_missing:vids".into(),
                kind: AlertKind::TalkMissing,
                message: "no live talk-* session for 3 min".into(),
                ..idle_alert()
            };
            c.store.raise_alert(&alert, now_ms()).unwrap();
        }
        round(&core, &fake, HOUR);
        let start = "pane send-text p [ghorc] talk_missing vids: no live talk-*";
        assert!(fake.typed()[0].starts_with(start), "{:?}", fake.typed());
        let mut c = core.lock().unwrap();
        let mut alert = c.store.alerts().unwrap().remove(0);
        alert.acked = Some(Acked {
            by: "cli".into(),
            at: rfc3339(now_ms()),
        });
        c.store.atomic(|s| s.put_alert(&alert)).unwrap();
        c.notices.clear();
        let waiting = c.queue_notices(now_ms(), HOUR, &mut Vec::new()).unwrap();
        assert!(waiting.is_empty(), "an acked alert is not told again");
    }

    #[test]
    fn an_undelivered_alarm_is_typed_once_an_hour() {
        let (core, _) = one();
        let mut c = core.lock().unwrap();
        c.store.clear_alert("engine_idle:vids", now_ms()).unwrap();
        c.delivery(now_ms(), 3, true).unwrap();
        c.watch_alerts(now_ms()).unwrap();
        let waiting = c.queue_notices(now_ms(), HOUR, &mut Vec::new()).unwrap();
        let text = &waiting[0].notice.text;
        use super::super::watch::{reason_of, word};
        let line = word("undelivered").replace("{}", &reason_of(3, true));
        assert!(!line.is_empty());
        assert_eq!(*text, line);
        // The line is gone from the queue, the hour is not over: none again.
        c.notices.clear();
        let waiting = c.queue_notices(now_ms(), HOUR, &mut Vec::new()).unwrap();
        assert!(waiting.is_empty());
    }

    #[test]
    fn the_lead_and_the_companion_of_the_project_are_told() {
        let core = core(&[
            session("s1", "lead-x", "vids", Some("p1")),
            session("s2", "talk-x", "vids", Some("p2")),
            session("s3", "lead-y", "other", Some("p3")),
            session("s4", "a1-implementer", "vids", Some("p4")),
            session("s5", "lead-z", "vids", None),
            session("s6", "lead-f", "vids", Some("--flag")),
        ]);
        let mut said = Vec::new();
        let mut c = core.lock().unwrap();
        let waiting = c.queue_notices(now_ms(), HOUR, &mut said).unwrap();
        let panes: Vec<&str> = (waiting.iter())
            .map(|w| w.notice.shown.pane.as_str())
            .collect();
        assert_eq!(panes, ["p1", "p2"]);
    }

    #[test]
    fn a_quarantine_and_empty_starts_are_told_to_the_lead_in_one_short_line() {
        for (kind, name, told) in [
            (
                AlertKind::SessionQuarantined,
                "w-a-very-long-name-of-a-worker",
                true,
            ),
            (AlertKind::StartsIdle, "vids", true),
            (AlertKind::LimitEpisode, "x", false),
            (AlertKind::LadderExhausted, "s9", false),
        ] {
            let (core, fake) = one();
            {
                let mut c = core.lock().unwrap();
                c.store.clear_alert("engine_idle:vids", now_ms()).unwrap();
                let alert = Alert {
                    id: format!("{}:{name}", kind_name(kind)),
                    kind,
                    message: format!("{name}: something went on for quite a while here"),
                    ..idle_alert()
                };
                c.store.raise_alert(&alert, now_ms()).unwrap();
            }
            round(&core, &fake, HOUR);
            let typed = fake.typed();
            assert_eq!(typed.len(), if told { 2 } else { 0 }, "{kind:?}: {typed:?}");
            if let Some(text) = typed.first() {
                let line = text.strip_prefix("pane send-text p ").unwrap();
                let start = format!("[ghorc] {} vids: ", kind_name(kind));
                assert!(line.starts_with(&start), "{line}");
                assert!(line.chars().count() <= LINE_CHARS, "{line}");
            }
        }
    }

    #[test]
    fn a_stuck_queue_is_about_the_projects_that_wait() {
        let run = |project: &str, wait_reason| QueuedRun {
            project: project.into(),
            run_id: "r".into(),
            order: 1,
            priority: 0,
            submitted_ms: 0,
            slot: SlotClass::Normal,
            wait_reason,
            memory_mib: 1,
            expire_at_ms: None,
            start_within_s: None,
            claude: false,
        };
        let queued = [
            run("vids", None),
            run("mem", Some(WaitReason::Memory)),
            run("held", Some(WaitReason::Draining)),
        ];
        let stuck = Alert {
            id: "queue_stuck".into(),
            kind: AlertKind::QueueStuck,
            project: None,
            ..idle_alert()
        };
        let of = |a: &Alert, busy| Vec::from_iter(projects(a, &queued, 0, busy));
        assert_eq!(of(&stuck, false), ["mem", "vids"]);
        assert_eq!(of(&stuck, true), ["vids"]);
        assert_eq!(of(&idle_alert(), true), ["vids"]);
    }

    #[test]
    fn a_line_goes_once_and_again_when_due() {
        let (core, fake) = one();
        round(&core, &fake, HOUR);
        round(&core, &fake, HOUR);
        assert_eq!(fake.typed(), typed(1));
        assert!(typed(1)[0].contains("[ghorc] engine_idle vids: "));
        let shown = line(&core);
        assert_eq!(
            (shown.kind, shown.state, shown.tries),
            (NudgeLineKind::Alert, NudgeLineState::Sent, 1)
        );
        // The hour has passed for this pair.
        for n in core.lock().unwrap().notices.values_mut() {
            n.queued_ms -= HOUR;
        }
        round(&core, &fake, HOUR);
        assert_eq!(fake.typed(), [typed(1), typed(2)].concat());
        // Once only: no repeat while it burns, however long.
        for n in core.lock().unwrap().notices.values_mut() {
            n.queued_ms -= HOUR;
        }
        round(&core, &fake, 0);
        assert_eq!(fake.typed().len(), 4);
    }

    #[test]
    fn a_draft_or_a_working_pane_is_waited_for_and_given_up() {
        for (state, screen, why) in [
            ("idle", "❯ my draft\n", "the input of the pane is not empty"),
            (
                "idle",
                "no input here\n",
                "the input of the pane is not empty",
            ),
            ("working", "❯ \n", "the pane is working"),
        ] {
            let (core, fake) = one();
            fake.show(shown(state));
            *fake.screen.borrow_mut() = screen.into();
            for _ in 1..TRIES {
                round(&core, &fake, HOUR);
            }
            let waits = line(&core);
            assert_eq!(
                (waits.state, waits.tries, waits.error.as_deref()),
                (NudgeLineState::Waiting, TRIES - 1, Some(why))
            );
            let logged = round(&core, &fake, HOUR);
            assert!(logged[0].contains("given up after 10 tries"), "{logged:?}");
            round(&core, &fake, HOUR);
            assert_eq!(line(&core).state, NudgeLineState::GaveUp);
            assert!(fake.typed().is_empty(), "{screen}");
        }
    }

    #[test]
    fn another_session_a_gone_alert_or_a_handoff_drop_the_line() {
        let (c, fake) = one();
        let mut other = shown("idle");
        other["agent_session"]["value"] = "s2".into();
        fake.show(other);
        let logged = round(&c, &fake, HOUR);
        assert!(logged[0].ends_with("another session"), "{logged:?}");
        assert_eq!(line(&c).state, NudgeLineState::GaveUp);
        assert!(fake.typed().is_empty());

        let (c, fake) = one();
        fake.show(shown("working"));
        round(&c, &fake, HOUR);
        (c.lock().unwrap().store)
            .clear_alert("engine_idle:vids", now_ms())
            .unwrap();
        fake.show(shown("idle"));
        let logged = round(&c, &fake, HOUR);
        assert!(logged[0].ends_with(GONE), "{logged:?}");
        assert!(fake.typed().is_empty());

        let (c, fake) = one();
        let dir = std::env::temp_dir().join(format!("ghorc-notice-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = "status: SENT\nold_session_id: s1\n";
        std::fs::write(dir.join("HANDOFF.md"), file).unwrap();
        let mut lead = session("s1", "lead-x", "vids", Some("p"));
        lead.info.cwd = dir.display().to_string();
        (c.lock().unwrap().store)
            .atomic(|s| s.put_session(&lead))
            .unwrap();
        let logged = round(&c, &fake, HOUR);
        let _ = std::fs::remove_dir_all(&dir);
        assert!(logged[0].ends_with(HANDED_OVER), "{logged:?}");
        assert!(fake.typed().is_empty());
    }

    #[test]
    fn enter_alone_is_repeated_only_over_the_line_itself() {
        for holds in [true, false] {
            let (core, fake) = one();
            *fake.broken.borrow_mut() = Some("pane send-keys");
            round(&core, &fake, HOUR);
            *fake.broken.borrow_mut() = None;
            let more = if holds { "" } else { " and a draft" };
            *fake.screen.borrow_mut() = format!("❯ {}{more}\n", line_of(&idle_alert(), 1));
            round(&core, &fake, HOUR);
            if holds {
                assert_eq!(fake.typed(), typed(1));
                assert_eq!(line(&core).state, NudgeLineState::Sent);
            } else {
                assert_eq!(fake.typed(), typed(1)[..1]);
                assert_eq!(line(&core).state, NudgeLineState::GaveUp);
            }
        }
    }

    fn put_alert(core: &Tested, a: &Alert) {
        (core.lock().unwrap().store)
            .atomic(|s| s.put_alert(a))
            .unwrap();
    }

    #[test]
    fn a_restart_does_not_say_again_what_was_said_inside_the_repeat() {
        let told = |at: u64| Notified {
            count: 1,
            last_at: rfc3339(at),
            last_exit_code: None,
        };
        // (notified, the alert burnt before the restart, goes at once)
        for (notified, burnt, goes) in [
            (Some(told(now_ms())), true, false),
            (Some(told(now_ms() - 2 * HOUR)), true, true),
            (None, true, false),
            (None, false, true),
        ] {
            let (core, fake) = one();
            let mut a = idle_alert();
            a.notified = notified;
            if !burnt {
                a.since = rfc3339(now_ms());
            }
            put_alert(&core, &a);
            core.lock().unwrap().started_ms = if burnt { now_ms() } else { 1 };
            round(&core, &fake, HOUR);
            assert_eq!(!fake.typed().is_empty(), goes, "{a:?} {burnt}");
        }
    }

    #[test]
    fn a_line_is_short_and_enter_is_checked_against_the_short_line() {
        let mut a = idle_alert();
        a.message = "x".repeat(300);
        let text = line_of(&a, 1);
        assert_eq!(text.chars().count(), LINE_CHARS);
        assert!(text.ends_with('…'));
        assert!(line_of(&idle_alert(), 1).chars().count() <= LINE_CHARS);

        let (core, fake) = one();
        put_alert(&core, &a);
        *fake.broken.borrow_mut() = Some("pane send-keys");
        round(&core, &fake, HOUR);
        *fake.broken.borrow_mut() = None;
        assert!(core.lock().unwrap().notice_typed("p"));
        assert!(!core.lock().unwrap().notice_typed("other"));
        *fake.screen.borrow_mut() = format!("❯ {text}\n");
        round(&core, &fake, HOUR);
        assert_eq!(line(&core).state, NudgeLineState::Sent);
        assert!(!core.lock().unwrap().notice_typed("p"));
    }

    #[test]
    fn an_ended_session_or_one_whose_pane_was_taken_is_not_told() {
        let mut ended = session("s1", "lead-x", "vids", Some("p1"));
        ended.info.status = SessionStatus::Ended;
        let mut old = session("s2", "lead-x", "vids", Some("p2"));
        old.last_ms = 1;
        let mut new = session("s3", "lead-x", "vids", Some("p2"));
        new.last_ms = 2;
        let core = core(&[ended, old, new]);
        let mut said = Vec::new();
        let waiting = (core.lock().unwrap())
            .queue_notices(now_ms(), HOUR, &mut said)
            .unwrap();
        let ids: Vec<&str> = waiting.iter().map(|w| w.key.1.as_str()).collect();
        assert_eq!(ids, ["s3"]);
    }

    #[test]
    fn the_memory_of_the_lines_keeps_the_live_pairs_and_forgets_the_rest() {
        let (core, fake) = one();
        round(&core, &fake, HOUR);
        let mut c = core.lock().unwrap();
        let notice = c.notices.values().next().unwrap().clone();
        for i in 0..40 {
            let mut n = notice.clone();
            n.queued_ms = i;
            c.notices
                .insert(("engine_idle:vids".into(), format!("gone{i}")), n.clone());
            c.notices.insert((format!("cleared{i}"), "s1".into()), n);
        }
        let mut said = Vec::new();
        c.queue_notices(now_ms(), HOUR, &mut said).unwrap();
        let keys: Vec<(&str, &str)> = (c.notices.keys())
            .map(|k| (k.0.as_str(), k.1.as_str()))
            .collect();
        assert_eq!(keys, [("engine_idle:vids", "s1")]);
    }

    #[test]
    fn many_live_pairs_are_all_kept_and_none_is_told_again() {
        let mut rows = Vec::new();
        for p in 0..5 {
            for (i, t) in ["lead-x", "talk-x"].into_iter().enumerate() {
                let pane = format!("p{p}{i}");
                rows.push(session(
                    &format!("s{p}{i}"),
                    t,
                    &format!("pr{p}"),
                    Some(&pane),
                ));
            }
        }
        let core = core(&rows);
        let alerts: Vec<Alert> = (0..5)
            .flat_map(|p| {
                let project = format!("pr{p}");
                [AlertKind::QueueStuck, AlertKind::EngineIdle].map(|kind| Alert {
                    id: format!("{}:{project}", kind_name(kind)),
                    kind,
                    project: Some(project.clone()),
                    ..idle_alert()
                })
            })
            .collect();
        alerts.iter().for_each(|a| put_alert(&core, a));
        let mut said = Vec::new();
        let first = (core.lock().unwrap())
            .queue_notices(now_ms(), HOUR, &mut said)
            .unwrap();
        // Each of 5 projects has its lead and its companion, and two alerts burn about it.
        assert_eq!(first.len(), 20);
        assert!(first.len() > 16);
        // Typed and sent: the next round, a minute on, is still inside the repeat.
        {
            let mut c = core.lock().unwrap();
            for n in c.notices.values_mut() {
                n.shown.state = NudgeLineState::Sent;
            }
        }
        let again = (core.lock().unwrap())
            .queue_notices(now_ms() + 60_000, HOUR, &mut said)
            .unwrap();
        assert!(again.is_empty(), "{} lines told again", again.len());
        assert_eq!(core.lock().unwrap().notices.len(), 20);
    }

    #[test]
    fn a_nudge_does_not_type_into_a_pane_that_holds_an_alert_line() {
        let (core, fake) = one();
        *fake.broken.borrow_mut() = Some("pane send-keys");
        round(&core, &fake, HOUR);
        *fake.broken.borrow_mut() = None;
        assert!(core.lock().unwrap().notice_typed("p"));
        // The lead has handed over and been quiet: a nudge is due for it.
        let dir = std::env::temp_dir().join(format!("ghorc-notice-skip-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = "status: SENT\nold_session_id: s1\n";
        std::fs::write(dir.join("HANDOFF.md"), file).unwrap();
        let mut lead = session("s1", "lead-x", "vids", Some("p"));
        lead.info.cwd = dir.display().to_string();
        (core.lock().unwrap().store)
            .atomic(|s| s.put_session(&lead))
            .unwrap();
        let nudge = || {
            let mut said = std::collections::BTreeMap::new();
            crate::daemon::nudge::pass(&core, &fake, &|| {}, &mut said, &|_| {})
        };
        let before = fake.typed().len();
        assert!(nudge().is_empty());
        assert_eq!(fake.typed().len(), before, "a nudge typed into the line");
        // Without the line the same nudge goes: the skip is what held it back.
        core.lock().unwrap().notices.clear();
        assert!(nudge().contains("p"));
        let _ = std::fs::remove_dir_all(&dir);
        assert!(
            fake.typed()
                .contains(&"pane send-text p /clear".to_string())
        );
    }

    /// Both ways a line goes: its text, and the Enter that is missing.
    #[test]
    fn with_screen_act_off_no_line_goes() {
        for text_in_pane in [false, true] {
            let (core, fake) = one();
            if text_in_pane {
                *fake.broken.borrow_mut() = Some("pane send-keys");
                round(&core, &fake, HOUR);
                *fake.broken.borrow_mut() = None;
                *fake.screen.borrow_mut() = format!("\u{276f} {}\n", line_of(&idle_alert(), 1));
            }
            let before = fake.typed();
            core.lock().unwrap().screen.screen_act = false;
            let logged = round(&core, &fake, HOUR);
            let again = round(&core, &fake, HOUR);
            assert_eq!(fake.typed(), before, "{text_in_pane}");
            assert!(
                logged.iter().any(|m| m.contains("would type the line")),
                "{logged:?}"
            );
            assert!(again.is_empty(), "{again:?}");
            core.lock().unwrap().screen.screen_act = true;
            round(&core, &fake, HOUR);
            assert!(fake.typed().len() > before.len(), "{text_in_pane}");
        }
    }

    fn test_of(project: &str, notify: bool) -> AlarmTestArgs {
        AlarmTestArgs {
            project: project.into(),
            notify,
        }
    }

    /// A core with one lead `s1`, its pane, and no alert.
    fn quiet() -> (Tested, Fake) {
        let (core, fake) = one();
        (core.lock().unwrap().store)
            .clear_alert("engine_idle:vids", now_ms())
            .unwrap();
        (core, fake)
    }

    fn ask(core: &Tested, args: AlarmTestArgs) -> serde_json::Value {
        core.lock().unwrap().alarm_test(now_ms(), args).unwrap()
    }

    #[test]
    fn the_test_line_goes_to_the_lead_and_the_companion_and_records_no_alert() {
        assert!(TEST_LINE.chars().count() <= LINE_CHARS);
        assert!(TEST_LINE.is_ascii());
        let core = core(&[
            session("s1", "lead-x", "vids", Some("p1")),
            session("s2", "talk-x", "vids", Some("p2")),
            session("s3", "lead-y", "other", Some("p3")),
            session("s4", "a1-implementer", "vids", Some("p4")),
        ]);
        core.lock()
            .unwrap()
            .store
            .clear_alert("engine_idle:vids", now_ms())
            .unwrap();
        let said = ask(&core, test_of("vids", false));
        let panes: Vec<&str> = (said["sessions"].as_array().unwrap().iter())
            .map(|s| s["pane"].as_str().unwrap())
            .collect();
        assert_eq!(panes, ["p1", "p2"]);
        let mut c = core.lock().unwrap();
        assert!(c.outbox.is_empty(), "the command only with --notify");
        assert!(c.store.alerts().unwrap().is_empty());
        let waiting = c.queue_notices(now_ms(), HOUR, &mut Vec::new()).unwrap();
        assert_eq!(waiting.len(), 2);
        drop(c);
        let said = ask(&core, test_of("vids", true));
        assert_eq!(said["notify"], "not_configured");
        assert!(core.lock().unwrap().outbox.is_empty());
        let program = std::env::current_exe().unwrap().display().to_string();
        core.lock().unwrap().alarm_cmd = vec![program + ".gone"];
        assert_eq!(ask(&core, test_of("vids", true))["notify"], "failed");
        core.lock().unwrap().alarm_cmd =
            vec![std::env::current_exe().unwrap().display().to_string()];
        assert_eq!(ask(&core, test_of("vids", false))["notify"], "off");
        assert_eq!(ask(&core, test_of("vids", true))["notify"], "sent");
        assert_eq!(core.lock().unwrap().outbox[0]["message"], TEST_LINE);
    }

    #[test]
    fn the_test_line_goes_over_a_grey_suggestion_and_never_over_a_draft() {
        for (screen, goes) in [
            ("● done\n❯\u{a0}\u{1b}[2mTry \"fix it\"\u{1b}[0m\n", true),
            ("● done\n❯ my draft\n", false),
        ] {
            let (core, fake) = quiet();
            *fake.screen.borrow_mut() = screen.into();
            ask(&core, test_of("vids", false));
            round(&core, &fake, HOUR);
            assert_eq!(!fake.typed().is_empty(), goes, "{screen:?}");
            let shown = line(&core);
            assert_eq!(shown.kind, NudgeLineKind::Test);
            if goes {
                assert_eq!(shown.state, NudgeLineState::Sent);
                let want = format!("pane send-text p {TEST_LINE}");
                assert_eq!(fake.typed()[0], want);
            }
        }
    }

    #[test]
    fn with_no_session_of_a_lead_the_answer_says_why() {
        let core = core(&[session("s4", "a1-implementer", "vids", Some("p4"))]);
        let said = ask(&core, test_of("vids", false));
        assert_eq!(said["sessions"], json!([]));
        assert!(said["reason"].as_str().is_some(), "{said}");
    }

    #[test]
    fn with_screen_act_off_or_herdr_not_verified_nothing_is_queued_and_the_answer_says_why() {
        for off in [true, false] {
            let (core, fake) = quiet();
            {
                let mut c = core.lock().unwrap();
                if off {
                    c.screen.screen_act = false;
                } else {
                    c.screen.herdr_verified = vec!["0.0.1".into()];
                    c.edit_holds(|h| h.herdr.version = Some("9.9.9".into()))
                        .unwrap();
                }
            }
            let said = ask(&core, test_of("vids", false));
            assert!(said["blocked"].as_str().is_some(), "{said}");
            assert_eq!(said["sessions"], json!([]));
            round(&core, &fake, HOUR);
            assert!(fake.typed().is_empty(), "{off}");
            assert!(core.lock().unwrap().nudge_lines().0.is_empty());
        }
    }
}
