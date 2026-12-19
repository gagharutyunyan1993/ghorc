//! Wire contract between ghorc and its clients (engines, CLI, board, hooks).
//!
//! The normative text is `docs/v2/protocol.md`; every type here mirrors a section there.
//! Rule for optional fields: an absent field means "no value"; `null` is not sent,
//! except `id` in a response to a frame whose `id` could not be read.

use std::borrow::Cow;
use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub use crate::receipts::{
    ReceiptPolicyArgs, ReceiptPolicyResult, ReceiptPutArgs, ReceiptPutResult,
};

/// Protocol version spoken by this build.
pub const PROTO: u32 = 1;

/// Pipe name prefix; the full default name is `\\.\pipe\ghorc-<USERNAME>`.
pub const PIPE_PREFIX: &str = r"\\.\pipe\ghorc-";
/// Overrides the full pipe name (development and tests).
pub const ENV_PIPE: &str = "GHORC_PIPE";
/// The file a run of a flow writes its result to (section 4.16); set by the service only.
pub const ENV_RESULT: &str = "GHORC_RESULT";
/// The file of the claim a worker of a flow was handed at its start (section 4.16); set by the
/// service only.
pub const ENV_CLAIM: &str = "GHORC_CLAIM";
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
    /// Longest `cancel.reason`, in characters; it is visible in events and on the board.
    pub const CANCEL_REASON_MAX_CHARS: usize = 200;
    /// `submit` size caps, so that the largest run record fits into a frame with room to spare
    /// (`docs/v2/protocol.md`, section 5.1). `project` and `run_id`: UTF-8 bytes each.
    pub const PROJECT_MAX_BYTES: usize = 128;
    pub const RUN_ID_MAX_BYTES: usize = 128;
    /// `task`: UTF-8 bytes.
    pub const TASK_MAX_BYTES: usize = 256;
    /// `cmd` joined into one command line ([`super::command_line`]): UTF-16 units together with
    /// the terminating null, the limit of `CreateProcess`.
    pub const CMD_LINE_MAX_UNITS: usize = 32_767;
    /// `cwd`: UTF-16 units.
    pub const CWD_MAX_UNITS: usize = 32_767;
    /// `env.set`: UTF-8 bytes of all names and values together.
    pub const ENV_SET_MAX_BYTES: usize = 32 * 1024;
    /// Size caps of the other stored or returned strings (section 4), UTF-8 bytes; over a cap
    /// is `invalid_request` naming the field. A key (`project`, `run_id`) of `get`, `cancel`
    /// and `logs` over [`PROJECT_MAX_BYTES`] / [`RUN_ID_MAX_BYTES`] cannot exist and is refused
    /// the same way.
    pub const SESSION_ID_MAX_BYTES: usize = 128;
    pub const SESSION_CWD_MAX_BYTES: usize = 1024;
    pub const HOOK_EVENT_MAX_BYTES: usize = 128;
    pub const SESSION_MESSAGE_MAX_BYTES: usize = 2048;
    pub const HOLD_LABEL_MAX_BYTES: usize = 256;
    /// Text of `report` and the reason of `wake done`.
    pub const REPORT_TEXT_MAX_BYTES: usize = 1000;
    /// Reports one `reports` answers with: the largest answer fits into a frame.
    pub const REPORTS_MAX: usize = 100;
    pub const ENGINE_MAX_BYTES: usize = 128;
    /// `status` shows at most this many sessions and alerts (the most recent first) and heavy
    /// slot holders, with `truncated: true` when there were more; so the largest `status` fits
    /// into a frame (section 4.4).
    pub const STATUS_SESSIONS_MAX: usize = 32;
    /// Heartbeat records the daemon keeps, one per project: `status` shows all of them. A
    /// heartbeat of a new project over this is `invalid_request` naming `project`.
    pub const ENGINES_MAX: usize = 64;
    pub const STATUS_ALERTS_MAX: usize = 32;
    pub const STATUS_HOLDERS_MAX: usize = 16;
    pub const STATUS_WAITING_MAX: usize = 16;
    /// Heavy slots kept for priority 10 and above (`heavy_reserve`).
    pub const HEAVY_RESERVE: u32 = 1;
    /// A `lost` session is removed after this long in `lost` (`session_ttl` + this without a
    /// report).
    pub const SESSION_LOST_KEEP_S: u64 = 24 * 3600;
    /// A heartbeat record, in any state, is removed this long after its last heartbeat.
    pub const ENGINE_FORGET_S: u64 = 24 * 3600;
    /// Range of `heartbeat.interval_s`, both ends included.
    pub const HEARTBEAT_INTERVAL_MIN_S: u64 = 1;
    pub const HEARTBEAT_INTERVAL_MAX_S: u64 = 3600;
    /// An error message repeats at most this many UTF-8 bytes of a received value.
    pub const ERROR_VALUE_MAX_BYTES: usize = 256;
    /// A full run record is kept at least this long; key and fingerprint are kept forever.
    pub const RECORD_KEEP_DAYS: u64 = 30;
    /// A session without any report for this long is shown as `lost` (setting `session_ttl`).
    pub const SESSION_TTL_S: u64 = 12 * 3600;
    /// An alarm is notified again this often while its condition holds (`alarm.repeat_min`,
    /// 0 = once).
    pub const ALARM_REPEAT_MIN: u64 = 60;
    /// The machine does not sleep while a stall alarm is raised (`keep_awake_on_alarm`).
    pub const KEEP_AWAKE_ON_ALARM: bool = true;
}

/// Environment names every run gets from the daemon, whatever `env` says (base E3).
pub const ENV_BASE: [&str; 10] = [
    "SystemRoot",
    // The known folder of ProgramData is `%SystemDrive%\ProgramData`: without it a lookup fails.
    "SystemDrive",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "TEMP",
    "TMP",
    "PATH",
];
/// Names with this prefix (any case) reach a run only with `env.allow_anthropic: true`.
pub const ENV_ANTHROPIC_PREFIX: &str = "ANTHROPIC";
/// Names with this prefix (any case) are set by ghorc and cannot be overridden.
pub const ENV_GHORC_PREFIX: &str = "GHORC_";

/// `cmd` joined into one command line by the MSVCRT rules (`CommandLineToArgvW`, section 5.1):
/// an argument with a space or a tab, or an empty one, is quoted; a `"` is escaped with a
/// backslash; backslashes before a `"` and before the closing quote are doubled.
pub fn command_line(cmd: &[String]) -> String {
    let mut line = String::new();
    for (n, arg) in cmd.iter().enumerate() {
        if n > 0 {
            line.push(' ');
        }
        let quote = arg.is_empty() || arg.contains([' ', '\t']);
        if quote {
            line.push('"');
        }
        let mut backslashes = 0;
        for c in arg.chars() {
            match c {
                '\\' => backslashes += 1,
                '"' => {
                    line.extend(std::iter::repeat_n('\\', backslashes * 2 + 1));
                    line.push('"');
                    backslashes = 0;
                }
                _ => {
                    line.extend(std::iter::repeat_n('\\', backslashes));
                    line.push(c);
                    backslashes = 0;
                }
            }
        }
        let tail = if quote { backslashes * 2 } else { backslashes };
        line.extend(std::iter::repeat_n('\\', tail));
        if quote {
            line.push('"');
        }
    }
    line
}

/// An environment variable name: printable ASCII (0x20-0x7E) without `=`, at least one
/// character (section 5.2). Names compare in ASCII without regard to case.
pub fn env_name_ok(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|b| (0x20..=0x7e).contains(&b) && b != b'=')
}

/// A received value as an error message may repeat it: at most
/// [`defaults::ERROR_VALUE_MAX_BYTES`] bytes, cut at a character boundary, then `…`.
pub(crate) fn clip(value: &str) -> Cow<'_, str> {
    if value.len() <= defaults::ERROR_VALUE_MAX_BYTES {
        return Cow::Borrowed(value);
    }
    let end = value.floor_char_boundary(defaults::ERROR_VALUE_MAX_BYTES);
    Cow::Owned(format!("{}…", &value[..end]))
}

// ---------------------------------------------------------------- envelope

/// One request frame, as it travels. The envelope is the same in every protocol version:
/// the daemon reads `proto`, `id` and `cmd` first, checks the version and only then parses
/// `args` with [`Command::parse`] (`docs/v2/protocol.md`, section 3).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Request {
    pub proto: u32,
    pub id: String,
    pub cmd: String,
    /// Arguments of `cmd`; always an object.
    pub args: Value,
}

impl Request {
    /// Typed command of this protocol version.
    pub fn command(&self) -> Result<Command, CommandError> {
        Command::parse(&self.cmd, &self.args)
    }
}

/// `cmd` and `args` of a request, typed for this protocol version.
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
    Hold(HoldArgs),
    Unhold(UnholdArgs),
    Limits(LimitsArgs),
    SetLimits(SetLimitsArgs),
    SetScreen(SetScreenArgs),
    Expect(ExpectArgs),
    Report(ReportArgs),
    Reports(ReportsArgs),
    WakeDone(WakeDoneArgs),
    Fact(FactArgs),
    FactShow(FactShowArgs),
    Clear(ClearArgs),
    Orders(OrdersArgs),
    OrderRun(OrderRunArgs),
    OrdersApprove(OrdersApproveArgs),
    AlarmTest(AlarmTestArgs),
    Flow(FlowArgs),
    FlowEdit(FlowEditArgs),
    ReceiptPut(ReceiptPutArgs),
    ReceiptPolicy(ReceiptPolicyArgs),
    Ack(AckArgs),
    Watch(WatchArgs),
    GateAsk(GateAskArgs),
    GateTake(GateTakeArgs),
    Gates(GatesArgs),
    Sweep(SweepArgs),
}

/// Why `cmd` and `args` do not make a command of this version.
#[derive(Debug, Clone, PartialEq)]
pub enum CommandError {
    UnknownCommand(String),
    /// `args` is not an object.
    ArgsNotObject,
    /// `args` does not match the command; the text names the field.
    BadArgs(String),
}

impl std::fmt::Display for CommandError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CommandError::UnknownCommand(c) => write!(f, "unknown cmd {:?}", clip(c)),
            CommandError::ArgsNotObject => f.write_str("args must be an object"),
            CommandError::BadArgs(why) => f.write_str(why),
        }
    }
}

impl Command {
    /// Wire names of the commands of this version.
    pub const NAMES: [&'static str; 37] = [
        "hello",
        "submit",
        "get",
        "list",
        "cancel",
        "logs",
        "events",
        "heartbeat",
        "drain",
        "status",
        "session",
        "hold",
        "unhold",
        "limits",
        "set_limits",
        "set_screen",
        "expect",
        "report",
        "reports",
        "wake_done",
        "fact",
        "fact_show",
        "clear",
        "orders",
        "order_run",
        "orders_approve",
        "alarm_test",
        "flow",
        "flow_edit",
        "receipt_put",
        "receipt_policy",
        "ack",
        "watch",
        "gate_ask",
        "gate_take",
        "gates",
        "sweep",
    ];

    /// The commands that change nothing; `reports` with `take` is not one of them.
    pub const READS: [&str; 14] = [
        "hello",
        "get",
        "list",
        "status",
        "logs",
        "events",
        "limits",
        "reports",
        "fact_show",
        "orders",
        "flow",
        "watch",
        "gates",
        "sweep",
    ];

    /// Commands that change something and that a process of an attempt may send all the same
    /// (protocol 4.19): neither of them answers a gate.
    pub const FOR_ATTEMPTS: [&str; 2] = ["gate_ask", "gate_take"];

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
            Command::Hold(_) => "hold",
            Command::Unhold(_) => "unhold",
            Command::Limits(_) => "limits",
            Command::SetLimits(_) => "set_limits",
            Command::SetScreen(_) => "set_screen",
            Command::Expect(_) => "expect",
            Command::Report(_) => "report",
            Command::Reports(_) => "reports",
            Command::WakeDone(_) => "wake_done",
            Command::Fact(_) => "fact",
            Command::FactShow(_) => "fact_show",
            Command::Clear(_) => "clear",
            Command::Orders(_) => "orders",
            Command::OrderRun(_) => "order_run",
            Command::OrdersApprove(_) => "orders_approve",
            Command::AlarmTest(_) => "alarm_test",
            Command::Flow(_) => "flow",
            Command::FlowEdit(_) => "flow_edit",
            Command::ReceiptPut(_) => "receipt_put",
            Command::ReceiptPolicy(_) => "receipt_policy",
            Command::Ack(_) => "ack",
            Command::Watch(_) => "watch",
            Command::GateAsk(_) => "gate_ask",
            Command::GateTake(_) => "gate_take",
            Command::Gates(_) => "gates",
            Command::Sweep(_) => "sweep",
        }
    }

    /// Parses `args` for `cmd`. Call only after the version check.
    pub fn parse(cmd: &str, args: &Value) -> Result<Command, CommandError> {
        if !Command::NAMES.contains(&cmd) {
            return Err(CommandError::UnknownCommand(cmd.to_string()));
        }
        if !args.is_object() {
            return Err(CommandError::ArgsNotObject);
        }
        let tagged = serde_json::json!({ "cmd": cmd, "args": args });
        // The text of `serde` quotes the value it refused, whole.
        serde_json::from_value(tagged)
            .map_err(|e| CommandError::BadArgs(format!("{cmd}: {}", clip(&e.to_string()))))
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
    /// Identity of the daemon database; a new value means event numbers started over.
    pub epoch: String,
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
    /// The run must start within this many seconds of `submitted_at`, else it ends `expired`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_within_s: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub silence_s: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slot: Option<SlotClass>,
    /// Higher starts first; equal priority keeps submit order. Default 0. A value outside
    /// `priority::K4` to `priority::K0` is taken as the nearer of the two.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<i32>,
    /// What the attempt needs of the machine; `claude`: the subscription, so it waits while
    /// that is at its limit (section 4.12).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub uses: Vec<String>,
    /// The service reports the outcome to the lead (section 4.10); with `uses` it does anyway.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub report: Option<bool>,
}

/// Input of the run: a file whose bytes go to stdin. Read at start, not at submit.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StdinRef {
    pub path: String,
}

/// Environment of the run on top of [`ENV_BASE`]. Names compare without regard to case.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct EnvSpec {
    /// Names copied from the daemon environment; a trailing `*` matches a prefix
    /// (a bare `*` is refused).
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

// ---------------------------------------------------------------- priority classes

/// The classes of the queue (engine-guide section 3): one key for runs and leases.
pub mod priority {
    /// Fix or revert a red main, merge ready work.
    pub const K0: i32 = 30;
    /// CI of a merge request on an approved commit, steward.
    pub const K1: i32 = 20;
    /// The final check of a head under review.
    pub const K2: i32 = 10;
    /// Work: the default.
    pub const K3: i32 = 0;
    /// Background.
    pub const K4: i32 = -10;

    /// The class a priority falls into: a value between two classes belongs to the lower one.
    pub fn class(priority: i32) -> &'static str {
        match priority {
            K0.. => "K0",
            K1.. => "K1",
            K2.. => "K2",
            K3.. => "K3",
            _ => "K4",
        }
    }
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_within_s: Option<u64>,
    pub silence_s: u64,
    /// As requested.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub uses: Vec<String>,
    /// Opaque digest of the request as sent (canonical JSON); equal means the same request.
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
    /// Current memory of the tree, while `running`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_mib: Option<u64>,
    /// Current process count of the tree, while `running`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub processes: Option<u32>,
    /// Current CPU of the tree in percent of the machine, while `running`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpu_percent: Option<u32>,
    pub log: LogInfo,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunState {
    Queued,
    /// Written to the database before the process is created; a daemon that starts and
    /// finds it marks the run `interrupted` / `daemon_restart`.
    Starting,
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
    /// The machine has `max_processes` processes or more, or a process start is too slow.
    MachinePressure,
    /// The daemon is draining; the run starts after the next daemon start.
    Draining,
    /// The run uses the subscription, and that is at its limit (section 4.12).
    SubscriptionLimit,
    /// The free heavy slots are reserved for priority 10 and above (`heavy_reserve`).
    HeavyReserved,
    /// A reason of a later version, met in its database.
    #[serde(other)]
    Unknown,
}

/// How a finished run ended. ghorc never repeats a run on its own.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Outcome {
    /// Exit code 0.
    Succeeded,
    /// Non-zero exit code.
    Failed { exit_code: i64 },
    /// The process could not be created. `message` is short and carries no paths.
    StartFailed { code: StartFailure, message: String },
    /// The run did not start within `start_within_s` of `submitted_at`; it never ran.
    Expired { start_within_s: u64 },
    /// The deadline passed; the tree was killed.
    TimedOut { timeout_s: u64 },
    /// `cancel` was called. `reason` is visible in events and on the board.
    Cancelled {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    /// A hard limit killed the tree; `ceiling` is in the unit of `limit`.
    Killed { limit: KillLimit, ceiling: u64 },
    /// The daemon stopped while the run was `starting` or `running`.
    Interrupted { reason: InterruptReason },
}

/// Why the process of a run could not be created.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StartFailure {
    /// `cmd[0]` is neither an existing absolute path nor found on the run's `PATH`.
    ProgramNotFound,
    /// `cmd[0]` is not an `.exe` file; for a `.cmd` or `.bat` call `cmd.exe /c` explicitly.
    BatchFile,
    /// `cwd` does not exist or is not a directory.
    CwdNotFound,
    /// The `stdin` file is missing or unreadable.
    StdinUnreadable,
    /// The system refused to create the process.
    CreateFailed,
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
    /// The run was `running`; its tree died with the daemon.
    DaemonStopped,
    /// The run was `starting`; the daemon cannot know whether a process was created.
    DaemonRestart,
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
    /// More runs matched than were returned (`limit`, or the 1 MiB frame).
    pub truncated: bool,
    /// Database identity; `as_of_seq` belongs to it.
    pub epoch: String,
    /// The figures behind `machine_pressure`; present only while the machine is under pressure.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub load: Option<Load>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CancelArgs {
    pub project: String,
    pub run_id: String,
    /// Up to 200 characters; visible in events and on the board, so no secrets.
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
    /// Return events with `seq > after`; 0 reads from the oldest stored and never expires.
    pub after: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    /// Epoch the cursor belongs to; another epoch of the daemon is `cursor_expired`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub epoch: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EventsResult {
    pub events: Vec<Event>,
    /// First stored `seq`; `latest_seq + 1` when nothing is stored.
    pub oldest_seq: u64,
    /// Last issued `seq`; 0 when none was ever issued.
    pub latest_seq: u64,
    pub epoch: String,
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
        /// The project of the session, when it has one.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project: Option<String>,
    },
    /// A report was stored (section 4.10); its text is not in the event.
    ReportReceived {
        session_id: String,
        project: String,
        state: ReportState,
    },
    /// A fact of the project was stored (section 4.11).
    FactReceived {
        id: String,
        project: String,
        branch: String,
        fact_kind: FactKind,
        state: String,
    },
    /// The ladder of a silent worker took a step (section 4.15); no text of the line.
    LadderStep {
        session_id: String,
        project: String,
        step: u32,
        action: LadderAction,
    },
    /// The owner gates (section 4.19). The reason of an ask is not in the events.
    GateAsked {
        id: String,
        project: String,
        gate: String,
        subject: String,
    },
    GateGranted {
        id: String,
        project: String,
        gate: String,
        subject: String,
    },
    GateRefused {
        id: String,
        project: String,
        gate: String,
        subject: String,
    },
    GateUsed {
        id: String,
        project: String,
        gate: String,
        subject: String,
    },
    /// An ask without an answer, or a grant without a take, whose time is over.
    GateExpired {
        id: String,
        project: String,
        gate: String,
        subject: String,
    },
    /// The sweep ended a process of a dead session (section 4.20). No command line.
    SweepKilled {
        pid: u32,
        image: String,
        session_id: String,
        rule: SweepRule,
    },
    /// An event of a later version, met in its database.
    #[serde(other)]
    Unknown,
}

/// What a step of the ladder did.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LadderAction {
    /// The line went into the pane.
    Nudge,
    /// Mode 1: the line that would have gone.
    Would,
    /// The `silent` report to the lead.
    Escalate,
    /// `ladder_max` steps are taken: no more until there is progress.
    Exhausted,
    /// The session made progress: the count starts over.
    Reset,
}

/// Where the ladder of a session stands, as `status` shows it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LadderInfo {
    /// Steps taken.
    pub step: u32,
    /// When the next step is due.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_at: Option<String>,
    pub state: LadderState,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LadderState {
    Waiting,
    /// Held: herdr fails, a subscription limit or a limit episode stands.
    Frozen,
    /// `silent` has gone to the lead; the steps go on.
    Escalated,
    Exhausted,
}

/// The limit episode: one for the machine (section 4.12).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EpisodeInfo {
    pub since: String,
    pub source: EpisodeSource,
    /// No `expect` passes before this moment; absent: the next one passes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_fresh_at: Option<String>,
}

/// What opened a limit episode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EpisodeSource {
    /// The limit of the subscription (a screen or a guess).
    Limit,
    /// Two sessions refused within 10 minutes.
    Sessions,
    /// One session refused twice with no turn that ended between them.
    Again,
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
    /// `stopping`: the engine exits on purpose; no `engine_heartbeat_missed` follows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<EngineReport>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EngineReport {
    Running,
    Stopping,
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

// ---------------------------------------------------------------- limits

/// The limits of the service that can be changed while it runs.
pub const LIMITS: [&str; 13] = [
    "slots",
    "heavy_slots",
    "heavy_reserve",
    "project_limit",
    "min_free_memory_mib",
    "max_processes",
    "max_spawn_ms",
    "orders",
    "ladder",
    "ladder_max",
    "run_reports",
    "flow",
    "sweep",
];
/// Largest `slots`.
pub const SLOTS_MAX: u32 = 256;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LimitsArgs {}

/// Name of `LIMITS` -> new value; a limit left out stays.
pub type SetLimitsArgs = BTreeMap<String, u64>;

/// Result of `limits` and `set_limits`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LimitsResult {
    /// The value in force of every name of `LIMITS`.
    pub limits: BTreeMap<String, Limit>,
    /// The largest `min_free_memory_mib`; absent when the machine does not tell.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_total_mib: Option<u64>,
    /// In words: a value in force that is accepted and still likely a mistake.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
    /// The settings of what the service presses on a screen (`set_screen`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screen: Option<ScreenSettings>,
}

// ---------------------------------------------------------------- screen actions

/// What the service may press on a screen (protocol 4.9). Kept by the service, never in the
/// files of a project: a session can change those.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ScreenSettings {
    /// Off: the service only says what it would press.
    pub screen_act: bool,
    /// Answer the warning of the bypass permissions mode.
    pub accept_bypass: bool,
    /// Folders whose trust question is answered; empty: none.
    pub trust_roots: Vec<String>,
    /// Versions of herdr whose screens the owner has checked: with any other one no key is
    /// pressed.
    #[serde(default = "herdr_verified")]
    pub herdr_verified: Vec<String>,
}

fn herdr_verified() -> Vec<String> {
    vec!["0.9.5".to_string()]
}

impl Default for ScreenSettings {
    fn default() -> Self {
        ScreenSettings {
            screen_act: true,
            accept_bypass: false,
            trust_roots: Vec::new(),
            herdr_verified: herdr_verified(),
        }
    }
}

/// A field left out stays.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct SetScreenArgs {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screen_act: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accept_bypass: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trust_roots: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub herdr_verified: Option<Vec<String>>,
}

// ---------------------------------------------------------------- holds

/// The one value of `uses`: the subscription of the machine.
pub const USES_CLAUDE: &str = "claude";

/// `clear`: what to let go of (sections 4.12 and 4.13).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ClearArgs {
    /// A guessed limit of the subscription; one read on a screen stays without `screen`.
    #[serde(default)]
    pub limit: bool,
    /// With `limit`: a limit read on a screen goes too.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub screen: bool,
    /// The next watch pass may apply what the fuse held back.
    #[serde(default)]
    pub probe: bool,
    /// A name in a storm.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storm: Option<String>,
    /// The pane of the caller; none: the console of the owner.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane: Option<String>,
}

/// What `clear` took away.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ClearResult {
    pub limit: bool,
    pub probe: bool,
    pub storm: bool,
    /// A limit episode was closed.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub episode: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubscriptionKind {
    Subscription,
}

/// The limit of the subscription that stands: one for the machine.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SubscriptionInfo {
    pub until: String,
    pub kind: SubscriptionKind,
    /// `screen` or `guess`.
    pub source: ResetSource,
}

/// herdr as the service sees it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HerdrInfo {
    /// Absent: the server of herdr has not told it yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub verified: bool,
    /// The first of the failures in a row, when there are enough of them to hold off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failing_since: Option<String>,
}

/// Longest `expect.ttl_s`, and the one taken when it is left out.
pub const EXPECT_TTL_MAX_S: u64 = 120;
pub const EXPECT_TTL_S: u64 = 60;

/// The one who starts a session in a pane asks the service to answer its known dialogs.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExpectArgs {
    pub pane: String,
    /// The folder the session starts in: the trust question must show it.
    pub cwd: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl_s: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExpectResult {
    /// The service stops watching the pane then.
    pub until: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExpectState {
    Watching,
    /// A dialog was answered; the session may still show another one.
    Answered,
    /// The time ran out with nothing answered.
    GaveUp,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExpectInfo {
    pub pane: String,
    pub title: String,
    pub state: ExpectState,
    /// The name of the last dialog seen.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dialog: Option<String>,
    /// With `screen_act` off: the keys that were not pressed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub would: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LimitKind {
    FiveHour,
    Weekly,
    Unknown,
}

/// Where `LimitInfo::until` comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResetSource {
    /// Read on the screen of the pane.
    Screen,
    /// Nothing on the screen: a set wait from the report of the limit.
    Hook,
    /// The screen shows the limit and its time did not parse: a set wait.
    Guess,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LimitState {
    Waiting,
    /// The continue line is on its way.
    Resuming,
    Resumed,
    /// The line may or may not have gone; it is not sent again.
    Unconfirmed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LimitInfo {
    pub until: String,
    pub kind: LimitKind,
    pub source: ResetSource,
    pub state: LimitState,
    /// With `screen_act` off: what was not pressed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub would: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Limit {
    pub value: u64,
    pub source: LimitSource,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LimitSource {
    Default,
    Saved,
    /// A start flag of the service: `set_limits` is refused.
    Flag,
}

// ---------------------------------------------------------------- status

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StatusArgs {}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StatusResult {
    pub daemon: DaemonInfo,
    /// CPU and memory of the whole machine.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine: Option<MachineInfo>,
    pub slots: Slots,
    pub runs: RunCounts,
    pub engines: Vec<EngineInfo>,
    pub alerts: Vec<Alert>,
    pub sessions: Vec<SessionInfo>,
    pub latest_seq: u64,
    pub epoch: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub load: Option<Load>,
    /// The second lines of handoff nudges that did not go at once, and the alert lines
    /// (section 4.5).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub nudge_lines: Vec<NudgeLine>,
    /// The panes watched for startup dialogs (`expect`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub expects: Vec<ExpectInfo>,
    /// The reports of the workers not taken yet and the wake without an outcome (section 4.10).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reports: Option<ReportsStatus>,
    /// What the facts of the branches say and how their reviews go (section 4.11).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reactions: Vec<ReactionInfo>,
    /// The limit of the subscription, while it stands (section 4.12).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<SubscriptionInfo>,
    /// Absent until the version of herdr is known or it fails (section 4.13).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub herdr: Option<HerdrInfo>,
    /// The orders of the projects the service has seen (section 4.14), at most 32.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub orders: Vec<OrderInfo>,
    /// The limit episode, while it is open (section 4.12).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub episode: Option<EpisodeInfo>,
    /// The flow of the stages, when a project has one or an item is kept (section 4.16).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flow: Option<FlowStatus>,
    /// The watch pass: when it last ran, and each rule of each project with an approved `watch`
    /// (section 4.18).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watch: Option<WatchResult>,
    /// Asks of the owner gates without an answer (section 4.19); absent: none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gates_open: Option<u32>,
    /// The sweep of the processes of dead sessions (section 4.20); absent: it is off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sweep: Option<SweepResult>,
    /// `true`: more sessions, alerts, heavy holders or nudge lines exist than are shown (the
    /// caps of section 4.4). Absent otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DaemonInfo {
    pub version: String,
    pub proto: u32,
    pub pid: u32,
    pub started_at: String,
    pub state: DaemonState,
    /// Daemon starts during the last 24 hours, this one included.
    pub restarts_24h: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MachineInfo {
    pub cpu_percent: u32,
    pub memory_used_mib: u64,
    pub memory_total_mib: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NudgeLineState {
    /// Tried again at every pass.
    Waiting,
    Sent,
    GaveUp,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NudgeLineKind {
    /// The second line of a handoff, after `/clear`.
    #[default]
    AfterClear,
    /// A `queue_stuck` or `engine_idle` alert.
    Alert,
    /// The line that wakes a lead for the reports of its workers.
    Report,
    /// The line that sends a failed CI check back to the session of the branch.
    Ci,
    /// The line of `alarm_test`: no alert stands behind it.
    Test,
}

/// A line of the service for one pane.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NudgeLine {
    #[serde(default)]
    pub kind: NudgeLineKind,
    pub pane: String,
    pub state: NudgeLineState,
    /// Passes that have tried it.
    pub tries: u32,
    /// Why the last try failed, at most 128 bytes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// When the last try was.
    pub at: String,
}

/// What the machine is loaded with, against the two limits of it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct Load {
    pub processes: u64,
    pub handles: u64,
    pub commit_percent: u64,
    /// The last process start measured, or how long one is awaited now.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spawn_ms: Option<u64>,
    /// The slowest start not yet followed by enough quick ones: it still counts.
    #[serde(skip)]
    pub held_ms: Option<u64>,
    /// Busy share of the processors, a mean over a minute; absent in the first minute.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpu_percent: Option<u64>,
    /// The paged and nonpaged pools of the kernel together.
    #[serde(default)]
    pub pool_mib: u64,
    #[serde(default)]
    pub max_cpu_percent: u64,
    /// The processor limit of priority 10 and above; `max_cpu_percent` is that of the rest.
    #[serde(default)]
    pub max_cpu_urgent_percent: u64,
    #[serde(default)]
    pub max_pool_mib: u64,
    /// The limits in force; 0: not checked.
    pub max_processes: u64,
    pub max_spawn_ms: u64,
    /// New attempts and leases wait.
    pub pressure: bool,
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
    /// Who holds it now; at most `total` entries, empty when free.
    pub holders: Vec<HeavyHolder>,
    /// The leases that wait for a slot, heavy or not, in the order they start in.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub waiting: Vec<WaitingLease>,
}

/// A heavy slot holder: a run (`project` + `run_id`) or a lease of `hold` (`label` + `key`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HeavyHolder {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    pub pid: u32,
    pub since: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RunCounts {
    pub queued: u32,
    pub starting: u32,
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
    /// The last heartbeat said `stopping`.
    Stopping,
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
    /// What the alarm command was told so far.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notified: Option<Notified>,
    /// Who has seen it (`ack`): no more repeats of this burn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acked: Option<Acked>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Acked {
    pub by: String,
    pub at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Notified {
    pub count: u32,
    pub last_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_exit_code: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AlertKind {
    /// A running run has had no output for `silence_s`.
    RunSilent,
    /// A run reached `processes_warn`.
    RunProcessesHigh,
    /// Queue ready and a slot free, yet nothing started for 60 s; not while draining.
    QueueStuck,
    /// Three heartbeat periods passed without a heartbeat (not after `stopping`).
    EngineHeartbeatMissed,
    /// Heartbeat reports ready work, while neither the daemon (queued, starting, running)
    /// nor the heartbeat (`running`) shows work of the project, for 10 min; not while draining.
    EngineIdle,
    /// The machine has been under pressure (`Load::pressure`) for about a minute.
    MachinePressure,
    /// A lead waits for its usage limit to reset.
    SessionLimited,
    /// A session being started shows a dialog the service does not answer.
    SessionDialog,
    /// Short runs in a row: a limit of the subscription is guessed.
    SubscriptionLimitGuess,
    /// A watch pass would take too many sessions for dead, and changes nothing.
    ProbeSuspect,
    /// The version of herdr is not one of `herdr_verified`: no key is pressed.
    HerdrUnverified,
    /// herdr has failed several times in a row.
    HerdrFailing,
    /// The same name is started again and again: it is refused.
    SpawnStorm,
    /// An order of a project failed three times in a row (section 4.14).
    OrderFailing,
    /// The orders of a project or their folder are not what was approved (section 4.14).
    OrdersChanged,
    /// A silent worker has had `ladder_max` nudges and no progress (section 4.15).
    LadderExhausted,
    /// The same name was started more than 5 times in an hour: `expect` is refused (4.13).
    SessionQuarantined,
    /// A limit episode is open (section 4.12).
    LimitEpisode,
    /// Workers of a project start and take no work (section 4.15).
    StartsIdle,
    /// Watch (section 4.18): no live `lead-*` session of a project.
    LeadMissing,
    /// Watch: no live `talk-*` session of a project.
    TalkMissing,
    /// Watch: a flow item has a would-be step and nothing moves it.
    FlowStalled,
    /// Watch: main has been red too long.
    MainRed,
    /// Watch: an item waits at the gate stage of the flow too long.
    MergeWaiting,
    /// Watch: an approved order has not run for two of its periods.
    OrderMissed,
    /// The flow started more than 12 actions of a project in 10 minutes: the project is paused
    /// until `flow resume` (section 4.16).
    FlowStorm,
    /// Watch: a metric of a probe is out of the bounds of `watch.slo`.
    Slo,
    /// An alarm command failed: alarms do not reach the owner.
    AlarmUndelivered,
    /// A kind of a later version, met in its database.
    #[serde(other)]
    Unknown,
}

// ---------------------------------------------------------------- watch, ack (section 4.18)

/// `watch` of `.claude/ghorc.json`: the thresholds of the watch pass, in seconds. It counts only
/// as `orders_approve` recorded it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct WatchConfig {
    /// `lead_missing`, `talk_missing`: no live session for this long.
    pub grace_s: u64,
    /// `flow_stalled`: a would-be step not taken for this long.
    pub flow_stalled_s: u64,
    /// `main_red`: main red for this long.
    pub main_red_s: u64,
    /// The second level of `main_red`.
    pub main_red_2_s: u64,
    /// `merge_waiting`: an item at the gate stage for this long.
    pub merge_waiting_s: u64,
    /// `order_missed`: no run for this many periods.
    pub order_missed_periods: u64,
    /// An alert of the watch nobody acked is told again this often.
    pub repeat_s: u64,
    /// `slo_<name>`: the bounds of the metrics the probes bring.
    #[serde(skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub slo: std::collections::BTreeMap<String, SloBound>,
}

impl Default for WatchConfig {
    fn default() -> Self {
        WatchConfig {
            grace_s: 180,
            flow_stalled_s: 600,
            main_red_s: 1800,
            main_red_2_s: 7200,
            merge_waiting_s: 2700,
            order_missed_periods: 2,
            repeat_s: 900,
            slo: Default::default(),
        }
    }
}

/// The bounds of one metric: it may not stay under `min` or over `max` for `for_s`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SloBound {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max: Option<f64>,
    #[serde(default)]
    pub for_s: u64,
}

// ---------------------------------------------------------------- owner gates

pub const GATE_MAX_BYTES: usize = 32;
pub const GATE_SUBJECT_MAX_BYTES: usize = 200;
pub const GATE_REASON_MAX_BYTES: usize = 300;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct GateAskArgs {
    pub project: String,
    pub gate: String,
    pub subject: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct GateTakeArgs {
    pub project: String,
    pub gate: String,
    pub subject: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct GatesArgs {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GateState {
    /// Asked, not answered.
    Open,
    /// The owner allowed it; good until `until`, once.
    Granted,
    Refused,
    /// The grant was taken.
    Used,
    /// No answer in 2 h, or no take in 30 min.
    Expired,
    /// The message to the owner did not go.
    Unsent,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GateInfo {
    pub id: String,
    pub project: String,
    pub gate: String,
    pub subject: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub state: GateState,
    pub asked_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answered_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub until: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub used_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GateAskResult {
    pub ask: GateInfo,
    /// `false`: an ask or a grant of the same gate and subject stood already; nothing was sent.
    pub created: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GateTakeResult {
    /// `true`: there was a grant and it is used now.
    pub taken: bool,
    /// The record used or the one that says why not; absent: none of this gate and subject.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ask: Option<GateInfo>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct GatesResult {
    /// The open asks first, then the newest; records of the last 24 h.
    pub gates: Vec<GateInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct AckArgs {
    pub alert_id: String,
    /// Who has seen it; absent: `cli`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AckResult {
    pub alert: Alert,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct WatchArgs {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct WatchResult {
    /// The last watch pass of the service; absent before the first one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_pass_at: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub projects: Vec<ProjectWatch>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProjectWatch {
    pub project: String,
    pub rules: Vec<WatchRule>,
}

/// One rule of a project. A rule with several subjects (items, orders, metrics) has one entry
/// for each that holds, and one `ok` entry when none does.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WatchRule {
    /// The id of its alert.
    pub id: String,
    pub state: RuleState,
    /// Since when its condition holds (`pending`, `firing`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since: Option<String>,
    /// Seconds for the rules of time; the number of the probe for `slo_<name>`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acked: Option<Acked>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuleState {
    Ok,
    /// The condition holds, not yet for its threshold.
    Pending,
    Firing,
    /// Nothing to judge by: a metric no probe has brought.
    NoData,
}

// ---------------------------------------------------------------- orders, order_run, orders_approve

/// One order of a project (section 4.14).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OrderInfo {
    pub project: String,
    pub name: String,
    /// `every 600s`, `at 10:00` or `on fact_received,...`.
    pub trigger: String,
    /// Absent for an order that waits for events.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_due: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_result: Option<String>,
    /// Failed runs in a row.
    pub failures: u32,
    /// `false`: the order waits for `orders_approve`.
    pub approved: bool,
}

/// One command `orders_approve` put on the list (section 4.14).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AllowedInfo {
    /// `order:<name>` or `review`.
    pub kind: String,
    pub argv: Vec<String>,
    /// The full path of the program that will be started.
    pub program: String,
    pub sha256: String,
    /// Files of the command that can be changed without administrator rights.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OrdersApproveArgs {
    pub project: String,
    /// The `list_hash` of `orders`: refused (`conflict`) when the file gives another one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expect: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OrdersArgs {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OrdersResult {
    pub orders: Vec<OrderInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
    /// The answer of `orders_approve` only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed: Option<Vec<AllowedInfo>>,
    /// Of `orders` with a `project`: SHA-256 of what an approval of its file would record.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub list_hash: Option<String>,
    /// The answer of `orders_approve` only: the `watch` it recorded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watch: Option<WatchConfig>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OrderRunArgs {
    pub project: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OrderRunResult {
    pub run_id: String,
}

// ---------------------------------------------------------------- flow, flow_edit

/// What `flow` shows (section 4.16); reads only.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct FlowArgs {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item: Option<String>,
    /// `items` (the default), `show`, `journal`, `diff` or `check`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub view: Option<String>,
    /// Lines of `journal` and `diff`: 50 when absent, at most 500.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

/// A change the lead or the owner makes to the flow of a project (section 4.16).
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct FlowEditArgs {
    pub project: String,
    /// `add`, `set`, `driver`, `mode`, `resume`, `release`, `claim` or `done`.
    pub op: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage: Option<String>,
    /// Of `set`: `active`, `done` or `failed`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    /// `lead` or `controller`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub driver: Option<String>,
    /// `shadow` or `act`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    /// Of `claim` and `done`: the pane of the caller; the claim is held by the session in it,
    /// never by one named (the CLI fills it always).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane: Option<String>,
    /// Of `claim`: the claim of `item` is held on, not taken.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub renew: bool,
    /// Of `done`: the generation of the claim, as `claim` gave it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
    /// Of `done`: the word of the result, and the head the worker pushed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_sha: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// One item of a flow, as `status` and `flow` show it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FlowItemInfo {
    pub project: String,
    pub item: String,
    pub branch: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub stage: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha: Option<String>,
    pub attempt: u32,
    pub driver: String,
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait_reason: Option<String>,
    /// When it entered its stage.
    pub since: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FlowProjectInfo {
    pub project: String,
    /// `shadow` or `act`.
    pub mode: String,
    /// Since when the main branch is red.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub main_red: Option<String>,
    pub cards_open: u32,
    /// The formula is not approved as it is, or is refused: nothing of it acts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waits: Option<String>,
}

/// `status.flow` (section 4.16).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FlowStatus {
    /// The limit `flow`: 0 off, 1 the shadow at most.
    pub limit: u64,
    pub projects: Vec<FlowProjectInfo>,
    /// At most 32.
    pub items: Vec<FlowItemInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
}

// ---------------------------------------------------------------- alarm_test

/// Types one test line into the panes of the lead and the companion of `project` (section 4.5).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AlarmTestArgs {
    pub project: String,
    /// Also call the alarm command.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub notify: bool,
}

/// A session the test line is queued for.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TestTarget {
    pub session_id: String,
    pub title: String,
    pub pane: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AlarmTestResult {
    pub line: String,
    /// Empty: no `lead-*` or `talk-*` session of the project has a pane, or `blocked`.
    pub sessions: Vec<TestTarget>,
    /// Why no line is typed at all.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked: Option<String>,
    /// Why `sessions` is empty when the line is not blocked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// The alarm command: `sent` (handed to it), `not_configured`, `failed` (its program is
    /// not found), `off` (no `notify`).
    pub notify: String,
}

// ---------------------------------------------------------------- fact, fact_show

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FactKind {
    Ci,
    Review,
}

/// What a project says about a branch head (section 4.11). The service asks no server itself.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FactArgs {
    pub project: String,
    pub branch: String,
    /// Without it the fact is stored and nothing follows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_sha: Option<String>,
    pub kind: FactKind,
    /// `ci`: `failed`, `passed`, `running`, `canceled`, `skipped`; `review`: `approved`,
    /// `changes_requested`.
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub log_file: Option<String>,
    /// `title` of the session that works on the branch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_title: Option<String>,
    /// A draft gets no reaction.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub draft: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FactResult {
    pub id: String,
    /// The same `(kind, branch, head_sha, check, state)` was stored already.
    pub repeated: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FactShowArgs {
    pub id: String,
}

/// A stored fact; `at` is when it arrived first.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FactInfo {
    pub id: String,
    pub at: String,
    #[serde(flatten)]
    pub fact: FactArgs,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewState {
    NeedsReview,
    Running,
    UpToDate,
    ChangesRequested,
}

/// One branch in `status.reactions`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReactionInfo {
    pub project: String,
    pub branch: String,
    pub head_sha: String,
    /// The state of the last CI fact of this head.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ci: Option<String>,
    pub review: ReviewState,
    /// Failed runs of `review_cmd` for this head; at 3 the service gives up.
    pub attempts: u32,
}

// ---------------------------------------------------------------- report, reports, wake done

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReportState {
    Checkpoint,
    NeedsInput,
    Stuck,
    Blocked,
    Done,
    Waiting,
    /// Set by the service, never by `report`: a worker stopped and said nothing for 10 min.
    Silent,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReportArgs {
    pub state: ReportState,
    pub text: String,
    /// The herdr or hc pane of the session; the CLI fills it from the environment.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReportResult {
    /// The same report of the same session was stored less than 15 min ago: nothing new.
    pub repeated: bool,
}

/// Whose reports: a project, or that of a pane or of a session; `reports` alone: all of them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReportsArgs {
    /// Marks the reports of the project taken and opens a wake.
    #[serde(default)]
    pub take: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReportInfo {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub project: String,
    pub state: ReportState,
    pub text: String,
    pub at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReportsResult {
    /// Oldest first, the ones not taken yet.
    pub reports: Vec<ReportInfo>,
    /// `true`: more than shown; with `take` only the shown ones are taken.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
}

/// What the lead did about a wake.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WakeOutcome {
    /// Nothing for the owner.
    Silent,
    /// One item of the next digest to the owner.
    Digest,
    /// A message to the owner now.
    Tell,
    /// The lead acted on the reports.
    Act,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WakeDoneArgs {
    pub outcome: WakeOutcome,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WakeDoneResult {
    pub project: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReportsStatus {
    /// Reports not taken that wake a lead.
    pub pending: u32,
    /// `checkpoint` and `waiting` ones not taken: they go with the next wake.
    pub held: u32,
    /// When a line to a lead is next due, by the filter; in the past while the lead works.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_wake_at: Option<String>,
    /// The oldest wake that has no outcome.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_wake: Option<OpenWake>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OpenWake {
    pub project: String,
    pub since: String,
    /// Set after 30 min without `wake done`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

// ---------------------------------------------------------------- session

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionArgs {
    pub session_id: String,
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// The herdr pane of the session (`HERDR_PANE_ID`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane: Option<String>,
    /// The hc terminal of the session (`HC_TERMINAL_ID`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal: Option<String>,
    pub status: SessionStatus,
    /// Hook event that produced the report, e.g. `PermissionRequest`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hook_event: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    /// The `claude.exe` of the session (section 4.20): its PID and creation time (Unix ms).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claude_pid: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claude_created_at: Option<u64>,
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
    /// Set by the daemon, never by a hook: no report for `session_ttl`.
    Lost,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionResult {}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionInfo {
    pub session_id: String,
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane: Option<String>,
    pub status: SessionStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hook_event: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    /// When `status` last changed.
    pub updated_at: String,
    /// When the last report of any kind arrived.
    pub last_seen: String,
    /// When the service last typed into the pane of this session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nudged_at: Option<String>,
    /// The usage limit this session is waiting out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<LimitInfo>,
    /// The ladder of this silent worker (section 4.15).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ladder: Option<LadderInfo>,
}

// ---------------------------------------------------------------- hold, unhold

/// Lease of a slot for a process the daemon did not start (a wrapped heavy command).
/// Repeating `hold` with the same `key` and the same fields is a poll.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HoldArgs {
    pub class: SlotClass,
    /// What the board shows, e.g. `cargo test`.
    pub label: String,
    /// The wrapper process itself; the lease ends when it dies.
    pub pid: u32,
    /// Creation time of `pid` in whole Unix milliseconds (FILETIME with the remainder cut off),
    /// so that a reused PID is not taken for the wrapper; compared exactly. Absent: the daemon
    /// reads it itself at `hold`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid_created_at: Option<u64>,
    /// Idempotency key of the lease, chosen by the wrapper.
    pub key: String,
    /// The class of the queue, `priority::K4` to `priority::K0`. Default 0 (`priority::K3`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<i32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HoldResult {
    pub lease: Lease,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Lease {
    pub key: String,
    pub class: SlotClass,
    pub label: String,
    pub pid: u32,
    /// Unix milliseconds, as sent or as read by the daemon.
    pub pid_created_at: u64,
    /// As asked; absent is 0.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub priority: i32,
    pub state: LeaseState,
    /// Present only while `waiting`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait_reason: Option<WaitReason>,
    pub requested_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub granted_at: Option<String>,
}

fn is_zero(n: &i32) -> bool {
    *n == 0
}

/// A lease that waits, as `status` shows it (section 4.6).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WaitingLease {
    pub key: String,
    pub class: SlotClass,
    pub label: String,
    /// As asked, and its class (`priority::class`).
    pub priority: i32,
    pub priority_class: String,
    /// What it ranks as now: `priority`, raised by its wait; and the class of that.
    pub rank: i32,
    pub rank_class: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait_reason: Option<WaitReason>,
    pub requested_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LeaseState {
    /// In the queue; ask again with the same key.
    Waiting,
    /// The slot is the wrapper's until `unhold` or its death.
    Held,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UnholdArgs {
    pub key: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UnholdResult {
    /// False: there was no lease with this key (already ended, or never held).
    pub unheld: bool,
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

// ---------------------------------------------------------------- sweep

/// `sweep` (section 4.20): reads only, never kills.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct SweepArgs {
    /// Also the processes of sessions recorded before 2.3.4: report only.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub orphans: bool,
}

/// Why a process is a candidate of the sweep.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SweepRule {
    /// A child of a recorded `claude.exe` whose PID names no process now.
    ClaudeGone,
    /// A child of a recorded `claude.exe` whose PID now names another, younger process.
    ClaudePidReused,
    /// A descendant of a candidate.
    Descendant,
}

/// A process the sweep would end (mode 1) or ends (mode 2).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SweepCandidate {
    pub pid: u32,
    pub image: String,
    pub age_s: u64,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub rule: SweepRule,
}

/// A process whose parent is gone, of an image MCP servers and scripts run as: report only.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SweepOrphan {
    pub pid: u32,
    pub image: String,
    pub age_s: u64,
    pub ppid: u32,
}

/// `sweep` and `status.sweep`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SweepResult {
    /// The limit `sweep`: 0 off, 1 report only, 2 kill.
    pub limit: u64,
    /// When the last pass ran.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_pass_at: Option<String>,
    /// At most 64, the oldest first.
    pub candidates: Vec<SweepCandidate>,
    /// Processes the passes of this start have ended.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub killed: Option<u64>,
    /// With `orphans` only; at most 256, the oldest first.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub orphans: Option<Vec<SweepOrphan>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
}
