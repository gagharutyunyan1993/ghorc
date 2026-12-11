//! Criterion of stage 1: on a stub that spawns a child and a grandchild and exits before
//! them, no descendant is alive 2 s after a cancel, or after the owner process is killed in
//! any phase of the start; exceeding memory or process limits gives a named outcome; the
//! neighbour run survives the cancel of the first; no console window appears.

mod common;

use std::os::windows::process::CommandExt;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use common::*;
use ghorc::proto::{KillLimit, Outcome};
use ghorc::run::{self, Hooks};
use windows_sys::Win32::System::Console::GetConsoleCP;
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

const LONG: Duration = Duration::from_secs(30);

fn tree(name: &str, parent_ms: &str) -> ghorc::run::Spec {
    spec(
        name,
        &["tree", "--parent-ms", parent_ms, "--linger-ms", "60000"],
    )
}

#[test]
fn early_exit_of_the_parent_leaves_no_descendants() {
    let s = tree("early", "300");
    let r = run::start(&s, Hooks::default()).expect("start");
    let end = Instant::now() + LONG;
    while r.snapshot().outcome.is_none() {
        assert!(Instant::now() < end, "no outcome");
        std::thread::sleep(Duration::from_millis(2));
    }
    let t0 = Instant::now();
    let snap = r.wait_timeout(LONG).expect("finished");
    assert_eq!(snap.outcome, Some(Outcome::Succeeded), "{snap:?}");
    assert_eq!(snap.exit_code, Some(0));
    assert!(snap.peak_processes >= 3, "{snap:?}");
    assert_dead_within_2s(&pids_of(&s), t0, 3);
    let out = stdout(&s);
    assert!(
        out.contains("tree: parent exits") && out.contains("tree: grandchild"),
        "{out}"
    );
}

#[test]
fn cancel_leaves_no_descendants() {
    let s = tree("cancel", "60000");
    let r = run::start(&s, Hooks::default()).expect("start");
    assert!(
        wait_lines(&pids_of(&s), LONG, |l| count(l, "sleep") >= 1),
        "tree did not grow"
    );
    let t0 = Instant::now();
    assert!(r.cancel(Some("test cancel".into())));
    assert_dead_within_2s(&pids_of(&s), t0, 3);
    let snap = r.wait_timeout(LONG).expect("finished");
    assert_eq!(
        snap.outcome,
        Some(Outcome::Cancelled {
            reason: Some("test cancel".into())
        })
    );
}

/// Kills the supervisor that owns the run once the pid file satisfies `phase`, then checks
/// that the whole tree is gone within 2 s.
fn kill_owner(name: &str, phase_arg: &str, reached: impl Fn(&[String]) -> bool, min: usize) {
    let d = dir(name);
    let pids = pidfile(&d);
    let mut sup = Command::new(STUB)
        .args([
            "supervise",
            phase_arg,
            &pids.to_string_lossy(),
            STUB,
            "tree",
        ])
        .args([
            "--parent-ms",
            "60000",
            "--linger-ms",
            "60000",
            "--grandchildren",
            "3",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("supervisor");
    let ok = wait_lines(&pids, LONG, &reached);
    let t0 = Instant::now();
    sup.kill().expect("kill supervisor");
    sup.wait().expect("supervisor gone");
    assert!(ok, "phase not reached: {:?}", lines(&pids));
    assert!(
        lines(&pids).iter().any(|l| l.starts_with("main ")),
        "{:?}",
        lines(&pids)
    );
    assert_dead_within_2s(&pids, t0, min);
}

#[test]
fn owner_killed_after_create_before_resume() {
    kill_owner(
        "own-suspended",
        "suspended",
        |l| l.iter().any(|x| x == "phase suspended"),
        1,
    );
}

#[test]
fn owner_killed_right_after_resume() {
    kill_owner(
        "own-resumed",
        "resumed",
        |l| l.iter().any(|x| x == "phase resumed"),
        1,
    );
}

#[test]
fn owner_killed_while_the_child_spawns_the_grandchild() {
    kill_owner(
        "own-spawning",
        "running",
        |l| l.iter().any(|x| x == "phase spawning"),
        2,
    );
}

#[test]
fn owner_killed_while_running() {
    kill_owner("own-running", "running", |l| count(l, "sleep") >= 3, 5);
}

#[test]
fn memory_limit_is_named() {
    let mut s = spec("memory", &["eat", "--mb", "200", "--hold-ms", "20000"]);
    s.limits.memory_mib = 64;
    let r = run::start(&s, Hooks::default()).expect("start");
    let snap = r.wait_timeout(LONG).expect("finished");
    assert_eq!(
        snap.outcome,
        Some(Outcome::Killed {
            limit: KillLimit::Memory,
            ceiling: 64
        }),
        "{snap:?}"
    );
    assert!(snap.peak_memory_mib >= 48, "{snap:?}");
    assert_dead_within_2s(&pids_of(&s), Instant::now(), 1);
}

#[test]
fn process_limit_is_named() {
    let mut s = spec("procs", &["procs", "--n", "20", "--linger-ms", "20000"]);
    s.limits.processes_max = 8;
    // The job counter may show one more for a moment (the refused process); the peak is capped.
    let r = run::start(&s, Hooks::default()).expect("start");
    let snap = r.wait_timeout(LONG).expect("finished");
    assert_eq!(
        snap.outcome,
        Some(Outcome::Killed {
            limit: KillLimit::Processes,
            ceiling: 8
        }),
        "{snap:?}"
    );
    assert_eq!(snap.peak_processes, 8, "{snap:?}");
    assert_dead_within_2s(&pids_of(&s), Instant::now(), 2);
}

#[test]
fn neighbour_survives_the_cancel_of_the_first() {
    let a = tree("neigh-a", "60000");
    let b = tree("neigh-b", "60000");
    let ra = run::start(&a, Hooks::default()).expect("start a");
    let rb = run::start(&b, Hooks::default()).expect("start b");
    for s in [&a, &b] {
        assert!(
            wait_lines(&pids_of(s), LONG, |l| count(l, "sleep") >= 1),
            "tree did not grow"
        );
    }
    let t0 = Instant::now();
    assert!(ra.cancel(None));
    assert_dead_within_2s(&pids_of(&a), t0, 3);
    let theirs = records(&pids_of(&b));
    assert!(theirs.len() >= 3);
    for rec in &theirs {
        assert!(alive(rec), "neighbour process died: {rec:?}");
    }
    let snap = rb.snapshot();
    assert_eq!(snap.outcome, None);
    assert!(snap.processes >= 3, "{snap:?}");
    assert!(rb.cancel(None));
    rb.wait_timeout(LONG).expect("b finished");
    assert_eq!(
        ra.wait_timeout(LONG).expect("a finished").outcome,
        Some(Outcome::Cancelled { reason: None })
    );
}

/// Both reports of `window --child 1`: the run's process and its child each sit on a console
/// without a window, and `owner`, the process that started the run, is not attached to it, so
/// the console was not inherited from the owner.
fn assert_own_hidden_console(out: &str, owner: u32) {
    let reports: Vec<&str> = out.lines().filter(|l| l.starts_with("window: ")).collect();
    assert_eq!(reports.len(), 2, "{out}");
    for l in reports {
        let words: Vec<&str> = l.split_whitespace().collect();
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
        ] = words[..]
        else {
            panic!("no hidden console: {out}");
        };
        let attached: Vec<&str> = list.split(',').collect();
        assert!(attached.contains(&pid), "{out}");
        assert!(
            !attached.contains(&owner.to_string().as_str()),
            "console inherited from the owner {owner}: {out}"
        );
    }
}

#[test]
fn no_console_window() {
    // Without a console here the check would prove nothing, and a broken run could open one.
    // SAFETY: a plain query, no pointers.
    assert_ne!(
        unsafe { GetConsoleCP() },
        0,
        "the test process has no console"
    );
    let s = spec("window", &["window", "--child", "1"]);
    let r = run::start(&s, Hooks::default()).expect("start");
    let snap = r.wait_timeout(LONG).expect("finished");
    assert_eq!(snap.outcome, Some(Outcome::Succeeded), "{snap:?}");
    assert_own_hidden_console(&stdout(&s), std::process::id());
}

/// The owner sits on a hidden console of its own: a run that does not ask for a new one
/// inherits it and shows the owner in the list, and no window appears either way.
#[test]
fn no_console_window_from_an_owner_with_a_hidden_console() {
    let d = dir("window-owner");
    let pids = pidfile(&d);
    let mut owner = Command::new(STUB)
        .args(["supervise", "once", &pids.to_string_lossy(), STUB])
        .args(["window", "--child", "1"])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("owner");
    let status = owner.wait().expect("owner gone");
    assert!(status.success(), "{status:?} {:?}", lines(&pids));
    let out = std::fs::read_to_string(format!("{}.out", pids.display())).unwrap_or_default();
    assert_own_hidden_console(&out, owner.id());
}
