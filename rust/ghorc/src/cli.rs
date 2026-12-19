//! `ghorc <cmd> [arguments] [--json]` (`docs/v2/protocol.md`, section 7): builds one request,
//! sends it over the pipe and prints the response. Exit codes: 0, 1, 2, 75.

use std::io::{Read, Write};
use std::sync::atomic::{AtomicU32, Ordering};

use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::daemon::screen;
use crate::proto::{
    Command, ErrorBody, ErrorCode, GateState, GateTakeResult, LIMITS, LimitSource, LimitsResult,
    MAX_FRAME_BYTES, PROTO, SweepResult, exit,
};
use crate::transport;

/// Flags that fill one field of `args`: (flag, field, is a number).
const FIELD_FLAGS: [(&str, &str, bool); 32] = [
    ("--expect", "expect", false),
    ("--project", "project", false),
    ("--run-id", "run_id", false),
    ("--after", "after", true),
    ("--limit", "limit", true),
    ("--stream", "stream", false),
    ("--offset", "offset", true),
    ("--tail", "tail_bytes", true),
    ("--pane", "pane", false),
    ("--cwd", "cwd", false),
    ("--title", "title", false),
    ("--session-id", "session_id", false),
    ("--ttl", "ttl_s", true),
    ("--session", "session_id", false),
    ("--state", "state", false),
    ("--text", "text", false),
    ("--outcome", "outcome", false),
    ("--reason", "reason", false),
    ("--branch", "branch", false),
    ("--head-sha", "head_sha", false),
    ("--kind", "kind", false),
    ("--check", "check", false),
    ("--url", "url", false),
    ("--log-file", "log_file", false),
    ("--owner-title", "owner_title", false),
    ("--item", "item", false),
    ("--generation", "generation", true),
    ("--note", "note", false),
    ("--stage", "stage", false),
    ("--label", "label", false),
    ("--gate", "gate", false),
    ("--subject", "subject", false),
];

const USAGE: &str = "usage: ghorc <cmd> [--json] [--args FILE|-] [--project P] [--run-id R] \
[--after N] [--limit N] [--stream S] [--offset N] [--tail N] [--pane P --cwd D --title T \
[--session-id ID] [--ttl S]]\n\
submit --report: the outcome becomes a report for the lead (with uses claude it does anyway)\n\
hold --priority N: the class of the lease, -10 (background) to 30 (red main, merge); default 0\n\
cmd: hello submit get list cancel logs events heartbeat drain status session hold unhold limits set_limits \
set_screen expect report reports wake_done fact clear orders alarm\n\
let go of what holds the service: clear [--limit [--screen]] [--probe] [--storm TITLE-OR-KEY] (the lead or the owner)\n\
orders of projects: orders [--project P] | order run PROJECT NAME | orders approve PROJECT [--expect HASH] (the \
lead or the owner's console)\n\
a test line into the panes of the lead: alarm test --project P [--notify] (the lead or the \
owner's console)\n\
the flow of the stages: flow [--project P] | flow show P ITEM | flow journal P [--diff] [--item I] \
[--limit N] | flow check P | flow add P ITEM BRANCH [--stage S] [--label L] | flow set P ITEM \
[--stage S] [--state active|done|failed] | flow driver P ITEM lead|controller | flow mode P shadow|act \
| flow resume P | flow release P ITEM (the changes: the lead or the owner's console)\n\
a worker of the flow: flow claim P [--stage S] [--item I] [--renew] | flow done P ITEM --generation N \
--outcome WORD [--head-sha S] [--note N] (the session is that of the pane of the caller)\n\
the watch of the flow: watch [--project P] | ack ALERT-ID [--by WHO] (stops the repeats of that burn; the \
lead or the owner's console)\n\
gates of the owner: gate ask --project P --gate G --subject S [--reason R] (the owner answers in Telegram) | \
gate take --project P --gate G --subject S (0: a grant, used now; 1: none; 2: cannot tell) | gates [--project P]\n\
processes of dead sessions: sweep [--orphans] (reads only; --orphans: also those of sessions before 2.3.4, never killed)\n\
config set sweep 0|1|2: the sweep of the processes of dead sessions: off, report only (default), kill\n\
facts of a project: fact --project P --branch B --head-sha S --kind ci|review --state X \
[--check C --url U --log-file F --owner-title T --draft] | fact show ID\n\
reports of workers: report --state checkpoint|needs_input|stuck|blocked|done|waiting --text T | \
reports [--take] | wake done --outcome silent|digest|tell|act --reason R (the pane is that of the \
caller; else --pane, --session ID or --project P)\n\
also: config [set NAME VALUE ...] | screen classify FILE | install uninstall doctor update\n\
config set orders 0: no order runs\n\
config set run_reports 0: the outcome of an attempt makes no report\n\
config set ladder 0|1|2: the ladder of silent workers: off, events only (default), lines in their panes\n\
config set screen_act 0: the service types nothing into any pane (limit and dialog screens, /clear, alert lines)\n\
submit --wait: until the attempt ends, with its exit code\n\
checks of commits: receipt put|check|policy, receipts (run `ghorc receipt` for their flags)";

struct Invocation {
    cmd: String,
    json: bool,
    args: Map<String, Value>,
}

/// Runs the CLI; returns the exit code. `stdin` is read only for `--args -`.
pub fn run(
    argv: &[String],
    stdin: &mut dyn Read,
    stdout: &mut dyn Write,
    stderr: &mut dyn Write,
) -> i32 {
    if matches!(
        argv.first().map(String::as_str),
        Some("--version" | "version")
    ) {
        let _ = writeln!(stdout, "ghorc {} (proto {PROTO})", crate::VERSION);
        return exit::OK;
    }
    if let Some(code) = crate::receipts::cli::run(argv, stdout, stderr) {
        return code;
    }
    if crate::wait::asked(argv) {
        return crate::wait::run(argv, stdin, stdout, stderr);
    }
    // Local: it reads a file and asks no service.
    if let [screen, classify, file] = argv
        && (screen.as_str(), classify.as_str()) == ("screen", "classify")
    {
        return match std::fs::read(file) {
            Ok(bytes) => {
                let report = screen::report(&String::from_utf8_lossy(&bytes));
                let _ = write!(stdout, "{report}");
                exit::OK
            }
            Err(e) => {
                let _ = writeln!(stderr, "ghorc: cannot read {file}: {e}");
                exit::FAILED
            }
        };
    }
    let inv = match parse(argv, stdin) {
        Ok(inv) => inv,
        Err(message) => {
            let _ = writeln!(stderr, "ghorc: {message}\n{USAGE}");
            return exit::USAGE;
        }
    };
    if let Some(why) = refused_here(checked_as(&inv), &|name| std::env::var(name).ok()) {
        let _ = writeln!(stderr, "ghorc: {why}");
        return exit::FAILED;
    }

    static COUNTER: AtomicU32 = AtomicU32::new(0);
    let id = format!(
        "cli-{}-{}",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    );
    let request = json!({ "proto": PROTO, "id": id, "cmd": inv.cmd, "args": inv.args });
    let request = serde_json::to_vec(&request).expect("request serializes");
    if request.len() + 1 > MAX_FRAME_BYTES {
        // The daemon would refuse it (section 2): say so without connecting. Not `later`, so
        // nobody repeats it.
        let error = ErrorBody::new(
            ErrorCode::InvalidRequest,
            format!(
                "the request is {} bytes, a frame holds at most {MAX_FRAME_BYTES} with its newline",
                request.len() + 1
            ),
        )
        .with_details(json!({ "field": "frame" }));
        let envelope = json!({ "proto": PROTO, "id": id, "ok": false, "error": error });
        return print(&inv, &envelope.to_string(), &envelope, stdout, stderr);
    }

    let pipe = transport::pipe_name();
    let frame = match transport::call(&pipe, &request) {
        Ok(frame) => frame,
        Err(why) => {
            // `Denied`: one line, the terminal needs administrator rights.
            let _ = writeln!(stderr, "ghorc: {why}");
            // The request may or may not have been executed (section 2).
            let error = ErrorBody::new(
                ErrorCode::DaemonUnavailable,
                format!("no answer from the daemon at {pipe}: {why}"),
            )
            .with_details(json!({ "pipe": pipe }));
            let envelope = json!({ "proto": PROTO, "id": id, "ok": false, "error": error });
            return print(&inv, &envelope.to_string(), &envelope, stdout, stderr);
        }
    };
    let text = String::from_utf8_lossy(&frame).into_owned();
    match serde_json::from_str::<Value>(&text) {
        Ok(v) if v.get("ok").is_some_and(Value::is_boolean) => {
            let other = v.get("result").and_then(crate::version_note);
            if let (true, Some(note)) = (inv.cmd == "hello", other) {
                let _ = writeln!(stderr, "ghorc: warning: {note}");
            }
            print(&inv, &text, &v, stdout, stderr)
        }
        _ => {
            // Not a response frame: report it as a daemon fault, the same request is safe to repeat.
            let error = ErrorBody::new(ErrorCode::Internal, "daemon sent a malformed response");
            let envelope = json!({ "proto": PROTO, "id": id, "ok": false, "error": error });
            print(&inv, &envelope.to_string(), &envelope, stdout, stderr)
        }
    }
}

/// The name the role check knows a command by: `flow claim` and `flow done` are the work of a
/// worker of the flow, every other `flow_edit` a change of the flow.
fn checked_as(inv: &Invocation) -> &str {
    let op = inv.args.get("op").and_then(Value::as_str);
    match (inv.cmd.as_str(), op) {
        ("flow_edit", Some("claim" | "done")) => "flow_work",
        (cmd, _) => cmd,
    }
}

/// `orders approve`, `alarm test` and `ack` are for the lead and the owner's console: a session with another
/// `GHORC_ROLE` (a worker, say) is refused before the service is asked (protocol 4.14).
fn refused_here(cmd: &str, var: &dyn Fn(&str) -> Option<String>) -> Option<String> {
    let role = var("GHORC_ROLE")
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let what = match cmd {
        "orders_approve" => "orders approve",
        "alarm_test" => "alarm test",
        "flow_edit" => "a change of the flow",
        "ack" => "ack",
        _ => return None,
    };
    (!matches!(role.as_str(), "" | "lead"))
        .then(|| format!("{what} is for the lead and the owner's console, not GHORC_ROLE={role}"))
}

/// Prints the response and returns the exit code derived from it. `raw` is the frame to print
/// with `--json`; `v` is its parsed form.
fn print(
    inv: &Invocation,
    raw: &str,
    v: &Value,
    stdout: &mut dyn Write,
    stderr: &mut dyn Write,
) -> i32 {
    let ok = v.get("ok").and_then(Value::as_bool) == Some(true);
    if inv.cmd == "gate_take" {
        return print_take(inv.json, raw, v, stdout, stderr);
    }
    if inv.json {
        let _ = writeln!(stdout, "{raw}");
    } else if ok {
        let result = v.get("result").unwrap_or(&Value::Null);
        let ours = inv.cmd.ends_with("limits") || inv.cmd == "set_screen";
        if let (true, Ok(limits)) = (ours, LimitsResult::deserialize(result)) {
            print_limits(&limits, stdout);
            return exit::OK;
        }
        if let ("sweep", Ok(sweep)) = (inv.cmd.as_str(), SweepResult::deserialize(result)) {
            print_sweep(&sweep, stdout);
            return exit::OK;
        }
        let _ = writeln!(
            stdout,
            "{}",
            serde_json::to_string_pretty(result).unwrap_or_default()
        );
    } else {
        let error = v.get("error");
        let field = |name| {
            error
                .and_then(|e| e.get(name))
                .and_then(Value::as_str)
                .unwrap_or("?")
        };
        let _ = writeln!(stderr, "error {}: {}", field("code"), field("message"));
    }
    if ok {
        return exit::OK;
    }
    // The exit code follows `retry`, not the list of codes (section 7). Unknown means: try later.
    match v.pointer("/error/retry").and_then(Value::as_str) {
        Some("never") => exit::FAILED,
        _ => exit::LATER,
    }
}

/// `sweep` (section 4.20): one line a process.
fn print_sweep(r: &SweepResult, out: &mut dyn Write) {
    let mode = ["off", "report only", "kill"]
        .get(r.limit as usize)
        .unwrap_or(&"?");
    let last = r.last_pass_at.as_deref().unwrap_or("none yet");
    let _ = writeln!(out, "sweep {} ({mode}), last pass {last}", r.limit);
    if let Some(n) = r.killed {
        let _ = writeln!(out, "killed since the start: {n}");
    }
    let _ = writeln!(out, "candidates: {}", r.candidates.len());
    for c in &r.candidates {
        let rule = serde_json::to_value(c.rule).unwrap_or_default();
        let title = c.title.as_deref().unwrap_or("-");
        let _ = writeln!(
            out,
            "  pid {} {} age {}s session {} ({title}) rule {}",
            c.pid,
            c.image,
            c.age_s,
            c.session_id,
            rule.as_str().unwrap_or("?")
        );
    }
    if let Some(orphans) = &r.orphans {
        let _ = writeln!(
            out,
            "orphans (report only, never killed): {}",
            orphans.len()
        );
        for o in orphans {
            let _ = writeln!(
                out,
                "  pid {} {} age {}s parent {} gone",
                o.pid, o.image, o.age_s, o.ppid
            );
        }
    }
    if r.truncated == Some(true) {
        let _ = writeln!(out, "(more than shown)");
    }
}

/// `gate take` (section 4.19): 0 a grant was there and is used, 1 there is none (the line says
/// why), 2 it cannot be judged: no service, a refusal of the request, an answer that is not one.
fn print_take(
    json: bool,
    raw: &str,
    v: &Value,
    stdout: &mut dyn Write,
    stderr: &mut dyn Write,
) -> i32 {
    let taken = (v.get("result"))
        .filter(|_| v["ok"] == true)
        .and_then(|r| GateTakeResult::deserialize(r).ok());
    if json {
        let _ = writeln!(stdout, "{raw}");
    }
    let Some(result) = taken else {
        let field = |name: &str| v["error"][name].as_str().unwrap_or("?").to_string();
        let _ = writeln!(stderr, "error {}: {}", field("code"), field("message"));
        return exit::USAGE;
    };
    if !json {
        let _ = writeln!(stdout, "{}", take_line(&result));
    }
    match result.taken {
        true => exit::OK,
        false => exit::FAILED,
    }
}

fn take_line(r: &GateTakeResult) -> String {
    let Some(ask) = &r.ask else {
        return "no: no ask and no grant of this gate and subject".into();
    };
    let at = |time: &Option<String>| time.clone().unwrap_or_else(|| ask.asked_at.clone());
    let (id, asked) = (&ask.id, &ask.asked_at);
    if r.taken {
        let allowed = at(&ask.answered_at);
        return format!("taken: the grant of ask {id}, allowed at {allowed}, is used now");
    }
    match ask.state {
        GateState::Open => format!("no: ask {id} of {asked} is open, no answer yet"),
        GateState::Refused => format!("no: refused at {} (ask {id})", at(&ask.answered_at)),
        GateState::Used => format!("no: the grant was used at {} (ask {id})", at(&ask.used_at)),
        // A grant ends at `until`; an ask without an answer 2 h after it was made.
        GateState::Expired => match &ask.until {
            Some(until) => format!("no: the grant expired at {until} (ask {id})"),
            None => format!("no: ask {id} of {asked} expired without an answer"),
        },
        GateState::Unsent => format!("no: ask {id} of {asked} could not be sent"),
        GateState::Granted => format!("no: the grant of ask {id} is over"),
    }
}

/// `ghorc config`: one line per limit, with where its value comes from.
fn print_limits(r: &LimitsResult, stdout: &mut dyn Write) {
    for name in LIMITS {
        let Some(limit) = r.limits.get(name) else {
            continue;
        };
        let source = match limit.source {
            LimitSource::Default => "default",
            LimitSource::Saved => "saved",
            LimitSource::Flag => "start flag of the service",
        };
        let _ = writeln!(stdout, "{name} = {} ({source})", limit.value);
    }
    if let Some(total) = r.memory_total_mib {
        let _ = writeln!(stdout, "machine memory: {total} MiB");
    }
    let _ = (r.warning.iter()).try_for_each(|w| writeln!(stdout, "warning: {w}"));
    if let Some(s) = &r.screen {
        let roots = match s.trust_roots.join(";") {
            none if none.is_empty() => "none: trust is never pressed".into(),
            roots => roots,
        };
        let _ = writeln!(stdout, "screen_act = {}", u8::from(s.screen_act));
        let _ = writeln!(stdout, "accept_bypass = {}", u8::from(s.accept_bypass));
        let _ = writeln!(stdout, "trust_roots = {roots}");
        let _ = writeln!(stdout, "herdr_verified = {}", s.herdr_verified.join(","));
    }
}

/// Names of `config set` that are settings of the screens, not limits.
const SCREEN_SETTINGS: [&str; 4] = [
    "screen_act",
    "accept_bypass",
    "trust_roots",
    "herdr_verified",
];

/// The value of one screen setting: `0`/`1`, folders separated by `;` or versions of herdr
/// separated by `,` (`-`: none).
fn screen_value(name: &str, text: &str) -> Result<Value, String> {
    let separator = match name {
        "trust_roots" => Some(';'),
        "herdr_verified" => Some(','),
        _ => None,
    };
    if let Some(separator) = separator {
        let list: Vec<&str> = (text.split(separator).map(str::trim))
            .filter(|r| !r.is_empty() && *r != "-")
            .collect();
        return Ok(json!(list));
    }
    match text {
        "0" => Ok(json!(false)),
        "1" => Ok(json!(true)),
        _ => Err(format!("{name}: 0 or 1, not {text}")),
    }
}

/// `config [--json]` is `limits`; `config set NAME VALUE ... [--json]` is `set_limits`, or
/// `set_screen` for the settings of the screens.
fn parse_config(rest: &[String]) -> Result<Invocation, String> {
    let json = rest.iter().any(|a| a == "--json");
    let words: Vec<&str> = (rest.iter())
        .map(String::as_str)
        .filter(|a| *a != "--json")
        .collect();
    let mut args = Map::new();
    let cmd = match words.split_first() {
        None => "limits",
        Some((&"set", pairs)) if !pairs.is_empty() && pairs.len() % 2 == 0 => {
            let screen = pairs.chunks(2).filter(|p| SCREEN_SETTINGS.contains(&p[0]));
            let screen = screen.count();
            if screen > 0 && screen < pairs.len() / 2 {
                return Err("set limits and screen settings in two calls".into());
            }
            for pair in pairs.chunks(2) {
                let (name, text) = (pair[0], pair[1]);
                let value = if screen > 0 {
                    screen_value(name, text)?
                } else {
                    let n: u64 = text
                        .parse()
                        .map_err(|_| format!("{name}: not a non-negative integer: {text}"))?;
                    json!(n)
                };
                if args.insert(name.to_string(), value).is_some() {
                    return Err(format!("{name} given twice"));
                }
            }
            if screen > 0 {
                "set_screen"
            } else {
                "set_limits"
            }
        }
        _ => return Err("use `config` or `config set NAME VALUE [NAME VALUE ...]`".into()),
    };
    Ok(Invocation {
        cmd: cmd.to_string(),
        json,
        args,
    })
}

/// `report`, `reports` and `wake done` are about the pane of the caller unless they name
/// another, a session or (the last two) a project: `HERDR_PANE_ID`, else `HC_TERMINAL_ID`.
/// `reports --take`, `wake done` and `clear` carry it always: they are refused by the pane of the
/// caller.
fn fill_pane(cmd: &str, args: &mut Map<String, Value>, var: &dyn Fn(&str) -> Option<String>) {
    // `flow claim` and `flow done` act for the session of the pane of the caller, always: the
    // service knows the holder by that pane, never by a name given (`parse` refuses one).
    let worker = flow_work(cmd, args);
    if !matches!(cmd, "report" | "reports" | "wake_done" | "clear") && !worker {
        return;
    }
    let leads = matches!(cmd, "wake_done" | "clear") || args.get("take") == Some(&json!(true));
    let named = |f: &&str| args.contains_key(*f);
    if !worker
        && (args.contains_key("pane") || !leads && ["session_id", "project"].iter().any(named))
    {
        return;
    }
    let pane = ["HERDR_PANE_ID", "HC_TERMINAL_ID"]
        .iter()
        .find_map(|n| var(n).filter(|v| !v.is_empty()));
    if let Some(pane) = pane {
        args.insert("pane".into(), json!(pane));
    }
}

/// `flow claim` and `flow done`: the work of a worker of the flow.
fn flow_work(cmd: &str, args: &Map<String, Value>) -> bool {
    cmd == "flow_edit"
        && matches!(
            args.get("op").and_then(Value::as_str),
            Some("claim" | "done")
        )
}

fn parse(argv: &[String], stdin: &mut dyn Read) -> Result<Invocation, String> {
    let (cmd, mut rest) = argv.split_first().ok_or("no command")?;
    if cmd == "config" {
        return parse_config(rest);
    }
    // `wake done` is the command `wake_done`, `fact show ID` is `fact_show`.
    let (joined, shows) = (String::from("wake_done"), String::from("fact_show"));
    let (orders, approve) = (String::from("order_run"), String::from("orders_approve"));
    let alarm = String::from("alarm_test");
    let (ask, take) = (String::from("gate_ask"), String::from("gate_take"));
    let (flow, edit) = (String::from("flow"), String::from("flow_edit"));
    let mut shown = Vec::new();
    let mut owned: Vec<String>;
    let cmd = match (cmd.as_str(), rest.split_first()) {
        ("wake", Some((done, after))) if done == "done" => {
            rest = after;
            &joined
        }
        ("fact", Some((show, after))) if show == "show" => {
            let (id, after) = after.split_first().ok_or("fact show needs an id")?;
            (shown, rest) = (vec![("id", json!(id))], after);
            &shows
        }
        ("gate", Some((word, after))) if word == "ask" || word == "take" => {
            rest = after;
            if word == "ask" { &ask } else { &take }
        }
        ("order", Some((run, after))) if run == "run" => {
            let [project, name, after @ ..] = after else {
                return Err("order run needs a project and a name".into());
            };
            (shown, rest) = (
                vec![("project", json!(project)), ("name", json!(name))],
                after,
            );
            &orders
        }
        ("alarm", Some((word, after))) if word == "test" => {
            rest = after;
            &alarm
        }
        ("flow", Some((word, after))) if !word.starts_with("--") => {
            // `--diff` turns `journal` into `diff`.
            let diff = after.iter().any(|a| a == "--diff");
            owned = after.iter().filter(|a| *a != "--diff").cloned().collect();
            let (cmd, fields): (&String, Vec<(&'static str, Value)>) =
                match (word.as_str(), &owned[..]) {
                    ("show", [p, i, ..]) => (
                        &flow,
                        vec![
                            ("view", json!("show")),
                            ("project", json!(p)),
                            ("item", json!(i)),
                        ],
                    ),
                    ("journal", [p, ..]) => {
                        let view = if diff { "diff" } else { "journal" };
                        (&flow, vec![("view", json!(view)), ("project", json!(p))])
                    }
                    ("check", [p, ..]) => {
                        (&flow, vec![("view", json!("check")), ("project", json!(p))])
                    }
                    ("add", [p, i, b, ..]) => (
                        &edit,
                        vec![
                            ("op", json!("add")),
                            ("project", json!(p)),
                            ("item", json!(i)),
                            ("branch", json!(b)),
                        ],
                    ),
                    ("set", [p, i, ..]) => (
                        &edit,
                        vec![
                            ("op", json!("set")),
                            ("project", json!(p)),
                            ("item", json!(i)),
                        ],
                    ),
                    ("driver", [p, i, d, ..]) => (
                        &edit,
                        vec![
                            ("op", json!("driver")),
                            ("project", json!(p)),
                            ("item", json!(i)),
                            ("driver", json!(d)),
                        ],
                    ),
                    ("mode", [p, m, ..]) => (
                        &edit,
                        vec![
                            ("op", json!("mode")),
                            ("project", json!(p)),
                            ("mode", json!(m)),
                        ],
                    ),
                    ("resume" | "claim", [p, ..]) => {
                        (&edit, vec![("op", json!(word)), ("project", json!(p))])
                    }
                    ("release" | "done", [p, i, ..]) => (
                        &edit,
                        vec![
                            ("op", json!(word)),
                            ("project", json!(p)),
                            ("item", json!(i)),
                        ],
                    ),
                    _ => return Err(format!("flow {word}: see the usage of flow")),
                };
            let used = match word.as_str() {
                "add" | "driver" => 3,
                "show" | "set" | "mode" | "release" | "done" => 2,
                _ => 1,
            };
            if diff && word != "journal" {
                return Err("--diff goes with flow journal".into());
            }
            owned.drain(..used);
            (shown, rest) = (fields, &owned[..]);
            cmd
        }
        ("ack", Some((id, after))) if !id.starts_with("--") => {
            (shown, rest) = (vec![("alert_id", json!(id))], after);
            cmd
        }
        ("orders", Some((word, after))) if word == "approve" => {
            let (project, after) = after
                .split_first()
                .ok_or("orders approve needs a project")?;
            (shown, rest) = (vec![("project", json!(project))], after);
            &approve
        }
        _ => cmd,
    };
    if !Command::NAMES.contains(&cmd.as_str()) {
        return Err(format!("unknown command {cmd:?}"));
    }
    let mut json = false;
    let mut source: Option<String> = None;
    let mut flags: Vec<(&'static str, Value)> = shown;
    let mut it = rest.iter();
    while let Some(flag) = it.next() {
        if flag == "--json" {
            json = true;
        } else if flag == "--take" {
            flags.push(("take", json!(true)));
        } else if flag == "--draft" {
            flags.push(("draft", json!(true)));
        } else if cmd == "flow_edit" && flag == "--renew" {
            flags.push(("renew", json!(true)));
        } else if cmd == "submit" && flag == "--report" {
            flags.push(("report", json!(true)));
        } else if cmd == "hold" && flag == "--priority" {
            let text = it.next().ok_or_else(|| format!("{flag} needs a value"))?;
            let n: i32 = text
                .parse()
                .map_err(|_| format!("{flag}: not an integer: {text}"))?;
            if flags.iter().any(|(name, _)| *name == "priority") {
                return Err(format!("{flag} given twice"));
            }
            flags.push(("priority", json!(n)));
        } else if cmd == "ack" && flag == "--by" {
            let name = it.next().ok_or_else(|| format!("{flag} needs a value"))?;
            flags.push(("by", json!(name)));
        } else if cmd == "sweep" && flag == "--orphans" {
            flags.push(("orphans", json!(true)));
        } else if cmd == "alarm_test" && flag == "--notify" {
            flags.push(("notify", json!(true)));
        // `clear` has flags of its own: `--limit` is no number there.
        } else if cmd == "clear" && flag == "--limit" {
            flags.push(("limit", json!(true)));
        } else if cmd == "clear" && flag == "--probe" {
            flags.push(("probe", json!(true)));
        } else if cmd == "clear" && flag == "--screen" {
            flags.push(("screen", json!(true)));
        } else if cmd == "clear" && flag == "--storm" {
            let name = it.next().ok_or_else(|| format!("{flag} needs a value"))?;
            flags.push(("storm", json!(name)));
        } else if flag == "--args" {
            let path = it.next().ok_or_else(|| format!("{flag} needs a value"))?;
            if source.replace(path.clone()).is_some() {
                return Err("--args given twice".into());
            }
        } else if let Some((_, field, numeric)) = FIELD_FLAGS.iter().find(|(f, _, _)| f == flag) {
            let text = it.next().ok_or_else(|| format!("{flag} needs a value"))?;
            let value = if *numeric {
                let n: u64 = text
                    .parse()
                    .map_err(|_| format!("{flag}: not a non-negative integer: {text}"))?;
                json!(n)
            } else {
                json!(text)
            };
            if flags.iter().any(|(name, _)| name == field) {
                return Err(format!("{flag} given twice"));
            }
            flags.push((field, value));
        } else {
            return Err(format!("unknown argument {flag:?}"));
        }
    }

    let mut args = match source {
        None => Map::new(),
        Some(path) => {
            let text = if path == "-" {
                let mut s = String::new();
                stdin
                    .read_to_string(&mut s)
                    .map_err(|e| format!("cannot read stdin: {e}"))?;
                s
            } else {
                std::fs::read_to_string(&path).map_err(|e| format!("cannot read {path}: {e}"))?
            };
            // `from_str` rejects a BOM, which the protocol does not allow either.
            match serde_json::from_str::<Value>(&text) {
                Ok(Value::Object(map)) => map,
                Ok(_) => return Err(format!("{path}: the arguments must be a JSON object")),
                Err(e) => return Err(format!("{path}: not JSON: {e}")),
            }
        }
    };
    for (field, value) in flags {
        if args.contains_key(field) {
            return Err(format!("{field} is both a flag and in the arguments file"));
        }
        args.insert(field.to_string(), value);
    }
    if flow_work(cmd, &args)
        && let Some(f) = ["session_id", "pane"]
            .iter()
            .find(|f| args.contains_key(**f))
    {
        return Err(format!(
            "flow claim and flow done are for the session of the pane of the caller: {f} is not taken"
        ));
    }
    fill_pane(cmd, &mut args, &|name| std::env::var(name).ok());
    Ok(Invocation {
        cmd: cmd.clone(),
        json,
        args,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_ok(argv: &[&str]) -> Invocation {
        let argv: Vec<String> = argv.iter().map(|s| s.to_string()).collect();
        parse(&argv, &mut std::io::empty()).expect("parses")
    }

    fn parse_err(argv: &[&str]) -> String {
        let argv: Vec<String> = argv.iter().map(|s| s.to_string()).collect();
        parse(&argv, &mut std::io::empty()).err().expect("fails")
    }

    #[test]
    fn sweep_reads_and_names_the_orphans_only_when_asked() {
        let inv = parse_ok(&["sweep"]);
        assert_eq!((inv.cmd.as_str(), inv.args.len()), ("sweep", 0));
        let inv = parse_ok(&["sweep", "--orphans", "--json"]);
        assert!(inv.json);
        assert_eq!(Value::Object(inv.args), json!({"orphans": true}));
        parse_err(&["status", "--orphans"]);
        assert!(Command::READS.contains(&"sweep"));
        let r: SweepResult = serde_json::from_value(json!({
            "limit": 1, "candidates": [{"pid": 7, "image": "node.exe", "age_s": 9,
            "session_id": "s1", "title": "lead-a", "rule": "claude_gone"}],
            "orphans": [{"pid": 8, "image": "cmd.exe", "age_s": 3, "ppid": 2}]
        }))
        .unwrap();
        let mut out = Vec::new();
        print_sweep(&r, &mut out);
        let text = String::from_utf8(out).unwrap();
        assert!(text.contains("report only"), "{text}");
        assert!(
            text.contains("pid 7 node.exe age 9s session s1 (lead-a) rule claude_gone"),
            "{text}"
        );
        assert!(
            text.contains("pid 8 cmd.exe age 3s parent 2 gone"),
            "{text}"
        );
    }

    #[test]
    fn orders_approve_names_a_project_and_is_not_for_a_worker() {
        let inv = parse_ok(&["orders", "approve", "vids"]);
        assert_eq!(inv.cmd, "orders_approve");
        assert_eq!(Value::Object(inv.args), json!({"project": "vids"}));
        parse_err(&["orders", "approve"]);
        let role = |role: &'static str| move |_: &str| Some(role.to_string());
        for barred in ["worker", "Worker ", "interlocutor"] {
            assert!(
                refused_here("orders_approve", &role(barred)).is_some(),
                "{barred}"
            );
        }
        for free in ["", "lead"] {
            assert_eq!(refused_here("orders_approve", &role(free)), None, "{free}");
        }
        assert_eq!(refused_here("orders_approve", &|_: &str| None), None);
        assert_eq!(refused_here("orders", &role("worker")), None);
        let inv = parse_ok(&["alarm", "test", "--project", "vids", "--notify"]);
        assert_eq!(inv.cmd, "alarm_test");
        assert_eq!(
            Value::Object(inv.args),
            json!({"project": "vids", "notify": true})
        );
        assert!(refused_here("alarm_test", &role("worker")).is_some());
        assert_eq!(refused_here("alarm_test", &role("lead")), None);
    }

    #[test]
    fn ack_names_an_alert_and_is_not_for_a_worker_and_watch_is_a_read() {
        let inv = parse_ok(&["ack", "lead_missing:vids", "--by", "owner"]);
        assert_eq!(inv.cmd, "ack");
        assert_eq!(
            Value::Object(inv.args),
            json!({"alert_id": "lead_missing:vids", "by": "owner"})
        );
        parse_err(&["ack", "a:b", "--by"]);
        let worker = |_: &str| Some("worker".to_string());
        assert!(refused_here("ack", &worker).is_some());
        assert_eq!(refused_here("ack", &|_: &str| Some("lead".into())), None);
        let inv = parse_ok(&["watch", "--project", "vids"]);
        assert_eq!((inv.cmd.as_str(), inv.args.len()), ("watch", 1));
        assert_eq!(refused_here("watch", &worker), None);
        // A worker of the flow claims and reports; it changes nothing else of the flow.
        for (argv, refused) in [
            (&["flow", "claim", "vids"][..], false),
            (
                &[
                    "flow",
                    "done",
                    "vids",
                    "x",
                    "--generation",
                    "1",
                    "--outcome",
                    "done",
                ][..],
                false,
            ),
            (&["flow", "release", "vids", "x"][..], true),
            (&["flow", "resume", "vids"][..], true),
        ] {
            let inv = parse_ok(argv);
            assert_eq!(
                refused_here(checked_as(&inv), &worker).is_some(),
                refused,
                "{argv:?}"
            );
        }
    }

    #[test]
    fn the_gate_commands_read_their_flags_and_are_for_every_role() {
        let flags = ["--project", "p", "--gate", "ci-retry", "--subject", "job 1"];
        for (word, cmd) in [("ask", "gate_ask"), ("take", "gate_take")] {
            let argv: Vec<&str> = [&["gate", word][..], &flags].concat();
            let inv = parse_ok(&argv);
            assert_eq!((inv.cmd.as_str(), inv.args.len()), (cmd, 3));
            let worker = |_: &str| Some("worker".into());
            assert_eq!(refused_here(cmd, &worker), None);
        }
        assert_eq!(parse_ok(&["gates", "--project", "p"]).cmd, "gates");
        parse_err(&["gate"]);
        parse_err(&["gate", "allow", "abcde12345"]);
        parse_err(&["gate", "grant"]);
    }

    #[test]
    fn gate_take_exits_0_for_a_grant_1_for_none_and_2_when_it_cannot_tell() {
        let ask = json!({"id": "abcde12345", "project": "p", "gate": "g", "subject": "s",
            "state": "refused", "asked_at": "A", "answered_at": "B"});
        let said = |frame: Value| {
            let (mut out, mut err) = (Vec::new(), Vec::new());
            let code = print_take(false, "", &frame, &mut out, &mut err);
            (code, String::from_utf8(out).unwrap())
        };
        let ok = |result: Value| json!({"ok": true, "result": result});
        let (code, line) = said(ok(json!({"taken": true, "ask": ask})));
        assert_eq!(code, 0);
        assert!(line.starts_with("taken:"), "{line}");
        let (code, line) = said(ok(json!({"taken": false, "ask": ask})));
        assert_eq!(
            (code, line.as_str()),
            (1, "no: refused at B (ask abcde12345)\n")
        );
        assert_eq!(said(ok(json!({"taken": false}))).0, 1);
        assert_eq!(said(ok(json!({}))).0, 2);
        let error = json!({"ok": false, "error": {"code": "daemon_unavailable", "message": "m"}});
        assert_eq!(said(error).0, 2);
    }

    #[test]
    fn hold_takes_a_signed_priority() {
        let inv = parse_ok(&["hold", "--priority", "-10"]);
        assert_eq!(Value::Object(inv.args), json!({"priority": -10}));
        parse_err(&["hold", "--priority"]);
        parse_err(&["hold", "--priority", "high"]);
        parse_err(&["hold", "--priority", "1", "--priority", "2"]);
        parse_err(&["get", "--priority", "1"]);
    }

    #[test]
    fn flags_fill_args() {
        let inv = parse_ok(&["get", "--project", "demo", "--run-id", "t1", "--json"]);
        assert!(inv.json);
        assert_eq!(
            Value::Object(inv.args),
            json!({"project": "demo", "run_id": "t1"})
        );
        let inv = parse_ok(&["events", "--after", "7", "--limit", "5"]);
        assert_eq!(Value::Object(inv.args), json!({"after": 7, "limit": 5}));
        let inv = parse_ok(&["logs", "--tail", "100"]);
        assert_eq!(Value::Object(inv.args), json!({"tail_bytes": 100}));
    }

    #[test]
    fn the_report_commands_read_their_flags_and_the_pane_of_the_caller() {
        let inv = parse_ok(&[
            "report",
            "--state",
            "done",
            "--text",
            "r.md",
            "--session",
            "s1",
        ]);
        assert_eq!(inv.cmd, "report");
        assert_eq!(
            Value::Object(inv.args),
            json!({"state": "done", "text": "r.md", "session_id": "s1"})
        );
        // With `--pane`: else `take` carries the pane of whoever runs the test.
        let inv = parse_ok(&["reports", "--take", "--project", "demo", "--pane", "p"]);
        assert_eq!(
            Value::Object(inv.args),
            json!({"take": true, "project": "demo", "pane": "p"})
        );
        let inv = parse_ok(&[
            "wake",
            "done",
            "--outcome",
            "tell",
            "--reason",
            "x",
            "--pane",
            "p",
        ]);
        assert_eq!(inv.cmd, "wake_done");
        assert_eq!(
            Value::Object(inv.args),
            json!({"outcome": "tell", "reason": "x", "pane": "p"})
        );
        assert!(parse_err(&["wake", "--outcome", "act"]).contains("unknown command"));

        let env = |set: &'static [(&str, &str)]| {
            move |name: &str| {
                let found = set.iter().find(|(n, _)| *n == name);
                found.map(|(_, v)| v.to_string())
            }
        };
        let filled = |cmd: &str, args: Value, var: &dyn Fn(&str) -> Option<String>| {
            let Value::Object(mut args) = args else {
                panic!("an object")
            };
            fill_pane(cmd, &mut args, var);
            args.get("pane").cloned()
        };
        let both = env(&[("HERDR_PANE_ID", "h"), ("HC_TERMINAL_ID", "c")]);
        let hc = env(&[("HERDR_PANE_ID", ""), ("HC_TERMINAL_ID", "c")]);
        for cmd in ["report", "reports", "wake_done", "clear"] {
            assert_eq!(filled(cmd, json!({}), &both), Some(json!("h")), "{cmd}");
            assert_eq!(filled(cmd, json!({}), &hc), Some(json!("c")), "{cmd}");
            assert_eq!(filled(cmd, json!({}), &env(&[])), None);
            for named in ["session_id", "project"] {
                let want = matches!(cmd, "wake_done" | "clear").then(|| json!("h"));
                assert_eq!(filled(cmd, json!({ named: "x" }), &both), want, "{cmd}");
            }
        }
        // `take` is the lead's: the pane of the caller goes with it, a project named or not.
        let take = json!({"take": true, "project": "x"});
        assert_eq!(filled("reports", take, &both), Some(json!("h")));
        // A worker of the flow: the pane of the caller goes, whatever is named.
        for op in ["claim", "done"] {
            let args = json!({"op": op, "project": "vids", "item": "x"});
            assert_eq!(filled("flow_edit", args, &both), Some(json!("h")), "{op}");
            let args = json!({"op": op, "project": "vids"});
            assert_eq!(filled("flow_edit", args, &hc), Some(json!("c")), "{op}");
        }
        let release = json!({"op": "release", "project": "vids", "item": "x"});
        assert_eq!(filled("flow_edit", release, &both), None);
        assert_eq!(filled("status", json!({}), &both), None);
    }

    #[test]
    fn bad_calls_are_usage_errors() {
        assert!(parse_err(&["frobnicate"]).contains("unknown command"));
        assert!(parse_err(&["get", "--bogus"]).contains("unknown argument"));
        assert!(parse_err(&["events", "--after", "x"]).contains("not a non-negative"));
        assert!(parse_err(&["get", "--project"]).contains("needs a value"));
        assert!(parse_err(&["get", "--args", "Z:/nope.json"]).contains("cannot read"));
        assert!(parse_err(&[]).contains("no command"));
        // One name for the arguments file, as in the protocol: no alias.
        assert!(parse_err(&["get", "--request", "x.json"]).contains("unknown argument"));
        assert!(parse_ok(&["hold"]).args.is_empty());
        // A worker of the flow names no session: it is that of its pane.
        for argv in [
            &["flow", "claim", "vids", "--session-id", "a"][..],
            &[
                "flow",
                "claim",
                "vids",
                "--item",
                "x",
                "--renew",
                "--session",
                "a",
            ][..],
            &[
                "flow",
                "done",
                "vids",
                "x",
                "--generation",
                "1",
                "--outcome",
                "done",
                "--pane",
                "w",
            ][..],
        ] {
            assert!(parse_err(argv).contains("is not taken"), "{argv:?}");
        }
    }

    #[test]
    fn config_is_limits_and_set_limits() {
        let inv = parse_ok(&["config", "--json"]);
        assert_eq!((inv.cmd.as_str(), inv.json), ("limits", true));
        let inv = parse_ok(&["config", "set", "slots", "50", "heavy_slots", "2"]);
        assert_eq!(inv.cmd, "set_limits");
        assert_eq!(
            Value::Object(inv.args),
            json!({"slots": 50, "heavy_slots": 2})
        );
        assert!(parse_err(&["config", "set"]).contains("config set"));
        assert!(parse_err(&["config", "set", "slots"]).contains("config set"));
        assert!(parse_err(&["config", "set", "slots", "-1"]).contains("not a non-negative"));
        assert!(parse_err(&["config", "set", "slots", "1", "slots", "2"]).contains("twice"));
        assert!(parse_err(&["config", "get"]).contains("config set"));
    }

    #[test]
    fn config_of_the_screens_and_expect() {
        let inv = parse_ok(&[
            "config",
            "set",
            "screen_act",
            "0",
            "trust_roots",
            "D:\\a; E:\\b",
        ]);
        assert_eq!(inv.cmd, "set_screen");
        assert_eq!(
            Value::Object(inv.args),
            json!({"screen_act": false, "trust_roots": ["D:\\a", "E:\\b"]})
        );
        let inv = parse_ok(&["config", "set", "trust_roots", "-"]);
        assert_eq!(Value::Object(inv.args), json!({"trust_roots": []}));
        let inv = parse_ok(&["config", "set", "herdr_verified", "0.9.5, 0.9.6"]);
        assert_eq!(
            (inv.cmd.as_str(), Value::Object(inv.args)),
            ("set_screen", json!({"herdr_verified": ["0.9.5", "0.9.6"]}))
        );
        let mut inv = parse_ok(&[
            "clear", "--limit", "--screen", "--probe", "--storm", "a1", "--pane", "p",
        ]);
        let pane = inv.args.remove("pane");
        assert_eq!(
            (pane, Value::Object(inv.args)),
            (
                Some(json!("p")),
                json!({"limit": true, "screen": true, "probe": true, "storm": "a1"})
            )
        );
        assert!(parse_err(&["config", "set", "accept_bypass", "yes"]).contains("0 or 1"));
        assert!(
            parse_err(&["config", "set", "slots", "1", "screen_act", "1"]).contains("two calls")
        );
        let inv = parse_ok(&[
            "expect",
            "--pane",
            "w1:p2",
            "--cwd",
            "D:\\w",
            "--title",
            "a1",
            "--session-id",
            "u",
            "--ttl",
            "90",
        ]);
        assert_eq!(
            Value::Object(inv.args),
            json!({"pane": "w1:p2", "cwd": "D:\\w", "title": "a1", "session_id": "u", "ttl_s": 90})
        );
    }

    #[test]
    fn flag_and_args_file_with_one_field_clash() {
        let dir = std::env::temp_dir().join(format!("ghorc-cli-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("args.json");
        std::fs::write(&file, r#"{"project":"a"}"#).unwrap();
        let path = file.to_str().unwrap();
        assert!(parse_err(&["get", "--args", path, "--project", "b"]).contains("both"));
        let inv = parse_ok(&["get", "--args", path, "--run-id", "r"]);
        assert_eq!(
            Value::Object(inv.args),
            json!({"project": "a", "run_id": "r"})
        );
        std::fs::write(&file, "[1]").unwrap();
        assert!(parse_err(&["get", "--args", path]).contains("JSON object"));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
