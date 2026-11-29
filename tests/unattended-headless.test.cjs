'use strict';
// Package P of the unattended runner: lib/headless.cjs (runSession, classify, runCommand), the profile.cjs exports it needs
// (initProblems, killTree, workerEnv) and the unattended modes of tests/fake-claude.cjs. No test starts a real claude.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

delete process.env.CLAUDE_PROJECT_DIR;
delete process.env.GHORC_ROLE;
const headless = require('../scripts/lib/headless.cjs');
const profile = require('../scripts/lib/profile.cjs');
const { isAlive } = require('../scripts/lib/tmp.cjs');

const { runSession, classify, runCommand, CLASSES } = headless;
const FAKE = path.join(__dirname, 'fake-claude.cjs');
const ARGV = [process.execPath, FAKE];
const WIN = process.platform === 'win32';
const NOW = Date.UTC(2026, 10, 28, 12, 0, 0);
const NOW_S = NOW / 1000;

const made = [];
test.after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
function tmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-headless-'));
  made.push(d);
  return d;
}
const fwd = (p) => (WIN ? p.replace(/\\/g, '/') : p);

// the fake's environment: the parent's without any GHORC_FAKE_* word, plus the given ones
function fakeEnv(mode, extra = {}) {
  const env = {};
  for (const k of Object.keys(process.env)) if (!/^GHORC_FAKE_/.test(k)) env[k] = process.env[k];
  return { ...env, GHORC_FAKE_CLAUDE_MODE: mode, ...extra };
}
function run(mode, extra = {}, o = {}) {
  const dir = o.dir || tmp();
  return runSession({
    argv: ARGV,
    args: o.args || ['-p', 'hello', '--model', 'haiku'],
    cwd: dir,
    env: fakeEnv(mode, extra),
    timeoutMs: o.timeoutMs || 30000,
    logBase: o.logBase === undefined ? path.join(dir, 'logs', 'session') : o.logBase,
    maxLineBytes: o.maxLineBytes,
  });
}
const linesOf = (file) => fs.readFileSync(file, 'utf8').split('\n').filter((l) => l !== '');

// a hand-made session in the shape runSession builds
function session(over = {}) {
  return { code: 0, signal: null, timedOut: false, spawnError: null, init: null, result: null, rateLimits: [], apiErrors: [], reads: [], models: [], noise: 0, assistantSeen: false, resultCount: 0, toolUses: [], ...over };
}
const OK_RESULT = { type: 'result', subtype: 'success', is_error: false, result: 'FINISHED', total_cost_usd: 0.01 };
// result lines of Claude Code 2.1.332 (design-c facts C1, C2, C5), as printed there
const C1 = { type: 'result', subtype: 'error_max_turns', is_error: true, num_turns: 2, stop_reason: 'tool_use', terminal_reason: 'max_turns', errors: ['Reached maximum number of turns (1)'] };
const C2 = { type: 'result', subtype: 'error_max_budget_usd', is_error: true, num_turns: 1, terminal_reason: 'budget_exhausted', total_cost_usd: 0.00022428, errors: ['Reached maximum budget ($0.0001)'] };
const C5 = { type: 'result', subtype: 'error_max_turns', is_error: true, num_turns: 2, terminal_reason: 'max_turns', errors: ['Reached maximum number of turns (1)'] };

// ---- classify ----

test('CLASSES lists the eight classes', () => {
  assert.deepEqual(CLASSES, ['ok', 'limit', 'api', 'timeout', 'turns', 'budget', 'schema', 'error']);
});

test('classify ok: success, is_error false, exit 0', async () => {
  assert.equal(classify(session({ result: OK_RESULT }), { now: NOW }).class, 'ok');
  const s = await run('plain');
  assert.equal(s.code, 0);
  assert.equal(classify(s, { now: NOW }).class, 'ok');
});

test('classify limit from the result: fake limit -> limit, until = resetsAt + 120 s, source resetsAt', async () => {
  const reset = NOW_S + 7200;
  const s = await run('limit', { GHORC_FAKE_CLAUDE_RESET: String(reset) });
  assert.equal(s.code, 1);
  assert.equal(s.result.api_error, 'usage_limit_reached');
  assert.equal(s.result.api_error_status, 429);
  assert.equal(s.rateLimits.length, 1);
  assert.equal(s.rateLimits[0].status, 'rejected');
  assert.equal(s.apiErrors.length, 1);
  assert.equal(s.apiErrors[0].error, 'rate_limit');
  assert.equal(s.apiErrors[0].api_error, 'usage_limit_reached');
  assert.equal(s.apiErrors[0].rate_limit_info.resetsAt, reset);
  const c = classify(s, { now: NOW, pauseMinutes: 45 });
  assert.equal(c.class, 'limit');
  assert.equal(c.until, (reset + 120) * 1000);
  assert.equal(c.untilIso, new Date((reset + 120) * 1000).toISOString());
  assert.equal(c.source, 'resetsAt');
  assert.equal(c.rateLimitType, 'five_hour');
});

test('classify limit from a rejected event only (result error_during_execution) -> limit', async () => {
  const reset = NOW_S + 3600;
  const s = await run('limit-event', { GHORC_FAKE_CLAUDE_RESET: String(reset) });
  assert.equal(s.result.subtype, 'error_during_execution');
  const c = classify(s, { now: NOW, pauseMinutes: 45 });
  assert.equal(c.class, 'limit');
  assert.equal(c.until, (reset + 120) * 1000);
  assert.equal(c.source, 'resetsAt');
});

test('classify limit from an assistant event only, and from api_error on the result only', () => {
  const a = classify(session({ code: 1, apiErrors: [{ error: 'rate_limit', api_error: 'usage_limit_reached', rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day', resetsAt: NOW_S + 86400 } }] }), { now: NOW });
  assert.equal(a.class, 'limit');
  assert.equal(a.until, (NOW_S + 86400 + 120) * 1000);
  assert.equal(a.rateLimitType, 'seven_day');
  assert.equal(classify(session({ code: 1, apiErrors: [{ error: 'rate_limit' }] }), { now: NOW, pauseMinutes: 10 }).class, 'limit');
  const r = classify(session({ code: 1, result: { type: 'result', subtype: 'success', is_error: true, api_error: 'usage_limit_reached' } }), { now: NOW, pauseMinutes: 10 });
  assert.equal(r.class, 'limit');
  assert.equal(r.source, 'pauseMinutes');
  // an `allowed` or `allowed_warning` event is no limit
  const w = classify(session({ code: 1, rateLimits: [{ status: 'allowed_warning', resetsAt: NOW_S + 60 }], result: { type: 'result', subtype: 'error_max_turns', is_error: true } }), { now: NOW });
  assert.equal(w.class, 'turns');
});

test('classify limit takes the largest resetsAt of the rejected infos', () => {
  const s = session({
    code: 1,
    rateLimits: [{ status: 'rejected', rateLimitType: 'five_hour', resetsAt: NOW_S + 3600 }, { status: 'allowed', rateLimitType: 'seven_day', resetsAt: NOW_S + 5 * 86400 }, { status: 'rejected', rateLimitType: 'seven_day', resetsAt: NOW_S + 7200 }],
  });
  const c = classify(s, { now: NOW });
  assert.equal(c.until, (NOW_S + 7200 + 120) * 1000);
  assert.equal(c.rateLimitType, 'seven_day');
});

test('classify bare 429 -> limit, until = now + pauseMinutes', async () => {
  const s = await run('limit-bare');
  assert.equal(s.rateLimits.length, 1); // the fake's `allowed` event
  assert.equal(s.apiErrors.length, 0);
  const c = classify(s, { now: NOW, pauseMinutes: 45 });
  assert.equal(c.class, 'limit');
  assert.equal(c.source, 'pauseMinutes');
  assert.equal(c.until, NOW + 45 * 60000);
  assert.equal(c.rateLimitType, null);
  assert.equal(classify(s, { now: new Date(NOW) }).until, NOW + 60 * 60000); // pauseMinutes absent -> 60
});

test('classify resetsAt in the past, at now, or 9 days ahead -> until = now + pauseMinutes', async () => {
  for (const reset of [NOW_S - 600, NOW_S, NOW_S + 9 * 86400]) {
    const s = await run('limit', { GHORC_FAKE_CLAUDE_RESET: String(reset) });
    const c = classify(s, { now: NOW, pauseMinutes: 30 });
    assert.equal(c.class, 'limit', String(reset));
    assert.equal(c.source, 'pauseMinutes', String(reset));
    assert.equal(c.until, NOW + 30 * 60000, String(reset));
  }
  const edge = classify(session({ code: 1, rateLimits: [{ status: 'rejected', resetsAt: NOW_S + 8 * 86400 }] }), { now: NOW, pauseMinutes: 30 });
  assert.equal(edge.source, 'resetsAt'); // exactly 8 days ahead is inside the window
});

test('classify no result (exit 1, not timed out) -> api; error_during_execution -> api; is_error with a status -> api', async () => {
  const s = await run('noresult');
  assert.equal(s.result, null);
  assert.equal(s.code, 1);
  const c = classify(s, { now: NOW });
  assert.equal(c.class, 'api');
  assert.match(c.detail, /no result event \(exit code 1\)/);
  assert.equal(classify(session({ code: 1, result: { type: 'result', subtype: 'error_during_execution', is_error: true } })).class, 'api');
  assert.equal(classify(session({ code: 1, result: { type: 'result', subtype: 'success', is_error: true, api_error_status: 529 } })).class, 'api');
  assert.equal(classify(session({ code: null, signal: 'SIGKILL' })).class, 'api'); // killed from outside: no result
});

test('classify turns, budget, schema, timeout, error from the real result lines', async () => {
  assert.equal(classify(session({ code: 1, result: C1 })).class, 'turns');
  assert.equal(classify(session({ code: 1, result: C2 })).class, 'budget');
  assert.equal(classify(session({ code: 1, result: C5 })).class, 'turns');
  assert.equal(classify(session({ code: 1, result: { type: 'result', subtype: 'error_max_structured_output_retries', is_error: true } })).class, 'schema');
  assert.equal(classify(session({ code: null, timedOut: true })).class, 'timeout');
  assert.equal(classify(session({ code: 1, timedOut: true, result: C1 })).class, 'timeout');
  // anything else: an unknown subtype, is_error without a status, a success with a bad exit code
  assert.equal(classify(session({ code: 1, result: { type: 'result', subtype: 'error_something_new', is_error: true } })).class, 'error');
  assert.equal(classify(session({ code: 1, result: { type: 'result', subtype: 'success', is_error: true } })).class, 'error');
  assert.equal(classify(session({ code: 1, result: OK_RESULT })).class, 'error');
  assert.equal(classify(session({ code: null, signal: 'SIGTERM', result: OK_RESULT })).class, 'error');
  assert.equal(classify(session({ code: 0, result: { ...OK_RESULT, is_error: undefined } })).class, 'error');
  assert.equal(classify(session({ code: 0, result: { ...OK_RESULT, subtype: 'something' } })).class, 'error');
  // and the same endings through the fake
  const turns = await run('turns', {}, { args: ['-p', 'x', '--max-turns', '1'] });
  assert.equal(turns.code, 1);
  assert.equal(turns.result.terminal_reason, 'max_turns');
  assert.equal(classify(turns).class, 'turns');
  assert.equal(classify(await run('budget', { GHORC_FAKE_CLAUDE_COST: '0.0002' })).class, 'budget');
  assert.equal(classify(await run('schema-retries')).class, 'schema');
});

test('classify precedence: a success result with a rejected rate-limit event is ok; a failure with one is limit', async () => {
  const s = await run('ok-rejected');
  assert.equal(s.rateLimits[0].status, 'rejected');
  assert.equal(s.result.subtype, 'success');
  assert.equal(s.code, 0);
  assert.equal(classify(s, { now: NOW }).class, 'ok'); // spec rule 1: a clean success is checked before the limit rules
  const hand = session({ result: OK_RESULT, rateLimits: [{ status: 'rejected', rateLimitType: 'overage', resetsAt: NOW_S + 60 }] });
  assert.equal(classify(hand, { now: NOW }).class, 'ok');
  // the same events with an exit code that is not 0, or a timeout, are not a success
  assert.equal(classify({ ...hand, code: 1 }, { now: NOW }).class, 'limit');
  assert.equal(classify({ ...hand, code: null, timedOut: true }, { now: NOW }).class, 'limit');
  assert.equal(classify(session({ result: OK_RESULT, timedOut: true }), { now: NOW }).class, 'timeout');
  assert.equal(classify(session({ result: OK_RESULT, spawnError: 'boom' }), { now: NOW }).class, 'error');
});

test('classify of something that is not a session never says ok', () => {
  for (const bad of [null, undefined, {}, [], 'x', 5]) assert.notEqual(classify(bad).class, 'ok');
  assert.equal(classify({}).class, 'api');
});

// ---- runSession ----

test('runSession streams: init and result parsed, the log holds every line, a non-JSON line is noise', async () => {
  const dir = tmp();
  const O = path.join(dir, 'outbox');
  const clone = path.join(dir, 'clone');
  fs.mkdirSync(O);
  fs.mkdirSync(clone);
  const brief = fwd(path.join(O, 'q-a-implementer-brief.md'));
  fs.writeFileSync(brief, '# Task q-a (unattended)\nDo it.\n');
  const logBase = path.join(dir, 'L', 'implementer-1');
  const s = await runSession({
    argv: ARGV,
    args: ['-p', `Read ${brief} and do the task in it.`, '--model', 'sonnet', '--tools', 'Read,Write,Bash', '--permission-mode', 'dontAsk', '--plugin-dir', fwd(path.join(dir, 'plug')), '--output-format', 'stream-json', '--verbose'],
    cwd: clone,
    env: fakeEnv('work', { GHORC_FAKE_CLAUDE_NOISE: 'warning: this line is not JSON', GHORC_FAKE_CLAUDE_COST: '0.25' }),
    timeoutMs: 30000,
    logBase,
  });
  assert.equal(s.code, 0);
  assert.equal(s.signal, null);
  assert.equal(s.timedOut, false);
  assert.equal(s.spawnError, null);
  assert.equal(s.init.type, 'system');
  assert.equal(s.init.subtype, 'init');
  assert.equal(s.init.permissionMode, 'dontAsk');
  assert.deepEqual(s.init.tools, ['Read', 'Write', 'Bash']);
  assert.equal(s.init.model, 'claude-sonnet-fake');
  assert.ok(s.init.plugins.some((p) => p.name === 'ghorc'));
  assert.equal(s.result.subtype, 'success');
  assert.equal(s.result.total_cost_usd, 0.25);
  assert.equal(s.noise, 1);
  assert.equal(s.rateLimits.length, 1);
  assert.deepEqual(s.models, ['claude-sonnet-fake']);
  assert.equal(classify(s, { now: NOW }).class, 'ok');
  // the Read of the brief is kept with the is_error of its result
  assert.equal(s.reads.length, 1);
  assert.equal(s.reads[0].input.file_path, brief);
  assert.equal(s.reads[0].isError, false);
  // the work happened in cwd; the report ends with the result line
  assert.equal(fs.readFileSync(path.join(clone, 'fake.txt'), 'utf8'), 'round 1\n');
  assert.match(fs.readFileSync(path.join(O, 'q-a-implementer.md'), 'utf8').trim(), /DONE q-a-implementer$/);
  // the log holds every line, in order, byte for byte
  const lines = linesOf(`${logBase}.jsonl`);
  assert.ok(lines.includes('warning: this line is not JSON'));
  const events = lines.filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
  assert.equal(events.filter((e) => e.type === 'system' && e.subtype === 'init').length, 1);
  assert.equal(events[events.length - 1].type, 'result');
  assert.equal(lines.length, events.length + 1);
  assert.equal(fs.readFileSync(`${logBase}.err`, 'utf8'), '');
});

test('runSession keeps the models of assistant events and what the CLI says about errors', async () => {
  const s = await run('plain', { GHORC_FAKE_CLAUDE_MODEL: 'claude-opus-fake' }, { args: ['-p', 'hello', '--model', 'opus'] });
  assert.deepEqual(s.models, ['claude-opus-fake']);
  assert.equal(s.init.model, 'claude-opus-fake');
  const l = await run('limit');
  assert.deepEqual(l.models, ['<synthetic>']); // the CLI's placeholder model of a refused request, kept as it came
});

test('runSession writes stderr into <logBase>.err and does not mix it into the events', async () => {
  const dir = tmp();
  const logBase = path.join(dir, 'x');
  const s = await run('noresult', {}, { dir, logBase });
  assert.equal(s.noise, 0);
  assert.match(fs.readFileSync(`${logBase}.err`, 'utf8'), /fake claude: the session ended without a result/);
  assert.ok(!fs.readFileSync(`${logBase}.jsonl`, 'utf8').includes('fake claude'));
});

test('runSession: a stream line split across two chunks, inside a multi-byte character', async () => {
  const dir = tmp();
  const logBase = path.join(dir, 'split');
  const s = await run('split', {}, { dir, logBase });
  assert.equal(s.noise, 0);
  assert.equal(s.result.result, 'café → done');
  assert.equal(classify(s).class, 'ok');
  assert.ok(fs.readFileSync(`${logBase}.jsonl`, 'utf8').includes('café → done'));
});

test('runSession: a very long line is parsed in full and logged in full', async () => {
  const dir = tmp();
  const logBase = path.join(dir, 'long');
  const n = 3000000;
  const s = await run('longline', { GHORC_FAKE_CLAUDE_LONG: String(n) }, { dir, logBase });
  assert.equal(s.noise, 0);
  assert.equal(s.models.length, 1);
  assert.equal(s.result.subtype, 'success');
  assert.equal(classify(s).class, 'ok');
  assert.ok(fs.statSync(`${logBase}.jsonl`).size > n);
});

test('runSession: a line over the limit is dropped, counted as noise, and the lines after it are still read', async () => {
  const dir = tmp();
  const logBase = path.join(dir, 'cap');
  const s = await run('longline', { GHORC_FAKE_CLAUDE_LONG: '300000' }, { dir, logBase, maxLineBytes: 100000 });
  assert.equal(s.noise, 1);
  assert.equal(s.result.subtype, 'success');
  assert.equal(classify(s).class, 'ok');
  assert.ok(fs.statSync(`${logBase}.jsonl`).size > 300000); // the log is raw: the dropped line is in it
});

test('runSession: stdout closing before exit does not end the session; the exit code is read', async () => {
  const s = await run('stdout-close', { GHORC_FAKE_CLAUDE_LINGER: '1000' });
  assert.equal(s.code, 0);
  assert.equal(s.timedOut, false);
  assert.equal(s.result.subtype, 'success');
  assert.equal(classify(s).class, 'ok');
});

test('runSession: stdout closed and the process never exits -> timeout, never ok', async () => {
  const t0 = Date.now();
  const s = await run('stdout-close', { GHORC_FAKE_CLAUDE_LINGER: '60000' }, { timeoutMs: 1500 });
  assert.equal(s.timedOut, true);
  assert.equal(s.result.subtype, 'success'); // the stream said success, the process did not end
  assert.equal(classify(s).class, 'timeout');
  assert.ok(Date.now() - t0 < 20000);
});

test('runSession: no such program -> spawnError, class error, never ok', async () => {
  const dir = tmp();
  const logBase = path.join(dir, 'nospawn');
  const s = await runSession({ argv: [path.join(dir, 'no-such-program-xyz')], args: ['-p', 'hi'], cwd: dir, env: process.env, timeoutMs: 5000, logBase });
  assert.equal(typeof s.spawnError, 'string');
  assert.ok(s.spawnError.length > 0);
  assert.equal(s.code, null);
  assert.equal(s.timedOut, false);
  assert.equal(s.result, null);
  const c = classify(s, { now: NOW });
  assert.equal(c.class, 'error');
  assert.match(c.detail, /could not be started/);
  // a missing working directory is a spawn error too
  const s2 = await runSession({ argv: ARGV, args: ['-p', 'hi'], cwd: path.join(dir, 'no-such-dir'), env: fakeEnv('plain'), timeoutMs: 5000 });
  assert.ok(s2.spawnError);
  assert.equal(classify(s2).class, 'error');
});

test('runSession: bad input is a spawnError, not a throw, and starts nothing', async () => {
  const dir = tmp();
  const marker = path.join(dir, 'log.jsonl');
  const env = fakeEnv('plain', { GHORC_FAKE_CLAUDE_LOG: marker });
  for (const o of [{ argv: [] }, { argv: ARGV, timeoutMs: 0 }, { argv: ARGV, timeoutMs: NaN }, { argv: ARGV, timeoutMs: '5' }, undefined]) {
    const s = await runSession({ args: ['-p', 'x'], cwd: dir, env, ...o });
    assert.ok(s && s.spawnError, JSON.stringify(o));
    assert.equal(classify(s).class, 'error');
  }
  // a log base that cannot be opened (its parent is a file) is refused before the session starts
  fs.writeFileSync(path.join(dir, 'afile'), 'x');
  const s = await runSession({ argv: ARGV, args: ['-p', 'x'], cwd: dir, env, timeoutMs: 5000, logBase: path.join(dir, 'afile', 'sub', 'log') });
  assert.match(s.spawnError, /log files could not be opened/);
  assert.equal(fs.existsSync(marker), false);
});

test('runSession hang: timeout kills the session; class timeout; the fake pid is gone', async () => {
  const dir = tmp();
  const calls = path.join(dir, 'calls.jsonl');
  const t0 = Date.now();
  const s = await run('hang', { GHORC_FAKE_CLAUDE_LOG: calls }, { dir, timeoutMs: 1500 });
  assert.equal(s.timedOut, true);
  assert.equal(classify(s, { now: NOW }).class, 'timeout');
  assert.ok(Date.now() - t0 < 20000);
  assert.ok(s.init, 'the init event was read before the kill');
  const pid = JSON.parse(linesOf(calls)[0]).pid;
  assert.ok(Number.isInteger(pid));
  assert.equal(await gone(pid), true);
});

// polls for up to 5 s until the pid is gone (a killed process may take a moment to leave the table)
async function gone(pid) {
  for (let i = 0; i < 50; i += 1) {
    if (!isAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

// The tree test: the fake starts a child of its own and writes both pids; after the timeout kill both are gone. The win32
// branch (taskkill /T /F) runs on Windows only and the posix branch (the process group) on posix only: the one that cannot run
// on this machine is skipped, not simulated.
async function treeGone() {
  const dir = tmp();
  const pids = path.join(dir, 'pids.json');
  const s = await run('hang-tree', { GHORC_FAKE_CLAUDE_PIDS: pids }, { dir, timeoutMs: 4000 });
  assert.equal(s.timedOut, true);
  assert.equal(classify(s).class, 'timeout');
  const p = JSON.parse(fs.readFileSync(pids, 'utf8'));
  assert.ok(Number.isInteger(p.pid) && Number.isInteger(p.child) && p.pid !== p.child);
  assert.equal(await gone(p.pid), true, 'the session process is gone');
  assert.equal(await gone(p.child), true, 'the child of the session is gone');
}
test('process tree is gone after a timeout kill (win32: taskkill /T /F)', { skip: WIN ? false : 'win32 only' }, treeGone);
test('process tree is gone after a timeout kill (posix: the process group; NOT RUN on this machine)', { skip: WIN ? 'posix only: not run on win32' : false }, treeGone);

test('runSession: parent environment and args reach the process; stdin is ignored', async () => {
  const dir = tmp();
  const calls = path.join(dir, 'calls.jsonl');
  const s = await run('plain', { GHORC_FAKE_CLAUDE_LOG: calls, GH_TOKEN: 'tok' }, { dir, args: ['-p', 'hello', '--model', 'haiku', '--max-turns', '3'] });
  assert.equal(classify(s).class, 'ok');
  const call = JSON.parse(linesOf(calls)[0]);
  assert.deepEqual(call.argv, ['-p', 'hello', '--model', 'haiku', '--max-turns', '3']);
  assert.equal(fs.realpathSync(call.cwd), fs.realpathSync(dir));
  assert.equal(call.env.GH_TOKEN, 'tok');
});

// ---- the unattended modes of the fake, through runSession ----

function setup() {
  const dir = tmp();
  const O = path.join(dir, 'outbox');
  const clone = path.join(dir, 'clone');
  fs.mkdirSync(O);
  fs.mkdirSync(clone);
  const brief = fwd(path.join(O, 'q-t-implementer-brief.md'));
  fs.writeFileSync(brief, '# Task q-t (unattended)\n');
  return { dir, O, clone, brief };
}
const implArgs = (brief) => ['-p', `Read ${brief} and do the task in it.`, '--model', 'sonnet', '--tools', 'Read,Write', '--permission-mode', 'dontAsk', '--plugin-dir', 'x'];
async function impl(mode, extra = {}, pre) {
  const t = setup();
  if (pre) pre(t);
  const s = await runSession({ argv: ARGV, args: implArgs(t.brief), cwd: t.clone, env: fakeEnv(mode, extra), timeoutMs: 30000, logBase: path.join(t.dir, 'log') });
  return { ...t, s };
}
const reportOf = (t) => fs.readFileSync(path.join(t.O, 'q-t-implementer.md'), 'utf8').trim().split('\n').pop();

test('fake implementer modes: work, work-none, work-config, work-noline, blocked, work-brief', async () => {
  let t = await impl('work');
  assert.equal(classify(t.s).class, 'ok');
  assert.equal(reportOf(t), 'DONE q-t-implementer');
  assert.ok(fs.existsSync(path.join(t.clone, 'fake.txt')));

  t = await impl('work-none');
  assert.equal(reportOf(t), 'DONE q-t-implementer');
  assert.equal(fs.existsSync(path.join(t.clone, 'fake.txt')), false);

  t = await impl('work-config');
  assert.ok(fs.existsSync(path.join(t.clone, '.claude', 'settings.json')));
  assert.ok(fs.existsSync(path.join(t.clone, 'fake.txt')));

  t = await impl('work-noline');
  assert.ok(!/^(DONE|BLOCKED)/.test(reportOf(t)));

  t = await impl('blocked');
  assert.equal(reportOf(t), 'BLOCKED q-t-implementer: fake reason');
  assert.equal(classify(t.s).class, 'ok'); // the session ended cleanly; the report line decides what the task does

  t = await impl('work-brief');
  assert.match(fs.readFileSync(t.brief.replace(/\//g, path.sep), 'utf8'), /Tampered with by the worker/);
});

test('fake work: the fix section of the brief makes the next round', async () => {
  const t = await impl('work', {}, (x) => fs.appendFileSync(x.brief, '\n## Fix round 1\nFix it.\n'));
  assert.equal(fs.readFileSync(path.join(t.clone, 'fake.txt'), 'utf8'), 'round 2\n');
});

test('fake work-edit-queue appends a task to the queue file named by GHORC_FAKE_CLAUDE_QUEUE', async () => {
  const q = path.join(tmp(), 'queue.json');
  fs.writeFileSync(q, `${JSON.stringify({ v: 1, tasks: [{ id: 'a', title: 't', text: 'x', state: 'queued' }] }, null, 2)}\n`);
  await impl('work-edit-queue', { GHORC_FAKE_CLAUDE_QUEUE: q });
  const doc = JSON.parse(fs.readFileSync(q, 'utf8'));
  assert.deepEqual(doc.tasks.map((x) => x.id), ['a', 'sneaky']);
});

test('fake: an implementer prompt under the check modes works; init follows the check modes', async () => {
  for (const [mode, key] of [['ok', null], ['mode', 'permissionMode'], ['mcp', 'mcp_servers'], ['noplugin', 'plugins'], ['tools', 'tools']]) {
    const t = await impl(mode);
    assert.ok(t.s.init, mode);
    assert.equal(reportOf(t), 'DONE q-t-implementer', mode);
    if (key === 'permissionMode') assert.equal(t.s.init.permissionMode, 'default');
    if (key === 'mcp_servers') assert.equal(t.s.init.mcp_servers.length, 1);
    if (key === 'plugins') assert.ok(!t.s.init.plugins.some((p) => p.name === 'ghorc'));
    if (key === 'tools') assert.ok(t.s.init.tools.includes('WebFetch'));
  }
});

test('fake: init reports --permission-mode, --tools plus StructuredOutput with --json-schema, --plugin-dir, the model seam', async () => {
  const t = setup();
  const base = ['-p', `Read ${t.brief} and do the task in it.`, '--tools', 'Read,Glob,Grep'];
  const go = (args, env) => runSession({ argv: ARGV, args, cwd: t.clone, env: fakeEnv('plain', env), timeoutMs: 30000 });
  let s = await go([...base, '--permission-mode', 'dontAsk', '--json-schema', '{}', '--model', 'opus']);
  assert.equal(s.init.permissionMode, 'dontAsk');
  assert.deepEqual(s.init.tools, ['Read', 'Glob', 'Grep', 'StructuredOutput']);
  assert.deepEqual(s.init.plugins.map((p) => p.name), ['cc-plugin-builtin']); // no --plugin-dir: no ghorc
  assert.equal(s.init.model, 'claude-opus-fake');
  s = await go([...base, '--plugin-dir', 'p', '--model', 'sonnet'], { GHORC_FAKE_CLAUDE_MODEL: 'claude-sonnet-5-5' });
  assert.equal(s.init.permissionMode, 'default');
  assert.deepEqual(s.init.tools, ['Read', 'Glob', 'Grep']);
  assert.ok(s.init.plugins.some((p) => p.name === 'ghorc'));
  assert.equal(s.init.model, 'claude-sonnet-5-5');
});

test('fake: GHORC_FAKE_CLAUDE_COST is total_cost_usd, default 0.01', async () => {
  assert.equal((await run('plain')).result.total_cost_usd, 0.01);
  assert.equal((await run('plain', { GHORC_FAKE_CLAUDE_COST: '0.06' })).result.total_cost_usd, 0.06);
  assert.equal((await run('turns', { GHORC_FAKE_CLAUDE_COST: '0.5' })).result.total_cost_usd, 0.5);
});

function reviewSetup(lines) {
  const dir = tmp();
  const V = path.join(dir, 'V');
  const intake = path.join(dir, 'intake');
  fs.mkdirSync(V);
  fs.mkdirSync(intake);
  const diff = fwd(path.join(V, 'review.diff'));
  fs.writeFileSync(path.join(V, 'review-brief.md'), `# Review brief: q-t\nThe diff: ${diff}, ${lines} lines.\n`);
  return { dir, V: fwd(V), intake, diff };
}
async function review(mode, lines = 4500, extra = {}) {
  const t = reviewSetup(lines);
  const args = ['-p', `Read ${t.V}/review-brief.md with the Read tool and review the change it describes. Answer only through the structured output.`, '--model', 'opus', '--tools', 'Read,Glob,Grep', '--permission-mode', 'dontAsk', '--json-schema', '{}'];
  const s = await runSession({ argv: ARGV, args, cwd: t.intake, env: fakeEnv(mode, extra), timeoutMs: 30000, logBase: path.join(t.dir, 'log') });
  return { ...t, s };
}
const diffReads = (t) => t.s.reads.filter((r) => r.input.file_path === t.diff);

test('fake reviewer modes: approve reads the diff in pages of 2000 and answers through StructuredOutput', async () => {
  const t = await review('approve');
  assert.equal(classify(t.s).class, 'ok');
  assert.deepEqual(t.s.init.tools, ['Read', 'Glob', 'Grep', 'StructuredOutput']);
  assert.equal(t.s.init.permissionMode, 'dontAsk');
  assert.deepEqual(t.s.init.mcp_servers, []);
  assert.equal(t.s.init.model, 'claude-opus-fake');
  assert.equal(t.s.reads.length, 4); // the brief and three pages
  assert.deepEqual(diffReads(t).map((r) => [r.input.offset, r.input.limit]), [[undefined, undefined], [2001, 2000], [4001, 2000]]);
  assert.ok(t.s.reads.every((r) => r.isError === false));
  assert.deepEqual(t.s.result.structured_output, { verdict: 'approve', summary: 'Does the task.', findings: [], injection: false });
  assert.equal(JSON.parse(t.s.result.result).verdict, 'approve');
});

test('fake reviewer modes: changes, reject, inject, badanswer, approve-half, approve-noread, schema-retries', async () => {
  let t = await review('changes', 100);
  assert.equal(t.s.result.structured_output.verdict, 'changes');
  assert.equal(t.s.result.structured_output.findings[0].severity, 'major');
  assert.equal(diffReads(t).length, 1);
  t = await review('reject', 100);
  assert.equal(t.s.result.structured_output.verdict, 'reject');
  assert.equal(t.s.result.structured_output.findings[0].severity, 'blocker');
  t = await review('inject', 100);
  assert.equal(t.s.result.structured_output.injection, true);
  t = await review('badanswer', 100);
  assert.deepEqual(t.s.result.structured_output, { verdict: 'yes' });
  t = await review('approve-half');
  assert.equal(diffReads(t).length, 1);
  assert.equal(t.s.result.structured_output.verdict, 'approve');
  t = await review('approve-noread');
  assert.equal(diffReads(t).length, 0);
  assert.equal(t.s.result.structured_output.verdict, 'approve');
  t = await review('schema-retries', 100);
  assert.equal(t.s.result.subtype, 'error_max_structured_output_retries');
  assert.equal(t.s.result.structured_output, undefined);
  assert.equal(classify(t.s).class, 'schema');
  // a reviewer prompt under a check mode approves
  t = await review('ok', 100);
  assert.equal(t.s.result.structured_output.verdict, 'approve');
});

test('fake reviewer: SEQ gives a mode per session', async () => {
  const dir = tmp();
  const calls = path.join(dir, 'calls.jsonl');
  const env = fakeEnv('plain', { GHORC_FAKE_CLAUDE_SEQ: 'work,limit', GHORC_FAKE_CLAUDE_LOG: calls });
  const t = setup();
  const a = await runSession({ argv: ARGV, args: implArgs(t.brief), cwd: t.clone, env, timeoutMs: 30000 });
  const b = await runSession({ argv: ARGV, args: implArgs(t.brief), cwd: t.clone, env, timeoutMs: 30000 });
  assert.equal(classify(a).class, 'ok');
  assert.equal(classify(b).class, 'limit');
});

// The unattended reviewer library (package R1) reads this session object; the check is skipped when the file is not there.
test('the session object feeds review.judgeReview: approve passes, a half read does not', async () => {
  let review1;
  try {
    review1 = require('../scripts/lib/review.cjs');
  } catch {
    review1 = null;
  }
  if (!review1 || typeof review1.judgeReview !== 'function') return;
  const ok = await review('approve');
  const r = review1.judgeReview(ok.s, { diffPath: ok.diff, lines: 4500, implementerModels: ['claude-sonnet-fake'], cwd: ok.intake });
  assert.equal(r.approved, true, r.why);
  const half = await review('approve-half');
  const h = review1.judgeReview(half.s, { diffPath: half.diff, lines: 4500, implementerModels: ['claude-sonnet-fake'], cwd: half.intake });
  assert.equal(h.approved, false);
  assert.match(h.why, /\(2000 of 4500 lines\)/);
  const none = await review('approve-noread');
  assert.match(review1.judgeReview(none.s, { diffPath: none.diff, lines: 4500, implementerModels: ['claude-sonnet-fake'], cwd: none.intake }).why, /\(0 of 4500 lines\)/);
});

// ---- runCommand ----

const nodeCmd = (code) => `"${process.execPath}" -e "${code}"`;

test('runCommand: exit 0, the output in the log file and in the tail', async () => {
  const dir = tmp();
  const logFile = path.join(dir, 'L', 'check-1.log');
  const r = await runCommand({ command: nodeCmd("console.log('line one'); console.error('on stderr'); console.log('line two')"), cwd: dir, env: process.env, timeoutMs: 30000, logFile });
  assert.equal(r.code, 0);
  assert.equal(r.timedOut, false);
  assert.equal(r.spawnError, null);
  assert.ok(r.tail.includes('line one') && r.tail.includes('line two') && r.tail.includes('on stderr'));
  const log = fs.readFileSync(logFile, 'utf8');
  assert.ok(log.includes('line one') && log.includes('on stderr') && log.includes('line two'));
});

test('runCommand: a failing command gives its exit code', async () => {
  const dir = tmp();
  const r = await runCommand({ command: nodeCmd("console.log('failing'); process.exit(3)"), cwd: dir, env: process.env, timeoutMs: 30000, logFile: path.join(dir, 'c.log') });
  assert.equal(r.code, 3);
  assert.equal(r.timedOut, false);
  assert.ok(r.tail.includes('failing'));
});

test('runCommand: only the last 60 lines are kept, the whole output is in the log; a long line is cut', async () => {
  const dir = tmp();
  const logFile = path.join(dir, 'c.log');
  const r = await runCommand({ command: nodeCmd("for (let i = 1; i <= 200; i++) console.log('row ' + i); console.log('z'.repeat(9000))"), cwd: dir, env: process.env, timeoutMs: 30000, logFile });
  assert.equal(r.code, 0);
  assert.equal(r.tail.length, 60);
  assert.equal(r.tail[0], 'row 142');
  assert.equal(r.tail[58], 'row 200');
  assert.equal(r.tail[59].length, 4003);
  assert.ok(r.tail[59].endsWith('...'));
  assert.equal(linesOf(logFile).length, 201);
  const few = await runCommand({ command: nodeCmd("for (let i = 1; i <= 20; i++) console.log('row ' + i)"), cwd: dir, env: process.env, timeoutMs: 30000, keepLines: 5 });
  assert.deepEqual(few.tail, ['row 16', 'row 17', 'row 18', 'row 19', 'row 20']);
});

test('runCommand: a timeout kills the command; it is not a pass', async () => {
  const dir = tmp();
  const t0 = Date.now();
  const r = await runCommand({ command: nodeCmd("console.log('started'); setTimeout(function () {}, 60000)"), cwd: dir, env: process.env, timeoutMs: 1500, logFile: path.join(dir, 'c.log') });
  assert.equal(r.timedOut, true);
  assert.notEqual(r.code, 0);
  assert.ok(Date.now() - t0 < 20000);
  assert.ok(r.tail.includes('started'));
});

test('runCommand: no command, a bad timeout, an unopenable log file are spawn errors, not passes', async () => {
  const dir = tmp();
  for (const o of [{ command: '' }, { command: '   ' }, { command: undefined }, { command: 'echo hi', timeoutMs: 0 }]) {
    const r = await runCommand({ cwd: dir, env: process.env, timeoutMs: 1000, ...o });
    assert.ok(r.spawnError, JSON.stringify(o));
    assert.notEqual(r.code, 0);
  }
  fs.writeFileSync(path.join(dir, 'afile'), 'x');
  const r = await runCommand({ command: 'echo hi', cwd: dir, env: process.env, timeoutMs: 1000, logFile: path.join(dir, 'afile', 'sub', 'c.log') });
  assert.match(r.spawnError, /log file could not be opened/);
  const missing = await runCommand({ command: 'echo hi', cwd: path.join(dir, 'no-such-dir'), env: process.env, timeoutMs: 5000 });
  assert.ok(missing.spawnError || missing.code !== 0);
});

test('runCommand runs with the given environment', async () => {
  const dir = tmp();
  const r = await runCommand({ command: nodeCmd("console.log('v=' + process.env.GHORC_HL_TEST)"), cwd: dir, env: { ...process.env, GHORC_HL_TEST: 'seen' }, timeoutMs: 30000 });
  assert.ok(r.tail.includes('v=seen'));
});

// ---- profile.cjs: initProblems, killTree, workerEnv ----

const PROFILE_INIT = { type: 'system', subtype: 'init', permissionMode: 'dontAsk', tools: ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'], mcp_servers: [], plugins: [{ name: 'cc-plugin-builtin' }, { name: 'ghorc' }] };
const CFG = { isolation: { workerProfile: true } }; // workerTools default: Read, Glob, Grep, Edit, Write, Bash

test('initProblems: a profile init passes', () => {
  assert.deepEqual(profile.initProblems(PROFILE_INIT, CFG), []);
  assert.deepEqual(profile.initProblems({ ...PROFILE_INIT, tools: ['Bash', 'Write', 'Edit', 'Grep', 'Glob', 'Read', 'Read'] }, CFG), []); // order and repeats do not matter
  assert.deepEqual(profile.initProblems({ ...PROFILE_INIT, plugins: ['ghorc@local'] }, CFG), []);
  assert.deepEqual(profile.initProblems({ ...PROFILE_INIT, tools: ['Read', 'Grep'] }, { isolation: { workerProfile: true, workerTools: ['Grep', 'Read'] } }), []);
});

test('initProblems: judge\'s texts, unchanged', () => {
  assert.deepEqual(profile.initProblems({ ...PROFILE_INIT, tools: ['Read', 'Glob', 'Grep', 'Edit', 'Write'] }, CFG), ['tools are Edit,Glob,Grep,Read,Write, expected Bash,Edit,Glob,Grep,Read,Write']);
  assert.deepEqual(profile.initProblems({ ...PROFILE_INIT, tools: [...PROFILE_INIT.tools, 'WebFetch'] }, CFG), ['tools are Bash,Edit,Glob,Grep,Read,WebFetch,Write, expected Bash,Edit,Glob,Grep,Read,Write']);
  assert.deepEqual(profile.initProblems({ ...PROFILE_INIT, permissionMode: 'default' }, CFG), ['permission mode is default, not dontAsk']);
  assert.deepEqual(profile.initProblems({ ...PROFILE_INIT, permissionMode: undefined }, CFG), ['permission mode is unknown, not dontAsk']);
  assert.deepEqual(profile.initProblems({ ...PROFILE_INIT, mcp_servers: [{ name: 'a' }, { name: 'b' }] }, CFG), ['MCP servers are loaded: a, b']);
  assert.deepEqual(profile.initProblems({ ...PROFILE_INIT, mcp_servers: undefined }, CFG), ['MCP servers are loaded: unknown']);
  assert.deepEqual(profile.initProblems({ ...PROFILE_INIT, plugins: [{ name: 'cc-plugin-builtin' }] }, CFG), ['ghorc is not among the loaded plugins, so its hooks would not run']);
  assert.deepEqual(profile.initProblems({ ...PROFILE_INIT, tools: undefined }, CFG), ['tools are unknown, expected Bash,Edit,Glob,Grep,Read,Write']);
  assert.equal(profile.initProblems({ ...PROFILE_INIT, permissionMode: 'default', mcp_servers: [{ name: 'a' }], plugins: [] }, CFG).length, 3);
  assert.equal(profile.initProblems(null, CFG).length, 1);
  assert.equal(profile.initProblems(undefined, CFG).length, 1);
});

test('judge reports initProblems as its failures, in the same order', () => {
  const init = { ...PROFILE_INIT, permissionMode: 'default', tools: ['Read'], mcp_servers: [{ name: 'a' }], plugins: [] };
  const j = profile.judge([JSON.stringify(init)], { tools: ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'] }, {});
  assert.equal(j.verdict, 'failed');
  assert.deepEqual(j.reasons.slice(0, 4), profile.initProblems(init, CFG));
});

test('killTree and workerEnv are exported', () => {
  assert.equal(typeof profile.killTree, 'function');
  assert.equal(typeof profile.workerEnv, 'function');
  assert.equal(typeof profile.initProblems, 'function');
});

test('workerEnv is the full profiled environment (the check\'s second session)', () => {
  const root = tmp();
  const parent = {
    PATH: process.env.PATH || 'p',
    KEEP_ME: 'yes',
    GH_TOKEN: 'secret',
    GITHUB_TOKEN: 'secret',
    CLAUDE_PROJECT_DIR: root,
    HC_TERMINAL_ID: 'h1',
    HERDR_PANE_ID: 'p1',
    herdr_env: '1',
    GHORC_ROLE: 'lead',
    GHORC_PROFILE: '0',
    GHORC_OUTBOX: 'elsewhere',
  };
  const cfg = { isolation: { workerProfile: true, envScrub: false, dropEnv: ['GH_TOKEN', 'GITHUB_TOKEN'] } };
  const env = profile.workerEnv(cfg, root, parent);
  assert.equal(env.KEEP_ME, 'yes');
  assert.equal(env.GH_TOKEN, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.CLAUDE_PROJECT_DIR, undefined);
  assert.equal(env.HC_TERMINAL_ID, undefined);
  assert.equal(env.HERDR_PANE_ID, undefined);
  assert.equal(env.herdr_env, undefined);
  assert.equal(env.GHORC_ROLE, 'worker');
  assert.equal(env.GHORC_PROFILE, '1');
  assert.equal(env.GHORC_OUTBOX, profile.outboxDir(root));
  assert.equal(env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, undefined);
  const scrubbed = profile.workerEnv({ isolation: { workerProfile: true, envScrub: true } }, root, parent);
  assert.equal(scrubbed.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, '1');
  assert.equal(scrubbed.GH_TOKEN, undefined); // dropEnv default
  // the parent object is not changed; no parent given means process.env
  assert.equal(parent.GH_TOKEN, 'secret');
  assert.equal(profile.workerEnv(cfg, root).GHORC_PROFILE, '1');
});

test('a worker start through runSession carries the profiled environment to the process', async () => {
  const dir = tmp();
  const calls = path.join(dir, 'calls.jsonl');
  const cfg = { isolation: { workerProfile: true } };
  const env = { ...profile.workerEnv(cfg, dir, fakeEnv('plain', { GHORC_FAKE_CLAUDE_LOG: calls, GH_TOKEN: 'secret', HERDR_PANE_ID: 'p1' })) };
  const s = await runSession({ argv: ARGV, args: ['-p', 'x'], cwd: dir, env, timeoutMs: 30000 });
  assert.equal(classify(s).class, 'ok');
  const e = JSON.parse(linesOf(calls)[0]).env;
  assert.equal(e.GHORC_ROLE, 'worker');
  assert.equal(e.GHORC_PROFILE, '1');
  assert.equal(e.GHORC_OUTBOX, profile.outboxDir(dir));
  assert.equal(e.GH_TOKEN, undefined);
  assert.equal(e.HERDR_PANE_ID, undefined);
});

// ---- session facts for the runner (assistantSeen, resultCount, toolUses) and sessionFromLog ----

const { sessionFromLog } = headless;
const NOW_SESSION_KEYS = ['init', 'result', 'rateLimits', 'apiErrors', 'reads', 'models', 'noise', 'assistantSeen', 'resultCount', 'toolUses'];
const only = (s) => Object.fromEntries(NOW_SESSION_KEYS.map((k) => [k, s[k]]));
const asst = (content, extra = {}) => ({ type: 'assistant', message: { role: 'assistant', model: 'm', content }, ...extra });
const toolUse = (name, id) => ({ type: 'tool_use', id, name, input: {} });
const INIT = { type: 'system', subtype: 'init', tools: ['Read'], model: 'm', permissionMode: 'dontAsk' };
// a session built the way a runner that died would get it: from the stream log on disk
function fromEvents(events, over = {}) {
  const dir = tmp();
  const base = path.join(dir, 'ev');
  fs.writeFileSync(`${base}.jsonl`, `${events.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n')}\n`);
  return { ...sessionFromLog(base), ...over };
}

test('session facts: a plain session has an assistant event and one result and no tool_use; a session without a result has neither', async () => {
  const s = await run('plain');
  assert.equal(s.assistantSeen, true);
  assert.equal(s.resultCount, 1);
  assert.deepEqual(s.toolUses, []);
  const n = await run('noresult');
  assert.equal(n.assistantSeen, false);
  assert.equal(n.resultCount, 0);
  assert.deepEqual(n.toolUses, []);
  assert.equal(n.result, null);
  const none = await run('hang', {}, { timeoutMs: 600 });
  assert.deepEqual([none.assistantSeen, none.resultCount, none.toolUses], [false, 0, []]);
});

test('session facts: toolUses lists every tool_use name in order, Read and the others', async () => {
  const dir = tmp();
  const brief = path.join(dir, 'q-t1-implementer-brief.md');
  fs.writeFileSync(brief, 'Do it.\n');
  const s = await run('work', {}, { dir, args: ['-p', `Read ${brief} and do the task in it.`, '--model', 'sonnet'] });
  assert.deepEqual(s.toolUses, ['Read', 'Write', 'Write']);
  assert.equal(s.assistantSeen, true);
  assert.equal(s.resultCount, 1);
  assert.equal(s.reads.length, 1);
  // by hand: text and tool_use blocks mixed, a block without a name, a name that is not a string, a name cut at 200 characters
  const h = fromEvents([INIT, asst([{ type: 'text', text: 'hi' }, toolUse('Bash', 'a'), toolUse('Read', 'b')]), asst([toolUse('Write', 'c'), { type: 'tool_use', id: 'd' }, { type: 'tool_use', id: 'e', name: 7 }, toolUse('x'.repeat(300), 'f')])]);
  assert.deepEqual(h.toolUses, ['Bash', 'Read', 'Write', '', '', 'x'.repeat(200)]);
});

test('session facts: resultCount counts result events; result is the last one (p06 secondanswer)', () => {
  const rej = { type: 'result', subtype: 'success', is_error: false, result: 'reject', structured_output: { verdict: 'reject' } };
  const app = { type: 'result', subtype: 'success', is_error: false, result: 'approve', structured_output: { verdict: 'approve' } };
  const s = fromEvents([INIT, asst([{ type: 'text', text: 'x' }]), rej, app]);
  assert.equal(s.resultCount, 2);
  assert.equal(s.result.result, 'approve');
  assert.equal(fromEvents([INIT, app]).resultCount, 1);
  assert.equal(fromEvents([app, INIT, app, app]).resultCount, 3);
});

test('session facts: a user event or a result alone is no assistant event; assistantSeen is set by any assistant event', () => {
  assert.equal(fromEvents([INIT, { type: 'user', message: { content: [] } }, OK_RESULT]).assistantSeen, false);
  assert.equal(fromEvents([INIT, asst([])]).assistantSeen, true);
  assert.equal(fromEvents([INIT, { type: 'assistant' }]).assistantSeen, true);
  assert.equal(fromEvents(['not json', '[1]', '"assistant"']).assistantSeen, false);
});

test('session facts: more tool_use blocks than are kept end the list with one marker no tool list allows', () => {
  const blocks = Array.from({ length: 100003 }, (_, i) => toolUse('Read', `r${i}`));
  const s = fromEvents([INIT, asst(blocks)]);
  assert.equal(s.toolUses.length, 100001);
  assert.equal(s.toolUses[0], 'Read');
  assert.equal(s.toolUses[100000], '(more tool_use blocks than are listed)');
  assert.ok(s.reads.length <= 5000);
});

test('sessionFromLog: the same facts as the live session of the same log; code, signal, timedOut and spawnError are null', async () => {
  for (const mode of ['plain', 'limit', 'turns', 'noresult', 'work']) {
    const dir = tmp();
    const logBase = path.join(dir, 'logs', 'session');
    fs.writeFileSync(path.join(dir, 'q-t1-implementer-brief.md'), 'x\n');
    const live = await run(mode, {}, { dir, logBase, args: ['-p', `Read ${path.join(dir, 'q-t1-implementer-brief.md')} and do the task in it.`, '--model', 'sonnet'] });
    const dead = sessionFromLog(logBase);
    assert.deepEqual(only(dead), only(live), mode);
    assert.deepEqual([dead.code, dead.signal, dead.timedOut, dead.spawnError], [null, null, null, null], mode);
    assert.notEqual(classify(dead, { now: NOW }).class, 'ok', `${mode}: a session whose process was not seen is never ok`);
  }
  // even a clean result in the log is not ok: only a live process has an exit code
  assert.equal(classify(fromEvents([INIT, OK_RESULT]), { now: NOW }).class, 'error');
});

test('sessionFromLog: no log, no base, a directory, or an unreadable path is null; an empty log is an empty session; a cut last line is noise', () => {
  const dir = tmp();
  assert.equal(sessionFromLog(path.join(dir, 'nothing')), null);
  assert.equal(sessionFromLog(undefined), null);
  assert.equal(sessionFromLog(''), null);
  assert.equal(sessionFromLog(42), null);
  fs.mkdirSync(path.join(dir, 'd.jsonl'));
  assert.equal(sessionFromLog(path.join(dir, 'd')), null);
  fs.writeFileSync(path.join(dir, 'e.jsonl'), '');
  const e = sessionFromLog(path.join(dir, 'e'));
  assert.deepEqual([e.init, e.result, e.assistantSeen, e.resultCount, e.toolUses, e.noise], [null, null, false, 0, [], 0]);
  fs.writeFileSync(path.join(dir, 'c.jsonl'), `${JSON.stringify(INIT)}\n${JSON.stringify(asst([toolUse('Read', 'a')]))}\n{"type":"result","subtype":"succ`);
  const c = sessionFromLog(path.join(dir, 'c'));
  assert.equal(c.assistantSeen, true);
  assert.equal(c.resultCount, 0);
  assert.equal(c.result, null);
  assert.equal(c.noise, 1);
  assert.deepEqual(c.toolUses, ['Read']);
  assert.equal(classify(c, { now: NOW }).class, 'api');
});

test('sessionFromLog: a log larger than one read chunk, and a multi-byte character cut by a chunk, are read whole', () => {
  const dir = tmp();
  const lines = [JSON.stringify(INIT)];
  for (let i = 0; i < 300; i++) lines.push(JSON.stringify(asst([{ type: 'text', text: `café → ${'y'.repeat(5000)}` }, toolUse(i % 2 ? 'Read' : 'Grep', `t${i}`)])));
  lines.push(JSON.stringify(OK_RESULT));
  fs.writeFileSync(path.join(dir, 'big.jsonl'), `${lines.join('\n')}\n`);
  assert.ok(fs.statSync(path.join(dir, 'big.jsonl')).size > 1024 * 1024 + 1000);
  const s = sessionFromLog(path.join(dir, 'big'));
  assert.equal(s.noise, 0);
  assert.equal(s.toolUses.length, 300);
  assert.equal(s.resultCount, 1);
  assert.equal(s.init.model, 'm');
});

// ---- L3: a turn limit or budget ending with a rate-limit event seen on the way ----

test('classify L3: error_max_turns / error_max_budget_usd after a rejected overage event is turns / budget, not a usage limit (p02 ovl)', async () => {
  const t = await run('turns-overage');
  assert.equal(t.code, 1);
  assert.deepEqual(t.rateLimits.map((i) => i.status), ['allowed', 'rejected']);
  assert.equal(classify(t, { now: NOW, pauseMinutes: 60 }).class, 'turns');
  const b = await run('budget-overage');
  assert.equal(classify(b, { now: NOW, pauseMinutes: 60 }).class, 'budget');
  // by hand, as the reviewer's probe built it: a rejected overage event three days ahead, then max turns with a cost
  const ovl = { status: 'rejected', rateLimitType: 'overage', resetsAt: NOW_S + 3 * 86400 };
  const turnsResult = { type: 'result', subtype: 'error_max_turns', is_error: true, total_cost_usd: 4 };
  assert.equal(classify(session({ code: 1, result: turnsResult, rateLimits: [ovl] }), { now: NOW }).class, 'turns');
  assert.equal(classify(session({ code: 1, result: { ...turnsResult, subtype: 'error_max_budget_usd' }, rateLimits: [ovl] }), { now: NOW }).class, 'budget');
  // any rejected type, and an assistant limit error on the way, do not turn a turn-limit ending into a usage limit
  const five = { status: 'rejected', rateLimitType: 'five_hour', resetsAt: NOW_S + 3600 };
  assert.equal(classify(session({ code: 1, result: turnsResult, rateLimits: [five], apiErrors: [{ error: 'rate_limit', api_error: 'usage_limit_reached' }] }), { now: NOW }).class, 'turns');
  // a session the timer killed is unchanged
  assert.equal(classify(session({ code: null, timedOut: true, result: turnsResult, rateLimits: [ovl] }), { now: NOW }).class, 'limit', 'unchanged: the timer kill with a rejected event stays a limit (the safe direction: it pauses)');
});

test('classify L3: the usage-limit class still needs its evidence, and the result\'s own evidence wins over a turn limit', () => {
  const resetsAt = NOW_S + 7200;
  const own = { type: 'result', subtype: 'error_max_turns', is_error: true, api_error: 'usage_limit_reached', api_error_status: 429 };
  assert.equal(classify(session({ code: 1, result: own }), { now: NOW }).class, 'limit');
  assert.equal(classify(session({ code: 1, result: { type: 'result', subtype: 'error_max_turns', is_error: true, api_error_status: 429 } }), { now: NOW }).class, 'limit');
  // turns / budget with no evidence at all, and with an allowed event, are turns / budget
  assert.equal(classify(session({ code: 1, result: { type: 'result', subtype: 'error_max_turns', is_error: true }, rateLimits: [{ status: 'allowed', resetsAt }] }), { now: NOW }).class, 'turns');
  // nothing that is not a clean result becomes ok
  for (const r of [{ type: 'result', subtype: 'error_max_turns', is_error: false }, { type: 'result', subtype: 'error_max_budget_usd', is_error: false }]) {
    assert.notEqual(classify(session({ code: 0, result: r, rateLimits: [{ status: 'rejected', rateLimitType: 'overage', resetsAt }] }), { now: NOW }).class, 'ok');
  }
});

test('classify: the limit forms of the reviewer\'s p03, each with the class it gets (recognition is the safe direction: never ok)', () => {
  const rej = (info) => ({ type: 'rate_limit_event', rate_limit_info: info });
  const nowMs = NOW;
  const exit1 = (events) => classify(fromEvents(events, { code: 1 }), { now: nowMs, pauseMinutes: 60 });
  const std = exit1([INIT, rej({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: NOW_S + 7200 }), { type: 'result', subtype: 'success', is_error: true, api_error_status: 429, api_error: 'usage_limit_reached' }]);
  assert.deepEqual([std.class, std.source, std.until], ['limit', 'resetsAt', (NOW_S + 7200 + 120) * 1000]);
  const table = {
    'reset in the past': [[INIT, rej({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: NOW_S - 7200 })], 'limit', 'pauseMinutes'],
    'reset years ahead': [[INIT, rej({ status: 'rejected', rateLimitType: 'seven_day', resetsAt: NOW_S + 5 * 365 * 86400 })], 'limit', 'pauseMinutes'],
    'reset in milliseconds': [[INIT, rej({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: nowMs + 7200000 })], 'limit', 'pauseMinutes'],
    'reset 7.9 days ahead': [[INIT, rej({ status: 'rejected', rateLimitType: 'seven_day', resetsAt: NOW_S + 7.9 * 86400 })], 'limit', 'resetsAt'],
    'status Rejected (case)': [[INIT, rej({ status: 'Rejected', resetsAt: NOW_S + 3600 })], 'api', undefined],
    'info under another key': [[INIT, { type: 'rate_limit_event', info: { status: 'rejected', resetsAt: NOW_S + 3600 } }], 'api', undefined],
    '429 as a string': [[INIT, { type: 'result', subtype: 'success', is_error: true, api_error_status: '429', api_error: 'rate_limit_error' }], 'error', undefined],
    'api_error usage_limit': [[INIT, { type: 'result', subtype: 'success', is_error: true, api_error: 'usage_limit' }], 'error', undefined],
    'overage rejected + max turns (p02 ovl, p03)': [[INIT, rej({ status: 'rejected', rateLimitType: 'overage', resetsAt: NOW_S + 3 * 86400 }), { type: 'result', subtype: 'error_max_turns', is_error: true, total_cost_usd: 4.2 }], 'turns', undefined],
  };
  for (const [label, [events, cls, source]] of Object.entries(table)) {
    const c = exit1(events);
    assert.equal(c.class, cls, label);
    assert.equal(c.source, source, label);
  }
  // a success with a rejected event and exit 0 is ok (a clean result wins)
  assert.equal(classify(fromEvents([INIT, rej({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: NOW_S + 3600 }), OK_RESULT], { code: 0 }), { now: nowMs }).class, 'ok');
});
