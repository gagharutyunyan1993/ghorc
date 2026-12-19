//! The flow acts (2.3.1 of the plan): starts, failures, gates, the limit, storms, the three
//! steps back, claims with a generation, `needs_push` and the steward.

use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use super::*;
use crate::daemon::allow;
use crate::daemon::core::{CoreOptions, NoHost};
use crate::daemon::flow::tests::VIDS;
use crate::daemon::flow_core::KEY;
use crate::daemon::react::tests::Starts;
use crate::daemon::report::tests::{MIN, T0};
use crate::daemon::store_memory::MemoryStore;
use crate::daemon::store_sqlite::SqliteStore;
use crate::hook::paths;

const SEC: u64 = 1_000;
const A: &str = "aaaaaaa1";
const B: &str = "bbbbbbb2";
const C: &str = "ccccccc3";
const M1: &str = "1111111a";

type Tested<S = MemoryStore> = Core<S, Starts>;

/// The formula of vids without its probe; every program is `node`.
fn quiet() -> String {
    let text = VIDS.replace("C:/full/path/claude.exe", "node");
    let probes = text
        .lines()
        .find(|l| l.contains("\"probes\""))
        .unwrap()
        .to_string();
    text.replace(&probes, r#"  "probes": [],"#)
}

fn folder(name: &str, flow: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("ghorc-act-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join(".claude")).unwrap();
    std::fs::create_dir_all(dir.join(".git")).unwrap();
    let text = format!(r#"{{"orders": [], "flow": {flow}}}"#);
    std::fs::write(dir.join(".claude/ghorc.json"), text).unwrap();
    PathBuf::from(paths::real(&dir.display().to_string()).unwrap().unwrap())
}

fn start<S: Store>(store: S, dir: &Path, now: u64, flow: u64) -> Tested<S> {
    let opts = CoreOptions {
        flow,
        ..CoreOptions::default()
    };
    let mut c = Core::new(store, Starts, Box::new(NoHost), opts, now).unwrap();
    c.orders.path = Some(allow::tools());
    c.flow.result_dir = Some(dir.join("results"));
    c
}

/// A core with the limit 2 that has seen `p` in `dir`, its flow approved and in `act`.
fn acting<S: Store>(store: S, dir: &Path, now: u64) -> Tested<S> {
    let mut c = start(store, dir, now, 2);
    c.note_project(now, "p", &dir.display().to_string())
        .unwrap();
    let a = OrdersApproveArgs {
        project: "p".into(),
        expect: None,
    };
    c.orders_approve(now, a).unwrap();
    mode(&mut c, now, "act").unwrap();
    c
}

fn memory(name: &str, flow: &str) -> (PathBuf, Tested) {
    let dir = folder(name, flow);
    let c = acting(MemoryStore::new("e", 256), &dir, T0);
    (dir, c)
}

fn edit<S: Store>(
    c: &mut Tested<S>,
    now: u64,
    op: &str,
    f: impl FnOnce(&mut FlowEditArgs),
) -> Reply<Value> {
    let mut a = FlowEditArgs {
        project: "p".into(),
        op: op.into(),
        ..FlowEditArgs::default()
    };
    f(&mut a);
    c.flow_edit(now, a)
}

fn mode<S: Store>(c: &mut Tested<S>, now: u64, m: &str) -> Reply<Value> {
    edit(c, now, "mode", |a| a.mode = Some(m.into()))
}

/// An item driven by the controller, on `stage`, with its head `sha` (a fact `ci running`).
fn add<S: Store>(c: &mut Tested<S>, now: u64, name: &str, stage: &str, sha: Option<&str>) {
    edit(c, now, "add", |a| {
        a.item = Some(name.into());
        a.branch = Some(format!("feat/{name}"));
        a.stage = Some(stage.into());
        a.driver = Some("controller".into());
    })
    .unwrap();
    if let Some(sha) = sha {
        fact(
            c,
            now,
            &format!("feat/{name}"),
            sha,
            FactKind::Ci,
            "running",
        );
    }
}

fn fact<S: Store>(
    c: &mut Tested<S>,
    now: u64,
    branch: &str,
    sha: &str,
    kind: FactKind,
    state: &str,
) {
    let a = FactArgs {
        project: "p".into(),
        branch: branch.into(),
        head_sha: Some(sha.into()),
        kind,
        state: state.into(),
        check: None,
        url: None,
        log_file: None,
        owner_title: None,
        draft: false,
    };
    c.fact(now, a).unwrap();
}

fn item<S: Store>(c: &Tested<S>, name: &str) -> ItemRow {
    c.store
        .flow_item(&item_id("p", name))
        .unwrap()
        .expect("the item")
}

fn runs<S: Store>(c: &Tested<S>) -> Vec<RunRow> {
    let mut all = c.store.query_runs(&RunQuery::ALL).unwrap();
    all.sort_by_key(|r| r.order);
    all
}

fn flow_runs<S: Store>(c: &Tested<S>) -> Vec<RunRow> {
    runs(c)
        .into_iter()
        .filter(|r| r.rec.run_id.starts_with(KEY))
        .collect()
}

fn step<S: Store>(c: &Tested<S>, key: &str) -> StepRow {
    c.store
        .flow_step(&format!("p|{key}"))
        .unwrap()
        .expect("the step")
}

fn texts<S: Store>(c: &Tested<S>) -> Vec<String> {
    (c.store.flow_journal().unwrap().into_iter())
        .map(|l| format!("{} {}", l.item, l.text))
        .collect()
}

fn said<S: Store>(c: &Tested<S>, what: &str) -> bool {
    texts(c).iter().any(|t| t.contains(what))
}

/// Ends the run `run_id`, its result file holding `result` (none: no file).
fn end<S: Store>(
    c: &mut Tested<S>,
    now: u64,
    run_id: &str,
    outcome: Outcome,
    result: Option<Value>,
) {
    let run = c.store.run("p", run_id).unwrap().expect("the run");
    if let Some(r) = result {
        let file = run.result_file.clone().expect("a result file is named");
        std::fs::write(file, r.to_string()).unwrap();
    }
    c.finish("p", run_id, now, outcome).unwrap();
}

fn failed() -> Outcome {
    Outcome::Failed { exit_code: 3 }
}

fn done(dir: &Path) {
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn act_starts_the_action_once_and_moves_by_its_result() {
    let (dir, mut c) = memory("start", &quiet());
    add(&mut c, T0, "x", "review", Some(A));
    c.run_flow(T0 + SEC).unwrap();
    let all = flow_runs(&c);
    assert_eq!(all.len(), 1, "one run");
    let rec = &all[0].rec;
    assert_eq!(rec.run_id, format!("flow:p|x:review:{A}:1"));
    assert_eq!(
        rec.cmd[1..],
        ["scripts/wf/flow.mjs", "review", "x", "feat/x", A]
    );
    assert_eq!(
        (rec.task.as_deref(), rec.uses.as_slice()),
        (Some("flow-review"), &["claude".to_string()][..])
    );
    assert!(
        all[0].pin.is_some() && all[0].result_file.is_some(),
        "pinned, with a result file"
    );
    assert_eq!(step(&c, &format!("x:review:{A}:1")).state, SUBMITTED);
    let line = (c.store.flow_journal().unwrap().into_iter())
        .find(|l| l.text.starts_with("start:"))
        .unwrap();
    assert_eq!((line.mode.as_str(), line.applied), ("act", true));
    // More passes start nothing more on the key.
    for n in 2..5 {
        c.run_flow(T0 + n * 10 * SEC).unwrap();
    }
    assert_eq!(flow_runs(&c).len(), 1);
    end(
        &mut c,
        T0 + MIN,
        &rec.run_id.clone(),
        Outcome::Succeeded,
        Some(json!({"outcome": "approved"})),
    );
    c.run_flow(T0 + MIN + SEC).unwrap();
    let it = item(&c, "x");
    assert_eq!((it.stage.as_str(), it.state.as_str()), ("ci", ACTIVE));
    let s = step(&c, &format!("x:review:{A}:1"));
    assert_eq!(
        (s.state.as_str(), s.result.as_deref()),
        (FINISHED, Some("approved"))
    );
    let file = flow_runs(&c)[0].result_file.clone().unwrap();
    assert!(!Path::new(&file).exists(), "the result file is read once");
    // `ci passed` on the head: the merge starts, with its gate open.
    fact(&mut c, T0 + 2 * MIN, "feat/x", A, FactKind::Ci, "passed");
    c.run_flow(T0 + 2 * MIN + SEC).unwrap();
    let ids: Vec<String> = flow_runs(&c).into_iter().map(|r| r.rec.run_id).collect();
    assert_eq!(ids.last().unwrap(), &format!("flow:p|x:merge:{A}:1"));
    let id = ids.last().unwrap().clone();
    end(
        &mut c,
        T0 + 3 * MIN,
        &id,
        Outcome::Succeeded,
        Some(json!({"outcome": "merged"})),
    );
    c.run_flow(T0 + 3 * MIN + SEC).unwrap();
    let it = item(&c, "x");
    assert_eq!((it.stage.as_str(), it.state.as_str()), ("merged", DONE));
    done(&dir);
}

#[test]
fn each_failure_of_a_step_is_retried_then_asks() {
    for (n, outcome) in [
        failed(),
        Outcome::TimedOut { timeout_s: 3600 },
        Outcome::Killed {
            limit: KillLimit::Memory,
            ceiling: 1,
        },
        // Succeeded without a result file.
        Outcome::Succeeded,
    ]
    .into_iter()
    .enumerate()
    {
        let (dir, mut c) = memory(&format!("fail{n}"), &quiet());
        add(&mut c, T0, "x", "review", Some(A));
        let mut t = T0 + SEC;
        c.run_flow(t).unwrap();
        // Retries 2 (the default): three attempts, then a decision.
        for attempt in 1..=3u32 {
            let id = format!("flow:p|x:review:{A}:{attempt}");
            assert_eq!(flow_runs(&c).last().unwrap().rec.run_id, id, "{n}");
            t += SEC;
            end(&mut c, t, &id, outcome.clone(), None);
            t += 10 * SEC;
            c.run_flow(t).unwrap();
            // The backoff: 60 s, then 120 s.
            t += (60 << (attempt - 1)) * SEC;
            c.run_flow(t).unwrap();
            t += 10 * SEC;
            c.run_flow(t).unwrap();
        }
        let it = item(&c, "x");
        assert_eq!(
            (it.state.as_str(), it.wait_reason.as_deref()),
            (NEEDS_DECISION, Some("retries")),
            "{n}"
        );
        assert_eq!(flow_runs(&c).len(), 3, "{n}");
        done(&dir);
    }
}

#[test]
fn a_refused_submit_and_an_unlisted_program_are_told_apart() {
    let (dir, mut c) = memory("refused", &quiet());
    add(&mut c, T0, "x", "review", Some(A));
    // The program on the list is no longer what was approved: not listed, no retry spent.
    let mut row = c.store.allowed_row("p\nflow:review").unwrap().unwrap();
    row.sha256 = "0".repeat(64);
    c.store.atomic(|s| s.put_allowed_row(&row)).unwrap();
    c.run_flow(T0 + SEC).unwrap();
    assert!(flow_runs(&c).is_empty(), "nothing starts");
    let s = step(&c, &format!("x:review:{A}:1"));
    assert_eq!(s.outcome.as_deref(), Some("not_listed"));
    c.run_flow(T0 + 20 * SEC).unwrap();
    let it = item(&c, "x");
    assert_eq!(
        (it.wait_reason.as_deref(), it.failures),
        (Some("formula_changed"), 0)
    );
    // Approved again: the step never ran, the next attempt starts; no retry is spent.
    let a = OrdersApproveArgs {
        project: "p".into(),
        expect: None,
    };
    c.orders_approve(T0 + 30 * SEC, a).unwrap();
    c.run_flow(T0 + 40 * SEC).unwrap();
    assert_eq!(
        flow_runs(&c).last().unwrap().rec.run_id,
        format!("flow:p|x:review:{A}:2")
    );
    assert_eq!(item(&c, "x").failures, 0);
    done(&dir);
}

#[test]
fn interrupted_spends_no_retry_and_a_once_command_never_repeats_an_unclear_outcome() {
    let (dir, mut c) = memory("interrupted", &quiet());
    add(&mut c, T0, "x", "review", Some(A));
    c.run_flow(T0 + SEC).unwrap();
    let id = format!("flow:p|x:review:{A}:1");
    let why = Outcome::Interrupted {
        reason: InterruptReason::DaemonStopped,
    };
    end(&mut c, T0 + 2 * SEC, &id, why, None);
    c.run_flow(T0 + 10 * SEC).unwrap();
    let it = item(&c, "x");
    assert_eq!((it.attempt, it.failures, it.interrupted), (2, 0, 1));
    assert_eq!(
        flow_runs(&c).last().unwrap().rec.run_id,
        format!("flow:p|x:review:{A}:2"),
        "no backoff"
    );
    // A merge (`once`) past its time: its effect is unknown, so it is never started again.
    fact(&mut c, T0 + 20 * SEC, "feat/y", A, FactKind::Ci, "running");
    add(&mut c, T0 + 20 * SEC, "y", "merge", None);
    c.run_flow(T0 + 30 * SEC).unwrap();
    let id = format!("flow:p|y:merge:{A}:1");
    end(
        &mut c,
        T0 + 40 * SEC,
        &id,
        Outcome::TimedOut { timeout_s: 600 },
        None,
    );
    for n in 5..10 {
        c.run_flow(T0 + n * 10 * MIN).unwrap();
    }
    let it = item(&c, "y");
    assert_eq!(
        (it.state.as_str(), it.wait_reason.as_deref()),
        (NEEDS_DECISION, Some("unclear_once"))
    );
    let merges = flow_runs(&c)
        .into_iter()
        .filter(|r| r.rec.run_id.contains(":merge:"))
        .count();
    assert_eq!(merges, 1);
    done(&dir);
}

#[test]
fn a_word_without_a_move_asks_and_a_cancel_parks_the_item() {
    let (dir, mut c) = memory("word", &quiet());
    add(&mut c, T0, "x", "review", Some(A));
    add(&mut c, T0, "y", "review", Some(B));
    c.run_flow(T0 + SEC).unwrap();
    let x = format!("flow:p|x:review:{A}:1");
    end(
        &mut c,
        T0 + 2 * SEC,
        &x,
        Outcome::Succeeded,
        Some(json!({"outcome": "maybe"})),
    );
    let y = format!("flow:p|y:review:{B}:1");
    end(
        &mut c,
        T0 + 2 * SEC,
        &y,
        Outcome::Cancelled { reason: None },
        None,
    );
    c.run_flow(T0 + 10 * SEC).unwrap();
    let (x, y) = (item(&c, "x"), item(&c, "y"));
    assert_eq!(
        (x.state.as_str(), x.wait_reason.as_deref()),
        (NEEDS_DECISION, Some("no_move:maybe"))
    );
    assert_eq!(
        (y.state.as_str(), y.wait_reason.as_deref()),
        (WAITING, Some("cancelled"))
    );
    done(&dir);
}

#[test]
fn paid_is_never_started_in_any_mode() {
    let flow = quiet().replace(
        r#""gate": "main_green", "once": true}"#,
        r#""gate": "main_green", "once": true, "paid": true}"#,
    );
    assert!(flow.contains("\"paid\""));
    let (dir, mut c) = memory("paid", &flow);
    fact(&mut c, T0, "feat/x", A, FactKind::Ci, "passed");
    add(&mut c, T0, "x", "merge", None);
    c.run_flow(T0 + SEC).unwrap();
    let it = item(&c, "x");
    assert_eq!(
        (it.state.as_str(), it.wait_reason.as_deref()),
        (NEEDS_DECISION, Some("paid"))
    );
    mode(&mut c, T0 + MIN, "shadow").unwrap();
    edit(&mut c, T0 + MIN, "set", |a| {
        a.item = Some("x".into());
        a.state = Some("active".into());
    })
    .unwrap();
    c.run_flow(T0 + 2 * MIN).unwrap();
    assert!(flow_runs(&c).is_empty(), "never");
    done(&dir);
}

/// Pre-mortem (c): act starts nothing while the project is in the shadow, the item is driven by
/// the lead, or the limit of the machine is below 2.
#[test]
fn act_never_starts_in_the_shadow_or_for_the_lead() {
    let (dir, mut c) = memory("never", &quiet());
    mode(&mut c, T0, "shadow").unwrap();
    add(&mut c, T0, "x", "review", Some(A));
    c.run_flow(T0 + SEC).unwrap();
    assert_eq!(step(&c, &format!("x:review:{A}:1")).state, WOULD);
    mode(&mut c, T0 + 10 * SEC, "act").unwrap();
    edit(&mut c, T0 + 10 * SEC, "driver", |a| {
        a.item = Some("x".into());
        a.driver = Some("lead".into());
    })
    .unwrap();
    c.run_flow(T0 + 20 * SEC).unwrap();
    assert!(flow_runs(&c).is_empty());
    // The machine stepped back to the shadow: the project stays `act`, the flow does not.
    edit(&mut c, T0 + 30 * SEC, "driver", |a| {
        a.item = Some("x".into());
        a.driver = Some("controller".into());
    })
    .unwrap();
    c.opts.flow = 1;
    c.run_flow(T0 + 40 * SEC).unwrap();
    assert!(flow_runs(&c).is_empty());
    assert!(
        mode(&mut c, T0 + 50 * SEC, "act").is_err(),
        "act needs the limit 2"
    );
    // All three allow it: the key written as `would` starts now, on the same key.
    c.opts.flow = 2;
    c.run_flow(T0 + 60 * SEC).unwrap();
    assert_eq!(
        flow_runs(&c)[0].rec.run_id,
        format!("flow:p|x:review:{A}:1")
    );
    done(&dir);
}

/// The three steps back, each with a step in flight: its result is told and moves nothing.
#[test]
fn each_step_back_leaves_the_running_step_and_its_result_moves_nothing() {
    for (n, back) in ["driver", "mode", "machine"].into_iter().enumerate() {
        let (dir, mut c) = memory(&format!("back{n}"), &quiet());
        add(&mut c, T0, "x", "review", Some(A));
        c.run_flow(T0 + SEC).unwrap();
        let id = format!("flow:p|x:review:{A}:1");
        match back {
            "driver" => {
                edit(&mut c, T0 + 2 * SEC, "driver", |a| {
                    a.item = Some("x".into());
                    a.driver = Some("lead".into());
                })
                .unwrap();
            }
            "mode" => {
                mode(&mut c, T0 + 2 * SEC, "shadow").unwrap();
            }
            _ => c.opts.flow = 0,
        }
        c.run_flow(T0 + 10 * SEC).unwrap();
        let run = c.store.run("p", &id).unwrap().unwrap();
        assert_ne!(run.rec.state, RunState::Finished, "{back}: not taken off");
        end(
            &mut c,
            T0 + 20 * SEC,
            &id,
            Outcome::Succeeded,
            Some(json!({"outcome": "approved"})),
        );
        c.run_flow(T0 + 30 * SEC).unwrap();
        let s = step(&c, &format!("x:review:{A}:1"));
        assert_eq!(
            (s.state.as_str(), s.result.as_deref()),
            (VOID, Some("approved")),
            "{back}"
        );
        assert!(said(&c, "the flow stepped back: nothing moves"), "{back}");
        if back == "machine" {
            c.opts.flow = 1;
        }
        c.run_flow(T0 + 40 * SEC).unwrap();
        assert_eq!(item(&c, "x").stage, "review", "{back}: nothing moves");
        assert_eq!(flow_runs(&c).len(), 1, "{back}: nothing new starts");
        done(&dir);
    }
}

#[test]
fn the_limit_in_the_middle_of_a_stage_holds_the_item_and_starts_nothing_instead() {
    let (dir, mut c) = memory("limit", &quiet());
    add(&mut c, T0, "x", "review", Some(A));
    c.run_flow(T0 + SEC).unwrap();
    let id = format!("flow:p|x:review:{A}:1");
    c.screen_limit(T0 + 60 * MIN).unwrap();
    c.run_flow(T0 + 10 * SEC).unwrap();
    let it = item(&c, "x");
    assert_eq!(
        (it.state.as_str(), it.wait_reason.as_deref()),
        (HELD, Some("subscription_limit"))
    );
    assert!(it.held_since_ms.is_some(), "the time of the stage stops");
    // The run that went ends with the limit; no run is put in its place while it stands.
    end(&mut c, T0 + MIN, &id, failed(), None);
    for n in 2..30 {
        c.run_flow(T0 + n * MIN).unwrap();
    }
    assert_eq!(
        flow_runs(&c).len(),
        1,
        "no new attempt while the limit stands"
    );
    assert_eq!(
        item(&c, "x").wait_reason.as_deref(),
        Some("subscription_limit")
    );
    // After the reset the retry goes.
    c.run_flow(T0 + 61 * MIN).unwrap();
    c.run_flow(T0 + 62 * MIN).unwrap();
    assert_eq!(flow_runs(&c).len(), 2);
    done(&dir);
}

#[test]
fn three_failed_starts_are_a_storm_and_hold_the_item() {
    let flow = quiet().replace(
        r#""review": {"run": "review", "per_sha": true,"#,
        r#""review": {"run": "review", "per_sha": true, "retries": 5,"#,
    );
    let (dir, mut c) = memory("storm", &flow);
    add(&mut c, T0, "x", "review", Some(A));
    let mut t = T0 + SEC;
    c.run_flow(t).unwrap();
    for attempt in 1..=3u32 {
        let id = format!("flow:p|x:review:{A}:{attempt}");
        let why = Outcome::StartFailed {
            code: StartFailure::ProgramNotFound,
            message: "gone".into(),
        };
        end(&mut c, t + SEC, &id, why, None);
        t += 10 * SEC;
        c.run_flow(t).unwrap();
        t += (60 << (attempt - 1)) * SEC;
        c.run_flow(t).unwrap();
    }
    let name = "p/flow:x:review";
    assert!(c.store.holds().unwrap().storm.blocked.contains_key(name));
    t += 10 * SEC;
    c.run_flow(t).unwrap();
    let it = item(&c, "x");
    assert_eq!(
        (it.state.as_str(), it.wait_reason.as_deref()),
        (HELD, Some("storm"))
    );
    assert_eq!(flow_runs(&c).len(), 3);
    let a = ClearArgs {
        storm: Some(name.into()),
        ..ClearArgs::default()
    };
    c.clear(t, a).unwrap();
    c.run_flow(t + 10 * SEC).unwrap();
    assert_eq!(flow_runs(&c).len(), 4, "cleared: it starts again");
    done(&dir);
}

#[test]
fn more_than_twelve_starts_in_ten_minutes_pause_the_project_until_resume() {
    let (dir, mut c) = memory("brake", &quiet());
    for n in 0..13 {
        let sha = format!("{n:07x}a");
        add(&mut c, T0, &format!("i{n}"), "review", Some(&sha));
    }
    c.run_flow(T0 + SEC).unwrap();
    assert_eq!(flow_runs(&c).len(), BRAKE_STARTS);
    let holds = c.store.holds().unwrap();
    assert!(holds.flow.paused.contains_key("p"));
    c.run_flow(T0 + 20 * SEC).unwrap();
    let waits: Vec<Option<String>> = (c.store.flow_items().unwrap().into_iter())
        .filter(|i| i.state != ACTIVE || i.wait_reason.is_some())
        .map(|i| i.wait_reason)
        .collect();
    assert!(
        waits
            .iter()
            .all(|w| w.as_deref() == Some("flow_storm") || w.as_deref() == Some("step")),
        "{waits:?}"
    );
    assert!(said(&c, "paused"));
    edit(&mut c, T0 + MIN, "resume", |_| {}).unwrap();
    c.run_flow(T0 + MIN + SEC).unwrap();
    assert_eq!(flow_runs(&c).len(), 13);
    assert!(c.store.holds().unwrap().flow.paused.is_empty());
    done(&dir);
}

/// Pre-mortem (b): a red main holds back every gated action, a retry that waits in the queue
/// too.
#[test]
fn a_red_main_holds_back_a_gated_retry_already_queued() {
    let (dir, mut c) = memory("gate", &quiet());
    c.opts.project_limit = 1;
    // Another run of the project holds its one place: the merge waits in the queue.
    let req = RunRequest {
        project: "p".into(),
        run_id: "busy".into(),
        task: None,
        cmd: vec!["node".into()],
        cwd: dir.display().to_string(),
        stdin: None,
        env: None,
        limits: None,
        timeout_s: 600,
        start_within_s: None,
        silence_s: None,
        slot: None,
        priority: None,
        uses: Vec::new(),
        report: None,
    };
    let raw = serde_json::to_value(&req).unwrap();
    c.submit(T0, req, &raw).unwrap();
    fact(&mut c, T0, "feat/x", A, FactKind::Ci, "passed");
    add(&mut c, T0, "x", "merge", None);
    c.run_flow(T0 + SEC).unwrap();
    let id = format!("flow:p|x:merge:{A}:1");
    assert_eq!(
        c.store.run("p", &id).unwrap().unwrap().rec.state,
        RunState::Queued
    );
    // Main goes red: the queued merge is taken back, it never ran.
    fact(&mut c, T0 + 2 * SEC, "main", M1, FactKind::Ci, "failed");
    c.run_flow(T0 + 10 * SEC).unwrap();
    c.run_flow(T0 + 20 * SEC).unwrap();
    let run = c.store.run("p", &id).unwrap().unwrap();
    assert!(
        matches!(run.rec.outcome, Some(Outcome::Cancelled { .. })),
        "{:?}",
        run.rec.outcome
    );
    assert_eq!(
        step(&c, &format!("x:merge:{A}:1")).outcome.as_deref(),
        Some("gated")
    );
    let it = item(&c, "x");
    assert_eq!((it.attempt, it.failures, it.interrupted), (2, 0, 0));
    assert_eq!(
        (it.state.as_str(), it.wait_reason.as_deref()),
        (HELD, Some("main_red"))
    );
    // Green again: the merge starts, attempt 2.
    end(&mut c, T0 + 30 * SEC, "busy", Outcome::Succeeded, None);
    fact(&mut c, T0 + 30 * SEC, "main", M1, FactKind::Ci, "passed");
    c.run_flow(T0 + 40 * SEC).unwrap();
    assert_eq!(
        flow_runs(&c).last().unwrap().rec.run_id,
        format!("flow:p|x:merge:{A}:2")
    );
    done(&dir);
}

/// Pre-mortem (a): a key is acted on once, also across a restart of the service at each state
/// of its step.
#[test]
fn a_key_is_never_acted_on_twice_across_restarts() {
    let dir = folder("restart", &quiet());
    let db = dir.join("ghorc.db");
    let open = |now| SqliteStore::open(&db, 256, now).unwrap();
    let mut c = acting(open(T0), &dir, T0);
    fact(&mut c, T0, "feat/x", A, FactKind::Ci, "running");
    add(&mut c, T0, "x", "review", None);
    // Written and not submitted, as a crash between the two leaves it.
    let key = format!("p|x:review:{A}:1");
    let mut it = item(&c, "x");
    it.sha = Some(A.into());
    let row = StepRow {
        key: key.clone(),
        project: "p".into(),
        item: Some("x".into()),
        command: "review".into(),
        run_id: Some(run_id_of(&key)),
        state: INTENDED.into(),
        at_ms: T0,
        ..StepRow::default()
    };
    c.store
        .atomic(|s| {
            s.put_flow_step(&row)?;
            s.put_flow_item(&it)
        })
        .unwrap();
    drop(c);
    let mut c = start(open(T0 + MIN), &dir, T0 + MIN, 2);
    c.run_flow(T0 + MIN).unwrap();
    let ids: Vec<String> = flow_runs(&c).into_iter().map(|r| r.rec.run_id).collect();
    assert_eq!(ids, [run_id_of(&key)]);
    for n in 2..5 {
        c.run_flow(T0 + n * MIN).unwrap();
    }
    assert_eq!(flow_runs(&c).len(), 1);
    // Running when the service stopped: interrupted, the next attempt is a new key.
    drop(c);
    let mut c = start(open(T0 + 10 * MIN), &dir, T0 + 10 * MIN, 2);
    for n in 0..4 {
        c.run_flow(T0 + 10 * MIN + n * 10 * SEC).unwrap();
    }
    let ids: Vec<String> = flow_runs(&c).into_iter().map(|r| r.rec.run_id).collect();
    assert_eq!(
        ids,
        [run_id_of(&key), run_id_of(&format!("p|x:review:{A}:2"))]
    );
    let keys: Vec<String> = c
        .store
        .flow_steps()
        .unwrap()
        .into_iter()
        .map(|s| s.key)
        .collect();
    let mut unique = keys.clone();
    unique.dedup();
    assert_eq!(keys, unique);
    done(&dir);
}

// ---------------------------------------------------------------- claims

/// The pane of the worker session `session`, seen by the service the first time it is named.
fn pane_of<S: Store>(c: &mut Tested<S>, session: &str) -> String {
    let pane = format!("w-{session}");
    if c.store.session(session).unwrap().is_none() {
        let row = crate::daemon::report::tests::session(session, &pane, Some(pane.as_str()));
        c.store.atomic(|t| t.put_session(&row)).unwrap();
    }
    pane
}

fn claim<S: Store>(c: &mut Tested<S>, now: u64, session: &str, item: Option<&str>) -> Reply<Value> {
    let pane = pane_of(c, session);
    edit(c, now, "claim", |a| {
        a.pane = Some(pane);
        a.item = item.map(String::from);
    })
}

fn finish_claim<S: Store>(
    c: &mut Tested<S>,
    now: u64,
    session: &str,
    item: &str,
    generation: u64,
    word: &str,
    head: Option<&str>,
) -> Reply<Value> {
    let pane = pane_of(c, session);
    edit(c, now, "done", |a| {
        a.pane = Some(pane);
        a.item = Some(item.into());
        a.generation = Some(generation);
        a.outcome = Some(word.into());
        a.head_sha = head.map(String::from);
    })
}

/// The formula with `implement` claimed by sessions only: one pool run would take the item.
fn sessions_only(c: &mut Tested) {
    c.opts.slots = 1;
}

#[test]
fn a_pool_run_is_handed_the_next_ready_item_at_its_start() {
    let (dir, mut c) = memory("pool", &quiet());
    add(&mut c, T0, "x", "implement", Some(A));
    add(&mut c, T0 + SEC, "y", "implement", Some(B));
    c.run_flow(T0 + 2 * SEC).unwrap();
    let pools: Vec<RunRow> = flow_runs(&c)
        .into_iter()
        .filter(|r| pool_run(&r.rec.run_id))
        .collect();
    assert_eq!(pools.len(), 2, "one run per ready item");
    // The oldest item went to the first run, its line filled and its claim file named.
    let first = &pools[0];
    assert_eq!(
        first.rec.cmd[1..],
        ["scripts/wf/flow.mjs", "implement", "x", "feat/x", "1"]
    );
    let file = first.claim_file.clone().expect("GHORC_CLAIM");
    let body: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
    assert_eq!(
        (
            body["item"].as_str(),
            body["generation"].as_u64(),
            body["sha"].as_str()
        ),
        (Some("x"), Some(1), Some(A))
    );
    let claim = c.store.flow_claim(&item_id("p", "x")).unwrap().unwrap();
    assert_eq!(
        (claim.generation, claim.holder.as_str()),
        (1, format!("run:{}", first.rec.run_id).as_str())
    );
    assert_eq!(item(&c, "x").generation, 1);
    // Its result moves the item once the push is seen.
    let id = first.rec.run_id.clone();
    end(
        &mut c,
        T0 + MIN,
        &id,
        Outcome::Succeeded,
        Some(json!({"outcome": "done", "head_sha": B})),
    );
    assert!(c.store.flow_claim(&item_id("p", "x")).unwrap().is_some());
    c.run_flow(T0 + MIN + SEC).unwrap();
    assert!(
        c.store.flow_claim(&item_id("p", "x")).unwrap().is_none(),
        "the end of the run frees it"
    );
    assert!(!Path::new(&file).exists());
    assert_eq!(item(&c, "x").wait_reason.as_deref(), Some("push"));
    fact(&mut c, T0 + 2 * MIN, "feat/x", B, FactKind::Ci, "running");
    c.run_flow(T0 + 2 * MIN + SEC).unwrap();
    let it = item(&c, "x");
    assert_eq!((it.stage.as_str(), it.sha.as_deref()), ("review", Some(B)));
    done(&dir);
}

#[test]
fn a_pool_run_with_no_ready_item_ends_idle() {
    let (dir, mut c) = memory("idle", &quiet());
    let key = "p|pool:implement:7";
    let mut row = StepRow {
        key: key.into(),
        project: "p".into(),
        command: "implement".into(),
        run_id: Some(run_id_of(key)),
        state: INTENDED.into(),
        at_ms: T0,
        ..StepRow::default()
    };
    c.store.atomic(|s| s.put_flow_step(&row)).unwrap();
    c.submit_pool(T0, "p", "implement", &mut row).unwrap();
    let run = c.store.run("p", &run_id_of(key)).unwrap().unwrap();
    assert_eq!(
        (run.rec.state, run.rec.outcome.clone()),
        (RunState::Finished, Some(Outcome::Succeeded))
    );
    assert!(
        run.rec.pid.is_none() && run.claim_file.is_none(),
        "no process, no claim"
    );
    c.run_flow(T0 + SEC).unwrap();
    assert_eq!(
        step(&c, "pool:implement:7").outcome.as_deref(),
        Some("idle")
    );
    assert!(c.store.flow_claims().unwrap().is_empty());
    done(&dir);
}

#[test]
fn two_workers_on_one_item_the_second_gets_conflict() {
    let (dir, mut c) = memory("two", &quiet());
    sessions_only(&mut c);
    // A run of another project holds the one slot: no pool run starts.
    let busy = RunRequest {
        project: "q".into(),
        run_id: "busy".into(),
        task: None,
        cmd: vec!["node".into()],
        cwd: dir.display().to_string(),
        stdin: None,
        env: None,
        limits: None,
        timeout_s: 600,
        start_within_s: None,
        silence_s: None,
        slot: None,
        priority: None,
        uses: Vec::new(),
        report: None,
    };
    let raw = serde_json::to_value(&busy).unwrap();
    c.submit(T0, busy, &raw).unwrap();
    add(&mut c, T0, "x", "implement", Some(A));
    c.run_flow(T0 + SEC).unwrap();
    let got = claim(&mut c, T0 + 2 * SEC, "s1", None).unwrap();
    assert_eq!(
        (got["item"].as_str(), got["generation"].as_u64()),
        (Some("x"), Some(1))
    );
    let e = claim(&mut c, T0 + 3 * SEC, "s2", Some("x")).unwrap_err();
    assert_eq!(e.code, ErrorCode::Conflict);
    assert!(e.message.contains("session:s1"), "{}", e.message);
    // Nobody else ready either.
    assert_eq!(
        claim(&mut c, T0 + 3 * SEC, "s2", None).unwrap_err().code,
        ErrorCode::Conflict
    );
    // In the shadow no claim is handed out.
    mode(&mut c, T0 + 4 * SEC, "shadow").unwrap();
    let e = claim(&mut c, T0 + 5 * SEC, "s2", None).unwrap_err();
    assert!(e.message.starts_with("shadow"), "{}", e.message);
    done(&dir);
}

fn claimed_by_session(name: &str) -> (PathBuf, Tested) {
    let (dir, mut c) = memory(name, &quiet());
    c.opts.slots = 1;
    let busy = RunRequest {
        project: "q".into(),
        run_id: "busy".into(),
        task: None,
        cmd: vec!["node".into()],
        cwd: dir.display().to_string(),
        stdin: None,
        env: None,
        limits: None,
        timeout_s: 14_400,
        start_within_s: None,
        silence_s: None,
        slot: None,
        priority: None,
        uses: Vec::new(),
        report: None,
    };
    let raw = serde_json::to_value(&busy).unwrap();
    c.submit(T0, busy, &raw).unwrap();
    add(&mut c, T0, "x", "implement", Some(A));
    c.run_flow(T0 + SEC).unwrap();
    claim(&mut c, T0 + 2 * SEC, "s1", None).unwrap();
    (dir, c)
}

#[test]
fn a_result_of_an_old_generation_moves_nothing() {
    let (dir, mut c) = claimed_by_session("stale");
    edit(&mut c, T0 + 3 * SEC, "release", |a| {
        a.item = Some("x".into())
    })
    .unwrap();
    let it = item(&c, "x");
    assert_eq!((it.generation, it.attempt), (2, 2));
    let e = finish_claim(&mut c, T0 + 4 * SEC, "s1", "x", 1, "done", Some(B)).unwrap_err();
    assert!(e.message.starts_with("stale_generation"), "{}", e.message);
    assert!((c.store.flow_journal().unwrap().iter()).any(|l| l.cause == "stale_generation"));
    fact(&mut c, T0 + 5 * SEC, "feat/x", B, FactKind::Ci, "running");
    c.run_flow(T0 + 10 * SEC).unwrap();
    assert_eq!(item(&c, "x").stage, "implement", "nothing moved");
    // A new claim is generation 3, and its result counts.
    let got = claim(&mut c, T0 + 20 * SEC, "s2", None).unwrap();
    assert_eq!(got["generation"].as_u64(), Some(3));
    // It started on B (the head the item took): it pushes C.
    finish_claim(&mut c, T0 + 21 * SEC, "s2", "x", 3, "done", Some(C)).unwrap();
    fact(&mut c, T0 + 22 * SEC, "feat/x", C, FactKind::Ci, "running");
    c.run_flow(T0 + 30 * SEC).unwrap();
    assert_eq!(item(&c, "x").stage, "review");
    done(&dir);
}

#[test]
fn a_pool_run_released_from_its_item_brings_a_stale_result() {
    let (dir, mut c) = memory("stale-run", &quiet());
    add(&mut c, T0, "x", "implement", Some(A));
    c.run_flow(T0 + SEC).unwrap();
    let id = flow_runs(&c)[0].rec.run_id.clone();
    edit(&mut c, T0 + 2 * SEC, "release", |a| {
        a.item = Some("x".into())
    })
    .unwrap();
    end(
        &mut c,
        T0 + 3 * SEC,
        &id,
        Outcome::Succeeded,
        Some(json!({"outcome": "done", "head_sha": B})),
    );
    c.run_flow(T0 + 10 * SEC).unwrap();
    assert_eq!(
        step(&c, &format!("x:implement:{A}:1")).outcome.as_deref(),
        Some("stale")
    );
    assert!((c.store.flow_journal().unwrap().iter()).any(|l| l.cause == "stale_generation"));
    assert_eq!(item(&c, "x").stage, "implement");
    done(&dir);
}

#[test]
fn the_claim_of_a_session_and_of_a_run_expire() {
    // A session that shows no work for 30 minutes.
    let (dir, mut c) = claimed_by_session("expire-session");
    c.run_flow(T0 + 20 * MIN).unwrap();
    assert!(c.store.flow_claim(&item_id("p", "x")).unwrap().is_some());
    let pane = pane_of(&mut c, "s1");
    edit(&mut c, T0 + 25 * MIN, "claim", |a| {
        a.pane = Some(pane);
        a.item = Some("x".into());
        a.renew = true;
    })
    .unwrap();
    c.run_flow(T0 + 40 * MIN).unwrap();
    assert!(
        c.store.flow_claim(&item_id("p", "x")).unwrap().is_some(),
        "renewed"
    );
    c.run_flow(T0 + 56 * MIN).unwrap();
    assert!(c.store.flow_claim(&item_id("p", "x")).unwrap().is_none());
    let s = step(&c, &format!("x:implement:{A}:1"));
    assert_eq!(s.outcome.as_deref(), Some("claim_expired"));
    c.run_flow(T0 + 57 * MIN).unwrap();
    let it = item(&c, "x");
    assert_eq!(
        (it.generation, it.failures, it.attempt),
        (2, 1, 2),
        "a retry is spent"
    );
    done(&dir);
    // A run that has not ended past its time.
    let (dir, mut c) = memory("expire-run", &quiet());
    add(&mut c, T0, "x", "implement", Some(A));
    c.run_flow(T0 + SEC).unwrap();
    c.run_flow(T0 + 7_000 * SEC).unwrap();
    assert!(c.store.flow_claim(&item_id("p", "x")).unwrap().is_some());
    c.run_flow(T0 + 7_202 * SEC).unwrap();
    assert!(c.store.flow_claim(&item_id("p", "x")).unwrap().is_none());
    assert_eq!(
        step(&c, &format!("x:implement:{A}:1")).outcome.as_deref(),
        Some("claim_expired")
    );
    assert_eq!(item(&c, "x").generation, 2);
    done(&dir);
}

#[test]
fn a_restart_after_the_hand_out_frees_the_claim_and_spends_no_retry() {
    let dir = folder("handout", &quiet());
    let db = dir.join("ghorc.db");
    let open = |now| SqliteStore::open(&db, 256, now).unwrap();
    let mut c = acting(open(T0), &dir, T0);
    add(&mut c, T0, "x", "implement", Some(A));
    c.run_flow(T0 + SEC).unwrap();
    // `starting` and the claim are one write: both are there, or neither.
    let id = flow_runs(&c)[0].rec.run_id.clone();
    let run = c.store.run("p", &id).unwrap().unwrap();
    assert!(run.claim_file.is_some());
    assert!(c.store.flow_claim(&item_id("p", "x")).unwrap().is_some());
    drop(c);
    let mut c = start(open(T0 + MIN), &dir, T0 + MIN, 2);
    let run = c.store.run("p", &id).unwrap().unwrap();
    assert!(matches!(run.rec.outcome, Some(Outcome::Interrupted { .. })));
    c.run_flow(T0 + MIN).unwrap();
    assert!(
        c.store.flow_claim(&item_id("p", "x")).unwrap().is_none() || item(&c, "x").attempt == 2
    );
    let it = item(&c, "x");
    assert_eq!((it.attempt, it.failures, it.interrupted), (2, 0, 1));
    // The item is handed out again, to a new run, generation 2.
    c.run_flow(T0 + MIN + 10 * SEC).unwrap();
    let claim = c.store.flow_claim(&item_id("p", "x")).unwrap().unwrap();
    assert_eq!(claim.generation, 2);
    assert_ne!(claim.holder, format!("run:{id}"));
    done(&dir);
}

#[test]
fn done_without_a_push_and_a_push_of_another_head_fail_the_step() {
    let (dir, mut c) = claimed_by_session("push");
    // No head named: no result.
    finish_claim(&mut c, T0 + 3 * SEC, "s1", "x", 1, "done", None).unwrap();
    c.run_flow(T0 + 10 * SEC).unwrap();
    assert_eq!(
        step(&c, &format!("x:implement:{A}:1")).outcome.as_deref(),
        Some("no_result")
    );
    // The backoff, then a new claim; the branch shows another head than the one named.
    c.run_flow(T0 + 80 * SEC).unwrap();
    let it = item(&c, "x");
    assert_eq!((it.attempt, it.failures), (2, 1));
    let got = claim(&mut c, T0 + 90 * SEC, "s1", None).unwrap();
    let g = got["generation"].as_u64().unwrap();
    finish_claim(&mut c, T0 + 100 * SEC, "s1", "x", g, "done", Some(B)).unwrap();
    fact(&mut c, T0 + 101 * SEC, "feat/x", C, FactKind::Ci, "running");
    c.run_flow(T0 + 110 * SEC).unwrap();
    assert_eq!(item(&c, "x").wait_reason.as_deref(), Some("push"));
    assert_eq!(
        item(&c, "x").sha.as_deref(),
        Some(A),
        "the head waits for the step"
    );
    c.run_flow(T0 + 100 * SEC + 16 * MIN).unwrap();
    let it = item(&c, "x");
    assert_eq!(
        (it.stage.as_str(), it.failures),
        ("implement", 2),
        "not_pushed spends a retry"
    );
    c.run_flow(T0 + 100 * SEC + 17 * MIN).unwrap();
    assert_eq!(
        item(&c, "x").sha.as_deref(),
        Some(C),
        "the next attempt takes the head"
    );
    done(&dir);
}

#[test]
fn ci_failed_goes_to_the_steward_and_its_fix_back_to_review_on_the_new_head() {
    let (dir, mut c) = memory("steward", &quiet());
    fact(&mut c, T0, "feat/x", A, FactKind::Ci, "running");
    add(&mut c, T0, "x", "ci", None);
    c.run_flow(T0 + SEC).unwrap();
    fact(&mut c, T0 + 2 * SEC, "feat/x", A, FactKind::Ci, "failed");
    c.run_flow(T0 + 10 * SEC).unwrap();
    let it = item(&c, "x");
    assert_eq!(
        (it.stage.as_str(), it.cause.as_deref()),
        ("steward", Some("ci_failed"))
    );
    let run = flow_runs(&c).pop().unwrap();
    assert_eq!(run.rec.run_id, format!("flow:p|x:steward:{A}:1"));
    assert_eq!(run.rec.cmd.last().map(String::as_str), Some("ci_failed"));
    end(
        &mut c,
        T0 + MIN,
        &run.rec.run_id,
        Outcome::Succeeded,
        Some(json!({"outcome": "fixed", "head_sha": B})),
    );
    fact(&mut c, T0 + MIN, "feat/x", B, FactKind::Ci, "running");
    c.run_flow(T0 + MIN + 10 * SEC).unwrap();
    let it = item(&c, "x");
    assert_eq!(
        (it.stage.as_str(), it.sha.as_deref(), it.attempt),
        ("review", Some(B), 1)
    );
    let run = flow_runs(&c).pop().unwrap();
    assert_eq!(run.rec.run_id, format!("flow:p|x:review:{B}:1"));
    done(&dir);
}

#[test]
fn on_main_red_starts_once_per_red_head_in_act() {
    let (dir, mut c) = memory("revert", &quiet());
    fact(&mut c, T0, "main", M1, FactKind::Ci, "failed");
    c.run_flow(T0 + SEC).unwrap();
    assert!(flow_runs(&c).is_empty(), "one failure is no red yet");
    fact(&mut c, T0 + 10 * SEC, "main", M1, FactKind::Ci, "failed");
    c.run_flow(T0 + 20 * SEC).unwrap();
    fact(&mut c, T0 + 30 * SEC, "main", M1, FactKind::Ci, "failed");
    c.run_flow(T0 + 40 * SEC).unwrap();
    let runs: Vec<RunRow> = flow_runs(&c);
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].rec.run_id, format!("flow:p|main:{M1}"));
    assert_eq!(
        runs[0].rec.cmd[1..],
        ["scripts/wf/flow.mjs", "revert-main", M1]
    );
    done(&dir);
}

// ---------------------------------------------------------------- fix round 1

/// A run of the project `q` that holds the one slot of the machine.
fn busy<S: Store>(c: &mut Tested<S>, dir: &Path) {
    c.opts.slots = 1;
    let req = RunRequest {
        project: "q".into(),
        run_id: "busy".into(),
        task: None,
        cmd: vec!["node".into()],
        cwd: dir.display().to_string(),
        stdin: None,
        env: None,
        limits: None,
        timeout_s: 14_400,
        start_within_s: None,
        silence_s: None,
        slot: None,
        priority: None,
        uses: Vec::new(),
        report: None,
    };
    let raw = serde_json::to_value(&req).unwrap();
    c.submit(T0, req, &raw).unwrap();
}

fn end_busy<S: Store>(c: &mut Tested<S>, now: u64) {
    c.finish("q", "busy", now, Outcome::Succeeded).unwrap();
}

fn rolled_back(run: &RunRow) -> bool {
    matches!(&run.rec.outcome, Some(Outcome::Cancelled { reason: Some(r) }) if r == "rolled_back")
}

/// P1: a run queued behind the limit of the subscription when the flow steps back (each of
/// the three steps) is taken back; at the reset nothing starts. In act again the item takes
/// the next attempt.
#[test]
fn a_run_queued_behind_the_limit_never_starts_after_a_step_back() {
    for back in ["driver", "mode", "machine"] {
        let (dir, mut c) = memory(&format!("queued-{back}"), &quiet());
        busy(&mut c, &dir);
        add(&mut c, T0, "x", "review", Some(A));
        c.run_flow(T0 + SEC).unwrap();
        let id = format!("flow:p|x:review:{A}:1");
        assert_eq!(
            c.store.run("p", &id).unwrap().unwrap().rec.state,
            RunState::Queued
        );
        c.screen_limit(T0 + 60 * MIN).unwrap();
        end_busy(&mut c, T0 + 2 * SEC);
        assert_eq!(
            c.store.run("p", &id).unwrap().unwrap().rec.state,
            RunState::Queued,
            "{back}: the limit holds it"
        );
        match back {
            "driver" => {
                edit(&mut c, T0 + 3 * SEC, "driver", |a| {
                    a.item = Some("x".into());
                    a.driver = Some("lead".into());
                })
                .unwrap();
            }
            "mode" => {
                mode(&mut c, T0 + 3 * SEC, "shadow").unwrap();
            }
            _ => c.opts.flow = 0,
        }
        c.run_flow(T0 + 10 * SEC).unwrap();
        // The reset: nothing starts.
        for n in [61, 62, 63] {
            c.tick(T0 + n * MIN).unwrap();
            c.run_flow(T0 + n * MIN).unwrap();
        }
        let run = c.store.run("p", &id).unwrap().unwrap();
        assert!(rolled_back(&run), "{back}: {:?}", run.rec.outcome);
        assert!(run.rec.pid.is_none(), "{back}: it never ran");
        assert_eq!(flow_runs(&c).len(), 1, "{back}: nothing else starts");
        let s = step(&c, &format!("x:review:{A}:1"));
        assert_eq!(
            (s.state.as_str(), s.outcome.as_deref()),
            (WOULD, Some("rolled_back")),
            "{back}"
        );
        let it = item(&c, "x");
        assert_eq!((it.stage.as_str(), it.failures), ("review", 0), "{back}");
        // Acted on again: its key is spent, the next attempt starts.
        match back {
            "driver" => {
                edit(&mut c, T0 + 70 * MIN, "driver", |a| {
                    a.item = Some("x".into());
                    a.driver = Some("controller".into());
                })
                .unwrap();
            }
            "mode" => {
                mode(&mut c, T0 + 70 * MIN, "act").unwrap();
            }
            _ => c.opts.flow = 2,
        }
        c.run_flow(T0 + 70 * MIN + SEC).unwrap();
        let last = flow_runs(&c).pop().unwrap();
        assert_eq!(last.rec.run_id, format!("flow:p|x:review:{A}:2"), "{back}");
        done(&dir);
    }
}

/// P1: a run of a step taken out of act between two passes is refused at its start.
#[test]
fn a_queued_run_whose_item_is_not_acted_on_is_refused_at_its_start() {
    let (dir, mut c) = memory("begin", &quiet());
    busy(&mut c, &dir);
    add(&mut c, T0, "x", "review", Some(A));
    c.run_flow(T0 + SEC).unwrap();
    let id = format!("flow:p|x:review:{A}:1");
    mode(&mut c, T0 + 2 * SEC, "shadow").unwrap();
    // No pass in between: the slot frees and the queue is walked.
    end_busy(&mut c, T0 + 3 * SEC);
    let run = c.store.run("p", &id).unwrap().unwrap();
    assert!(rolled_back(&run), "{:?}", run.rec.outcome);
    assert!(run.rec.pid.is_none());
    assert_eq!(step(&c, &format!("x:review:{A}:1")).state, WOULD);
    assert!(said(&c, "taken back before it started"));
    done(&dir);
}

/// P2: a review pool whose worker still holds the item on an old head submits no run that
/// would end idle, and the project is never paused for it.
#[test]
fn a_claimed_item_on_a_new_head_brings_no_idle_pool_runs() {
    let flow = quiet().replace(
        r#""review": {"run": "review", "per_sha": true,"#,
        r#""review": {"run": "review", "per_sha": true, "claim": true,"#,
    );
    assert_ne!(flow, quiet());
    let (dir, mut c) = memory("churn", &flow);
    add(&mut c, T0, "x", "review", Some(A));
    c.run_flow(T0 + SEC).unwrap();
    let pools = |c: &Tested| {
        (flow_runs(c).into_iter())
            .filter(|r| pool_run(&r.rec.run_id))
            .count()
    };
    assert_eq!(pools(&c), 1);
    assert!(c.store.flow_claim(&item_id("p", "x")).unwrap().is_some());
    fact(&mut c, T0 + 2 * SEC, "feat/x", B, FactKind::Ci, "running");
    for n in 1..=40 {
        c.run_flow(T0 + 2 * SEC + n * 10 * SEC).unwrap();
    }
    assert_eq!(item(&c, "x").sha.as_deref(), Some(B));
    assert_eq!(pools(&c), 1, "no run that would end idle");
    assert!(c.store.holds().unwrap().flow.paused.is_empty());
    assert!(!said(&c, "paused"));
    done(&dir);
}

/// P2: the line of a pool run is made at its start from what is approved then: a file edited
/// after the submit starts nothing and hands nothing out.
#[test]
fn a_pool_run_takes_its_line_from_what_is_approved_at_its_start() {
    let (dir, mut c) = memory("approved", &quiet());
    busy(&mut c, &dir);
    add(&mut c, T0, "x", "implement", Some(A));
    c.run_flow(T0 + SEC).unwrap();
    let id = flow_runs(&c)[0].rec.run_id.clone();
    assert!(pool_run(&id));
    let file = dir.join(".claude/ghorc.json");
    let text = std::fs::read_to_string(&file).unwrap();
    let from = r#""implement","{item}","{branch}","{attempt}""#;
    assert!(text.contains(from));
    let edited = text.replace(from, r#""implement","{item}","{branch}","--all""#);
    std::fs::write(&file, edited).unwrap();
    end_busy(&mut c, T0 + 2 * SEC);
    let run = c.store.run("p", &id).unwrap().unwrap();
    assert!(
        matches!(&run.rec.outcome, Some(Outcome::Cancelled { reason: Some(r) }) if r == "not_listed"),
        "{:?}",
        run.rec.outcome
    );
    assert!(run.rec.pid.is_none() && run.claim_file.is_none());
    assert!(!run.rec.cmd.iter().any(|a| a == "--all"));
    assert!(c.store.flow_claim(&item_id("p", "x")).unwrap().is_none());
    assert_eq!(item(&c, "x").generation, 0, "nothing handed out");
    let pool = (c.store.flow_steps().unwrap().into_iter())
        .find(|s| s.run_id.as_deref() == Some(id.as_str()))
        .unwrap();
    assert_eq!(pool.outcome.as_deref(), Some("not_listed"));
    done(&dir);
}

/// P2 (the lead's word): on a stage that pushes, a result naming the head its step started on
/// asks for a decision.
#[test]
fn a_pushing_step_whose_result_names_its_own_head_asks() {
    let (dir, mut c) = claimed_by_session("own-head");
    finish_claim(&mut c, T0 + 3 * SEC, "s1", "x", 1, "done", Some(A)).unwrap();
    c.run_flow(T0 + 10 * SEC).unwrap();
    let it = item(&c, "x");
    assert_eq!(
        (
            it.stage.as_str(),
            it.state.as_str(),
            it.wait_reason.as_deref()
        ),
        ("implement", NEEDS_DECISION, Some("head_unchanged"))
    );
    done(&dir);
}

/// P3: an `intended` step whose key is no longer the item's is closed, never submitted.
#[test]
fn an_intended_step_of_an_old_key_is_closed_gone() {
    let (dir, mut c) = memory("intended", &quiet());
    busy(&mut c, &dir);
    add(&mut c, T0, "x", "review", Some(B));
    let key = format!("p|x:review:{A}:1");
    let row = StepRow {
        key: key.clone(),
        project: "p".into(),
        item: Some("x".into()),
        command: "review".into(),
        run_id: Some(run_id_of(&key)),
        state: INTENDED.into(),
        at_ms: T0,
        ..StepRow::default()
    };
    c.store.atomic(|s| s.put_flow_step(&row)).unwrap();
    c.run_flow(T0 + SEC).unwrap();
    let s = step(&c, &format!("x:review:{A}:1"));
    assert_eq!(
        (s.state.as_str(), s.outcome.as_deref()),
        (FINISHED, Some("gone"))
    );
    assert!(c.store.run("p", &run_id_of(&key)).unwrap().is_none());
    done(&dir);
}

/// P2 and P3: a worker acts for the session of its pane only, and holds one claim at a time.
#[test]
fn a_session_acts_for_itself_and_holds_one_claim() {
    let (dir, mut c) = claimed_by_session("one");
    add(&mut c, T0 + 3 * SEC, "y", "implement", Some(B));
    c.run_flow(T0 + 4 * SEC).unwrap();
    // A second claim while the first lives.
    let e = claim(&mut c, T0 + 5 * SEC, "s1", None).unwrap_err();
    assert_eq!(e.code, ErrorCode::Conflict);
    assert!(e.message.contains("this session holds x"), "{}", e.message);
    // Another session cannot end, renew or take over the claim of s1.
    let e = finish_claim(&mut c, T0 + 6 * SEC, "s2", "x", 1, "done", Some(B)).unwrap_err();
    assert!(e.message.starts_with("stale_generation"), "{}", e.message);
    let pane = pane_of(&mut c, "s2");
    let e = edit(&mut c, T0 + 6 * SEC, "claim", |a| {
        a.pane = Some(pane);
        a.item = Some("x".into());
        a.renew = true;
    })
    .unwrap_err();
    assert_eq!(e.code, ErrorCode::Conflict);
    let held = c.store.flow_claim(&item_id("p", "x")).unwrap().unwrap();
    assert_eq!(held.holder, "session:s1");
    // No pane, or a pane no session holds: refused.
    let e = edit(&mut c, T0 + 7 * SEC, "claim", |_| {}).unwrap_err();
    assert_eq!(e.code, ErrorCode::InvalidRequest, "{}", e.message);
    let e = edit(&mut c, T0 + 7 * SEC, "claim", |a| {
        a.pane = Some("w-nobody".into())
    })
    .unwrap_err();
    assert_eq!(e.code, ErrorCode::NotFound);
    // Done with x: s1 may take y.
    finish_claim(&mut c, T0 + 8 * SEC, "s1", "x", 1, "done", Some(C)).unwrap();
    let got = claim(&mut c, T0 + 9 * SEC, "s1", None).unwrap();
    assert_eq!(got["item"].as_str(), Some("y"));
    done(&dir);
}

// ---------------------------------------------------------------- fix round 2

/// N1: the holder of a claim goes by the pane (or terminal) of the caller, never a session
/// title: a title given as the pane is refused for `done`.
#[test]
fn a_title_used_as_the_pane_is_refused_for_done() {
    let (dir, mut c) = claimed_by_session("title");
    let mut s1 = c.store.session("s1").unwrap().unwrap();
    s1.info.title = Some("worker-x".into());
    c.store.atomic(|t| t.put_session(&s1)).unwrap();
    let e = edit(&mut c, T0 + 3 * SEC, "done", |a| {
        a.pane = Some("worker-x".into());
        a.item = Some("x".into());
        a.generation = Some(1);
        a.outcome = Some("done".into());
        a.head_sha = Some(B.into());
    })
    .unwrap_err();
    assert_eq!(e.code, ErrorCode::NotFound, "{}", e.message);
    let held = c.store.flow_claim(&item_id("p", "x")).unwrap().unwrap();
    assert_eq!(held.holder, "session:s1");
    // Its pane is still the way.
    finish_claim(&mut c, T0 + 4 * SEC, "s1", "x", 1, "done", Some(B)).unwrap();
    assert!(c.store.flow_claim(&item_id("p", "x")).unwrap().is_none());
    done(&dir);
}

/// N2: a queued merge whose arguments were edited and approved again is taken back at its
/// start (no retry spent) and the next attempt starts with the new line.
#[test]
fn a_queued_merge_whose_arguments_were_re_approved_starts_with_the_new_line_next() {
    let (dir, mut c) = memory("reapproved", &quiet());
    busy(&mut c, &dir);
    add(&mut c, T0, "x", "merge", Some(A));
    c.run_flow(T0 + SEC).unwrap();
    let id = format!("flow:p|x:merge:{A}:1");
    assert_eq!(
        c.store.run("p", &id).unwrap().unwrap().rec.state,
        RunState::Queued
    );
    let file = dir.join(".claude/ghorc.json");
    let text = std::fs::read_to_string(&file).unwrap();
    let from = r#""merge","{item}","{branch}","{sha}""#;
    assert!(text.contains(from));
    let edited = text.replace(from, r#""merge","{item}","{branch}","{sha}","--squash""#);
    std::fs::write(&file, edited).unwrap();
    let a = OrdersApproveArgs {
        project: "p".into(),
        expect: None,
    };
    c.orders_approve(T0 + 2 * SEC, a).unwrap();
    end_busy(&mut c, T0 + 3 * SEC);
    let run = c.store.run("p", &id).unwrap().unwrap();
    assert!(rolled_back(&run), "{:?}", run.rec.outcome);
    assert!(run.rec.pid.is_none(), "the old line never ran");
    let s = step(&c, &format!("x:merge:{A}:1"));
    assert_eq!(
        (s.state.as_str(), s.outcome.as_deref()),
        (WOULD, Some("rolled_back"))
    );
    assert!(said(&c, "not the one approved now"));
    c.run_flow(T0 + 4 * SEC).unwrap();
    let next = c
        .store
        .run("p", &format!("flow:p|x:merge:{A}:2"))
        .unwrap()
        .expect("the next attempt");
    assert_eq!(next.rec.cmd.last().map(String::as_str), Some("--squash"));
    assert!(!rolled_back(&next), "{:?}", next.rec.outcome);
    assert_eq!(item(&c, "x").failures, 0, "no retry spent");
    done(&dir);
}

/// N3: `on_main_red` taken back (the project out of act) starts again on the same red head
/// once the project is in act again.
#[test]
fn on_main_red_taken_back_then_act_again_runs_on_the_same_red_head() {
    let (dir, mut c) = memory("red-again", &quiet());
    busy(&mut c, &dir);
    for n in 0..3 {
        fact(
            &mut c,
            T0 + n * 10 * SEC,
            "main",
            M1,
            FactKind::Ci,
            "failed",
        );
        c.run_flow(T0 + n * 10 * SEC + SEC).unwrap();
    }
    let id = format!("flow:p|main:{M1}");
    assert_eq!(
        c.store.run("p", &id).unwrap().unwrap().rec.state,
        RunState::Queued
    );
    mode(&mut c, T0 + MIN, "shadow").unwrap();
    c.run_flow(T0 + MIN + SEC).unwrap();
    assert!(rolled_back(&c.store.run("p", &id).unwrap().unwrap()));
    let s = step(&c, &format!("main:{M1}"));
    assert_eq!(
        (s.state.as_str(), s.outcome.as_deref()),
        (FINISHED, Some("rolled_back"))
    );
    // Shadow passes start nothing.
    c.run_flow(T0 + 2 * MIN).unwrap();
    assert_eq!(flow_runs(&c).len(), 1);
    mode(&mut c, T0 + 3 * MIN, "act").unwrap();
    c.run_flow(T0 + 3 * MIN + SEC).unwrap();
    let again = format!("flow:p|main:{M1}:2");
    let run = c.store.run("p", &again).unwrap().expect("started again");
    assert_eq!(run.rec.cmd[1..], ["scripts/wf/flow.mjs", "revert-main", M1]);
    let s = step(&c, &format!("main:{M1}"));
    assert_eq!(
        (s.state.as_str(), s.run_id.as_deref()),
        (SUBMITTED, Some(again.as_str()))
    );
    // Once per red head: more passes start nothing else.
    c.run_flow(T0 + 4 * MIN).unwrap();
    end_busy(&mut c, T0 + 4 * MIN + SEC);
    c.run_flow(T0 + 5 * MIN).unwrap();
    assert_eq!(flow_runs(&c).len(), 2);
    done(&dir);
}
