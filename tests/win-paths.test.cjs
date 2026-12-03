'use strict';
// Paths and quoting (design 15: win-paths rows): spaces, Cyrillic (as \u escapes), quote-like characters, long paths, a
// semicolon, the npm shim, and the launcher in a tmp with a space. In-process spawn with a stub host; the launcher as a subprocess.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-wp-'));
process.env.GHORC_TMP = TMP;
process.env.GHORC_HOME = path.join(TMP, 'home');
process.env.GHORC_USER_FILE = path.join(TMP, 'user.json');
process.on('exit', () => {
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {
    /* still open */
  }
});
const c = require('../scripts/lib/hosts/contract.cjs');
const W = require('../scripts/lib/workers.cjs');
const worker = require('../scripts/worker.cjs');
const claudeArgv = require('../scripts/lib/claude-argv.cjs');

const CYR = '\u041f\u0440\u043e\u0435\u043a\u0442'; // a Cyrillic word
let seq = 0;
function stub(host = 'herdr') {
  const calls = [];
  const ad = {
    id: host, mode: c.HOST_MODE[host], sendSubmits: false,
    spawn(ctx, spec) { calls.push(spec); return { ref: 'r1', title: spec.title, pane_pid: null }; },
    close() {}, list() { return []; }, read() { return ''; },
  };
  const hosts = { detect: () => ({ host, mode: c.HOST_MODE[host], verified: true, reason: '', caps: [], version: null }), get: () => ad, remote: () => null };
  return { calls, hosts };
}
function spawnWorker(root, cwd, brief, host = 'herdr') {
  seq++;
  const s = stub(host);
  const out = [];
  const err = [];
  const code = worker.run(
    ['spawn', '--name', `p${seq}-implementer`, '--model', 'sonnet', '--effort', 'low', '--cwd', cwd, '--brief', brief, '--root', root, '--session', 's1'],
    {
      env: { ...process.env, CLAUDE_CODE_SESSION_ID: 's1' }, cwd: root, out: (x) => out.push(x), err: (x) => err.push(x), hosts: s.hosts, cfg: {}, leadPid: 4242,
      claudeArgv: { ...claudeArgv, resolve: () => ({ argv: ['claude'], via: 'env' }) },
    },
  );
  return { code, out, err, spec: s.calls[0] };
}
function mkDir(name) {
  const d = path.join(TMP, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
}
const mkBrief = (dir, name = 'b.md') => {
  const f = path.join(dir, name);
  fs.writeFileSync(f, 'task');
  return f;
};

test('shim: a .cmd shim that cannot be read as [node, cli.js] is claude-not-found, never run as a .cmd', () => {
  const dir = mkDir('shim-bad');
  fs.writeFileSync(path.join(dir, 'claude.cmd'), '@echo nothing useful here\r\n');
  const which = (n) => (n === 'claude.cmd' ? path.join(dir, 'claude.cmd') : null);
  assert.throws(() => claudeArgv.resolve({ env: {}, platform: 'win32', which }), (e) => c.isHostError(e) && e.code === 'claude-not-found');
  assert.throws(() => claudeArgv.resolve({ env: {}, platform: 'win32', which: () => null }), (e) => c.isHostError(e) && e.code === 'claude-not-found');
});

test('native: claude.exe wins over a shim; the env override wins over both', () => {
  const exe = path.join(TMP, 'claude.exe');
  const which = (n) => (n === 'claude.exe' ? exe : n === 'claude.cmd' ? path.join(TMP, 'claude.cmd') : null);
  assert.deepEqual(claudeArgv.resolve({ env: {}, platform: 'win32', which }), { argv: [exe], via: 'native' });
  const env = { [c.BIN_ENV.claude]: JSON.stringify(['node', 'x y/cli.js']) };
  assert.deepEqual(claudeArgv.resolve({ env, platform: 'win32', which }), { argv: ['node', 'x y/cli.js'], via: 'env' });
  assert.deepEqual(claudeArgv.resolve({ env: { [c.BIN_ENV.claude]: 'C:/a b/claude.exe' }, platform: 'win32', which }).argv, ['C:/a b/claude.exe']);
});

test('brief-relative: a brief inside the cwd is named by its relative path with forward slashes', () => {
  const root = mkDir('rel');
  const sub = path.join(root, 'notes', 'deep');
  fs.mkdirSync(sub, { recursive: true });
  const r = spawnWorker(root, root, mkBrief(sub));
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.equal(r.spec.argv[r.spec.argv.length - 1], 'Read notes/deep/b.md and do the task in it.');
});

test('slash-arg: the prompt never holds a backslash', () => {
  const root = mkDir('slash');
  const r = spawnWorker(root, root, mkBrief(root));
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.ok(!r.spec.argv[r.spec.argv.length - 1].includes('\\'));
});

test('user-space: a cwd with a space is carried exactly and the prompt stays one clean word', () => {
  const root = mkDir('my project');
  const r = spawnWorker(root, root, mkBrief(root));
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.equal(r.spec.cwd, root);
  assert.equal(r.spec.argv.at(-1), 'Read b.md and do the task in it.');
});

test('user-cyrillic and cyrillic-cwd: Cyrillic in the cwd is carried exactly', () => {
  const root = mkDir(`${CYR} \u0442\u0435\u0441\u0442`);
  const r = spawnWorker(root, root, mkBrief(root));
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.equal(r.spec.cwd, root);
  assert.ok(r.spec.argv.every((x) => typeof x === 'string'));
});

test('quotes: & ( \' , ~ in a directory name reach the host untouched', () => {
  const root = mkDir("a&b (c) it's, ~d");
  const r = spawnWorker(root, root, mkBrief(root));
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.equal(r.spec.cwd, root);
  assert.equal(r.spec.argv.at(-1), 'Read b.md and do the task in it.');
});

test('bad-path: a brief whose pointer needs a space is refused (H7)', () => {
  const root = mkDir('badpath');
  const r = spawnWorker(root, root, mkBrief(root, 'my brief.md'));
  assert.equal(r.code, 2);
  assert.match(r.err[0], /^worker\.cjs: bad-path: /);
  assert.equal(r.spec, undefined);
});

test('semicolon: the central checks let a semicolon pass (the adapters decide for their host)', () => {
  const root = mkDir('semi;colon');
  const r = spawnWorker(root, root, mkBrief(root), 'herdr');
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.equal(r.spec.cwd, root);
});

test('launcher: a launcher entry in a tmp with a space and Cyrillic starts claude in a cwd with the same', () => {
  const tmp = path.join(TMP, `tmp ${CYR}`);
  const wdir = path.join(tmp, c.WORKERS_DIR);
  fs.mkdirSync(wdir, { recursive: true });
  const cwd = mkDir(`cwd ${CYR}`);
  const uuid = '00000000-0000-4000-8000-00000000a001';
  const seen = path.join(cwd, 'seen.json');
  const fake = path.join(cwd, 'fake claude.cjs');
  fs.writeFileSync(fake, "require('node:fs').writeFileSync(process.argv[2], JSON.stringify({ cwd: process.cwd(), tmp: process.env.GHORC_TMP }));\n");
  const prev = process.env.GHORC_TMP;
  process.env.GHORC_TMP = tmp;
  try {
    assert.ok(W.writeRegistration({
      uuid, name: 'l-implementer', role: 'worker', lead_session: 's1', lead_pid: 4242, root: cwd, cwd, report: path.join(cwd, 'r.md'), brief: path.join(cwd, 'b.md'),
      host: 'wt', claude_argv: [process.execPath, fake, seen], spawned_at: Date.now(), last_send_at: 0, start_s: 90, fileModeEnd: 'exit', profile: false, clone: null,
    }));
  } finally {
    process.env.GHORC_TMP = prev;
  }
  const entry = path.join(wdir, `l-${c.u8(uuid)}.cjs`);
  fs.writeFileSync(entry, c.LAUNCHER_SOURCE.replace('<PLUGIN_LAUNCH>', JSON.stringify(path.join(__dirname, '..', 'scripts', 'launch.cjs'))).replace('<U>', JSON.stringify(uuid)));
  const r = spawnSync(process.execPath, [entry], { env: { ...process.env, GHORC_TMP: path.join(TMP, 'elsewhere') }, encoding: 'utf8', timeout: 30000, windowsHide: true });
  assert.equal(r.status, 0, r.stderr);
  const s = JSON.parse(fs.readFileSync(seen, 'utf8'));
  assert.equal(fs.realpathSync(s.cwd), fs.realpathSync(cwd));
  assert.equal(fs.realpathSync(s.tmp), fs.realpathSync(tmp));
});

test('long-path: a cwd longer than 260 characters is carried exactly (skipped where the system refuses it)', (t) => {
  let d = path.join(TMP, 'long');
  try {
    while (d.length < 300) d = path.join(d, 'segment-of-a-long-path-0123456789');
    fs.mkdirSync(d, { recursive: true });
  } catch {
    t.skip('the system refuses a path this long');
    return;
  }
  const r = spawnWorker(TMP, d, mkBrief(d));
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.equal(r.spec.cwd, d);
});

test('UNC: a UNC brief and cwd give a clean relative pointer (win32 only)', (t) => {
  if (process.platform !== 'win32') return t.skip('win32 paths');
  const prompt = c.launchPrompt('\\\\server\\share\\dir\\b.md', '\\\\server\\share\\dir');
  assert.equal(prompt, 'Read b.md and do the task in it.');
});
