//! The service: `ghorc daemon` and `ghorcd.exe` (plan 1.2, 1.3, 1.5-1.7). One instance per state
//! directory (a named mutex, taken before the database is opened), the restart pass before the
//! first request, the pipe served with a bound on connections, a clock thread that drives the
//! core and the executor together, and the exit with code 0 once a `drain` has run dry.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use serde_json::Value;
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};

use super::alarm::Alarm;
use super::awake::{KeepAwake, keep_awake, system_call};
use super::check::now_ms;
use super::core::{Core, CoreOptions, Host, MAX_PROCESSES, MAX_SPAWN_MS};
use super::dialog;
use super::exec;
use super::herdr;
use super::host::{PROBE_EVERY, SystemHost, metrics, probe_if_due, sample_cpu, session_start_ms};
use super::ladder;
use super::notice;
use super::nudge;
use super::real::{self, RealExec};
use super::store_sqlite::SqliteStore;
use super::svclog::ServiceLog;
use super::wake;
use super::watch;
use crate::pipe::Stop;
use crate::proto::{Command, defaults};
use crate::transport::{self, Conns, Handler, Incoming};

/// How often the core and the executor are driven by the clock.
const CLOCK: Duration = Duration::from_millis(250);
/// Events kept in the database.
const EVENT_WINDOW: usize = 10_000;
/// Connections served at the same time; another client waits for a place (the pipe is busy).
pub const MAX_CONNECTIONS: usize = 32;
/// After the last outcome of a `drain` the trees get this long to leave their Job; then the
/// service leaves anyway (the Job kills what is left when it closes).
/// A run whose tree is stuck is written `finished` this long after its outcome, too.
pub(super) const DRAIN_TREES_WAIT: Duration = Duration::from_secs(60);
/// The write-ahead log is folded into the database and emptied this often.
const CHECKPOINT_EVERY: Duration = Duration::from_secs(300);
/// The receipts that are too old or too many are removed this often.
const SWEEP_EVERY: Duration = Duration::from_secs(3600);
/// How often the stopped leads are looked for.
const NUDGE_EVERY: Duration = Duration::from_secs(60);
/// The reports of the workers are looked at this often.
const REPORT_EVERY: Duration = Duration::from_secs(5);
/// Between two looks at the panes of `expect`, and before the looks that follow a key.
const EXPECT_EVERY: Duration = Duration::from_secs(1);
const EXPECT_PAUSE: Duration = Duration::from_millis(500);
const LOG_MAX_BYTES: u64 = 1 << 20;
const USAGE: &str = "usage: ghorc daemon [--home DIR] [--pipe NAME] [--slots N] [--max-connections N] [--min-free-memory-mib N]\n  [--max-processes N] [--max-spawn-ms N]  [--alarm-cmd JSON_ARRAY] [--alarm-repeat-s N] [--stuck-after-s N] [--idle-after-s N]\n  --alarm-cmd defaults to `ghorc notify telegram` only without --home; else there is none";

#[derive(Debug, Clone)]
pub struct ServerOptions {
    /// `--home` was given: the directory may be made by the service. The default one is made
    /// by `ghorc install` alone.
    pub home_named: bool,
    pub home: PathBuf,
    pub pipe: String,
    /// `--slots`; `None`: the saved value or the default of the core.
    pub slots: Option<u32>,
    pub max_connections: usize,
    /// Free memory below which nothing starts; `None`: the default of the core.
    pub min_free_memory_mib: Option<u64>,
    pub max_processes: Option<u64>,
    pub max_spawn_ms: Option<u64>,
    /// The alarm command, program first; `None`: `ghorc.exe notify telegram` beside it; empty: none.
    pub alarm_cmd: Option<Vec<String>>,
    /// The alarm command is called again this often while the alert burns; 0: once.
    pub alarm_repeat_s: u64,
    /// Thresholds of the watchers (`CoreOptions`).
    pub stuck_after_s: u64,
    pub idle_after_s: u64,
}

impl ServerOptions {
    /// `C:\ProgramData\ghorc\<account>` and `\\.\pipe\ghorc-<account>`, the account from the
    /// token. The service runs with the highest rights: it reads no environment variable for
    /// them (`GHORC_HOME`, `GHORC_PIPE`, `LOCALAPPDATA`, `USERNAME`), only `--home` and `--pipe`.
    pub fn defaults() -> ServerOptions {
        let home = crate::elev::default_home().unwrap_or_else(|_| PathBuf::from("ghorc-state"));
        ServerOptions {
            home,
            home_named: false,
            pipe: transport::own_pipe_name(),
            slots: None,
            max_connections: MAX_CONNECTIONS,
            min_free_memory_mib: None,
            max_processes: None,
            max_spawn_ms: None,
            alarm_cmd: None,
            alarm_repeat_s: defaults::ALARM_REPEAT_MIN * 60,
            stuck_after_s: CoreOptions::default().stuck_after_s,
            idle_after_s: CoreOptions::default().idle_after_s,
        }
    }

    pub fn parse(args: &[String]) -> Result<ServerOptions, String> {
        let mut o = ServerOptions::defaults();
        let mut it = args.iter();
        while let Some(flag) = it.next() {
            let value = it
                .next()
                .ok_or_else(|| format!("{flag} needs a value\n{USAGE}"))?;
            let number = |zero_ok: bool| {
                (value.parse::<u64>().ok().filter(|n| zero_ok || *n > 0)).ok_or_else(|| {
                    let positive = if zero_ok { "" } else { "positive " };
                    format!("{flag}: not a {positive}number")
                })
            };
            match flag.as_str() {
                "--home" => {
                    o.home = PathBuf::from(value);
                    o.home_named = true;
                }
                "--pipe" => o.pipe = value.clone(),
                "--slots" => o.slots = Some(number(false)? as u32),
                "--max-connections" => o.max_connections = number(false)? as usize,
                "--min-free-memory-mib" => o.min_free_memory_mib = Some(number(true)?),
                "--max-processes" => o.max_processes = Some(number(true)?),
                "--max-spawn-ms" => o.max_spawn_ms = Some(number(true)?),
                "--alarm-cmd" => {
                    let cmd = serde_json::from_str::<Vec<String>>(value).ok();
                    o.alarm_cmd = Some(
                        cmd.filter(|c| !c.is_empty())
                            .ok_or("--alarm-cmd: not a JSON array")?,
                    );
                }
                "--alarm-repeat-s" => o.alarm_repeat_s = number(true)?,
                "--stuck-after-s" => o.stuck_after_s = number(true)?,
                "--idle-after-s" => o.idle_after_s = number(true)?,
                other => return Err(format!("unknown option {other}\n{USAGE}")),
            }
        }
        // The default takes the token from the default home: not for a `--home` service.
        if o.alarm_cmd.is_none() && o.home_named {
            o.alarm_cmd = Some(Vec::new());
        }
        Ok(o)
    }
}

/// `ghorc.exe notify telegram --home <home>`, the `ghorc.exe` that sits beside this program. The
/// command is told where the token lies, so it looks up nothing.
pub fn default_alarm_cmd(home: &Path) -> Vec<String> {
    let ghorc = std::env::current_exe()
        .unwrap_or_default()
        .with_file_name("ghorc.exe");
    let (ghorc, home) = (ghorc.to_string_lossy(), home.to_string_lossy());
    [&*ghorc, "notify", "telegram", "--home", &*home]
        .map(String::from)
        .to_vec()
}

/// How `run` ended without an error.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Exit {
    /// A `drain` was asked and the last attempt is done; the queue is in the database.
    Drained,
    /// The stop event was set from outside.
    Stopped,
}

/// `ghorc daemon` and `ghorcd.exe`: the exit code.
pub fn main(args: &[String]) -> i32 {
    let options = match ServerOptions::parse(args) {
        Ok(o) => o,
        Err(m) => {
            eprintln!("ghorc daemon: {m}");
            return 2;
        }
    };
    let Ok(stop) = Stop::new() else { return 1 };
    match run(&options, &Arc::new(stop), &Arc::new(Conns::default())) {
        Ok(_) => 0,
        Err(m) => {
            eprintln!("ghorc daemon: {m}");
            1
        }
    }
}

/// Wall clock that never goes back: the core reserves memory for 60 s after a start.
#[derive(Default)]
struct Clock(AtomicU64);

impl Clock {
    fn now(&self) -> u64 {
        let wall = now_ms();
        self.0.fetch_max(wall, Ordering::SeqCst).max(wall)
    }
}

/// One instance per state directory: a named mutex of this logon session (`Local\`, with the
/// account in its name, so that nobody else can squat on it), and a lock file inside the
/// protected directory for the other sessions, opened without sharing.
struct Instance(HANDLE, Option<std::fs::File>);

impl Instance {
    const TAKEN: &str = "another daemon already runs on this state directory";

    fn take(home: &std::path::Path) -> Result<Instance, String> {
        let sid = crate::pipe::current_sid_text().unwrap_or_default();
        let key = format!("{sid}{}", home.to_string_lossy().to_lowercase());
        let hash = (key.bytes()).fold(0xcbf2_9ce4_8422_2325u64, |h, b| {
            (h ^ u64::from(b)).wrapping_mul(0x0000_0100_0000_01b3)
        });
        // The descriptor of the pipe: a process without elevation can neither open nor hold it.
        match crate::pipe::service_mutex(&format!("Local\\ghorc-daemon-{hash:016x}")) {
            Some(handle) => Ok(Instance(handle, None)),
            None => Err(Self::TAKEN.into()),
        }
    }

    /// The file lock, taken once the directory is protected and before the database is opened.
    fn lock_file(&mut self, home: &std::path::Path) -> Result<(), String> {
        use std::os::windows::fs::OpenOptionsExt;
        let file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .share_mode(0)
            .open(home.join("ghorc.lock"))
            .map_err(|_| Self::TAKEN.to_string())?;
        self.1 = Some(file);
        Ok(())
    }
}

impl Drop for Instance {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

fn word(v: &Value) -> String {
    let text = v.as_str().unwrap_or("-");
    text.chars().take(64).collect()
}

/// One line per request: `id`, `cmd`, the key and the code of the answer; nothing of `args`
/// besides the key (no `env`, `stdin` or paths). A read that went well is not written: the window
/// asks every second, and those lines push the rest out of the log.
fn log_request(log: &ServiceLog, frame: &[u8], name: Option<&str>, answer: &[u8]) {
    let req: Value = serde_json::from_slice(frame).unwrap_or(Value::Null);
    let args = &req["args"];
    let key = match (args["project"].as_str(), args["run_id"].as_str()) {
        (Some(p), Some(r)) => format!("{p}/{r}"),
        _ => word(&args["key"]),
    };
    let reply: Value = serde_json::from_slice(answer).unwrap_or(Value::Null);
    let code = match reply["ok"].as_bool() {
        Some(true) => "ok".to_string(),
        _ => word(&reply["error"]["code"]),
    };
    let (id, cmd) = (word(&req["id"]), name.unwrap_or("?"));
    // `reports` with `take` changes something.
    let take = cmd == "reports" && args["take"] == true;
    if code != "ok" || take || !Command::READS.contains(&cmd) {
        log.line(&format!("req id={id} cmd={cmd} key={key} -> {code}"));
    }
}

/// Who is refused a change. The hook tells an attempt's process by the first one.
pub(crate) const IN_ATTEMPT: &str = "a process of a running attempt";
const UNCHECKED: &str = "a client that could not be checked";

/// Whether the client of the pipe may change anything: not a process of a running attempt
/// (stage 5, B1). A client that cannot be checked may not either, and the log says why.
fn may_control(
    exec: &exec::Executor,
    client: std::io::Result<u32>,
    log: &ServiceLog,
) -> Result<(), &'static str> {
    match client.and_then(|pid| exec.runs_in_attempt(pid)) {
        Ok(false) => Ok(()),
        Ok(true) => Err(IN_ATTEMPT),
        Err(e) => {
            log.line(&format!("client not checked, read only: {e}"));
            Err(UNCHECKED)
        }
    }
}

/// Whether the client `pid` runs elevated; `Err` with why not.
fn elevated_client(pid: Option<u32>) -> Result<(), String> {
    let pid = pid.ok_or("no client process")?;
    match crate::elev::pid_elevated(pid) {
        Ok(true) => Ok(()),
        Ok(false) => Err(format!("process {pid} is not elevated")),
        Err(e) => Err(format!("process {pid} cannot be checked: {e}")),
    }
}

/// The answer to a refused client: `invalid_request`, with the `id` of its frame.
fn refusal(frame: &[u8], why: &str) -> Vec<u8> {
    let req: Value = serde_json::from_slice(frame).unwrap_or(Value::Null);
    let id = req["id"].as_str().map(str::to_string);
    let body = crate::proto::ErrorBody::new(
        crate::proto::ErrorCode::InvalidRequest,
        format!("{why}: the ghorc service {}", crate::elev::NEED_ADMIN),
    );
    let response = crate::proto::Response::<Value>::failure(id, body);
    serde_json::to_vec(&response).unwrap_or_default()
}

type Shared = Arc<Mutex<Core<SqliteStore, RealExec>>>;

fn lock(core: &Shared) -> std::sync::MutexGuard<'_, Core<SqliteStore, RealExec>> {
    core.lock().unwrap_or_else(|e| e.into_inner())
}

/// Whether a `drain` is over, and with how many trees still alive: `None` while attempts run or
/// queue or trees have not had `DRAIN_TREES_WAIT` yet since the last outcome. `since` is the
/// moment the last outcome was seen.
fn drain_over(
    drained: bool,
    trees: usize,
    since: &mut Option<Instant>,
    now: Instant,
) -> Option<usize> {
    if !drained {
        return None;
    }
    let first = *since.get_or_insert(now);
    (trees == 0 || now.duration_since(first) >= DRAIN_TREES_WAIT).then_some(trees)
}

/// Runs the service until `stop` is set or a `drain` runs dry. Everything that goes wrong
/// before the first request is an `Err` with one line; the database is not opened if another
/// instance holds the directory.
pub fn run(o: &ServerOptions, stop: &Arc<Stop>, conns: &Arc<Conns>) -> Result<Exit, String> {
    // What the service makes (the database, the logs, the files of the alarm) is owned by
    // Administrators: an owner may rewrite the DACL of its file.
    crate::elev::own_or_refuse("the ghorc service")?;
    // The default directory is made by `install` alone; here it and `C:\ProgramData\ghorc` above
    // it must be ours (no reparse point, Administrators' own), never repaired.
    match (o.home_named, o.home.parent()) {
        (false, Some(root)) => super::acl::check_default_home(root, &o.home)?,
        _ => super::acl::make_named_home(&o.home)?,
    }
    // The lock comes first: an instance that loses writes nothing.
    let mut instance = Instance::take(&o.home)?;
    instance.lock_file(&o.home)?;
    let log = Arc::new(ServiceLog::new(o.home.join("service.log"), LOG_MAX_BYTES));
    let fail = |m: String| {
        log.line(&format!("start failed: {m}"));
        m
    };
    // What the service takes as an instruction: the database and the token of the alarm in the
    // state directory, the copy of herdr it runs.
    super::acl::check_trusted_files(&o.home).map_err(&fail)?;
    if let Ok(herdr) = crate::elev::herdr_copy() {
        super::acl::check_trusted_program(&herdr).map_err(&fail)?;
    }
    let clock = Arc::new(Clock::default());
    let db = o.home.join("ghorc.db");
    let store = SqliteStore::open(&db, EVENT_WINDOW, clock.now())
        .map_err(|e| fail(format!("database: {e}")))?;
    let mut real = RealExec::new(exec::Config::new(o.home.join("runs")));
    real.pipe = Some(o.pipe.clone());
    let exec = Arc::clone(&real.exec);
    let attempts = Arc::clone(&real.exec);
    let host = SystemHost;
    let opts = CoreOptions {
        pipe: o.pipe.clone(),
        home: o.home.to_string_lossy().into_owned(),
        slots: o.slots.unwrap_or(CoreOptions::default().slots),
        pinned: [
            o.slots.map(|_| "slots"),
            o.min_free_memory_mib.map(|_| "min_free_memory_mib"),
            o.max_processes.map(|_| "max_processes"),
            o.max_spawn_ms.map(|_| "max_spawn_ms"),
        ]
        .into_iter()
        .flatten()
        .collect(),
        memory_ceiling_mib: host.total_memory_mib().unwrap_or(u64::MAX),
        min_free_memory_mib: o
            .min_free_memory_mib
            .unwrap_or(CoreOptions::default().min_free_memory_mib),
        max_processes: o.max_processes.unwrap_or(MAX_PROCESSES),
        max_spawn_ms: o.max_spawn_ms.unwrap_or(MAX_SPAWN_MS),
        stuck_after_s: o.stuck_after_s,
        idle_after_s: o.idle_after_s,
        session_ms: session_start_ms(clock.now()),
        ..CoreOptions::default()
    };
    let alarm_cmd = o.alarm_cmd.clone();
    let alarm_cmd = alarm_cmd.unwrap_or_else(|| default_alarm_cmd(&o.home));
    let told_cmd = alarm_cmd.clone();
    let silent = alarm_cmd.is_empty();
    let mut alarm =
        Alarm::new(alarm_cmd, o.home.join("alarm"), o.alarm_repeat_s * 1000).with_poll();
    let mut awake = KeepAwake::new(system_call);
    // The restart pass (plan 1.7) runs inside `Core::new`, before the pipe exists.
    let mut core = Core::new(store, real, Box::new(host), opts, clock.now())
        .map_err(|e| fail(format!("start: {e}")))?;
    core.alarm_cmd = told_cmd;
    log.line(&format!("start pid={} {:?}", std::process::id(), core.boot));
    // After the start line: `ghorc doctor` reads the warnings from the last one on.
    if silent {
        log.line("warning: no alarm command: --home is set and --alarm-cmd is not");
    }
    for w in &core.warnings {
        log.line(&format!("warning: {w}"));
    }
    let listener =
        transport::bind(&o.pipe).map_err(|e| fail(format!("cannot bind the pipe: {e}")))?;
    let core: Shared = Arc::new(Mutex::new(core));
    let drained = Arc::new(AtomicBool::new(false));
    let quit = Arc::new(AtomicBool::new(false));
    // On its own thread: a process start may hang, the clock of the service must not.
    let (done, probe_log) = (quit.clone(), log.clone());
    std::thread::spawn(move || {
        while !done.load(Ordering::SeqCst) {
            let failed = probe_if_due().map(|e| probe_log.line(&format!("no probe: {e}")));
            std::thread::sleep(failed.map_or(CLOCK, |()| PROBE_EVERY));
        }
    });
    let clockwork = {
        let (core, stop, log, clock) = (core.clone(), stop.clone(), log.clone(), clock.clone());
        let (drained, quit) = (drained.clone(), quit.clone());
        let home = o.home.clone();
        std::thread::spawn(move || {
            let (mut since, mut checkpointed, mut metered) = (None, Instant::now(), Instant::now());
            let mut swept: Option<Instant> = None;
            // The first sample is only the start of the first minute.
            sample_cpu();
            while !quit.load(Ordering::SeqCst) {
                std::thread::sleep(CLOCK);
                // Before the core is locked, so the line of this minute does not wait for the lock.
                if metered.elapsed() >= PROBE_EVERY {
                    metered = Instant::now();
                    sample_cpu();
                    log.line(&metrics());
                }
                exec.tick(SystemTime::now());
                let step = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let mut c = lock(&core);
                    let now = clock.now();
                    let say = |m: &str| log.line(m);
                    let mut result = c.tick(now).map_err(|e| e.to_string());
                    if let Ok(true) =
                        real::settle(&mut c, now, &say).inspect_err(|e| say(&e.to_string()))
                    {
                        result = c.tick(clock.now()).map_err(|e| e.to_string());
                    }
                    if let Err(e) = result {
                        say(&format!("tick failed: {e}"));
                    }
                    // Under the lock of the core: no `receipt_put` writes meanwhile.
                    if swept.is_none_or(|at| at.elapsed() >= SWEEP_EVERY) {
                        swept = Some(Instant::now());
                        crate::receipts::store::sweep(&home, now);
                    }
                    if let Err(e) = c.run_orders(now) {
                        say(&format!("orders failed: {e}"));
                    }
                    if let Err(e) = c.run_flow(now) {
                        say(&format!("flow failed: {e}"));
                    }
                    if let Err(e) = c.sweep_pass(now) {
                        say(&format!("sweep failed: {e}"));
                    }
                    c.lines.drain(..).for_each(|line| say(&line));
                    if let Err(e) = alarm.step(&mut c, now, &say) {
                        say(&format!("alarm step failed: {e}"));
                    }
                    let (attempts, stall) = c.awake_inputs().unwrap_or((0, false));
                    awake.set(keep_awake(attempts, stall, defaults::KEEP_AWAKE_ON_ALARM));
                    if checkpointed.elapsed() >= CHECKPOINT_EVERY {
                        checkpointed = Instant::now();
                        if let Err(e) = c.store.checkpoint() {
                            say(&format!("checkpoint failed: {e}"));
                        }
                    }
                    drain_over(
                        c.drained(clock.now()).unwrap_or(false),
                        exec.live_count(),
                        &mut since,
                        Instant::now(),
                    )
                }));
                match step {
                    Ok(Some(trees)) => {
                        if trees > 0 {
                            log.line(&format!("drain: {trees} tree(s) still alive; leaving"));
                        }
                        drained.store(true, Ordering::SeqCst);
                        stop.set();
                        return;
                    }
                    Ok(None) => {}
                    Err(_) => log.line("the clock step panicked; going on"),
                }
            }
        })
    };
    // On its own thread: it waits for herdr and between the lines it types.
    let repeat_ms = o.alarm_repeat_s * 1000;
    let nudger = {
        let (core, log, quit) = (core.clone(), log.clone(), quit.clone());
        std::thread::spawn(move || {
            let (mut last, mut said) = (Instant::now(), Default::default());
            let (mut looked, mut reported) = (Instant::now(), Instant::now());
            let say = |m: &str| log.line(m);
            // All calls of herdr share one breaker (protocol 4.13).
            let guarded = herdr::Guarded {
                inner: &herdr::Cli,
                core: &core,
                now: &now_ms,
                log: &say,
            };
            while !quit.load(Ordering::SeqCst) {
                // At the start, then every 10 minutes; before any pass may press a key.
                herdr::version_pass(&core, &herdr::Cli, now_ms(), &say);
                std::thread::sleep(CLOCK);
                // A starting session waits at its dialog: a look each second, while one is expected.
                if looked.elapsed() >= EXPECT_EVERY && lock(&core).has_expects() {
                    looked = Instant::now();
                    let pause = || std::thread::sleep(EXPECT_PAUSE);
                    dialog::pass(&core, &guarded, &pause, &say);
                }
                let mut taken = Default::default();
                let due = last.elapsed() >= NUDGE_EVERY;
                if due {
                    last = Instant::now();
                    let pause = || std::thread::sleep(nudge::PAUSE);
                    let nudged = nudge::pass(&core, &guarded, &pause, &mut said, &say);
                    // Before the lines: what it finds is told in this round.
                    watch::pass(&core, &guarded, now_ms(), &say);
                    taken = notice::pass(&core, &guarded, repeat_ms, nudged, &say);
                    ladder::pass(&core, &guarded, now_ms(), &mut taken, &mut said, &say);
                }
                // The filter counts in seconds; with the nudges, so that one pane gets one line.
                if due || reported.elapsed() >= REPORT_EVERY {
                    reported = Instant::now();
                    wake::pass(&core, &guarded, now_ms(), &mut taken, &say);
                }
            }
        })
    };
    let handler: Arc<Handler> = {
        let (core, log, clock) = (core.clone(), log.clone(), clock.clone());
        Arc::new(move |incoming| {
            let mut c = lock(&core);
            match incoming {
                Incoming::Frame(frame, client) => {
                    // The belt behind the DACL of the pipe: a client without elevation is refused
                    // even a read.
                    if let Err(why) = elevated_client(client.as_ref().ok().copied()) {
                        log.line(&format!("client refused: {why}"));
                        return Some(refusal(frame, &why));
                    }
                    c.client = client.as_ref().ok().copied();
                    let checked = || may_control(&attempts, client, &log);
                    let (name, answer) = c.handle_client(clock.now(), frame, checked);
                    log_request(&log, frame, name, &answer);
                    c.lines.drain(..).for_each(|line| log.line(&line));
                    Some(answer)
                }
                Incoming::TooLarge => Some(c.too_large()),
            }
        })
    };
    let served = transport::serve_until(listener, handler, stop, o.max_connections, conns, &|m| {
        log.line(m)
    });
    quit.store(true, Ordering::SeqCst);
    // A client that asked for `drain` is still being answered: give it a moment.
    let end = Instant::now() + Duration::from_secs(3);
    while conns.open.load(Ordering::SeqCst) > 0 && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(10));
    }
    let _ = clockwork.join();
    let _ = nudger.join();
    let how = if drained.load(Ordering::SeqCst) {
        Exit::Drained
    } else {
        Exit::Stopped
    };
    log.line(&format!("stop {how:?}"));
    served
        .map(|()| how)
        .map_err(|e| format!("the pipe failed: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_default_alarm_command_names_the_home_of_the_service() {
        let cmd = default_alarm_cmd(Path::new(r"C:\ProgramData\ghorc\a b"));
        assert!(cmd[0].ends_with("ghorc.exe"), "{cmd:?}");
        assert_eq!(
            cmd[1..],
            ["notify", "telegram", "--home", r"C:\ProgramData\ghorc\a b"]
        );
    }

    /// Plan 2.2: the service does not start on a junction in place of `C:\ProgramData\ghorc`
    /// (where it leads stays as it was) nor on a database owned by the account; the second is
    /// told in its log.
    #[test]
    fn the_service_refuses_what_is_not_ours() {
        let base = std::env::temp_dir().join(format!("ghorc-srv-refuse-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (target, link) = (base.join("target"), base.join("link"));
        std::fs::create_dir_all(&target).unwrap();
        let cmd = crate::elev::system_root().join("System32").join("cmd.exe");
        let made = std::process::Command::new(cmd)
            .args(["/c", "mklink", "/J"])
            .arg(&link)
            .arg(&target)
            .output()
            .unwrap();
        assert!(made.status.success(), "{made:?}");
        let start = |home: PathBuf, named: bool| {
            let mut o = ServerOptions::defaults();
            o.home = home;
            o.home_named = named;
            o.pipe = format!(r"\\.\pipe\ghorc-refuse-{}", std::process::id());
            o.alarm_cmd = Some(Vec::new());
            let stop = Arc::new(Stop::new().unwrap());
            run(&o, &stop, &Arc::new(Conns::default()))
                .err()
                .unwrap_or_default()
        };
        let e = start(link.join("account"), false);
        assert!(e.contains("reparse point"), "{e}");
        assert!(!target.join("account").exists());
        let me = crate::pipe::current_sid_text().unwrap();
        let home = base.join("home");
        super::super::acl::make_named_home(&home).unwrap();
        std::fs::write(home.join("ghorc.db"), b"").unwrap();
        super::super::acl::set_owner(&home.join("ghorc.db"), &me).unwrap();
        let e = start(home.clone(), true);
        assert!(
            e.contains("ghorc.db") && e.contains("another account"),
            "{e}"
        );
        let log = std::fs::read_to_string(home.join("service.log")).unwrap();
        assert!(log.contains("start failed: "), "{log}");
        std::fs::remove_dir(&link).unwrap();
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_client_that_cannot_be_checked_may_only_read() {
        struct Quiet;
        impl exec::Sink for Quiet {
            fn running(&self, _: &exec::Key, _: crate::run::Started, _: SystemTime) {}
            fn outcome(&self, _: &exec::Key, _: &crate::proto::Outcome) -> Result<(), String> {
                Ok(())
            }
            fn watch(&self, _: &exec::Key, _: exec::Watch) {}
            fn finished(&self, _: &exec::Key, _: &crate::run::Snapshot) {}
        }
        let dir = std::env::temp_dir().join(format!("ghorc-client-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("service.log");
        let log = ServiceLog::new(file.clone(), LOG_MAX_BYTES);
        let ex = exec::Executor::new(exec::Config::new(dir.join("runs")), Arc::new(Quiet));
        // Ourselves: a running process, no attempt.
        assert_eq!(may_control(&ex, Ok(std::process::id()), &log), Ok(()));
        // No PID, and a PID that names no process (they are multiples of 4).
        let no_pid = Err(std::io::Error::other("no pid"));
        assert_eq!(may_control(&ex, no_pid, &log), Err(UNCHECKED));
        assert_eq!(may_control(&ex, Ok(u32::MAX), &log), Err(UNCHECKED));
        let text = std::fs::read_to_string(&file).unwrap();
        assert_eq!(
            text.matches("client not checked, read only: ").count(),
            2,
            "{text}"
        );
        assert!(text.contains("no pid"), "{text}");
        std::fs::remove_file(&file).unwrap();
        std::fs::remove_dir(&dir).unwrap();
    }

    #[test]
    fn a_read_that_went_well_is_not_written_and_the_rest_is() {
        let file = std::env::temp_dir().join(format!("ghorc-reqlog-{}", std::process::id()));
        let log = ServiceLog::new(file.clone(), LOG_MAX_BYTES);
        let ask = |cmd: &str, ok: bool| {
            let frame = format!(r#"{{"id":"t","cmd":"{cmd}","args":{{}}}}"#);
            let answer = format!(r#"{{"ok":{ok},"error":{{"code":"not_found"}}}}"#);
            let name = Command::NAMES.into_iter().find(|n| *n == cmd);
            log_request(&log, frame.as_bytes(), name, answer.as_bytes());
        };
        for cmd in Command::READS {
            ask(cmd, true);
        }
        ask("get", false);
        ask("submit", true);
        ask("nonsense", true);
        let text = std::fs::read_to_string(&file).unwrap();
        let lines: Vec<&str> = text
            .lines()
            .map(|l| l.split_once(" cmd=").unwrap().1)
            .collect();
        let want = [
            "get key=- -> not_found",
            "submit key=- -> ok",
            "? key=- -> ok",
        ];
        assert_eq!(lines, want, "{text}");
        std::fs::remove_file(&file).unwrap();
    }

    #[test]
    fn a_drain_waits_for_the_trees_for_a_minute_at_most() {
        let t0 = Instant::now();
        let mut since = None;
        // Attempts still run or queue: not over, and the wait has not begun.
        assert_eq!(drain_over(false, 2, &mut since, t0), None);
        assert!(since.is_none());
        // The last outcome, trees still alive: wait.
        assert_eq!(drain_over(true, 2, &mut since, t0), None);
        let late = t0 + DRAIN_TREES_WAIT - Duration::from_secs(1);
        assert_eq!(drain_over(true, 2, &mut since, late), None);
        // Trees gone in time: over, clean.
        assert_eq!(drain_over(true, 0, &mut since, late), Some(0));
        // A tree that never leaves: over after the minute, with the count.
        let end = t0 + DRAIN_TREES_WAIT;
        assert_eq!(drain_over(true, 1, &mut since, end), Some(1));
    }
}
