//! The decision of the flow for one item (protocol 4.16, section 3 of the plan): a pure
//! function of the item, the formula, the facts of its head, the step of its key and what holds
//! the project, as `ladder::decide` is. Writing and starting are elsewhere (`flow_core`).
//!
//! The checks go in this order, and the first that fires ends the look at the item:
//! 1. what switches the flow off (the limit, `drain`, a formula that is not approved);
//! 2. a new head of the branch;
//! 3. the step of the key: one that goes is waited for, one that ended is judged;
//! 4. the moves of the stage, in their order: the result of the step, then the facts;
//! 5. the time of the stage;
//! 6. the action of the stage: its gates, then the start.

use super::flow::*;

/// What the flow knows of an item at one moment.
#[derive(Debug, Clone)]
pub(super) struct Input<'a> {
    pub formula: &'a Formula,
    pub item: &'a ItemRow,
    /// The head of the branch of the item, as the facts tell it.
    pub head: Option<&'a str>,
    /// The state of the last `ci` and `review` fact on the head, when the item is on it.
    pub ci: Option<&'a str>,
    pub review: Option<&'a str>,
    /// The step of the key of the item now.
    pub step: Option<&'a StepRow>,
    /// Why the flow is off for the project: `off`, `drain`, `formula_changed`.
    pub off: Option<&'static str>,
    pub main_red: bool,
    /// The limit of the subscription stands.
    pub limit: bool,
    /// The item is acted on (the limit `flow` 2, the project in `act`, its driver `controller`);
    /// else the flow only writes what it would do.
    pub act: bool,
    /// The run of the step waits in the queue for the limit of the subscription.
    pub step_limited: bool,
    /// The name of the action of the item is in a storm or quarantined.
    pub storm: bool,
    pub now: u64,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) enum Decision {
    /// Nothing moves; the reason is shown (`held` for `main_red` and `subscription_limit`).
    Wait(&'static str),
    /// The branch has a new head: the item takes it, and goes back to `back_to` (attempt 1).
    Sha {
        sha: String,
        back_to: Option<String>,
    },
    /// A move to `to` (a stage or `needs_decision`, then `why` says why), by `cause`; `round`
    /// is the move counted against its `max_rounds`.
    Move {
        to: String,
        cause: String,
        round: Option<String>,
        why: Option<String>,
    },
    /// The step failed: the next attempt; `spend` counts it against `retries`.
    Retry { spend: bool },
    /// The step never ran (held back at a gate): the next attempt, nothing counted.
    Again,
    /// The item waits until `flow set` (its run was cancelled).
    Park(&'static str),
    /// The action of the stage starts (in the shadow: is written as what would start).
    Start { command: String },
    /// The item is on a final stage.
    Done,
    /// Nothing to do: the item waits for facts.
    Idle,
}

/// The first wait between attempts; it doubles with each one.
pub(super) const BACKOFF_MS: u64 = 60_000;
/// Steps in a row that end `interrupted` before a decision is asked for.
pub(super) const INTERRUPTED_MAX: u32 = 3;
/// How long the head a result of a stage with `needs_push` names has to become the head of the
/// branch, as the facts tell it.
pub(super) const PUSH_MS: u64 = 15 * 60_000;

fn ask(why: impl Into<String>) -> Decision {
    Decision::Move {
        to: NEEDS_DECISION.into(),
        cause: "flow".into(),
        round: None,
        why: Some(why.into()),
    }
}

/// Where a failed step leads when the retries are spent.
fn failed(stage: &Stage, why: &str) -> Decision {
    match &stage.on_fail {
        Some(to) => Decision::Move {
            to: to.clone(),
            cause: format!("fail:{why}"),
            round: None,
            why: (to == NEEDS_DECISION).then(|| "retries".to_string()),
        },
        None => ask("retries"),
    }
}

/// The step ended with `outcome` and the item may try again after the backoff.
fn retry_after(item: &ItemRow, step: &StepRow, now: u64) -> Decision {
    let shift = item.failures.min(10);
    let at = step.at_ms.saturating_add(BACKOFF_MS << shift);
    if now < at {
        Decision::Wait("backoff")
    } else {
        Decision::Retry { spend: true }
    }
}

pub(super) fn decide(i: &Input<'_>) -> Decision {
    let (f, item) = (i.formula, i.item);
    // 1. Switches.
    if let Some(why) = i.off {
        return Decision::Wait(why);
    }
    let Some(stage) = f.stage(&item.stage) else {
        return ask("stage_gone");
    };
    // In act a step written as what would have run never ran: the action starts, on that key.
    // One whose run was taken back before it started (`rolled_back`) takes the next attempt:
    // its run id is spent.
    let step = i
        .step
        .filter(|s| !(i.act && s.state == WOULD && s.outcome.is_none()));
    // 2. The head. A stage that pushes its branch waits for the step that pushes: its result
    // names the head it pushed, and is judged on the key it ran with.
    let pushing = stage.needs_push && step.is_some_and(|s| s.state != WOULD && s.state != VOID);
    if let Some(head) = i.head
        && item.sha.as_deref() != Some(head)
        && !pushing
    {
        let back_to = match item.sha {
            // The first head: nothing was done on another one.
            None => None,
            // The stage pushes the branch itself: its new head is its own work.
            Some(_) if stage.needs_push => None,
            Some(_) => {
                let here = f.index(&stage.name).unwrap_or(0);
                (f.stages[..=here].iter().rev())
                    .find(|s| s.per_sha)
                    .map(|s| s.name.clone())
            }
        };
        return Decision::Sha {
            sha: head.to_string(),
            back_to,
        };
    }
    if stage.is_final {
        return Decision::Done;
    }
    let command = stage.run.as_deref().and_then(|c| f.command(c));
    // 3. The step of the key.
    let mut result: Option<(&str, &str)> = None;
    if let Some(step) = step {
        match step.state.as_str() {
            INTENDED | SUBMITTED if i.step_limited => return Decision::Wait("subscription_limit"),
            INTENDED | SUBMITTED => return Decision::Wait("step"),
            // An action that ran and ended after the flow stepped back: nobody knows whether
            // its result still holds.
            VOID if i.act => return ask("rolled_back"),
            WOULD if i.act => return Decision::Again,
            WOULD | VOID => result = item.observed.as_deref().map(|w| (w, "observed")),
            _ => {
                let once = command.is_some_and(|c| c.once);
                match (step.outcome.as_deref(), step.result.as_deref()) {
                    // A stage that pushes its branch: a result that names the head its step
                    // started on pushed nothing, whatever it says (a word that pushes nothing,
                    // `gave_up`, goes its own way).
                    (Some("succeeded"), Some(word))
                        if stage.needs_push
                            && !pushless(Some(stage), word)
                            && step.head_sha.is_some()
                            && step.head_sha.as_deref() == key_sha(&step.key) =>
                    {
                        return ask("head_unchanged");
                    }
                    // The push is confirmed by the facts of the branch, not by the result. A
                    // result that names no head pushed nothing (`gave_up`): nothing to confirm.
                    (Some("succeeded"), Some(_))
                        if stage.needs_push
                            && step.head_sha.is_some()
                            && i.head != step.head_sha.as_deref() =>
                    {
                        if i.now < step.at_ms.saturating_add(PUSH_MS) {
                            return Decision::Wait("push");
                        }
                        if item.failures < stage.retries {
                            return Decision::Retry { spend: true };
                        }
                        return failed(stage, "not_pushed");
                    }
                    (Some("succeeded"), Some(word)) => result = Some((word, "result")),
                    (Some("gated"), _) => return Decision::Again,
                    (Some("cancelled"), _) => return Decision::Park("cancelled"),
                    // Approved again (else the flow is off above): it never ran, the next attempt.
                    (Some("not_listed"), _) => return Decision::Again,
                    (Some("interrupted"), _) if once => return ask("unclear_once"),
                    (Some("interrupted"), _) if item.interrupted + 1 >= INTERRUPTED_MAX => {
                        return ask("interrupted");
                    }
                    (Some("interrupted"), _) => return Decision::Retry { spend: false },
                    // What a `once` command did is not known: it is never repeated.
                    (Some("timed_out" | "killed" | "claim_expired" | "no_result" | "lost"), _)
                    | (None | Some("succeeded"), None)
                        if once =>
                    {
                        return ask("unclear_once");
                    }
                    (outcome, _) => {
                        // `succeeded` here had no result word: the file was missing or refused.
                        let why = match outcome {
                            None | Some("succeeded") => "no_result",
                            Some(o) => o,
                        };
                        if item.failures < stage.retries {
                            return retry_after(item, step, i.now);
                        }
                        return failed(stage, why);
                    }
                }
            }
        }
    }
    // 4. The moves, in their order: the result first, then the facts of the head.
    for (n, m) in stage.on.iter().enumerate() {
        let cause = match &m.cond {
            Cond::Result(w) => match result {
                Some((got, how)) if got == w => format!("{how}:{w}"),
                _ => continue,
            },
            Cond::Fact(kind, state) => {
                let now_is = match kind {
                    crate::proto::FactKind::Ci => i.ci,
                    crate::proto::FactKind::Review => i.review,
                };
                if i.head.is_none() || item.sha.as_deref() != i.head || now_is != Some(state) {
                    continue;
                }
                let kind = serde_json::to_value(kind).unwrap_or_default();
                format!("fact:{}:{state}", kind.as_str().unwrap_or("?"))
            }
        };
        let round = format!("{}#{n}", stage.name);
        let taken = item.rounds.get(&round).copied().unwrap_or(0);
        if m.max_rounds.is_some_and(|max| taken >= max) {
            return ask("max_rounds");
        }
        return Decision::Move {
            to: m.to.clone(),
            cause,
            round: Some(round),
            why: (m.to == NEEDS_DECISION).then(|| "formula".to_string()),
        };
    }
    // A result of the action with no move for it: only a decision can say what it means. In
    // the shadow a word seen that has no move says nothing.
    if let Some((word, "result")) = result {
        return ask(format!("no_move:{word}"));
    }
    // 5. The time of the stage; time `held` does not count.
    if let Some(limit) = stage.timeout_s {
        let held = item.held_ms + item.held_since_ms.map_or(0, |s| i.now.saturating_sub(s));
        let spent = i
            .now
            .saturating_sub(item.entered_at_ms)
            .saturating_sub(held);
        if spent >= limit.saturating_mul(1000) {
            return match &stage.on_timeout {
                Some(to) => Decision::Move {
                    to: to.clone(),
                    cause: "timer".into(),
                    round: None,
                    why: (to == NEEDS_DECISION).then(|| "timeout".to_string()),
                },
                None => ask("timeout"),
            };
        }
    }
    // 6. The action of the stage, once per key.
    let Some(cmd) = command else {
        return Decision::Idle;
    };
    if step.is_some() {
        return Decision::Idle;
    }
    if cmd.paid {
        return ask("paid");
    }
    if cmd.gate_main_green && i.main_red {
        return Decision::Wait("main_red");
    }
    if cmd.uses_claude && i.limit {
        return Decision::Wait("subscription_limit");
    }
    if i.act && i.storm {
        return Decision::Wait("storm");
    }
    Decision::Start {
        command: cmd.name.clone(),
    }
}

/// Whether the result `word` of `stage` may name no head: the stage pushes nothing
/// (no `needs_push`), or the word moves the item to `needs_decision` (`gave_up` pushed nothing).
pub(super) fn pushless(stage: Option<&Stage>, word: &str) -> bool {
    stage.is_none_or(|s| {
        !s.needs_push
            || (s.on.iter())
                .any(|m| m.to == NEEDS_DECISION && matches!(&m.cond, Cond::Result(w) if w == word))
    })
}

/// The head in the key of a step (`<project>|<item>:<stage>:<sha>:<attempt>`); `None` for `-`.
fn key_sha(key: &str) -> Option<&str> {
    let rest = key.split_once('|').map_or(key, |(_, k)| k);
    let mut parts = rest.rsplitn(3, ':');
    let (_attempt, sha) = (parts.next()?, parts.next()?);
    parts.next()?;
    (sha != "-").then_some(sha)
}

#[cfg(test)]
#[path = "flow_decide_tests.rs"]
mod tests;
