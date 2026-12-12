//! `ghorc update`: the service is a stand-in on a pipe of its own, the installer, the installed
//! program and the scheduler are a closure. Nothing of the account is touched.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ghorc::VERSION;
use ghorc::pipe::Stop;
use ghorc::transport::{Conns, Incoming, bind, serve_until};
use ghorc::update::{Exec, INSTALLING, Plan, Step, WAITING, check, newer, newest, run};
use serde_json::{Value, json};

#[derive(Default)]
struct State {
    version: String,
    draining: bool,
    /// How many more `list` calls show the attempt.
    busy: u32,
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
        let listener = bind(&self.pipe).expect("bind");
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
                        s.draining = true;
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

fn plan(stand: &Stand, name: &str) -> Plan {
    Plan {
        pipe: stand.pipe.clone(),
        setup: setup(name),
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
        steps.push(format!("{step:?}"));
        match step {
            Step::Installer(_) => {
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
        Step::Installer(_) => Err("cannot be started".into()),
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
fn the_same_version_is_left_and_a_newer_one_refused() {
    let mut stand = Stand::new("same", VERSION);
    let p = plan(&stand, "same");
    let (code, out, steps) = update(&p, &mut stand, 0, VERSION);
    assert_eq!(
        (code, out),
        (0, format!("the service is already {VERSION}"))
    );
    assert!(steps.is_empty());

    stand.up("99.0.0");
    let (code, out, steps) = update(&p, &mut stand, 0, VERSION);
    assert_eq!(code, 1);
    assert!(out.contains("99.0.0 is newer"), "{out}");
    assert!(steps.is_empty());
    assert!(!stand.state.lock().unwrap().asked.contains(&"drain".into()));

    let p = Plan { force: true, ..p };
    assert_eq!(update(&p, &mut stand, 0, VERSION).0, 0);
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
