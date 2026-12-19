use super::*;
use crate::daemon::flow::tests::vids_formula;

const SHA: &str = "abcdef1";
const NEW: &str = "1234567";
const NOW: u64 = 10_000_000;

fn item(stage: &str) -> ItemRow {
    ItemRow {
        project: "p".into(),
        item: "pkg".into(),
        branch: "feat/pkg".into(),
        stage: stage.into(),
        sha: Some(SHA.into()),
        attempt: 1,
        driver: "lead".into(),
        state: ACTIVE.into(),
        entered_at_ms: NOW - 1000,
        updated_ms: NOW - 1000,
        ..ItemRow::default()
    }
}

fn step(state: &str, outcome: Option<&str>, result: Option<&str>) -> StepRow {
    StepRow {
        key: "k".into(),
        project: "p".into(),
        command: "c".into(),
        state: state.into(),
        outcome: outcome.map(String::from),
        result: result.map(String::from),
        at_ms: NOW - 1000,
        ..StepRow::default()
    }
}

/// The decision for `item` in vids, on its head, with nothing else known.
fn on<'a>(f: &'a Formula, item: &'a ItemRow) -> Input<'a> {
    Input {
        formula: f,
        item,
        head: item.sha.as_deref(),
        ci: None,
        review: None,
        step: None,
        off: None,
        main_red: false,
        limit: false,
        now: NOW,
        act: false,
        step_limited: false,
        storm: false,
    }
}

fn mv(to: &str, cause: &str, round: Option<&str>) -> Decision {
    Decision::Move {
        to: to.into(),
        cause: cause.into(),
        round: round.map(String::from),
        why: None,
    }
}

fn asks(why: &str) -> Decision {
    Decision::Move {
        to: NEEDS_DECISION.into(),
        cause: "flow".into(),
        round: None,
        why: Some(why.into()),
    }
}

#[test]
fn what_switches_the_flow_off_comes_first() {
    let f = vids_formula();
    let it = item("review");
    for why in ["off", "drain", "formula_changed"] {
        let i = Input {
            off: Some(why),
            head: Some(NEW),
            ..on(&f, &it)
        };
        assert_eq!(decide(&i), Decision::Wait(why));
    }
}

#[test]
fn a_stage_the_formula_lost_asks_for_a_decision() {
    let f = vids_formula();
    let it = item("gone");
    assert_eq!(decide(&on(&f, &it)), asks("stage_gone"));
}

#[test]
fn a_new_head_goes_back_to_the_nearest_stage_per_sha() {
    let f = vids_formula();
    // From ci: review is the stage per head before it.
    let it = item("ci");
    let i = Input {
        head: Some(NEW),
        ..on(&f, &it)
    };
    let back = Decision::Sha {
        sha: NEW.into(),
        back_to: Some("review".into()),
    };
    assert_eq!(decide(&i), back);
    // On review itself it starts review again.
    let it = item("review");
    let i = Input {
        head: Some(NEW),
        ..on(&f, &it)
    };
    assert_eq!(decide(&i), back);
    // Before review there is nothing per head: the item stays.
    let mut it = item("implement");
    it.sha = Some(SHA.into());
    let i = Input {
        head: Some(NEW),
        ..on(&f, &it)
    };
    let stay = Decision::Sha {
        sha: NEW.into(),
        back_to: None,
    };
    assert_eq!(decide(&i), stay);
    // A stage that pushes itself (steward) takes its own head.
    let it = item("steward");
    let i = Input {
        head: Some(NEW),
        ..on(&f, &it)
    };
    assert_eq!(decide(&i), stay);
    // The first head: nothing was done on another one.
    let mut it = item("ci");
    it.sha = None;
    let i = Input {
        head: Some(NEW),
        ..on(&f, &it)
    };
    assert_eq!(decide(&i), stay);
}

#[test]
fn no_head_known_keeps_the_item_on_what_it_has() {
    let f = vids_formula();
    let it = item("implement");
    let i = Input {
        head: None,
        ..on(&f, &it)
    };
    assert_eq!(
        decide(&i),
        Decision::Start {
            command: "implement".into()
        }
    );
}

#[test]
fn a_final_stage_is_done() {
    let f = vids_formula();
    let it = item("merged");
    assert_eq!(decide(&on(&f, &it)), Decision::Done);
}

#[test]
fn a_step_that_goes_is_waited_for() {
    let f = vids_formula();
    let it = item("review");
    for state in [INTENDED, SUBMITTED] {
        let s = step(state, None, None);
        let i = Input {
            step: Some(&s),
            ..on(&f, &it)
        };
        assert_eq!(decide(&i), Decision::Wait("step"));
    }
}

#[test]
fn the_result_of_a_step_takes_its_move_and_counts_the_round() {
    let f = vids_formula();
    let mut it = item("review");
    let s = step(FINISHED, Some("succeeded"), Some("changes_requested"));
    let i = Input {
        step: Some(&s),
        ..on(&f, &it)
    };
    assert_eq!(
        decide(&i),
        mv("implement", "result:changes_requested", Some("review#1"))
    );
    // The rounds of that move are spent: a decision is asked for.
    it.rounds.insert("review#1".into(), 2);
    let i = Input {
        step: Some(&s),
        ..on(&f, &it)
    };
    assert_eq!(decide(&i), asks("max_rounds"));
    // A word with no move asks too.
    let s = step(FINISHED, Some("succeeded"), Some("maybe"));
    let i = Input {
        step: Some(&s),
        ..on(&f, &it)
    };
    assert_eq!(decide(&i), asks("no_move:maybe"));
    // A move to needs_decision says it is the formula's.
    let it = item("steward");
    let s = step(FINISHED, Some("succeeded"), Some("gave_up"));
    let i = Input {
        step: Some(&s),
        ..on(&f, &it)
    };
    let to = Decision::Move {
        to: NEEDS_DECISION.into(),
        cause: "result:gave_up".into(),
        round: Some("steward#1".into()),
        why: Some("formula".into()),
    };
    assert_eq!(decide(&i), to);
}

#[test]
fn in_the_shadow_what_was_seen_stands_for_the_result() {
    let f = vids_formula();
    let mut it = item("merge");
    let s = step(WOULD, None, None);
    let i = Input {
        step: Some(&s),
        ..on(&f, &it)
    };
    // Nothing seen yet: the action was written once, nothing more.
    assert_eq!(decide(&i), Decision::Idle);
    it.observed = Some("conflict".into());
    let i = Input {
        step: Some(&s),
        ..on(&f, &it)
    };
    assert_eq!(
        decide(&i),
        mv("steward", "observed:conflict", Some("merge#1"))
    );
    // A word seen with no move says nothing.
    it.observed = Some("whatever".into());
    let i = Input {
        step: Some(&s),
        ..on(&f, &it)
    };
    assert_eq!(decide(&i), Decision::Idle);
}

#[test]
fn an_ended_step_is_judged_by_its_outcome() {
    let f = vids_formula();
    let mut it = item("review");
    let judge = |it: &ItemRow, outcome: Option<&str>, now: u64| {
        let s = step(FINISHED, outcome, None);
        decide(&Input {
            step: Some(&s),
            now,
            ..on(&f, it)
        })
    };
    assert_eq!(
        judge(&it, Some("cancelled"), NOW),
        Decision::Park("cancelled")
    );
    // Not approved as it was: once approved again (else the flow is off), the next attempt.
    assert_eq!(judge(&it, Some("not_listed"), NOW), Decision::Again);
    assert_eq!(
        judge(&it, Some("interrupted"), NOW),
        Decision::Retry { spend: false }
    );
    it.interrupted = 2;
    assert_eq!(judge(&it, Some("interrupted"), NOW), asks("interrupted"));
    it.interrupted = 0;
    // A failure waits for its backoff, then spends a retry.
    assert_eq!(judge(&it, Some("failed"), NOW), Decision::Wait("backoff"));
    let later = NOW - 1000 + BACKOFF_MS;
    assert_eq!(
        judge(&it, Some("failed"), later),
        Decision::Retry { spend: true }
    );
    it.failures = 1;
    assert_eq!(judge(&it, Some("failed"), later), Decision::Wait("backoff"));
    assert_eq!(
        judge(&it, Some("failed"), NOW + 2 * BACKOFF_MS),
        Decision::Retry { spend: true }
    );
    // Succeeded without a result file is a failure too.
    it.failures = 0;
    assert_eq!(
        judge(&it, Some("succeeded"), NOW),
        Decision::Wait("backoff")
    );
    // The retries are spent: no on_fail asks.
    it.failures = 2;
    assert_eq!(judge(&it, Some("failed"), NOW), asks("retries"));
    assert_eq!(judge(&it, None, NOW), asks("retries"));
}

#[test]
fn spent_retries_follow_on_fail() {
    let mut f = vids_formula();
    let review = f.stages.iter_mut().find(|s| s.name == "review").unwrap();
    review.on_fail = Some("implement".into());
    let mut it = item("review");
    it.failures = 2;
    let s = step(FINISHED, Some("timed_out"), None);
    let i = Input {
        step: Some(&s),
        ..on(&f, &it)
    };
    let to = Decision::Move {
        to: "implement".into(),
        cause: "fail:timed_out".into(),
        round: None,
        why: None,
    };
    assert_eq!(decide(&i), to);
    // `succeeded` with no result word is `no_result`, not a failure named `succeeded`.
    let s = step(FINISHED, Some("succeeded"), None);
    let i = Input {
        step: Some(&s),
        ..on(&f, &it)
    };
    assert_eq!(
        decide(&i),
        Decision::Move {
            to: "implement".into(),
            cause: "fail:no_result".into(),
            round: None,
            why: None,
        }
    );
}

#[test]
fn an_action_done_once_is_never_guessed_again() {
    let f = vids_formula();
    let it = item("merge");
    for outcome in [
        Some("interrupted"),
        Some("timed_out"),
        Some("killed"),
        Some("claim_expired"),
        Some("no_result"),
        Some("lost"),
        // Succeeded with no result word: what it did is not known either.
        Some("succeeded"),
        None,
    ] {
        let s = step(FINISHED, outcome, None);
        let i = Input {
            step: Some(&s),
            ..on(&f, &it)
        };
        assert_eq!(decide(&i), asks("unclear_once"), "{outcome:?}");
    }
    // A plain failure of it is retried as any other.
    let s = step(FINISHED, Some("failed"), None);
    let i = Input {
        step: Some(&s),
        ..on(&f, &it)
    };
    assert_eq!(decide(&i), Decision::Wait("backoff"));
}

#[test]
fn facts_move_only_on_the_current_head() {
    let f = vids_formula();
    let mut it = item("ci");
    let i = Input {
        ci: Some("passed"),
        ..on(&f, &it)
    };
    assert_eq!(decide(&i), mv("merge", "fact:ci:passed", Some("ci#0")));
    let i = Input {
        ci: Some("failed"),
        ..on(&f, &it)
    };
    assert_eq!(decide(&i), mv("steward", "fact:ci:failed", Some("ci#1")));
    let i = Input {
        ci: Some("running"),
        ..on(&f, &it)
    };
    assert_eq!(decide(&i), Decision::Idle);
    // No head known: the fact is of no head of the item.
    let i = Input {
        ci: Some("passed"),
        head: None,
        ..on(&f, &it)
    };
    assert_eq!(decide(&i), Decision::Idle);
    it.rounds.insert("ci#1".into(), 3);
    let i = Input {
        ci: Some("failed"),
        ..on(&f, &it)
    };
    assert_eq!(decide(&i), asks("max_rounds"));
}

#[test]
fn the_time_of_a_stage_leaves_out_the_time_held() {
    let mut f = vids_formula();
    let it = |entered: u64, held: u64, since: Option<u64>| ItemRow {
        entered_at_ms: entered,
        held_ms: held,
        held_since_ms: since,
        ..item("ci")
    };
    let limit = 5400 * 1000;
    let late = it(NOW - limit, 0, None);
    assert_eq!(decide(&on(&f, &late)), asks("timeout"));
    let held = it(NOW - limit, 1000, None);
    assert_eq!(decide(&on(&f, &held)), Decision::Idle);
    let holding = it(NOW - limit, 0, Some(NOW - 1));
    assert_eq!(decide(&on(&f, &holding)), Decision::Idle);
    let ci = f.stages.iter_mut().find(|s| s.name == "ci").unwrap();
    ci.on_timeout = Some("steward".into());
    let to = Decision::Move {
        to: "steward".into(),
        cause: "timer".into(),
        round: None,
        why: None,
    };
    assert_eq!(decide(&on(&f, &late)), to);
}

#[test]
fn the_action_starts_once_and_after_its_gates() {
    let mut f = vids_formula();
    let it = item("merge");
    assert_eq!(
        decide(&on(&f, &it)),
        Decision::Start {
            command: "merge".into()
        }
    );
    let i = Input {
        main_red: true,
        ..on(&f, &it)
    };
    assert_eq!(decide(&i), Decision::Wait("main_red"));
    // The limit holds what uses claude only.
    let i = Input {
        limit: true,
        ..on(&f, &it)
    };
    assert_eq!(
        decide(&i),
        Decision::Start {
            command: "merge".into()
        }
    );
    let rv = item("review");
    let i = Input {
        limit: true,
        ..on(&f, &rv)
    };
    assert_eq!(decide(&i), Decision::Wait("subscription_limit"));
    let i = Input {
        main_red: true,
        ..on(&f, &rv)
    };
    assert_eq!(
        decide(&i),
        Decision::Start {
            command: "review".into()
        }
    );
    // A stage with no action waits for facts.
    let ci = item("ci");
    assert_eq!(decide(&on(&f, &ci)), Decision::Idle);
    // A paid action is never started: the owner is asked.
    f.commands
        .iter_mut()
        .find(|c| c.name == "merge")
        .unwrap()
        .paid = true;
    assert_eq!(decide(&on(&f, &it)), asks("paid"));
}

#[test]
fn a_pushing_stage_asks_when_its_result_names_the_head_it_started_on() {
    let f = vids_formula();
    let it = item("implement");
    let judge = |word: &str, head_sha: &str, head: &str, stage: &str| {
        let mut it = it.clone();
        it.stage = stage.into();
        let mut s = step(FINISHED, Some("succeeded"), Some(word));
        s.key = format!("p|pkg:{stage}:{SHA}:1");
        s.head_sha = Some(head_sha.into());
        decide(&Input {
            step: Some(&s),
            head: Some(head),
            act: true,
            ..on(&f, &it)
        })
    };
    // Nothing pushed: the head of the key, whatever the branch shows now.
    assert_eq!(judge("done", SHA, SHA, "implement"), asks("head_unchanged"));
    assert_eq!(judge("done", SHA, NEW, "implement"), asks("head_unchanged"));
    // A new head named and seen: the result moves the item.
    assert_eq!(
        judge("done", NEW, NEW, "implement"),
        mv("review", "result:done", Some("implement#0"))
    );
    // A word that pushes nothing goes its own way.
    let gave_up = Decision::Move {
        to: NEEDS_DECISION.into(),
        cause: "result:gave_up".into(),
        round: Some("steward#1".into()),
        why: Some("formula".into()),
    };
    assert_eq!(judge("gave_up", SHA, SHA, "steward"), gave_up);
}

#[test]
fn a_run_taken_back_before_it_started_takes_the_next_attempt_in_act() {
    let f = vids_formula();
    let it = item("review");
    let s = step(WOULD, Some("rolled_back"), None);
    let i = Input {
        step: Some(&s),
        act: true,
        ..on(&f, &it)
    };
    assert_eq!(decide(&i), Decision::Again);
    // Written as what would run, never submitted: it starts on its key.
    let s = step(WOULD, None, None);
    let i = Input {
        step: Some(&s),
        act: true,
        ..on(&f, &it)
    };
    assert_eq!(
        decide(&i),
        Decision::Start {
            command: "review".into()
        }
    );
    // In the shadow it stays what would have run.
    let s = step(WOULD, Some("rolled_back"), None);
    let i = Input {
        step: Some(&s),
        ..on(&f, &it)
    };
    assert_eq!(decide(&i), Decision::Idle);
}
