//! Stand-in daemon: the whole protocol, state in memory, no processes started.
//!
//! A run "executes" by sleeping: `cmd = ["mock:sleep", "<seconds>"]` finishes with `succeeded`
//! after that many seconds (or `timed_out` when `timeout_s` is shorter). `["mock:sleep"]` is
//! zero seconds. A `.cmd`/`.bat` program ends at once with `start_failed` / `batch_file`, any
//! other program with `program_not_found`, a seconds value that is not an integer with
//! `create_failed`. Cancel of a running run takes effect at once. `starting` lasts no time
//! here: the mock creates no process.
//!
//! `hold` leases share the slots and the queue with runs; the mock does not watch the wrapper's
//! `pid`, a lease ends only with `unhold`. A `hold` without `pid_created_at` gets the request
//! time: the mock does not read process times.
//!
//! Time is an argument (`now_ms`, Unix milliseconds), so the state machine is testable without
//! waiting. Runs are finished lazily: every request first brings the state up to its own time,
//! stamping each change with the moment it was due.
//!
//! Failures for client tests are start options: `drop_reply` (execute a command, then close the
//! connection without answering, N times) and `proto` (announce another protocol version).

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{Value, json};

use crate::proto::*;
use crate::transport::{self, Incoming};

const MOCK_PROGRAM: &str = "mock:sleep";
const HEAVY_SLOTS: u32 = 1;
/// Room left in a frame for the envelope, the `id`, the scalar result fields and the newline.
const RESULT_BUDGET: usize = MAX_FRAME_BYTES - 4096;

#[derive(Debug, Clone)]
pub struct MockOptions {
    pub pipe: String,
    pub home: String,
    /// Machine slots: runs and leases that may hold a slot at the same time.
    pub slots: u32,
    /// How many events are kept; older ones fall out of the window.
    pub event_window: usize,
    /// Protocol version this daemon announces.
    pub proto: u32,
    /// Command name -> how many more replies to swallow.
    pub drop_reply: BTreeMap<String, u32>,
    /// Machine ceiling of `limits.memory_mib` (a daemon setting); above it `submit` is
    /// `invalid_request`. No ceiling by default.
    pub memory_ceiling_mib: u64,
}

impl Default for MockOptions {
    fn default() -> Self {
        MockOptions {
            pipe: transport::pipe_name(),
            home: "mock".to_string(),
            slots: 2,
            event_window: 1000,
            proto: PROTO,
            drop_reply: BTreeMap::new(),
            memory_ceiling_mib: u64::MAX,
        }
    }
}

struct Entry {
    rec: RunRecord,
    /// Arrival order shared with leases; breaks priority ties.
    order: u64,
    /// While queued: the moment the run expires (`start_within_s`).
    expire_at: Option<u64>,
    /// While running: when and how the run ends if nobody cancels it.
    end: Option<(u64, Outcome)>,
}

struct LeaseEntry {
    lease: Lease,
    order: u64,
}

/// One candidate of the shared queue.
#[derive(Clone, Copy)]
enum Item {
    Run(usize),
    Lease(usize),
}

struct Engine {
    engine: Option<String>,
    interval_s: u64,
    last_ms: u64,
    ready: u32,
    running: u32,
    stopping: bool,
}

struct Session {
    info: SessionInfo,
    last_ms: u64,
}

pub struct Mock {
    opts: MockOptions,
    started_ms: u64,
    epoch: String,
    runs: Vec<Entry>,
    leases: Vec<LeaseEntry>,
    /// Keys closed by `cancel` before any submit arrived: no run may ever take them.
    closed: BTreeSet<(String, String)>,
    next_order: u64,
    seq: u64,
    events: VecDeque<Event>,
    engines: BTreeMap<String, Engine>,
    sessions: BTreeMap<String, Session>,
    draining: bool,
    next_pid: u32,
}

type Failure = (Option<String>, ErrorBody);

fn invalid(message: impl Into<String>, field: &str) -> ErrorBody {
    ErrorBody::new(ErrorCode::InvalidRequest, message).with_details(json!({ "field": field }))
}

fn to_value<T: Serialize>(v: &T) -> Result<Value, ErrorBody> {
    serde_json::to_value(v).map_err(|e| ErrorBody::new(ErrorCode::Internal, e.to_string()))
}

/// How many leading items fit into one response frame; at least one, so a reader always
/// moves on (`docs/v2/protocol.md`, section 2).
fn fitting<T: Serialize>(items: &[T]) -> usize {
    let mut used = 0;
    for (n, item) in items.iter().enumerate() {
        used += serde_json::to_vec(item).map_or(0, |v| v.len()) + 1;
        if used > RESULT_BUDGET {
            return n.max(1);
        }
    }
    items.len()
}

/// Environment rules of section 5.2: a name is printable ASCII without `=` and compares
/// without regard to ASCII case, a bare `*` is refused, `GHORC_*` cannot be set, `ANTHROPIC*`
/// needs `allow_anthropic`, `set` holds at most 32 KiB.
fn check_env(env: Option<&EnvSpec>) -> Result<(), ErrorBody> {
    let Some(env) = env else { return Ok(()) };
    let allow = env.allow_anthropic == Some(true);
    for name in &env.inherit {
        let stem = name.strip_suffix('*').unwrap_or(name);
        if !env_name_ok(stem) || stem.contains('*') {
            return Err(invalid(
                format!(
                    "env.inherit: {:?} is not a name or NAME_* prefix (printable ASCII \
                     without =); a bare * is refused",
                    clip(name)
                ),
                "env.inherit",
            ));
        }
        let upper = stem.to_ascii_uppercase();
        if upper.starts_with(ENV_GHORC_PREFIX) {
            return Err(invalid(
                "env.inherit: GHORC_* is set by ghorc",
                "env.inherit",
            ));
        }
        if !name.ends_with('*') && upper.starts_with(ENV_ANTHROPIC_PREFIX) && !allow {
            return Err(invalid(
                format!("env.inherit: {} needs env.allow_anthropic", clip(name)),
                "env.inherit",
            ));
        }
    }
    let mut seen = BTreeSet::new();
    let mut bytes = 0;
    for (name, value) in &env.set {
        if !env_name_ok(name) {
            return Err(invalid(
                format!(
                    "env.set: {:?} is not a name (printable ASCII without =)",
                    clip(name)
                ),
                "env.set",
            ));
        }
        bytes += name.len() + value.len();
        let upper = name.to_ascii_uppercase();
        if !seen.insert(upper.clone()) {
            return Err(invalid(
                format!("env.set: {} given twice (names ignore case)", clip(name)),
                "env.set",
            ));
        }
        if upper.starts_with(ENV_GHORC_PREFIX) {
            return Err(invalid("env.set: GHORC_* is set by ghorc", "env.set"));
        }
        if upper.starts_with(ENV_ANTHROPIC_PREFIX) && !allow {
            return Err(invalid(
                format!("env.set: {} needs env.allow_anthropic", clip(name)),
                "env.set",
            ));
        }
    }
    if bytes > defaults::ENV_SET_MAX_BYTES {
        return Err(invalid(
            format!(
                "env.set: {bytes} bytes of names and values, at most {}",
                defaults::ENV_SET_MAX_BYTES
            ),
            "env.set",
        ));
    }
    Ok(())
}

/// Size caps of section 5.1: the record of the largest accepted request fits into a frame.
fn check_sizes(req: &RunRequest) -> Result<(), ErrorBody> {
    let over = |field: &str, size: usize, max: usize, unit: &str| {
        invalid(format!("{field} is {size} {unit}, at most {max}"), field)
    };
    if req.project.len() > defaults::PROJECT_MAX_BYTES {
        let n = req.project.len();
        return Err(over("project", n, defaults::PROJECT_MAX_BYTES, "bytes"));
    }
    if req.run_id.len() > defaults::RUN_ID_MAX_BYTES {
        let n = req.run_id.len();
        return Err(over("run_id", n, defaults::RUN_ID_MAX_BYTES, "bytes"));
    }
    if let Some(task) = &req.task
        && task.len() > defaults::TASK_MAX_BYTES
    {
        return Err(over("task", task.len(), defaults::TASK_MAX_BYTES, "bytes"));
    }
    // The terminating null counts, as for CreateProcess.
    let line = command_line(&req.cmd).encode_utf16().count() + 1;
    if line > defaults::CMD_LINE_MAX_UNITS {
        let max = defaults::CMD_LINE_MAX_UNITS;
        return Err(over("cmd", line, max, "UTF-16 units as a command line"));
    }
    let cwd = req.cwd.encode_utf16().count();
    if cwd > defaults::CWD_MAX_UNITS {
        return Err(over("cwd", cwd, defaults::CWD_MAX_UNITS, "UTF-16 units"));
    }
    Ok(())
}

/// A string cap in UTF-8 bytes (section 4): over it is `invalid_request` naming the field.
fn check_bytes(field: &str, text: &str, max: usize) -> Result<(), ErrorBody> {
    if text.len() > max {
        return Err(invalid(
            format!("{field} is {} bytes, at most {max}", text.len()),
            field,
        ));
    }
    Ok(())
}

/// A key over the `submit` caps cannot exist: `get`, `cancel` and `logs` refuse it before the
/// lookup, so `cancel` never closes it.
fn check_key(project: &str, run_id: &str) -> Result<(), ErrorBody> {
    check_bytes("project", project, defaults::PROJECT_MAX_BYTES)?;
    check_bytes("run_id", run_id, defaults::RUN_ID_MAX_BYTES)
}

fn check_interval(interval_s: u64) -> Result<(), ErrorBody> {
    let (min, max) = (
        defaults::HEARTBEAT_INTERVAL_MIN_S,
        defaults::HEARTBEAT_INTERVAL_MAX_S,
    );
    if !(min..=max).contains(&interval_s) {
        return Err(invalid(
            format!("interval_s is {interval_s}, from {min} to {max}"),
            "interval_s",
        ));
    }
    Ok(())
}

fn check_session(a: &SessionArgs) -> Result<(), ErrorBody> {
    check_bytes("session_id", &a.session_id, defaults::SESSION_ID_MAX_BYTES)?;
    check_bytes("cwd", &a.cwd, defaults::SESSION_CWD_MAX_BYTES)?;
    if let Some(project) = &a.project {
        check_bytes("project", project, defaults::PROJECT_MAX_BYTES)?;
    }
    if let Some(hook_event) = &a.hook_event {
        check_bytes("hook_event", hook_event, defaults::HOOK_EVENT_MAX_BYTES)?;
    }
    if let Some(message) = &a.message {
        check_bytes("message", message, defaults::SESSION_MESSAGE_MAX_BYTES)?;
    }
    Ok(())
}

/// The first `max` items; `true` when some were left out.
fn capped<T>(mut items: Vec<T>, max: usize) -> (Vec<T>, bool) {
    let cut = items.len() > max;
    items.truncate(max);
    (items, cut)
}

impl Mock {
    pub fn new(opts: MockOptions, now_ms: u64) -> Mock {
        let epoch = format!("mock-{now_ms:x}-{:x}", std::process::id());
        Mock {
            opts,
            started_ms: now_ms,
            epoch,
            runs: Vec::new(),
            leases: Vec::new(),
            closed: BTreeSet::new(),
            next_order: 0,
            seq: 0,
            events: VecDeque::new(),
            engines: BTreeMap::new(),
            sessions: BTreeMap::new(),
            draining: false,
            next_pid: 40_000,
        }
    }

    /// Answer to a request frame that was over the size limit.
    pub fn too_large(&self) -> Vec<u8> {
        let e = invalid("frame is over 1 MiB", "frame");
        self.encode(Response::<Value>::failure(None, e))
    }

    /// Handles one request frame at `now_ms`. `None`: the command ran, but the connection is
    /// to be closed without an answer (`drop_reply`).
    pub fn handle(&mut self, now_ms: u64, frame: &[u8]) -> Option<Vec<u8>> {
        self.advance(now_ms);
        let (id, command, args) = match self.parse(frame) {
            Ok(parsed) => parsed,
            Err((id, e)) => return Some(self.encode(Response::<Value>::failure(id, e))),
        };
        let name = command.name();
        let response = match self.execute(now_ms, command, &args) {
            Ok(result) => Response::success(id, result),
            Err(e) => Response::failure(Some(id), e),
        };
        if let Some(left) = self.opts.drop_reply.get_mut(name)
            && *left > 0
        {
            *left -= 1;
            return None;
        }
        Some(self.encode(response))
    }

    fn encode(&self, mut response: Response<Value>) -> Vec<u8> {
        response.proto = self.opts.proto;
        serde_json::to_vec(&response).expect("response serializes")
    }

    /// Raw envelope first (section 2.1), then the version (section 3), then `args`.
    fn parse(&self, frame: &[u8]) -> Result<(String, Command, Value), Failure> {
        let v: Value = serde_json::from_slice(frame)
            .map_err(|e| (None, invalid(format!("not JSON: {e}"), "frame")))?;
        let obj = v
            .as_object()
            .ok_or((None, invalid("frame is not an object", "frame")))?;
        let id = match obj.get("id").and_then(Value::as_str) {
            Some(id) if (1..=64).contains(&id.chars().count()) => id.to_string(),
            _ => {
                return Err((
                    None,
                    invalid("id must be a string of 1-64 characters", "id"),
                ));
            }
        };
        let fail = |e: ErrorBody| (Some(id.clone()), e);
        let proto = obj
            .get("proto")
            .and_then(Value::as_u64)
            .ok_or_else(|| fail(invalid("proto must be an integer", "proto")))?;
        let cmd = obj
            .get("cmd")
            .and_then(Value::as_str)
            .ok_or_else(|| fail(invalid("cmd must be a string", "cmd")))?;
        // The envelope is the same in every version, `cmd` and `args` belong to one: another
        // version is refused before they are looked at; `hello` answers any version.
        if proto != u64::from(self.opts.proto) && cmd != "hello" {
            let e = ErrorBody::new(
                ErrorCode::VersionMismatch,
                format!(
                    "client speaks proto {proto}, daemon speaks proto {}; retry after the update",
                    self.opts.proto
                ),
            )
            .with_details(json!({ "client_proto": proto, "daemon_proto": self.opts.proto }));
            return Err(fail(e));
        }
        let args = obj.get("args").cloned().unwrap_or(Value::Null);
        let command = Command::parse(cmd, &args).map_err(|e| {
            let field = match e {
                CommandError::UnknownCommand(_) => "cmd",
                CommandError::ArgsNotObject | CommandError::BadArgs(_) => "args",
            };
            fail(invalid(e.to_string(), field))
        })?;
        Ok((id.clone(), command, args))
    }

    fn execute(&mut self, now: u64, command: Command, args: &Value) -> Result<Value, ErrorBody> {
        match command {
            Command::Hello(_) => to_value(&HelloResult {
                proto: self.opts.proto,
                daemon_version: crate::VERSION.to_string(),
                pid: std::process::id(),
                started_at: rfc3339(self.started_ms),
                state: self.state(),
                home: self.opts.home.clone(),
                pipe: self.opts.pipe.clone(),
                epoch: self.epoch.clone(),
            }),
            Command::Submit(req) => self.submit(now, req, args),
            Command::Get(r) => {
                check_key(&r.project, &r.run_id)?;
                let i = self.find(&r.project, &r.run_id)?;
                to_value(&RunResult {
                    run: self.runs[i].rec.clone(),
                })
            }
            Command::List(a) => self.list(a),
            Command::Cancel(a) => self.cancel(now, a),
            Command::Logs(a) => self.logs(a),
            Command::Events(a) => self.events(a),
            Command::Heartbeat(a) => {
                check_bytes("project", &a.project, defaults::PROJECT_MAX_BYTES)?;
                if let Some(engine) = &a.engine {
                    check_bytes("engine", engine, defaults::ENGINE_MAX_BYTES)?;
                }
                check_interval(a.interval_s)?;
                if !self.engines.contains_key(&a.project)
                    && self.engines.len() >= defaults::ENGINES_MAX
                {
                    return Err(invalid(
                        format!(
                            "project: {} heartbeat records are kept already",
                            defaults::ENGINES_MAX
                        ),
                        "project",
                    ));
                }
                self.engines.insert(
                    a.project,
                    Engine {
                        engine: a.engine,
                        interval_s: a.interval_s,
                        last_ms: now,
                        ready: a.ready,
                        running: a.running,
                        stopping: a.state == Some(EngineReport::Stopping),
                    },
                );
                to_value(&HeartbeatResult {
                    received_at: rfc3339(now),
                })
            }
            Command::Drain(_) => {
                if !self.draining {
                    self.draining = true;
                    self.emit(
                        now,
                        EventBody::DaemonState {
                            state: DaemonState::Draining,
                        },
                    );
                    self.schedule(now);
                }
                to_value(&DrainResult {
                    state: self.state(),
                    running: self.count(RunState::Running),
                    queued: self.count(RunState::Queued),
                })
            }
            Command::Status(_) => self.status(now),
            Command::Session(a) => self.session(now, a),
            Command::Hold(a) => self.hold(now, a),
            Command::Unhold(a) => {
                let before = self.leases.len();
                self.leases.retain(|l| l.lease.key != a.key);
                let unheld = self.leases.len() < before;
                if unheld {
                    self.schedule(now);
                    self.advance(now);
                }
                to_value(&UnholdResult { unheld })
            }
        }
    }

    // ------------------------------------------------------------ state helpers

    fn state(&self) -> DaemonState {
        if self.draining {
            DaemonState::Draining
        } else {
            DaemonState::Running
        }
    }

    fn count(&self, state: RunState) -> u32 {
        self.runs.iter().filter(|e| e.rec.state == state).count() as u32
    }

    fn find(&self, project: &str, run_id: &str) -> Result<usize, ErrorBody> {
        self.runs
            .iter()
            .position(|e| e.rec.project == project && e.rec.run_id == run_id)
            .ok_or_else(|| {
                ErrorBody::new(ErrorCode::NotFound, format!("no run {project}/{run_id}"))
                    .with_details(json!({ "project": project, "run_id": run_id }))
            })
    }

    fn emit(&mut self, now: u64, body: EventBody) {
        self.seq += 1;
        self.events.push_back(Event {
            seq: self.seq,
            at: rfc3339(now),
            body,
        });
        while self.events.len() > self.opts.event_window.max(1) {
            self.events.pop_front();
        }
    }

    /// First stored `seq`; one past the last one when nothing is stored yet.
    fn oldest_seq(&self) -> u64 {
        self.events.front().map_or(self.seq + 1, |e| e.seq)
    }

    fn take_order(&mut self) -> u64 {
        self.next_order += 1;
        self.next_order
    }

    // ------------------------------------------------------------ scheduling

    /// Finishes every run whose time has come and expires every queued run whose
    /// `start_within_s` passed, in time order, starting queued work as slots free.
    fn advance(&mut self, now: u64) {
        // A session `lost` for SESSION_LOST_KEEP_S is gone (section 4.5).
        let keep_ms = (defaults::SESSION_TTL_S + defaults::SESSION_LOST_KEEP_S) * 1000;
        self.sessions
            .retain(|_, s| now.saturating_sub(s.last_ms) <= keep_ms);
        // So is a heartbeat record left in `stopping` (section 4.3).
        let keep_ms = defaults::ENGINE_STOPPING_KEEP_S * 1000;
        self.engines
            .retain(|_, e| !e.stopping || now.saturating_sub(e.last_ms) <= keep_ms);
        loop {
            let ends = self
                .runs
                .iter()
                .enumerate()
                .filter_map(|(i, e)| e.end.as_ref().map(|(at, _)| (*at, e.order, i)));
            let expiries = self.runs.iter().enumerate().filter_map(|(i, e)| {
                (e.rec.state == RunState::Queued)
                    .then_some(e.expire_at)
                    .flatten()
                    .map(|at| (at, e.order, i))
            });
            let due = ends.chain(expiries).filter(|(at, _, _)| *at <= now).min();
            let Some((at, _, i)) = due else { break };
            let outcome = match self.runs[i].end.take() {
                Some((_, outcome)) => outcome,
                None => Outcome::Expired {
                    start_within_s: self.runs[i].rec.start_within_s.unwrap_or(0),
                },
            };
            self.finish(i, at, outcome);
            self.schedule(at);
        }
    }

    /// Slots in use: runs `starting` or `running`, and held leases. Second value: heavy ones.
    fn used(&self) -> (u32, u32) {
        let runs = self
            .runs
            .iter()
            .filter(|e| matches!(e.rec.state, RunState::Starting | RunState::Running))
            .map(|e| e.rec.slot);
        let leases = self
            .leases
            .iter()
            .filter(|l| l.lease.state == LeaseState::Held)
            .map(|l| l.lease.class);
        let classes: Vec<SlotClass> = runs.chain(leases).collect();
        let heavy = classes.iter().filter(|c| **c == SlotClass::Heavy).count();
        (classes.len() as u32, heavy as u32)
    }

    /// Queued runs and waiting leases in start order: priority first (a lease has 0), then
    /// arrival.
    fn queue(&self) -> Vec<Item> {
        let mut q: Vec<(i32, u64, Item)> = Vec::new();
        for (i, e) in self.runs.iter().enumerate() {
            if e.rec.state == RunState::Queued {
                q.push((e.rec.priority, e.order, Item::Run(i)));
            }
        }
        for (j, l) in self.leases.iter().enumerate() {
            if l.lease.state == LeaseState::Waiting {
                q.push((0, l.order, Item::Lease(j)));
            }
        }
        q.sort_by_key(|(priority, order, _)| (std::cmp::Reverse(*priority), *order));
        q.into_iter().map(|(_, _, item)| item).collect()
    }

    fn class_of(&self, item: Item) -> SlotClass {
        match item {
            Item::Run(i) => self.runs[i].rec.slot,
            Item::Lease(j) => self.leases[j].lease.class,
        }
    }

    /// Starts queued work while slots allow, then records why the rest waits. `run_queued`
    /// goes out only for a run that is still queued after this pass.
    fn schedule(&mut self, now: u64) {
        while !self.draining {
            let (used, heavy) = self.used();
            if used >= self.opts.slots {
                break;
            }
            let pick = self.queue().into_iter().find(|&item| {
                let heavy_ok = self.class_of(item) != SlotClass::Heavy || heavy < HEAVY_SLOTS;
                let in_time = match item {
                    Item::Run(i) => self.runs[i].expire_at.is_none_or(|at| now < at),
                    Item::Lease(_) => true,
                };
                heavy_ok && in_time
            });
            match pick {
                Some(Item::Run(i)) => self.start(i, now),
                Some(Item::Lease(j)) => {
                    let lease = &mut self.leases[j].lease;
                    lease.state = LeaseState::Held;
                    lease.wait_reason = None;
                    lease.granted_at = Some(rfc3339(now));
                }
                None => break,
            }
        }
        let (used, heavy) = self.used();
        let machine_full = used >= self.opts.slots;
        for item in self.queue() {
            let reason = if self.draining {
                WaitReason::Draining
            } else if machine_full {
                WaitReason::MachineSlots
            } else if self.class_of(item) == SlotClass::Heavy && heavy >= HEAVY_SLOTS {
                WaitReason::HeavySlot
            } else {
                WaitReason::MachineSlots
            };
            match item {
                Item::Lease(j) => self.leases[j].lease.wait_reason = Some(reason),
                Item::Run(i) => {
                    let first_time = self.runs[i].rec.wait_reason.is_none();
                    self.runs[i].rec.wait_reason = Some(reason);
                    if first_time {
                        let rec = &self.runs[i].rec;
                        let body = EventBody::RunQueued {
                            project: rec.project.clone(),
                            run_id: rec.run_id.clone(),
                            task: rec.task.clone(),
                            wait_reason: reason,
                        };
                        self.emit(now, body);
                    }
                }
            }
        }
    }

    /// How a run of this `cmd` behaves: seconds of sleep, or why it cannot start. Messages
    /// carry no paths (section 5.4).
    fn plan(cmd: &[String]) -> Result<u64, (StartFailure, String)> {
        let program = cmd.first().map(String::as_str).unwrap_or("");
        let lower = program.to_ascii_lowercase();
        if lower.ends_with(".cmd") || lower.ends_with(".bat") {
            return Err((
                StartFailure::BatchFile,
                "batch files are not started directly; call cmd.exe /c".to_string(),
            ));
        }
        if program != MOCK_PROGRAM {
            return Err((
                StartFailure::ProgramNotFound,
                format!("program not found (the mock server only runs {MOCK_PROGRAM})"),
            ));
        }
        match cmd.get(1) {
            None => Ok(0),
            Some(s) => s.parse::<u64>().map_err(|_| {
                (
                    StartFailure::CreateFailed,
                    format!("{MOCK_PROGRAM}: seconds must be an integer"),
                )
            }),
        }
    }

    /// `queued` -> `starting` -> `running`; the mock creates no process, so `starting` is
    /// passed in the same instant.
    fn start(&mut self, i: usize, now: u64) {
        self.runs[i].expire_at = None;
        match Self::plan(&self.runs[i].rec.cmd) {
            Err((code, message)) => self.finish(i, now, Outcome::StartFailed { code, message }),
            Ok(sleep_s) => {
                self.next_pid += 1;
                let pid = self.next_pid;
                let rec = &mut self.runs[i].rec;
                let timeout_s = rec.timeout_s;
                rec.state = RunState::Running;
                rec.wait_reason = None;
                rec.started_at = Some(rfc3339(now));
                let deadline = rfc3339(later(now, timeout_s));
                rec.deadline_at = Some(deadline.clone());
                rec.pid = Some(pid);
                let (secs, outcome) = if sleep_s <= timeout_s {
                    (sleep_s, Outcome::Succeeded)
                } else {
                    (timeout_s, Outcome::TimedOut { timeout_s })
                };
                let body = EventBody::RunStarted {
                    project: rec.project.clone(),
                    run_id: rec.run_id.clone(),
                    pid,
                    deadline_at: deadline,
                };
                self.runs[i].end = Some((later(now, secs), outcome));
                self.emit(now, body);
            }
        }
    }

    fn finish(&mut self, i: usize, at: u64, outcome: Outcome) {
        let rec = &mut self.runs[i].rec;
        rec.state = RunState::Finished;
        rec.wait_reason = None;
        rec.finished_at = Some(rfc3339(at));
        rec.outcome = Some(outcome.clone());
        let body = EventBody::RunFinished {
            project: rec.project.clone(),
            run_id: rec.run_id.clone(),
            outcome,
        };
        self.runs[i].end = None;
        self.runs[i].expire_at = None;
        self.emit(at, body);
    }

    // ------------------------------------------------------------ commands

    /// Order (section 5.3): the key first, then the checks of the request and of the daemon
    /// settings. A stored key answers as before even after a setting (a machine ceiling) was
    /// lowered between a lost answer and its repeat, and while draining.
    fn submit(&mut self, now: u64, req: RunRequest, raw: &Value) -> Result<Value, ErrorBody> {
        let fingerprint = fingerprint(raw);
        let key = (req.project.clone(), req.run_id.clone());
        if self.closed.contains(&key) {
            return Err(ErrorBody::new(
                ErrorCode::Conflict,
                format!(
                    "{}/{} was closed by cancel before it arrived; use a new run_id",
                    req.project, req.run_id
                ),
            )
            .with_details(json!({ "project": key.0, "run_id": key.1, "closed": true })));
        }
        if let Some(i) = self
            .runs
            .iter()
            .position(|e| e.rec.project == req.project && e.rec.run_id == req.run_id)
        {
            let stored = &self.runs[i].rec;
            if stored.fingerprint != fingerprint {
                return Err(ErrorBody::new(
                    ErrorCode::Conflict,
                    format!(
                        "{}/{} exists with a different request; use a new run_id",
                        req.project, req.run_id
                    ),
                )
                .with_details(json!({
                    "project": stored.project,
                    "run_id": stored.run_id,
                    "fingerprint": stored.fingerprint,
                })));
            }
            return to_value(&SubmitResult {
                created: false,
                run: stored.clone(),
            });
        }
        if req.project.is_empty() {
            return Err(invalid("project is empty", "project"));
        }
        if req.run_id.is_empty() {
            return Err(invalid("run_id is empty", "run_id"));
        }
        if req.cmd.is_empty() || req.cmd[0].is_empty() {
            return Err(invalid("cmd is empty", "cmd"));
        }
        if !std::path::Path::new(&req.cwd).is_absolute() {
            return Err(invalid("cwd must be an absolute path", "cwd"));
        }
        if req.start_within_s == Some(0) {
            return Err(invalid(
                "start_within_s must be at least 1",
                "start_within_s",
            ));
        }
        check_sizes(&req)?;
        check_env(req.env.as_ref())?;
        if let Some(mib) = req.limits.as_ref().and_then(|l| l.memory_mib)
            && mib > self.opts.memory_ceiling_mib
        {
            return Err(invalid(
                format!(
                    "limits.memory_mib {mib} is above the machine ceiling {}",
                    self.opts.memory_ceiling_mib
                ),
                "limits.memory_mib",
            ));
        }
        if self.draining {
            return Err(
                ErrorBody::new(ErrorCode::Draining, "daemon is draining").with_details(json!({
                    "running": self.count(RunState::Running),
                    "queued": self.count(RunState::Queued),
                })),
            );
        }
        let rec = RunRecord {
            project: req.project,
            run_id: req.run_id,
            task: req.task,
            cmd: req.cmd,
            cwd: req.cwd,
            slot: req.slot.unwrap_or_default(),
            priority: req.priority.unwrap_or(0),
            limits: req.limits.unwrap_or_default().effective(),
            timeout_s: req.timeout_s,
            start_within_s: req.start_within_s,
            silence_s: req.silence_s.unwrap_or(defaults::SILENCE_S),
            fingerprint,
            state: RunState::Queued,
            wait_reason: None,
            silent: false,
            silent_since: None,
            outcome: None,
            submitted_at: rfc3339(now),
            started_at: None,
            deadline_at: None,
            finished_at: None,
            cancel_requested_at: None,
            pid: None,
            peak_memory_mib: None,
            peak_processes: None,
            memory_mib: None,
            processes: None,
            cpu_percent: None,
            log: LogInfo {
                stdout_bytes: 0,
                stderr_bytes: 0,
                truncated: false,
            },
        };
        let order = self.take_order();
        let index = self.runs.len();
        self.runs.push(Entry {
            rec,
            order,
            expire_at: req.start_within_s.map(|s| later(now, s)),
            end: None,
        });
        self.schedule(now);
        self.advance(now);
        to_value(&SubmitResult {
            created: true,
            run: self.runs[index].rec.clone(),
        })
    }

    fn list(&self, a: ListArgs) -> Result<Value, ErrorBody> {
        // Above the maximum is clamped, not refused (section 4.1).
        let limit = a
            .limit
            .unwrap_or(defaults::LIST_LIMIT)
            .min(defaults::LIST_LIMIT_MAX) as usize;
        let mut matching = self
            .runs
            .iter()
            .rev()
            .map(|e| &e.rec)
            .filter(|r| a.project.as_ref().is_none_or(|p| &r.project == p))
            .filter(|r| a.states.as_ref().is_none_or(|s| s.contains(&r.state)));
        let mut runs: Vec<RunRecord> = matching.by_ref().take(limit).cloned().collect();
        let mut truncated = matching.next().is_some();
        let fit = fitting(&runs);
        if fit < runs.len() {
            runs.truncate(fit);
            truncated = true;
        }
        to_value(&ListResult {
            runs,
            as_of_seq: self.seq,
            truncated,
            epoch: self.epoch.clone(),
        })
    }

    fn cancel(&mut self, now: u64, a: CancelArgs) -> Result<Value, ErrorBody> {
        check_key(&a.project, &a.run_id)?;
        if a.reason
            .as_ref()
            .is_some_and(|r| r.chars().count() > defaults::CANCEL_REASON_MAX_CHARS)
        {
            return Err(invalid("reason is over 200 characters", "reason"));
        }
        let i = match self.find(&a.project, &a.run_id) {
            Ok(i) => i,
            Err(e) => {
                // The key is closed: a submit that arrives later gets `conflict` (section 10).
                self.closed.insert((a.project, a.run_id));
                return Err(e);
            }
        };
        let outcome = Outcome::Cancelled { reason: a.reason };
        match self.runs[i].rec.state {
            RunState::Finished => {}
            RunState::Queued => {
                self.finish(i, now, outcome);
                self.schedule(now);
            }
            RunState::Starting | RunState::Running => {
                self.runs[i].rec.cancel_requested_at = Some(rfc3339(now));
                let body = EventBody::RunCancelRequested {
                    project: a.project,
                    run_id: a.run_id,
                };
                self.emit(now, body);
                self.finish(i, now, outcome);
                self.schedule(now);
                self.advance(now);
            }
        }
        to_value(&RunResult {
            run: self.runs[i].rec.clone(),
        })
    }

    fn logs(&self, a: LogsArgs) -> Result<Value, ErrorBody> {
        if a.offset.is_some() && a.tail_bytes.is_some() {
            return Err(invalid(
                "offset and tail_bytes exclude each other",
                "tail_bytes",
            ));
        }
        check_key(&a.project, &a.run_id)?;
        let i = self.find(&a.project, &a.run_id)?;
        let stream = a.stream.unwrap_or_default();
        let name = match stream {
            LogStream::Stdout => "stdout",
            LogStream::Stderr => "stderr",
        };
        // The mock runs nothing, so a log is always empty.
        to_value(&LogsResult {
            stream,
            path: format!("mock://{}/{}/{name}.log", a.project, a.run_id),
            offset: 0,
            next_offset: 0,
            size: 0,
            data: String::new(),
            truncated: false,
            complete: self.runs[i].rec.state == RunState::Finished,
        })
    }

    fn events(&self, a: EventsArgs) -> Result<Value, ErrorBody> {
        let (oldest, latest) = (self.oldest_seq(), self.seq);
        // `after: 0` reads from the oldest stored event and never expires (section 6); any
        // other cursor must lie inside the window of this epoch.
        let other_epoch = a.epoch.as_ref().is_some_and(|e| *e != self.epoch);
        if other_epoch || (a.after != 0 && (a.after.saturating_add(1) < oldest || a.after > latest))
        {
            return Err(ErrorBody::new(
                ErrorCode::CursorExpired,
                format!(
                    "events after {} are no longer stored; rebuild with list, then read events from as_of_seq",
                    a.after
                ),
            )
            .with_details(json!({ "oldest_seq": oldest, "latest_seq": latest, "epoch": self.epoch })));
        }
        let limit = a
            .limit
            .unwrap_or(defaults::EVENTS_LIMIT)
            .min(defaults::EVENTS_LIMIT_MAX) as usize;
        let mut events: Vec<Event> = self
            .events
            .iter()
            .filter(|e| e.seq > a.after)
            .take(limit)
            .cloned()
            .collect();
        events.truncate(fitting(&events));
        to_value(&EventsResult {
            events,
            oldest_seq: oldest,
            latest_seq: latest,
            epoch: self.epoch.clone(),
        })
    }

    fn session(&mut self, now: u64, a: SessionArgs) -> Result<Value, ErrorBody> {
        if a.status == SessionStatus::Lost {
            return Err(invalid("status lost is set by the daemon", "status"));
        }
        check_session(&a)?;
        let changed = self
            .sessions
            .get(&a.session_id)
            .is_none_or(|s| s.info.status != a.status);
        if a.status == SessionStatus::Ended {
            self.sessions.remove(&a.session_id);
        } else {
            let updated_at = match self.sessions.get(&a.session_id) {
                Some(s) if !changed => s.info.updated_at.clone(),
                _ => rfc3339(now),
            };
            self.sessions.insert(
                a.session_id.clone(),
                Session {
                    info: SessionInfo {
                        session_id: a.session_id.clone(),
                        cwd: a.cwd,
                        project: a.project,
                        status: a.status,
                        hook_event: a.hook_event,
                        message: a.message,
                        updated_at,
                        last_seen: rfc3339(now),
                    },
                    last_ms: now,
                },
            );
        }
        if changed {
            self.emit(
                now,
                EventBody::SessionStatus {
                    session_id: a.session_id,
                    status: a.status,
                },
            );
        }
        to_value(&SessionResult {})
    }

    fn hold(&mut self, now: u64, a: HoldArgs) -> Result<Value, ErrorBody> {
        if a.key.is_empty() || a.key.chars().count() > 128 {
            return Err(invalid("key must be 1-128 characters", "key"));
        }
        if a.label.is_empty() {
            return Err(invalid("label is empty", "label"));
        }
        check_bytes("label", &a.label, defaults::HOLD_LABEL_MAX_BYTES)?;
        if let Some(l) = self.leases.iter().find(|l| l.lease.key == a.key) {
            // A repeat without `pid_created_at` means the time the daemon read at the first hold.
            let same = l.lease.class == a.class
                && l.lease.label == a.label
                && l.lease.pid == a.pid
                && a.pid_created_at.is_none_or(|t| t == l.lease.pid_created_at);
            if !same {
                return Err(ErrorBody::new(
                    ErrorCode::Conflict,
                    format!("lease {} exists for another holder", clip(&a.key)),
                )
                .with_details(json!({ "key": a.key })));
            }
            // Same key, same holder: a poll.
            return to_value(&HoldResult {
                lease: l.lease.clone(),
            });
        }
        if self.draining {
            return Err(
                ErrorBody::new(ErrorCode::Draining, "daemon is draining").with_details(json!({
                    "running": self.count(RunState::Running),
                    "queued": self.count(RunState::Queued),
                })),
            );
        }
        let order = self.take_order();
        self.leases.push(LeaseEntry {
            lease: Lease {
                key: a.key.clone(),
                class: a.class,
                label: a.label,
                pid: a.pid,
                pid_created_at: a.pid_created_at.unwrap_or(now),
                state: LeaseState::Waiting,
                wait_reason: None,
                requested_at: rfc3339(now),
                granted_at: None,
            },
            order,
        });
        self.schedule(now);
        let lease = self
            .leases
            .iter()
            .find(|l| l.lease.key == a.key)
            .map(|l| l.lease.clone())
            .expect("lease was just added");
        to_value(&HoldResult { lease })
    }

    fn status(&self, now: u64) -> Result<Value, ErrorBody> {
        let mut holders: Vec<HeavyHolder> = self
            .runs
            .iter()
            .filter(|e| {
                e.rec.slot == SlotClass::Heavy
                    && matches!(e.rec.state, RunState::Starting | RunState::Running)
            })
            .map(|e| HeavyHolder {
                project: Some(e.rec.project.clone()),
                run_id: Some(e.rec.run_id.clone()),
                label: None,
                key: None,
                pid: e.rec.pid.unwrap_or(0),
                since: e.rec.started_at.clone().unwrap_or_default(),
            })
            .collect();
        holders.extend(
            self.leases
                .iter()
                .filter(|l| l.lease.class == SlotClass::Heavy && l.lease.state == LeaseState::Held)
                .map(|l| HeavyHolder {
                    project: None,
                    run_id: None,
                    label: Some(l.lease.label.clone()),
                    key: Some(l.lease.key.clone()),
                    pid: l.lease.pid,
                    since: l.lease.granted_at.clone().unwrap_or_default(),
                }),
        );
        let ttl_ms = defaults::SESSION_TTL_S * 1000;
        // Caps of section 4.4, the most recent first: the largest `status` fits into a frame.
        let (holders, cut_holders) = capped(holders, defaults::STATUS_HOLDERS_MAX);
        let mut engines: Vec<(&String, &Engine)> = self.engines.iter().collect();
        // All of them: no more than ENGINES_MAX are kept.
        engines.sort_by_key(|(project, e)| (std::cmp::Reverse(e.last_ms), *project));
        let mut sessions: Vec<&Session> = self.sessions.values().collect();
        sessions.sort_by_key(|s| (std::cmp::Reverse(s.last_ms), &s.info.session_id));
        let (sessions, cut_sessions) = capped(sessions, defaults::STATUS_SESSIONS_MAX);
        let truncated = (cut_holders || cut_sessions).then_some(true);
        to_value(&StatusResult {
            daemon: DaemonInfo {
                version: crate::VERSION.to_string(),
                proto: self.opts.proto,
                pid: std::process::id(),
                started_at: rfc3339(self.started_ms),
                state: self.state(),
                restarts_24h: 1,
            },
            machine: None,
            slots: Slots {
                total: self.opts.slots,
                used: self.used().0,
                cpu_budget_percent: defaults::CPU_BUDGET_PERCENT,
                heavy: HeavySlot {
                    total: HEAVY_SLOTS,
                    holders,
                },
            },
            runs: RunCounts {
                queued: self.count(RunState::Queued),
                starting: self.count(RunState::Starting),
                running: self.count(RunState::Running),
                silent: 0,
            },
            engines: engines
                .into_iter()
                .map(|(project, e)| EngineInfo {
                    project: project.clone(),
                    engine: e.engine.clone(),
                    state: if e.stopping {
                        EngineState::Stopping
                    } else if now.saturating_sub(e.last_ms)
                        <= e.interval_s.saturating_mul(3).saturating_mul(1000)
                    {
                        EngineState::Alive
                    } else {
                        EngineState::Missed
                    },
                    interval_s: e.interval_s,
                    last_heartbeat_at: rfc3339(e.last_ms),
                    ready: e.ready,
                    running: e.running,
                })
                .collect(),
            alerts: Vec::new(),
            sessions: sessions
                .into_iter()
                .map(|s| {
                    let mut info = s.info.clone();
                    if now.saturating_sub(s.last_ms) > ttl_ms {
                        info.status = SessionStatus::Lost;
                    }
                    info
                })
                .collect(),
            latest_seq: self.seq,
            epoch: self.epoch.clone(),
            truncated,
        })
    }
}

// ---------------------------------------------------------------- fingerprint

/// Digest of the request as sent: canonical JSON of `submit.args` (keys sorted at every level,
/// since `serde_json` maps are ordered; no whitespace), with no defaults filled in. An absent
/// field and an explicit default are different requests; array order is kept. 64-bit FNV-1a,
/// 16 hex digits.
pub fn fingerprint(args: &Value) -> String {
    let text = serde_json::to_string(args).expect("canonical form serializes");
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

// ---------------------------------------------------------------- time

/// 9999-12-31T23:59:59.999Z, the last moment RFC 3339 can write.
const TIME_MAX_MS: u64 = 253_402_300_799_999;

/// `seconds` after `now_ms`; saturates, so no request can overflow the clock.
fn later(now_ms: u64, seconds: u64) -> u64 {
    now_ms.saturating_add(seconds.saturating_mul(1000))
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// `2026-12-11T09:30:00.120Z` from Unix milliseconds.
pub fn rfc3339(ms: u64) -> String {
    let ms = ms.min(TIME_MAX_MS);
    let secs = ms / 1000;
    let (days, rem) = ((secs / 86_400) as i64, secs % 86_400);
    // Civil date from day count (proleptic Gregorian, days since 1970-01-01).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60,
        ms % 1000
    )
}

// ---------------------------------------------------------------- serving and options

/// The handler the transport calls for every connection of the mock server.
pub fn handler(mock: Arc<Mutex<Mock>>) -> Arc<transport::Handler> {
    Arc::new(move |incoming| {
        let mut m = mock.lock().unwrap_or_else(|e| e.into_inner());
        match incoming {
            Incoming::Frame(frame) => m.handle(now_ms(), frame),
            Incoming::TooLarge => Some(m.too_large()),
        }
    })
}

const USAGE: &str = "usage: ghorc-mockd [--pipe NAME] [--slots N] [--event-window N] \
[--drop-reply CMD[:N]]... [--proto N] [--home TEXT] [--lifetime-s N]";

/// Start options of `ghorc-mockd`. Second value: lifetime in seconds after which the process
/// exits by itself, so that a crashed test does not leave a server behind.
pub fn parse_options(args: &[String]) -> Result<(MockOptions, u64), String> {
    let mut opts = MockOptions::default();
    let mut lifetime_s = 300;
    let mut it = args.iter();
    while let Some(flag) = it.next() {
        let mut value = || {
            it.next()
                .cloned()
                .ok_or_else(|| format!("{flag} needs a value\n{USAGE}"))
        };
        let number = |text: String| {
            text.parse::<u64>()
                .map_err(|_| format!("{flag}: not a number: {text}"))
        };
        match flag.as_str() {
            "--pipe" => opts.pipe = value()?,
            "--home" => opts.home = value()?,
            "--slots" => opts.slots = number(value()?)?.max(1) as u32,
            "--event-window" => opts.event_window = number(value()?)?.max(1) as usize,
            "--proto" => opts.proto = number(value()?)? as u32,
            "--lifetime-s" => lifetime_s = number(value()?)?,
            "--drop-reply" => {
                let spec = value()?;
                let (cmd, n) = match spec.split_once(':') {
                    Some((cmd, n)) => (cmd, number(n.to_string())?),
                    None => (spec.as_str(), 1),
                };
                *opts.drop_reply.entry(cmd.to_string()).or_default() += n as u32;
            }
            other => return Err(format!("unknown option {other}\n{USAGE}")),
        }
    }
    Ok((opts, lifetime_s))
}

#[cfg(test)]
mod tests;
