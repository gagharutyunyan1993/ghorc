//! The line that wakes the lead (`lead-*`) for the reports of its workers, and what the lead
//! answers: `wake done` with the digest to the owner (protocol 4.10). The line goes the way of an
//! alert line (`notice`): the same session, idle, an empty input. The text of a report is never
//! typed: the line holds counts.

use std::collections::BTreeSet;
use std::sync::Mutex;

use serde_json::{Value, json};

use super::check::{Reply, check_bytes, invalid, rfc3339, to_value};
use super::core::{Core, Executor};
use super::notice::{self, LINE_CHARS, Notice, Waiting};
use super::nudge::Herdr;
use super::report::wake_at;
use super::store::*;
use crate::proto::{clip, *};

/// The first part of the key of a report line; the project follows. An alert id has no such.
const KEY: &str = "reports:";
const LEAD: &str = "lead-";
/// A report line that could not go is tried again this long after: each try starts herdr.
const RETRY_MS: u64 = 60_000;
const HEAD: &str = "[ghorc] reports: ";
const TAIL: &str = ": ghorc reports --take";
/// The digest goes at this many items, or this long after the oldest.
const DIGEST_ITEMS: usize = 8;
const DIGEST_MS: u64 = 4 * 3600 * 1000;
/// What `tell` may be; an item of the digest is cut to the same length.
const TELL_CHARS: usize = 240;
const TELL_SENTENCES: usize = 2;

/// `[ghorc] reports: 1 blocked, 2 done: ghorc reports --take`, at most `LINE_CHARS`.
fn line_of(states: &[ReportState]) -> String {
    use ReportState::*;
    const ORDER: [(ReportState, &str); 7] = [
        (Blocked, "blocked"),
        (Stuck, "stuck"),
        (NeedsInput, "needs_input"),
        (Silent, "silent"),
        (Done, "done"),
        (Checkpoint, "checkpoint"),
        (Waiting, "waiting"),
    ];
    let mut said: Vec<String> = Vec::new();
    let mut left = states.len();
    for (state, name) in ORDER {
        let n = states.iter().filter(|s| **s == state).count();
        if n == 0 {
            continue;
        }
        let mut next = said.clone();
        next.push(format!("{n} {name}"));
        let rest = left - n;
        let more = if rest > 0 { ", +999".len() } else { 0 };
        if HEAD.len() + next.join(", ").len() + more + TAIL.len() > LINE_CHARS {
            break;
        }
        (said, left) = (next, rest);
    }
    if left > 0 {
        said.push(format!("+{left}"));
    }
    format!("{HEAD}{}{TAIL}", said.join(", "))
}

/// A sentence ends at a line break, or at `.!?` with a space or nothing after it.
fn sentences(text: &str) -> usize {
    let (mut count, mut word) = (0, false);
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        let stop = matches!(c, '.' | '!' | '?' | '\u{2026}')
            && chars.peek().is_none_or(|n| n.is_whitespace());
        if stop || c == '\n' {
            count += usize::from(word);
            word = false;
        } else {
            word |= c.is_alphanumeric();
        }
    }
    count + usize::from(word)
}

/// What the alarm command reads for a message to the owner.
fn message(kind: &str, project: &str, text: &str, since: u64, count: usize) -> Value {
    json!({"kind": kind, "project": project, "message": text, "since": rfc3339(since),
           "count": count})
}

/// The message of the digest that waits; the digest is empty after it.
fn digest_of(wake: &mut WakeRow, now: u64) -> Value {
    let items = std::mem::take(&mut wake.digest);
    let text = format!("{} items\n- {}", items.len(), items.join("\n- "));
    let since = wake.digest_ms.take().unwrap_or(now);
    message("digest", &wake.project, &text, since, items.len())
}

impl<S: Store, E: Executor> Core<S, E> {
    /// Queues the lines that are due and returns the report lines that wait to be typed.
    fn queue_wakes(&mut self, now: u64) -> Result<Vec<Waiting>> {
        let mut reports = self.store.reports()?;
        reports.retain(|r| r.taken_ms.is_none());
        let sessions = self.store.sessions()?;
        // A line whose batch is taken goes away, unless its text is in the pane already.
        self.notices.retain(|(key, id), n| {
            let Some(project) = key.strip_prefix(KEY) else {
                return true;
            };
            sessions.iter().any(|s| s.info.session_id == *id)
                && (n.typed && n.shown.state == NudgeLineState::Waiting
                    || reports.iter().any(|r| r.info.project == project))
        });
        let projects: BTreeSet<String> = reports.iter().map(|r| r.info.project.clone()).collect();
        for project in projects {
            let batch: Vec<&ReportRow> = (reports.iter())
                .filter(|r| r.info.project == project)
                .collect();
            let states: Vec<ReportState> = batch.iter().map(|r| r.info.state).collect();
            let text = line_of(&states);
            let newest = batch.iter().map(|r| r.id.clone()).max().unwrap_or_default();
            let wake = self.wake_row(&project)?;
            let about = BTreeSet::from([project.clone()]);
            for s in &sessions {
                let lead = (s.info.title.as_deref()).is_some_and(|t| t.starts_with(LEAD));
                let Some(pane) = notice::pane_of(s, &sessions, &about).filter(|_| lead) else {
                    continue;
                };
                let id = &s.info.session_id;
                let key = (format!("{KEY}{project}"), id.clone());
                let had = self.notices.get_mut(&key);
                if let Some(n) = had
                    && n.shown.state == NudgeLineState::Waiting
                {
                    // The batch has grown: the line that waits says all of it.
                    if !n.typed {
                        (n.text, n.upto) = (text.clone(), newest.clone());
                        n.shown.pane = pane.to_string();
                    }
                    continue;
                }
                // What this lead has been told, by this service or the one before it.
                let said = (self.notices.get(&key).map(|n| &n.upto)).max(wake.told.get(id));
                let fresh: Vec<(ReportState, u64)> = (batch.iter())
                    .filter(|r| said.is_none_or(|t| r.id > *t))
                    .map(|r| (r.info.state, r.at_ms))
                    .collect();
                if wake_at(&fresh).is_none_or(|at| at > now) {
                    continue;
                }
                let notice = Notice {
                    shown: NudgeLine {
                        kind: NudgeLineKind::Report,
                        pane: pane.to_string(),
                        state: NudgeLineState::Waiting,
                        tries: 0,
                        error: None,
                        at: rfc3339(now),
                    },
                    text: text.clone(),
                    count: 1,
                    queued_ms: now,
                    typed: false,
                    upto: newest.clone(),
                };
                self.notices.insert(key, notice);
            }
        }
        // A lead that works, by what its hooks said, is not asked about at all.
        let working = |id: &str| {
            (sessions.iter())
                .any(|s| s.info.session_id == id && s.info.status == SessionStatus::Working)
        };
        let rested = |n: &Notice| {
            n.shown.tries == 0 && n.shown.error.is_none()
                || parse_rfc3339(&n.shown.at).is_none_or(|at| now >= at.saturating_add(RETRY_MS))
        };
        let waiting = (self.notices.iter())
            .filter(|(key, n)| {
                matches!(n.shown.kind, NudgeLineKind::Report | NudgeLineKind::Ci)
                    && n.shown.state == NudgeLineState::Waiting
                    && !working(&key.1)
                    && rested(n)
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

    /// Written before the line is typed: a restarted service does not say this batch again.
    pub(super) fn wake_told(&mut self, key: &str, session: &str, upto: &str) -> Result<()> {
        let Some(project) = key.strip_prefix(KEY) else {
            return Ok(());
        };
        let mut wake = self.wake_row(project)?;
        let live = self.store.sessions()?;
        (wake.told).retain(|id, _| live.iter().any(|s| s.info.session_id == *id));
        wake.told.insert(session.to_string(), upto.to_string());
        self.store.atomic(|s| s.put_wake(&wake))
    }

    pub(super) fn wake_done(&mut self, now: u64, a: WakeDoneArgs) -> Reply<Value> {
        self.lead_only(a.pane.as_deref())?;
        let scope = self.scope(
            a.project.as_deref(),
            a.pane.as_deref(),
            a.session_id.as_deref(),
        )?;
        let Some(project) = scope else {
            let m = "name the project: --project P, --pane or --session";
            return Err(invalid(m, "project"));
        };
        if a.reason.trim().is_empty() {
            return Err(invalid("reason is empty", "reason"));
        }
        check_bytes("reason", &a.reason, defaults::REPORT_TEXT_MAX_BYTES)?;
        if a.outcome == WakeOutcome::Tell {
            let (chars, said) = (a.reason.chars().count(), sentences(&a.reason));
            if chars > TELL_CHARS || said > TELL_SENTENCES {
                let m = format!(
                    "tell is at most {TELL_CHARS} characters and {TELL_SENTENCES} sentences: \
                     these are {chars} and {said}"
                );
                return Err(invalid(m, "reason"));
            }
        }
        let mut wake = self.wake_row(&project)?;
        if wake.open_ms.take().is_none() {
            let m = format!(
                "no open wake for {}: `ghorc reports --take` opens one",
                clip(&project)
            );
            return Err(ErrorBody::new(ErrorCode::NotFound, m));
        }
        let out = match a.outcome {
            WakeOutcome::Tell => Some(message("tell", &project, &a.reason, now, 1)),
            WakeOutcome::Digest => {
                wake.digest
                    .push(a.reason.chars().take(TELL_CHARS).collect());
                wake.digest_ms.get_or_insert(now);
                (wake.digest.len() >= DIGEST_ITEMS).then(|| digest_of(&mut wake, now))
            }
            WakeOutcome::Silent | WakeOutcome::Act => None,
        };
        self.store.atomic(|s| s.put_wake(&wake))?;
        let outcome = serde_json::to_value(a.outcome).unwrap_or_default();
        let reason: String = (a.reason.chars())
            .map(|c| if c.is_control() { ' ' } else { c })
            .collect();
        let outcome = outcome.as_str().unwrap_or("?");
        self.lines
            .push(format!("wake done {project}: {outcome}: {reason}"));
        self.outbox.extend(out);
        to_value(&WakeDoneResult { project })
    }

    /// Sends the digests whose oldest item has waited `DIGEST_MS`.
    fn flush_digests(&mut self, now: u64) -> Result<()> {
        for mut wake in self.store.wakes()? {
            if (wake.digest_ms).is_none_or(|at| now < at.saturating_add(DIGEST_MS)) {
                continue;
            }
            let out = digest_of(&mut wake, now);
            self.store.atomic(|s| s.put_wake(&wake))?;
            self.outbox.push(out);
        }
        Ok(())
    }
}

/// One round of the reports and the facts: the silent workers, the digest, the old reports, what
/// follows from the facts, then the lines,
/// typed with the core unlocked. `taken`: the panes typed into in this round already.
pub fn pass<S: Store, E: Executor>(
    core: &Mutex<Core<S, E>>,
    herdr: &dyn Herdr,
    now: u64,
    taken: &mut BTreeSet<String>,
    log: &dyn Fn(&str),
) {
    let waiting = {
        let mut c = core.lock().unwrap_or_else(|e| e.into_inner());
        (c.observe(now, false))
            .and_then(|()| c.flush_digests(now))
            .and_then(|()| c.prune_reports(now))
            .and_then(|()| c.react(now))
            .and_then(|()| c.queue_wakes(now))
    };
    match waiting {
        Ok(waiting) => notice::send(core, herdr, waiting, taken, now, log),
        Err(e) => log(&format!("reports: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use crate::daemon::store_tests::rec;
    use std::cell::RefCell;

    use super::*;
    use crate::daemon::nudge::tests::{Fake, Idle, shown};
    use crate::daemon::report::tests::{MIN, T0, core, report, session, take};
    use crate::daemon::store_memory::MemoryStore;
    use crate::daemon::store_sqlite::SqliteStore;

    const SEC: u64 = 1_000;

    fn sessions() -> Vec<SessionRow> {
        vec![
            session("s1", "lead-x", Some("p")),
            session("s2", "talk-x", Some("p2")),
            session("s3", "a1", Some("p3")),
            session("s4", "a2", Some("p4")),
        ]
    }

    fn pane(state: &str) -> Fake {
        let fake = Fake::of(vec![shown(state)]);
        *fake.screen.borrow_mut() = "\u{25cf} done\n\u{276f}\u{a0}\n".into();
        fake
    }

    fn round<S: Store>(core: &Mutex<Core<S, Idle>>, fake: &Fake, now: u64) -> Vec<String> {
        let logged = RefCell::new(Vec::new());
        pass(core, fake, now, &mut BTreeSet::new(), &|m| {
            logged.borrow_mut().push(m.to_string())
        });
        logged.into_inner()
    }

    fn say<S: Store>(core: &Mutex<Core<S, Idle>>, now: u64, id: &str, state: ReportState, t: &str) {
        report(&mut core.lock().unwrap(), now, id, state, t).unwrap();
    }

    fn memory() -> Mutex<Core<MemoryStore, Idle>> {
        Mutex::new(core(MemoryStore::new("e", 64), &sessions()))
    }

    fn typed(line: &str) -> [String; 2] {
        [
            format!("pane send-text p {line}"),
            "pane send-keys p enter".into(),
        ]
    }

    const BATCH: &str = "[ghorc] reports: 1 blocked, 2 done: ghorc reports --take";

    #[test]
    fn a_batch_is_one_line_to_the_lead_when_the_filter_says() {
        let (core, fake) = (memory(), pane("idle"));
        say(&core, T0, "s3", ReportState::Done, "a.md");
        say(&core, T0 + SEC, "s4", ReportState::Done, "b.md");
        say(&core, T0 + 2 * SEC, "s4", ReportState::Blocked, "no key");
        // The `done` ones are quiet for 15 s first: 2 s + 15 s.
        round(&core, &fake, T0 + 17 * SEC - 1);
        assert!(fake.typed().is_empty());
        round(&core, &fake, T0 + 17 * SEC);
        round(&core, &fake, T0 + 10 * MIN);
        // One line, to the lead only: not to the companion, not to a worker.
        assert_eq!(fake.typed(), typed(BATCH));
        let c = core.lock().unwrap();
        let lines = c.nudge_lines().0;
        assert_eq!(lines.len(), 1, "{lines:?}");
        let line = &lines[0];
        assert_eq!(
            (line.kind, line.state),
            (NudgeLineKind::Report, NudgeLineState::Sent)
        );
    }

    /// An attempt of `uses: ["claude"]` ends: the report is the service's own.
    fn ends(core: &Mutex<Core<MemoryStore, Idle>>, now: u64, id: &str, outcome: Outcome) {
        let mut run = rec("vids", id);
        run.uses = vec![USES_CLAUDE.to_string()];
        let store = &mut core.lock().unwrap().store;
        store.submit_run(run, None, None).unwrap();
        store.finish_run("vids", id, now, outcome).unwrap();
    }

    #[test]
    fn the_end_of_an_attempt_wakes_the_lead() {
        for (outcome, after, word) in [
            (Outcome::Succeeded, 15 * SEC, "done"),
            (Outcome::Failed { exit_code: 3 }, 20 * SEC, "blocked"),
        ] {
            let (core, fake) = (memory(), pane("idle"));
            ends(&core, T0, "r1", outcome);
            round(&core, &fake, T0 + after - 1);
            assert!(fake.typed().is_empty(), "{word}");
            round(&core, &fake, T0 + after);
            let line = format!("[ghorc] reports: 1 {word}: ghorc reports --take");
            assert_eq!(fake.typed(), typed(&line));
        }
    }

    #[test]
    fn a_working_lead_is_not_woken_and_the_line_waits_as_long_as_it_takes() {
        let (core, fake) = (memory(), pane("working"));
        say(&core, T0, "s3", ReportState::Blocked, "no key");
        for i in 0..30 {
            round(&core, &fake, T0 + 20 * SEC + i * MIN);
        }
        assert!(fake.typed().is_empty());
        let waits = core.lock().unwrap().nudge_lines().0.remove(0);
        assert_eq!(
            (waits.state, waits.tries),
            (NudgeLineState::Waiting, 30),
            "a report line is not given up"
        );
        // The batch grows while it waits: the line says all of it.
        say(&core, T0 + 30 * MIN, "s3", ReportState::Done, "a.md");
        say(&core, T0 + 30 * MIN, "s4", ReportState::Done, "b.md");
        fake.show(shown("idle"));
        round(&core, &fake, T0 + 31 * MIN);
        assert_eq!(fake.typed(), typed(BATCH));
    }

    /// Rounds as the service makes them, each 5 s for an hour from the moment the line is due.
    fn an_hour<S: Store>(core: &Mutex<Core<S, Idle>>, fake: &Fake) {
        for i in 0..720 {
            round(core, fake, T0 + 20 * SEC + i * 5 * SEC);
        }
    }

    #[test]
    fn a_lead_that_works_costs_no_herdr_call() {
        let mut rows = sessions();
        rows[0].info.status = SessionStatus::Working;
        let core = Mutex::new(core(MemoryStore::new("e", 64), &rows));
        let fake = pane("idle");
        say(&core, T0, "s3", ReportState::Blocked, "no key");
        an_hour(&core, &fake);
        assert_eq!(fake.calls(), Vec::<String>::new());
        assert_eq!(core.lock().unwrap().nudge_lines().0.len(), 1);
    }

    #[test]
    fn a_line_that_cannot_go_is_tried_once_a_minute() {
        // The hooks say idle, herdr says it works.
        let (core, fake) = (memory(), pane("working"));
        say(&core, T0, "s3", ReportState::Blocked, "no key");
        an_hour(&core, &fake);
        let gets = fake.calls();
        assert!(gets.iter().all(|c| c.starts_with("pane get")), "{gets:?}");
        assert_eq!(gets.len(), 60);
    }

    #[test]
    fn the_lead_of_another_project_is_not_woken() {
        let mut other = session("s1", "lead-y", Some("p"));
        other.info.project = Some("other".into());
        let rows = [other, session("s3", "a1", Some("p3"))];
        let core = Mutex::new(core(MemoryStore::new("e", 64), &rows));
        let fake = pane("idle");
        say(&core, T0, "s3", ReportState::Blocked, "no key");
        round(&core, &fake, T0 + MIN);
        assert_eq!(fake.calls(), Vec::<String>::new());
        assert!(core.lock().unwrap().nudge_lines().0.is_empty());
    }

    /// Looks at the store of the core at the moment the text of the line goes to the pane.
    struct Peek<'a> {
        fake: Fake,
        core: &'a Mutex<Core<MemoryStore, Idle>>,
        told: RefCell<Vec<bool>>,
    }

    impl Herdr for Peek<'_> {
        fn call(&self, args: &[&str]) -> std::result::Result<String, String> {
            if args[1] == "send-text" {
                let c = self.core.lock().unwrap();
                let wake = c.wake_row("vids").unwrap();
                self.told.borrow_mut().push(wake.told.contains_key("s1"));
            }
            self.fake.call(args)
        }
    }

    #[test]
    fn what_the_lead_is_told_is_stored_before_the_line_is_typed() {
        let core = memory();
        let peek = Peek {
            fake: pane("idle"),
            core: &core,
            told: RefCell::default(),
        };
        say(&core, T0, "s3", ReportState::Blocked, "no key");
        pass(&core, &peek, T0 + MIN, &mut BTreeSet::new(), &|_| {});
        assert_eq!(*peek.told.borrow(), [true]);
    }

    #[test]
    fn a_batch_taken_while_the_line_waits_takes_the_line_away() {
        let (core, fake) = (memory(), pane("working"));
        say(&core, T0, "s3", ReportState::Blocked, "no key");
        round(&core, &fake, T0 + MIN);
        take(&mut core.lock().unwrap(), T0 + MIN);
        fake.show(shown("idle"));
        round(&core, &fake, T0 + 2 * MIN);
        assert!(fake.typed().is_empty());
        assert!(core.lock().unwrap().nudge_lines().0.is_empty());
    }

    #[test]
    fn a_new_report_makes_a_new_line_and_a_held_one_does_not() {
        let (core, fake) = (memory(), pane("idle"));
        say(&core, T0, "s3", ReportState::Blocked, "no key");
        round(&core, &fake, T0 + MIN);
        say(&core, T0 + 2 * MIN, "s3", ReportState::Checkpoint, "half");
        round(&core, &fake, T0 + 10 * MIN);
        assert_eq!(fake.typed().len(), 2);
        say(&core, T0 + 11 * MIN, "s4", ReportState::Done, "b.md");
        round(&core, &fake, T0 + 12 * MIN);
        let second = "[ghorc] reports: 1 blocked, 1 done, 1 checkpoint: ghorc reports --take";
        assert_eq!(fake.typed()[2], format!("pane send-text p {second}"));
    }

    #[test]
    fn a_restart_keeps_the_reports_and_does_not_say_the_batch_again() {
        let dir = std::env::temp_dir().join(format!("ghorc-wake-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("ghorc.db");
        let _ = std::fs::remove_file(&db);
        let open = || SqliteStore::open(&db, 64, T0).unwrap();
        let fake = pane("idle");
        {
            let core = Mutex::new(core(open(), &sessions()));
            say(&core, T0, "s3", ReportState::Blocked, "no key");
            round(&core, &fake, T0 + MIN);
            assert_eq!(fake.typed().len(), 2);
        }
        let core = Mutex::new(core(open(), &[]));
        let waits = core.lock().unwrap().reports_status(T0 + 2 * MIN).unwrap();
        assert_eq!(waits.unwrap().pending, 1);
        round(&core, &fake, T0 + 3 * MIN);
        assert_eq!(fake.typed().len(), 2, "the batch was said twice");
        say(&core, T0 + 4 * MIN, "s4", ReportState::Stuck, "loop");
        round(&core, &fake, T0 + 5 * MIN);
        assert_eq!(fake.typed().len(), 4);
        drop(core);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn with_screen_act_off_no_key_goes() {
        let (core, fake) = (memory(), pane("idle"));
        core.lock().unwrap().screen.screen_act = false;
        say(&core, T0, "s3", ReportState::Blocked, "no key");
        let logged = round(&core, &fake, T0 + MIN);
        assert!(fake.typed().is_empty());
        assert!(
            logged.iter().any(|m| m.contains("would type the line")),
            "{logged:?}"
        );
        assert!(round(&core, &fake, T0 + 2 * MIN).is_empty());
        core.lock().unwrap().screen.screen_act = true;
        round(&core, &fake, T0 + 3 * MIN);
        assert_eq!(fake.typed().len(), 2);
    }

    #[test]
    fn a_lead_that_has_sent_its_handoff_is_not_woken() {
        let dir = std::env::temp_dir().join(format!("ghorc-wake-handoff-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = "status: SENT\nold_session_id: s1\n";
        std::fs::write(dir.join("HANDOFF.md"), file).unwrap();
        let mut lead = session("s1", "lead-x", Some("p"));
        lead.info.cwd = dir.display().to_string();
        lead.prompt_ms = Some(1);
        let rows = [lead, session("s3", "a1", Some("p3"))];
        let core = Mutex::new(core(MemoryStore::new("e", 64), &rows));
        let fake = pane("idle");
        say(&core, T0, "s3", ReportState::Blocked, "no key");
        let logged = round(&core, &fake, T0 + MIN);
        let _ = std::fs::remove_dir_all(&dir);
        assert!(logged[0].contains("handoff"), "{logged:?}");
        assert!(fake.typed().is_empty());
    }

    fn done(
        c: &mut Core<MemoryStore, Idle>,
        now: u64,
        outcome: WakeOutcome,
        reason: &str,
    ) -> Reply<Value> {
        let a = WakeDoneArgs {
            outcome,
            reason: reason.into(),
            project: Some("vids".into()),
            pane: None,
            session_id: None,
        };
        c.wake_done(now, a)
    }

    /// A report taken: there is an open wake after it.
    fn wake(c: &mut Core<MemoryStore, Idle>, now: u64, n: u32) {
        report(c, now, "s3", ReportState::Done, &format!("{n}.md")).unwrap();
        take(c, now);
    }

    #[test]
    fn tell_is_two_short_sentences_at_most() {
        let core = memory();
        let mut c = core.lock().unwrap();
        let e = done(&mut c, T0, WakeOutcome::Act, "nothing is open").unwrap_err();
        assert_eq!(e.code, ErrorCode::NotFound);
        wake(&mut c, T0, 1);
        for text in [
            "x".repeat(241),
            "One. Two. Three.".into(),
            "One?\nTwo!\nThree".into(),
        ] {
            let e = done(&mut c, T0, WakeOutcome::Tell, &text).unwrap_err();
            assert_eq!(e.code, ErrorCode::InvalidRequest, "{text}");
        }
        assert!(c.outbox.is_empty());
        // Refused ones leave the wake open. 240 characters of two sentences go.
        let text = format!("v2.0.13 is ready. {}?", "y".repeat(221));
        assert_eq!(text.chars().count(), 240);
        done(&mut c, T0 + MIN, WakeOutcome::Tell, &text).unwrap();
        assert_eq!(c.outbox.len(), 1);
        assert_eq!(
            (&c.outbox[0]["kind"], &c.outbox[0]["message"]),
            (&json!("tell"), &json!(text))
        );
        assert_eq!(c.reports_status(T0 + MIN).unwrap(), None);
        // `silent` and `act` send nothing.
        for (n, outcome) in [(2, WakeOutcome::Silent), (3, WakeOutcome::Act)] {
            wake(&mut c, T0 + MIN, n);
            done(&mut c, T0 + MIN, outcome, "read").unwrap();
        }
        assert_eq!(c.outbox.len(), 1);
        assert!(c.lines.iter().any(|l| l == "wake done vids: silent: read"));
    }

    #[test]
    fn a_digest_goes_at_the_eighth_item_or_after_four_hours() {
        let core = memory();
        {
            let mut c = core.lock().unwrap();
            for n in 1..=8 {
                assert!(c.outbox.is_empty(), "{n}");
                wake(&mut c, T0, n);
                done(&mut c, T0, WakeOutcome::Digest, &format!("item {n}")).unwrap();
            }
            assert_eq!(c.outbox.len(), 1);
            let sent = c.outbox.remove(0);
            assert_eq!(
                (&sent["kind"], &sent["count"]),
                (&json!("digest"), &json!(8))
            );
            let message = sent["message"].as_str().unwrap();
            assert!(message.starts_with("8 items\n- item 1\n"), "{message}");
            wake(&mut c, T0, 9);
            done(&mut c, T0 + MIN, WakeOutcome::Digest, "item 9").unwrap();
        }
        let fake = pane("working");
        round(&core, &fake, T0 + MIN + DIGEST_MS - 1);
        assert!(core.lock().unwrap().outbox.is_empty());
        round(&core, &fake, T0 + MIN + DIGEST_MS);
        round(&core, &fake, T0 + 2 * MIN + DIGEST_MS);
        let c = core.lock().unwrap();
        assert_eq!(c.outbox.len(), 1);
        assert_eq!(c.outbox[0]["message"], "1 items\n- item 9");
    }

    #[test]
    fn a_line_is_short_and_sentences_are_counted() {
        use ReportState::*;
        let all = [
            Blocked, Stuck, NeedsInput, Silent, Done, Checkpoint, Waiting,
        ];
        let many: Vec<ReportState> = all.iter().flat_map(|&s| [s; 40]).collect();
        let line = line_of(&many);
        assert!(line.len() <= LINE_CHARS, "{line}");
        assert!(line.starts_with("[ghorc] reports: 40 blocked, "), "{line}");
        assert!(line.ends_with(TAIL) && line.contains(", +"), "{line}");
        for (text, want) in [
            ("", 0),
            ("one", 1),
            ("v2.0.13 is out.", 1),
            ("One. Two!", 2),
            ("Wait... what?", 2),
            ("a\n\nb\nc", 3),
        ] {
            assert_eq!(sentences(text), want, "{text:?}");
        }
    }
}
