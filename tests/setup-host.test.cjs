'use strict';
// 0.21.0: the config keys host.* and worker.* (defaults, validation, non-fatal), the setup item `host` and its status line.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runScript } = require('./helpers.cjs');
const validate = require('../scripts/lib/validate.cjs');
const defaults = require('../scripts/lib/defaults.json');
const C = require('../scripts/lib/hosts/contract.cjs');

const mk = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const lastJson = (o) => JSON.parse(o.trim().split('\n').pop());
// no host marker of the machine may reach the detection
const CLEAN = { CLAUDE_PROJECT_DIR: '', HERDR_ENV: '', HERDR_PANE_ID: '', HERDR_SOCKET_PATH: '', TMUX: '', WEZTERM_PANE: '', WT_SESSION: '', WARP_SESSION: '', TERM_PROGRAM: '' };

function project(cfg) {
  const proj = mk('ghorc-sh-proj-');
  fs.mkdirSync(path.join(proj, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(proj, '.claude', 'ghorc.json'), JSON.stringify(cfg));
  return proj;
}
function run(home, proj, args, extra = {}) {
  return runScript('setup.cjs', '', { args: [...args, '--cwd', proj], env: { GHORC_HOME: home, GHORC_TMP: path.join(home, 'tmp'), GHORC_USER_FILE: path.join(home, 'user.json'), ...CLEAN, ...extra } });
}

test('defaults.json holds the host and worker keys of the contract', () => {
  for (const [key, spec] of Object.entries(C.CONFIG)) {
    const [sec, name] = key.split('.');
    assert.deepEqual(defaults[sec][name], spec.default, key);
  }
  assert.deepEqual(defaults.worker.permissionArgs, []);
  assert.equal(defaults.backend.prefer, 'hc');
});

test('right values validate; wrong host and worker values are reported but never fatal', () => {
  const good = project({ host: { prefer: 'tmux', disabled: ['wt'], warpChannel: 'preview' }, worker: { fileModeEnd: 'stay', startTimeoutS: 120, window: 'w1' } });
  const bad = project({ host: { prefer: 'screen', disabled: ['nope'], warpChannel: 'x' }, worker: { fileModeEnd: 'maybe', startTimeoutS: 5, window: 'a;b' } });
  const wrongType = project({ host: 'tmux', worker: { startTimeoutS: '90', permissionArgs: [] } });
  try {
    assert.deepEqual(validate.check(good).problems, []);
    const r = validate.check(bad);
    assert.equal(r.problems.length, 6, r.problems.join(' | '));
    assert.deepEqual(r.fatal, []);
    const w = validate.check(wrongType);
    assert.ok(w.problems.length >= 2);
    assert.deepEqual(w.fatal, []);
  } finally {
    for (const p of [good, bad, wrongType]) fs.rmSync(p, { recursive: true, force: true });
  }
});

test('a bad worker.permissionArgs stays fatal while a bad worker.window does not', () => {
  const p = project({ worker: { permissionArgs: [1], window: 'a;b' } });
  try {
    const r = validate.check(p);
    assert.equal(r.fatal.length, 1);
    assert.match(r.fatal[0], /permissionArgs/);
  } finally {
    fs.rmSync(p, { recursive: true, force: true });
  }
});

test('the setup lists the host item as a WARN row that never makes the setup unclean', () => {
  const home = mk('ghorc-sh-home-');
  const proj = project({ host: { prefer: 'none' } });
  try {
    const c = lastJson(run(home, proj, ['--check']).out);
    const it = c.items.find((i) => i.id === 'host');
    assert.ok(it, 'item host');
    assert.equal(it.warn, true);
    assert.equal(it.current, 'none (none, verified)');
    const other = lastJson(run(home, proj, ['--check']).out);
    assert.equal(other.clean, c.clean);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
});

test('--apply host is refused, and --apply all never names it', () => {
  const home = mk('ghorc-sh-home-');
  const proj = project({});
  try {
    const r = run(home, proj, ['--apply', 'host']);
    assert.notEqual(r.code, 0);
    assert.match(r.out + r.err, /host has no apply/);
    const all = run(home, proj, ['--apply', 'all']);
    assert.equal(all.code, 0, all.err);
    // the diff lines come before the first item row; none of them names the host item
    const rows = all.out.split(String.fromCharCode(10));
    const first = rows.findIndex((l) => /^(ok|WARN|MISSING) /.test(l));
    assert.doesNotMatch(rows.slice(0, first).join(' '), /host/);
    assert.ok(!('host' in JSON.parse(fs.readFileSync(path.join(proj, '.claude', 'ghorc.json'), 'utf8'))));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
});

test('--status prints exactly one host line in the form <id> (<mode>, verified|weak)', () => {
  const home = mk('ghorc-sh-home-');
  const proj = project({ host: { prefer: 'none' } });
  try {
    const out = run(home, proj, ['--check', '--status']).out;
    const lines = out.split('\n').filter((l) => l.startsWith('status: host:'));
    assert.equal(lines.length, 1, out);
    assert.match(lines[0], /^status: host: [a-z]+ \((full|file|none), (verified|weak)\)$/);
    assert.equal(lines[0], 'status: host: none (none, verified)');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
});

test('the status skill keeps the 12-line cap and names the host line', () => {
  const s = fs.readFileSync(path.join(__dirname, '..', 'skills', 'status', 'SKILL.md'), 'utf8');
  assert.match(s, /at most 12 lines/);
  assert.match(s, /status: host: <id> \(<mode>, verified\|weak\)/);
});
