//! Every sample in `docs/v2/samples` parses into its contract type and serializes back
//! to the same JSON value: no field is lost, renamed or added.

use std::fs;
use std::path::{Path, PathBuf};

use ghorc::proto::*;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

const COMMANDS: [&str; 37] = Command::NAMES;

const ERRORS: [ErrorCode; 8] = [
    ErrorCode::VersionMismatch,
    ErrorCode::Draining,
    ErrorCode::DaemonUnavailable,
    ErrorCode::InvalidRequest,
    ErrorCode::NotFound,
    ErrorCode::Conflict,
    ErrorCode::CursorExpired,
    ErrorCode::Internal,
];

/// More samples of one code: `error-<name>.request.json` and `.response.json`, and the flag
/// in `details` that tells the case.
const ERROR_VARIANTS: [(&str, ErrorCode, &str); 2] = [
    ("conflict-closed", ErrorCode::Conflict, "closed"),
    ("conflict-pruned", ErrorCode::Conflict, "pruned"),
];

/// A second answer to `status.request.json`: more sessions than `status` shows.
const STATUS_TRUNCATED: &str = "status-truncated.response.json";

fn samples_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../docs/v2/samples")
}

fn load(name: &str) -> Value {
    let path = samples_dir().join(name);
    let text = fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("{name}: not JSON: {e}"))
}

/// Parse `value` as `T`, serialize back, require equality.
fn roundtrip<T: Serialize + DeserializeOwned>(name: &str, value: &Value) -> T {
    let typed: T = serde_json::from_value(value.clone())
        .unwrap_or_else(|e| panic!("{name}: does not parse: {e}"));
    let back = serde_json::to_value(&typed).unwrap();
    assert_eq!(&back, value, "{name}: round trip changed the value");
    typed
}

fn check<T: Serialize + DeserializeOwned>(name: &str, value: &Value) {
    roundtrip::<T>(name, value);
}

fn response_for(cmd: &str, name: &str, value: &Value) {
    match cmd {
        "hello" => check::<Response<HelloResult>>(name, value),
        "submit" => check::<Response<SubmitResult>>(name, value),
        "get" | "cancel" => check::<Response<RunResult>>(name, value),
        "list" => check::<Response<ListResult>>(name, value),
        "logs" => check::<Response<LogsResult>>(name, value),
        "events" => check::<Response<EventsResult>>(name, value),
        "heartbeat" => check::<Response<HeartbeatResult>>(name, value),
        "drain" => check::<Response<DrainResult>>(name, value),
        "status" => check::<Response<StatusResult>>(name, value),
        "session" => check::<Response<SessionResult>>(name, value),
        "hold" => check::<Response<HoldResult>>(name, value),
        "unhold" => check::<Response<UnholdResult>>(name, value),
        "limits" | "set_limits" | "set_screen" => check::<Response<LimitsResult>>(name, value),
        "expect" => check::<Response<ExpectResult>>(name, value),
        "report" => check::<Response<ReportResult>>(name, value),
        "reports" => check::<Response<ReportsResult>>(name, value),
        "wake_done" => check::<Response<WakeDoneResult>>(name, value),
        "fact" => check::<Response<FactResult>>(name, value),
        "fact_show" => check::<Response<FactInfo>>(name, value),
        "clear" => check::<Response<ClearResult>>(name, value),
        "orders" | "orders_approve" => check::<Response<OrdersResult>>(name, value),
        "order_run" => check::<Response<OrderRunResult>>(name, value),
        "alarm_test" => check::<Response<AlarmTestResult>>(name, value),
        // `flow` answers with one of its views (protocol 4.16): their rows are plain JSON.
        "flow" => check::<Response<Value>>(name, value),
        "flow_edit" => check::<Response<FlowItemInfo>>(name, value),
        "receipt_put" => check::<Response<ReceiptPutResult>>(name, value),
        "receipt_policy" => check::<Response<ReceiptPolicyResult>>(name, value),
        "ack" => check::<Response<AckResult>>(name, value),
        "watch" => check::<Response<WatchResult>>(name, value),
        "gate_ask" => check::<Response<GateAskResult>>(name, value),
        "gate_take" => check::<Response<GateTakeResult>>(name, value),
        "gates" => check::<Response<GatesResult>>(name, value),
        "sweep" => check::<Response<SweepResult>>(name, value),
        other => panic!("no result type for {other}"),
    }
}

#[test]
fn command_samples_round_trip() {
    for cmd in COMMANDS {
        let req_name = format!("{cmd}.request.json");
        let req: Request = roundtrip(&req_name, &load(&req_name));
        assert_eq!(req.cmd, cmd, "{req_name}: wrong cmd");
        assert_eq!(req.proto, PROTO, "{req_name}: proto");
        // The typed args keep every field of the sample.
        let typed = req
            .command()
            .unwrap_or_else(|e| panic!("{req_name}: args do not parse: {e}"));
        assert_eq!(typed.name(), cmd, "{req_name}: wrong command");
        let back = serde_json::to_value(&typed).unwrap();
        assert_eq!(
            back["args"], req.args,
            "{req_name}: typed args lost a field"
        );

        let resp_name = format!("{cmd}.response.json");
        let resp = load(&resp_name);
        response_for(cmd, &resp_name, &resp);
        assert_eq!(resp["ok"], Value::Bool(true), "{resp_name}: ok");
        assert_eq!(
            resp["id"].as_str(),
            Some(req.id.as_str()),
            "{resp_name}: id echo"
        );
    }
}

#[test]
fn error_samples_round_trip() {
    for code in ERRORS {
        let code_name = serde_json::to_value(code).unwrap();
        error_sample(code_name.as_str().unwrap(), code);
    }
    for (name, code, flag) in ERROR_VARIANTS {
        let details = error_sample(name, code).details.expect("details");
        assert_eq!(
            details[flag],
            Value::Bool(true),
            "error-{name}: details.{flag}"
        );
    }
}

/// Checks `error-<code_name>.request.json` and `.response.json`; returns the error.
fn error_sample(code_name: &str, code: ErrorCode) -> ErrorBody {
    let req_name = format!("error-{code_name}.request.json");
    let req_value = load(&req_name);
    // The envelope of every request sample reads, whatever its version and args.
    let req: Request = roundtrip(&req_name, &req_value);
    match code {
        // args do not match the contract
        ErrorCode::InvalidRequest => {
            assert!(req.command().is_err(), "{req_name}: args must not parse")
        }
        // another version: its cmd and args need not be ours (`hold {}` is not)
        ErrorCode::VersionMismatch => {
            assert_ne!(req.proto, PROTO, "{req_name}: proto");
            assert!(
                req.command().is_err(),
                "{req_name}: shows args of another version"
            );
        }
        _ => {
            req.command()
                .unwrap_or_else(|e| panic!("{req_name}: args do not parse: {e}"));
        }
    }

    let resp_name = format!("error-{code_name}.response.json");
    let resp: Response<Value> = roundtrip(&resp_name, &load(&resp_name));
    let err = resp
        .clone()
        .into_result()
        .expect_err("error sample must be an error");
    assert_eq!(err.code, code, "{resp_name}: code");
    assert_eq!(err.retry, code.retry(), "{resp_name}: retry class");
    // The id of a readable envelope is echoed in every error, invalid_request included.
    assert_eq!(resp.id.as_deref(), Some(req.id.as_str()), "{resp_name}: id");
    if code == ErrorCode::CursorExpired {
        assert!(
            err.details
                .as_ref()
                .is_some_and(|d| d["oldest_seq"].is_u64())
        );
    }
    err
}

#[test]
fn every_sample_is_covered() {
    let mut expected: Vec<String> = Vec::new();
    for cmd in COMMANDS {
        expected.push(format!("{cmd}.request.json"));
        expected.push(format!("{cmd}.response.json"));
    }
    for code in ERRORS {
        let n = serde_json::to_value(code).unwrap();
        expected.push(format!("error-{}.request.json", n.as_str().unwrap()));
        expected.push(format!("error-{}.response.json", n.as_str().unwrap()));
    }
    for (name, _, _) in ERROR_VARIANTS {
        expected.push(format!("error-{name}.request.json"));
        expected.push(format!("error-{name}.response.json"));
    }
    expected.push(STATUS_TRUNCATED.to_string());
    expected.sort();
    let mut found: Vec<String> = fs::read_dir(samples_dir())
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .filter(|n| n.ends_with(".json"))
        .collect();
    found.sort();
    assert_eq!(found, expected);
}

#[test]
fn truncated_status_sample_shows_a_full_list() {
    let value = load(STATUS_TRUNCATED);
    let resp: Response<StatusResult> = roundtrip(STATUS_TRUNCATED, &value);
    assert_eq!(
        resp.id.as_deref(),
        load("status.request.json")["id"].as_str()
    );
    let status = resp.into_result().expect("ok");
    assert_eq!(status.truncated, Some(true));
    assert_eq!(status.sessions.len(), defaults::STATUS_SESSIONS_MAX);
    // The most recent first.
    assert!(
        status
            .sessions
            .windows(2)
            .all(|w| w[0].last_seen > w[1].last_seen)
    );
}

/// Every event, outcome and alert in any sample: what can reach the event stream.
fn event_like(v: &Value, out: &mut Vec<Value>) {
    match v {
        Value::Object(map) => {
            for (key, child) in map {
                match key.as_str() {
                    "events" => out.extend(child.as_array().into_iter().flatten().cloned()),
                    "outcome" | "alert" => out.push(child.clone()),
                    "alerts" => out.extend(child.as_array().into_iter().flatten().cloned()),
                    _ => {}
                }
                event_like(child, out);
            }
        }
        Value::Array(items) => items.iter().for_each(|i| event_like(i, out)),
        _ => {}
    }
}

/// No string anywhere in `v` looks like a file path.
fn strings_without_paths(name: &str, v: &Value) {
    match v {
        Value::String(s) => {
            let path = s.contains(":/") || s.contains('\\');
            assert!(!path, "{name}: event field carries a path: {s}");
        }
        Value::Array(items) => items.iter().for_each(|i| strings_without_paths(name, i)),
        Value::Object(map) => map.values().for_each(|i| strings_without_paths(name, i)),
        _ => {}
    }
}

#[test]
fn events_carry_no_secret_fields() {
    let mut names: Vec<String> = fs::read_dir(samples_dir())
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .filter(|n| n.ends_with(".response.json"))
        .collect();
    names.sort();
    let mut seen = 0;
    for name in names {
        let mut found = Vec::new();
        event_like(&load(&name), &mut found);
        for item in found {
            seen += 1;
            let text = item.to_string();
            for word in [
                "\"env\"",
                "\"set\"",
                "\"stdin\"",
                "\"cmd\"",
                "\"path\"",
                "prompt",
            ] {
                assert!(
                    !text.contains(word),
                    "{name}: an event carries {word}: {text}"
                );
            }
            strings_without_paths(&name, &item);
            if item["kind"] == "cancelled" {
                let reason = item["reason"].as_str().unwrap_or("");
                assert!(reason.chars().count() <= defaults::CANCEL_REASON_MAX_CHARS);
            }
        }
    }
    assert!(seen > 20, "only {seen} event-like values found");
}

#[test]
fn one_run_is_described_alike_in_every_sample() {
    // The same key with the same fingerprint has the same request fields everywhere.
    let mut by_key: std::collections::BTreeMap<String, Value> = Default::default();
    for name in ["submit", "get", "cancel", "list"] {
        let v = load(&format!("{name}.response.json"));
        let runs: Vec<Value> = match v["result"].get("runs") {
            Some(runs) => runs.as_array().unwrap().clone(),
            None => vec![v["result"]["run"].clone()],
        };
        for run in runs {
            let key = format!(
                "{}/{} {}",
                run["project"], run["run_id"], run["fingerprint"]
            );
            let fields: Value = [
                "task",
                "cmd",
                "cwd",
                "slot",
                "priority",
                "limits",
                "timeout_s",
                "start_within_s",
                "silence_s",
                "submitted_at",
            ]
            .iter()
            .map(|f| (f.to_string(), run[*f].clone()))
            .collect::<serde_json::Map<_, _>>()
            .into();
            if let Some(before) = by_key.insert(key.clone(), fields.clone()) {
                assert_eq!(before, fields, "{name}: {key} differs from another sample");
            }
        }
    }
}

#[test]
fn defaults_match_the_contract() {
    let eff = Limits::default().effective();
    assert_eq!(eff.memory_mib, 12288);
    assert_eq!((eff.processes_warn, eff.processes_max), (96, 200));
    assert_eq!(eff.cpu_max_percent, 60);
    assert_eq!(eff.log_max_bytes, 50 * 1024 * 1024);
    assert_eq!(defaults::CPU_BUDGET_PERCENT, 70);
    assert_eq!(defaults::SILENCE_S, 600);
    assert_eq!(defaults::CANCEL_REASON_MAX_CHARS, 200);
    assert_eq!(defaults::RECORD_KEEP_DAYS, 30);
    assert_eq!(defaults::SESSION_TTL_S, 12 * 3600);
    assert_eq!(defaults::SESSION_LOST_KEEP_S, 24 * 3600);
    assert_eq!(defaults::ENGINE_FORGET_S, 24 * 3600);
    assert_eq!(defaults::HEARTBEAT_INTERVAL_MIN_S, 1);
    assert_eq!(defaults::HEARTBEAT_INTERVAL_MAX_S, 3600);
    assert_eq!(defaults::ERROR_VALUE_MAX_BYTES, 256);
    // Size caps of section 4 and the caps of `status` (section 4.4).
    assert_eq!(
        [
            defaults::SESSION_ID_MAX_BYTES,
            defaults::SESSION_CWD_MAX_BYTES,
            defaults::HOOK_EVENT_MAX_BYTES,
            defaults::SESSION_MESSAGE_MAX_BYTES,
            defaults::HOLD_LABEL_MAX_BYTES,
            defaults::ENGINE_MAX_BYTES,
        ],
        [128, 1024, 128, 2048, 256, 128]
    );
    assert_eq!(
        [
            defaults::STATUS_SESSIONS_MAX,
            defaults::ENGINES_MAX,
            defaults::STATUS_ALERTS_MAX,
            defaults::STATUS_HOLDERS_MAX,
        ],
        [32, 64, 32, 16]
    );
    assert_eq!(defaults::ALARM_REPEAT_MIN, 60);
    assert_eq!(
        ENV_BASE,
        [
            "SystemRoot",
            "SystemDrive",
            "USERPROFILE",
            "HOMEDRIVE",
            "HOMEPATH",
            "APPDATA",
            "LOCALAPPDATA",
            "TEMP",
            "TMP",
            "PATH"
        ]
    );
    assert_eq!(Retry::Later.exit_code(), 75);
    assert_eq!(Retry::Never.exit_code(), 1);
}
