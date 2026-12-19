//! Orders (protocol 4.14): the commands of a project the service runs on a timer or after
//! events, with no lead. A run is an ordinary `submit`; the service knows nothing of what the
//! command does.
//!
//! `orders` comes from `.claude/ghorc.json` of the main checkout of a project the service has
//! seen (the `cwd` of a session or a `submit`); a linked worktree or a branch never chooses it.
//! One folder is one project, and nothing runs before `orders_approve` recorded the command in
//! the list of allowed ones (`allow`): what runs is the entry of that list.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use serde_json::Value;

use super::allow::{self, REVIEW, order_kind};
use super::check::{Reply, invalid, rfc3339, to_value};
use super::core::{Core, Executor};
use super::flow::{self, Formula};
use super::limit::utc_offset_ms;
use super::store::*;
use super::watch;
use crate::hook::{config, paths};
use crate::proto::*;
use crate::run::NOT_LISTED;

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
/// The least `every_s` and `cooldown_s`.
const EVERY_MIN_S: u64 = 60;
/// `on` orders are looked at once in this time, and read at most `ON_EVENTS` events then.
const ON_STEP_MS: u64 = 1_000;
const ON_EVENTS: usize = 1_000;
/// Finished runs of one order that are kept, records and logs: the newest, none older than this.
const KEEP_RUNS: usize = 50;
const KEEP_RUNS_MS: u64 = 7 * DAY_MS;
const PRUNE_STEP_MS: u64 = 60_000;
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

struct Loaded {
    root: PathBuf,
    /// Modification time and length of the file; `None`: no file.
    stamp: Option<(SystemTime, u64)>,
    orders: Vec<Order>,
    /// `reactions.review_cmd` of the file.
    review: Option<Vec<String>>,
    /// A file was there and was read.
    read: bool,
    /// `flow` of the file (protocol 4.16): `Ok(None)` when it has none.
    pub(super) flow: std::result::Result<Option<Formula>, String>,
    /// `watch` of the file (protocol 4.17): as `flow`.
    watch: std::result::Result<Option<WatchConfig>, String>,
}

impl Default for Loaded {
    fn default() -> Self {
        Loaded {
            root: PathBuf::new(),
            stamp: None,
            orders: Vec::new(),
            review: None,
            read: false,
            flow: Ok(None),
            watch: Ok(None),
        }
    }
}

/// What `orders_approve` would record of a file read from `root`, as one hash: `orders` shows
/// it and `orders approve --expect` holds the approval to it.
fn list_hash(
    root: &str,
    orders: &[Order],
    review: Option<&[String]>,
    flow: Option<&Formula>,
    watch: Option<&WatchConfig>,
) -> Result<String> {
    let orders: Vec<Value> = (orders.iter())
        .map(|o| serde_json::json!([o.name, o.cmd, o.trigger_text(), o.cooldown_s, o.timeout_s]))
        .collect();
    let mut all = serde_json::json!({ "root": root, "orders": orders, "review_cmd": review });
    // A file without a flow has the hash it had before 2.3.
    if let Some(flow) = flow {
        all["flow"] = flow.canonical();
    }
    // And a file without a watch the hash it had before 2.3.1.
    if let Some(watch) = watch {
        all["watch"] = serde_json::to_value(watch).unwrap_or(Value::Null);
    }
    allow::sha256(all.to_string().as_bytes())
}

/// What an approval holds the flow of `root` to (`ProjectRow::flow_hash`).
pub(super) fn flow_hash(root: &str, flow: &Formula) -> Result<String> {
    let all = serde_json::json!({ "root": root, "flow": flow.canonical() });
    allow::sha256(all.to_string().as_bytes())
}

/// How `ProjectRow::differs` and the alarm name the flow.
pub(super) const FLOW_DIFFERS: &str = "flow";

/// How `ProjectRow::differs` and the alarm name `reactions.review_cmd`.
pub(super) const REVIEW_DIFFERS: &str = "review_cmd";

/// What the core remembers between rounds; a restart forgets it.
#[derive(Default)]
pub(super) struct OrdersState {
    loaded: BTreeMap<String, Loaded>,
    /// When this process first looked at an order, by row id: a time of day before it was missed.
    since: BTreeMap<String, u64>,
    stale: BTreeSet<String>,
    /// (refused name, holder of the folder) pairs already said.
    claimed: BTreeSet<(String, String)>,
    /// The last look at the `on` orders, and the last cleanup of runs.
    on_ms: u64,
    pruned_ms: u64,
    /// Replaces the `PATH` the programs of an approval are looked up in (tests).
    pub(super) path: Option<String>,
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
    let cooldown_s = number("cooldown_s", COOLDOWN_DEFAULT_S)?;
    if cooldown_s < EVERY_MIN_S {
        return Err("cooldown_s must be at least 60".into());
    }
    let timeout_s = number("timeout_s", TIMEOUT_DEFAULT_S)?;
    if !(1..=TIMEOUT_MAX_S).contains(&timeout_s) {
        return Err("timeout_s must be from 1 to 600".into());
    }
    Ok(Order {
        name: name.to_string(),
        cmd,
        trigger,
        cooldown_s,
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

/// `reactions.review_cmd` of the data of a `ghorc.json`, when it is a list of words.
pub(super) fn review_of(data: &Value) -> Option<Vec<String>> {
    let cmd = data.pointer("/reactions/review_cmd")?.clone();
    let cmd: Vec<String> = serde_json::from_value(cmd).ok()?;
    cmd.first().is_some_and(|p| !p.is_empty()).then_some(cmd)
}

/// The orders of `file`, a line for each that is left out, and its `review_cmd`.
/// `Err`: the file is unreadable.
type Parsed = (Vec<Order>, Vec<String>, Option<Vec<String>>);

/// `.claude/ghorc.json` is at most this long (1 MiB, far above any real file): a longer one is
/// not read at all, for the orders, the flow and `review_cmd` alike.
pub(super) const CONFIG_MAX_BYTES: u64 = 1024 * 1024;

/// The text of `.claude/ghorc.json`: its length is checked on the open handle before the read,
/// and the read stops past the cap whatever the length said.
pub(super) fn read_config(file: &Path) -> std::result::Result<String, String> {
    use std::io::Read;
    let f = std::fs::File::open(file).map_err(|e| e.to_string())?;
    let long = || format!("the file is longer than {CONFIG_MAX_BYTES} bytes");
    if f.metadata().map_err(|e| e.to_string())?.len() > CONFIG_MAX_BYTES {
        return Err(long());
    }
    let mut text = String::new();
    (f.take(CONFIG_MAX_BYTES + 1))
        .read_to_string(&mut text)
        .map_err(|e| e.to_string())?;
    if text.len() as u64 > CONFIG_MAX_BYTES {
        return Err(long());
    }
    Ok(text)
}

fn parse_file(file: &Path) -> std::result::Result<Parsed, String> {
    let text = read_config(file)?;
    let data: Value = serde_json::from_str(text.trim_start_matches('\u{feff}'))
        .map_err(|e| format!("not JSON: {e}"))?;
    let raw = (data.get("orders").cloned()).unwrap_or_else(|| Value::Array(Vec::new()));
    let list = raw.as_array().ok_or("orders must be a list")?;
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
    Ok((orders, lines, review_of(&data)))
}

pub(super) fn fresh(now: u64, seen_ms: u64) -> bool {
    now.saturating_sub(seen_ms) <= PROJECT_FRESH_MS
}

/// `main_root` as the file system names it: one folder has one spelling.
fn real_root(cwd: &str) -> Option<String> {
    let root = main_root(cwd)?.display().to_string();
    Some(paths::real(&root).ok().flatten().unwrap_or(root))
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

pub(super) fn row_id(project: &str, name: &str) -> String {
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

/// A listed program that was another file at its start (`run::NOT_LISTED`).
pub(super) fn not_listed(outcome: &Outcome) -> bool {
    matches!(outcome, Outcome::StartFailed { message, .. } if message == NOT_LISTED)
}

/// The project an event is of, when the event wakes an order `on` it: an event of a run of an
/// order, and the alarm about a failing order, wake none.
fn woken(body: &EventBody) -> Option<(&'static str, &str)> {
    let own = |run_id: &str| run_id.starts_with(KEY);
    match body {
        EventBody::AlertRaised { alert } => {
            let about_orders = matches!(
                alert.kind,
                AlertKind::OrderFailing | AlertKind::OrdersChanged
            );
            let skip = about_orders || alert.run_id.as_deref().is_some_and(own);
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
        let Some(root) = real_root(cwd) else {
            return Ok(());
        };
        if self.held(now, project, &root)? {
            return Ok(());
        }
        let row = match self.store.project(project)? {
            Some(p) if p.root == root => {
                if now < p.seen_ms.saturating_add(SEEN_STEP_MS) {
                    return Ok(());
                }
                ProjectRow { seen_ms: now, ..p }
            }
            // Another folder of the same name does not take over the orders of a live one.
            Some(p) if fresh(now, p.seen_ms) && Path::new(&p.root).is_dir() => return Ok(()),
            // The approval was given to the folder it had.
            Some(p) => ProjectRow {
                changed: p.changed || p.approved.is_some() || self.listed(project)?,
                root,
                seen_ms: now,
                ..p
            },
            None => ProjectRow {
                project: project.to_string(),
                root,
                seen_ms: now,
                approved: None,
                changed: false,
                differs: Vec::new(),
                flow_hash: None,
                flow_mode: None,
                flow_probes: BTreeMap::new(),
                watch: None,
            },
        };
        self.store.atomic(|s| s.put_project(&row))
    }

    /// One folder, one project: `true` when another one, seen within 7 days, has `root`.
    fn held(&mut self, now: u64, project: &str, root: &str) -> Result<bool> {
        let holder = (self.store.projects()?.into_iter())
            .find(|p| p.project != project && p.root == root && fresh(now, p.seen_ms));
        let Some(holder) = holder else {
            return Ok(false);
        };
        let pair = (project.to_string(), holder.project);
        if !self.orders.claimed.contains(&pair) {
            let line = format!(
                "orders of {project} are not read: {root} is the folder of {}",
                pair.1
            );
            self.lines.push(line);
            self.orders.claimed.insert(pair);
        }
        Ok(true)
    }

    /// A heartbeat names a project and no folder: a known one is seen again.
    pub(super) fn seen_project(&mut self, now: u64, project: &str) -> Result<()> {
        let Some(mut row) = self.store.project(project)? else {
            return Ok(());
        };
        if now < row.seen_ms.saturating_add(SEEN_STEP_MS) || self.held(now, project, &row.root)? {
            return Ok(());
        }
        row.seen_ms = now;
        self.store.atomic(|s| s.put_project(&row))
    }

    /// Reads the files that changed. Rows of orders that left their file are dropped.
    fn load_orders(&mut self, now: u64) -> Result<()> {
        for mut p in self.store.projects()? {
            // An approval by the hash of the array does not carry over to the list of commands.
            if p.approved.take().is_some() {
                p.changed = true;
                self.store.atomic(|s| s.put_project(&p))?;
                self.lines.push(format!(
                    "orders of {0}: the approval of the old form is dropped: ghorc orders approve {0}",
                    p.project
                ));
            }
            if !fresh(now, p.seen_ms) {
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
                Some(_) => parse_file(&file).map(Some),
                None => Ok(None),
            };
            let name = p.project.clone();
            let formula = match stamp {
                Some(_) => flow::parse_file(&file),
                None => Ok(None),
            };
            if let Err(why) = &formula {
                self.lines
                    .push(format!("{name}: the flow is not read: {why}"));
            }
            let watch = match stamp {
                Some(_) => watch::parse_file(&file),
                None => Ok(None),
            };
            if let Err(why) = &watch {
                self.lines
                    .push(format!("{name}: the watch is not read: {why}"));
            }
            let (orders, review, read) = match parsed {
                Ok(Some((orders, lines, review))) => {
                    let lines = lines.into_iter();
                    (self.lines).extend(lines.map(|l| format!("{name}: {l}")));
                    for row in self.store.order_rows()? {
                        let kept = orders.iter().any(|o| o.name == row.name);
                        if row.project == name && !kept {
                            let id = row_id(&row.project, &row.name);
                            self.store.atomic(|s| s.remove_order_row(&id))?;
                        }
                    }
                    // A mark stays until `orders_approve`: a file that says the listed line
                    // again, or a restart, does not take it away.
                    let mut differs = p.differs.clone();
                    let mut found =
                        self.differing(&name, &p.root, &orders, review.as_deref(), &formula)?;
                    // The watch goes on as approved; this only says the file asks for another.
                    let approved = p.watch.as_ref().map(|w| &w.config);
                    let asked = watch.as_ref().map(Option::as_ref);
                    let heard = approved.is_some() || self.listed(&name)?;
                    if heard && asked != Ok(approved) {
                        found.push(watch::DIFFERS.to_string());
                    }
                    for what in found {
                        if !differs.contains(&what) {
                            differs.push(what);
                        }
                    }
                    let changed = p.changed && !self.listed(&name)?;
                    if differs != p.differs || changed != p.changed {
                        let row = ProjectRow {
                            differs,
                            changed,
                            ..p
                        };
                        self.store.atomic(|s| s.put_project(&row))?;
                    }
                    (orders, review, true)
                }
                // A missing file says nothing: a checkout may lose it for a moment.
                Ok(None) => (Vec::new(), None, false),
                Err(why) => {
                    let line = format!("{name}: orders are not read: {why}");
                    self.lines.push(line);
                    (Vec::new(), None, false)
                }
            };
            let loaded = Loaded {
                root,
                stamp,
                orders,
                review,
                read,
                flow: if read { formula } else { Ok(None) },
                watch: if read { watch } else { Ok(None) },
            };
            self.orders.loaded.insert(name, loaded);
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
                // The program was swapped before the start: not a failure of the order.
                Some(run) if run.rec.outcome.as_ref().is_some_and(not_listed) => {
                    self.mark_differs(&row.project, &format!("order {}", row.name))?;
                    row.last_result = Some("start_failed".into());
                }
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

    /// Removes the finished runs of orders beyond the newest `KEEP_RUNS` of each and those older
    /// than `KEEP_RUNS_MS`, records, keys and logs. A run that is not judged yet stays.
    fn prune_order_runs(&mut self, now: u64) -> Result<()> {
        let last = self.orders.pruned_ms;
        if now >= last && now < last.saturating_add(PRUNE_STEP_MS) {
            return Ok(());
        }
        self.orders.pruned_ms = now;
        let held: BTreeSet<(String, String)> = (self.store.order_rows()?.into_iter())
            .filter_map(|r| Some((r.project, r.run_id?)))
            .collect();
        let states = [RunState::Finished];
        let query = RunQuery {
            states: Some(&states),
            newest_first: true,
            ..RunQuery::ALL
        };
        let mut counts = BTreeMap::<(String, String), usize>::new();
        for row in self.store.query_runs(&query)? {
            let (project, id) = (row.rec.project, row.rec.run_id);
            // `order:<project>:<name>:<slice>`: all but the slice names the order.
            let series = (id.strip_prefix(KEY))
                .filter(|_| row.rec.task.as_deref() == Some("order"))
                .and_then(|rest| rest.rsplit_once(':'));
            let Some((series, _)) = series else {
                continue;
            };
            let count = counts
                .entry((project.clone(), series.to_string()))
                .or_default();
            *count += 1;
            let old = (row.finished_ms).is_some_and(|t| now.saturating_sub(t) > KEEP_RUNS_MS);
            if (*count <= KEEP_RUNS && !old) || held.contains(&(project.clone(), id.clone())) {
                continue;
            }
            self.store.atomic(|s| {
                s.delete_run(&project, &id)?;
                s.delete_key(&project, &id)
            })?;
            self.exec.drop_logs(&project, &id);
        }
        Ok(())
    }

    /// Whether anything of `project` is on the list.
    fn listed(&self, project: &str) -> Result<bool> {
        Ok((self.store.allowed_rows()?.iter()).any(|r| r.project == project))
    }

    fn entry(&self, project: &str, kind: &str) -> Result<Option<AllowedRow>> {
        self.store.allowed_row(&format!("{project}\n{kind}"))
    }

    /// The entry of `order` in `root`, when it says what the file says.
    fn allowed_order(
        &self,
        project: &str,
        root: &str,
        order: &Order,
    ) -> Result<Option<AllowedRow>> {
        let row = self.entry(project, &order_kind(&order.name))?;
        Ok(row.filter(|r| {
            r.root == root
                && r.argv == order.cmd
                && r.trigger.as_deref() == Some(order.trigger_text().as_str())
                && (r.cooldown_s, r.timeout_s) == (order.cooldown_s, order.timeout_s)
        }))
    }

    /// What of the file differs from the list, as the alarm names it. A project that was never
    /// approved says nothing of its orders; a `review_cmd` that is not listed is always said.
    fn differing(
        &self,
        project: &str,
        root: &str,
        orders: &[Order],
        review: Option<&[String]>,
        formula: &std::result::Result<Option<Formula>, String>,
    ) -> Result<Vec<String>> {
        let listed = self.listed(project)?;
        let mut out = Vec::new();
        for order in orders {
            let same = self.allowed_order(project, root, order)?;
            if listed && !same.is_some_and(|r| allow::unchanged(&r)) {
                out.push(format!("order {}", order.name));
            }
        }
        if let Some(cmd) = review
            && self.allowed_review(project, root, cmd)?.is_none()
        {
            out.push(REVIEW_DIFFERS.to_string());
        }
        if self.flow_differs(project, root, formula)? {
            out.push(FLOW_DIFFERS.to_string());
        }
        Ok(out)
    }

    /// Whether the flow of the file is not the one approved, or one of its commands is not
    /// the program listed. A project with no flow approved and none in the file says nothing.
    fn flow_differs(
        &self,
        project: &str,
        root: &str,
        formula: &std::result::Result<Option<Formula>, String>,
    ) -> Result<bool> {
        let approved = (self.store.project(project)?).and_then(|p| p.flow_hash);
        Ok(match (formula, approved) {
            (Ok(None), None) => false,
            (Ok(Some(_)) | Err(_), None) => self.listed(project)?,
            (Ok(None) | Err(_), Some(_)) => true,
            (Ok(Some(f)), Some(hash)) => {
                hash != flow_hash(root, f)? || self.flow_entries(project, root, f)?.is_none()
            }
        })
    }

    /// The entries of the commands and probes of `f` as listed, when each says what the file
    /// says and its program is unchanged: by kind.
    pub(super) fn flow_entries(
        &self,
        project: &str,
        root: &str,
        f: &Formula,
    ) -> Result<Option<BTreeMap<String, AllowedRow>>> {
        let mut out = BTreeMap::new();
        let wanted = (f.commands.iter())
            .filter(|c| !c.paid)
            .map(|c| (flow::command_kind(&c.name), &c.cmd, c.timeout_s))
            .chain((f.probes.iter()).map(|p| (flow::probe_kind(&p.name), &p.cmd, p.timeout_s)));
        for (kind, cmd, timeout_s) in wanted {
            let row = self.entry(project, &kind)?.filter(|r| {
                r.root == root && r.argv == *cmd && r.timeout_s == timeout_s && allow::unchanged(r)
            });
            match row {
                Some(row) => out.insert(kind, row),
                None => return Ok(None),
            };
        }
        Ok(Some(out))
    }

    /// The formula of `project` as read, its root, and whether it may act: approved as it is
    /// and nothing of it found changed.
    pub(super) fn flow_of(&self, project: &str) -> Option<(PathBuf, &Formula)> {
        let loaded = self.orders.loaded.get(project)?;
        let f = loaded.flow.as_ref().ok()?.as_ref()?;
        Some((loaded.root.clone(), f))
    }

    /// The projects whose file has a flow, or failed to give one.
    pub(super) fn flow_projects(&self) -> Vec<(String, std::result::Result<bool, String>)> {
        (self.orders.loaded.iter())
            .filter_map(|(p, l)| match &l.flow {
                Ok(Some(_)) => Some((p.clone(), Ok(true))),
                Ok(None) => None,
                Err(e) => Some((p.clone(), Err(e.clone()))),
            })
            .collect()
    }

    /// Loads the files that changed (the round of the orders does it too).
    pub(super) fn load_flows(&mut self, now: u64) -> Result<()> {
        self.load_orders(now)
    }

    /// The entry of `review_cmd` of `project`, when `cmd` of `root` is what it lists, its
    /// program has not changed and nothing was found wrong with it: once it was, only
    /// `orders_approve` lets it start again.
    pub(super) fn allowed_review(
        &self,
        project: &str,
        root: &str,
        cmd: &[String],
    ) -> Result<Option<AllowedRow>> {
        let what = REVIEW_DIFFERS;
        if (self.store.project(project)?).is_some_and(|p| p.differs.iter().any(|d| d == what)) {
            return Ok(None);
        }
        let row = self.entry(project, REVIEW)?;
        Ok(row.filter(|r| r.root == root && r.argv == cmd && allow::unchanged(r)))
    }

    /// `what` is not on the list: nothing of it starts until `orders_approve`, and the alarm
    /// `orders_changed` says so.
    pub(super) fn mark_differs(&mut self, project: &str, what: &str) -> Result<()> {
        let Some(mut row) = self.store.project(project)? else {
            return Ok(());
        };
        if row.differs.iter().any(|d| d == what) {
            return Ok(());
        }
        row.differs.push(what.to_string());
        self.lines.push(format!(
            "{project}: {what} differs from the approved list: ghorc orders approve {project}"
        ));
        self.store.atomic(|s| s.put_project(&row))
    }

    /// Whether `order` is on the list as it was read, and nothing was found wrong with it.
    fn approved(&self, project: &str, root: &Path, order: &Order) -> Result<bool> {
        let root = root.display().to_string();
        let what = format!("order {}", order.name);
        let differs = (self.store.project(project)?).is_some_and(|p| p.differs.contains(&what));
        Ok(!differs && self.allowed_order(project, &root, order)?.is_some())
    }

    /// One round of the clock: outcomes first, then every approved order that is due starts.
    pub fn run_orders(&mut self, now: u64) -> Result<()> {
        self.load_orders(now)?;
        self.judge_orders()?;
        self.prune_order_runs(now)?;
        if self.opts.orders == 0 || self.draining {
            return Ok(());
        }
        // A second has passed, or the clock went back.
        let on_ms = self.orders.on_ms;
        let on_pass = now < on_ms || now >= on_ms.saturating_add(ON_STEP_MS);
        if on_pass {
            self.orders.on_ms = now;
        }
        let mut due: Vec<(String, PathBuf, Order)> = Vec::new();
        for (p, l) in &self.orders.loaded {
            let looked =
                (l.orders.iter()).filter(|o| on_pass || !matches!(o.trigger, Trigger::On(_)));
            for o in looked {
                if self.approved(p, &l.root, o)? {
                    due.push((p.clone(), l.root.clone(), o.clone()));
                }
            }
        }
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
        // The clock may be set back: what now lies ahead counts from now.
        let since = self.orders.since.entry(id).or_insert(now);
        *since = (*since).min(now);
        let since = *since;
        if row.last_ms.is_some_and(|at| at > now) {
            row.last_ms = Some(now);
        }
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
                if now < at || row.day.is_some_and(|d| d >= day) {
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
                let events = self.store.events_after(row.cursor, ON_EVENTS)?;
                let first = (events.iter())
                    .find(|e| {
                        woken(&e.body).is_some_and(|(kind, p)| {
                            p == project && kinds.iter().any(|k| k == kind)
                        })
                    })
                    .map(|e| e.seq);
                let cooled = (row.last_ms).is_none_or(|at| {
                    now >= at.saturating_add(order.cooldown_s.saturating_mul(1000))
                });
                match first {
                    None => {
                        row.cursor = events.last().map_or(latest, |e| e.seq);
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

    /// The entry of the list that `order` may start as: the file is read again, and the program
    /// is looked at. `None`: it may not, and a difference is written down.
    fn checked(&mut self, project: &str, root: &Path, name: &str) -> Result<Option<AllowedRow>> {
        let file = root.join(".claude").join("ghorc.json");
        // A file that is not there for a moment says nothing.
        let Ok((orders, ..)) = parse_file(&file) else {
            return Ok(None);
        };
        let Some(order) = orders.iter().find(|o| o.name == name) else {
            return Ok(None);
        };
        let root = root.display().to_string();
        let row = self.allowed_order(project, &root, order)?;
        match row.filter(allow::unchanged) {
            Some(row) => Ok(Some(row)),
            None => {
                self.mark_differs(project, &format!("order {name}"))?;
                Ok(None)
            }
        }
    }

    /// The row is written before the run is asked for: a restart in between repeats nothing.
    /// What runs is the entry of the list, not the line of the file.
    fn start_order(
        &mut self,
        now: u64,
        root: &Path,
        order: &Order,
        mut row: OrderRow,
        slice: &str,
    ) -> Result<std::result::Result<String, ErrorBody>> {
        let Some(allowed) = self.checked(&row.project, root, &order.name)? else {
            let why = format!(
                "order {} is not approved: ghorc orders approve {}",
                order.name, row.project
            );
            return Ok(Err(invalid(why, "name")));
        };
        let mut cmd = allowed.argv;
        if let Some(program) = cmd.first_mut() {
            *program = allowed.program;
        }
        let id = run_id(&row.project, &order.name, slice);
        row.last_ms = Some(now);
        row.run_id = Some(id.clone());
        row.last_run = Some(id.clone());
        self.store.atomic(|s| s.put_order_row(&row))?;
        let req = RunRequest {
            project: row.project.clone(),
            run_id: id.clone(),
            task: Some("order".into()),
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
        let refused = match self.submit_pinned(now, req, &raw, Some(allowed.sha256)) {
            Ok(_) => return Ok(Ok(id)),
            Err(e) => e,
        };
        (row.run_id, row.last_run) = (None, None);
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
        if self.opts.orders == 0 {
            return Err(invalid("orders are off: config set orders 1", "name"));
        }
        if !self.approved(&a.project, &loaded.root, order)? {
            let why = format!(
                "the orders of {0} are not approved: ghorc orders approve {0}",
                a.project
            );
            return Err(invalid(why, "project"));
        }
        let (order, root) = (order.clone(), loaded.root.clone());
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

    /// Records every command of the file as it is read now (`orders` and `review_cmd`) with the
    /// full path and the hash of its program: the runs start from here on. One command that
    /// cannot be resolved refuses the whole approval.
    pub(super) fn orders_approve(&mut self, now: u64, a: OrdersApproveArgs) -> Reply<Value> {
        // Read again, not as the last round saw it.
        self.orders.loaded.remove(&a.project);
        self.load_orders(now)?;
        let none = || {
            let why = format!(
                "no orders of {} to approve: the service has read no .claude/ghorc.json of it",
                a.project
            );
            ErrorBody::new(ErrorCode::NotFound, why)
        };
        let loaded = (self.orders.loaded.get(&a.project))
            .filter(|l| l.read)
            .ok_or_else(none)?;
        let root = loaded.root.display().to_string();
        let formula = match &loaded.flow {
            Ok(f) => f.clone(),
            Err(why) => {
                let why = format!(
                    "the flow of {0} is refused: {why}; nothing was approved: ghorc flow check {0}",
                    a.project
                );
                return Err(invalid(why, "project"));
            }
        };
        let watch = match &loaded.watch {
            Ok(w) => w.clone(),
            Err(why) => {
                let why = format!(
                    "the watch of {} is refused: {why}; nothing was approved",
                    a.project
                );
                return Err(invalid(why, "project"));
            }
        };
        if let Some(expect) = &a.expect {
            let now_is = list_hash(
                &root,
                &loaded.orders,
                loaded.review.as_deref(),
                formula.as_ref(),
                watch.as_ref(),
            )?;
            if !expect.eq_ignore_ascii_case(&now_is) {
                let why = format!(
                    "the orders of {0} are not those of --expect (their list_hash is {now_is}): \
                     read the file, then ghorc orders --project {0}",
                    a.project
                );
                return Err(ErrorBody::new(ErrorCode::Conflict, why));
            }
        }
        let entry = |kind: String, argv: &[String]| AllowedRow {
            project: a.project.clone(),
            kind,
            root: root.clone(),
            argv: argv.to_vec(),
            ..AllowedRow::default()
        };
        let mut rows: Vec<AllowedRow> = (loaded.orders.iter())
            .map(|o| AllowedRow {
                trigger: Some(o.trigger_text()),
                cooldown_s: o.cooldown_s,
                timeout_s: o.timeout_s,
                ..entry(order_kind(&o.name), &o.cmd)
            })
            .collect();
        rows.extend(loaded.review.as_deref().map(|c| entry(REVIEW.into(), c)));
        // The commands of the flow and its probes, as templates: a placeholder is checked when
        // the line is made. A paid command is never started, so it is not listed.
        if let Some(f) = &formula {
            for c in f.commands.iter().filter(|c| !c.paid) {
                rows.push(AllowedRow {
                    timeout_s: c.timeout_s,
                    ..entry(flow::command_kind(&c.name), &c.cmd)
                });
            }
            for p in &f.probes {
                rows.push(AllowedRow {
                    trigger: Some(format!("every {}s", p.every_s)),
                    timeout_s: p.timeout_s,
                    ..entry(flow::probe_kind(&p.name), &p.cmd)
                });
            }
        }
        let ids: Vec<String> = (loaded.orders.iter())
            .map(|o| row_id(&a.project, &o.name))
            .collect();
        for row in &mut rows {
            allow::resolve(&row.argv[0], self.orders.path.as_deref())
                .and_then(|program| allow::pin(row, &program))
                .map_err(|why| invalid(format!("{}: {why}", row.kind), "project"))?;
        }
        let mut project = self.store.project(&a.project)?.ok_or_else(none)?;
        (project.approved, project.changed) = (None, false);
        project.differs.clear();
        project.flow_hash = formula.as_ref().map(|f| flow_hash(&root, f)).transpose()?;
        project.watch = watch.clone().map(|config| watch::Approved {
            config,
            gates: formula.as_ref().map(watch::gates).unwrap_or_default(),
        });
        let old: Vec<String> = (self.store.allowed_rows()?.into_iter())
            .filter(|r| r.project == a.project)
            .map(|r| format!("{}\n{}", r.project, r.kind))
            .collect();
        self.store.atomic(|s| {
            for id in &old {
                s.remove_allowed_row(id)?;
            }
            for row in &rows {
                s.put_allowed_row(row)?;
            }
            s.put_project(&project)
        })?;
        // An `at` whose time passed while the orders waited is missed, not run now.
        for id in ids {
            self.orders.since.remove(&id);
        }
        let (orders, cut) = self.order_infos(now, Some(&a.project))?;
        let allowed = (rows.into_iter())
            .map(|row| AllowedInfo {
                warnings: allow::warnings(&row),
                kind: row.kind,
                argv: row.argv,
                program: row.program,
                sha256: row.sha256,
            })
            .collect();
        to_value(&OrdersResult {
            orders,
            truncated: cut.then_some(true),
            allowed: Some(allowed),
            list_hash: None,
            watch,
        })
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
                let approved = self.approved(name, &loaded.root, order)?;
                let row = self.order_row_of(name, &order.name)?;
                let next = match order.trigger {
                    Trigger::Every(every) => Some(row.last_ms.map_or(now, |at| {
                        at.saturating_add(every.saturating_mul(1000)).max(now)
                    })),
                    Trigger::At(minute) => {
                        let (day, at) = at_today(now, minute);
                        let next = match row.day {
                            Some(done) if done >= day => done + 1,
                            _ if at < now => day + 1,
                            _ => day,
                        };
                        Some(at + (next - day) * DAY_MS)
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
                    approved,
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
        // Of the file as it is now, not as the last round saw it.
        let loaded = a.project.as_ref().and_then(|p| self.orders.loaded.get(p));
        let file = loaded.map(|l| (&l.root, l.root.join(".claude").join("ghorc.json")));
        let read = |f: &Path| {
            let flow = flow::parse_file(f).ok()?;
            Some((parse_file(f).ok()?, flow, watch::parse_file(f).ok()?))
        };
        let hash = match file.and_then(|(root, f)| Some((root, read(&f)?))) {
            Some((root, ((orders, _, review), formula, watch))) => {
                let root = root.display().to_string();
                Some(list_hash(
                    &root,
                    &orders,
                    review.as_deref(),
                    formula.as_ref(),
                    watch.as_ref(),
                )?)
            }
            None => None,
        };
        to_value(&OrdersResult {
            orders,
            truncated: cut.then_some(true),
            allowed: None,
            list_hash: hash,
            watch: None,
        })
    }
}

#[cfg(test)]
#[path = "orders_tests.rs"]
mod tests;
