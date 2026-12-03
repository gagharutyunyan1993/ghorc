'use strict';
// wt.exe adapter (file mode) of scripts/lib/hosts/wt.cjs, driven through tests/fakes/wt.cjs. Design rows: W-F14 window,
// W-F15 argv and `;`, W-F16 no-alias, B-38 window per root.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const c = require('../scripts/lib/hosts/contract.cjs');
const { adapters, windowName } = require('../scripts/lib/hosts/wt.cjs');

const FAKE = path.join(__dirname, 'fakes', 'wt.cjs');
const wt = adapters.wt;
const UUID = '00000000-0000-4000-8000-000000000001';
const made = [];

function sandbox(scenario = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-wt-'));
  made.push(dir);
  const scen = path.join(dir, 'scenario.json');
  const log = path.join(dir, 'log.jsonl');
  fs.writeFileSync(scen, JSON.stringify(scenario));
  const env = {
    ...process.env,
    GHORC_WT_BIN: JSON.stringify([process.execPath, FAKE]),
    GHORC_FAKE_SCENARIO: scen,
    GHORC_FAKE_LOG: log,
    GHORC_TMP: path.join(dir, 'tmp'),
    GHORC_TOOL_TIMEOUT_MS: '30000',
  };
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { dir, env, calls, ctx: { env, root: dir, cwd: dir, platform: 'win32', window: '' } };
}
const spec = (sb, over = {}) => ({
  uuid: UUID, name: 'pkg-one', role: 'worker', cwd: sb.dir, tabCwd: path.join(sb.dir, 'workers'),
  title: 'pkg-one', argv: ['claude'], launcher: path.join(sb.dir, 'workers', 'l-00000000.cjs'), env: {}, ...over,
});

test.after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

test('shape: file mode, only spawn works, every other verb is unsupported', () => {
  assert.equal(wt.id, 'wt');
  assert.equal(wt.mode, 'file');
  assert.equal(wt.sendSubmits, false);
  for (const verb of ['sendText', 'sendEnter', 'read', 'list', 'close']) {
    assert.throws(() => wt[verb]({}, 'ref', 'x'), (e) => e.code === 'unsupported', verb);
  }
  assert.equal(wt.hostStatus, undefined);
  assert.equal(wt.version({}), null);
  assert.equal(wt.markers({ WT_SESSION: 'x' }), 'WT_SESSION=set');
  assert.equal(wt.markers({}), null);
});

test('hosts-wt: argv: new-tab goes out as one argv array with the fixed launcher command', () => {
  const sb = sandbox({ default: { status: 0 } });
  const r = wt.spawn(sb.ctx, spec(sb));
  const [call] = sb.calls();
  assert.deepEqual(call.argv, [
    '-w', windowName(sb.ctx), 'new-tab', '--title', 'pkg-one', '--suppressApplicationTitle',
    '-d', path.join(sb.dir, 'workers'), 'node.exe', 'l-00000000.cjs',
  ]);
  assert.equal(r.title, 'pkg-one');
  assert.equal(r.pane_pid, null);
  assert.equal(typeof r.ref, 'string');
});

test('hosts-wt: argv: a semicolon is refused in the title, the cwd and the window; other characters pass', () => {
  const sb = sandbox();
  assert.throws(() => wt.spawn(sb.ctx, spec(sb, { title: 'a;b' })), (e) => e.code === 'bad-path');
  assert.throws(() => wt.spawn(sb.ctx, spec(sb, { tabCwd: path.join(sb.dir, 'a;b') })), (e) => e.code === 'bad-path');
  assert.throws(() => wt.spawn({ ...sb.ctx, window: 'x;y' }, spec(sb)), (e) => e.code === 'bad-path');
  assert.throws(() => wt.spawn(sb.ctx, spec(sb, { tabCwd: 'a\nb' })), (e) => e.code === 'bad-path');
  assert.equal(sb.calls().length, 0, 'nothing reached the host');
  const odd = path.join(sb.dir, 'a b', '\u043f\u0440\u0438\u043c\u0435\u0440 & (x) %y% ^z');
  wt.spawn(sb.ctx, spec(sb, { tabCwd: odd }));
  assert.equal(sb.calls()[0].argv[7], odd, 'spaces, non-ASCII and shell characters stay one element');
});

test('hosts-wt: argv: the launcher must be l-<u8>.cjs', () => {
  const sb = sandbox();
  assert.throws(() => wt.spawn(sb.ctx, spec(sb, { launcher: path.join(sb.dir, 'x y.cjs') })), (e) => e.code === 'bad-path');
});

test('hosts-wt: window: a configured name is used as is, the default carries the root hash', () => {
  const sb = sandbox();
  wt.spawn({ ...sb.ctx, window: 'my-win' }, spec(sb));
  assert.equal(sb.calls()[0].argv[1], 'my-win');
  const w = windowName(sb.ctx);
  assert.match(w, /^ghorc-[0-9a-f]{8}$/);
});

test('hosts-wt: window-per-root: two roots get two window names, one root always the same', () => {
  const a = sandbox();
  const b = sandbox();
  assert.notEqual(windowName(a.ctx), windowName(b.ctx));
  assert.equal(windowName(a.ctx), windowName({ ...a.ctx }));
});

test('hosts-wt: a failing wt.exe is host-error, a missing program is host-missing', () => {
  const sb = sandbox({ default: { status: 1, stderr: 'boom' } });
  assert.throws(() => wt.spawn(sb.ctx, spec(sb)), (e) => e.code === 'host-error' && /boom/.test(e.message));
  const gone = { ...sb.ctx, env: { ...sb.env, GHORC_WT_BIN: path.join(sb.dir, 'no-such-wt.exe') } };
  const v = wt.verify(gone);
  assert.equal(v.ok, false);
  assert.throws(() => wt.spawn(gone, spec(sb)), (e) => e.code === 'host-missing' || e.code === 'host-error');
});

test('hosts-wt: no-alias: verify finds wt.exe in the WindowsApps folder when PATH has none', () => {
  const sb = sandbox();
  const local = path.join(sb.dir, 'local');
  fs.mkdirSync(path.join(local, 'Microsoft', 'WindowsApps'), { recursive: true });
  const env = { ...sb.env, GHORC_WT_BIN: '', PATH: path.join(sb.dir, 'empty'), LOCALAPPDATA: local };
  assert.equal(wt.verify({ ...sb.ctx, env }).ok, false, 'no program anywhere');
  fs.writeFileSync(path.join(local, 'Microsoft', 'WindowsApps', 'wt.exe'), '');
  const v = wt.verify({ ...sb.ctx, env });
  assert.equal(v.ok, true);
  assert.equal(v.strength, 'weak');
  assert.equal(sb.calls().length, 0, 'verify never runs wt.exe (its --help opens a dialog)');
});

test('hosts-wt: verify with a program override only checks that it exists', () => {
  const sb = sandbox();
  const v = wt.verify(sb.ctx);
  assert.equal(v.ok, true);
  assert.equal(sb.calls().length, 0);
});
