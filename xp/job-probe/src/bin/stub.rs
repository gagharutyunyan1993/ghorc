//! `stub <mode> [--key value...]`: stand-in for `claude` inside a job.
//!
//! Modes:
//!   tree --parent-ms P --linger-ms L   spawn a child that spawns a grandchild; parent exits after P ms,
//!                                      child and grandchild live L ms
//!   print --every-ms N [--count C]     print a numbered line every N ms (forever without --count)
//!   silent --ms N                      print one line, then stay silent for N ms
//!   eat --mb N [--hold-ms M]           commit and touch N MiB in 16 MiB chunks, hold M ms
//!   procs --n N [--linger-ms M]        spawn N sleeping copies, report failures, linger M ms
//!   breakaway                          try to start a copy with CREATE_BREAKAWAY_FROM_JOB
//!   stdin                              read stdin to the end and print its length
//!   sleep --ms N                       sleep N ms (used for descendants)

use std::collections::HashMap;
use std::io::Read;
use std::os::windows::process::CommandExt;
use std::process::{Command, ExitCode, Stdio};
use std::thread::sleep;
use std::time::Duration;

use windows_sys::Win32::System::Threading::CREATE_BREAKAWAY_FROM_JOB;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(mode) = args.first() else {
        eprintln!(
            "usage: stub <tree|print|silent|eat|procs|breakaway|stdin|sleep> [--key value...]"
        );
        return ExitCode::from(2);
    };
    let opts: HashMap<&str, u64> = args[1..]
        .chunks(2)
        .filter_map(|kv| Some((kv[0].trim_start_matches("--"), kv.get(1)?.parse().ok()?)))
        .collect();
    let opt = |k: &str, default: u64| opts.get(k).copied().unwrap_or(default);
    let me = std::env::current_exe().expect("current_exe");
    let ms = |n: u64| Duration::from_millis(n);

    match mode.as_str() {
        "sleep" => sleep(ms(opt("ms", 60_000))),
        "tree" => {
            let linger = opt("linger-ms", 60_000).to_string();
            let child = Command::new(&me)
                .args(["tree-child", "--linger-ms", &linger])
                .spawn();
            match child {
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
            let gc = Command::new(&me)
                .args(["sleep", "--ms", &linger.to_string()])
                .spawn();
            if let Ok(g) = gc {
                println!("tree: grandchild {}", g.id());
            }
            sleep(ms(linger));
        }
        "print" => {
            let every = opt("every-ms", 100);
            let count = opts.get("count").copied();
            let mut i = 0u64;
            while count.is_none_or(|c| i < c) {
                println!("tick {i}");
                i += 1;
                sleep(ms(every));
            }
        }
        "silent" => {
            println!("going silent");
            sleep(ms(opt("ms", 60_000)));
        }
        "eat" => {
            const CHUNK: usize = 16 << 20;
            let want = opt("mb", 256) as usize;
            let mut held: Vec<Vec<u8>> = Vec::new();
            let mut got = 0usize;
            while got < want {
                let mut v: Vec<u8> = Vec::new();
                if v.try_reserve_exact(CHUNK).is_err() {
                    println!("eat: allocation failed at {got} MiB");
                    sleep(ms(opt("hold-ms", 2_000)));
                    return ExitCode::from(3);
                }
                v.resize(CHUNK, 1);
                held.push(v);
                got += CHUNK >> 20;
            }
            println!("eat: holding {got} MiB");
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
                if let Err(e) = r {
                    failed += 1;
                    println!("procs: spawn failed: {e}");
                }
            }
            println!("procs: failed {failed}");
            sleep(ms(opt("linger-ms", 5_000)));
        }
        "breakaway" => {
            let r = Command::new(&me)
                .args(["sleep", "--ms", "60000"])
                .creation_flags(CREATE_BREAKAWAY_FROM_JOB)
                .spawn();
            match r {
                Ok(mut c) => {
                    println!("breakaway: SUCCEEDED pid {}", c.id());
                    let _ = c.kill();
                    return ExitCode::from(1);
                }
                Err(e) => println!("breakaway: denied ({e})"),
            }
        }
        "stdin" => {
            let mut buf = Vec::new();
            let n = std::io::stdin()
                .read_to_end(&mut buf)
                .map_or(0, |_| buf.len());
            println!("stdin-bytes: {n}");
        }
        other => {
            eprintln!("stub: unknown mode {other}");
            return ExitCode::from(2);
        }
    }
    ExitCode::SUCCESS
}
