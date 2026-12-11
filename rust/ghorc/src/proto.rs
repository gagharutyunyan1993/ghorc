//! Wire contract between ghorc and its clients (engines, CLI, board, hooks).
//!
//! The normative text is `docs/v2/protocol.md`; every type here mirrors a section there.
//! Rule for optional fields: an absent field means "no value"; `null` is not sent,
//! except `id` in a response to a request that could not be read.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Protocol version spoken by this build.
pub const PROTO: u32 = 1;

/// Pipe name prefix; the full default name is `\\.\pipe\ghorc-<USERNAME>`.
pub const PIPE_PREFIX: &str = r"\\.\pipe\ghorc-";
/// Overrides the full pipe name (development and tests).
pub const ENV_PIPE: &str = "GHORC_PIPE";
/// Overrides the state directory (default `%LOCALAPPDATA%\ghorc\`).
pub const ENV_HOME: &str = "GHORC_HOME";
/// Largest frame in bytes, newline included.
pub const MAX_FRAME_BYTES: usize = 1024 * 1024;

/// Defaults applied by the daemon when the request leaves a limit out.
pub mod defaults {
    /// Hard memory ceiling of one run (12 GiB).
    pub const MEMORY_MIB: u64 = 12 * 1024;
    /// Process count at which an alert is raised.
    pub const PROCESSES_WARN: u32 = 96;
    /// Process count at which the run is killed.
    pub const PROCESSES_MAX: u32 = 200;
    /// CPU budget of all running runs together, shared equally.
    pub const CPU_BUDGET_PERCENT: u32 = 70;
    /// CPU ceiling of a single run.
    pub const CPU_RUN_MAX_PERCENT: u32 = 60;
    /// Silence threshold: no new output for this long raises a warning.
    pub const SILENCE_S: u64 = 600;
    /// Log cap per stream of one run (50 MiB).
    pub const LOG_MAX_BYTES: u64 = 50 * 1024 * 1024;
    /// Default and maximum page sizes.
    pub const LIST_LIMIT: u32 = 100;
    pub const LIST_LIMIT_MAX: u32 = 1000;
    pub const EVENTS_LIMIT: u32 = 500;
    pub const EVENTS_LIMIT_MAX: u32 = 5000;
    pub const LOGS_MAX_BYTES: u64 = 64 * 1024;
    pub const LOGS_MAX_BYTES_MAX: u64 = 512 * 1024;
}

// ---------------------------------------------------------------- envelope

/// One request frame.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Request {
    pub proto: u32,
    pub id: String,
    #[serde(flatten)]
    pub command: Command,
}

/// `cmd` and `args` of a request.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "cmd", content = "args", rename_all = "snake_case")]
pub enum Command {
    Hello(HelloArgs),
    Submit(RunRequest),
    Get(RunRef),
    List(ListArgs),
    Cancel(CancelArgs),
    Logs(LogsArgs),
    Events(EventsArgs),
    Heartbeat(HeartbeatArgs),
    Drain(DrainArgs),
    Status(StatusArgs),
    Session(SessionArgs),
}

impl Command {
    /// Wire name of the command.
    pub fn name(&self) -> &'static str {
        match self {
            Command::Hello(_) => "hello",
            Command::Submit(_) => "submit",
            Command::Get(_) => "get",
            Command::List(_) => "list",
            Command::Cancel(_) => "cancel",
            Command::Logs(_) => "logs",
            Command::Events(_) => "events",
            Command::Heartbeat(_) => "heartbeat",
            Command::Drain(_) => "drain",
            Command::Status(_) => "status",
            Command::Session(_) => "session",
        }
    }
}

/// One response frame; `R` is the result type of the command.
/// Exactly one of `result` (when `ok`) and `error` (when not `ok`) is present.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Response<R> {
    pub proto: u32,
    /// Echo of the request `id`; `null` when the request could not be read.
    pub id: Option<String>,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<R>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<ErrorBody>,
}

impl<R> Response<R> {
    pub fn success(id: impl Into<String>, result: R) -> Self {
        Response {
            proto: PROTO,
            id: Some(id.into()),
            ok: true,
            result: Some(result),
            error: None,
        }
    }

    pub fn failure(id: Option<String>, error: ErrorBody) -> Self {
        Response {
            proto: PROTO,
            id,
            ok: false,
            result: None,
            error: Some(error),
        }
    }

    /// `Ok(result)` or `Err(error)`; a frame that breaks the one-of rule is `internal`.
    pub fn into_result(self) -> Result<R, ErrorBody> {
        match (self.ok, self.result, self.error) {
            (true, Some(r), None) => Ok(r),
            (false, None, Some(e)) => Err(e),
            _ => Err(ErrorBody::new(
                ErrorCode::Internal,
                "malformed response frame",
            )),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ErrorBody {
    pub code: ErrorCode,
    pub message: String,
    pub retry: Retry,
    /// Code-specific data, see the error table in the protocol document.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

impl ErrorBody {
    /// Error with the canonical `retry` of its code.
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        ErrorBody {
            code,
            message: message.into(),
            retry: code.retry(),
            details: None,
        }
    }

    pub fn with_details(mut self, details: Value) -> Self {
        self.details = Some(details);
        self
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Retry {
    /// The same request may succeed later unchanged.
    Later,
    /// Repeating the same request gives the same error.
    Never,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    /// Client and daemon speak different `proto`.
    VersionMismatch,
    /// The daemon is draining and takes no new runs.
    Draining,
    /// No daemon answered; produced by the CLI, never by the daemon.
    DaemonUnavailable,
    /// The frame or its args do not match the contract.
    InvalidRequest,
    /// No run with this `project` and `run_id`.
    NotFound,
    /// The key exists with a different request.
    Conflict,
    /// `events.after` is outside the stored window.
    CursorExpired,
    /// Daemon fault; the request had no effect or is safe to repeat.
    Internal,
}

impl ErrorCode {
    /// Canonical retry class of the code.
    pub fn retry(self) -> Retry {
        match self {
            ErrorCode::VersionMismatch
            | ErrorCode::Draining
            | ErrorCode::DaemonUnavailable
            | ErrorCode::Internal => Retry::Later,
            ErrorCode::InvalidRequest
            | ErrorCode::NotFound
            | ErrorCode::Conflict
            | ErrorCode::CursorExpired => Retry::Never,
        }
    }
}

// ---------------------------------------------------------------- hello

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HelloArgs {
    /// Free-form client name for the daemon log.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HelloResult {
    pub proto: u32,
    pub daemon_version: String,
    pub pid: u32,
    pub started_at: String,
    pub state: DaemonState,
    pub home: String,
    pub pipe: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DaemonState {
    Running,
    Draining,
}

// ---------------------------------------------------------------- submit

/// A run request (`submit.args`). `(project, run_id)` is the idempotency key.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RunRequest {
    pub project: String,
    pub run_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<String>,
    /// Program and arguments; `cmd[0]` is the program.
    pub cmd: Vec<String>,
    /// Absolute working directory.
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stdin: Option<StdinRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<EnvSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limits: Option<Limits>,
    /// Deadline in seconds, counted from the actual start.
    pub timeout_s: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub silence_s: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slot: Option<SlotClass>,
    /// Higher starts first; equal priority keeps submit order. Default 0.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<i32>,
}

/// Input of the run: a file whose bytes go to stdin. Read at start, not at submit.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StdinRef {
    pub path: String,
}

/// Environment of the run, built on an empty base.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct EnvSpec {
    /// Names copied from the daemon environment; a trailing `*` matches a prefix.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub inherit: Vec<String>,
    /// Explicit values; stored in the daemon database, so never secrets.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub set: BTreeMap<String, String>,
    /// Lets `ANTHROPIC_*` names through `inherit` and `set`. Default false.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_anthropic: Option<bool>,
}

/// Requested limits; an absent field takes the value from [`defaults`].
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct Limits {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_mib: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpu_max_percent: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub processes_warn: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub processes_max: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub log_max_bytes: Option<u64>,
}

/// Limits in force for a run, defaults filled in.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EffectiveLimits {
    pub memory_mib: u64,
    pub cpu_max_percent: u32,
    pub processes_warn: u32,
    pub processes_max: u32,
    pub log_max_bytes: u64,
}

impl Limits {
    pub fn effective(&self) -> EffectiveLimits {
        EffectiveLimits {
            memory_mib: self.memory_mib.unwrap_or(defaults::MEMORY_MIB),
            cpu_max_percent: self
                .cpu_max_percent
                .unwrap_or(defaults::CPU_RUN_MAX_PERCENT),
            processes_warn: self.processes_warn.unwrap_or(defaults::PROCESSES_WARN),
            processes_max: self.processes_max.unwrap_or(defaults::PROCESSES_MAX),
            log_max_bytes: self.log_max_bytes.unwrap_or(defaults::LOG_MAX_BYTES),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SlotClass {
    #[default]
    Normal,
    Heavy,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SubmitResult {
    /// False when the same key with the same request already existed.
    pub created: bool,
    pub run: RunRecord,
}

// ---------------------------------------------------------------- run record

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RunRecord {
    pub project: String,
    pub run_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<String>,
    pub cmd: Vec<String>,
    pub cwd: String,
    pub slot: SlotClass,
    pub priority: i32,
    pub limits: EffectiveLimits,
    pub timeout_s: u64,
    pub silence_s: u64,
    /// Digest of the canonical request; equal digests mean the same request.
    pub fingerprint: String,
    pub state: RunState,
    /// Present only while `queued`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait_reason: Option<WaitReason>,
    /// Silence flag, meaningful only while `running`.
    pub silent: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub silent_since: Option<String>,
    /// Present only when `finished`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<Outcome>,
    pub submitted_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deadline_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancel_requested_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peak_memory_mib: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peak_processes: Option<u32>,
    pub log: LogInfo,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunState {
    Queued,
    Running,
    Finished,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WaitReason {
    /// All machine slots are taken.
    MachineSlots,
    /// The project has its maximum of running runs.
    ProjectLimit,
    /// The heavy slot is held.
    HeavySlot,
    /// Not enough free memory for the run's ceiling.
    Memory,
    /// The daemon is draining; the run starts after the next daemon start.
    Draining,
}

/// How a finished run ended. ghorc never repeats a run on its own.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Outcome {
    /// Exit code 0.
    Succeeded,
    /// Non-zero exit code.
    Failed { exit_code: i64 },
    /// The process could not be created (program missing, cwd or stdin file unreadable).
    StartFailed { message: String },
    /// The deadline passed; the tree was killed.
    TimedOut { timeout_s: u64 },
    /// `cancel` was called.
    Cancelled {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    /// A hard limit killed the tree; `ceiling` is in the unit of `limit`.
    Killed { limit: KillLimit, ceiling: u64 },
    /// The run was running when the daemon stopped; its tree is gone.
    Interrupted { reason: InterruptReason },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KillLimit {
    /// `ceiling` in MiB.
    Memory,
    /// `ceiling` in processes.
    Processes,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InterruptReason {
    DaemonStopped,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LogInfo {
    pub stdout_bytes: u64,
    pub stderr_bytes: u64,
    /// A stream reached `log_max_bytes`; further output was dropped.
    pub truncated: bool,
}

// ---------------------------------------------------------------- get, list, cancel

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RunRef {
    pub project: String,
    pub run_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RunResult {
    pub run: RunRecord,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ListArgs {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub states: Option<Vec<RunState>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ListResult {
    /// Newest first.
    pub runs: Vec<RunRecord>,
    /// The snapshot includes every event up to this `seq`; continue with `events.after = as_of_seq`.
    pub as_of_seq: u64,
    /// More runs matched than `limit`.
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CancelArgs {
    pub project: String,
    pub run_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

// ---------------------------------------------------------------- logs

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LogStream {
    #[default]
    Stdout,
    Stderr,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LogsArgs {
    pub project: String,
    pub run_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stream: Option<LogStream>,
    /// Byte offset to read from; excludes `tail_bytes`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offset: Option<u64>,
    /// Read the last N bytes; excludes `offset`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tail_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_bytes: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LogsResult {
    pub stream: LogStream,
    pub path: String,
    pub offset: u64,
    pub next_offset: u64,
    pub size: u64,
    /// Bytes `offset..next_offset` decoded as UTF-8 with replacement.
    pub data: String,
    pub truncated: bool,
    /// The run is finished and `next_offset == size`.
    pub complete: bool,
}

// ---------------------------------------------------------------- events

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EventsArgs {
    /// Return events with `seq > after`; 0 reads from the oldest stored.
    pub after: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EventsResult {
    pub events: Vec<Event>,
    pub oldest_seq: u64,
    pub latest_seq: u64,
}

/// One event. Never carries a prompt, environment values or secrets.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Event {
    pub seq: u64,
    pub at: String,
    #[serde(flatten)]
    pub body: EventBody,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum EventBody {
    RunQueued {
        project: String,
        run_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        task: Option<String>,
        wait_reason: WaitReason,
    },
    RunStarted {
        project: String,
        run_id: String,
        pid: u32,
        deadline_at: String,
    },
    RunSilent {
        project: String,
        run_id: String,
        silent_since: String,
    },
    RunOutputResumed {
        project: String,
        run_id: String,
    },
    RunCancelRequested {
        project: String,
        run_id: String,
    },
    RunFinished {
        project: String,
        run_id: String,
        outcome: Outcome,
    },
    AlertRaised {
        alert: Alert,
    },
    AlertCleared {
        alert_id: String,
    },
    DaemonState {
        state: DaemonState,
    },
    SessionStatus {
        session_id: String,
        status: SessionStatus,
    },
}

// ---------------------------------------------------------------- heartbeat, drain, status

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HeartbeatArgs {
    pub project: String,
    /// Engine instance name, free-form.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engine: Option<String>,
    /// Promised period; three missed periods raise `engine_heartbeat_missed`.
    pub interval_s: u64,
    /// Work the engine could hand out now.
    pub ready: u32,
    /// Work the engine counts as in progress.
    pub running: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HeartbeatResult {
    pub received_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DrainArgs {}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DrainResult {
    pub state: DaemonState,
    pub running: u32,
    pub queued: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StatusArgs {}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StatusResult {
    pub daemon: DaemonInfo,
    pub slots: Slots,
    pub runs: RunCounts,
    pub engines: Vec<EngineInfo>,
    pub alerts: Vec<Alert>,
    pub sessions: Vec<SessionInfo>,
    pub latest_seq: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DaemonInfo {
    pub version: String,
    pub proto: u32,
    pub pid: u32,
    pub started_at: String,
    pub state: DaemonState,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Slots {
    pub total: u32,
    pub used: u32,
    pub cpu_budget_percent: u32,
    pub heavy: HeavySlot,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HeavySlot {
    pub total: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub holder: Option<HeavyHolder>,
}

/// Who holds the heavy slot: a run (`project` + `run_id`) or a wrapped command (`label`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HeavyHolder {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub pid: u32,
    pub since: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RunCounts {
    pub queued: u32,
    pub running: u32,
    pub silent: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EngineInfo {
    pub project: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engine: Option<String>,
    pub state: EngineState,
    pub interval_s: u64,
    pub last_heartbeat_at: String,
    pub ready: u32,
    pub running: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EngineState {
    Alive,
    Missed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Alert {
    pub id: String,
    pub kind: AlertKind,
    pub since: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AlertKind {
    /// A running run has had no output for `silence_s`.
    RunSilent,
    /// A run reached `processes_warn`.
    RunProcessesHigh,
    /// Queue ready and a slot free, yet nothing started for 60 s.
    QueueStuck,
    /// Three heartbeat periods passed without a heartbeat.
    EngineHeartbeatMissed,
    /// Heartbeat reports ready work, nothing running, for 10 min.
    EngineIdle,
}

// ---------------------------------------------------------------- session

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionArgs {
    pub session_id: String,
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    pub status: SessionStatus,
    /// Hook event that produced the report, e.g. `PermissionRequest`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hook_event: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionStatus {
    Started,
    Working,
    WaitingPermission,
    Idle,
    Error,
    Ended,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionResult {}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionInfo {
    pub session_id: String,
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    pub status: SessionStatus,
    pub updated_at: String,
}

// ---------------------------------------------------------------- CLI exit codes

/// Exit codes of `ghorc <cmd>`.
pub mod exit {
    pub const OK: i32 = 0;
    /// Error with `retry: "never"`.
    pub const FAILED: i32 = 1;
    /// Bad invocation; nothing was sent.
    pub const USAGE: i32 = 2;
    /// Error with `retry: "later"` (EX_TEMPFAIL).
    pub const LATER: i32 = 75;
}

impl Retry {
    /// CLI exit code for an error of this class.
    pub fn exit_code(self) -> i32 {
        match self {
            Retry::Later => exit::LATER,
            Retry::Never => exit::FAILED,
        }
    }
}
