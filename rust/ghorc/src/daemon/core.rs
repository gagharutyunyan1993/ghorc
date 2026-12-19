//! Core of the daemon: the protocol logic over a `Store`, shared by the stand-in (`mock.rs`)
//! and the daemon. It parses a frame, runs the command and writes the answer; every change of
//! state goes through the domain methods of `Store`, so the stand-in on `MemoryStore` and the
//! daemon on `SqliteStore` obey the same rules.
//!
//! Time is an argument (`now_ms`, Unix milliseconds): the core never reads a clock. Two seams
//! hold what the core does not own:
//! - `Executor` creates the process of an attempt, asks it to stop, and, for an executor that
//!   runs on virtual time (the stand-in), says which attempts end by a given moment. A real
//!   executor reports outcomes the other way, through `finish`.
//! - `Host` reads the machine: whether a process is alive, when it was created, free memory.
//!
//! The scheduler is in `core_sched.rs`, the commands in `core_cmds.rs`.

use std::cell::Cell;
use std::collections::BTreeMap;

use serde_json::{Value, json};

use super::check::*;
use super::core_watch::WatchState;
use super::logs::LogState;
use super::store::*;
use crate::proto::*;
use crate::transport;

/// Heavy slots of the machine (plan, section 1.1).
pub const HEAVY_SLOTS: u32 = 1;
/// Attempts of one project that run at the same time (plan, section 6.1).
pub const PROJECT_LIMIT: u32 = 3;
/// Free memory below which no new attempt starts (plan, section 6.1): 24 GiB.
pub const MIN_FREE_MEMORY_MIB: u64 = 24 * 1024;
/// Processes of the machine from which no new attempt starts.
pub const MAX_PROCESSES: u64 = 1500;
/// A process start this slow holds new attempts back.
pub const MAX_SPAWN_MS: u64 = 1000;
/// After a slow start, this many in a row quicker than `CALM_MS` end the wait.
pub const CALM_RUN: u32 = 3;
pub const CALM_MS: u64 = 300;
/// `timeout_s` and `start_within_s` above this are `invalid_request` (plan, section 6.1).
pub const TIME_CAP_S: u64 = START_WITHIN_CAP_S;
/// A service told to drain stays at least this long: a hidden window asks every 2 s.
const DRAIN_MIN_MS: u64 = 5_000;

#[derive(Debug, Clone)]
pub struct CoreOptions {
    pub pipe: String,
    pub home: String,
    /// Protocol version this daemon announces.
    pub proto: u32,
    /// Machine slots: runs and leases that may hold a slot at the same time.
    pub slots: u32,
    pub heavy_slots: u32,
    /// Free heavy slots kept for priority 10 and above; never more than `heavy_slots - 1`
    /// of them count. 0: none.
    pub heavy_reserve: u32,
    /// Runs of one project in `starting` or `running` at the same time.
    pub project_limit: u32,
    /// Machine ceiling of `limits.memory_mib`; above it `submit` is `invalid_request`.
    pub memory_ceiling_mib: u64,
    /// While free memory is below this, queued work waits with `memory`. 0: no such wait.
    pub min_free_memory_mib: u64,
    /// With this many processes on the machine queued work waits with `machine_pressure`, until
    /// there are 5 % fewer than this; 0: no check.
    pub max_processes: u64,
    /// The same for a process start that took this long; 0: no check.
    pub max_spawn_ms: u64,
    pub time_cap_s: u64,
    /// A ready queue that starts nothing for this long is `queue_stuck` (plan, section 1.4).
    pub stuck_after_s: u64,
    /// An engine that reports ready work and has none for this long is `engine_idle`.
    pub idle_after_s: u64,
    /// When this logon session began (Unix ms): a start before it did not end in a crash.
    pub session_ms: u64,
    /// 0: no order runs (protocol 4.14).
    pub orders: u64,
    /// The ladder of silent workers (protocol 4.15): 0 off, 1 events only, 2 nudges.
    pub ladder: u64,
    /// Nudges of one ladder before `ladder_exhausted`.
    pub ladder_max: u64,
    /// 0: the outcome of an attempt makes no report (protocol 4.10).
    pub run_reports: u64,
    /// The flow of the stages (protocol 4.16): 0 off, 1 the shadow at most.
    pub flow: u64,
    /// The sweep of the processes of dead sessions (protocol 4.20): 0 off, 1 report, 2 kill.
    pub sweep: u64,
    /// Names of `LIMITS` given by a start flag: the saved value does not replace them.
    pub pinned: Vec<&'static str>,
}

impl CoreOptions {
    pub(super) fn put_limit(&mut self, name: &str, value: u64) {
        let small = u32::try_from(value).unwrap_or(u32::MAX);
        match name {
            "slots" => self.slots = small,
            "heavy_slots" => self.heavy_slots = small,
            "heavy_reserve" => self.heavy_reserve = small,
            "project_limit" => self.project_limit = small,
            "min_free_memory_mib" => self.min_free_memory_mib = value,
            "max_processes" => self.max_processes = value,
            "max_spawn_ms" => self.max_spawn_ms = value,
            "orders" => self.orders = value,
            "ladder" => self.ladder = value,
            "ladder_max" => self.ladder_max = value,
            "run_reports" => self.run_reports = value,
            "flow" => self.flow = value,
            "sweep" => self.sweep = value,
            _ => {}
        }
    }
}

impl Default for CoreOptions {
    fn default() -> Self {
        CoreOptions {
            pipe: transport::pipe_name(),
            home: "daemon".to_string(),
            proto: PROTO,
            slots: 16,
            heavy_slots: HEAVY_SLOTS,
            heavy_reserve: defaults::HEAVY_RESERVE,
            project_limit: PROJECT_LIMIT,
            memory_ceiling_mib: u64::MAX,
            min_free_memory_mib: MIN_FREE_MEMORY_MIB,
            max_processes: MAX_PROCESSES,
            max_spawn_ms: MAX_SPAWN_MS,
            time_cap_s: TIME_CAP_S,
            stuck_after_s: 60,
            idle_after_s: 600,
            session_ms: 0,
            orders: 1,
            ladder: 1,
            ladder_max: 8,
            run_reports: 1,
            flow: 1,
            sweep: 1,
            pinned: Vec::new(),
        }
    }
}

/// The bounds of the limit `name` of `LIMITS`.
pub(super) fn limit_range(name: &str, slots: u64, memory: u64) -> (u64, u64) {
    match name {
        "slots" => (1, SLOTS_MAX.into()),
        "heavy_reserve" => (0, u64::from(SLOTS_MAX) - 1),
        "min_free_memory_mib" => (0, memory),
        "max_processes" => (0, 1_000_000),
        "max_spawn_ms" => (0, super::host::PROBE_TIMEOUT.as_millis() as u64),
        // Act (2) is not in this version.
        "orders" | "run_reports" | "flow" => (0, 1),
        "ladder" | "sweep" => (0, 2),
        "ladder_max" => (1, 24),
        _ => (1, slots),
    }
}

/// The process of an attempt exists.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Launched {
    pub pid: u32,
    /// When the attempt is killed for its time: start + `timeout_s`.
    pub deadline_ms: u64,
    /// When the process was created, by the executor's clock; `None`: the core's `now`.
    pub started_ms: Option<u64>,
}

/// Why an attempt could not start; the message carries no paths (protocol, section 5.4).
pub type StartError = (StartFailure, String);

/// An attempt of a virtual-time executor that ends by itself.
#[derive(Debug, Clone, PartialEq)]
pub struct Due {
    pub at_ms: u64,
    /// Arrival order of the run (`RunRow::order`); breaks ties between equal moments.
    pub order: u64,
    pub project: String,
    pub run_id: String,
    pub outcome: Outcome,
}

pub trait Executor {
    /// Creates the process of `row`, which the store already holds as `starting`.
    fn start(&mut self, row: &RunRow, now_ms: u64) -> std::result::Result<Launched, StartError>;
    /// Asks the process tree of a started run to stop. The outcome comes back through
    /// `Core::finish` (a real executor) or `peek_due` (a virtual one), and the store turns
    /// it into `cancelled` because the request was written first.
    fn cancel(&mut self, project: &str, run_id: &str, now_ms: u64);
    /// The earliest attempt that ends by `now_ms` on its own, if the executor keeps time itself.
    fn peek_due(&self, _now_ms: u64) -> Option<Due> {
        None
    }
    /// The run is finished: drop what is kept for it.
    fn forget(&mut self, _project: &str, _run_id: &str) {}
    /// The record of the run is removed: its logs go too.
    fn drop_logs(&mut self, _project: &str, _run_id: &str) {}
    /// The executor runs real processes: it reports ends when they happen, so a moment
    /// already gone (`schedule_at(.., past: true)`) starts nothing, whatever memory says.
    fn real_time(&self) -> bool {
        false
    }
    /// The attempt has an outcome that is not written yet (its tree is not gone): a `cancel`
    /// is too late for it.
    fn decided(&self, _project: &str, _run_id: &str) -> bool {
        false
    }
    /// `logs` of an attempt; `db` is what the store knows when the executor holds no state of
    /// it. `None`: this executor keeps no logs (the stand-in).
    fn read_logs(&self, _a: &LogsArgs, _db: LogState) -> Option<Reply<LogsResult>> {
        None
    }
    /// Whether `pid` may be a process of an attempt's Job: `true` also when it cannot be told.
    fn holds_process(&self, _pid: u32) -> bool {
        false
    }
}

pub trait Host {
    /// `true` unless it is proven that process `pid` created at `created_ms` (Unix
    /// milliseconds, as in `hold`) is gone.
    fn is_alive(&self, pid: u32, created_ms: u64) -> bool;
    /// Creation time of `pid` in Unix milliseconds.
    fn creation_ms(&self, pid: u32) -> Option<u64>;
    /// Free physical memory; `None`: unknown, nothing waits for it.
    fn free_memory_mib(&self) -> Option<u64>;
    /// All physical memory of the machine; `None`: unknown, the threshold is used as given.
    fn total_memory_mib(&self) -> Option<u64> {
        None
    }
    /// The load of the machine, without the limits of it; `None`: unknown, nothing waits for it.
    fn load(&self) -> Option<Load> {
        None
    }
    /// The process table of the machine (protocol 4.20); `None`: not read, the sweep does
    /// nothing.
    fn processes(&self) -> Option<Vec<crate::procs::Proc>> {
        None
    }
    /// The account (SID) of process `pid` created at `created_ms`; `None`: not readable.
    fn user_of(&self, _pid: u32, _created_ms: u64) -> Option<String> {
        None
    }
    /// The sequence number Windows gave process `pid` created at `created_ms` (rising since the
    /// boot, untouched by a clock step); `None`: not readable, and the sweep then takes nothing
    /// for a child (protocol 4.20).
    fn sequence_of(&self, _pid: u32, _created_ms: u64) -> Option<u64> {
        None
    }
    /// When the machine booted (Unix ms; `now_ms` is the present); `None`: unknown. A recorded
    /// `claude.exe` created before it is gone (protocol 4.20).
    fn boot_ms(&self, _now_ms: u64) -> Option<u64> {
        None
    }
    /// Ends process `pid` if it still is the one created at `created_ms`.
    fn terminate(&self, pid: u32, _created_ms: u64) -> std::result::Result<(), String> {
        Err(format!("this host ends no process ({pid})"))
    }
}

/// The host of the stand-in: it reads no process and no memory; a lease ends with `unhold`.
pub struct NoHost;

impl Host for NoHost {
    fn is_alive(&self, _pid: u32, _created_ms: u64) -> bool {
        true
    }
    fn creation_ms(&self, _pid: u32) -> Option<u64> {
        None
    }
    fn free_memory_mib(&self) -> Option<u64> {
        None
    }
}

type Failure = (Option<String>, ErrorBody);

pub struct Core<S: Store, E: Executor> {
    pub opts: CoreOptions,
    pub store: S,
    pub exec: E,
    pub host: Box<dyn Host + Send>,
    pub started_ms: u64,
    /// What the pass of this start did to the database (plan, section 1.7).
    pub boot: DaemonStart,
    /// Lines for the service log, written once at start (the core has no log of its own): the
    /// daemon prints them, `doctor` (D6) can show them.
    pub warnings: Vec<String>,
    /// Lines a request has left for the service log; the daemon prints and drops them.
    pub lines: Vec<String>,
    /// The process behind the request being handled, when the transport knows it.
    pub client: Option<u32>,
    pub(super) draining: bool,
    /// Not drained before this: `drain` plus `DRAIN_MIN_MS`.
    drain_until: u64,
    /// The free-memory threshold in force: `opts.min_free_memory_mib`, at most half of all memory.
    pub(super) min_free_mib: u64,
    /// When this core started each attempt in `starting` or `running`: a start is not seen in
    /// the free memory for a while, so its limit is reserved (`core_sched.rs`).
    pub(super) started: BTreeMap<(String, String), u64>,
    /// The files of the orders as read, and what else a round keeps (`orders`).
    pub(super) orders: super::orders::OrdersState,
    /// What a pass of the flow keeps (`flow_core`); a restart forgets it.
    pub(super) flow: super::flow_core::FlowState,
    /// What the watchers (`core_watch.rs`) remember between ticks.
    pub(super) watch: WatchState,
    /// When the version of herdr was asked for last (`holds`).
    pub(super) version_asked: Option<u64>,
    /// Askings in a row that herdr did not answer while no version was known.
    pub(super) version_misses: u32,
    /// Second lines of handoff nudges, by pane (`nudge`); a restart forgets them.
    pub(super) followups: BTreeMap<String, super::nudge::Followup>,
    /// Alert lines, by alert and session (`notice`); a restart forgets them.
    pub(super) notices: BTreeMap<(String, String), super::notice::Notice>,
    /// Panes that hold a ladder line with its Enter missing, with the session (`ladder`).
    pub(super) ladder_typed: BTreeMap<String, String>,
    /// Messages of the leads to the owner that the alarm command has not been started on.
    pub(super) outbox: Vec<Value>,
    /// The program and arguments of the alarm command, set by the server; empty: none.
    pub(super) alarm_cmd: Vec<String>,
    /// What `set_screen` has set (`limit`, `dialog`).
    pub(super) screen: ScreenSettings,
    /// Panes with a starting session, by pane (`dialog`); a restart forgets them.
    pub(super) expects: BTreeMap<String, super::dialog::Expect>,
    /// The process count holds new work back (`Core::load`).
    pub(super) crowded: Cell<bool>,
    /// The same for the processor and for the pools of the kernel.
    pub(super) busy: Cell<bool>,
    /// The same processor against `MAX_CPU_URGENT_PERCENT`.
    pub(super) busy_urgent: Cell<bool>,
    pub(super) swollen: Cell<bool>,
    /// What the last pass of the sweep found (`sweep`); a restart forgets it.
    pub(super) sweep: super::sweep::SweepState,
}

impl<S: Store, E: Executor> Core<S, E> {
    /// Starts the daemon on `store`: the restart pass (`start_daemon`) runs first, then the
    /// leases of dead wrappers go, then queued work starts. Requests come after this returns.
    pub fn new(
        mut store: S,
        exec: E,
        host: Box<dyn Host + Send>,
        mut opts: CoreOptions,
        now_ms: u64,
    ) -> Result<Core<S, E>> {
        // What is saved never keeps the service down: it is warned about, and `set_limits` mends it.
        let mut warnings = Vec::new();
        let mut saved = store.saved_limits().unwrap_or_else(|e| {
            warnings.push(format!("saved limits are unreadable: {e}"));
            BTreeMap::new()
        });
        saved.retain(|name, _| !opts.pinned.contains(&name.as_str()));
        // Unreadable: no key is pressed, the owner may have turned that off.
        let screen = store.saved_screen().unwrap_or_else(|e| {
            warnings.push(format!("saved screen settings are unreadable: {e}"));
            Some(ScreenSettings {
                screen_act: false,
                ..ScreenSettings::default()
            })
        });
        let memory = host.total_memory_mib().unwrap_or(u64::MAX);
        // In the order of `LIMITS`: `slots` first, it bounds the two counts.
        for name in LIMITS {
            if let Some(&value) = saved.get(name) {
                let (min, max) = limit_range(name, opts.slots.into(), memory);
                if (min..=max).contains(&value) {
                    opts.put_limit(name, value);
                } else {
                    saved.remove(name);
                    warnings.push(format!("saved {name} = {value}: out of range, ignored"));
                }
            }
        }
        let boot = store.start_daemon(now_ms, opts.session_ms)?;
        let mut min_free_mib = opts.min_free_memory_mib;
        // A threshold over half of the memory would hold every attempt and lease back for good;
        // a saved one is the owner's word and stands as it is.
        if !saved.contains_key("min_free_memory_mib")
            && let Some(total) = host.total_memory_mib()
            && min_free_mib > total / 2
        {
            min_free_mib = total / 2;
            warnings.push(format!(
                "free-memory threshold {} MiB is over half of the machine memory ({total} MiB); \
                 using {min_free_mib} MiB",
                opts.min_free_memory_mib
            ));
        }
        let mut core = Core {
            opts,
            store,
            exec,
            host,
            started_ms: now_ms,
            boot,
            warnings,
            lines: Vec::new(),
            client: None,
            draining: false,
            drain_until: 0,
            min_free_mib,
            started: BTreeMap::new(),
            orders: Default::default(),
            flow: Default::default(),
            watch: WatchState::default(),
            version_asked: None,
            version_misses: 0,
            followups: BTreeMap::new(),
            notices: BTreeMap::new(),
            ladder_typed: BTreeMap::new(),
            outbox: Vec::new(),
            alarm_cmd: Vec::new(),
            screen: screen.unwrap_or_default(),
            expects: BTreeMap::new(),
            crowded: Cell::new(false),
            busy: Cell::new(false),
            busy_urgent: Cell::new(false),
            swollen: Cell::new(false),
            sweep: Default::default(),
        };
        // Before the first watch pass (section 4.12).
        core.adopt_sessions(now_ms)?;
        core.tick(now_ms)?;
        Ok(core)
    }

    /// Answer to a request frame that was over the size limit.
    pub fn too_large(&self) -> Vec<u8> {
        let e = invalid("frame is over 1 MiB", "frame");
        self.encode(Response::<Value>::failure(None, e))
    }

    /// Handles one request frame at `now_ms`.
    pub fn handle(&mut self, now_ms: u64, frame: &[u8]) -> Vec<u8> {
        self.handle_named(now_ms, frame).1
    }

    /// As `handle`, with the name of the command when the frame parsed as one.
    pub fn handle_named(&mut self, now_ms: u64, frame: &[u8]) -> (Option<&'static str>, Vec<u8>) {
        self.handle_client(now_ms, frame, || Ok(()))
    }

    /// As `handle_named` for a client that may be bound to reading: `may_control` is asked only
    /// about a command that changes something.
    pub fn handle_client(
        &mut self,
        now_ms: u64,
        frame: &[u8],
        may_control: impl FnOnce() -> std::result::Result<(), &'static str>,
    ) -> (Option<&'static str>, Vec<u8>) {
        let (id, command, args) = match self.parse(frame) {
            Ok(parsed) => parsed,
            Err((id, e)) => return (None, self.encode(Response::<Value>::failure(id, e))),
        };
        let name = command.name();
        // The list is of the reads: a new command is refused until it is named here.
        let reads =
            Command::READS.contains(&name) && !matches!(&command, Command::Reports(a) if a.take);
        // An attempt may ask the owner and use the owner's answer; it cannot give one.
        let open = reads || Command::FOR_ATTEMPTS.contains(&name);
        let result = match self.tick(now_ms) {
            Ok(()) => match (!open).then(may_control) {
                Some(Err(who)) => Err(invalid(
                    format!(
                        "{who} may only read ({}): {name} is refused",
                        Command::READS.join(", ")
                    ),
                    "cmd",
                )),
                _ => self.execute(now_ms, command, &args),
            },
            Err(e) => Err(e.into()),
        };
        let response = match result {
            Ok(result) => Response::success(id, result),
            Err(e) => Response::failure(Some(id), e),
        };
        (Some(name), self.encode(response))
    }

    /// Everything that depends on the passage of time or on the machine: ends, expiry, leases of
    /// dead wrappers (`advance`), then the queue (`schedule`: a slot, memory or a lease freed), then the
    /// limit episode and the empty starts, then the watchers (`watch_alerts`).
    /// The daemon calls it on every request and from its clock.
    pub fn tick(&mut self, now_ms: u64) -> Result<()> {
        self.clamp_holds(now_ms)?;
        let queued = self.advance_view(now_ms)?;
        self.schedule_at(now_ms, false, queued)?;
        self.edit_holds(|h| h.pass_episode(now_ms))?;
        self.watch_starts(now_ms)?;
        self.expire_gates(now_ms)?;
        self.watch_alerts(now_ms)
    }

    fn encode(&self, mut response: Response<Value>) -> Vec<u8> {
        response.proto = self.opts.proto;
        serde_json::to_vec(&response).expect("response serializes")
    }

    /// Raw envelope first (section 2.1), then the version (section 3), then `args`.
    fn parse(&self, frame: &[u8]) -> std::result::Result<(String, Command, Value), Failure> {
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

    fn execute(&mut self, now: u64, command: Command, args: &Value) -> Reply<Value> {
        match command {
            Command::Hello(_) => to_value(&HelloResult {
                proto: self.opts.proto,
                daemon_version: crate::VERSION.to_string(),
                pid: std::process::id(),
                started_at: rfc3339(self.started_ms),
                state: self.state(),
                home: self.opts.home.clone(),
                pipe: self.opts.pipe.clone(),
                epoch: self.store.epoch().to_string(),
            }),
            Command::Submit(req) => {
                let (project, cwd) = (req.project.clone(), req.cwd.clone());
                let done = self.submit(now, req, args)?;
                self.note_project(now, &project, &cwd)?;
                Ok(done)
            }
            Command::Orders(a) => self.orders_cmd(now, a),
            Command::OrderRun(a) => self.order_run(now, a),
            Command::OrdersApprove(a) => self.orders_approve(now, a),
            Command::AlarmTest(a) => self.alarm_test(now, a),
            Command::Flow(a) => self.flow_cmd(now, a),
            Command::FlowEdit(a) => self.flow_edit(now, a),
            Command::ReceiptPut(a) => self.receipt_put(now, a),
            Command::ReceiptPolicy(a) => self.receipt_policy(now, a),
            Command::Ack(a) => self.ack(now, a),
            Command::Watch(a) => self.watch_cmd(a),
            Command::GateAsk(a) => self.gate_ask(now, a),
            Command::GateTake(a) => self.gate_take(now, a),
            Command::Gates(a) => self.gates_cmd(a),
            Command::Sweep(a) => self.sweep_cmd(now, a),
            Command::Get(r) => {
                check_key(&r.project, &r.run_id)?;
                let row = self.find(&r.project, &r.run_id)?;
                to_value(&RunResult { run: row.rec })
            }
            Command::List(a) => self.list(a),
            Command::Cancel(a) => self.cancel(now, a),
            Command::Logs(a) => self.logs(a),
            Command::Events(a) => self.events(a),
            Command::Heartbeat(a) => self.heartbeat(now, a),
            Command::Drain(_) => {
                if !self.draining {
                    self.draining = true;
                    self.drain_until = now + DRAIN_MIN_MS;
                    let body = EventBody::DaemonState {
                        state: DaemonState::Draining,
                    };
                    self.store.emit(now, body)?;
                    self.schedule(now)?;
                }
                to_value(&DrainResult {
                    state: self.state(),
                    running: self.store.count_runs(RunState::Running)?,
                    queued: self.store.count_runs(RunState::Queued)?,
                })
            }
            Command::Status(_) => self.status(now),
            Command::Report(a) => self.report(now, a),
            Command::Reports(a) => self.reports_cmd(now, a),
            Command::WakeDone(a) => self.wake_done(now, a),
            Command::Fact(a) => self.fact(now, a),
            Command::FactShow(a) => self.fact_show(&a.id),
            Command::Clear(a) => self.clear(now, a),
            Command::Limits(_) => self.limits(),
            Command::SetLimits(a) => self.set_limits(now, a),
            Command::SetScreen(a) => self.set_screen(a),
            Command::Expect(a) => self.expect(now, a),
            Command::Session(a) => self.session(now, a),
            Command::Hold(a) => self.hold(now, a),
            Command::Unhold(a) => {
                let unheld = self.store.atomic(|s| s.remove_lease(&a.key))?;
                if unheld {
                    self.tick(now)?;
                }
                to_value(&UnholdResult { unheld })
            }
        }
    }

    // ------------------------------------------------------------ state helpers

    pub fn state(&self) -> DaemonState {
        if self.draining {
            DaemonState::Draining
        } else {
            DaemonState::Running
        }
    }

    /// `drain` was asked `DRAIN_MIN_MS` ago or more and no attempt is `starting` or `running`:
    /// the daemon may exit with code 0 (plan, section 1.6). Queued work stays in the database.
    pub fn drained(&self, now_ms: u64) -> Result<bool> {
        if !self.draining || now_ms < self.drain_until {
            return Ok(false);
        }
        let started = self.store.count_runs(RunState::Starting)?;
        Ok(started + self.store.count_runs(RunState::Running)? == 0)
    }

    pub fn latest_seq(&self) -> Result<u64> {
        self.store.latest_seq()
    }

    pub(super) fn find(&self, project: &str, run_id: &str) -> Reply<RunRow> {
        self.store.run(project, run_id)?.ok_or_else(|| {
            ErrorBody::new(ErrorCode::NotFound, format!("no run {project}/{run_id}"))
                .with_details(json!({ "project": project, "run_id": run_id }))
        })
    }

    pub(super) fn draining_error(&self) -> Reply<ErrorBody> {
        let running = self.store.count_runs(RunState::Running)?;
        let queued = self.store.count_runs(RunState::Queued)?;
        Ok(ErrorBody::new(ErrorCode::Draining, "daemon is draining")
            .with_details(json!({ "running": running, "queued": queued })))
    }

    /// The outcome of a started attempt, reported by the executor: the first one written wins
    /// (a cancel written earlier turns it into `cancelled`). Slots free up, so queued work
    /// starts. `Ok(None)`: no such run, or it was finished already.
    pub fn finish(
        &mut self,
        project: &str,
        run_id: &str,
        now_ms: u64,
        outcome: Outcome,
    ) -> Result<Option<Outcome>> {
        let done = self.store.finish_run(project, run_id, now_ms, outcome)?;
        self.exec.forget(project, run_id);
        self.schedule(now_ms)?;
        Ok(done)
    }
}
