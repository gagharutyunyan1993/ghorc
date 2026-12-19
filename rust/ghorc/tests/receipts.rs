//! Receipts and `submit --wait` on the real service (`ghorcd.exe`), the real `ghorc.exe` and a
//! real repository of git: who may write, who reads without the pipe and without elevation, what
//! a receipt never counts for, the exit codes, and the order of the heavy places. Every test has
//! its own directory and pipe. The tests run elevated (the pipe of the service takes nobody
//! else) and need `git` on `PATH`.

mod common;

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::time::{Duration, Instant};

use common::*;
use serde_json::{Value, json};

const GHORC: &str = env!("CARGO_BIN_EXE_ghorc");
const GHORCD: &str = env!("CARGO_BIN_EXE_ghorcd");
const MONEY: &str = "src/money/pay.rs";
/// The policy the tests set.
const NEVER: [&str; 3] = ["wf-*", ".gitlab-ci.yml", "src/money"];
const HASH: &str = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
const AT: &str = "2026-12-19T16:47:00Z";
const LONG: Duration = Duration::from_secs(30);

/// `git` in `dir`, without the config of the account and of the system.
fn git(dir: &Path, args: &[&str]) -> String {
    let done = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"])
        .args(["-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"])
        .args(args)
        .env("GIT_CONFIG_GLOBAL", "NUL")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .stdin(Stdio::null())
        .output()
        .expect("git on PATH");
    assert!(done.status.success(), "git {args:?}: {}", err(&done));
    out(&done)
}

/// A checkout on the branch `work`, one commit off `main`.
struct Repo {
    dir: PathBuf,
    /// The head of `work`: the commit that is checked.
    sha: String,
}

impl Repo {
    fn new(name: &str) -> Repo {
        let dir = dir(&format!("{name}-repo"));
        git(&dir, &["init", "-q"]);
        git(&dir, &["symbolic-ref", "HEAD", "refs/heads/main"]);
        let mut repo = Repo {
            dir,
            sha: String::new(),
        };
        repo.commit(&[("base.txt", "1"), (MONEY, "1"), ("src/lib.rs", "1")]);
        git(&repo.dir, &["checkout", "-q", "-b", "work"]);
        repo.sha = repo.commit(&[("src/lib.rs", "2")]);
        repo
    }

    /// The new head of the branch that is checked out, with `files` written.
    fn commit(&self, files: &[(&str, &str)]) -> String {
        for (path, text) in files {
            let file = self.dir.join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, text).unwrap();
        }
        git(&self.dir, &["add", "-A"]);
        git(&self.dir, &["commit", "-q", "-m", "c"]);
        git(&self.dir, &["rev-parse", "HEAD"])
    }

    /// The account as the owner: git refuses a checkout of Administrators to a process
    /// without elevation.
    fn own(&self) {
        let me = format!("*{}", ghorc::pipe::current_sid_text().unwrap());
        let dir = self.dir.to_string_lossy();
        let icacls = ghorc::elev::system_root().join(r"System32\icacls.exe");
        let done = tool(
            &icacls.to_string_lossy(),
            &[&dir, "/setowner", &me, "/T", "/Q"],
            &[],
        );
        assert!(done.status.success(), "{}", err(&done));
    }
}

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

    /// A receipt on a set of tests taken from the diff.
    fn put(&self, sha: &str, result: &str) -> Output {
        self.put_as(sha, result, &["--tests-from-diff"])
    }

    fn put_as(&self, sha: &str, result: &str, extra: &[&str]) -> Output {
        let mut args = vec![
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
        ];
        args.extend_from_slice(extra);
        self.ghorc(&args)
    }

    fn set_policy(&self, never: &[&str]) -> Output {
        let mut args = vec!["receipt", "policy", "set", "--project", "vids"];
        for glob in never {
            args.extend(["--never", glob]);
        }
        self.ghorc(&args)
    }

    /// `check` of `sha` against `main` of `repo`.
    fn check(&self, repo: &Repo, sha: &str, extra: &[&str]) -> Output {
        let home = self.home();
        let dir = repo.dir.to_string_lossy().into_owned();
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
            "--base",
            "main",
            "--repo",
            &dir,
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

/// Each of `lines`, started with a restricted token, ends with 0.
fn ends_well_without_elevation(lines: &[&str], home: &Path) {
    for line in lines {
        let code = ghorc::elev::run_restricted(line, home).unwrap();
        // STATUS_DLL_INIT_FAILED: the restricted child did not get through its start, as in
        // the non-interactive session of a CI runner. Only there is that not a failure.
        if code == 0xC000_0142 && std::env::var_os("CI").is_some() {
            // Not `eprintln!`: the harness hides it for a test that passes.
            use std::io::Write;
            let _ = writeln!(
                std::io::stderr(),
                "NOT CHECKED reading receipts without elevation: this environment cannot start \
                 a restricted process ({line} ended with 0xC0000142)"
            );
            return;
        }
        assert_eq!(code, 0, "{line}");
    }
}

#[test]
fn a_receipt_is_written_by_the_service_and_read_without_the_pipe() {
    let mut svc = Svc::start("rcpt-cycle");
    let repo = Repo::new("rcpt-cycle");
    let sha = repo.sha.as_str();
    // No policy of the project: nothing counts, a green receipt neither.
    assert_eq!(code(&svc.put(sha, "passed")), 0);
    let none = svc.check(&repo, sha, &[]);
    assert_eq!(code(&none), 1, "{}", err(&none));
    assert!(err(&none).contains("no receipt policy"), "{}", err(&none));
    let set = svc.set_policy(&NEVER);
    assert_eq!(code(&set), 0, "{}", err(&set));
    assert_eq!(out(&set).lines().count(), 3, "{}", out(&set));
    let bad = svc.set_policy(&["../x"]);
    assert_eq!(code(&bad), 1, "{}", err(&bad));
    assert!(err(&bad).contains("policy not stored"), "{}", err(&bad));
    assert_eq!(code(&svc.set_policy(&[])), 2);
    let home = svc.home();
    let shown = svc.ghorc(&[
        "receipt",
        "policy",
        "show",
        "--project",
        "vids",
        "--home",
        &home,
    ]);
    assert_eq!(
        (code(&shown), out(&shown).replace('\r', "")),
        (
            0,
            "never wf-*\nnever .gitlab-ci.yml\nnever src/money".into()
        )
    );

    let put = svc.put(&sha.to_uppercase(), "passed");
    assert_eq!(code(&put), 0, "{}", err(&put));
    assert_eq!(out(&put), green_line(sha));
    let green = svc.check(&repo, sha, &[]);
    assert_eq!(
        (code(&green), out(&green)),
        (0, green_line(sha)),
        "{}",
        err(&green)
    );
    assert_eq!(code(&svc.check(&repo, sha, &["--tests-hash", HASH])), 0);
    let other = "a".repeat(64);
    assert_eq!(code(&svc.check(&repo, sha, &["--tests-hash", &other])), 1);
    let log = std::fs::read_to_string(svc.home.join("service.log")).unwrap();
    for audit in [
        "receipt project=vids",
        "receipt policy project=vids globs=3",
    ] {
        let line = log.lines().find(|l| l.contains(audit));
        assert!(line.is_some_and(|l| l.ends_with("ghorc.exe")), "{log}");
    }

    // A refused field, a bad command line, a folder that is not there.
    let bad = svc.put("short", "passed");
    assert_eq!(code(&bad), 1, "{}", err(&bad));
    assert!(
        err(&bad).contains("receipt not stored: sha"),
        "{}",
        err(&bad)
    );
    assert_eq!(code(&svc.ghorc(&["receipt", "check", "--sha", sha])), 2);
    let dir = repo.dir.to_string_lossy().into_owned();
    let asked = [
        "receipt",
        "check",
        "--project",
        "vids",
        "--sha",
        sha,
        "--profile",
        "fast",
        "--repo",
        &dir,
        "--base",
        "main",
    ];
    let no_base = svc.ghorc(&asked[..10]);
    assert_eq!(code(&no_base), 2);
    assert!(
        err(&no_base).contains("--base is needed"),
        "{}",
        err(&no_base)
    );
    let lost = svc.ghorc(&asked);
    assert_eq!(code(&lost), 2, "GHORC_HOME names nothing: {}", err(&lost));
    assert!(err(&lost).contains("cannot be read"), "{}", err(&lost));

    // Without elevation: the files and the policy are read, nothing is written, the rest
    // stays closed.
    repo.own();
    let check = format!(
        "\"{GHORC}\" receipt check --project vids --sha {sha} --profile fast --base main \
         --repo \"{dir}\" --home \"{home}\""
    );
    let reads = ["receipts", "receipt policy show"]
        .map(|words| format!("\"{GHORC}\" {words} --project vids --home \"{home}\""));
    ends_well_without_elevation(&[&check, &reads[0], &reads[1]], &svc.home);
    let file = svc.home.join(format!(r"receipts\vids\{sha}.json"));
    let policy = svc.home.join(r"receipts\vids\policy.json");
    let denied = ghorc::elev::as_restricted(|| {
        let open = |f: &Path| std::fs::OpenOptions::new().append(true).open(f).is_err();
        let forge = std::fs::write(file.with_file_name("f.json"), b"{}");
        let remove = [std::fs::remove_file(&file), std::fs::remove_file(&policy)];
        let database = std::fs::read(svc.home.join("ghorc.db"));
        [
            open(&file),
            open(&policy),
            forge.is_err(),
            remove.iter().all(Result::is_err),
            database.is_err(),
        ]
    })
    .unwrap();
    assert_eq!(denied, [true; 5]);
    let request = json!({"proto": 1, "id": "t", "cmd": "receipt_put", "args": {}});
    let request = serde_json::to_vec(&request).unwrap();
    let refused =
        ghorc::elev::as_restricted(|| ghorc::transport::call(&svc.pipe, &request).is_err());
    assert!(refused.unwrap());

    // A red run of the same set hides the green one.
    assert_eq!(code(&svc.put(sha, "failed")), 0);
    assert_eq!(code(&svc.check(&repo, sha, &[])), 1);
    assert_eq!(code(&svc.put(sha, "passed")), 0);
    let list = svc.ghorc(&["receipts", "--project", "vids", "--home", &home]);
    assert_eq!((code(&list), out(&list)), (0, green_line(sha)));

    // No service: the receipt is still read, a new one is not written, and that is told fast.
    svc.stop();
    assert_eq!(code(&svc.check(&repo, sha, &[])), 0);
    let from_env = asked;
    let from_env = tool(GHORC, &from_env, &[("GHORC_HOME", &svc.home)]);
    assert_eq!(code(&from_env), 0, "{}", err(&from_env));
    let asked = Instant::now();
    let down = svc.put(sha, "passed");
    assert_eq!(code(&down), 3, "{}", err(&down));
    assert!(asked.elapsed() < Duration::from_secs(5));
    assert_eq!(err(&down).lines().count(), 1, "{}", err(&down));

    // What cannot be trusted or read is never green and never "none".
    std::fs::write(&file, b"not json").unwrap();
    let broken = svc.check(&repo, sha, &[]);
    assert_eq!(code(&broken), 2, "{}", err(&broken));
    let list = svc.ghorc(&["receipts", "--project", "vids", "--home", &home]);
    assert_eq!(code(&list), 2);
    // Nor is a policy written by hand that `policy set` would refuse.
    for never in [json!([]), json!([r"src\money"])] {
        let hand = json!({"project": "vids", "never": never, "received_ms": 1, "client": "c"});
        std::fs::write(&policy, hand.to_string()).unwrap();
        let got = svc.check(&repo, sha, &[]);
        assert_eq!(code(&got), 2, "{never}: {}", err(&got));
        assert!(err(&got).contains("never:"), "{}", err(&got));
    }
    std::fs::write(&policy, b"not json").unwrap();
    let broken = svc.check(&repo, sha, &[]);
    assert_eq!(code(&broken), 2, "{}", err(&broken));
    assert!(
        err(&broken).contains("not a policy file"),
        "{}",
        err(&broken)
    );
}

#[test]
fn what_the_change_touches_decides_whether_a_receipt_counts() {
    let svc = Svc::start("rcpt-change");
    let repo = Repo::new("rcpt-change");
    let sha = repo.sha.clone();
    assert_eq!(code(&svc.set_policy(&NEVER)), 0);
    let refused = |sha: &str, why: &str| {
        let got = svc.check(&repo, sha, &[]);
        assert_eq!((code(&got), out(&got)), (1, String::new()), "{}", err(&got));
        assert_eq!(err(&got).lines().count(), 1, "{}", err(&got));
        assert!(err(&got).contains(why), "{why}: {}", err(&got));
    };
    let counted = |sha: &str| {
        let got = svc.check(&repo, sha, &[]);
        assert_eq!(code(&got), 0, "{}", err(&got));
    };

    // A set of tests the executor chose: listed, never counted.
    assert_eq!(code(&svc.put_as(&sha, "passed", &[])), 0);
    refused(&sha, "no green receipt");
    let home = svc.home();
    let list = svc.ghorc(&["receipts", "--project", "vids", "--home", &home]);
    assert_eq!(out(&list), green_line(&sha));
    assert_eq!(code(&svc.put(&sha, "passed")), 0);
    counted(&sha);

    // The base went on in other files: it counts; in a file of the change: it does not.
    git(&repo.dir, &["checkout", "-q", "main"]);
    let merged = repo.commit(&[("docs.md", "1")]);
    counted(&sha);
    repo.commit(&[("src/lib.rs", "3")]);
    refused(&sha, "src/lib.rs was changed in the base too");
    // A commit that is in the base changes nothing against it.
    assert_eq!(code(&svc.put(&merged, "passed")), 0);
    refused(&merged, "changes nothing against the base");

    // A file of the never list, also when it is deleted or renamed away from there.
    git(&repo.dir, &["checkout", "-q", "-b", "paid", &sha]);
    let paid = repo.commit(&[(MONEY, "2")]);
    assert_eq!(code(&svc.put(&paid, "passed")), 0);
    refused(&paid, "src/money/pay.rs matches the never glob src/money");
    git(&repo.dir, &["checkout", "-q", "-b", "moved", &sha]);
    git(&repo.dir, &["mv", MONEY, "src/pay.rs"]);
    let moved = repo.commit(&[]);
    assert_eq!(code(&svc.put(&moved, "passed")), 0);
    refused(&moved, "src/money/pay.rs matches");
    git(&repo.dir, &["checkout", "-q", "-b", "ci", &sha]);
    let ci = repo.commit(&[("sub/wf-build.yml", "1")]);
    assert_eq!(code(&svc.put(&ci, "passed")), 0);
    refused(&ci, "sub/wf-build.yml matches the never glob wf-*");

    // A replace ref that shows the money commit as the harmless one changes nothing.
    git(&repo.dir, &["replace", &paid, &sha]);
    refused(&paid, "src/money/pay.rs matches");

    // What git cannot answer is 2, never 1 and never 0.
    let unknown = svc.check(&repo, &"a".repeat(40), &[]);
    assert_eq!(code(&unknown), 2, "{}", err(&unknown));
    let no_ref = svc.ghorc(&[
        "receipt",
        "check",
        "--project",
        "vids",
        "--sha",
        &sha,
        "--profile",
        "fast",
        "--home",
        &home,
        "--repo",
        &repo.dir.to_string_lossy(),
        "--base",
        "--output=x",
    ]);
    assert_eq!(code(&no_ref), 2, "{}", err(&no_ref));
    assert!(
        err(&no_ref).contains("cannot be judged"),
        "{}",
        err(&no_ref)
    );
}

/// A submodule bump lists only the submodule, so no glob sees the files changed inside it.
#[test]
fn a_changed_submodule_is_never_counted() {
    let svc = Svc::start("rcpt-submodule");
    let repo = Repo::new("rcpt-submodule");
    assert_eq!(code(&svc.set_policy(&["*.sql"])), 0);
    // Any commit stands for the one of the submodule; its folder is not checked out.
    let pin = |to: &str| {
        std::fs::create_dir_all(repo.dir.join("vendor/db")).unwrap();
        let entry = format!("160000,{to},vendor/db");
        git(&repo.dir, &["update-index", "--add", "--cacheinfo", &entry]);
        git(&repo.dir, &["commit", "-q", "-m", "pin"]);
        git(&repo.dir, &["rev-parse", "HEAD"])
    };
    let refused = |sha: &str| {
        assert_eq!(code(&svc.put(sha, "passed")), 0);
        let got = svc.check(&repo, sha, &[]);
        assert_eq!(code(&got), 1, "{}", err(&got));
        let why = "a submodule changed: vendor/db";
        assert!(err(&got).contains(why), "{}", err(&got));
    };
    let first = repo.sha.clone();
    refused(&pin(&first));
    git(&repo.dir, &["checkout", "-q", "main"]);
    let pinned = pin(&first);
    git(&repo.dir, &["checkout", "-q", "-b", "bumped"]);
    refused(&pin(&pinned));
}

/// What a checkout may carry to have git run a program: none of it runs, and a `git.exe` of
/// the checkout is refused.
#[test]
fn a_check_runs_nothing_of_the_checkout() {
    let svc = Svc::start("rcpt-harden");
    let repo = Repo::new("rcpt-harden");
    let sha = repo.sha.clone();
    assert_eq!(code(&svc.set_policy(&NEVER)), 0);
    assert_eq!(code(&svc.put(&sha, "passed")), 0);
    let marks = dir("rcpt-harden-marks");
    let mark = |name: &str| marks.join(name).to_string_lossy().replace('\\', "/");
    for (key, name) in [
        ("core.fsmonitor", "fsmonitor"),
        ("diff.external", "external"),
        ("diff.probe.textconv", "textconv"),
    ] {
        let program = format!("echo ran >> \"{}\" #", mark(name));
        git(&repo.dir, &["config", key, &program]);
    }
    std::fs::write(repo.dir.join(".gitattributes"), "* diff=probe\n").unwrap();
    let ran = || std::fs::read_dir(&marks).unwrap().count();
    // The settings are live: the porcelain of git runs them.
    git(&repo.dir, &["status"]);
    git(&repo.dir, &["diff", "main", "HEAD"]);
    git(
        &repo.dir,
        &["log", "-p", "--textconv", "--no-ext-diff", "-1"],
    );
    assert_eq!(ran(), 3, "the probe itself is broken");
    for name in ["fsmonitor", "external", "textconv"] {
        std::fs::remove_file(marks.join(name)).unwrap();
    }
    let got = svc.check(&repo, &sha, &[]);
    assert_eq!(code(&got), 0, "{}", err(&got));
    assert_eq!(ran(), 0);

    let tools = repo.dir.join("tools");
    std::fs::create_dir(&tools).unwrap();
    std::fs::write(tools.join("git.exe"), b"MZ").unwrap();
    let home = svc.home();
    let checkout = repo.dir.to_string_lossy().into_owned();
    let got = tool(
        GHORC,
        &[
            "receipt",
            "check",
            "--project",
            "vids",
            "--sha",
            &sha,
            "--profile",
            "fast",
            "--base",
            "main",
            "--repo",
            &checkout,
            "--home",
            &home,
        ],
        &[("PATH", &tools)],
    );
    assert_eq!(code(&got), 2, "{}", err(&got));
    assert!(err(&got).contains("inside the checkout"), "{}", err(&got));
}

#[test]
fn a_process_of_an_attempt_may_write_neither_a_receipt_nor_a_policy() {
    let svc = Svc::start("rcpt-attempt");
    let put: &[&str] = &[
        GHORC,
        "receipt",
        "put",
        "--project",
        "vids",
        "--sha",
        "0123456789abcdef0123456789abcdef01234567",
        "--profile",
        "fast",
        "--tests-hash",
        HASH,
        "--result",
        "passed",
        "--at",
        AT,
    ];
    let policy: &[&str] = &[
        GHORC,
        "receipt",
        "policy",
        "set",
        "--project",
        "vids",
        "--never",
        "nothing",
    ];
    for (run_id, cmd) in [("forge", put), ("loosen", policy)] {
        let mut request = attempt(run_id, &svc.home, &[]);
        request["cmd"] = json!(cmd);
        assert_eq!(rpc(&svc.pipe, "submit", request)["ok"], true);
        let run = finished(&svc.pipe, run_id);
        assert_eq!(run["outcome"], json!({"kind": "failed", "exit_code": 3}));
        let logs = rpc(
            &svc.pipe,
            "logs",
            json!({"project": "p", "run_id": run_id, "stream": "stderr"}),
        );
        assert!(logs.to_string().contains("may only read"), "{logs}");
    }
    assert!(!svc.home.join("receipts").join("vids").exists());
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
