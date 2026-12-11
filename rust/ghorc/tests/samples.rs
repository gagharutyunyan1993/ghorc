//! Every sample in `docs/v2/samples` parses into its contract type and serializes back
//! to the same JSON value: no field is lost, renamed or added.

use std::fs;
use std::path::{Path, PathBuf};

use ghorc::proto::*;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

const COMMANDS: [&str; 11] = [
    "hello",
    "submit",
    "get",
    "list",
    "cancel",
    "logs",
    "events",
    "heartbeat",
    "drain",
    "status",
    "session",
];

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
        other => panic!("no result type for {other}"),
    }
}

#[test]
fn command_samples_round_trip() {
    for cmd in COMMANDS {
        let req_name = format!("{cmd}.request.json");
        let req: Request = roundtrip(&req_name, &load(&req_name));
        assert_eq!(req.command.name(), cmd, "{req_name}: wrong cmd");
        assert_eq!(req.proto, PROTO, "{req_name}: proto");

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
        let code_name = code_name.as_str().unwrap();
        let req_name = format!("error-{code_name}.request.json");
        let req_value = load(&req_name);
        let req = serde_json::from_value::<Request>(req_value.clone());
        if code == ErrorCode::InvalidRequest {
            assert!(req.is_err(), "{req_name}: must not parse");
        } else {
            roundtrip::<Request>(&req_name, &req_value);
        }

        let resp_name = format!("error-{code_name}.response.json");
        let resp: Response<Value> = roundtrip(&resp_name, &load(&resp_name));
        let err = resp
            .clone()
            .into_result()
            .expect_err("error sample must be an error");
        assert_eq!(err.code, code, "{resp_name}: code");
        assert_eq!(err.retry, code.retry(), "{resp_name}: retry class");
        match code {
            ErrorCode::InvalidRequest => assert_eq!(resp.id, None, "{resp_name}: id"),
            _ => assert_eq!(
                resp.id.as_deref(),
                req_value["id"].as_str(),
                "{resp_name}: id"
            ),
        }
        if code == ErrorCode::CursorExpired {
            assert!(
                err.details
                    .as_ref()
                    .is_some_and(|d| d["oldest_seq"].is_u64())
            );
        }
    }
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
fn events_carry_no_secret_fields() {
    let resp = load("events.response.json");
    let text = resp.to_string();
    for word in ["\"env\"", "\"set\"", "\"stdin\"", "\"cmd\"", "prompt.md"] {
        assert!(!text.contains(word), "events.response.json carries {word}");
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
    assert_eq!(Retry::Later.exit_code(), 75);
    assert_eq!(Retry::Never.exit_code(), 1);
}
