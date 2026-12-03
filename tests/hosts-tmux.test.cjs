'use strict';
// scripts/lib/hosts/tmux.cjs against tests/fakes/tmux.cjs: argv arrays only, text on stdin, the ref guards (T-F3), copy mode
// (T-F8), semicolons (T-F18). No real tmux is started.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const c = require('../scripts/lib/hosts/contract.cjs');
const tmuxMod = require('../scripts/lib/hosts/tmux.cjs');

const adapter = tmuxMod.adapters.tmux;
const FAKE = path.join(__dirname, 'fakes', 'tmux.cjs');
const SOCK = '/run/t/sock';
const PROBE = '#{pane_id}|#{pane_dead}|#{pane_in_mode}|#{start_time}';
const START = '1733000000';
const REF = JSON.stringify({ h: 'tmux', s: SOCK, p: '%7', t: START });
const KEYS = ['GHORC_FAKE_SCENARIO', 'GHORC_FAKE_LOG', 'GHORC_TMP', 'GHORC_HOME', 'GHORC_USER_FILE', 'GHORC_TOOL_TIMEOUT_MS'];

let dir;
let saved;
test.beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-tmux-'));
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
  const base = { GHORC_TMUX_BIN: JSON.stringify([process.execPath, FAKE]), TMUX: `${SOCK},1234,0`, TMUX_PANE: '%1', LANG: 'en_US.UTF-8' };
  return { env: { ...base, ...env }, platform: 'linux', leadTty: 'pts/1', ...rest };
}

const SPEC = {
  uuid: '00000000-0000-4000-8000-000000000001',
  name: 'pkg-build',
  role: 'worker',
  cwd: '/work/my proj \u0416',
  tabCwd: '/work/my proj \u0416',
  title: 'pkg-build',
  argv: ['claude', '--session-id', '00000000-0000-4000-8000-000000000001', 'Read x.md and do the task in it.'],
  launcher: '/tmp/w/l-00000000.cjs',
  env: { GHORC_ROLE: 'worker', GHORC_WORKER_UUID: '00000000-0000-4000-8000-000000000001', GHORC_TMP: '/tmp/w' },
  outliveParent: false,
};

const SPAWN_RULES = [
  { match: ['new-window'], stdout: '%7\n' },
  { match: ['display-message'], has: ['#{pane_pid}|#{start_time}'], stdout: `4242|${START}\n` },
];

const probeRule = (id, dead, mode, start = START) => ({ match: ['display-message'], has: [PROBE], stdout: `${id}|${dead}|${mode}|${start}\n` });
const verbs = (calls) => calls.map((x) => x.argv.filter((a, i, all) => !(a === '-u' || a === '-S' || all[i - 1] === '-S'))[0]);

test('adapter shape: id, mode, caps, markers', () => {
  assert.equal(adapter.id, 'tmux');
  assert.equal(adapter.mode, 'full');
  assert.equal(adapter.sendSubmits, false);
  for (const f of ['markers', 'verify', 'version', 'spawn', 'sendText', 'sendEnter', 'read', 'list', 'close']) assert.equal(typeof adapter[f], 'function', f);
  assert.equal(adapter.markers({ TMUX: 'x,1,0', TMUX_PANE: '%1' }), 'TMUX, TMUX_PANE');
  assert.equal(adapter.markers({ TMUX: 'x,1,0' }), null);
  assert.equal(adapter.markers({}), null);
  assert.throws(() => adapter.hostStatus(ctx(), REF), (e) => e.code === 'unsupported');
});

test('spawn: one new-window in the lead session, argv after --, env by -e, never a shell', () => {
  const calls = scenario(SPAWN_RULES);
  const r = adapter.spawn(ctx(), SPEC);
  const all = calls();
  const nw = all[0].argv;
  assert.deepEqual(nw.slice(0, 3), ['-u', '-S', SOCK]);
  assert.deepEqual(nw.slice(3), [
    'new-window', '-d', '-P', '-F', '#{pane_id}', '-a', '-t', '%1', '-n', 'pkg-build', '-c', SPEC.cwd,
    '-e', 'GHORC_ROLE=worker', '-e', `GHORC_WORKER_UUID=${SPEC.uuid}`, '-e', 'GHORC_TMP=/tmp/w',
    '--', ...SPEC.argv,
  ]);
  assert.equal(r.title, 'pkg-build');
  assert.equal(r.pane_pid, 4242);
  assert.deepEqual(JSON.parse(r.ref), { h: 'tmux', s: SOCK, p: '%7', t: START });
  for (const x of all) assert.ok(!x.argv.some((a) => /^(sh|bash|cmd|powershell)(\.exe)?$/i.test(a)), 'no shell word in argv');
});

test('T-F9: a window of the lead session (-a -t <own pane>), never a new session', () => {
  const calls = scenario(SPAWN_RULES);
  adapter.spawn(ctx(), SPEC);
  const all = calls();
  assert.ok(all.every((x) => !x.argv.includes('new-session') && !x.argv.includes('split-window')));
  const nw = all[0].argv;
  assert.ok(nw.includes('-a') && nw[nw.indexOf('-t') + 1] === '%1');
});

test('T-F13: spawn passes -d so focus stays on the lead', () => {
  const calls = scenario(SPAWN_RULES);
  adapter.spawn(ctx(), SPEC);
  assert.ok(calls()[0].argv.includes('-d'));
  assert.ok(calls().every((x) => !x.argv.includes('select-window') && !x.argv.includes('select-pane')));
});

test('T-F12: remain-on-exit failed is set on the new pane', () => {
  const calls = scenario(SPAWN_RULES);
  adapter.spawn(ctx(), SPEC);
  const set = calls().find((x) => x.argv.includes('set-option'));
  assert.ok(set);
  assert.deepEqual(set.argv.slice(3), ['set-option', '-p', '-t', '%7', 'remain-on-exit', 'failed']);
});

test('T-F11: -u on every call, a UTF-8 locale added only when the lead has none, Cyrillic text intact on stdin', () => {
  const calls = scenario([...SPAWN_RULES, probeRule('%7', 0, 0)]);
  adapter.spawn(ctx({ env: { LANG: 'C' } }), SPEC);
  const nw = calls()[0].argv;
  assert.ok(nw.join(' ').includes('-e LANG=C.UTF-8'));
  adapter.sendText(ctx(), REF, 'say \u043f\u0440\u0438\u0432\u0435\u0442');
  const all = calls();
  for (const x of all) assert.equal(x.argv[0], '-u');
  assert.ok(!all[all.length - 1].argv.includes('LANG=C.UTF-8'));
  const load = all.find((x) => x.argv.includes('load-buffer'));
  assert.equal(load.stdin, 'say \u043f\u0440\u0438\u0432\u0435\u0442');
  scenario(SPAWN_RULES);
  adapter.spawn(ctx(), SPEC);
  const second = fs.readFileSync(process.env.GHORC_FAKE_LOG, 'utf8');
  assert.ok(!second.includes('LANG=C.UTF-8'), 'a UTF-8 LANG is left alone');
});

test('T-F18: a trailing semicolon never reaches argv: text goes by stdin, a metadata value with one is refused', () => {
  const calls = scenario([probeRule('%7', 0, 0)]);
  adapter.sendText(ctx(), REF, 'a;');
  const all = calls();
  const load = all.find((x) => x.argv.includes('load-buffer'));
  assert.equal(load.stdin, 'a;');
  for (const x of all) assert.ok(!x.argv.some((a) => a === 'a;'), 'the text is not an argv value');
  assert.ok(!all.some((x) => x.argv.includes('send-keys') && x.argv.includes('-l')));
  const n = all.length;
  for (const bad of [{ cwd: '/work/x;' }, { title: 'x;' }, { argv: ['claude', 'go;'] }, { env: { GHORC_TMP: '/tmp/w;' } }]) {
    assert.throws(() => adapter.spawn(ctx(), { ...SPEC, ...bad }), (e) => e.code === 'bad-path', JSON.stringify(bad));
  }
  assert.equal(calls().length, n, 'nothing was sent to tmux');
});

test('H3: NUL, CR and LF in a spawn value are refused before any call', () => {
  const calls = scenario(SPAWN_RULES);
  for (const bad of ['a\0b', 'a\rb', 'a\nb']) {
    assert.throws(() => adapter.spawn(ctx(), { ...SPEC, cwd: bad }), (e) => e.code === 'bad-path');
  }
  assert.throws(() => adapter.spawn(ctx(), { ...SPEC, env: { 'bad key': 'x' } }), (e) => e.code === 'bad-path');
  assert.equal(calls().length, 0);
});

test('T-F6 paste-flags: load-buffer on stdin into a per-pane buffer, paste-buffer -p -r -d, no send-keys -l', () => {
  const calls = scenario([probeRule('%7', 0, 0)]);
  adapter.sendText(ctx(), REF, 'one line of text');
  const all = calls();
  const load = all.find((x) => x.argv.includes('load-buffer'));
  assert.deepEqual(load.argv.slice(3), ['load-buffer', '-b', 'gh-%7', '-']);
  const paste = all.find((x) => x.argv.includes('paste-buffer'));
  assert.deepEqual(paste.argv.slice(3), ['paste-buffer', '-b', 'gh-%7', '-t', '%7', '-p', '-r', '-d']);
  assert.ok(!all.some((x) => x.argv.includes('-l')));
  assert.ok(all.indexOf(load) < all.indexOf(paste));
});

test('sendText cleans control characters and keeps one line (H2)', () => {
  const calls = scenario([probeRule('%7', 0, 0)]);
  adapter.sendText(ctx(), REF, 'a\u001b[31mb\nc\td');
  const load = calls().find((x) => x.argv.includes('load-buffer'));
  assert.equal(load.stdin, 'a[31mb c d');
});

test('a failed paste deletes the buffer and throws host-error', () => {
  const calls = scenario([probeRule('%7', 0, 0), { match: ['paste-buffer'], status: 1, stderr: 'no buffer gh-%7' }]);
  assert.throws(() => adapter.sendText(ctx(), REF, 'x'), (e) => e.code === 'host-error');
  assert.ok(calls().some((x) => x.argv.includes('delete-buffer')));
});

test('sendEnter: send-keys Enter as its own call after the same checks', () => {
  const calls = scenario([probeRule('%7', 0, 0)]);
  adapter.sendEnter(ctx(), REF);
  const all = calls();
  assert.deepEqual(all[all.length - 1].argv.slice(3), ['send-keys', '-t', '%7', 'Enter']);
});

test('T-F8 copy-mode: leave it with send-keys -X cancel before the text, send only once it is clear', () => {
  const calls = scenario([
    { match: ['display-message'], has: [PROBE], seq: [{ stdout: `%7|0|1|${START}\n` }, { stdout: `%7|0|0|${START}\n` }] },
  ]);
  adapter.sendText(ctx(), REF, 'hello');
  const v = verbs(calls());
  assert.deepEqual(v, ['display-message', 'send-keys', 'display-message', 'load-buffer', 'paste-buffer']);
  assert.deepEqual(calls()[1].argv.slice(3), ['send-keys', '-t', '%7', '-X', 'cancel']);
});

test('T-F8 copy-mode: a pane that stays in copy mode gets no text', () => {
  const calls = scenario([probeRule('%7', 0, 1)]);
  assert.throws(() => adapter.sendText(ctx(), REF, 'hello'), (e) => e.code === 'host-error' && /copy mode/.test(e.message));
  assert.ok(!verbs(calls()).includes('load-buffer'));
});

test('T-F3 id-reuse: a server with another start time gets no text, no Enter and no kill', () => {
  const calls = scenario([probeRule('%7', 0, 0, '1799999999')]);
  assert.throws(() => adapter.sendText(ctx(), REF, 'x'), (e) => e.code === 'host-error' && /restarted/.test(e.message));
  assert.throws(() => adapter.sendEnter(ctx(), REF), (e) => e.code === 'host-error');
  assert.throws(() => adapter.close(ctx(), REF), (e) => e.code === 'host-error');
  assert.deepEqual([...new Set(verbs(calls()))], ['display-message']);
});

test('T-F2: a pane that is gone refuses text; a dead pane (remain-on-exit) refuses text', () => {
  scenario([{ match: ['display-message'], has: [PROBE], status: 1, stderr: "can't find pane: %7" }]);
  assert.throws(() => adapter.sendText(ctx(), REF, 'x'), (e) => e.code === 'host-error' && /gone/.test(e.message));
  scenario([probeRule('%7', 1, 0)]);
  assert.throws(() => adapter.sendText(ctx(), REF, 'x'), (e) => e.code === 'host-error' && /exited/.test(e.message));
});

test('a ref that is not a tmux ref is a host-error, never a call', () => {
  const calls = scenario([]);
  for (const bad of ['', 'w1:p1', '{"h":"herdr","s":"x","p":"%1"}', JSON.stringify({ h: 'tmux', s: SOCK, p: '7' })]) {
    assert.throws(() => adapter.sendEnter(ctx(), bad), (e) => e.code === 'host-error');
  }
  assert.equal(calls().length, 0);
});

test('read: capture-pane -p -J with the line count, the screen tail, controls stripped', () => {
  const lines = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join('\n');
  const calls = scenario([{ match: ['capture-pane'], stdout: `${lines}\n\n\n` }]);
  const out = adapter.read(ctx(), REF, 5);
  assert.deepEqual(calls()[0].argv.slice(3), ['capture-pane', '-p', '-J', '-t', '%7', '-S', '-5']);
  assert.equal(out, 'line 56\nline 57\nline 58\nline 59\nline 60');
  scenario([{ match: ['capture-pane'], stdout: 'ok\u001b[2J\n' }]);
  assert.equal(adapter.read(ctx(), REF), 'ok[2J');
  const c2 = scenario([{ match: ['capture-pane'], stdout: 'x\n' }]);
  adapter.read(ctx(), REF);
  assert.equal(c2()[0].argv[c2()[0].argv.lastIndexOf('-S') + 1], `-${c.LIMITS.readLines}`);
});

test('list: rows with ref, name, pid, cwd, dead; unknown state; foreign lines skipped', () => {
  const calls = scenario([{
    match: ['list-panes'],
    stdout: ['%1|0|100|1733000000|main|lead|/work/a', `%7|0|4242|${START}|main|pkg-build|/work/my proj \u0416`, '%8|1|0||main|old|/work/b', 'garbage line', ''].join('\n'),
  }]);
  const rows = adapter.list(ctx());
  assert.deepEqual(calls()[0].argv.slice(3, 6), ['list-panes', '-a', '-F']);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[1], { ref: REF, name: 'pkg-build', state: 'unknown', pid: 4242, cwd: '/work/my proj \u0416', session: null, dead: false });
  assert.equal(rows[2].dead, true);
  assert.equal(JSON.parse(rows[2].ref).t, '');
});

test('close: kill-pane on the validated pane; the lead own pane is refused; an absent pane is a no-op', () => {
  let calls = scenario([probeRule('%7', 0, 0)]);
  adapter.close(ctx(), REF);
  assert.deepEqual(calls().pop().argv.slice(3), ['kill-pane', '-t', '%7']);
  calls = scenario([]);
  const own = JSON.stringify({ h: 'tmux', s: SOCK, p: '%1', t: START });
  assert.throws(() => adapter.close(ctx(), own), (e) => e.code === 'own-pane');
  assert.equal(calls().length, 0);
  calls = scenario([{ match: ['display-message'], has: [PROBE], status: 1, stderr: "can't find pane: %7" }]);
  adapter.close(ctx(), REF);
  assert.ok(!verbs(calls()).includes('kill-pane'));
});

test('close: a pane id of another socket is not the lead own pane', () => {
  const calls = scenario([probeRule('%1', 0, 0)]);
  const other = JSON.stringify({ h: 'tmux', s: '/run/t/other', p: '%1', t: START });
  adapter.close(ctx(), other);
  const kill = calls().pop();
  assert.deepEqual(kill.argv.slice(0, 3), ['-u', '-S', '/run/t/other']);
  assert.ok(kill.argv.includes('kill-pane'));
});

test('verify: pane id echoes and the tty is the lead tty: proof', () => {
  const calls = scenario([
    { match: ['-V'], stdout: 'tmux 3.5a\n' },
    { match: ['display-message'], stdout: '%1|/dev/pts/1\n' },
  ]);
  const v = adapter.verify(ctx());
  assert.equal(v.ok, true);
  assert.equal(v.strength, 'proof');
  const dm = calls().find((x) => x.argv.includes('display-message'));
  assert.deepEqual(dm.argv.slice(0, 3), ['-u', '-S', SOCK]);
  assert.deepEqual(dm.argv.slice(3), ['display-message', '-p', '-t', '%1', '#{pane_id}|#{pane_tty}']);
});

test('verify (stale-tmux): a TMUX inherited into another terminal passes display-message but fails the tty proof', () => {
  scenario([{ match: ['-V'], stdout: 'tmux 3.4\n' }, { match: ['display-message'], stdout: '%1|/dev/pts/4\n' }]);
  const v = adapter.verify(ctx({ leadTty: 'pts/1' }));
  assert.equal(v.ok, false);
  assert.match(v.reason, /stale/);
  assert.ok(v.reason.length <= c.LIMITS.reasonChars);
});

test('verify: weak when the lead tty cannot be read; refused for another pane id, a failing call, an old tmux, Windows, no markers', () => {
  scenario([{ match: ['-V'], stdout: 'tmux 3.4\n' }, { match: ['display-message'], stdout: '%1|/dev/pts/4\n' }]);
  assert.deepEqual({ ...adapter.verify(ctx({ leadTty: null })), reason: '' }, { ok: true, strength: 'weak', reason: '' });
  scenario([{ match: ['-V'], stdout: 'tmux 3.4\n' }, { match: ['display-message'], stdout: '%9|/dev/pts/1\n' }]);
  assert.equal(adapter.verify(ctx()).ok, false);
  scenario([{ match: ['-V'], stdout: 'tmux 3.4\n' }, { match: ['display-message'], status: 1, stderr: "can't find pane: %1" }]);
  const f = adapter.verify(ctx());
  assert.equal(f.ok, false);
  assert.match(f.reason, /can't find pane/);
  scenario([{ match: ['-V'], stdout: 'tmux 3.1c\n' }]);
  const old = adapter.verify(ctx());
  assert.equal(old.ok, false);
  assert.match(old.reason, /older than 3\.2/);
  scenario([{ match: ['-V'], stdout: 'tmux next-3.6\n' }, { match: ['display-message'], stdout: '%1|/dev/pts/1\n' }]);
  assert.equal(adapter.verify(ctx()).ok, true);
  const calls = scenario([]);
  assert.equal(adapter.verify(ctx({ platform: 'win32' })).ok, false);
  assert.equal(adapter.verify(ctx({ env: { TMUX: '', TMUX_PANE: '' } })).ok, false);
  assert.equal(adapter.verify(ctx({ env: { TMUX_PANE: 'abc' } })).ok, false);
  assert.equal(calls().length, 0, 'no call without the markers or on Windows');
});

test('verify: the lead tty is found by walking the ancestors with ps (stub exec, no real process)', () => {
  const seen = [];
  const exec = (prog, args) => {
    seen.push([prog, ...args]);
    if (prog === 'ps') {
      const pid = args[args.length - 1];
      return { 900: '800 ?\n', 800: '700 pts/9\n' }[pid] || '1 ?\n';
    }
    if (args.includes('-V')) return 'tmux 3.4\n';
    return '%1|/dev/pts/9\n';
  };
  const ok = adapter.verify({ env: { TMUX: `${SOCK},1,0`, TMUX_PANE: '%1' }, platform: 'linux', leadPid: 900, exec });
  assert.equal(ok.ok, true);
  assert.equal(ok.strength, 'proof');
  assert.deepEqual(seen.filter((x) => x[0] === 'ps').map((x) => x[x.length - 1]), ['900', '800']);
  const exec2 = (prog, args) => (prog === 'ps' ? '5 pts/2\n' : args.includes('-V') ? 'tmux 3.4\n' : '%1|/dev/pts/9\n');
  assert.equal(adapter.verify({ env: { TMUX: `${SOCK},1,0`, TMUX_PANE: '%1' }, platform: 'linux', leadPid: 900, exec: exec2 }).ok, false);
});

test('version: parses tmux -V, null when it fails', () => {
  scenario([{ match: ['-V'], stdout: 'tmux 3.5a\n' }]);
  assert.equal(adapter.version(ctx()), '3.5a');
  scenario([{ match: ['-V'], status: 1 }]);
  assert.equal(adapter.version(ctx()), null);
  scenario([{ match: ['-V'], stdout: 'nonsense\n' }]);
  assert.equal(adapter.version(ctx()), null);
});

test('T-F1: a server that is down is host-unresponsive after the one retry', () => {
  const calls = scenario([], { status: 1, stderr: `no server running on ${SOCK}` });
  assert.throws(() => adapter.list(ctx()), (e) => e.code === 'host-unresponsive');
  assert.equal(calls().length, 2, 'one call and one retry');
});

test('a hung tmux is host-unresponsive within the timeout', () => {
  scenario([{ match: ['list-panes'], delayMs: 3000, stdout: '' }]);
  process.env.GHORC_TOOL_TIMEOUT_MS = '300';
  assert.throws(() => adapter.list(ctx()), (e) => e.code === 'host-unresponsive');
});

test('a missing program is host-missing', () => {
  const e = { env: { GHORC_TMUX_BIN: JSON.stringify([path.join(dir, 'no-such-tmux')]), TMUX: `${SOCK},1,0`, TMUX_PANE: '%1' }, platform: 'linux' };
  assert.throws(() => adapter.list(e), (err) => err.code === 'host-missing');
});

test('spawn: tmux answering something other than a pane id, or an error, is a host-error', () => {
  scenario([{ match: ['new-window'], stdout: 'oops\n' }]);
  assert.throws(() => adapter.spawn(ctx(), SPEC), (e) => e.code === 'host-error');
  scenario([{ match: ['new-window'], status: 1, stderr: 'create window failed: no such directory' }]);
  assert.throws(() => adapter.spawn(ctx(), SPEC), (e) => e.code === 'host-error' && /create window failed/.test(e.message));
  assert.throws(() => adapter.spawn(ctx({ env: { TMUX_PANE: '' } }), SPEC), (e) => e.code === 'host-error');
});

test('spawn: a failing remain-on-exit or start-time lookup does not fail the spawn', () => {
  scenario([{ match: ['new-window'], stdout: '%9\n' }, { match: ['set-option'], status: 1, stderr: 'unknown option' }, { match: ['display-message'], status: 1, stderr: 'x' }]);
  const r = adapter.spawn(ctx(), SPEC);
  assert.equal(JSON.parse(r.ref).p, '%9');
  assert.equal(JSON.parse(r.ref).t, '');
  assert.equal(r.pane_pid, null);
});
