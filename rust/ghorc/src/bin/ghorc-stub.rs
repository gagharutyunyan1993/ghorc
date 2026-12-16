//! `ghorc-stub <mode> [--key value...]`: test-only stand-in for a run's program, and the
//! supervisor that owns a run in a separate process (`tests/run_criterion.rs`).
//!
//! When `STUB_PIDS` names a file, every stub process appends `<role> <pid> <creation time>`
//! to it at start, and a parent appends the same for each child it spawns: the test then
//! knows every process of the tree, even one killed before it could write itself.
//!
//! Modes:
//!   sleep --ms N                        sleep N ms
//!   tree --parent-ms P --linger-ms L [--grandchildren G]
//!                                       spawn a child that spawns G grandchildren (default 1);
//!                                       the parent exits after P ms, the others live L ms
//!   print --every-ms N [--count C]      print a numbered line every N ms (forever without C)
//!   spew --bytes N                      write N bytes to stdout and N to stderr at once
//!   eat --mb N [--hold-ms M]            commit and touch N MiB in 16 MiB chunks, hold M ms
//!   procs --n N [--linger-ms M]         spawn N sleeping copies, linger M ms
//!   spin --ms N [--threads T]           busy-loop T threads (default 1) for N ms
//!   client <pipe> <requests> <answers>  send each line of <requests> to the service on <pipe>, on
//!                                       a connection of its own; write the answers to <answers>
//!   stdin                               print the length of stdin
//!   env                                 print the environment, one NAME=value per line
//!   exit --code N                       exit with code N
//!   window [--child 1]                  print the console window (`hwnd`, `visible`) and the
//!                                       PIDs attached to the console, or `no console`; with a
//!                                       console, the same for one child spawned the ordinary way
//!   supervise <phase> <pidfile> <cmd...>
//!                                       own a run of `cmd` (limits 256 MiB, 32 processes)
//!                                       and never exit; phase `suspended` stops inside
//!                                       `before_resume`, `resumed` reports right after start;
//!                                       `once` waits for the run and exits
//!
//! No mode may open a window, also when the run that started the stub is broken: a stub
//! without a console gives its children a hidden one.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, ExitCode, Stdio};
use std::thread::sleep;
use std::time::{Duration, Instant};

use ghorc::proto::EffectiveLimits;
use ghorc::run::{self, Hooks, Spec};
use windows_sys::Win32::System::Console::{GetConsoleProcessList, GetConsoleWindow};
use windows_sys::Win32::System::Threading::{CREATE_NO_WINDOW, NORMAL_PRIORITY_CLASS};
use windows_sys::Win32::UI::WindowsAndMessaging::IsWindowVisible;

fn ms(n: u64) -> Duration {
    Duration::from_millis(n)
}

/// Appends one line to `path` in a single write.
fn append(path: &str, line: &str) {
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    {
        let _ = f.write_all(format!("{line}\n").as_bytes());
    }
}

fn record(role: &str, pid: u32) {
    if let Ok(path) = std::env::var("STUB_PIDS") {
        let created = run::creation_time(pid).unwrap_or(0);
        append(&path, &format!("{role} {pid} {created}"));
    }
}

/// PIDs attached to this process's console; empty without a console.
fn console_pids() -> Vec<u32> {
    let mut pids = vec![0u32; 64];
    loop {
        // SAFETY: the pointer and the length describe `pids`.
        let n = unsafe { GetConsoleProcessList(pids.as_mut_ptr(), pids.len() as u32) } as usize;
        if n <= pids.len() {
            pids.truncate(n);
            return pids;
        }
        pids.resize(n, 0);
    }
}

/// A copy of the stub. Without a console of its own to inherit, the copy would get a new,
/// visible one: it gets a hidden one instead.
fn copy(me: &PathBuf) -> Command {
    let mut c = Command::new(me);
    let hidden = if console_pids().is_empty() {
        CREATE_NO_WINDOW
    } else {
        0
    };
    // Asked for, so a test sees that the job of a run does not give it.
    c.creation_flags(NORMAL_PRIORITY_CLASS | hidden);
    c
}

fn spawn(me: &PathBuf, role: &str, args: &[&str]) -> std::io::Result<std::process::Child> {
    let child = copy(me).args(args).spawn()?;
    record(role, child.id());
    Ok(child)
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(mode) = args.first().cloned() else {
        eprintln!("usage: ghorc-stub <mode> [--key value...]");
        return ExitCode::from(2);
    };
    if mode == "supervise" {
        return supervise(&args[1..]);
    }
    record(&mode, std::process::id());
    let opts: HashMap<&str, u64> = args[1..]
        .chunks(2)
        .filter_map(|kv| Some((kv[0].trim_start_matches("--"), kv.get(1)?.parse().ok()?)))
        .collect();
    let opt = |k: &str, default: u64| opts.get(k).copied().unwrap_or(default);
    let me = std::env::current_exe().expect("current_exe");

    match mode.as_str() {
        "client" => {
            let [_, pipe, requests, answers] = &args[..] else {
                return ExitCode::from(2);
            };
            let mut out = String::new();
            for line in std::fs::read_to_string(requests)
                .unwrap_or_default()
                .lines()
            {
                match ghorc::transport::call(pipe, line.as_bytes()) {
                    Ok(a) => out.push_str(&format!("{}\n", String::from_utf8_lossy(&a))),
                    Err(e) => out.push_str(&format!("client: {e}\n")),
                }
            }
            if std::fs::write(answers, out).is_err() {
                return ExitCode::from(1);
            }
        }
        "sleep" => sleep(ms(opt("ms", 60_000))),
        "tree" => {
            let (linger, gc) = (
                opt("linger-ms", 60_000).to_string(),
                opt("grandchildren", 1).to_string(),
            );
            match spawn(
                &me,
                "child",
                &["tree-child", "--linger-ms", &linger, "--grandchildren", &gc],
            ) {
                Ok(c) => println!("tree: parent {} child {}", std::process::id(), c.id()),
                Err(e) => {
                    println!("tree: spawn failed: {e}");
                    return ExitCode::from(1);
                }
            }
            sleep(ms(opt("parent-ms", 800)));
            println!("tree: parent exits");
        }
        "tree-child" => {
            let linger = opt("linger-ms", 60_000);
            if let Ok(path) = std::env::var("STUB_PIDS") {
                append(&path, "phase spawning");
            }
            for _ in 0..opt("grandchildren", 1) {
                if let Ok(g) = spawn(&me, "grandchild", &["sleep", "--ms", &linger.to_string()]) {
                    println!("tree: grandchild {}", g.id());
                }
            }
            sleep(ms(linger));
        }
        "print" => {
            let count = opts.get("count").copied();
            let mut i = 0u64;
            while count.is_none_or(|c| i < c) {
                // `--batch` lines per pause: a flood at a known rate.
                for _ in 0..opt("batch", 1) {
                    println!("tick {i}");
                    i += 1;
                }
                sleep(ms(opt("every-ms", 100)));
            }
        }
        "spew" => {
            let chunk = vec![b'x'; opt("bytes", 1024) as usize];
            let _ = std::io::stdout().write_all(&chunk);
            let _ = std::io::stderr().write_all(&chunk);
        }
        "eat" => {
            const CHUNK: usize = 16 << 20;
            let mut held: Vec<Vec<u8>> = Vec::new();
            while held.len() * (CHUNK >> 20) < opt("mb", 256) as usize {
                let mut v: Vec<u8> = Vec::new();
                if v.try_reserve_exact(CHUNK).is_err() {
                    println!("eat: allocation failed at {} MiB", held.len() * 16);
                    sleep(ms(opt("hold-ms", 2_000)));
                    return ExitCode::from(3);
                }
                v.resize(CHUNK, 1);
                held.push(v);
            }
            println!("eat: holding {} MiB", held.len() * 16);
            sleep(ms(opt("hold-ms", 2_000)));
        }
        "procs" => {
            let linger = opt("linger-ms", 5_000).to_string();
            let mut failed = 0;
            for _ in 0..opt("n", 10) {
                let r = copy(&me)
                    .args(["sleep", "--ms", &linger])
                    .stdout(Stdio::null())
                    .spawn();
                match r {
                    Ok(c) => record("copy", c.id()),
                    Err(_) => failed += 1,
                }
            }
            println!("procs: failed {failed}");
            sleep(ms(opt("linger-ms", 5_000)));
        }
        "spin" => {
            let end = Instant::now() + ms(opt("ms", 1_000));
            let threads: Vec<_> = (0..opt("threads", 1))
                .map(|_| {
                    std::thread::spawn(move || {
                        let mut x = 0u64;
                        while Instant::now() < end {
                            x = std::hint::black_box(x.wrapping_mul(31).wrapping_add(7));
                        }
                    })
                })
                .collect();
            for t in threads {
                let _ = t.join();
            }
        }
        "stdin" => {
            let mut buf = Vec::new();
            let n = std::io::stdin()
                .read_to_end(&mut buf)
                .map_or(0, |_| buf.len());
            println!("stdin-bytes: {n}");
        }
        "env" => {
            for (k, v) in std::env::vars() {
                println!("{k}={v}");
            }
        }
        "exit" => return ExitCode::from(opt("code", 0) as u8),
        "window" => {
            let pids = console_pids();
            // Without a console no child is spawned: it would be given a new one.
            if pids.is_empty() {
                println!("window: pid {} no console", std::process::id());
                return ExitCode::SUCCESS;
            }
            // SAFETY: plain queries, no pointers.
            let hwnd = unsafe { GetConsoleWindow() };
            // SAFETY: as above; a null window is simply not visible.
            let visible = !hwnd.is_null() && unsafe { IsWindowVisible(hwnd) } != 0;
            let list: Vec<String> = pids.iter().map(u32::to_string).collect();
            println!(
                "window: pid {} hwnd {} visible {} console {}",
                std::process::id(),
                !hwnd.is_null() as u8,
                visible as u8,
                list.join(",")
            );
            if opt("child", 0) == 1 {
                match spawn(&me, "child", &["window"]) {
                    Ok(mut c) => {
                        let _ = c.wait();
                    }
                    Err(e) => println!("window: spawn failed: {e}"),
                }
            }
        }
        other => {
            eprintln!("ghorc-stub: unknown mode {other}");
            return ExitCode::from(2);
        }
    }
    ExitCode::SUCCESS
}

/// Owns a run like the daemon does, and never exits: the test kills this process.
fn supervise(args: &[String]) -> ExitCode {
    let [phase, pidfile, cmd @ ..] = args else {
        eprintln!("usage: ghorc-stub supervise <phase> <pidfile> <cmd...>");
        return ExitCode::from(2);
    };
    let once = phase == "once";
    let daemon: Vec<(String, String)> = std::env::vars().collect();
    let mut env = run::build_env(None, "test", "supervised", &daemon);
    env.push(("STUB_PIDS".into(), pidfile.clone()));
    let spec = Spec {
        cmd: cmd.to_vec(),
        cwd: std::env::temp_dir(),
        stdin: None,
        env,
        limits: EffectiveLimits {
            memory_mib: 256,
            cpu_max_percent: 50,
            processes_warn: 16,
            processes_max: 32,
            log_max_bytes: 1 << 20,
        },
        timeout_s: 120,
        stdout_log: PathBuf::from(format!("{pidfile}.out")),
        stderr_log: PathBuf::from(format!("{pidfile}.err")),
    };
    let (file, stop) = (pidfile.clone(), phase == "suspended");
    let hooks = Hooks {
        before_resume: Some(Box::new(move |s: run::Started| {
            append(
                &file,
                &format!("main {} {}", s.pid, run::creation_time(s.pid).unwrap_or(0)),
            );
            if stop {
                append(&file, "phase suspended");
                loop {
                    sleep(ms(1_000));
                }
            }
        })),
        on_outcome: None,
    };
    match run::start(&spec, hooks) {
        Ok(r) => {
            append(pidfile, "phase resumed");
            r.wait();
            if once {
                return ExitCode::SUCCESS;
            }
            loop {
                sleep(ms(1_000));
            }
        }
        Err(e) => {
            append(pidfile, &format!("phase start_failed {:?}", e.code));
            ExitCode::from(1)
        }
    }
}
