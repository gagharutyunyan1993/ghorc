//! The pass of the flow (protocol 4.16) over the store: the probes of the projects and their
//! result files, the red main branch, the items and what `decide` says of them, the journal.
//!
//! 2.3.0 is the shadow: no action of a stage is ever started. What would start is written as a
//! step `would` and a line of the journal; the only processes the flow starts are the probes of
//! an approved formula, as listed by `orders_approve` and through the pinned start of the list.
//! The stage of an item moves by what is seen: the facts of its head, a `done` report of its
//! session, a word a probe brings for it.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use super::check::{Reply, invalid, rfc3339, to_value};
use super::core::{Core, Executor};
use super::flow::*;
use super::flow_decide::{Decision, Input, decide};
use super::holds::MainRed;
use super::orders::{FLOW_DIFFERS, flow_hash};
use super::store::*;
use crate::proto::*;

/// The first part of the `run_id` of a run of the flow; such a run makes no report.
pub(super) const KEY: &str = "flow:";
/// A pass at least this often; an event brings one sooner.
const PASS_MS: u64 = 5_000;
const PRUNE_MS: u64 = 60_000;
const DAY_MS: u64 = 24 * 3600 * 1000;
const JOURNAL_KEPT_MS: u64 = 30 * DAY_MS;
const JOURNAL_KEPT: usize = 20_000;
const TEXT_MAX: usize = 200;
/// Finished runs of one probe that are kept, and for how long.
const PROBE_RUNS_KEPT: usize = 50;
const PROBE_RUNS_MS: u64 = 7 * DAY_MS;
/// A `done` or `failed` item is forgotten this long after its last change.
const ITEM_KEPT_MS: u64 = 7 * DAY_MS;
/// Decisions on one item in one pass: a move and what it leads to.
const DECISIONS_PER_PASS: usize = 4;
/// Events read in one pass.
const EVENTS_PER_PASS: usize = 1_000;
const STATUS_ITEMS: usize = 32;
/// Items in a reply of `flow` (`items`): an attempt may read it, so it is bounded.
const REPLY_ITEMS: usize = 200;
/// Journal lines of a project `flow journal --diff` looks through: the newest ones.
const DIFF_SCAN: usize = 5_000;
const LINES_DEFAULT: usize = 50;
const LINES_MAX: usize = 500;
/// `failed` facts on the red head before `on_main_red` would start: a blink is no red.
const RED_FAILS: u32 = 2;
const SHADOW: &str = "shadow";

/// What a pass keeps between rounds; a restart forgets it.
#[derive(Default)]
pub(super) struct FlowState {
    last_ms: u64,
    pruned_ms: u64,
    /// The folder of the result files; `None`: `flow` in the home of the service.
    pub(super) result_dir: Option<PathBuf>,
    /// The item being decided is acted on: its journal lines are of `act`.
    acting: bool,
}

/// A wait shows as `held` when the stage time does not run during it.
fn holds_time(reason: &str) -> bool {
    matches!(
        reason,
        "main_red" | "subscription_limit" | "storm" | "flow_storm"
    )
}

fn cut(text: &str, max: usize) -> String {
    let mut end = text.len().min(max);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].to_string()
}

fn item_id(project: &str, item: &str) -> String {
    format!("{project}\n{item}")
}

fn open(state: &str) -> bool {
    matches!(state, ACTIVE | WAITING | HELD)
}

fn short(sha: &str) -> &str {
    &sha[..sha.len().min(12)]
}

impl<S: Store, E: Executor> Core<S, E> {
    // ------------------------------------------------------------ the pass

    /// One pass of the flow: at most once in `PASS_MS`, sooner when an event came.
    pub fn run_flow(&mut self, now: u64) -> Result<()> {
        if self.opts.flow == 0 {
            // Off: nothing is decided or started; a step that ran is closed, moving nothing.
            return self.flow_off(now);
        }
        let cursor = self.store.holds()?.flow.cursor.unwrap_or(0);
        let fresh = self.store.latest_seq()? > cursor;
        let last = self.flow.last_ms;
        if !fresh && now >= last && now < last.saturating_add(PASS_MS) {
            return Ok(());
        }
        self.flow.last_ms = now;
        self.load_flows(now)?;
        self.flow_events(now)?;
        // A project whose `flow` section went, with no item, is still walked while it has a
        // probe on record: its step is closed and its file removed unread.
        let probing = (self.store.projects()?.into_iter())
            .filter(|p| !p.flow_probes.is_empty())
            .map(|p| p.project);
        let projects: BTreeSet<String> = (self.flow_projects().into_iter().map(|(p, _)| p))
            .chain(self.store.flow_items()?.into_iter().map(|i| i.project))
            .chain(probing)
            .collect();
        for project in projects {
            // A probe that went ends whatever became of the approval since; one that left the
            // formula, or whose formula does not read, is closed unread.
            let formula = self.flow_of(&project).map(|(r, f)| (r, f.clone()));
            self.judge_probes(
                now,
                &project,
                formula.as_ref().map(|(r, f)| (r.as_path(), f)),
            )?;
            self.main_level(now, &project)?;
            let ready = self.flow_ready(&project)?;
            if let Some((root, f)) = &ready
                && !self.draining
            {
                self.start_probes(now, &project, root, f)?;
            }
            let f = ready.as_ref().map(|(_, f)| f.clone());
            self.judge_steps(now, &project, f.as_ref())?;
            self.pass_items(now, &project, f.clone())?;
            if let Some(f) = &f {
                self.fill_pools(now, &project, f)?;
            }
        }
        self.prune_flow(now)
    }

    /// The formula of `project` with its root, when it may act: read without fault, approved as
    /// it is and not found changed since. The programs are hashed where a run starts.
    pub(super) fn flow_ready(&self, project: &str) -> Result<Option<(PathBuf, Formula)>> {
        let Some((root, f)) = self.flow_of(project) else {
            return Ok(None);
        };
        let Some(row) = self.store.project(project)? else {
            return Ok(None);
        };
        let text = root.display().to_string();
        let approved = row.flow_hash.as_deref() == Some(flow_hash(&text, f)?.as_str());
        if !approved || row.differs.iter().any(|d| d == FLOW_DIFFERS) {
            return Ok(None);
        }
        Ok(Some((root, f.clone())))
    }

    fn mode_of(&self, project: &str) -> Result<String> {
        let row = self.store.project(project)?;
        Ok((row.and_then(|p| p.flow_mode)).unwrap_or_else(|| SHADOW.into()))
    }

    /// One line of the journal, of `act` while the item decided is acted on.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn journal(
        &mut self,
        now: u64,
        project: &str,
        item: &str,
        from: &str,
        to: &str,
        cause: &str,
        text: &str,
    ) -> Result<()> {
        self.journal_line(now, project, item, (from, to), cause, text, false)
    }

    /// A line of something done in the world: an action started, a claim handed out.
    pub(super) fn journal_done(
        &mut self,
        now: u64,
        project: &str,
        item: &str,
        stage: &str,
        cause: &str,
        text: &str,
    ) -> Result<()> {
        self.journal_line(now, project, item, (stage, stage), cause, text, true)
    }

    #[allow(clippy::too_many_arguments)]
    fn journal_line(
        &mut self,
        now: u64,
        project: &str,
        item: &str,
        (from, to): (&str, &str),
        cause: &str,
        text: &str,
        applied: bool,
    ) -> Result<()> {
        let mode = if applied || self.flow.acting {
            "act"
        } else {
            SHADOW
        };
        self.store.atomic(|s| {
            let seq = s.next_order()?;
            s.put_flow_line(&JournalRow {
                seq,
                at_ms: now,
                project: project.to_string(),
                item: item.to_string(),
                from: from.to_string(),
                to: to.to_string(),
                cause: cut(cause, TEXT_MAX),
                mode: mode.into(),
                applied,
                text: cut(text, TEXT_MAX),
            })
        })
    }

    // ------------------------------------------------------------ events

    /// Reads the events since the last pass: the facts of the main branches and of the heads of
    /// the items, the reports of the sessions of the items.
    fn flow_events(&mut self, now: u64) -> Result<()> {
        let mut holds = self.store.holds()?;
        let Some(cursor) = holds.flow.cursor else {
            // The first pass reads nothing of the past.
            holds.flow.cursor = Some(self.store.latest_seq()?);
            self.store.atomic(|s| s.put_holds(&holds))?;
            return Ok(());
        };
        let events = self.store.events_after(cursor, EVENTS_PER_PASS)?;
        let Some(last) = events.last().map(|e| e.seq) else {
            return Ok(());
        };
        for e in events {
            match e.body {
                EventBody::FactReceived {
                    project, branch, ..
                } if self.main_counted(&project, &branch, e.seq)? => {}
                EventBody::FactReceived {
                    id,
                    project,
                    branch,
                    fact_kind,
                    state,
                } => self.flow_fact(now, e.seq, &id, &project, &branch, (fact_kind, &state))?,
                EventBody::ReportReceived {
                    session_id,
                    project,
                    state: ReportState::Done,
                } => self.flow_report(now, &session_id, &project)?,
                _ => {}
            }
        }
        let mut holds = self.store.holds()?;
        holds.flow.cursor = Some(last);
        self.store.atomic(|s| s.put_holds(&holds))
    }

    /// Whether the event `seq` of a fact of the main branch is already in the count of a red
    /// main: the pass level counted every fact stored before it ran (`MainRed::seq`).
    fn main_counted(&self, project: &str, branch: &str, seq: u64) -> Result<bool> {
        let Some((_, f)) = self.flow_of(project) else {
            return Ok(false);
        };
        let holds = self.store.holds()?;
        let red = holds.flow.main_red.get(project);
        Ok(branch == f.main && red.is_some_and(|r| seq <= r.seq))
    }

    fn flow_fact(
        &mut self,
        now: u64,
        seq: u64,
        id: &str,
        project: &str,
        branch: &str,
        (kind, state): (FactKind, &str),
    ) -> Result<()> {
        let Some((_, f)) = self.flow_of(project) else {
            return Ok(());
        };
        let (main, red_cmd) = (f.main.clone(), f.on_main_red.clone());
        let Some(sha) = (self.store.fact(id)?).and_then(|r| r.info.fact.head_sha) else {
            return Ok(());
        };
        if kind == FactKind::Ci && branch == main {
            return self.main_fact(now, project, &sha, state, red_cmd.as_deref(), seq);
        }
        if kind != FactKind::Review {
            return Ok(());
        }
        // A review of the head of an item: in the shadow, the result of its stage.
        for mut item in self.store.flow_items()? {
            let on_it = item.project == project && item.branch == branch;
            if on_it && open(&item.state) && item.sha.as_deref() == Some(sha.as_str()) {
                item.observed = Some(state.to_string());
                item.updated_ms = now;
                self.store.atomic(|s| s.put_flow_item(&item))?;
            }
        }
        Ok(())
    }

    /// Red main as a level, not only by events: the last `ci` of the head of the main branch,
    /// so an event read while the file gave no formula, or before the first pass, still counts.
    fn main_level(&mut self, now: u64, project: &str) -> Result<()> {
        let Some((_, f)) = self.flow_of(project) else {
            return Ok(());
        };
        let (main, red_cmd) = (f.main.clone(), f.on_main_red.clone());
        let Some(head) = self.store.head(&HeadRow::id(project, &main))? else {
            return Ok(());
        };
        let red = self.store.holds()?.flow.main_red.get(project).cloned();
        let state = match (head.ci.as_deref(), red) {
            (Some("failed"), Some(r)) if r.sha == head.sha => {
                // Red as it was: `on_main_red` taken back starts again in act.
                if red_cmd.is_some() && r.fails >= RED_FAILS {
                    return self.main_again(now, project, &head.sha);
                }
                return Ok(());
            }
            (Some("failed"), None) => "failed",
            (Some("failed"), Some(r)) if r.sha != head.sha => "failed",
            (Some("passed"), Some(_)) => "passed",
            _ => return Ok(()),
        };
        // Every fact stored by now is in `head.ci`: their events, read later, are counted here.
        let seq = self.store.latest_seq()?;
        self.main_fact(now, project, &head.sha, state, red_cmd.as_deref(), seq)
    }

    /// A `ci` fact of the main branch: `failed` on its head makes it red, `passed` on its head
    /// makes it green again, on a newer head or on the red one (a pipeline run again). A late
    /// fact of an older head changes nothing.
    fn main_fact(
        &mut self,
        now: u64,
        project: &str,
        sha: &str,
        state: &str,
        red_cmd: Option<&str>,
        seq: u64,
    ) -> Result<()> {
        let main = self.flow_of(project).map(|(_, f)| f.main.clone());
        let head = self
            .store
            .head(&HeadRow::id(project, &main.unwrap_or_default()))?;
        if head.is_none_or(|h| h.sha != sha) {
            return Ok(());
        }
        let mut holds = self.store.holds()?;
        let was = holds.flow.main_red.get(project).cloned();
        match (state, was) {
            ("failed", Some(mut red)) if red.sha == sha => {
                red.fails += 1;
                red.seq = red.seq.max(seq);
                holds.flow.main_red.insert(project.to_string(), red);
            }
            ("failed", was) => {
                let since_ms = was.map_or(now, |r| r.since_ms);
                let red = MainRed {
                    sha: sha.to_string(),
                    since_ms,
                    fails: 1,
                    seq,
                };
                holds.flow.main_red.insert(project.to_string(), red);
                let text = format!("main is red at {}", short(sha));
                self.journal(
                    now,
                    project,
                    "main",
                    "green",
                    "red",
                    "fact:ci:failed",
                    &text,
                )?;
            }
            ("passed", Some(_)) => {
                holds.flow.main_red.remove(project);
                let text = format!("main is green at {}", short(sha));
                self.journal(
                    now,
                    project,
                    "main",
                    "red",
                    "green",
                    "fact:ci:passed",
                    &text,
                )?;
            }
            _ => return Ok(()),
        }
        let fails = holds.flow.main_red.get(project).map_or(0, |r| r.fails);
        self.store.atomic(|s| s.put_holds(&holds))?;
        // `on_main_red` once on a red head, and only after it was seen red twice in a row.
        if let Some(cmd) = red_cmd
            && fails >= RED_FAILS
        {
            let key = format!("{project}|main:{sha}");
            if self.store.flow_step(&key)?.is_none() && self.project_acts(project)? {
                // Act: the command of the project starts, once on this head (its key).
                let mut step = StepRow {
                    key: key.clone(),
                    project: project.to_string(),
                    item: None,
                    command: cmd.to_string(),
                    run_id: Some(run_id_of(&key)),
                    state: INTENDED.into(),
                    at_ms: now,
                    ..StepRow::default()
                };
                self.store.atomic(|s| s.put_flow_step(&step))?;
                self.submit_main(now, project, sha, &mut step)?;
            } else if self.store.flow_step(&key)?.is_none() {
                let step = StepRow {
                    key: key.clone(),
                    project: project.to_string(),
                    item: None,
                    command: cmd.to_string(),
                    state: WOULD.into(),
                    at_ms: now,
                    ..StepRow::default()
                };
                self.store.atomic(|s| s.put_flow_step(&step))?;
                let text = format!("would: {cmd} main:{}", short(sha));
                let cause = format!("would:{cmd}");
                self.journal(now, project, "main", "red", "red", &cause, &text)?;
            }
        }
        Ok(())
    }

    /// A `done` report of the session of an item (its title is the name of the item).
    fn flow_report(&mut self, now: u64, session_id: &str, project: &str) -> Result<()> {
        let title = (self.store.reports()?.into_iter())
            .filter(|r| r.info.session_id == session_id && r.info.project == project)
            .max_by_key(|r| r.at_ms)
            .and_then(|r| r.info.title);
        let Some(title) = title else {
            return Ok(());
        };
        if let Some(mut item) = self.store.flow_item(&item_id(project, &title))?
            && open(&item.state)
        {
            item.observed = Some("done".into());
            item.updated_ms = now;
            self.store.atomic(|s| s.put_flow_item(&item))?;
        }
        Ok(())
    }

    // ------------------------------------------------------------ probes

    pub(super) fn result_dir(&self) -> PathBuf {
        (self.flow.result_dir.clone()).unwrap_or_else(|| Path::new(&self.opts.home).join("flow"))
    }

    /// The result file of a run: in the home of the service, one per run id.
    pub(super) fn result_file(&self, run_id: &str) -> PathBuf {
        let hash = super::allow::sha256(run_id.as_bytes()).unwrap_or_default();
        self.result_dir()
            .join(format!("{}.json", &hash[..hash.len().min(32)]))
    }

    /// Takes over the outcomes of the probes that ended, and starts again a step that was
    /// written and not submitted (a restart in between). It walks the probes recorded for the
    /// project, not those of the formula: a probe taken out of the formula (or of one that does
    /// not read now) has its step closed and its result file removed unread once its run ended,
    /// and its record goes, so a new probe of that name never reads an old file.
    fn judge_probes(
        &mut self,
        now: u64,
        project: &str,
        formula: Option<(&Path, &Formula)>,
    ) -> Result<()> {
        let Some(mut row) = self.store.project(project)? else {
            return Ok(());
        };
        let mut changed = false;
        let names: Vec<String> = row.flow_probes.keys().cloned().collect();
        for name in names {
            let probe = formula.and_then(|(root, f)| {
                let p = f.probes.iter().find(|p| p.name == name)?;
                Some((root, f, p))
            });
            let Some(key) = row.flow_probes.get(&name).and_then(|p| p.step.clone()) else {
                if probe.is_none() {
                    row.flow_probes.remove(&name);
                    changed = true;
                }
                continue;
            };
            let forget = |row: &mut ProjectRow| match probe {
                Some(_) => row.flow_probes.entry(name.clone()).or_default().step = None,
                None => drop(row.flow_probes.remove(&name)),
            };
            let Some(mut step) = self.store.flow_step(&key)? else {
                forget(&mut row);
                changed = true;
                continue;
            };
            if step.state == INTENDED {
                if let Some((root, _, p)) = probe {
                    let p = p.clone();
                    self.submit_probe(now, project, root, &p, &mut step)?;
                } else {
                    // Never submitted: nothing runs and no file is written.
                    (step.state, step.outcome) = (FINISHED.into(), Some("gone".into()));
                    self.store.atomic(|s| s.put_flow_step(&step))?;
                    forget(&mut row);
                    changed = true;
                }
                continue;
            }
            if step.state != SUBMITTED {
                forget(&mut row);
                changed = true;
                continue;
            }
            let run_id = step.run_id.clone().unwrap_or_default();
            let run = self.store.run(project, &run_id)?;
            let outcome = match &run {
                Some(r) if r.rec.state != RunState::Finished => continue,
                Some(r) => r.rec.outcome.clone(),
                None => None,
            };
            let file = self.result_file(&run_id);
            let Some((_, f, probe)) = probe else {
                // Out of the formula: the run ended, its file goes unread.
                let _ = std::fs::remove_file(&file);
                (step.state, step.outcome) = (FINISHED.into(), Some("gone".into()));
                self.store.atomic(|s| s.put_flow_step(&step))?;
                forget(&mut row);
                changed = true;
                continue;
            };
            let (word, result) = match &outcome {
                Some(o) if super::orders::not_listed(o) => {
                    self.mark_differs(project, FLOW_DIFFERS)?;
                    ("not_listed".to_string(), None)
                }
                Some(Outcome::Succeeded) => match read_result(&file) {
                    ReadResult::Read(bytes) => match check_result(&bytes, true) {
                        Ok(r) => ("succeeded".to_string(), Some(r)),
                        Err(why) => {
                            self.lines.push(format!(
                                "{project}: the result of probe {} is refused: {why}",
                                probe.name
                            ));
                            ("no_result".to_string(), None)
                        }
                    },
                    ReadResult::Missing => ("no_result".to_string(), None),
                    ReadResult::Refused(why) => {
                        self.lines.push(format!(
                            "{project}: the result of probe {} is refused: {why}",
                            probe.name
                        ));
                        ("no_result".to_string(), None)
                    }
                },
                Some(o) => (outcome_word(o).to_string(), None),
                None => ("lost".to_string(), None),
            };
            // Read once: a file that stays is never read a second time.
            let _ = std::fs::remove_file(&file);
            step.state = FINISHED.into();
            step.outcome = Some(word.clone());
            step.result = result.as_ref().map(|r| r.outcome.clone());
            let entry = row.flow_probes.entry(probe.name.clone()).or_default();
            entry.step = None;
            entry.failures = match result {
                Some(_) => 0,
                None => entry.failures.saturating_add(1),
            };
            changed = true;
            self.store.atomic(|s| s.put_flow_step(&step))?;
            if let Some(r) = result {
                self.take_probe_result(now, project, f, &probe.name, r)?;
            }
        }
        if changed {
            // Facts may have written the row meanwhile: only the probes are taken over.
            let probes = row.flow_probes;
            if let Some(mut now_row) = self.store.project(project)? {
                now_row.flow_probes = probes;
                self.store.atomic(|s| s.put_project(&now_row))?;
            }
        }
        Ok(())
    }

    /// What a probe brought: its facts are stored as `fact` stores them, its items are added or
    /// told what was seen of them.
    fn take_probe_result(
        &mut self,
        now: u64,
        project: &str,
        f: &Formula,
        probe: &str,
        r: FlowResult,
    ) -> Result<()> {
        let source = format!("probe:{probe}");
        for fact in r.facts {
            let Some(kind) = fact_kind(&fact.kind) else {
                continue;
            };
            let args = FactArgs {
                project: project.to_string(),
                branch: fact.branch,
                head_sha: Some(fact.head_sha),
                kind,
                state: fact.state,
                check: None,
                url: None,
                log_file: None,
                owner_title: None,
                draft: false,
            };
            if let Err(e) = self.fact_from(now, args, Some(source.clone())) {
                let line = format!(
                    "{project}: a fact of probe {probe} is refused: {}",
                    e.message
                );
                self.lines.push(line);
            }
        }
        let metrics: Vec<(String, f64)> =
            (r.metrics.into_iter()).map(|m| (m.name, m.value)).collect();
        self.take_metrics(now, project, &metrics)?;
        for it in r.items {
            match self.store.flow_item(&item_id(project, &it.item))? {
                Some(mut item) => {
                    if let Some(word) = it.outcome
                        && open(&item.state)
                    {
                        item.observed = Some(word);
                        item.updated_ms = now;
                        self.store.atomic(|s| s.put_flow_item(&item))?;
                    }
                }
                None => {
                    let added = self.add_item(now, project, f, &it.item, &it.branch, it.label);
                    if let Err(e) = added? {
                        self.lines.push(format!(
                            "{project}: item {} of probe {probe} is not added: {}",
                            it.item, e.message
                        ));
                    } else {
                        let cause = source.clone();
                        let to = f.entry().to_string();
                        self.journal(now, project, &it.item, "", &to, &cause, "added")?;
                    }
                }
            }
        }
        Ok(())
    }

    fn start_probes(&mut self, now: u64, project: &str, root: &Path, f: &Formula) -> Result<()> {
        for probe in &f.probes {
            let Some(row) = self.store.project(project)? else {
                return Ok(());
            };
            let state = row
                .flow_probes
                .get(&probe.name)
                .cloned()
                .unwrap_or_default();
            if state.step.is_some() {
                continue;
            }
            let due = state.last_ms == 0
                || now
                    >= state
                        .last_ms
                        .saturating_add(probe.every_s.saturating_mul(1000))
                || now < state.last_ms;
            if !due {
                continue;
            }
            let key = format!("{project}|probe:{}:t{}", probe.name, now / 1000);
            let mut step = StepRow {
                key: key.clone(),
                project: project.to_string(),
                item: None,
                command: probe.name.clone(),
                run_id: Some(run_id_of(&key)),
                state: INTENDED.into(),
                at_ms: now,
                ..StepRow::default()
            };
            // The step is written before the run is asked for: a restart in between asks again
            // with the same run id, which the key keeps to one run.
            let mut row = row;
            let entry = row.flow_probes.entry(probe.name.clone()).or_default();
            (entry.last_ms, entry.step) = (now, Some(key));
            self.store.atomic(|s| {
                s.put_flow_step(&step)?;
                s.put_project(&row)
            })?;
            self.submit_probe(now, project, root, probe, &mut step)?;
        }
        Ok(())
    }

    /// Submits the run of a probe step: the entry of the list, the program checked again.
    fn submit_probe(
        &mut self,
        now: u64,
        project: &str,
        root: &Path,
        probe: &Probe,
        step: &mut StepRow,
    ) -> Result<()> {
        let run_id = step.run_id.clone().unwrap_or_else(|| run_id_of(&step.key));
        let refuse = |c: &mut Self, step: &mut StepRow, why: String| -> Result<()> {
            c.lines
                .push(format!("{project}: probe {} refused: {why}", probe.name));
            step.state = FINISHED.into();
            step.outcome = Some("refused".into());
            let step = step.clone();
            c.store.atomic(|s| s.put_flow_step(&step))
        };
        let root_text = root.display().to_string();
        // The file is read again, as for an order: what starts is what is approved now.
        let file = root.join(".claude").join("ghorc.json");
        let now_is = parse_file(&file).ok().flatten();
        let approved = self.store.project(project)?.and_then(|p| p.flow_hash);
        let same = match &now_is {
            Some(f) => approved.as_deref() == Some(flow_hash(&root_text, f)?.as_str()),
            None => false,
        };
        let entry = self
            .store
            .allowed_row(&format!("{project}\n{}", probe_kind(&probe.name)))?;
        let entry = entry.filter(|r| {
            same && r.root == root_text && r.argv == probe.cmd && super::allow::unchanged(r)
        });
        let Some(allowed) = entry else {
            self.mark_differs(project, FLOW_DIFFERS)?;
            return refuse(
                self,
                step,
                "not approved as it is: ghorc orders approve".into(),
            );
        };
        let mut cmd = allowed.argv;
        cmd[0] = allowed.program;
        let file = self.result_file(&run_id);
        if let Err(e) = std::fs::create_dir_all(self.result_dir()) {
            return refuse(
                self,
                step,
                format!("no folder for results ({:?})", e.kind()),
            );
        }
        // A file of an earlier run of this id is never taken for this one.
        let _ = std::fs::remove_file(&file);
        let req = RunRequest {
            project: project.to_string(),
            run_id: run_id.clone(),
            task: Some("flow-probe".into()),
            cmd,
            cwd: allowed.root,
            stdin: None,
            env: None,
            limits: None,
            timeout_s: allowed.timeout_s,
            start_within_s: None,
            silence_s: None,
            slot: None,
            priority: None,
            uses: Vec::new(),
            report: None,
        };
        let raw = serde_json::to_value(&req)?;
        let result = Some(file.display().to_string());
        match self.submit_marked(now, req, &raw, Some(allowed.sha256), result) {
            Ok(_) => {
                step.state = SUBMITTED.into();
                step.run_id = Some(run_id);
                let step = step.clone();
                self.store.atomic(|s| s.put_flow_step(&step))
            }
            Err(e) => refuse(self, step, e.message),
        }
    }

    // ------------------------------------------------------------ items

    fn pass_items(&mut self, now: u64, project: &str, ready: Option<Formula>) -> Result<()> {
        let off = if self.draining {
            Some("drain")
        } else if ready.is_none() {
            Some("formula_changed")
        } else if self.flow_paused(project)? {
            Some("flow_storm")
        } else {
            None
        };
        // Without a formula there is nothing to decide with: every open item waits.
        let formula = ready.or_else(|| self.flow_of(project).map(|(_, f)| f.clone()));
        let main_red = self.store.holds()?.flow.main_red.contains_key(project);
        let limit = self.subscription(now)?.is_some();
        let items: Vec<ItemRow> = (self.store.flow_items()?.into_iter())
            .filter(|i| i.project == project && open(&i.state))
            .collect();
        for item in items {
            let id = item_id(project, &item.item);
            for _ in 0..DECISIONS_PER_PASS {
                let Some(item) = self.store.flow_item(&id)? else {
                    break;
                };
                if !open(&item.state) || item.wait_reason.as_deref() == Some("cancelled") {
                    break;
                }
                let act = self.item_acts(&item)?;
                self.flow.acting = act;
                let decision = match &formula {
                    None => Decision::Wait("formula_changed"),
                    Some(f) => {
                        let head = self.store.head(&HeadRow::id(project, &item.branch))?;
                        let on_head = head.as_ref().filter(|h| item.sha.as_ref() == Some(&h.sha));
                        let review = on_head.and_then(|h| match h.review {
                            ReviewState::UpToDate => Some("approved"),
                            ReviewState::ChangesRequested => Some("changes_requested"),
                            _ => None,
                        });
                        let ci = on_head.and_then(|h| h.ci.clone());
                        let step = self.store.flow_step(&step_key(project, &item))?;
                        // The step runs while the limit of the subscription stands: its run waits
                        // in the queue for the reset, and the item is held, its time stopped.
                        let in_flight = step
                            .as_ref()
                            .filter(|s| matches!(s.state.as_str(), INTENDED | SUBMITTED));
                        let uses = in_flight
                            .and_then(|s| f.command(&s.command))
                            .is_some_and(|c| c.uses_claude);
                        let queued_for_limit = match in_flight.and_then(|s| s.run_id.as_deref()) {
                            Some(id) => (self.store.run(project, id)?).is_some_and(|r| {
                                r.rec.state == RunState::Queued
                                    && r.rec.wait_reason == Some(WaitReason::SubscriptionLimit)
                            }),
                            None => false,
                        };
                        let step_limited = queued_for_limit || (limit && uses);
                        let storm = act && self.item_stormy(&item, now)?;
                        decide(&Input {
                            formula: f,
                            item: &item,
                            head: head.as_ref().map(|h| h.sha.as_str()),
                            ci: ci.as_deref(),
                            review,
                            step: step.as_ref(),
                            off,
                            main_red,
                            limit,
                            act,
                            step_limited,
                            storm,
                            now,
                        })
                    }
                };
                let more = self.apply(now, project, item, decision);
                self.flow.acting = false;
                if !more? {
                    break;
                }
            }
        }
        Ok(())
    }

    /// Writes what `decide` said. `true`: the item may be looked at again in this pass.
    fn apply(&mut self, now: u64, project: &str, mut item: ItemRow, d: Decision) -> Result<bool> {
        let from = item.stage.clone();
        let name = item.item.clone();
        // Time `held` ends with any decision that is not a wait that holds.
        let unhold = |item: &mut ItemRow| {
            if let Some(since) = item.held_since_ms.take() {
                item.held_ms = item.held_ms.saturating_add(now.saturating_sub(since));
            }
        };
        let enter = |item: &mut ItemRow, stage: &str| {
            item.stage = stage.to_string();
            (item.attempt, item.failures, item.interrupted) = (1, 0, 0);
            (item.entered_at_ms, item.held_ms, item.held_since_ms) = (now, 0, None);
            (item.observed, item.wait_reason, item.cause) = (None, None, None);
            item.state = ACTIVE.into();
        };
        item.updated_ms = now;
        let more = match d {
            Decision::Wait(why) => {
                if item.wait_reason.as_deref() == Some(why) {
                    return Ok(false);
                }
                let state = if holds_time(why) { HELD } else { WAITING };
                if holds_time(why) {
                    item.held_since_ms.get_or_insert(now);
                } else {
                    unhold(&mut item);
                }
                (item.state, item.wait_reason) = (state.into(), Some(why.into()));
                let cause = format!("wait:{why}");
                self.journal(now, project, &name, &from, &from, &cause, why)?;
                false
            }
            Decision::Park(why) => {
                unhold(&mut item);
                (item.state, item.wait_reason) = (WAITING.into(), Some(why.into()));
                let cause = format!("wait:{why}");
                self.journal(now, project, &name, &from, &from, &cause, "until flow set")?;
                false
            }
            Decision::Sha { sha, back_to } => {
                let text = format!("head {}", short(&sha));
                item.sha = Some(sha.clone());
                let to = match back_to {
                    Some(back) => {
                        enter(&mut item, &back);
                        back
                    }
                    None => from.clone(),
                };
                let cause = format!("sha:{}", short(&sha));
                self.journal(now, project, &name, &from, &to, &cause, &text)?;
                true
            }
            Decision::Move {
                to,
                cause,
                round,
                why,
            } => {
                unhold(&mut item);
                if let Some(round) = round {
                    *item.rounds.entry(round).or_default() += 1;
                }
                let by_result = cause.starts_with("result:") || cause.starts_with("observed:");
                if by_result && item.code_done_at_ms.is_none() {
                    item.code_done_at_ms = Some(now);
                }
                let text = why.clone().unwrap_or_default();
                if to == NEEDS_DECISION {
                    item.state = NEEDS_DECISION.into();
                    item.wait_reason = why;
                } else {
                    enter(&mut item, &to);
                    item.cause = cause_word(&cause).map(str::to_string);
                }
                self.journal(now, project, &name, &from, &to, &cause, &text)?;
                to != NEEDS_DECISION
            }
            Decision::Again => {
                unhold(&mut item);
                item.attempt += 1;
                (item.state, item.wait_reason) = (ACTIVE.into(), None);
                let text = format!("attempt {}, the last never ran", item.attempt);
                self.journal(now, project, &name, &from, &from, "again", &text)?;
                true
            }
            Decision::Retry { spend } => {
                unhold(&mut item);
                item.attempt += 1;
                if spend {
                    (item.failures, item.interrupted) = (item.failures + 1, 0);
                } else {
                    item.interrupted += 1;
                }
                (item.state, item.wait_reason) = (ACTIVE.into(), None);
                let text = format!("attempt {}", item.attempt);
                self.journal(now, project, &name, &from, &from, "retry", &text)?;
                true
            }
            Decision::Start { command } => {
                unhold(&mut item);
                // The line is made as it would be: a value not known yet (no head seen) waits
                // for it; a value that breaks its rule asks for a decision instead of a start, and
                // so does a missing `{cause}`: the cause is set on entering the stage, never later.
                let template = self
                    .flow_of(project)
                    .and_then(|(_, f)| f.command(&command).map(|c| c.cmd.clone()));
                let vars = Vars {
                    item: Some(&item.item),
                    branch: Some(&item.branch),
                    sha: item.sha.as_deref(),
                    stage: Some(&item.stage),
                    attempt: Some(item.attempt),
                    cause: item.cause.as_deref(),
                };
                let asked = match template.as_ref().and_then(|t| missing_value(t, &vars)) {
                    Some("cause") => Some(("no_cause", "{cause} has no value here".to_string())),
                    Some(why) => return self.apply(now, project, item, Decision::Wait(why)),
                    None => match template.map(|t| substitute(&t, &vars)) {
                        Some(Err(why)) => Some(("bad_line", why)),
                        _ => None,
                    },
                };
                if let Some((reason, why)) = asked {
                    (item.state, item.wait_reason) = (NEEDS_DECISION.into(), Some(reason.into()));
                    let text = format!("{command}: {why}");
                    self.journal(now, project, &name, &from, NEEDS_DECISION, "flow", &text)?;
                    self.store.atomic(|s| s.put_flow_item(&item))?;
                    return Ok(false);
                }
                if self.flow.acting {
                    let claim = (self.flow_of(project))
                        .and_then(|(_, f)| f.stage(&item.stage).map(|s| s.claim))
                        .unwrap_or(false);
                    return self.act_start(now, project, item, &command, claim);
                }
                (item.state, item.wait_reason) = (ACTIVE.into(), None);
                let key = step_key(project, &item);
                // In the shadow no action starts: the step says what would have started.
                let step = StepRow {
                    key: key.clone(),
                    project: project.to_string(),
                    item: Some(name.clone()),
                    command: command.clone(),
                    run_id: Some(run_id_of(&key)),
                    state: WOULD.into(),
                    at_ms: now,
                    ..StepRow::default()
                };
                self.store.atomic(|s| s.put_flow_step(&step))?;
                let key_text = key.split_once('|').map_or(key.as_str(), |(_, k)| k);
                let text = format!("would: {command} {key_text}");
                let cause = format!("would:{command}");
                self.journal(now, project, &name, &from, &from, &cause, &text)?;
                false
            }
            Decision::Done => {
                unhold(&mut item);
                (item.state, item.wait_reason) = (DONE.into(), None);
                self.journal(now, project, &name, &from, &from, "final", DONE)?;
                false
            }
            Decision::Idle => {
                if item.state == ACTIVE && item.wait_reason.is_none() {
                    return Ok(false);
                }
                unhold(&mut item);
                (item.state, item.wait_reason) = (ACTIVE.into(), None);
                false
            }
        };
        self.store.atomic(|s| s.put_flow_item(&item))?;
        Ok(more)
    }

    /// A new item of `project` on its entry stage (or `stage`), with the driver of the formula.
    fn add_item(
        &mut self,
        now: u64,
        project: &str,
        f: &Formula,
        item: &str,
        branch: &str,
        label: Option<String>,
    ) -> Result<std::result::Result<ItemRow, ErrorBody>> {
        if !item_ok(item) {
            return Ok(Err(invalid("item is 1-40 of A-Z, a-z, 0-9, . _ -", "item")));
        }
        if !branch_ok(branch) {
            return Ok(Err(invalid("branch is not a branch name", "branch")));
        }
        if label.as_deref().is_some_and(|l| !item_ok(l)) {
            return Ok(Err(invalid(
                "label is 1-40 of A-Z, a-z, 0-9, . _ -",
                "label",
            )));
        }
        if self.store.flow_item(&item_id(project, item))?.is_some() {
            let why = format!("{project} has an item {item} already");
            return Ok(Err(ErrorBody::new(ErrorCode::Conflict, why)));
        }
        let open_now = (self.store.flow_items()?.iter())
            .filter(|i| i.project == project && i.state != DONE && i.state != FAILED)
            .count();
        if open_now >= ITEMS_MAX {
            let why = format!("{project} has {ITEMS_MAX} items that are not done");
            return Ok(Err(ErrorBody::new(ErrorCode::Conflict, why)));
        }
        let row = ItemRow {
            project: project.to_string(),
            item: item.to_string(),
            branch: branch.to_string(),
            label,
            stage: f.entry().to_string(),
            sha: None,
            attempt: 1,
            driver: f.driver.word().into(),
            state: ACTIVE.into(),
            entered_at_ms: now,
            updated_ms: now,
            ..ItemRow::default()
        };
        self.store.atomic(|s| s.put_flow_item(&row))?;
        Ok(Ok(row))
    }

    // ------------------------------------------------------------ pruning

    fn prune_flow(&mut self, now: u64) -> Result<()> {
        let last = self.flow.pruned_ms;
        if now >= last && now < last.saturating_add(PRUNE_MS) {
            return Ok(());
        }
        self.flow.pruned_ms = now;
        // The journal: 30 days, and the newest 20 000 lines.
        let lines = self.store.flow_journal()?;
        let over = lines.len().saturating_sub(JOURNAL_KEPT);
        for (n, line) in lines.iter().enumerate() {
            if n < over || now.saturating_sub(line.at_ms) > JOURNAL_KEPT_MS {
                self.store
                    .atomic(|s| s.remove_flow_line(&JournalRow::id(line.seq)))?;
            }
        }
        // Items done long ago, with their steps.
        let mut gone = BTreeSet::new();
        for item in self.store.flow_items()? {
            let closed = item.state == DONE || item.state == FAILED;
            if closed && now.saturating_sub(item.updated_ms) > ITEM_KEPT_MS {
                gone.insert((item.project.clone(), item.item.clone()));
                let id = item_id(&item.project, &item.item);
                self.store.atomic(|s| s.remove_flow_item(&id))?;
            }
        }
        // Probe steps and their runs: the newest of each probe, none older than 7 days.
        let mut steps = self.store.flow_steps()?;
        steps.sort_by_key(|s| std::cmp::Reverse(s.at_ms));
        let mut counts = BTreeMap::<String, usize>::new();
        for step in steps {
            let of_gone = (step.item.as_ref())
                .is_some_and(|i| gone.contains(&(step.project.clone(), i.clone())));
            let probe = step
                .key
                .split_once('|')
                .and_then(|(_, k)| k.strip_prefix("probe:"));
            let series = probe
                .and_then(|k| k.rsplit_once(':'))
                .map(|(s, _)| s.to_string());
            let old = match &series {
                Some(series) => {
                    let count = counts
                        .entry(format!("{}|{series}", step.project))
                        .or_default();
                    *count += 1;
                    let aged = now.saturating_sub(step.at_ms) > PROBE_RUNS_MS;
                    step.state == FINISHED && (*count > PROBE_RUNS_KEPT || aged)
                }
                None => of_gone,
            };
            if !old {
                continue;
            }
            self.store.atomic(|s| s.remove_flow_step(&step.key))?;
            if let (Some(id), Some(_)) = (&step.run_id, &series) {
                let finished = (self.store.run(&step.project, id)?)
                    .is_some_and(|r| r.rec.state == RunState::Finished);
                if finished {
                    self.store.atomic(|s| {
                        s.delete_run(&step.project, id)?;
                        s.delete_key(&step.project, id)
                    })?;
                    self.exec.drop_logs(&step.project, id);
                }
            }
        }
        Ok(())
    }

    // ------------------------------------------------------------ commands

    pub(super) fn flow_cmd(&mut self, now: u64, a: FlowArgs) -> Reply<Value> {
        self.load_flows(now)?;
        let view = a.view.as_deref().unwrap_or("items");
        let need = |what: &str| invalid(format!("flow {view} needs {what}"), what);
        let limit = (a.limit.map_or(LINES_DEFAULT, |n| n as usize)).clamp(1, LINES_MAX);
        match view {
            "items" => {
                let items = self.item_infos(a.project.as_deref())?;
                let (items, cut) = super::check::capped(items, REPLY_ITEMS);
                let projects = self.project_infos(a.project.as_deref())?;
                let mut reply =
                    json!({ "limit": self.opts.flow, "projects": projects, "items": items });
                if cut {
                    reply["truncated"] = json!(true);
                }
                Ok(reply)
            }
            "show" => {
                let project = a.project.as_deref().ok_or_else(|| need("project"))?;
                let name = a.item.as_deref().ok_or_else(|| need("item"))?;
                let Some(item) = self.store.flow_item(&item_id(project, name))? else {
                    let why = format!("no item {} of {}", clip(name), clip(project));
                    return Err(ErrorBody::new(ErrorCode::NotFound, why));
                };
                let mut steps: Vec<StepRow> = (self.store.flow_steps()?.into_iter())
                    .filter(|s| s.project == project && s.item.as_deref() == Some(name))
                    .collect();
                steps.sort_by_key(|s| s.at_ms);
                let journal = self.journal_of(project, Some(name), limit)?;
                Ok(json!({ "item": item, "steps": steps, "journal": journal }))
            }
            "journal" => {
                let project = a.project.as_deref().ok_or_else(|| need("project"))?;
                let lines = self.journal_of(project, a.item.as_deref(), limit)?;
                Ok(json!({ "journal": lines }))
            }
            "diff" => {
                let project = a.project.as_deref().ok_or_else(|| need("project"))?;
                Ok(json!({ "diff": self.journal_diff(project, limit)? }))
            }
            "check" => {
                let project = a.project.as_deref().ok_or_else(|| need("project"))?;
                self.flow_check(project)
            }
            _ => Err(invalid(
                "view is items, show, journal, diff or check",
                "view",
            )),
        }
    }

    fn journal_of(&self, project: &str, item: Option<&str>, limit: usize) -> Result<Vec<Value>> {
        let mut lines: Vec<JournalRow> = (self.store.flow_journal()?.into_iter())
            .filter(|l| l.project == project && item.is_none_or(|i| l.item == i))
            .collect();
        let skip = lines.len().saturating_sub(limit);
        lines.drain(..skip);
        Ok((lines.into_iter())
            .map(|l| {
                json!({
                    "seq": l.seq, "at": rfc3339(l.at_ms), "item": l.item, "from": l.from,
                    "to": l.to, "cause": l.cause, "mode": l.mode, "applied": l.applied,
                    "text": l.text,
                })
            })
            .collect())
    }

    /// For each line of what would have started: what happened to the item after it. `matched`:
    /// it left the stage by what was seen done (the lead did that work); `other`: it left by
    /// the owner, a new head or the time; `nothing`: it is still there.
    fn journal_diff(&self, project: &str, limit: usize) -> Result<Vec<Value>> {
        let mut lines: Vec<JournalRow> = (self.store.flow_journal()?.into_iter())
            .filter(|l| l.project == project)
            .collect();
        // Bounded work: the newest `DIFF_SCAN` lines, read once from the end. Each would line
        // is judged by the first move after it, which the walk back has seen last.
        let skip = lines.len().saturating_sub(DIFF_SCAN);
        lines.drain(..skip);
        let mut first_left: BTreeMap<(&str, &str), &JournalRow> = BTreeMap::new();
        let mut out = Vec::new();
        for line in lines.iter().rev() {
            if line.to != line.from {
                first_left.insert((line.item.as_str(), line.from.as_str()), line);
                continue;
            }
            let Some(command) = line.cause.strip_prefix("would:") else {
                continue;
            };
            if line.item == "main" {
                continue;
            }
            let left = first_left
                .get(&(line.item.as_str(), line.from.as_str()))
                .copied();
            let (verdict, minutes) = match left {
                None => ("nothing", None),
                Some(l) => {
                    let seen = ["observed:", "result:", "fact:"];
                    let matched = seen.iter().any(|p| l.cause.starts_with(p));
                    let minutes = l.at_ms.saturating_sub(line.at_ms) / 60_000;
                    (if matched { "matched" } else { "other" }, Some(minutes))
                }
            };
            out.push(json!({
                "seq": line.seq, "at": rfc3339(line.at_ms), "item": line.item,
                "stage": line.from, "command": command, "verdict": verdict,
                "minutes": minutes, "by": left.map(|l| l.cause.clone()),
            }));
            if out.len() >= limit {
                break;
            }
        }
        out.reverse();
        Ok(out)
    }

    /// What is wrong with the flow of `project`, read from its file now.
    fn flow_check(&mut self, project: &str) -> Reply<Value> {
        let Some(row) = self.store.project(project)? else {
            let why = format!("the service has seen no project {}", clip(project));
            return Err(ErrorBody::new(ErrorCode::NotFound, why));
        };
        let file = Path::new(&row.root).join(".claude").join("ghorc.json");
        let mode = self.mode_of(project)?;
        let (ok, error, approved, stages) = match parse_file(&file) {
            Ok(Some(f)) => {
                let hash = flow_hash(&row.root, &f)?;
                let approved = row.flow_hash.as_deref() == Some(hash.as_str())
                    && !row.differs.iter().any(|d| d == FLOW_DIFFERS);
                let names: Vec<String> = f.stages.iter().map(|s| s.name.clone()).collect();
                (true, None, approved, names)
            }
            Ok(None) => (
                false,
                Some("the file has no flow".to_string()),
                false,
                Vec::new(),
            ),
            Err(why) => (false, Some(why), false, Vec::new()),
        };
        Ok(json!({
            "project": project, "ok": ok, "error": error, "approved": approved,
            "mode": mode, "stages": stages,
            "hint": (!approved && ok).then(|| format!("ghorc orders {project} shows the \
                list_hash; ghorc orders approve {project} --expect <list_hash>")),
        }))
    }

    pub(super) fn flow_edit(&mut self, now: u64, a: FlowEditArgs) -> Reply<Value> {
        self.load_flows(now)?;
        let p = a.project.as_str();
        let need = |what: &str| invalid(format!("flow {} needs {what}", a.op), what);
        if self.store.project(p)?.is_none() {
            let why = format!("the service has seen no project {}", clip(p));
            return Err(ErrorBody::new(ErrorCode::NotFound, why));
        }
        if a.op == "mode" {
            let mode = a.mode.as_deref().ok_or_else(|| need("mode"))?;
            match mode {
                "shadow" => {}
                "act" if self.opts.flow >= 2 => {}
                "act" => {
                    let why = "act needs the limit flow 2 (ghorc config set flow 2): the flow \
                               stays in the shadow";
                    return Err(invalid(why, "mode"));
                }
                _ => return Err(invalid("mode is shadow or act", "mode")),
            }
            let mut row = self.store.project(p)?.ok_or_else(|| need("project"))?;
            row.flow_mode = Some(mode.into());
            self.store.atomic(|s| s.put_project(&row))?;
            self.journal(now, p, "", "", "", "owner", &format!("mode {mode}"))?;
            return Ok(json!({ "project": p, "mode": mode }));
        }
        if matches!(a.op.as_str(), "resume" | "release" | "claim" | "done") {
            return self.flow_act_edit(now, &a);
        }
        let name = a.item.as_deref().ok_or_else(|| need("item"))?;
        let Some((_, f)) = self.flow_of(p).map(|(r, f)| (r, f.clone())) else {
            let why = format!(
                "{} has no flow that reads: ghorc flow check {}",
                clip(p),
                clip(p)
            );
            return Err(invalid(why, "project"));
        };
        let stage_of = |s: &str| match f.stage(s) {
            Some(st) => Ok(st.name.clone()),
            None => Err(invalid(format!("no stage {}", clip(s)), "stage")),
        };
        match a.op.as_str() {
            "add" => {
                let branch = a.branch.as_deref().ok_or_else(|| need("branch"))?;
                let mut row = self.add_item(now, p, &f, name, branch, a.label.clone())??;
                if let Some(stage) = &a.stage {
                    row.stage = stage_of(stage)?;
                }
                if let Some(d) = &a.driver {
                    let d = Driver::of(d)
                        .ok_or_else(|| invalid("driver is lead or controller", "driver"))?;
                    row.driver = d.word().into();
                }
                self.store.atomic(|s| s.put_flow_item(&row))?;
                self.journal(now, p, name, "", &row.stage, "owner", "added")?;
                to_value(&self.item_info(&row))
            }
            "set" => {
                let mut row = self.item_or_404(p, name)?;
                let from = row.stage.clone();
                if a.stage.is_none() && a.state.is_none() {
                    return Err(invalid("flow set needs --stage or --state", "stage"));
                }
                if let Some(stage) = &a.stage {
                    row.stage = stage_of(stage)?;
                    (row.attempt, row.failures, row.interrupted) = (1, 0, 0);
                    (row.entered_at_ms, row.held_ms, row.held_since_ms) = (now, 0, None);
                    (row.observed, row.wait_reason) = (None, None);
                    row.state = ACTIVE.into();
                }
                if let Some(state) = &a.state {
                    if ![ACTIVE, DONE, FAILED].contains(&state.as_str()) {
                        return Err(invalid("state is active, done or failed", "state"));
                    }
                    (row.state, row.wait_reason, row.held_since_ms) = (state.clone(), None, None);
                }
                row.updated_ms = now;
                self.store.atomic(|s| s.put_flow_item(&row))?;
                let text = format!("set {}", row.state);
                self.journal(now, p, name, &from, &row.stage, "owner", &text)?;
                to_value(&self.item_info(&row))
            }
            "driver" => {
                let mut row = self.item_or_404(p, name)?;
                let word = a.driver.as_deref().ok_or_else(|| need("driver"))?;
                let d = Driver::of(word)
                    .ok_or_else(|| invalid("driver is lead or controller", "driver"))?;
                row.driver = d.word().into();
                row.updated_ms = now;
                self.store.atomic(|s| s.put_flow_item(&row))?;
                let (stage, text) = (row.stage.clone(), format!("driver {}", d.word()));
                self.journal(now, p, name, &stage, &stage, "owner", &text)?;
                to_value(&self.item_info(&row))
            }
            _ => Err(invalid(
                "op is add, set, driver, mode, resume, release, claim or done",
                "op",
            )),
        }
    }

    pub(super) fn item_or_404(&self, project: &str, item: &str) -> Reply<ItemRow> {
        self.store
            .flow_item(&item_id(project, item))?
            .ok_or_else(|| {
                let why = format!("no item {} of {}", clip(item), clip(project));
                ErrorBody::new(ErrorCode::NotFound, why)
            })
    }

    fn item_info(&self, i: &ItemRow) -> FlowItemInfo {
        FlowItemInfo {
            project: i.project.clone(),
            item: i.item.clone(),
            branch: i.branch.clone(),
            label: i.label.clone(),
            stage: i.stage.clone(),
            sha: i.sha.clone(),
            attempt: i.attempt,
            driver: i.driver.clone(),
            state: i.state.clone(),
            wait_reason: i.wait_reason.clone(),
            since: rfc3339(i.entered_at_ms),
            card: None,
        }
    }

    fn item_infos(&self, project: Option<&str>) -> Result<Vec<FlowItemInfo>> {
        let mut items: Vec<ItemRow> = (self.store.flow_items()?.into_iter())
            .filter(|i| project.is_none_or(|p| i.project == p))
            .collect();
        items.sort_by_key(|i| std::cmp::Reverse(i.updated_ms));
        Ok(items.iter().map(|i| self.item_info(i)).collect())
    }

    fn project_infos(&self, project: Option<&str>) -> Result<Vec<FlowProjectInfo>> {
        let holds = self.store.holds()?;
        let mut names: BTreeSet<String> = (self.flow_projects().into_iter().map(|(p, _)| p))
            .chain(self.store.flow_items()?.into_iter().map(|i| i.project))
            .collect();
        names.retain(|p| project.is_none_or(|q| q == p));
        let refused: BTreeMap<String, String> = (self.flow_projects().into_iter())
            .filter_map(|(p, r)| Some((p, r.err()?)))
            .collect();
        let mut out = Vec::new();
        for p in names {
            let waits = match (refused.get(&p), self.flow_ready(&p)?) {
                (Some(why), _) => Some(format!("refused: {}", cut(why, TEXT_MAX))),
                (None, None) => Some("not approved as it is".to_string()),
                (None, Some(_)) => None,
            };
            out.push(FlowProjectInfo {
                mode: self.mode_of(&p)?,
                main_red: holds.flow.main_red.get(&p).map(|r| rfc3339(r.since_ms)),
                cards_open: 0,
                waits,
                project: p,
            });
        }
        Ok(out)
    }

    /// `status.flow`: absent while no project has a flow and no item is kept.
    pub(super) fn flow_status(&self) -> Result<Option<FlowStatus>> {
        let projects = self.project_infos(None)?;
        let items = self.item_infos(None)?;
        if projects.is_empty() && items.is_empty() {
            return Ok(None);
        }
        let mut open_first = items;
        open_first.sort_by_key(|i| !open(&i.state) && i.state != NEEDS_DECISION);
        let (items, cut) = super::check::capped(open_first, STATUS_ITEMS);
        Ok(Some(FlowStatus {
            limit: self.opts.flow,
            projects,
            items,
            truncated: cut.then_some(true),
        }))
    }
}

/// The word of an outcome of a run, as a step keeps it.
pub(super) fn outcome_word(o: &Outcome) -> &'static str {
    match o {
        Outcome::Succeeded => "succeeded",
        Outcome::Failed { .. } => "failed",
        Outcome::StartFailed { .. } => "start_failed",
        Outcome::TimedOut { .. } => "timed_out",
        Outcome::Killed { .. } => "killed",
        Outcome::Expired { .. } => "expired",
        Outcome::Cancelled { .. } => "cancelled",
        Outcome::Interrupted { .. } => "interrupted",
    }
}

#[cfg(test)]
#[path = "flow_core_tests.rs"]
mod tests;
