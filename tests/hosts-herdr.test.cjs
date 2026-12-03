'use strict';
// scripts/lib/hosts/herdr.cjs against the fake herdr (tests/fakes/herdr.cjs): the argv of every verb, the answers it reads, the
// errors it throws. No real herdr is started.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const c = require('../scripts/lib/hosts/contract.cjs');
const { adapters } = require('../scripts/lib/hosts/herdr.cjs');

const herdr = adapters.herdr;
const FAKE = path.join(__dirname, 'fakes', 'herdr.cjs');
const U1 = '00000000-0000-4000-8000-000000000001';
const SESSION = 'session-lead-1';

const WATCHED = ['GHORC_TMP', 'GHORC_HOME', 'GHORC_USER_FILE', 'GHORC_HERDR_BIN', 'GHORC_FAKE_SCENARIO', 'GHORC_FAKE_LOG', 'GHORC_TOOL_TIMEOUT_MS', 'HERDR_ENV', 'HERDR_PANE_ID', 'HERDR_WORKSPACE_ID', 'HERDR_BIN_PATH'];
let saved;
let dir;
test.beforeEach(() => {
  saved = Object.fromEntries(WATCHED.map((k) => [k, process.env[k]]));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-hosts-herdr-'));
  process.env.GHORC_TMP = path.join(dir, 'tmp');
  process.env.GHORC_HOME = path.join(dir, 'home');
  process.env.GHORC_USER_FILE = path.join(dir, 'user.json');
  process.env.GHORC_TOOL_TIMEOUT_MS = '30000';
  for (const k of ['HERDR_ENV', 'HERDR_PANE_ID', 'HERDR_WORKSPACE_ID', 'HERDR_BIN_PATH']) delete process.env[k];
});
test.afterEach(() => {
  for (const k of WATCHED) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

// Points the adapter at the fake with a scenario; returns the ctx and a reader of the logged calls.
function rig(scenario, ctxExtra = {}) {
  const sc = path.join(dir, 'scenario.json');
  const log = path.join(dir, 'calls.jsonl');
  fs.writeFileSync(sc, JSON.stringify(scenario));
  fs.rmSync(log, { force: true });
  process.env.GHORC_HERDR_BIN = JSON.stringify([process.execPath, FAKE]);
  process.env.GHORC_FAKE_SCENARIO = sc;
  process.env.GHORC_FAKE_LOG = log;
  const ctx = { env: process.env, session: SESSION, root: dir, cwd: dir, platform: process.platform, window: '', warpChannel: 'auto', ...ctxExtra };
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { ctx, calls, argvs: () => calls().map((x) => x.argv) };
}

const agent = (name, status, extra = {}) => ({ name, agent_status: status, pane_id: 'w1:p2', tab_id: 'w1:t2', workspace_id: 'w1', cwd: '/work/x', agent_session: { value: `s-${name}` }, ...extra });
const agents = (...a) => ({ result: { agents: a } });
const lead = agent('lead-x', 'working', { pane_id: 'w1:p1', tab_id: 'w1:t1', agent_session: { value: SESSION } });
const created = { result: { root_pane: { pane_id: 'w1:p7' }, tab: { tab_id: 'w1:t7' } } };
const SPEC = (extra = {}) => ({
  uuid: U1,
  name: 'pkg-implementer',
  role: 'worker',
  cwd: path.join(os.tmpdir(), 'wt-a'),
  tabCwd: path.join(os.tmpdir(), 'wt-a'),
  title: 'pkg-implementer',
  argv: ['claude', '--session-id', U1, '-n', 'pkg-implementer', '--model', 'sonnet', '--effort', 'medium', 'Read brief.md and do the task in it.'],
  launcher: '',
  env: { GHORC_ROLE: 'worker', GHORC_WORKER_UUID: U1, GHORC_TMP: path.join(os.tmpdir(), 'ghorc-x') },
  outliveParent: false,
  ...extra,
});
const spawnScenario = (over = {}) => ({
  rules: [
    { match: ['agent', 'list'], stdout: agents(lead) },
    { match: ['tab', 'create'], stdout: created },
    { match: ['pane', 'wait-output'], stdout: '' },
    { match: ['agent', 'start'], stdout: { result: { ok: true } } },
    ...(over.rules || []),
  ],
});
const code = (fn) => {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return assert.fail('did not throw');
};

test('adapter shape: id, mode, send flag, every verb of HOST_CAPS', () => {
  assert.equal(herdr.id, 'herdr');
  assert.equal(herdr.mode, c.HOST_MODE.herdr);
  assert.equal(herdr.sendSubmits, false);
  for (const v of ['markers', 'verify', 'version', 'spawn', 'sendText', 'sendEnter', 'read', 'list', 'close', 'hostStatus']) assert.equal(typeof herdr[v], 'function', v);
  assert.ok(c.HOST_CAPS.herdr.includes('hostStatus'));
});

test('markers: HERDR_ENV=1 only', () => {
  assert.equal(herdr.markers({ HERDR_ENV: '1' }), 'HERDR_ENV=1');
  assert.equal(herdr.markers({ HERDR_ENV: '0' }), null);
  assert.equal(herdr.markers({}), null);
});

test('verify: the session in the agent list is the proof, the pane id is weak, neither is no', () => {
  let r = rig({ rules: [{ match: ['agent', 'list'], stdout: agents(lead) }] });
  assert.deepEqual(herdr.verify(r.ctx), { ok: true, strength: 'proof', reason: 'herdr agent list holds this session' });
  assert.deepEqual(r.argvs(), [['agent', 'list']]);

  process.env.HERDR_PANE_ID = 'w1:p1';
  r = rig({ rules: [{ match: ['agent', 'list'], stdout: agents(agent('lead-x', 'working', { pane_id: 'w1:p1' })) }] });
  const weak = herdr.verify(r.ctx);
  assert.equal(weak.ok, true);
  assert.equal(weak.strength, 'weak');

  delete process.env.HERDR_PANE_ID;
  r = rig({ rules: [{ match: ['agent', 'list'], stdout: agents(agent('other', 'idle')) }] });
  assert.equal(herdr.verify(r.ctx).ok, false);
});

test('verify never throws: server_not_running, a missing program, an exit error', () => {
  let r = rig({ rules: [{ match: ['agent', 'list'], stdout: { error: { code: 'server_not_running' } }, status: 1 }] });
  let v = herdr.verify(r.ctx);
  assert.equal(v.ok, false);
  assert.match(v.reason, /server_not_running/);
  assert.ok(v.reason.length <= c.LIMITS.reasonChars);

  r = rig({});
  process.env.GHORC_HERDR_BIN = path.join(dir, 'no-such-herdr-program');
  v = herdr.verify(r.ctx);
  assert.equal(v.ok, false);
  assert.match(v.reason, /not installed/);

  r = rig({ rules: [{ match: ['agent', 'list'], stderr: 'boom', status: 3 }] });
  v = herdr.verify(r.ctx);
  assert.equal(v.ok, false);
  assert.match(v.reason, /exited with 3/);
});

test('list: rows with the ROW fields, states mapped, an unknown status is unknown', () => {
  const r = rig({ rules: [{ match: ['agent', 'list'], stdout: agents(agent('a', 'working'), agent('b', 'blocked', { pane_id: 'w1:p3', tab_id: 'w1:t3' }), agent('c', 'weird', { agent_session: undefined })) }] });
  const rows = herdr.list(r.ctx);
  assert.deepEqual(rows.map((x) => x.state), ['working', 'blocked', 'unknown']);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['cwd', 'dead', 'name', 'pid', 'ref', 'session', 'state']);
  assert.equal(rows[0].session, 's-a');
  assert.equal(rows[2].session, null);
  assert.equal(rows[0].pid, null);
  assert.equal(rows[0].dead, false);
  assert.equal(rows[1].ref, 'w1:p3|w1:t3|b');
});

test('list: a server that is not running is host-unresponsive, an answer without agents is host-error', () => {
  let r = rig({ rules: [{ match: ['agent', 'list'], stdout: { error: { code: 'server_not_running' } }, status: 1 }] });
  assert.equal(code(() => herdr.list(r.ctx)).code, 'host-unresponsive');
  r = rig({ rules: [{ match: ['agent', 'list'], stdout: 'not json' }] });
  assert.equal(code(() => herdr.list(r.ctx)).code, 'host-error');
});

test('hosts-herdr: moved-worker - a worker whose pane moved is found again by its session and read at the new pane (A-02)', () => {
  let r = rig(spawnScenario());
  const made = herdr.spawn(r.ctx, SPEC());
  assert.equal(made.ref, 'w1:p7|w1:t7|pkg-implementer');
  // later herdr shows the same session in another pane
  r = rig({
    rules: [
      { match: ['agent', 'list'], stdout: agents(agent('pkg-implementer', 'idle', { pane_id: 'w2:p9', tab_id: 'w2:t9', workspace_id: 'w2', agent_session: { value: U1 } })) },
      { match: ['pane', 'read'], stdout: 'screen' },
    ],
  });
  const row = herdr.list(r.ctx).find((x) => x.session === U1);
  assert.ok(row, 'found by session');
  assert.notEqual(row.ref, made.ref);
  assert.equal(herdr.read(r.ctx, row.ref, 5), 'screen');
  assert.deepEqual(r.argvs().at(-1), ['pane', 'read', 'w2:p9', '--source', 'recent', '--lines', '5']);
});

test('spawn: tab create, prompt wait, agent start with the protocol argv (H1, H7)', () => {
  const r = rig(spawnScenario());
  const spec = SPEC({ cwd: path.join(os.tmpdir(), 'wt-\u0416 a') });
  const out = herdr.spawn(r.ctx, spec);
  assert.deepEqual(out, { ref: 'w1:p7|w1:t7|pkg-implementer', title: 'pkg-implementer', pane_pid: null });
  const a = r.argvs();
  assert.deepEqual(a[0], ['agent', 'list']); // the own workspace from this session's row (X6)
  assert.deepEqual(a[1], [
    'tab', 'create', '--workspace', 'w1', '--no-focus', '--label', 'pkg-implementer', '--cwd', spec.cwd,
    '--env', 'GHORC_ROLE=worker', '--env', `GHORC_WORKER_UUID=${U1}`, '--env', `GHORC_TMP=${spec.env.GHORC_TMP}`, '--env', 'CLAUDECODE=', '--env', 'CLAUDE_PID=',
  ]);
  assert.deepEqual(a[2], ['pane', 'wait-output', 'w1:p7', '--regex', '[>$#%] ?$', '--timeout', '15000']);
  assert.deepEqual(a[3], ['agent', 'start', 'pkg-implementer', '--kind', 'claude', '--pane', 'w1:p7', '--', '--session-id', U1, '-n', 'pkg-implementer', '--model', 'sonnet', '--effort', 'medium', 'Read brief.md and do the task in it.']);
  assert.equal(a.length, 4);
});

test('hosts-herdr: start-after-prompt - the shell prompt is awaited between tab create and agent start (H-F12)', () => {
  const r = rig(spawnScenario());
  herdr.spawn(r.ctx, SPEC());
  const words = r.argvs().map((x) => x.slice(0, 2).join(' '));
  assert.ok(words.indexOf('tab create') < words.indexOf('pane wait-output'));
  assert.ok(words.indexOf('pane wait-output') < words.indexOf('agent start'));
});

test('hosts-herdr: prompt-timeout - a failed or timed-out prompt wait does not stop the start (B-33)', () => {
  const r = rig(spawnScenario({ rules: [] }));
  // the wait-output rule comes first in the scenario, so replace the whole list
  const sc = spawnScenario();
  sc.rules[2] = { match: ['pane', 'wait-output'], stderr: 'timeout waiting for output', status: 1 };
  fs.writeFileSync(process.env.GHORC_FAKE_SCENARIO, JSON.stringify(sc));
  const out = herdr.spawn(r.ctx, SPEC());
  assert.equal(out.ref, 'w1:p7|w1:t7|pkg-implementer');
  assert.deepEqual(r.argvs().at(-1).slice(0, 2), ['agent', 'start']);
});

test('spawn: the own workspace comes from the environment when the list has no row of this session', () => {
  process.env.HERDR_WORKSPACE_ID = 'w5';
  const sc = spawnScenario();
  sc.rules[0] = { match: ['agent', 'list'], stdout: agents(agent('x', 'idle')) };
  const r = rig(sc);
  herdr.spawn(r.ctx, SPEC());
  assert.equal(r.argvs()[1][3], 'w5');
});

test('spawn: no known workspace is host-error and creates nothing', () => {
  const sc = spawnScenario();
  sc.rules[0] = { match: ['agent', 'list'], stdout: agents(agent('x', 'idle')) };
  const r = rig(sc);
  assert.equal(code(() => herdr.spawn(r.ctx, SPEC())).code, 'host-error');
  assert.ok(!r.argvs().some((a) => a[0] === 'tab'));
});

test('spawn: agent_not_ready keeps the tab for the owner and carries the ref', () => {
  const sc = spawnScenario();
  sc.rules[3] = { match: ['agent', 'start'], stdout: { error: { code: 'agent_not_ready' } }, status: 1 };
  const r = rig(sc);
  const e = code(() => herdr.spawn(r.ctx, SPEC()));
  assert.equal(e.code, 'host-error');
  assert.match(e.message, /agent_not_ready/);
  assert.equal(e.ref, 'w1:p7|w1:t7|pkg-implementer');
  assert.ok(!r.argvs().some((a) => a[0] === 'tab' && a[1] === 'close'));
});

test('spawn: any other agent start failure closes the empty tab it made', () => {
  const sc = spawnScenario();
  sc.rules[3] = { match: ['agent', 'start'], stderr: 'no such kind', status: 2 };
  const r = rig(sc);
  assert.equal(code(() => herdr.spawn(r.ctx, SPEC())).code, 'host-error');
  assert.deepEqual(r.argvs().at(-1), ['tab', 'close', 'w1:t7']);
});

test('spawn: tab create errors map to host-error, a stopped server to host-unresponsive', () => {
  let sc = spawnScenario();
  sc.rules[1] = { match: ['tab', 'create'], stderr: 'bad workspace', status: 1 };
  assert.equal(code(() => herdr.spawn(rig(sc).ctx, SPEC())).code, 'host-error');
  sc = spawnScenario();
  sc.rules[1] = { match: ['tab', 'create'], stdout: { error: { code: 'server_not_running' } }, status: 1 };
  assert.equal(code(() => herdr.spawn(rig(sc).ctx, SPEC())).code, 'host-unresponsive');
  sc = spawnScenario();
  sc.rules[1] = { match: ['tab', 'create'], stdout: { result: {} } };
  assert.equal(code(() => herdr.spawn(rig(sc).ctx, SPEC())).code, 'host-error');
});

test('spawn: a name or path the host would misparse is refused before any call (H3)', () => {
  const r = rig(spawnScenario());
  assert.equal(code(() => herdr.spawn(r.ctx, SPEC({ name: 'Bad Name' }))).code, 'bad-name');
  assert.equal(code(() => herdr.spawn(r.ctx, SPEC({ cwd: 'a\nb' }))).code, 'bad-path');
  assert.equal(r.calls().length, 0);
});

test('spawn: a missing program is host-missing', () => {
  const r = rig(spawnScenario());
  process.env.GHORC_HERDR_BIN = path.join(dir, 'no-such-herdr-program');
  assert.equal(code(() => herdr.spawn(r.ctx, SPEC())).code, 'host-missing');
});

test('every call is an argv array run without a shell, hidden, with a timeout (H1)', () => {
  const seen = [];
  const exec = (program, args, opts) => {
    seen.push({ program, args, opts });
    return JSON.stringify(agents(lead));
  };
  herdr.list({ env: {}, session: SESSION, exec });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].program, 'herdr');
  assert.deepEqual(seen[0].args, ['agent', 'list']);
  assert.equal(seen[0].opts.shell, false);
  assert.equal(seen[0].opts.windowsHide, true);
  assert.ok(seen[0].opts.timeout > 0);
});

test('herdr not on PATH: the binary named in HERDR_BIN_PATH is tried once (X7), never when GHORC_HERDR_BIN is set', () => {
  const seen = [];
  const exec = (program, args) => {
    seen.push(program);
    if (program === 'herdr') throw Object.assign(new Error('spawn herdr ENOENT'), { code: 'ENOENT' });
    return JSON.stringify(agents(lead));
  };
  const rows = herdr.list({ env: { HERDR_BIN_PATH: 'herdr-pane-binary' }, exec });
  assert.equal(rows.length, 1);
  assert.deepEqual(seen, ['herdr', 'herdr-pane-binary']);
  seen.length = 0;
  const e = code(() => herdr.list({ env: { HERDR_BIN_PATH: 'herdr-pane-binary', GHORC_HERDR_BIN: 'herdr' }, exec }));
  assert.equal(e.code, 'host-missing');
  assert.deepEqual(seen, ['herdr']);
});

test('sendText: one line as one argv element, C0 and ESC stripped (H2, H9)', () => {
  const r = rig({});
  herdr.sendText(r.ctx, 'w1:p7|w1:t7|n', 'Read a.md \u001b[31mand\u0007 go');
  assert.deepEqual(r.argvs(), [['pane', 'send-text', 'w1:p7', 'Read a.md [31mand go']]);
  assert.equal(code(() => herdr.sendText(r.ctx, 'w1:p7|w1:t7|n', 'a\nb')).code, 'too-long');
  assert.equal(code(() => herdr.sendText(r.ctx, 'w1:p7|w1:t7|n', 'x'.repeat(c.LIMITS.sendChars + 1))).code, 'too-long');
  herdr.sendText(r.ctx, 'w1:p7|w1:t7|n', 'x'.repeat(c.LIMITS.sendChars));
  assert.equal(r.calls().length, 2);
});

test('a ref that is not a herdr ref (a flag, a space) is refused before any call', () => {
  const r = rig({});
  for (const ref of ['--help|a|b', 'w1:p1 x|t|n', '', '|a|b']) assert.equal(code(() => herdr.sendText(r.ctx, ref, 'hi')).code, 'host-error', ref);
  assert.equal(r.calls().length, 0);
});

test('sendEnter: send-keys enter on the pane (L-H4, unverified key name)', () => {
  const r = rig({});
  herdr.sendEnter(r.ctx, 'w1:p7|w1:t7|n');
  assert.deepEqual(r.argvs(), [['pane', 'send-keys', 'w1:p7', 'enter']]);
});

test('read: the screen tail with controls stripped, the line count bounded', () => {
  const r = rig({ rules: [{ match: ['pane', 'read'], stdout: 'one\n\u001b[2Jtwo\u0000\n' }] });
  assert.equal(herdr.read(r.ctx, 'w1:p7|w1:t7|n'), 'one\n[2Jtwo\n');
  assert.deepEqual(r.argvs()[0], ['pane', 'read', 'w1:p7', '--source', 'recent', '--lines', String(c.LIMITS.readLines)]);
  herdr.read(r.ctx, 'w1:p7|w1:t7|n', 99999);
  assert.equal(r.argvs()[1].at(-1), '1000');
  assert.equal(code(() => herdr.read(rig({ rules: [{ match: ['pane', 'read'], stderr: 'no pane', status: 1 }] }).ctx, 'w1:p7|w1:t7|n')).code, 'host-error');
});

test('close: tab close of the tab in the ref', () => {
  const r = rig({ rules: [{ match: ['agent', 'list'], stdout: agents(lead, agent('pkg-implementer', 'idle', { pane_id: 'w1:p7', tab_id: 'w1:t7' })) }] });
  herdr.close(r.ctx, 'w1:p7|w1:t7|pkg-implementer');
  assert.deepEqual(r.argvs().at(-1), ['tab', 'close', 'w1:t7']);
});

test('close refuses the lead\'s own pane by environment and by session (B-18)', () => {
  process.env.HERDR_PANE_ID = 'w1:p1';
  let r = rig({ rules: [] });
  assert.equal(code(() => herdr.close(r.ctx, 'w1:p1|w1:t1|lead-x')).code, 'own-pane');
  assert.equal(r.calls().length, 0);
  delete process.env.HERDR_PANE_ID;
  r = rig({ rules: [{ match: ['agent', 'list'], stdout: agents(lead) }] });
  assert.equal(code(() => herdr.close(r.ctx, 'w1:p1|w1:t1|lead-x')).code, 'own-pane');
  assert.ok(!r.argvs().some((a) => a[0] === 'tab'));
});

test('close: an already closed tab is not an error, another failure is host-error', () => {
  let r = rig({ rules: [{ match: ['agent', 'list'], stdout: agents(lead) }, { match: ['tab', 'close'], stdout: { error: { code: 'not_found' } }, status: 1 }] });
  herdr.close(r.ctx, 'w1:p7|w1:t7|n');
  r = rig({ rules: [{ match: ['agent', 'list'], stdout: agents(lead) }, { match: ['tab', 'close'], stderr: 'denied', status: 1 }] });
  assert.equal(code(() => herdr.close(r.ctx, 'w1:p7|w1:t7|n')).code, 'host-error');
});

test('close: a ref without a tab finds it in the list by pane', () => {
  const r = rig({ rules: [{ match: ['agent', 'list'], stdout: agents(lead, agent('n', 'idle', { pane_id: 'w1:p7', tab_id: 'w1:t8' })) }] });
  herdr.close(r.ctx, 'w1:p7||n');
  assert.deepEqual(r.argvs().at(-1), ['tab', 'close', 'w1:t8']);
});

test('hostStatus: agent get by name, unknown when it does not answer', () => {
  let r = rig({ rules: [{ match: ['agent', 'get'], stdout: { result: { agent: { agent_status: 'blocked' } } } }] });
  assert.equal(herdr.hostStatus(r.ctx, 'w1:p7|w1:t7|n'), 'blocked');
  assert.deepEqual(r.argvs()[0], ['agent', 'get', 'n']);
  r = rig({ rules: [{ match: ['agent', 'get'], stderr: 'not_found', status: 1 }] });
  assert.equal(herdr.hostStatus(r.ctx, 'w1:p7|w1:t7|n'), 'unknown');
  r = rig({ rules: [{ match: ['agent', 'get'], stdout: 'junk' }] });
  assert.equal(herdr.hostStatus(r.ctx, 'w1:p7|w1:t7|n'), 'unknown');
});

test('version: the client version from herdr status, null on any failure', () => {
  let r = rig({ rules: [{ match: ['status'], stdout: 'client: 0.9.5\nserver: 0.9.4\n' }] });
  assert.equal(herdr.version(r.ctx), '0.9.5');
  r = rig({ rules: [{ match: ['status'], stderr: 'x', status: 1 }] });
  assert.equal(herdr.version(r.ctx), null);
  process.env.GHORC_HERDR_BIN = path.join(dir, 'no-such-herdr-program');
  assert.equal(herdr.version(r.ctx), null);
});

test('unsetEnv: appliesUnsetEnv is exported and each name (plus the launcher-unset names) goes on tab create as NAME=', () => {
  assert.equal(herdr.appliesUnsetEnv, true);
  const r = rig(spawnScenario());
  herdr.spawn(r.ctx, SPEC({ unsetEnv: ['ANTHROPIC_API_KEY', 'GHORC_ROLE'] }));
  const create = r.argvs()[1];
  const envs = create.filter((x, i) => create[i - 1] === '--env');
  assert.ok(envs.includes('ANTHROPIC_API_KEY='));
  assert.ok(envs.includes('CLAUDECODE=') && envs.includes('CLAUDE_PID='));
  assert.ok(envs.includes('GHORC_ROLE=worker'), 'a name that is set stays set');
  assert.ok(!envs.includes('GHORC_ROLE='));
  assert.equal(code(() => herdr.spawn(r.ctx, SPEC({ unsetEnv: ['A=B'] }))).code, 'bad-args');
});
