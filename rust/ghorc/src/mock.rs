//! Stand-in daemon: the whole protocol, state in memory, no processes started.
//!
//! A run "executes" by sleeping: `cmd = ["mock:sleep", "<seconds>"]` finishes with `succeeded`
//! after that many seconds (or `timed_out` when `timeout_s` is shorter). `["mock:sleep"]` is
//! zero seconds. Any other `cmd[0]`, or a seconds value that is not an integer, ends at once
//! with `start_failed`. Cancel of a running run takes effect at once.
//!
//! Time is an argument (`now_ms`, Unix milliseconds), so the state machine is testable without
//! waiting. Runs are finished lazily: every request first brings the state up to its own time,
//! stamping each change with the moment it was due.
//!
//! Failures for client tests are start options: `drop_reply` (execute a command, then close the
//! connection without answering, N times) and `proto` (announce another protocol version).

use std::collections::{BTreeMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{Value, json};

use crate::proto::*;
use crate::transport::{self, Incoming};

const MOCK_PROGRAM: &str = "mock:sleep";
const HEAVY_SLOTS: u32 = 1;

#[derive(Debug, Clone)]
pub struct MockOptions {
    pub pipe: String,
    pub home: String,
    /// Machine slots: runs that may be `running` at the same time.
    pub slots: u32,
    /// How many events are kept; older ones fall out of the window.
    pub event_window: usize,
    /// Protocol version this daemon announces.
    pub proto: u32,
    /// Command name -> how many more replies to swallow.
    pub drop_reply: BTreeMap<String, u32>,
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
        }
    }
}

struct Entry {
    rec: RunRecord,
    /// Submit order; breaks priority ties.
    order: u64,
    /// While running: when and how the run ends if nobody cancels it.
    end: Option<(u64, Outcome)>,
}

struct Engine {
    engine: Option<String>,
    interval_s: u64,
    last_ms: u64,
    ready: u32,
    running: u32,
}

pub struct Mock {
    opts: MockOptions,
    started_ms: u64,
    runs: Vec<Entry>,
    seq: u64,
    events: VecDeque<Event>,
    engines: BTreeMap<String, Engine>,
    sessions: BTreeMap<String, SessionInfo>,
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

impl Mock {
    pub fn new(opts: MockOptions, now_ms: u64) -> Mock {
        Mock {
            opts,
            started_ms: now_ms,
            runs: Vec::new(),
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
        let (id, command) = match self.parse(frame) {
            Ok(parsed) => parsed,
            Err((id, e)) => return Some(self.encode(Response::<Value>::failure(id, e))),
        };
        let name = command.name();
        let response = match self.execute(now_ms, &id, command) {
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

    /// Envelope checks of section 2.1, then the typed command.
    fn parse(&self, frame: &[u8]) -> Result<(String, Command), Failure> {
        let v: Value = serde_json::from_slice(frame).map_err(|e| {
            (
                None,
                ErrorBody::new(ErrorCode::InvalidRequest, format!("not JSON: {e}")),
            )
        })?;
        let obj = v.as_object().ok_or((
            None,
            ErrorBody::new(ErrorCode::InvalidRequest, "frame is not an object"),
        ))?;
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
        let args = obj
            .get("args")
            .filter(|a| a.is_object())
            .ok_or_else(|| fail(invalid("args must be an object", "args")))?;
        let command: Command = serde_json::from_value(json!({ "cmd": cmd, "args": args }))
            .map_err(|e| fail(invalid(format!("{cmd}: {e}"), "args")))?;
        // `hello` answers any version; everything else is refused untouched (section 3).
        if proto != u64::from(self.opts.proto) && !matches!(command, Command::Hello(_)) {
            let e = ErrorBody::new(
                ErrorCode::VersionMismatch,
                format!("daemon speaks proto {}, client {proto}", self.opts.proto),
            )
            .with_details(json!({ "client_proto": proto, "daemon_proto": self.opts.proto }));
            return Err(fail(e));
        }
        Ok((id.clone(), command))
    }

    fn execute(&mut self, now: u64, _id: &str, command: Command) -> Result<Value, ErrorBody> {
        match command {
            Command::Hello(_) => to_value(&HelloResult {
                proto: self.opts.proto,
                daemon_version: crate::VERSION.to_string(),
                pid: std::process::id(),
                started_at: rfc3339(self.started_ms),
                state: self.state(),
                home: self.opts.home.clone(),
                pipe: self.opts.pipe.clone(),
            }),
            Command::Submit(req) => self.submit(now, req),
            Command::Get(r) => {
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
                self.engines.insert(
                    a.project,
                    Engine {
                        engine: a.engine,
                        interval_s: a.interval_s,
                        last_ms: now,
                        ready: a.ready,
                        running: a.running,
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
            Command::Session(a) => {
                if a.status == SessionStatus::Ended {
                    self.sessions.remove(&a.session_id);
                } else {
                    self.sessions.insert(
                        a.session_id.clone(),
                        SessionInfo {
                            session_id: a.session_id.clone(),
                            cwd: a.cwd,
                            project: a.project,
                            status: a.status,
                            updated_at: rfc3339(now),
                        },
                    );
                }
                self.emit(
                    now,
                    EventBody::SessionStatus {
                        session_id: a.session_id,
                        status: a.status,
                    },
                );
                to_value(&SessionResult {})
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

    // ------------------------------------------------------------ scheduling

    /// Finishes every run whose time has come, in time order, starting queued runs as slots free.
    fn advance(&mut self, now: u64) {
        loop {
            let due = self
                .runs
                .iter()
                .enumerate()
                .filter_map(|(i, e)| e.end.as_ref().map(|(at, _)| (*at, e.order, i)))
                .filter(|(at, _, _)| *at <= now)
                .min();
            let Some((at, _, i)) = due else { break };
            let (_, outcome) = self.runs[i].end.take().expect("due run has an end");
            self.finish(i, at, outcome);
            self.schedule(at);
        }
    }

    /// Starts queued runs while slots allow (priority first, then submit order), then records
    /// why the rest waits.
    fn schedule(&mut self, now: u64) {
        let queue_order = |m: &Mock| {
            let mut q: Vec<usize> = (0..m.runs.len())
                .filter(|&i| m.runs[i].rec.state == RunState::Queued)
                .collect();
            q.sort_by_key(|&i| (std::cmp::Reverse(m.runs[i].rec.priority), m.runs[i].order));
            q
        };
        while !self.draining && self.count(RunState::Running) < self.opts.slots {
            let heavy_held = self.heavy_holder().is_some();
            let pick = queue_order(self)
                .into_iter()
                .find(|&i| self.runs[i].rec.slot != SlotClass::Heavy || !heavy_held);
            match pick {
                Some(i) => self.start(i, now),
                None => break,
            }
        }
        let machine_full = self.count(RunState::Running) >= self.opts.slots;
        let heavy_held = self.heavy_holder().is_some();
        for i in queue_order(self) {
            let reason = if self.draining {
                WaitReason::Draining
            } else if machine_full {
                WaitReason::MachineSlots
            } else if heavy_held {
                WaitReason::HeavySlot
            } else {
                WaitReason::MachineSlots
            };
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

    fn heavy_holder(&self) -> Option<&Entry> {
        self.runs
            .iter()
            .find(|e| e.rec.state == RunState::Running && e.rec.slot == SlotClass::Heavy)
    }

    /// How a run of this `cmd` behaves: seconds of sleep, or why it cannot start.
    fn plan(cmd: &[String]) -> Result<u64, String> {
        if cmd.first().map(String::as_str) != Some(MOCK_PROGRAM) {
            return Err(format!("the mock server only runs {MOCK_PROGRAM}"));
        }
        match cmd.get(1) {
            None => Ok(0),
            Some(s) => s
                .parse::<u64>()
                .map_err(|_| format!("{MOCK_PROGRAM}: seconds must be an integer, got {s:?}")),
        }
    }

    fn start(&mut self, i: usize, now: u64) {
        match Self::plan(&self.runs[i].rec.cmd) {
            Err(message) => self.finish(i, now, Outcome::StartFailed { message }),
            Ok(sleep_s) => {
                self.next_pid += 1;
                let pid = self.next_pid;
                let rec = &mut self.runs[i].rec;
                let timeout_s = rec.timeout_s;
                rec.state = RunState::Running;
                rec.wait_reason = None;
                rec.started_at = Some(rfc3339(now));
                let deadline = rfc3339(now + timeout_s * 1000);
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
                self.runs[i].end = Some((now + secs * 1000, outcome));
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
        self.emit(at, body);
    }

    // ------------------------------------------------------------ commands

    fn submit(&mut self, now: u64, req: RunRequest) -> Result<Value, ErrorBody> {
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
        let fingerprint = fingerprint(&req);
        // An existing key answers first, also while draining: repeating a submit is safe.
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
            log: LogInfo {
                stdout_bytes: 0,
                stderr_bytes: 0,
                truncated: false,
            },
        };
        let order = self.runs.len() as u64;
        self.runs.push(Entry {
            rec,
            order,
            end: None,
        });
        self.schedule(now);
        self.advance(now);
        to_value(&SubmitResult {
            created: true,
            run: self.runs[order as usize].rec.clone(),
        })
    }

    fn list(&self, a: ListArgs) -> Result<Value, ErrorBody> {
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
        let runs: Vec<RunRecord> = matching.by_ref().take(limit).cloned().collect();
        let truncated = matching.next().is_some();
        to_value(&ListResult {
            runs,
            as_of_seq: self.seq,
            truncated,
        })
    }

    fn cancel(&mut self, now: u64, a: CancelArgs) -> Result<Value, ErrorBody> {
        let i = self.find(&a.project, &a.run_id)?;
        let outcome = Outcome::Cancelled { reason: a.reason };
        match self.runs[i].rec.state {
            RunState::Finished => {}
            RunState::Queued => {
                self.finish(i, now, outcome);
                self.schedule(now);
            }
            RunState::Running => {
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
        // `after: 0` reads from the oldest stored event (section 6); any other cursor must
        // lie inside the window, or the client has missed events (or the database was reset).
        if a.after != 0 && (a.after + 1 < oldest || a.after > latest) {
            return Err(ErrorBody::new(
                ErrorCode::CursorExpired,
                format!(
                    "events after {} are no longer stored; rebuild with list, then read events from as_of_seq",
                    a.after
                ),
            )
            .with_details(json!({ "oldest_seq": oldest, "latest_seq": latest })));
        }
        let limit = a
            .limit
            .unwrap_or(defaults::EVENTS_LIMIT)
            .min(defaults::EVENTS_LIMIT_MAX) as usize;
        let events: Vec<Event> = self
            .events
            .iter()
            .filter(|e| e.seq > a.after)
            .take(limit)
            .cloned()
            .collect();
        to_value(&EventsResult {
            events,
            oldest_seq: oldest,
            latest_seq: latest,
        })
    }

    fn status(&self, now: u64) -> Result<Value, ErrorBody> {
        let holder = self.heavy_holder().map(|e| HeavyHolder {
            project: Some(e.rec.project.clone()),
            run_id: Some(e.rec.run_id.clone()),
            label: None,
            pid: e.rec.pid.unwrap_or(0),
            since: e.rec.started_at.clone().unwrap_or_default(),
        });
        to_value(&StatusResult {
            daemon: DaemonInfo {
                version: crate::VERSION.to_string(),
                proto: self.opts.proto,
                pid: std::process::id(),
                started_at: rfc3339(self.started_ms),
                state: self.state(),
            },
            slots: Slots {
                total: self.opts.slots,
                used: self.count(RunState::Running),
                cpu_budget_percent: defaults::CPU_BUDGET_PERCENT,
                heavy: HeavySlot {
                    total: HEAVY_SLOTS,
                    holder,
                },
            },
            runs: RunCounts {
                queued: self.count(RunState::Queued),
                running: self.count(RunState::Running),
                silent: 0,
            },
            engines: self
                .engines
                .iter()
                .map(|(project, e)| EngineInfo {
                    project: project.clone(),
                    engine: e.engine.clone(),
                    state: if now.saturating_sub(e.last_ms) <= 3 * e.interval_s * 1000 {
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
            sessions: self.sessions.values().cloned().collect(),
            latest_seq: self.seq,
        })
    }
}

// ---------------------------------------------------------------- fingerprint

/// Digest of the canonical request: defaults filled in, keys sorted (serde_json objects are
/// ordered maps), element order of `cmd` and `inherit` kept. 64-bit FNV-1a, 16 hex digits.
pub fn fingerprint(req: &RunRequest) -> String {
    let env = req.env.clone().unwrap_or_default();
    let mut canon = json!({
        "project": req.project,
        "run_id": req.run_id,
        "cmd": req.cmd,
        "cwd": req.cwd,
        "env": {
            "inherit": env.inherit,
            "set": env.set,
            "allow_anthropic": env.allow_anthropic.unwrap_or(false),
        },
        "limits": req.limits.clone().unwrap_or_default().effective(),
        "timeout_s": req.timeout_s,
        "silence_s": req.silence_s.unwrap_or(defaults::SILENCE_S),
        "slot": req.slot.unwrap_or_default(),
        "priority": req.priority.unwrap_or(0),
    });
    if let Some(task) = &req.task {
        canon["task"] = json!(task);
    }
    if let Some(stdin) = &req.stdin {
        canon["stdin"] = json!({ "path": stdin.path });
    }
    let text = serde_json::to_string(&canon).expect("canonical form serializes");
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

// ---------------------------------------------------------------- time

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// `2026-12-11T09:30:00.120Z` from Unix milliseconds.
pub fn rfc3339(ms: u64) -> String {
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
