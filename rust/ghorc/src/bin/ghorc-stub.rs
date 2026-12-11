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
//!   stdin                               print the length of stdin
//!   env                                 print the environment, one NAME=value per line
//!   exit --code N                       exit with code N
//!   window [--child 1]                  print whether a console window exists and is visible,
//!                                       also for one child spawned the ordinary way
//!   supervise <phase> <pidfile> <cmd...>
//!                                       own a run of `cmd` (limits 256 MiB, 32 processes)
//!                                       and never exit; phase `suspended` stops inside
//!                                       `before_resume`, `resumed` reports right after start;
//!                                       `detached` first leaves its console (a child created
//!                                       without `CREATE_NO_WINDOW` would get a new, visible
//!                                       one), waits for the run and exits

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::{Command, ExitCode, Stdio};
use std::thread::sleep;
use std::time::{Duration, Instant};

use ghorc::proto::EffectiveLimits;
use ghorc::run::{self, Hooks, Spec};
use windows_sys::Win32::System::Console::{FreeConsole, GetConsoleWindow};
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

fn spawn(me: &PathBuf, role: &str, args: &[&str]) -> std::io::Result<std::process::Child> {
    let child = Command::new(me).args(args).spawn()?;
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
                println!("tick {i}");
                i += 1;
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
                let r = Command::new(&me)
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
            // SAFETY: plain queries, no pointers.
            let hwnd = unsafe { GetConsoleWindow() };
            // SAFETY: as above; a null window is simply not visible.
            let visible = !hwnd.is_null() && unsafe { IsWindowVisible(hwnd) } != 0;
            println!(
                "window: pid {} hwnd {} visible {}",
                std::process::id(),
                !hwnd.is_null() as u8,
                visible as u8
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
    let detached = phase == "detached";
    if detached {
        // SAFETY: no pointers; leaving no console is harmless.
        unsafe { FreeConsole() };
    }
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
            if detached {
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
