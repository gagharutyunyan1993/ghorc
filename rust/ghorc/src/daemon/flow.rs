//! The flow of the stages (protocol 4.16): a project describes its stages and the moves between
//! them as a formula in `.claude/ghorc.json` of its main checkout (`flow`); the service keeps
//! the items of the project on their stages, by facts only.
//!
//! This file holds what needs no store: the formula, read strictly from the text of the file
//! (unknown fields, unknown words and every number out of bounds are refused, and the whole
//! formula with them), the substitutions of a command line, the result file a run of the flow
//! leaves, and the rows the service keeps. `flow_decide` decides, `flow_core` writes and runs.
//!
//! Nothing here starts a process, and nothing of a result file reaches a command line or a
//! pane: its words are checked against closed sets and only its facts and items are kept.

use std::collections::BTreeMap;
use std::fmt;
use std::io::Read;
use std::path::Path;

use serde::de::{Deserializer, MapAccess, Visitor};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::watch::{METRICS_MAX, metric_name_ok};
use crate::proto::FactKind;

/// The file a formula is read from is at most this long.
pub(super) const FILE_MAX_BYTES: u64 = 64 * 1024;
pub(super) const COMMANDS_MAX: usize = 16;
pub(super) const STAGES_MAX: usize = 16;
pub(super) const MOVES_MAX: usize = 8;
pub(super) const PROBES_MAX: usize = 4;
/// Items of one project that are not `done` or `failed`.
pub(super) const ITEMS_MAX: usize = 64;
const NAME_MAX: usize = 40;
const ARGS_MAX: usize = 64;
const ARG_MAX_BYTES: usize = 1000;
const CMD_TIMEOUT_S: (u64, u64) = (60, 14_400);
const PROBE_TIMEOUT_S: (u64, u64) = (1, 600);
const PROBE_EVERY_MIN_S: u64 = 60;
const PROBE_EVERY_MAX_S: u64 = 86_400;
const STAGE_TIMEOUT_S: (u64, u64) = (60, 7 * 86_400);
const RETRIES_MAX: u32 = 5;
const RETRIES_DEFAULT: u32 = 2;
const ROUNDS_MAX: u32 = 20;
/// A result file is at most this long; a longer one is refused whole.
pub(super) const RESULT_MAX_BYTES: u64 = 16 * 1024;
const NOTE_MAX_BYTES: usize = 1000;
const RESULT_FACTS_MAX: usize = 32;
const RESULT_ITEMS_MAX: usize = 16;
const URL_MAX_BYTES: usize = 1000;
/// Where a move may lead besides a stage: the item waits for a decision.
pub(super) const NEEDS_DECISION: &str = "needs_decision";
/// The words `{cause}` may stand for.
pub(super) const CAUSES: [&str; 2] = ["ci_failed", "conflict"];
const PLACEHOLDERS: [&str; 6] = ["item", "branch", "sha", "stage", "attempt", "cause"];
const CI_STATES: [&str; 5] = ["failed", "passed", "running", "canceled", "skipped"];
const REVIEW_STATES: [&str; 2] = ["approved", "changes_requested"];

// ---------------------------------------------------------------- the formula

/// Who moves a new item: the lead (the service only writes its journal) or the service.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Driver {
    Lead,
    Controller,
}

impl Driver {
    pub(super) fn word(self) -> &'static str {
        match self {
            Driver::Lead => "lead",
            Driver::Controller => "controller",
        }
    }

    pub(super) fn of(word: &str) -> Option<Driver> {
        match word {
            "lead" => Some(Driver::Lead),
            "controller" => Some(Driver::Controller),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub(super) struct FlowCmd {
    pub name: String,
    /// As the file writes it; a placeholder is a whole argument.
    pub cmd: Vec<String>,
    pub timeout_s: u64,
    pub uses_claude: bool,
    pub heavy: bool,
    /// Its stdin is the file of a card (the decider only).
    pub stdin_card: bool,
    /// It does not start while the main branch is red.
    pub gate_main_green: bool,
    /// It is never started again after an outcome that leaves its effect unknown.
    pub once: bool,
    /// It is never started by the service: entering its stage asks the owner.
    pub paid: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub(super) struct Probe {
    pub name: String,
    pub cmd: Vec<String>,
    pub every_s: u64,
    pub timeout_s: u64,
}

/// The condition of a move: one of two closed kinds, no language of expressions.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Cond {
    /// The word of the result of the action of the stage.
    Result(String),
    /// The last fact of this kind on the current head of the item has this state.
    Fact(FactKind, String),
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub(super) struct Move {
    pub cond: Cond,
    /// A stage, or `needs_decision`.
    pub to: String,
    pub max_rounds: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub(super) struct Stage {
    pub name: String,
    pub run: Option<String>,
    pub claim: bool,
    pub needs_push: bool,
    pub per_sha: bool,
    pub retries: u32,
    pub timeout_s: Option<u64>,
    #[serde(rename = "final")]
    pub is_final: bool,
    pub on: Vec<Move>,
    pub on_fail: Option<String>,
    pub on_timeout: Option<String>,
}

/// A formula that passed every check. Stages and commands keep the order of the file.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub(super) struct Formula {
    pub version: u32,
    pub main: String,
    pub driver: Driver,
    pub start: Option<String>,
    pub commands: Vec<FlowCmd>,
    pub probes: Vec<Probe>,
    pub on_main_red: Option<String>,
    pub decider: Option<String>,
    pub stages: Vec<Stage>,
}

impl Formula {
    pub(super) fn stage(&self, name: &str) -> Option<&Stage> {
        self.stages.iter().find(|s| s.name == name)
    }

    pub(super) fn index(&self, name: &str) -> Option<usize> {
        self.stages.iter().position(|s| s.name == name)
    }

    pub(super) fn command(&self, name: &str) -> Option<&FlowCmd> {
        self.commands.iter().find(|c| c.name == name)
    }

    /// The stage a new item enters: `start`, or the first stage of the file.
    pub(super) fn entry(&self) -> &str {
        (self.start.as_deref()).unwrap_or(&self.stages[0].name)
    }

    /// The text the approval and `list_hash` hold the formula to.
    pub(super) fn canonical(&self) -> Value {
        serde_json::to_value(self).unwrap_or(Value::Null)
    }
}

/// The kind of the entry of the allowed list of a command and of a probe.
pub(super) fn command_kind(name: &str) -> String {
    format!("flow:{name}")
}

pub(super) fn probe_kind(name: &str) -> String {
    format!("flow:probe:{name}")
}

// ---------------------------------------------------------------- raw form, read strictly

/// A JSON object read in the order of its text; a name given twice is refused.
#[derive(Debug)]
struct Ordered<T>(Vec<(String, T)>);

impl<'de, T: Deserialize<'de>> Deserialize<'de> for Ordered<T> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct Of<T>(std::marker::PhantomData<T>);
        impl<'de, T: Deserialize<'de>> Visitor<'de> for Of<T> {
            type Value = Ordered<T>;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("an object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut out: Vec<(String, T)> = Vec::new();
                while let Some(key) = map.next_key::<String>()? {
                    if out.iter().any(|(k, _)| *k == key) {
                        return Err(serde::de::Error::custom(format!(
                            "the name {} is given twice",
                            clip(&key)
                        )));
                    }
                    let value = map.next_value()?;
                    out.push((key, value));
                }
                Ok(Ordered(out))
            }
        }
        d.deserialize_map(Of(std::marker::PhantomData))
    }
}

#[derive(Deserialize)]
struct RawFile {
    #[serde(default)]
    flow: Option<RawFlow>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawFlow {
    version: u32,
    main: String,
    #[serde(default)]
    driver: Option<String>,
    #[serde(default)]
    start: Option<String>,
    commands: Ordered<RawCmd>,
    #[serde(default)]
    probes: Vec<RawProbe>,
    #[serde(default)]
    on_main_red: Option<String>,
    #[serde(default)]
    decider: Option<String>,
    stages: Ordered<RawStage>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawCmd {
    cmd: Vec<String>,
    timeout_s: u64,
    #[serde(default)]
    uses: Vec<String>,
    #[serde(default)]
    slot: Option<String>,
    #[serde(default)]
    stdin: Option<String>,
    #[serde(default)]
    gate: Option<String>,
    #[serde(default)]
    once: bool,
    #[serde(default)]
    paid: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawProbe {
    name: String,
    cmd: Vec<String>,
    every_s: u64,
    timeout_s: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawStage {
    #[serde(default)]
    run: Option<String>,
    #[serde(default)]
    claim: bool,
    #[serde(default)]
    needs_push: bool,
    #[serde(default)]
    per_sha: bool,
    #[serde(default)]
    retries: Option<u32>,
    #[serde(default)]
    timeout_s: Option<u64>,
    #[serde(default, rename = "final")]
    is_final: bool,
    #[serde(default)]
    on: Vec<RawMove>,
    #[serde(default)]
    on_fail: Option<String>,
    #[serde(default)]
    on_timeout: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawMove {
    #[serde(default)]
    result: Option<String>,
    #[serde(default)]
    fact: Option<String>,
    #[serde(default)]
    state: Option<String>,
    to: String,
    #[serde(default)]
    max_rounds: Option<u32>,
}

// ---------------------------------------------------------------- words

fn clip(text: &str) -> String {
    crate::proto::clip(text).to_string()
}

/// A name of a stage, a command or a probe: 1-40 of `a-z`, `0-9`, `_` and `-`.
pub(super) fn name_ok(name: &str) -> bool {
    let ok = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_' || c == b'-';
    !name.is_empty() && name.len() <= NAME_MAX && name.bytes().all(ok)
}

/// A word of a result or a state: 1-40 of `a-z`, `0-9` and `_`.
pub(super) fn word_ok(word: &str) -> bool {
    let ok = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_';
    !word.is_empty() && word.len() <= NAME_MAX && word.bytes().all(ok)
}

/// The name of an item and its label: 1-40 of `A-Z`, `a-z`, `0-9`, `.`, `_` and `-`.
pub(super) fn item_ok(item: &str) -> bool {
    let ok = |c: u8| c.is_ascii_alphanumeric() || b"._-".contains(&c);
    !item.is_empty() && item.len() <= NAME_MAX && item.bytes().all(ok)
}

/// The rules of a branch of `fact` (protocol 4.11): never a flag.
pub(super) fn branch_ok(b: &str) -> bool {
    let good = |c: char| c.is_ascii_alphanumeric() || "._/+@-".contains(c);
    !b.is_empty()
        && b.len() <= 200
        && !b.starts_with('-')
        && !b.contains("..")
        && b.chars().all(good)
}

pub(super) fn sha_ok(s: &str) -> bool {
    (7..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(super) fn fact_kind(word: &str) -> Option<FactKind> {
    match word {
        "ci" => Some(FactKind::Ci),
        "review" => Some(FactKind::Review),
        _ => None,
    }
}

pub(super) fn fact_state_ok(kind: FactKind, state: &str) -> bool {
    match kind {
        FactKind::Ci => CI_STATES.contains(&state),
        FactKind::Review => REVIEW_STATES.contains(&state),
    }
}

/// `{name}` of an argument that is one placeholder; `Err` for a brace anywhere else.
fn placeholder(arg: &str) -> Result<Option<&str>, String> {
    if !arg.contains(['{', '}']) {
        return Ok(None);
    }
    let inner = arg.strip_prefix('{').and_then(|a| a.strip_suffix('}'));
    match inner {
        Some(name) if PLACEHOLDERS.contains(&name) => Ok(Some(name)),
        _ => Err(format!(
            "{}: a placeholder is a whole argument, one of {{{}}}",
            clip(arg),
            PLACEHOLDERS.join("}, {")
        )),
    }
}

fn check_cmd(cmd: &[String], placeholders: bool) -> Result<(), String> {
    if cmd.is_empty() || cmd[0].is_empty() {
        return Err("cmd must be a non-empty list of strings".into());
    }
    if cmd.len() > ARGS_MAX {
        return Err(format!("cmd has more than {ARGS_MAX} words"));
    }
    if let Some(arg) = cmd.iter().find(|a| a.len() > ARG_MAX_BYTES) {
        return Err(format!("{}: longer than {ARG_MAX_BYTES} bytes", clip(arg)));
    }
    if placeholder(&cmd[0])?.is_some() {
        return Err("the program is never a placeholder".into());
    }
    for arg in &cmd[1..] {
        if placeholder(arg)?.is_some() && !placeholders {
            return Err(format!("{}: a probe takes no placeholder", clip(arg)));
        }
    }
    Ok(())
}

fn within(what: &str, n: u64, (min, max): (u64, u64)) -> Result<u64, String> {
    if (min..=max).contains(&n) {
        Ok(n)
    } else {
        Err(format!("{what} must be from {min} to {max}"))
    }
}

// ---------------------------------------------------------------- parse and check

/// The formula of the text of a `ghorc.json`. `Ok(None)`: the file has no `flow`.
/// The formula of the text of `.claude/ghorc.json`; `None` when it has no `flow`. A file with a
/// flow is at most `FILE_MAX_BYTES` long; one without is the business of the orders alone.
pub(super) fn parse_text(text: &str) -> Result<Option<Formula>, String> {
    #[derive(Deserialize)]
    struct Has {
        #[serde(default)]
        flow: Option<serde::de::IgnoredAny>,
    }
    let text = text.trim_start_matches('\u{feff}');
    let flow_err = |e: serde_json::Error| {
        let e = e.to_string();
        format!("flow: {}", clip(&e))
    };
    let has: Has = serde_json::from_str(text).map_err(flow_err)?;
    if has.flow.is_none() {
        return Ok(None);
    }
    if text.len() as u64 > FILE_MAX_BYTES {
        return Err(format!("the file is longer than {FILE_MAX_BYTES} bytes"));
    }
    let raw: RawFile = serde_json::from_str(text).map_err(flow_err)?;
    raw.flow.map(check).transpose()
}

/// The formula of the file at `file`, read as the orders read it (within `CONFIG_MAX_BYTES`).
pub(super) fn parse_file(file: &Path) -> Result<Option<Formula>, String> {
    let text = super::orders::read_config(file)?;
    parse_text(&text)
}

fn check(raw: RawFlow) -> Result<Formula, String> {
    if raw.version != 1 {
        return Err("version must be 1".into());
    }
    if !branch_ok(&raw.main) {
        return Err("main is not a branch name".into());
    }
    let driver = match raw.driver.as_deref() {
        None => Driver::Lead,
        Some(w) => Driver::of(w).ok_or("driver is lead or controller")?,
    };
    if raw.commands.0.len() > COMMANDS_MAX {
        return Err(format!("more than {COMMANDS_MAX} commands"));
    }
    let mut commands = Vec::new();
    for (name, c) in raw.commands.0 {
        let at = |why: String| format!("command {}: {why}", clip(&name));
        if !name_ok(&name) {
            return Err(at("a name is 1-40 of a-z, 0-9, _ and -".into()));
        }
        check_cmd(&c.cmd, true).map_err(at)?;
        let timeout_s = within("timeout_s", c.timeout_s, CMD_TIMEOUT_S).map_err(at)?;
        let uses_claude = match c.uses.as_slice() {
            [] => false,
            [one] if one == "claude" => true,
            _ => return Err(at("uses may only be [\"claude\"]".into())),
        };
        let heavy = match c.slot.as_deref() {
            None | Some("normal") => false,
            Some("heavy") => true,
            Some(_) => return Err(at("slot is normal or heavy".into())),
        };
        let stdin_card = match c.stdin.as_deref() {
            None => false,
            Some("card") => true,
            Some(_) => return Err(at("stdin may only be \"card\"".into())),
        };
        let gate_main_green = match c.gate.as_deref() {
            None => false,
            Some("main_green") => true,
            Some(_) => return Err(at("gate may only be \"main_green\"".into())),
        };
        commands.push(FlowCmd {
            name,
            cmd: c.cmd,
            timeout_s,
            uses_claude,
            heavy,
            stdin_card,
            gate_main_green,
            once: c.once,
            paid: c.paid,
        });
    }
    let exists = |name: &str| commands.iter().any(|c| c.name == name);
    // What the flow runs by itself, outside a stage, never names a paid command: a stage with
    // one asks the owner, these have no owner in the loop.
    let paid = |name: &str| commands.iter().any(|c| c.name == name && c.paid);
    for (what, name) in [("on_main_red", &raw.on_main_red), ("decider", &raw.decider)] {
        if let Some(name) = name
            && paid(name)
        {
            return Err(format!("{what}: command {} is paid", clip(name)));
        }
    }
    let card = |name: &str| commands.iter().any(|c| c.name == name && c.stdin_card);
    if let Some(d) = &raw.decider {
        if !exists(d) {
            return Err(format!("decider: no command {}", clip(d)));
        }
        if !card(d) {
            return Err("decider: its command takes stdin \"card\"".into());
        }
    }
    if let Some(c) = commands
        .iter()
        .find(|c| c.stdin_card && raw.decider.as_deref() != Some(&c.name))
    {
        return Err(format!(
            "command {}: stdin \"card\" is for the decider only",
            c.name
        ));
    }
    if let Some(r) = &raw.on_main_red
        && (!exists(r) || card(r))
    {
        return Err(format!("on_main_red: no command {} to run", clip(r)));
    }
    if raw.probes.len() > PROBES_MAX {
        return Err(format!("more than {PROBES_MAX} probes"));
    }
    let mut probes: Vec<Probe> = Vec::new();
    for p in raw.probes {
        let at = |why: String| format!("probe {}: {why}", clip(&p.name));
        if !name_ok(&p.name) {
            return Err(at("a name is 1-40 of a-z, 0-9, _ and -".into()));
        }
        if probes.iter().any(|q| q.name == p.name) {
            return Err(at("the name is given twice".into()));
        }
        check_cmd(&p.cmd, false).map_err(at)?;
        let every = (PROBE_EVERY_MIN_S, PROBE_EVERY_MAX_S);
        let every_s = within("every_s", p.every_s, every).map_err(at)?;
        let timeout_s = within("timeout_s", p.timeout_s, PROBE_TIMEOUT_S).map_err(at)?;
        probes.push(Probe {
            name: p.name,
            cmd: p.cmd,
            every_s,
            timeout_s,
        });
    }
    if raw.stages.0.is_empty() {
        return Err("no stages".into());
    }
    if raw.stages.0.len() > STAGES_MAX {
        return Err(format!("more than {STAGES_MAX} stages"));
    }
    let names: Vec<String> = raw.stages.0.iter().map(|(n, _)| n.clone()).collect();
    let target = |to: &str| to == NEEDS_DECISION || names.iter().any(|n| n == to);
    let mut stages = Vec::new();
    for (name, s) in raw.stages.0 {
        let at = |why: String| format!("stage {}: {why}", clip(&name));
        if !name_ok(&name) || name == NEEDS_DECISION {
            return Err(at(
                "a name is 1-40 of a-z, 0-9, _ and -, not needs_decision".into(),
            ));
        }
        if let Some(run) = &s.run {
            if !exists(run) {
                return Err(at(format!("run: no command {}", clip(run))));
            }
            if card(run) {
                return Err(at("run: the decider is no action of a stage".into()));
            }
        }
        if (s.claim || s.needs_push) && s.run.is_none() {
            return Err(at("claim and needs_push need run".into()));
        }
        let retries = s.retries.unwrap_or(RETRIES_DEFAULT);
        if retries > RETRIES_MAX {
            return Err(at(format!("retries must be from 0 to {RETRIES_MAX}")));
        }
        let timeout_s = (s.timeout_s)
            .map(|t| within("timeout_s", t, STAGE_TIMEOUT_S))
            .transpose()
            .map_err(at)?;
        if s.on.len() > MOVES_MAX {
            return Err(at(format!("more than {MOVES_MAX} moves")));
        }
        let leaves = s.run.is_some() || !s.on.is_empty() || s.on_fail.is_some();
        if s.is_final && (leaves || s.on_timeout.is_some() || s.per_sha || timeout_s.is_some()) {
            return Err(at(
                "a final stage has no run, moves, times or per_sha".into()
            ));
        }
        for to in [&s.on_fail, &s.on_timeout].into_iter().flatten() {
            if !target(to) {
                return Err(at(format!("no stage {}", clip(to))));
            }
        }
        let mut on = Vec::new();
        for (i, m) in s.on.into_iter().enumerate() {
            let at = |why: String| format!("stage {} move #{i}: {why}", clip(&name));
            let cond = match (m.result, m.fact, m.state) {
                (Some(w), None, None) if word_ok(&w) => Cond::Result(w),
                (Some(_), None, None) => {
                    return Err(at("result is 1-40 of a-z, 0-9 and _".into()));
                }
                (None, Some(kind), Some(state)) => {
                    let kind = fact_kind(&kind).ok_or_else(|| at("fact is ci or review".into()))?;
                    if !fact_state_ok(kind, &state) {
                        return Err(at(format!("{} is no state of that fact", clip(&state))));
                    }
                    Cond::Fact(kind, state)
                }
                _ => return Err(at("exactly result, or fact with state".into())),
            };
            if matches!(cond, Cond::Result(_)) && s.run.is_none() {
                return Err(at("a result move needs run".into()));
            }
            if !target(&m.to) {
                return Err(at(format!("no stage {}", clip(&m.to))));
            }
            if let Some(n) = m.max_rounds
                && !(1..=ROUNDS_MAX).contains(&n)
            {
                return Err(at(format!("max_rounds must be from 1 to {ROUNDS_MAX}")));
            }
            on.push(Move {
                cond,
                to: m.to,
                max_rounds: m.max_rounds,
            });
        }
        stages.push(Stage {
            name,
            run: s.run,
            claim: s.claim,
            needs_push: s.needs_push,
            per_sha: s.per_sha,
            retries,
            timeout_s,
            is_final: s.is_final,
            on,
            on_fail: s.on_fail,
            on_timeout: s.on_timeout,
        });
    }
    if !stages.iter().any(|s| s.is_final) {
        return Err("no final stage".into());
    }
    if let Some(start) = &raw.start
        && !stages.iter().any(|s| s.name == *start && !s.is_final)
    {
        return Err(format!("start: no stage {} that is not final", clip(start)));
    }
    if raw.start.is_none() && stages[0].is_final {
        return Err("the first stage is final: name start".into());
    }
    Ok(Formula {
        version: raw.version,
        main: raw.main,
        driver,
        start: raw.start,
        commands,
        probes,
        on_main_red: raw.on_main_red,
        decider: raw.decider,
        stages,
    })
}

// ---------------------------------------------------------------- substitutions

/// What the placeholders of a command stand for; each is checked before it is used.
#[derive(Debug, Clone, Default)]
pub(super) struct Vars<'a> {
    pub item: Option<&'a str>,
    pub branch: Option<&'a str>,
    pub sha: Option<&'a str>,
    pub stage: Option<&'a str>,
    pub attempt: Option<u32>,
    pub cause: Option<&'a str>,
}

/// The first placeholder of `cmd` whose value is not known yet, as the wait it makes: `head`
/// for `{sha}` (no head of the branch seen yet), else its name. Such a line waits for its value;
/// only a value that breaks its rule asks for a decision.
pub(super) fn missing_value(cmd: &[String], v: &Vars<'_>) -> Option<&'static str> {
    cmd.iter()
        .find_map(|arg| match placeholder(arg).ok().flatten()? {
            "item" if v.item.is_none() => Some("item"),
            "branch" if v.branch.is_none() => Some("branch"),
            "sha" if v.sha.is_none() => Some("head"),
            "stage" if v.stage.is_none() => Some("stage"),
            "attempt" if v.attempt.is_none() => Some("attempt"),
            "cause" if v.cause.is_none() => Some("cause"),
            _ => None,
        })
}

/// `cmd` with every placeholder replaced: a value that breaks its rule, or one that is not
/// there, refuses the whole line.
pub(super) fn substitute(cmd: &[String], v: &Vars<'_>) -> Result<Vec<String>, String> {
    let mut out = Vec::with_capacity(cmd.len());
    for arg in cmd {
        let Some(name) = placeholder(arg)? else {
            out.push(arg.clone());
            continue;
        };
        let missing = || format!("{{{name}}} has no value here");
        let value = match name {
            "item" => {
                let item = v.item.ok_or_else(missing)?;
                (item_ok(item))
                    .then(|| item.to_string())
                    .ok_or("item is not a name")?
            }
            "branch" => {
                let b = v.branch.ok_or_else(missing)?;
                (branch_ok(b))
                    .then(|| b.to_string())
                    .ok_or("branch is not a branch name")?
            }
            "sha" => {
                let s = v.sha.ok_or_else(missing)?;
                (sha_ok(s))
                    .then(|| s.to_string())
                    .ok_or("sha is not hexadecimal")?
            }
            "stage" => {
                let s = v.stage.ok_or_else(missing)?;
                (name_ok(s))
                    .then(|| s.to_string())
                    .ok_or("stage is not a name")?
            }
            "attempt" => v.attempt.ok_or_else(missing)?.to_string(),
            _ => {
                let c = v.cause.ok_or_else(missing)?;
                (CAUSES.contains(&c))
                    .then(|| c.to_string())
                    .ok_or_else(|| format!("cause is one of {}", CAUSES.join(", ")))?
            }
        };
        out.push(value);
    }
    Ok(out)
}

// ---------------------------------------------------------------- the result file

/// A fact a probe brings.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ResultFact {
    pub branch: String,
    pub head_sha: String,
    pub kind: String,
    pub state: String,
    /// Read and checked, never kept: nothing of a result file reaches a pane.
    #[serde(default)]
    pub url: Option<String>,
}

/// An item a probe brings: one the board of the project asks for.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ResultItem {
    pub item: String,
    pub branch: String,
    #[serde(default)]
    pub label: Option<String>,
    /// What the probe saw happen to the item, as a word (`merged`): in the shadow it moves
    /// the item as the result of its stage would.
    #[serde(default)]
    pub outcome: Option<String>,
}

/// A number a probe brings (protocol 4.18): the bounds are in the approved `watch.slo`, never
/// here.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ResultMetric {
    pub name: String,
    pub value: f64,
}

/// The result file of a run of the flow, checked.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct FlowResult {
    pub outcome: String,
    #[serde(default)]
    pub head_sha: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub facts: Vec<ResultFact>,
    #[serde(default)]
    pub items: Vec<ResultItem>,
    #[serde(default)]
    pub decision: Option<String>,
    #[serde(default)]
    pub metrics: Vec<ResultMetric>,
}

/// The bytes of a result file, checked: a probe alone may bring facts and items. `Err` says
/// why it is refused, in words of the service (nothing of the file is quoted).
pub(super) fn check_result(bytes: &[u8], probe: bool) -> Result<FlowResult, String> {
    if bytes.len() as u64 > RESULT_MAX_BYTES {
        return Err(format!("longer than {RESULT_MAX_BYTES} bytes"));
    }
    let text = std::str::from_utf8(bytes).map_err(|_| "not UTF-8")?;
    let text = text.trim_start_matches('\u{feff}');
    let r: FlowResult =
        serde_json::from_str(text).map_err(|e| format!("not a result: line {}", e.line()))?;
    if !word_ok(&r.outcome) {
        return Err("outcome is 1-40 of a-z, 0-9 and _".into());
    }
    if r.head_sha.as_deref().is_some_and(|s| !sha_ok(s)) {
        return Err("head_sha is 7 to 64 hexadecimal digits".into());
    }
    if r.note.as_deref().is_some_and(|n| n.len() > NOTE_MAX_BYTES) {
        return Err(format!("note is longer than {NOTE_MAX_BYTES} bytes"));
    }
    if r.decision.as_deref().is_some_and(|d| !decision_ok(d)) {
        return Err("decision is retry, stop or to:<stage>".into());
    }
    if !probe && (!r.facts.is_empty() || !r.items.is_empty() || !r.metrics.is_empty()) {
        return Err("facts, items and metrics come from a probe only".into());
    }
    if r.metrics.len() > METRICS_MAX {
        return Err(format!("more than {METRICS_MAX} metrics"));
    }
    for (i, m) in r.metrics.iter().enumerate() {
        let twice = r.metrics[..i].iter().any(|o| o.name == m.name);
        if !metric_name_ok(&m.name) || twice {
            return Err(format!(
                "metric #{i}: a name is 1-32 of a-z, 0-9 and _, given once"
            ));
        }
    }
    if r.facts.len() > RESULT_FACTS_MAX {
        return Err(format!("more than {RESULT_FACTS_MAX} facts"));
    }
    if r.items.len() > RESULT_ITEMS_MAX {
        return Err(format!("more than {RESULT_ITEMS_MAX} items"));
    }
    for (i, f) in r.facts.iter().enumerate() {
        let kind = fact_kind(&f.kind).ok_or(format!("fact #{i}: kind is ci or review"))?;
        if !branch_ok(&f.branch) || !sha_ok(&f.head_sha) || !fact_state_ok(kind, &f.state) {
            return Err(format!("fact #{i}: branch, head_sha or state is refused"));
        }
        if f.url.as_deref().is_some_and(|u| u.len() > URL_MAX_BYTES) {
            return Err(format!("fact #{i}: url is too long"));
        }
    }
    for (i, it) in r.items.iter().enumerate() {
        let label = it.label.as_deref().is_some_and(|l| !item_ok(l));
        let outcome = it.outcome.as_deref().is_some_and(|w| !word_ok(w));
        if !item_ok(&it.item) || !branch_ok(&it.branch) || label || outcome {
            return Err(format!(
                "item #{i}: item, branch, label or outcome is refused"
            ));
        }
    }
    Ok(r)
}

fn decision_ok(d: &str) -> bool {
    matches!(d, "retry" | "stop") || d.strip_prefix("to:").is_some_and(name_ok)
}

/// What became of reading a result file.
#[derive(Debug, PartialEq)]
pub(super) enum ReadResult {
    /// No file.
    Missing,
    /// Refused, and why.
    Refused(String),
    Read(Vec<u8>),
}

/// Reads the result file once: only a plain file (no link, no junction, no folder) of at most
/// `RESULT_MAX_BYTES` is read. The path is opened first, a link itself and not what it points
/// to, and what is checked is that handle: nothing can be put in its place between the check
/// and the read.
pub(super) fn read_result(path: &Path) -> ReadResult {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT,
    };
    let cannot =
        |e: std::io::Error| ReadResult::Refused(format!("cannot be read ({:?})", e.kind()));
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path);
    let file = match file {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return ReadResult::Missing,
        // A folder does not open as a file.
        Err(e) => {
            let why = format!("not a plain file, or cannot be read ({:?})", e.kind());
            return ReadResult::Refused(why);
        }
    };
    let meta = match file.metadata() {
        Ok(m) => m,
        Err(e) => return cannot(e),
    };
    let reparse = meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0;
    if !meta.file_type().is_file() || reparse {
        return ReadResult::Refused("not a plain file".into());
    }
    if meta.len() > RESULT_MAX_BYTES {
        return ReadResult::Refused(format!("longer than {RESULT_MAX_BYTES} bytes"));
    }
    let mut bytes = Vec::new();
    match file.take(RESULT_MAX_BYTES + 1).read_to_end(&mut bytes) {
        Ok(_) if bytes.len() as u64 > RESULT_MAX_BYTES => {
            ReadResult::Refused(format!("longer than {RESULT_MAX_BYTES} bytes"))
        }
        Ok(_) => ReadResult::Read(bytes),
        Err(e) => cannot(e),
    }
}

// ---------------------------------------------------------------- rows

/// States of an item.
pub(super) const ACTIVE: &str = "active";
pub(super) const WAITING: &str = "waiting";
pub(super) const HELD: &str = "held";
pub(super) const DONE: &str = "done";
pub(super) const FAILED: &str = "failed";

/// One item of a project (a package, a task) and where it stands.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ItemRow {
    pub project: String,
    pub item: String,
    pub branch: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub stage: String,
    /// The head of the branch the item is on; `None` before the first one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha: Option<String>,
    pub attempt: u32,
    /// `lead` or `controller`.
    pub driver: String,
    /// `active`, `waiting`, `held`, `needs_decision`, `done` or `failed`.
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait_reason: Option<String>,
    /// Times each move was taken, by `<stage>#<index>`.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub rounds: BTreeMap<String, u32>,
    pub entered_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_done_at_ms: Option<u64>,
    pub updated_ms: u64,
    /// The generation of the claim of the item (2.3.1); 0: never claimed.
    #[serde(default)]
    pub generation: u64,
    /// Since when the item is `held`: that time does not count for the stage.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub held_since_ms: Option<u64>,
    /// Time spent `held` on this stage.
    #[serde(default)]
    pub held_ms: u64,
    /// Steps in a row that ended `interrupted`; they spend no retry.
    #[serde(default)]
    pub interrupted: u32,
    /// Failed steps on this stage: the retries spent.
    #[serde(default)]
    pub failures: u32,
    /// What led the item to its stage, when it is a word of `{cause}`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cause: Option<String>,
    /// In the shadow: the word of what was seen done on this stage (a report, a review, a
    /// probe), standing for the result of its action.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed: Option<String>,
}

/// One action of the flow: one row per key `<project>|<item>:<stage>:<sha>:<attempt>`
/// (`<project>|probe:<name>:<slice>`, `<project>|main:<sha>`). There is never a second one.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct StepRow {
    pub key: String,
    pub project: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item: Option<String>,
    pub command: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    /// `intended`, `submitted`, `finished`, `would` or `void`.
    pub state: String,
    /// The word of the outcome of the run, or `no_result`, `refused`, `not_listed`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<String>,
    /// The word of the result file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
    pub at_ms: u64,
    /// The head the result says was pushed (a stage with `needs_push`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_sha: Option<String>,
    /// The generation of the claim the step was taken with (2.3.1): a result of another one
    /// moves nothing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
    /// Who holds the claim of the step: `run:<run_id>` or `session:<id>`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub holder: Option<String>,
}

pub(super) const INTENDED: &str = "intended";
pub(super) const SUBMITTED: &str = "submitted";
pub(super) const FINISHED: &str = "finished";
pub(super) const WOULD: &str = "would";
/// A step that ran while the item was acted on, and ended after the flow stepped back to the
/// shadow (`driver lead`, `mode shadow`, the limit 0): its result is in the journal and moves
/// nothing.
pub(super) const VOID: &str = "void";

/// One decision of the flow.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct JournalRow {
    pub seq: u64,
    pub at_ms: u64,
    pub project: String,
    pub item: String,
    pub from: String,
    pub to: String,
    /// What moved it: `run:<key>`, `fact:<kind>:<state>`, `observed:<word>`, `timer`, `owner`,
    /// `sha:<sha>`, `wait:<reason>`, `would:<command>`.
    pub cause: String,
    /// `shadow` or `act`.
    pub mode: String,
    /// Something was done in the world (an action ran); in the shadow never.
    pub applied: bool,
    pub text: String,
}

impl JournalRow {
    pub fn id(seq: u64) -> String {
        format!("{seq:020}")
    }
}

/// A question to the decider or the owner (2.3.2); the table exists from 2.3.0.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct CardRow {
    pub id: String,
    pub project: String,
    pub item: String,
    pub stage: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha: Option<String>,
    pub cause: String,
    pub options: Vec<String>,
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<String>,
    pub tries: u32,
    pub at_ms: u64,
}

/// The claim of an item by a worker (2.3.1); the table exists from 2.3.0.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ClaimRow {
    pub project: String,
    pub item: String,
    pub generation: u64,
    pub holder: String,
    pub stage: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha: Option<String>,
    pub claimed_at_ms: u64,
    pub expires_at_ms: u64,
}

/// The word of `{cause}` a move by `cause` gives the stage it leads to.
pub(super) fn cause_word(cause: &str) -> Option<&'static str> {
    match cause {
        "fact:ci:failed" => Some("ci_failed"),
        "result:conflict" | "observed:conflict" => Some("conflict"),
        _ => None,
    }
}

/// The key of the action of `item` on its stage, head and attempt.
pub(super) fn step_key(project: &str, item: &ItemRow) -> String {
    let sha = item.sha.as_deref().unwrap_or("-");
    format!(
        "{project}|{}:{}:{sha}:{}",
        item.item, item.stage, item.attempt
    )
}

/// `flow:` + the key; a long one is cut and ends with a part of its hash, so it stays one.
pub(super) fn run_id_of(key: &str) -> String {
    let id = format!("flow:{key}");
    let max = crate::proto::defaults::RUN_ID_MAX_BYTES;
    if id.len() <= max {
        return id;
    }
    let hash = super::allow::sha256(key.as_bytes()).unwrap_or_default();
    let tail = format!("~{}", &hash[..hash.len().min(16)]);
    let mut end = max - tail.len();
    while !id.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}{tail}", &id[..end])
}

#[cfg(test)]
#[path = "flow_tests.rs"]
pub(super) mod tests;
