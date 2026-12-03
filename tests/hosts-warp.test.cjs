'use strict';
// Warp adapter (file mode) of scripts/lib/hosts/warp.cjs, driven through tests/fakes/warp-open.cjs as the URI opener.
// Design rows: W-F8 old-version, W-F9 toml, W-F10 no-params, W-F12 first-window, A-10 preview and toml-deleted.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const c = require('../scripts/lib/hosts/contract.cjs');
const mod = require('../scripts/lib/hosts/warp.cjs');

const FAKE = path.join(__dirname, 'fakes', 'warp-open.cjs');
const warp = mod.adapters.warp;
const UUID = '00000000-0000-4000-8000-000000000001';
const made = [];

function sandbox(scenario = {}, extraEnv = {}, ctxOver = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-warp-'));
  made.push(dir);
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  const scen = path.join(dir, 'scenario.json');
  const log = path.join(dir, 'log.jsonl');
  fs.writeFileSync(scen, JSON.stringify(scenario));
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    TERM_PROGRAM: 'WarpTerminal',
    TERM_PROGRAM_VERSION: '',
    GHORC_WARP_OPEN_BIN: JSON.stringify([process.execPath, FAKE]),
    GHORC_FAKE_SCENARIO: scen,
    GHORC_FAKE_LOG: log,
    GHORC_TMP: path.join(dir, 'tmp'),
    GHORC_TOOL_TIMEOUT_MS: '30000',
    ...extraEnv,
  };
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { dir, home, env, calls, ctx: { env, root: dir, cwd: dir, platform: 'linux', warpChannel: 'auto', ...ctxOver } };
}
const spec = (sb, over = {}) => ({
  uuid: UUID, name: 'pkg-one', role: 'worker', cwd: sb.dir, tabCwd: path.join(sb.dir, 'workers'),
  title: 'pkg-one', argv: ['claude'], launcher: path.join(sb.dir, 'workers', 'l-00000000.cjs'), env: {}, ...over,
});
const tomlOf = (sb, channel = 'stable') => {
  const dir = mod.dirFor(sb.ctx, channel);
  return fs.readFileSync(path.join(dir, 'ghorc-00000000.toml'), 'utf8');
};

test.after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

test('shape: file mode, only spawn works, every other verb is unsupported', () => {
  assert.equal(warp.id, 'warp');
  assert.equal(warp.mode, 'file');
  assert.equal(warp.sendSubmits, false);
  for (const verb of ['sendText', 'sendEnter', 'read', 'list', 'close']) {
    assert.throws(() => warp[verb]({}, 'ref', 'x'), (e) => e.code === 'unsupported', verb);
  }
  assert.equal(warp.hostStatus, undefined);
  assert.equal(warp.markers({ TERM_PROGRAM: 'WarpTerminal' }), 'TERM_PROGRAM=WarpTerminal');
  assert.equal(warp.markers({ TERM_PROGRAM: 'tmux' }), null);
});

test('hosts-warp: toml: spawn writes the one-tab config and opens the deeplink; the opener gets one argv element', () => {
  const sb = sandbox();
  const r = warp.spawn(sb.ctx, spec(sb));
  assert.deepEqual(r, { ref: 'stable:ghorc-00000000', title: 'pkg-one', pane_pid: null });
  const toml = tomlOf(sb);
  assert.match(toml, /^name = "pkg-one"$/m);
  assert.match(toml, /^type = "terminal"$/m);
  assert.ok(toml.includes(`directory = ${JSON.stringify(path.join(sb.dir, 'workers'))}`));
  assert.match(toml, /^commands = \["node l-00000000\.cjs"\]$/m);
  assert.deepEqual(sb.calls().map((x) => x.argv), [['warp://tab_config/ghorc-00000000']]);
});

test('hosts-warp: no-params: the config declares no parameters and the command is the fixed launcher text', () => {
  const sb = sandbox();
  warp.spawn(sb.ctx, spec(sb));
  const toml = tomlOf(sb);
  assert.ok(!/param|\$\{|\{\{/i.test(toml), 'no params, no templating');
  assert.equal(toml.match(/commands\s*=/g).length, 1);
});

test('hosts-warp: toml: a quote, a backslash and non-ASCII in the cwd stay valid TOML strings; a control character is refused', () => {
  const sb = sandbox();
  const odd = `${sb.dir}${path.sep}q"uo\\te \u043f\u0440\u0438\u043c\u0435\u0440`;
  warp.spawn(sb.ctx, spec(sb, { tabCwd: odd, title: 'say "hi"' }));
  const toml = tomlOf(sb);
  assert.ok(toml.includes(`directory = ${JSON.stringify(odd)}`));
  assert.ok(toml.includes('name = "say \\"hi\\""'));
  for (const bad of ['a\nb', 'a\rb', 'a\u0000b', 'a\u007fb', 'a\u001bb']) {
    assert.throws(() => warp.spawn(sb.ctx, spec(sb, { tabCwd: bad })), (e) => e.code === 'bad-path', JSON.stringify(bad));
  }
  assert.throws(() => warp.spawn(sb.ctx, spec(sb, { launcher: path.join(sb.dir, 'x.cjs') })), (e) => e.code === 'bad-path');
});

test('hosts-warp: toml: the folder is created when Warp has not made it, and the file is private on POSIX', (t) => {
  const sb = sandbox();
  assert.ok(!fs.existsSync(path.join(sb.home, '.warp')));
  warp.spawn(sb.ctx, spec(sb));
  const file = path.join(mod.dirFor(sb.ctx, 'stable'), 'ghorc-00000000.toml');
  assert.ok(fs.existsSync(file));
  if (process.platform === 'win32') return t.skip('POSIX file modes');
  assert.equal(fs.statSync(file).mode & 0o077, 0);
});

test('hosts-warp: preview: the channel picks the scheme and the folder', () => {
  const pre = sandbox({}, {}, { warpChannel: 'preview' });
  const r = warp.spawn(pre.ctx, spec(pre));
  assert.equal(r.ref, 'preview:ghorc-00000000');
  assert.deepEqual(pre.calls().map((x) => x.argv), [['warppreview://tab_config/ghorc-00000000']]);
  assert.ok(fs.existsSync(path.join(pre.home, '.warp-preview', 'tab_configs', 'ghorc-00000000.toml')));
  assert.ok(!fs.existsSync(path.join(pre.home, '.warp')));
  // auto: preview only when only its folder exists on this machine
  const auto = sandbox();
  fs.mkdirSync(path.join(auto.home, '.warp-preview'), { recursive: true });
  assert.equal(warp.spawn(auto.ctx, spec(auto)).ref, 'preview:ghorc-00000000');
  const both = sandbox();
  fs.mkdirSync(path.join(both.home, '.warp-preview'), { recursive: true });
  fs.mkdirSync(path.join(both.home, '.warp'), { recursive: true });
  assert.equal(warp.spawn(both.ctx, spec(both)).ref, 'stable:ghorc-00000000');
  const stable = sandbox({}, {}, { warpChannel: 'stable' });
  fs.mkdirSync(path.join(stable.home, '.warp-preview'), { recursive: true });
  assert.equal(warp.spawn(stable.ctx, spec(stable)).ref, 'stable:ghorc-00000000');
});

test('hosts-warp: toml-deleted: removeConfig removes only this worker\'s file and never throws', () => {
  const sb = sandbox();
  const ref = warp.spawn(sb.ctx, spec(sb)).ref;
  const dir = mod.dirFor(sb.ctx, 'stable');
  fs.writeFileSync(path.join(dir, 'mine.toml'), 'keep');
  assert.equal(warp.removeConfig(sb.ctx, ref), true);
  assert.ok(!fs.existsSync(path.join(dir, 'ghorc-00000000.toml')));
  assert.ok(fs.existsSync(path.join(dir, 'mine.toml')), 'a file that is not ours stays');
  assert.equal(warp.removeConfig(sb.ctx, ref), true, 'twice is fine');
  for (const bad of ['', null, 'stable:../x', 'x:ghorc-00000000', 'stable:mine']) assert.equal(warp.removeConfig(sb.ctx, bad), false, String(bad));
});

test('hosts-warp: first-window: a lead outside Warp asks for a new window, a lead inside Warp adds a tab', () => {
  const inside = sandbox();
  warp.spawn(inside.ctx, spec(inside));
  assert.ok(!/new_window/.test(inside.calls()[0].argv[0]));
  const outside = sandbox({}, { TERM_PROGRAM: 'other' });
  warp.spawn(outside.ctx, spec(outside));
  assert.equal(outside.calls()[0].argv[0], 'warp://tab_config/ghorc-00000000?new_window=true');
});

test('opener: macOS gets -g (no focus theft), the default program per platform comes from WARP_OPENER', () => {
  const mac = sandbox({}, {}, { platform: 'darwin' });
  warp.spawn(mac.ctx, spec(mac));
  assert.deepEqual(mac.calls()[0].argv, ['-g', 'warp://tab_config/ghorc-00000000']);
  assert.deepEqual(c.WARP_OPENER, { win32: 'explorer.exe', darwin: 'open', other: 'xdg-open' });
});

test('opener: a failing opener is host-error and leaves no config behind; a missing one is host-missing', () => {
  const bad = sandbox({ default: { status: 3, stderr: 'no handler' } });
  assert.throws(() => warp.spawn(bad.ctx, spec(bad)), (e) => e.code === 'host-error' && /no handler/.test(e.message));
  assert.ok(!fs.existsSync(path.join(mod.dirFor(bad.ctx, 'stable'), 'ghorc-00000000.toml')));
  const gone = sandbox();
  const ctx = { ...gone.ctx, env: { ...gone.env, GHORC_WARP_OPEN_BIN: path.join(gone.dir, 'no-such-opener') } };
  assert.throws(() => warp.spawn(ctx, spec(gone)), (e) => e.code === 'host-missing');
  assert.ok(!fs.existsSync(path.join(mod.dirFor(ctx, 'stable'), 'ghorc-00000000.toml')));
});

test('opener: explorer.exe answers 1 for a handled URI, which is not an error', () => {
  const sb = sandbox({ default: { status: 1 } });
  const fakeExplorer = path.join(sb.dir, 'explorer.exe');
  // the check is on the program name, so a script named explorer.exe run through node stands in for it
  fs.writeFileSync(fakeExplorer, fs.readFileSync(FAKE));
  const env = { ...sb.env, GHORC_WARP_OPEN_BIN: JSON.stringify([process.execPath, fakeExplorer]) };
  // program is node here, so status 1 stays an error; the explorer rule only applies to the program itself
  assert.throws(() => warp.spawn({ ...sb.ctx, env }, spec(sb)), (e) => e.code === 'host-error');
  const exec = (prog, argv) => {
    const e = new Error('exit 1');
    e.status = 1;
    e.stdout = '';
    e.stderr = '';
    assert.match(prog, /explorer/);
    assert.deepEqual(argv, ['warp://tab_config/ghorc-00000000']);
    throw e;
  };
  const env2 = { ...sb.env, GHORC_WARP_OPEN_BIN: 'explorer.exe' };
  const r = warp.spawn({ ...sb.ctx, env: env2, exec, platform: 'win32' }, spec(sb));
  assert.equal(r.ref, 'stable:ghorc-00000000');
});

test('hosts-warp: old-version: a Warp older than the deeplink release is refused with an update hint; unknown passes', () => {
  assert.deepEqual(mod.parseVersion('v0.2025.09.03.08.11.stable_01'), [2025, 9, 3]);
  assert.equal(mod.parseVersion('dev'), null);
  const old = sandbox({}, { TERM_PROGRAM_VERSION: 'v0.2024.01.10.08.02.stable_00' });
  const v = warp.verify(old.ctx);
  assert.equal(v.ok, false);
  assert.match(v.reason, /update Warp/);
  const cur = sandbox({}, { TERM_PROGRAM_VERSION: 'v0.2027.02.10.08.02.stable_00' });
  assert.equal(warp.verify(cur.ctx).ok, true);
  const unknown = sandbox();
  assert.equal(warp.version(unknown.ctx), null);
  assert.equal(warp.verify(unknown.ctx).ok, true);
  assert.equal(warp.version(cur.ctx), 'v0.2027.02.10.08.02.stable_00');
});

test('verify: weak strength, and an unwritable tab_configs folder fails it', (t) => {
  const sb = sandbox();
  const v = warp.verify(sb.ctx);
  assert.deepEqual([v.ok, v.strength], [true, 'weak']);
  if (process.platform === 'win32' || (process.getuid && process.getuid() === 0)) return t.skip('needs POSIX permissions and a non-root user');
  fs.chmodSync(sb.home, 0o500);
  try {
    assert.equal(warp.verify(sb.ctx).ok, false);
  } finally {
    fs.chmodSync(sb.home, 0o700);
  }
});

test('serial: two spawns write two configs and open two links, one after the other', () => {
  const sb = sandbox();
  warp.spawn(sb.ctx, spec(sb));
  warp.spawn(sb.ctx, spec(sb, { launcher: path.join(sb.dir, 'workers', 'l-11111111.cjs'), name: 'pkg-two', title: 'pkg-two' }));
  assert.deepEqual(sb.calls().map((x) => x.argv[0]), ['warp://tab_config/ghorc-00000000', 'warp://tab_config/ghorc-11111111']);
  assert.equal(fs.readdirSync(mod.dirFor(sb.ctx, 'stable')).length, 2);
});
