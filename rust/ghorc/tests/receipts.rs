//! Receipts and `submit --wait` on the real service (`ghorcd.exe`) and the real `ghorc.exe`:
//! who may write, who reads without the pipe and without elevation, the exit codes, and the
//! order of the heavy places. Every test has its own directory and pipe. The tests run
//! elevated (the pipe of the service takes nobody else).

mod common;

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::time::{Duration, Instant};

use common::*;
use serde_json::{Value, json};

const GHORC: &str = env!("CARGO_BIN_EXE_ghorc");
const GHORCD: &str = env!("CARGO_BIN_EXE_ghorcd");
const SHA: &str = "0123456789abcdef0123456789abcdef01234567";
const HASH: &str = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
const AT: &str = "2026-12-19T16:47:00Z";
const LONG: Duration = Duration::from_secs(30);

struct Svc {
    child: Child,
    pipe: String,
    home: PathBuf,
}

impl Svc {
    fn start(name: &str) -> Svc {
        let home = dir(name);
        let pipe = pipe_of(name);
        let mut c = Command::new(GHORCD);
        c.args(["--home", &home.to_string_lossy(), "--pipe", &pipe]);
        c.args(["--min-free-memory-mib", "0", "--slots", "4"]);
        c.args(["--max-processes", "0", "--max-spawn-ms", "0"]);
        c.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let child = c.spawn().expect("spawn ghorcd");
        let svc = Svc { child, pipe, home };
        wait_for(30, "ghorcd answers", || {
            call(&svc.pipe, "hello", json!({})).is_ok()
        });
        svc
    }

    fn home(&self) -> String {
        self.home.to_string_lossy().into_owned()
    }

    /// `ghorc.exe` against this service; `GHORC_HOME` names a place that is not there, so a
    /// command that needs the files must be told `--home`.
    fn ghorc(&self, args: &[&str]) -> Output {
        let nowhere = self.home.join("nowhere");
        tool(
            GHORC,
            args,
            &[
                ("GHORC_PIPE", Path::new(&self.pipe)),
                ("GHORC_HOME", &nowhere),
            ],
        )
    }

    fn put(&self, sha: &str, result: &str) -> Output {
        self.ghorc(&[
            "receipt",
            "put",
            "--project",
            "vids",
            "--sha",
            sha,
            "--profile",
            "fast",
            "--tests-hash",
            HASH,
            "--result",
            result,
            "--at",
            AT,
        ])
    }

    fn check(&self, sha: &str, extra: &[&str]) -> Output {
        let home = self.home();
        let mut args = vec![
            "receipt",
            "check",
            "--project",
            "vids",
            "--sha",
            sha,
            "--profile",
            "fast",
            "--home",
            &home,
        ];
        args.extend_from_slice(extra);
        self.ghorc(&args)
    }

    fn stop(&mut self) {
        let _ = call(&self.pipe, "drain", json!({}));
        let end = Instant::now() + LONG;
        while self.child.try_wait().ok().flatten().is_none() && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for Svc {
    fn drop(&mut self) {
        if self.child.try_wait().ok().flatten().is_none() {
            self.stop();
        }
    }
}

fn wait_for(secs: u64, what: &str, mut pred: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(secs);
    while !pred() {
        assert!(Instant::now() < end, "never: {what}");
        std::thread::sleep(Duration::from_millis(30));
    }
}

fn code(o: &Output) -> i32 {
    o.status.code().expect("an exit code")
}

fn out(o: &Output) -> String {
    String::from_utf8_lossy(&o.stdout).trim().to_string()
}

fn err(o: &Output) -> String {
    String::from_utf8_lossy(&o.stderr).trim().to_string()
}

fn green_line(sha: &str) -> String {
    format!("receipt {sha} fast passed {AT} {HASH}")
}

/// The request of one attempt of the stub.
fn attempt(run_id: &str, cwd: &Path, stub_args: &[&str]) -> Value {
    let mut cmd = vec![STUB];
    cmd.extend_from_slice(stub_args);
    json!({
        "project": "p", "run_id": run_id, "cmd": cmd, "cwd": cwd.to_string_lossy(),
        "timeout_s": 120,
        "limits": {"memory_mib": 256, "cpu_max_percent": 50, "processes_warn": 16,
                   "processes_max": 32, "log_max_bytes": 1048576},
    })
}

fn get(pipe: &str, run_id: &str) -> Value {
    rpc(pipe, "get", json!({"project": "p", "run_id": run_id}))["result"]["run"].clone()
}

fn finished(pipe: &str, run_id: &str) -> Value {
    wait_for(60, run_id, || get(pipe, run_id)["state"] == "finished");
    get(pipe, run_id)
}

#[test]
fn a_receipt_is_written_by_the_service_and_read_without_the_pipe() {
    let mut svc = Svc::start("rcpt-cycle");
    let none = svc.check(SHA, &[]);
    assert_eq!(code(&none), 1, "{}", err(&none));
    assert_eq!(out(&none), "");

    let put = svc.put(&SHA.to_uppercase(), "passed");
    assert_eq!(code(&put), 0, "{}", err(&put));
    assert_eq!(out(&put), green_line(SHA));
    let green = svc.check(SHA, &[]);
    assert_eq!(
        (code(&green), out(&green)),
        (0, green_line(SHA)),
        "{}",
        err(&green)
    );
    assert_eq!(code(&svc.check(SHA, &["--tests-hash", HASH])), 0);
    let other = "a".repeat(64);
    assert_eq!(code(&svc.check(SHA, &["--tests-hash", &other])), 1);
    assert_eq!(code(&svc.check(&"a".repeat(40), &[])), 1);
    let log = std::fs::read_to_string(svc.home.join("service.log")).unwrap();
    let audit = log.lines().find(|l| l.contains("receipt project=vids"));
    assert!(
        audit.is_some_and(|l| l.contains("result=passed") && l.ends_with("ghorc.exe")),
        "{log}"
    );

    // A refused field, a bad command line, a folder that is not there.
    let bad = svc.put("short", "passed");
    assert_eq!(code(&bad), 1, "{}", err(&bad));
    assert!(
        err(&bad).contains("receipt not stored: sha"),
        "{}",
        err(&bad)
    );
    assert_eq!(code(&svc.ghorc(&["receipt", "check", "--sha", SHA])), 2);
    let lost = svc.ghorc(&[
        "receipt",
        "check",
        "--project",
        "vids",
        "--sha",
        SHA,
        "--profile",
        "fast",
    ]);
    assert_eq!(code(&lost), 2, "GHORC_HOME names nothing: {}", err(&lost));
    assert!(err(&lost).contains("cannot be read"), "{}", err(&lost));

    // Without elevation: the files are read, nothing is written, the rest stays closed.
    let home = svc.home();
    let line = format!(
        "\"{GHORC}\" receipt check --project vids --sha {SHA} --profile fast --home \"{home}\""
    );
    assert_eq!(ghorc::elev::run_restricted(&line, &svc.home).unwrap(), 0);
    let line = format!("\"{GHORC}\" receipts --project vids --home \"{home}\"");
    assert_eq!(ghorc::elev::run_restricted(&line, &svc.home).unwrap(), 0);
    let file = svc.home.join(format!(r"receipts\vids\{SHA}.json"));
    let denied = ghorc::elev::as_restricted(|| {
        let write = std::fs::OpenOptions::new().append(true).open(&file);
        let forge = std::fs::write(file.with_file_name("f.json"), b"{}");
        let remove = std::fs::remove_file(&file);
        let database = std::fs::read(svc.home.join("ghorc.db"));
        [
            write.is_err(),
            forge.is_err(),
            remove.is_err(),
            database.is_err(),
        ]
    })
    .unwrap();
    assert_eq!(denied, [true; 4]);
    let request = json!({"proto": 1, "id": "t", "cmd": "receipt_put", "args": {}});
    let request = serde_json::to_vec(&request).unwrap();
    let refused =
        ghorc::elev::as_restricted(|| ghorc::transport::call(&svc.pipe, &request).is_err());
    assert!(refused.unwrap());

    // A red run of the same set hides the green one.
    assert_eq!(code(&svc.put(SHA, "failed")), 0);
    assert_eq!(code(&svc.check(SHA, &[])), 1);
    assert_eq!(code(&svc.put(SHA, "passed")), 0);
    let list = svc.ghorc(&["receipts", "--project", "vids", "--home", &home]);
    assert_eq!((code(&list), out(&list)), (0, green_line(SHA)));

    // No service: the receipt is still read, a new one is not written, and that is told fast.
    svc.stop();
    assert_eq!(code(&svc.check(SHA, &[])), 0);
    let from_env = tool(
        GHORC,
        &[
            "receipt",
            "check",
            "--project",
            "vids",
            "--sha",
            SHA,
            "--profile",
            "fast",
        ],
        &[("GHORC_HOME", &svc.home)],
    );
    assert_eq!(code(&from_env), 0, "{}", err(&from_env));
    let asked = Instant::now();
    let down = svc.put(SHA, "passed");
    assert_eq!(code(&down), 3, "{}", err(&down));
    assert!(asked.elapsed() < Duration::from_secs(5));
    assert_eq!(err(&down).lines().count(), 1, "{}", err(&down));

    // What cannot be trusted or read is never green and never "none".
    std::fs::write(&file, b"not json").unwrap();
    let broken = svc.check(SHA, &[]);
    assert_eq!(code(&broken), 2, "{}", err(&broken));
    let list = svc.ghorc(&["receipts", "--project", "vids", "--home", &home]);
    assert_eq!(code(&list), 2);
}

#[test]
fn a_process_of_an_attempt_may_not_write_a_receipt() {
    let svc = Svc::start("rcpt-attempt");
    let mut request = attempt("forge", &svc.home, &[]);
    request["cmd"] = json!([
        GHORC,
        "receipt",
        "put",
        "--project",
        "vids",
        "--sha",
        SHA,
        "--profile",
        "fast",
        "--tests-hash",
        HASH,
        "--result",
        "passed",
        "--at",
        AT
    ]);
    assert_eq!(rpc(&svc.pipe, "submit", request)["ok"], true);
    let run = finished(&svc.pipe, "forge");
    assert_eq!(run["outcome"], json!({"kind": "failed", "exit_code": 3}));
    let logs = rpc(
        &svc.pipe,
        "logs",
        json!({"project": "p", "run_id": "forge", "stream": "stderr"}),
    );
    assert!(logs.to_string().contains("may only read"), "{logs}");
    assert_eq!(code(&svc.check(SHA, &[])), 1);
}

#[test]
fn submit_with_wait_exits_with_the_code_of_the_attempt() {
    let svc = Svc::start("rcpt-wait");
    let file = |name: &str, request: &Value| {
        let path = svc.home.join(format!("{name}.json"));
        std::fs::write(&path, request.to_string()).unwrap();
        path.to_string_lossy().into_owned()
    };
    let wait = |args: &str| svc.ghorc(&["submit", "--args", args, "--wait"]);

    let ok = wait(&file(
        "ok",
        &attempt("ok", &svc.home, &["exit", "--code", "0"]),
    ));
    assert_eq!(code(&ok), 0, "{}", err(&ok));
    assert_eq!(out(&ok), r#"run p/ok outcome {"kind":"succeeded"}"#);
    let seven = file(
        "seven",
        &attempt("seven", &svc.home, &["exit", "--code", "7"]),
    );
    assert_eq!(code(&wait(&seven)), 7);
    // The same key again: the same attempt, its code at once.
    let again = wait(&seven);
    assert_eq!(code(&again), 7);
    assert!(err(&again).contains("not run again"), "{}", err(&again));
    let json = svc.ghorc(&["submit", "--args", &seven, "--wait", "--json"]);
    let record: Value = serde_json::from_str(&out(&json)).unwrap();
    assert_eq!(record["result"]["run"]["outcome"]["exit_code"], 7);

    let mut slow = attempt("slow", &svc.home, &["sleep", "--ms", "60000"]);
    slow["timeout_s"] = json!(1);
    assert_eq!(code(&wait(&file("slow", &slow))), 124);
    let mut lost = attempt("lost", &svc.home, &[]);
    lost["cmd"] = json!([svc.home.join("no-such.exe")]);
    assert_eq!(code(&wait(&file("lost", &lost))), 125);

    let dropped = file(
        "drop",
        &attempt("drop", &svc.home, &["sleep", "--ms", "60000"]),
    );
    let waiting = Command::new(GHORC)
        .args(["submit", "--args", &dropped, "--wait"])
        .env("GHORC_PIPE", &svc.pipe)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    wait_for(30, "drop is in the service", || {
        get(&svc.pipe, "drop")["state"] == "running"
    });
    let cancel = json!({"project": "p", "run_id": "drop"});
    assert_eq!(rpc(&svc.pipe, "cancel", cancel)["ok"], true);
    let waited = waiting.wait_with_output().unwrap();
    assert_eq!(code(&waited), 123, "{}", err(&waited));

    // A refused submit is the refusal of `submit`.
    let mut bad = attempt("bad", &svc.home, &[]);
    bad["cwd"] = json!("relative");
    let refused = wait(&file("bad", &bad));
    assert_eq!(code(&refused), 1);
    assert!(
        err(&refused).starts_with("error invalid_request"),
        "{}",
        err(&refused)
    );
}

#[test]
fn a_later_heavy_attempt_of_priority_10_starts_before_an_earlier_one_of_priority_0() {
    let svc = Svc::start("rcpt-priority");
    let heavy = |run_id: &str, priority: i32, ms: &str| {
        let mut request = attempt(run_id, &svc.home, &["sleep", "--ms", ms]);
        request["slot"] = json!("heavy");
        request["priority"] = json!(priority);
        assert_eq!(rpc(&svc.pipe, "submit", request)["ok"], true);
    };
    heavy("holder", 0, "60000");
    heavy("background", 0, "100");
    heavy("merge", 10, "100");
    for queued in ["background", "merge"] {
        assert_eq!(get(&svc.pipe, queued)["wait_reason"], "heavy_slot");
    }
    let cancel = json!({"project": "p", "run_id": "holder"});
    assert_eq!(rpc(&svc.pipe, "cancel", cancel)["ok"], true);
    let background = finished(&svc.pipe, "background");
    let merge = finished(&svc.pipe, "merge");
    let time = |run: &Value, name: &str| run[name].as_str().unwrap().to_string();
    assert!(
        time(&merge, "finished_at") <= time(&background, "started_at"),
        "merge {merge}\nbackground {background}"
    );
}
