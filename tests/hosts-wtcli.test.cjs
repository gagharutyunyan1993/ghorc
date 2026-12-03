'use strict';
// wtcli adapter (Intelligent Terminal, full mode) of scripts/lib/hosts/wt.cjs, driven through tests/fakes/wtcli.cjs.
// Design rows: W-F25 wtcli-not-connected, B-18 own-pane, H1 argv, H2 text cleaning, T-F19 connect retry.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const c = require('../scripts/lib/hosts/contract.cjs');
const { adapters } = require('../scripts/lib/hosts/wt.cjs');

const FAKE = path.join(__dirname, 'fakes', 'wtcli.cjs');
const wtcli = adapters.wtcli;
const UUID = '00000000-0000-4000-8000-000000000001';
const made = [];

function sandbox(scenario = {}, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-wtcli-'));
  made.push(dir);
  const scen = path.join(dir, 'scenario.json');
  const log = path.join(dir, 'log.jsonl');
  fs.writeFileSync(scen, JSON.stringify(scenario));
  const env = {
    ...process.env,
    GHORC_WTCLI_BIN: JSON.stringify([process.execPath, FAKE]),
    GHORC_FAKE_SCENARIO: scen,
    GHORC_FAKE_LOG: log,
    GHORC_TMP: path.join(dir, 'tmp'),
    GHORC_TOOL_TIMEOUT_MS: '30000',
    WT_PANE_ID: '',
    WT_SESSION: '',
    ...extraEnv,
  };
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { dir, env, calls, ctx: { env, root: dir, cwd: dir, platform: 'win32' } };
}
const spec = (sb, over = {}) => ({
  uuid: UUID, name: 'pkg-one', role: 'worker', cwd: sb.dir, tabCwd: path.join(sb.dir, 'workers'),
  title: 'pkg-one', argv: ['claude'], launcher: path.join(sb.dir, 'workers', 'l-00000000.cjs'), env: {}, ...over,
});

test.after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

test('shape: full mode, the caps of HOST_CAPS, markers', () => {
  assert.equal(wtcli.id, 'wtcli');
  assert.equal(wtcli.mode, 'full');
  assert.equal(wtcli.sendSubmits, false);
  for (const cap of c.HOST_CAPS.wtcli) {
    const verb = { spawn: 'spawn', send: 'sendText', read: 'read', list: 'list', close: 'close', hostStatus: 'hostStatus' }[cap];
    assert.equal(typeof wtcli[verb], 'function', verb);
  }
  assert.equal(typeof wtcli.sendEnter, 'function');
  assert.equal(wtcli.markers({ WT_COM_CLSID: '{x}' }), 'WT_COM_CLSID=set');
  assert.equal(wtcli.markers({ WT_SESSION: 'x' }), null);
});

test('verify: a connected terminal is the proof', () => {
  const sb = sandbox({ rules: [{ match: ['--json', 'info'], stdout: { connected: true, version: '1.0' } }] });
  const v = wtcli.verify(sb.ctx);
  assert.deepEqual([v.ok, v.strength], [true, 'proof']);
  assert.deepEqual(sb.calls()[0].argv, ['--json', 'info']);
});

test('hosts-wt: wtcli-not-connected: info without a connection is not a proof', () => {
  const sb = sandbox({ rules: [{ match: ['--json', 'info'], stdout: { connected: false } }] });
  const v = wtcli.verify(sb.ctx);
  assert.equal(v.ok, false);
  assert.match(v.reason, /not connected/);
  const sb2 = sandbox({ rules: [{ match: ['--json', 'info'], status: 1, stderr: 'not connected to Intelligent Terminal' }] });
  const v2 = wtcli.verify(sb2.ctx);
  assert.equal(v2.ok, false, 'a connect error is a clean refusal, not a throw');
  assert.ok(v2.reason.length <= c.LIMITS.reasonChars + 40);
  assert.equal(sb2.calls().length, 2, 'one retry after a connect error');
});

test('verify: a missing program does not throw', () => {
  const sb = sandbox();
  const v = wtcli.verify({ ...sb.ctx, env: { ...sb.env, GHORC_WTCLI_BIN: path.join(sb.dir, 'nope') } });
  assert.equal(v.ok, false);
});

test('spawn: new-tab with the fixed launcher command, tab cwd and no focus; the pane id is the ref', () => {
  const sb = sandbox({ rules: [{ match: ['--json', 'new-tab'], stdout: { pane_id: 'p7', pid: 4321 } }] });
  const r = wtcli.spawn(sb.ctx, spec(sb));
  assert.deepEqual(sb.calls()[0].argv, [
    '--json', 'new-tab', '-c', 'node l-00000000.cjs', '-n', 'pkg-one', '-d', path.join(sb.dir, 'workers'), '--background',
  ]);
  assert.deepEqual(r, { ref: 'p7', title: 'pkg-one', pane_pid: 4321 });
});

test('spawn: a numeric id, a plain id line, an error and a missing id', () => {
  const num = sandbox({ default: { stdout: { id: 12 } } });
  assert.equal(wtcli.spawn(num.ctx, spec(num)).ref, '12');
  const plain = sandbox({ default: { stdout: '42\n' } });
  assert.equal(wtcli.spawn(plain.ctx, spec(plain)).ref, '42');
  const bad = sandbox({ default: { status: 1, stderr: 'no window' } });
  assert.throws(() => wtcli.spawn(bad.ctx, spec(bad)), (e) => e.code === 'host-error');
  const none = sandbox({ default: { stdout: {} } });
  assert.throws(() => wtcli.spawn(none.ctx, spec(none)), (e) => e.code === 'host-error');
  assert.throws(() => wtcli.spawn(none.ctx, spec(none, { tabCwd: 'a\rb' })), (e) => e.code === 'bad-path');
  assert.throws(() => wtcli.spawn(none.ctx, spec(none, { launcher: path.join(none.dir, 'evil && x.cjs') })), (e) => e.code === 'bad-path');
});

test('spawn: a semicolon is fine here (only wt.exe splits on it)', () => {
  const sb = sandbox({ default: { stdout: { id: 1 } } });
  wtcli.spawn(sb.ctx, spec(sb, { title: 'a;b' }));
  assert.equal(sb.calls()[0].argv[5], 'a;b');
});

test('sendText and sendEnter: text as one argv element, controls stripped; Enter as a raw CR', () => {
  const sb = sandbox();
  wtcli.sendText(sb.ctx, 'p7', 'hello\u001b[31m world\u0007\nsecond');
  wtcli.sendEnter(sb.ctx, 'p7');
  const [t, e] = sb.calls();
  assert.deepEqual(t.argv, ['send-keys', '-t', 'p7', 'hello[31m world second']);
  assert.deepEqual(e.argv, ['send-keys', '-t', 'p7', '--raw', '\r']);
  assert.throws(() => wtcli.sendText(sb.ctx, 'p7; calc', 'x'), (e2) => e2.code === 'bad-args');
  assert.throws(() => wtcli.sendText(sb.ctx, 'p7', 'x'.repeat(c.LIMITS.sendChars + 1)), (e3) => e3.code === 'too-long');
});

test('read: the screen tail, cleaned, at most the asked lines', () => {
  const sb = sandbox({ rules: [{ match: ['capture-pane'], stdout: 'one\r\ntwo\u001b[0m\r\nthree\r\nfour\r\n' }] });
  const text = wtcli.read(sb.ctx, 'p7', 2);
  assert.equal(text, 'three\nfour');
  assert.deepEqual(sb.calls()[0].argv, ['capture-pane', '-t', 'p7']);
  assert.equal(wtcli.read(sb.ctx, 'p7'), 'one\ntwo[0m\nthree\nfour');
});

test('list: rows from list-panes, tolerant of both array and { panes }', () => {
  const rows = [{ pane_id: 'p1', title: 'pkg-one', state: 'idle', pid: 10, cwd: '/w' }, { id: 'p2', title: 'x', exited: true }, { title: 'no id' }];
  for (const stdout of [rows, { panes: rows }]) {
    const sb = sandbox({ rules: [{ match: ['--json', 'list-panes'], stdout }] });
    const got = wtcli.list(sb.ctx);
    assert.equal(got.length, 2);
    assert.deepEqual(got[0], { ref: 'p1', name: 'pkg-one', state: 'idle', pid: 10, cwd: '/w', session: null, dead: false });
    assert.equal(got[1].dead, true);
    assert.equal(got[1].state, 'unknown');
  }
});

test('close: kill-pane of the ref; the lead\'s own pane is refused before any call', () => {
  const sb = sandbox();
  wtcli.close(sb.ctx, 'p7');
  assert.deepEqual(sb.calls()[0].argv, ['kill-pane', '-t', 'p7']);
  const own = sandbox({}, { WT_PANE_ID: 'p1' });
  assert.throws(() => wtcli.close(own.ctx, 'p1'), (e) => e.code === 'own-pane');
  assert.equal(own.calls().length, 0);
});

test('hostStatus: the pane-status state, unknown on any failure', () => {
  const sb = sandbox({ rules: [{ match: ['--json', 'pane-status'], stdout: { state: 'Working' } }] });
  assert.equal(wtcli.hostStatus(sb.ctx, 'p7'), 'working');
  const bad = sandbox({ default: { status: 1 } });
  assert.equal(wtcli.hostStatus(bad.ctx, 'p7'), 'unknown');
});

test('a host that never answers is host-unresponsive', () => {
  const sb = sandbox({ default: { delayMs: 1500, stdout: '' } }, { GHORC_TOOL_TIMEOUT_MS: '300' });
  assert.throws(() => wtcli.read(sb.ctx, 'p7'), (e) => e.code === 'host-unresponsive');
});
