//! Job Object behaviour on the stub. Each test owns its own job; nothing outside it is touched.

use std::path::PathBuf;
use std::process::Command;

use job_probe::{Config, Outcome, Report, run};

const STUB: &str = env!("CARGO_BIN_EXE_stub");
const PROBE: &str = env!("CARGO_BIN_EXE_job-probe");

fn tmp(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(name)
}

fn cfg(name: &str, args: &[&str]) -> Config {
    let mut command = vec![STUB.to_string()];
    command.extend(args.iter().map(|s| s.to_string()));
    Config::new(
        command,
        tmp(&format!("{name}.stdout.log")),
        tmp(&format!("{name}.stderr.log")),
    )
}

fn stdout(r: &Report) -> String {
    std::fs::read_to_string(&r.stdout_path).unwrap_or_default()
}

/// Every process of the tree was seen with a handle, and none is alive after the grace period.
fn assert_clean(r: &Report, min_seen: usize) {
    assert!(
        r.pids_seen.len() >= min_seen,
        "seen {:?}\n{}",
        r.pids_seen,
        r.to_json()
    );
    assert!(
        r.unverified_pids.is_empty(),
        "unverified {:?}",
        r.unverified_pids
    );
    assert!(r.survivors.is_empty(), "survivors {:?}", r.survivors);
}

#[test]
fn cancel_leaves_no_descendants() {
    let mut c = cfg(
        "cancel",
        &["tree", "--parent-ms", "60000", "--linger-ms", "60000"],
    );
    c.kill_after_ms = Some(1500);
    let r = run(&c).unwrap();
    assert_eq!(r.outcome, Outcome::Cancelled, "{}", r.to_json());
    assert!(r.alive_at_end >= 3, "{}", r.to_json());
    assert_clean(&r, 3);
}

#[test]
fn early_parent_exit_then_job_close_leaves_no_descendants() {
    let c = cfg(
        "early",
        &["tree", "--parent-ms", "800", "--linger-ms", "60000"],
    );
    let r = run(&c).unwrap();
    assert_eq!(r.outcome, Outcome::Exited, "{}", r.to_json());
    assert_eq!(r.exit_code, Some(0));
    assert!(
        r.alive_at_end >= 2,
        "descendants should outlive the parent: {}",
        r.to_json()
    );
    assert!(r.duration_ms < 10_000, "{}", r.to_json());
    assert_clean(&r, 3);
}

#[test]
fn memory_limit_is_named() {
    let mut c = cfg("memory", &["eat", "--mb", "512", "--hold-ms", "10000"]);
    c.job_memory_mb = Some(64);
    let r = run(&c).unwrap();
    assert_eq!(r.outcome, Outcome::MemoryLimit, "{}", r.to_json());
    assert_eq!(r.limit_hit(), Some("job_memory"));
    // Observed: the peak may exceed the limit by a few MiB (page tables, conhost), never by a chunk.
    assert!(r.peak_job_memory_bytes < 80 << 20, "{}", r.to_json());
    assert!(
        stdout(&r).contains("eat: allocation failed"),
        "{}",
        stdout(&r)
    );
    assert_clean(&r, 1);
}

#[test]
fn process_limit_is_named() {
    let mut c = cfg("procs", &["procs", "--n", "10", "--linger-ms", "10000"]);
    c.max_processes = Some(3);
    let r = run(&c).unwrap();
    assert_eq!(r.outcome, Outcome::ProcessLimit, "{}", r.to_json());
    assert_eq!(r.limit_hit(), Some("active_process"));
    // CREATE_NO_WINDOW gives the child a headless conhost.exe that also lives in the job.
    assert!(
        r.images.get("stub.exe").copied().unwrap_or(0) <= 3,
        "{}",
        r.to_json()
    );
    assert!(stdout(&r).contains("procs: spawn failed"), "{}", stdout(&r));
    assert_clean(&r, 1);
}

#[test]
fn breakaway_is_denied() {
    let r = run(&cfg("breakaway", &["breakaway"])).unwrap();
    let out = stdout(&r);
    assert!(out.contains("breakaway: denied"), "{out}");
    assert_eq!(r.exit_code, Some(0), "{}", r.to_json());
    assert_clean(&r, 1);
}

#[test]
fn neighbour_survives_cancel_of_first() {
    let mut first = cfg(
        "first",
        &["tree", "--parent-ms", "60000", "--linger-ms", "60000"],
    );
    first.kill_after_ms = Some(1000);
    let second = cfg("second", &["print", "--every-ms", "100", "--count", "30"]);
    let a = std::thread::spawn(move || run(&first).unwrap());
    let b = std::thread::spawn(move || run(&second).unwrap());
    let (a, b) = (a.join().unwrap(), b.join().unwrap());
    assert_eq!(a.outcome, Outcome::Cancelled, "{}", a.to_json());
    assert_clean(&a, 3);
    assert_eq!(b.outcome, Outcome::Exited, "{}", b.to_json());
    assert_eq!(b.exit_code, Some(0), "{}", b.to_json());
    assert!(stdout(&b).contains("tick 29"), "{}", stdout(&b));
    assert!(
        b.duration_ms > a.duration_ms,
        "second must outlive the cancel of the first"
    );
    assert_clean(&b, 1);
}

#[test]
fn stdin_file_reaches_child() {
    let input = tmp("stdin.txt");
    std::fs::write(&input, "hello").unwrap();
    let mut c = cfg("stdin", &["stdin"]);
    c.stdin = Some(input);
    let r = run(&c).unwrap();
    assert!(stdout(&r).contains("stdin-bytes: 5"), "{}", stdout(&r));
    assert_clean(&r, 1);
}

#[test]
fn cli_writes_json_report_and_refuses_anthropic() {
    let out = tmp("cli.json");
    let status = Command::new(PROBE)
        .args([
            "--out",
            out.to_str().unwrap(),
            "--inherit",
            "SystemRoot",
            "--set",
            "PROBE_X=1",
        ])
        .args(["--", STUB, "print", "--every-ms", "50", "--count", "3"])
        .output()
        .unwrap();
    assert!(
        status.status.success(),
        "{}",
        String::from_utf8_lossy(&status.stderr)
    );
    let json = std::fs::read_to_string(&out).unwrap();
    for needle in [
        "\"outcome\": \"exited\"",
        "\"exit_code\": 0",
        "\"survivors\": []",
        "\"PROBE_X\"",
        "\"stub.exe\": 1",
    ] {
        assert!(json.contains(needle), "{needle} missing in {json}");
    }
    assert!(
        std::fs::read_to_string(tmp("cli.stdout.log"))
            .unwrap()
            .contains("tick 2")
    );

    let refused = Command::new(PROBE)
        .args([
            "--set",
            "ANTHROPIC_API_KEY=x",
            "--",
            STUB,
            "sleep",
            "--ms",
            "10",
        ])
        .output()
        .unwrap();
    assert_eq!(refused.status.code(), Some(2));
}
