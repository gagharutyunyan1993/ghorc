//! Ownership of one run attempt: its process tree in a Job Object, its limits, deadline,
//! cancellation, output logs and accounting (`docs/v2/protocol.md` 5.1, 5.2, 5.4).
//!
//! No queue, database or channel here (stage 2). The outcome is decided in memory, the first
//! recorded one wins; [`Hooks::on_outcome`] is the seam where the daemon writes it to its
//! database, [`Hooks::before_resume`] the one where it records the started process before any
//! code of it runs.

mod cmd;
mod output;
mod pin;
mod win;

use std::fs::File;
use std::os::windows::io::OwnedHandle;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::PathBuf;
use std::sync::mpsc;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime};

use crate::proto::{EffectiveLimits, KillLimit, Outcome, StartFailure, command_line};

pub use cmd::{EnvVars, build_env, resolve_program};
pub(crate) use pin::named;
pub use pin::{NOT_LISTED, sha256};
pub(crate) use win::SPAWN;
pub use win::{creation_of, creation_time, is_alive, open_running};

use output::{Reader, Stream};
use win::{Child, Job, Message};
use windows_sys::Win32::System::SystemServices::{
    JOB_OBJECT_MSG_ACTIVE_PROCESS_LIMIT, JOB_OBJECT_MSG_JOB_MEMORY_LIMIT,
    JOB_OBJECT_MSG_NEW_PROCESS,
};

/// Exit code of the processes the run kills itself (deadline, cancel, limit, end of the tree).
pub const KILL_EXIT_CODE: u32 = 0xC0DE_0001;
/// The longest deadline a run can have, seconds (7 days). A longer `timeout_s` is refused by
/// the daemon (`invalid_request`); `start` still never lets one overflow into "no deadline".
pub const TIMEOUT_CEILING_S: u64 = 7 * 24 * 3600;
/// The deadline a run is given for `timeout_s`: never more than [`TIMEOUT_CEILING_S`].
pub fn effective_timeout_s(timeout_s: u64) -> u64 {
    timeout_s.min(TIMEOUT_CEILING_S)
}
/// How often the tree is measured (memory, processes, CPU).
const SAMPLE: Duration = Duration::from_millis(250);
/// How long a killed tree may take to leave the job before the snapshot says `tree_stuck`.
const SETTLE_WAIT: Duration = Duration::from_secs(10);
/// How often the kill is repeated while the tree has not left the job.
const KILL_RETRY: Duration = Duration::from_millis(100);
/// How long the log readers may take to reach the end of their pipes once the tree is gone;
/// a reader still blocked then (a writer leaked out of the job) is cut.
const READER_WAIT: Duration = Duration::from_secs(2);

/// What to run (section 5.1), with everything resolved by the caller: the complete
/// environment ([`build_env`]), the limits in force, the log files.
#[derive(Debug, Clone)]
pub struct Spec {
    pub cmd: Vec<String>,
    pub cwd: PathBuf,
    /// File whose bytes go to stdin; `None` is an empty input.
    pub stdin: Option<PathBuf>,
    pub env: EnvVars,
    pub limits: EffectiveLimits,
    /// Deadline in seconds from the actual start; at most [`TIMEOUT_CEILING_S`] (more is
    /// cut to it, never read as "no deadline").
    pub timeout_s: u64,
    pub stdout_log: PathBuf,
    pub stderr_log: PathBuf,
}

/// The moment the process exists, suspended, inside its job.
#[derive(Debug, Clone, Copy)]
pub struct Started {
    pub pid: u32,
    pub at: SystemTime,
}

/// See [`Hooks::on_outcome`]; `Err` carries why the outcome could not be recorded.
pub type OnOutcome = Box<dyn FnOnce(&Outcome) -> Result<(), String> + Send>;

/// Seams for the owner of the run. Both run once at most.
#[derive(Default)]
pub struct Hooks {
    /// Called after the process is created and before its first thread runs; the deadline
    /// counts from `Started::at`. Every resource of the run already exists when it is called,
    /// so `start` returns `Ok` after it: if the process then cannot be resumed, the run
    /// ends with `failed { exit_code: KILL_EXIT_CODE }` (its tree is killed without having
    /// run), never with `start_failed`.
    pub before_resume: Option<Box<dyn FnOnce(Started) + Send>>,
    /// Called with the winning outcome once it is decided and before it is visible in the
    /// snapshot. No other outcome can be decided while it runs, but the run's lock is not
    /// held: the hook may take its own locks while other threads call [`Run::snapshot`] under
    /// them. An `Err` or a panic of the hook is kept in [`Snapshot::outcome_hook_error`]; the
    /// run goes on to kill the tree either way.
    pub on_outcome: Option<OnOutcome>,
}

/// The process could not be created (`start_failed`); `message` carries no paths.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StartError {
    pub code: StartFailure,
    pub message: String,
}

impl StartError {
    fn new(code: StartFailure, message: impl Into<String>) -> StartError {
        StartError {
            code,
            message: message.into(),
        }
    }

    fn os(code: StartFailure, what: &str, e: &std::io::Error) -> StartError {
        StartError::new(
            code,
            format!("{what} (os error {})", e.raw_os_error().unwrap_or(0)),
        )
    }

    pub fn outcome(&self) -> Outcome {
        Outcome::StartFailed {
            code: self.code,
            message: self.message.clone(),
        }
    }
}

/// The tree as last measured.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Snapshot {
    pub memory_mib: u64,
    pub peak_memory_mib: u64,
    pub processes: u32,
    pub peak_processes: u32,
    /// `processes` reached `processes_warn` (alarm `run_processes_high`).
    pub processes_high: bool,
    /// CPU of the tree since the previous measurement, percent of the machine.
    pub cpu_percent: u32,
    pub stdout_bytes: u64,
    pub stderr_bytes: u64,
    /// A stream reached `log_max_bytes`; further output was dropped.
    pub truncated: bool,
    /// A log reader could not be stopped (its write never returned) and was let go; its
    /// stream is also `log_failed`.
    pub reader_detached: bool,
    /// Output was lost for another reason: a log could not be written (disk full), or a
    /// reader was cut off because a writer of its pipe outlived the tree.
    pub log_failed: bool,
    /// Last output on either stream, for the silence flag.
    pub last_output: Option<SystemTime>,
    /// The recorded outcome; the tree may still be dying while `finished` is false.
    pub outcome: Option<Outcome>,
    /// The tree is gone and the logs are closed. Never set while a process of the tree is
    /// alive.
    pub finished: bool,
    /// The tree had not left the job `SETTLE_WAIT` (10 s) after the kill; the kill is
    /// repeated and `finished` waits until it does. Stays set once set.
    pub tree_stuck: bool,
    /// [`Hooks::on_outcome`] returned an error or panicked (the message).
    pub outcome_hook_error: Option<String>,
    /// Exit code of the main process, if it ended by itself.
    pub exit_code: Option<u32>,
    pub finished_at: Option<SystemTime>,
}

struct State {
    snap: Snapshot,
    on_outcome: Option<OnOutcome>,
    /// An outcome won and its hook runs; no other outcome may win.
    deciding: bool,
}

struct Shared {
    job: Job,
    limits: EffectiveLimits,
    state: Mutex<State>,
    done: Condvar,
    /// Signalled when an outcome that was being decided is recorded.
    decided: Condvar,
    out: Arc<Stream>,
    err: Arc<Stream>,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Records `outcome` unless one is recorded or being recorded already; true if this one
    /// won. The hook runs outside the lock.
    fn settle(&self, outcome: Outcome) -> bool {
        let hook = {
            let mut st = self.lock();
            if st.snap.outcome.is_some() || st.deciding {
                return false;
            }
            st.deciding = true;
            st.on_outcome.take()
        };
        let error = hook.and_then(|h| match catch_unwind(AssertUnwindSafe(|| h(&outcome))) {
            Ok(Ok(())) => None,
            Ok(Err(e)) => Some(e),
            Err(panic) => Some(format!(
                "on_outcome panicked: {}",
                panic
                    .downcast_ref::<&str>()
                    .copied()
                    .or_else(|| panic.downcast_ref::<String>().map(String::as_str))
                    .unwrap_or("non-string payload")
            )),
        });
        let mut st = self.lock();
        st.snap.outcome = Some(outcome);
        st.snap.outcome_hook_error = error;
        st.deciding = false;
        drop(st);
        self.decided.notify_all();
        self.job.wake();
        true
    }

    /// While another thread records its outcome (its hook runs), waits for it, at most `max`;
    /// true if it waited. Without this a deadline already passed would turn the monitor loop
    /// into a spin for as long as a slow hook runs.
    fn wait_decision(&self, max: Duration) -> bool {
        let st = self.lock();
        if !st.deciding {
            return false;
        }
        drop(
            self.decided
                .wait_timeout_while(st, max, |s| s.deciding)
                .unwrap_or_else(|e| e.into_inner()),
        );
        true
    }

    fn settled(&self) -> bool {
        self.lock().snap.outcome.is_some()
    }

    fn snapshot(&self) -> Snapshot {
        let mut snap = self.lock().snap.clone();
        (snap.stdout_bytes, snap.stderr_bytes) = (self.out.bytes(), self.err.bytes());
        snap.truncated = self.out.truncated() || self.err.truncated();
        snap.reader_detached = self.out.detached() || self.err.detached();
        snap.log_failed = self.out.failed() || self.err.failed();
        snap.last_output = self.out.last().max(self.err.last());
        snap
    }
}

/// A started run. Dropping the handle does not stop the run: the deadline still ends it.
pub struct Run {
    shared: Arc<Shared>,
    pid: u32,
    started: Started,
}

/// Starts `spec`. Returns only once the process runs inside its job (or with the reason it
/// could not be created); the run then lives on its own threads until its tree is gone.
pub fn start(spec: &Spec, hooks: Hooks) -> Result<Run, StartError> {
    start_with(spec, None, false, hooks, Child::resume)
}

/// [`start`] at normal priority and with no CPU ceiling (`limits.cpu_max_percent` is not
/// applied): the alarm command only. Everything else of the run holds.
pub fn start_urgent(spec: &Spec, hooks: Hooks) -> Result<Run, StartError> {
    start_with(spec, None, true, hooks, Child::resume)
}

/// [`start`] of a command of the list of allowed ones: the program must still be the file
/// whose SHA-256 is `hash`, else the run fails to start with [`NOT_LISTED`].
pub fn start_pinned(spec: &Spec, hash: &str, hooks: Hooks) -> Result<Run, StartError> {
    start_with(spec, Some(hash), false, hooks, Child::resume)
}

/// [`start`] whose resume of the process can be replaced, to reach the path where it fails.
#[cfg(test)]
pub(crate) fn start_unresumable(spec: &Spec, hooks: Hooks) -> Result<Run, StartError> {
    start_with(spec, None, false, hooks, |_| {
        Err(std::io::Error::other("resume refused"))
    })
}

fn start_with(
    spec: &Spec,
    hash: Option<&str>,
    urgent: bool,
    mut hooks: Hooks,
    resume: fn(&Child) -> std::io::Result<()>,
) -> Result<Run, StartError> {
    use StartFailure::*;
    let program = resolve_program(spec.cmd.first().map_or("", String::as_str), &spec.env);
    let not_listed = || StartError::new(CreateFailed, NOT_LISTED);
    // Held until the process exists: what was hashed is what is started.
    let held = match hash {
        None => None,
        Some(hash) => {
            let held = program.as_ref().ok().and_then(|p| pin::Held::open(p, hash));
            Some(held.ok_or_else(not_listed)?)
        }
    };
    let program = program.map_err(|code| {
        StartError::new(
            code,
            match code {
                BatchFile => "cmd[0] is not an .exe file; for .cmd or .bat call cmd.exe /c",
                _ => "cmd[0] is not an existing absolute path or a name found on the run's PATH",
            },
        )
    })?;
    if !(spec.cwd.is_absolute() && spec.cwd.is_dir()) {
        return Err(StartError::new(
            CwdNotFound,
            "cwd is not an existing directory",
        ));
    }
    let stdin = match &spec.stdin {
        Some(p) => File::open(p)
            .map_err(|e| StartError::os(StdinUnreadable, "stdin file cannot be opened", &e))?,
        None => {
            win::null_input().map_err(|e| StartError::os(CreateFailed, "cannot open NUL", &e))?
        }
    };
    let fail = |what: &'static str| move |e: std::io::Error| StartError::os(CreateFailed, what, &e);
    let l = &spec.limits;
    let cpu_max = (!urgent).then_some(l.cpu_max_percent);
    let job = Job::create(l.memory_mib, l.processes_max, cpu_max)
        .map_err(fail("cannot create the job"))?;
    let (out_r, out_w) = std::io::pipe().map_err(fail("cannot create a pipe"))?;
    let (err_r, err_w) = std::io::pipe().map_err(fail("cannot create a pipe"))?;
    let out_log = File::create(&spec.stdout_log).map_err(fail("cannot create the stdout log"))?;
    let err_log = File::create(&spec.stderr_log).map_err(fail("cannot create the stderr log"))?;
    let create = win::Create {
        program: &program,
        cmdline: &command_line(&spec.cmd),
        env: &spec.env,
        cwd: &spec.cwd,
        stdio: [&stdin, &out_w, &err_w],
    };
    let child = win::create(&create, &job).map_err(fail("CreateProcess failed"))?;
    // A folder or a link on the way may have been swapped under the path.
    if let Some(held) = &held
        && !child.image().is_some_and(|image| held.is(&image))
    {
        job.terminate(KILL_EXIT_CODE);
        return Err(not_listed());
    }
    drop(held);
    // The child holds its own copies; ours would keep the pipes open after the tree is gone.
    drop((stdin, out_w, err_w));
    let started = Started {
        pid: child.pid,
        at: SystemTime::now(),
    };
    let start = Instant::now();
    let (out, err) = (
        Arc::new(Stream::new(l.log_max_bytes)),
        Arc::new(Stream::new(l.log_max_bytes)),
    );
    // From here on an early return or a panic drops the last owner of the job: the
    // suspended process dies with it, the pipes break and the readers end.
    let readers = [
        output::spawn(out_r, out_log, out.clone()).map_err(fail("cannot start a log reader"))?,
        output::spawn(err_r, err_log, err.clone()).map_err(fail("cannot start a log reader"))?,
    ];
    let shared = Arc::new(Shared {
        job,
        limits: l.clone(),
        state: Mutex::new(State {
            snap: Snapshot::default(),
            on_outcome: hooks.on_outcome.take(),
            deciding: false,
        }),
        done: Condvar::new(),
        decided: Condvar::new(),
        out,
        err,
    });
    // The monitor exists before `before_resume`, so nothing can fail after the hook; it
    // starts once it receives the resumed child, and ends at once if `start` gives up.
    let timeout_s = effective_timeout_s(spec.timeout_s);
    let deadline = start + Duration::from_secs(timeout_s);
    let (go, gate) = mpsc::sync_channel::<Child>(1);
    let sh = shared.clone();
    std::thread::Builder::new()
        .name(format!("run-{}", child.pid))
        .spawn(move || {
            if let Ok(child) = gate.recv() {
                monitor(&sh, &child, (deadline, timeout_s), readers);
            }
        })
        .map_err(fail("cannot start the monitor thread"))?;
    if let Some(hook) = hooks.before_resume.take() {
        hook(started);
    }
    if resume(&child).is_err() {
        // The process never ran; the monitor kills it and ends the run.
        shared.settle(Outcome::Failed {
            exit_code: i64::from(KILL_EXIT_CODE),
        });
    }
    // The receiver lives until it gets the child: the send cannot fail.
    let _ = go.send(child);
    Ok(Run {
        shared,
        pid: started.pid,
        started,
    })
}

impl Run {
    pub fn pid(&self) -> u32 {
        self.pid
    }

    pub fn started(&self) -> Started {
        self.started
    }

    /// Records `cancelled` unless an outcome is recorded already, then kills the tree.
    /// True if the cancel won.
    pub fn cancel(&self, reason: Option<String>) -> bool {
        self.shared.settle(Outcome::Cancelled { reason })
    }

    /// Whether `process` ([`open_running`]) is in the job of this run, nested jobs included.
    pub fn contains(&self, process: &OwnedHandle) -> std::io::Result<bool> {
        self.shared.job.contains(process)
    }

    /// Tests: whether the job of the tree has a CPU ceiling.
    #[doc(hidden)]
    pub fn cpu_capped(&self) -> bool {
        self.shared.job.cpu_capped()
    }

    /// Changes the hard CPU ceiling of the tree, percent of the machine.
    pub fn set_cpu_percent(&self, percent: u32) -> std::io::Result<()> {
        self.shared.job.set_cpu_percent(percent)
    }

    pub fn snapshot(&self) -> Snapshot {
        self.shared.snapshot()
    }

    /// Waits until the tree is gone and the logs are closed.
    pub fn wait(&self) -> Snapshot {
        self.wait_timeout(Duration::MAX).expect("no timeout")
    }

    /// [`Run::wait`] for at most `timeout`; `None` if the run has not finished by then.
    pub fn wait_timeout(&self, timeout: Duration) -> Option<Snapshot> {
        let end = Instant::now().checked_add(timeout);
        let mut st = self.shared.lock();
        while !st.snap.finished {
            let left = end.map_or(Duration::from_secs(3600), |e| {
                e.saturating_duration_since(Instant::now())
            });
            if left.is_zero() {
                return None;
            }
            st = self
                .shared
                .done
                .wait_timeout(st, left)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
        drop(st);
        Some(self.shared.snapshot())
    }
}

/// Measures the tree into the snapshot.
struct Sampler {
    last: Option<(Instant, u64)>,
    cpus: u64,
}

impl Sampler {
    fn processes(sh: &Shared) {
        let active = sh.job.accounting().active;
        let mut st = sh.lock();
        Sampler::count(sh, &mut st.snap, active);
    }

    /// The job counts a refused process for a moment, so it may show `processes_max + 1`.
    fn count(sh: &Shared, s: &mut Snapshot, active: u32) {
        s.processes = active;
        s.peak_processes = s.peak_processes.max(active).min(sh.limits.processes_max);
        s.processes_high = active >= sh.limits.processes_warn;
    }

    fn sample(&mut self, sh: &Shared) {
        let acc = sh.job.accounting();
        let now = Instant::now();
        let cpu = self.last.map_or(0, |(t, used)| {
            let wall = now.duration_since(t).as_nanos() as u64 / 100 * self.cpus;
            (acc.cpu_100ns.saturating_sub(used) * 100)
                .checked_div(wall)
                .unwrap_or(0)
        });
        self.last = Some((now, acc.cpu_100ns));
        let (memory, peak) = (sh.job.memory() >> 20, sh.job.peak_memory() >> 20);
        let mut st = sh.lock();
        let s = &mut st.snap;
        Sampler::count(sh, s, acc.active);
        s.memory_mib = memory;
        s.peak_memory_mib = s.peak_memory_mib.max(peak).max(memory);
        s.cpu_percent = u32::try_from(cpu.min(100)).unwrap_or(100);
    }
}

fn limit_outcome(msg: u32, limits: &EffectiveLimits) -> Option<Outcome> {
    match msg {
        JOB_OBJECT_MSG_JOB_MEMORY_LIMIT => Some(Outcome::Killed {
            limit: KillLimit::Memory,
            ceiling: limits.memory_mib,
        }),
        JOB_OBJECT_MSG_ACTIVE_PROCESS_LIMIT => Some(Outcome::Killed {
            limit: KillLimit::Processes,
            ceiling: u64::from(limits.processes_max),
        }),
        _ => None,
    }
}

/// Reads all pending job messages; a limit message records its outcome.
fn drain(sh: &Shared, first: Option<Message>) {
    let mut next = first;
    while let Some(msg) = next {
        if let Message::Job(m, _) = msg {
            if let Some(o) = limit_outcome(m, &sh.limits) {
                sh.settle(o);
            } else if m == JOB_OBJECT_MSG_NEW_PROCESS {
                Sampler::processes(sh);
            }
        }
        next = sh.job.next_message(0);
    }
}

/// The life of a started run: waits for the first of exit, limit, deadline and cancel, then
/// kills the tree, waits for it to leave the job and closes the logs.
fn monitor(
    sh: &Shared,
    child: &Child,
    (deadline, timeout_s): (Instant, u64),
    readers: [Reader; 2],
) {
    let mut sampler = Sampler {
        last: None,
        cpus: u64::from(win::processors()),
    };
    sampler.sample(sh);
    let mut next_sample = Instant::now() + SAMPLE;
    let mut exit_code = None;
    while !sh.settled() {
        if sh.wait_decision(SAMPLE) {
            continue;
        }
        let now = Instant::now();
        let until = deadline.min(next_sample);
        let wait = until
            .saturating_duration_since(now)
            .as_millis()
            .min(u128::from(SAMPLE.as_millis() as u32));
        let first = sh.job.next_message(wait as u32);
        // Limit messages queued before the exit is seen win over the exit.
        drain(sh, first);
        if let Some(code) = child.exit_code() {
            drain(sh, None);
            exit_code = Some(code);
            sh.settle(if code == 0 {
                Outcome::Succeeded
            } else {
                Outcome::Failed {
                    exit_code: i64::from(code),
                }
            });
        }
        let now = Instant::now();
        if now >= deadline {
            sh.settle(Outcome::TimedOut { timeout_s });
        }
        if now >= next_sample {
            sampler.sample(sh);
            next_sample = now + SAMPLE;
        }
    }
    sampler.sample(sh);
    reap(
        || sh.job.terminate(KILL_EXIT_CODE),
        // A job that cannot be queried counts as not empty.
        || sh.job.active().unwrap_or(u32::MAX),
        (SETTLE_WAIT, KILL_RETRY),
        || sh.lock().snap.tree_stuck = true,
    );
    let peak = sh.job.peak_memory() >> 20;
    let end = Instant::now() + READER_WAIT;
    for r in &readers {
        while !r.is_finished() && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(5));
        }
    }
    for r in readers {
        r.cut();
    }
    let mut st = sh.lock();
    st.snap.peak_memory_mib = st.snap.peak_memory_mib.max(peak);
    (
        st.snap.processes,
        st.snap.memory_mib,
        st.snap.cpu_percent,
        st.snap.processes_high,
    ) = (0, 0, 0, false);
    st.snap.exit_code = exit_code.or_else(|| child.exit_code().filter(|&c| c != KILL_EXIT_CODE));
    st.snap.finished = true;
    st.snap.finished_at = Some(SystemTime::now());
    drop(st);
    sh.done.notify_all();
}

/// Kills the tree until no process of it is left: `terminate` again every `retry`, as long as
/// `active` is above zero; `on_stuck` once if that lasts `stuck_after`. Returns only when the
/// tree is gone.
fn reap(
    terminate: impl Fn(),
    active: impl Fn() -> u32,
    (stuck_after, retry): (Duration, Duration),
    on_stuck: impl FnOnce(),
) {
    let begin = Instant::now();
    let mut on_stuck = Some(on_stuck);
    loop {
        terminate();
        let next = Instant::now() + retry;
        while active() > 0 && Instant::now() < next {
            std::thread::sleep(Duration::from_millis(5));
        }
        if active() == 0 {
            return;
        }
        if begin.elapsed() >= stuck_after
            && let Some(f) = on_stuck.take()
        {
            f();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    /// Q-S1-1: no `timeout_s` can overflow into a run without a deadline.
    #[test]
    fn the_deadline_is_capped() {
        assert_eq!(effective_timeout_s(u64::MAX), TIMEOUT_CEILING_S);
        assert_eq!(
            effective_timeout_s(TIMEOUT_CEILING_S + 1),
            TIMEOUT_CEILING_S
        );
        assert_eq!(effective_timeout_s(60), 60);
        let now = Instant::now();
        assert!(
            now.checked_add(Duration::from_secs(effective_timeout_s(u64::MAX)))
                .is_some()
        );
    }

    #[test]
    fn reap_returns_only_once_the_tree_is_gone() {
        let (kills, stuck) = (Cell::new(0u32), Cell::new(0u32));
        // A tree that survives the first 30 kills.
        reap(
            || kills.set(kills.get() + 1),
            || u32::from(kills.get() <= 30),
            (Duration::from_millis(20), Duration::from_millis(1)),
            || stuck.set(stuck.get() + 1),
        );
        assert_eq!(kills.get(), 31);
        assert_eq!(stuck.get(), 1, "stuck flag must be raised exactly once");
    }

    #[test]
    fn reap_of_a_quick_tree_is_not_stuck() {
        let (kills, stuck) = (Cell::new(0u32), Cell::new(false));
        reap(
            || kills.set(kills.get() + 1),
            || 0,
            (Duration::from_secs(10), Duration::from_millis(100)),
            || stuck.set(true),
        );
        assert_eq!((kills.get(), stuck.get()), (1, false));
    }
}
