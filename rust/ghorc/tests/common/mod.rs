//! Helpers shared by the run tests. Every test owns its job, its directory and its PIDs; the
//! limits stay small because the machine is shared (at most 256 MiB, 32 processes).

#![allow(dead_code)]

use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

use ghorc::proto::EffectiveLimits;
use ghorc::run::{self, Spec};
use ghorc::transport::{self, CallError};
use serde_json::{Value, json};
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

pub const STUB: &str = env!("CARGO_BIN_EXE_ghorc-stub");

/// A fresh directory for one test.
pub fn dir(name: &str) -> PathBuf {
    let d = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join("run")
        .join(format!("{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).expect("test dir");
    // A service refuses a state directory that the account itself owns (plan 2.2).
    ghorc::daemon::acl::give_to_administrators(&d).expect("owner of the test dir");
    d
}

pub fn limits() -> EffectiveLimits {
    EffectiveLimits {
        memory_mib: 256,
        cpu_max_percent: 50,
        processes_warn: 16,
        processes_max: 32,
        log_max_bytes: 1 << 20,
    }
}

/// The daemon environment as the run module sees it.
pub fn daemon_env() -> Vec<(String, String)> {
    std::env::vars().collect()
}

/// A run of the stub with `args`; `STUB_PIDS` points to `<dir>/pids`.
pub fn spec(name: &str, args: &[&str]) -> Spec {
    let d = dir(name);
    let mut env = run::build_env(None, "test", name, &daemon_env());
    env.push((
        "STUB_PIDS".into(),
        pidfile(&d).to_string_lossy().into_owned(),
    ));
    let mut cmd = vec![STUB.to_string()];
    cmd.extend(args.iter().map(|s| s.to_string()));
    Spec {
        cmd,
        cwd: d.clone(),
        stdin: None,
        env,
        limits: limits(),
        timeout_s: 60,
        stdout_log: d.join("stdout.log"),
        stderr_log: d.join("stderr.log"),
    }
}

pub fn pidfile(dir: &std::path::Path) -> PathBuf {
    dir.join("pids")
}

pub fn pids_of(spec: &Spec) -> PathBuf {
    pidfile(&spec.cwd)
}

/// One line of the pid file: `<role> <pid> <creation time>`, or `phase <name>`.
#[derive(Debug, Clone)]
pub struct Record {
    pub role: String,
    pub pid: u32,
    pub created: u64,
}

pub fn lines(pidfile: &std::path::Path) -> Vec<String> {
    std::fs::read_to_string(pidfile)
        .unwrap_or_default()
        .lines()
        .map(str::to_string)
        .collect()
}

pub fn records(pidfile: &std::path::Path) -> Vec<Record> {
    lines(pidfile)
        .iter()
        .filter_map(|l| {
            let mut it = l.split(' ');
            let role = it.next()?.to_string();
            let pid = it.next()?.parse().ok()?;
            let created = it.next()?.parse().ok()?;
            Some(Record { role, pid, created })
        })
        .collect()
}

/// Waits until `pred` holds for the lines of the pid file.
pub fn wait_lines(
    pidfile: &std::path::Path,
    timeout: Duration,
    pred: impl Fn(&[String]) -> bool,
) -> bool {
    let end = Instant::now() + timeout;
    while Instant::now() < end {
        if pred(&lines(pidfile)) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    pred(&lines(pidfile))
}

pub fn count(lines: &[String], role: &str) -> usize {
    lines
        .iter()
        .filter(|l| l.split(' ').next() == Some(role))
        .count()
}

/// Whether the recorded process is alive. A record without a creation time, or a process
/// whose state cannot be read, fails the test: only a proof of death counts as dead.
pub fn alive(r: &Record) -> bool {
    assert_ne!(r.created, 0, "record without a creation time: {r:?}");
    run::is_alive(r.pid, r.created).unwrap_or_else(|e| panic!("cannot tell if {r:?} lives: {e}"))
}

/// Every process the pid file names is dead within 2 s of `t0`, checked by PID and creation
/// time; then, after a pause, again (a late record would name a process that escaped).
/// Returns the number of distinct processes checked.
pub fn assert_dead_within_2s(pidfile: &std::path::Path, t0: Instant, min: usize) -> usize {
    assert_dead_within(Duration::from_secs(2), pidfile, t0, min)
}

/// `assert_dead_within_2s` with the time given.
pub fn assert_dead_within(
    limit: Duration,
    pidfile: &std::path::Path,
    t0: Instant,
    min: usize,
) -> usize {
    let deadline = t0 + limit;
    loop {
        let alive: Vec<Record> = records(pidfile).into_iter().filter(alive).collect();
        if alive.is_empty() {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "alive {limit:?} after the kill: {alive:?}\n{:?}",
            lines(pidfile)
        );
        std::thread::sleep(Duration::from_millis(10));
    }
    std::thread::sleep(Duration::from_millis(300));
    let all = records(pidfile);
    let alive: Vec<&Record> = all.iter().filter(|r| alive(r)).collect();
    assert!(alive.is_empty(), "alive after the recheck: {alive:?}");
    let mut distinct: Vec<(u32, u64)> = all.iter().map(|r| (r.pid, r.created)).collect();
    distinct.sort_unstable();
    distinct.dedup();
    assert!(
        distinct.len() >= min,
        "expected at least {min} processes: {:?}",
        lines(pidfile)
    );
    distinct.len()
}

pub fn stdout(spec: &Spec) -> String {
    std::fs::read_to_string(&spec.stdout_log).unwrap_or_default()
}

/// A local stand-in for the Bot API: answers every request with `status` after `hold`, and keeps
/// the requests it got (head and body as text).
pub struct Receiver {
    pub url: String,
    pub got: std::sync::Arc<std::sync::Mutex<Vec<String>>>,
    released: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl Receiver {
    pub fn start(status: u16, hold: Duration) -> Receiver {
        Self::spawn(status, hold, false, "{\"ok\":true}")
    }

    /// Answers every request with `body`.
    pub fn answering(body: &str) -> Receiver {
        Self::spawn(200, Duration::ZERO, false, body)
    }

    /// Like `start`, but the answer is held until `release()` is called, not for a fixed time;
    /// `cap` only keeps a test that never releases from hanging for ever.
    pub fn start_until_released(status: u16, cap: Duration) -> Receiver {
        Self::spawn(status, cap, true, "{\"ok\":true}")
    }

    /// Lets the held answers go out now.
    pub fn release(&self) {
        self.released
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }

    /// Answers each request with what `reply` makes of it.
    pub fn replying(reply: impl Fn(&str) -> String + Send + 'static) -> Receiver {
        Self::serve(200, Duration::ZERO, false, Box::new(reply))
    }

    fn spawn(status: u16, hold: Duration, until_released: bool, body: &str) -> Receiver {
        let body = body.to_string();
        let reply = move |_: &str| body.clone();
        Self::serve(status, hold, until_released, Box::new(reply))
    }

    fn serve(
        status: u16,
        hold: Duration,
        until_released: bool,
        answer: Box<dyn Fn(&str) -> String + Send>,
    ) -> Receiver {
        use std::io::{Read, Write};
        use std::sync::atomic::Ordering;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let url = format!("http://{}", listener.local_addr().unwrap());
        let got = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let keep = got.clone();
        let released = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let gate = released.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut s) = stream else { continue };
                let (mut buf, mut chunk) = (Vec::new(), [0u8; 4096]);
                loop {
                    let n = s.read(&mut chunk).unwrap_or(0);
                    buf.extend_from_slice(&chunk[..n]);
                    let text = String::from_utf8_lossy(&buf).to_string();
                    let want = text.split("\r\n\r\n").next().and_then(|h| {
                        let l = h.to_ascii_lowercase();
                        let at = l.find("content-length:")? + 15;
                        l[at..].lines().next()?.trim().parse::<usize>().ok()
                    });
                    let body = text.split_once("\r\n\r\n").map_or(0, |(_, b)| b.len());
                    if n == 0 || (text.contains("\r\n\r\n") && body >= want.unwrap_or(0)) {
                        break;
                    }
                }
                let request = String::from_utf8_lossy(&buf).to_string();
                let body = answer(&request);
                keep.lock().unwrap().push(request);
                if until_released {
                    let end = Instant::now() + hold;
                    while !gate.load(Ordering::SeqCst) && Instant::now() < end {
                        std::thread::sleep(Duration::from_millis(20));
                    }
                } else {
                    std::thread::sleep(hold);
                }
                let reply = format!(
                    "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = s.write_all(reply.as_bytes());
            }
        });
        Receiver { url, got, released }
    }

    pub fn count(&self) -> usize {
        self.got.lock().unwrap().len()
    }

    pub fn wait_for(&self, n: usize, secs: u64) -> bool {
        let end = Instant::now() + Duration::from_secs(secs);
        while Instant::now() < end {
            if self.count() >= n {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        false
    }
}

/// A profile directory with the two files `ghorc notify telegram` reads.
pub fn profile(name: &str, token: &str, chat: &str) -> PathBuf {
    let home = dir(name);
    std::fs::create_dir_all(home.join(".ghorc")).unwrap();
    std::fs::write(
        home.join(".ghorc/telegram-token.txt"),
        format!("{token}\r\n"),
    )
    .unwrap();
    std::fs::write(home.join(".ghorc/telegram-chat-id.txt"), chat).unwrap();
    home
}

/// The text of every file under `root`, for a search for a string that must not be there.
pub fn all_text(root: &std::path::Path) -> String {
    let mut out = String::new();
    let Ok(rd) = std::fs::read_dir(root) else {
        return out;
    };
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() {
            out += &all_text(&p);
        } else if let Ok(b) = std::fs::read(&p) {
            out += &String::from_utf8_lossy(&b);
        }
    }
    out
}

/// One request to the service on `pipe`: its answer, or why there is none.
pub fn call(pipe: &str, cmd: &str, args: Value) -> Result<Value, CallError> {
    let req = json!({"proto": 1, "id": "t", "cmd": cmd, "args": args});
    let wait = (Duration::from_secs(5), Duration::from_secs(20));
    let out = transport::call_with(pipe, &serde_json::to_vec(&req).unwrap(), wait.0, wait.1)?;
    Ok(serde_json::from_slice(&out).unwrap())
}

pub fn rpc(pipe: &str, cmd: &str, args: Value) -> Value {
    call(pipe, cmd, args).unwrap_or_else(|e| panic!("{cmd}: {e}"))
}

pub fn pipe_of(name: &str) -> String {
    format!(r"\\.\pipe\ghorc-test-{name}-{}", std::process::id())
}

/// A program run without a window, with `env` set on top of this one's.
pub fn tool(exe: &str, args: &[&str], env: &[(&str, &Path)]) -> Output {
    let mut c = Command::new(exe);
    c.args(args)
        .stdin(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW);
    c.envs(env.iter().map(|(k, v)| (k, v)));
    c.output().expect("run")
}

pub fn schtasks(args: &[&str]) -> Output {
    tool("schtasks", args, &[])
}

pub fn task_exists(name: &str) -> bool {
    schtasks(&["/query", "/tn", name]).status.success()
}

/// A server on `pipe` that closes every connection without an answer, until the test ends.
pub fn mute(pipe: &str) {
    let listener = transport::bind(pipe).expect("bind");
    std::thread::spawn(move || {
        let conns = std::sync::Arc::new(transport::Conns::default());
        let stop = ghorc::pipe::Stop::new().expect("stop");
        let deaf = std::sync::Arc::new(|_: transport::Incoming| None);
        let _ = transport::serve_until(listener, deaf, &stop, 4, &conns, &|_| {});
    });
}
