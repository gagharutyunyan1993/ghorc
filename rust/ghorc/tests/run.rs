//! One run on the stub: outcomes, start failures, environment, stdin, deadline, the outcome
//! race, logs, accounting and the CPU ceiling (`docs/v2/protocol.md` 5.1, 5.2, 5.4).

mod common;

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use common::*;
use ghorc::proto::{EnvSpec, Outcome, StartFailure};
use ghorc::run::{self, Hooks, Snapshot};

const LONG: Duration = Duration::from_secs(30);

fn finish(s: &run::Spec) -> Snapshot {
    let r = run::start(s, Hooks::default()).expect("start");
    r.wait_timeout(LONG).expect("finished")
}

fn start_error(s: &run::Spec) -> StartFailure {
    match run::start(s, Hooks::default()) {
        Ok(_) => panic!("started"),
        Err(e) => {
            assert!(!e.message.contains(":\\"), "path in {e:?}");
            assert_eq!(
                e.outcome(),
                Outcome::StartFailed {
                    code: e.code,
                    message: e.message.clone()
                }
            );
            e.code
        }
    }
}

#[test]
fn exit_codes() {
    let snap = finish(&spec("exit0", &["exit", "--code", "0"]));
    assert_eq!(
        (snap.outcome, snap.exit_code),
        (Some(Outcome::Succeeded), Some(0))
    );
    let snap = finish(&spec("exit7", &["exit", "--code", "7"]));
    assert_eq!(
        (snap.outcome, snap.exit_code),
        (Some(Outcome::Failed { exit_code: 7 }), Some(7))
    );
    assert!(snap.finished && snap.finished_at.is_some() && snap.processes == 0);
}

#[test]
fn start_failures_are_named() {
    let mut s = spec("sf-missing", &[]);
    s.cmd[0] = "no-such-program-ghorc".into();
    assert_eq!(start_error(&s), StartFailure::ProgramNotFound);
    s.cmd[0] = "relative\\stub.exe".into();
    assert_eq!(start_error(&s), StartFailure::ProgramNotFound);

    let s = spec("sf-batch", &[]);
    let bat = s.cwd.join("build.cmd");
    std::fs::write(&bat, "@echo off\r\n").unwrap();
    let mut b = s.clone();
    b.cmd = vec![bat.to_string_lossy().into_owned()];
    assert_eq!(start_error(&b), StartFailure::BatchFile);

    let mut c = spec("sf-cwd", &["exit"]);
    c.cwd = c.cwd.join("missing");
    assert_eq!(start_error(&c), StartFailure::CwdNotFound);

    let mut i = spec("sf-stdin", &["stdin"]);
    i.stdin = Some(i.cwd.join("no-input"));
    assert_eq!(start_error(&i), StartFailure::StdinUnreadable);

    let f = spec("sf-create", &[]);
    let fake = f.cwd.join("fake.exe");
    std::fs::write(&fake, b"not a program").unwrap();
    let mut f2 = f.clone();
    f2.cmd = vec![fake.to_string_lossy().into_owned()];
    assert_eq!(start_error(&f2), StartFailure::CreateFailed);
}

#[test]
fn program_is_looked_up_in_the_run_path_only() {
    let stub = std::path::Path::new(STUB);
    let mut s = spec("path", &["exit", "--code", "0"]);
    s.cmd[0] = stub.file_stem().unwrap().to_string_lossy().into_owned();
    s.env.retain(|(k, _)| !k.eq_ignore_ascii_case("PATH"));
    assert_eq!(start_error(&s), StartFailure::ProgramNotFound);
    s.env.push((
        "PATH".into(),
        stub.parent().unwrap().to_string_lossy().into_owned(),
    ));
    assert_eq!(finish(&s).outcome, Some(Outcome::Succeeded));
    // Forward slashes in an absolute program path work too.
    let mut f = spec("fwd", &["exit", "--code", "0"]);
    f.cmd[0] = STUB.replace('\\', "/");
    assert_eq!(finish(&f).outcome, Some(Outcome::Succeeded));
}

#[test]
fn environment_is_built_from_the_base() {
    let mut s = spec("env", &["env"]);
    let mut daemon = daemon_env();
    daemon.push(("DEMO_ONE".into(), "1".into()));
    daemon.push(("ANTHROPIC_API_KEY".into(), "secret".into()));
    daemon.push(("UNRELATED_VAR".into(), "x".into()));
    let env = EnvSpec {
        inherit: vec!["DEMO_*".into(), "A*".into()],
        set: [("FOO".into(), "bar".into())].into(),
        ..Default::default()
    };
    s.env = run::build_env(Some(&env), "proj", "run-7", &daemon);
    let snap = finish(&s);
    assert_eq!(snap.outcome, Some(Outcome::Succeeded));
    let out = stdout(&s).to_ascii_uppercase();
    for want in [
        "FOO=BAR",
        "DEMO_ONE=1",
        "GHORC_RUN_ID=RUN-7",
        "GHORC_PROJECT=PROJ",
        "SYSTEMROOT=",
    ] {
        assert!(
            out.lines().any(|l| l.starts_with(want)),
            "{want} missing:\n{out}"
        );
    }
    for absent in ["ANTHROPIC", "UNRELATED_VAR="] {
        assert!(
            !out.lines().any(|l| l.starts_with(absent)),
            "{absent} present:\n{out}"
        );
    }
}

#[test]
fn stdin_comes_from_the_file() {
    let mut s = spec("stdin", &["stdin"]);
    let input = s.cwd.join("input.bin");
    std::fs::write(&input, vec![7u8; 12_345]).unwrap();
    s.stdin = Some(input);
    finish(&s);
    assert!(stdout(&s).contains("stdin-bytes: 12345"), "{}", stdout(&s));
    let e = spec("stdin-empty", &["stdin"]);
    finish(&e);
    assert!(stdout(&e).contains("stdin-bytes: 0"), "{}", stdout(&e));
}

#[test]
fn deadline_counts_from_the_start() {
    let mut s = spec(
        "timeout",
        &["tree", "--parent-ms", "60000", "--linger-ms", "60000"],
    );
    s.timeout_s = 1;
    let t = Instant::now();
    let snap = finish(&s);
    assert_eq!(snap.outcome, Some(Outcome::TimedOut { timeout_s: 1 }));
    let took = t.elapsed();
    assert!(
        took >= Duration::from_secs(1) && took < Duration::from_secs(5),
        "{took:?}"
    );
    assert_dead_within_2s(&pids_of(&s), Instant::now(), 1);
}

#[test]
fn first_recorded_outcome_wins() {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let hooks = |seen: &Arc<Mutex<Vec<Outcome>>>| {
        let seen = seen.clone();
        Hooks {
            on_outcome: Some(Box::new(move |o: &Outcome| {
                seen.lock().unwrap().push(o.clone())
            })),
            ..Default::default()
        }
    };
    // Cancel before the exit: cancelled, although the program would exit with 0.
    let r = run::start(
        &spec("race-cancel", &["sleep", "--ms", "300"]),
        hooks(&seen),
    )
    .expect("start");
    assert!(r.cancel(Some("first".into())));
    assert!(!r.cancel(Some("second".into())));
    assert_eq!(
        r.wait().outcome,
        Some(Outcome::Cancelled {
            reason: Some("first".into())
        })
    );
    // Exit before the cancel: the cancel loses.
    let r = run::start(&spec("race-exit", &["exit", "--code", "0"]), hooks(&seen)).expect("start");
    let snap = r.wait();
    assert!(!r.cancel(None));
    assert_eq!(snap.outcome, Some(Outcome::Succeeded));
    assert_eq!(r.snapshot().outcome, Some(Outcome::Succeeded));
    assert_eq!(
        *seen.lock().unwrap(),
        vec![
            Outcome::Cancelled {
                reason: Some("first".into())
            },
            Outcome::Succeeded
        ]
    );
}

#[test]
fn before_resume_sees_the_suspended_process() {
    let s = spec("resume", &["exit", "--code", "0"]);
    let got = Arc::new(Mutex::new(None));
    let g = got.clone();
    let pids = pids_of(&s);
    let pids2 = pids.clone();
    let hooks = Hooks {
        before_resume: Some(Box::new(move |st: run::Started| {
            std::thread::sleep(Duration::from_millis(300));
            // Suspended: alive, and no code of it has run (it records itself first thing).
            let alive = run::is_alive(st.pid, run::creation_time(st.pid).unwrap_or(0));
            *g.lock().unwrap() = Some((st.pid, alive, lines(&pids2).len()));
        })),
        ..Default::default()
    };
    let r = run::start(&s, hooks).expect("start");
    assert_eq!(r.wait().outcome, Some(Outcome::Succeeded));
    assert_eq!(*got.lock().unwrap(), Some((r.pid(), true, 0)));
    assert_eq!(records(&pids).len(), 1);
}

#[test]
fn logs_are_capped_per_stream() {
    let mut s = spec("spew", &["spew", "--bytes", "5000"]);
    s.limits.log_max_bytes = 1000;
    let snap = finish(&s);
    assert_eq!(
        (snap.stdout_bytes, snap.stderr_bytes, snap.truncated),
        (1000, 1000, true)
    );
    assert_eq!(std::fs::metadata(&s.stdout_log).unwrap().len(), 1000);
    assert_eq!(std::fs::metadata(&s.stderr_log).unwrap().len(), 1000);
    let small = finish(&spec("spew-small", &["spew", "--bytes", "10"]));
    assert_eq!(
        (small.stdout_bytes, small.stderr_bytes, small.truncated),
        (10, 10, false)
    );
}

#[test]
fn output_time_follows_the_stream() {
    let s = spec("print", &["print", "--every-ms", "100", "--count", "15"]);
    let r = run::start(&s, Hooks::default()).expect("start");
    std::thread::sleep(Duration::from_millis(800));
    let snap = r.snapshot();
    let last = snap.last_output.expect("output seen");
    assert!(
        last.elapsed().unwrap_or_default() < Duration::from_millis(500),
        "{snap:?}"
    );
    assert!(snap.stdout_bytes > 0);
    let end = r.wait();
    assert_eq!(end.stdout_bytes, stdout(&s).len() as u64);
    assert!(stdout(&s).contains("tick 14"));
    let quiet = finish(&spec("quiet", &["sleep", "--ms", "100"]));
    assert_eq!(quiet.last_output, None);
}

#[test]
fn processes_warn_and_snapshot() {
    let mut s = spec("warn", &["procs", "--n", "5", "--linger-ms", "4000"]);
    s.limits.processes_warn = 4;
    let r = run::start(&s, Hooks::default()).expect("start");
    let end = Instant::now() + LONG;
    let mut snap = r.snapshot();
    while !snap.processes_high {
        assert!(
            Instant::now() < end && snap.outcome.is_none(),
            "no warning: {snap:?}"
        );
        std::thread::sleep(Duration::from_millis(20));
        snap = r.snapshot();
    }
    assert!(
        snap.processes >= 4 && snap.peak_processes >= snap.processes,
        "{snap:?}"
    );
    assert!(snap.peak_memory_mib >= snap.memory_mib, "{snap:?}");
    assert!(r.cancel(None));
    let fin = r.wait();
    assert!(
        !fin.processes_high && fin.processes == 0 && fin.peak_processes >= snap.processes,
        "{fin:?}"
    );
}

#[test]
fn memory_is_measured() {
    let s = spec("mem", &["eat", "--mb", "96", "--hold-ms", "5000"]);
    let r = run::start(&s, Hooks::default()).expect("start");
    let end = Instant::now() + LONG;
    while r.snapshot().memory_mib < 96 {
        assert!(Instant::now() < end, "{:?}", r.snapshot());
        std::thread::sleep(Duration::from_millis(50));
    }
    r.cancel(None);
    let fin = r.wait();
    assert!(fin.peak_memory_mib >= 96 && fin.memory_mib == 0, "{fin:?}");
}

/// Average CPU of the tree over `n` samples, percent of the machine.
fn cpu_over(r: &run::Run, n: u32) -> f64 {
    let mut sum = 0;
    for _ in 0..n {
        std::thread::sleep(Duration::from_millis(260));
        sum += r.snapshot().cpu_percent;
    }
    f64::from(sum) / f64::from(n)
}

#[test]
fn cpu_ceiling_holds_and_changes_while_running() {
    let cpus = std::thread::available_parallelism().map_or(1, |n| n.get()) as f64;
    let threads = 4.0_f64.min(cpus);
    let mut s = spec(
        "cpu",
        &["spin", "--ms", "8000", "--threads", &threads.to_string()],
    );
    s.limits.cpu_max_percent = 1;
    let r = run::start(&s, Hooks::default()).expect("start");
    std::thread::sleep(Duration::from_millis(300));
    let capped = cpu_over(&r, 8);
    assert!(capped <= 3.0, "capped at 1 %, measured {capped}");
    let uncapped_share = threads / cpus * 100.0;
    r.set_cpu_percent(100).expect("raise the ceiling");
    std::thread::sleep(Duration::from_millis(300));
    let raised = cpu_over(&r, 8);
    assert!(
        raised > capped + uncapped_share / 4.0,
        "raised {raised}, capped {capped}, share {uncapped_share}"
    );
    r.cancel(None);
    r.wait();
}
