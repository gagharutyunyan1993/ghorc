'use strict';
// scripts/launch.cjs as a real subprocess (the l-<u8>.cjs entry the host runs) with a fake claude written by the test, and
// scripts/lib/claude-argv.cjs (resolve per spawn, absolute program, node as the program of a shim).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-lau-'));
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
const claudeArgv = require('../scripts/lib/claude-argv.cjs');
const LAUNCH = path.join(__dirname, '..', 'scripts', 'launch.cjs');

// The fake claude: writes what it sees to argv[2] as JSON, then sleeps argv[3] ms and exits with argv[4].
const FAKE = path.join(TMP, 'fake-claude.cjs');
fs.writeFileSync(
  FAKE,
  [
    "'use strict';",
    "const fs = require('node:fs');",
    'const env = {};',
    "for (const k of Object.keys(process.env)) if (/^(CLAUDE|GHORC)/.test(k)) env[k] = process.env[k];",
    'fs.writeFileSync(process.argv[2], JSON.stringify({ env, cwd: process.cwd(), argv: process.argv.slice(5) }));',
    'setTimeout(() => process.exit(Number(process.argv[4])), Number(process.argv[3]));',
    '',
  ].join('\n'),
);

let seq = 100;
function mkWorker(over = {}, sleepMs = 50, exitCode = 0) {
  seq++;
  const uuid = `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
  const root = fs.mkdtempSync(path.join(TMP, 'root-'));
  const seen = path.join(root, 'seen.json');
  const reg = {
    uuid, name: `l${seq}-implementer`, role: 'worker', lead_session: 's1', lead_pid: 4242, root, cwd: root,
    report: path.join(root, '.claude', 'ghorc-out', `l${seq}-implementer.md`), brief: path.join(root, 'b.md'), host: 'herdr',
    claude_argv: [process.execPath, FAKE, seen, String(sleepMs), String(exitCode), 'prompt text'],
    spawned_at: Date.now(), last_send_at: 0, start_s: 90, fileModeEnd: 'exit', profile: false, clone: null, ...over,
  };
  assert.ok(W.writeRegistration(reg));
  return { reg, uuid, root, seen };
}
function entryFor(uuid, dir = path.join(TMP, c.WORKERS_DIR)) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `l-${c.u8(uuid)}.cjs`);
  fs.writeFileSync(file, c.LAUNCHER_SOURCE.replace('<PLUGIN_LAUNCH>', JSON.stringify(LAUNCH)).replace('<U>', JSON.stringify(uuid)));
  return file;
}
function launchIt(w, env = {}, opts = {}) {
  const e = { ...process.env, ...env };
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [entryFor(w.uuid, opts.dir)], { env: e, encoding: 'utf8', timeout: 40000, windowsHide: true });
  return { ...r, ms: Date.now() - t0 };
}
const readSeen = (w) => JSON.parse(fs.readFileSync(w.seen, 'utf8'));
const readFile = (w, kind) => JSON.parse(fs.readFileSync(path.join(TMP, c.WORKERS_DIR, c.fileName(kind, w.uuid)), 'utf8'));
const same = (a, b) => fs.realpathSync(a) === fs.realpathSync(b);

test('env: the worker gets GHORC_ROLE, GHORC_WORKER_UUID and GHORC_TMP', () => {
  const w = mkWorker();
  const r = launchIt(w);
  assert.equal(r.status, 0, r.stderr);
  const s = readSeen(w);
  assert.equal(s.env.GHORC_ROLE, 'worker');
  assert.equal(s.env.GHORC_WORKER_UUID, w.uuid);
  assert.ok(same(s.env.GHORC_TMP, TMP));
  assert.deepEqual(s.argv, ['prompt text']);
});

test('env-clean: nothing of the lead\'s Claude session reaches the worker (B-08)', () => {
  const w = mkWorker();
  const r = launchIt(w, { CLAUDECODE: '1', CLAUDE_PID: '99', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CODE_SESSION_ID: 'lead-s', CLAUDE_OTHER: 'keep' });
  assert.equal(r.status, 0, r.stderr);
  const s = readSeen(w);
  for (const k of ['CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID']) assert.equal(s.env[k], undefined, k);
  assert.equal(s.env.CLAUDE_OTHER, 'keep');
});

test('cwd: claude starts in the registered cwd', () => {
  const w = mkWorker();
  const r = launchIt(w);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(same(readSeen(w).cwd, w.root));
});

test('tmp: the entry file\'s place says which tmp, whatever the tab\'s env carries (B-39)', () => {
  const w = mkWorker();
  const other = fs.mkdtempSync(path.join(TMP, 'other-'));
  const r = launchIt(w, { GHORC_TMP: other });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(same(readSeen(w).env.GHORC_TMP, TMP));
  assert.ok(readFile(w, 'launch'));
});

test('launch and ended files: the pids, the start time and the exit code are recorded', () => {
  const w = mkWorker({}, 50, 3);
  const r = launchIt(w);
  assert.equal(r.status, 3, 'claude\'s own code when no hook said done');
  const l = readFile(w, 'launch');
  assert.equal(l.v, 1);
  assert.ok(Number.isInteger(l.launcher_pid) && Number.isInteger(l.claude_child_pid) && l.launcher_pid !== l.claude_child_pid);
  assert.ok(l.started_ms >= w.reg.spawned_at - 1000);
  const e = readFile(w, 'ended');
  assert.equal(e.exit_code, 3);
  assert.ok(e.ts >= l.started_ms);
});

test('exit-code: a worker whose state is done exits 0 whatever claude returned', () => {
  const w = mkWorker({}, 50, 9);
  W.setState(w.uuid, 'done', { event: 'Stop' }, Date.now());
  const r = launchIt(w);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFile(w, 'ended').exit_code, 9);
});

test('no-registration: exit 2 and a line on stderr, no claude', () => {
  const uuid = '00000000-0000-4000-8000-0000000fffff';
  const r = spawnSync(process.execPath, [entryFor(uuid)], { env: { ...process.env }, encoding: 'utf8', timeout: 20000, windowsHide: true });
  assert.equal(r.status, c.LAUNCH_EXIT.NO_REGISTRATION);
  assert.match(r.stderr, /^launch\.cjs: no registration for /);
});

test('end-policy: a file-mode host with fileModeEnd exit ends claude once done has settled (T1)', () => {
  const w = mkWorker({ host: 'wt' }, 30000, 0);
  W.setState(w.uuid, 'done', { event: 'Stop' }, Date.now() - 10000);
  const r = launchIt(w);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.ms < 25000, `claude was ended early (${r.ms} ms)`);
  assert.ok(readFile(w, 'ended'));
});

test('end-policy: stay, and a host that closes its own tab, leave claude running', () => {
  for (const over of [{ host: 'wt', fileModeEnd: 'stay' }, { host: 'herdr', fileModeEnd: 'exit' }]) {
    const w = mkWorker(over, 3500, 0);
    W.setState(w.uuid, 'done', { event: 'Stop' }, Date.now() - 10000);
    const r = launchIt(w);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.ms >= 3000, `claude was left to end by itself (${r.ms} ms) for ${JSON.stringify(over)}`);
  }
});

test('end-policy: a state that is not done is never ended', () => {
  const w = mkWorker({ host: 'wt' }, 3500, 4);
  W.setState(w.uuid, 'working', { event: 'PreToolUse' }, Date.now() - 10000);
  const r = launchIt(w);
  assert.equal(r.status, 4);
  assert.ok(r.ms >= 3000);
});

test('profile env: a profiled worker gets GHORC_PROFILE and GHORC_OUTBOX', () => {
  const w = mkWorker({ profile: true });
  const r = launchIt(w);
  assert.equal(r.status, 0, r.stderr);
  const s = readSeen(w);
  assert.equal(s.env.GHORC_PROFILE, '1');
  assert.ok(s.env.GHORC_OUTBOX && s.env.GHORC_OUTBOX.length > 0);
});

test('abs-claude: a program found on PATH is returned as an absolute path', () => {
  const dir = fs.mkdtempSync(path.join(TMP, 'bin-'));
  const name = process.platform === 'win32' ? 'claude.exe' : 'claude';
  fs.writeFileSync(path.join(dir, name), '');
  const r = claudeArgv.resolve({ env: { PATH: dir }, platform: process.platform });
  assert.equal(r.via, 'native');
  assert.ok(path.isAbsolute(r.argv[0]));
  assert.ok(same(r.argv[0], path.join(dir, name)));
});

test('resolve-per-spawn: a program moved between two spawns is found again (B-43)', () => {
  const a = fs.mkdtempSync(path.join(TMP, 'bin-'));
  const b = fs.mkdtempSync(path.join(TMP, 'bin-'));
  const name = process.platform === 'win32' ? 'claude.exe' : 'claude';
  fs.writeFileSync(path.join(a, name), '');
  const first = claudeArgv.resolve({ env: { PATH: a }, platform: process.platform });
  assert.ok(same(first.argv[0], path.join(a, name)));
  fs.rmSync(path.join(a, name));
  fs.writeFileSync(path.join(b, name), '');
  const second = claudeArgv.resolve({ env: { PATH: `${a}${path.delimiter}${b}` }, platform: process.platform });
  assert.ok(same(second.argv[0], path.join(b, name)));
  assert.throws(() => claudeArgv.resolve({ env: { PATH: a }, platform: process.platform }), (e) => c.isHostError(e) && e.code === 'claude-not-found');
});

test('node: an npm .cmd shim becomes [node, cli.js], never a .cmd file', () => {
  const dir = fs.mkdtempSync(path.join(TMP, 'npm-'));
  const cli = path.join(dir, 'node_modules', 'pkg', 'cli.js');
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, '');
  fs.writeFileSync(path.join(dir, 'claude.cmd'), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\pkg\\cli.js" %*\r\n');
  const which = (n) => (n === 'claude.cmd' ? path.join(dir, 'claude.cmd') : n === 'node.exe' ? process.execPath : null);
  const r = claudeArgv.resolve({ env: {}, platform: 'win32', which });
  assert.equal(r.via, 'shim');
  assert.equal(r.argv.length, 2);
  assert.ok(same(r.argv[1], cli));
  assert.ok(!r.argv.some((x) => /\.cmd$/i.test(x)));
});

test('argv: build and resumeArgv keep the order the registration promises', () => {
  const u = '00000000-0000-4000-8000-000000000001';
  const argv = claudeArgv.build({ base: ['claude'], uuid: u, name: 'a-b', model: 'sonnet', effort: 'low', permArgs: ['--x'], prompt: 'go' });
  assert.deepEqual(argv, ['claude', '--session-id', u, '-n', 'a-b', '--model', 'sonnet', '--effort', 'low', '--x', 'go']);
  assert.deepEqual(claudeArgv.resumeArgv(argv, u, 'again').slice(0, 3), ['claude', '--resume', u]);
  assert.equal(claudeArgv.resumeArgv(argv, u, 'again').at(-1), 'again');
  assert.throws(() => claudeArgv.build({ base: ['claude'], uuid: u }), (e) => c.isHostError(e) && e.code === 'bad-args');
});
