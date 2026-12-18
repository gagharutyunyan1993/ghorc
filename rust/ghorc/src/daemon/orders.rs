//! Orders (protocol 4.14): the commands of a project the service runs on a timer or after
//! events, with no lead. A run is an ordinary `submit`; the service knows nothing of what the
//! command does.
//!
//! `orders` comes from `.claude/ghorc.json` of the main checkout of a project the service has
//! seen (the `cwd` of a session or a `submit`); a linked worktree or a branch never chooses it.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use serde_json::Value;

use super::check::{Reply, invalid, rfc3339, to_value};
use super::core::{Core, Executor};
use super::limit::utc_offset_ms;
use super::store::*;
use crate::hook::config;
use crate::proto::*;

/// The first part of the key of a run of an order; their events wake no order.
pub(super) const KEY: &str = "order:";
/// Failed runs in a row that raise `order_failing`.
pub(super) const FAILING: u32 = 3;
const STATUS_MAX: usize = 32;
/// A project not seen for this long has its orders stopped.
const PROJECT_FRESH_MS: u64 = 7 * 24 * 3600 * 1000;
/// A sighting this recent is not written again.
const SEEN_STEP_MS: u64 = 60_000;
const DAY_MS: u64 = 24 * 3600 * 1000;
const NAME_MAX: usize = 40;
const EVERY_MIN_S: u64 = 60;
const TIMEOUT_DEFAULT_S: u64 = 60;
const TIMEOUT_MAX_S: u64 = 600;
const COOLDOWN_DEFAULT_S: u64 = 60;
const ON: [&str; 5] = [
    "alert_raised",
    "session_status",
    "report_received",
    "fact_received",
    "run_finished",
];

#[derive(Debug, Clone, PartialEq)]
enum Trigger {
    Every(u64),
    /// Minute of the local day.
    At(u32),
    On(Vec<String>),
}

#[derive(Debug, Clone, PartialEq)]
struct Order {
    name: String,
    cmd: Vec<String>,
    trigger: Trigger,
    cooldown_s: u64,
    timeout_s: u64,
}

impl Order {
    fn trigger_text(&self) -> String {
        match &self.trigger {
            Trigger::Every(s) => format!("every {s}s"),
            Trigger::At(m) => format!("at {:02}:{:02}", m / 60, m % 60),
            Trigger::On(kinds) => format!("on {}", kinds.join(",")),
        }
    }
}

#[derive(Default)]
struct Loaded {
    root: PathBuf,
    /// Modification time and length of the file; `None`: no file.
    stamp: Option<(SystemTime, u64)>,
    orders: Vec<Order>,
}

/// What the core remembers between rounds; a restart forgets it.
#[derive(Default)]
pub(super) struct OrdersState {
    loaded: BTreeMap<String, Loaded>,
    /// When this process first looked at an order, by row id: a time of day before it was missed.
    since: BTreeMap<String, u64>,
    stale: BTreeSet<String>,
}

fn parse_order(v: &Value) -> std::result::Result<Order, String> {
    let name = v.get("name").and_then(Value::as_str).unwrap_or_default();
    let ok = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-';
    if name.is_empty() || name.len() > NAME_MAX || !name.bytes().all(ok) {
        return Err("name must be 1-40 characters of a-z, 0-9 and -".into());
    }
    let cmd: Vec<String> = (v.get("cmd").cloned())
        .and_then(|c| serde_json::from_value(c).ok())
        .filter(|c: &Vec<String>| c.first().is_some_and(|p| !p.is_empty()))
        .ok_or("cmd must be a non-empty list of strings")?;
    let number = |key: &str, default: u64| match v.get(key) {
        None => Ok(default),
        Some(n) => (n.as_u64()).ok_or(format!("{key} must be a non-negative integer")),
    };
    let given: Vec<&str> = (["every_s", "at", "on"].into_iter())
        .filter(|k| v.get(*k).is_some())
        .collect();
    let trigger = match given.as_slice() {
        ["every_s"] => match number("every_s", 0)? {
            s if s >= EVERY_MIN_S => Trigger::Every(s),
            _ => return Err("every_s must be at least 60".into()),
        },
        ["at"] => (v["at"].as_str())
            .and_then(minute_of)
            .map(Trigger::At)
            .ok_or("at must be \"HH:MM\"")?,
        ["on"] => {
            let kinds: Vec<String> = (serde_json::from_value(v["on"].clone()).ok())
                .filter(|k: &Vec<String>| {
                    !k.is_empty() && k.iter().all(|k| ON.contains(&k.as_str()))
                })
                .ok_or(format!("on must be a list of {}", ON.join(", ")))?;
            Trigger::On(kinds)
        }
        _ => return Err("exactly one of every_s, at and on".into()),
    };
    let timeout_s = number("timeout_s", TIMEOUT_DEFAULT_S)?;
    if !(1..=TIMEOUT_MAX_S).contains(&timeout_s) {
        return Err("timeout_s must be from 1 to 600".into());
    }
    Ok(Order {
        name: name.to_string(),
        cmd,
        trigger,
        cooldown_s: number("cooldown_s", COOLDOWN_DEFAULT_S)?,
        timeout_s,
    })
}

fn minute_of(text: &str) -> Option<u32> {
    let (h, m) = text.split_once(':')?;
    let two = |p: &str| p.len() == 2 && p.bytes().all(|c| c.is_ascii_digit());
    let (h, m): (u32, u32) = (
        h.parse().ok().filter(|_| two(h) && two(m))?,
        m.parse().ok()?,
    );
    (h < 24 && m < 60).then_some(h * 60 + m)
}

/// The orders of `file`, and a line for each that is left out. `Err`: the file is unreadable.
type Parsed = (Vec<Order>, Vec<String>);

fn parse_file(file: &Path) -> std::result::Result<Parsed, String> {
    let text = std::fs::read_to_string(file).map_err(|e| e.to_string())?;
    let data: Value = serde_json::from_str(text.trim_start_matches('\u{feff}'))
        .map_err(|e| format!("not JSON: {e}"))?;
    let list = match data.get("orders") {
        None => return Ok((Vec::new(), Vec::new())),
        Some(v) => v.as_array().ok_or("orders must be a list")?,
    };
    let (mut orders, mut lines) = (Vec::<Order>::new(), Vec::new());
    for (i, v) in list.iter().enumerate() {
        match parse_order(v) {
            Ok(o) if orders.iter().any(|p| p.name == o.name) => {
                lines.push(format!("order #{i}: the name {} is used twice", o.name));
            }
            Ok(o) => orders.push(o),
            Err(why) => lines.push(format!("order #{i}: {why}")),
        }
    }
    Ok((orders, lines))
}

/// The main checkout of `cwd`: the git root, or of a linked worktree the root of the
/// repository; without git the folder whose `.claude` holds `ghorc.json`.
fn main_root(cwd: &str) -> Option<PathBuf> {
    let cwd = Path::new(cwd);
    let cwd = cwd.is_absolute().then_some(cwd)?;
    let top = config::ancestors(cwd).pop()?;
    let dot_git = top.join(".git");
    if dot_git.is_file() {
        config::common_root(&dot_git)
    } else if dot_git.is_dir() {
        Some(top)
    } else {
        let file = config::find_config(cwd, None).ok()??;
        Some(file.parent()?.parent()?.to_path_buf())
    }
}

/// `order:<project>:<name>:<slice>`; a long project name is cut to fit a run id.
fn run_id(project: &str, name: &str, slice: &str) -> String {
    let tail = format!(":{name}:{slice}");
    let room = defaults::RUN_ID_MAX_BYTES.saturating_sub(KEY.len() + tail.len());
    let mut end = project.len().min(room);
    while !project.is_char_boundary(end) {
        end -= 1;
    }
    format!("{KEY}{}{tail}", &project[..end])
}

fn row_id(project: &str, name: &str) -> String {
    format!("{project}\n{name}")
}

/// The local day of `now` and the moment (Unix ms) of `minute` in it.
fn at_today(now: u64, minute: u32) -> (u64, u64) {
    let offset = utc_offset_ms();
    let day = now.saturating_add_signed(offset) / DAY_MS;
    let at = (day * DAY_MS + u64::from(minute) * 60_000).saturating_add_signed(-offset);
    (day, at)
}

/// The word of an outcome, and whether it counts for or against the order.
fn judge(outcome: &Outcome) -> (&'static str, Option<bool>) {
    match outcome {
        Outcome::Succeeded => ("succeeded", Some(true)),
        Outcome::Failed { .. } => ("failed", Some(false)),
        Outcome::StartFailed { .. } => ("start_failed", Some(false)),
        Outcome::TimedOut { .. } => ("timed_out", Some(false)),
        Outcome::Killed { .. } => ("killed", Some(false)),
        Outcome::Expired { .. } => ("expired", None),
        Outcome::Cancelled { .. } => ("cancelled", None),
        Outcome::Interrupted { .. } => ("interrupted", None),
    }
}

/// The project an event is of, when the event wakes an order `on` it: an event of a run of an
/// order, and the alarm about a failing order, wake none.
fn woken(body: &EventBody) -> Option<(&'static str, &str)> {
    let own = |run_id: &str| run_id.starts_with(KEY);
    match body {
        EventBody::AlertRaised { alert } => {
            let skip =
                alert.kind == AlertKind::OrderFailing || alert.run_id.as_deref().is_some_and(own);
            (!skip).then_some(("alert_raised", alert.project.as_deref()?))
        }
        EventBody::SessionStatus { project, .. } => Some(("session_status", project.as_deref()?)),
        EventBody::ReportReceived { project, .. } => Some(("report_received", project)),
        EventBody::FactReceived { project, .. } => Some(("fact_received", project)),
        EventBody::RunFinished {
            project, run_id, ..
        } => (!own(run_id)).then_some(("run_finished", project)),
        _ => None,
    }
}

impl<S: Store, E: Executor> Core<S, E> {
    /// Remembers the main checkout of `project` from the `cwd` of a session or a `submit`.
    pub(super) fn note_project(&mut self, now: u64, project: &str, cwd: &str) -> Result<()> {
        if project.is_empty() || project.len() > defaults::PROJECT_MAX_BYTES {
            return Ok(());
        }
        let Some(root) = main_root(cwd) else {
            return Ok(());
        };
        let root = root.display().to_string();
        if let Some(p) = self.store.project(project)? {
            let fresh = now.saturating_sub(p.seen_ms) <= PROJECT_FRESH_MS;
            // Another folder of the same name does not take over the orders of a live one.
            let taken = p.root != root && fresh && Path::new(&p.root).is_dir();
            if taken || p.root == root && now < p.seen_ms.saturating_add(SEEN_STEP_MS) {
                return Ok(());
            }
        }
        let row = ProjectRow {
            project: project.to_string(),
            root,
            seen_ms: now,
        };
        self.store.atomic(|s| s.put_project(&row))
    }

    /// A heartbeat names a project and no folder: a known one is seen again.
    pub(super) fn seen_project(&mut self, now: u64, project: &str) -> Result<()> {
        match self.store.project(project)? {
            Some(mut row) if now >= row.seen_ms.saturating_add(SEEN_STEP_MS) => {
                row.seen_ms = now;
                self.store.atomic(|s| s.put_project(&row))
            }
            _ => Ok(()),
        }
    }

    /// Reads the files that changed. Rows of orders that left their file are dropped.
    fn load_orders(&mut self, now: u64) -> Result<()> {
        for p in self.store.projects()? {
            if now.saturating_sub(p.seen_ms) > PROJECT_FRESH_MS {
                if self.orders.stale.insert(p.project.clone()) {
                    let loaded = self.orders.loaded.remove(&p.project);
                    let mut had = loaded.is_some_and(|l| !l.orders.is_empty());
                    for row in self.store.order_rows()? {
                        if row.project == p.project {
                            had = true;
                            let id = row_id(&row.project, &row.name);
                            self.store.atomic(|s| s.remove_order_row(&id))?;
                        }
                    }
                    if had {
                        let line = format!("orders of {}: not seen for 7 days", p.project);
                        self.lines.push(line);
                    }
                }
                continue;
            }
            self.orders.stale.remove(&p.project);
            let file = Path::new(&p.root).join(".claude").join("ghorc.json");
            let stamp = std::fs::metadata(&file)
                .ok()
                .and_then(|m| Some((m.modified().ok()?, m.len())));
            let root = PathBuf::from(&p.root);
            let same = self.orders.loaded.get(&p.project);
            if same.is_some_and(|l| l.root == root && l.stamp == stamp) {
                continue;
            }
            let parsed = match stamp {
                Some(_) => parse_file(&file),
                None => Ok((Vec::new(), Vec::new())),
            };
            let orders = match parsed {
                Ok((orders, lines)) => {
                    let lines = lines.into_iter();
                    (self.lines).extend(lines.map(|l| format!("{}: {l}", p.project)));
                    // A missing file says nothing: a checkout may lose it for a moment.
                    if stamp.is_some() {
                        for row in self.store.order_rows()? {
                            let kept = orders.iter().any(|o| o.name == row.name);
                            if row.project == p.project && !kept {
                                let id = row_id(&row.project, &row.name);
                                self.store.atomic(|s| s.remove_order_row(&id))?;
                            }
                        }
                    }
                    orders
                }
                Err(why) => {
                    let line = format!("{}: orders are not read: {why}", p.project);
                    self.lines.push(line);
                    Vec::new()
                }
            };
            let loaded = Loaded {
                root,
                stamp,
                orders,
            };
            self.orders.loaded.insert(p.project, loaded);
        }
        Ok(())
    }

    /// Takes over the outcomes of the runs of orders that have ended.
    fn judge_orders(&mut self) -> Result<()> {
        for mut row in self.store.order_rows()? {
            let Some(id) = row.run_id.clone() else {
                continue;
            };
            match self.store.run(&row.project, &id)? {
                Some(run) if run.rec.state != RunState::Finished => continue,
                run => {
                    if let Some(outcome) = run.and_then(|r| r.rec.outcome) {
                        let (word, good) = judge(&outcome);
                        row.last_result = Some(word.to_string());
                        match good {
                            Some(true) => row.failures = 0,
                            Some(false) => row.failures = row.failures.saturating_add(1),
                            None => {}
                        }
                    }
                }
            }
            row.run_id = None;
            self.store.atomic(|s| s.put_order_row(&row))?;
        }
        Ok(())
    }

    /// One round of the clock: outcomes first, then every order that is due starts.
    pub fn run_orders(&mut self, now: u64) -> Result<()> {
        self.load_orders(now)?;
        self.judge_orders()?;
        if self.opts.orders == 0 || self.draining {
            return Ok(());
        }
        let due: Vec<(String, PathBuf, Order)> = (self.orders.loaded.iter())
            .flat_map(|(p, l)| {
                l.orders
                    .iter()
                    .map(|o| (p.clone(), l.root.clone(), o.clone()))
            })
            .collect();
        for (project, root, order) in due {
            self.run_order(now, &project, &root, &order)?;
        }
        Ok(())
    }

    fn order_row_of(&self, project: &str, name: &str) -> Result<OrderRow> {
        Ok(match self.store.order_row(&row_id(project, name))? {
            Some(row) => row,
            // A new order hears no event of the past.
            None => OrderRow {
                project: project.to_string(),
                name: name.to_string(),
                cursor: self.store.latest_seq()?,
                ..OrderRow::default()
            },
        })
    }

    /// Starts `order` if its moment has come. A run that still goes takes the moment of a
    /// timer; an event waits for it.
    fn run_order(&mut self, now: u64, project: &str, root: &Path, order: &Order) -> Result<()> {
        let id = row_id(project, &order.name);
        let fresh = self.store.order_row(&id)?.is_none();
        let mut row = self.order_row_of(project, &order.name)?;
        let was = row.clone();
        let since = *self.orders.since.entry(id).or_insert(now);
        let busy = row.run_id.is_some();
        let slice = match &order.trigger {
            Trigger::Every(every) => {
                let due = (row.last_ms)
                    .is_none_or(|at| now >= at.saturating_add(every.saturating_mul(1000)));
                if due && busy {
                    row.last_ms = Some(now);
                }
                (due && !busy).then(|| format!("t{}", now / 1000))
            }
            Trigger::At(minute) => {
                let (day, at) = at_today(now, *minute);
                if now < at || row.day == Some(day) {
                    None
                } else {
                    row.day = Some(day);
                    if at < since {
                        self.lines.push(format!(
                            "{project}: order {} {} was missed while the service was not \
                             looking; next tomorrow",
                            order.name,
                            order.trigger_text()
                        ));
                        None
                    } else {
                        (!busy).then(|| format!("d{day}"))
                    }
                }
            }
            Trigger::On(kinds) => {
                let latest = self.store.latest_seq()?;
                let first = (self.store.events_after(row.cursor, usize::MAX)?.iter())
                    .find(|e| {
                        woken(&e.body).is_some_and(|(kind, p)| {
                            p == project && kinds.iter().any(|k| k == kind)
                        })
                    })
                    .map(|e| e.seq);
                let cooled = (row.last_ms)
                    .is_none_or(|at| now >= at.saturating_add(order.cooldown_s * 1000));
                match first {
                    None => {
                        row.cursor = latest;
                        None
                    }
                    Some(seq) if busy || !cooled => {
                        row.cursor = seq - 1;
                        None
                    }
                    Some(_) => Some(format!("e{latest}")),
                }
            }
        };
        let Some(slice) = slice else {
            // The cursor alone moves with every event: it is not worth a write each time.
            let moved = OrderRow {
                cursor: was.cursor,
                ..row.clone()
            };
            if fresh || moved != was || row.cursor > was.cursor.saturating_add(100) {
                self.store.atomic(|s| s.put_order_row(&row))?;
            }
            return Ok(());
        };
        let cursor = row.cursor;
        if matches!(order.trigger, Trigger::On(_)) {
            row.cursor = self.store.latest_seq()?;
        }
        if let Err(e) = self.start_order(now, root, order, row, &slice)? {
            self.lines.push(format!(
                "{project}: order {} refused: {}",
                order.name, e.message
            ));
            // The events stay to be answered.
            if let Some(mut row) = self.store.order_row(&row_id(project, &order.name))? {
                row.cursor = cursor;
                self.store.atomic(|s| s.put_order_row(&row))?;
            }
        }
        Ok(())
    }

    /// The row is written before the run is asked for: a restart in between repeats nothing.
    fn start_order(
        &mut self,
        now: u64,
        root: &Path,
        order: &Order,
        mut row: OrderRow,
        slice: &str,
    ) -> Result<std::result::Result<String, ErrorBody>> {
        let id = run_id(&row.project, &order.name, slice);
        row.last_ms = Some(now);
        row.run_id = Some(id.clone());
        self.store.atomic(|s| s.put_order_row(&row))?;
        let req = RunRequest {
            project: row.project.clone(),
            run_id: id.clone(),
            task: Some("order".into()),
            cmd: order.cmd.clone(),
            cwd: root.display().to_string(),
            stdin: None,
            env: None,
            limits: None,
            timeout_s: order.timeout_s,
            start_within_s: None,
            silence_s: None,
            slot: None,
            priority: None,
            uses: Vec::new(),
        };
        let raw = serde_json::to_value(&req)?;
        let refused = match self.submit(now, req, &raw) {
            Ok(_) => return Ok(Ok(id)),
            Err(e) => e,
        };
        row.run_id = None;
        row.failures = row.failures.saturating_add(1);
        row.last_result = Some("refused".into());
        self.store.atomic(|s| s.put_order_row(&row))?;
        Ok(Err(refused))
    }

    pub(super) fn order_run(&mut self, now: u64, a: OrderRunArgs) -> Reply<Value> {
        self.load_orders(now)?;
        self.judge_orders()?;
        let none = || {
            let why = format!("no order {} of {}", a.name, a.project);
            ErrorBody::new(ErrorCode::NotFound, why)
        };
        let loaded = self.orders.loaded.get(&a.project).ok_or_else(none)?;
        let order = (loaded.orders.iter().find(|o| o.name == a.name)).ok_or_else(none)?;
        let (order, root) = (order.clone(), loaded.root.clone());
        if self.opts.orders == 0 {
            return Err(invalid("orders are off: config set orders 1", "name"));
        }
        let row = self.order_row_of(&a.project, &a.name)?;
        if let Some(id) = &row.run_id {
            let why = format!("{id} still runs");
            return Err(ErrorBody::new(ErrorCode::Conflict, why));
        }
        if self.draining {
            return Err(self.draining_error()?);
        }
        let run_id = self.start_order(now, &root, &order, row, &format!("m{now}"))??;
        to_value(&OrderRunResult { run_id })
    }

    /// The orders as `status` and `orders` show them, those of `project` only when named.
    pub(super) fn order_infos(
        &self,
        now: u64,
        project: Option<&str>,
    ) -> Result<(Vec<OrderInfo>, bool)> {
        let mut out = Vec::new();
        for (name, loaded) in &self.orders.loaded {
            if project.is_some_and(|p| p != name) {
                continue;
            }
            for order in &loaded.orders {
                let row = self.order_row_of(name, &order.name)?;
                let next = match order.trigger {
                    Trigger::Every(every) => Some(row.last_ms.map_or(now, |at| {
                        at.saturating_add(every.saturating_mul(1000)).max(now)
                    })),
                    Trigger::At(minute) => {
                        let (day, at) = at_today(now, minute);
                        let gone = row.day == Some(day) || at < now;
                        Some(if gone { at + DAY_MS } else { at })
                    }
                    Trigger::On(_) => None,
                };
                out.push(OrderInfo {
                    project: name.clone(),
                    name: order.name.clone(),
                    trigger: order.trigger_text(),
                    next_due: next.map(rfc3339),
                    last_result: row.last_result,
                    failures: row.failures,
                });
            }
        }
        let cut = out.len() > STATUS_MAX;
        out.truncate(STATUS_MAX);
        Ok((out, cut))
    }

    pub(super) fn orders_cmd(&mut self, now: u64, a: OrdersArgs) -> Reply<Value> {
        self.load_orders(now)?;
        let (orders, cut) = self.order_infos(now, a.project.as_deref())?;
        to_value(&OrdersResult {
            orders,
            truncated: cut.then_some(true),
        })
    }
}

#[cfg(test)]
#[path = "orders_tests.rs"]
mod tests;
