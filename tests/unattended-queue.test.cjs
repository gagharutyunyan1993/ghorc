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

test('queue change during a run: an owner flip between queued and hold on a task the run does not own is held; run-written states are not compared', () => {
  const root = project();
  put(root, doc(task('a'), task('b'), task('c', { state: 'done', runner: runner('c', { step: 'end' }) })));
  const stale = q.readQueue(root).doc; // the run never refreshes `known`
  put(root, doc(task('a', { state: 'hold' }), task('b'), task('c', { state: 'done', runner: runner('c', { step: 'end' }) })));
  const r = q.writeQueue(root, stale, { b: { state: 'running', runner: { v: 1, step: 'prepare', round: 1 } } }, { now: NOW });
  assert.deepEqual(r.held, ['a']);
  // a task the run finished earlier (known still says queued) is not held for having a runner-written state
  put(root, doc(r.doc.tasks[0], task('b', { state: 'done', runner: runner('b', { step: 'end' }) }), task('c', { state: 'done', runner: runner('c', { step: 'end' }) })));
  const r2 = q.writeQueue(root, stale, { a: {} }, { now: NOW });
  assert.deepEqual(r2.held, []); // a is owned (its state is the run's to decide); b and c carry states only the runner writes
  // a task the run does not own is compared by its owner state: a stale `known` holds it again, the returned document does not
  const r3 = q.writeQueue(root, stale, {}, { now: NOW });
  assert.deepEqual(r3.held, ['a']);
  assert.deepEqual(q.writeQueue(root, r3.doc, {}, { now: NOW }).held, []);
});

test('queue change during a run: a task of the update that the owner removed is a problem; nothing is written', () => {
  const root = project();
  put(root, doc(task('a'), task('b')));
  const known = q.readQueue(root).doc;
  put(root, doc(task('b')));
  const before = bytes(root);
  const r = q.writeQueue(root, known, { a: { state: 'running' } }, { now: NOW });
  assert.equal(r.problem, `tasks: a was removed from ${Q(root)} while the run was active`);
  assert.ok(bytes(root).equals(before));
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
  const started = new Date(Date.now() - 60000).toISOString();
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
  const started = new Date(Date.now() - 5 * 60000).toISOString();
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

test('lock: started more than maxRunMinutes + 30 minutes ago is stale, at the limit it is not', () => {
  const root = project();
  const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
  put(root, lockText({ started: ago(39) }), 'run.lock');
  assert.equal(q.acquireLock(root, { maxRunMinutes: 10 }).ok, false);
  put(root, lockText({ started: ago(41) }), 'run.lock');
  assert.equal(q.lockState(root, { maxRunMinutes: 10 }).stale, true);
  assert.equal(q.acquireLock(root, { maxRunMinutes: 10 }).ok, true);
  q.releaseLock(root);
  // the default is the config default, 240 + 30
  put(root, lockText({ started: ago(269) }), 'run.lock');
  assert.equal(q.lockState(root).stale, false);
  put(root, lockText({ started: ago(271) }), 'run.lock');
  assert.equal(q.lockState(root).stale, true);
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

test('lock: a lock from another host is never stale', () => {
  const root = project();
  put(root, lockText({ host: 'some-other-host', pid: deadPid(), started: '2000-01-01T00:00:00.000Z' }), 'run.lock');
  const st = q.lockState(root);
  assert.equal(st.stale, false);
  assert.equal(st.host, 'some-other-host');
  const r = q.acquireLock(root);
  assert.equal(r.ok, false);
  assert.equal(r.text, U8(st.pid, '2000-01-01T00:00:00.000Z'));
  assert.equal(q.releaseLock(root), false); // not ours: left alone
  assert.equal(fs.existsSync(path.join(U(root), 'run.lock')), true);
});

test('lock: an unreadable lock file counts as live, U-8 with pid ?', () => {
  for (const content of ['not json', '', '[]', '{"pid":"x"}', '{"pid":123,"started":"never","host":"h"}', '{"pid":0,"started":"2026-01-02T03:04:05.000Z","host":"h"}']) {
    const root = project();
    put(root, content, 'run.lock');
    const r = q.acquireLock(root);
    assert.equal(r.ok, false, JSON.stringify(content));
    assert.equal(r.text, U8('?', '?'));
    assert.equal(r.pid, '?');
    assert.equal(bytes(root, 'run.lock').toString(), content);
    assert.equal(q.lockState(root).unreadable, true);
  }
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
