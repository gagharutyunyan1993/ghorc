//! The ladder of a silent worker (protocol 4.15, `ladder`).

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Mutex;

use super::check::now_ms;
use super::core::Core;
use super::holds::SubLimit;
use super::ladder::{self, When};
use super::notice::Notice;
use super::nudge::tests::{Fake, Idle, row, shown};
use super::nudge::{self, Herdr};
use super::report::tests::{MIN, T0, core, report};
use super::store::*;
use super::store_memory::MemoryStore;
use super::storm::Quarantine;
use crate::proto::*;

const SEC: u64 = 1_000;
const FIRST: u64 = 90 * SEC;
const HOUR: u64 = 60 * MIN;
const EMPTY: &str = "● done\n❯\u{a0}\n";

type Tested = Mutex<Core<MemoryStore, Idle>>;

/// A report of the hooks of worker `s1` in pane `p`.
fn hooked(c: &mut Core<MemoryStore, Idle>, now: u64, event: &str) {
    hook_of(c, now, ("s1", "w-a1", "p"), event);
}

fn hook_of(
    c: &mut Core<MemoryStore, Idle>,
    now: u64,
    (id, title, pane): (&str, &str, &str),
    event: &str,
) {
    let status = match event {
        "UserPromptSubmit" => SessionStatus::Working,
        "StopFailure" => SessionStatus::Error,
        "PermissionRequest" => SessionStatus::WaitingPermission,
        _ => SessionStatus::Idle,
    };
    let a = SessionArgs {
        session_id: id.into(),
        cwd: "C:/w".into(),
        project: Some("vids".into()),
        title: Some(title.into()),
        pane: Some(pane.into()),
        terminal: None,
        status,
        hook_event: Some(event.into()),
        message: (event == "StopFailure").then(|| "rate_limit".into()),
        claude_pid: None,
        claude_created_at: None,
    };
    c.session(now, a).unwrap();
}

/// A core in `mode` whose worker had a turn of 30 s and stopped at `T0`.
fn stopped(mode: u64) -> (Tested, Fake) {
    let mut c = core(MemoryStore::new("e", 256), &[]);
    c.opts.ladder = mode;
    hooked(&mut c, T0 - 30 * SEC, "UserPromptSubmit");
    hooked(&mut c, T0, "Stop");
    let fake = Fake::of(vec![shown("idle")]);
    *fake.screen.borrow_mut() = EMPTY.into();
    (Mutex::new(c), fake)
}

fn round_on(core: &Tested, herdr: &dyn Herdr, now: u64) -> Vec<String> {
    let logged = RefCell::new(Vec::new());
    let (mut taken, mut said) = (BTreeSet::new(), BTreeMap::new());
    ladder::pass(core, herdr, now, &mut taken, &mut said, &|m| {
        logged.borrow_mut().push(m.to_string())
    });
    logged.into_inner()
}

fn round(core: &Tested, fake: &Fake, now: u64) -> Vec<String> {
    round_on(core, fake, now)
}

fn text(step: u32) -> String {
    ladder::line_of(step)
}

/// The steps whose line has been typed, in the order of typing.
fn lines(fake: &Fake) -> Vec<String> {
    let all = fake.typed().into_iter();
    all.filter_map(|c| c.strip_prefix("pane send-text p ").map(str::to_string))
        .collect()
}

fn ladder_of(core: &Tested) -> Option<LadderRow> {
    let c = core.lock().unwrap();
    c.store.session("s1").unwrap().unwrap().ladder
}

fn events(core: &Tested) -> Vec<(u32, LadderAction)> {
    let c = core.lock().unwrap();
    let all = c.store.events_after(0, 1000).unwrap().into_iter();
    all.filter_map(|e| match e.body {
        EventBody::LadderStep { step, action, .. } => Some((step, action)),
        _ => None,
    })
    .collect()
}

fn silents(core: &Tested) -> usize {
    let c = core.lock().unwrap();
    let all = c.store.reports().unwrap().into_iter();
    all.filter(|r| r.info.state == ReportState::Silent).count()
}

fn say(core: &Tested, now: u64, state: ReportState) {
    let mut c = core.lock().unwrap();
    report(&mut c, now, "s1", state, "x").unwrap();
}

fn holds(core: &Tested, change: impl FnOnce(&mut super::holds::Holds)) {
    core.lock().unwrap().edit_holds(change).unwrap();
}

#[test]
fn the_line_is_short() {
    assert!(text(24).chars().count() <= super::notice::LINE_CHARS);
    assert!(text(7).contains("ladder 7:"));
    assert!(text(1).contains("ghorc report"));
}

#[test]
fn the_steps_double_up_to_an_hour_and_stop_at_the_most() {
    let (core, fake) = stopped(2);
    let mut sent = Vec::new();
    // A look every half minute for six hours, as far as the worker says nothing.
    for tick in 0..720 {
        let now = T0 + tick * 30 * SEC;
        let before = lines(&fake).len();
        round(&core, &fake, now);
        if lines(&fake).len() > before {
            sent.push((now - T0) / (30 * SEC));
        }
    }
    let halves: Vec<u64> = [3, 9, 21, 45, 93, 189, 309, 429].into();
    assert_eq!(sent, halves);
    let want: Vec<String> = (1..=8).map(text).collect();
    assert_eq!(lines(&fake), want);
    let l = ladder_of(&core).unwrap();
    assert!(l.exhausted && !l.would);
    let mut c = core.lock().unwrap();
    c.watch_alerts(T0 + 6 * HOUR).unwrap();
    let rung: Vec<String> = (c.store.alerts().unwrap().into_iter())
        .filter(|a| a.kind == AlertKind::LadderExhausted)
        .map(|a| a.id)
        .collect();
    assert_eq!(rung, ["ladder_exhausted:s1"]);
    drop(c);
    let exhausted = |e: &(u32, LadderAction)| e.1 == LadderAction::Exhausted;
    assert_eq!(events(&core).iter().filter(|e| exhausted(e)).count(), 1);
    assert_eq!(silents(&core), 1);
}

#[test]
fn a_report_a_long_turn_and_a_late_prompt_are_progress() {
    // The third thing that happens after the first line, and whether the count starts over.
    for case in [
        "report",
        "checkpoint",
        "long turn",
        "long stop",
        "prompt",
        "echo",
    ] {
        let (core, fake) = stopped(2);
        round(&core, &fake, T0 + FIRST);
        let sent = T0 + FIRST;
        match case {
            "report" => say(&core, sent + 5 * SEC, ReportState::Done),
            "checkpoint" => say(&core, sent + 5 * SEC, ReportState::Checkpoint),
            "long turn" => {
                let mut c = core.lock().unwrap();
                hooked(&mut c, sent + SEC, "UserPromptSubmit");
                drop(c);
                round(&core, &fake, sent + 11 * MIN);
                assert_eq!(ladder_of(&core), None, "while it still works");
                hooked(&mut core.lock().unwrap(), sent + 12 * MIN, "Stop");
            }
            "long stop" => {
                let mut c = core.lock().unwrap();
                hooked(&mut c, sent + SEC, "UserPromptSubmit");
                hooked(&mut c, sent + 12 * MIN, "Stop");
            }
            "prompt" => hooked(
                &mut core.lock().unwrap(),
                sent + 61 * SEC,
                "UserPromptSubmit",
            ),
            _ => hooked(
                &mut core.lock().unwrap(),
                sent + 59 * SEC,
                "UserPromptSubmit",
            ),
        }
        let steps = ladder_of(&core).map_or(0, |l| l.step);
        assert_eq!(steps, u32::from(case == "echo"), "{case}");
        let reset = (1, LadderAction::Reset);
        assert_eq!(events(&core).contains(&reset), case != "echo", "{case}");
    }
}

#[test]
fn the_line_coming_back_as_a_prompt_does_not_drop_the_first_step() {
    /// The hook of the worker runs as soon as Enter is pressed, before the step is written.
    struct Echoing<'a>(&'a Tested, Fake);
    impl Herdr for Echoing<'_> {
        fn call(&self, args: &[&str]) -> std::result::Result<String, String> {
            let said = self.1.call(args);
            if args[1] == "send-keys" {
                let now = T0 + FIRST + SEC;
                hooked(&mut self.0.lock().unwrap(), now, "UserPromptSubmit");
            }
            said
        }
    }
    let (core, fake) = stopped(2);
    let echo = Echoing(&core, fake);
    round_on(&core, &echo, T0 + FIRST);
    // It answers for a minute and stops with nothing said: the next step, not the first again.
    hooked(&mut core.lock().unwrap(), T0 + 3 * MIN, "Stop");
    round_on(&core, &echo, T0 + 3 * MIN + FIRST - SEC);
    assert_eq!(lines(&echo.1), [text(1)]);
    round_on(&core, &echo, T0 + 5 * MIN);
    assert_eq!(lines(&echo.1), [text(1), text(2)]);
}

#[test]
fn a_word_of_the_worker_closes_the_turn_but_a_checkpoint_does_not() {
    use ReportState::*;
    for (state, closes) in [
        (Done, true),
        (NeedsInput, true),
        (Stuck, true),
        (Blocked, true),
        (Waiting, true),
        (Checkpoint, false),
    ] {
        // Said during the turn, then its `Stop`.
        let mut c = core(MemoryStore::new("e", 64), &[]);
        c.opts.ladder = 2;
        hooked(&mut c, T0, "UserPromptSubmit");
        report(&mut c, T0 + SEC, "s1", state, "x").unwrap();
        hooked(&mut c, T0 + 20 * MIN, "Stop");
        let core = Mutex::new(c);
        let fake = Fake::of(vec![shown("idle")]);
        *fake.screen.borrow_mut() = EMPTY.into();
        round(&core, &fake, T0 + 30 * MIN);
        assert_eq!(lines(&fake).is_empty(), closes, "{state:?}");
    }
    // Said after the `Stop`, before the line is due.
    let (core, fake) = stopped(2);
    say(&core, T0 + SEC, Done);
    round(&core, &fake, T0 + HOUR);
    assert!(lines(&fake).is_empty());
}

#[test]
fn a_session_that_waits_for_a_permission_gets_no_line() {
    let (core, fake) = stopped(2);
    hooked(&mut core.lock().unwrap(), T0 + SEC, "PermissionRequest");
    round(&core, &fake, T0 + HOUR);
    assert!(lines(&fake).is_empty());
}

#[test]
fn only_a_worker_has_a_ladder() {
    let mut c = core(MemoryStore::new("e", 64), &[]);
    c.opts.ladder = 2;
    for (id, title, pane) in [
        ("s1", "lead-x", "p1"),
        ("s2", "talk-x", "p2"),
        ("s3", "p3", "p3"),
        ("s4", "w-a1", "p4"),
    ] {
        hook_of(&mut c, T0, (id, title, pane), "UserPromptSubmit");
        hook_of(&mut c, T0 + SEC, (id, title, pane), "Stop");
    }
    let laddered: Vec<String> = (c.store.sessions().unwrap().into_iter())
        .filter(|s| s.ladder.is_some())
        .map(|s| s.info.session_id)
        .collect();
    assert_eq!(laddered, ["s4"]);
}

#[test]
fn nothing_goes_and_nothing_counts_while_the_machine_is_held() {
    type Hold = fn(&mut super::holds::Holds, bool);
    let held: [(&str, Hold); 4] = [
        ("breaker", |h, on| h.herdr.since_ms = on.then_some(T0)),
        ("limit", |h, on| {
            h.limit = on.then_some(SubLimit {
                until_ms: T0 + 24 * HOUR,
                source: ResetSource::Screen,
            })
        }),
        ("episode", |h, on| {
            if on {
                h.refusal("a", T0);
                h.refusal("b", T0);
            } else {
                h.episode = None;
            }
        }),
        ("quarantine", |h, on| {
            h.storm.quarantine.clear();
            let q = Quarantine {
                since_ms: T0,
                until_ms: T0 + 24 * HOUR,
                project: None,
                held: false,
            };
            if on {
                h.storm.quarantine.insert("w-a1".into(), q);
            }
        }),
    ];
    for (what, hold) in held {
        let (core, fake) = stopped(2);
        holds(&core, |h| hold(h, true));
        for tick in 0..60 {
            round(&core, &fake, T0 + tick * MIN);
        }
        assert!(
            lines(&fake).is_empty() && events(&core).is_empty(),
            "{what}"
        );
        let shown = core.lock().unwrap().status(T0 + HOUR).unwrap();
        assert_eq!(shown["sessions"][0]["ladder"]["state"], "frozen", "{what}");
        holds(&core, |h| hold(h, false));
        let released = T0 + HOUR;
        round(&core, &fake, released);
        round(&core, &fake, released + FIRST - SEC);
        assert!(lines(&fake).is_empty(), "{what}: at once");
        round(&core, &fake, released + FIRST);
        assert_eq!(lines(&fake), [text(1)], "{what}");
        assert_eq!(silents(&core), 0, "{what}");
    }
}

#[test]
fn a_restart_gives_one_line_of_an_overdue_ladder() {
    let (core, fake) = stopped(2);
    let start = T0 + 5 * HOUR;
    core.lock().unwrap().started_ms = start;
    round(&core, &fake, start);
    round(&core, &fake, start + FIRST - SEC);
    assert!(lines(&fake).is_empty(), "not at once");
    for tick in 0..6 {
        round(&core, &fake, start + FIRST + tick * 30 * SEC);
    }
    assert_eq!(lines(&fake), [text(1)]);
}

#[test]
fn the_row_of_a_session_reads_with_the_ladder_and_without_it() {
    let (core, _) = stopped(2);
    let saved = core.lock().unwrap().store.session("s1").unwrap().unwrap();
    let mut json = serde_json::to_value(&saved).unwrap();
    let read: SessionRow = serde_json::from_value(json.clone()).unwrap();
    assert_eq!(read, saved);
    // A base of 2.0.16, or of the package before this one.
    json.as_object_mut().unwrap().remove("ladder");
    let old: SessionRow = serde_json::from_value(json.clone()).unwrap();
    assert_eq!(old.ladder, None);
    json["ladder"] = serde_json::json!({"since_ms": 1, "step": 2, "due_ms": 3});
    let some: SessionRow = serde_json::from_value(json).unwrap();
    assert_eq!(some.ladder.unwrap().step, 2);
}

#[test]
fn mode_one_only_says_and_mode_zero_is_silent_about_it() {
    for (mode, off, unverified) in [(1, false, false), (2, true, false), (2, false, true)] {
        let (core, fake) = stopped(mode);
        core.lock().unwrap().screen.screen_act = !off;
        if unverified {
            holds(&core, |h| h.herdr.version = Some("0.0.0-new".into()));
        }
        let mut logged = Vec::new();
        for tick in 0..50 {
            let now = T0 + tick * 30 * SEC;
            logged.extend(round(&core, &fake, now));
            // The old 10 minute rule stays.
            core.lock().unwrap().observe(now, false).unwrap();
        }
        assert!(fake.calls().is_empty(), "{mode} {off} {unverified}");
        let would = |n| (n, LadderAction::Would);
        assert_eq!(events(&core), [would(1), would(2), would(3), would(4)]);
        assert!(
            logged[0].contains("would type the line, step 1"),
            "{logged:?}"
        );
        assert_eq!(silents(&core), 1);
        let c = core.lock().unwrap();
        assert!(c.store.reports().unwrap()[0].info.text.contains("10 min"));
    }
    let (core, fake) = stopped(0);
    round(&core, &fake, T0 + HOUR);
    assert!(fake.calls().is_empty() && events(&core).is_empty());
    assert_eq!(ladder_of(&core), None);
}

#[test]
fn a_ladder_that_is_switched_off_is_dropped() {
    let (core, fake) = stopped(1);
    core.lock().unwrap().opts.ladder = 0;
    round(&core, &fake, T0 + HOUR);
    assert_eq!(ladder_of(&core), None);
    assert!(events(&core).is_empty());
}

#[test]
fn steps_that_only_were_counted_start_over_when_lines_go() {
    let (core, fake) = stopped(1);
    round(&core, &fake, T0 + FIRST);
    core.lock().unwrap().opts.ladder = 2;
    round(&core, &fake, T0 + HOUR);
    assert!(lines(&fake).is_empty());
    round(&core, &fake, T0 + HOUR + FIRST);
    assert_eq!(lines(&fake), [text(1)]);
}

/// A look every half minute, with the old 10 minute rule, from `from` to `to`.
fn run(core: &Tested, fake: &Fake, from: u64, to: u64) {
    for tick in 0..(to - from) / (30 * SEC) {
        let now = T0 + from + tick * 30 * SEC;
        round(core, fake, now);
        core.lock().unwrap().observe(now, false).unwrap();
    }
}

fn press(core: &Tested, on: bool) {
    core.lock().unwrap().screen.screen_act = on;
}

#[test]
fn a_while_as_mode_one_gives_no_line_over_the_most_and_no_second_silent() {
    // (lines before it, the lines in all): the would-steps count only after a typed line.
    for (before, in_all) in [(12 * MIN, 7), (0, 8)] {
        let (core, fake) = stopped(2);
        run(&core, &fake, 0, before);
        press(&core, false);
        // The old rule tells the lead at 10 minutes, the would-steps go on.
        run(&core, &fake, before, 23 * MIN);
        assert_eq!(silents(&core), 1, "{before}");
        press(&core, true);
        run(&core, &fake, 23 * MIN, 10 * HOUR);
        assert_eq!(lines(&fake).len(), in_all, "{before}");
        assert_eq!(silents(&core), 1, "{before}");
    }
}

#[test]
fn what_the_ladder_has_told_stays_over_a_while_as_mode_one() {
    // A draft: nothing is typed and the ladder itself tells the lead.
    let (core, fake) = stopped(2);
    *fake.screen.borrow_mut() = "❯ my draft\n".into();
    round(&core, &fake, T0 + FIRST);
    round(&core, &fake, T0 + FIRST + 10 * MIN);
    assert_eq!(silents(&core), 1);
    press(&core, false);
    round(&core, &fake, T0 + 13 * MIN);
    press(&core, true);
    *fake.screen.borrow_mut() = EMPTY.into();
    run(&core, &fake, 14 * MIN, 2 * HOUR);
    assert!(!lines(&fake).is_empty());
    assert_eq!(silents(&core), 1);
}

#[test]
fn the_old_rule_does_not_tell_again_of_a_turn_that_answered_a_line() {
    let (core, fake) = stopped(2);
    run(&core, &fake, 0, 23 * MIN);
    assert_eq!((lines(&fake).len(), silents(&core)), (4, 1));
    // The fourth line comes back as a prompt, and its turn ends with nothing said.
    let sent = T0 + 22 * MIN + 30 * SEC;
    hooked(&mut core.lock().unwrap(), sent + SEC, "UserPromptSubmit");
    hooked(&mut core.lock().unwrap(), sent + 2 * SEC, "Stop");
    press(&core, false);
    core.lock()
        .unwrap()
        .observe(sent + 11 * MIN, false)
        .unwrap();
    assert_eq!(silents(&core), 1);
}

#[test]
fn a_ladder_spent_while_as_mode_one_stays_spent() {
    // Only would-steps: no line in this turn and no alarm.
    let (core, fake) = stopped(1);
    core.lock().unwrap().opts.ladder_max = 1;
    round(&core, &fake, T0 + FIRST);
    core.lock().unwrap().opts.ladder = 2;
    core.lock().unwrap().opts.ladder_max = 8;
    run(&core, &fake, HOUR, 2 * HOUR);
    assert!(lines(&fake).is_empty());
    core.lock().unwrap().watch_alerts(T0 + 2 * HOUR).unwrap();
    assert!(core.lock().unwrap().store.alerts().unwrap().is_empty());

    // The last step is a would one, after a typed line: the alarm rings all the same.
    let (core, fake) = stopped(2);
    core.lock().unwrap().opts.ladder_max = 2;
    round(&core, &fake, T0 + FIRST);
    press(&core, false);
    round(&core, &fake, T0 + HOUR);
    press(&core, true);
    run(&core, &fake, 2 * HOUR, 3 * HOUR);
    assert_eq!(lines(&fake), [text(1)]);
    core.lock().unwrap().watch_alerts(T0 + 3 * HOUR).unwrap();
    assert_eq!(core.lock().unwrap().store.alerts().unwrap().len(), 1);
}

#[test]
fn a_prompt_soon_after_a_would_step_is_progress() {
    let (core, fake) = stopped(1);
    round(&core, &fake, T0 + FIRST);
    let now = T0 + FIRST + 10 * SEC;
    hooked(&mut core.lock().unwrap(), now, "UserPromptSubmit");
    assert_eq!(ladder_of(&core), None);
    assert!(events(&core).contains(&(1, LadderAction::Reset)));
}

#[test]
fn an_enter_that_fails_moves_no_step_time_and_its_prompt_is_still_the_echo() {
    let (core, fake) = stopped(2);
    *fake.broken.borrow_mut() = Some("pane send-keys");
    round(&core, &fake, T0 + FIRST);
    *fake.screen.borrow_mut() = format!("❯ {}\n", text(1));
    round(&core, &fake, T0 + FIRST + MIN);
    assert_eq!(ladder_of(&core).unwrap().last_ms, None);
    // Someone presses Enter for it: the line comes back.
    let now = T0 + FIRST + MIN + 10 * SEC;
    hooked(&mut core.lock().unwrap(), now, "UserPromptSubmit");
    assert!(ladder_of(&core).is_some());
}

#[test]
fn in_mode_two_silent_waits_for_the_fourth_step() {
    let (core, fake) = stopped(2);
    let due = T0 + 22 * MIN + 30 * SEC;
    for tick in 0..50 {
        let now = T0 + tick * 30 * SEC;
        round(&core, &fake, now);
        core.lock().unwrap().observe(now, false).unwrap();
        assert_eq!(
            silents(&core),
            usize::from(now >= due),
            "{}",
            (now - T0) / SEC
        );
    }
    assert_eq!(lines(&fake).len(), 4);
    let steps = events(&core);
    assert!(steps.contains(&(3, LadderAction::Escalate)), "{steps:?}");
    let c = core.lock().unwrap();
    let report = &c.store.reports().unwrap()[0].info;
    assert_eq!(report.text, "no report after 3 ladder lines");
    assert_eq!(report.project, "vids");
}

#[test]
fn a_short_ladder_still_tells_the_lead() {
    let (core, fake) = stopped(2);
    core.lock().unwrap().opts.ladder_max = 2;
    for tick in 0..40 {
        round(&core, &fake, T0 + tick * 30 * SEC);
    }
    assert_eq!(lines(&fake).len(), 2);
    assert_eq!(silents(&core), 1);
}

#[test]
fn a_draft_waits_at_no_cost_of_a_step_and_the_lead_is_told_after_ten_minutes() {
    let (core, fake) = stopped(2);
    *fake.screen.borrow_mut() = "❯ my draft\n".into();
    round(&core, &fake, T0 + FIRST);
    round(&core, &fake, T0 + FIRST + 9 * MIN);
    assert_eq!(ladder_of(&core).unwrap().step, 0);
    assert_eq!(silents(&core), 0);
    round(&core, &fake, T0 + FIRST + 10 * MIN);
    assert_eq!(silents(&core), 1);
    assert!(fake.typed().is_empty());
    *fake.screen.borrow_mut() = EMPTY.into();
    round(&core, &fake, T0 + 13 * MIN);
    assert_eq!(lines(&fake), [text(1)]);
}

#[test]
fn another_session_a_busy_pane_or_a_failing_herdr_is_no_step() {
    for why in ["other", "working", "get", "send-text"] {
        let (core, fake) = stopped(2);
        match why {
            "other" => {
                let mut other = shown("idle");
                other["agent_session"]["value"] = "s2".into();
                fake.show(other);
            }
            "working" => fake.show(shown("working")),
            "get" => *fake.broken.borrow_mut() = Some("pane get"),
            _ => *fake.broken.borrow_mut() = Some("pane send-text"),
        }
        let logged = round(&core, &fake, T0 + FIRST);
        assert_eq!(logged.len(), 1, "{why}: {logged:?}");
        assert!(fake.typed().is_empty(), "{why}");
        assert_eq!(ladder_of(&core).unwrap().step, 0, "{why}");
        assert!(events(&core).is_empty(), "{why}");
        fake.show(shown("idle"));
        *fake.broken.borrow_mut() = None;
        round(&core, &fake, T0 + FIRST + MIN);
        assert_eq!(lines(&fake), [text(1)], "{why}");
    }
}

#[test]
fn a_missing_enter_is_pressed_alone_and_the_step_counts_once() {
    let (core, fake) = stopped(2);
    *fake.broken.borrow_mut() = Some("pane send-keys");
    round(&core, &fake, T0 + FIRST);
    assert_eq!(ladder_of(&core).unwrap().step, 0);
    *fake.broken.borrow_mut() = None;
    *fake.screen.borrow_mut() = format!("❯ {}\n", text(1));
    round(&core, &fake, T0 + FIRST + MIN);
    let typed = [
        format!("pane send-text p {}", text(1)),
        "pane send-keys p enter".into(),
    ];
    assert_eq!(fake.typed(), typed);
    assert_eq!(ladder_of(&core).unwrap().step, 1);
    assert_eq!(events(&core), [(1, LadderAction::Nudge)]);
}

#[test]
fn no_line_into_a_pane_that_waits_for_another_line() {
    let (core, fake) = stopped(2);
    let a = ExpectArgs {
        pane: "p".into(),
        cwd: "C:/w".into(),
        title: "w-a2".into(),
        session_id: None,
        ttl_s: None,
    };
    core.lock().unwrap().expect(T0 + SEC, a).unwrap();
    round(&core, &fake, T0 + FIRST);
    assert!(fake.calls().is_empty(), "an expected session");
    assert_eq!(ladder_of(&core).unwrap().step, 0);

    // An alert line has its text in the pane and waits for Enter.
    let (core, fake) = stopped(2);
    let notice = Notice {
        shown: NudgeLine {
            kind: NudgeLineKind::Alert,
            pane: "p".into(),
            state: NudgeLineState::Waiting,
            tries: 1,
            error: None,
            at: super::check::rfc3339(T0),
        },
        text: "[ghorc] x".into(),
        count: 1,
        queued_ms: T0,
        upto: String::new(),
        typed: true,
    };
    let key = ("engine_idle:vids".to_string(), "s9".to_string());
    core.lock().unwrap().notices.insert(key, notice);
    round(&core, &fake, T0 + FIRST);
    assert!(fake.calls().is_empty(), "an alert line");
}

#[test]
fn a_report_that_comes_while_the_line_goes_is_not_written_over() {
    /// The worker says `done` as the Enter is pressed.
    struct Reporting<'a>(&'a Tested, Fake);
    impl Herdr for Reporting<'_> {
        fn call(&self, args: &[&str]) -> std::result::Result<String, String> {
            let said = self.1.call(args);
            if args[1] == "send-keys" {
                say(self.0, T0 + FIRST + SEC, ReportState::Done);
            }
            said
        }
    }
    let (core, fake) = stopped(2);
    round_on(&core, &Reporting(&core, fake), T0 + FIRST);
    let l = ladder_of(&core).unwrap();
    assert!(l.closed && l.step == 0, "{l:?}");
    assert!(events(&core).is_empty());
}

/// A lead and a worker of one pane, both due by the real clock: the lead has handed over.
fn one_pane(dir: &std::path::Path) -> (Tested, Fake, u64) {
    std::fs::create_dir_all(dir).unwrap();
    let file = "status: SENT\nold_session_id: s1\n";
    std::fs::write(dir.join("HANDOFF.md"), file).unwrap();
    let now = now_ms();
    let mut lead = row("s1", SessionStatus::Idle, 0);
    lead.info.title = Some("lead-x".into());
    lead.info.pane = Some("p".into());
    lead.info.cwd = dir.display().to_string();
    (lead.last_ms, lead.prompt_ms) = (now - 11 * MIN, Some(now - HOUR));
    // The same moment: neither is taken to have left the pane to the other.
    let mut worker = lead.clone();
    worker.info.session_id = "w1".into();
    worker.info.title = Some("w-a1".into());
    worker.info.project = Some("vids".into());
    worker.info.cwd = "C:/w".into();
    worker.ladder = Some(LadderRow {
        due_ms: now - 9 * MIN,
        ..LadderRow::default()
    });
    let mut c = core(MemoryStore::new("e", 64), &[lead, worker]);
    (c.opts.ladder, c.started_ms) = (2, 0);
    let fake = Fake::of(vec![shown("idle")]);
    *fake.screen.borrow_mut() = EMPTY.into();
    (Mutex::new(c), fake, now)
}

fn nudged(core: &Tested, fake: &Fake) -> BTreeSet<String> {
    let mut said = BTreeMap::new();
    nudge::pass(core, fake, &|| {}, &mut said, &|_| {})
}

#[test]
fn a_nudge_and_a_line_of_the_ladder_do_not_share_a_round_in_one_pane() {
    let dir = std::env::temp_dir().join(format!("ghorc-ladder-{}", std::process::id()));
    let (core, fake, now) = one_pane(&dir.join("first"));
    let mut taken = nudged(&core, &fake);
    assert!(taken.contains("p"));
    let before = fake.typed();
    let mut worker = shown("idle");
    worker["agent_session"]["value"] = "w1".into();
    fake.show(worker.clone());
    // The second line of the nudge still waits for the pane.
    round(&core, &fake, now);
    assert_eq!(
        fake.typed(),
        before,
        "into a pane that waits for a second line"
    );
    core.lock().unwrap().followups.clear();
    let mut said = BTreeMap::new();
    ladder::pass(&core, &fake, now, &mut taken, &mut said, &|_| {});
    assert_eq!(fake.typed(), before, "into a pane typed into in this round");
    round(&core, &fake, now);
    assert_eq!(lines(&fake).last(), Some(&text(1)), "nothing else holds it");

    // The other way: a line of the ladder waits for its Enter.
    let (core, fake, now) = one_pane(&dir.join("second"));
    fake.show(worker);
    *fake.broken.borrow_mut() = Some("pane send-keys");
    round(&core, &fake, now);
    assert_eq!(lines(&fake), [text(1)]);
    *fake.broken.borrow_mut() = None;
    fake.show(shown("idle"));
    assert!(
        nudged(&core, &fake).is_empty(),
        "/clear typed into the line"
    );
    core.lock().unwrap().ladder_typed.clear();
    assert!(nudged(&core, &fake).contains("p"), "nothing else holds it");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn status_shows_the_step_and_when_the_next_is_due() {
    let (core, fake) = stopped(2);
    let shown = |now| {
        let said = core.lock().unwrap().status(now).unwrap();
        said["sessions"][0]["ladder"].clone()
    };
    let said = shown(T0);
    assert_eq!(
        (said["step"].as_u64(), &said["state"]),
        (Some(0), &"waiting".into())
    );
    assert_eq!(said["next_at"], super::check::rfc3339(T0 + FIRST));
    round(&core, &fake, T0 + FIRST);
    let said = shown(T0 + FIRST);
    assert_eq!(said["step"], 1);
    assert_eq!(said["next_at"], super::check::rfc3339(T0 + FIRST + 3 * MIN));
}

#[test]
fn a_turn_that_failed_at_a_limit_of_one_session_is_nudged() {
    let mut c = core(MemoryStore::new("e", 64), &[]);
    c.opts.ladder = 2;
    hooked(&mut c, T0 - SEC, "UserPromptSubmit");
    hooked(&mut c, T0, "StopFailure");
    let core = Mutex::new(c);
    let fake = Fake::of(vec![shown("idle")]);
    *fake.screen.borrow_mut() = EMPTY.into();
    round(&core, &fake, T0 + FIRST);
    assert_eq!(lines(&fake), [text(1)]);
}

#[test]
fn decide_gives_the_same_for_the_same() {
    let mut base = row("s1", SessionStatus::Idle, 0);
    base.info.title = Some("w-a1".into());
    let ladders = [
        None,
        Some(LadderRow::default()),
        Some(LadderRow {
            step: 3,
            due_ms: 100,
            ..LadderRow::default()
        }),
        Some(LadderRow {
            step: 2,
            frozen: true,
            would: true,
            ..LadderRow::default()
        }),
    ];
    let statuses = [SessionStatus::Idle, SessionStatus::Working];
    for ladder_row in ladders {
        for status in statuses {
            for (frozen, mode, now) in [(false, 2, HOUR), (true, 1, HOUR), (false, 0, 0)] {
                let mut r = base.clone();
                (r.ladder, r.info.status) = (ladder_row.clone(), status);
                let at = When {
                    now,
                    started_ms: 0,
                    frozen,
                    mode,
                    max: 8,
                };
                let copy = r.clone();
                assert_eq!(ladder::decide(&r, at), ladder::decide(&r, at));
                assert_eq!(r, copy);
            }
        }
    }
}
