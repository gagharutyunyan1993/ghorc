//! D6: `ghorc install` / `uninstall` / `doctor` and the check `ghorcd.exe doctor --alarm`. The tasks
//! of the scheduler have test names (`ghorc-test-...`) and are removed by their guard; the alarm
//! command is a local stand-in for the Bot API or a script that writes a file, never Telegram.

mod common;

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::time::{Duration, Instant};

use common::*;
use ghorc::daemon::check::{now_ms, rfc3339};
use serde_json::{Value, json};

const GHORC: &str = env!("CARGO_BIN_EXE_ghorc");
const GHORCD: &str = env!("CARGO_BIN_EXE_ghorcd");
const HOUR_MS: u64 = 3_600_000;

/// The alarm command of every test that is not about it: it does nothing.
fn noop() -> String {
    json!(["cmd.exe", "/c", "exit", "0"]).to_string()
}

/// Removes the test tasks of a test, also when it fails.
struct Tasks(String);

impl Drop for Tasks {
    fn drop(&mut self) {
        for kind in ["daemon", "check", "window"] {
            let _ = schtasks(&["/end", "/tn", &format!("{}-{kind}", self.0)]);
            let _ = schtasks(&["/delete", "/tn", &format!("{}-{kind}", self.0), "/f"]);
        }
    }
}

/// The service on `home`, ended by its guard.
struct Svc(Child, String);

impl Drop for Svc {
    fn drop(&mut self) {
        let _ = call(&self.1, "drain", json!({}));
        // A drained service stays 5 s at least.
        let end = Instant::now() + Duration::from_secs(15);
        while self.0.try_wait().ok().flatten().is_none() && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// Ends the service with no `drain`: the next start follows a crash.
fn crash(mut svc: Svc) {
    svc.0.kill().expect("kill the service");
    svc.0.wait().expect("the service is gone");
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
        "--max-processes",
        "0",
        "--max-spawn-ms",
        "0",
    ]);
    c.args(["--alarm-cmd", &noop()]);
    c.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let svc = Svc(c.spawn().expect("spawn ghorcd"), pipe.to_string());
    wait_for(30, "ghorcd answers", || {
        call(pipe, "hello", json!({})).is_ok()
    });
    svc
}

fn doctor_alarm(home: &Path, pipe: &str, alarm: &str, profile: &Path) -> Output {
    let args = ["doctor", "--alarm", "--home", &home.to_string_lossy()];
    let args = [&args[..], &["--pipe", pipe, "--alarm-cmd", alarm]].concat();
    tool(GHORCD, &args, &[("USERPROFILE", profile)])
}

/// A state directory, a pipe nobody listens on, and an alarm command that posts to a local
/// stand-in of the Bot API.
struct Rig {
    home: PathBuf,
    pipe: String,
    profile: PathBuf,
    api: Receiver,
    alarm: String,
}

impl Rig {
    fn new(name: &str) -> Rig {
        let api = Receiver::start(200, Duration::ZERO);
        let profile = profile(&format!("{name}-profile"), "T0KEN-1:abc", "-100");
        let secrets = profile.join(".ghorc");
        let alarm = json!([
            GHORC, "notify", "telegram", "--api", api.url, "--home", secrets
        ])
        .to_string();
        // Protected while empty, as `install` leaves it: the check writes into it first.
        let home = dir(&format!("{name}-home"));
        ghorc::daemon::acl::make_named_home(&home).expect("home");
        Rig {
            home,
            pipe: pipe_of(name),
            profile,
            api,
            alarm,
        }
    }

    fn check(&self) -> Output {
        doctor_alarm(&self.home, &self.pipe, &self.alarm, &self.profile)
    }

    fn stamp(&self) -> PathBuf {
        self.home.join("alarm-stamp.txt")
    }

    /// The stamp as the check wrote it, with its moment set two hours back.
    fn age_stamp(&self) {
        let text = std::fs::read_to_string(self.stamp()).unwrap();
        let told = text.split_once(' ').map_or("", |(_, told)| told);
        std::fs::write(self.stamp(), format!("{} {told}", now_ms() - 2 * HOUR_MS)).unwrap();
    }
}

#[test]
fn a_dead_or_crashing_service_is_told_once_an_hour_and_a_calm_one_is_not() {
    let rig = Rig::new("doc");
    let (home, api) = (&rig.home, &rig.api);

    // Nobody answers: the command is called, then not again within the hour.
    let out = rig.check();
    assert_eq!(out.status.code(), Some(0), "{out:?}");
    assert_eq!(api.count(), 1);
    assert!(api.got.lock().unwrap()[0].contains("daemon_down"));
    assert_eq!(rig.check().status.code(), Some(0));
    assert_eq!(api.count(), 1, "called again within the hour");
    // An hour later it is called again.
    std::fs::write(rig.stamp(), "1000").unwrap();
    rig.check();
    assert_eq!(api.count(), 2);

    // A start with no crash before it is calm: nothing is called.
    std::fs::remove_file(rig.stamp()).unwrap();
    let svc = start(home, &rig.pipe);
    rig.check();
    assert_eq!(api.count(), 2, "a calm service was told");
    // Nor is a planned restart: a `drain`, then a start.
    drop(svc);
    let svc = start(home, &rig.pipe);
    rig.check();
    assert_eq!(api.count(), 2, "a planned restart was told");
    // A start after a kill (a crash) is told.
    crash(svc);
    let _svc = start(home, &rig.pipe);
    rig.check();
    assert_eq!(api.count(), 3);
    let told = api.got.lock().unwrap()[2].clone();
    assert!(told.contains("daemon_restarts"), "{told}");
    // The alarm says what the log of the service says last, and the token is in no file.
    assert!(told.contains("last+line+of+service.log"), "{told}");
    assert!(!all_text(home).contains("T0KEN"));
}

#[test]
fn a_crash_loop_is_told_once_per_growth_of_the_crashes() {
    let rig = Rig::new("loop");
    // The stamp of 2.0.2 counted starts: its "4" silences nothing, and the file goes.
    let old = rig.home.join("doctor-alarm.txt");
    std::fs::write(&old, format!("{} 4", now_ms() - 2 * HOUR_MS)).unwrap();
    crash(start(&rig.home, &rig.pipe));
    let _svc = start(&rig.home, &rig.pipe);
    rig.check();
    assert_eq!(rig.api.count(), 1);
    assert!(!old.exists());
    // Two hours on, the same crash: nothing new to tell.
    rig.age_stamp();
    rig.check();
    assert_eq!(rig.api.count(), 1, "the same crash was told again");
    // A second crash is told, once.
    crash(_svc);
    let _svc = start(&rig.home, &rig.pipe);
    rig.age_stamp();
    rig.check();
    assert_eq!(rig.api.count(), 2);
    rig.age_stamp();
    rig.check();
    assert_eq!(rig.api.count(), 2);
}

#[test]
fn a_stamp_from_the_future_does_not_silence_the_alarm() {
    let rig = Rig::new("future");
    for (n, stamp) in [
        u64::MAX.to_string(),
        (now_ms() + 365 * 24 * HOUR_MS).to_string(),
    ]
    .iter()
    .enumerate()
    {
        std::fs::write(rig.stamp(), stamp).unwrap();
        rig.check();
        assert_eq!(rig.api.count(), n + 1, "told by a stamp of {stamp}");
        let written = std::fs::read_to_string(rig.stamp()).unwrap();
        let at: u64 = written.split_whitespace().next().unwrap().parse().unwrap();
        assert!(at <= now_ms(), "{written}");
    }
}

#[test]
fn a_starting_service_and_a_drained_one_are_not_told_dead() {
    let rig = Rig::new("calm");
    let log = rig.home.join("service.log");
    // The start line of a minute ago, or less: the pipe is not there yet.
    let line = |ago_ms: u64| format!("{} start pid=1 Boot\n", rfc3339(now_ms() - ago_ms));
    std::fs::write(&log, line(5_000)).unwrap();
    assert_eq!(rig.check().status.code(), Some(0));
    assert_eq!(rig.api.count(), 0, "told while it starts");
    // Two minutes of silence after the start line: the service is dead.
    std::fs::write(&log, line(120_000)).unwrap();
    rig.check();
    assert_eq!(rig.api.count(), 1);

    // A `drain` is a decision: no alarm, whatever the hour, but `ghorc doctor` still says so.
    std::fs::remove_file(rig.stamp()).unwrap();
    drop(start(&rig.home, &rig.pipe));
    let log = std::fs::read_to_string(&log).unwrap();
    assert!(
        log.lines().last().unwrap().ends_with(" stop Drained"),
        "{log}"
    );
    rig.check();
    assert_eq!(rig.api.count(), 1, "told after a drain");
    let home = rig.home.to_string_lossy();
    let out = tool(
        GHORC,
        &["doctor", "--home", &home, "--pipe", &rig.pipe],
        &[],
    );
    assert_eq!(out.status.code(), Some(1), "{out:?}");
    assert!(String::from_utf8_lossy(&out.stderr).contains("does not answer"));
}

#[test]
fn the_start_is_found_after_its_warnings_and_in_the_cut_off_log() {
    let rig = Rig::new("warned");
    let log = rig.home.join("service.log");
    let at = |ago_ms: u64| rfc3339(now_ms() - ago_ms);
    let start = format!(
        "{} start pid=1 Boot\n{} warning: low memory\n",
        at(5_000),
        at(4_000)
    );
    // The warnings come after the start line: the service is still starting.
    std::fs::write(&log, &start).unwrap();
    assert_eq!(rig.check().status.code(), Some(0));
    assert_eq!(rig.api.count(), 0, "told while it starts, after a warning");
    // The log was cut right after the start: the start and its warning are in `service.log.1`.
    std::fs::write(rig.home.join("service.log.1"), &start).unwrap();
    std::fs::write(&log, format!("{} run r1 queued\n", at(3_000))).unwrap();
    assert_eq!(rig.check().status.code(), Some(0));
    assert_eq!(rig.api.count(), 0, "told while it starts, after a cut");
    let home = rig.home.to_string_lossy();
    let args = ["doctor", "--home", &home, "--pipe", &rig.pipe];
    let out = tool(GHORC, &args, &[("USERPROFILE", &rig.profile)]);
    let said = String::from_utf8_lossy(&out.stdout).to_string();
    assert!(said.contains("FAIL service warning: low memory"), "{said}");
}

#[test]
fn a_state_directory_that_cannot_be_made_is_told_and_nothing_goes_to_temp() {
    let rig = Rig::new("nodir");
    // Its parent is a file. Plan 2.2: no fallback to `%TEMP%`, which is written without
    // elevation; the check ends with 1 and says why (the service task `ghorc-check` is seen dead).
    let file = rig.home.join("afile");
    std::fs::write(&file, "x").unwrap();
    let out = doctor_alarm(&file.join("state"), &rig.pipe, &rig.alarm, &rig.profile);
    assert_eq!(out.status.code(), Some(1), "{out:?}");
    assert!(
        String::from_utf8_lossy(&out.stderr).contains("alarm directory"),
        "{out:?}"
    );
    assert_eq!(rig.api.count(), 0);
    assert!(!file.join("state").exists());
}

#[test]
fn a_command_that_does_not_start_leaves_no_input_behind() {
    let rig = Rig::new("nocmd");
    let missing = json!([rig.home.join("no-such-program.exe")]).to_string();
    let out = doctor_alarm(&rig.home, &rig.pipe, &missing, &rig.profile);
    assert_eq!(out.status.code(), Some(1), "{out:?}");
    assert!(!rig.home.join("alarm").join("doctor.in").exists());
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
        "--alarm-cmd",
        &noop(),
    ];
    for _ in 0..2 {
        let out = tool(
            GHORC,
            &[&["install", "--test-exe-anywhere"], &opts[..]].concat(),
            &[],
        );
        assert_eq!(out.status.code(), Some(0), "{out:?}");
    }
    let listed = schtasks(&["/query", "/fo", "csv", "/nh"]);
    let listed = String::from_utf8_lossy(&listed.stdout).to_string();
    // The window task is registered when the window was built beside the service.
    let window = std::path::Path::new(GHORC)
        .with_file_name("ghorc-app.exe")
        .is_file();
    let tasks = 2 + usize::from(window);
    assert_eq!(listed.matches(&prefix).count(), tasks, "{listed}");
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
    // Plan 2.2: both tasks run with the highest rights, as the scheduler stored them.
    assert!(
        daemon.contains("<RunLevel>HighestAvailable</RunLevel>"),
        "{daemon}"
    );
    assert!(
        check.contains("<RunLevel>HighestAvailable</RunLevel>"),
        "{check}"
    );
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
    // The second time there is nothing to remove, and it says so.
    for said in ["removed", "nothing to remove"] {
        let out = tool(GHORC, &[&["uninstall"], &opts[..]].concat(), &[]);
        assert_eq!(out.status.code(), Some(0), "{out:?}");
        assert!(
            String::from_utf8_lossy(&out.stdout).starts_with(said),
            "{out:?}"
        );
    }
    for kind in ["daemon", "check", "window"] {
        assert!(!task_exists(&format!("{prefix}-{kind}")), "{kind}");
    }
    assert!(home.join("keep.txt").exists());
}

#[test]
fn a_test_prefix_cannot_be_installed_without_its_own_home_pipe_and_alarm_command() {
    let prefix = format!("ghorc-test-bare-{}", std::process::id());
    let _tasks = Tasks(prefix.clone());
    let (home, pipe, alarm) = (dir("bare-home"), pipe_of("bare"), noop());
    let home = home.to_string_lossy();
    let all = [
        ("--home", &*home),
        ("--pipe", &*pipe),
        ("--alarm-cmd", &*alarm),
    ];
    for skip in 0..all.len() {
        let mut args = vec!["install", "--test-exe-anywhere", "--prefix", &prefix];
        for (n, (flag, value)) in all.iter().enumerate() {
            if n != skip {
                args.extend([*flag, *value]);
            }
        }
        let out = tool(GHORC, &args, &[]);
        let said = String::from_utf8_lossy(&out.stderr).to_string();
        assert_eq!(
            out.status.code(),
            Some(1),
            "without {}: {out:?}",
            all[skip].0
        );
        assert!(
            said.lines().count() == 1 && said.contains(all[skip].0),
            "{said}"
        );
        assert!(
            !task_exists(&format!("{prefix}-daemon")) && !task_exists(&format!("{prefix}-check"))
        );
    }
}

#[test]
fn install_from_a_plugin_cache_is_refused_under_any_root() {
    let prefix = format!("ghorc-test-cache-{}", std::process::id());
    let _tasks = Tasks(prefix.clone());
    let (home, pipe, alarm) = (dir("cache-home"), pipe_of("cache"), noop());
    let home = home.to_string_lossy();
    let opts = ["--prefix", &prefix, "--home", &*home, "--pipe", &pipe];
    // The default root and a moved `CLAUDE_CONFIG_DIR`.
    for root in [r".claude\plugins\cache", r"moved-config\Plugins\Cache"] {
        let bin = dir("cache-root")
            .join(root)
            .join(r"ghorc-v2\ghorc\2.0.0-rc.1\bin");
        std::fs::create_dir_all(&bin).unwrap();
        for exe in [GHORC, GHORCD] {
            let name = Path::new(exe).file_name().unwrap();
            std::fs::copy(exe, bin.join(name)).unwrap();
        }
        let exe = bin.join("ghorc.exe");
        let args = [
            &["install", "--test-exe-anywhere"],
            &opts[..],
            &["--alarm-cmd", &alarm],
        ]
        .concat();
        let out = tool(&exe.to_string_lossy(), &args, &[]);
        let said = String::from_utf8_lossy(&out.stderr).to_string();
        assert_eq!(out.status.code(), Some(1), "{out:?}");
        assert!(
            said.contains("plugin cache") && said.contains("ghorc installer"),
            "{said}"
        );
        assert!(
            !task_exists(&format!("{prefix}-daemon")) && !task_exists(&format!("{prefix}-check"))
        );
    }
}

#[test]
fn uninstall_does_not_end_a_service_with_attempts_unless_forced() {
    let prefix = format!("ghorc-test-busy-{}", std::process::id());
    let _tasks = Tasks(prefix.clone());
    let (home, pipe, alarm) = (dir("busy-home"), pipe_of("busy"), noop());
    let opts = ["--prefix", &prefix, "--home", &home.to_string_lossy()];
    let opts = [&opts[..], &["--pipe", &pipe, "--alarm-cmd", &alarm]].concat();
    let out = tool(
        GHORC,
        &[&["install", "--test-exe-anywhere"], &opts[..]].concat(),
        &[],
    );
    assert_eq!(out.status.code(), Some(0), "{out:?}");
    let svc = start(&home, &pipe);
    let uninstall = |extra: &[&str]| tool(GHORC, &[&["uninstall"], &opts[..], extra].concat(), &[]);

    // Idle service: it is drained and its tasks go without a word. A new one, then an attempt.
    assert_eq!(uninstall(&[]).status.code(), Some(0));
    drop(svc);
    let _svc = start(&home, &pipe);
    let out = tool(
        GHORC,
        &[&["install", "--test-exe-anywhere"], &opts[..]].concat(),
        &[],
    );
    assert_eq!(out.status.code(), Some(0), "{out:?}");
    let stub = ["procs", "--n", "1", "--linger-ms", "60000"].map(String::from);
    let cmd = [vec![STUB.to_string()], stub.to_vec()].concat();
    let args = json!({"project": "p", "run_id": "tree", "cmd": cmd, "cwd": home.to_string_lossy(),
        "timeout_s": 900, "env": {"set": {"STUB_PIDS": home.join("pids").to_string_lossy()}},
        "limits": {"memory_mib": 256, "cpu_max_percent": 50, "processes_warn": 16,
                   "processes_max": 32, "log_max_bytes": 1048576}});
    assert_eq!(rpc(&pipe, "submit", args)["ok"], true);
    wait_for(20, "the attempt is in flight", || {
        let runs = &rpc(&pipe, "status", json!({}))["result"]["runs"];
        runs["starting"].as_u64().unwrap() + runs["running"].as_u64().unwrap() == 1
    });

    let out = uninstall(&[]);
    let said = String::from_utf8_lossy(&out.stderr).to_string();
    assert_eq!(out.status.code(), Some(1), "{out:?}");
    assert!(
        said.lines().count() == 1 && said.contains("1 attempt"),
        "{said}"
    );
    assert!(task_exists(&format!("{prefix}-daemon")) && task_exists(&format!("{prefix}-check")));
    assert_eq!(uninstall(&["--force"]).status.code(), Some(0));
    assert!(!task_exists(&format!("{prefix}-daemon")));
    rpc(&pipe, "cancel", json!({"project": "p", "run_id": "tree"}));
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
        "--max-processes",
        "0",
        "--max-spawn-ms",
        "0",
        "--alarm-cmd",
        &alarm.to_string(),
    ];
    let out = tool(
        GHORC,
        &[&["install", "--test-exe-anywhere"], &opts[..]].concat(),
        &[],
    );
    assert_eq!(out.status.code(), Some(0), "{out:?}");

    assert!(
        schtasks(&["/run", "/tn", &format!("{prefix}-daemon")])
            .status
            .success()
    );
    wait_for(60, "the service answers", || {
        call(&pipe, "hello", json!({})).is_ok()
    });
    let pids = home.join("pids");
    let stub = ["procs", "--n", "3", "--linger-ms", "600000"].map(String::from);
    let mut cmd = vec![STUB.to_string()];
    cmd.extend(stub);
    let args = json!({"project": "p", "run_id": "tree", "cmd": cmd, "cwd": home.to_string_lossy(),
        "timeout_s": 900, "env": {"set": {"STUB_PIDS": pids.to_string_lossy()}},
        "limits": {"memory_mib": 256, "cpu_max_percent": 50, "processes_warn": 16,
                   "processes_max": 32, "log_max_bytes": 1048576}});
    assert_eq!(rpc(&pipe, "submit", args)["ok"], true);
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
    assert!(
        call(&pipe, "hello", json!({})).is_err(),
        "the service is still there"
    );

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
        call(&pipe, "hello", json!({})).is_ok()
    });

    // `uninstall` ends the service with its task.
    let out = tool(GHORC, &[&["uninstall"], &opts[..]].concat(), &[]);
    assert_eq!(out.status.code(), Some(0), "{out:?}");
    let gone = (0..200).any(|_| {
        std::thread::sleep(Duration::from_millis(100));
        call(&pipe, "hello", json!({})).is_err()
    });
    if !gone {
        let _ = call(&pipe, "drain", json!({}));
    }
    assert!(gone, "the service outlived its uninstall");
}

#[test]
fn a_service_without_an_alarm_command_is_told_by_install_and_doctor() {
    use ghorc::autostart::no_alarm_warning;
    use ghorc::daemon::server::ServerOptions;
    let args =
        |a: &[&str]| ServerOptions::parse(&a.iter().map(|s| s.to_string()).collect::<Vec<_>>());
    // `install` itself is not run: without `--alarm-cmd` only the real tasks take it.
    let bare = args(&["--home", "x"]).unwrap();
    assert!(
        no_alarm_warning(&bare)
            .unwrap()
            .contains("NO ALARM COMMAND")
    );
    let set = args(&["--home", "x", "--alarm-cmd", &noop()]).unwrap();
    assert_eq!(no_alarm_warning(&set), None);

    let (home, pipe) = (dir("silent-home"), pipe_of("silent"));
    let mut c = Command::new(GHORCD);
    c.args(["--home", &home.to_string_lossy(), "--pipe", &pipe]);
    c.args(["--min-free-memory-mib", "0"]);
    c.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let _svc = Svc(c.spawn().expect("spawn ghorcd"), pipe.clone());
    wait_for(30, "ghorcd answers", || {
        call(&pipe, "hello", json!({})).is_ok()
    });

    let args = ["doctor", "--home", &home.to_string_lossy(), "--pipe", &pipe];
    let out = tool(GHORC, &args, &[("USERPROFILE", &dir("silent-profile"))]);
    let said = String::from_utf8_lossy(&out.stdout).to_string();
    assert_eq!(out.status.code(), Some(1), "{out:?}");
    assert!(
        said.contains("FAIL service warning: no alarm command"),
        "{said}"
    );
}

#[test]
fn uninstall_without_a_named_pipe_asks_the_service_where_its_task_says() {
    let prefix = format!("ghorc-test-own-{}", std::process::id());
    let _tasks = Tasks(prefix.clone());
    // A space and a quoted alarm command: the arguments of the task must still be read apart.
    let (home, pipe, alarm) = (dir("own home"), pipe_of("own"), noop());
    let opts = ["--prefix", &prefix, "--home", &home.to_string_lossy()];
    let opts = [&opts[..], &["--alarm-cmd", &alarm, "--pipe", &pipe]].concat();
    let install = || {
        let out = tool(
            GHORC,
            &[&["install", "--test-exe-anywhere"], &opts[..]].concat(),
            &[],
        );
        assert_eq!(out.status.code(), Some(0), "{out:?}");
    };
    // No `--pipe`, no `GHORC_PIPE`; the default pipe is of an account that is not there, so that a
    // broken reading never reaches the service of the owner.
    let uninstall = || {
        Command::new(GHORC)
            .args(["uninstall", "--prefix", &prefix])
            .env_remove("GHORC_PIPE")
            .env(
                "USERNAME",
                format!("ghorc-test-nobody-{}", std::process::id()),
            )
            .stdin(Stdio::null())
            .output()
            .expect("run")
    };
    let refused = |want: &str| {
        let out = uninstall();
        let said = String::from_utf8_lossy(&out.stderr).to_string();
        assert_eq!(out.status.code(), Some(1), "{out:?}");
        assert!(said.lines().count() == 1 && said.contains(want), "{said}");
        assert!(
            task_exists(&format!("{prefix}-daemon")) && task_exists(&format!("{prefix}-check"))
        );
    };
    install();
    let svc = start(&home, &pipe);
    let stub = ["procs", "--n", "1", "--linger-ms", "60000"].map(String::from);
    let cmd = [vec![STUB.to_string()], stub.to_vec()].concat();
    let args = json!({"project": "p", "run_id": "tree", "cmd": cmd, "cwd": home.to_string_lossy(),
        "timeout_s": 900, "env": {"set": {"STUB_PIDS": home.join("pids").to_string_lossy()}},
        "limits": {"memory_mib": 256, "cpu_max_percent": 50, "processes_warn": 16,
                   "processes_max": 32, "log_max_bytes": 1048576}});
    assert_eq!(rpc(&pipe, "submit", args)["ok"], true);
    let in_flight = || {
        let runs = &rpc(&pipe, "status", json!({}))["result"]["runs"];
        runs["starting"].as_u64().unwrap() + runs["running"].as_u64().unwrap()
    };
    wait_for(20, "the attempt is in flight", || in_flight() == 1);

    // Refused without a `drain`: the service and its attempt go on as before.
    refused("1 attempt");
    assert_eq!(in_flight(), 1);
    assert_eq!(rpc(&pipe, "hello", json!({}))["result"]["state"], "running");

    // Idle, it is drained on that pipe and the tasks go.
    rpc(&pipe, "cancel", json!({"project": "p", "run_id": "tree"}));
    wait_for(20, "the attempt has ended", || in_flight() == 0);
    let out = uninstall();
    assert_eq!(out.status.code(), Some(0), "{out:?}");
    assert!(!task_exists(&format!("{prefix}-daemon")));
    assert_eq!(
        rpc(&pipe, "hello", json!({}))["result"]["state"],
        "draining"
    );
    drop(svc);

    // Something on the pipe of the task that answers nothing: refused, not ended.
    install();
    mute(&pipe);
    refused("no answer on");
}

#[test]
fn uninstall_reads_a_pipe_with_a_space_and_a_last_backslash() {
    let prefix = format!("ghorc-test-odd-{}", std::process::id());
    let _tasks = Tasks(prefix.clone());
    let pipe = format!(r"{} b\", pipe_of("odd"));
    let home = dir("odd-home");
    let opts = ["--prefix", &prefix, "--home", &home.to_string_lossy()];
    let alarm = noop();
    let opts = [&opts[..], &["--alarm-cmd", &alarm, "--pipe", &pipe]].concat();
    let out = tool(
        GHORC,
        &[&["install", "--test-exe-anywhere"], &opts[..]].concat(),
        &[],
    );
    assert_eq!(out.status.code(), Some(0), "{out:?}");
    // Only a name read right finds what listens there: else the tasks would go.
    mute(&pipe);
    let out = Command::new(GHORC)
        .args(["uninstall", "--prefix", &prefix])
        .env_remove("GHORC_PIPE")
        .env(
            "USERNAME",
            format!("ghorc-test-nobody-{}", std::process::id()),
        )
        .stdin(Stdio::null())
        .output()
        .expect("run");
    let said = String::from_utf8_lossy(&out.stderr).to_string();
    assert_eq!(out.status.code(), Some(1), "{out:?}");
    assert!(said.contains(&format!("no answer on {pipe} (")), "{said}");
}
