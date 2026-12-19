//! `ghorc update`: the service is a stand-in on a pipe of its own, the installer, the installed
//! program and the scheduler are a closure. Nothing of the account is touched.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ghorc::VERSION;
use ghorc::pipe::Stop;
use ghorc::transport::{Conns, Incoming, bind, serve_until};
use ghorc::update::{
    BUSY, Exec, INSTALLING, Plan, Step, WAITING, check, installer, interrupted, newer, newest, run,
    step_aside, window,
};
use serde_json::{Value, json};

#[derive(Default)]
struct State {
    version: String,
    draining: bool,
    /// How many more `list` calls show the attempt.
    busy: u32,
    /// The answer of `drain` is lost; `true` in `.1`: it was applied all the same.
    drain_lost: Option<bool>,
    asked: Vec<String>,
}

struct Stand {
    pipe: String,
    state: Arc<Mutex<State>>,
    server: Option<(Arc<Stop>, std::thread::JoinHandle<()>)>,
}

impl Stand {
    fn new(name: &str, version: &str) -> Stand {
        let pipe = format!(r"\\.\pipe\ghorc-update-test-{}-{name}", std::process::id());
        let mut stand = Stand {
            pipe,
            state: Arc::default(),
            server: None,
        };
        stand.up(version);
        stand
    }

    fn up(&mut self, version: &str) {
        self.down();
        {
            let mut state = self.state.lock().unwrap();
            state.version = version.to_string();
            state.draining = false;
        }
        // The instance of the service just stopped may still be closing.
        let listener = (0..100)
            .find_map(|_| {
                let bound = bind(&self.pipe).ok();
                if bound.is_none() {
                    std::thread::sleep(Duration::from_millis(10));
                }
                bound
            })
            .expect("bind");
        let stop = Arc::new(Stop::new().expect("stop"));
        let (shared, stopped) = (self.state.clone(), stop.clone());
        let thread = std::thread::spawn(move || {
            let handler = Arc::new(move |incoming: Incoming| {
                let Incoming::Frame(frame, _) = incoming else {
                    return None;
                };
                let request: Value = serde_json::from_slice(frame).expect("request");
                let mut s = shared.lock().unwrap();
                let cmd = request["cmd"].as_str().unwrap().to_string();
                s.asked.push(cmd.clone());
                let result = match cmd.as_str() {
                    "hello" => json!({"daemon_version": s.version,
                        "state": if s.draining { "draining" } else { "running" }}),
                    "drain" => {
                        s.draining = s.drain_lost.unwrap_or(true);
                        if s.drain_lost.is_some() {
                            return Some(b"lost".to_vec());
                        }
                        json!({})
                    }
                    "list" if s.busy > 0 => {
                        s.busy -= 1;
                        json!({"runs": [{"project": "demo", "task": "build"}]})
                    }
                    "list" => json!({"runs": []}),
                    other => panic!("update asked {other}"),
                };
                let answer = json!({"proto": 1, "id": request["id"], "ok": true, "result": result});
                Some(serde_json::to_vec(&answer).unwrap())
            });
            let conns = Arc::new(Conns::default());
            serve_until(listener, handler, &stopped, 8, &conns, &|_| {}).expect("serve");
        });
        self.server = Some((stop, thread));
    }

    fn down(&mut self) {
        if let Some((stop, thread)) = self.server.take() {
            stop.set();
            thread.join().expect("server");
        }
    }
}

impl Drop for Stand {
    fn drop(&mut self) {
        self.down();
    }
}

/// A file that stands for the installer; it is never started.
fn setup(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("ghorc-update-{}-{name}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("ghorc-setup.exe");
    std::fs::write(&file, "not an installer").unwrap();
    file
}

/// SHA-256 of the file that stands for the installer.
fn sum() -> String {
    ghorc::run::sha256(&b"not an installer"[..]).unwrap()
}

fn plan(stand: &Stand, name: &str) -> Plan {
    let setup = setup(name);
    let home = setup.with_file_name("home");
    Plan {
        version: VERSION.into(),
        yes: Some(sum()),
        lock: format!(r"Local\ghorc-update-test-{}-{name}", std::process::id()),
        pipe: stand.pipe.clone(),
        setup,
        home,
        home_named: true,
        dir: PathBuf::from("Z:/nowhere"),
        options: Ok(vec!["--alarm-cmd".into(), "[]".into()]),
        force: false,
        relaunch: false,
        every: Duration::from_millis(10),
        wait: Duration::from_millis(500),
    }
}

/// Runs the update; returns the exit code, the lines and the steps. The installer ends with `code`
/// and, as the real one, leaves no service; a start brings one of version `starts` up.
fn update(p: &Plan, stand: &mut Stand, code: i32, starts: &str) -> (i32, String, Vec<String>) {
    let (mut lines, mut steps) = (Vec::new(), Vec::new());
    let exec: &mut Exec = &mut |step| {
        steps.push(match step {
            Step::Installer(run, update) => {
                assert_eq!(run, p.home.join("update").join("ghorc-setup.exe"));
                format!("Installer({update})")
            }
            _ => format!("{step:?}"),
        });
        if !matches!(step, Step::Window) {
            assert_eq!(interrupted(0), 1, "Ctrl+C is not ignored");
        }
        match step {
            Step::Installer(..) => {
                assert_eq!(stand.state.lock().unwrap().busy, 0, "attempts in flight");
                stand.down();
                return Ok(code);
            }
            Step::Start(_) => stand.up(starts),
            Step::Window => {}
        }
        Ok(0)
    };
    let exit = run(p, exec, &mut |line| lines.push(line));
    (exit, lines.join("\n"), steps)
}

fn hello(stand: &Stand) -> Value {
    let request = json!({"proto": 1, "id": "t", "cmd": "hello", "args": {}}).to_string();
    let frame = ghorc::transport::call(&stand.pipe, request.as_bytes()).expect("hello");
    serde_json::from_slice::<Value>(&frame).unwrap()["result"].clone()
}

const STARTED: &str = r#"Start(["--alarm-cmd", "[]"])"#;

#[test]
fn an_attempt_in_flight_is_waited_for_and_named() {
    let mut stand = Stand::new("busy", "1.0.0");
    stand.state.lock().unwrap().busy = 3;
    let p = plan(&stand, "busy");
    let (code, out, steps) = update(&p, &mut stand, 0, VERSION);
    assert_eq!(code, 0, "{out}");
    assert_eq!(
        out.matches(&format!("{WAITING}demo/build")).count(),
        3,
        "{out}"
    );
    assert!(out.find(WAITING) < out.find(INSTALLING), "{out}");
    assert!(out.ends_with(&format!("updated: 1.0.0 -> {VERSION}, the service answers")));
    assert_eq!(steps, ["Installer(false)", STARTED]);
    // The attempt is only looked at: nothing but these is asked (the stand-in refuses the rest).
    let asked = stand.state.lock().unwrap().asked.clone();
    assert_eq!(asked[..3], ["hello", "drain", "list"]);
}

#[test]
fn after_a_failed_installer_the_old_service_answers() {
    for (failed, words) in [
        (3, "code 3: the service was not stopped"),
        (4, "code 4: ghorcd.exe stayed busy"),
        (1, "the installer failed with code 1"),
    ] {
        let name = format!("failed{failed}");
        let mut stand = Stand::new(&name, "1.0.0");
        let mut p = plan(&stand, &name);
        p.relaunch = true;
        let (code, out, steps) = update(&p, &mut stand, failed, "1.0.0");
        assert_eq!(code, 1, "{out}");
        assert!(out.contains(words), "{out}");
        assert!(out.contains("the service 1.0.0 answers"), "{out}");
        assert_eq!(steps, ["Installer(false)", STARTED, "Window"]);
        assert_eq!(hello(&stand)["daemon_version"], "1.0.0");
        assert_eq!(hello(&stand)["state"], "running");
    }
}

#[test]
fn a_service_left_drained_is_started_again() {
    // The installer could not be started at all: the drained service is still there.
    let mut stand = Stand::new("drained", "1.0.0");
    let p = plan(&stand, "drained");
    let mut lines = Vec::new();
    let exec: &mut Exec = &mut |step| match step {
        Step::Installer(..) => Err("cannot be started".into()),
        _ => {
            stand.up("1.0.0");
            Ok(0)
        }
    };
    assert_eq!(run(&p, exec, &mut |line| lines.push(line)), 1);
    assert!(
        lines.contains(&"cannot be started".to_string()),
        "{lines:?}"
    );
    assert_eq!(hello(&stand)["state"], "running");
}

#[test]
fn a_second_update_leaves_at_once_and_touches_nothing() {
    let mut stand = Stand::new("twice", "1.0.0");
    let p = plan(&stand, "twice");
    let other = Plan {
        lock: p.lock.clone(),
        ..plan(&stand, "twice")
    };
    let mut inner = Vec::new();
    let exec: &mut Exec = &mut |step| {
        if let Step::Installer(..) = step {
            let asked = stand.state.lock().unwrap().asked.len();
            let none: &mut Exec = &mut |step| panic!("{step:?}");
            let code = run(&other, none, &mut |line| inner.push(line));
            assert_eq!(code, ghorc::proto::exit::LATER);
            assert_eq!(stand.state.lock().unwrap().asked.len(), asked);
            stand.down();
        } else {
            stand.up(VERSION);
        }
        Ok(0)
    };
    assert_eq!(run(&p, exec, &mut |_| {}), 0);
    assert_eq!(inner, [BUSY]);
    // The first one has ended: the name is free again.
    assert_eq!(update(&p, &mut stand, 0, VERSION).0, 0);
}

#[test]
fn a_lost_answer_of_drain_is_asked_about() {
    let mut stand = Stand::new("lost", "1.0.0");
    let p = plan(&stand, "lost");
    stand.state.lock().unwrap().drain_lost = Some(false);
    let (code, out, steps) = update(&p, &mut stand, 0, VERSION);
    assert!(out.contains("\nnot updated: "), "{out}");
    assert_eq!(code, ghorc::proto::exit::LATER);
    assert!(steps.is_empty());

    stand.state.lock().unwrap().drain_lost = Some(true);
    let (code, out, steps) = update(&p, &mut stand, 0, VERSION);
    assert_eq!(code, 0, "{out}");
    assert_eq!(steps, ["Installer(false)", STARTED]);
}

#[test]
fn a_drained_service_of_this_version_is_said_to_leave() {
    let mut stand = Stand::new("leaves", VERSION);
    let p = plan(&stand, "leaves");
    stand.state.lock().unwrap().draining = true;
    let (code, out, steps) = update(&p, &mut stand, 0, VERSION);
    assert_eq!(code, 0);
    assert!(out.contains("schtasks /run /tn ghorc-daemon"), "{out}");
    assert!(steps.is_empty());
}

#[test]
fn a_service_that_does_not_come_back_is_told_what_to_run() {
    for (failed, words) in [(1, "ghorc-setup.exe again"), (3, "schtasks /run")] {
        let name = format!("gone{failed}");
        let mut stand = Stand::new(&name, "1.0.0");
        let p = Plan {
            wait: Duration::from_millis(20),
            ..plan(&stand, &name)
        };
        let mut lines = Vec::new();
        let exec: &mut Exec = &mut |step| {
            if let Step::Installer(..) = step {
                stand.down();
                return Ok(failed);
            }
            Ok(1)
        };
        assert_eq!(run(&p, exec, &mut |line| lines.push(line)), 1);
        assert!(lines.last().unwrap().contains(words), "{lines:?}");
    }
}

#[test]
fn the_same_version_is_left_and_a_newer_one_refused() {
    let mut stand = Stand::new("same", VERSION);
    let p = plan(&stand, "same");
    let (code, out, steps) = update(&p, &mut stand, 0, VERSION);
    assert_eq!(
        (code, out),
        (0, format!("the service is already {VERSION}"))
    );
    assert!(steps.is_empty());

    // Both of the layout of 2.2: going back there is what `--force` does.
    let p = Plan {
        version: "2.2.0".into(),
        ..p
    };
    stand.up("99.0.0");
    let (code, out, steps) = update(&p, &mut stand, 0, VERSION);
    assert_eq!(code, 1);
    assert!(out.contains("99.0.0 is newer"), "{out}");
    assert!(steps.is_empty());
    assert!(!stand.state.lock().unwrap().asked.contains(&"drain".into()));

    let p = Plan { force: true, ..p };
    assert_eq!(update(&p, &mut stand, 0, "2.2.0").0, 0);
}

#[test]
fn force_does_not_go_back_to_the_layout_of_2_1() {
    let mut stand = Stand::new("layout", "2.2.0-rc.1");
    let p = Plan {
        version: "2.1.0".into(),
        force: true,
        ..plan(&stand, "layout")
    };
    let (code, out, steps) = update(&p, &mut stand, 0, "2.1.0");
    assert_eq!(code, 1, "{out}");
    assert!(
        out.contains("rollback to 2.1.0 in docs/v2/update.md"),
        "{out}"
    );
    assert!(steps.is_empty());
    assert_eq!(stand.state.lock().unwrap().asked, ["hello"]);
}

#[test]
fn without_yes_the_installer_is_shown_and_nothing_started() {
    let mut stand = Stand::new("shown", "1.0.0");
    let p = Plan {
        yes: None,
        relaunch: true,
        ..plan(&stand, "shown")
    };
    let (code, out, steps) = update(&p, &mut stand, 0, VERSION);
    assert_eq!(code, 1, "{out}");
    let shown = format!("installer: {} sha256 {}", p.setup.display(), sum());
    assert!(out.starts_with(&shown), "{out}");
    assert!(out.contains("--yes"), "{out}");
    assert!(steps.is_empty());
    assert_eq!(stand.state.lock().unwrap().asked, ["hello"]);
}

#[test]
fn yes_without_the_sum_of_the_copy_drains_nothing() {
    let mut stand = Stand::new("sum", "1.0.0");
    let mut p = plan(&stand, "sum");
    let other = ghorc::run::sha256(&b"another installer"[..]).unwrap();
    for yes in [String::new(), other, sum()[..63].to_string()] {
        p.yes = Some(yes);
        let (code, out, steps) = update(&p, &mut stand, 0, VERSION);
        assert_eq!(code, 1, "{out}");
        assert!(out.contains("--yes <sha256>"), "{out}");
        assert!(steps.is_empty());
    }
    assert_eq!(stand.state.lock().unwrap().asked, ["hello"; 3]);
    // As `Get-FileHash` writes it.
    p.yes = Some(sum().to_uppercase());
    assert_eq!(update(&p, &mut stand, 0, VERSION).0, 0);
}

#[test]
fn a_source_changed_after_the_copy_does_not_change_what_runs() {
    let mut stand = Stand::new("swapped", "1.0.0");
    let p = plan(&stand, "swapped");
    let mut ran = None;
    let exec: &mut Exec = &mut |step| {
        if let Step::Installer(run, _) = step {
            std::fs::write(&p.setup, "swapped").unwrap();
            ran = Some((run.to_path_buf(), std::fs::read(run).unwrap()));
            stand.down();
        } else {
            stand.up(VERSION);
        }
        Ok(0)
    };
    assert_eq!(run(&p, exec, &mut |_| {}), 0);
    let (path, bytes) = ran.expect("the installer");
    assert_ne!(path, p.setup);
    assert_eq!(bytes, b"not an installer");
}

#[test]
fn an_installer_that_is_a_link_is_refused() {
    let mut stand = Stand::new("link", "1.0.0");
    let mut p = plan(&stand, "link");
    let link = p.setup.with_file_name("link.exe");
    let _ = std::fs::remove_file(&link);
    std::os::windows::fs::symlink_file(&p.setup, &link).unwrap();
    p.setup = link;
    let (code, out, steps) = update(&p, &mut stand, 0, VERSION);
    assert_eq!(code, 1, "{out}");
    assert!(out.contains("is a link"), "{out}");
    assert!(steps.is_empty());
    assert_eq!(stand.state.lock().unwrap().asked, ["hello"]);
}

#[test]
fn nothing_is_drained_without_an_installer_or_the_options() {
    let mut stand = Stand::new("refused", "1.0.0");
    let mut p = plan(&stand, "refused");
    p.options = Err("unreadable".into());
    assert_eq!(
        update(&p, &mut stand, 0, VERSION).1,
        "not updated: unreadable"
    );
    p.setup = PathBuf::from("Z:/nowhere/ghorc-setup.exe");
    assert!(
        update(&p, &mut stand, 0, VERSION)
            .1
            .contains("bin\\ghorc.exe")
    );
    assert!(!stand.state.lock().unwrap().asked.contains(&"drain".into()));
}

#[test]
fn check_answers_in_one_shape_and_changes_nothing() {
    let mut stand = Stand::new("check", "1.0.0");
    let p = plan(&stand, "check");
    let answer = |p: &Plan| {
        let mut lines = Vec::new();
        assert_eq!(check(p, &mut |line| lines.push(line)), 0);
        serde_json::from_str::<Value>(&lines.concat()).expect("JSON")
    };
    assert_eq!(
        answer(&p),
        json!({"available": VERSION, "service": "1.0.0", "installer": true, "update": true})
    );
    assert_eq!(stand.state.lock().unwrap().asked, ["hello"]);
    stand.up(VERSION);
    assert_eq!(answer(&p)["update"], false);
    stand.down();
    assert_eq!(answer(&p)["service"], Value::Null);
}

#[test]
fn the_window_holds_no_output_pipe_of_the_update() {
    const OPENS: &str = "GHORC_TEST_OPENS_WINDOW";
    // The second process of this test: its output is a pipe, its "window" lives for 15 s.
    if std::env::var_os(OPENS).is_some() {
        let ping = Path::new(&std::env::var_os("SystemRoot").unwrap()).join(r"System32\ping.exe");
        window(Command::new(ping).args(["-n", "16", "127.0.0.1"])).expect("window");
        return;
    }
    let started = Instant::now();
    let out = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "the_window_holds_no_output_pipe_of_the_update"])
        .env(OPENS, "1")
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");
    let waited = started.elapsed();
    assert!(waited < Duration::from_secs(10), "{waited:?}");
}

#[test]
fn the_installed_program_takes_only_a_newer_installer_of_the_cache() {
    let root = std::env::temp_dir().join(format!("ghorc-update-own-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let installed = root.join("installed");
    std::fs::create_dir_all(&installed).unwrap();
    let exe = installed.join("ghorc.exe");
    let put = |version: &str| {
        let bin = root.join("plugins/cache/m/ghorc").join(version).join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        for file in ["ghorc.exe", "ghorc-setup.exe"] {
            std::fs::write(bin.join(file), "x").unwrap();
        }
    };
    let refused = || {
        let e = installer(&exe, "2.2.0", &root).unwrap_err();
        assert!(
            e.contains("no installer newer than 2.2.0")
                && e.contains("plugins")
                && e.contains("update the ghorc plugin"),
            "{e}"
        );
    };
    refused();
    // Its own version and an older one do not count.
    put("2.1.0");
    put("2.2.0");
    refused();
    put("2.2.5");
    put("2.3.0");
    let (version, setup) = installer(&exe, "2.2.0", &root).unwrap();
    assert_eq!(version, "2.3.0");
    assert!(
        setup.ends_with(Path::new("2.3.0/bin/ghorc-setup.exe")),
        "{setup:?}"
    );
    // One beside the program (the plugin's `bin`) is its own, whatever the cache holds.
    let beside = installed.join("ghorc-setup.exe");
    std::fs::write(&beside, "x").unwrap();
    assert_eq!(
        installer(&exe, "2.2.0", &root).unwrap(),
        ("2.2.0".to_string(), beside)
    );
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn a_running_program_is_moved_aside_and_its_name_can_be_written() {
    const RUNS: &str = "GHORC_TEST_STAYS_RUNNING";
    // The second process of this test: a copy of it that stays for a while.
    if std::env::var_os(RUNS).is_some() {
        std::thread::sleep(Duration::from_secs(30));
        return;
    }
    let dir = std::env::temp_dir().join(format!("ghorc-update-aside-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let exe = dir.join("ghorc.exe");
    std::fs::copy(std::env::current_exe().unwrap(), &exe).unwrap();
    let mut child = Command::new(&exe)
        .args([
            "--exact",
            "a_running_program_is_moved_aside_and_its_name_can_be_written",
        ])
        .env(RUNS, "1")
        .stdout(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let written = || std::fs::OpenOptions::new().write(true).open(&exe).is_ok();
    let held = !written();
    let moved = step_aside(&exe);
    let free = written();
    let alive = child.try_wait().unwrap().is_none();
    child.kill().unwrap();
    child.wait().unwrap();
    assert!(held, "a running program could be written");
    moved.unwrap();
    assert!(free && alive, "written: {free}, running: {alive}");
    // What the earlier update left goes with the next one.
    std::fs::rename(
        dir.join(format!("ghorc.exe.old-{}", std::process::id())),
        dir.join("ghorc.exe.old-1"),
    )
    .unwrap();
    step_aside(&exe).unwrap();
    assert!(!dir.join("ghorc.exe.old-1").exists());
    assert!(exe.is_file());
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn the_newest_plugin_of_the_cache_is_found() {
    let root = std::env::temp_dir().join(format!("ghorc-update-cache-{}", std::process::id()));
    let put = |at: &str, files: &[&str]| {
        let bin = root.join("plugins/cache").join(at).join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        files
            .iter()
            .for_each(|f| std::fs::write(bin.join(f), "x").unwrap());
    };
    assert_eq!(newest(&root), None);
    let whole = ["ghorc.exe", "ghorc-setup.exe"];
    put("ghorc-v2/ghorc/2.0.0-rc.2", &whole);
    put("ghorc-v2/ghorc/2.0.0-rc.10", &whole);
    put("other/ghorc/1.9.9", &whole);
    // Not versions, not ghorc, or not whole.
    put("ghorc-v2/ghorc/latest", &whole);
    put("ghorc-v2/ghorc/9.0", &whole);
    put("ghorc-v2/ghorc/9.0.0-s5", &whole);
    put("ghorc-v2/another/9.0.0", &whole);
    put("ghorc-v2/ghorc/9.0.1", &["ghorc.exe"]);
    std::fs::write(root.join("plugins/cache/file"), "x").unwrap();
    let (version, bin) = newest(&root).expect("found");
    assert_eq!(version, "2.0.0-rc.10");
    assert!(bin.ends_with(Path::new("2.0.0-rc.10/bin")), "{bin:?}");
    put("other/ghorc/2.0.0", &whole);
    assert_eq!(newest(&root).unwrap().0, "2.0.0");
    std::fs::remove_dir_all(&root).unwrap();

    // The banner: only for a version above the one that serves.
    assert!(newer("2.0.0", "2.0.0-rc.10") && newer("2.0.0-rc.10", "2.0.0-rc.2"));
    assert!(!newer("2.0.0", "2.0.0") && !newer("2.0.0-rc.1", "2.0.0"));
    assert!(!newer("2.0.0", "unknown") && !newer("latest", "1.0.0"));
}
