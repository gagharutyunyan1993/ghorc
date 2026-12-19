//! `ghorc update` (docs/v2/update.md): the installer that lies beside this program (the plugin's
//! `bin`), or else a newer one of the plugin cache, replaces the installed service and window. It is run from a copy that only administrators write and only with `--yes` and its
//! SHA-256. The service is drained first; its attempts are waited for, never ended. Everything outside the pipe goes through `Step`, so that tests run no installer and no task.

use std::io::Write;
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::os::windows::io::{FromRawHandle, OwnedHandle};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
use std::thread::sleep;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use windows_sys::Win32::Foundation::*;
use windows_sys::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT,
};
use windows_sys::Win32::System::Console::*;
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

use crate::VERSION;
use crate::autostart::{ask, in_plugin_cache, quote_arg, schtasks_exe, task_exec};
use crate::daemon::acl;
use crate::proto::exit;
use crate::transport;

/// How the lines begin that the window reads (`ghorc-app/ui/core/update.js`).
pub const WAITING: &str = "waiting for the attempts: ";
pub const INSTALLING: &str = "installing ghorc ";
pub const BUSY: &str = "another ghorc update is running";
pub const SETUP: &str = "ghorc-setup.exe";
const TASK: &str = "ghorc-daemon";
/// The task of the window (`ghorc install`): it starts the window with the highest rights.
const WINDOW_TASK: &str = "ghorc-window";

/// What the update does outside the pipe.
#[derive(Debug)]
pub enum Step<'a> {
    /// The copy of the installer to run; `true`: there is an installed program, its shortcuts
    /// stay as they are.
    Installer(&'a Path, bool),
    /// The tasks of the installed program with these options of `ghorc install`, then its start.
    Start(&'a [String]),
    /// The window again.
    Window,
}

/// The exit code of a step, or why it could not be started.
pub type Exec<'a> = dyn FnMut(Step) -> Result<i32, String> + 'a;
type Say<'a> = dyn FnMut(String) + 'a;

pub struct Plan {
    /// The version of this program and of the installer beside it.
    pub version: String,
    /// The SHA-256 that follows `--yes` (empty when none does); the installer runs only when its
    /// copy has it.
    pub yes: Option<String>,
    /// The name of the mutex that one update at a time holds.
    pub lock: String,
    pub pipe: String,
    /// The installer as found; written without rights, so it is only copied from.
    pub setup: PathBuf,
    /// The state directory of the service: the copy lies in `update` below it.
    pub home: PathBuf,
    /// `--home` of the service's task: `home` is not the default one.
    pub home_named: bool,
    /// The install directory.
    pub dir: PathBuf,
    /// The options of `ghorc install`, or why those of the present service cannot be read.
    pub options: Result<Vec<String>, String>,
    pub force: bool,
    pub relaunch: bool,
    /// Between two looks at the attempts.
    pub every: Duration,
    /// For a drained service to leave and a started one to answer.
    pub wait: Duration,
}

/// `X.Y.Z` or `X.Y.Z-rc.N` as a key to compare; anything else is not a version.
fn key(v: &str) -> Option<[u32; 4]> {
    let (core, rc) = match v.split_once("-rc.") {
        Some((core, n)) => (core, n.parse().ok()?),
        None => (v, u32::MAX),
    };
    let mut it = core.split('.').map(|n| n.parse::<u32>().ok());
    let key = [it.next()??, it.next()??, it.next()??, rc];
    it.next().is_none().then_some(key)
}

pub fn newer(a: &str, b: &str) -> bool {
    matches!((key(a), key(b)), (Some(a), Some(b)) if a > b)
}

/// Whether `v` keeps the program and the state where 2.2 put them.
fn layout_2_2(v: &str) -> bool {
    key(v).is_some_and(|k| (k[0], k[1]) >= (2, 2))
}

/// Where Claude Code keeps its plugins.
pub fn config_dir() -> PathBuf {
    let home = || Path::new(&std::env::var_os("USERPROFILE").unwrap_or_default()).join(".claude");
    std::env::var_os("CLAUDE_CONFIG_DIR").map_or_else(home, PathBuf::from)
}

/// The newest ghorc plugin of the cache under `config` that carries the installer: its version and
/// its `bin` directory.
pub fn newest(config: &Path) -> Option<(String, PathBuf)> {
    let dirs = |p: PathBuf| std::fs::read_dir(p).into_iter().flatten().flatten();
    dirs(config.join("plugins").join("cache"))
        .flat_map(|market| dirs(market.path().join("ghorc")))
        .filter_map(|found| {
            let name = found.file_name().into_string().ok()?;
            let bin = found.path().join("bin");
            let whole = bin.join(SETUP).is_file() && bin.join("ghorc.exe").is_file();
            whole.then_some((key(&name)?, name, bin))
        })
        .max_by_key(|f| f.0)
        .map(|(_, version, bin)| (version, bin))
}

/// The installer to run and its version: the one beside `exe` is of `version`, its own. The
/// installed program has none beside it and takes the newest of the plugin cache under `config`
/// that is above `version`.
pub fn installer(exe: &Path, version: &str, config: &Path) -> Result<(String, PathBuf), String> {
    let beside = exe.with_file_name(SETUP);
    if beside.is_file() {
        return Ok((version.into(), beside));
    }
    match newest(config).filter(|(found, _)| newer(found, version)) {
        Some((found, bin)) => Ok((found, bin.join(SETUP))),
        None => Err(format!(
            "no installer newer than {version} in {}: update the ghorc plugin in Claude Code, then run this again",
            config.join("plugins").join("cache").display()
        )),
    }
}

/// Windows lets a running program be renamed but not written. `exe` moves aside and a copy that
/// nothing runs takes its name: the installer stops the service with it and replaces it.
pub fn step_aside(exe: &Path) -> std::io::Result<()> {
    let mut name = exe.file_name().unwrap_or_default().to_os_string();
    name.push(".old-");
    let prefix = name.to_string_lossy().into_owned();
    // What earlier updates left; one that still runs stays.
    let beside = exe.parent().map(std::fs::read_dir).transpose()?;
    for entry in beside.into_iter().flatten().flatten() {
        if entry.file_name().to_string_lossy().starts_with(&prefix) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
    name.push(std::process::id().to_string());
    let old = exe.with_file_name(name);
    std::fs::rename(exe, &old)?;
    std::fs::copy(&old, exe).map(drop).inspect_err(|_| {
        let _ = std::fs::rename(&old, exe);
    })
}

/// Copies the installer to `<home>\update`, which only administrators write, in place of an
/// earlier copy. Its source is not opened again: the copy is what is summed and run.
fn take(p: &Plan) -> Result<PathBuf, String> {
    match (p.home_named, p.home.parent()) {
        (false, Some(root)) => acl::make_default_home(root, &p.home)?,
        _ => acl::make_named_home(&p.home)?,
    }
    let dir = p.home.join("update");
    acl::make_named_home(&dir)?;
    let from = |e: std::io::Error| format!("{}: {e}", p.setup.display());
    let mut source = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(&p.setup)
        .map_err(from)?;
    let meta = source.metadata().map_err(from)?;
    if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 || !meta.is_file() {
        let setup = p.setup.display();
        return Err(format!("{setup} is a link (reparse point) or not a file"));
    }
    let copy = dir.join(SETUP);
    let to = |e: std::io::Error| format!("{}: {e}", copy.display());
    match std::fs::remove_file(&copy) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(to(e)),
        _ => {}
    }
    // `create_new`: nothing that lies there is written through.
    let mut made = std::fs::File::create_new(&copy).map_err(to)?;
    std::io::copy(&mut source, &mut made).map_err(to)?;
    Ok(copy)
}

/// What Ctrl+C says: empty until there is something that cannot be undone.
static NOTE: Mutex<String> = Mutex::new(String::new());
/// Above zero from the start of the installer to the start of the service: Ctrl+C is ignored.
static DEAF: AtomicUsize = AtomicUsize::new(0);

/// The mutex of the name, unless somebody has it; it lives as long as its handle.
fn only_one(name: &str) -> Option<OwnedHandle> {
    // The descriptor of the pipe: a process without elevation cannot hold it.
    let made = crate::pipe::service_mutex(name)?;
    // SAFETY: the handle was just made and is owned here.
    Some(unsafe { OwnedHandle::from_raw_handle(made) })
}

fn note(text: &str) {
    *NOTE.lock().unwrap_or_else(|e| e.into_inner()) = text.to_string();
}

fn hello(pipe: &str) -> Result<Option<Value>, String> {
    ask(pipe, "hello", json!({}))
}

/// Until no attempt is starting or running. There is no time limit: they are never ended.
fn wait_attempts(p: &Plan, sum: &str, say: &mut Say) {
    let states = json!({"states": ["starting", "running"]});
    let exe = std::env::current_exe().unwrap_or_default();
    let again = format!("to continue: \"{}\" update --yes {sum}", exe.display());
    // Said before the first `list`, so that Ctrl+C has something to say from the `drain` on.
    let mut line = "waiting for the attempts of the drained service".to_string();
    let mut pause = Duration::ZERO;
    loop {
        note(&format!("the service is drained for good; {line}\n{again}"));
        say(line);
        sleep(pause);
        pause = p.every;
        line = match ask(&p.pipe, "list", states.clone()) {
            // The drained service has left: nothing of it runs.
            Ok(None) => return,
            Ok(Some(list)) => {
                let name = |r: &Value| format!("{}/{}", text(&r["project"]), text(&r["task"]));
                let names = list["runs"].as_array().into_iter().flatten();
                let names = names.map(name).collect::<Vec<_>>().join(", ");
                if names.is_empty() {
                    return;
                }
                format!("{WAITING}{names}")
            }
            Err(e) => format!("waiting: the service does not answer: {e}"),
        };
    }
}

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or("?")
}

/// The `hello` of the service once it is what `wanted` says, or the last one when `wait` is over.
fn hello_until(p: &Plan, wanted: impl Fn(Option<&Value>) -> bool) -> Option<Value> {
    let end = Instant::now() + p.wait;
    loop {
        let found = hello(&p.pipe).ok().flatten();
        if wanted(found.as_ref()) || Instant::now() >= end {
            return found;
        }
        sleep(p.every.min(Duration::from_millis(500)));
    }
}

fn running(h: Option<&Value>) -> bool {
    h.is_some_and(|h| h["state"] == "running")
}

/// Registers the service of the installed program, starts it and waits for its `hello`.
fn start(p: &Plan, options: &[String], exec: &mut Exec, say: &mut Say) -> Option<Value> {
    match exec(Step::Start(options)) {
        Ok(0) => {}
        Ok(code) => say(format!("the start of the service ended with code {code}")),
        Err(e) => say(e),
    }
    hello_until(p, running).filter(|h| running(Some(h)))
}

/// After a failed installer: the service that is there, started again if it does not serve.
fn restore(p: &Plan, setup: &Path, code: i32, options: &[String], exec: &mut Exec, say: &mut Say) {
    // A drained service leaves by itself; its task cannot be started before that.
    let found = hello_until(p, |h| h.is_none_or(|h| h["state"] != "draining"));
    let back = found.filter(|h| running(Some(h)));
    let back = back.or_else(|| start(p, options, exec, say));
    let setup = setup.display();
    say(match back {
        Some(h) => format!("the service {} answers", text(&h["daemon_version"])),
        None if code == 3 => format!("after its attempts: schtasks /run /tn {TASK}"),
        None => format!("no service: run {setup} again, see docs/v2/update.md"),
    });
}

fn refused(say: &mut Say, code: i32, why: String) -> i32 {
    say(format!("not updated: {why}"));
    code
}

/// The commands that finish an update whose installer has removed the tasks.
fn by_hand(p: &Plan, options: &[String]) -> String {
    let exe = p.dir.join("ghorc.exe");
    let args: Vec<_> = options.iter().map(|o| quote_arg(o)).collect();
    let (exe, args) = (exe.display(), args.join(" "));
    format!("\"{exe}\" install {args}\nschtasks /run /tn {TASK}")
}

/// The whole update; returns the exit code.
pub fn run(p: &Plan, exec: &mut Exec, say: &mut Say) -> i32 {
    let Some(_one) = only_one(&p.lock) else {
        say(BUSY.into());
        return exit::LATER;
    };
    let service = match hello(&p.pipe) {
        Ok(service) => service,
        Err(e) => return refused(say, exit::LATER, format!("no answer: {e}")),
    };
    let old = service.as_ref().map(|h| text(&h["daemon_version"]));
    let old = old.unwrap_or("none");
    let version = p.version.as_str();
    if old == version {
        let leaves = service.as_ref().is_some_and(|h| h["state"] == "draining");
        say(if leaves {
            format!(
                "the service {version} is drained and leaves after its attempts; then run `schtasks /run /tn {TASK}`"
            )
        } else {
            format!("the service is already {version}")
        });
        return exit::OK;
    }
    // The database of 2.2 is not carried back: `--force` does not help here.
    if layout_2_2(old) && !layout_2_2(version) {
        let why = format!(
            "{version} keeps its files elsewhere than {old}: see the rollback to 2.1.0 in docs/v2/update.md"
        );
        return refused(say, exit::FAILED, why);
    }
    if newer(old, version) && !p.force {
        let why = format!("{old} is newer than {version}; --force goes back");
        return refused(say, exit::FAILED, why);
    }
    if !p.setup.is_file() {
        let why = format!("no {}: run the plugin's bin\\ghorc.exe", p.setup.display());
        return refused(say, exit::FAILED, why);
    }
    let options = match &p.options {
        Ok(options) => options,
        Err(e) => return refused(say, exit::FAILED, e.clone()),
    };
    // It lies where no rights are needed to write it and carries no signature: copied where
    // they are, and the copy is shown, compared and run.
    let setup = match take(p) {
        Ok(setup) => setup,
        Err(e) => return refused(say, exit::FAILED, e),
    };
    let sum = std::fs::File::open(&setup).and_then(crate::run::sha256);
    let sum = match sum {
        Ok(sum) => sum,
        Err(e) => return refused(say, exit::FAILED, format!("{}: {e}", setup.display())),
    };
    say(format!("installer: {} sha256 {sum}", p.setup.display()));
    say(format!("copy to run: {}", setup.display()));
    if !p.yes.as_ref().is_some_and(|y| y.eq_ignore_ascii_case(&sum)) {
        let why = "compare this sum with SHA256SUMS.txt of the release, then run the command \
                   again with --yes <sha256>";
        return refused(say, exit::FAILED, why.into());
    }
    if service.is_some() {
        // A lost answer of `drain` does not say that it was not applied.
        if let Err(e) = ask(&p.pipe, "drain", json!({}))
            && hello(&p.pipe).map_or(true, |h| running(h.as_ref()))
        {
            return refused(say, exit::LATER, e);
        }
        wait_attempts(p, &sum, say);
    }
    note(&format!(
        "the installer goes on by itself; once it has ended run:\n{}",
        by_hand(p, options)
    ));
    DEAF.fetch_add(1, SeqCst);
    say(format!("{INSTALLING}{version}"));
    let installed = p.dir.join("ghorc.exe").is_file();
    let code = exec(Step::Installer(&setup, installed)).unwrap_or_else(|e| {
        say(e);
        -1
    });
    let done = if code == 0 {
        let now = start(p, options, exec, say);
        let now = now
            .as_ref()
            .map_or("nothing", |h| text(&h["daemon_version"]));
        say(if now == version {
            format!("updated: {old} -> {version}, the service answers")
        } else {
            format!("installed {version}, but the service answers {now}: see `ghorc doctor`")
        });
        now == version
    } else {
        say(match code {
            3 => "code 3: the service was not stopped (attempts, or it cannot be read)".into(),
            4 => "code 4: ghorcd.exe stayed busy for 20 s; the service tasks were removed".into(),
            n => format!("the installer failed with code {n}"),
        });
        restore(p, &setup, code, options, exec, say);
        false
    };
    DEAF.fetch_sub(1, SeqCst);
    if p.relaunch
        && let Err(e) = exec(Step::Window)
    {
        say(e);
    }
    if done { exit::OK } else { exit::FAILED }
}

/// `update --check`: the version this program would install against the one that serves.
pub fn check(p: &Plan, say: &mut Say) -> i32 {
    let found = hello(&p.pipe).ok().flatten();
    let service = found.as_ref().map(|h| text(&h["daemon_version"]));
    let installer = p.setup.is_file();
    let version = p.version.as_str();
    let update = installer && service != Some(version) && !newer(service.unwrap_or(""), version);
    say(
        json!({"available": version, "service": service, "installer": installer, "update": update})
            .to_string(),
    );
    exit::OK
}

/// Runs a program and passes its output on through ours: a closed window must not make it fail.
fn command(exe: &Path, args: &[&str]) -> Result<i32, String> {
    // A console of its own: Ctrl+C in ours does not reach it.
    let mut child = Command::new(exe);
    child.args(args).creation_flags(CREATE_NO_WINDOW);
    let out = child.stdin(Stdio::null()).output();
    let out = out.map_err(|e| format!("{} cannot be started: {e}", exe.display()))?;
    let _ = std::io::stdout().write_all(&[out.stdout, out.stderr].concat());
    Ok(out.status.code().unwrap_or(-1))
}

/// The real steps: the installer, the installed program, the scheduler.
fn step(p: &Plan, step: Step) -> Result<i32, String> {
    match step {
        Step::Installer(setup, update) => {
            // The window closes itself on the line before this; the installer would end it anyway.
            if p.relaunch {
                sleep(Duration::from_secs(2));
            }
            let own = std::env::current_exe().and_then(std::fs::canonicalize);
            let installed = std::fs::canonicalize(p.dir.join("ghorc.exe"));
            if let (Ok(own), Ok(installed)) = (own, installed)
                && own == installed
            {
                let exe = p.dir.join("ghorc.exe");
                step_aside(&exe).map_err(|e| format!("{} cannot be moved: {e}", exe.display()))?;
            }
            let args: &[&str] = if update { &["/S", "/UPDATE"] } else { &["/S"] };
            command(setup, args)
        }
        Step::Start(options) => {
            let mut args = vec!["install"];
            args.extend(options.iter().map(String::as_str));
            let registered = command(&p.dir.join("ghorc.exe"), &args);
            // A task that could not be written anew may still be there: started all the same.
            let started = command(&schtasks_exe(), &["/run", "/tn", TASK]);
            registered.and_then(|code| if code == 0 { started } else { Ok(code) })
        }
        // The window runs with the highest rights from its task, not as a child of this terminal.
        Step::Window => command(&schtasks_exe(), &["/run", "/tn", WINDOW_TASK]),
    }
}

/// Starts the window and leaves it. Windows gives a child every inheritable handle: with our
/// output pipes among them, whoever reads them would wait until the window is closed.
pub fn window(window: &mut Command) -> Result<i32, String> {
    for own in [STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
        // SAFETY: a flag of a handle of our own; for no handle the call only fails.
        unsafe { SetHandleInformation(GetStdHandle(own), HANDLE_FLAG_INHERIT, 0) };
    }
    window
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    window.spawn().map_err(|e| format!("the window: {e}"))?;
    Ok(0)
}

pub extern "system" fn interrupted(event: u32) -> i32 {
    // 0 and 1 are Ctrl+C and Ctrl+Break; a closed console ends the process whatever is answered.
    if event <= 1 && DEAF.load(SeqCst) > 0 {
        return 1;
    }
    let note = NOTE.lock().unwrap_or_else(|e| e.into_inner());
    if !note.is_empty() {
        let _ = writeln!(std::io::stdout(), "\ninterrupted: {note}");
    }
    0 // the default handler ends the process
}

/// `None`: an unknown argument. Else what follows `--yes`: `None` without it, empty when no sum
/// follows it.
fn yes_of(args: &[String]) -> Option<Option<String>> {
    let mut yes = None;
    let mut it = args.iter().peekable();
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--yes" => {
                let sum = it.next_if(|v| !v.starts_with("--"));
                yes = Some(sum.cloned().unwrap_or_default());
            }
            "--force" | "--relaunch-window" | "--check" | "--json" => {}
            _ => return None,
        }
    }
    Some(yes)
}

pub fn main(args: &[String]) -> i32 {
    let has = |flag: &str| args.iter().any(|a| a == flag);
    let Some(yes) = yes_of(args) else {
        eprintln!(
            "usage: ghorc update [--yes <sha256>] [--force] [--relaunch-window] | update --check [--json]"
        );
        return exit::USAGE;
    };
    // Before anything is changed, `drain` above all: it cannot be undone.
    if !has("--check") && !crate::elev::elevated() {
        eprintln!("ghorc update: {}", crate::elev::NEED_ADMIN);
        return exit::FAILED;
    }
    // What it makes is owned by Administrators, also from a terminal of Git Bash.
    if !has("--check")
        && let Err(m) = crate::elev::own_or_refuse("ghorc update")
    {
        eprintln!("{m}");
        return exit::FAILED;
    }
    let task = task_exec(TASK);
    // The console code page of `schtasks` does not keep every character.
    let options = match &task {
        Ok((_, args)) if args.iter().all(|a| a.is_ascii()) => Ok(args.clone()),
        Ok(_) => Err(format!("{TASK} has unreadable options: update by hand")),
        Err(_) => Ok(Vec::new()),
    };
    let missing = task.is_err();
    let named = |flag: &str| {
        let mut pairs = options.iter().flat_map(|o| o.windows(2));
        pairs.find(|w| w[0] == flag).map(|w| w[1].clone())
    };
    let pipe = named("--pipe").unwrap_or_else(transport::own_pipe_name);
    let home = named("--home").map(PathBuf::from);
    let home_named = home.is_some();
    let home = home.unwrap_or_else(|| crate::elev::default_home().unwrap_or_default());
    // Where the service of the task lives, unless that is a plugin cache or cannot be read.
    let dir = task
        .ok()
        .and_then(|(exe, _)| Some(Path::new(&exe).parent()?.to_path_buf()));
    // `update` runs elevated: a task of 2.1 names a program in AppData, written without
    // elevation. Only a directory under Program Files that only administrators write is taken.
    let dir = dir.filter(|d| {
        d.join("ghorc.exe").is_file()
            && !in_plugin_cache(d)
            && crate::elev::under_program_files(d)
            && crate::daemon::acl::check_programs(d).is_ok()
    });
    let exe = std::env::current_exe().unwrap_or_default();
    let found = installer(&exe, VERSION, &config_dir());
    // `--check` answers also when there is nothing to install.
    if !has("--check")
        && let Err(e) = &found
    {
        eprintln!("ghorc update: not updated: {e}");
        return exit::FAILED;
    }
    let (version, setup) = found.unwrap_or_else(|_| (VERSION.into(), exe.with_file_name(SETUP)));
    let p = Plan {
        version,
        yes,
        lock: r"Local\ghorc-update".into(),
        pipe,
        setup,
        home,
        home_named,
        dir: dir.unwrap_or_else(|| crate::elev::program_dir().unwrap_or_default()),
        options,
        force: has("--force"),
        relaunch: has("--relaunch-window"),
        every: Duration::from_secs(10),
        wait: Duration::from_secs(30),
    };
    // Lines of a closed window are lost, not a panic.
    let mut say = |line: String| drop(writeln!(std::io::stdout(), "{line}"));
    if has("--check") {
        return check(&p, &mut say);
    }
    if missing {
        say("warning: task not found: installing with default options".into());
    }
    // SAFETY: a handler with the signature the console expects, for the life of the process.
    unsafe { SetConsoleCtrlHandler(Some(interrupted), 1) };
    run(&p, &mut |s| step(&p, s), &mut say)
}

#[cfg(test)]
mod elevation_tests {
    use super::*;

    #[test]
    fn yes_takes_the_sum_that_follows_it() {
        let yes = |a: &[&str]| yes_of(&a.iter().map(|s| s.to_string()).collect::<Vec<_>>());
        assert_eq!(yes(&[]), Some(None));
        assert_eq!(yes(&["--yes"]), Some(Some(String::new())));
        assert_eq!(yes(&["--yes", "--force"]), Some(Some(String::new())));
        assert_eq!(
            yes(&["--yes", "ab12", "--force"]),
            Some(Some("ab12".into()))
        );
        assert_eq!(yes(&["ab12"]), None);
    }

    /// Plan 2.2: without elevation `update` stops before anything, `drain` above all; `--check`
    /// is a read and goes on.
    #[test]
    fn update_without_elevation_changes_nothing() {
        crate::elev::force(Some(false));
        let code = main(&["--yes".to_string()]);
        crate::elev::force(None);
        assert_eq!(code, exit::FAILED);
        assert!(NOTE.lock().unwrap().is_empty());
    }
}
