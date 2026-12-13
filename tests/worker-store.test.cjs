'use strict';
// scripts/lib/workers.cjs: the worker store (registrations, status, locks, lookup, liveness, effective state).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const c = require('../scripts/lib/hosts/contract.cjs');

const U1 = '00000000-0000-4000-8000-000000000001';
const U2 = '00000000-0000-4000-8000-000000000002';
const U3 = '00000000-0000-4000-8000-000000000003';
const DEAD_PID = 2147483000; // no process has it

// A fresh GHORC_TMP and project root per case; workers.cjs reads the env on every call.
function env() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-wstore-'));
  const saved = process.env.GHORC_TMP;
  process.env.GHORC_TMP = path.join(base, 'tmp');
  const root = path.join(base, 'proj');
  fs.mkdirSync(root, { recursive: true });
  const w = require('../scripts/lib/workers.cjs');
  return {
    w,
    base,
    root,
    done() {
      if (saved === undefined) delete process.env.GHORC_TMP;
      else process.env.GHORC_TMP = saved;
      fs.rmSync(base, { recursive: true, force: true });
    },
  };
}

function reg(e, uuid, over = {}) {
  return {
    uuid, name: 'pkg-a', role: 'worker', lead_session: 'lead-1', lead_pid: 111, root: e.root, cwd: e.root,
    report: path.join(e.root, '.claude', 'ghorc-out', 'pkg-a.md'), brief: path.join(e.root, 'brief.md'), host: 'herdr',
    claude_argv: ['claude', 'hi'], spawned_at: 1000, last_send_at: 0, start_s: 90, fileModeEnd: 'exit', profile: false, clone: null, ...over,
  };
}

test('worker-store: dir is <tmp>/workers, ensureDir makes it and refuses a file in its place', () => {
  const e = env();
  assert.equal(e.w.dir(), path.join(process.env.GHORC_TMP, 'workers'));
  assert.equal(e.w.ensureDir(), e.w.dir());
  assert.ok(fs.statSync(e.w.dir()).isDirectory());
  fs.rmSync(e.w.dir(), { recursive: true });
  fs.writeFileSync(e.w.dir(), 'x');
  assert.equal(e.w.ensureDir(), null);
  assert.equal(e.w.writeRegistration(reg(e, U1)), false);
  e.done();
});

test('worker-store: paths use the contract file names', () => {
  const e = env();
  const p = e.w.paths(U1);
  assert.equal(path.basename(p.reg), `${U1}.reg.json`);
  assert.equal(path.basename(p.status), `${U1}.json`);
  assert.equal(path.basename(p.launcher), 'l-00000000.cjs');
  assert.equal(path.basename(p.stop), `${U1}.stop`);
  assert.equal(path.basename(e.w.pidMapPath(42)), 'pid-42.json');
  assert.match(path.basename(e.w.spawnLockPath(e.root)), /^spawn-[0-9a-f]{8}\.lock$/);
  assert.ok(c.isUuid(e.w.newUuid()));
  e.done();
});

test('worker-store: registration round trip, field order, v:1, defaults', () => {
  const e = env();
  assert.equal(e.w.writeRegistration(reg(e, U1)), true);
  const keys = Object.keys(JSON.parse(fs.readFileSync(e.w.paths(U1).reg, 'utf8')));
  assert.deepEqual(keys, c.REG_FIELDS);
  const r = e.w.readRegistration(U1);
  assert.equal(r.v, 1);
  assert.equal(r.name, 'pkg-a');
  assert.equal(r.last_send_at, 0);
  assert.equal(e.w.readRegistration(U2), null);
  assert.equal(e.w.readRegistration('../x'), null);
  e.done();
});

test('worker-store: writeRegistration refuses a reg without uuid, name or root', () => {
  const e = env();
  assert.equal(e.w.writeRegistration(reg(e, U1, { name: '' })), false);
  assert.equal(e.w.writeRegistration(reg(e, U1, { root: '' })), false);
  assert.equal(e.w.writeRegistration(reg(e, 'not-a-uuid')), false);
  assert.equal(e.w.writeRegistration(reg(e, U1, { name: 'Bad Name' })), false);
  assert.equal(e.w.writeRegistration(null), false);
  assert.deepEqual(fs.existsSync(e.w.dir()) ? fs.readdirSync(e.w.dir()) : [], []);
  e.done();
});

test('worker-store: updateRegistration merges and keeps the uuid', () => {
  const e = env();
  e.w.writeRegistration(reg(e, U1));
  const r = e.w.updateRegistration(U1, { last_send_at: 5000, uuid: U2 });
  assert.equal(r.last_send_at, 5000);
  assert.equal(r.uuid, U1);
  assert.equal(e.w.readRegistration(U1).last_send_at, 5000);
  assert.equal(e.w.updateRegistration(U3, { x: 1 }), null);
  e.done();
});

test('worker-store: readJson answers null for a missing file, bad version, non-object and broken JSON', () => {
  const e = env();
  e.w.ensureDir();
  const f = path.join(e.w.dir(), 'x.json');
  assert.equal(e.w.readJson(f), null);
  fs.writeFileSync(f, JSON.stringify({ v: 2, a: 1 }));
  assert.equal(e.w.readJson(f), null);
  fs.writeFileSync(f, '[1]');
  assert.equal(e.w.readJson(f), null);
  fs.writeFileSync(f, '{"v":1,');
  const t0 = Date.now();
  assert.equal(e.w.readJson(f), null);
  assert.ok(Date.now() - t0 >= c.TIMING.jsonRetries * c.TIMING.jsonRetryMs - 20, 'a parse error is retried');
  fs.writeFileSync(f, '{"v":1,"a":1}');
  assert.deepEqual(e.w.readJson(f), { v: 1, a: 1 });
  e.done();
});

test('worker-store: writeJson refuses a link in the place of the file and a file outside W', () => {
  const e = env();
  e.w.ensureDir();
  const target = path.join(e.base, 'victim.txt');
  fs.writeFileSync(target, 'keep');
  const f = e.w.paths(U1).status;
  let linked = true;
  try {
    fs.symlinkSync(target, f);
  } catch {
    linked = false; // no symlink right on this machine
  }
  if (linked) {
    assert.equal(e.w.writeJson(f, { uuid: U1 }), false);
    assert.equal(fs.readFileSync(target, 'utf8'), 'keep');
  }
  assert.equal(e.w.writeJson(path.join(e.base, 'out.json'), { a: 1 }), false);
  e.done();
});

test('worker-store: lead record merges, pids merge one level down', () => {
  const e = env();
  assert.equal(e.w.writeLead(U1, { host: 'tmux', ref: '%3', title: 't', pane_pid: null }), true);
  assert.equal(e.w.writeLead(U1, { pids: { claude: { pid: 5, image: 'node', start: '1' } } }), true);
  assert.equal(e.w.writeLead(U1, { pids: { launcher: { pid: 6, image: 'node', start: '2' } } }), true);
  const l = e.w.readLead(U1);
  assert.equal(l.ref, '%3');
  assert.equal(l.pids.claude.pid, 5);
  assert.equal(l.pids.launcher.pid, 6);
  assert.equal(l.uuid, U1);
  assert.ok(l.ts > 0);
  assert.deepEqual(Object.keys(l).slice(0, 4), ['v', 'uuid', 'host', 'ref']);
  e.done();
});

test('worker-store: setState writes the status, merges fields, takes name and uuid from the registration', () => {
  const e = env();
  assert.equal(e.w.setState(U1, 'working'), null, 'no registration, no status');
  e.w.writeRegistration(reg(e, U1));
  const s = e.w.setState(U1, 'starting', { claude_pid: 77, session_id: 's1', event: 'SessionStart' }, 5000);
  assert.equal(s.state, 'starting');
  assert.equal(s.ts, 5000);
  assert.equal(s.event, 'SessionStart');
  assert.equal(s.name, 'pkg-a');
  assert.equal(s.uuid, U1);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(e.w.paths(U1).status, 'utf8'))), c.STATUS_FIELDS);
  const s2 = e.w.setState(U1, 'working', { prompt_count: 1 }, 6000);
  assert.equal(s2.claude_pid, 77, 'earlier fields stay');
  assert.equal(s2.event, 'lead', 'the default event');
  assert.equal(e.w.readStatus(U1).prompt_count, 1);
  assert.equal(e.w.setState(U1, 'nonsense'), null);
  assert.equal(e.w.setState(U1, 'dead'), null, 'derived states are never written');
  e.done();
});

test('worker-store: setState caps warnings and last_message and strips controls; detail and waiting_for do not linger', () => {
  const e = env();
  e.w.writeRegistration(reg(e, U1));
  const warnings = Array.from({ length: 30 }, (_, i) => `w${i}`);
  const s = e.w.setState(U1, 'blocked', { warnings, last_message: `a\u001b[31m${'x'.repeat(900)}`, waiting_for: 'permission', detail: 'note' });
  assert.equal(s.warnings.length, c.LIMITS.warnings);
  assert.equal(s.warnings[s.warnings.length - 1], 'w29', 'the newest entries are kept');
  assert.ok(s.last_message.length <= c.LIMITS.lastMessage);
  assert.ok(!s.last_message.includes('\u001b'));
  assert.equal(s.waiting_for, 'permission');
  const w = e.w.setState(U1, 'working');
  assert.equal(w.waiting_for, '');
  assert.equal(w.detail, '');
  e.done();
});

test('worker-store: stop file, launch, ended and pid map', () => {
  const e = env();
  assert.equal(e.w.readStop(U1), null);
  assert.equal(e.w.writeStop(U1, 'time is up\nnow', 9000), true);
  assert.deepEqual(e.w.readStop(U1), { v: 1, reason: 'time is up now', ts: 9000 });
  fs.writeFileSync(e.w.paths(U1).launch, JSON.stringify({ v: 1, launcher_pid: 1, claude_child_pid: 2, started_ms: 3 }));
  fs.writeFileSync(e.w.paths(U1).ended, JSON.stringify({ v: 1, exit_code: 0, ts: 4 }));
  assert.equal(e.w.readLaunch(U1).claude_child_pid, 2);
  assert.equal(e.w.readEnded(U1).exit_code, 0);
  assert.equal(e.w.writePidMap(4321, { uuid: U1, session_id: 's9' }), true);
  assert.deepEqual(e.w.readPidMap(4321), { v: 1, uuid: U1, session_id: 's9' });
  assert.equal(e.w.writePidMap(0, { uuid: U1 }), false);
  assert.equal(e.w.writePidMap(5, { uuid: 'x' }), false);
  e.done();
});

test('worker-store: listRegistrations filters by root, name, lead session OR lead pid, newest first', () => {
  const e = env();
  const other = path.join(e.base, 'other');
  fs.mkdirSync(other);
  e.w.writeRegistration(reg(e, U1, { name: 'pkg-a', spawned_at: 100 }));
  e.w.writeRegistration(reg(e, U2, { name: 'pkg-b', spawned_at: 300, lead_session: 'lead-2', lead_pid: 111 }));
  e.w.writeRegistration(reg(e, U3, { name: 'pkg-a', spawned_at: 200, root: other, lead_session: 'lead-3', lead_pid: 333 }));
  const ids = (f) => e.w.listRegistrations(f).map((r) => r.uuid);
  assert.deepEqual(ids(), [U2, U3, U1]);
  assert.deepEqual(ids({ root: e.root }), [U2, U1]);
  assert.deepEqual(ids({ root: e.root, name: 'pkg-a' }), [U1]);
  assert.deepEqual(ids({ leadSession: 'lead-2' }), [U2]);
  assert.deepEqual(ids({ leadSession: 'lead-2', leadPid: 333 }), [U2, U3], 'session OR pid');
  assert.deepEqual(ids({ leadSession: 'new-session-after-clear', leadPid: 111 }), [U2, U1], 'a /clear keeps the pid');
  assert.equal(e.w.findByName(e.root, 'pkg-a').uuid, U1);
  assert.equal(e.w.findByName(e.root, 'nope'), null);
  e.done();
});

test('worker-store: listRegistrations compares roots by their canonical spelling', () => {
  const e = env();
  e.w.writeRegistration(reg(e, U1));
  assert.equal(e.w.listRegistrations({ root: path.join(e.root, '.', 'sub', '..') }).length, 1);
  assert.equal(e.w.listRegistrations({ root: path.join(e.base, 'nothing') }).length, 0);
  e.done();
});

test('worker-store: lookup follows the chain session id, pid map, env, and answers null otherwise', () => {
  const e = env();
  assert.equal(e.w.lookup({ sessionId: U1, env: {} }), null, 'no W at all');
  e.w.writeRegistration(reg(e, U1));
  e.w.writeRegistration(reg(e, U2, { name: 'pkg-b' }));
  assert.equal(e.w.lookup({ sessionId: U1, env: {} }).uuid, U1, 'the first session id is the uuid');
  e.w.setState(U2, 'working', { session_id: 'after-clear' });
  assert.equal(e.w.lookup({ sessionId: 'after-clear', env: {} }).uuid, U2, 'status.session_id');
  e.w.writePidMap(process.pid, { uuid: U1, session_id: 'x' }); // F3: the map is taken only for the session that wrote it
  assert.equal(e.w.lookup({ sessionId: 'x', claudePid: process.pid, env: {} }).uuid, U1, 'pid map');
  assert.equal(e.w.lookup({ sessionId: 'unknown', claudePid: process.pid, env: {} }), null, 'another session under the same pid');
  e.w.writePidMap(process.pid, { uuid: U1, session_id: 'x', cleared_at: Date.now() });
  assert.equal(e.w.lookup({ sessionId: 'unknown', claudePid: process.pid, env: {} }).uuid, U1, 'right after /clear');
  assert.equal(e.w.removePidMap(process.pid, U2), false, 'a map of another registration stays');
  assert.equal(e.w.removePidMap(process.pid, U1), true);
  assert.equal(e.w.lookup({ sessionId: 'unknown', claudePid: process.pid, env: {} }), null, 'removed');
  assert.equal(e.w.lookup({ sessionId: 'unknown', claudePid: 901, env: { GHORC_WORKER_UUID: U2 } }).uuid, U2, 'env');
  assert.equal(e.w.lookup({ sessionId: 'unknown', claudePid: 901, env: {} }), null);
  assert.equal(e.w.lookup({ sessionId: 'unknown', env: { GHORC_WORKER_UUID: U3 } }), null, 'env uuid without a registration');
  assert.equal(e.w.lookup({ env: { GHORC_WORKER_UUID: 'junk' } }), null);
  assert.equal(e.w.lookup(), null);
  e.done();
});

test('worker-store: lookup does not create W when it is absent', () => {
  const e = env();
  assert.ok(!fs.existsSync(e.w.dir()));
  assert.equal(e.w.lookup({ sessionId: 'a', claudePid: 5, env: {} }), null);
  assert.ok(!fs.existsSync(e.w.dir()));
  e.done();
});

test('worker-store: isTerminal and ignoreEvent (B-28)', () => {
  const e = env();
  for (const s of ['exited', 'cancelled', 'closed', 'dead', 'never_started', 'gone']) assert.equal(e.w.isTerminal(s), true, s);
  for (const s of ['working', 'idle', 'done', 'host-gone', 'blocked', 'failed']) assert.equal(e.w.isTerminal(s), false, s);
  const now = 10 * 3600 * 1000;
  assert.equal(e.w.ignoreEvent({ state: 'closed', ts: now - c.TIMING.terminalIgnoreMs - 1 }, now), true);
  assert.equal(e.w.ignoreEvent({ state: 'closed', ts: now - 1000 }, now), false);
  assert.equal(e.w.ignoreEvent({ state: 'working', ts: 0 }, now), false);
  assert.equal(e.w.ignoreEvent(null, now), false);
  e.done();
});

test('worker-store: freshResult needs the result form on the last line, written at or after the later of spawn and send', () => {
  const e = env();
  const r = reg(e, U1);
  fs.mkdirSync(path.dirname(r.report), { recursive: true });
  const at = (ms) => fs.utimesSync(r.report, ms / 1000, ms / 1000);
  assert.equal(e.w.freshResult(r), null, 'no report');
  fs.writeFileSync(r.report, 'notes\n\n**DONE pkg-a all good**\n\n');
  at(5000);
  r.spawned_at = 1000;
  const hit = e.w.freshResult(r);
  assert.match(hit.line, /^DONE pkg-a/);
  assert.ok(hit.mtimeMs >= 4999);
  r.last_send_at = 6000;
  assert.equal(e.w.freshResult(r), null, 'written before the last send');
  r.last_send_at = 5000;
  assert.ok(e.w.freshResult(r), 'the same millisecond counts');
  fs.writeFileSync(r.report, 'DONE pkg-a\nmore text after\n');
  at(9000);
  assert.equal(e.w.freshResult(r), null, 'not the last line');
  fs.writeFileSync(r.report, 'DONE pkg-b\n');
  at(9000);
  assert.equal(e.w.freshResult(r), null, 'another name');
  for (const line of ['BLOCKED pkg-a: waiting', 'HANDOFF pkg-a x', 'VERDICT ACCEPT_WITH_NOTES fine', '> DONE pkg-a']) {
    fs.writeFileSync(r.report, `${line}\n`);
    at(9000);
    assert.ok(e.w.freshResult(r), line);
  }
  assert.equal(e.w.freshResult({ ...r, report: path.join(e.base, 'missing.md') }), null);
  e.done();
});

test('worker-store: quietFor is measured from the later of the status write and the transcript mtime', () => {
  const e = env();
  const tr = path.join(e.base, 't.jsonl');
  fs.writeFileSync(tr, 'x');
  fs.utimesSync(tr, 20, 20); // 20 s
  assert.equal(e.w.quietFor({ ts: 10000, transcript: tr }, 30000), 10000, 'the transcript is newer');
  assert.equal(e.w.quietFor({ ts: 25000, transcript: tr }, 30000), 5000, 'the status is newer');
  assert.equal(e.w.quietFor({ ts: 25000, transcript: path.join(e.base, 'none') }, 30000), 5000);
  assert.equal(e.w.quietFor(null, 30000), 0);
  e.done();
});

test('worker-store: effectiveState rules in order', () => {
  const e = env();
  const r = reg(e, U1, { start_s: 90, host: 'herdr' });
  const st = (state, over = {}) => ({ state, ts: 1000, ...over });
  const f = (a) => e.w.effectiveState({ reg: r, now: 100000, waitedMs: 0, alive: {}, ...a });
  // 1: a stored terminal state wins over everything
  assert.equal(f({ status: st('closed'), hostDown: true, alive: { claude: false } }), 'closed');
  assert.equal(f({ status: st('exited') }), 'exited');
  assert.equal(f({ status: st('cancelled') }), 'cancelled');
  // 2: host down
  assert.equal(f({ status: st('working'), hostDown: true }), 'host-gone');
  assert.equal(f({ hostDown: true }), 'host-gone');
  // 3: no status file
  assert.equal(f({}), 'spawned');
  assert.equal(f({ launch: { v: 1 } }), 'launched');
  assert.equal(f({ waitedMs: 91000 }), 'never_started');
  assert.equal(f({ waitedMs: 91000, launch: { v: 1 } }), 'never_started');
  assert.equal(f({ ended: { v: 1 } }), 'never_started');
  assert.equal(f({ waitedMs: 90000 }), 'spawned', 'the threshold is exclusive');
  // 4: dead
  assert.equal(f({ status: st('working'), alive: { claude: false } }), 'dead');
  assert.equal(f({ status: st('working'), alive: { claude: false, launcher: true } }), 'working', 'the launcher still runs');
  assert.equal(f({ status: st('working'), alive: { claude: false, launcher: false } }), 'dead');
  assert.equal(f({ status: st('working'), alive: { claude: null } }), 'working', 'unknown is not dead (H6)');
  // 5: gone (full mode only)
  const gone = (over) => f({ status: st('idle'), inHostList: false, idleMin: 15, fresh: null, alive: { claude: true }, ...over });
  assert.equal(gone({ quiet: 20 * 60000 }), 'gone');
  assert.equal(gone({ quiet: 5 * 60000 }), 'idle');
  assert.equal(gone({ quiet: 20 * 60000, fresh: { line: 'DONE pkg-a' } }), 'idle', 'a fresh result line keeps it');
  assert.equal(gone({ quiet: 20 * 60000, inHostList: true }), 'idle');
  assert.equal(gone({ quiet: 20 * 60000, inHostList: null }), 'idle');
  assert.equal(e.w.effectiveState({ reg: { ...r, host: 'wt' }, status: st('idle'), inHostList: false, quiet: 99 * 60000, idleMin: 15, fresh: null, alive: {}, now: 1 }), 'idle', 'file mode has no host list');
  // 6: the stored state
  assert.equal(f({ status: st('blocked') }), 'blocked');
  assert.equal(f({ status: st('done') }), 'done');
  e.done();
});

test('worker-store: effectiveState reads the quiet time and the report itself when they are not passed in', () => {
  const e = env();
  const r = reg(e, U1);
  const status = { state: 'idle', ts: 1000, transcript: '' };
  assert.equal(e.w.effectiveState({ reg: r, status, inHostList: false, idleMin: 1, alive: {}, now: 1000 + 120000 }), 'gone');
  assert.equal(e.w.effectiveState({ reg: r, status, inHostList: false, idleMin: 1, alive: {}, now: 1000 + 30000 }), 'idle');
  e.done();
});

test('worker-store: liveCount counts spawned-until-close registrations of one lead, without host calls', () => {
  const e = env();
  const mk = (uuid, name, over) => e.w.writeRegistration(reg(e, uuid, { name, spawned_at: Date.now(), ...over }));
  mk(U1, 'pkg-a', {});
  mk(U2, 'pkg-b', {});
  mk(U3, 'pkg-c', { lead_session: 'other', lead_pid: 999 });
  const mine = { root: e.root, leadSession: 'lead-1', leadPid: 111 };
  assert.equal(e.w.liveCount(mine), 2, 'spawned counts');
  e.w.setState(U1, 'working', { claude_pid: process.pid });
  e.w.setState(U2, 'closed');
  assert.equal(e.w.liveCount(mine), 1, 'closed frees the slot');
  e.w.setState(U2, 'idle', { claude_pid: DEAD_PID });
  assert.equal(e.w.liveCount(mine), 1, 'a dead worker frees it');
  assert.equal(e.w.liveCount({ root: e.root, leadSession: 'other' }), 1);
  assert.equal(e.w.liveCount({ root: e.root, leadSession: 'nobody', leadPid: 5 }), 0);
  e.w.updateRegistration(U3, { spawned_at: Date.now() - 200000 });
  assert.equal(e.w.liveCount({ root: e.root, leadSession: 'other' }), 0, 'never started within start_s');
  e.done();
});

test('worker-store: promptHash is the sha1 of the first 500 characters', () => {
  const e = env();
  const long = `${'a'.repeat(500)}${'b'.repeat(50)}`;
  assert.equal(e.w.promptHash(long), crypto.createHash('sha1').update('a'.repeat(500)).digest('hex'));
  assert.equal(e.w.promptHash('x'.repeat(500)), e.w.promptHash(`${'x'.repeat(500)}tail`));
  assert.notEqual(e.w.promptHash('a'), e.w.promptHash('b'));
  assert.match(e.w.promptHash(''), /^[0-9a-f]{40}$/);
  e.done();
});

test('worker-store: processId parses a CIM answer, a /proc stat line and a ps line', () => {
  const e = env();
  const win = e.w.processId(321, {
    platform: 'win32',
    exec: (prog, args) => {
      assert.match(prog, /powershell/i);
      assert.ok(args.join(' ').includes('ProcessId=321'));
      return '639000000000000000|C:\\Program Files\\nodejs\\node.exe|node.exe\r\n';
    },
  });
  assert.deepEqual(win, { pid: 321, image: 'node.exe', start: '639000000000000000' });
  assert.equal(e.w.processId(321, { platform: 'win32', exec: () => '' }), null, 'no such process');
  assert.equal(e.w.processId(321, { platform: 'win32', exec: () => { throw new Error('boom'); } }), null);

  const proc = path.join(e.base, 'proc');
  fs.mkdirSync(path.join(proc, '55'), { recursive: true });
  // a comm with a space and a ')' inside: field 22 is counted after the LAST ')'
  const rest = Array.from({ length: 49 }, (_, i) => String(i + 3)); // fields 3..51
  rest[0] = 'S';
  rest[19] = '987654'; // field 22
  fs.writeFileSync(path.join(proc, '55', 'stat'), `55 (my (cl) aude) ${rest.join(' ')}\n`);
  const lin = e.w.processId(55, { platform: 'linux', procDir: proc });
  assert.equal(lin.start, '987654');
  assert.equal(lin.pid, 55);
  assert.equal(lin.image, 'my (cl) aude');

  const mac = e.w.processId(7, { platform: 'darwin', exec: () => 'Tue Dec  2 10:00:00 2026   /usr/bin/node\n' });
  assert.deepEqual(mac, { pid: 7, image: 'node', start: 'Tue Dec  2 10:00:00 2026' });
  assert.equal(e.w.processId(-1, { platform: 'linux' }), null);
  assert.equal(e.w.processId('x', { platform: 'linux' }), null);
  e.done();
});

test('worker-store: sameProcess is true for the same image and start, false for a reused pid or a dead one, null when unknown', () => {
  const e = env();
  const mk = (image, start) => ({ platform: 'win32', exec: () => `${start}|C:\\x\\${image}|${image}` });
  const id = { pid: process.pid, image: 'node.exe', start: '100' };
  assert.equal(e.w.sameProcess(id, mk('node.exe', '100')), true);
  assert.equal(e.w.sameProcess(id, mk('node.exe', '101')), false, 'the pid was reused: another start');
  assert.equal(e.w.sameProcess(id, mk('cmd.exe', '100')), false, 'another image');
  assert.equal(e.w.sameProcess(id, { platform: 'win32', exec: () => '' }), null, 'the check could not tell');
  assert.equal(e.w.sameProcess({ pid: DEAD_PID, image: 'node.exe', start: '1' }, mk('node.exe', '1')), false, 'no such pid');
  assert.equal(e.w.sameProcess(null), null);
  assert.equal(e.w.sameProcess({ pid: process.pid }), null);
  e.done();
});

test('worker-store: pidAlive probes a child this test started', async () => {
  const e = env();
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},30000)'], { stdio: 'ignore' });
  assert.equal(e.w.pidAlive(child.pid), true);
  child.kill();
  await new Promise((r) => child.once('exit', r));
  assert.equal(e.w.pidAlive(child.pid), false);
  assert.equal(e.w.pidAlive(0), false);
  assert.equal(e.w.pidAlive('x'), false);
  e.done();
});

test('worker-store: claudePid takes CLAUDE_PID, else the nearest claude ancestor, else null', () => {
  const e = env();
  assert.equal(e.w.claudePid({ env: { CLAUDE_PID: '4242' } }), 4242);
  assert.equal(e.w.claudePid({ env: { CLAUDE_PID: 'x' }, startPid: 0, platform: 'linux', procDir: path.join(e.base, 'none') }), null);
  const proc = path.join(e.base, 'proc');
  const put = (pid, comm, ppid, cmd) => {
    fs.mkdirSync(path.join(proc, String(pid)), { recursive: true });
    fs.writeFileSync(path.join(proc, String(pid), 'stat'), `${pid} (${comm}) S ${ppid} 0 0\n`);
    fs.writeFileSync(path.join(proc, String(pid), 'cmdline'), cmd.split(' ').join('\0'));
  };
  put(30, 'sh', 20, 'sh -c hook');
  put(20, 'node', 10, 'node /home/u/.npm/lib/node_modules/@anthropic-ai/claude-code/cli.js');
  put(10, 'bash', 1, 'bash');
  assert.equal(e.w.claudePid({ env: {}, startPid: 30, platform: 'linux', procDir: proc }), 20, 'a node with the Claude Code entry');
  put(21, 'node', 10, 'node /tmp/some-other-script.js');
  assert.equal(e.w.claudePid({ env: {}, startPid: 21, platform: 'linux', procDir: proc }), null, 'a plain node is not claude');
  put(22, 'claude', 10, 'claude');
  assert.equal(e.w.claudePid({ env: {}, startPid: 22, platform: 'linux', procDir: proc }), 22, 'an image named claude');
  const win = (cmd, name) => ({ env: {}, startPid: 5, platform: 'win32', exec: () => `1|${name}|${cmd}` });
  assert.equal(e.w.claudePid(win('"C:\\Users\\x\\claude.exe" --resume', 'claude.exe')), 5);
  e.done();
});

test('worker-store: acquireLock is exclusive, releaseLock removes only our own lock', () => {
  const e = env();
  const f = e.w.spawnLockPath(e.root);
  assert.equal(e.w.acquireLock(f, 0), true);
  const held = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.deepEqual(Object.keys(held), c.LOCK_FIELDS);
  assert.equal(held.pid, process.pid);
  assert.equal(e.w.acquireLock(f, 60), false, 'a live holder keeps it');
  e.w.releaseLock(f);
  assert.ok(!fs.existsSync(f));
  fs.writeFileSync(f, JSON.stringify({ pid: process.pid + 1, started_ms: 1, ts: 1 }));
  e.w.releaseLock(f);
  assert.ok(fs.existsSync(f), 'not ours: left alone');
  e.done();
});

test('worker-store: acquireLock takes over a lock whose holder is dead, or that is older than twice the timeout', () => {
  const e = env();
  const f = e.w.spawnLockPath(e.root);
  e.w.ensureDir();
  fs.writeFileSync(f, JSON.stringify({ pid: DEAD_PID, started_ms: Date.now(), ts: Date.now() }));
  assert.equal(e.w.acquireLock(f, 0), true, 'dead holder');
  e.w.releaseLock(f);
  fs.writeFileSync(f, JSON.stringify({ pid: process.pid, started_ms: 1, ts: Date.now() - 5000 }));
  assert.equal(e.w.acquireLock(f, 1000), true, 'older than 2 x 1000 ms');
  e.w.releaseLock(f);
  e.done();
});

test('worker-store: a young lock of a live holder is kept for the whole timeout', () => {
  const e = env();
  const f = e.w.spawnLockPath(e.root);
  e.w.ensureDir();
  fs.writeFileSync(f, JSON.stringify({ pid: process.pid, started_ms: 1, ts: Date.now() }));
  const t0 = Date.now();
  assert.equal(e.w.acquireLock(f, 120), false);
  assert.ok(Date.now() - t0 >= 100, 'it waited for the timeout');
  e.done();
});

test('worker-store: prune removes old files of final or missing registrations, never a live one', () => {
  const e = env();
  const now = Date.now();
  const L2 = '20000000-0000-4000-8000-000000000002'; // another u8: l-<u8>.cjs names must not collide
  const old = (f) => fs.utimesSync(f, (now - 8 * 86400000) / 1000, (now - 8 * 86400000) / 1000);
  e.w.writeRegistration(reg(e, U1, { name: 'pkg-a' }));
  e.w.setState(U1, 'closed');
  e.w.writeRegistration(reg(e, L2, { name: 'pkg-b' }));
  e.w.setState(L2, 'working');
  const p1 = e.w.paths(U1);
  const p2 = e.w.paths(L2);
  fs.writeFileSync(p1.launcher, 'x');
  fs.writeFileSync(p2.launcher, 'x');
  const orphan = path.join(e.w.dir(), `${U3}.json`);
  fs.writeFileSync(orphan, '{"v":1}');
  e.w.writePidMap(777, { uuid: U1, session_id: 's' });
  const lock = e.w.spawnLockPath(e.root);
  fs.writeFileSync(lock, '{}');
  const young = path.join(e.w.dir(), `${U3}.stop`);
  fs.writeFileSync(young, '{"v":1}');
  for (const f of [p1.reg, p1.status, p1.launcher, p2.reg, p2.status, p2.launcher, orphan, e.w.pidMapPath(777), lock]) old(f);
  assert.equal(e.w.prune(now), 6, 'closed reg + status + launcher, orphan status, pid map, lock');
  assert.ok(!fs.existsSync(p1.reg) && !fs.existsSync(p1.status) && !fs.existsSync(p1.launcher) && !fs.existsSync(orphan) && !fs.existsSync(lock));
  assert.ok(fs.existsSync(p2.reg) && fs.existsSync(p2.status) && fs.existsSync(p2.launcher), 'a live worker keeps its files');
  assert.ok(fs.existsSync(young), 'a young file stays');
  assert.equal(e.w.prune(now), 0);
  e.done();
});

test('worker-store: prune leaves a symlink alone', () => {
  const e = env();
  e.w.ensureDir();
  const target = path.join(e.base, 'keep.txt');
  fs.writeFileSync(target, 'k');
  const link = path.join(e.w.dir(), `${U3}.json`);
  try {
    fs.symlinkSync(target, link);
  } catch {
    e.done();
    return; // no symlink right on this machine
  }
  const t = (Date.now() - 9 * 86400000) / 1000;
  fs.utimesSync(target, t, t);
  e.w.prune(Date.now());
  assert.ok(fs.existsSync(target));
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  e.done();
});
