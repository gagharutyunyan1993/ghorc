//! Stand-in daemon: the whole protocol on the core of the daemon (`daemon/core*.rs`), with
//! its state in a store (memory for `ghorc-mockd`, memory or SQLite in the tests) and no
//! processes started.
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
//! time: the mock does not read process times. Free memory is not read either, and a project
//! may run any number of attempts unless `--project-limit` says otherwise.
//!
//! Time is an argument (`now_ms`, Unix milliseconds), so the state machine is testable without
//! waiting. Runs are finished lazily: every request first brings the state up to its own time,
//! stamping each change with the moment it was due.
//!
//! Failures for client tests are start options: `drop_reply` (execute a command, then close the
//! connection without answering, N times) and `proto` (announce another protocol version).

use std::collections::BTreeMap;
use std::ops::{Deref, DerefMut};
use std::sync::{Arc, Mutex};

use crate::daemon::check::later;
pub use crate::daemon::check::{fingerprint, now_ms, rfc3339};
use crate::daemon::core::{
    Core, CoreOptions, Due, Executor, Launched, NoHost, StartError, TIME_CAP_S,
};
use crate::daemon::store::{RunRow, Store, StoreError};
use crate::daemon::store_memory::MemoryStore;
use crate::proto::*;
use crate::transport::{self, Incoming};

const MOCK_PROGRAM: &str = "mock:sleep";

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
    /// Runs of one project at the same time. No limit by default.
    pub project_limit: u32,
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
            project_limit: u32::MAX,
        }
    }
}

impl MockOptions {
    fn core(&self) -> CoreOptions {
        CoreOptions {
            pipe: self.pipe.clone(),
            home: self.home.clone(),
            proto: self.proto,
            slots: self.slots,
            project_limit: self.project_limit,
            memory_ceiling_mib: self.memory_ceiling_mib,
            min_free_memory_mib: 0,
            time_cap_s: TIME_CAP_S,
            ..CoreOptions::default()
        }
    }
}

/// The "executor" of the stand-in: no process, an attempt sleeps on the clock of the requests.
pub struct SleepExec {
    next_pid: u32,
    /// Attempts that end by themselves: when, and how.
    plans: Vec<Due>,
}

impl SleepExec {
    /// How a run of this `cmd` behaves: seconds of sleep, or why it cannot start. Messages
    /// carry no paths (section 5.4).
    fn plan(cmd: &[String]) -> std::result::Result<u64, StartError> {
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
}

impl Executor for SleepExec {
    fn start(&mut self, row: &RunRow, now_ms: u64) -> std::result::Result<Launched, StartError> {
        let sleep_s = Self::plan(&row.rec.cmd)?;
        self.next_pid += 1;
        let timeout_s = row.rec.timeout_s;
        let (secs, outcome) = if sleep_s <= timeout_s {
            (sleep_s, Outcome::Succeeded)
        } else {
            (timeout_s, Outcome::TimedOut { timeout_s })
        };
        self.plans.push(Due {
            at_ms: later(now_ms, secs),
            order: row.order,
            project: row.rec.project.clone(),
            run_id: row.rec.run_id.clone(),
            outcome,
        });
        Ok(Launched {
            pid: self.next_pid,
            deadline_ms: later(now_ms, timeout_s),
            started_ms: None,
        })
    }

    fn cancel(&mut self, project: &str, run_id: &str, now_ms: u64) {
        for d in &mut self.plans {
            if d.project == project && d.run_id == run_id {
                d.at_ms = now_ms;
                d.outcome = Outcome::Cancelled { reason: None };
            }
        }
    }

    fn peek_due(&self, now_ms: u64) -> Option<Due> {
        (self.plans.iter())
            .filter(|d| d.at_ms <= now_ms)
            .min_by_key(|d| (d.at_ms, d.order))
            .cloned()
    }

    fn forget(&mut self, project: &str, run_id: &str) {
        self.plans
            .retain(|d| !(d.project == project && d.run_id == run_id));
    }
}

/// The stand-in: the core with a sleeping executor, and the failures for client tests.
pub struct Mock<S: Store = MemoryStore> {
    core: Core<S, SleepExec>,
    drop_reply: BTreeMap<String, u32>,
}

impl<S: Store> Deref for Mock<S> {
    type Target = Core<S, SleepExec>;
    fn deref(&self) -> &Self::Target {
        &self.core
    }
}

impl<S: Store> DerefMut for Mock<S> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.core
    }
}

impl Mock<MemoryStore> {
    pub fn new(opts: MockOptions, now_ms: u64) -> Mock<MemoryStore> {
        let epoch = format!("mock-{now_ms:x}-{:x}", std::process::id());
        let store = MemoryStore::new(epoch, opts.event_window);
        Mock::with_store(opts, store, now_ms).expect("a store in memory does not fail")
    }
}

impl<S: Store> Mock<S> {
    pub fn with_store(opts: MockOptions, store: S, now_ms: u64) -> Result<Mock<S>, StoreError> {
        let exec = SleepExec {
            next_pid: 40_000,
            plans: Vec::new(),
        };
        let core = Core::new(store, exec, Box::new(NoHost), opts.core(), now_ms)?;
        Ok(Mock {
            core,
            drop_reply: opts.drop_reply,
        })
    }

    /// Handles one request frame at `now_ms`. `None`: the command ran, but the connection is
    /// to be closed without an answer (`drop_reply`).
    pub fn handle(&mut self, now_ms: u64, frame: &[u8]) -> Option<Vec<u8>> {
        let (name, response) = self.core.handle_named(now_ms, frame);
        if let Some(left) = name.and_then(|n| self.drop_reply.get_mut(n))
            && *left > 0
        {
            *left -= 1;
            return None;
        }
        Some(response)
    }
}

// ---------------------------------------------------------------- serving and options

/// The handler the transport calls for every connection of the mock server.
pub fn handler<S: Store + Send + 'static>(mock: Arc<Mutex<Mock<S>>>) -> Arc<transport::Handler> {
    Arc::new(move |incoming| {
        let mut m = mock.lock().unwrap_or_else(|e| e.into_inner());
        match incoming {
            Incoming::Frame(frame, _) => m.handle(now_ms(), frame),
            Incoming::TooLarge => Some(m.too_large()),
        }
    })
}

const USAGE: &str = "usage: ghorc-mockd [--pipe NAME] [--slots N] [--event-window N] \
[--drop-reply CMD[:N]]... [--proto N] [--home TEXT] [--project-limit N] [--lifetime-s N]";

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
            "--project-limit" => opts.project_limit = number(value()?)?.max(1) as u32,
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
mod tests_memory {
    use serde_json::{Value, json};

    use super::*;

    type Backend = MemoryStore;

    fn new_mock(opts: MockOptions, now_ms: u64) -> Mock<Backend> {
        Mock::new(opts, now_ms)
    }

    include!("mock/tests.rs");
}

/// The same tests on the daemon's store: a SQLite file in WAL mode, one per test.
#[cfg(test)]
mod tests_sqlite {
    use std::cell::RefCell;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU32, Ordering};

    use serde_json::{Value, json};

    use super::*;
    use crate::daemon::store_sqlite::SqliteStore;

    type Backend = SqliteStore;

    struct Scratch(PathBuf);

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    thread_local! {
        /// Removed when the test thread ends, after the `Mock` (and its connection) is gone.
        static DIRS: RefCell<Vec<Scratch>> = const { RefCell::new(Vec::new()) };
    }

    fn new_mock(opts: MockOptions, now_ms: u64) -> Mock<Backend> {
        static N: AtomicU32 = AtomicU32::new(0);
        let n = N.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("ghorc-mock-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = SqliteStore::open(&dir.join("ghorc.db"), opts.event_window, now_ms).unwrap();
        DIRS.with(|d| d.borrow_mut().push(Scratch(dir)));
        Mock::with_store(opts, store, now_ms).unwrap()
    }

    include!("mock/tests.rs");
}
