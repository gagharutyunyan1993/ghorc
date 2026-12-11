//! Ownership of one run attempt: its process tree in a Job Object, its limits, deadline,
//! cancellation, output logs and accounting (`docs/v2/protocol.md` 5.1, 5.2, 5.4).
//!
//! No queue, database or channel here (stage 2). The outcome is decided in memory, the first
//! recorded one wins; [`Hooks::on_outcome`] is the seam where the daemon writes it to its
//! database, [`Hooks::before_resume`] the one where it records the started process before any
//! code of it runs.

mod cmd;
mod output;
mod win;

use std::fs::File;
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime};

use crate::proto::{EffectiveLimits, KillLimit, Outcome, StartFailure, command_line};

pub use cmd::{EnvVars, build_env, resolve_program};
pub use win::{creation_time, is_alive};

use output::Stream;
use win::{Child, Job, Message};
use windows_sys::Win32::System::SystemServices::{
    JOB_OBJECT_MSG_ACTIVE_PROCESS_LIMIT, JOB_OBJECT_MSG_JOB_MEMORY_LIMIT,
    JOB_OBJECT_MSG_NEW_PROCESS,
};

/// Exit code of the processes the run kills itself (deadline, cancel, limit, end of the tree).
pub const KILL_EXIT_CODE: u32 = 0xC0DE_0001;
/// How often the tree is measured (memory, processes, CPU).
const SAMPLE: Duration = Duration::from_millis(250);
/// How long a finished run waits for its killed tree to leave the job, and for its log readers.
const SETTLE_WAIT: Duration = Duration::from_secs(10);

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
    /// Deadline in seconds from the actual start.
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

/// See [`Hooks::on_outcome`].
pub type OnOutcome = Box<dyn FnOnce(&Outcome) + Send>;

/// Seams for the owner of the run. Both run once at most.
#[derive(Default)]
pub struct Hooks {
    /// Called after the process is created and before its first thread runs; the deadline
    /// counts from `Started::at`.
    pub before_resume: Option<Box<dyn FnOnce(Started) + Send>>,
    /// Called with the winning outcome at the moment it is decided, under the run's lock:
    /// no other outcome can be decided before it returns. It must not call back into the run.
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
    /// Last output on either stream, for the silence flag.
    pub last_output: Option<SystemTime>,
    /// The recorded outcome; the tree may still be dying while `finished` is false.
    pub outcome: Option<Outcome>,
    /// The tree is gone and the logs are closed.
    pub finished: bool,
    /// Exit code of the main process, if it ended by itself.
    pub exit_code: Option<u32>,
    pub finished_at: Option<SystemTime>,
}

struct State {
    snap: Snapshot,
    on_outcome: Option<OnOutcome>,
}

struct Shared {
    job: Job,
    limits: EffectiveLimits,
    state: Mutex<State>,
    done: Condvar,
    out: Arc<Stream>,
    err: Arc<Stream>,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Records `outcome` unless one is recorded already; true if this one won.
    fn settle(&self, outcome: Outcome) -> bool {
        let mut st = self.lock();
        if st.snap.outcome.is_some() {
            return false;
        }
        if let Some(hook) = st.on_outcome.take() {
            hook(&outcome);
        }
        st.snap.outcome = Some(outcome);
        drop(st);
        self.job.wake();
        true
    }

    fn settled(&self) -> bool {
        self.lock().snap.outcome.is_some()
    }

    fn snapshot(&self) -> Snapshot {
        let mut snap = self.lock().snap.clone();
        (snap.stdout_bytes, snap.stderr_bytes) = (self.out.bytes(), self.err.bytes());
        snap.truncated = self.out.truncated() || self.err.truncated();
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
pub fn start(spec: &Spec, mut hooks: Hooks) -> Result<Run, StartError> {
    use StartFailure::*;
    let program = resolve_program(spec.cmd.first().map_or("", String::as_str), &spec.env).map_err(
        |code| {
            StartError::new(
                code,
                match code {
                    BatchFile => "cmd[0] is a .cmd or .bat file; call cmd.exe /c explicitly",
                    _ => {
                        "cmd[0] is not an existing absolute path or a name found on the run's PATH"
                    }
                },
            )
        },
    )?;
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
    let job = Job::create(l.memory_mib, l.processes_max, l.cpu_max_percent)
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
    let readers = [
        output::spawn(out_r, out_log, out.clone()),
        output::spawn(err_r, err_log, err.clone()),
    ];
    let shared = Arc::new(Shared {
        job,
        limits: l.clone(),
        state: Mutex::new(State {
            snap: Snapshot::default(),
            on_outcome: hooks.on_outcome.take(),
        }),
        done: Condvar::new(),
        out,
        err,
    });
    // From here on a failure or a panic leaves `shared.job` to its last owner: when it closes,
    // the suspended process dies with the job.
    if let Some(hook) = hooks.before_resume.take() {
        hook(started);
    }
    child.resume().map_err(fail("cannot resume the process"))?;
    let deadline = start.checked_add(Duration::from_secs(spec.timeout_s));
    let timeout_s = spec.timeout_s;
    let sh = shared.clone();
    std::thread::Builder::new()
        .name(format!("run-{}", child.pid))
        .spawn(move || monitor(&sh, &child, (deadline, timeout_s), readers))
        .map_err(fail("cannot start the monitor thread"))?;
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
        st.snap.processes = active;
        st.snap.peak_processes = st.snap.peak_processes.max(active);
        st.snap.processes_high = active >= sh.limits.processes_warn;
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
        s.processes = acc.active;
        s.peak_processes = s.peak_processes.max(acc.active);
        s.processes_high = acc.active >= sh.limits.processes_warn;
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
    (deadline, timeout_s): (Option<Instant>, u64),
    readers: [JoinHandle<()>; 2],
) {
    let mut sampler = Sampler {
        last: None,
        cpus: u64::from(win::processors()),
    };
    sampler.sample(sh);
    let mut next_sample = Instant::now() + SAMPLE;
    let mut exit_code = None;
    while !sh.settled() {
        let now = Instant::now();
        let until = deadline.map_or(next_sample, |d| d.min(next_sample));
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
        if deadline.is_some_and(|d| now >= d) {
            sh.settle(Outcome::TimedOut { timeout_s });
        }
        if now >= next_sample {
            sampler.sample(sh);
            next_sample = now + SAMPLE;
        }
    }
    sampler.sample(sh);
    sh.job.terminate(KILL_EXIT_CODE);
    let end = Instant::now() + SETTLE_WAIT;
    while sh.job.accounting().active > 0 && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(5));
    }
    let peak = sh.job.peak_memory() >> 20;
    for r in readers {
        while !r.is_finished() && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(5));
        }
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
