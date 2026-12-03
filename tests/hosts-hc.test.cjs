'use strict';
// scripts/lib/hosts/hc.cjs against the fake hc (tests/fakes/hc.cjs). Most hc forms are unverified against a live hc, so the cases
// pin what the adapter does with each answer shape. No real hc is started.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const c = require('../scripts/lib/hosts/contract.cjs');
const { adapters } = require('../scripts/lib/hosts/hc.cjs');

const hc = adapters.hc;
const FAKE = path.join(__dirname, 'fakes', 'hc.cjs');
const U1 = '00000000-0000-4000-8000-000000000001';
const OWN = 't-lead';

const WATCHED = ['GHORC_TMP', 'GHORC_HOME', 'GHORC_USER_FILE', 'GHORC_HC_BIN', 'GHORC_ENV_BIN', 'GHORC_FAKE_SCENARIO', 'GHORC_FAKE_LOG', 'GHORC_TOOL_TIMEOUT_MS', 'HC_TERMINAL_ID'];
let saved;
let dir;
test.beforeEach(() => {
  saved = Object.fromEntries(WATCHED.map((k) => [k, process.env[k]]));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-hosts-hc-'));
  process.env.GHORC_TMP = path.join(dir, 'tmp');
  process.env.GHORC_HOME = path.join(dir, 'home');
  process.env.GHORC_USER_FILE = path.join(dir, 'user.json');
  process.env.GHORC_TOOL_TIMEOUT_MS = '30000';
  process.env.GHORC_ENV_BIN = 'env-fake';
  delete process.env.HC_TERMINAL_ID;
});
test.afterEach(() => {
  for (const k of WATCHED) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

function rig(scenario, ctxExtra = {}) {
  const sc = path.join(dir, 'scenario.json');
  const log = path.join(dir, 'calls.jsonl');
  fs.writeFileSync(sc, JSON.stringify(scenario));
  fs.rmSync(log, { force: true });
  process.env.GHORC_HC_BIN = JSON.stringify([process.execPath, FAKE]);
  process.env.GHORC_FAKE_SCENARIO = sc;
  process.env.GHORC_FAKE_LOG = log;
  const ctx = { env: process.env, session: 'session-lead-1', root: dir, cwd: dir, platform: process.platform, window: '', warpChannel: 'auto', ...ctxExtra };
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { ctx, calls, argvs: () => calls().map((x) => x.argv) };
}
const term = (name, extra = {}) => ({ address: `addr-${name}`, name, state: 'live', status: 'working', cwd: '/work/x', parent: OWN, agent: 'claude-code', ...extra });
const ls = (...t) => ({ terminals: t });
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
const code = (fn) => {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return assert.fail('did not throw');
};

test('adapter shape: hc submits by itself, so it has sendSubmits and no Enter', () => {
  assert.equal(hc.id, 'hc');
  assert.equal(hc.mode, c.HOST_MODE.hc);
  assert.equal(hc.sendSubmits, true);
  assert.ok(c.SEND_SUBMITS.includes('hc'));
  for (const v of ['markers', 'verify', 'version', 'spawn', 'sendText', 'sendEnter', 'read', 'list', 'close', 'hostStatus']) assert.equal(typeof hc[v], 'function', v);
});

test('markers: HC_TERMINAL_ID only', () => {
  assert.equal(hc.markers({ HC_TERMINAL_ID: 'abc' }), 'HC_TERMINAL_ID=abc');
  assert.equal(hc.markers({ HC_TERMINAL_ID: '  ' }), null);
  assert.equal(hc.markers({}), null);
});

test('hosts-hc: hc-weak - verify is never stronger than weak (Hc-7)', () => {
  process.env.HC_TERMINAL_ID = OWN;
  const r = rig({ rules: [{ match: ['get', OWN], stdout: { address: OWN, name: 'lead-x', state: 'live' } }] });
  const v = hc.verify(r.ctx);
  assert.equal(v.ok, true);
  assert.equal(v.strength, 'weak');
  assert.deepEqual(r.argvs(), [['get', OWN]]);
});

test('verify: an answer that is not an object with this address is no; it never throws', () => {
  process.env.HC_TERMINAL_ID = OWN;
  let r = rig({ rules: [{ match: ['get'], stdout: { address: 'someone-else' } }] });
  assert.equal(hc.verify(r.ctx).ok, false);
  r = rig({ rules: [{ match: ['get'], stdout: 'not json' }] });
  assert.equal(hc.verify(r.ctx).ok, false);
  r = rig({ rules: [{ match: ['get'], stderr: 'no such terminal', status: 1 }] });
  assert.match(hc.verify(r.ctx).reason, /exited with 1/);
  process.env.GHORC_HC_BIN = path.join(dir, 'no-such-hc-program');
  assert.match(hc.verify(r.ctx).reason, /not installed/);
  delete process.env.HC_TERMINAL_ID;
  assert.match(hc.verify(r.ctx).reason, /HC_TERMINAL_ID/);
});

test('spawn: hc run --bg through env with the Claude environment unset and the protocol env set (H1, B-08)', () => {
  process.env.CLAUDE_CODE_TEST_MARK = '1';
  try {
    const r = rig({});
    const out = hc.spawn(r.ctx, SPEC());
    assert.deepEqual(out, { ref: 'pkg-implementer', title: 'pkg-implementer', pane_pid: null });
    const a = r.argvs()[0];
    assert.deepEqual(a.slice(0, 7), ['run', '--bg', '--name', 'pkg-implementer', '--cwd', SPEC().cwd, 'env-fake']);
    const rest = a.slice(7);
    assert.ok(rest.includes('CLAUDE_CODE_TEST_MARK'), 'every CLAUDE_CODE_* name is unset');
    for (const n of [...c.LAUNCHER_UNSET, 'CLAUDE_CODE_TEST_MARK']) assert.equal(rest[rest.indexOf(n) - 1], '-u', n);
    assert.deepEqual(rest.slice(-13), [`GHORC_ROLE=worker`, `GHORC_WORKER_UUID=${U1}`, `GHORC_TMP=${SPEC().env.GHORC_TMP}`, ...SPEC().argv]);
    assert.ok(!a.includes('--outlive-parent'));
  } finally {
    delete process.env.CLAUDE_CODE_TEST_MARK;
  }
});

test('hosts-hc: outlive - a lead, or outliveParent, always runs with --outlive-parent (B-02)', () => {
  let r = rig({});
  hc.spawn(r.ctx, SPEC({ role: 'lead', name: 'lead-next', outliveParent: true }));
  assert.ok(r.argvs()[0].slice(0, 4).includes('--outlive-parent'));
  r = rig({});
  hc.spawn(r.ctx, SPEC({ role: 'lead', name: 'lead-next', outliveParent: false }));
  assert.ok(r.argvs()[0].includes('--outlive-parent'), 'role lead alone is enough');
  r = rig({});
  hc.spawn(r.ctx, SPEC({ outliveParent: true }));
  assert.ok(r.argvs()[0].includes('--outlive-parent'));
});

test('hosts-hc: cwd-check - the cwd goes to hc run and list reports it back for the SessionStart check (Hc-6)', () => {
  const spec = SPEC({ cwd: path.join(os.tmpdir(), 'wt-\u0416 a') });
  let r = rig({});
  hc.spawn(r.ctx, spec);
  assert.equal(r.argvs()[0][r.argvs()[0].indexOf('--cwd') + 1], spec.cwd);
  r = rig({ rules: [{ match: ['ls', '--json'], stdout: ls(term('pkg-implementer', { cwd: spec.cwd }), term('other', { cwd: '/elsewhere' })) }] });
  const rows = hc.list(r.ctx);
  assert.equal(rows.find((x) => x.name === 'pkg-implementer').cwd, spec.cwd);
});

test('spawn: a failed hc run is host-error, a missing program host-missing, a bad path or name refused first', () => {
  let r = rig({ rules: [{ match: ['run'], stderr: 'bad name', status: 2 }] });
  assert.equal(code(() => hc.spawn(r.ctx, SPEC())).code, 'host-error');
  process.env.GHORC_HC_BIN = path.join(dir, 'no-such-hc-program');
  assert.equal(code(() => hc.spawn(r.ctx, SPEC())).code, 'host-missing');
  r = rig({});
  assert.equal(code(() => hc.spawn(r.ctx, SPEC({ cwd: 'a\rb' }))).code, 'bad-path');
  assert.equal(code(() => hc.spawn(r.ctx, SPEC({ name: 'Bad Name' }))).code, 'bad-name');
  assert.equal(r.calls().length, 0);
});

test('spawn: on a POSIX platform the program is plain env; on Windows a missing env.exe is host-error', () => {
  delete process.env.GHORC_ENV_BIN;
  // the platform of the ctx decides, not the machine
  const r = rig({}, { platform: 'linux' });
  hc.spawn(r.ctx, SPEC());
  assert.equal(r.argvs()[0][6], 'env');
  const win = rig({}, { platform: 'win32', env: { PATH: path.join(dir, 'nowhere'), ProgramFiles: path.join(dir, 'nowhere') } });
  assert.equal(code(() => hc.spawn(win.ctx, SPEC())).code, 'host-error');
});

test('spawn: Windows finds env.exe on PATH', () => {
  delete process.env.GHORC_ENV_BIN;
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'env.exe'), '');
  const r = rig({}, { platform: 'win32' });
  r.ctx.env = { ...process.env, PATH: bin };
  hc.spawn(r.ctx, SPEC());
  assert.equal(r.argvs()[0][6], path.join(bin, 'env.exe'));
});

test('hosts-hc: hc-no-enter - sendEnter is unsupported, sendText is one hc send argv (Hc-4)', () => {
  const r = rig({});
  assert.equal(code(() => hc.sendEnter(r.ctx, 'pkg-implementer')).code, 'unsupported');
  hc.sendText(r.ctx, 'pkg-implementer', 'Read a.md \u001bgo');
  assert.deepEqual(r.argvs(), [['send', 'pkg-implementer', 'Read a.md go']]);
  assert.equal(code(() => hc.sendText(r.ctx, 'pkg-implementer', 'a\nb')).code, 'too-long');
  assert.equal(code(() => hc.sendText(r.ctx, 'pkg-implementer', 'x'.repeat(501))).code, 'too-long');
  assert.equal(code(() => hc.sendText(r.ctx, '--help', 'hi')).code, 'host-error');
});

test('read: hc read with the line count, controls stripped', () => {
  const r = rig({ rules: [{ match: ['read'], stdout: 'a\u001b[0m\nb' }] });
  assert.equal(hc.read(r.ctx, 'pkg-implementer', 30), 'a[0m\nb');
  assert.deepEqual(r.argvs(), [['read', 'pkg-implementer', '--lines', '30']]);
});

test('list: known JSON only; a status hc does not report is unknown, never idle (Hc-3)', () => {
  const r = rig({ rules: [{ match: ['ls', '--json'], stdout: ls(term('a'), term('b', { status: undefined }), term('c', { state: 'dead' }), term('d', { pid: 4321 })) }] });
  const rows = hc.list(r.ctx);
  assert.deepEqual(rows.map((x) => x.state), ['working', 'unknown', 'working', 'working']);
  assert.deepEqual(rows.map((x) => x.dead), [false, false, true, false]);
  assert.equal(rows[3].pid, 4321);
  assert.equal(rows[0].pid, null);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['cwd', 'dead', 'name', 'pid', 'ref', 'session', 'state']);
  assert.equal(rows[0].ref, 'a');
});

test('hosts-hc: ls-bad - an answer that is not the known JSON is host-error, not a guess (Hc-2)', () => {
  for (const bad of ['plain text list', '[]', '{"items":[]}', '{"terminals":"x"}']) {
    const r = rig({ rules: [{ match: ['ls', '--json'], stdout: bad }] });
    assert.equal(code(() => hc.list(r.ctx)).code, 'host-error', bad);
  }
  const r = rig({ rules: [{ match: ['ls', '--json'], stderr: 'unknown flag --json', status: 2 }] });
  assert.equal(code(() => hc.list(r.ctx)).code, 'host-error');
});

test('close: kill, rm, then the name must be gone from hc ls', () => {
  const r = rig({ rules: [{ match: ['ls', '--json'], stdout: ls(term('other')) }] });
  hc.close(r.ctx, 'pkg-implementer');
  assert.deepEqual(r.argvs(), [['kill', 'pkg-implementer'], ['rm', 'pkg-implementer'], ['ls', '--json']]);
});

test('hosts-hc: close-missing - a name still listed after kill and rm is a failed close, whatever the exit codes (Hc-1)', () => {
  const r = rig({ rules: [{ match: ['ls', '--json'], stdout: ls(term('pkg-implementer')) }] });
  const e = code(() => hc.close(r.ctx, 'pkg-implementer'));
  assert.equal(e.code, 'host-error');
  assert.match(e.message, /still listed/);
  // kill and rm that do not exist do not matter when the list is clean
  const r2 = rig({ rules: [{ match: ['kill'], stderr: 'unknown command', status: 2 }, { match: ['rm'], stderr: 'unknown command', status: 2 }, { match: ['ls', '--json'], stdout: ls() }] });
  hc.close(r2.ctx, 'pkg-implementer');
});

test('close refuses the lead\'s own terminal by id and by list row (B-18)', () => {
  process.env.HC_TERMINAL_ID = OWN;
  let r = rig({});
  assert.equal(code(() => hc.close(r.ctx, OWN)).code, 'own-pane');
  assert.equal(r.calls().length, 0);
  r = rig({ rules: [{ match: ['ls', '--json'], stdout: ls({ address: OWN, name: 'lead-x', state: 'live' }) }] });
  assert.equal(code(() => hc.close(r.ctx, 'lead-x')).code, 'own-pane');
  assert.ok(!r.argvs().some((a) => a[0] === 'kill'));
});

test('hostStatus: from hc get, unknown without a status (Hc-3)', () => {
  let r = rig({ rules: [{ match: ['get'], stdout: { name: 'n', status: 'blocked' } }] });
  assert.equal(hc.hostStatus(r.ctx, 'n'), 'blocked');
  r = rig({ rules: [{ match: ['get'], stdout: { name: 'n' } }] });
  assert.equal(hc.hostStatus(r.ctx, 'n'), 'unknown');
  r = rig({ rules: [{ match: ['get'], stderr: 'x', status: 1 }] });
  assert.equal(hc.hostStatus(r.ctx, 'n'), 'unknown');
});

test('version: parsed from --version, null on a failure', () => {
  let r = rig({ rules: [{ match: ['--version'], stdout: 'hc 1.4.2\n' }] });
  assert.equal(hc.version(r.ctx), '1.4.2');
  r = rig({ rules: [{ match: ['--version'], stderr: 'x', status: 1 }] });
  assert.equal(hc.version(r.ctx), null);
});

test('every call is an argv array without a shell (H1)', () => {
  const seen = [];
  const exec = (program, args, opts) => {
    seen.push({ program, args, opts });
    return JSON.stringify(ls());
  };
  hc.list({ env: {}, exec });
  assert.deepEqual(seen[0].args, ['ls', '--json']);
  assert.equal(seen[0].opts.shell, false);
  assert.equal(seen[0].opts.windowsHide, true);
  assert.ok(seen[0].opts.timeout > 0);
});

test('unsetEnv: appliesUnsetEnv is exported and spec.unsetEnv joins the env -u list, deduplicated', () => {
  assert.equal(hc.appliesUnsetEnv, true);
  const r = rig({});
  hc.spawn(r.ctx, SPEC({ unsetEnv: ['ANTHROPIC_API_KEY', 'CLAUDECODE'] }));
  const a = r.argvs()[0];
  assert.equal(a[a.indexOf('ANTHROPIC_API_KEY') - 1], '-u');
  assert.equal(a.filter((x) => x === 'CLAUDECODE').length, 1);
  assert.equal(code(() => hc.spawn(r.ctx, SPEC({ unsetEnv: ['A B'] }))).code, 'bad-args');
});
