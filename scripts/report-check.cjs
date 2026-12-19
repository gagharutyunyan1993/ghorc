'use strict';
// Report check for ghorc's two method agents (ghorc:red-team-critic, ghorc:evidence-scout): deterministic contract checks
// of the one JSON report each of them returns.
//
//   node report-check.cjs stop    SubagentStop: checks `last_assistant_message`. On a contract violation the agent is
//                                 blocked once and sends a corrected report; after that the report passes as it is.
//   node report-check.cjs         PreToolUse on SubagentHandback (clients that have the tool): checks the report before it
//                                 is handed back and denies it once with the same reason.
//   node report-check.cjs --file <path> --kind <red-team-critic|evidence-scout>
//                                 checks a saved report (tests, CI); exit code 1 when it does not match.
//
// It acts for the exact agent types in AGENTS and nothing else: any other agent, tool or event writes nothing. It acts in
// every project (no project file needed), except where .claude/ghorc.json sets methods.enabled to false or
// guards.reportCheck.mode to off; with mode observe nothing is sent back and the denial log gets a would-deny line. The log
// <tmp>/ghorc-<user>/report-checks.jsonl holds {time, event, agent, attempt, ok, retry, kinds}: `kinds` are words of a fixed
// list (KINDS_LOGGED), never the report or a string copied from it; the log is renamed to .jsonl.1 at 1 MB. An agent is sent
// back only after its counter file was written (and read back) in a private tmp directory; otherwise nothing is written, nothing
// is sent back. A hook never fails the session: any problem allows the stop and exits 0.
const fs = require('node:fs');
const path = require('node:path');
const { run, safeId, block } = require('./lib/hook-io.cjs');
const { tmpDir, privateDir, privateReady, plainOrMissing } = require('./lib/tmp.cjs');
const { modeOf, judge } = require('./lib/guard.cjs');

// The plugin-prefixed agent types the hook acts for, as the client reports them in `agent_type`. This is the only place in
// the code that names them; the matcher of the SubagentStop group in hooks/hooks.json is the other.
const AGENTS = { 'ghorc:red-team-critic': 'critic', 'ghorc:evidence-scout': 'scout' };
// A string that is exactly one of the keys (an array that coerces to one, or `__proto__`, is not an agent type).
const ours = (t) => typeof t === 'string' && Object.prototype.hasOwnProperty.call(AGENTS, t);
const KINDS = { 'red-team-critic': 'critic', 'evidence-scout': 'scout', critic: 'critic', scout: 'scout' };

const LEVELS = new Set(['high', 'medium', 'low']);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = (v) => typeof v === 'string' && v.length > 0;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function exactKeys(o, keys, where, errs) {
  if (!isObj(o)) return errs.push(`${where}: not an object`);
  for (const k of keys) if (!(k in o)) errs.push(`${where}: missing "${k}"`);
  for (const k of Object.keys(o)) if (!keys.includes(k)) errs.push(`${where}: unexpected key "${k}"`);
}

function confidence(c, where, errs) {
  exactKeys(c, ['level', 'reason'], where, errs);
  if (isObj(c) && !LEVELS.has(c.level)) errs.push(`${where}.level: "${c.level}" not high|medium|low`);
}

function uniqueIds(list, where, errs) {
  const ids = new Set();
  for (const x of list ?? []) {
    if (!isStr(x?.id)) errs.push(`${where}: item without id`);
    else if (ids.has(x.id)) errs.push(`${where}: duplicate id "${x.id}"`);
    else ids.add(x.id);
  }
  return ids;
}

function checkCritic(r) {
  const errs = [];
  exactKeys(r, ['schema_version', 'review_id', 'target', 'verdict', 'verdict_confidence', 'methods', 'evidence', 'defects', 'hypotheses', 'checks', 'limits'], 'report', errs);
  if (!isObj(r)) return errs;
  if (r.schema_version !== 1) errs.push('schema_version must be 1');
  const verdicts = ['material_defects_found', 'no_confirmed_material_defects', 'insufficient_evidence'];
  if (!verdicts.includes(r.verdict)) errs.push(`verdict "${r.verdict}" invalid`);
  const notArrays = ['methods', 'evidence', 'defects', 'hypotheses', 'checks'].filter((k) => !Array.isArray(r[k]));
  if (notArrays.length) return [...errs, ...notArrays.map((k) => `${k} must be an array`)];
  if ((r.verdict === 'material_defects_found') !== (r.defects.length > 0)) errs.push('verdict material_defects_found iff defects non-empty');
  confidence(r.verdict_confidence, 'verdict_confidence', errs);
  const methodIds = new Set();
  for (const m of r.methods) {
    exactKeys(m, ['id', 'steps'], 'methods[]', errs);
    if (!['red-team', 'ach', 'pre-mortem', 'sat'].includes(m?.id)) errs.push(`methods[].id "${m?.id}" invalid`);
    if (methodIds.has(m?.id)) errs.push(`methods: duplicate "${m.id}"`);
    methodIds.add(m?.id);
    if (!Array.isArray(m?.steps) || m.steps.length === 0) errs.push(`methods[${m?.id}].steps empty`);
  }
  const ev = uniqueIds(r.evidence, 'evidence', errs);
  const ch = uniqueIds(r.checks, 'checks', errs);
  uniqueIds(r.defects, 'defects', errs);
  uniqueIds(r.hypotheses, 'hypotheses', errs);
  for (const e of r.evidence) {
    exactKeys(e, ['id', 'source', 'scope', 'observation', 'origin', 'observation_id', 'observation_confidence'], `evidence[${e?.id}]`, errs);
    if (!['read', 'brief'].includes(e?.origin)) errs.push(`evidence[${e?.id}].origin invalid`);
    confidence(e?.observation_confidence, `evidence[${e?.id}].observation_confidence`, errs);
  }
  for (const d of r.defects) {
    exactKeys(d, ['id', 'claim', 'basis', 'evidence_ids', 'argument', 'decision_effect', 'conclusion_confidence'], `defects[${d?.id}]`, errs);
    if (!['observed', 'deduced'].includes(d?.basis)) errs.push(`defects[${d?.id}].basis invalid`);
    if (d?.basis === 'deduced' && !isStr(d?.argument)) errs.push(`defects[${d?.id}]: deduced without argument`);
    for (const id of d?.evidence_ids ?? []) if (!ev.has(id)) errs.push(`defects[${d.id}]: unknown evidence "${id}"`);
    confidence(d?.conclusion_confidence, `defects[${d?.id}].conclusion_confidence`, errs);
  }
  for (const h of r.hypotheses) {
    exactKeys(h, ['id', 'claim', 'evidence_ids', 'check_ids'], `hypotheses[${h?.id}]`, errs);
    for (const id of h?.evidence_ids ?? []) if (!ev.has(id)) errs.push(`hypotheses[${h.id}]: unknown evidence "${id}"`);
    for (const id of h?.check_ids ?? []) if (!ch.has(id)) errs.push(`hypotheses[${h.id}]: unknown check "${id}"`);
  }
  for (const c of r.checks) {
    exactKeys(c, ['id', 'requirement', 'command', 'preconditions', 'effects', 'fail_if', 'status'], `checks[${c?.id}]`, errs);
    if (!['not_run', 'blocked'].includes(c?.status)) errs.push(`checks[${c?.id}].status invalid`);
    if (!['none', 'local_artifacts', 'external', 'unknown'].includes(c?.effects)) errs.push(`checks[${c?.id}].effects invalid`);
  }
  exactKeys(r.limits, ['checked', 'not_checked'], 'limits', errs);
  return errs;
}

function checkScout(r) {
  const errs = [];
  exactKeys(r, ['schema_version', 'scope', 'accessed', 'web_access', 'facts', 'conflicts', 'not_found', 'gaps'], 'report', errs);
  if (!isObj(r)) return errs;
  if (r.schema_version !== 1) errs.push('schema_version must be 1');
  const notArrays = ['facts', 'conflicts', 'not_found', 'gaps'].filter((k) => !Array.isArray(r[k]));
  if (notArrays.length) return [...errs, ...notArrays.map((k) => `${k} must be an array`)];
  if (r.facts.length > 10) errs.push(`facts: ${r.facts.length} > 10`);
  const ids = uniqueIds(r.facts, 'facts', errs);
  for (const f of r.facts) {
    exactKeys(f, ['id', 'claim', 'finding', 'source_ref', 'source_type', 'tier', 'self_reported', 'page_date', 'accessed', 'quote', 'evidence_kind'], `facts[${f?.id}]`, errs);
    if (!['primary', 'secondary', 'inferred'].includes(f?.tier)) errs.push(`facts[${f?.id}].tier invalid`);
    if (!isStr(f?.source_ref)) errs.push(`facts[${f?.id}]: empty source_ref`);
    if (!isStr(f?.quote)) errs.push(`facts[${f?.id}]: empty quote`);
    else if (f.quote.length > 200) errs.push(`facts[${f?.id}]: quote > 200 chars`);
    if (!DATE.test(f?.accessed ?? '')) errs.push(`facts[${f?.id}]: accessed not YYYY-MM-DD`);
    if (f?.page_date !== null && !DATE.test(f?.page_date ?? '')) errs.push(`facts[${f?.id}]: page_date not YYYY-MM-DD or null`);
    if (![null, 'behaviour', 'opinion'].includes(f?.evidence_kind)) errs.push(`facts[${f?.id}].evidence_kind invalid`);
  }
  for (const c of r.conflicts) for (const id of c?.fact_ids ?? []) if (!ids.has(id)) errs.push(`conflicts: unknown fact "${id}"`);
  return errs;
}

function parseReport(text) {
  const t = String(text ?? '').trim();
  try {
    return { report: JSON.parse(t) };
  } catch (e) {
    return { error: `not a single JSON object: ${e.message.slice(0, 80)}` };
  }
}

function checkText(kind, text) {
  const { report, error } = parseReport(text);
  if (error) return [error];
  return kind === 'critic' ? checkCritic(report) : checkScout(report);
}

// Error texts quote values from the report (key names, verdicts, ids, the start of non-JSON text). The agent needs them to
// correct its report; the log must not keep them. The log holds only the KIND of an error: one word of the fixed list below,
// chosen here; the first rule that matches wins and a text that matches none is `bad-value`. Whatever the report says, the word
// that is logged is one of these.
const KIND_RULES = [
  ['no-final-report', /^final report not found/],
  ['not-json', /^not a single JSON object/],
  ['not-object', /: not an object$/],
  ['missing-key', /: missing "/],
  ['unexpected-key', /: unexpected key "/],
  ['wrong-type', / must be an array$/],
  ['duplicate-id', /: duplicate "/],
  ['missing-id', /: item without id$/],
  ['unknown-reference', /: unknown (?:evidence|check|fact) "/],
  ['empty-value', /(?:\.steps empty|: empty \w+|: deduced without argument)$/],
];
const KINDS_LOGGED = [...KIND_RULES.map(([k]) => k), 'bad-value'];
const kindOf = (e) => {
  const s = String(e);
  for (const [kind, re] of KIND_RULES) if (re.test(s)) return kind;
  return 'bad-value';
};
const errorKinds = (errors) => [...new Set(errors.slice(0, 20).map(kindOf))];

const MAX_RETRIES = 1;
const retryReason = (errors) =>
  `Your report does not match the output contract in your instructions: ${errors.slice(0, 10).join('; ')}. ` +
  'Send the complete corrected report as one JSON object, nothing else.';
const isHandback = (name) => /handback/i.test(name ?? '');

// Pure decision for one hook event. `priorRetries` = how many times this agent run was already sent back. Returns
// { kind, errors, retry, output } or null when the event is not ours or there is nothing to check. Only the exact agent
// types of AGENTS are ours.
function decide(payload, priorRetries = 0) {
  const kind = ours(payload.agent_type) ? AGENTS[payload.agent_type] : null;
  if (!kind) return null;
  if (payload.hook_event_name === 'PreToolUse') {
    // The report is checked before it is handed back, so a contract violation can still be fixed.
    if (!isHandback(payload.tool_name) || typeof payload.tool_input?.message !== 'string') return null;
    const errors = checkText(kind, payload.tool_input.message);
    const retry = errors.length > 0 && priorRetries < MAX_RETRIES;
    const output = retry
      ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: retryReason(errors) } }
      : null;
    return { kind, errors, retry, output };
  }
  if (payload.hook_event_name === 'SubagentStop') {
    const message = typeof payload.last_assistant_message === 'string' ? payload.last_assistant_message : '';
    const errors = message.trim() ? checkText(kind, message) : ['final report not found in the hook payload'];
    const retry = errors.length > 0 && !!message.trim() && !payload.stop_hook_active && priorRetries < MAX_RETRIES;
    return { kind, errors, retry, output: retry ? { block: retryReason(errors) } : null };
  }
  return null;
}

// The project's .claude/ghorc.json, found like every hook finds it (a linked worktree included); null when there is none or it
// cannot be read. No project, no file, an unreadable or invalid file: the check stays on.
function projectFile(cwd) {
  try {
    const config = require('./lib/config.cjs');
    const file = config.findConfig(cwd || process.cwd());
    return file ? config.readJson(file) : null;
  } catch {
    return null;
  }
}
// The file says methods.enabled: false.
const methodsOff = (cwd, project = projectFile(cwd)) => !!project && !!project.methods && project.methods.enabled === false;

const stateDir = () => path.join(tmpDir(), 'report-retries');
const stateFile = (id, ext) => path.join(stateDir(), `${safeId(id)}.${ext}`);
const readCount = (file) => {
  try {
    return Number(fs.readFileSync(file, 'utf8')) || 0;
  } catch {
    return 0; // first attempt
  }
};
const rmQuiet = (file) => {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    /* nothing to remove */
  }
};

// One hook call. `mode` is 'stop' (SubagentStop) or '' (PreToolUse); `hook_event_name` of the payload wins when present.
function handle(payload, mode) {
  if (!payload.hook_event_name) payload.hook_event_name = mode === 'stop' ? 'SubagentStop' : 'PreToolUse';
  if (!ours(payload.agent_type)) return; // not ours: read and write nothing
  const project = projectFile(payload.cwd);
  if (methodsOff(payload.cwd, project)) return;
  const guardMode = modeOf(project, 'reportCheck');
  if (guardMode === 'off') return;
  const observe = guardMode === 'observe';
  const id = payload.agent_id;
  const counter = id ? stateFile(id, 'count') : null;
  const handedBack = id ? stateFile(id, 'handback') : null;
  // A run whose report was already checked at the hand-back is not checked again at its stop (its last message is no report).
  if (payload.hook_event_name === 'SubagentStop' && handedBack && fs.existsSync(handedBack)) {
    rmQuiet(handedBack);
    rmQuiet(counter);
    return;
  }
  const prior = counter ? readCount(counter) : 0;
  // Without an agent id there is no place to count retries: never send a report back, a loop is worse than a bad report.
  const result = decide(payload, observe ? 0 : counter ? prior : MAX_RETRIES);
  if (!result) return;
  if (observe && result.retry) {
    // only the kinds of the errors are logged: a denial log must not copy a string of a report
    const kinds = errorKinds(result.errors).join(',');
    judge(payload, { guard: 'reportCheck', cfg: project, rule: 'contract', reason: kinds, log: kinds });
    result.retry = false;
    result.output = null;
  }
  // The agent is sent back only when everything this run has to write was written: a private tmp directory, the counter, the
  // log. Any problem with that (not private, a link in the way, a write error) means no send-back, no output, exit 0.
  const written = persist(payload, result, prior, counter, handedBack);
  if (!written) return;
  if (result.output && result.output.block) block(result.output.block);
  else if (result.output) process.stdout.write(JSON.stringify(result.output));
}

const LOG_MAX_BYTES = 1024 * 1024; // report-checks.jsonl is renamed to report-checks.jsonl.1 once it passes this
const STATE_MAX_AGE_MS = 7 * 24 * 3600 * 1000; // a counter or marker file older than this is removed when report-check writes

function sweepState(dir, now = Date.now()) {
  if (!privateDir(dir)) return; // a directory that is a link, or not ours, is left alone
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!e.isFile() || !/\.(?:count|handback)$/.test(e.name)) continue;
      const p = path.join(dir, e.name);
      try {
        if (now - fs.statSync(p).mtimeMs > STATE_MAX_AGE_MS) fs.unlinkSync(p);
      } catch {
        /* gone or not ours */
      }
    }
  } catch {
    /* no state directory yet */
  }
}

// Writes the counter or marker, the log line and the housekeeping of one event. True only when every write this event needs
// succeeded (the counter is read back); then the caller may send the agent back.
function persist(payload, result, prior, counter, handedBack) {
  const marker = payload.hook_event_name === 'PreToolUse' && handedBack ? handedBack : null;
  const log = path.join(tmpDir(), 'report-checks.jsonl');
  try {
    if (!privateReady(tmpDir()) || !plainOrMissing(log)) return false;
    if (result.retry || marker) {
      if (!privateReady(stateDir())) return false;
      if ((result.retry && !plainOrMissing(counter)) || (marker && !plainOrMissing(marker))) return false;
    }
    // An over-size log that cannot be rotated gets no line for this event; the check itself goes on.
    let logOk = true;
    try {
      if (fs.statSync(log).size > LOG_MAX_BYTES) fs.renameSync(log, `${log}.1`); // replaces an older .1
    } catch (e) {
      if (e.code !== 'ENOENT') logOk = false;
    }
    sweepState(stateDir());
    if (result.retry) {
      // The first count is created exclusively: a counter that appeared in the meantime means another stop of this run won.
      try {
        fs.writeFileSync(counter, String(prior + 1), prior === 0 ? { flag: 'wx' } : undefined);
      } catch (e) {
        if (e.code === 'EEXIST') return false; // not ours to remove
        throw e;
      }
      if (readCount(counter) !== prior + 1) {
        rmQuiet(counter);
        return false;
      }
    } else if (counter) {
      rmQuiet(counter); // the report goes through: this run is done
    }
    if (logOk) {
      fs.appendFileSync(
        log,
        JSON.stringify({
          time: new Date().toISOString(),
          event: payload.hook_event_name,
          agent: payload.agent_type,
          attempt: prior + 1,
          ok: result.errors.length === 0,
          retry: result.retry,
          kinds: errorKinds(result.errors),
        }) + '\n',
      );
    }
    if (marker) fs.writeFileSync(marker, '1'); // after the log line: a failed write leaves no marker that would skip a later stop
    return true;
  } catch {
    if (result.retry) rmQuiet(counter); // no send-back without the whole record: the run is not counted either
    return false;
  }
}

function cli(args) {
  const file = args[args.indexOf('--file') + 1];
  const kind = KINDS[args[args.indexOf('--kind') + 1]];
  if (!args.includes('--file') || !args.includes('--kind') || !file || !kind) {
    console.error('usage: report-check.cjs --file <path> --kind <red-team-critic|evidence-scout>');
    return 1;
  }
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    console.error(`cannot read ${file}: ${e.code || e.message}`);
    return 1;
  }
  const errors = checkText(kind, text);
  if (errors.length) {
    console.error(errors.map((e) => `x ${e}`).join('\n'));
    return 1;
  }
  console.log(`ok: ${args[args.indexOf('--kind') + 1]} report valid`);
  return 0;
}

module.exports = { AGENTS, checkCritic, checkScout, checkText, parseReport, decide, errorKinds, KINDS_LOGGED, methodsOff, MAX_RETRIES };

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log(
      'report-check.cjs: report check of ghorc:red-team-critic and ghorc:evidence-scout. Hook modes: "stop" ' +
        '(SubagentStop: checks the final message, blocks once) and none (PreToolUse SubagentHandback: denies once). ' +
        'Acts for those two agent types only; off where .claude/ghorc.json sets methods.enabled to false. ' +
        'CLI: --file <path> --kind <red-team-critic|evidence-scout> (exit 1 when the report does not match).',
    );
    process.exit(0);
  }
  if (args.includes('--file') || args.includes('--kind')) process.exit(cli(args));
  // no hook name: a denial of a report must not copy a string of it into the shared denial log
  run((input) => handle(input, args[0] === 'stop' ? 'stop' : ''));
}
