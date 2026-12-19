//! S6-1: the service steps of the installer (`rust/ghorc-app/service-hooks.nsh`) on a stand: an
//! installer of the test's own around the same macro (no registry, no shortcuts, its own directory
//! and task names), run silently over a working `ghorcd.exe`. Needs makensis of the Tauri CLI,
//! 7-Zip, node, an interactive logon and a terminal with administrator rights (the installer is for
//! all users, `perMachine`), hence `--ignored`.

mod common;

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use common::*;
use serde_json::json;

const GHORC: &str = env!("CARGO_BIN_EXE_ghorc");
const GHORCD: &str = env!("CARGO_BIN_EXE_ghorcd");

/// Removes the test tasks, also when the test fails.
struct Tasks(String);

impl Drop for Tasks {
    fn drop(&mut self) {
        for kind in ["daemon", "check", "window"] {
            let _ = schtasks(&["/end", "/tn", &format!("{}-{kind}", self.0)]);
            let _ = schtasks(&["/delete", "/tn", &format!("{}-{kind}", self.0), "/f"]);
        }
    }
}

fn wait_for(secs: u64, what: &str, mut ok: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(secs);
    while !ok() {
        assert!(Instant::now() < end, "never: {what}");
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn makensis() -> PathBuf {
    let tauri = PathBuf::from(std::env::var_os("LOCALAPPDATA").unwrap()).join("tauri");
    std::fs::read_dir(&tauri)
        .expect("the NSIS of the Tauri CLI: run `cargo tauri build` once")
        .flatten()
        .map(|e| e.path().join("makensis.exe"))
        .find(|p| p.is_file())
        .expect("makensis.exe")
}

#[test]
#[ignore = "builds NSIS installers and runs real tasks of the scheduler; needs an elevated interactive logon"]
fn the_installer_replaces_a_working_service_and_waits_for_its_attempts() {
    let prefix = format!("ghorc-test-nsis-{}", std::process::id());
    let _tasks = Tasks(prefix.clone());
    let (home, inst, out) = (dir("nsis-home"), dir("nsis-inst"), dir("nsis-out"));
    let pipe = pipe_of("nsis");
    let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join(r"..\..");
    let hooks = repo.join(r"rust\ghorc-app\service-hooks.nsh");

    let build = |name: &str, extra: &str| -> PathBuf {
        let setup = out.join(format!("{name}.exe"));
        let script = out.join(format!("{name}.nsi"));
        let mut f = std::fs::File::create(&script).unwrap();
        write!(
            f,
            "!define GHORC_SERVICE_PREFIX \"{prefix}\"\n\
             !include \"{hooks}\"\n\
             Name \"ghorc-stand\"\nOutFile \"{setup}\"\nRequestExecutionLevel admin\n\
             SilentInstall silent\nSilentUnInstall silent\nInstallDir \"{inst}\"\n\
             Section\n  SetOutPath $INSTDIR\n  !insertmacro GHORC_STOP_SERVICE\n  \
             File \"/oname=ghorc.exe\" \"{GHORC}\"\n  File \"/oname=ghorcd.exe\" \"{GHORCD}\"\n  \
             File \"/oname=ghorc-app.exe\" \"{GHORC}\"\n{extra}  \
             WriteUninstaller \"$INSTDIR\\uninstall.exe\"\nSectionEnd\n\
             Section un.Install\n  !insertmacro GHORC_STOP_SERVICE\n  Delete \"$INSTDIR\\ghorc.exe\"\n  \
             Delete \"$INSTDIR\\ghorcd.exe\"\n  Delete \"$INSTDIR\\ghorc-app.exe\"\nSectionEnd\n",
            hooks = hooks.display(),
            setup = setup.display(),
            inst = inst.display(),
        )
        .unwrap();
        drop(f);
        let made = tool(
            &makensis().to_string_lossy(),
            &["/V2", &script.to_string_lossy()],
            &[],
        );
        assert!(made.status.success(), "{made:?}");
        setup
    };
    let setup = build("stand", "");

    // The composition check: the right files pass, a stand binary does not.
    let check = repo.join(r"scripts\check-installer.cjs");
    let checked = |setup: &Path| {
        let args = [&*check.to_string_lossy(), &*setup.to_string_lossy()];
        tool("node", &args, &[])
    };
    let good = checked(&setup);
    assert!(good.status.success(), "{good:?}");
    let extra = format!("  File \"/oname=ghorc-mockd.exe\" \"{GHORC}\"\n");
    let bad = checked(&build("extra", &extra));
    let said = String::from_utf8_lossy(&bad.stderr).to_string();
    assert_eq!(bad.status.code(), Some(1), "{bad:?}");
    assert!(said.contains("extra: ghorc-mockd.exe"), "{said}");

    // The "old" build: the same programs with a tail, so that a replacement is seen.
    let (cli, daemon) = (inst.join("ghorc.exe"), inst.join("ghorcd.exe"));
    let len = |p: &Path| std::fs::metadata(p).unwrap().len();
    let new = len(Path::new(GHORCD));
    let age = || {
        for (from, to) in [(GHORC, &cli), (GHORCD, &daemon)] {
            std::fs::copy(from, to).unwrap();
            let mut f = std::fs::OpenOptions::new().append(true).open(to).unwrap();
            f.write_all(b"old").unwrap();
        }
    };
    age();
    let noop = json!(["cmd.exe", "/c", "exit", "0"]).to_string();
    let home_s = home.to_string_lossy().into_owned();
    let start = || {
        let args = [
            "install",
            "--test-exe-anywhere",
            "--prefix",
            &prefix,
            "--home",
            &home_s,
            "--pipe",
            &pipe,
            "--min-free-memory-mib",
            "0",
            "--max-processes",
            "0",
            "--max-spawn-ms",
            "0",
            "--alarm-cmd",
            &noop,
        ];
        let done = tool(&cli.to_string_lossy(), &args, &[]);
        assert!(done.status.success(), "{done:?}");
        let task = format!("{prefix}-daemon");
        assert!(schtasks(&["/run", "/tn", &task]).status.success());
        wait_for(60, "the service answers", || {
            call(&pipe, "hello", json!({})).is_ok()
        });
    };
    // No `GHORC_PIPE`: the pipe comes from the daemon task. The default pipe is of an account that
    // is not there, so that a broken reading never reaches the service of the owner.
    let nobody = format!("ghorc-test-nobody-{}", std::process::id());
    let run = |exe: &Path, args: &[&str]| {
        Command::new(exe)
            .args(args)
            .env_remove("GHORC_PIPE")
            .env("GHORC_HOME", &home)
            .env("USERNAME", &nobody)
            .output()
            .expect("run")
    };
    let tasks = || {
        ["daemon", "check", "window"]
            .iter()
            .filter(|k| task_exists(&format!("{prefix}-{k}")))
            .count()
    };

    // An attempt in flight: the installer changes nothing, does not even drain the service.
    start();
    let stub = ["procs", "--n", "1", "--linger-ms", "20000"].map(String::from);
    let cmd = [vec![STUB.to_string()], stub.to_vec()].concat();
    let args = json!({"project": "p", "run_id": "tree", "cmd": cmd, "cwd": home_s,
        "timeout_s": 900, "env": {"set": {"STUB_PIDS": home.join("pids").to_string_lossy()}},
        "limits": {"memory_mib": 256, "cpu_max_percent": 50, "processes_warn": 16,
                   "processes_max": 32, "log_max_bytes": 1048576}});
    assert_eq!(rpc(&pipe, "submit", args)["ok"], true);
    let in_flight = || {
        let runs = &rpc(&pipe, "status", json!({}))["result"]["runs"];
        runs["starting"].as_u64().unwrap() + runs["running"].as_u64().unwrap()
    };
    wait_for(20, "the attempt is in flight", || in_flight() == 1);
    assert_eq!(run(&setup, &["/S"]).status.code(), Some(3));
    assert_eq!(len(&daemon), new + 3, "replaced under an attempt");
    assert_eq!(in_flight(), 1);
    assert_eq!(tasks(), 2);
    assert_eq!(rpc(&pipe, "hello", json!({}))["result"]["state"], "running");

    // The attempt ends; then the files are replaced.
    wait_for(60, "the attempt has ended", || in_flight() == 0);
    let done = run(&setup, &["/S"]);
    assert!(done.status.success(), "{done:?}");
    assert_eq!((len(&daemon), tasks()), (new, 0));

    // Over an idle working service; then `install` again and `hello` of the new program.
    age();
    start();
    let done = run(&setup, &["/S"]);
    assert!(done.status.success(), "{done:?}");
    assert_eq!((len(&daemon), tasks()), (new, 0));
    start();
    let hello = rpc(&pipe, "hello", json!({}));
    assert_eq!(hello["result"]["daemon_version"], ghorc::VERSION);

    // A removal takes the tasks and the files.
    let un = inst.join("uninstall.exe");
    let here = format!("_?={}", inst.display());
    let done = run(&un, &["/S", &here]);
    assert!(done.status.success(), "{done:?}");
    assert_eq!(tasks(), 0);
    assert!(!daemon.exists() && !cli.exists());
}
