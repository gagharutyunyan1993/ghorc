'use strict';
// scripts/lib/hosts/wezterm.cjs against tests/fakes/wezterm.cjs: `wezterm cli --no-auto-start` argv arrays, the launcher spawn
// (no --env flag), text on stdin, CR for Enter, the refocus after a spawn (T-F13), timeouts (T-F19). No real WezTerm is started.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const url = require('node:url');
const c = require('../scripts/lib/hosts/contract.cjs');
const adapter = require('../scripts/lib/hosts/wezterm.cjs').adapters.wezterm;

const FAKE = path.join(__dirname, 'fakes', 'wezterm.cjs');
const SOCK = '/run/t/wez-sock';
const KEYS = ['GHORC_FAKE_SCENARIO', 'GHORC_FAKE_LOG', 'GHORC_TMP', 'GHORC_HOME', 'GHORC_USER_FILE', 'GHORC_TOOL_TIMEOUT_MS'];
const NO = ['cli', '--no-auto-start'];

let dir;
let saved;
test.beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-wez-'));
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  process.env.GHORC_TMP = path.join(dir, 'tmp');
  process.env.GHORC_HOME = path.join(dir, 'home');
  process.env.GHORC_USER_FILE = path.join(dir, 'user.json');
  process.env.GHORC_TOOL_TIMEOUT_MS = '30000'; // a node fake starts slowly under load
});
test.afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

function scenario(rules, dflt) {
  const file = path.join(dir, 'scenario.json');
  const log = path.join(dir, 'calls.jsonl');
  fs.writeFileSync(file, JSON.stringify({ rules, default: dflt }));
  fs.rmSync(log, { force: true });
  fs.rmSync(`${file}.count.json`, { force: true });
  process.env.GHORC_FAKE_SCENARIO = file;
  process.env.GHORC_FAKE_LOG = log;
  return () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
}

function ctx(extra = {}) {
  const { env, ...rest } = extra;
  const base = { GHORC_WEZTERM_BIN: JSON.stringify([process.execPath, FAKE]), WEZTERM_PANE: '3', WEZTERM_UNIX_SOCKET: SOCK };
  return { env: { ...base, ...env }, platform: 'linux', leadTty: 'pts/1', ...rest };
}

const URI = process.platform === 'win32' ? 'file:///C:/work/my%20proj%20%D0%96' : 'file:///work/my%20proj%20%D0%96';
const row = (id, o = {}) => ({ window_id: 0, tab_id: id, pane_id: id, workspace: 'default', size: { rows: 30, cols: 100 }, title: 'shell', cwd: URI, tab_title: '', tty_name: `/dev/pts/${id}`, is_active: false, ...o });
const LIST = [row(3, { title: 'lead' }), row(9, { tab_title: 'pkg-build' })];
const listRule = (rows) => ({ match: ['list'], stdout: rows });
const REF = JSON.stringify({ h: 'wezterm', s: SOCK, p: '9', t: '/dev/pts/9' });
const words = (calls) => calls.map((x) => x.argv.slice(2)); // argv without `cli --no-auto-start`

const SPEC = {
  uuid: '00000000-0000-4000-8000-000000000001',
  name: 'pkg-build',
  role: 'worker',
  cwd: '/work/wt',
  tabCwd: '/tmp/w dir \u0416/workers',
  title: 'pkg-build',
  argv: ['claude', '--session-id', '00000000-0000-4000-8000-000000000001', 'go'],
  launcher: '/tmp/w dir \u0416/workers/l-00000000.cjs',
  env: { GHORC_ROLE: 'worker', GHORC_WORKER_UUID: '00000000-0000-4000-8000-000000000001', GHORC_TMP: '/tmp/w' },
  outliveParent: false,
};
const SPAWN_RULES = [{ match: ['spawn'], stdout: '9\r\n' }, listRule(LIST)];

test('adapter shape: id, mode, caps, markers', () => {
  assert.equal(adapter.id, 'wezterm');
  assert.equal(adapter.mode, 'full');
  assert.equal(adapter.sendSubmits, false);
  for (const f of ['markers', 'verify', 'version', 'spawn', 'sendText', 'sendEnter', 'read', 'list', 'close']) assert.equal(typeof adapter[f], 'function', f);
  assert.equal(adapter.markers({ WEZTERM_PANE: '3', WEZTERM_UNIX_SOCKET: 's' }), 'WEZTERM_PANE, WEZTERM_UNIX_SOCKET');
  assert.equal(adapter.markers({ WEZTERM_PANE: '3' }), 'WEZTERM_PANE');
  assert.equal(adapter.markers({ WEZTERM_PANE: 'x' }), null);
  assert.equal(adapter.markers({}), null);
  assert.throws(() => adapter.hostStatus(ctx(), REF), (e) => e.code === 'unsupported');
});

test('B-11 spawn-argv-windows: the node launcher with an absolute path in the tab cwd W, no .ps1, no cmd, no --env, paths with spaces and Cyrillic intact', () => {
  const calls = scenario(SPAWN_RULES);
  const r = adapter.spawn(ctx({ platform: 'win32' }), { ...SPEC, tabCwd: 'C:\\Users\\a b \u0416\\AppData\\Temp\\ghorc\\workers', launcher: 'C:\\Users\\a b \u0416\\AppData\\Temp\\ghorc\\workers\\l-00000000.cjs' });
  const sp = calls()[0].argv;
  assert.deepEqual(sp, [
    ...NO, 'spawn', '--pane-id', '3', '--cwd', 'C:\\Users\\a b \u0416\\AppData\\Temp\\ghorc\\workers', '--',
    process.execPath, 'C:\\Users\\a b \u0416\\AppData\\Temp\\ghorc\\workers\\l-00000000.cjs',
  ]);
  const text = JSON.stringify(calls());
  assert.ok(!/\.ps1|cmd\.exe|powershell|--env/i.test(text));
  assert.equal(r.title, 'pkg-build');
  assert.equal(r.pane_pid, null);
});

test('spawn: a launcher entry only (the claude argv and env are the launcher business), node override honoured', () => {
  const calls = scenario(SPAWN_RULES);
  adapter.spawn(ctx({ node: 'node' }), SPEC);
  const sp = calls()[0].argv;
  assert.deepEqual(sp.slice(-3), ['--', 'node', SPEC.launcher]);
  assert.ok(!JSON.stringify(sp).includes('--session-id'), 'the claude argv does not go to the host');
});

test('T-F13 refocus: after the spawn the lead pane is activated again', () => {
  const calls = scenario(SPAWN_RULES);
  adapter.spawn(ctx(), SPEC);
  const w = words(calls());
  assert.deepEqual(w.map((x) => x[0]), ['spawn', 'set-tab-title', 'activate-pane', 'list']);
  assert.deepEqual(w[1], ['set-tab-title', '--pane-id', '9', 'pkg-build']);
  assert.deepEqual(w[2], ['activate-pane', '--pane-id', '3']);
});

test('spawn: the ref holds socket, pane and tty; a failing title, refocus or list does not fail the spawn', () => {
  scenario(SPAWN_RULES);
  assert.deepEqual(JSON.parse(adapter.spawn(ctx(), SPEC).ref), { h: 'wezterm', s: SOCK, p: '9', t: '/dev/pts/9' });
  scenario([{ match: ['spawn'], stdout: '12\n' }, { match: ['set-tab-title'], status: 1, stderr: 'x' }, { match: ['activate-pane'], status: 1, stderr: 'x' }, { match: ['list'], status: 1, stderr: 'x' }]);
  assert.deepEqual(JSON.parse(adapter.spawn(ctx(), SPEC).ref), { h: 'wezterm', s: SOCK, p: '12', t: '' });
});

test('spawn: a stdout that is not a pane id (never defaulted to 0), an error, no lead pane: host-error; NUL/CR/LF: bad-path', () => {
  scenario([{ match: ['spawn'], stdout: 'oops\n' }]);
  assert.throws(() => adapter.spawn(ctx(), SPEC), (e) => e.code === 'host-error');
  scenario([{ match: ['spawn'], stdout: '' }]);
  assert.throws(() => adapter.spawn(ctx(), SPEC), (e) => e.code === 'host-error');
  scenario([{ match: ['spawn'], status: 1, stderr: 'failed to spawn: no such domain' }]);
  assert.throws(() => adapter.spawn(ctx(), SPEC), (e) => e.code === 'host-error' && /no such domain/.test(e.message));
  assert.throws(() => adapter.spawn(ctx({ env: { WEZTERM_PANE: '' } }), SPEC), (e) => e.code === 'host-error');
  const calls = scenario(SPAWN_RULES);
  for (const bad of ['a\0b', 'a\rb', 'a\nb']) assert.throws(() => adapter.spawn(ctx(), { ...SPEC, tabCwd: bad }), (e) => e.code === 'bad-path');
  assert.equal(calls().length, 0);
});

test('every call is cli --no-auto-start with an explicit --pane-id on pane verbs', () => {
  const calls = scenario([listRule(LIST)]);
  adapter.sendText(ctx(), REF, 'x');
  adapter.sendEnter(ctx(), REF);
  adapter.read(ctx(), REF, 5);
  adapter.close(ctx(), REF);
  const all = calls();
  for (const x of all) assert.deepEqual(x.argv.slice(0, 2), NO);
  for (const x of all.filter((y) => /^(send-text|get-text|kill-pane)$/.test(y.argv[2]))) assert.equal(x.argv[x.argv.indexOf('--pane-id') + 1], '9');
});

test('sendText: a paste with the text on stdin, never argv; Cyrillic intact; controls stripped', () => {
  const calls = scenario([listRule(LIST)]);
  adapter.sendText(ctx(), REF, 'say \u043f\u0440\u0438\u0432\u0435\u0442;\u001b[0m');
  const st = calls().find((x) => x.argv.includes('send-text'));
  assert.deepEqual(st.argv, [...NO, 'send-text', '--pane-id', '9']);
  assert.equal(st.stdin, 'say \u043f\u0440\u0438\u0432\u0435\u0442;[0m');
  assert.ok(!st.argv.includes('--no-paste'));
});

test('sendEnter: its own call, --no-paste with a CR', () => {
  const calls = scenario([listRule(LIST)]);
  adapter.sendEnter(ctx(), REF);
  const all = calls();
  assert.deepEqual(all[all.length - 1].argv, [...NO, 'send-text', '--pane-id', '9', '--no-paste', '\r']);
});

test('T-F2 gone: a pane missing from the list gets no text, no Enter, no read; close is a no-op', () => {
  const calls = scenario([listRule([row(3)])]);
  assert.throws(() => adapter.sendText(ctx(), REF, 'x'), (e) => e.code === 'host-error' && /gone/.test(e.message));
  assert.throws(() => adapter.sendEnter(ctx(), REF), (e) => e.code === 'host-error');
  assert.throws(() => adapter.read(ctx(), REF), (e) => e.code === 'host-error');
  adapter.close(ctx(), REF);
  assert.deepEqual([...new Set(words(calls()).map((x) => x[0]))], ['list']);
});

test('id reuse: the same pane id with another tty gets nothing and is not killed', () => {
  const calls = scenario([listRule([row(3), row(9, { tty_name: '/dev/pts/44' })])]);
  assert.throws(() => adapter.sendText(ctx(), REF, 'x'), (e) => e.code === 'host-error' && /reused/.test(e.message));
  assert.throws(() => adapter.close(ctx(), REF), (e) => e.code === 'host-error');
  assert.deepEqual([...new Set(words(calls()).map((x) => x[0]))], ['list']);
});

test('a ref that is not a wezterm ref is a host-error, never a call', () => {
  const calls = scenario([]);
  for (const bad of ['', '9', '{"h":"tmux","s":"x","p":"%1"}', JSON.stringify({ h: 'wezterm', s: 's', p: 'x' })]) {
    assert.throws(() => adapter.sendEnter(ctx(), bad), (e) => e.code === 'host-error');
  }
  assert.equal(calls().length, 0);
});

test('read: get-text with --start-line=-N, the screen tail, controls stripped', () => {
  const body = Array.from({ length: 50 }, (_, i) => `row ${i + 1}`).join('\n');
  const calls = scenario([listRule(LIST), { match: ['get-text'], stdout: `${body}\n\n` }]);
  const out = adapter.read(ctx(), REF, 3);
  assert.deepEqual(calls().pop().argv, [...NO, 'get-text', '--pane-id', '9', '--start-line=-3']);
  assert.equal(out, 'row 48\nrow 49\nrow 50');
  scenario([listRule(LIST), { match: ['get-text'], stdout: 'a\u001b]0;t\u0007b\n' }]);
  assert.equal(adapter.read(ctx(), REF), 'a]0;tb');
});

test('list: rows from list --format json, cwd from the file URI, unknown state, no pid', () => {
  const calls = scenario([listRule(LIST)]);
  const rows = adapter.list(ctx());
  assert.deepEqual(calls()[0].argv, [...NO, 'list', '--format', 'json']);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[1], { ref: REF, name: 'pkg-build', state: 'unknown', pid: null, cwd: url.fileURLToPath(URI), session: null, dead: false });
  assert.equal(rows[0].name, 'lead');
  scenario([listRule('not json')]);
  assert.throws(() => adapter.list(ctx()), (e) => e.code === 'host-error');
  scenario([listRule({ pane_id: 1 })]);
  assert.throws(() => adapter.list(ctx()), (e) => e.code === 'host-error');
});

test('close: kill-pane on the validated pane; the lead own pane is refused without a call', () => {
  let calls = scenario([listRule(LIST)]);
  adapter.close(ctx(), REF);
  assert.deepEqual(calls().pop().argv, [...NO, 'kill-pane', '--pane-id', '9']);
  calls = scenario([]);
  assert.throws(() => adapter.close(ctx(), JSON.stringify({ h: 'wezterm', s: SOCK, p: '3', t: '/dev/pts/3' })), (e) => e.code === 'own-pane');
  assert.equal(calls().length, 0);
});

test('verify: the lead pane is listed and its tty is the lead tty: proof', () => {
  const calls = scenario([{ match: ['--version'], stdout: 'wezterm 20260917-114457-b09b56c2\n' }, listRule(LIST)]);
  const v = adapter.verify(ctx({ leadTty: 'pts/3' }));
  assert.equal(v.ok, true);
  assert.equal(v.strength, 'proof');
  assert.ok(calls().some((x) => x.argv.join(' ') === `${NO.join(' ')} list --format json`));
});

test('verify: a wrong tty is refused; an unreadable lead tty is weak; Windows is weak (pane and cwd only)', () => {
  scenario([listRule(LIST)]);
  const bad = adapter.verify(ctx({ leadTty: 'pts/8' }));
  assert.equal(bad.ok, false);
  assert.ok(bad.reason.length <= c.LIMITS.reasonChars);
  assert.deepEqual({ ...adapter.verify(ctx({ leadTty: null })), reason: '' }, { ok: true, strength: 'weak', reason: '' });
  const here = url.fileURLToPath(URI);
  const win = adapter.verify(ctx({ platform: 'win32', cwd: here }));
  assert.equal(win.ok, true);
  assert.equal(win.strength, 'weak');
  const other = adapter.verify(ctx({ platform: 'win32', cwd: path.join(path.dirname(here), 'elsewhere') }));
  assert.equal(other.ok, false);
});

test('verify: refused when the pane is not listed, the CLI cannot connect, the version is old, or WEZTERM_PANE is unset', () => {
  scenario([listRule([row(5)])]);
  assert.match(adapter.verify(ctx()).reason, /pane 3 is not in wezterm list/);
  scenario([], { status: 1, stderr: 'failed to connect to Socket("x")' });
  const down = adapter.verify(ctx());
  assert.equal(down.ok, false);
  assert.match(down.reason, /connect/);
  scenario([{ match: ['--version'], stdout: 'wezterm 20221119-145034-49b9839f\n' }, listRule(LIST)]);
  assert.match(adapter.verify(ctx()).reason, /older than 20230320/);
  const calls = scenario([]);
  assert.equal(adapter.verify(ctx({ env: { WEZTERM_PANE: '' } })).ok, false);
  assert.equal(calls().length, 0);
});

test('version: the build id from --version, null on failure', () => {
  scenario([{ match: ['--version'], stdout: 'wezterm 20260917-114457-b09b56c2\n' }]);
  assert.equal(adapter.version(ctx()), '20260917-114457-b09b56c2');
  scenario([{ match: ['--version'], status: 1 }]);
  assert.equal(adapter.version(ctx()), null);
});

test('T-F1: no GUI (failed to connect) is host-unresponsive after one retry, never a start of a server', () => {
  const calls = scenario([], { status: 1, stderr: 'failed to connect to Socket("x")' });
  assert.throws(() => adapter.list(ctx()), (e) => e.code === 'host-unresponsive');
  assert.equal(calls().length, 2);
  assert.ok(calls().every((x) => x.argv.includes('--no-auto-start')));
});

test('T-F19 hang: a CLI that does not answer is host-unresponsive within the timeout', () => {
  scenario([{ match: ['list'], delayMs: 3000, stdout: '[]' }]);
  process.env.GHORC_TOOL_TIMEOUT_MS = '300';
  assert.throws(() => adapter.list(ctx()), (e) => e.code === 'host-unresponsive');
});

test('the lead socket reaches every call (WEZTERM_UNIX_SOCKET in the child env), through a stub exec', () => {
  const envs = [];
  const exec = (prog, args, opts) => {
    envs.push(opts.env.WEZTERM_UNIX_SOCKET);
    return JSON.stringify([row(3)]);
  };
  adapter.list({ env: { WEZTERM_PANE: '3', WEZTERM_UNIX_SOCKET: SOCK }, platform: 'linux', exec });
  assert.deepEqual(envs, [SOCK]);
});

test('a missing program is host-missing', () => {
  const e = { env: { GHORC_WEZTERM_BIN: JSON.stringify([path.join(dir, 'no-such-wezterm')]), WEZTERM_PANE: '3' }, platform: 'linux' };
  assert.throws(() => adapter.list(e), (err) => err.code === 'host-missing');
});
