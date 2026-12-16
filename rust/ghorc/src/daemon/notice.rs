//! A `queue_stuck` or `engine_idle` alert as one line in the panes of the lead (`lead-*`) and of
//! the companion (`talk-*`) of its project (protocol 4.5). The line goes by the rules of a nudge,
//! and only into an empty input: a draft of the owner is not touched. The memory of what was said
//! is per alert and session, repeats as the alarm command does, and is lost with a restart.

use std::collections::BTreeSet;
use std::sync::Mutex;

use serde_json::json;

use super::alarm::due;
use super::check::{now_ms, rfc3339};
use super::core::{Core, Executor};
use super::core_watch::{kind_name, ready};
use super::nudge::{Herdr, Step, handoff_written, input_line, look, short, type_line};
use super::store::*;
use crate::proto::*;

/// Passes a line may fail to go before it is given up.
const TRIES: u32 = 10;
const PREFIXES: [&str; 2] = ["lead-", "talk-"];
const HANDED_OVER: &str = "the session has sent its handoff";
const GONE: &str = "the alert is gone";

/// The id of the alert and the id of the session.
type Key = (String, String);

#[derive(Debug, Clone)]
pub(super) struct Notice {
    pub(super) shown: NudgeLine,
    text: String,
    /// Which line about this alert to this session it is.
    count: u32,
    queued_ms: u64,
    /// The text is in the pane and only Enter is missing.
    typed: bool,
}

/// A line to try, with what tells whether its session has handed over.
struct Waiting {
    key: Key,
    notice: Notice,
    cwd: String,
    prompt_ms: Option<u64>,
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

/// The pane of a session that is to be told about the projects.
fn pane_of<'a>(s: &'a SessionRow, projects: &BTreeSet<String>) -> Option<&'a str> {
    let i = &s.info;
    let named = (i.title.as_deref()).is_some_and(|t| PREFIXES.iter().any(|p| t.starts_with(p)));
    let ours = i.project.as_ref().is_some_and(|p| projects.contains(p));
    // A pane id is an argument of herdr: it must not read as a flag.
    (i.pane.as_deref()).filter(|p| named && ours && !p.starts_with('-'))
}

/// The text of the Telegram message, as one line that can be typed.
fn line_of(a: &Alert, count: u32) -> String {
    let body = json!({"kind": kind_name(a.kind), "project": a.project, "message": a.message,
                      "since": a.since, "count": count});
    let text = crate::notify::text_of(&body);
    text.chars().filter(|c| !c.is_control()).collect()
}

impl<S: Store, E: Executor> Core<S, E> {
    /// Queues the lines that are due, gives up those of alerts that are gone, and returns what
    /// waits to be typed. `log` gets the lines given up.
    fn queue_notices(
        &mut self,
        now: u64,
        repeat_ms: u64,
        log: &mut Vec<String>,
    ) -> Result<Vec<Waiting>> {
        let alerts: Vec<Alert> = (self.store.alerts()?.into_iter())
            .filter(|a| matches!(a.kind, AlertKind::QueueStuck | AlertKind::EngineIdle))
            .collect();
        let burning: BTreeSet<&str> = alerts.iter().map(|a| a.id.as_str()).collect();
        for ((alert, _), n) in &mut self.notices {
            if n.shown.state == NudgeLineState::Waiting && !burning.contains(alert.as_str()) {
                n.shown.state = NudgeLineState::GaveUp;
                n.shown.error = Some(GONE.to_string());
                log.push(format!(
                    "notice {alert} pane {} dropped: {GONE}",
                    n.shown.pane
                ));
            }
        }
        self.notices.retain(|(alert, _), n| {
            burning.contains(alert.as_str()) || now < n.queued_ms.saturating_add(repeat_ms)
        });
        let sessions = self.store.sessions()?;
        let queued = self.store.queued_runs()?;
        let busy = self.store.count_runs(RunState::Starting)?
            + self.store.count_runs(RunState::Running)?
            > 0;
        for a in &alerts {
            let projects = projects(a, &queued, now, busy);
            for s in &sessions {
                let Some(pane) = pane_of(s, &projects) else {
                    continue;
                };
                let key = (a.id.clone(), s.info.session_id.clone());
                let had = self.notices.get(&key);
                if had.is_some_and(|n| n.shown.state == NudgeLineState::Waiting) {
                    continue;
                }
                // Whether it is due is asked of the memory of this pair, not of the alert.
                let told = Alert {
                    notified: had.map(|n| Notified {
                        count: n.count,
                        last_at: rfc3339(n.queued_ms),
                        last_exit_code: None,
                    }),
                    ..a.clone()
                };
                if !due(&told, now, repeat_ms, None) {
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
                    text: line_of(a, count),
                    count,
                    queued_ms: now,
                    typed: false,
                };
                self.notices.insert(key, notice);
            }
        }
        let waiting = (self.notices.iter())
            .filter(|(_, n)| n.shown.state == NudgeLineState::Waiting)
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
}

/// One try. `typed` of the notice is set as soon as the text has reached the pane.
fn deliver(
    herdr: &dyn Herdr,
    session_id: &str,
    n: &mut Notice,
) -> std::result::Result<Step, String> {
    let pane = n.shown.pane.as_str();
    let seen = look(herdr, pane)?;
    match seen.session.as_deref() {
        Some(s) if s == session_id => {}
        Some(_) => return Ok(Step::Dropped("the pane shows another session")),
        None => return Err("the pane shows no session".to_string()),
    }
    seen.idle()?;
    let screen = herdr.call(&["pane", "read", pane, "--source", "recent", "--lines", "15"])?;
    if n.typed {
        // Enter would submit whatever is in the input by now.
        if input_line(&screen) != Some(n.text.as_str()) {
            return Ok(Step::Dropped(
                "the input of the pane does not hold the line",
            ));
        }
        herdr.call(&["pane", "send-keys", pane, "enter"])?;
    } else {
        if input_line(&screen) != Some("") {
            return Err("the input of the pane is not empty".to_string());
        }
        type_line(herdr, pane, &n.text, &mut || n.typed = true)?;
    }
    Ok(Step::Sent)
}

/// One round after the nudges: queues what is due and tries the waiting lines, one into a pane at
/// most, with the core unlocked. `taken`: the panes the nudges of this round have typed into.
pub fn pass<S: Store, E: Executor>(
    core: &Mutex<Core<S, E>>,
    herdr: &dyn Herdr,
    repeat_ms: u64,
    mut taken: BTreeSet<String>,
    log: &dyn Fn(&str),
) {
    let lock = || core.lock().unwrap_or_else(|e| e.into_inner());
    let mut said = Vec::new();
    let waiting = lock().queue_notices(now_ms(), repeat_ms, &mut said);
    said.iter().for_each(|m| log(m));
    let waiting = match waiting {
        Ok(waiting) => waiting,
        Err(e) => return log(&format!("notice: {e}")),
    };
    for w in waiting {
        let (mut n, (alert, session)) = (w.notice, w.key.clone());
        let pane = n.shown.pane.clone();
        // A line after `/clear` goes first: this one would count as a prompt of the owner.
        if taken.contains(&pane) || lock().line_waits(&pane) {
            continue;
        }
        // A turn started now would hide the handoff from the nudge that types `/clear`.
        let handed = handoff_written(&w.cwd, &session)
            .is_some_and(|h| w.prompt_ms.is_some_and(|p| h.written > p));
        let done = if handed {
            Ok(Step::Dropped(HANDED_OVER))
        } else {
            deliver(herdr, &session, &mut n)
        };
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
                n.shown.tries += 1;
                n.shown.state = NudgeLineState::Sent;
                log(&format!("{who} #{} sent", n.count));
                None
            }
            Err(e) => {
                n.shown.tries += 1;
                if n.shown.tries >= TRIES {
                    n.shown.state = NudgeLineState::GaveUp;
                    log(&format!("{who} given up after {TRIES} tries: {e}"));
                }
                Some(short(e))
            }
        };
        n.shown.error = failed;
        n.shown.at = rfc3339(now_ms());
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
            since: "2026-01-01T00:00:00Z".into(),
            project: Some("vids".into()),
            run_id: None,
            message: "vids reports 2 ready and nothing runs".into(),
            notified: None,
        }
    }

    fn core(sessions: &[SessionRow]) -> Tested {
        let store = MemoryStore::new("e", 64);
        let host = Box::new(NoHost);
        let opts = CoreOptions::default();
        let mut core = Core::new(store, Idle, host, opts, now_ms()).unwrap();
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
    fn a_stuck_queue_is_about_the_projects_that_wait() {
        let run = |project: &str, wait_reason| QueuedRun {
            project: project.into(),
            run_id: "r".into(),
            order: 1,
            priority: 0,
            slot: SlotClass::Normal,
            wait_reason,
            memory_mib: 1,
            expire_at_ms: None,
            start_within_s: None,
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
}
