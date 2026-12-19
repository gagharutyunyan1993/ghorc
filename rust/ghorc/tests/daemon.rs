//! Criterion of D4 on the real service (`ghorcd.exe`) with `ghorc-stub` as the program: one
//! instance, a bound on connections, the restart pass after a kill in every phase of a start,
//! `drain`, no console, a clean service log. Every test has its own directory and pipe.

mod common;

use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use common::*;
use ghorc::daemon::host::{PROBE_TIMEOUT, probe};
use ghorc::daemon::store::Store;
use ghorc::daemon::store_sqlite::SqliteStore;
use ghorc::proto::RunState;
use ghorc::transport::{self, CallError};
use serde_json::{Value, json};
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

const GHORCD: &str = env!("CARGO_BIN_EXE_ghorcd");
const GHORC: &str = env!("CARGO_BIN_EXE_ghorc");
/// The tests do not wait for the machine they run on.
const NO_LOAD_CHECK: [&str; 4] = ["--max-processes", "0", "--max-spawn-ms", "0"];
const LONG: Duration = Duration::from_secs(30);

struct Svc {
    child: Child,
    pipe: String,
}

impl Drop for Svc {
    fn drop(&mut self) {
        // A test that failed leaves no daemon behind: ask first, then end our own child.
        if self.child.try_wait().ok().flatten().is_none() {
            let _ = call(&self.pipe, "drain", json!({}));
            std::thread::sleep(Duration::from_millis(500));
            if self.child.try_wait().ok().flatten().is_none() {
                let _ = self.child.kill();
            }
        }
        let _ = self.child.wait();
    }
}

/// Starts `ghorcd.exe` on `home` and waits until it answers.
fn start_at(home: &Path, pipe: &str, extra: &[&str], env: &[(&str, String)]) -> Svc {
    let mut cmd = Command::new(GHORCD);
    cmd.args(["--home", &home.to_string_lossy(), "--pipe", pipe]);
    cmd.args(["--min-free-memory-mib", "0", "--slots", "4"])
        .args(NO_LOAD_CHECK)
        .args(extra);
    cmd.envs(env.iter().map(|(k, v)| (k, v)));
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut child = cmd.spawn().expect("spawn ghorcd");
    let end = Instant::now() + LONG;
    loop {
        if let Ok(v) = call(pipe, "hello", json!({})) {
            assert_eq!(v["ok"], true, "{v}");
            break;
        }
        if let Some(status) = child.try_wait().unwrap() {
            panic!("ghorcd exited early: {status:?}\n{}", log_of(home));
        }
        assert!(Instant::now() < end, "ghorcd never answered");
        std::thread::sleep(Duration::from_millis(50));
    }
    Svc {
        child,
        pipe: pipe.to_string(),
    }
}

fn log_of(home: &Path) -> String {
    std::fs::read_to_string(home.join("service.log")).unwrap_or_default()
}

fn wait_exit(svc: &mut Svc, secs: u64) -> Option<i32> {
    let end = Instant::now() + Duration::from_secs(secs);
    while Instant::now() < end {
        if let Some(status) = svc.child.try_wait().unwrap() {
            return status.code();
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    None
}

fn submit(pipe: &str, id: &str, cwd: &Path, stub_args: &[&str], pids: Option<&Path>) -> Value {
    let mut cmd = vec![STUB.to_string()];
    cmd.extend(stub_args.iter().map(|s| s.to_string()));
    let mut args = json!({
        "project": "p", "run_id": id, "cmd": cmd, "cwd": cwd.to_string_lossy(),
        "timeout_s": 120,
        "limits": {"memory_mib": 256, "cpu_max_percent": 50, "processes_warn": 16,
                   "processes_max": 32, "log_max_bytes": 1048576},
    });
    if let Some(p) = pids {
        args["env"] = json!({"set": {"STUB_PIDS": p.to_string_lossy()}});
    }
    rpc(pipe, "submit", args)
}

fn get(pipe: &str, id: &str) -> Value {
    rpc(pipe, "get", json!({"project": "p", "run_id": id}))["result"]["run"].clone()
}

fn wait_run(pipe: &str, id: &str, what: &str, pred: impl Fn(&Value) -> bool) -> Value {
    let end = Instant::now() + LONG;
    loop {
        let run = get(pipe, id);
        if pred(&run) {
            return run;
        }
        assert!(Instant::now() < end, "{id}: never {what}: {run}");
        std::thread::sleep(Duration::from_millis(30));
    }
}

fn finished(run: &Value) -> bool {
    run["state"] == "finished"
}

/// The report of `window --child 1`: both processes sit on a console without a window that is
/// not the daemon's.
fn assert_hidden_console(out: &str, owner: u32) {
    let reports: Vec<&str> = out.lines().filter(|l| l.starts_with("window: ")).collect();
    assert_eq!(reports.len(), 2, "{out}");
    for l in reports {
        let w: Vec<&str> = l.split_whitespace().collect();
        let [
            "window:",
            "pid",
            pid,
            "hwnd",
            "0",
            "visible",
            "0",
            "console",
            list,
        ] = w[..]
        else {
            panic!("no hidden console: {out}");
        };
        let attached: Vec<&str> = list.split(',').collect();
        assert!(attached.contains(&pid), "{out}");
        assert!(
            !attached.contains(&owner.to_string().as_str()),
            "inherited: {out}"
        );
    }
}

fn subsystem(exe: &str) -> u16 {
    let b = std::fs::read(exe).unwrap();
    let pe = u32::from_le_bytes(b[0x3c..0x40].try_into().unwrap()) as usize;
    // Optional header starts 24 bytes after the signature; `Subsystem` is 68 bytes into it.
    u16::from_le_bytes(b[pe + 24 + 68..pe + 24 + 70].try_into().unwrap())
}

#[test]
fn the_service_runs_attempts_without_a_console_and_logs_no_secrets() {
    assert_eq!(
        subsystem(GHORCD),
        2,
        "ghorcd.exe is not a Windows-subsystem program"
    );
    assert_eq!(subsystem(GHORC), 3, "ghorc.exe is a console program");
    let home = dir("svc-basic");
    let pipe = pipe_of("basic");
    let mut svc = start_at(&home, &pipe, &[], &[]);
    let work = dir("svc-basic-work");

    // The program's output reaches `logs`, byte for byte as on disk.
    submit(
        &pipe,
        "echo",
        &work,
        &["print", "--every-ms", "5", "--count", "4"],
        None,
    );
    wait_run(&pipe, "echo", "finished", finished);
    let logs = rpc(&pipe, "logs", json!({"project": "p", "run_id": "echo"}))["result"].clone();
    let disk = std::fs::read_to_string(logs["path"].as_str().unwrap()).unwrap();
    assert!(
        !disk.is_empty() && logs["data"] == disk.as_str() && logs["complete"] == true,
        "{logs}"
    );

    // The daemon has no console, and the attempt gets a hidden one of its own.
    submit(&pipe, "win", &work, &["window", "--child", "1"], None);
    let run = wait_run(&pipe, "win", "finished", finished);
    assert_eq!(run["outcome"]["kind"], "succeeded", "{run}");
    let out =
        rpc(&pipe, "logs", json!({"project": "p", "run_id": "win"}))["result"]["data"].clone();
    assert_hidden_console(out.as_str().unwrap(), svc.child.id());

    // A program that cannot start ends once, with `start_failed`.
    let mut bad = json!({"project": "p", "run_id": "bad", "cmd": ["C:/no/such/program.exe"],
                         "cwd": work.to_string_lossy(), "timeout_s": 60});
    bad["limits"] = json!({"memory_mib": 256});
    rpc(&pipe, "submit", bad);
    let run = wait_run(&pipe, "bad", "finished", finished);
    assert_eq!(run["outcome"]["kind"], "start_failed", "{run}");
    let events =
        rpc(&pipe, "events", json!({"after": 0, "limit": 500}))["result"]["events"].clone();
    let ends = events
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["kind"] == "run_finished" && e["run_id"] == "bad");
    assert_eq!(ends.count(), 1, "{events}");

    // An attempt that asks for more memory than the machine has is refused at once.
    let mut huge = json!({"project": "p", "run_id": "huge", "cmd": [STUB, "sleep", "--ms", "1"],
                          "cwd": work.to_string_lossy(), "timeout_s": 60});
    huge["limits"] = json!({"memory_mib": 100_000_000u64});
    let refused = rpc(&pipe, "submit", huge);
    assert_eq!(refused["error"]["code"], "invalid_request", "{refused}");
    assert_eq!(
        refused["error"]["details"]["field"], "limits.memory_mib",
        "{refused}"
    );

    // Secrets and paths of a request stay out of the service log.
    let mut secret = json!({"project": "p", "run_id": "secret", "cmd": [STUB, "exit", "--code", "0"],
                            "cwd": work.to_string_lossy(), "timeout_s": 60});
    secret["env"] = json!({"set": {"TOKEN_X": "hunter2-secret"}});
    secret["limits"] = json!({"memory_mib": 256});
    rpc(&pipe, "submit", secret);
    wait_run(&pipe, "secret", "finished", finished);

    rpc(
        &pipe,
        "set_screen",
        json!({"screen_act": false, "accept_bypass": false}),
    );

    rpc(&pipe, "drain", json!({}));
    assert_eq!(wait_exit(&mut svc, 20), Some(0), "{}", log_of(&home));
    let log = log_of(&home);
    assert!(log.contains("set_screen: screen_act 1 -> 0"), "{log}");
    // Only what has changed.
    assert!(!log.contains("set_screen: accept_bypass"), "{log}");
    assert!(log.contains("cmd=submit key=p/secret -> ok"), "{log}");
    assert!(
        log.contains("cmd=submit key=p/huge -> invalid_request"),
        "{log}"
    );
    for leak in ["hunter2", "TOKEN_X", "svc-basic-work", "program.exe"] {
        assert!(!log.contains(leak), "{leak} in the service log:\n{log}");
    }
}

#[test]
fn a_second_instance_does_not_start_and_does_not_touch_the_database() {
    let home = dir("svc-second");
    let pipe = pipe_of("second");
    let svc = start_at(&home, &pipe, &[], &[]);
    let work = dir("svc-second-work");
    submit(&pipe, "long", &work, &["sleep", "--ms", "60000"], None);
    wait_run(&pipe, "long", "running", |r| r["state"] == "running");
    let epoch = rpc(&pipe, "hello", json!({}))["result"]["epoch"].clone();
    let second = Command::new(GHORC)
        .args([
            "daemon",
            "--home",
            &home.to_string_lossy(),
            "--pipe",
            &pipe_of("second-b"),
        ])
        .args(["--min-free-memory-mib", "0"])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .output()
        .expect("second daemon");
    assert_eq!(second.status.code(), Some(1), "{second:?}");
    let said = String::from_utf8_lossy(&second.stderr);
    assert!(said.contains("another daemon already runs"), "{said}");
    // A second start pass would have turned the running attempt into `interrupted`.
    assert_eq!(get(&pipe, "long")["state"], "running");
    assert_eq!(rpc(&pipe, "hello", json!({}))["result"]["epoch"], epoch);
    let log = log_of(&home);
    assert_eq!(log.matches(" start pid=").count(), 1, "{log}");
    // The instance that lost wrote nothing into the directory.
    assert!(!log.contains("another daemon"), "{log}");
    rpc(&pipe, "cancel", json!({"project": "p", "run_id": "long"}));
    drop(svc);
}

#[test]
fn drain_exits_with_zero_and_the_queue_starts_after_the_next_start() {
    let home = dir("svc-drain");
    let pipe = pipe_of("drain");
    let mut svc = start_at(&home, &pipe, &["--slots", "1"], &[]);
    let work = dir("svc-drain-work");
    submit(&pipe, "first", &work, &["sleep", "--ms", "1500"], None);
    submit(&pipe, "second", &work, &["exit", "--code", "0"], None);
    assert_eq!(get(&pipe, "second")["state"], "queued");
    let drained = rpc(&pipe, "drain", json!({}));
    assert_eq!(drained["result"]["state"], "draining", "{drained}");
    assert_eq!(drained["result"]["running"], 1, "{drained}");
    assert_eq!(drained["result"]["queued"], 1, "{drained}");
    // The last attempt ends, and the service leaves with 0.
    assert_eq!(wait_exit(&mut svc, 20), Some(0), "{}", log_of(&home));
    // The queue is whole in the database, and starts with the next daemon.
    let store = SqliteStore::open(&home.join("ghorc.db"), 100, 1).expect("database");
    let queued = store
        .run("p", "second")
        .unwrap()
        .expect("the queued run is kept");
    assert_eq!(queued.rec.state, RunState::Queued);
    assert_eq!(
        store
            .run("p", "first")
            .unwrap()
            .unwrap()
            .rec
            .outcome
            .map(|o| format!("{o:?}")),
        Some("Succeeded".into())
    );
    assert!(store.secure_delete().unwrap(), "secure_delete is off");
    drop(store);
    let again = start_at(&home, &pipe, &[], &[]);
    let run = wait_run(&pipe, "second", "finished", finished);
    assert_eq!(run["outcome"]["kind"], "succeeded", "{run}");
    drop(again);
}

#[test]
fn a_flood_of_connections_neither_kills_the_service_nor_passes_the_bound() {
    let home = dir("svc-flood");
    let pipe = pipe_of("flood");
    let mut svc = start_at(&home, &pipe, &["--max-connections", "8"], &[]);
    // Idle connections hold their places. A client over the bound is held until a place is
    // free (at `REQUEST_WAIT` of the idle ones) and then served; the next one finds the pipe
    // busy, and neither is accepted and left to a lost reply.
    let idle: Vec<_> = (0..8)
        .map(|_| ghorc::pipe::connect(&pipe, Duration::from_millis(500)).expect("a place"))
        .collect();
    let hello = br#"{"proto":1,"id":"o","cmd":"hello","args":{}}"#;
    let held = {
        let pipe = pipe.clone();
        std::thread::spawn(move || transport::call_with(&pipe, hello, Duration::from_secs(2), LONG))
    };
    std::thread::sleep(Duration::from_millis(100));
    let over = transport::call_with(&pipe, hello, Duration::from_millis(300), LONG);
    assert!(
        matches!(over, Err(CallError::Busy)),
        "over the bound: {over:?}"
    );
    let served = held.join().unwrap();
    assert!(served.is_ok(), "the held client was not served: {served:?}");
    drop(idle);
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(200));
    let workers: Vec<_> = (0..200)
        .map(|_| {
            let (pipe, barrier) = (pipe.clone(), barrier.clone());
            std::thread::spawn(move || {
                barrier.wait();
                let req = br#"{"proto":1,"id":"f","cmd":"hello","args":{}}"#;
                transport::call_with(&pipe, req, Duration::from_secs(8), Duration::from_secs(8))
                    .is_ok()
            })
        })
        .collect();
    let answered = workers
        .into_iter()
        .map(|w| w.join().unwrap())
        .filter(|ok| *ok)
        .count();
    assert!(answered >= 1, "nobody was answered");
    assert_eq!(
        rpc(&pipe, "hello", json!({}))["ok"],
        true,
        "the service is down"
    );
    rpc(&pipe, "drain", json!({}));
    assert_eq!(wait_exit(&mut svc, 20), Some(0));
}

/// 32 silent clients that come back at once hold every place; the engine still gets through
/// (a place is free at least every `REQUEST_WAIT`), and a client over the bound is told the pipe
/// is busy, never "closed before the response".
#[test]
fn silent_clients_do_not_cut_the_engine_off() {
    let home = dir("svc-squat");
    let pipe = pipe_of("squat");
    let mut svc = start_at(&home, &pipe, &[], &[]);
    let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let squatters: Vec<_> = (0..32)
        .map(|_| {
            let (pipe, stop) = (pipe.clone(), stop.clone());
            std::thread::spawn(move || {
                let mut busy = 0;
                while !stop.load(std::sync::atomic::Ordering::SeqCst) {
                    if let Ok(mut p) = ghorc::pipe::connect(&pipe, Duration::from_secs(2)) {
                        p.set_timeout(Duration::from_secs(20));
                        let _ = std::io::Read::read(&mut p, &mut [0u8; 16]);
                    } else {
                        busy += 1;
                    }
                }
                busy
            })
        })
        .collect();
    std::thread::sleep(Duration::from_millis(500));
    let hello = br#"{"proto":1,"id":"e","cmd":"hello","args":{}}"#;
    let (mut ok, mut lost) = (0, 0);
    for _ in 0..10 {
        match transport::call(&pipe, hello) {
            Ok(_) => ok += 1,
            Err(CallError::Lost(_)) => lost += 1,
            Err(_) => {}
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    stop.store(true, std::sync::atomic::Ordering::SeqCst);
    let waited: i32 = squatters.into_iter().map(|s| s.join().unwrap()).sum();
    println!("engine: ok {ok}, lost {lost}; squatters shut out {waited}");
    assert!(
        ok >= 5,
        "the engine hardly got through: ok {ok}, lost {lost}, squatters shut out {waited}"
    );
    assert_eq!(lost, 0, "a client was accepted and left unanswered");
    assert_eq!(rpc(&pipe, "hello", json!({}))["ok"], true);
    rpc(&pipe, "drain", json!({}));
    assert_eq!(wait_exit(&mut svc, 20), Some(0));
}

/// Kills the service once `phase` is reached, checks that no process of the attempt is left
/// 2 s later, then starts the service again: the attempt is `interrupted` as in plan 1.7.
fn killed_in(name: &str, phase: Option<&str>, min: usize, reason: &str) {
    let home = dir(name);
    let pipe = pipe_of(name);
    let work = dir(&format!("{name}-work"));
    let pids = pidfile(&work);
    let mut env = vec![];
    if let Some(p) = phase {
        env.push(("GHORC_TEST_PHASE", p.to_string()));
        env.push(("GHORC_TEST_PHASE_FILE", pids.to_string_lossy().into_owned()));
    }
    let mut svc = start_at(&home, &pipe, &[], &env);
    let tree = [
        "tree",
        "--parent-ms",
        "60000",
        "--linger-ms",
        "60000",
        "--grandchildren",
        "3",
    ];
    // The service holds its lock inside a paused start: the answer never comes.
    let (p2, w2, pids2) = (pipe.clone(), work.clone(), pids.clone());
    let sender = std::thread::spawn(move || {
        let mut cmd = vec![STUB.to_string()];
        cmd.extend(tree.iter().map(|s| s.to_string()));
        let args = json!({"project": "p", "run_id": "t", "cmd": cmd, "cwd": w2.to_string_lossy(),
            "timeout_s": 120, "env": {"set": {"STUB_PIDS": pids2.to_string_lossy()}},
            "limits": {"memory_mib": 256, "cpu_max_percent": 50, "processes_warn": 16,
                       "processes_max": 32, "log_max_bytes": 1048576}});
        let req = json!({"proto": 1, "id": "s", "cmd": "submit", "args": args});
        let _ = transport::call_with(
            &p2,
            &serde_json::to_vec(&req).unwrap(),
            LONG,
            Duration::from_secs(3),
        );
    });
    let reached = match phase {
        Some(p) => wait_lines(&pids, LONG, |l| {
            l.iter().any(|x| x == &format!("phase {p}"))
        }),
        None => wait_lines(&pids, LONG, |l| count(l, "sleep") >= 1),
    };
    assert!(
        reached,
        "phase {phase:?} not reached: {:?}\n{}",
        lines(&pids),
        log_of(&home)
    );
    let t0 = Instant::now();
    svc.child.kill().expect("kill the service");
    svc.child.wait().expect("the service is gone");
    assert_dead_within_2s(&pids, t0, min);
    sender.join().unwrap();
    // The next start: the pass of plan 1.7 runs before the first request.
    let again = start_at(&home, &pipe, &[], &[]);
    let run = get(&pipe, "t");
    assert_eq!(run["state"], "finished", "{run}");
    assert_eq!(
        run["outcome"],
        json!({"kind": "interrupted", "reason": reason}),
        "{run}"
    );
    assert_eq!(
        rpc(&pipe, "status", json!({}))["result"]["daemon"]["restarts_24h"],
        1
    );
    drop(again);
}

#[cfg(debug_assertions)] // the pause is in debug builds only
#[test]
fn killed_after_the_intent_before_the_process() {
    killed_in("kill-starting", Some("starting"), 0, "daemon_restart");
}

#[cfg(debug_assertions)] // the pause is in debug builds only
#[test]
fn killed_between_create_and_resume() {
    killed_in("kill-suspended", Some("suspended"), 1, "daemon_restart");
}

#[cfg(debug_assertions)] // the pause is in debug builds only
#[test]
fn killed_right_after_the_resume() {
    killed_in("kill-resumed", Some("resumed"), 1, "daemon_restart");
}

#[test]
fn killed_while_the_tree_runs() {
    killed_in("kill-running", None, 3, "daemon_stopped");
}

#[test]
fn a_cancel_right_after_the_submit_always_ends_cancelled() {
    let home = dir("svc-cancel");
    let pipe = pipe_of("cancel");
    let mut svc = start_at(&home, &pipe, &["--slots", "2"], &[]);
    let work = dir("svc-cancel-work");
    for n in 0..12 {
        let id = format!("c{n}");
        submit(&pipe, &id, &work, &["sleep", "--ms", "60000"], None);
        rpc(&pipe, "cancel", json!({"project": "p", "run_id": id}));
        let run = wait_run(&pipe, &id, "finished", finished);
        assert_eq!(run["outcome"]["kind"], "cancelled", "{run}");
    }
    // The slots came back: another attempt starts and ends.
    submit(&pipe, "after", &work, &["exit", "--code", "0"], None);
    assert_eq!(
        wait_run(&pipe, "after", "finished", finished)["outcome"]["kind"],
        "succeeded"
    );
    rpc(&pipe, "drain", json!({}));
    assert_eq!(wait_exit(&mut svc, 20), Some(0));
}

/// Q-S2-1: the stop event ends the wait for a client at once, the connections in flight are
/// counted, and the pipe is gone afterwards.
#[test]
fn the_stop_event_ends_the_accept_loop() {
    use ghorc::daemon::server::{self, Exit, ServerOptions};
    use ghorc::pipe::Stop;
    use ghorc::transport::Conns;
    use std::sync::Arc;
    let (pipe, home) = (pipe_of("stop"), dir("svc-stop"));
    let o = ServerOptions {
        home: home.clone(),
        pipe: pipe.clone(),
        slots: Some(2),
        max_connections: 4,
        min_free_memory_mib: Some(0),
        max_processes: Some(0),
        max_spawn_ms: Some(0),
        home_named: true,
        ..ServerOptions::defaults()
    };
    let (stop, conns) = (Arc::new(Stop::new().unwrap()), Arc::new(Conns::default()));
    let serving = {
        let (stop, conns) = (stop.clone(), conns.clone());
        std::thread::spawn(move || server::run(&o, &stop, &conns))
    };
    let end = Instant::now() + LONG;
    while call(&pipe, "hello", json!({})).is_err() {
        assert!(Instant::now() < end, "never answered");
        std::thread::sleep(Duration::from_millis(30));
    }
    // No `ghorcd.exe` beside this test program: one line for the probe, not one per tick.
    std::thread::sleep(Duration::from_secs(1));
    assert_eq!(log_of(&home).matches("no probe:").count(), 1);
    let t0 = Instant::now();
    stop.set();
    assert_eq!(serving.join().unwrap(), Ok(Exit::Stopped));
    assert!(t0.elapsed() < Duration::from_secs(5), "{:?}", t0.elapsed());
    assert!(matches!(
        call(&pipe, "hello", json!({})),
        Err(CallError::NoDaemon)
    ));
}

fn first_alert(pipe: &str) -> Value {
    rpc(pipe, "status", json!({}))["result"]["alerts"][0].clone()
}

/// Raises `engine_heartbeat_missed` on the service behind `pipe` and returns its alert once
/// `done` holds.
fn missed_alert(pipe: &str, done: impl Fn(&Value) -> bool) -> Value {
    let args = json!({"project": "p", "interval_s": 1, "ready": 0, "running": 0});
    assert_eq!(rpc(pipe, "heartbeat", args)["ok"], true);
    let end = Instant::now() + LONG;
    loop {
        let alert = first_alert(pipe);
        if !alert.is_null() && done(&alert) {
            return alert;
        }
        assert!(Instant::now() < end, "never: {alert}");
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// The default command sends with the token of the profile, so a service on a directory of its
/// own has none: nothing is called, nothing is noted on the alert, and the log says it once.
/// The profile here holds no token, so a call by mistake would send nothing.
#[test]
fn a_service_with_a_home_of_its_own_has_no_default_alarm_command() {
    let home = dir("svc-noalarm");
    let profile = dir("svc-noalarm-profile");
    let env = [("USERPROFILE", profile.to_string_lossy().into_owned())];
    let pipe = pipe_of("noalarm");
    let svc = start_at(&home, &pipe, &[], &env);
    missed_alert(&pipe, |_| true);
    std::thread::sleep(Duration::from_secs(2));
    let alert = first_alert(&pipe);
    assert_eq!(alert["kind"], "engine_heartbeat_missed", "{alert}");
    assert_eq!(alert.get("notified"), None, "{alert}");
    let log = log_of(&home);
    assert_eq!(log.matches("no alarm command").count(), 1, "{log}");
    assert!(!home.join("alarm").exists());
    drop(svc);
}

/// Plan 2.2: the service and its check take their places from the token and the API, never
/// from the environment, which the account writes without elevation. False values of every
/// variable that once counted; `doctor` names the state directory and the pipe it would use.
#[test]
fn the_service_reads_no_place_from_the_environment() {
    let evil = dir("svc-evil");
    let out = Command::new(GHORCD)
        .args(["doctor"])
        .env("GHORC_HOME", evil.join("home"))
        .env("GHORC_PIPE", r"\\.\pipe\ghorc-evil")
        .env("LOCALAPPDATA", evil.join("local"))
        .env("USERPROFILE", evil.join("profile"))
        .env("USERNAME", "evil")
        .env("SystemRoot", evil.join("root"))
        .env("PATH", evil.join("bin"))
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .output()
        .expect("doctor");
    let said = String::from_utf8_lossy(&[&out.stdout[..], &out.stderr[..]].concat()).to_string();
    assert!(!said.contains("evil"), "{said}");
    let home = ghorc::elev::default_home().unwrap();
    assert!(said.contains(&home.display().to_string()), "{said}");
    assert!(said.contains(&ghorc::transport::own_pipe_name()), "{said}");
    assert_eq!(
        std::fs::read_dir(&evil).unwrap().count(),
        0,
        "nothing made in {evil:?}"
    );
}

/// D5 on the real service: a silent engine raises `engine_heartbeat_missed` with every window
/// closed, the alarm command (`ghorc notify telegram`, against a local receiver) is called, called
/// again after `--alarm-repeat-s`, and never again once a heartbeat clears the alert. The invented
/// token is nowhere on disk afterwards.
#[test]
fn a_silent_engine_is_told_to_the_alarm_command_and_the_token_stays_out() {
    const TOKEN: &str = "T0KEN-5544:BBQz_secret-part";
    let home = dir("svc-alarm");
    let profile = profile("svc-alarm-profile", TOKEN, "-100555");
    let api = Receiver::start(200, Duration::ZERO);
    let secrets = profile.join(".ghorc");
    let cmd = json!([
        GHORC, "notify", "telegram", "--api", api.url, "--home", secrets
    ])
    .to_string();
    let pipe = pipe_of("alarm");
    let extra = ["--alarm-cmd", &cmd, "--alarm-repeat-s", "5"];
    let env = [("USERPROFILE", profile.to_string_lossy().into_owned())];
    let svc = start_at(&home, &pipe, &extra, &env);
    let beat = |ready: u32| {
        let args = json!({"project": "p", "interval_s": 1, "ready": ready, "running": 0});
        rpc(&pipe, "heartbeat", args)
    };
    assert_eq!(beat(0)["ok"], true);
    // Three periods pass without a heartbeat: the alert burns and the command is called.
    assert!(api.wait_for(1, 20), "no alarm in time\n{}", log_of(&home));
    let status = rpc(&pipe, "status", json!({}));
    let alert = &status["result"]["alerts"][0];
    assert_eq!(alert["kind"], "engine_heartbeat_missed", "{status}");
    assert!(alert["notified"]["count"].as_u64().unwrap() >= 1, "{alert}");
    // Still burning: the second call comes after the repeat time, not before.
    assert_eq!(api.count(), 1);
    assert!(api.wait_for(2, 20), "no repeat\n{}", log_of(&home));
    // The command is reaped a moment after the receiver has answered: wait for its exit code.
    let end = Instant::now() + Duration::from_secs(10);
    let mut n = json!(null);
    while Instant::now() < end && n["last_exit_code"] != 0 {
        std::thread::sleep(Duration::from_millis(100));
        n = rpc(&pipe, "status", json!({}))["result"]["alerts"][0]["notified"].clone();
    }
    assert!(
        n["count"].as_u64().unwrap() >= 2 && n["last_exit_code"] == 0,
        "{n}"
    );
    // The engine is back: the alert goes, and the command stays quiet.
    let end = Instant::now() + Duration::from_secs(12);
    let calls = api.count();
    while Instant::now() < end {
        assert_eq!(beat(0)["ok"], true);
        std::thread::sleep(Duration::from_millis(400));
    }
    let status = rpc(&pipe, "status", json!({}));
    assert_eq!(status["result"]["alerts"], json!([]), "{status}");
    assert!(
        api.count() <= calls + 1,
        "calls after the alert went: {} > {calls}",
        api.count()
    );
    let events = rpc(&pipe, "events", json!({"after": 0}))["result"]["events"].to_string();
    assert!(events.contains("alert_raised") && events.contains("alert_cleared"));
    drop(svc);
    // No trace of the token in the database, the logs of the service and of the commands.
    for text in [all_text(&home), log_of(&home)] {
        assert!(
            !text.contains(TOKEN) && !text.contains("T0KEN"),
            "the token was written"
        );
    }
}

/// The owner gates on the real service (protocol 4.19): `gate ask` sends one message with two
/// buttons, the poll brings the owner's tap, the owner is told, and of two `gate take` at once one
/// exits 0 and one 1. The invented token is nowhere on disk or in what the commands print.
#[test]
fn a_gate_is_asked_allowed_by_a_button_and_taken_once() {
    const TOKEN: &str = "T0KEN-3322:CCRt_secret-part";
    let home = dir("svc-gate");
    let profile = profile("svc-gate-profile", TOKEN, "4242");
    // The stand-in of the Bot API: the owner taps «allow» as soon as the message is there.
    let asked = std::sync::Mutex::new(None::<String>);
    let api = Receiver::replying(move |request| {
        let mut asked = asked.lock().unwrap();
        if let Some((_, rest)) = request.split_once("gate%3Aallow%3A") {
            *asked = Some(rest.chars().take(10).collect());
        }
        match asked.as_ref().filter(|_| request.contains("/getUpdates")) {
            Some(id) => json!({"ok": true, "result": [{"update_id": 7, "callback_query": {
                "id": "cb-1", "from": {"id": 4242}, "message": {"chat": {"id": 4242}},
                "data": format!("gate:allow:{id}")}}]})
            .to_string(),
            None => json!({"ok": true, "result": []}).to_string(),
        }
    });
    let secrets = profile.join(".ghorc");
    let cmd = json!([
        GHORC, "notify", "telegram", "--api", api.url, "--home", secrets
    ])
    .to_string();
    let pipe = pipe_of("gate");
    let env = [("USERPROFILE", profile.to_string_lossy().into_owned())];
    let svc = start_at(&home, &pipe, &["--alarm-cmd", &cmd], &env);
    // Only a project the service has seen may ask: a session in its checkout shows it.
    let checkout = dir("svc-gate-checkout");
    std::fs::create_dir_all(checkout.join(".git")).unwrap();
    let session = json!({"session_id": "s", "cwd": checkout, "project": "p", "title": "t1",
                         "status": "working"});
    let answer = rpc(&pipe, "session", session);
    assert_eq!(answer["ok"], true, "{answer}");
    let gate = |words: &[&str]| {
        let mut c = Command::new(GHORC);
        c.args(words)
            .args(["--project", "p", "--gate", "ci-retry", "--subject", "job 1"])
            .env("GHORC_PIPE", &pipe)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .creation_flags(CREATE_NO_WINDOW);
        c
    };
    let said = |o: std::process::Output| {
        let text = format!(
            "{}{}",
            String::from_utf8_lossy(&o.stdout),
            String::from_utf8_lossy(&o.stderr)
        );
        assert!(!text.contains("T0KEN"), "{text}");
        (o.status.code(), text)
    };
    let (code, text) = said(gate(&["gate", "take"]).output().unwrap());
    assert_eq!(code, Some(1), "{text}");
    let (code, text) = said(gate(&["gate", "ask"]).output().unwrap());
    assert_eq!(code, Some(0), "{text}");
    let granted = || {
        let gates = rpc(&pipe, "gates", json!({}));
        gates["result"]["gates"][0]["state"] == "granted"
    };
    // The first poll may run before the message is in: the next comes 15 s later, not 60.
    let end = Instant::now() + Duration::from_secs(40);
    while !granted() {
        assert!(Instant::now() < end, "no grant in time\n{}", log_of(&home));
        std::thread::sleep(Duration::from_millis(200));
    }
    let both = [(); 2].map(|()| gate(&["gate", "take"]).spawn().unwrap());
    let mut codes = both.map(|c| said(c.wait_with_output().unwrap()).0);
    codes.sort_unstable();
    assert_eq!(codes, [Some(0), Some(1)]);
    // The confirmation and the answer to the tap went.
    let got = |what: &str| {
        let end = Instant::now() + Duration::from_secs(10);
        loop {
            let found = api.got.lock().unwrap().iter().any(|r| r.contains(what));
            if found || Instant::now() >= end {
                return found;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    };
    assert!(
        got("granted+until") || got("granted%20until"),
        "{:?}",
        api.got.lock().unwrap()
    );
    assert!(got("/answerCallbackQuery"));
    assert!(got(
        "allowed_updates=%5B%22message%22%2C%22callback_query%22%5D"
    ));
    // No service: it cannot be judged.
    drop(svc);
    let (code, text) = said(gate(&["gate", "take"]).output().unwrap());
    assert_eq!(code, Some(2), "{text}");
    for text in [all_text(&home), log_of(&home)] {
        assert!(!text.contains("T0KEN"), "the token was written");
    }
}

/// G3 on the real service: `report`, `reports --take` and `wake done --outcome tell` through the
/// pipe; the message of the lead goes to the alarm command, and only it.
#[test]
fn a_tell_of_a_lead_goes_to_the_alarm_command() {
    let home = dir("svc-tell");
    let profile = profile("svc-tell-profile", "T0KEN-1:x", "-1");
    let api = Receiver::start(200, Duration::ZERO);
    let secrets = profile.join(".ghorc");
    let cmd = json!([
        GHORC, "notify", "telegram", "--api", api.url, "--home", secrets
    ])
    .to_string();
    let pipe = pipe_of("tell");
    let env = [("USERPROFILE", profile.to_string_lossy().into_owned())];
    let _svc = start_at(&home, &pipe, &["--alarm-cmd", &cmd], &env);
    let ok = |cmd: &str, args: Value| {
        let answer = rpc(&pipe, cmd, args);
        assert_eq!(answer["ok"], true, "{cmd}: {answer}");
        answer["result"].clone()
    };
    let session = json!({"session_id": "s", "cwd": "C:/x", "project": "p", "title": "t1",
                         "status": "working"});
    ok("session", session);
    let text = "secret-report-text";
    ok(
        "report",
        json!({"session_id": "s", "state": "blocked", "text": text}),
    );
    let taken = ok("reports", json!({"project": "p", "take": true}));
    assert_eq!(taken["reports"][0]["text"], text, "{taken}");
    let done = json!({"project": "p", "outcome": "tell", "reason": "ReleaseToday?"});
    ok("wake_done", done);
    assert!(api.wait_for(1, 20), "nothing sent\n{}", log_of(&home));
    let got = api.got.lock().unwrap().join("\n");
    assert!(
        got.contains("tell") && got.contains("ReleaseToday"),
        "{got}"
    );
    assert!(!got.contains(text) && !got.contains("since"), "{got}");
    let log = log_of(&home);
    assert!(log.contains("wake done p: tell: ReleaseToday?"));
    // `reports` is a read, with `take` it is not: it is written.
    assert!(log.contains("cmd=reports key=- -> ok"), "{log}");
}

const READS: [&str; 10] = [
    "hello",
    "get",
    "list",
    "status",
    "logs",
    "events",
    "limits",
    "reports",
    "fact_show",
    "watch",
];
const CONTROLS: [&str; 16] = [
    "fact",
    "heartbeat",
    "session",
    "hold",
    "unhold",
    "submit",
    "cancel",
    "set_limits",
    "set_screen",
    "expect",
    "report",
    "take",
    "wake_done",
    "clear",
    "ack",
    "drain",
];

/// The request file of `ghorc-stub client`: every command of the protocol, the reads first and
/// `drain` last, with valid `args`; the `id` of a request is its command, but `take` is `reports`
/// with `take`, which is no read.
fn client_requests(dir: &Path, name: &str) -> std::path::PathBuf {
    let victim = json!({"project": "p", "run_id": "victim"});
    let args = |cmd: &str| match cmd {
        "get" | "logs" | "cancel" => victim.clone(),
        "events" => json!({"after": 0}),
        "heartbeat" => json!({"project": "p", "interval_s": 60, "ready": 0, "running": 0}),
        "session" => json!({
            "session_id": "s", "cwd": "C:/x", "project": "p", "status": "working"
        }),
        "hold" => json!({"class": "heavy", "label": "l", "pid": std::process::id(), "key": "k"}),
        "unhold" => json!({"key": "k"}),
        "expect" => json!({"pane": "p", "cwd": "C:/x", "title": "t"}),
        "report" => json!({"session_id": "s", "state": "done", "text": "r.md"}),
        "take" => json!({"project": "p", "take": true}),
        "wake_done" => json!({"project": "p", "outcome": "act", "reason": "read"}),
        "fact" => json!({"project": "p", "branch": "b", "kind": "ci", "state": "passed"}),
        "fact_show" => json!({"id": "1"}),
        "clear" => json!({"limit": true}),
        "ack" => json!({"alert_id": "lead_missing:p"}),
        "submit" => json!({
            "project": "p", "run_id": format!("from-{name}"), "cmd": [STUB, "sleep", "--ms", "1"],
            "cwd": dir.to_string_lossy(), "timeout_s": 30,
        }),
        _ => json!({}),
    };
    let lines: Vec<String> = READS
        .iter()
        .chain(&CONTROLS)
        .map(|c| {
            let cmd = if *c == "take" { "reports" } else { c };
            json!({"proto": 1, "id": c, "cmd": cmd, "args": args(c)}).to_string()
        })
        .collect();
    let file = dir.join(format!("{name}.requests"));
    std::fs::write(&file, lines.join("\n")).unwrap();
    file
}

fn answers_of(file: &Path) -> Vec<Value> {
    let text = std::fs::read_to_string(file).unwrap_or_default();
    let got: Vec<Value> = (text.lines())
        .map(|l| serde_json::from_str(l).unwrap_or_else(|_| panic!("{l}")))
        .collect();
    assert_eq!(got.len(), READS.len() + CONTROLS.len(), "{text}");
    got
}

/// A process in the Job of a running attempt, in a nested Job too, only reads; a client outside
/// does everything, also once the attempts that were refused have ended.
#[test]
fn a_client_inside_an_attempt_may_only_read() {
    let home = dir("daemon-client");
    let pipe = pipe_of("daemon-client");
    let _svc = start_at(&home, &pipe, &[], &[]);
    // The fact `fact_show` reads: the first number the service gives out.
    let fact = json!({"project": "p", "branch": "b", "kind": "ci", "state": "passed"});
    assert_eq!(rpc(&pipe, "fact", fact)["result"]["id"], "1");
    submit(&pipe, "victim", &home, &["sleep", "--ms", "60000"], None);
    wait_run(&pipe, "victim", "running", |r| r["state"] == "running");
    for (name, nested) in [("child", false), ("nested", true)] {
        let requests = client_requests(&home, name);
        let answers = home.join(format!("{name}.answers"));
        let file = |p: &Path| p.to_string_lossy().into_owned();
        let pids = file(&home.join(format!("{name}.pids")));
        let (requests, answers_arg) = (file(&requests), file(&answers));
        let client = ["client", &pipe, &requests, &answers_arg];
        let mut stub: Vec<&str> = Vec::new();
        if nested {
            // The supervisor owns the client in a Job of its own inside the attempt's Job.
            stub.extend(["supervise", "once", &pids, STUB]);
        }
        stub.extend(client);
        let sent = submit(&pipe, name, &home, &stub, None);
        assert_eq!(sent["ok"], true, "{sent}");
        let run = wait_run(&pipe, name, "finished", finished);
        assert_eq!(run["outcome"]["kind"], "succeeded", "{run}");
        let got = answers_of(&answers);
        for (answer, cmd) in got.iter().zip(READS.iter().chain(&CONTROLS)) {
            assert_eq!(answer["id"], *cmd, "{name}: {answer}");
            if READS.contains(cmd) {
                assert_eq!(answer["ok"], true, "{name} {cmd}: {answer}");
            } else {
                assert_eq!(answer["ok"], false, "{name} {cmd}: {answer}");
                assert_eq!(answer["error"]["code"], "invalid_request", "{answer}");
                let message = answer["error"]["message"].as_str().unwrap();
                assert!(message.contains("may only read"), "{name} {cmd}: {message}");
            }
        }
        // Nothing of it was done.
        assert_eq!(get(&pipe, "victim")["state"], "running");
        assert_eq!(get(&pipe, &format!("from-{name}")), Value::Null);
        let status = rpc(&pipe, "hello", json!({}));
        assert_ne!(status["result"]["state"], "draining", "{status}");
    }
    assert!(log_of(&home).contains("cmd=submit key=p/from-child -> invalid_request"));

    // The same requests from a process of no attempt.
    let requests = client_requests(&home, "outside");
    let answers = home.join("outside.answers");
    let status = Command::new(STUB)
        .args(["client", &pipe])
        .args([&requests, &answers])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .status()
        .unwrap();
    assert!(status.success());
    for (answer, cmd) in answers_of(&answers)
        .iter()
        .zip(READS.iter().chain(&CONTROLS))
    {
        // No alert burns: `not_found` says that `ack` was let through to look for it.
        match *cmd {
            "ack" => assert_eq!(answer["error"]["code"], "not_found", "outside: {answer}"),
            _ => assert_eq!(answer["ok"], true, "outside {cmd}: {answer}"),
        }
    }
}

/// `ghorc hook PreToolUse` on a heavy command of a subagent: in the Job of an attempt it passes
/// with no lease; outside, a forged `GHORC_RUN_ID` changes nothing and a lease is still given.
#[test]
fn a_heavy_command_needs_no_lease_inside_an_attempt_only() {
    let home = dir("daemon-heavy");
    let pipe = pipe_of("daemon-heavy");
    let _svc = start_at(&home, &pipe, &[], &[]);
    std::fs::create_dir_all(home.join(".claude")).unwrap();
    std::fs::write(
        home.join(".claude").join("ghorc.json"),
        json!({"heavyCommands": ["^npm\\s+test\\b"]}).to_string(),
    )
    .unwrap();
    let input = home.join("input.json");
    let call = json!({"tool_name": "Bash", "tool_input": {"command": "npm test"},
        "agent_id": "a", "cwd": home.to_string_lossy()});
    std::fs::write(&input, call.to_string()).unwrap();
    let ghorc = env!("CARGO_BIN_EXE_ghorc");
    let tmp = home.to_string_lossy();
    let sent = rpc(
        &pipe,
        "submit",
        json!({"project": "p", "run_id": "hook", "cmd": [ghorc, "hook", "PreToolUse"],
            "cwd": home.to_string_lossy(), "timeout_s": 30, "slot": "heavy",
            "stdin": {"path": input.to_string_lossy()},
            "env": {"set": {"TEMP": tmp, "TMP": tmp}}}),
    );
    assert_eq!(sent["ok"], true, "{sent}");
    let run = wait_run(&pipe, "hook", "finished", finished);
    assert_eq!(run["outcome"]["kind"], "succeeded", "{run}");
    assert_eq!(run["log"]["stdout_bytes"], 0, "{run}");
    let log = log_of(&home);
    assert!(log.contains("cmd=unhold key=hook-probe-"), "{log}");

    for forged in [false, true] {
        let mut cmd = Command::new(ghorc);
        cmd.args(["hook", "PreToolUse"])
            .env_remove("GHORC_RUN_ID")
            .env_remove("CLAUDE_PROJECT_DIR")
            .envs([("TEMP", &*tmp), ("TMP", &*tmp), ("GHORC_PIPE", &*pipe)])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(std::fs::File::open(&input).unwrap());
        if forged {
            cmd.env("GHORC_RUN_ID", "hook");
        }
        let out = cmd.output().unwrap();
        let text = String::from_utf8_lossy(&out.stdout);
        assert!(text.contains("\"deny\""), "forged={forged}: {text}");
        assert!(text.contains("heavy checks"), "forged={forged}: {text}");
    }
    let held = rpc(
        &pipe,
        "hold",
        json!({"class": "heavy", "label": "l", "pid": std::process::id(), "key": "k"}),
    );
    assert_eq!(held["result"]["lease"]["state"], "held", "{held}");
}

/// The record of `id`, read with no pause the moment its end shows, by state or by event.
fn record_at_its_end(pipe: &str, id: &str) -> Value {
    let end = Instant::now() + LONG;
    loop {
        let events = rpc(pipe, "events", json!({"after": 0}))["result"]["events"].clone();
        let run = get(pipe, id);
        let told = events.as_array().unwrap().iter();
        let mut told = told.filter(|e| e["kind"] == "run_finished" && e["run_id"] == id);
        if finished(&run) || told.next().is_some() {
            assert!(finished(&run), "{run}");
            assert!(run["peak_memory_mib"].is_u64(), "{run}");
            assert!(run["peak_processes"].is_u64(), "{run}");
            return run;
        }
        assert!(Instant::now() < end, "{id}: never finished: {run}");
    }
}

#[test]
fn a_record_seen_as_finished_has_its_log_and_peaks() {
    let home = dir("svc-whole");
    let pipe = pipe_of("whole");
    let _svc = start_at(&home, &pipe, &[], &[]);
    let work = dir("svc-whole-work");
    let print = ["print", "--every-ms", "5", "--count", "4"];
    submit(&pipe, "a", &work, &print, None);
    let run = record_at_its_end(&pipe, "a");
    assert!(run["log"]["stdout_bytes"].as_u64() > Some(0), "{run}");

    submit(&pipe, "c", &work, &["sleep", "--ms", "60000"], None);
    wait_run(&pipe, "c", "running", |r| r["state"] == "running");
    rpc(&pipe, "cancel", json!({"project": "p", "run_id": "c"}));
    let run = record_at_its_end(&pipe, "c");
    assert_eq!(run["outcome"]["kind"], "cancelled", "{run}");
}

/// The service times the start of a program of its own, and `status` says how long it took.
#[test]
fn the_service_measures_a_process_start() {
    let took = probe(Path::new(GHORCD)).expect("ghorcd is there");
    assert!(took < PROBE_TIMEOUT, "{took:?}");
    // No program or a failed one says nothing about the machine (`ping` refuses `--probe`).
    assert!(probe(Path::new("C:/no/such/ghorcd.exe")).is_err());
    assert!(probe(Path::new("C:/Windows/System32/PING.EXE")).is_err());
    let (home, pipe) = (dir("probe-home"), pipe_of("probe"));
    let _svc = start_at(&home, &pipe, &[], &[]);
    let end = Instant::now() + LONG;
    loop {
        let load = rpc(&pipe, "status", json!({}))["result"]["load"].clone();
        assert!(load["processes"].as_u64().is_some_and(|n| n > 0), "{load}");
        if load["spawn_ms"].is_u64() {
            assert_eq!(load["pressure"], false, "{load}");
            break;
        }
        assert!(Instant::now() < end, "no probe: {load}");
        std::thread::sleep(Duration::from_millis(50));
    }
}
