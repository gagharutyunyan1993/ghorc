//! `job-probe [options] -- <command...>`: run a command in its own Job Object and write a JSON report.

use std::path::PathBuf;
use std::process::ExitCode;

const USAGE: &str = "usage: job-probe [options] -- <command...>
  --out <file.json>      report file (also printed to stdout); logs go next to it
  --stdout <file>        stdout log (default <out>.stdout.log)
  --stderr <file>        stderr log (default <out>.stderr.log)
  --stdin <file>         child stdin (default NUL)
  --cwd <dir>            child working directory
  --inherit <A[,B...]>   variables taken from this environment (repeatable; ANTHROPIC_* is dropped)
  --set <K=V>            variable set explicitly (repeatable; ANTHROPIC_* is refused)
  --mem-mb <N>           JOB_OBJECT_LIMIT_JOB_MEMORY, MiB
  --max-procs <N>        JOB_OBJECT_LIMIT_ACTIVE_PROCESS
  --kill-after-ms <N>    close the job after N ms (cancel)
  --sample-ms <N>        accounting interval (default 200)
  --grace-ms <N>         wait after closing the job before the survivor check (default 2000)
exit code: 0 ok, 1 survivors found, 2 usage or launch error";

fn main() -> ExitCode {
    match run() {
        Ok(code) => code,
        Err(e) => {
            eprintln!("job-probe: {e}");
            ExitCode::from(2)
        }
    }
}

fn num<T: std::str::FromStr>(flag: &str, v: &str) -> Result<T, String> {
    v.parse()
        .map_err(|_| format!("{flag}: not a number: {v:?}"))
}

fn run() -> Result<ExitCode, String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let split = args.iter().position(|a| a == "--").ok_or(USAGE)?;
    let (opts, command) = (&args[..split], args[split + 1..].to_vec());
    if command.is_empty() {
        return Err(USAGE.into());
    }
    let mut out: Option<PathBuf> = None;
    let (mut stdout, mut stderr, mut stdin, mut cwd) = (None, None, None, None);
    let (mut inherit, mut set) = (Vec::<String>::new(), Vec::<(String, String)>::new());
    let (mut mem, mut procs, mut kill, mut sample, mut grace) = (None, None, None, None, None);
    let mut it = opts.iter();
    while let Some(flag) = it.next() {
        let v = it
            .next()
            .ok_or_else(|| format!("{flag}: missing value\n{USAGE}"))?;
        match flag.as_str() {
            "--out" => out = Some(PathBuf::from(v)),
            "--stdout" => stdout = Some(PathBuf::from(v)),
            "--stderr" => stderr = Some(PathBuf::from(v)),
            "--stdin" => stdin = Some(PathBuf::from(v)),
            "--cwd" => cwd = Some(PathBuf::from(v)),
            "--inherit" => inherit.extend(v.split(',').filter(|s| !s.is_empty()).map(String::from)),
            "--set" => {
                let (k, val) = v
                    .split_once('=')
                    .ok_or_else(|| format!("--set: expected K=V, got {v:?}"))?;
                set.push((k.to_string(), val.to_string()));
            }
            "--mem-mb" => mem = Some(num(flag, v)?),
            "--max-procs" => procs = Some(num(flag, v)?),
            "--kill-after-ms" => kill = Some(num(flag, v)?),
            "--sample-ms" => sample = Some(num(flag, v)?),
            "--grace-ms" => grace = Some(num(flag, v)?),
            _ => return Err(format!("unknown option {flag}\n{USAGE}")),
        }
    }
    let base = out
        .clone()
        .unwrap_or_else(|| PathBuf::from("job-probe.json"));
    let beside = |ext: &str| base.with_extension(ext);
    let (env, dropped) = job_probe::build_env(&inherit, &set, |k| std::env::var(k).ok())?;
    for name in dropped {
        eprintln!("job-probe: {name} is never inherited, dropped");
    }
    let mut cfg = job_probe::Config::new(
        command,
        stdout.unwrap_or_else(|| beside("stdout.log")),
        stderr.unwrap_or_else(|| beside("stderr.log")),
    );
    cfg.cwd = cwd;
    cfg.env = env;
    cfg.stdin = stdin;
    cfg.job_memory_mb = mem;
    cfg.max_processes = procs;
    cfg.kill_after_ms = kill;
    cfg.sample_ms = sample.unwrap_or(job_probe::SAMPLE_MS);
    cfg.grace_ms = grace.unwrap_or(job_probe::GRACE_MS);

    let report = job_probe::run(&cfg)?;
    let json = report.to_json();
    if let Some(path) = &out {
        std::fs::write(path, &json).map_err(|e| format!("write {}: {e}", path.display()))?;
    }
    print!("{json}");
    Ok(if report.survivors.is_empty() {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    })
}
