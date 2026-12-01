'use strict';
// Unattended work, data layer (scripts/lib/queue.cjs): the queue file (Q-1..Q-12, the write rule, H-1), `add`, the run lock
// (U-8, U-11), the pause file, the fence and the run directory retention. No process is started except one short node
// child whose pid is used as a dead pid.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const q = require('../scripts/lib/queue.cjs');

const made = [];
test.after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});
function project() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-queue-'));
  made.push(d);
  return d;
}
const U = (root) => q.unattendedDir(root);
const Q = (root) => q.queuePath(root);
function put(root, content, name = 'queue.json') {
  fs.mkdirSync(U(root), { recursive: true });
  fs.writeFileSync(path.join(U(root), name), typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content));
}
const bytes = (root, name = 'queue.json') => fs.readFileSync(path.join(U(root), name));
const task = (id, over = {}) => ({ id, title: `Title ${id}`, text: `Text of ${id}`, state: 'queued', ...over });
const doc = (...tasks) => ({ v: 1, tasks });
const SHA = 'a'.repeat(40);
const NOW = Date.parse('2026-01-02T03:04:05.000Z');
const ISO = '2026-01-02T03:04:05.000Z';
const H1 = `added or changed while a run was active (${ISO}); check it and set state to queued`;
const runner = (id = 'a', over = {}) => ({
  v: 1, step: 'review', round: 1, base: 'main', clone: `q-${id}-implementer`, branch: `ghorc/q-${id}`, intake: path.join(os.tmpdir(), `ghorc-q-${id}`),
  head: SHA, check: { head: SHA, result: 'pass', why: '', log: null }, review: null, models: { implementer: ['claude-sonnet-fake'] }, cost: 0.02,
  sessions: 1, interrupts: 0, notTaken: 0, runs: ['20260102T030405Z'], reason: 'x', updated: ISO, merge: null, ...over,
});
const files = (root) => fs.readdirSync(U(root)).sort();

// a process that has ended: its pid is dead
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;
// The start of a live lock `ms` ago, as long as the machine allows: a lock that started before the last boot is stale (queue.cjs), and a
// fresh CI runner has been up for a few minutes only, so the age is at most half the uptime.
const liveStart = (ms) => new Date(Date.now() - Math.min(ms, Math.floor((os.uptime() * 1000) / 2))).toISOString();
const lockText = (over = {}) => JSON.stringify({ pid: process.pid, started: new Date().toISOString(), host: os.hostname(), run: null, ...over });
const U8 = (pid, started) => `unattended: another run is active (pid ${pid}, started ${started}); this run starts nothing.`;

test('constants: ID_RE, TASK_STATES, OWNER_STATES', () => {
  for (const ok of ['a', '0', 'fix-timeout', 'a'.repeat(18), 'a-', '1-2-3']) assert.ok(q.ID_RE.test(ok), ok);
  for (const bad of ['', '-a', 'A', 'a_b', 'a b', 'a'.repeat(19), 'a\n', 'é']) assert.ok(!q.ID_RE.test(bad), JSON.stringify(bad));
  assert.deepEqual(q.TASK_STATES, ['queued', 'hold', 'running', 'paused', 'done', 'merged', 'waiting', 'failed']);
  assert.deepEqual(q.OWNER_STATES, ['queued', 'hold']);
});

test('paths: U, queue, report', () => {
  const root = path.join(os.tmpdir(), 'x');
  assert.equal(q.unattendedDir(root), path.join(root, '.claude', 'unattended'));
  assert.equal(q.queuePath(root), path.join(root, '.claude', 'unattended', 'queue.json'));
  assert.equal(q.reportPath(root, '20260102T030405Z'), path.join(root, '.claude', 'unattended', 'reports', '20260102T030405Z.md'));
  for (const bad of ['', '../x', '20260102T030405', 'x/20260102T030405Z', undefined]) assert.throws(() => q.reportPath(root, bad), TypeError, String(bad));
});

test('readQueue: no file is missing and nothing is created', () => {
  const root = project();
  assert.deepEqual(q.readQueue(root), { missing: true });
  assert.equal(fs.existsSync(U(root)), false);
});

test('readQueue: a valid file gives the document and is not written', () => {
  const root = project();
  const text = `{\n    "v": 1,\n  "tasks": [ ${JSON.stringify(task('a'))} ] }`;
  put(root, text);
  const before = fs.statSync(Q(root));
  const r = q.readQueue(root);
  assert.deepEqual(r, { doc: doc(task('a')) });
  assert.equal(bytes(root).toString(), text);
  assert.equal(fs.statSync(Q(root)).mtimeMs, before.mtimeMs);
  assert.deepEqual(files(root), ['queue.json']);
});

function jsonMessage(s) {
  try {
    JSON.parse(s);
  } catch (e) {
    return e.message;
  }
  return '';
}
const BAD_RUNNER = (what) => `tasks[0].runner: not in the runner's format (${what})`;
const SORTED = 'prepare, implement, take, check, review, merge, end';
const bad = (over) => ({ ...task('a'), runner: { ...runner('a'), ...over } });
const RUNNER_CASES = [
  ['not an object', 'x', 'not an object'],
  ['null', null, 'not an object'],
  ['an array', [], 'not an object'],
  ['an unknown key', { ...runner('a'), extra: 1 }, 'extra: unknown key'],
  ['v 2', { ...runner('a'), v: 2 }, 'v: expected 1'],
  ['a bad step', { ...runner('a'), step: 'x' }, `step: expected one of ${SORTED}`],
  ['no step', { v: 1, round: 1 }, `step: expected one of ${SORTED}`],
  ['round 0', { ...runner('a'), round: 0 }, 'round: expected a whole number from 1 to 10'],
  ['round 11', { ...runner('a'), round: 11 }, 'round: expected a whole number from 1 to 10'],
  ['a bad base', { ...runner('a'), base: '-x' }, 'base: expected a revision name without spaces, not starting with "-"'],
  ['another task\'s clone', { ...runner('a'), clone: 'q-b-implementer' }, 'clone: expected q-a-implementer'],
  ['another task\'s branch', { ...runner('a'), branch: 'ghorc/q-b' }, 'branch: expected ghorc/q-a'],
  ['a relative intake', { ...runner('a'), intake: 'rel/path' }, 'intake: expected an absolute path or null'],
  ['a short head', { ...runner('a'), head: 'abc123' }, 'head: expected a full commit id or null'],
  ['a bad check result', { ...runner('a'), check: { head: SHA, result: 'maybe', why: '', log: null } }, 'check.result: expected one of pass, fail, not run'],
  ['an unknown check key', { ...runner('a'), check: { result: 'pass', x: 1 } }, 'check.x: unknown key'],
  ['a bad review verdict', { ...runner('a'), review: { head: SHA, verdict: 'yes', why: '', models: [] } }, 'review.verdict: expected one of approve, changes, reject, not usable'],
  ['an unknown models key', { ...runner('a'), models: { reviewer: [] } }, 'models.reviewer: unknown key'],
  ['a negative cost', { ...runner('a'), cost: -1 }, 'cost: expected a number of USD'],
  ['a fractional session count', { ...runner('a'), sessions: 1.5 }, 'sessions: expected a whole number'],
  ['a bad run id', { ...runner('a'), runs: ['yesterday'] }, 'runs: expected run ids (YYYYMMDDTHHMMSSZ)'],
  ['a two-line reason', { ...runner('a'), reason: 'a\nb' }, 'reason: expected one line'],
  ['a bad time', { ...runner('a'), updated: 'yesterday' }, 'updated: expected an ISO time'],
  ['a half merge object', { ...runner('a'), merge: { into: 'x' } }, 'merge: expected {"into","from","to"}, {"skipped"} or null'],
];
const LONG = 'x'.repeat(121);
const CASES = [
  // Q-1
  ['Q-1 not JSON', '{nope', (r) => `${Q(r)}: not JSON (${jsonMessage('{nope')})`],
  ['Q-1 empty file', '', (r) => `${Q(r)}: not JSON (${jsonMessage('')})`],
  ['Q-1 two byte order marks', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf]), Buffer.from('{"v":1,"tasks":[]}')]), (r) => `${Q(r)}: not JSON (${jsonMessage('﻿{"v":1,"tasks":[]}')})`],
  ['Q-1 invalid UTF-8', Buffer.from([0x7b, 0xff, 0x7d]), (r) => new RegExp(`^${Q(r).replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}: not JSON \\(`)],
  // Q-2
  ['Q-2 an array', [], (r) => `${Q(r)}: expected {"v": 1, "tasks": [...]}`],
  ['Q-2 v 2', { v: 2, tasks: [] }, (r) => `${Q(r)}: expected {"v": 1, "tasks": [...]}`],
  ['Q-2 no tasks', { v: 1 }, (r) => `${Q(r)}: expected {"v": 1, "tasks": [...]}`],
  ['Q-2 tasks an object', { v: 1, tasks: {} }, (r) => `${Q(r)}: expected {"v": 1, "tasks": [...]}`],
  ['Q-2 another top-level key', { v: 1, tasks: [], extra: 1 }, (r) => `${Q(r)}: expected {"v": 1, "tasks": [...]}`],
  // Q-3
  ['Q-3 capital', doc(task('Bad')), () => 'tasks[0].id: expected 1-18 characters a-z, 0-9 and "-", starting with a letter or digit, got "Bad"'],
  ['Q-3 empty', doc(task('')), () => 'tasks[0].id: expected 1-18 characters a-z, 0-9 and "-", starting with a letter or digit, got ""'],
  ['Q-3 19 characters', doc(task('a'), task('a'.repeat(19))), () => `tasks[1].id: expected 1-18 characters a-z, 0-9 and "-", starting with a letter or digit, got "${'a'.repeat(19)}"`],
  ['Q-3 leading dash', doc(task('-a')), () => 'tasks[0].id: expected 1-18 characters a-z, 0-9 and "-", starting with a letter or digit, got "-a"'],
  ['Q-3 a number', doc({ ...task('a'), id: 5 }), () => 'tasks[0].id: expected 1-18 characters a-z, 0-9 and "-", starting with a letter or digit, got 5'],
  ['Q-3 no id', doc({ title: 't', text: 'x', state: 'queued' }), () => 'tasks[0].id: expected 1-18 characters a-z, 0-9 and "-", starting with a letter or digit, got undefined'],
  ['Q-3 a task that is not an object', { v: 1, tasks: ['a'] }, () => 'tasks[0].id: expected 1-18 characters a-z, 0-9 and "-", starting with a letter or digit, got undefined'],
  // Q-4
  ['Q-4 used twice', doc(task('a'), task('b'), task('a', { state: 'hold' })), () => 'tasks[2].id: a is used twice'],
  // Q-5
  ['Q-5 empty title', doc(task('a', { title: '' })), () => 'tasks[0].title: expected one line of 1-120 characters'],
  ['Q-5 121 characters', doc(task('a', { title: LONG })), () => 'tasks[0].title: expected one line of 1-120 characters'],
  ['Q-5 two lines', doc(task('a', { title: 'a\nb' })), () => 'tasks[0].title: expected one line of 1-120 characters'],
  ['Q-5 blank', doc(task('a', { title: '   ' })), () => 'tasks[0].title: expected one line of 1-120 characters'],
  ['Q-5 a number', doc(task('a', { title: 7 })), () => 'tasks[0].title: expected one line of 1-120 characters'],
  ['Q-5 no title', doc({ id: 'a', text: 'x', state: 'queued' }), () => 'tasks[0].title: expected one line of 1-120 characters'],
  // Q-6
  ['Q-6 empty text', doc(task('a', { text: '' })), () => 'tasks[0].text: expected 1-20000 characters'],
  ['Q-6 20001 characters', doc(task('a', { text: 'x'.repeat(20001) })), () => 'tasks[0].text: expected 1-20000 characters'],
  ['Q-6 no text', doc({ id: 'a', title: 't', state: 'queued' }), () => 'tasks[0].text: expected 1-20000 characters'],
  // Q-7
  ['Q-7 empty from', doc(task('a', { from: '' })), () => 'tasks[0].from: expected a revision name without spaces, not starting with "-"'],
  ['Q-7 a space', doc(task('a', { from: 'a b' })), () => 'tasks[0].from: expected a revision name without spaces, not starting with "-"'],
  ['Q-7 a dash', doc(task('a', { from: '-x' })), () => 'tasks[0].from: expected a revision name without spaces, not starting with "-"'],
  ['Q-7 a number', doc(task('a', { from: 5 })), () => 'tasks[0].from: expected a revision name without spaces, not starting with "-"'],
  // Q-8
  ['Q-8 unknown state', doc(task('a', { state: 'nope' })), () => 'tasks[0].state: expected one of queued, hold, running, paused, done, merged, waiting, failed, got "nope"'],
  ['Q-8 capital', doc(task('a', { state: 'Queued' })), () => 'tasks[0].state: expected one of queued, hold, running, paused, done, merged, waiting, failed, got "Queued"'],
  ['Q-8 no state', doc({ id: 'a', title: 't', text: 'x' }), () => 'tasks[0].state: expected one of queued, hold, running, paused, done, merged, waiting, failed, got undefined'],
  // Q-9
  ['Q-9 unknown key', doc(task('a'), { ...task('b'), priority: 1 }), () => 'tasks[1].priority: unknown key'],
  // Q-10
  ['Q-10 queued after the end', doc(task('a', { state: 'queued', runner: runner('a', { step: 'end' }) })), () => 'tasks[0]: state queued for a task that already ended (a, runner.step end); to run it again, copy it under a new id'],
  // Q-11
  ['Q-11 501 tasks', { v: 1, tasks: Array.from({ length: 501 }, (_, i) => task(`t${i}`)) }, () => 'tasks: more than 500 entries'],
  // Q-12
  ...RUNNER_CASES.map(([label, r, what]) => [`Q-12 ${label}`, doc({ ...task('a'), runner: r }), () => BAD_RUNNER(what)]),
];

for (const [label, content, expected] of CASES) {
  test(`queue ${label}: the exact text, and writeQueue leaves the file alone`, () => {
    const root = project();
    put(root, typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content));
    const want = expected(root);
    const before = bytes(root);
    const r = q.readQueue(root);
    assert.deepEqual(Object.keys(r), ['problem'], label);
    if (want instanceof RegExp) assert.match(r.problem, want);
    else assert.equal(r.problem, want);
    const w = q.writeQueue(root, doc(task('a')), {}, { now: NOW });
    assert.equal(w.problem, r.problem);
    assert.deepEqual(w.held, []);
    assert.ok(bytes(root).equals(before), 'the file was written');
    assert.deepEqual(files(root), ['queue.json']);
  });
}

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

test('readQueue skips one leading byte order mark; a write drops it and adds none', () => {
  const root = project();
  const text = JSON.stringify(doc(task('a'), task('b')));
  put(root, Buffer.concat([BOM, Buffer.from(text)]));
  const before = bytes(root);
  assert.deepEqual(q.readQueue(root), { doc: doc(task('a'), task('b')) });
  assert.ok(bytes(root).equals(before)); // reading does not write
  assert.deepEqual(q.readQueue(root).doc, JSON.parse(text));
  const r = q.writeQueue(root, q.readQueue(root).doc, { a: { state: 'running', runner: { v: 1, step: 'prepare', round: 1 } } }, { now: NOW });
  assert.equal(r.problem, null);
  assert.notDeepEqual(bytes(root).subarray(0, 3), BOM);
  assert.equal(bytes(root)[0], 0x7b);
  assert.equal(q.readQueue(root).doc.tasks[0].state, 'running');
  // a mark before a bad file does not hide the problem
  put(root, Buffer.concat([BOM, Buffer.from('{nope')]));
  assert.match(q.readQueue(root).problem, /: not JSON \(/);
  // addTask works on a file with a mark and writes it back without one
  put(root, Buffer.concat([BOM, Buffer.from(text)]));
  assert.equal(q.addTask(root, { id: 'c', title: 'C', text: 'x' }).ok, true);
  assert.equal(bytes(root)[0], 0x7b);
  assert.equal(q.readQueue(root).doc.tasks.length, 3);
});

test('readPause skips one leading byte order mark; two marks are a problem', () => {
  const root = project();
  const pause = { until: new Date(NOW + 60000).toISOString(), reason: 'usage limit', source: 'resetsAt', run: null, task: null, step: null };
  put(root, Buffer.concat([BOM, Buffer.from(JSON.stringify(pause))]), 'pause.json');
  const before = bytes(root, 'pause.json');
  assert.deepEqual(q.readPause(root, { now: NOW }), { pause, active: true });
  assert.ok(bytes(root, 'pause.json').equals(before));
  put(root, Buffer.concat([BOM, BOM, Buffer.from(JSON.stringify(pause))]), 'pause.json');
  assert.match(q.readPause(root, { now: NOW }).problem, /pause\.json: not JSON \(/);
  // a write has no mark
  q.writePause(root, { until: NOW + 1000, reason: 'x', source: 'pauseMinutes' });
  assert.equal(bytes(root, 'pause.json')[0], 0x7b);
});

test('queue: 500 tasks are valid', () => {
  const root = project();
  put(root, { v: 1, tasks: Array.from({ length: 500 }, (_, i) => task(`t${i}`)) });
  assert.equal(q.readQueue(root).doc.tasks.length, 500);
});

test('queue: every task state is valid, a full runner is valid, merge objects are valid', () => {
  const root = project();
  const tasks = q.TASK_STATES.map((s, i) => task(`t${i}`, { state: s, runner: s === 'queued' ? undefined : runner(`t${i}`, { step: s === 'done' || s === 'merged' ? 'end' : 'review' }) }));
  tasks.push(task('m1', { state: 'merged', from: 'HEAD~2', runner: runner('m1', { step: 'end', merge: { into: 'unatt', from: SHA, to: 'b'.repeat(64) } }) }));
  tasks.push(task('m2', { state: 'done', runner: runner('m2', { step: 'end', merge: { skipped: 'merge skipped: unatt is not a local branch' } }) }));
  tasks.push(task('r1', { state: 'running', runner: { v: 1, step: 'prepare', round: 1 } }));
  tasks.push(task('r2', { state: 'done' })); // a runner state without runner data is not refused here
  put(root, { v: 1, tasks });
  const r = q.readQueue(root);
  assert.equal(r.problem, undefined);
  assert.equal(r.doc.tasks.length, tasks.length);
});

test('queue Q-10: a task that ended and was set back to queued is refused; a held task at step review set to queued is valid', () => {
  const root = project();
  const ended = task('a', { state: 'done', runner: runner('a', { step: 'end' }) });
  put(root, doc(ended));
  assert.equal(q.readQueue(root).problem, undefined);
  put(root, doc({ ...ended, state: 'queued' }));
  assert.match(q.readQueue(root).problem, /^tasks\[0\]: state queued for a task that already ended \(a, runner\.step end\)/);
  put(root, doc({ ...ended, state: 'hold' })); // hold on an ended task stays valid
  assert.equal(q.readQueue(root).problem, undefined);
  const held = task('b', { state: 'hold', runner: runner('b', { step: 'review' }) });
  put(root, doc({ ...held, state: 'queued' }));
  assert.equal(q.readQueue(root).problem, undefined);
});

test('queue write keeps owner fields: the runner updates the second task only', () => {
  const root = project();
  const a = task('a', { from: 'main' });
  const b = task('b', { title: 'Second', text: 'line 1\nline 2' });
  const c = task('c', { state: 'hold' });
  put(root, `{"v":1,\n"tasks":[${[a, b, c].map((t) => JSON.stringify(t)).join(',\n')}]}`);
  const known = q.readQueue(root).doc;
  const r = q.writeQueue(root, known, { b: { state: 'running', runner: runner('b', { step: 'implement' }) } }, { now: NOW });
  assert.deepEqual(r.held, []);
  assert.equal(r.problem, null);
  const after = q.readQueue(root).doc;
  assert.deepEqual(after.tasks.map((t) => t.id), ['a', 'b', 'c']);
  assert.deepEqual(after.tasks[0], a);
  assert.deepEqual(after.tasks[2], c);
  assert.equal(after.tasks[1].title, 'Second');
  assert.equal(after.tasks[1].text, 'line 1\nline 2');
  assert.equal(after.tasks[1].state, 'running');
  assert.deepEqual(after.tasks[1].runner, runner('b', { step: 'implement' }));
  assert.deepEqual(r.doc, after);
  assert.equal(bytes(root).toString(), `${JSON.stringify(after, null, 2)}\n`);
  assert.deepEqual(files(root), ['queue.json']); // no temp file left
});

test('queue write: a state-only or runner-only update changes only that part; runner replaces the whole object', () => {
  const root = project();
  put(root, doc(task('a', { state: 'running', runner: runner('a') }), task('b')));
  let known = q.readQueue(root).doc;
  let r = q.writeQueue(root, known, { a: { state: 'paused' } }, { now: NOW });
  assert.equal(r.doc.tasks[0].state, 'paused');
  assert.deepEqual(r.doc.tasks[0].runner, runner('a'));
  known = r.doc;
  r = q.writeQueue(root, known, { a: { runner: { v: 1, step: 'take', round: 2 } } }, { now: NOW });
  assert.equal(r.doc.tasks[0].state, 'paused');
  assert.deepEqual(r.doc.tasks[0].runner, { v: 1, step: 'take', round: 2 });
  assert.deepEqual(r.doc.tasks[1], task('b'));
});

test('queue write: no change writes nothing, so the owner\'s formatting stays', () => {
  const root = project();
  const text = `{ "v": 1,   "tasks": [ ${JSON.stringify(task('a'))} ] }`;
  put(root, text);
  const r = q.writeQueue(root, q.readQueue(root).doc, {}, { now: NOW });
  assert.deepEqual(r.held, []);
  assert.equal(bytes(root).toString(), text);
});

test('queue write: free text of a runner becomes one line; a runner that is not in the format throws and writes nothing', () => {
  const root = project();
  put(root, doc(task('a')));
  const known = q.readQueue(root).doc;
  const before = bytes(root);
  const r = q.writeQueue(root, known, { a: { state: 'paused', runner: runner('a', { reason: 'line 1\nline 2\u001b[31m end', check: { head: SHA, result: 'fail', why: 'a\r\nb', log: null } }) } }, { now: NOW });
  assert.equal(r.doc.tasks[0].runner.reason, 'line 1 line 2 [31m end');
  assert.equal(r.doc.tasks[0].runner.check.why, 'a b');
  assert.equal(r.doc.tasks[0].state, 'paused');
  const mid = bytes(root);
  assert.throws(() => q.writeQueue(root, r.doc, { a: { runner: { v: 1, step: 'nope', round: 1 } } }), /the runner of a is not in the runner's format \(step: expected one of/);
  assert.throws(() => q.writeQueue(root, r.doc, { a: { state: 'bogus' } }), /state "bogus"/);
  assert.throws(() => q.writeQueue(root, r.doc, { a: { id: 'z' } }), /only state and runner/);
  assert.throws(() => q.writeQueue(root, r.doc, { a: { state: 'queued', runner: { v: 1, step: 'end', round: 1 } } }), /already ended/);
  assert.ok(bytes(root).equals(mid));
  assert.notDeepEqual(before, mid);
  assert.throws(() => q.writeQueue(root, undefined, {}), TypeError);
  assert.throws(() => q.writeQueue(root, known, 'x'), TypeError);
});

test('queue change during a run: a task added between two reads is held with H-1; an unchanged task is untouched', () => {
  const root = project();
  put(root, doc(task('a'), task('b')));
  const known = q.readQueue(root).doc;
  // the owner (or a worker) appends a task, with data that looks finished
  put(root, doc(task('a'), task('b'), task('n', { state: 'done', runner: runner('n', { step: 'end' }) })));
  const r = q.writeQueue(root, known, { a: { state: 'running', runner: { v: 1, step: 'prepare', round: 1 } } }, { now: NOW });
  assert.deepEqual(r.held, ['n']);
  assert.equal(r.problem, null);
  const t = q.readQueue(root).doc.tasks;
  assert.deepEqual(t[0].state, 'running');
  assert.deepEqual(t[1], task('b'));
  assert.equal(t[2].state, 'hold');
  assert.deepEqual(t[2].runner, { v: 1, step: 'prepare', round: 1, reason: H1, updated: ISO });
  assert.equal(t[2].title, 'Title n');
  // the next write carries the returned document: nothing is held again
  const r2 = q.writeQueue(root, r.doc, { a: { state: 'done', runner: { v: 1, step: 'end', round: 1 } } }, { now: NOW + 1000 });
  assert.deepEqual(r2.held, []);
  assert.deepEqual(r2.doc.tasks[2], t[2]);
});

test('queue change during a run: changed title, text or from holds the task; a task the run owns keeps its runner progress', () => {
  for (const change of [{ title: 'Other title' }, { text: 'Other text' }, { from: 'dev' }]) {
    const root = project();
    put(root, doc(task('a'), task('b'), task('c')));
    const known = q.readQueue(root).doc;
    put(root, doc(task('a'), task('b', change), task('c')));
    const r = q.writeQueue(root, known, { a: { state: 'running', runner: { v: 1, step: 'implement', round: 1 } } }, { now: NOW });
    assert.deepEqual(r.held, ['b'], JSON.stringify(change));
    assert.equal(r.doc.tasks[1].state, 'hold');
    assert.equal(r.doc.tasks[1].runner.reason, H1);
    assert.equal(r.doc.tasks[0].state, 'running');
    assert.deepEqual(r.doc.tasks[2], task('c'));
    // the owned task whose text changed: held, the run's progress is kept, its state update is not applied
    const known2 = r.doc;
    put(root, doc(task('a', { text: 'Edited while running' }), r.doc.tasks[1], r.doc.tasks[2]));
    const r2 = q.writeQueue(root, known2, { a: { state: 'paused', runner: { v: 1, step: 'take', round: 1 } } }, { now: NOW + 5000 });
    assert.deepEqual(r2.held, ['a']);
    assert.equal(r2.doc.tasks[0].state, 'hold');
    assert.equal(r2.doc.tasks[0].runner.step, 'take');
    assert.equal(r2.doc.tasks[0].runner.reason, `added or changed while a run was active (${new Date(NOW + 5000).toISOString()}); check it and set state to queued`);
  }
});

test('queue change during a run: an owner flip between queued and hold on a task the run does not own is held; the run\'s own writes are not', () => {
  const root = project();
  put(root, doc(task('a'), task('b'), task('c', { state: 'done', runner: runner('c', { step: 'end' }) })));
  const stale = q.readQueue(root).doc; // the run never refreshes `known` here
  put(root, doc(task('a', { state: 'hold' }), task('b'), task('c', { state: 'done', runner: runner('c', { step: 'end' }) })));
  const r = q.writeQueue(root, stale, { b: { state: 'running', runner: { v: 1, step: 'prepare', round: 1 } } }, { now: NOW });
  assert.deepEqual(r.held, ['a']);
  assert.equal(r.doc.tasks[0].state, 'hold');
  assert.equal(r.doc.tasks[0].runner.reason, H1);
  // the run finishes b with the document the last write returned: nothing is held, c (done by an earlier run) is untouched
  const r2 = q.writeQueue(root, r.doc, { b: { state: 'done', runner: runner('b', { step: 'end' }) } }, { now: NOW });
  assert.deepEqual(r2.held, []);
  assert.equal(r2.doc.tasks[1].state, 'done');
  // the owner moves a back to queued while the run goes on: held again; the returned document is not held again
  put(root, doc({ ...r2.doc.tasks[0], state: 'queued' }, r2.doc.tasks[1], r2.doc.tasks[2]));
  const r3 = q.writeQueue(root, r2.doc, {}, { now: NOW });
  assert.deepEqual(r3.held, ['a']);
  assert.deepEqual(q.writeQueue(root, r3.doc, {}, { now: NOW }).held, []);
});

test('queue change during a run: a task the owner adds is kept and held; an owner move of a task to hold is kept as hold', () => {
  const root = project();
  put(root, doc(task('a'), task('b'), task('c')));
  const known = q.readQueue(root).doc;
  // the owner puts c on hold and adds d while the run works on a
  put(root, doc(task('a'), task('b'), task('c', { state: 'hold' }), task('d')));
  const r = q.writeQueue(root, known, { a: { state: 'running', runner: { v: 1, step: 'implement', round: 1 } } }, { now: NOW });
  assert.deepEqual([...r.held].sort(), ['c', 'd']);
  const after = q.readQueue(root).doc.tasks;
  assert.deepEqual(after.map((t) => t.id), ['a', 'b', 'c', 'd'], 'nothing is removed');
  assert.deepEqual(after.map((t) => t.state), ['running', 'queued', 'hold', 'hold']);
  assert.deepEqual([after[2].title, after[3].text], ['Title c', 'Text of d'], 'the owner fields stay as the owner wrote them');
  assert.deepEqual(r.held.entries.map((e) => e.id).sort(), ['c', 'd']);
  assert.match(r.held.entries.find((e) => e.id === 'd').why, /added during the run/);
  assert.match(r.held.entries.find((e) => e.id === 'c').why, /state changed to hold \(this run knew queued\)/);
  assert.deepEqual(q.writeQueue(root, r.doc, {}, { now: NOW }).held, []);
});

const H2 = `removed while a run was active (${ISO}); put back on hold from what the run knew; check it and set state to queued`;

test('queue change during a run: a task of known that is gone from the file (p05 delete) is put back on hold with H-2, in its place', () => {
  const root = project();
  put(root, doc(task('a'), task('b', { from: 'dev' }), task('c')));
  const known = q.readQueue(root).doc;
  put(root, doc(task('a'), task('c'))); // the check.js of a worker removed b
  const r = q.writeQueue(root, known, { a: { state: 'running', runner: { v: 1, step: 'check', round: 1 } } }, { now: NOW });
  assert.equal(r.problem, null);
  assert.deepEqual(r.held, ['b']);
  assert.match(r.held.entries[0].why, /removed from the queue file during the run/);
  const t = q.readQueue(root).doc.tasks;
  assert.deepEqual(t.map((x) => x.id), ['a', 'b', 'c']);
  assert.deepEqual(t[1], { id: 'b', title: 'Title b', text: 'Text of b', from: 'dev', state: 'hold', runner: { v: 1, step: 'prepare', round: 1, reason: H2, updated: ISO } });
  assert.deepEqual(t[2], task('c'));
  // a removed task that had runner data (and was not finished) comes back with that data (what the run knew), not with a fresh one
  const second = q.writeQueue(root, r.doc, { c: { state: 'paused', runner: runner('c', { step: 'implement' }) } }, { now: NOW });
  assert.deepEqual(second.held, []);
  put(root, doc(second.doc.tasks[0], second.doc.tasks[1]));
  const r2 = q.writeQueue(root, second.doc, {}, { now: NOW });
  assert.deepEqual(r2.held, ['c']);
  const c = r2.doc.tasks[2];
  assert.equal(c.state, 'hold');
  assert.deepEqual({ ...c.runner, reason: null }, { ...runner('c', { step: 'implement' }), reason: null });
  assert.equal(c.runner.reason, H2);
});

test('N8 queue change during a run: a finished task (done, merged, failed, waiting) that is gone from the file is put back exactly as the run knew it, not on hold, and listed in held', () => {
  for (const state of ['done', 'merged', 'failed', 'waiting']) {
    const root = project();
    const fin = { ...task('old'), state, runner: runner('old', { step: 'end', reason: `reason of ${state}` }) };
    put(root, doc(fin, task('b')));
    const known = q.readQueue(root).doc;
    put(root, doc(task('b'))); // the owner tidied the finished task away while a run works
    const r = q.writeQueue(root, known, { b: { state: 'running', runner: { v: 1, step: 'implement', round: 1 } } }, { now: NOW });
    assert.equal(r.problem, null, state);
    assert.deepEqual(r.held, ['old'], state);
    assert.deepEqual(r.held.entries, [{ id: 'old', why: 'removed from the queue file during the run' }], state);
    const back = q.readQueue(root).doc.tasks;
    assert.deepEqual(back.map((x) => [x.id, x.state]), [['old', state], ['b', 'running']], state);
    assert.deepEqual(back[0], fin, `${state}: state, reason and runner data are unchanged`);
  }
  // a task in any other state comes back on hold with H-2 (the test above); the same removal of two kinds at once
  const root = project();
  const fin = { ...task('old'), state: 'done', runner: runner('old', { step: 'end', reason: 'finished' }) };
  put(root, doc(fin, task('b'), task('c')));
  const known = q.readQueue(root).doc;
  put(root, doc(task('c')));
  const r = q.writeQueue(root, known, {}, { now: NOW });
  assert.deepEqual([...r.held].sort(), ['b', 'old']);
  const byId = Object.fromEntries(r.doc.tasks.map((x) => [x.id, x]));
  assert.equal(byId.old.state, 'done');
  assert.equal(byId.old.runner.reason, 'finished');
  assert.equal(byId.b.state, 'hold');
  assert.equal(byId.b.runner.reason, H2);
});

test('queue change during a run: the task the update is writing, removed from the file, is put back on hold too; a file emptied by a worker is restored', () => {
  const root = project();
  put(root, doc(task('a'), task('b')));
  const known = q.readQueue(root).doc;
  put(root, doc(task('b')));
  const r = q.writeQueue(root, known, { a: { state: 'running', runner: { v: 1, step: 'implement', round: 1 } } }, { now: NOW });
  assert.equal(r.problem, null);
  assert.deepEqual(r.held, ['a'], 'the task of the run itself: its work stops');
  assert.deepEqual(r.doc.tasks.map((t) => [t.id, t.state, t.runner && t.runner.step]), [['a', 'hold', 'implement'], ['b', 'queued', undefined]]);
  put(root, doc());
  const r2 = q.writeQueue(root, r.doc, {}, { now: NOW });
  assert.deepEqual([...r2.held].sort(), ['a', 'b']);
  assert.deepEqual(q.readQueue(root).doc.tasks.map((t) => [t.id, t.state]), [['a', 'hold'], ['b', 'hold']]);
});

test('queue change during a run: a forged done or runner of another task (p05 forge, forge-impl) is undone and the task held', () => {
  const root = project();
  put(root, doc(task('a'), task('b'), task('p', { state: 'paused', runner: runner('p', { step: 'implement', head: null, check: null }) })));
  const known = q.readQueue(root).doc;
  const forgedRunner = { v: 1, step: 'end', round: 1, reason: 'committed on ghorc/q-b (abcdef0) in somewhere; review approve; check pass; waiting for the owner' };
  // shape 1: b rewritten as done with a runner that says it was reviewed (state and runner at once)
  put(root, doc(task('a'), task('b', { state: 'done', runner: forgedRunner }), known.tasks[2]));
  const r = q.writeQueue(root, known, { a: { state: 'running', runner: { v: 1, step: 'review', round: 1 } } }, { now: NOW });
  assert.deepEqual(r.held, ['b']);
  assert.match(r.held.entries[0].why, /runner data changed; state changed to done \(this run knew queued\)/);
  assert.deepEqual(r.doc.tasks[1], { id: 'b', title: 'Title b', text: 'Text of b', state: 'hold', runner: { v: 1, step: 'prepare', round: 1, reason: H1, updated: ISO } });
  assert.equal(r.doc.tasks[0].state, 'running');
  // shape 2: only the runner of the paused task p changes (its step moves to review with a head), the state stays
  const known2 = r.doc;
  const p2 = JSON.parse(JSON.stringify(known2.tasks[2]));
  p2.runner.step = 'review';
  p2.runner.head = 'b'.repeat(40);
  put(root, doc(known2.tasks[0], known2.tasks[1], p2));
  const r2 = q.writeQueue(root, known2, { a: { state: 'running', runner: { v: 1, step: 'review', round: 1 } } }, { now: NOW });
  assert.deepEqual(r2.held, ['p']);
  const pp = r2.doc.tasks[2];
  assert.equal(pp.state, 'hold');
  assert.equal(pp.runner.step, 'implement', 'the runner data the run knew, not the forged one');
  assert.equal(pp.runner.head, null);
  assert.equal(pp.runner.reason, H1);
  // shape 3: only the state of b changes into a runner state, no runner data
  put(root, doc(r2.doc.tasks[0], { ...r2.doc.tasks[1], state: 'merged' }, r2.doc.tasks[2]));
  const r3 = q.writeQueue(root, r2.doc, {}, { now: NOW });
  assert.deepEqual(r3.held, ['b']);
  assert.equal(r3.doc.tasks[1].state, 'hold');
  // the same forgery of the run's own task, in a part the update does not replace, is undone and the task held
  put(root, doc({ ...r3.doc.tasks[0], state: 'done' }, r3.doc.tasks[1], r3.doc.tasks[2]));
  const r4 = q.writeQueue(root, r3.doc, { a: { runner: { v: 1, step: 'review', round: 1 } } }, { now: NOW });
  assert.deepEqual(r4.held, ['a']);
  assert.equal(r4.doc.tasks[0].state, 'hold');
  // a forgery of the part the update replaces is replaced by the run's own value, with nothing held
  put(root, doc(r4.doc.tasks[0], { ...r4.doc.tasks[1], state: 'done' }, r4.doc.tasks[2]));
  const r5 = q.writeQueue(root, r4.doc, { b: { state: 'running', runner: { v: 1, step: 'prepare', round: 1 } } }, { now: NOW });
  assert.deepEqual(r5.held, []);
  assert.equal(r5.doc.tasks[1].state, 'running');
});

test('queue write: the order of keys inside a runner is not a change', () => {
  const root = project();
  const rb = runner('b', { step: 'review' });
  put(root, doc(task('a'), task('b', { state: 'paused', runner: rb })));
  const known = q.readQueue(root).doc;
  put(root, doc(task('a'), task('b', { state: 'paused', runner: Object.fromEntries(Object.entries(rb).reverse()) })));
  assert.deepEqual(q.writeQueue(root, known, { a: { state: 'running' } }, { now: NOW }).held, []);
});

test('queue re-read invalid: a problem, the file is unchanged', () => {
  const root = project();
  put(root, doc(task('a')));
  const known = q.readQueue(root).doc;
  put(root, '{"v":1,"tasks":[{"id":"a"');
  const before = bytes(root);
  const r = q.writeQueue(root, known, { a: { state: 'running' } }, { now: NOW });
  assert.match(r.problem, /: not JSON \(/);
  assert.deepEqual(r.held, []);
  assert.ok(bytes(root).equals(before));
  fs.rmSync(Q(root));
  assert.equal(q.writeQueue(root, known, { a: { state: 'running' } }, { now: NOW }).problem, `${Q(root)}: the queue file is missing`);
  assert.equal(fs.existsSync(Q(root)), false);
});

test('addTask: a new file with U/.gitignore, the exact line, a second task', () => {
  const root = project();
  const r = q.addTask(root, { id: 'fix-timeout', title: 'Fix the login timeout', text: 'Do it.' });
  assert.deepEqual(r, { ok: true, id: 'fix-timeout', queued: 1, created: true, line: `added fix-timeout to ${Q(root)} (queued; 1 tasks queued)` });
  assert.equal(bytes(root, '.gitignore').toString(), '*\n');
  assert.deepEqual(JSON.parse(bytes(root)), { v: 1, tasks: [{ id: 'fix-timeout', title: 'Fix the login timeout', text: 'Do it.', state: 'queued' }] });
  assert.equal(bytes(root).toString(), `${JSON.stringify(JSON.parse(bytes(root)), null, 2)}\n`);
  const r2 = q.addTask(root, { id: 'b', title: 'B', text: 'x', from: 'dev' });
  assert.equal(r2.line, `added b to ${Q(root)} (queued; 2 tasks queued)`);
  assert.equal(r2.created, false);
  assert.deepEqual(q.readQueue(root).doc.tasks[1], { id: 'b', title: 'B', text: 'x', from: 'dev', state: 'queued' });
  assert.deepEqual(files(root), ['.gitignore', 'queue.json']);
});

test('addTask: the count counts queued tasks only; an existing .gitignore is kept', () => {
  const root = project();
  put(root, doc(task('a', { state: 'hold' }), task('b', { state: 'done', runner: runner('b', { step: 'end' }) }), task('c')));
  fs.writeFileSync(path.join(U(root), '.gitignore'), 'queue.json\n');
  const r = q.addTask(root, { id: 'd', title: 'D', text: 'x' });
  assert.equal(r.queued, 2);
  assert.equal(bytes(root, '.gitignore').toString(), 'queue.json\n');
});

test('addTask: a used id is Q-4; the file is unchanged', () => {
  const root = project();
  put(root, doc(task('a'), task('b', { state: 'done', runner: runner('b', { step: 'end' }) })));
  const before = bytes(root);
  assert.deepEqual(q.addTask(root, { id: 'b', title: 'T', text: 'x' }), { ok: false, code: 'task', text: 'tasks[2].id: b is used twice' });
  assert.ok(bytes(root).equals(before));
});

test('addTask: an invalid existing file is refused with its Q-text; nothing is written', () => {
  const root = project();
  put(root, '{"v":1,"tasks":[{"id":"Bad"}]}');
  const before = bytes(root);
  const r = q.addTask(root, { id: 'a', title: 'T', text: 'x' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'queue');
  assert.equal(r.text, 'tasks[0].id: expected 1-18 characters a-z, 0-9 and "-", starting with a letter or digit, got "Bad"');
  assert.ok(bytes(root).equals(before));
  assert.deepEqual(files(root), ['queue.json']);
});

test('addTask: a bad new task gives Q-3, Q-5, Q-6, Q-7 and creates nothing; Q-11 at 501', () => {
  const root = project();
  const cases = [
    [{ id: 'A', title: 'T', text: 'x' }, 'tasks[0].id: expected 1-18 characters a-z, 0-9 and "-", starting with a letter or digit, got "A"'],
    [{ id: 'a', title: '', text: 'x' }, 'tasks[0].title: expected one line of 1-120 characters'],
    [{ id: 'a', title: 'a\nb', text: 'x' }, 'tasks[0].title: expected one line of 1-120 characters'],
    [{ id: 'a', title: 'T', text: '' }, 'tasks[0].text: expected 1-20000 characters'],
    [{ id: 'a', title: 'T', text: 'x', from: '-x' }, 'tasks[0].from: expected a revision name without spaces, not starting with "-"'],
    [{ id: 'a', title: 'T', text: 'x', from: '' }, 'tasks[0].from: expected a revision name without spaces, not starting with "-"'],
    [undefined, 'tasks[0].id: expected 1-18 characters a-z, 0-9 and "-", starting with a letter or digit, got undefined'],
  ];
  for (const [input, text] of cases) assert.deepEqual(q.addTask(root, input), { ok: false, code: 'task', text });
  assert.equal(fs.existsSync(U(root)), false);
  put(root, { v: 1, tasks: Array.from({ length: 500 }, (_, i) => task(`t${i}`)) });
  assert.deepEqual(q.addTask(root, { id: 'z', title: 'T', text: 'x' }), { ok: false, code: 'task', text: 'tasks: more than 500 entries' });
});

test('addTask: a live lock is U-11; a stale lock does not stop it', () => {
  const root = project();
  const started = liveStart(60000);
  put(root, lockText({ started }), 'run.lock');
  assert.deepEqual(q.addTask(root, { id: 'a', title: 'T', text: 'x' }), {
    ok: false,
    code: 'lock',
    text: `unattended: a run is active (pid ${process.pid}, started ${started}); add the task after it ends.`,
  });
  assert.equal(fs.existsSync(Q(root)), false);
  put(root, lockText({ pid: deadPid() }), 'run.lock');
  assert.equal(q.addTask(root, { id: 'a', title: 'T', text: 'x' }).ok, true);
  put(root, 'garbage', 'run.lock');
  assert.equal(q.addTask(root, { id: 'b', title: 'T', text: 'x' }).text, 'unattended: a run is active (pid ?, started ?); add the task after it ends.');
});

// --- the lock -------------------------------------------------------------------------------------------------------

test('lock: acquire writes {pid, started, host, run}; a second acquire is U-8; release frees it', () => {
  const root = project();
  // `now` near the real clock: the boot rule reads the real one
  const now = Date.now();
  const iso = new Date(now).toISOString();
  const a = q.acquireLock(root, { run: '20260102T030405Z', now });
  assert.equal(a.ok, true);
  assert.deepEqual(a.lock, { pid: process.pid, started: iso, host: os.hostname(), run: '20260102T030405Z' });
  assert.deepEqual(JSON.parse(bytes(root, 'run.lock')), a.lock);
  assert.equal(bytes(root, '.gitignore').toString(), '*\n');
  const b = q.acquireLock(root, { now: now + 1000 });
  assert.deepEqual(b, { ok: false, text: U8(process.pid, iso), pid: process.pid, started: iso });
  assert.deepEqual(JSON.parse(bytes(root, 'run.lock')), a.lock);
  assert.equal(q.releaseLock(root), true);
  assert.equal(fs.existsSync(path.join(U(root), 'run.lock')), false);
  assert.equal(q.releaseLock(root), false);
  assert.equal(q.acquireLock(root).ok, true);
  assert.equal(q.releaseLock(root), true);
});

test('lock: a live pid (the test\'s own) is U-8', () => {
  const root = project();
  const started = liveStart(5 * 60000);
  put(root, lockText({ started }), 'run.lock');
  const r = q.acquireLock(root);
  assert.equal(r.ok, false);
  assert.equal(r.text, U8(process.pid, started));
  assert.equal(q.lockState(root).stale, false);
});

test('lock: a dead pid is taken over', () => {
  const root = project();
  const pid = deadPid();
  put(root, lockText({ pid }), 'run.lock');
  assert.equal(q.lockState(root).stale, true);
  const r = q.acquireLock(root, { run: '20260102T030405Z' });
  assert.equal(r.ok, true);
  assert.equal(JSON.parse(bytes(root, 'run.lock')).pid, process.pid);
  assert.equal(JSON.parse(bytes(root, 'run.lock')).run, '20260102T030405Z');
});

test('lock: a live pid is never stale by age alone (p10); U-8 gets a sentence about the lock file once the lock is older than maxRunMinutes + 30', (t) => {
  const root = project();
  const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
  const lockFile = path.join(U(root), 'run.lock');
  // A lock that started before the last boot is stale (queue.cjs), so every age of a live lock here must fit the uptime of the machine.
  // `avail` is the uptime in whole minutes less a margin for the time the test itself takes.
  const upMin = os.uptime() / 60;
  const avail = Math.floor(upMin) - 3;
  const skipped = [];
  if (avail >= 40) {
    const young = ago(39);
    put(root, lockText({ started: young }), 'run.lock');
    const r = q.acquireLock(root, { maxRunMinutes: 10 });
    assert.equal(r.ok, false);
    assert.equal(r.text, U8(process.pid, young), 'not older than the bound: the plain U-8');
    assert.equal(q.lockState(root, { maxRunMinutes: 10 }).old, false);
  } else skipped.push('the lock younger than the bound (needs an uptime of 43 minutes)');
  // the reviewer's p10 shape: a live owner, a lock older than the bound: the second run is refused. Five hours and the default bound when the
  // machine has been up that long; else the lock is as old as the uptime allows and the bound is 31 minutes shorter than its age.
  if (avail >= 32) {
    const age = Math.min(5 * 60, avail);
    const opts = age >= 5 * 60 ? {} : { maxRunMinutes: age - 31 };
    const started = ago(age);
    put(root, lockText({ started }), 'run.lock');
    const st = q.lockState(root, opts);
    assert.equal(st.stale, false);
    assert.equal(st.old, true);
    const r = q.acquireLock(root, opts);
    assert.equal(r.ok, false);
    assert.equal(r.pid, process.pid);
    assert.equal(r.text, `${U8(process.pid, started)} The lock file ${lockFile} is older than a run can last; if no run is active (a reused process id can keep it alive), delete it.`);
    assert.equal(JSON.parse(bytes(root, 'run.lock')).started, started, 'the lock is untouched');
  } else skipped.push('the live lock older than the bound (needs an uptime of 35 minutes)');
  // the same with a short bound
  if (avail >= 42) {
    put(root, lockText({ started: ago(41) }), 'run.lock');
    assert.equal(q.lockState(root, { maxRunMinutes: 10 }).stale, false);
    assert.equal(q.acquireLock(root, { maxRunMinutes: 10 }).ok, false);
    // `add` keeps U-11 for it
    assert.equal(q.addTask(root, { id: 'a', title: 'T', text: 'x' }, { maxRunMinutes: 10 }).code, 'lock');
  } else skipped.push('the short bound and add (needs an uptime of 45 minutes)');
  if (skipped.length) t.diagnostic(`os.uptime() is ${Math.floor(upMin)} minutes, too short for: ${skipped.join('; ')}`);
  // a dead pid is stale at any age, and young
  put(root, lockText({ pid: deadPid(), started: ago(1) }), 'run.lock');
  assert.equal(q.lockState(root).stale, true);
  assert.equal(q.lockState(root).old, false);
});

test('lock: started before the last boot is stale even when the pid is alive (a pid reused after a reboot)', () => {
  const root = project();
  const boot = Date.now() - os.uptime() * 1000;
  put(root, lockText({ started: new Date(boot - 3600 * 1000).toISOString() }), 'run.lock');
  const st = q.lockState(root, { maxRunMinutes: 60 * 24 * 365 * 10 }); // the age rule must not be what frees it
  assert.equal(st.stale, true);
  assert.equal(q.acquireLock(root, { maxRunMinutes: 60 * 24 * 365 * 10 }).ok, true);
  q.releaseLock(root);
  put(root, lockText({ started: new Date(Math.max(boot + 1000, Date.now() - 1000)).toISOString() }), 'run.lock');
  assert.equal(q.lockState(root).stale, false);
});

// age a file by `min` minutes (the lock rules read the file time)
function age(file, min) {
  const t = new Date(Date.now() - min * 60000);
  fs.utimesSync(file, t, t);
}
const lockFileOf = (root) => path.join(U(root), 'run.lock');

test('lock: a lock from another host is live while its file is young and stale when the file is older than maxRunMinutes + 30 (file time, not `started`)', () => {
  const root = project();
  // `started` is ancient and the pid dead, but this host cannot tell: the file is what is judged
  put(root, lockText({ host: 'some-other-host', pid: deadPid(), started: '2000-01-01T00:00:00.000Z' }), 'run.lock');
  const st = q.lockState(root);
  assert.equal(st.stale, false);
  assert.equal(st.host, 'some-other-host');
  const r = q.acquireLock(root);
  assert.equal(r.ok, false);
  assert.equal(r.text, U8(st.pid, '2000-01-01T00:00:00.000Z'));
  assert.equal(q.releaseLock(root), false); // not ours: left alone
  assert.equal(fs.existsSync(lockFileOf(root)), true);
  age(lockFileOf(root), 269);
  assert.equal(q.lockState(root).stale, false, 'just inside the default bound, 240 + 30 minutes');
  age(lockFileOf(root), 271);
  assert.equal(q.lockState(root).stale, true);
  const taken = q.acquireLock(root, { run: '20260102T030405Z' });
  assert.equal(taken.ok, true);
  assert.equal(JSON.parse(bytes(root, 'run.lock')).host, os.hostname());
  q.releaseLock(root);
  // the bound follows maxRunMinutes
  put(root, lockText({ host: 'some-other-host' }), 'run.lock');
  age(lockFileOf(root), 39);
  assert.equal(q.lockState(root, { maxRunMinutes: 10 }).stale, false);
  age(lockFileOf(root), 41);
  assert.equal(q.lockState(root, { maxRunMinutes: 10 }).stale, true);
});

test('lock: an unreadable lock file is live while it is young (U-8 with pid ?) and stale when the file is older than ten minutes', () => {
  for (const content of ['not json', '', '[]', '{"pid":"x"}', '{"pid":"123","started":"2026-01-02T03:04:05.000Z","host":"h"}', '{"pid":123,"started":"never","host":"h"}', '{"pid":0,"started":"2026-01-02T03:04:05.000Z","host":"h"}']) {
    const root = project();
    put(root, content, 'run.lock');
    const r = q.acquireLock(root);
    assert.equal(r.ok, false, JSON.stringify(content));
    assert.equal(r.text, U8('?', '?'));
    assert.equal(r.pid, '?');
    assert.equal(bytes(root, 'run.lock').toString(), content);
    const st = q.lockState(root);
    assert.equal(st.unreadable, true);
    assert.equal(st.stale, false);
    age(lockFileOf(root), 9);
    assert.equal(q.lockState(root).stale, false, `9 minutes: ${JSON.stringify(content)}`);
    age(lockFileOf(root), 11);
    assert.equal(q.lockState(root).stale, true, `11 minutes: ${JSON.stringify(content)}`);
    const taken = q.acquireLock(root, { run: '20260102T030405Z' });
    assert.equal(taken.ok, true, JSON.stringify(content));
    assert.equal(JSON.parse(bytes(root, 'run.lock')).pid, process.pid);
    q.releaseLock(root);
  }
  // `add` follows the same state: young unreadable = a run is active (U-11 with pid ?), old = the add goes on
  const root = project();
  put(root, '', 'run.lock');
  assert.equal(q.addTask(root, { id: 'a', title: 'T', text: 'x' }).text, 'unattended: a run is active (pid ?, started ?); add the task after it ends.');
  age(lockFileOf(root), 11);
  assert.equal(q.addTask(root, { id: 'a', title: 'T', text: 'x' }).ok, true);
});

// --- the queue lock ---------------------------------------------------------------------------------------------------

const queueLock = (root) => path.join(U(root), 'queue.lock');

test('queue lock: a lock held by a live process is waited for and then a problem text, never a silent write; the file is untouched', () => {
  const root = project();
  put(root, doc(task('a')), 'queue.json');
  const known = q.readQueue(root).doc;
  const before = bytes(root);
  fs.writeFileSync(queueLock(root), `${JSON.stringify({ pid: process.pid, started: new Date().toISOString(), host: os.hostname(), token: 'x' })}\n`);
  const t0 = Date.now();
  const w = q.writeQueue(root, known, { a: { state: 'running', runner: { v: 1, step: 'prepare', round: 1 } } }, { queueLockWaitMs: 300 });
  assert.ok(Date.now() - t0 >= 250, 'it waited');
  assert.equal(w.doc, null);
  assert.deepEqual([...w.held], []);
  assert.equal(w.problem, `${Q(root)}: the queue lock ${queueLock(root)} could not be taken within 1 seconds; nothing was written`);
  assert.ok(bytes(root).equals(before));
  const a = q.addTask(root, { id: 'b', title: 'T', text: 'x' }, { queueLockWaitMs: 300 });
  assert.deepEqual(a, { ok: false, code: 'busy', text: `unattended: the queue lock ${queueLock(root)} could not be taken within 1 seconds; nothing was written; try again.` });
  assert.ok(bytes(root).equals(before));
  assert.equal(fs.existsSync(queueLock(root)), true, 'the other holder\'s lock is not ours to remove');
});

test('queue lock: a lock of a dead process is taken over at once, an old or unreadable one when its file is older than 30 seconds; the lock is gone afterwards', () => {
  const root = project();
  put(root, doc(task('a')), 'queue.json');
  const known = q.readQueue(root).doc;
  const run = { a: { state: 'running', runner: { v: 1, step: 'prepare', round: 1 } } };
  fs.writeFileSync(queueLock(root), `${JSON.stringify({ pid: deadPid(), started: new Date().toISOString(), host: os.hostname(), token: 'x' })}\n`);
  assert.equal(q.writeQueue(root, known, run, { queueLockWaitMs: 200 }).problem, null);
  assert.equal(fs.existsSync(queueLock(root)), false);
  for (const content of ['', 'garbage', JSON.stringify({ pid: process.pid, started: 'x', host: 'other-host', token: 'x' })]) {
    const k2 = q.readQueue(root).doc;
    fs.writeFileSync(queueLock(root), content);
    const young = q.writeQueue(root, k2, {}, { queueLockWaitMs: 100 });
    assert.match(young.problem, /could not be taken/, `young: ${JSON.stringify(content)}`);
    age(queueLock(root), 31 / 60);
    assert.equal(q.writeQueue(root, k2, {}, { queueLockWaitMs: 200 }).problem, null, `old: ${JSON.stringify(content)}`);
    assert.equal(fs.existsSync(queueLock(root)), false);
  }
  assert.deepEqual(files(root), ['queue.json']);
});

const { spawn } = require('node:child_process');
const QUEUE_LIB = path.join(__dirname, '..', 'scripts', 'lib', 'queue.cjs');

function child(code, args) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, ['-e', code, ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    c.stdout.on('data', (d) => {
      out += d;
    });
    c.on('close', (status) => resolve({ status, out: out.trim() }));
  });
}

test('queue lock: 24 `add` calls at once (child processes) end with 24 tasks (M1, p05 addrace)', async () => {
  const root = project();
  const code = `const q=require(${JSON.stringify(QUEUE_LIB)});const r=q.addTask(process.argv[1],{id:process.argv[2],title:'Race '+process.argv[2],text:'x'},{queueLockWaitMs:60000});console.log(JSON.stringify(r));process.exit(r.ok?0:1);`;
  const rs = await Promise.all(Array.from({ length: 24 }, (_, i) => child(code, [root, `r${i}`])));
  const ok = rs.filter((r) => r.status === 0).length;
  const inQueue = q.readQueue(root).doc.tasks.map((t) => t.id).sort();
  assert.equal(inQueue.length, ok, `every add that said ok is in the queue; others: ${rs.filter((r) => r.status !== 0).map((r) => r.out).join(' | ')}`);
  assert.equal(ok, 24, rs.filter((r) => r.status !== 0).map((r) => r.out).join(' | '));
  assert.deepEqual(inQueue, Array.from({ length: 24 }, (_, i) => `r${i}`).sort());
  assert.deepEqual(files(root), ['.gitignore', 'queue.json']);
});

// Three child processes start at once; each prints one line and stays alive until the parent has all three lines.
function race(code, args) {
  return Promise.all([0, 1, 2].map((i) => new Promise((resolve) => {
    const c = spawn(process.execPath, ['-e', code, ...args, String(i)], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    c.stdout.on('data', (d) => {
      out += d;
      if (out.includes('\n')) resolve({ out: out.trim(), kill: () => c.kill() });
    });
    c.on('close', () => resolve({ out: out.trim(), kill: () => {} }));
  }))).then((rs) => {
    for (const r of rs) r.kill();
    return rs.map((r) => r.out);
  });
}

test('r4 lockrace: a stale run lock and three takers at once (child processes), 100 trials: never two holders, always one', async () => {
  const root = project();
  fs.mkdirSync(U(root), { recursive: true });
  const code = `const q=require(${JSON.stringify(QUEUE_LIB)});const r=q.acquireLock(process.argv[1],{run:'x'});console.log(r.ok?'OK':'NO');setInterval(()=>{},1000);`;
  const bad = [];
  for (let i = 0; i < 100; i++) {
    // a fresh dead pid every trial: Windows hands a pid to a new process soon, and a lock of a live pid is rightly not taken
    fs.writeFileSync(path.join(U(root), 'run.lock'), lockText({ pid: deadPid() }));
    const outs = await race(code, [root]);
    if (outs.filter((o) => o === 'OK').length !== 1) bad.push(`trial ${i}: ${outs.join(',')}`);
    fs.rmSync(path.join(U(root), 'run.lock'), { force: true });
  }
  assert.deepEqual(bad, [], 'trials in which the number of holders was not exactly one');
  assert.deepEqual(files(root).filter((f) => f.startsWith('run.lock')), [], 'no moved-aside lock is left behind');
});

test('r4 lockrace: a stale queue lock and three `add` calls at once (child processes), 100 trials: no add is lost and no lock file is left', async () => {
  const root = project();
  put(root, doc(task('base')));
  const code = `const q=require(${JSON.stringify(QUEUE_LIB)});const r=q.addTask(process.argv[1],{id:'r'+process.argv[2],title:'Race',text:'x'},{queueLockWaitMs:60000});console.log(r.ok?'OK':'NO '+JSON.stringify(r));setInterval(()=>{},1000);`;
  let bad = 0;
  for (let i = 0; i < 100; i++) {
    fs.writeFileSync(queueLock(root), `${JSON.stringify({ pid: deadPid(), started: new Date().toISOString(), host: os.hostname(), token: 'x' })}\n`);
    const outs = await race(code, [root]);
    const ids = q.readQueue(root).doc.tasks.map((t) => t.id).sort();
    if (outs.some((o) => o !== 'OK') || ids.join() !== 'base,r0,r1,r2') bad += 1;
    put(root, doc(task('base'))); // the next trial starts from the same file
    fs.rmSync(queueLock(root), { force: true });
  }
  assert.equal(bad, 0, 'trials in which an add failed or was lost');
  assert.deepEqual(files(root).filter((f) => f.startsWith('queue.lock')), []);
});

test('r4 lock takeover: a live lock is refused and left as it was, and nothing is left moved aside', () => {
  const root = project();
  fs.mkdirSync(U(root), { recursive: true });
  const lock = path.join(U(root), 'run.lock');
  const live = lockText();
  fs.writeFileSync(lock, live);
  assert.equal(q.acquireLock(root).ok, false, 'a live lock is never taken');
  assert.equal(fs.readFileSync(lock, 'utf8'), live, 'the live lock is untouched');
  assert.deepEqual(files(root).filter((f) => f.includes('.stale-')), []);
});

// r5: the takeover gate <lock>.takeover
const GATE_TEXT = (root) => `unattended: the lock of a run that is gone cannot be taken over while the gate file ${path.join(U(root), 'run.lock.takeover')} stands; if no run is active, delete it; this run starts nothing.`;
for (const kind of ['file', 'directory']) {
  test(`r5 gate (${kind}): a gate that is not old blocks a stale lock with a text that claims no live run and names the gate`, () => {
    const root = project();
    fs.mkdirSync(U(root), { recursive: true });
    const gate = path.join(U(root), 'run.lock.takeover');
    fs.writeFileSync(path.join(U(root), 'run.lock'), lockText({ pid: deadPid() }));
    if (kind === 'file') fs.writeFileSync(gate, 'x\n');
    else fs.mkdirSync(gate);
    const r = q.acquireLock(root);
    assert.equal(r.ok, false);
    assert.equal(r.text, GATE_TEXT(root));
    assert.ok(!r.text.includes('another run is active'));
    assert.ok(fs.existsSync(gate), 'a gate that is not old stays');
    assert.ok(fs.existsSync(path.join(U(root), 'run.lock')), 'the stale lock stays');
  });

  test(`r5 gate (${kind}): a gate older than its limit is removed, also a directory, and the stale lock is taken over`, () => {
    const root = project();
    fs.mkdirSync(U(root), { recursive: true });
    const gate = path.join(U(root), 'run.lock.takeover');
    fs.writeFileSync(path.join(U(root), 'run.lock'), lockText({ pid: deadPid() }));
    if (kind === 'file') fs.writeFileSync(gate, 'x\n');
    else {
      fs.mkdirSync(gate);
      fs.writeFileSync(path.join(gate, 'inner.txt'), 'x');
    }
    age(gate, 11 / 60);
    const r = q.acquireLock(root, { run: 'x' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(fs.existsSync(gate), false, 'the old gate is gone');
    assert.deepEqual(files(root).filter((f) => f.startsWith('run.lock')), ['run.lock']);
  });
}

test('r5 gate: a queue lock that a gate blocks ends in the busy text at the deadline, it does not wait for ever', () => {
  const root = project();
  put(root, doc(task('a')));
  const known = q.readQueue(root).doc;
  fs.writeFileSync(queueLock(root), `${JSON.stringify({ pid: deadPid(), started: new Date().toISOString(), host: os.hostname(), token: 'x' })}\n`);
  fs.mkdirSync(`${queueLock(root)}.takeover`);
  const w = q.writeQueue(root, known, {}, { queueLockWaitMs: 300 });
  assert.match(w.problem, /could not be taken within/);
});

test('queue lock: an `add` racing the runner\'s writes loses nothing and loses no write of the run (M1)', async () => {
  const root = project();
  put(root, doc(task('run')));
  const code = `const q=require(${JSON.stringify(QUEUE_LIB)});let bad=0;for(let i=0;i<25;i++){const r=q.addTask(process.argv[1],{id:'n'+i,title:'N',text:'x'},{queueLockWaitMs:60000});if(!r.ok)bad++;}console.log(bad);`;
  const kid = child(code, [root]);
  let finished = false;
  kid.then(() => {
    finished = true;
  });
  let known = q.readQueue(root).doc;
  let n = 0;
  while (!finished) {
    n += 1;
    const w = q.writeQueue(root, known, { run: { state: 'running', runner: { v: 1, step: 'prepare', round: 1, cost: n / 100, reason: `write ${n}` } } }, { queueLockWaitMs: 60000 });
    assert.equal(w.problem, null);
    known = w.doc;
    await new Promise((r) => setTimeout(r, 1));
  }
  assert.equal((await kid).out, '0');
  const last = q.writeQueue(root, known, { run: { state: 'done', runner: { v: 1, step: 'end', round: 1, reason: 'last' } } }, { queueLockWaitMs: 60000 });
  const tasks = q.readQueue(root).doc.tasks;
  assert.equal(tasks.length, 26, 'the run task and 25 added tasks');
  assert.equal(tasks[0].state, 'done');
  assert.ok(tasks.slice(1).every((t) => t.state === 'hold' && t.runner.reason.startsWith('added or changed while a run was active')), 'tasks added during a run are kept and held (H-1)');
  assert.ok(n >= 1 && last.problem === null);
});

test('lock: no file is free; acquire creates U and .gitignore', () => {
  const root = project();
  assert.deepEqual(q.lockState(root), { free: true });
  assert.equal(q.acquireLock(root).ok, true);
  assert.deepEqual(files(root), ['.gitignore', 'run.lock']);
  q.releaseLock(root);
});

// --- the pause file -------------------------------------------------------------------------------------------------

test('pause: write, read, expiry, clear', () => {
  const root = project();
  assert.deepEqual(q.readPause(root), { missing: true });
  const until = NOW + 3600 * 1000;
  const w = q.writePause(root, { until, reason: 'usage limit (five_hour) until x; resumes at step review', source: 'resetsAt', run: '20260102T030405Z', task: 'a', step: 'review' });
  assert.deepEqual(w, { until: new Date(until).toISOString(), reason: 'usage limit (five_hour) until x; resumes at step review', source: 'resetsAt', run: '20260102T030405Z', task: 'a', step: 'review' });
  assert.deepEqual(Object.keys(JSON.parse(bytes(root, 'pause.json'))), ['until', 'reason', 'source', 'run', 'task', 'step']);
  assert.deepEqual(q.readPause(root, { now: NOW }), { pause: w, active: true });
  assert.equal(q.readPause(root, { now: until - 1 }).active, true);
  assert.equal(q.readPause(root, { now: until }).active, false); // an expired pause
  assert.equal(q.readPause(root, { now: until + 1 }).active, false);
  assert.ok(fs.existsSync(path.join(U(root), 'pause.json'))); // reading does not remove
  assert.equal(q.clearPause(root), true);
  assert.equal(q.clearPause(root), false);
  assert.deepEqual(q.readPause(root), { missing: true });
});

test('pause: until as an ISO string or a Date; the reason is one line; task and step may be absent', () => {
  const root = project();
  const w = q.writePause(root, { until: new Date(NOW), reason: 'a\nb\u001b', source: 'pauseMinutes' });
  assert.deepEqual(w, { until: ISO, reason: 'a b', source: 'pauseMinutes', run: null, task: null, step: null });
  assert.deepEqual(q.readPause(root, { now: NOW - 1 }), { pause: w, active: true });
  assert.equal(q.writePause(root, { until: ISO, reason: '', source: 'resetsAt' }).until, ISO);
  assert.deepEqual(files(root), ['.gitignore', 'pause.json']);
});

test('pause: bad arguments throw; an unreadable file is a problem, never "no pause"', () => {
  const root = project();
  assert.throws(() => q.writePause(root, { until: 'soon', reason: 'x', source: 'resetsAt' }), TypeError);
  assert.throws(() => q.writePause(root, { reason: 'x', source: 'resetsAt' }), TypeError);
  assert.throws(() => q.writePause(root, { until: NOW, reason: 'x', source: 'guess' }), TypeError);
  assert.equal(fs.existsSync(U(root)), false);
  for (const content of ['nope', '[]', '{}', '{"until":"later","reason":"x"}', '{"until":"2026-01-02T03:04:05.000Z"}', '{"until":"2026-01-02T03:04:05.000Z","reason":"x","task":5}']) {
    put(root, content, 'pause.json');
    const r = q.readPause(root, { now: NOW });
    assert.deepEqual(Object.keys(r), ['problem'], content);
    assert.ok(r.problem.startsWith(`${path.join(U(root), 'pause.json')}: `), r.problem);
  }
});

// --- fence, stripControl, retention ---------------------------------------------------------------------------------

test('fence: three backticks by default, one longer than the longest run inside; control characters removed', () => {
  assert.equal(q.fence('plain'), '```\nplain\n```');
  assert.equal(q.fence('a ``` b'), '````\na ``` b\n````');
  assert.equal(q.fence('x `````5 y `1`'), '``````\nx `````5 y `1`\n``````');
  assert.equal(q.fence('a\u001bb\u0000c\u007fd'), '```\nabcd\n```');
  assert.equal(q.fence('keep\ttab\nand newline\r\nx'), '```\nkeep\ttab\nand newline\nx\n```');
  assert.equal(q.fence('``````'), '```````\n``````\n```````');
  assert.equal(q.fence(''), '```\n\n```');
});

test('stripControl: tab and newline stay, other control characters go', () => {
  assert.equal(q.stripControl('a\tb\nc\rd\u001b[0me\u0085f\u0007'), 'a\tb\ncd[0mef');
});

test('pruneRuns: keeps the newest 30 run directories, touches nothing else', () => {
  const root = project();
  const runs = path.join(U(root), 'runs');
  const names = Array.from({ length: 35 }, (_, i) => `202601${String(i + 1).padStart(2, '0')}T000000Z`);
  for (const n of names) fs.mkdirSync(path.join(runs, n, 'task'), { recursive: true });
  const other = ['notes', '20260101T000000', '20260101T000000Z.bak', 'x20260101T000000Z'];
  for (const n of other) fs.mkdirSync(path.join(runs, n));
  fs.writeFileSync(path.join(runs, '20250101T000000Z'), 'a file with a run name stays'); // not a directory
  const removed = q.pruneRuns(root);
  assert.deepEqual(removed.sort(), names.slice(0, 5));
  assert.deepEqual(fs.readdirSync(runs).sort(), [...names.slice(5), ...other, '20250101T000000Z'].sort());
  assert.deepEqual(q.pruneRuns(root), []);
  assert.deepEqual(q.pruneRuns(root, 2).sort(), names.slice(5, 33));
  assert.deepEqual(q.pruneRuns(project()), []);
});
