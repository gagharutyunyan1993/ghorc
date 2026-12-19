//! The flow acts (protocol 4.16, 2.3.1 of the plan): the action of a stage is started as a
//! run of the service, judged by its result file, and claimed by a worker with a generation.
//!
//! An item is acted on only while all three switches allow it: the limit `flow` 2 of the
//! machine, the project in `act`, the item driven by the `controller`. Any of them stepped back
//! is the shadow again: nothing new starts, and a step that runs is not taken off; its result is
//! written in the journal and moves nothing (`VOID`).
//!
//! The order of an action is that of the orders (4.14): the step `intended` is written before
//! `submit`, its run id is `flow:` + its key, and `submit` is idempotent by that id. A command
//! starts only as the approved list holds it, through the pinned start, never through a shell;
//! a `paid` command never starts at all (`decide` asks the owner instead).

use std::path::PathBuf;

use serde_json::{Value, json};

use super::check::{Reply, invalid, to_value};
use super::core::{Core, Executor};
use super::flow::*;
use super::flow_decide::pushless;
use super::orders::{FLOW_DIFFERS, flow_hash};
use super::store::*;
use crate::proto::*;

/// Starts of actions of one project within `BRAKE_MS` past which the flow of the project
/// pauses (`flow_storm`) until `flow resume`.
pub(super) const BRAKE_STARTS: usize = 12;
const BRAKE_MS: u64 = 10 * 60_000;
/// A session holds its claim this long after its last sign of work.
pub(super) const SESSION_CLAIM_MS: u64 = 30 * 60_000;
/// The word of a wait for a worker of the pool of a stage.
pub(super) const POOL: &str = "pool";
const NOTE_MAX: usize = 1000;
const ACT: &str = "act";

/// What a start of a pool run became (`flow_begin`).
pub(super) enum Begin {
    /// Not a pool run: started as any run is.
    Plain,
    /// No item was ready: the run ended at once, with no process.
    Idle,
    /// An item was handed to it, in the same write as `starting`.
    Handed,
    /// Ended before it started, with no process: its item (or project) is no longer acted on,
    /// or its command is not approved as it is now.
    Withdrawn,
}

/// The name of the starts of the action of `item` on `stage`, for the storm (4.13).
pub(super) fn storm_name(project: &str, item: &str, stage: &str) -> String {
    format!("{project}/flow:{item}:{stage}")
}

/// The key of a run of the pool of `stage`.
fn pool_key(project: &str, stage: &str, n: u64) -> String {
    format!("{project}|pool:{stage}:{n}")
}

/// The stage of a pool key.
fn pool_stage(key: &str) -> Option<&str> {
    let rest = key.split_once('|')?.1.strip_prefix("pool:")?;
    Some(rest.rsplit_once(':')?.0)
}

/// Whether `run_id` is a run of a pool (`flow:<project>|pool:<stage>:<n>`).
pub(super) fn pool_run(run_id: &str) -> bool {
    run_id
        .strip_prefix(super::flow_core::KEY)
        .and_then(pool_stage)
        .is_some()
}

fn item_id(project: &str, item: &str) -> String {
    format!("{project}\n{item}")
}

fn open(state: &str) -> bool {
    matches!(state, ACTIVE | WAITING | HELD)
}

impl<S: Store, E: Executor> Core<S, E> {
    // ------------------------------------------------------------ the switches

    /// The items of `project` may be acted on: the limit 2 and the project in `act`.
    pub(super) fn project_acts(&self, project: &str) -> Result<bool> {
        if self.opts.flow < 2 {
            return Ok(false);
        }
        let row = self.store.project(project)?;
        Ok(row.and_then(|p| p.flow_mode).as_deref() == Some(ACT))
    }

    pub(super) fn item_acts(&self, item: &ItemRow) -> Result<bool> {
        Ok(item.driver == Driver::Controller.word() && self.project_acts(&item.project)?)
    }

    /// The flow of `project` is paused by a storm of its starts.
    pub(super) fn flow_paused(&self, project: &str) -> Result<bool> {
        Ok(self.store.holds()?.flow.paused.contains_key(project))
    }

    /// The name of the action of `item` is in a storm or quarantined.
    pub(super) fn item_stormy(&self, item: &ItemRow, now: u64) -> Result<bool> {
        let name = storm_name(&item.project, &item.item, &item.stage);
        let storm = self.store.holds()?.storm;
        Ok(storm.blocked.contains_key(&name) || storm.quarantined(&name, now).is_some())
    }

    /// One more start of the project. `false`: it would be the 13th in 10 minutes; the project
    /// pauses (`flow_storm`, one alarm for the series) and nothing starts.
    fn brake(&mut self, now: u64, project: &str) -> Result<bool> {
        let mut holds = self.store.holds()?;
        if holds.flow.paused.contains_key(project) {
            return Ok(false);
        }
        let list = holds.flow.starts.entry(project.to_string()).or_default();
        list.retain(|at| now.saturating_sub(*at) < BRAKE_MS && *at <= now);
        let paused = list.len() >= BRAKE_STARTS;
        if paused {
            holds.flow.paused.insert(project.to_string(), now);
        } else {
            list.push(now);
        }
        self.store.atomic(|s| s.put_holds(&holds))?;
        if paused {
            let text = format!("more than {BRAKE_STARTS} starts in 10 min: paused");
            self.journal(now, project, "", "", "", "flow_storm", &text)?;
        }
        Ok(!paused)
    }

    // ------------------------------------------------------------ starting

    /// `decide` said start, and the item is acted on. A stage with `claim` waits for a worker of
    /// its pool instead; any other starts its run here. `true`: look at the item again.
    pub(super) fn act_start(
        &mut self,
        now: u64,
        project: &str,
        mut item: ItemRow,
        command: &str,
        claim: bool,
    ) -> Result<bool> {
        if claim {
            if item.wait_reason.as_deref() == Some(POOL) && item.state == ACTIVE {
                return Ok(false);
            }
            (item.state, item.wait_reason, item.updated_ms) =
                (ACTIVE.into(), Some(POOL.into()), now);
            self.store.atomic(|s| s.put_flow_item(&item))?;
            let (name, stage) = (item.item.clone(), item.stage.clone());
            let text = format!("ready for a worker of {command}");
            self.journal(now, project, &name, &stage, &stage, "wait:pool", &text)?;
            return Ok(false);
        }
        let key = step_key(project, &item);
        let run_id = run_id_of(&key);
        let name = storm_name(project, &item.item, &item.stage);
        let fresh = self.store.key(project, &run_id)?.is_none();
        if fresh {
            if !self.brake(now, project)? {
                return self.wait_item(now, project, item, "flow_storm");
            }
            let mut storm_ok = true;
            self.edit_holds(|h| storm_ok = h.storm.flow_start(&name, &run_id, now, project))?;
            if !storm_ok {
                return self.wait_item(now, project, item, "storm");
            }
        }
        let mut step = StepRow {
            key: key.clone(),
            project: project.to_string(),
            item: Some(item.item.clone()),
            command: command.to_string(),
            run_id: Some(run_id),
            state: INTENDED.into(),
            at_ms: now,
            ..StepRow::default()
        };
        (item.state, item.wait_reason, item.updated_ms) = (ACTIVE.into(), None, now);
        if let Some(since) = item.held_since_ms.take() {
            item.held_ms = item.held_ms.saturating_add(now.saturating_sub(since));
        }
        // Written before the run is asked for: a restart in between asks again with the same
        // run id, which keeps the key to one run.
        self.store.atomic(|s| {
            s.put_flow_step(&step)?;
            s.put_flow_item(&item)
        })?;
        self.submit_step(now, project, &item, &mut step)?;
        Ok(false)
    }

    fn wait_item(&mut self, now: u64, project: &str, mut item: ItemRow, why: &str) -> Result<bool> {
        if item.wait_reason.as_deref() == Some(why) {
            return Ok(false);
        }
        item.held_since_ms.get_or_insert(now);
        (item.state, item.wait_reason, item.updated_ms) = (HELD.into(), Some(why.into()), now);
        self.store.atomic(|s| s.put_flow_item(&item))?;
        let (name, stage) = (item.item.clone(), item.stage.clone());
        self.journal(
            now,
            project,
            &name,
            &stage,
            &stage,
            &format!("wait:{why}"),
            why,
        )?;
        Ok(false)
    }

    /// The approved entry of the command `command` of the flow of `project`, its root and the
    /// formula, as approved now; `None`: not approved as it is.
    fn approved_cmd(
        &mut self,
        project: &str,
        command: &str,
    ) -> Result<Option<(AllowedRow, FlowCmd)>> {
        let Some((root, f)) = self.flow_of(project).map(|(r, f)| (r, f.clone())) else {
            return Ok(None);
        };
        let root_text = root.display().to_string();
        // The file is read again, as for an order: what starts is what is approved now.
        let file = root.join(".claude").join("ghorc.json");
        let now_is = parse_file(&file).ok().flatten();
        let approved = self.store.project(project)?.and_then(|p| p.flow_hash);
        let same = match &now_is {
            Some(g) => *g == f && approved.as_deref() == Some(flow_hash(&root_text, g)?.as_str()),
            None => false,
        };
        let Some(cmd) = f.command(command).cloned() else {
            return Ok(None);
        };
        let entry = self
            .store
            .allowed_row(&format!("{project}\n{}", command_kind(command)))?;
        let entry = entry.filter(|r| {
            same && r.root == root_text && r.argv == cmd.cmd && super::allow::unchanged(r)
        });
        Ok(entry.map(|e| (e, cmd)))
    }

    /// The request of a run of a command of the flow, its line as given.
    fn flow_request(
        project: &str,
        run_id: &str,
        allowed: &AllowedRow,
        cmd: &FlowCmd,
        line: Vec<String>,
        stage: &str,
    ) -> RunRequest {
        let mut line = line;
        line[0] = allowed.program.clone();
        RunRequest {
            project: project.to_string(),
            run_id: run_id.to_string(),
            // One stage is one work for the guess of a limit (G6), as a review is.
            task: Some(format!("flow-{stage}")),
            cmd: line,
            cwd: allowed.root.clone(),
            stdin: None,
            env: None,
            limits: None,
            timeout_s: cmd.timeout_s,
            start_within_s: None,
            silence_s: None,
            slot: cmd.heavy.then_some(SlotClass::Heavy),
            priority: None,
            uses: if cmd.uses_claude {
                vec![USES_CLAUDE.to_string()]
            } else {
                Vec::new()
            },
            report: None,
        }
    }

    /// `on_main_red` taken back before it started on the red head `sha` (closed `rolled_back`)
    /// starts again while the project is acted on and the head is still red: a new run id, the
    /// line approved now.
    pub(super) fn main_again(&mut self, now: u64, project: &str, sha: &str) -> Result<()> {
        let key = format!("{project}|main:{sha}");
        let Some(mut step) = self.store.flow_step(&key)? else {
            return Ok(());
        };
        let taken_back = step.state == FINISHED && step.outcome.as_deref() == Some("rolled_back");
        if !taken_back || self.draining || !self.project_acts(project)? {
            return Ok(());
        }
        // The run id of the key is spent by the run taken back: the next free one.
        let mut n = 2u32;
        let run_id = loop {
            let id = run_id_of(&format!("{key}:{n}"));
            if self.store.run(project, &id)?.is_none() || n >= 1000 {
                break id;
            }
            n += 1;
        };
        (step.state, step.outcome, step.at_ms) = (INTENDED.into(), None, now);
        step.run_id = Some(run_id);
        self.store.atomic(|s| s.put_flow_step(&step))?;
        self.submit_main(now, project, sha, &mut step)
    }

    /// Submits the run of `on_main_red` on the red head `sha` (its step written `intended`).
    pub(super) fn submit_main(
        &mut self,
        now: u64,
        project: &str,
        sha: &str,
        step: &mut StepRow,
    ) -> Result<()> {
        let vars = Vars {
            sha: Some(sha),
            ..Vars::default()
        };
        self.submit_line(now, project, None, &vars, step)
    }

    /// Submits the run of an item step written `intended`. What is refused ends the step: a
    /// command not approved as it is (`not_listed`, no retry spent), a gate shut (`gated`, it
    /// never ran), any other refusal (`refused`, a failure of the step).
    fn submit_step(
        &mut self,
        now: u64,
        project: &str,
        item: &ItemRow,
        step: &mut StepRow,
    ) -> Result<()> {
        self.submit_line(now, project, Some(item), &item_vars(item), step)
    }

    fn submit_line(
        &mut self,
        now: u64,
        project: &str,
        item: Option<&ItemRow>,
        vars: &Vars<'_>,
        step: &mut StepRow,
    ) -> Result<()> {
        let run_id = step.run_id.clone().unwrap_or_else(|| run_id_of(&step.key));
        let close = |c: &mut Self, step: &mut StepRow, word: &str| -> Result<()> {
            (step.state, step.outcome, step.at_ms) = (FINISHED.into(), Some(word.into()), now);
            let s = step.clone();
            c.store.atomic(|st| st.put_flow_step(&s))
        };
        let Some((allowed, cmd)) = self.approved_cmd(project, &step.command)? else {
            self.mark_differs(project, FLOW_DIFFERS)?;
            self.lines.push(format!(
                "{project}: flow command {} is not approved as it is: ghorc orders approve",
                step.command
            ));
            return close(self, step, "not_listed");
        };
        if cmd.paid {
            // Never: `decide` asks the owner before a paid command could get here.
            return close(self, step, "refused");
        }
        if cmd.gate_main_green && self.store.holds()?.flow.main_red.contains_key(project) {
            return close(self, step, "gated");
        }
        let line = match substitute(&cmd.cmd, vars) {
            Ok(l) => l,
            Err(why) => {
                self.lines
                    .push(format!("{project}: flow command {}: {why}", step.command));
                return close(self, step, "refused");
            }
        };
        let stage = item.map_or("main", |i| i.stage.as_str());
        let req = Self::flow_request(project, &run_id, &allowed, &cmd, line, stage);
        let raw = serde_json::to_value(&req)?;
        let file = self.result_file(&run_id);
        if let Err(e) = std::fs::create_dir_all(self.result_dir()) {
            self.lines
                .push(format!("{project}: no folder for results ({:?})", e.kind()));
            return close(self, step, "refused");
        }
        // A file of an earlier run of this id is never taken for this one.
        let _ = std::fs::remove_file(&file);
        let result = Some(file.display().to_string());
        match self.submit_marked(now, req, &raw, Some(allowed.sha256), result) {
            Ok(_) => {
                (step.state, step.run_id) = (SUBMITTED.into(), Some(run_id));
                let s = step.clone();
                self.store.atomic(|st| st.put_flow_step(&s))?;
                let key_text = step
                    .key
                    .split_once('|')
                    .map_or(step.key.as_str(), |(_, k)| k);
                let text = format!("start: {} {key_text}", step.command);
                let (name, stage) = match item {
                    Some(i) => (i.item.clone(), i.stage.clone()),
                    None => ("main".to_string(), "red".to_string()),
                };
                self.journal_done(
                    now,
                    project,
                    &name,
                    &stage,
                    &format!("run:{key_text}"),
                    &text,
                )
            }
            Err(e) => {
                self.lines.push(format!(
                    "{project}: flow run {run_id} refused: {}",
                    e.message
                ));
                close(self, step, "refused")
            }
        }
    }

    // ------------------------------------------------------------ pools

    /// Submits runs to the pools of the claim stages of `project`: as many as there are items
    /// ready for a worker and not yet a run that waits for one.
    pub(super) fn fill_pools(&mut self, now: u64, project: &str, f: &Formula) -> Result<()> {
        if !self.project_acts(project)? || self.draining || self.flow_paused(project)? {
            return Ok(());
        }
        let steps = self.store.flow_steps()?;
        for stage in f.stages.iter().filter(|s| s.claim) {
            let Some(command) = stage.run.clone() else {
                continue;
            };
            // Only what a run could be handed: an item a worker still holds (its claim lives
            // while its run goes, also past a new head) is not ready, else every pass would
            // submit a run that ends idle.
            let ready = self.ready_items(project, Some(&stage.name), now)?.len();
            let mut waiting = 0;
            for s in steps
                .iter()
                .filter(|s| s.project == project && pool_stage(&s.key) == Some(stage.name.as_str()))
            {
                let queued = match (s.state.as_str(), &s.run_id) {
                    (INTENDED, _) => true,
                    (SUBMITTED, Some(id)) => (self.store.run(project, id)?)
                        .is_some_and(|r| r.rec.state == RunState::Queued),
                    _ => false,
                };
                waiting += usize::from(queued);
            }
            for _ in waiting..ready {
                if !self.brake(now, project)? {
                    return Ok(());
                }
                let n = self.store.atomic(|s| s.next_order())?;
                let key = pool_key(project, &stage.name, n);
                let mut step = StepRow {
                    key: key.clone(),
                    project: project.to_string(),
                    item: None,
                    command: command.clone(),
                    run_id: Some(run_id_of(&key)),
                    state: INTENDED.into(),
                    at_ms: now,
                    ..StepRow::default()
                };
                self.store.atomic(|s| s.put_flow_step(&step))?;
                self.submit_pool(now, project, &stage.name, &mut step)?;
            }
        }
        Ok(())
    }

    /// Submits a run of a pool: its line is the template, filled when an item is handed to it.
    fn submit_pool(
        &mut self,
        now: u64,
        project: &str,
        stage: &str,
        step: &mut StepRow,
    ) -> Result<()> {
        let run_id = step.run_id.clone().unwrap_or_else(|| run_id_of(&step.key));
        let close = |c: &mut Self, step: &mut StepRow, word: &str| -> Result<()> {
            (step.state, step.outcome, step.at_ms) = (FINISHED.into(), Some(word.into()), now);
            let s = step.clone();
            c.store.atomic(|st| st.put_flow_step(&s))
        };
        let Some((allowed, cmd)) = self.approved_cmd(project, &step.command)? else {
            self.mark_differs(project, FLOW_DIFFERS)?;
            return close(self, step, "not_listed");
        };
        if cmd.paid {
            return close(self, step, "refused");
        }
        let req = Self::flow_request(project, &run_id, &allowed, &cmd, cmd.cmd.clone(), stage);
        let raw = serde_json::to_value(&req)?;
        if std::fs::create_dir_all(self.result_dir()).is_err() {
            return close(self, step, "refused");
        }
        let file = self.result_file(&run_id);
        let _ = std::fs::remove_file(&file);
        let result = Some(file.display().to_string());
        match self.submit_marked(now, req, &raw, Some(allowed.sha256), result) {
            Ok(_) => {
                (step.state, step.run_id) = (SUBMITTED.into(), Some(run_id));
                let s = step.clone();
                self.store.atomic(|st| st.put_flow_step(&s))
            }
            Err(e) => {
                self.lines.push(format!(
                    "{project}: flow pool run {run_id} refused: {}",
                    e.message
                ));
                close(self, step, "refused")
            }
        }
    }

    /// The file of the claim a run of a pool was handed.
    fn claim_file(&self, run_id: &str) -> PathBuf {
        let hash = super::allow::sha256(run_id.as_bytes()).unwrap_or_default();
        self.result_dir()
            .join(format!("{}.claim.json", &hash[..hash.len().min(32)]))
    }

    /// The items of `project` on `stage` ready for a worker, the oldest first, and free.
    fn ready_items(&self, project: &str, stage: Option<&str>, now: u64) -> Result<Vec<ItemRow>> {
        let main_red = self.store.holds()?.flow.main_red.contains_key(project);
        let gated = |stage: &str| {
            let f = self.flow_of(project).map(|(_, f)| f.clone());
            let cmd = f.as_ref().and_then(|f| {
                f.stage(stage)?
                    .run
                    .clone()
                    .and_then(|c| f.command(&c).cloned())
            });
            cmd.is_some_and(|c| c.gate_main_green || c.paid)
        };
        let mut out = Vec::new();
        for i in self.store.flow_items()? {
            let fits = i.project == project
                && stage.is_none_or(|s| s == i.stage)
                && i.state == ACTIVE
                && i.wait_reason.as_deref() == Some(POOL)
                && self.item_acts(&i)?
                && self.store.flow_claim(&item_id(project, &i.item))?.is_none()
                && !self.item_stormy(&i, now)?
                && !(main_red && gated(&i.stage));
            if fits {
                out.push(i);
            }
        }
        out.sort_by(|a, b| (a.entered_at_ms, &a.item).cmp(&(b.entered_at_ms, &b.item)));
        Ok(out)
    }

    /// A run is about to start. A run of a step starts only while its item (or, for
    /// `on_main_red`, its project) is acted on; else it is taken back. A run of a pool is handed
    /// the next ready item of its stage in the same write as `starting` (its claim, its step, its
    /// line, made from the command as it is approved now); with none it ends at once.
    pub(super) fn flow_begin(&mut self, project: &str, run_id: &str, now: u64) -> Result<Begin> {
        if !pool_run(run_id) {
            return self.step_begin(project, run_id, now);
        }
        let key = run_id.strip_prefix(super::flow_core::KEY).unwrap_or(run_id);
        let stage = pool_stage(key).unwrap_or_default().to_string();
        let row = self.store.run(project, run_id)?;
        let acts = self.project_acts(project)? && !self.flow_paused(project)?;
        let mut pick = None;
        if let Some(row) = row.as_ref().filter(|_| acts) {
            let command = row_command(&self.store, key).unwrap_or_default();
            // The line is made now, from what is approved now: never from the formula as read.
            let approved = self.approved_cmd(project, &command)?.filter(|(a, _)| {
                row.rec.cmd.first() == Some(&a.program) && row.pin.as_ref() == Some(&a.sha256)
            });
            let Some((allowed, cmd)) = approved else {
                self.mark_differs(project, FLOW_DIFFERS)?;
                self.lines.push(format!(
                    "{project}: flow command {command} is not approved as it is: ghorc orders approve"
                ));
                return self.withdraw_pool(now, project, run_id, key, "not_listed");
            };
            for item in self.ready_items(project, Some(&stage), now)? {
                let mut line = match substitute(&cmd.cmd, &item_vars(&item)) {
                    Ok(l) => l,
                    Err(why) => {
                        self.lines
                            .push(format!("{project}: flow command {command}: {why}"));
                        return self.withdraw_pool(now, project, run_id, key, "refused");
                    }
                };
                line[0] = allowed.program.clone();
                let name = storm_name(project, &item.item, &item.stage);
                let mut ok = true;
                self.edit_holds(|h| ok = h.storm.flow_start(&name, run_id, now, project))?;
                if ok {
                    pick = Some((item, line, cmd.name.clone()));
                    break;
                }
            }
        }
        let Some((mut item, line, command)) = pick else {
            if !self.store.begin_start(project, run_id)? {
                return Err(StoreError(format!("{project}/{run_id} is not queued")));
            }
            self.store
                .finish_run(project, run_id, now, Outcome::Succeeded)?;
            return Ok(Begin::Idle);
        };
        let timeout_s = row.as_ref().map_or(0, |r| r.rec.timeout_s);
        let generation = item.generation + 1;
        let timeout_ms = timeout_s.saturating_mul(1000);
        let claim = ClaimRow {
            project: project.to_string(),
            item: item.item.clone(),
            generation,
            holder: format!("run:{run_id}"),
            stage: item.stage.clone(),
            sha: item.sha.clone(),
            claimed_at_ms: now,
            expires_at_ms: now.saturating_add(timeout_ms),
        };
        let step = StepRow {
            key: step_key(project, &item),
            project: project.to_string(),
            item: Some(item.item.clone()),
            command,
            run_id: Some(run_id.to_string()),
            state: SUBMITTED.into(),
            at_ms: now,
            generation: Some(generation),
            holder: Some(claim.holder.clone()),
            ..StepRow::default()
        };
        (item.generation, item.wait_reason, item.updated_ms) = (generation, None, now);
        let file = self.claim_file(run_id);
        let body = json!({
            "item": item.item, "branch": item.branch, "stage": item.stage, "sha": item.sha,
            "generation": generation, "cause": item.cause, "attempt": item.attempt,
        });
        let _ = std::fs::create_dir_all(self.result_dir());
        if let Err(e) = std::fs::write(&file, body.to_string()) {
            self.lines.push(format!(
                "{project}: the claim file of {run_id} is not written ({:?})",
                e.kind()
            ));
        }
        // The line of the run, filled for the item; the approved program. All of it is one
        // write with `starting`.
        let begun = self.store.atomic(|s| {
            if !s.begin_start(project, run_id)? {
                return Ok(false);
            }
            let Some(mut now_row) = s.run(project, run_id)? else {
                return Ok(false);
            };
            now_row.rec.cmd = line.clone();
            now_row.claim_file = Some(file.display().to_string());
            s.put_run(&now_row)?;
            s.put_flow_claim(&claim)?;
            s.put_flow_step(&step)?;
            s.put_flow_item(&item)?;
            Ok(true)
        })?;
        if !begun {
            let _ = std::fs::remove_file(&file);
            return Err(StoreError(format!("{project}/{run_id} is not queued")));
        }
        let (name, stage) = (item.item.clone(), item.stage.clone());
        let text = format!("claimed by {run_id}, generation {generation}");
        self.journal_done(
            now,
            project,
            &name,
            &stage,
            &format!("claim:{generation}"),
            &text,
        )?;
        Ok(Begin::Handed)
    }

    /// Ends a queued run of a pool before it starts, handing out nothing: its step closes `word`.
    fn withdraw_pool(
        &mut self,
        now: u64,
        project: &str,
        run_id: &str,
        key: &str,
        word: &str,
    ) -> Result<Begin> {
        let outcome = Outcome::Cancelled {
            reason: Some(word.into()),
        };
        self.store.finish_run(project, run_id, now, outcome)?;
        if let Some(mut step) = self.store.flow_step(key)? {
            (step.state, step.outcome, step.at_ms) = (FINISHED.into(), Some(word.into()), now);
            self.store.atomic(|s| s.put_flow_step(&step))?;
        }
        Ok(Begin::Withdrawn)
    }

    /// The step a `flow:` run was submitted for.
    fn step_of_run(&self, project: &str, run_id: &str) -> Result<Option<StepRow>> {
        let mine = |s: &StepRow| s.project == project && s.run_id.as_deref() == Some(run_id);
        let key = run_id.strip_prefix(super::flow_core::KEY).unwrap_or(run_id);
        if let Some(s) = self.store.flow_step(key)?.filter(mine) {
            return Ok(Some(s));
        }
        // A long key is cut in its run id.
        Ok(self.store.flow_steps()?.into_iter().find(mine))
    }

    /// A run of a step of an item or of `on_main_red` about to start: taken back when the flow
    /// stepped back since it was submitted (any of the three switches), or when its line is no
    /// longer the one the command approved now gives (edited and approved again, or not
    /// approved as it is): in act again it starts anew with the line approved then. A probe
    /// starts in the shadow too.
    fn step_begin(&mut self, project: &str, run_id: &str, now: u64) -> Result<Begin> {
        if !run_id.starts_with(super::flow_core::KEY) {
            return Ok(Begin::Plain);
        }
        let Some(mut step) = self.step_of_run(project, run_id)? else {
            return Ok(Begin::Plain);
        };
        match step.item.clone() {
            Some(name) => match self.store.flow_item(&item_id(project, &name))? {
                Some(item) if self.item_acts(&item)? => {
                    // A run of an older key of the item keeps its line (its values are not the
                    // item's now).
                    if step.key != step_key(project, &item)
                        || self.line_holds(project, run_id, &step.command, &item_vars(&item))?
                    {
                        return Ok(Begin::Plain);
                    }
                    let stage = item.stage.clone();
                    let names = (name.as_str(), stage.as_str());
                    self.take_back(now, project, &mut step, run_id, names, None, LINE_CHANGED)?;
                    Ok(Begin::Withdrawn)
                }
                Some(item) => {
                    let stage = item.stage.clone();
                    let names = (name.as_str(), stage.as_str());
                    self.take_back(now, project, &mut step, run_id, names, None, STEPPED_BACK)?;
                    Ok(Begin::Withdrawn)
                }
                None => {
                    let names = (name.as_str(), "-");
                    let gone = Some("gone");
                    self.take_back(now, project, &mut step, run_id, names, gone, STEPPED_BACK)?;
                    Ok(Begin::Withdrawn)
                }
            },
            None if main_key(&step.key) => {
                let sha = main_sha(&step.key).unwrap_or_default().to_string();
                let why = if !self.project_acts(project)? {
                    STEPPED_BACK
                } else {
                    let vars = Vars {
                        sha: Some(&sha),
                        ..Vars::default()
                    };
                    if self.line_holds(project, run_id, &step.command, &vars)? {
                        return Ok(Begin::Plain);
                    }
                    LINE_CHANGED
                };
                let closed = Some("rolled_back");
                self.take_back(
                    now,
                    project,
                    &mut step,
                    run_id,
                    ("main", "red"),
                    closed,
                    why,
                )?;
                Ok(Begin::Withdrawn)
            }
            None => Ok(Begin::Plain),
        }
    }

    /// Whether the queued run `run_id` holds the line the command `command` approved now gives
    /// with `vars`: the same program, pin and arguments. Not approved as it is: no, and the
    /// flow is marked as differing.
    fn line_holds(
        &mut self,
        project: &str,
        run_id: &str,
        command: &str,
        vars: &Vars<'_>,
    ) -> Result<bool> {
        let Some(row) = self.store.run(project, run_id)? else {
            return Ok(true);
        };
        let Some((allowed, cmd)) = self.approved_cmd(project, command)? else {
            self.mark_differs(project, FLOW_DIFFERS)?;
            self.lines.push(format!(
                "{project}: flow command {command} is not approved as it is: ghorc orders approve"
            ));
            return Ok(false);
        };
        let Ok(mut line) = substitute(&cmd.cmd, vars) else {
            return Ok(false);
        };
        line[0] = allowed.program.clone();
        Ok(row.rec.cmd == line && row.pin.as_deref() == Some(allowed.sha256.as_str()))
    }

    /// Takes back the queued run of `step` before it started (`why`). It never ran: no retry is
    /// spent, and the step is again what would have run (`rolled_back`; in act again its item
    /// takes the next attempt). `close`: the step closes with that word instead (`gone`: its
    /// item went; `rolled_back` for `on_main_red`, started again on the same red head in act).
    #[allow(clippy::too_many_arguments)]
    fn take_back(
        &mut self,
        now: u64,
        project: &str,
        step: &mut StepRow,
        run_id: &str,
        (name, stage): (&str, &str),
        close: Option<&str>,
        why: &str,
    ) -> Result<()> {
        let outcome = Outcome::Cancelled {
            reason: Some("rolled_back".into()),
        };
        self.store.finish_run(project, run_id, now, outcome)?;
        let _ = std::fs::remove_file(self.result_file(run_id));
        (step.state, step.outcome, step.at_ms) = match close {
            Some(word) => (FINISHED.into(), Some(word.into()), now),
            None => (WOULD.into(), Some("rolled_back".into()), now),
        };
        self.store.atomic(|s| s.put_flow_step(step))?;
        let text = format!("{run_id} taken back before it started: {why}");
        self.journal(now, project, name, stage, stage, "rolled_back", &text)
    }

    // ------------------------------------------------------------ judging

    /// Takes over the steps of the items of `project` that went (and of its pools): what ended,
    /// what expired, what a red main holds back, and what was written and not submitted.
    pub(super) fn judge_steps(
        &mut self,
        now: u64,
        project: &str,
        f: Option<&Formula>,
    ) -> Result<()> {
        let main_red = self.store.holds()?.flow.main_red.contains_key(project);
        let ready = f.is_some() && !self.draining;
        let steps: Vec<StepRow> = (self.store.flow_steps()?.into_iter())
            .filter(|s| s.project == project && matches!(s.state.as_str(), INTENDED | SUBMITTED))
            .collect();
        for mut step in steps {
            if let Some(stage) = pool_stage(&step.key).map(str::to_string) {
                self.judge_pool(now, project, &stage, &mut step, ready)?;
                continue;
            }
            let Some(name) = step.item.clone() else {
                self.judge_main(now, project, &mut step)?;
                continue;
            };
            let Some(item) = self.store.flow_item(&item_id(project, &name))? else {
                (step.state, step.outcome) = (FINISHED.into(), Some("gone".into()));
                self.store.atomic(|s| s.put_flow_step(&step))?;
                continue;
            };
            let acts = self.item_acts(&item)?;
            if step.state == INTENDED {
                if step.key != step_key(project, &item) {
                    // The item moved on (a new head, a new attempt) before it was submitted.
                    (step.state, step.outcome, step.at_ms) =
                        (FINISHED.into(), Some("gone".into()), now);
                    self.store.atomic(|s| s.put_flow_step(&step))?;
                } else if !acts {
                    // Never submitted: it stays what would have run.
                    step.state = WOULD.into();
                    self.store.atomic(|s| s.put_flow_step(&step))?;
                } else if ready {
                    self.submit_step(now, project, &item, &mut step)?;
                }
                continue;
            }
            let Some(run_id) = step.run_id.clone() else {
                self.judge_session(now, project, &item, &mut step)?;
                continue;
            };
            let run = self.store.run(project, &run_id)?;
            let finished = run
                .as_ref()
                .is_none_or(|r| r.rec.state == RunState::Finished);
            if !finished {
                let run = run.unwrap_or_else(|| unreachable!("checked above"));
                if !acts && run.rec.state == RunState::Queued {
                    // The flow stepped back before it started: it never starts (a step that runs
                    // is left to end, its result moving nothing).
                    let stage = item.stage.clone();
                    self.take_back(
                        now,
                        project,
                        &mut step,
                        &run_id,
                        (name.as_str(), stage.as_str()),
                        None,
                        STEPPED_BACK,
                    )?;
                    continue;
                }
                let gated = f
                    .and_then(|f| f.command(&step.command))
                    .is_some_and(|c| c.gate_main_green);
                if gated && main_red && run.rec.state == RunState::Queued {
                    // A red main holds back every gated action that has not started, a retry
                    // that waits in the queue too: it never ran.
                    let outcome = Outcome::Cancelled {
                        reason: Some("main_red".into()),
                    };
                    self.store.finish_run(project, &run_id, now, outcome)?;
                    (step.state, step.outcome, step.at_ms) =
                        (FINISHED.into(), Some("gated".into()), now);
                    self.store.atomic(|s| s.put_flow_step(&step))?;
                    let text = format!("{run_id} held back: main is red");
                    self.journal(
                        now,
                        project,
                        &name,
                        &item.stage,
                        &item.stage,
                        "wait:main_red",
                        &text,
                    )?;
                    continue;
                }
                self.expire_run_claim(now, project, &item, &mut step)?;
                continue;
            }
            self.judge_run(now, project, item, f, &mut step, run, acts)?;
        }
        Ok(())
    }

    /// A step whose run ended: its outcome, its result file (read once), its claim given back.
    #[allow(clippy::too_many_arguments)]
    fn judge_run(
        &mut self,
        now: u64,
        project: &str,
        item: ItemRow,
        f: Option<&Formula>,
        step: &mut StepRow,
        run: Option<RunRow>,
        acts: bool,
    ) -> Result<()> {
        let run_id = step.run_id.clone().unwrap_or_default();
        let name = item.item.clone();
        let file = self.result_file(&run_id);
        let claim = self.store.flow_claim(&item_id(project, &name))?;
        // The claim of this run ends with it, whatever its outcome.
        let mine = claim.as_ref().is_some_and(|c| {
            Some(&c.holder) == step.holder.as_ref() && c.holder == format!("run:{run_id}")
        });
        if mine {
            self.store
                .atomic(|s| s.remove_flow_claim(&item_id(project, &name)))?;
        }
        let _ = std::fs::remove_file(self.claim_file(&run_id));
        // A result of a generation that is not the item's now moves nothing.
        if let Some(g) = step.generation
            && (g != item.generation || !mine)
        {
            let _ = std::fs::remove_file(&file);
            (step.state, step.outcome, step.at_ms) = (FINISHED.into(), Some("stale".into()), now);
            self.store.atomic(|s| s.put_flow_step(step))?;
            let text = format!("{run_id}: generation {g} is not {}", item.generation);
            return self.journal(
                now,
                project,
                &name,
                &item.stage,
                &item.stage,
                "stale_generation",
                &text,
            );
        }
        let outcome = run.as_ref().and_then(|r| r.rec.outcome.clone());
        let stage_of = f.and_then(|f| f.stage(&item.stage));
        let word: String;
        let (mut result, mut head) = (None, None);
        match &outcome {
            Some(o) if super::orders::not_listed(o) => {
                self.mark_differs(project, FLOW_DIFFERS)?;
                word = "not_listed".into();
            }
            Some(Outcome::Succeeded) => match read_result(&file) {
                ReadResult::Read(bytes) => match check_result(&bytes, false) {
                    Ok(r) if r.head_sha.is_none() && !pushless(stage_of, &r.outcome) => {
                        word = "no_result".into()
                    }
                    Ok(r) => {
                        (word, result, head) = ("succeeded".into(), Some(r.outcome), r.head_sha)
                    }
                    Err(why) => {
                        self.lines.push(format!(
                            "{project}: the result of {run_id} is refused: {why}"
                        ));
                        word = "no_result".into();
                    }
                },
                ReadResult::Missing => word = "no_result".into(),
                ReadResult::Refused(why) => {
                    self.lines.push(format!(
                        "{project}: the result of {run_id} is refused: {why}"
                    ));
                    word = "no_result".into();
                }
            },
            Some(o) => word = super::flow_core::outcome_word(o).into(),
            None => word = "lost".into(),
        }
        // Read once: a file that stays is never read a second time.
        let _ = std::fs::remove_file(&file);
        if word == "start_failed" {
            let storm = storm_name(project, &name, &item.stage);
            let at = run.as_ref().and_then(|r| r.finished_ms).unwrap_or(now);
            self.edit_holds(|h| h.storm.hit(&storm, &run_id, at))?;
        }
        step.outcome = Some(word.clone());
        (step.result, step.head_sha, step.at_ms) = (result.clone(), head, now);
        let key_text = step
            .key
            .split_once('|')
            .map_or(step.key.clone(), |(_, k)| k.to_string());
        let said = match &result {
            Some(r) => format!("{word}: {r}"),
            None => word.clone(),
        };
        if acts {
            step.state = FINISHED.into();
            self.store.atomic(|s| s.put_flow_step(step))?;
            let text = format!("{key_text} ended {said}");
            self.journal(
                now,
                project,
                &name,
                &item.stage,
                &item.stage,
                &format!("run:{key_text}"),
                &text,
            )
        } else {
            // The flow stepped back while it ran: its result is told, and moves nothing.
            step.state = VOID.into();
            self.store.atomic(|s| s.put_flow_step(step))?;
            let text = format!("{key_text} ended {said}; the flow stepped back: nothing moves");
            self.journal(
                now,
                project,
                &name,
                &item.stage,
                &item.stage,
                &format!("void:{key_text}"),
                &text,
            )
        }
    }

    /// The claim of a run that has not ended past its time: the item is free again, and the step
    /// fails `claim_expired` (a retry is spent).
    fn expire_run_claim(
        &mut self,
        now: u64,
        project: &str,
        item: &ItemRow,
        step: &mut StepRow,
    ) -> Result<()> {
        let id = item_id(project, &item.item);
        let Some(claim) = self.store.flow_claim(&id)? else {
            return Ok(());
        };
        if Some(&claim.holder) != step.holder.as_ref() || now < claim.expires_at_ms {
            return Ok(());
        }
        self.expire(now, project, item, step, &claim)
    }

    fn expire(
        &mut self,
        now: u64,
        project: &str,
        item: &ItemRow,
        step: &mut StepRow,
        claim: &ClaimRow,
    ) -> Result<()> {
        let mut item = item.clone();
        item.generation = item.generation.max(claim.generation) + 1;
        item.updated_ms = now;
        (step.state, step.outcome, step.at_ms) =
            (FINISHED.into(), Some("claim_expired".into()), now);
        let id = item_id(project, &item.item);
        self.store.atomic(|s| {
            s.remove_flow_claim(&id)?;
            s.put_flow_step(step)?;
            s.put_flow_item(&item)
        })?;
        let text = format!("the claim of {} expired", claim.holder);
        self.journal(
            now,
            project,
            &item.item,
            &item.stage,
            &item.stage,
            "claim_expired",
            &text,
        )
    }

    /// A step a session holds: it ends by `flow done`, by `flow release`, or when the session
    /// shows no work for 30 minutes (not while it waits for the limit of the subscription).
    fn judge_session(
        &mut self,
        now: u64,
        project: &str,
        item: &ItemRow,
        step: &mut StepRow,
    ) -> Result<()> {
        let claim = self.store.flow_claim(&item_id(project, &item.item))?;
        let Some(claim) = claim.filter(|c| {
            Some(&c.holder) == step.holder.as_ref() && Some(c.generation) == step.generation
        }) else {
            (step.state, step.outcome, step.at_ms) = (FINISHED.into(), Some("stale".into()), now);
            return self.store.atomic(|s| s.put_flow_step(step));
        };
        let sid = claim.holder.strip_prefix("session:").unwrap_or_default();
        let session = self.store.session(sid)?;
        if session.as_ref().is_some_and(|s| s.limit.is_some()) {
            return Ok(());
        }
        let worked = session
            .map_or(0, |s| s.last_ms)
            .saturating_add(SESSION_CLAIM_MS);
        if now < claim.expires_at_ms.max(worked) {
            return Ok(());
        }
        self.expire(now, project, item, step, &claim)
    }

    /// A run of `on_main_red`: submitted again after a restart, closed once it ended.
    fn judge_main(&mut self, now: u64, project: &str, step: &mut StepRow) -> Result<()> {
        let Some(sha) = main_sha(&step.key).map(str::to_string) else {
            return Ok(());
        };
        if step.state == INTENDED {
            if self.project_acts(project)? && !self.draining {
                return self.submit_main(now, project, &sha, step);
            }
            step.state = WOULD.into();
            return self.store.atomic(|s| s.put_flow_step(step));
        }
        let run_id = step.run_id.clone().unwrap_or_default();
        let run = self.store.run(project, &run_id)?;
        let queued = run
            .as_ref()
            .is_some_and(|r| r.rec.state == RunState::Queued);
        if queued && !self.project_acts(project)? {
            let closed = Some("rolled_back");
            let names = ("main", "red");
            return self.take_back(now, project, step, &run_id, names, closed, STEPPED_BACK);
        }
        if run
            .as_ref()
            .is_some_and(|r| r.rec.state != RunState::Finished)
        {
            return Ok(());
        }
        // Its result says nothing to the flow: only its outcome is kept.
        let _ = std::fs::remove_file(self.result_file(&run_id));
        let word = run
            .and_then(|r| r.rec.outcome)
            .map_or("lost", |o| super::flow_core::outcome_word(&o));
        (step.state, step.outcome, step.at_ms) = (FINISHED.into(), Some(word.into()), now);
        self.store.atomic(|s| s.put_flow_step(step))?;
        let text = format!(
            "{} on main {} ended {word}",
            step.command,
            &sha[..sha.len().min(12)]
        );
        self.journal(
            now,
            project,
            "main",
            "red",
            "red",
            &format!("run:main:{sha}"),
            &text,
        )
    }

    /// A run of a pool: written and not submitted is submitted again; one that ended is closed
    /// (`idle` when no item was handed to it).
    fn judge_pool(
        &mut self,
        now: u64,
        project: &str,
        stage: &str,
        step: &mut StepRow,
        ready: bool,
    ) -> Result<()> {
        if step.state == INTENDED {
            if ready && self.project_acts(project)? {
                return self.submit_pool(now, project, stage, step);
            }
            (step.state, step.outcome) = (FINISHED.into(), Some("gone".into()));
            return self.store.atomic(|s| s.put_flow_step(step));
        }
        let run_id = step.run_id.clone().unwrap_or_default();
        let run = self.store.run(project, &run_id)?;
        if run
            .as_ref()
            .is_some_and(|r| r.rec.state != RunState::Finished)
        {
            return Ok(());
        }
        let word = match &run {
            Some(r) if r.claim_file.is_none() && r.rec.outcome == Some(Outcome::Succeeded) => {
                "idle"
            }
            Some(r) => r
                .rec
                .outcome
                .as_ref()
                .map_or("lost", super::flow_core::outcome_word),
            None => "lost",
        };
        if word == "idle" {
            let _ = std::fs::remove_file(self.result_file(&run_id));
        }
        (step.state, step.outcome, step.at_ms) = (FINISHED.into(), Some(word.into()), now);
        self.store.atomic(|s| s.put_flow_step(step))
    }

    /// With the limit `flow` 0 the flow is off: nothing is decided and nothing starts, but a step
    /// that ran is still closed, its result told and moving nothing.
    pub(super) fn flow_off(&mut self, now: u64) -> Result<()> {
        let projects: std::collections::BTreeSet<String> = (self.store.flow_steps()?.into_iter())
            .filter(|s| matches!(s.state.as_str(), INTENDED | SUBMITTED))
            .map(|s| s.project)
            .collect();
        for p in projects {
            let f = self.flow_of(&p).map(|(_, f)| f.clone());
            self.judge_steps(now, &p, f.as_ref())?;
        }
        Ok(())
    }

    // ------------------------------------------------------------ commands

    /// `flow resume`, `release`, `claim` and `done` (`flow_edit`).
    pub(super) fn flow_act_edit(&mut self, now: u64, a: &FlowEditArgs) -> Reply<Value> {
        let p = a.project.as_str();
        let need = |what: &str| invalid(format!("flow {} needs {what}", a.op), what);
        match a.op.as_str() {
            "resume" => {
                let mut holds = self.store.holds()?;
                let was = holds.flow.paused.remove(p).is_some();
                holds.flow.starts.remove(p);
                self.store.atomic(|s| s.put_holds(&holds))?;
                self.journal(now, p, "", "", "", "owner", "resume")?;
                Ok(json!({ "project": p, "resumed": was }))
            }
            "release" => {
                let name = a.item.as_deref().ok_or_else(|| need("item"))?;
                let mut item = self.item_or_404(p, name)?;
                let id = item_id(p, name);
                let Some(claim) = self.store.flow_claim(&id)? else {
                    let why = format!("{} is not claimed", clip(name));
                    return Err(ErrorBody::new(ErrorCode::Conflict, why));
                };
                // A new generation and a new attempt: what the holder brings later moves
                // nothing, and its key is never taken again.
                item.generation = item.generation.max(claim.generation) + 1;
                item.attempt += 1;
                (item.wait_reason, item.updated_ms) = (None, now);
                if open(&item.state) {
                    item.state = ACTIVE.into();
                }
                self.store.atomic(|s| {
                    s.remove_flow_claim(&id)?;
                    s.put_flow_item(&item)
                })?;
                let text = format!(
                    "released from {}, generation {}",
                    claim.holder, item.generation
                );
                self.journal(now, p, name, &item.stage, &item.stage, "owner", &text)?;
                Ok(json!({ "project": p, "item": name, "generation": item.generation }))
            }
            "claim" => self.session_claim(now, a),
            "done" => self.session_done(now, a),
            _ => Err(invalid(
                "op is add, set, driver, mode, resume, release, claim or done",
                "op",
            )),
        }
    }

    /// The session of the caller: the one live in its pane (or hc terminal) as the client reports
    /// it, never a session title. A claim is never taken, renewed or given back in the name of
    /// another session's pane.
    fn caller(&self, a: &FlowEditArgs) -> Reply<String> {
        let pane = a.pane.as_deref().filter(|p| !p.is_empty()).ok_or_else(|| {
            invalid(
                "flow claim and flow done need the pane of the caller (HERDR_PANE_ID, HC_TERMINAL_ID)",
                "pane",
            )
        })?;
        let found = self.pane_holder(pane)?;
        found.map(|s| s.info.session_id).ok_or_else(|| {
            ErrorBody::new(
                ErrorCode::NotFound,
                format!("no session in pane {}", clip(pane)),
            )
        })
    }

    fn session_claim(&mut self, now: u64, a: &FlowEditArgs) -> Reply<Value> {
        let p = a.project.as_str();
        let sid = self.caller(a)?;
        let holder = format!("session:{sid}");
        if a.renew {
            let name = a
                .item
                .as_deref()
                .ok_or_else(|| invalid("flow claim --renew needs item", "item"))?;
            let id = item_id(p, name);
            let mut claim = (self.store.flow_claim(&id)?)
                .filter(|c| c.holder == holder)
                .ok_or_else(|| {
                    ErrorBody::new(
                        ErrorCode::Conflict,
                        format!("{} is not claimed by this session", clip(name)),
                    )
                })?;
            claim.expires_at_ms = now.saturating_add(SESSION_CLAIM_MS);
            self.store.atomic(|s| s.put_flow_claim(&claim))?;
            return Ok(json!({ "item": name, "generation": claim.generation, "renewed": true }));
        }
        if !self.project_acts(p)? {
            return Err(ErrorBody::new(
                ErrorCode::Conflict,
                "shadow: the flow of this project hands out no claim".to_string(),
            ));
        }
        // One live claim per session: the work of one is done (or given back) first.
        if let Some(c) = (self.store.flow_claims()?.into_iter()).find(|c| c.holder == holder) {
            let why = format!(
                "this session holds {} of {}, generation {}: flow done (or release) it first",
                clip(&c.item),
                c.project,
                c.generation
            );
            return Err(ErrorBody::new(ErrorCode::Conflict, why));
        }
        if let Some(name) = a.item.as_deref()
            && let Some(c) = self.store.flow_claim(&item_id(p, name))?
        {
            let why = format!(
                "{} is claimed by {}, generation {}",
                clip(name),
                c.holder,
                c.generation
            );
            return Err(ErrorBody::new(ErrorCode::Conflict, why));
        }
        let ready = self.ready_items(p, a.stage.as_deref(), now)?;
        let pick = match a.item.as_deref() {
            Some(name) => ready.into_iter().find(|i| i.item == name),
            None => ready.into_iter().next(),
        };
        let Some(mut item) = pick else {
            let why = match a.item.as_deref() {
                Some(name) => format!("{} is not ready for a worker", clip(name)),
                None => "no item is ready for a worker".to_string(),
            };
            return Err(ErrorBody::new(ErrorCode::Conflict, why));
        };
        let generation = item.generation + 1;
        let claim = ClaimRow {
            project: p.to_string(),
            item: item.item.clone(),
            generation,
            holder: holder.clone(),
            stage: item.stage.clone(),
            sha: item.sha.clone(),
            claimed_at_ms: now,
            expires_at_ms: now.saturating_add(SESSION_CLAIM_MS),
        };
        let command = (self.flow_of(p))
            .and_then(|(_, f)| f.stage(&item.stage)?.run.clone())
            .unwrap_or_default();
        let step = StepRow {
            key: step_key(p, &item),
            project: p.to_string(),
            item: Some(item.item.clone()),
            command,
            run_id: None,
            state: SUBMITTED.into(),
            at_ms: now,
            generation: Some(generation),
            holder: Some(holder.clone()),
            ..StepRow::default()
        };
        (item.generation, item.wait_reason, item.updated_ms) = (generation, None, now);
        self.store.atomic(|s| {
            s.put_flow_claim(&claim)?;
            s.put_flow_step(&step)?;
            s.put_flow_item(&item)
        })?;
        let text = format!("claimed by {holder}, generation {generation}");
        self.journal_done(
            now,
            p,
            &item.item,
            &item.stage,
            &format!("claim:{generation}"),
            &text,
        )?;
        Ok(json!({
            "item": item.item, "branch": item.branch, "stage": item.stage, "sha": item.sha,
            "generation": generation, "cause": item.cause,
        }))
    }

    fn session_done(&mut self, now: u64, a: &FlowEditArgs) -> Reply<Value> {
        let p = a.project.as_str();
        let need = |what: &str| invalid(format!("flow done needs {what}"), what);
        let name = a.item.as_deref().ok_or_else(|| need("item"))?;
        let generation = a.generation.ok_or_else(|| need("generation"))?;
        let word = a.outcome.as_deref().ok_or_else(|| need("outcome"))?;
        if !word_ok(word) {
            return Err(invalid("outcome is 1-40 of a-z, 0-9 and _", "outcome"));
        }
        if a.head_sha.as_deref().is_some_and(|s| !sha_ok(s)) {
            return Err(invalid(
                "head_sha is 7 to 64 hexadecimal digits",
                "head_sha",
            ));
        }
        if a.note.as_deref().is_some_and(|n| n.len() > NOTE_MAX) {
            return Err(invalid("note is longer than 1000 bytes", "note"));
        }
        let sid = self.caller(a)?;
        let holder = format!("session:{sid}");
        let item = self.item_or_404(p, name)?;
        let id = item_id(p, name);
        let claim = self.store.flow_claim(&id)?;
        let current = claim
            .as_ref()
            .filter(|c| c.holder == holder && c.generation == generation);
        let step = (self.store.flow_steps()?.into_iter()).find(|s| {
            s.project == p
                && s.item.as_deref() == Some(name)
                && s.state == SUBMITTED
                && s.holder.as_deref() == Some(holder.as_str())
                && s.generation == Some(generation)
        });
        let (Some(_), Some(mut step)) = (current, step) else {
            // Only the generation now moves the item: an older one is told and kept out.
            let text = format!(
                "{holder}: generation {generation} is not {}",
                item.generation
            );
            self.journal(
                now,
                p,
                name,
                &item.stage,
                &item.stage,
                "stale_generation",
                &text,
            )?;
            return Err(ErrorBody::new(
                ErrorCode::Conflict,
                format!("stale_generation: {text}"),
            ));
        };
        let free = pushless(
            self.flow_of(p).and_then(|(_, f)| f.stage(&item.stage)),
            word,
        );
        let (outcome, result) = match (free, &a.head_sha) {
            (false, None) => ("no_result", None),
            _ => ("succeeded", Some(word.to_string())),
        };
        step.outcome = Some(outcome.into());
        (step.result, step.head_sha, step.at_ms) = (result, a.head_sha.clone(), now);
        let acts = self.item_acts(&item)?;
        step.state = if acts { FINISHED.into() } else { VOID.into() };
        self.store.atomic(|s| {
            s.remove_flow_claim(&id)?;
            s.put_flow_step(&step)
        })?;
        let key_text = step
            .key
            .split_once('|')
            .map_or(step.key.clone(), |(_, k)| k.to_string());
        let text = match acts {
            true => format!("{key_text} done by {holder}: {word}"),
            false => {
                format!("{key_text} done by {holder}: {word}; the flow stepped back: nothing moves")
            }
        };
        self.journal(
            now,
            p,
            name,
            &item.stage,
            &item.stage,
            &format!("done:{key_text}"),
            &text,
        )?;
        to_value(&json!({ "item": name, "outcome": outcome, "result": word, "moves": acts }))
    }
}

/// The command a pool key was submitted for.
fn row_command<S: Store>(store: &S, key: &str) -> Option<String> {
    store.flow_step(key).ok().flatten().map(|s| s.command)
}

/// The values of the line of the action of `item`.
fn item_vars(item: &ItemRow) -> Vars<'_> {
    Vars {
        item: Some(&item.item),
        branch: Some(&item.branch),
        sha: item.sha.as_deref(),
        stage: Some(&item.stage),
        attempt: Some(item.attempt),
        cause: item.cause.as_deref(),
    }
}

/// A key of a run of `on_main_red` (`<project>|main:<sha>`).
fn main_key(key: &str) -> bool {
    main_sha(key).is_some()
}

/// The red head of a key of `on_main_red`.
pub(super) fn main_sha(key: &str) -> Option<&str> {
    key.split_once('|')?.1.strip_prefix("main:")
}

/// Why a queued run of a step is taken back (the journal).
const STEPPED_BACK: &str = "the flow stepped back";
const LINE_CHANGED: &str = "its line is not the one approved now";

fn clip(text: &str) -> String {
    crate::proto::clip(text).to_string()
}

#[cfg(test)]
#[path = "flow_act_tests.rs"]
mod tests;
