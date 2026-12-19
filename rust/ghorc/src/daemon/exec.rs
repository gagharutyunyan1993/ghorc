//! The attempt executor: what the core (queue and store) and `run/` say to each other.
//!
//! The core calls [`Executor::launch`] once it has recorded `starting` (the intent comes
//! before the process, `docs/v2/protocol.md` 5.3). The executor creates the process through
//! `run::start` and reports to the core's [`Sink`]: `running` when the process exists,
//! suspended, inside its job (before any code of it runs), then the outcome, keyed by the
//! attempt, never needing a `Run` (Q-S1-5: when the process cannot be resumed the outcome
//! arrives inside `launch`, before the executor owns the `Run`), then `finished` once the
//! tree is gone and the logs are closed. From the core it receives the spec of the attempt,
//! [`Executor::cancel`], and the clock: [`Executor::tick`] (silence, process count, reaping
//! of finished attempts, the CPU shares) every few hundred milliseconds. The deadline is
//! `run/`'s: it counts from the start of the process and ends the attempt with `timed_out`.
//!
//! Sink methods are never called with the executor's lock held, so a sink may call back.
//! `outcome` and `finished` run on `run/`'s threads (or inside `launch`). The key is in the
//! executor's table from the first moment of `launch` (state "starting"), so a `cancel` that
//! comes while the process is still being created (from `Sink::running`, say) is not lost: it
//! is remembered, answered `Won`, and carried out the moment `run::start` returns. One key,
//! one `launch`: a second `launch` of a key the table holds is refused.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime};

use serde_json::json;

use super::logs::{self, LogState};
use crate::proto::{
    EffectiveLimits, ErrorBody, ErrorCode, LogsArgs, LogsResult, Outcome, StartFailure, defaults,
};
use crate::run::{self, EnvVars, Hooks, Run, Snapshot, Spec, StartError, Started};

/// The key of an attempt: `(project, run_id)`.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Key {
    pub project: String,
    pub run_id: String,
}

impl Key {
    pub fn new(project: &str, run_id: &str) -> Key {
        let (project, run_id) = (project.into(), run_id.into());
        Key { project, run_id }
    }
}

/// What the core gives for one attempt; everything is resolved (env built by `run::build_env`).
#[derive(Debug, Clone)]
pub struct Launch {
    pub key: Key,
    pub cmd: Vec<String>,
    pub cwd: PathBuf,
    pub stdin: Option<PathBuf>,
    pub env: EnvVars,
    pub limits: EffectiveLimits,
    pub timeout_s: u64,
    /// No output for this long makes the attempt silent; 0 never does.
    pub silence_s: u64,
    /// A listed command: the SHA-256 the program file must still have at the start.
    pub pin: Option<String>,
}

/// A change of a watched flag of a running attempt (events and alerts are the core's).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Watch {
    /// No output since `since` (the last output, or the start, plus `silence_s`).
    Silent {
        since: SystemTime,
    },
    OutputResumed,
    /// The tree reached `processes_warn` (alert `run_processes_high`).
    ProcessesHigh {
        processes: u32,
    },
    ProcessesNormal,
    /// The killed tree has not left its job (`Snapshot::tree_stuck`); told once.
    TreeStuck,
}

/// The core's side of the seam.
pub trait Sink: Send + Sync + 'static {
    /// The process exists, suspended; record `running` (pid, creation, `deadline`) now.
    fn running(&self, key: &Key, started: Started, deadline: SystemTime);
    /// The winning outcome, first recorded wins; `Err` says why it could not be written.
    fn outcome(&self, key: &Key, outcome: &Outcome) -> Result<(), String>;
    fn watch(&self, key: &Key, change: Watch);
    /// The tree is gone and the logs are closed: the slot is free, the snapshot is final
    /// (`truncated` and `log_failed` for `logs`, `finished_at`, `exit_code`).
    fn finished(&self, key: &Key, snapshot: &Snapshot);
}

/// Settings of the machine the executor needs.
#[derive(Debug, Clone)]
pub struct Config {
    /// `runs\` of the state directory.
    pub runs_dir: PathBuf,
    /// Ceiling of `timeout_s` and `start_within_s`; at most `run::TIMEOUT_CEILING_S`.
    pub deadline_ceiling_s: u64,
    /// CPU shared equally by the running attempts, percent of the machine.
    pub cpu_budget_percent: u32,
}

impl Config {
    pub fn new(runs_dir: PathBuf) -> Config {
        Config {
            runs_dir,
            deadline_ceiling_s: run::TIMEOUT_CEILING_S,
            cpu_budget_percent: defaults::CPU_BUDGET_PERCENT,
        }
    }
}

/// `invalid_request` (with `field`) for a `timeout_s` or `start_within_s` above the ceiling:
/// such an attempt is refused, never started without a deadline (Q-S1-1).
pub fn check_deadlines(
    timeout_s: u64,
    start_within_s: Option<u64>,
    ceiling_s: u64,
) -> Result<(), ErrorBody> {
    let ceiling = ceiling_s.min(run::TIMEOUT_CEILING_S);
    for (field, v) in [
        ("timeout_s", Some(timeout_s)),
        ("start_within_s", start_within_s),
    ] {
        if v.is_some_and(|v| v > ceiling) {
            let message = format!("{field} is above the ceiling of {ceiling} s");
            return Err(ErrorBody::new(ErrorCode::InvalidRequest, message)
                .with_details(json!({ "field": field })));
        }
    }
    Ok(())
}

/// The CPU an attempt may use when `running` attempts share `budget` percent equally. Every
/// attempt gets at least 1 %, so with more attempts than `budget` the shares add up to more
/// than the budget (the slots of a machine are fewer than that).
pub fn cpu_share(budget: u32, running: usize) -> u32 {
    (budget / u32::try_from(running.max(1)).unwrap_or(u32::MAX)).clamp(1, 100)
}

/// What `cancel` found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cancelled {
    /// The cancel is the outcome of the attempt.
    Won,
    /// An outcome was recorded first.
    Lost,
    /// No such attempt is held here (never launched, or already finished and reaped).
    Unknown,
}

struct Live {
    /// `None` while the process is being created (`launch` is inside `run::start`).
    run: Option<Arc<Run>>,
    /// A `cancel` came while `run` was `None`: the first reason, carried out after the start.
    cancel_requested: Option<Option<String>>,
    silence_s: u64,
    /// The attempt's own CPU ceiling (`limits.cpu_max_percent`), the share cannot exceed it.
    own_cpu: u32,
    cpu_applied: u32,
    silent: bool,
    high: bool,
    stuck: bool,
}

type StartFn = fn(&Spec, Hooks) -> Result<Run, StartError>;

pub struct Executor {
    cfg: Config,
    sink: Arc<dyn Sink>,
    live: Mutex<HashMap<Key, Live>>,
    start: StartFn,
}

impl Executor {
    pub fn new(cfg: Config, sink: Arc<dyn Sink>) -> Executor {
        Executor {
            cfg,
            sink,
            live: Mutex::new(HashMap::new()),
            start: run::start,
        }
    }

    fn live(&self) -> MutexGuard<'_, HashMap<Key, Live>> {
        self.live.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn dir(&self, key: &Key) -> PathBuf {
        self.cfg
            .runs_dir
            .join(logs::key_dir_name(&key.project, &key.run_id))
    }

    /// Starts the attempt; `starting` is recorded already. `Err`: the process could not be
    /// created, and `Sink::outcome` got `start_failed` for it; except when the key is already
    /// held (one key, one `launch`): that is refused with no outcome, nothing of the first
    /// attempt is touched. A `cancel` that came during the start is carried out before `launch`
    /// returns `Ok`; if the process could not be created, `start_failed` is the outcome.
    pub fn launch(&self, a: Launch) -> Result<(), StartError> {
        let dir = self.dir(&a.key);
        // The key enters the table first: `cancel` finds it, `prune_logs` spares its directory.
        let mut limits = a.limits.clone();
        {
            let mut live = self.live();
            if live.contains_key(&a.key) {
                return Err(StartError {
                    code: StartFailure::CreateFailed,
                    message: "the attempt is already launched".into(),
                });
            }
            let share = cpu_share(self.cfg.cpu_budget_percent, live.len() + 1);
            limits.cpu_max_percent = limits.cpu_max_percent.min(share);
            live.insert(
                a.key.clone(),
                Live {
                    run: None,
                    cancel_requested: None,
                    silence_s: a.silence_s,
                    own_cpu: a.limits.cpu_max_percent,
                    cpu_applied: limits.cpu_max_percent,
                    silent: false,
                    high: false,
                    stuck: false,
                },
            );
        }
        if let Err(e) = std::fs::create_dir_all(&dir) {
            self.live().remove(&a.key);
            let err = StartError {
                code: StartFailure::CreateFailed,
                message: format!(
                    "cannot create the log directory (os error {})",
                    e.raw_os_error().unwrap_or(0)
                ),
            };
            let _ = self.sink.outcome(&a.key, &err.outcome());
            return Err(err);
        }
        let spec = Spec {
            cmd: a.cmd,
            cwd: a.cwd,
            stdin: a.stdin,
            env: a.env,
            limits,
            timeout_s: a.timeout_s,
            stdout_log: logs::file_of(&dir, crate::proto::LogStream::Stdout),
            stderr_log: logs::file_of(&dir, crate::proto::LogStream::Stderr),
        };
        let timeout = Duration::from_secs(run::effective_timeout_s(a.timeout_s));
        let (sink, key) = (self.sink.clone(), a.key.clone());
        let hooks = Hooks {
            before_resume: Some(Box::new(move |s: Started| {
                sink.running(&key, s, s.at + timeout);
            })),
            on_outcome: {
                let (sink, key) = (self.sink.clone(), a.key.clone());
                Some(Box::new(move |o: &Outcome| sink.outcome(&key, o)))
            },
        };
        let from = std::time::Instant::now();
        // A panic of the start or of `Sink::running` must not leave the key held for good.
        let started = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| match &a.pin {
            Some(hash) => run::start_pinned(&spec, hash, hooks),
            None => (self.start)(&spec, hooks),
        }));
        let started = started.unwrap_or_else(|_| {
            Err(StartError {
                code: StartFailure::CreateFailed,
                message: "internal error while creating the process".into(),
            })
        });
        match started {
            Err(e) => {
                self.live().remove(&a.key);
                let _ = self.sink.outcome(&a.key, &e.outcome());
                Err(e)
            }
            Ok(run) => {
                super::host::record_spawn(from.elapsed());
                let run = Arc::new(run);
                let deferred = {
                    let mut live = self.live();
                    let l = live
                        .get_mut(&a.key)
                        .expect("held since the start of launch");
                    l.run = Some(run.clone());
                    let deferred = l.cancel_requested.take();
                    self.rebalance(&mut live);
                    deferred
                };
                if let Some(reason) = deferred {
                    // Lost if an outcome (the deadline, an exit) was recorded first.
                    let _ = run.cancel(reason);
                }
                Ok(())
            }
        }
    }

    /// Re-divides the CPU budget among the held attempts: those that already have a process and
    /// those being started, and also the ended ones that `tick` has not reaped yet (the share
    /// grows once it has). A failed `set_cpu_percent` leaves `cpu_applied` as it was, so the
    /// next call (every `tick`) tries again.
    fn rebalance(&self, live: &mut HashMap<Key, Live>) {
        let share = cpu_share(self.cfg.cpu_budget_percent, live.len());
        for l in live.values_mut() {
            let cap = l.own_cpu.min(share);
            let Some(run) = &l.run else { continue };
            if cap != l.cpu_applied && run.set_cpu_percent(cap).is_ok() {
                l.cpu_applied = cap;
            }
        }
    }

    /// The CPU ceiling last applied to a live attempt, percent of the machine.
    pub fn cpu_percent(&self, key: &Key) -> Option<u32> {
        self.live().get(key).map(|l| l.cpu_applied)
    }

    /// Cancels the attempt; its tree is killed at once. While the process is still being
    /// created the cancel is remembered and answered `Won`: it is carried out when the start
    /// returns (and lost then if the attempt had an outcome by that time, or if no process
    /// could be created).
    pub fn cancel(&self, key: &Key, reason: Option<String>) -> Cancelled {
        let run = {
            let mut live = self.live();
            match live.get_mut(key) {
                None => return Cancelled::Unknown,
                Some(l) => match &l.run {
                    Some(r) => r.clone(),
                    None => {
                        l.cancel_requested.get_or_insert(reason);
                        return Cancelled::Won;
                    }
                },
            }
        };
        if run.cancel(reason) {
            Cancelled::Won
        } else {
            Cancelled::Lost
        }
    }

    /// Number of attempts the executor holds (starting, running, or ending and not yet reaped).
    pub fn live_count(&self) -> usize {
        self.live().len()
    }

    /// Whether `pid` is a process of a held attempt. `Err`: it cannot be told (no such running
    /// process, or an attempt whose job is not known yet).
    pub fn runs_in_attempt(&self, pid: u32) -> std::io::Result<bool> {
        // A process that runs keeps its job busy, so its attempt is still held, not reaped.
        let process = run::open_running(pid)?;
        for l in self.live().values() {
            // Not seen under the lock of the core, which `launch` is called under.
            let Some(run) = &l.run else {
                return Err(std::io::Error::other("an attempt is being started"));
            };
            if run.contains(&process)? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// The figures of a live attempt; `None` once it is reaped.
    pub fn snapshot(&self, key: &Key) -> Option<Snapshot> {
        self.live().get(key)?.run.as_ref().map(|r| r.snapshot())
    }

    /// The log state of a live attempt, for [`logs::read`]; `None` once it is reaped.
    pub fn log_state(&self, key: &Key) -> Option<LogState> {
        self.live().get(key).map(|l| match &l.run {
            Some(run) => {
                let s = run.snapshot();
                LogState {
                    finished: s.finished,
                    truncated: s.truncated,
                }
            }
            None => LogState::default(),
        })
    }

    /// `logs` for an attempt of this executor.
    pub fn read_logs(&self, args: &LogsArgs, state: LogState) -> Result<LogsResult, ErrorBody> {
        let key = Key::new(&args.project, &args.run_id);
        logs::read(&self.dir(&key), args, state)
    }

    /// Removes the logs of one finished attempt; a directory still open stays for `prune_logs`.
    pub fn remove_logs(&self, key: &Key) {
        let _ = std::fs::remove_dir_all(self.dir(key));
    }

    /// Removes old logs (plan 1.2); logs of live attempts stay.
    pub fn prune_logs(&self, now: SystemTime) -> logs::Pruned {
        let live = self
            .live()
            .keys()
            .map(|k| logs::key_dir_name(&k.project, &k.run_id))
            .collect();
        let keep = Duration::from_secs(logs::KEEP_DAYS * 86_400);
        logs::prune(&self.cfg.runs_dir, now, (keep, logs::KEEP_BYTES), &live)
    }

    /// The clock: reports changes of silence and process count, reaps finished attempts
    /// (`Sink::finished`) and re-divides the CPU. Call it every 250 ms or so; the slot of
    /// an attempt is free once this has reaped it.
    pub fn tick(&self, now: SystemTime) {
        let (mut changes, mut done) = (Vec::new(), Vec::new());
        {
            let mut live = self.live();
            for (key, l) in live.iter_mut() {
                let Some(run) = &l.run else { continue };
                let snap = run.snapshot();
                if snap.finished {
                    done.push((key.clone(), snap));
                    continue;
                }
                if snap.outcome.is_some() {
                    if snap.tree_stuck && !l.stuck {
                        l.stuck = true;
                        changes.push((key.clone(), Watch::TreeStuck));
                    }
                    continue;
                }
                let last = snap.last_output.unwrap_or(run.started().at);
                let quiet_since = last.checked_add(Duration::from_secs(l.silence_s));
                let silent = l.silence_s > 0 && quiet_since.is_some_and(|q| now >= q);
                if let (true, false, Some(since)) = (silent, l.silent, quiet_since) {
                    changes.push((key.clone(), Watch::Silent { since }));
                } else if !silent && l.silent {
                    changes.push((key.clone(), Watch::OutputResumed));
                }
                l.silent = silent;
                if snap.processes_high != l.high {
                    l.high = snap.processes_high;
                    changes.push((
                        key.clone(),
                        if l.high {
                            Watch::ProcessesHigh {
                                processes: snap.processes,
                            }
                        } else {
                            Watch::ProcessesNormal
                        },
                    ));
                }
            }
            for (key, _) in &done {
                live.remove(key);
            }
            self.rebalance(&mut live);
        }
        for (key, change) in changes {
            self.sink.watch(&key, change);
        }
        for (key, snap) in done {
            self.sink.finished(&key, &snap);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread::ThreadId;

    #[derive(Default)]
    struct Rec {
        events: Mutex<Vec<(String, ThreadId)>>,
    }

    impl Rec {
        fn add(&self, e: String) {
            self.events
                .lock()
                .unwrap()
                .push((e, std::thread::current().id()));
        }

        fn names(&self) -> Vec<String> {
            self.events
                .lock()
                .unwrap()
                .iter()
                .map(|e| e.0.clone())
                .collect()
        }
    }

    impl Sink for Rec {
        fn running(&self, _: &Key, _: Started, _: SystemTime) {
            self.add("running".into());
        }
        fn outcome(&self, _: &Key, o: &Outcome) -> Result<(), String> {
            self.add(format!("outcome {o:?}"));
            Ok(())
        }
        fn watch(&self, _: &Key, w: Watch) {
            self.add(format!("watch {w:?}"));
        }
        fn finished(&self, _: &Key, s: &Snapshot) {
            self.add(format!("finished {}", s.outcome.is_some()));
        }
    }

    #[test]
    fn deadlines_above_the_ceiling_are_invalid_request() {
        let week = run::TIMEOUT_CEILING_S;
        assert!(check_deadlines(week, Some(week), u64::MAX).is_ok());
        for (t, w) in [(u64::MAX, None), (week + 1, None), (60, Some(u64::MAX))] {
            let e = check_deadlines(t, w, week).unwrap_err();
            assert_eq!(e.code, ErrorCode::InvalidRequest);
            let field = e.details.unwrap()["field"].as_str().unwrap().to_string();
            assert_eq!(
                field,
                if w.is_some() {
                    "start_within_s"
                } else {
                    "timeout_s"
                }
            );
        }
        // A machine setting above what `run/` can honour does not raise the ceiling.
        assert!(check_deadlines(week + 1, None, u64::MAX).is_err());
        assert!(check_deadlines(61, None, 60).is_err());
    }

    /// A panic of `run::start` (or of `Sink::running` inside it) leaves nothing held: the key
    /// is free, an outcome is reported, the caller gets an error.
    #[test]
    fn a_panic_in_start_holds_nothing() {
        fn panics(_: &Spec, _: Hooks) -> Result<Run, StartError> {
            panic!("a start that panics");
        }
        let root = std::env::temp_dir().join(format!("ghorc-exec-panic-{}", std::process::id()));
        let rec = Arc::new(Rec::default());
        let mut ex = Executor::new(Config::new(root.join("runs")), rec.clone());
        ex.start = panics;
        let launch = Launch {
            key: Key {
                project: "p".into(),
                run_id: "boom".into(),
            },
            cmd: vec!["x".into()],
            cwd: root.clone(),
            stdin: None,
            env: Vec::new(),
            limits: EffectiveLimits {
                memory_mib: 256,
                cpu_max_percent: 50,
                processes_warn: 16,
                processes_max: 32,
                log_max_bytes: 1 << 20,
            },
            timeout_s: 60,
            silence_s: 0,
            pin: None,
        };
        let err = ex.launch(launch.clone()).unwrap_err();
        assert_eq!(err.code, StartFailure::CreateFailed);
        assert_eq!(ex.live_count(), 0);
        assert_eq!(rec.names().len(), 1, "{:?}", rec.names());
        assert_eq!(ex.cancel(&launch.key, None), Cancelled::Unknown);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn the_cpu_budget_is_shared_equally() {
        let shares: Vec<u32> = (0..5).map(|n| cpu_share(70, n)).collect();
        assert_eq!(shares, [70, 70, 35, 23, 17]);
        assert_eq!(cpu_share(70, 500), 1);
        assert_eq!(cpu_share(700, 1), 100);
    }

    /// Q-S1-5: a process that cannot be resumed ends with its outcome reported inside
    /// `launch`, on the caller's thread, before the executor holds any `Run`: the sink
    /// writes it by key alone.
    #[test]
    fn an_outcome_inside_launch_needs_no_run() {
        let root = std::env::temp_dir().join(format!("ghorc-exec-q5-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let sys = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
        let rec = Arc::new(Rec::default());
        let mut ex = Executor::new(Config::new(root.join("runs")), rec.clone());
        ex.start = run::start_unresumable;
        let daemon_env: Vec<(String, String)> = std::env::vars().collect();
        ex.launch(Launch {
            key: Key {
                project: "p".into(),
                run_id: "q5".into(),
            },
            cmd: vec![
                format!("{sys}\\System32\\cmd.exe"),
                "/c".into(),
                "exit".into(),
            ],
            cwd: root.clone(),
            stdin: None,
            env: run::build_env(None, "p", "q5", &daemon_env),
            limits: EffectiveLimits {
                memory_mib: 256,
                cpu_max_percent: 50,
                processes_warn: 16,
                processes_max: 32,
                log_max_bytes: 1 << 20,
            },
            timeout_s: 60,
            silence_s: 0,
            pin: None,
        })
        .expect("start is Ok once the hook has run");
        let killed = format!(
            "outcome Failed {{ exit_code: {} }}",
            i64::from(run::KILL_EXIT_CODE)
        );
        assert_eq!(rec.names(), ["running".to_string(), killed.clone()]);
        let me = std::thread::current().id();
        assert!(rec.events.lock().unwrap().iter().all(|e| e.1 == me));
        // The attempt is then reaped like any other.
        let end = std::time::Instant::now() + Duration::from_secs(10);
        while rec.names().len() < 3 {
            assert!(
                std::time::Instant::now() < end,
                "never finished: {:?}",
                rec.names()
            );
            ex.tick(SystemTime::now());
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(rec.names()[1..], [killed, "finished true".to_string()]);
        assert_eq!(ex.live_count(), 0);
    }
}
