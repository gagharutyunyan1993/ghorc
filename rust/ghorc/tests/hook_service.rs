//! S6-1: the hook and the CLI without the service and with a service of another build. The service
//! is a stand-in on a test pipe that answers `hello`; the guards answer the same in every case.

mod common;

use std::io::Write;
use std::os::windows::io::AsRawHandle;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;

use common::*;
use ghorc::proto::PROTO;
use ghorc::transport::{self, Conns, Incoming};
use serde_json::{Value, json};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
    JobObjectBasicAccountingInformation, QueryInformationJobObject,
};

const GHORC: &str = env!("CARGO_BIN_EXE_ghorc");

/// Name of the pipe, the service on it (version, proto), what the start of a session says.
type Case = (
    &'static str,
    Option<(&'static str, u32)>,
    &'static [&'static str],
);

/// Answers every request with a `hello` result of `version` and `proto`, until the test ends.
fn service(pipe: &str, version: &'static str, proto: u32) {
    let listener = transport::bind(pipe).expect("bind");
    let answer = move |_: Incoming| {
        let result = json!({"daemon_version": version, "proto": proto});
        let envelope = json!({"proto": proto, "id": "x", "ok": true, "result": result});
        Some(envelope.to_string().into_bytes())
    };
    std::thread::spawn(move || {
        let conns = Arc::new(Conns::default());
        let stop = ghorc::pipe::Stop::new().expect("stop");
        let _ = transport::serve_until(listener, Arc::new(answer), &stop, 4, &conns, &|_| {});
    });
}

/// `ghorc hook <event>` in `project`; its stdout.
fn hook(event: &str, input: Value, project: &Path, pipe: &str) -> String {
    let mut child = Command::new(GHORC)
        .args(["hook", event])
        .current_dir(project)
        .env("GHORC_PIPE", pipe)
        .env("GHORC_TMP", project.join("tmp"))
        .env_remove("GHORC_RUN_ID")
        .env_remove("CLAUDE_PROJECT_DIR")
        .env_remove("CLAUDE_ENV_FILE")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn hook");
    let mut stdin = child.stdin.take().unwrap();
    stdin.write_all(input.to_string().as_bytes()).unwrap();
    drop(stdin);
    let out = child.wait_with_output().unwrap();
    assert_eq!(out.status.code(), Some(0), "{out:?}");
    String::from_utf8(out.stdout).unwrap()
}

#[test]
fn without_the_service_or_with_another_build_the_start_says_so_and_the_guards_stay() {
    let project = dir("note-project");
    std::fs::create_dir_all(project.join(".claude")).unwrap();
    let config = json!({"heavyCommands": ["cargo test"]}).to_string();
    std::fs::write(project.join(".claude").join("ghorc.json"), config).unwrap();
    let bash = |command: &str, agent: bool| {
        let mut v = json!({"session_id": "s1", "tool_name": "Bash",
                           "tool_input": {"command": command}});
        if agent {
            v["agent_id"] = json!("a1");
        }
        v
    };

    let none = &[
        "does not answer",
        "schtasks /run /tn ghorc-daemon",
        "installer",
    ];
    let cases: [Case; 5] = [
        ("note-none", None, none),
        // Something is there and answers nothing: no word of the installer.
        ("note-mute", None, &["does not answer", "schtasks /run"]),
        (
            "note-old",
            Some(("0.0.1", PROTO)),
            &["version 0.0.1", "(proto 1)"],
        ),
        (
            "note-proto",
            Some((ghorc::VERSION, PROTO + 1)),
            &["(proto 2)"],
        ),
        ("note-same", Some((ghorc::VERSION, PROTO)), &[]),
    ];
    for (name, served, said) in cases {
        let pipe = pipe_of(name);
        if let Some((version, proto)) = served {
            service(&pipe, version, proto);
        }
        if name == "note-mute" {
            mute(&pipe);
        }
        let start = hook("SessionStart", json!({"session_id": "s1"}), &project, &pipe);
        match said.is_empty() {
            true => assert_eq!(start, "", "{name}"),
            false => {
                assert_eq!(start.lines().count(), 1, "{name}: {start}");
                assert!(
                    start.contains(ghorc::VERSION),
                    "{name}: our version: {start}"
                );
                for part in said {
                    assert!(start.contains(part), "{name}: {start}");
                }
                if name == "note-mute" {
                    assert!(!start.contains("installer"), "{name}: {start}");
                }
            }
        }
        let pre =
            |command: &str, agent: bool| hook("PreToolUse", bash(command, agent), &project, &pipe);
        assert_eq!(pre("echo hi", true), "", "{name}: an ordinary command");
        assert_eq!(pre("cargo test", false), "", "{name}: the lead's heavy one");
        let denied = pre("cargo test", true);
        assert!(denied.contains("\"deny\""), "{name}: {denied}");
    }
}

#[test]
fn hello_and_doctor_name_both_versions_of_another_build() {
    let pipe = pipe_of("note-cli");
    service(&pipe, "0.0.1", PROTO);
    let home = dir("note-home");
    let env = [("GHORC_PIPE", Path::new(&pipe))];
    let out = tool(GHORC, &["hello"], &env);
    let said = String::from_utf8_lossy(&out.stderr).to_string();
    assert_eq!(out.status.code(), Some(0), "{out:?}");
    assert!(
        said.contains("warning") && said.contains("0.0.1") && said.contains(ghorc::VERSION),
        "{said}"
    );
    let args = ["doctor", "--home", &home.to_string_lossy(), "--pipe", &pipe];
    let out = tool(GHORC, &args, &[("USERPROFILE", &home)]);
    let said = String::from_utf8_lossy(&out.stdout).to_string();
    assert!(
        said.contains("FAIL the ghorc service is version 0.0.1"),
        "{said}"
    );
}

#[test]
fn status_only_prints_nothing_and_tells_the_service() {
    let project = dir("status-project");
    std::fs::create_dir_all(project.join(".claude")).unwrap();
    std::fs::write(project.join(".claude").join("ghorc.json"), "{}").unwrap();
    let pipe = pipe_of("status-only");
    let listener = transport::bind(&pipe).expect("bind");
    let (seen, got) = std::sync::mpsc::channel();
    let answer = move |request: Incoming| {
        if let Incoming::Frame(frame, _) = request {
            let _ = seen.send(serde_json::from_slice::<Value>(frame).unwrap());
        }
        Some(
            json!({"proto": PROTO, "id": "x", "ok": true})
                .to_string()
                .into_bytes(),
        )
    };
    std::thread::spawn(move || {
        let conns = Arc::new(Conns::default());
        let stop = ghorc::pipe::Stop::new().expect("stop");
        let _ = transport::serve_until(listener, Arc::new(answer), &stop, 4, &conns, &|_| {});
    });
    let run = |event: &str, input: &str, flag: &[&str], pipe: &str| {
        let mut child = Command::new(GHORC)
            .args(["hook", event])
            .args(flag)
            .current_dir(&project)
            .env("GHORC_PIPE", pipe)
            .env("GHORC_TMP", project.join("tmp"))
            .env("GHORC_TEST_GUARD_THROW", "1")
            .env_remove("GHORC_RUN_ID")
            .env_remove("CLAUDE_PROJECT_DIR")
            .env_remove("CLAUDE_ENV_FILE")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn hook");
        let mut stdin = child.stdin.take().unwrap();
        stdin.write_all(input.as_bytes()).unwrap();
        drop(stdin);
        let out = child.wait_with_output().unwrap();
        assert_eq!(out.status.code(), Some(0), "{out:?}");
        String::from_utf8([out.stdout, out.stderr].concat()).unwrap()
    };
    let write = json!({"session_id": "s1", "tool_name": "Write",
                       "tool_input": {"file_path": ".env", "content": "K=1"}})
    .to_string();
    let only: &[&str] = &["--status-only"];
    // The guards panic here: without the flag that is a deny.
    let guarded = run("PreToolUse", &write, &[], &pipe_of("status-none"));
    assert!(guarded.contains("\"deny\""), "{guarded}");
    let _ = std::fs::remove_dir_all(project.join("tmp"));
    let cases = [
        ("SessionStart", r#"{"session_id":"s1"}"#, "started"),
        ("PreToolUse", write.as_str(), "working"),
    ];
    for (event, input, status) in cases {
        assert_eq!(run(event, input, only, &pipe), "", "{event}");
        let request = got.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
        assert_eq!(request["cmd"], "session", "no `hello` first: {request}");
        assert_eq!(request["args"]["status"], status, "{request}");
    }
    for name in ["denials.log", "config-valid-2.json"] {
        assert!(!project.join("tmp").join(name).exists(), "{name}");
    }
    assert_eq!(run("PreToolUse", "###", only, &pipe), "");
    // No service: the same silence, and how long one call takes.
    let start = std::time::Instant::now();
    let said = run(
        "Stop",
        r#"{"session_id":"s1"}"#,
        only,
        &pipe_of("status-none"),
    );
    println!("--status-only without a service: {:?}", start.elapsed());
    assert_eq!(said, "");
    let prompt = r#"{"session_id":"s1","prompt":"hi"}"#;
    let said = run("UserPromptSubmit", prompt, only, &pipe_of("status-none"));
    assert_eq!(said, "");
    assert!(got.try_recv().is_err(), "nothing else was sent");
}

/// Runs `program` in a Job Object of its own; returns how many processes were ever in it. The job
/// is joined before the input is written, and a hook acts only after it has read its input.
fn processes_of(program: &str, args: &[&str], input: &str, project: &Path) -> u32 {
    // SAFETY: an unnamed job with default security.
    let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
    assert!(!job.is_null());
    let mut child = Command::new(program)
        .args(args)
        .current_dir(project)
        .env("GHORC_PIPE", pipe_of("job-none"))
        .env("GHORC_TMP", project.join("tmp"))
        .env_remove("GHORC_RUN_ID")
        .env_remove("CLAUDE_PROJECT_DIR")
        .env_remove("CLAUDE_ENV_FILE")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn");
    // SAFETY: the job and the handle of our own child.
    let joined = unsafe { AssignProcessToJobObject(job, child.as_raw_handle()) };
    assert_ne!(joined, 0, "{}", std::io::Error::last_os_error());
    let mut stdin = child.stdin.take().unwrap();
    stdin.write_all(input.as_bytes()).unwrap();
    drop(stdin);
    assert_eq!(child.wait().unwrap().code(), Some(0), "{args:?}");
    let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
    // SAFETY: an output buffer of the size and type of the class; the job is closed with the test.
    let read = unsafe {
        QueryInformationJobObject(
            job,
            JobObjectBasicAccountingInformation,
            (&raw mut info).cast(),
            size_of_val(&info) as u32,
            std::ptr::null_mut(),
        )
    };
    assert_ne!(read, 0, "{}", std::io::Error::last_os_error());
    info.TotalProcesses
}

#[test]
fn a_hook_starts_no_process() {
    let project = dir("job-project");
    std::fs::create_dir_all(project.join(".claude")).unwrap();
    let config = json!({"heavyCommands": ["cargo test"]}).to_string();
    std::fs::write(project.join(".claude").join("ghorc.json"), config).unwrap();
    // The count sees a child: a shell that reads its input, then starts another, is two.
    let script = "set /p x=& cmd /d /c exit 0";
    let two = processes_of("cmd", &["/d", "/c", script], "go\n", &project);
    assert_eq!(two, 2);
    let bash = |command: &str| json!({"session_id": "s1", "tool_name": "Bash", "tool_input": {"command": command}});
    let cases = [
        ("PreToolUse", bash("git status")),
        ("PreToolUse", bash("git push --force origin main")),
        ("PreToolUse", bash("cargo test")),
        (
            "SessionStart",
            json!({"session_id": "s1", "source": "startup"}),
        ),
        (
            "Stop",
            json!({"session_id": "s1", "stop_hook_active": false}),
        ),
    ];
    for (event, input) in cases {
        for flag in [&[][..], &["--status-only"]] {
            let args = [&["hook", event], flag].concat();
            let n = processes_of(GHORC, &args, &input.to_string(), &project);
            assert_eq!(n, 1, "{args:?} {input}");
        }
    }
}

/// The line lands in `CLAUDE_ENV_FILE` in both modes, with and without a config; stdout is the same.
#[test]
fn session_start_puts_the_directory_of_ghorc_on_the_path_of_bash() {
    let bare = dir("env-bare");
    let configured = dir("env-config");
    std::fs::create_dir_all(configured.join(".claude")).unwrap();
    std::fs::write(configured.join(".claude").join("ghorc.json"), "{}").unwrap();
    let pipe = pipe_of("env-none");
    let own = Path::new(GHORC).parent().unwrap().to_str().unwrap();
    let (drive, rest) = own.split_once(':').unwrap();
    let line = format!(
        "export PATH=\"/{}{}:$PATH\"",
        drive.to_lowercase(),
        rest.replace('\\', "/")
    );
    let run = |project: &Path, event: &str, flag: &[&str], file: Option<&Path>| {
        let mut command = Command::new(GHORC);
        command
            .args(["hook", event])
            .args(flag)
            .current_dir(project)
            .env("GHORC_PIPE", &pipe)
            .env("GHORC_TMP", project.join("tmp"))
            .env_remove("GHORC_RUN_ID")
            .env_remove("CLAUDE_PROJECT_DIR")
            .env_remove("CLAUDE_ENV_FILE")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(file) = file {
            command.env("CLAUDE_ENV_FILE", file);
        }
        let mut child = command.spawn().expect("spawn hook");
        let mut stdin = child.stdin.take().unwrap();
        stdin.write_all(br#"{"session_id":"s1"}"#).unwrap();
        drop(stdin);
        let out = child.wait_with_output().unwrap();
        assert_eq!(out.status.code(), Some(0), "{out:?}");
        String::from_utf8(out.stdout).unwrap()
    };
    for project in [&bare, &configured] {
        for flag in [&[][..], &["--status-only"]] {
            let file = project.join("claude-env.sh");
            std::fs::write(&file, "export A=1\n").unwrap();
            let read = || std::fs::read_to_string(&file).unwrap();
            let plain = run(project, "SessionStart", flag, None);
            run(project, "Stop", flag, Some(&file));
            assert_eq!(read(), "export A=1\n", "{flag:?}");
            for _ in 0..2 {
                assert_eq!(run(project, "SessionStart", flag, Some(&file)), plain);
                assert_eq!(read(), format!("export A=1\n{line}\n"), "{flag:?}");
            }
        }
    }
}

/// Plan 2.2: a hook `--status-only` of a session without elevation meets the refused pipe of the
/// service: it prints nothing, ends with 0 and within 2 s. Needs administrator rights.
#[test]
fn a_hook_without_elevation_is_silent() {
    assert!(
        ghorc::elev::elevated(),
        "this test needs administrator rights"
    );
    let project = dir("restricted-project");
    std::fs::create_dir_all(project.join(".claude")).unwrap();
    std::fs::write(project.join(".claude").join("ghorc.json"), "{}").unwrap();
    let pipe = pipe_of("restricted");
    service(&pipe, "0.0.0", PROTO);
    std::fs::write(project.join("in.json"), r#"{"session_id":"s1"}"#).unwrap();
    for event in ["SessionStart", "Stop"] {
        let out = project.join(format!("{event}.txt"));
        let line = format!(
            r#"cmd.exe /d /c "set GHORC_PIPE={pipe}&& set GHORC_TMP={tmp}&& "{GHORC}" hook {event} --status-only < in.json > "{out}" 2>&1""#,
            tmp = project.join("tmp").display(),
            out = out.display()
        );
        let start = std::time::Instant::now();
        let code = ghorc::elev::run_restricted(&line, &project).unwrap();
        let took = start.elapsed();
        // STATUS_DLL_INIT_FAILED: the restricted child did not get through its start, as in
        // the non-interactive session of a CI runner. Only there is that not a failure.
        if code == 0xC000_0142 && std::env::var_os("CI").is_some() {
            // Not `eprintln!`: the harness hides it for a test that passes.
            use std::io::Write;
            let _ = writeln!(
                std::io::stderr(),
                "NOT CHECKED a_hook_without_elevation_is_silent: this environment cannot start \
                 a restricted process ({event} ended with 0xC0000142)"
            );
            return;
        }
        assert_eq!(code, 0, "{event}");
        assert!(
            took < std::time::Duration::from_secs(2),
            "{event}: {took:?}"
        );
        assert_eq!(std::fs::read_to_string(&out).unwrap(), "", "{event}");
    }
}
