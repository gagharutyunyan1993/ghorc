//! Storage of the daemon: the data of the stand-in (`mock.rs`) behind one trait.
//!
//! `Store` has two kinds of methods. The primitives (`run`, `put_run`, `write_event`, `doc_*`,
//! `bump`, ...) are what an implementation provides: `MemoryStore` for the stand-in and the
//! tests, `SqliteStore` (WAL) for the daemon. The domain methods (`submit_run`, `begin_start`,
//! `mark_running`, `finish_run`, `start_daemon`, `prune`, ...) are written here once, over the
//! primitives, each inside `atomic`: a state change and its event are one transaction, so the
//! rules of `docs/v2/protocol.md` hold for both implementations alike.
//!
//! Order of writing (section 5.4 of the protocol): `begin_start` writes `starting` before the
//! process exists; `mark_running` and `finish_run` write the state and the event together;
//! the first outcome written wins, and a later one is refused. Time is an argument (Unix
//! milliseconds), as in the stand-in.
//!
//! `epoch` is the identity of the database and survives a restart (protocol, section 6): it
//! changes only when the database is created anew. What grows with every daemon start is the
//! start number (`start_daemon`).

use super::report;
use std::collections::BTreeMap;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use super::check::rfc3339;
use super::holds::Holds;
use super::limit::LimitRow;
use crate::proto::*;

/// A full record stays this long after `finished_at`; so does the mark of a closed key.
pub const KEEP_MS: u64 = 30 * 24 * 3600 * 1000;
/// Daemon starts are remembered this long, and `restarts_24h` counts the crashes of this long.
pub const START_KEEP_MS: u64 = 24 * 3600 * 1000;
/// A queued run waits at most this long, whatever `start_within_s` says (plan, section 6.1):
/// the store never keeps a deadline further off than seven days.
pub const START_WITHIN_CAP_S: u64 = 7 * 24 * 3600;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoreError(pub String);

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "store: {}", self.0)
    }
}

impl std::error::Error for StoreError {}

impl From<rusqlite::Error> for StoreError {
    fn from(e: rusqlite::Error) -> Self {
        StoreError(e.to_string())
    }
}

impl From<serde_json::Error> for StoreError {
    fn from(e: serde_json::Error) -> Self {
        StoreError(e.to_string())
    }
}

#[cfg(test)]
thread_local! {
    /// Test hook: `push_event` fails on this thread, to prove `emit` leaves no gap in `seq`.
    pub(crate) static FAIL_PUSH_EVENT: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

pub type Result<T> = std::result::Result<T, StoreError>;

/// Unix milliseconds of a time written by `rfc3339` (`2026-12-11T09:30:00.120Z`).
pub fn parse_rfc3339(text: &str) -> Option<u64> {
    let b = text.as_bytes();
    let fixed = b.len() == 24
        && [
            (4, b'-'),
            (7, b'-'),
            (10, b'T'),
            (13, b':'),
            (16, b':'),
            (19, b'.'),
            (23, b'Z'),
        ]
        .iter()
        .all(|&(i, c)| b[i] == c);
    if !fixed {
        return None;
    }
    let num = |from: usize, to: usize| -> Option<i64> {
        let part = &text[from..to];
        if !part.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        part.parse().ok()
    };
    let (year, month, day) = (num(0, 4)?, num(5, 7)?, num(8, 10)?);
    let (hour, min, sec, milli) = (num(11, 13)?, num(14, 16)?, num(17, 19)?, num(20, 23)?);
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || min > 59 || sec > 59 {
        return None;
    }
    // Days since 1970-01-01 from a civil date (proleptic Gregorian), the inverse of `rfc3339`.
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let mp = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let secs = days * 86_400 + hour * 3600 + min * 60 + sec;
    u64::try_from(secs * 1000 + milli).ok()
}

/// 2.0.1 reads this database after a rollback and knows no `machine_pressure`. It is written as
/// an older value in the other JSON form of a unit variant, `{"name":null}`: that reads as the
/// older value there and as `machine_pressure` here.
const OLDER: [(&str, &str); 2] = [
    ("wait_reason", r#"{"memory":null}"#),
    ("kind", r#"{"queue_stuck":null}"#),
];

pub(crate) fn to_json<T: Serialize>(v: &T) -> Result<String> {
    let mut text = serde_json::to_string(v)?;
    for (key, older) in OLDER {
        let new = format!(r#""{key}":"machine_pressure""#);
        text = text.replace(&new, &format!(r#""{key}":{older}"#));
    }
    Ok(text)
}

pub(crate) fn from_json<T: DeserializeOwned>(text: &str) -> Result<T> {
    let mut text = text.to_string();
    for (_, older) in OLDER {
        text = text.replace(older, r#""machine_pressure""#);
    }
    Ok(serde_json::from_str(&text)?)
}

// ---------------------------------------------------------------- rows

/// What the scheduler reads of a queued run: no environment, no input, no record to decode.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QueuedRun {
    pub project: String,
    pub run_id: String,
    pub order: u64,
    pub priority: i32,
    /// When it was submitted (Unix ms): a long wait raises its rank.
    pub submitted_ms: u64,
    pub slot: SlotClass,
    pub wait_reason: Option<WaitReason>,
    /// `limits.memory_mib` in force.
    pub memory_mib: u64,
    pub expire_at_ms: Option<u64>,
    pub start_within_s: Option<u64>,
    /// It uses the subscription (`uses: claude`).
    pub claude: bool,
}

impl QueuedRun {
    pub fn of(row: &RunRow) -> QueuedRun {
        QueuedRun {
            project: row.rec.project.clone(),
            run_id: row.rec.run_id.clone(),
            order: row.order,
            priority: row.rec.priority,
            submitted_ms: parse_rfc3339(&row.rec.submitted_at).unwrap_or(u64::MAX),
            slot: row.rec.slot,
            wait_reason: row.rec.wait_reason,
            memory_mib: row.rec.limits.memory_mib,
            expire_at_ms: row.expire_at_ms,
            start_within_s: row.rec.start_within_s,
            claude: row.rec.uses.iter().any(|u| u == USES_CLAUDE),
        }
    }
}

/// A run as stored: the record of the protocol plus what the daemon needs to start it later.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RunRow {
    pub rec: RunRecord,
    /// Arrival order shared with leases; breaks priority ties.
    pub order: u64,
    /// While queued: the moment the run expires (`start_within_s`).
    pub expire_at_ms: Option<u64>,
    pub finished_ms: Option<u64>,
    /// Reason given to the first `cancel` that reached a started run.
    pub cancel_reason: Option<String>,
    /// The outcome of a started run that is not `finished` yet (its tree is not gone). No
    /// client sees it; the restart pass takes it over. Absent in a row of an older daemon.
    pub decided: Option<Outcome>,
    /// Kept until the run finishes: a queued run may start after a daemon restart.
    pub env: Option<EnvSpec>,
    pub stdin: Option<StdinRef>,
    /// A run of a listed command: the SHA-256 its program file must still have at the start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pin: Option<String>,
    /// `submit.args.report`: its outcome becomes a report for the lead (protocol 4.10).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub report: bool,
    /// A run of a command of a flow (protocol 4.16): the file of its result, in the home of the
    /// service, given to the process as `GHORC_RESULT`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_file: Option<String>,
    /// A worker of a pool of a flow: the file of the claim it was handed at its start, given to
    /// the process as `GHORC_CLAIM` (protocol 4.16).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claim_file: Option<String>,
}

/// What is remembered about a key forever (section 5.3): its fingerprint, and whether it was
/// closed by `cancel` or its full record was pruned.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyRow {
    pub fingerprint: Option<String>,
    pub closed_at_ms: Option<u64>,
    pub pruned: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyState {
    /// A run is stored under the key.
    Run,
    /// Closed by `cancel` before any `submit`.
    Closed,
    /// The full record (or the closed mark) is gone; the key stays taken.
    Pruned,
}

impl KeyRow {
    pub fn state(&self) -> KeyState {
        if self.pruned {
            KeyState::Pruned
        } else if self.closed_at_ms.is_some() {
            KeyState::Closed
        } else {
            KeyState::Run
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LeaseRow {
    pub lease: Lease,
    pub order: u64,
}

/// Heartbeat record of one project (`stopping` = the engine reported a planned stop).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EngineRow {
    pub project: String,
    pub engine: Option<String>,
    pub interval_s: u64,
    pub last_ms: u64,
    pub ready: u32,
    pub running: u32,
    pub stopping: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionRow {
    pub info: SessionInfo,
    pub last_ms: u64,
    /// Nudges of the current stop (`nudge`).
    #[serde(default)]
    pub nudges: u32,
    /// When the last turn started: the last `UserPromptSubmit`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_ms: Option<u64>,
    /// The usage limit that stopped it (`limit`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<LimitRow>,
    /// Lines in a row typed after a limit whose reset the screen did not name (`limit`); the end
    /// of a turn starts it over.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub limit_runs: u32,
    /// When the session stopped (`Stop`); gone when it works again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stopped_ms: Option<u64>,
    /// The last `report` of the session, or the `silent` the service wrote for it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reported_ms: Option<u64>,
    /// The last report of the session, when it said `done`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub done_ms: Option<u64>,
    /// The hc terminal: an hc session has no pane, and without a name this is its title.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal: Option<String>,
    /// The watch pass has taken it for lost, and said so in an event.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub lost: bool,
    /// The ladder of a silent worker (`ladder`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ladder: Option<LadderRow>,
    /// A new worker session that has had no prompt, no work and no report yet: since when its
    /// 5 minutes run (`starts`). Gone once it takes work, or once it is counted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idle_since_ms: Option<u64>,
}

/// The ladder of one turn that ended with no report (section 4.15).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct LadderRow {
    /// The `Stop` it started from.
    pub since_ms: u64,
    /// Steps taken.
    pub step: u32,
    /// The lines typed among them.
    pub lines: u32,
    /// When the last step was taken.
    pub last_ms: Option<u64>,
    /// When a line was last tried: a prompt soon after it is its echo.
    pub tried_ms: Option<u64>,
    /// When the next one is due.
    pub due_ms: u64,
    pub escalated: bool,
    pub exhausted: bool,
    /// The turn it belongs to.
    pub prompt_ms: Option<u64>,
    /// The worker has reported in the turn: no step.
    pub closed: bool,
    /// The steps stand: herdr fails, a limit or a quarantine.
    pub frozen: bool,
    /// The last step typed nothing (mode 1).
    pub would: bool,
}

/// One report of a worker (section 4.10). `id` grows with arrival.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReportRow {
    pub id: String,
    pub info: ReportInfo,
    pub at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub taken_ms: Option<u64>,
}

/// What the service remembers about waking the lead of a project.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct WakeRow {
    pub project: String,
    /// Reports were taken and no outcome is written yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_ms: Option<u64>,
    /// Session of a lead -> the newest report its line was typed for: not said again.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub told: BTreeMap<String, String>,
    /// Items of the digest that waits, and when the oldest was written.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub digest: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub digest_ms: Option<u64>,
}

/// The line a failed CI fact owes the session of its branch (section 4.11).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CiLine {
    /// Not typed yet.
    Waiting,
    /// Written before it is typed: a restarted service does not type it again.
    Told,
    /// No session took it: the lead has a `blocked` report instead.
    Reported,
    /// The head of the branch has moved on.
    Dropped,
}

/// One fact of a project, by its signature.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FactRow {
    pub info: FactInfo,
    pub at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<CiLine>,
    /// Who brought it when it was not `fact`: `probe:<name>` of a flow (protocol 4.16).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

/// A project the service has seen: the main checkout its orders come from (protocol 4.14).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProjectRow {
    pub project: String,
    pub root: String,
    pub seen_ms: u64,
    /// The hash of (project, root, `orders`) of an approval before the list of commands
    /// (`AllowedRow`): read only to be dropped.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approved: Option<String>,
    /// An approval was lost: the old form of it, or the root has moved.
    #[serde(default)]
    pub changed: bool,
    /// What of the file of the project is not on the list: `order NAME`, `review_cmd`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub differs: Vec<String>,
    /// The hash of the flow `orders_approve` recorded (protocol 4.16); `None`: none approved.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flow_hash: Option<String>,
    /// `shadow` or `act`; absent: `shadow`. Kept here, never in the file of the project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flow_mode: Option<String>,
    /// The probes of the flow: when each was started last, and its step that has not ended.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub flow_probes: BTreeMap<String, ProbeRow>,
    /// The `watch` `orders_approve` recorded (protocol 4.18); `None`: nothing is watched.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watch: Option<super::watch::Approved>,
}

/// One probe of a flow, as the service remembers it.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ProbeRow {
    pub last_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step: Option<String>,
    /// Probe runs in a row that failed or brought a result that was refused.
    #[serde(default)]
    pub failures: u32,
}

/// One command of a project that the service may run (protocol 4.14), as `orders_approve`
/// recorded it.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct AllowedRow {
    pub project: String,
    /// `order:<name>` or `review`.
    pub kind: String,
    pub root: String,
    /// `cmd` as the file wrote it.
    pub argv: Vec<String>,
    /// The full path of `argv[0]` at the moment of the approval; it is what is started.
    pub program: String,
    pub sha256: String,
    /// Orders only: the trigger as `orders` shows it, and the times of the order.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger: Option<String>,
    #[serde(default)]
    pub cooldown_s: u64,
    #[serde(default)]
    pub timeout_s: u64,
}

/// What the service remembers of one order.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct OrderRow {
    pub project: String,
    pub name: String,
    /// When it was last started (or its slice passed): `every_s` and `cooldown_s` count from it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_ms: Option<u64>,
    /// The local day on which `at` was started or missed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub day: Option<u64>,
    /// `seq` of the last event answered.
    pub cursor: u64,
    /// The run that has not been judged yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    /// The last run made, judged or not; the alarm about failures names it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run: Option<String>,
    /// Failed runs in a row.
    pub failures: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_result: Option<String>,
}

/// The head of one branch, as the facts told it, and the review of that head.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HeadRow {
    pub project: String,
    pub branch: String,
    pub sha: String,
    pub draft: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_title: Option<String>,
    /// The latest `ci` state of the head, whoever told it: the flow reads this one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ci: Option<String>,
    /// A probe's fact (with `source`) moved the head here, and no fact of the owner has told of
    /// it since: such a head starts no `review_cmd`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub moved_by_probe: bool,
    /// `ci` was written by a probe's fact; `owner_ci` then keeps what the owner's facts told.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub ci_by_probe: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_ci: Option<String>,
    pub review: ReviewState,
    /// Failed runs of `review_cmd`.
    pub attempts: u32,
    /// The run of `review_cmd` that has not been judged yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    /// After a run with exit code 0: the moment by which the `review` fact has to be here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_by_ms: Option<u64>,
    /// After a failed run the next one waits until this moment.
    #[serde(default)]
    pub retry_ms: u64,
    /// When the last fact of the branch arrived.
    pub at_ms: u64,
}

impl HeadRow {
    pub fn id(project: &str, branch: &str) -> String {
        format!("{project}\n{branch}")
    }

    /// The `ci` state the gate of `review_cmd` reads: only what a fact without `source` told.
    pub fn owner_ci(&self) -> Option<&str> {
        match self.ci_by_probe {
            true => self.owner_ci.as_deref(),
            false => self.ci.as_deref(),
        }
    }

    /// Writes the `ci` state a fact tells; a probe's fact keeps the owner's state aside.
    pub fn set_ci(&mut self, state: &str, by_probe: bool) {
        if by_probe && !self.ci_by_probe {
            self.owner_ci = self.ci.take();
        } else if !by_probe {
            self.owner_ci = None;
        }
        self.ci_by_probe = by_probe;
        self.ci = Some(state.to_string());
    }
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

/// Which runs `query_runs` returns: arrival order, or newest first.
#[derive(Clone, Copy)]
pub struct RunQuery<'a> {
    pub project: Option<&'a str>,
    /// `None`: any state; `Some(&[])`: none.
    pub states: Option<&'a [RunState]>,
    pub newest_first: bool,
    pub limit: usize,
}

impl RunQuery<'static> {
    pub const ALL: RunQuery<'static> = RunQuery {
        project: None,
        states: None,
        newest_first: false,
        limit: usize::MAX,
    };
}

/// Small keyed documents: one table each.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Doc {
    Leases,
    Engines,
    Sessions,
    Alerts,
    /// Start number -> moment of a start that followed a crash.
    Crashes,
    Reports,
    Wakes,
    Facts,
    Heads,
    Holds,
    Projects,
    Orders,
    Allowed,
    FlowItems,
    FlowSteps,
    FlowJournal,
    FlowCards,
    FlowClaims,
    Watch,
    Gates,
    /// The `claude.exe` of the sessions, for the sweep (protocol 4.20).
    Claudes,
}

impl Doc {
    pub fn table(self) -> &'static str {
        match self {
            Doc::Leases => "leases",
            Doc::Engines => "engines",
            Doc::Sessions => "sessions",
            Doc::Alerts => "alerts",
            Doc::Crashes => "crashes",
            Doc::Reports => "reports",
            Doc::Wakes => "wakes",
            Doc::Facts => "facts",
            Doc::Heads => "heads",
            Doc::Holds => "holds",
            Doc::Projects => "projects",
            Doc::Orders => "orders",
            Doc::Allowed => "allowed",
            Doc::FlowItems => "flow_items",
            Doc::FlowSteps => "flow_steps",
            Doc::FlowJournal => "flow_journal",
            Doc::FlowCards => "flow_cards",
            Doc::FlowClaims => "flow_claims",
            Doc::Watch => "watch",
            Doc::Gates => "gates",
            Doc::Claudes => "claudes",
        }
    }
}

/// Counters that never go back: they live in the database, so they survive a restart.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Counter {
    Order,
    Seq,
    Start,
}

impl Counter {
    pub fn name(self) -> &'static str {
        match self {
            Counter::Order => "order",
            Counter::Seq => "seq",
            Counter::Start => "start",
        }
    }
}

pub fn state_name(state: RunState) -> &'static str {
    match state {
        RunState::Queued => "queued",
        RunState::Starting => "starting",
        RunState::Running => "running",
        RunState::Finished => "finished",
    }
}

/// What `start_daemon` did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DaemonStart {
    /// How many times the daemon started on this database, this start included.
    pub start_no: u64,
    pub interrupted: u32,
    pub expired: u32,
}

/// What `submit_run` found, read in the same transaction that wrote.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Submit {
    /// The key was free: the run is stored as `queued`.
    Created,
    /// The key is taken already (by a run, a closed mark or a pruned record); nothing changed.
    /// The row is the key as it stood in that transaction.
    Exists(KeyRow),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Pruned {
    pub runs: u32,
    pub keys: u32,
}

/// A run becomes `finished`: everything that only means something while it lives is cleared.
fn settle(row: &mut RunRow, now: u64, outcome: Outcome) {
    let rec = &mut row.rec;
    rec.state = RunState::Finished;
    rec.wait_reason = None;
    rec.finished_at = Some(rfc3339(now));
    rec.outcome = Some(outcome);
    rec.silent = false;
    rec.silent_since = None;
    rec.memory_mib = None;
    rec.processes = None;
    rec.cpu_percent = None;
    row.finished_ms = Some(now);
    row.expire_at_ms = None;
    row.env = None;
    row.stdin = None;
}

fn finished_event(rec: &RunRecord, outcome: Outcome) -> EventBody {
    EventBody::RunFinished {
        project: rec.project.clone(),
        run_id: rec.run_id.clone(),
        outcome,
    }
}

macro_rules! typed_docs {
    ($doc:expr, $row:ty, $id:expr, $one:ident, $all:ident, $put:ident, $del:ident) => {
        fn $one(&self, id: &str) -> Result<Option<$row>> {
            self.doc_get($doc, id)?.map(|t| from_json(&t)).transpose()
        }
        fn $all(&self) -> Result<Vec<$row>> {
            self.doc_all($doc)?.iter().map(|t| from_json(t)).collect()
        }
        fn $put(&mut self, row: &$row) -> Result<()> {
            let id: String = ($id)(row);
            self.doc_put($doc, &id, &to_json(row)?)
        }
        fn $del(&mut self, id: &str) -> Result<bool> {
            self.doc_del($doc, id)
        }
    };
}

pub trait Store: Sized {
    // ------------------------------------------------------------ primitives

    /// Identity of the database; see the module comment.
    fn epoch(&self) -> &str;
    /// Runs `f`; its writes all happen or none do. Nests: an inner failure undoes the inner
    /// part only. A panic undoes the writes too.
    fn atomic<T>(&mut self, f: impl FnOnce(&mut Self) -> Result<T>) -> Result<T>;
    fn counter(&self, c: Counter) -> Result<u64>;
    /// Adds one and returns the new value.
    fn bump(&mut self, c: Counter) -> Result<u64>;

    fn run(&self, project: &str, run_id: &str) -> Result<Option<RunRow>>;
    fn put_run(&mut self, row: &RunRow) -> Result<()>;
    fn delete_run(&mut self, project: &str, run_id: &str) -> Result<()>;
    fn query_runs(&self, q: &RunQuery<'_>) -> Result<Vec<RunRow>>;
    /// The queued runs in arrival order, as much of each as the scheduler needs; it asks on
    /// every request, so a store may not decode whole records for it.
    fn queued_runs(&self) -> Result<Vec<QueuedRun>>;
    /// Keys of runs with `finished_ms` before `ms`.
    fn runs_finished_before(&self, ms: u64) -> Result<Vec<(String, String)>>;

    fn key(&self, project: &str, run_id: &str) -> Result<Option<KeyRow>>;
    fn put_key(&mut self, project: &str, run_id: &str, key: &KeyRow) -> Result<()>;
    /// Only for a run that is removed for good: its key is free again.
    fn delete_key(&mut self, project: &str, run_id: &str) -> Result<()>;
    /// Keys whose closed mark was set before `ms`.
    fn keys_closed_before(&self, ms: u64) -> Result<Vec<(String, String)>>;

    /// Stores an event and drops the ones that fell out of the window. Use `push_event`.
    fn write_event(&mut self, event: &Event) -> Result<()>;
    /// Events with `seq > after`, ascending, at most `limit`.
    fn events_after(&self, after: u64, limit: usize) -> Result<Vec<Event>>;
    /// First stored `seq`; one past the last one when nothing is stored.
    fn oldest_seq(&self) -> Result<u64>;

    fn doc_get(&self, doc: Doc, id: &str) -> Result<Option<String>>;
    /// All documents of one kind, ordered by id.
    fn doc_all(&self, doc: Doc) -> Result<Vec<String>>;
    fn doc_put(&mut self, doc: Doc, id: &str, text: &str) -> Result<()>;
    fn doc_del(&mut self, doc: Doc, id: &str) -> Result<bool>;

    /// Remembers a daemon start (number `n`) and forgets the ones older than a day.
    fn write_start(&mut self, n: u64, at_ms: u64) -> Result<()>;
    fn last_start(&self) -> Result<Option<u64>>;

    /// The limits `set_limits` saved (name of `LIMITS` -> value).
    fn saved_limits(&self) -> Result<BTreeMap<String, u64>>;
    fn save_limits(&mut self, limits: &BTreeMap<String, u64>) -> Result<()>;

    /// What `set_screen` saved; `None`: nothing yet.
    fn saved_screen(&self) -> Result<Option<ScreenSettings>>;
    fn save_screen(&mut self, screen: &ScreenSettings) -> Result<()>;

    // ------------------------------------------------------------ typed documents

    /// One document; unreadable is as absent: it never keeps the service down.
    fn holds(&self) -> Result<Holds> {
        let text = self.doc_get(Doc::Holds, "holds")?;
        Ok(text.and_then(|t| from_json(&t).ok()).unwrap_or_default())
    }

    fn put_holds(&mut self, holds: &Holds) -> Result<()> {
        self.doc_put(Doc::Holds, "holds", &to_json(holds)?)
    }

    /// What the watch keeps (protocol 4.18): one document.
    fn watch(&self) -> Result<super::watch::WatchRow> {
        let text = self.doc_get(Doc::Watch, "watch")?;
        Ok(text.and_then(|t| from_json(&t).ok()).unwrap_or_default())
    }

    fn put_watch(&mut self, row: &super::watch::WatchRow) -> Result<()> {
        self.doc_put(Doc::Watch, "watch", &to_json(row)?)
    }

    typed_docs!(
        Doc::Engines,
        EngineRow,
        |r: &EngineRow| r.project.clone(),
        engine,
        engines,
        put_engine,
        remove_engine
    );
    typed_docs!(
        Doc::Sessions,
        SessionRow,
        |r: &SessionRow| r.info.session_id.clone(),
        session,
        sessions,
        put_session,
        remove_session
    );
    typed_docs!(
        Doc::Alerts,
        Alert,
        |a: &Alert| a.id.clone(),
        alert,
        alerts,
        put_alert,
        remove_alert
    );
    typed_docs!(
        Doc::Reports,
        ReportRow,
        |r: &ReportRow| r.id.clone(),
        report,
        reports,
        put_report,
        remove_report
    );
    typed_docs!(
        Doc::Wakes,
        WakeRow,
        |w: &WakeRow| w.project.clone(),
        wake,
        wakes,
        put_wake,
        remove_wake
    );
    typed_docs!(
        Doc::Facts,
        FactRow,
        |r: &FactRow| r.info.id.clone(),
        fact,
        facts,
        put_fact,
        remove_fact
    );
    typed_docs!(
        Doc::Heads,
        HeadRow,
        |r: &HeadRow| HeadRow::id(&r.project, &r.branch),
        head,
        heads,
        put_head,
        remove_head
    );
    typed_docs!(
        Doc::Gates,
        super::gates::GateRow,
        |r: &super::gates::GateRow| r.id.clone(),
        gate,
        gates,
        put_gate,
        remove_gate
    );
    typed_docs!(
        Doc::Claudes,
        super::sweep::ClaudeRow,
        |r: &super::sweep::ClaudeRow| r.id(),
        claude,
        claudes,
        put_claude,
        remove_claude
    );
    typed_docs!(
        Doc::Projects,
        ProjectRow,
        |r: &ProjectRow| r.project.clone(),
        project,
        projects,
        put_project,
        remove_project
    );
    typed_docs!(
        Doc::Orders,
        OrderRow,
        |r: &OrderRow| format!("{}\n{}", r.project, r.name),
        order_row,
        order_rows,
        put_order_row,
        remove_order_row
    );
    typed_docs!(
        Doc::Allowed,
        AllowedRow,
        |r: &AllowedRow| format!("{}\n{}", r.project, r.kind),
        allowed_row,
        allowed_rows,
        put_allowed_row,
        remove_allowed_row
    );
    typed_docs!(
        Doc::FlowItems,
        super::flow::ItemRow,
        |r: &super::flow::ItemRow| format!("{}\n{}", r.project, r.item),
        flow_item,
        flow_items,
        put_flow_item,
        remove_flow_item
    );
    typed_docs!(
        Doc::FlowSteps,
        super::flow::StepRow,
        |r: &super::flow::StepRow| r.key.clone(),
        flow_step,
        flow_steps,
        put_flow_step,
        remove_flow_step
    );
    typed_docs!(
        Doc::FlowJournal,
        super::flow::JournalRow,
        |r: &super::flow::JournalRow| super::flow::JournalRow::id(r.seq),
        flow_line,
        flow_journal,
        put_flow_line,
        remove_flow_line
    );
    typed_docs!(
        Doc::FlowCards,
        super::flow::CardRow,
        |r: &super::flow::CardRow| r.id.clone(),
        flow_card,
        flow_cards,
        put_flow_card,
        remove_flow_card
    );
    typed_docs!(
        Doc::FlowClaims,
        super::flow::ClaimRow,
        |r: &super::flow::ClaimRow| format!("{}\n{}", r.project, r.item),
        flow_claim,
        flow_claims,
        put_flow_claim,
        remove_flow_claim
    );
    typed_docs!(
        Doc::Leases,
        LeaseRow,
        |l: &LeaseRow| l.lease.key.clone(),
        lease,
        leases_by_key,
        put_lease,
        remove_lease
    );

    /// Leases in arrival order.
    fn leases(&self) -> Result<Vec<LeaseRow>> {
        let mut all = self.leases_by_key()?;
        all.sort_by_key(|l| l.order);
        Ok(all)
    }

    // ------------------------------------------------------------ domain

    fn latest_seq(&self) -> Result<u64> {
        self.counter(Counter::Seq)
    }

    /// Next arrival number, for runs and leases alike.
    fn next_order(&mut self) -> Result<u64> {
        self.atomic(|s| s.bump(Counter::Order))
    }

    fn count_runs(&self, state: RunState) -> Result<u32> {
        let states = [state];
        let q = RunQuery {
            states: Some(&states),
            ..RunQuery::ALL
        };
        Ok(self.query_runs(&q)?.len() as u32)
    }

    /// Stores an event and drops the ones that fell out of the window, as one transaction.
    fn push_event(&mut self, event: &Event) -> Result<()> {
        self.atomic(|s| {
            #[cfg(test)]
            if FAIL_PUSH_EVENT.get() {
                return Err(StoreError("push_event fails (test)".into()));
            }
            s.write_event(event)
        })
    }

    /// Writes the next event and returns its `seq`. The counter and the event are one
    /// transaction, so a failure between them leaves no gap in `seq`.
    fn emit(&mut self, now_ms: u64, body: EventBody) -> Result<u64> {
        self.atomic(|s| {
            let seq = s.bump(Counter::Seq)?;
            let at = rfc3339(now_ms);
            s.push_event(&Event { seq, at, body })?;
            Ok(seq)
        })
    }

    /// Writes on the run what the record of the protocol does not hold: the hash its program
    /// file must still have at the start, and whether its outcome is reported.
    fn set_marks(
        &mut self,
        project: &str,
        run_id: &str,
        pin: Option<String>,
        report: bool,
        result_file: Option<String>,
    ) -> Result<()> {
        self.atomic(|s| match s.run(project, run_id)? {
            Some(mut row) => {
                (row.pin, row.report, row.result_file) = (pin, report, result_file);
                s.put_run(&row)
            }
            None => Ok(()),
        })
    }

    /// Takes the key and stores a `queued` run; the answer comes from the same transaction
    /// (`Submit`). The moment a queued run expires is worked out here, from `submitted_at` and
    /// `start_within_s` (at most `START_WITHIN_CAP_S`), and from nowhere else.
    fn submit_run(
        &mut self,
        rec: RunRecord,
        env: Option<EnvSpec>,
        stdin: Option<StdinRef>,
    ) -> Result<Submit> {
        let expire_at_ms = match rec.start_within_s {
            None => None,
            Some(within) => {
                let from = parse_rfc3339(&rec.submitted_at).ok_or_else(|| {
                    StoreError(format!("submitted_at is not a time: {}", rec.submitted_at))
                })?;
                let secs = within.min(START_WITHIN_CAP_S);
                Some(from.saturating_add(secs * 1000))
            }
        };
        self.atomic(|s| {
            if let Some(key) = s.key(&rec.project, &rec.run_id)? {
                return Ok(Submit::Exists(key));
            }
            let key = KeyRow {
                fingerprint: Some(rec.fingerprint.clone()),
                closed_at_ms: None,
                pruned: false,
            };
            s.put_key(&rec.project, &rec.run_id, &key)?;
            let order = s.next_order()?;
            let row = RunRow {
                rec,
                order,
                expire_at_ms,
                finished_ms: None,
                cancel_reason: None,
                decided: None,
                env,
                stdin,
                pin: None,
                report: false,
                result_file: None,
                claim_file: None,
            };
            s.put_run(&row)?;
            Ok(Submit::Created)
        })
    }

    /// `cancel` of a key that has no run: no run may ever take it. `true` when newly closed.
    fn close_key(&mut self, project: &str, run_id: &str, now_ms: u64) -> Result<bool> {
        self.atomic(|s| {
            if s.key(project, run_id)?.is_some() {
                return Ok(false);
            }
            let key = KeyRow {
                fingerprint: None,
                closed_at_ms: Some(now_ms),
                pruned: false,
            };
            s.put_key(project, run_id, &key)?;
            Ok(true)
        })
    }

    /// Reads a run, lets `f` change it, and stores it when `f` answers `Some`. Everything,
    /// events written by `f` included, is one transaction.
    fn edit_run<T>(
        &mut self,
        project: &str,
        run_id: &str,
        f: impl FnOnce(&mut Self, &mut RunRow) -> Result<Option<T>>,
    ) -> Result<Option<T>> {
        self.atomic(|s| {
            let Some(mut row) = s.run(project, run_id)? else {
                return Ok(None);
            };
            let Some(out) = f(s, &mut row)? else {
                return Ok(None);
            };
            s.put_run(&row)?;
            Ok(Some(out))
        })
    }

    /// Records why a queued run waits. `true`: this was the first reason, `run_queued` went out.
    fn set_wait_reason(
        &mut self,
        project: &str,
        run_id: &str,
        reason: WaitReason,
        now_ms: u64,
    ) -> Result<bool> {
        let done = self.edit_run(project, run_id, |s, row| {
            let rec = &mut row.rec;
            if rec.state != RunState::Queued || rec.wait_reason == Some(reason) {
                return Ok(None);
            }
            let first = rec.wait_reason.is_none();
            rec.wait_reason = Some(reason);
            if first {
                let body = EventBody::RunQueued {
                    project: rec.project.clone(),
                    run_id: rec.run_id.clone(),
                    task: rec.task.clone(),
                    wait_reason: reason,
                };
                s.emit(now_ms, body)?;
            }
            Ok(Some(first))
        })?;
        Ok(done.unwrap_or(false))
    }

    /// The intent to start: `queued` -> `starting`. Written before the process is created; a
    /// run is started only from `queued`, so `false` means: do not start it.
    fn begin_start(&mut self, project: &str, run_id: &str) -> Result<bool> {
        let done = self.edit_run(project, run_id, |_, row| {
            if row.rec.state != RunState::Queued {
                return Ok(None);
            }
            row.rec.state = RunState::Starting;
            row.rec.wait_reason = None;
            row.expire_at_ms = None;
            Ok(Some(()))
        })?;
        Ok(done.is_some())
    }

    /// The process exists: `starting` -> `running` with `run_started`.
    fn mark_running(
        &mut self,
        project: &str,
        run_id: &str,
        now_ms: u64,
        pid: u32,
        deadline_at: &str,
    ) -> Result<bool> {
        let done = self.edit_run(project, run_id, |s, row| {
            let rec = &mut row.rec;
            if rec.state != RunState::Starting {
                return Ok(None);
            }
            rec.state = RunState::Running;
            rec.started_at = Some(rfc3339(now_ms));
            rec.deadline_at = Some(deadline_at.to_string());
            rec.pid = Some(pid);
            let body = EventBody::RunStarted {
                project: rec.project.clone(),
                run_id: rec.run_id.clone(),
                pid,
                deadline_at: deadline_at.to_string(),
            };
            s.emit(now_ms, body)?;
            Ok(Some(()))
        })?;
        Ok(done.is_some())
    }

    /// `cancel` reached a run that has started (`starting` or `running`): the request is
    /// written first, so it wins the race against any outcome (section 5.4). `false`: nothing
    /// to do (not started, finished, or already requested).
    fn request_cancel(
        &mut self,
        project: &str,
        run_id: &str,
        now_ms: u64,
        reason: Option<String>,
    ) -> Result<bool> {
        let done = self.edit_run(project, run_id, |s, row| {
            let rec = &mut row.rec;
            let started = matches!(rec.state, RunState::Starting | RunState::Running);
            if !started || rec.cancel_requested_at.is_some() {
                return Ok(None);
            }
            rec.cancel_requested_at = Some(rfc3339(now_ms));
            row.cancel_reason = reason;
            let body = EventBody::RunCancelRequested {
                project: rec.project.clone(),
                run_id: rec.run_id.clone(),
            };
            s.emit(now_ms, body)?;
            Ok(Some(()))
        })?;
        Ok(done.is_some())
    }

    /// Writes the outcome: the first one written wins. `Some(outcome)` is what was recorded
    /// (a cancel requested earlier turns any outcome into `cancelled`); `None`: no such run, or
    /// it was finished already, and nothing changed.
    fn finish_run(
        &mut self,
        project: &str,
        run_id: &str,
        now_ms: u64,
        outcome: Outcome,
    ) -> Result<Option<Outcome>> {
        self.edit_run(project, run_id, |s, row| {
            if row.rec.state == RunState::Finished {
                return Ok(None);
            }
            let outcome = if row.rec.cancel_requested_at.is_some() {
                Outcome::Cancelled {
                    reason: row.cancel_reason.clone(),
                }
            } else {
                outcome
            };
            let started = row.rec.started_at.as_deref().and_then(parse_rfc3339);
            settle(row, now_ms, outcome.clone());
            s.emit(now_ms, finished_event(&row.rec, outcome.clone()))?;
            report::of_run(s, now_ms, row)?;
            let claude = row.rec.uses.iter().any(|u| u == USES_CLAUDE);
            if let Some(started) = started.filter(|_| claude) {
                let exited = matches!(outcome, Outcome::Succeeded | Outcome::Failed { .. });
                let was = s.holds()?;
                let mut holds = was.clone();
                // A review of the service says nothing: one broken command would hold the queue.
                let rec = &row.rec;
                let review =
                    rec.task.as_deref() == Some("review") && rec.run_id.starts_with("review:");
                let work = rec.task.as_deref().unwrap_or(&rec.run_id);
                let key = (!review).then(|| format!("{}/{work}", rec.project));
                holds.claude_ran(key.as_deref(), started, now_ms, exited);
                if holds != was {
                    s.put_holds(&holds)?;
                }
            }
            Ok(Some(outcome))
        })
    }

    /// A daemon starts (section 1.7 of the plan, section 5.4 of the protocol), in one
    /// transaction and before any request: counts the start, `starting` -> `interrupted` /
    /// `daemon_restart`, `running` -> `interrupted` / `daemon_stopped` (either one with a cancel
    /// written before: `cancelled`, as `finish_run` does; else with an outcome decided before:
    /// that outcome), a queued run past
    /// `start_within_s` -> `expired`; `finished_at` is `now_ms`. Other queued runs stay.
    ///
    /// The start follows a crash unless there was no instance before, that instance began a
    /// `drain` (2.0.2 writes the same event), or it started before this logon (`session_ms`).
    fn start_daemon(&mut self, now_ms: u64, session_ms: u64) -> Result<DaemonStart> {
        self.atomic(|s| {
            let start_no = s.bump(Counter::Start)?;
            if let Some(last) = s.last_start()?.filter(|at| *at >= session_ms) {
                // An event this build cannot read never keeps the service down.
                let events = s.events_after(0, usize::MAX).unwrap_or_default();
                let state = DaemonState::Draining;
                let drain = EventBody::DaemonState { state };
                let drained = |e: &Event| e.body == drain && parse_rfc3339(&e.at) >= Some(last);
                if !events.iter().any(drained) {
                    s.doc_put(Doc::Crashes, &start_no.to_string(), &now_ms.to_string())?;
                }
            }
            s.write_start(start_no, now_ms)?;
            let mut out = DaemonStart {
                start_no,
                interrupted: 0,
                expired: 0,
            };
            let states = [RunState::Starting, RunState::Running, RunState::Queued];
            let q = RunQuery {
                states: Some(&states),
                ..RunQuery::ALL
            };
            for mut row in s.query_runs(&q)? {
                let cancelled = row.rec.cancel_requested_at.is_some();
                let outcome = match row.rec.state {
                    // The cancel was written before the restart: it wins (4.1, 5.4).
                    RunState::Starting | RunState::Running if cancelled => Outcome::Cancelled {
                        reason: row.cancel_reason.clone(),
                    },
                    RunState::Starting => row.decided.take().unwrap_or(Outcome::Interrupted {
                        reason: InterruptReason::DaemonRestart,
                    }),
                    RunState::Running => row.decided.take().unwrap_or(Outcome::Interrupted {
                        reason: InterruptReason::DaemonStopped,
                    }),
                    _ => match row.expire_at_ms {
                        Some(at) if at <= now_ms => Outcome::Expired {
                            start_within_s: row.rec.start_within_s.unwrap_or(0),
                        },
                        _ => continue,
                    },
                };
                match outcome {
                    Outcome::Expired { .. } => out.expired += 1,
                    Outcome::Interrupted { .. } => out.interrupted += 1,
                    _ => {}
                }
                settle(&mut row, now_ms, outcome.clone());
                s.put_run(&row)?;
                s.emit(now_ms, finished_event(&row.rec, outcome))?;
                report::of_run(s, now_ms, &row)?;
            }
            Ok(out)
        })
    }

    /// Crashes of the daemon in the last 24 hours; a planned restart is none.
    fn restarts_24h(&self, now_ms: u64) -> Result<u32> {
        let since = now_ms.saturating_sub(START_KEEP_MS);
        let all = self.doc_all(Doc::Crashes)?;
        Ok(all.iter().filter(|t| t.parse().ok() >= Some(since)).count() as u32)
    }

    /// Cleanup: a full record older than 30 days after `finished_at` goes, and so does the
    /// closed mark of that age; the key stays, as `pruned` (section 5.3). Logs on disk are
    /// not touched here.
    fn prune(&mut self, now_ms: u64) -> Result<Pruned> {
        self.atomic(|s| {
            let cutoff = now_ms.saturating_sub(KEEP_MS);
            let mut out = Pruned::default();
            for (project, run_id) in s.runs_finished_before(cutoff)? {
                let fingerprint = s.key(&project, &run_id)?.and_then(|k| k.fingerprint);
                s.delete_run(&project, &run_id)?;
                let key = KeyRow {
                    fingerprint,
                    closed_at_ms: None,
                    pruned: true,
                };
                s.put_key(&project, &run_id, &key)?;
                out.runs += 1;
            }
            for (project, run_id) in s.keys_closed_before(cutoff)? {
                let key = KeyRow {
                    fingerprint: None,
                    closed_at_ms: None,
                    pruned: true,
                };
                s.put_key(&project, &run_id, &key)?;
                out.keys += 1;
            }
            Ok(out)
        })
    }

    /// Stores a new alert with `alert_raised`. `false`: an alert with this id is active.
    fn raise_alert(&mut self, alert: &Alert, now_ms: u64) -> Result<bool> {
        self.atomic(|s| {
            if s.alert(&alert.id)?.is_some() {
                return Ok(false);
            }
            s.put_alert(alert)?;
            s.emit(
                now_ms,
                EventBody::AlertRaised {
                    alert: alert.clone(),
                },
            )?;
            Ok(true)
        })
    }

    /// Removes an alert with `alert_cleared`. `false`: there was none.
    fn clear_alert(&mut self, id: &str, now_ms: u64) -> Result<bool> {
        self.atomic(|s| {
            if !s.remove_alert(id)? {
                return Ok(false);
            }
            let body = EventBody::AlertCleared {
                alert_id: id.to_string(),
            };
            s.emit(now_ms, body)?;
            Ok(true)
        })
    }
}

#[cfg(test)]
mod older_readers {
    use super::*;

    /// The enums of 2.0.1: no `machine_pressure`.
    #[derive(Debug, PartialEq, Deserialize)]
    #[serde(rename_all = "snake_case")]
    enum Reason {
        Memory,
    }

    #[derive(Debug, PartialEq, Deserialize)]
    #[serde(tag = "kind", rename_all = "snake_case")]
    enum Body {
        RunQueued { wait_reason: Reason },
    }

    #[derive(Deserialize)]
    struct Queued {
        #[serde(flatten)]
        body: Body,
    }

    #[test]
    fn what_is_written_for_pressure_reads_as_an_older_value_there() {
        let event = Event {
            seq: 1,
            at: rfc3339(0),
            body: EventBody::RunQueued {
                project: "p".into(),
                run_id: "a".into(),
                task: None,
                wait_reason: WaitReason::MachinePressure,
            },
        };
        let text = to_json(&event).unwrap();
        assert!(!text.contains("machine_pressure"), "{text}");
        assert_eq!(from_json::<Event>(&text).unwrap(), event);
        let old: Queued = serde_json::from_str(&text).unwrap();
        assert_eq!(
            old.body,
            Body::RunQueued {
                wait_reason: Reason::Memory
            }
        );
    }

    #[test]
    fn values_of_a_later_version_are_read_as_unknown() {
        let reason: WaitReason = from_json(r#""later""#).unwrap();
        assert_eq!(reason, WaitReason::Unknown);
        let alert: Alert =
            from_json(r#"{"id":"x","kind":"later","since":"s","message":"m"}"#).unwrap();
        assert_eq!(alert.kind, AlertKind::Unknown);
        let event: Event =
            from_json(r#"{"seq":1,"at":"t","kind":"later","more":{"a":1}}"#).unwrap();
        assert_eq!(event.body, EventBody::Unknown);
    }
}
