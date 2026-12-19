//! `ghorc install`, `ghorc uninstall`, `ghorc doctor` and `ghorcd.exe doctor --alarm` (plan 1.5,
//! plan 2.2 section 4).
//!
//! Tasks of the scheduler for the current user with the highest rights (`HighestAvailable`),
//! registered with `schtasks /create /xml` from a terminal with administrator rights only:
//! `<prefix>-daemon` starts `ghorcd.exe` at logon and again after a failure, `<prefix>-check`
//! runs `ghorcd.exe doctor --alarm` every 5 minutes, `<prefix>-window` starts `ghorc-app.exe
//! --tray` at logon. The programs must lie under Program Files, where only an administrator
//! writes. Both service tasks run the program of the
//! Windows subsystem: a console program started by the scheduler would flash a window. The
//! check calls the alarm command when the service is dead or has crashed, at most once an
//! hour (the moment of the last call is the file `alarm-stamp.txt` of the state directory).

use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

use crate::daemon::check::{now_ms, rfc3339};
use crate::daemon::server::{ServerOptions, default_alarm_cmd};
use crate::daemon::{alarm, store::parse_rfc3339};
use crate::proto::PROTO;
use crate::run;
use crate::transport::{self, CallError};

/// The check is silent for this long after it has called the alarm command.
const ALARM_EVERY_MS: u64 = 60 * 60 * 1000;
const DAY_MS: u64 = 24 * 60 * 60 * 1000;
/// A service whose log ends with its start line this young is still starting, not dead.
const STARTING_MS: u64 = 60 * 1000;
/// The watch passes every minute: an older last pass means it has stopped.
const PASS_STALE_MS: u64 = 3 * 60 * 1000;
const CHECK_EVERY: &str = "PT5M";
const USAGE: &str = "usage: ghorc install|uninstall|doctor [--prefix NAME] [--home DIR] [--pipe NAME] [--alarm-cmd JSON_ARRAY]\n  doctor [--alarm]; uninstall [--force]; install [--herdr PATH] [--migrate-from OLD_HOME]; --prefix names the tasks <NAME>-daemon, <NAME>-check\n  and <NAME>-window (default ghorc); another prefix than ghorc needs --home, --pipe and --alarm-cmd";
/// Tests only: `install` takes a program outside Program Files. An argument, never a variable:
/// the environment of a task of the owner cannot turn it on, and only another prefix than
/// `ghorc` takes it.
pub const TEST_EXE_ANYWHERE: &str = "--test-exe-anywhere";

pub fn main(args: &[String]) -> i32 {
    let Some((verb, rest)) = args.split_first() else {
        eprintln!("{USAGE}");
        return 2;
    };
    // Before anything is read or changed: `install` and `uninstall` are for an administrator.
    if matches!(verb.as_str(), "install" | "uninstall") && !crate::elev::elevated() {
        eprintln!("ghorc {verb}: {}", crate::elev::NEED_ADMIN);
        return 1;
    }
    // What they make (the state directory, the copy of herdr, the files of the tasks) is owned
    // by Administrators, also from a terminal of Git Bash.
    if matches!(verb.as_str(), "install" | "uninstall")
        && let Err(m) = crate::elev::own_or_refuse(&format!("ghorc {verb}"))
    {
        eprintln!("{m}");
        return 1;
    }
    let (mut prefix, mut alarm, mut force) = ("ghorc".to_string(), false, false);
    let (mut anywhere, mut herdr, mut from) = (false, None, None);
    let (mut passed, mut it) = (Vec::new(), rest.iter());
    while let Some(a) = it.next() {
        match a.as_str() {
            "--alarm" if verb == "doctor" => alarm = true,
            "--force" if verb == "uninstall" => force = true,
            TEST_EXE_ANYWHERE if verb == "install" => anywhere = true,
            "--herdr" if verb == "install" => herdr = Some(it.next().cloned().unwrap_or_default()),
            "--migrate-from" if verb == "install" => {
                from = Some(it.next().cloned().unwrap_or_default());
            }
            "--prefix" => prefix = it.next().cloned().unwrap_or_default(),
            _ => passed.push(a.clone()),
        }
    }
    let options = ServerOptions::parse(&passed);
    let (Ok(o), false) = (options, prefix.is_empty()) else {
        eprintln!("ghorc {verb}: bad options\n{USAGE}");
        return 2;
    };
    let result = match verb.as_str() {
        "install" => install(
            &prefix,
            &passed,
            &o,
            anywhere,
            herdr.as_deref(),
            from.as_deref(),
        )
        .inspect(|()| {
            if let Some(warning) = no_alarm_warning(&o) {
                eprintln!("ghorc install: {warning}");
            }
        }),
        "uninstall" => {
            let named = passed.iter().any(|a| a == "--pipe");
            uninstall(named.then_some(&o.pipe), &prefix, force)
        }
        "doctor" if alarm => check_alarm(&o, &prefix),
        "doctor" => doctor(&o, &prefix),
        _ => Err(USAGE.to_string()),
    };
    match result {
        Ok(()) => 0,
        Err(m) => {
            eprintln!("ghorc {verb}: {m}");
            1
        }
    }
}

/// What `install` says when the service it registers has no way to tell of a stall.
pub fn no_alarm_warning(o: &ServerOptions) -> Option<&'static str> {
    let none = o.alarm_cmd.as_ref().is_some_and(Vec::is_empty);
    none.then_some("WARNING: NO ALARM COMMAND: a stall will be told to nobody; pass --alarm-cmd")
}

fn tasks(prefix: &str) -> [String; 3] {
    [
        format!("{prefix}-daemon"),
        format!("{prefix}-check"),
        format!("{prefix}-window"),
    ]
}

/// `schtasks.exe` of the system directory, by API: never one of PATH or beside this program.
pub(crate) fn schtasks_exe() -> PathBuf {
    crate::elev::system_root()
        .join("System32")
        .join("schtasks.exe")
}

fn schtasks(args: &[&str]) -> Result<String, String> {
    let out = Command::new(schtasks_exe())
        .args(args)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("schtasks cannot be started: {e}"))?;
    let text = String::from_utf8_lossy(&[&out.stdout[..], &out.stderr[..]].concat()).to_string();
    match out.status.success() {
        true => Ok(text),
        false => Err(format!(
            "schtasks {}: {}",
            args.first().unwrap_or(&""),
            text.lines().next().unwrap_or("")
        )),
    }
}

fn exists(task: &str) -> bool {
    schtasks(&["/query", "/tn", task]).is_ok()
}

/// One argument as the command line of Windows reads it back.
pub(crate) fn quote_arg(s: &str) -> String {
    if !s.is_empty() && !s.contains([' ', '\t', '"']) {
        return s.to_string();
    }
    let (mut out, mut slashes) = (String::from("\""), 0);
    for c in s.chars() {
        match c {
            '\\' => slashes += 1,
            '"' => out += &"\\".repeat(std::mem::take(&mut slashes) + 1),
            _ => slashes = 0,
        }
        out.push(c);
    }
    out + &"\\".repeat(slashes) + "\""
}

/// The arguments of a command line that `quote_arg` made: backslashes count only before a quote.
fn split_args(line: &str) -> Vec<String> {
    let (mut words, mut word, mut slashes, mut quoted) = (Vec::new(), None::<String>, 0, false);
    // The last space ends the last word.
    for c in line.chars().chain([' ']) {
        if c == '\\' {
            slashes += 1;
            continue;
        }
        let kept = if c == '"' { slashes / 2 } else { slashes };
        if kept > 0 || c == '"' {
            *word.get_or_insert_default() += &"\\".repeat(kept);
        }
        match c {
            '"' if slashes % 2 == 0 => quoted = !quoted,
            ' ' | '\t' if !quoted => words.extend(word.take()),
            _ => word.get_or_insert_default().push(c),
        }
        slashes = 0;
    }
    words
}

fn xml(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// The definition of one task: `trigger` is the XML of its triggers, `restart` adds the restart
/// after a failure (one instance at a time, no time limit, no stop on the battery in both).
fn task_xml(user: &str, trigger: &str, restart: bool, exe: &Path, args: &[String]) -> String {
    // It fires only when the program could not start, not on its exit code (the check restarts).
    let restart = match restart {
        true => "<RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>",
        false => "",
    };
    let args = args.iter().map(|a| quote_arg(a)).collect::<Vec<_>>();
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-16\"?>\n<Task version=\"1.2\" xmlns=\"http://schemas.microsoft.com/windows/2004/02/mit/task\">\
<Triggers>{trigger}</Triggers>\
<Principals><Principal id=\"Author\"><UserId>{u}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>HighestAvailable</RunLevel></Principal></Principals>\
<Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>\
<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><AllowStartOnDemand>true</AllowStartOnDemand><StartWhenAvailable>true</StartWhenAvailable>\
<Enabled>true</Enabled><ExecutionTimeLimit>PT0S</ExecutionTimeLimit>{restart}</Settings>\
<Actions Context=\"Author\"><Exec><Command>{c}</Command><Arguments>{a}</Arguments></Exec></Actions></Task>",
        u = xml(user),
        c = xml(&exe.to_string_lossy()),
        a = xml(&args.join(" "))
    )
}

/// Registers `task` from `text`. The file is written into the state directory `home`, which only
/// an administrator writes: in `%TEMP%` another process could swap it between write and read.
fn register(task: &str, text: &str, home: &Path) -> Result<(), String> {
    let file = home.join(format!("{task}-{}.xml", std::process::id()));
    let mut bytes = vec![0xff, 0xfe];
    bytes.extend(text.encode_utf16().flat_map(u16::to_le_bytes));
    std::fs::write(&file, bytes).map_err(|e| format!("cannot write the task file: {e}"))?;
    // What `schtasks` reads must be the file of an administrator.
    if let Err(e) = crate::daemon::acl::check_file_owner(&file) {
        let _ = std::fs::remove_file(&file);
        return Err(e);
    }
    let made = schtasks(&[
        "/create",
        "/tn",
        task,
        "/xml",
        &file.to_string_lossy(),
        "/f",
    ]);
    let _ = std::fs::remove_file(&file);
    made.map(|_| ())
}

/// `--home`, `--pipe` and `--alarm-cmd` of `passed`, with their values, for the check task.
fn check_args(prefix: &str, passed: &[String]) -> Vec<String> {
    let mut out = ["doctor", "--alarm", "--prefix", prefix]
        .map(String::from)
        .to_vec();
    for pair in passed.chunks(2) {
        if matches!(pair[0].as_str(), "--home" | "--pipe" | "--alarm-cmd") {
            out.extend(pair.iter().cloned());
        }
    }
    out
}

/// The directory of an installed plugin is `.../plugins/cache/...` under any root (also a moved
/// `CLAUDE_CONFIG_DIR`). An update removes it, so no task may name a program in it.
pub(crate) fn in_plugin_cache(exe: &Path) -> bool {
    let names: Vec<_> = exe
        .components()
        .map(|c| c.as_os_str().to_ascii_lowercase())
        .collect();
    names
        .windows(2)
        .any(|w| w[0] == "plugins" && w[1] == "cache")
}

/// Makes the state directory, owned by Administrators and protected from the first moment; the
/// default one with `C:\ProgramData\ghorc` above it (`acl::make_default_home`).
fn make_home(o: &ServerOptions) -> Result<(), String> {
    match (o.home_named, o.home.parent()) {
        (false, Some(root)) => crate::daemon::acl::make_default_home(root, &o.home),
        _ => crate::daemon::acl::make_named_home(&o.home),
    }
}

/// SHA-256 of `data`, as hex.
fn sha256_hex(data: &[u8]) -> String {
    use windows_sys::Win32::Security::Cryptography::{BCRYPT_SHA256_ALG_HANDLE, BCryptHash};
    let mut out = [0u8; 32];
    // SAFETY: the pseudo handle of SHA-256, no key, buffers of the sizes given.
    unsafe {
        BCryptHash(
            BCRYPT_SHA256_ALG_HANDLE,
            std::ptr::null(),
            0,
            data.as_ptr(),
            data.len() as u32,
            out.as_mut_ptr(),
            out.len() as u32,
        )
    };
    out.iter().map(|b| format!("{b:02x}")).collect()
}

/// The `herdr.exe` of the PATH of this terminal (of an administrator).
fn herdr_in_path() -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|d| d.join("herdr.exe"))
        .find(|p| p.is_file())
}

/// Copies the herdr client to `<Program Files>\ghorc\herdr\herdr.exe`, the one the service
/// calls; prints its source, its place and its SHA-256.
fn copy_herdr(from: Option<&str>) -> Result<(), String> {
    let from = match from {
        Some(p) => PathBuf::from(p),
        None => herdr_in_path().ok_or("no herdr.exe in PATH: pass --herdr PATH")?,
    };
    // The copy is trusted from now on: say so when its source lies where a process without
    // elevation writes (the usual `~\.herdr`), so that the owner compares the SHA-256.
    let source = from.parent().unwrap_or(Path::new(""));
    if let Err(why) = crate::daemon::acl::check_programs(source) {
        eprintln!(
            "ghorc install: warning: the source of herdr is not written by administrators only ({why}); compare the SHA-256 below with the release of herdr"
        );
    }
    let to = crate::elev::herdr_copy().map_err(|e| format!("Program Files: {e}"))?;
    let bytes = std::fs::read(&from).map_err(|e| format!("{}: {e}", from.display()))?;
    std::fs::create_dir_all(to.parent().unwrap_or(&to)).map_err(|e| format!("{e}"))?;
    std::fs::write(&to, &bytes).map_err(|e| format!("{}: {e}", to.display()))?;
    // The service runs the copy with the highest rights: owned and written by administrators.
    crate::daemon::acl::check_trusted_program(&to)?;
    println!(
        "herdr: {} -> {} sha256 {}",
        from.display(),
        to.display(),
        sha256_hex(&bytes)
    );
    Ok(())
}

/// A test prefix must not reach the real home: its alarm command is the real Telegram one. The
/// names of tasks are compared without case, so `GHORC` is `ghorc`.
fn check_prefix(prefix: &str, passed: &[String], anywhere: bool) -> Result<(), String> {
    let own = prefix.eq_ignore_ascii_case("ghorc");
    let flags = ["--home", "--pipe", "--alarm-cmd"];
    if !own && !flags.iter().all(|f| passed.chunks(2).any(|p| p[0] == *f)) {
        return Err(format!("prefix {prefix} needs {}", flags.join(", ")));
    }
    if anywhere && own {
        return Err(format!("{TEST_EXE_ANYWHERE} is for a test prefix only"));
    }
    Ok(())
}

/// Registers the tasks; again and again without an error and without a second copy (`/f`).
/// Without elevation `main` has refused before. The programs must lie under Program Files
/// (`anywhere`: a test prefix, by the argument `TEST_EXE_ANYWHERE`).
fn install(
    prefix: &str,
    passed: &[String],
    o: &ServerOptions,
    anywhere: bool,
    herdr: Option<&str>,
    from: Option<&str>,
) -> Result<(), String> {
    check_prefix(prefix, passed, anywhere)?;
    let exe = std::env::current_exe().map_err(|e| format!("own path: {e}"))?;
    // Also where a junction leads.
    let real = exe.canonicalize().unwrap_or_else(|_| exe.clone());
    if in_plugin_cache(&exe) || in_plugin_cache(&real) {
        return Err(format!(
            "{} is in the plugin cache, which an update removes; run the ghorc installer, then \"C:\\Program Files\\ghorc\\ghorc.exe\" install",
            exe.display()
        ));
    }
    if !anywhere && !crate::elev::under_program_files(&real) {
        return Err(format!(
            "{} is not under Program Files, where only an administrator writes: run the ghorc installer",
            exe.display()
        ));
    }
    // Under Program Files is not enough: a folder there may be open to writing.
    if !anywhere && let Some(dir) = real.parent() {
        crate::daemon::acl::check_programs(dir)?;
    }
    let exe = exe.with_file_name("ghorcd.exe");
    if !exe.exists() {
        return Err(format!("{} is not beside this program", exe.display()));
    }
    make_home(o)?;
    // Before the tasks are registered: the service does not start on a half-filled directory.
    if let Some(from) = from {
        crate::daemon::migrate::run(Path::new(from), &o.home)?;
    }
    match prefix {
        "ghorc" => copy_herdr(herdr).unwrap_or_else(|e| {
            eprintln!("ghorc install: warning: no copy of herdr ({e}): the service will raise herdr_unverified")
        }),
        _ => println!("herdr: not copied for a test prefix"),
    }
    let user = crate::elev::user_id().map_err(|e| format!("the account: {e}"))?;
    let logon = format!(
        "<LogonTrigger><Enabled>true</Enabled><UserId>{}</UserId></LogonTrigger>",
        xml(&user)
    );
    // A start in the past, local time: the repetition runs on the grid of 5 minutes from it.
    let every = format!(
        "<TimeTrigger><Repetition><Interval>{CHECK_EVERY}</Interval></Repetition><StartBoundary>2000-01-01T00:00:00</StartBoundary><Enabled>true</Enabled></TimeTrigger>"
    );
    let [daemon, check, window] = tasks(prefix);
    register(
        &daemon,
        &task_xml(&user, &logon, true, &exe, passed),
        &o.home,
    )?;
    register(
        &check,
        &task_xml(&user, &every, false, &exe, &check_args(prefix, passed)),
        &o.home,
    )?;
    let app = exe.with_file_name("ghorc-app.exe");
    if app.is_file() {
        let tray = ["--tray".to_string()];
        register(
            &window,
            &task_xml(&user, &logon, false, &app, &tray),
            &o.home,
        )?;
        println!("installed {daemon}, {check} and {window}");
    } else {
        println!(
            "installed {daemon} and {check}; no {} for {window}",
            app.display()
        );
    }
    if let Some(from) = from {
        println!(
            "{}",
            hooks_line(Path::new(from), &exe.with_file_name("ghorc.exe"))
        );
    }
    Ok(())
}

/// What the owner changes in the hooks after a migration: the path of the old program (the
/// installer of 2.1 put it beside the old state directory) for the new one, as JSON writes them.
fn hooks_line(from: &Path, new: &Path) -> String {
    let old = from
        .parent()
        .unwrap_or(from)
        .join(r"Programs\ghorc-app\ghorc.exe");
    let json = |p: &Path| p.display().to_string().replace('\\', r"\\");
    format!(
        "hooks: in %USERPROFILE%\\.claude\\settings.json replace {} with {} in every hook (ghorc does not change the file)",
        json(&old),
        json(new)
    )
}

/// The program of a task and its arguments, as `register` wrote them.
pub(crate) fn task_exec(task: &str) -> Result<(String, Vec<String>), String> {
    let text = schtasks(&["/query", "/xml", "/tn", task])?;
    let Some((_, exec)) = text.split_once("<Exec>") else {
        return Err(format!("the definition of the task {task} cannot be read"));
    };
    let field = |tag: &str| {
        let value = exec.split_once(&format!("<{tag}>")).map_or("", |(_, a)| a);
        let value = value
            .split_once(&format!("</{tag}>"))
            .map_or("", |(a, _)| a);
        // Back from `xml`.
        let value = value.replace("&quot;", "\"").replace("&lt;", "<");
        value.replace("&gt;", ">").replace("&amp;", "&")
    };
    Ok((field("Command"), split_args(&field("Arguments"))))
}

/// The `--pipe` of the daemon task, where its service listens; without one, the default.
fn task_pipe(task: &str) -> Result<String, String> {
    let mut words = task_exec(task)?.1.into_iter();
    if !words.any(|w| w == "--pipe") {
        return Ok(transport::own_pipe_name());
    }
    let pipe = words.next().unwrap_or_default();
    // The console code page of `schtasks` does not keep every character.
    match pipe.is_ascii() {
        true => Ok(pipe),
        false => Err(format!("the pipe of {task} cannot be read; pass --pipe")),
    }
}

/// Stops the service on `pipe` from taking attempts, unless it has some: then nothing is changed.
/// Asked again after the `drain`, for an attempt that came in between.
fn drain_idle(pipe: &str) -> Result<(), String> {
    let ask = |cmd: &str| {
        ask(pipe, cmd, json!({}))
            .map_err(|e| format!("no answer on {pipe} ({e}); --force ends the service"))
    };
    for drained in [false, true] {
        // Nothing listens: no service.
        let Some(status) = ask("status")? else {
            break;
        };
        let n = |k: &str| status["runs"][k].as_u64().unwrap_or(0);
        let busy = n("starting") + n("running");
        if busy > 0 {
            let now = ["", ", takes no new ones now"][usize::from(drained)];
            return Err(format!(
                "the service has {busy} attempt(s) in flight{now}; --force ends them"
            ));
        }
        if !drained {
            ask("drain")?;
        }
    }
    Ok(())
}

/// Removes both tasks (one that is not there is not an error) and ends the service with its task,
/// but not one with attempts in flight or one that does not answer, unless `force`; the data stays.
/// `pipe` is the one named by the caller; else the daemon task says where its service is.
fn uninstall(pipe: Option<&String>, prefix: &str, force: bool) -> Result<(), String> {
    let found: Vec<String> = tasks(prefix).into_iter().filter(|t| exists(t)).collect();
    let [daemon, _, _] = tasks(prefix);
    if found.contains(&daemon) && !force {
        drain_idle(&pipe.cloned().map_or_else(|| task_pipe(&daemon), Ok)?)?;
    }
    for task in &found {
        let _ = schtasks(&["/end", "/tn", task]);
        schtasks(&["/delete", "/tn", task, "/f"])?;
    }
    match found.is_empty() {
        true => println!("nothing to remove"),
        false => println!("removed {}", found.join(" and ")),
    }
    Ok(())
}

/// One request to the service on `pipe`: its result, or `None` when nothing listens there.
pub(crate) fn ask(pipe: &str, cmd: &str, args: Value) -> Result<Option<Value>, String> {
    let req = json!({"proto": PROTO, "id": "doctor", "cmd": cmd, "args": args});
    let wait = (Duration::from_secs(2), Duration::from_secs(5));
    let frame = match transport::call_with(pipe, req.to_string().as_bytes(), wait.0, wait.1) {
        Err(CallError::NoDaemon) => return Ok(None),
        Err(CallError::Denied) => return Err(CallError::Denied.to_string()),
        answer => answer.map_err(|e| e.to_string())?,
    };
    let v: Value = serde_json::from_slice(&frame).map_err(|_| "answer is not JSON")?;
    match v["ok"] == true {
        true => Ok(Some(v["result"].clone())),
        false => Err(format!("{cmd}: {}", v["error"]["code"])),
    }
}

/// `hello` and `status` of the service: its crashes in 24 hours and, for a service of another
/// build, what to say of it.
fn probe(pipe: &str) -> Result<Probed, String> {
    let get = |cmd| ask(pipe, cmd, json!({}))?.ok_or_else(|| CallError::NoDaemon.to_string());
    let other = crate::version_note(&get("hello")?);
    Ok(probed(&get("status")?, other))
}

fn probed(status: &Value, other: Option<String>) -> Probed {
    let time = |v: &Value| v.as_str().and_then(parse_rfc3339);
    Probed {
        crashes: status["daemon"]["restarts_24h"].as_u64().unwrap_or(0),
        other,
        started_ms: time(&status["daemon"]["started_at"]),
        last_pass_ms: time(&status["watch"]["last_pass_at"]),
    }
}

/// What `probe` asks the service.
struct Probed {
    crashes: u64,
    /// The service is of another build.
    other: Option<String>,
    /// When it started.
    started_ms: Option<u64>,
    /// The last watch pass (protocol 4.18).
    last_pass_ms: Option<u64>,
}

/// Whether the watch of a service that started at `started_ms` is not passing any more. One that
/// has just started has had no time for a pass. A time that is not known counts as old.
fn pass_stale(now: u64, last_pass_ms: Option<u64>, started_ms: Option<u64>) -> bool {
    let late = |at: u64| now.saturating_sub(at) > PASS_STALE_MS;
    last_pass_ms.is_none_or(late) && started_ms.is_none_or(late)
}

/// The lines of the log of the service (it holds no secrets), the cut-off part (`service.log.1`)
/// first, so that a start line survives one cut.
fn log_lines(home: &Path) -> Vec<String> {
    let read = |f| std::fs::read_to_string(home.join(f)).unwrap_or_default();
    let parts = ["service.log.1", "service.log"].map(read);
    parts
        .iter()
        .flat_map(|t| t.lines())
        .map(str::to_string)
        .collect()
}

/// Where the last start of the service begins in `lines`.
fn last_start(lines: &[String]) -> Option<usize> {
    lines.iter().rposition(|l| l.contains(" start pid="))
}

/// The warnings the service wrote at its last start.
fn warnings(home: &Path) -> Vec<String> {
    let lines = log_lines(home);
    lines[last_start(&lines).unwrap_or(0)..]
        .iter()
        .filter_map(|l| l.split_once(" warning: "))
        .map(|(_, w)| w.to_string())
        .collect()
}

fn doctor(o: &ServerOptions, prefix: &str) -> Result<(), String> {
    let mut bad: Vec<String> = Vec::new();
    let mut line = |ok: bool, text: String| {
        println!("{} {text}", if ok { "ok  " } else { "FAIL" });
        if !ok {
            bad.push(text);
        }
    };
    match probe(&o.pipe) {
        Ok(Probed {
            crashes: n, other, ..
        }) => {
            line(
                n == 0,
                format!("the service on {} answers; {n} crashes in 24 h", o.pipe),
            );
            if let Some(note) = other {
                line(false, note);
            }
        }
        Err(e) => line(
            false,
            format!("the service on {} does not answer: {e}", o.pipe),
        ),
    }
    for task in tasks(prefix) {
        match schtasks(&["/query", "/xml", "/tn", &task]) {
            Ok(text) => line(
                text.contains("<RunLevel>HighestAvailable</RunLevel>"),
                format!("task {task} runs with the highest rights"),
            ),
            Err(_) => line(false, format!("task {task}")),
        }
    }
    let root = o.home.parent().filter(|_| !o.home_named);
    let home = crate::daemon::acl::check_home(root, &o.home);
    line(
        home.is_ok(),
        format!(
            "state directory {}: {}",
            o.home.display(),
            home.err().unwrap_or("Administrators only".into())
        ),
    );
    let own = std::env::current_exe().unwrap_or_default();
    let dir = own.parent().unwrap_or(Path::new(""));
    let programs = crate::daemon::acl::check_programs(dir);
    line(
        programs.is_ok() && crate::elev::under_program_files(dir),
        format!(
            "programs {}: {}",
            dir.display(),
            programs
                .err()
                .unwrap_or("written by administrators only".into())
        ),
    );
    let herdr = crate::elev::herdr_copy().unwrap_or_default();
    let trusted = crate::daemon::acl::check_trusted_program(&herdr);
    line(
        herdr.is_file() && trusted.is_ok(),
        format!(
            "copy of herdr {}{}",
            herdr.display(),
            trusted.err().map(|e| format!(": {e}")).unwrap_or_default()
        ),
    );
    for file in ["telegram-token.txt", "telegram-chat-id.txt"] {
        line(
            o.home.join(file).is_file(),
            format!("{file} is in the state directory"),
        );
    }
    // The database and the token: owned by Administrators or SYSTEM, else the service refuses.
    if let Err(e) = crate::daemon::acl::check_trusted_files(&o.home) {
        line(false, e);
    }
    for w in warnings(&o.home) {
        line(false, format!("service warning: {w}"));
    }
    bad.first().map_or(Ok(()), |first| Err(first.clone()))
}

/// The alarm command with the alert on stdin, as the service calls it (`alarm::start_command`);
/// its exit code, or an error. The files of the command lie in the state directory only (not in
/// `%TEMP%`, which a process without elevation writes).
fn call_alarm(o: &ServerOptions, kind: &str, why: &str) -> Result<(), String> {
    let alert = json!({"kind": kind, "project": "", "message": why,
                       "since": rfc3339(now_ms()), "count": 1});
    let cmd = o.alarm_cmd.clone();
    let cmd = cmd.unwrap_or_else(|| default_alarm_cmd(&o.home));
    if cmd.is_empty() {
        return Err("no alarm command: pass --alarm-cmd".into());
    }
    let daemon = crate::elev::trusted_env(&std::env::vars().collect::<Vec<_>>());
    let env = run::build_env(None, "ghorc", "doctor", &daemon);
    let dir = o.home.join("alarm");
    let (ended, files) =
        alarm::start_command(&cmd, &dir, "doctor", &alert, &env, alarm::COMMAND_S)?;
    let end = Instant::now() + Duration::from_secs(alarm::COMMAND_S + 10);
    let done = loop {
        let s = ended.snapshot();
        if s.finished || Instant::now() > end {
            break s;
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    files.iter().for_each(|f| drop(std::fs::remove_file(f)));
    match done.exit_code {
        Some(0) => Ok(()),
        c => Err(format!("the alarm command ended with {c:?}")),
    }
}

/// What the check rings for, and the number of crashes it tells; `None`: alive and calm, or down
/// for a reason. The times of a service that answers come from the service only: its log rotates,
/// and the start line goes with it.
fn cause(
    now: u64,
    lines: &[String],
    probe: Result<Probed, String>,
) -> Option<(&'static str, String, u64)> {
    match probe {
        Err(e) => {
            let drained = lines.last().is_some_and(|l| l.ends_with(" stop Drained"));
            let young = last_start(lines)
                .and_then(|i| lines[i].split_once(' '))
                .and_then(|(t, _)| parse_rfc3339(t))
                .is_some_and(|t| now.saturating_sub(t) < STARTING_MS);
            let why = format!("the ghorc service does not answer: {e}");
            (!drained && !young).then_some(("daemon_down", why, 0))
        }
        // The service answers, and nothing watches: that comes before the crashes.
        Ok(p) if pass_stale(now, p.last_pass_ms, p.started_ms) => {
            let why = format!(
                "the ghorc service has made no watch pass for {} min",
                PASS_STALE_MS / 60_000
            );
            // Not a number of crashes that was told: those are still to say.
            Some(("watch_stale", why, 0))
        }
        Ok(p) if p.crashes > 0 => {
            let why = format!(
                "the ghorc service crashed {} time(s) in 24 hours",
                p.crashes
            );
            Some(("daemon_restarts", why, p.crashes))
        }
        Ok(_) => None,
    }
}

/// From the task of the check: nothing while the service is alive and calm; else the alarm
/// command, once an hour at most (crashes: once per growth of their number). Silent
/// too: a service that is starting (its last start line is younger than a minute, whatever it wrote
/// after it) and one that ended
/// by a `drain`, which is a decision. The scheduler restarts a task only when it cannot start it,
/// not when it ends with a failure (checked on this machine), so another dead service is started
/// again from here by running its task.
fn check_alarm(o: &ServerOptions, prefix: &str) -> Result<(), String> {
    // The stamp and the files of the alarm command belong to Administrators, or are not written.
    crate::elev::own_or_refuse("ghorc doctor")?;
    let now = now_ms();
    let lines = log_lines(&o.home);
    let last = lines.last().cloned().unwrap_or_default();
    let Some((kind, why, starts)) = cause(now, &lines, probe(&o.pipe)) else {
        return Ok(());
    };
    if kind == "daemon_down" {
        let _ = schtasks(&["/run", "/tn", &tasks(prefix)[0]]);
    }
    // The stamp: the moment of the last call and the number of crashes it told. A moment in the
    // future (a clock set back, a broken file) is no stamp.
    // Not `doctor-alarm.txt` of 2.0.2: its number counts starts and would silence the crashes.
    let stamp = o.home.join("alarm-stamp.txt");
    let text = std::fs::read_to_string(&stamp).unwrap_or_default();
    let mut fields = text.split_whitespace().map(|t| t.parse::<u64>().ok());
    let at = fields.next().flatten().filter(|at| *at <= now);
    let (age, told) = (at.map(|at| now - at), fields.next().flatten().unwrap_or(0));
    if age.is_some_and(|a| a < ALARM_EVERY_MS)
        || (kind == "daemon_restarts" && age.is_some_and(|a| a < DAY_MS) && starts <= told)
    {
        return Ok(());
    }
    // `install` makes the state directory, not the check: without one there is no stamp, and the
    // alarm is called all the same.
    let home_ok = o.home.is_dir();
    // The moment is written first: a command that hangs or fails is not called again at once.
    if home_ok {
        let _ = std::fs::remove_file(o.home.join("doctor-alarm.txt"));
        let _ = std::fs::write(&stamp, format!("{now} {starts}"));
    }
    let why = match last.is_empty() {
        true => why,
        false => format!("{why}; last line of service.log: {last}"),
    };
    call_alarm(o, kind, &why)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_watch_pass_older_than_3_min_is_stale_unless_the_service_is_young() {
        let now = 1_000_000_000;
        let ago = |s: u64| Some(now - s * 1000);
        assert!(!pass_stale(now, ago(180), ago(3600)));
        assert!(pass_stale(now, ago(181), ago(3600)));
        assert!(pass_stale(now, None, ago(181)));
        assert!(!pass_stale(now, None, ago(100)));
        assert!(!pass_stale(now, ago(9000), ago(10)));
        // A time that is not known is not a fresh one.
        assert!(pass_stale(now, None, None));
        assert!(pass_stale(now, ago(9000), None));
        assert!(!pass_stale(now, ago(10), None));
    }

    #[test]
    fn a_log_with_no_start_line_does_not_hide_a_watch_that_stopped() {
        let now = 1_800_000_000_000;
        let ago = |s: u64| rfc3339(now - s * 1000);
        // The start line has rotated away.
        let lines = [format!("{} req status", ago(1))];
        let rang = |status: Value| cause(now, &lines, Ok(probed(&status, None))).map(|c| c.0);
        let status = |passed: u64| {
            json!({"daemon": {"started_at": ago(90_000)},
                   "watch": {"last_pass_at": ago(passed)}})
        };
        assert_eq!(rang(status(181)), Some("watch_stale"));
        assert_eq!(rang(status(60)), None);
        // A service that says neither time.
        assert_eq!(rang(json!({})), Some("watch_stale"));
    }

    #[test]
    fn arguments_are_quoted_for_the_command_line() {
        assert_eq!(quote_arg("plain"), "plain");
        assert_eq!(quote_arg("a b"), "\"a b\"");
        assert_eq!(quote_arg(r#"["x","y"]"#), r#""[\"x\",\"y\"]""#);
        assert_eq!(quote_arg("C:\\dir with\\"), "\"C:\\dir with\\\\\"");
    }

    #[test]
    fn quoted_arguments_are_read_back() {
        let words = [
            "--pipe",
            r"\\.\pipe\a b\",
            r"\\.\pipe\ab\",
            r#"a "b" c\\"#,
            r#"x\"y"#,
            "",
            "&<>",
        ];
        let line = words.map(quote_arg).join(" ");
        assert_eq!(split_args(&line), words);
    }

    #[test]
    fn only_a_plugin_cache_directory_is_refused() {
        let is = |p: &str| in_plugin_cache(Path::new(p));
        assert!(is(
            r"C:\Users\u\.claude\plugins\cache\ghorc-v2\ghorc\2.0.0\bin\ghorc.exe"
        ));
        assert!(is(r"\\?\D:\moved\Plugins\CACHE\m\ghorc.exe"));
        assert!(!is(
            r"C:\Users\u\AppData\Local\Programs\ghorc-app\ghorc.exe"
        ));
        assert!(!is(r"D:\plugins\ghorc\cache\ghorc.exe"));
        assert!(!is(r"D:\my-plugins\cache\ghorc.exe"));
    }

    /// Plan 2.2: without elevation `install` and `uninstall` change nothing, the state directory
    /// included, and end with 1.
    #[test]
    fn install_and_uninstall_without_elevation_change_nothing() {
        let home = std::env::temp_dir().join(format!("ghorc-noadmin-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let prefix = format!("ghorc-test-noadmin-{}", std::process::id());
        crate::elev::force(Some(false));
        for verb in ["install", "uninstall"] {
            let mut args: Vec<String> = [
                verb,
                "--prefix",
                &prefix,
                "--pipe",
                r"\\.\pipe\ghorc-noadmin",
            ]
            .map(String::from)
            .to_vec();
            args.extend(["--home".into(), home.to_string_lossy().into_owned()]);
            args.extend(["--alarm-cmd".into(), r#"["x"]"#.into()]);
            if verb == "install" {
                args.push(TEST_EXE_ANYWHERE.into());
            }
            assert_eq!(main(&args), 1, "{verb}");
        }
        crate::elev::force(None);
        assert!(!home.exists());
        assert!(!exists(&format!("{prefix}-daemon")));
    }

    /// `--prefix GHORC` names the tasks of `ghorc` (their names have no case): no program
    /// from anywhere for it.
    #[test]
    fn the_own_prefix_in_any_case_takes_no_program_from_anywhere() {
        let passed: Vec<String> = ["--home", "H", "--pipe", "P", "--alarm-cmd", "[]"]
            .map(String::from)
            .to_vec();
        for prefix in ["ghorc", "GHORC", "Ghorc"] {
            assert!(check_prefix(prefix, &passed, true).is_err(), "{prefix}");
            assert!(check_prefix(prefix, &[], false).is_ok(), "{prefix}");
        }
        assert!(check_prefix("ghorc-test", &passed, true).is_ok());
        assert!(check_prefix("ghorc-test", &[], false).is_err());
    }

    #[test]
    fn the_tasks_run_with_the_highest_rights() {
        let text = task_xml("D\\u", "", false, Path::new("x.exe"), &[]);
        assert!(
            text.contains("<RunLevel>HighestAvailable</RunLevel>"),
            "{text}"
        );
        assert!(!text.contains("LeastPrivilege"));
        assert_eq!(tasks("t")[2], "t-window");
    }

    #[test]
    fn the_check_task_gets_only_what_it_uses() {
        let passed: Vec<String> = ["--home", "H", "--slots", "2", "--pipe", "P"]
            .map(String::from)
            .to_vec();
        assert_eq!(
            check_args("x", &passed),
            [
                "doctor", "--alarm", "--prefix", "x", "--home", "H", "--pipe", "P"
            ]
        );
    }

    /// The stamp and the files of the alarm are written as Administrators or not at all.
    #[test]
    fn an_alarm_check_that_cannot_own_its_files_writes_none() {
        let home = std::env::temp_dir().join(format!("ghorc-noowner-{}", std::process::id()));
        std::fs::create_dir_all(&home).unwrap();
        let args: Vec<String> = [
            "--home",
            &home.to_string_lossy(),
            "--pipe",
            r"\\.\pipe\ghorc-noowner",
        ]
        .map(String::from)
        .to_vec();
        let o = ServerOptions::parse(&args).unwrap();
        crate::elev::force(Some(false));
        let r = check_alarm(&o, "ghorc-test-noowner");
        crate::elev::force(None);
        let e = r.unwrap_err();
        assert!(
            e.contains("Administrators the owner") && !e.contains('\n'),
            "{e}"
        );
        assert_eq!(std::fs::read_dir(&home).unwrap().count(), 0);
        let _ = std::fs::remove_dir_all(&home);
    }
}
