//! D6: `ghorc install` / `uninstall` / `doctor` and the check `ghorcd.exe doctor --alarm`. The tasks
//! of the scheduler have test names (`ghorc-test-...`) and are removed by their guard; the alarm
//! command is a local stand-in for the Bot API or a script that writes a file, never Telegram.

mod common;

use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::time::{Duration, Instant};

use common::*;
use ghorc::transport;
use serde_json::{Value, json};
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

const GHORC: &str = env!("CARGO_BIN_EXE_ghorc");
const GHORCD: &str = env!("CARGO_BIN_EXE_ghorcd");

fn tool(exe: &str, args: &[&str], env: &[(&str, &Path)]) -> Output {
    let mut c = Command::new(exe);
    c.args(args)
        .stdin(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW);
    c.envs(env.iter().map(|(k, v)| (k, v)));
    c.output().expect("run")
}

fn schtasks(args: &[&str]) -> Output {
    tool("schtasks", args, &[])
}

fn rpc(pipe: &str, cmd: &str) -> Option<Value> {
    let req = json!({"proto": 1, "id": "t", "cmd": cmd, "args": {}});
    let wait = (Duration::from_secs(2), Duration::from_secs(10));
    let out = transport::call_with(pipe, req.to_string().as_bytes(), wait.0, wait.1).ok()?;
    serde_json::from_slice(&out).ok()
}

fn pipe_of(name: &str) -> String {
    format!(r"\\.\pipe\ghorc-test-{name}-{}", std::process::id())
}

/// Removes the test tasks of a test, also when it fails.
struct Tasks(String);

impl Drop for Tasks {
    fn drop(&mut self) {
        for kind in ["daemon", "check"] {
            let _ = schtasks(&["/end", "/tn", &format!("{}-{kind}", self.0)]);
            let _ = schtasks(&["/delete", "/tn", &format!("{}-{kind}", self.0), "/f"]);
        }
    }
}

fn task_exists(name: &str) -> bool {
    schtasks(&["/query", "/tn", name]).status.success()
}

/// The service on `home`, ended by its guard.
struct Svc(Child, String);

impl Drop for Svc {
    fn drop(&mut self) {
        let _ = rpc(&self.1, "drain");
        let _ = self.0.wait();
    }
}

fn start(home: &Path, pipe: &str) -> Svc {
    let mut c = Command::new(GHORCD);
    let home = home.to_string_lossy();
    c.args([
        "--home",
        &home,
        "--pipe",
        pipe,
        "--min-free-memory-mib",
        "0",
    ]);
    c.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let svc = Svc(c.spawn().expect("spawn ghorcd"), pipe.to_string());
    let end = Instant::now() + Duration::from_secs(30);
    while rpc(pipe, "hello").is_none() {
        assert!(Instant::now() < end, "ghorcd never answered");
        std::thread::sleep(Duration::from_millis(50));
    }
    svc
}

fn doctor_alarm(home: &Path, pipe: &str, alarm: &str, profile: &Path) -> Output {
    let args = [
        "doctor",
        "--alarm",
        "--home",
        &home.to_string_lossy(),
        "--pipe",
        pipe,
    ];
    tool(
        GHORCD,
        &[&args[..], &["--alarm-cmd", alarm]].concat(),
        &[("USERPROFILE", profile)],
    )
}

#[test]
fn a_dead_or_crashing_service_is_told_once_an_hour_and_a_calm_one_is_not() {
    let home = dir("doc-home");
    let pipe = pipe_of("doc");
    let profile = profile("doc-profile", "T0KEN-1:abc", "-100");
    let api = Receiver::start(200, Duration::ZERO);
    let alarm = json!([GHORC, "notify", "telegram", "--api", api.url]).to_string();
    let stamp = home.join("doctor-alarm.txt");

    // Nobody answers: the command is called, then not again within the hour.
    let out = doctor_alarm(&home, &pipe, &alarm, &profile);
    assert_eq!(out.status.code(), Some(0), "{out:?}");
    assert_eq!(api.count(), 1);
    assert!(api.got.lock().unwrap()[0].contains("daemon_down"));
    assert_eq!(
        doctor_alarm(&home, &pipe, &alarm, &profile).status.code(),
        Some(0)
    );
    assert_eq!(api.count(), 1, "called again within the hour");
    // An hour later it is called again.
    std::fs::write(&stamp, "1000").unwrap();
    doctor_alarm(&home, &pipe, &alarm, &profile);
    assert_eq!(api.count(), 2);

    // One start in 24 hours is calm: nothing is called.
    std::fs::remove_file(&stamp).unwrap();
    let svc = start(&home, &pipe);
    doctor_alarm(&home, &pipe, &alarm, &profile);
    assert_eq!(api.count(), 2, "a calm service was told");
    // A second start (a crash loop) is told.
    drop(svc);
    let _svc = start(&home, &pipe);
    doctor_alarm(&home, &pipe, &alarm, &profile);
    assert_eq!(api.count(), 3);
    assert!(api.got.lock().unwrap()[2].contains("daemon_restarts"));
    // The token is in no file of the state directory.
    assert!(!all_text(&home).contains("T0KEN"));
}

#[test]
fn install_twice_leaves_two_tasks_and_uninstall_leaves_the_data() {
    let prefix = format!("ghorc-test-inst-{}", std::process::id());
    let _tasks = Tasks(prefix.clone());
    let home = dir("inst-home");
    let pipe = pipe_of("inst");
    let profile = dir("inst-profile");
    let opts = [
        "--prefix",
        &prefix,
        "--home",
        &home.to_string_lossy(),
        "--pipe",
        &pipe,
    ];
    for _ in 0..2 {
        let out = tool(GHORC, &[&["install"], &opts[..]].concat(), &[]);
        assert_eq!(out.status.code(), Some(0), "{out:?}");
    }
    let listed = schtasks(&["/query", "/fo", "csv", "/nh"]);
    let listed = String::from_utf8_lossy(&listed.stdout).to_string();
    assert_eq!(listed.matches(&prefix).count(), 2, "{listed}");
    let xml = |kind: &str| {
        let out = schtasks(&["/query", "/xml", "/tn", &format!("{prefix}-{kind}")]);
        String::from_utf8_lossy(&out.stdout).to_string()
    };
    let (daemon, check) = (xml("daemon"), xml("check"));
    for want in [
        "<LogonTrigger>",
        "<RestartOnFailure>",
        "IgnoreNew",
        "PT0S",
        "ghorcd.exe",
    ] {
        assert!(daemon.contains(want), "{want}: {daemon}");
    }
    assert!(daemon.contains("<StopIfGoingOnBatteries>false"), "{daemon}");
    // The least privilege is the default of the scheduler and is not printed.
    assert!(!daemon.contains("HighestAvailable"), "{daemon}");
    assert!(
        check.contains("PT5M") && check.contains("doctor --alarm"),
        "{check}"
    );
    assert!(
        check.contains("ghorcd.exe") && !check.contains("ghorc.exe"),
        "{check}"
    );

    // Nothing answers and the profile has no token: one line of reason, exit 1.
    let out = tool(
        GHORC,
        &[&["doctor"], &opts[..]].concat(),
        &[("USERPROFILE", &profile)],
    );
    let said = String::from_utf8_lossy(&out.stderr).to_string();
    assert_eq!(out.status.code(), Some(1), "{out:?}");
    assert!(
        said.lines().count() == 1 && said.contains("does not answer"),
        "{said}"
    );

    std::fs::write(home.join("keep.txt"), "data").unwrap();
    for _ in 0..2 {
        let out = tool(GHORC, &[&["uninstall"], &opts[..]].concat(), &[]);
        assert_eq!(out.status.code(), Some(0), "{out:?}");
    }
    assert!(!task_exists(&format!("{prefix}-daemon")) && !task_exists(&format!("{prefix}-check")));
    assert!(home.join("keep.txt").exists());
}

fn wait_for(secs: u64, what: &str, mut ok: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(secs);
    while !ok() {
        assert!(Instant::now() < end, "never: {what}");
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// The scheduler itself: it starts the service, `schtasks /end` leaves no orphans of an attempt,
/// and its check tells a dead service once. Needs an interactive logon, hence `--ignored`.
#[test]
#[ignore = "runs real tasks of the scheduler; needs an interactive logon"]
fn the_scheduler_starts_the_service_and_its_end_leaves_no_orphans() {
    let prefix = format!("ghorc-test-run-{}", std::process::id());
    let _tasks = Tasks(prefix.clone());
    let home = dir("run-home");
    let pipe = pipe_of("run");
    let rec: PathBuf = home.join("rec.cmd");
    let called = home.join("called.txt");
    std::fs::write(&rec, format!("@more >> \"{}\"\r\n", called.display())).unwrap();
    let alarm: Value = json!(["cmd.exe", "/c", rec.to_string_lossy()]);
    let opts = [
        "--prefix",
        &prefix,
        "--home",
        &home.to_string_lossy(),
        "--pipe",
        &pipe,
        "--min-free-memory-mib",
        "0",
        "--alarm-cmd",
        &alarm.to_string(),
    ];
    let out = tool(GHORC, &[&["install"], &opts[..]].concat(), &[]);
    assert_eq!(out.status.code(), Some(0), "{out:?}");

    assert!(
        schtasks(&["/run", "/tn", &format!("{prefix}-daemon")])
            .status
            .success()
    );
    wait_for(60, "the service answers", || rpc(&pipe, "hello").is_some());
    let pids = home.join("pids");
    let stub = ["procs", "--n", "3", "--linger-ms", "600000"].map(String::from);
    let mut cmd = vec![STUB.to_string()];
    cmd.extend(stub);
    let args = json!({"project": "p", "run_id": "tree", "cmd": cmd, "cwd": home.to_string_lossy(),
        "timeout_s": 900, "env": {"set": {"STUB_PIDS": pids.to_string_lossy()}},
        "limits": {"memory_mib": 256, "cpu_max_percent": 50, "processes_warn": 16,
                   "processes_max": 32, "log_max_bytes": 1048576}});
    let req = json!({"proto": 1, "id": "s", "cmd": "submit", "args": args});
    let sent = transport::call(&pipe, req.to_string().as_bytes()).unwrap();
    assert!(String::from_utf8_lossy(&sent).contains("\"ok\":true"));
    assert!(wait_lines(&pids, Duration::from_secs(20), |l| count(
        l, "copy"
    ) >= 1));
    assert!(records(&pids).iter().all(alive), "the tree is not alive");

    // The end of the task kills the service; the tree goes with it.
    assert!(
        schtasks(&["/end", "/tn", &format!("{prefix}-daemon")])
            .status
            .success()
    );
    wait_for(20, "the tree is gone", || !records(&pids).iter().any(alive));
    assert!(rpc(&pipe, "hello").is_none(), "the service is still there");

    // The service is dead: the check calls the command, once, and starts the service again.
    assert!(
        schtasks(&["/run", "/tn", &format!("{prefix}-check")])
            .status
            .success()
    );
    wait_for(30, "the alarm command is called", || called.exists());
    assert!(
        schtasks(&["/run", "/tn", &format!("{prefix}-check")])
            .status
            .success()
    );
    std::thread::sleep(Duration::from_secs(5));
    let text = std::fs::read_to_string(&called).unwrap();
    assert_eq!(text.matches("daemon_down").count(), 1, "{text}");
    wait_for(60, "the check starts the service", || {
        rpc(&pipe, "hello").is_some()
    });
}
