'use strict';
// Unattended work, data layer: the queue file, the run lock and the pause file, all under <root>/.claude/unattended (U).
// The queue is read with strict validation (Q-1..Q-12) and written only by the runner, which changes nothing but `state`
// and `runner` of the tasks it owns, holds tasks it did not know (H-1), undoes what a worker (or code it got run) wrote into
// the state or runner of another task or removed from the file, and never writes over a file that fails validation. The
// read-modify-write of the queue (the runner's and `add`) runs under one short lock file next to it (queue.lock).
// The run lock is a file made with O_EXCL; a lock whose process is gone or that predates the last boot is taken over, a lock
// whose process is alive never is (by age alone); an unreadable lock or one of another host is taken over by the age of the
// file. Nothing here starts a process or touches git.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { atomicWrite, isAlive } = require('./tmp.cjs');

const ID_RE = /^[a-z0-9][a-z0-9-]{0,17}$/;
const TASK_STATES = ['queued', 'hold', 'running', 'paused', 'done', 'merged', 'waiting', 'failed'];
const OWNER_STATES = ['queued', 'hold'];
const END_STATES = ['done', 'merged', 'failed', 'waiting']; // the states a finished task rests in
const STEPS = ['prepare', 'implement', 'take', 'check', 'review', 'merge', 'end'];
const TASK_KEYS = ['id', 'title', 'text', 'from', 'state', 'runner'];
const RUNNER_KEYS = [
  'v', 'step', 'round', 'base', 'clone', 'branch', 'intake', 'head', 'check', 'review', 'models', 'cost', 'sessions', 'interrupts', 'notTaken',
  'runs', 'reason', 'updated', 'merge',
];
const RUN_ID_RE = /^\d{8}T\d{6}Z$/; // <R>: the start of a run in UTC
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_TASKS = 500;
const KEEP_RUNS = 30;
const TEXT_MAX = 2000; // one stored line of a runner field
// The queue lock (queue.lock) is held for one read-modify-write of a small file: milliseconds. A command waits for it up to
// QUEUE_LOCK_WAIT_MS; a lock whose process is gone is taken over at once, any other one when its file is older than
// QUEUE_LOCK_STALE_MS (far beyond a slow disk or a virus scan of a 20 KB file, short enough that a crashed holder blocks nobody for long).
const QUEUE_LOCK_WAIT_MS = 5000;
const QUEUE_LOCK_STALE_MS = 30000;
// A run lock that cannot be parsed (a power cut between creating it and writing it) is taken over when its file is older than
// this: writing it takes microseconds, so ten minutes is far beyond any writer that is still alive.
const UNREADABLE_LOCK_MS = 10 * 60000;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const show = (v) => (v === undefined ? 'undefined' : JSON.stringify(v));

// Control characters other than tab and newline removed (a worker or reviewer text is data, not terminal input).
function stripControl(text) {
  return String(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
}

// Control characters and the two Unicode line separators (built from code points: the separators cannot sit in a regex literal).
const LINE_BREAK_CLASS = `[\\u0000-\\u001f\\u007f-\\u009f${String.fromCharCode(0x2028, 0x2029)}]`;
const LINE_BREAKS = new RegExp(LINE_BREAK_CLASS);
const LINE_BREAKS_G = new RegExp(`${LINE_BREAK_CLASS}+`, 'g');

// One stored or printed line: every control or line-break character becomes a space, then trimmed and cut.
function lineOf(text, max = TEXT_MAX) {
  const s = String(text).replace(LINE_BREAKS_G, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 3)}...` : s;
}
const isLine = (s, max) => typeof s === 'string' && s.length <= max && !LINE_BREAKS.test(s);

// <fence>: a line of backticks one longer than the longest backtick run inside the text (at least 3); returns the text
// between two such lines, control characters (other than tab and newline) removed.
function fence(text) {
  const clean = stripControl(text);
  let longest = 0;
  for (const m of clean.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  const f = '`'.repeat(Math.max(3, longest + 1));
  return `${f}\n${clean}\n${f}`;
}

const unattendedDir = (root) => path.join(root, '.claude', 'unattended');
const queuePath = (root) => path.join(unattendedDir(root), 'queue.json');
const lockPath = (root) => path.join(unattendedDir(root), 'run.lock');
const pausePath = (root) => path.join(unattendedDir(root), 'pause.json');
function reportPath(root, runId) {
  if (!RUN_ID_RE.test(String(runId))) throw new TypeError(`reportPath: not a run id (YYYYMMDDTHHMMSSZ): ${show(runId)}`);
  return path.join(unattendedDir(root), 'reports', `${runId}.md`);
}

// U exists and holds .gitignore = `*`, so nothing in it shows in git status. Only the writers call this.
function ensureDir(root) {
  const dir = unattendedDir(root);
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.writeFileSync(path.join(dir, '.gitignore'), '*\n', { flag: 'wx' });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  return dir;
}

// A time as milliseconds: undefined or null is now; a number, a Date or an ISO string is itself (NaN when it is none of them).
const toMs = (now) => {
  if (now === undefined || now === null) return Date.now();
  if (typeof now === 'number') return now;
  return now instanceof Date ? now.getTime() : Date.parse(now);
};

// UTF-8 that must decode without replacement characters; one leading byte order mark (Windows editors write it) is skipped,
// a second one is not (it fails JSON.parse: Q-1). Writes never add a mark.
function decodeUtf8(buf) {
  return new TextDecoder('utf-8', { fatal: true }).decode(buf);
}

// ---------------------------------------------------------------------------------------------------------------------
// The queue file

const isRevision = (v) => typeof v === 'string' && v !== '' && !/[\s\u0000-\u001f\u007f]/.test(v) && !v.startsWith('-');

// null, or what is wrong with a runner object (the <what> of Q-12). Every field but v, step and round may be absent.
function runnerProblem(r, id) {
  if (!isObj(r)) return 'not an object';
  for (const k of Object.keys(r)) if (!RUNNER_KEYS.includes(k)) return `${lineOf(k, 40)}: unknown key`;
  if (r.v !== 1) return 'v: expected 1';
  if (!STEPS.includes(r.step)) return `step: expected one of ${STEPS.join(', ')}`;
  if (!Number.isInteger(r.round) || r.round < 1 || r.round > 10) return 'round: expected a whole number from 1 to 10';
  if (r.base !== undefined && !isRevision(r.base)) return 'base: expected a revision name without spaces, not starting with "-"';
  if (r.clone !== undefined && r.clone !== `q-${id}-implementer`) return `clone: expected q-${id}-implementer`;
  if (r.branch !== undefined && r.branch !== `ghorc/q-${id}`) return `branch: expected ghorc/q-${id}`;
  if (r.intake !== undefined && r.intake !== null && !(isLine(r.intake, 1000) && path.isAbsolute(r.intake))) return 'intake: expected an absolute path or null';
  const sha = (v) => v === undefined || v === null || (typeof v === 'string' && SHA_RE.test(v));
  if (!sha(r.head)) return 'head: expected a full commit id or null';
  const sub = (name, v, keys) => {
    if (v === undefined || v === null) return null;
    if (!isObj(v)) return `${name}: not an object or null`;
    for (const k of Object.keys(v)) if (!keys.includes(k)) return `${name}.${lineOf(k, 40)}: unknown key`;
    return null;
  };
  const models = (name, v) => (v === undefined || (Array.isArray(v) && v.length <= 20 && v.every((m) => isLine(m, 200) && m !== ''))
    ? null
    : `${name}: expected up to 20 model names`);
  let bad = sub('check', r.check, ['head', 'result', 'why', 'log']);
  if (bad) return bad;
  if (isObj(r.check)) {
    if (!sha(r.check.head)) return 'check.head: expected a full commit id or null';
    if (!['pass', 'fail', 'not run'].includes(r.check.result)) return 'check.result: expected one of pass, fail, not run';
    if (r.check.why !== undefined && r.check.why !== null && !isLine(r.check.why, TEXT_MAX)) return 'check.why: expected one line';
    if (r.check.log !== undefined && r.check.log !== null && !isLine(r.check.log, 1000)) return 'check.log: expected one line';
  }
  bad = sub('review', r.review, ['head', 'verdict', 'why', 'models']);
  if (bad) return bad;
  if (isObj(r.review)) {
    if (!sha(r.review.head)) return 'review.head: expected a full commit id or null';
    if (!['approve', 'changes', 'reject', 'not usable'].includes(r.review.verdict)) return 'review.verdict: expected one of approve, changes, reject, not usable';
    if (r.review.why !== undefined && r.review.why !== null && !isLine(r.review.why, TEXT_MAX)) return 'review.why: expected one line';
    bad = models('review.models', r.review.models);
    if (bad) return bad;
  }
  if (r.models !== undefined) {
    bad = sub('models', r.models, ['implementer']);
    if (bad) return bad;
    if (!isObj(r.models)) return 'models: not an object';
    bad = models('models.implementer', r.models.implementer);
    if (bad) return bad;
  }
  if (r.cost !== undefined && !(typeof r.cost === 'number' && Number.isFinite(r.cost) && r.cost >= 0 && r.cost <= 1e6)) return 'cost: expected a number of USD';
  for (const k of ['sessions', 'interrupts', 'notTaken']) {
    if (r[k] !== undefined && !(Number.isInteger(r[k]) && r[k] >= 0 && r[k] <= 1e6)) return `${k}: expected a whole number`;
  }
  if (r.runs !== undefined && !(Array.isArray(r.runs) && r.runs.length <= 1000 && r.runs.every((x) => RUN_ID_RE.test(String(x))))) return 'runs: expected run ids (YYYYMMDDTHHMMSSZ)';
  if (r.reason !== undefined && !isLine(r.reason, TEXT_MAX)) return 'reason: expected one line';
  if (r.updated !== undefined && !(typeof r.updated === 'string' && r.updated.length <= 40 && Number.isFinite(Date.parse(r.updated)))) return 'updated: expected an ISO time';
  if (r.merge !== undefined && r.merge !== null) {
    if (!isObj(r.merge)) return 'merge: not an object or null';
    const keys = Object.keys(r.merge);
    const skipped = keys.length === 1 && keys[0] === 'skipped' && isLine(r.merge.skipped, TEXT_MAX);
    const merged = keys.length === 3 && ['into', 'from', 'to'].every((k) => keys.includes(k)) && isLine(r.merge.into, 300) && r.merge.into !== ''
      && SHA_RE.test(String(r.merge.from)) && SHA_RE.test(String(r.merge.to));
    if (!skipped && !merged) return 'merge: expected {"into","from","to"}, {"skipped"} or null';
  }
  return null;
}

// null, or the first problem of a parsed queue document (Q-2..Q-12). `file` is <Q>, the path in Q-2.
function validateQueue(doc, file = 'queue.json') {
  if (!isObj(doc) || doc.v !== 1 || !Array.isArray(doc.tasks) || Object.keys(doc).some((k) => k !== 'v' && k !== 'tasks')) {
    return `${file}: expected {"v": 1, "tasks": [...]}`;
  }
  if (doc.tasks.length > MAX_TASKS) return `tasks: more than ${MAX_TASKS} entries`;
  const seen = new Set();
  for (let i = 0; i < doc.tasks.length; i++) {
    const t = doc.tasks[i];
    const at = `tasks[${i}]`;
    const o = isObj(t) ? t : {};
    if (typeof o.id !== 'string' || !ID_RE.test(o.id)) {
      return `${at}.id: expected 1-18 characters a-z, 0-9 and "-", starting with a letter or digit, got ${show(o.id)}`;
    }
    if (seen.has(o.id)) return `${at}.id: ${o.id} is used twice`;
    seen.add(o.id);
    if (typeof o.title !== 'string' || o.title.length < 1 || o.title.length > 120 || o.title.trim() === '' || !isLine(o.title, 120)) {
      return `${at}.title: expected one line of 1-120 characters`;
    }
    if (typeof o.text !== 'string' || o.text.length < 1 || o.text.length > 20000 || o.text.trim() === '') return `${at}.text: expected 1-20000 characters`;
    if ('from' in o && !isRevision(o.from)) return `${at}.from: expected a revision name without spaces, not starting with "-"`;
    if (!TASK_STATES.includes(o.state)) return `${at}.state: expected one of ${TASK_STATES.join(', ')}, got ${show(o.state)}`;
    for (const k of Object.keys(o)) if (!TASK_KEYS.includes(k)) return `${at}.${lineOf(k, 40)}: unknown key`;
    if (o.state === 'queued' && isObj(o.runner) && o.runner.step === 'end') {
      return `${at}: state queued for a task that already ended (${o.id}, runner.step end); to run it again, copy it under a new id`;
    }
    if ('runner' in o) {
      const what = runnerProblem(o.runner, o.id);
      if (what) return `${at}.runner: not in the runner's format (${what})`;
    }
  }
  return null;
}

// Reads and validates the queue; never writes. -> { missing: true } | { problem: <Q-text> } | { doc }
function readQueue(root) {
  const file = queuePath(root);
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return { missing: true };
    return { problem: `${file}: not JSON (${lineOf(e.message, 200)})` };
  }
  let doc;
  try {
    doc = JSON.parse(decodeUtf8(buf));
  } catch (e) {
    return { problem: `${file}: not JSON (${lineOf(e.message, 200)})` };
  }
  const problem = validateQueue(doc, file);
  return problem ? { problem } : { doc };
}

const U_8 = (pid, started) => `unattended: another run is active (pid ${pid}, started ${started}); this run starts nothing.`;
// Added to U-8 when the lock is older than a run can last and its process is alive (a reused process id is the case this is for).
const U_8_OLD = (file) => `The lock file ${file} is older than a run can last; if no run is active (a reused process id can keep it alive), delete it.`;
// The lock of a run that is gone cannot be taken over because a takeover gate stands (not old yet): no live run is claimed.
const U_8_GATE = (gate) => `unattended: the lock of a run that is gone cannot be taken over while the gate file ${gate} stands; if no run is active, delete it; this run starts nothing.`;
const U_11 = (pid, started) => `unattended: a run is active (pid ${pid}, started ${started}); add the task after it ends.`;
const H_1 = (iso) => `added or changed while a run was active (${iso}); check it and set state to queued`;
const H_2 = (iso) => `removed while a run was active (${iso}); put back on hold from what the run knew; check it and set state to queued`;
const QL_BUSY = (lock, ms) => `the queue lock ${lock} could not be taken within ${Math.max(1, Math.round(ms / 1000))} seconds; nothing was written`;

// The owner fields of a task differ from what the run knew: title, text, from, and (for a task the run does not own, whose
// file state is one the owner may set) state.
function ownerChanged(was, now, compareState) {
  if (was.title !== now.title || was.text !== now.text || (was.from ?? null) !== (now.from ?? null)) return true;
  return compareState && OWNER_STATES.includes(now.state) && was.state !== now.state;
}

// A runner of an update: the free text fields become single lines, so a worker's or reviewer's text cannot break the file.
function cleanRunner(r) {
  if (!isObj(r)) return r;
  const out = JSON.parse(JSON.stringify(r));
  const fix = (o, k) => {
    if (isObj(o) && typeof o[k] === 'string') o[k] = lineOf(o[k]);
  };
  fix(out, 'reason');
  for (const [o, k] of [[out.check, 'why'], [out.check, 'log'], [out.review, 'why'], [out.merge, 'skipped']]) fix(o, k);
  if (isObj(out.models) && Array.isArray(out.models.implementer)) out.models.implementer = out.models.implementer.map((m) => lineOf(m, 200));
  if (isObj(out.review) && Array.isArray(out.review.models)) out.review.models = out.review.models.map((m) => lineOf(m, 200));
  return out;
}

// The queue lock: one short lock file next to the queue file (U/queue.lock, made with O_EXCL, {pid, started, host, token}).
// The runner's write and `add` do their read-modify-write under it, so neither loses what the other wrote. A command retries for
// up to QUEUE_LOCK_WAIT_MS; a lock whose process is gone (same host) is taken over at once, any other one when its file is older than
// QUEUE_LOCK_STALE_MS. -> { file, token } | { problem: <text> }
const queueLockPath = (root) => path.join(unattendedDir(root), 'queue.lock');
const TRANSIENT = ['EPERM', 'EACCES', 'EBUSY'];

// atomicWrite that tries again for a moment when Windows refuses the rename (the file is open in a scan or a reader).
function writeFileRetry(file, data) {
  for (let i = 0; ; i++) {
    try {
      atomicWrite(file, data);
      return;
    } catch (e) {
      if (i >= 40 || !TRANSIENT.includes(e.code)) throw e;
      sleepSync(5 + Math.floor(Math.random() * 20));
    }
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Taking over a lock file that was judged stale (its text is `raw`), for the run lock and the queue lock. One taker at a time passes
// a gate (<file>.takeover, created with the exclusive flag); under it the lock is read again and removed only when it is still
// exactly the text that was judged stale, so a lock that another taker has created in the meantime is never moved or removed on
// an old reading. The lock itself is never renamed: a file that is moved away and put back leaves a moment in which a third taker
// can create the lock, and then two processes hold it. After the removal the caller creates the new lock with the exclusive flag, as
// everyone does. A taker that does not get the gate, or finds another lock, starts again from reading the lock.
// -> true when the stale lock is gone and this taker removed it (or it was gone already), false when nothing was removed, 'gate' when
// the gate blocked (a taker is inside, or a gate stands that is not old yet).
// A gate older than TAKEOVER_GATE_STALE_MS belongs to a taker that was killed inside it: it is removed. What stays open: a live
// holder that the caller judged stale by age or by boot time (not by a dead pid) and that releases the lock in the microseconds
// between the second reading and the removal here.
const TAKEOVER_GATE_STALE_MS = 10000;
function takeOverStale(file, raw) {
  const gate = `${file}.takeover`;
  try {
    const fd = fs.openSync(gate, 'wx');
    try {
      fs.writeSync(fd, `${process.pid}\n`);
    } finally {
      fs.closeSync(fd);
    }
  } catch (e) {
    if (e.code === 'EEXIST') {
      try {
        // recursive: a gate that is a directory (whatever made it) is removed too; Node does not follow a link inside it
        if (Date.now() - fs.statSync(gate).mtimeMs > TAKEOVER_GATE_STALE_MS) fs.rmSync(gate, { force: true, recursive: true });
      } catch {
        /* gone, or busy: the next round looks again */
      }
    }
    return 'gate'; // another taker is inside, or a gate stands that is not old: nothing was removed
  }
  try {
    let now;
    try {
      now = fs.readFileSync(file, 'utf8');
    } catch (e) {
      return e.code === 'ENOENT'; // gone already
    }
    if (now !== raw) return false; // not the lock that was judged: it stands
    try {
      fs.rmSync(file, { force: true });
    } catch {
      return false; // busy (Windows): the next round looks again
    }
    return true;
  } finally {
    try {
      fs.rmSync(gate, { force: true });
    } catch {
      /* a gate that stays is removed once it is old */
    }
  }
}

function takeQueueLock(root, opts = {}) {
  const file = queueLockPath(root);
  const wait = Number.isFinite(opts.queueLockWaitMs) && opts.queueLockWaitMs >= 0 ? opts.queueLockWaitMs : QUEUE_LOCK_WAIT_MS;
  const stale = Number.isFinite(opts.queueLockStaleMs) && opts.queueLockStaleMs > 0 ? opts.queueLockStaleMs : QUEUE_LOCK_STALE_MS;
  const token = `${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  const lock = { pid: process.pid, started: new Date().toISOString(), host: os.hostname(), token };
  const deadline = Date.now() + wait;
  for (;;) {
    try {
      if (tryCreate(file, lock)) return { file, token };
    } catch (e) {
      if (e.code === 'ENOENT') {
        fs.mkdirSync(path.dirname(file), { recursive: true }); // the directory was removed under us (a failed first `add` cleans up)
        continue;
      }
      // Windows: a file that another process has just removed refuses to be created for a moment (delete pending); the same
      // while a virus scan holds it. That is the lock being busy, not a failure.
      if (!TRANSIENT.includes(e.code)) return { problem: `the queue lock ${file} could not be created (${lineOf(e.message, 200)}); nothing was written` };
      if (Date.now() >= deadline) return { problem: QL_BUSY(file, wait) };
      sleepSync(5 + Math.floor(Math.random() * 20));
      continue;
    }
    let raw = null;
    let ageMs = 0;
    try {
      raw = fs.readFileSync(file, 'utf8');
      ageMs = Date.now() - fs.statSync(file).mtimeMs;
    } catch (e) {
      if (e.code === 'ENOENT') continue; // released between the two calls
    }
    if (raw !== null) {
      let holder = null;
      try {
        holder = JSON.parse(raw);
      } catch {
        /* unreadable: judged by the age of the file */
      }
      const gone = isObj(holder) && holder.host === os.hostname() && Number.isInteger(holder.pid) && holder.pid > 0 && !isAlive(holder.pid);
      if (gone || ageMs > stale) {
        const took = takeOverStale(file, raw);
        if (took !== true) {
          if (took === 'gate' && Date.now() >= deadline) return { problem: QL_BUSY(file, wait) }; // a gate that stands is not waited for forever
          sleepSync(2 + Math.floor(Math.random() * 8)); // another taker is inside the gate
        }
        continue; // either way the next round reads the lock again
      }
    }
    if (Date.now() >= deadline) return { problem: QL_BUSY(file, wait) };
    sleepSync(5 + Math.floor(Math.random() * 20));
  }
}

function dropQueueLock(held) {
  try {
    if (fs.readFileSync(held.file, 'utf8').includes(held.token)) fs.rmSync(held.file, { force: true });
  } catch {
    /* gone, or taken over after this process stood still for longer than the stale bound */
  }
}

// What `a` and `b` hold is the same, whatever the order of keys; absent and null are the same.
function canon(v) {
  if (Array.isArray(v)) return v.map(canon);
  if (isObj(v)) return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])]));
  return v;
}
const sameJson = (a, b) => JSON.stringify(canon(a === undefined ? null : a)) === JSON.stringify(canon(b === undefined ? null : b));

// The runner's write. Under the queue lock: re-reads and re-validates the file, changes only `state` and `runner` of the tasks
// named in `updates` ({ <id>: { state?, runner? } }; `runner` replaces the whole object), and writes atomically. Everything
// else is compared with `known` (the queue document this run read, or the `doc` its last write returned):
//   - a task that is new, or whose owner fields (title, text, from) or owner state (queued, hold) changed, is held: state `hold`,
//     reason H-1 (the owner may edit the file, but not a task a run is working with);
//   - what only the runner writes is undone and the task held with H-1: a state that is not an owner state, any change of a
//     `runner` object, and (for a task the update does not replace) the state and runner of the task itself;
//   - a task of `known` that is gone from the file is put back from `known`, on hold, reason H-2; a task the run knew in an end
//     state (done, merged, failed, waiting) comes back exactly as the run knew it, not on hold, and is still listed in `held`.
// A file that fails validation is left alone. A bad update is a bug of the caller and throws.
// -> { held: [ids held or restored by this call], problem: null | <text>, doc: the document as written }
//    `held` is an array of ids; `held.entries` (not enumerable) is [{ id, why }] with what was held or undone and why.
function writeQueue(root, known, updates, opts = {}) {
  const file = queuePath(root);
  const knownTasks = Array.isArray(known) ? known : isObj(known) && Array.isArray(known.tasks) ? known.tasks : null;
  if (!knownTasks) throw new TypeError('writeQueue: known must be the queue document this run read or wrote last');
  if (!isObj(updates)) throw new TypeError('writeQueue: updates must be an object { <id>: { state?, runner? } }');
  const clean = {};
  for (const id of Object.keys(updates)) {
    const u = updates[id];
    if (!isObj(u) || Object.keys(u).some((k) => k !== 'state' && k !== 'runner')) throw new TypeError(`writeQueue: the update of ${id} may hold only state and runner`);
    if (u.state !== undefined && !TASK_STATES.includes(u.state)) throw new TypeError(`writeQueue: the update of ${id} has state ${show(u.state)}`);
    const runner = u.runner === undefined ? undefined : cleanRunner(u.runner);
    const what = runner === undefined ? null : runnerProblem(runner, id);
    if (what) throw new TypeError(`writeQueue: the runner of ${id} is not in the runner's format (${what})`);
    clean[id] = { state: u.state, runner };
  }
  if (!fs.existsSync(unattendedDir(root))) return { held: withEntries([], []), problem: `${file}: the queue file is missing`, doc: null };
  const got = takeQueueLock(root, opts);
  if (got.problem) return { held: withEntries([], []), problem: `${file}: ${got.problem}`, doc: null };
  try {
    return writeLocked(root, file, knownTasks, clean, opts);
  } finally {
    dropQueueLock(got);
  }
}

function withEntries(ids, entries) {
  Object.defineProperty(ids, 'entries', { value: entries, enumerable: false });
  return ids;
}

function writeLocked(root, file, knownTasks, clean, opts) {
  const cur = readQueue(root);
  if (cur.missing) return { held: withEntries([], []), problem: `${file}: the queue file is missing`, doc: null };
  if (cur.problem) return { held: withEntries([], []), problem: cur.problem, doc: null };
  const doc = cur.doc;
  const before = JSON.stringify(doc);
  const nowMs = toMs(opts.now);
  const iso = new Date(nowMs).toISOString();
  const knownList = knownTasks.filter(isObj);
  const knownById = new Map(knownList.map((t) => [t.id, t]));

  const entries = [];
  const hold = (t, runner, why, text = H_1(iso)) => {
    t.state = 'hold';
    t.runner = { ...(runner || { v: 1, step: 'prepare', round: 1 }), reason: text, updated: iso };
    const e = entries.find((x) => x.id === t.id);
    if (e) e.why = `${e.why}; ${why}`;
    else entries.push({ id: t.id, why });
  };

  // a task of `known` that is gone from the file comes back where it was, on hold
  const present = new Set(doc.tasks.map((t) => t.id));
  knownList.forEach((was, i) => {
    if (present.has(was.id)) return;
    const back = { id: was.id, title: was.title, text: was.text };
    if ('from' in was) back.from = was.from;
    back.state = was.state;
    if (was.runner !== undefined) back.runner = JSON.parse(JSON.stringify(was.runner));
    doc.tasks.splice(Math.min(i, doc.tasks.length), 0, back);
    const own = clean[was.id];
    if (END_STATES.includes(was.state) && !own) {
      // a finished task the owner tidied away mid-run comes back as the run knew it (state, reason, runner data), not on hold
      entries.push({ id: was.id, why: 'removed from the queue file during the run' });
      return;
    }
    hold(back, own && own.runner !== undefined ? own.runner : back.runner, 'removed from the queue file during the run', H_2(iso));
  });

  for (const t of doc.tasks) {
    const upd = Object.prototype.hasOwnProperty.call(clean, t.id) ? clean[t.id] : null;
    const was = knownById.get(t.id);
    if (!was) {
      hold(t, null, 'added during the run'); // a task nobody told this run about: its runner data, if any, is not trusted
      continue;
    }
    if (entries.some((e) => e.id === t.id)) continue; // restored above
    const why = [];
    // what only the runner writes: the file must still say what this run knows (the parts an update replaces are replaced below)
    const runnerForged = !sameJson(was.runner, t.runner) && !(upd && upd.runner !== undefined);
    if (runnerForged) {
      why.push('runner data changed');
      if (was.runner === undefined) delete t.runner;
      else t.runner = JSON.parse(JSON.stringify(was.runner));
    }
    if (t.state !== was.state && !OWNER_STATES.includes(t.state) && !(upd && upd.state !== undefined)) {
      why.push(`state changed to ${t.state} (this run knew ${was.state})`);
      t.state = was.state;
    }
    if (was.title !== t.title || was.text !== t.text || (was.from ?? null) !== (t.from ?? null)) why.push('title, text or from changed');
    else if (!upd && OWNER_STATES.includes(t.state) && was.state !== t.state) why.push(`state changed to ${t.state} (this run knew ${was.state})`);
    if (why.length) {
      hold(t, upd && upd.runner !== undefined ? upd.runner : t.runner, why.join('; '));
    } else if (upd) {
      if (upd.state !== undefined) t.state = upd.state;
      if (upd.runner !== undefined) t.runner = upd.runner;
    }
  }

  const after = JSON.stringify(doc);
  const problem = validateQueue(JSON.parse(after), file);
  if (problem) throw new Error(`writeQueue: refused to write an invalid queue: ${problem}`);
  if (after !== before) writeFileRetry(file, `${JSON.stringify(doc, null, 2)}\n`);
  return { held: withEntries(entries.map((e) => e.id), entries), problem: null, doc: JSON.parse(after) };
}

// `add`: appends {id, title, text, from?, state: "queued"} to the queue (made with U and U/.gitignore when missing), under the
// queue lock.
// -> { ok: true, id, queued, created, line } | { ok: false, code: 'lock' (text U-11) | 'queue' (the existing file is invalid:
// text is its Q-text) | 'task' (the new entry fails Q-3..Q-7, Q-4 for a used id, Q-11: text is the Q-text) | 'busy' (the queue
// lock could not be taken in time), text }
// opts: { now, maxRunMinutes } (the lock's age rule).
function addTask(root, input, opts = {}) {
  const file = queuePath(root);
  const lock = lockState(root, opts);
  if (!lock.free && !lock.stale) return { ok: false, code: 'lock', text: U_11(lock.pid, lock.started) };
  // U is made for the queue lock; a refused add takes it away again when this call made it and nothing else is in it
  const dir = unattendedDir(root);
  const parent = path.dirname(dir);
  const madeParent = !fs.existsSync(parent);
  const madeDir = !fs.existsSync(dir);
  fs.mkdirSync(dir, { recursive: true });
  const got = takeQueueLock(root, opts);
  let result;
  try {
    if (got.problem) result = { ok: false, code: 'busy', text: `unattended: ${got.problem}; try again.` };
    else result = addLocked(root, file, input);
  } finally {
    if (!got.problem) dropQueueLock(got);
  }
  if (!result.ok) {
    for (const [made, d] of [[madeDir, dir], [madeParent, parent]]) {
      if (!made) continue;
      try {
        fs.rmdirSync(d);
      } catch {
        /* not empty: another command works there */
      }
    }
  }
  return result;
}

function addLocked(root, file, input) {
  const cur = readQueue(root);
  if (cur.problem) return { ok: false, code: 'queue', text: cur.problem };
  const doc = cur.doc || { v: 1, tasks: [] };
  const o = isObj(input) ? input : {};
  const task = { id: o.id, title: o.title, text: o.text };
  if (o.from !== undefined) task.from = o.from;
  task.state = 'queued';
  doc.tasks.push(task);
  const problem = validateQueue(doc, file);
  if (problem) return { ok: false, code: 'task', text: problem };
  ensureDir(root);
  writeFileRetry(file, `${JSON.stringify(doc, null, 2)}\n`);
  const queued = doc.tasks.filter((t) => t.state === 'queued').length;
  return { ok: true, id: task.id, queued, created: Boolean(cur.missing), line: `added ${task.id} to ${file} (queued; ${queued} tasks queued)` };
}

// Removes run directories (U/runs/<R>) beyond the newest `keep`; only names that are a run id, only real directories.
// -> the removed names. Never throws.
function pruneRuns(root, keep = KEEP_RUNS) {
  const dir = path.join(unattendedDir(root), 'runs');
  let names;
  try {
    names = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.isSymbolicLink() && RUN_ID_RE.test(e.name)).map((e) => e.name);
  } catch {
    return [];
  }
  const removed = [];
  for (const name of names.sort().reverse().slice(Math.max(0, keep))) {
    try {
      fs.rmSync(path.join(dir, name), { recursive: true, force: true });
      removed.push(name);
    } catch {
      /* stays until the next run */
    }
  }
  return removed;
}

// ---------------------------------------------------------------------------------------------------------------------
// The lock

function parseLock(text) {
  try {
    const j = JSON.parse(text);
    const ok = isObj(j) && Number.isInteger(j.pid) && j.pid > 0 && typeof j.started === 'string' && Number.isFinite(Date.parse(j.started)) && typeof j.host === 'string';
    return ok ? j : null;
  } catch {
    return null;
  }
}

// The state of the lock file without taking it. opts: { now, maxRunMinutes (default 240) }.
// -> { free: true } | { free: false, stale, unreadable, pid, started, host, run, raw, old }; pid and started are "?" when unreadable.
// A lock of this host whose process is alive is never stale by age alone (a computer that slept inside a run is still in it):
// it is stale when the process is gone or `started` is before the last boot. `old` is true for a live one older than
// maxRunMinutes + 30 minutes (a reused process id is possible; U-8 says so). A lock that cannot be parsed or names another host
// cannot be judged by its process: it is stale when the file is older than UNREADABLE_LOCK_MS (unreadable) or
// maxRunMinutes + 30 minutes (another host: a run there ends by then), by the file time on the real clock, and live before that.
function lockState(root, opts = {}) {
  const file = lockPath(root);
  const limit = ((Number(opts.maxRunMinutes) || 240) + 30) * 60000;
  let raw;
  let ageMs = 0;
  try {
    raw = fs.readFileSync(file, 'utf8');
    ageMs = Date.now() - fs.statSync(file).mtimeMs;
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return { free: true };
    return { free: false, stale: false, unreadable: true, pid: '?', started: '?', host: '?', run: null, raw: null };
  }
  const lock = parseLock(raw);
  if (!lock) return { free: false, stale: ageMs > UNREADABLE_LOCK_MS, unreadable: true, pid: '?', started: '?', host: '?', run: null, raw };
  const info = { free: false, unreadable: false, pid: lock.pid, started: lock.started, host: lock.host, run: lock.run ?? null, raw };
  if (lock.host !== os.hostname()) return { ...info, stale: ageMs > limit };
  const startedMs = Date.parse(lock.started);
  const bootMs = Date.now() - os.uptime() * 1000; // the real clock: `now` of a test says nothing about the machine's boot
  const stale = !isAlive(lock.pid) || startedMs < bootMs;
  return { ...info, stale, old: !stale && toMs(opts.now) - startedMs > limit };
}

function tryCreate(file, lock) {
  let fd;
  try {
    fd = fs.openSync(file, 'wx');
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  }
  try {
    fs.writeSync(fd, `${JSON.stringify(lock)}\n`);
  } catch (e) {
    try {
      fs.closeSync(fd);
    } catch {
      /* ignore */
    }
    fs.rmSync(file, { force: true });
    throw e;
  }
  fs.closeSync(fd);
  return true;
}

// Takes U/run.lock. opts: { run (the <R> id), maxRunMinutes (default 240), now }.
// -> { ok: true, lock: { pid, started, host, run } } | { ok: false, text: U-8, pid, started }
function acquireLock(root, opts = {}) {
  ensureDir(root);
  const file = lockPath(root);
  const lock = { pid: process.pid, started: new Date(toMs(opts.now)).toISOString(), host: os.hostname(), run: opts.run ?? null };
  const refused = (st) => {
    const [pid, started] = st.free ? ['?', '?'] : [st.pid, st.started];
    return { ok: false, text: st.old ? `${U_8(pid, started)} ${U_8_OLD(file)}` : U_8(pid, started), pid, started };
  };
  // A stale lock is taken over by takeOverStale (under its gate, removed only when it is still the lock that was judged stale, then
  // the exclusive create); a taker that did not remove it reads the lock again, so two takers never both end up holding it.
  let gated = false;
  for (let i = 0; i < 50; i++) {
    try {
      if (tryCreate(file, lock)) return { ok: true, lock };
    } catch (e) {
      if (!TRANSIENT.includes(e.code)) throw e;
      sleepSync(5 + Math.floor(Math.random() * 20)); // Windows: a file another process has just removed refuses to be created for a moment
      continue;
    }
    const st = lockState(root, opts);
    if (st.free) continue;
    if (!st.stale) return refused(st);
    const took = takeOverStale(file, st.raw);
    gated = took === 'gate';
    if (took !== true) sleepSync(2 + Math.floor(Math.random() * 8)); // another taker is inside the gate
  }
  // the lock is stale but a gate has stood for all the rounds: not a live run, and the text does not say so
  if (gated) {
    const st = lockState(root, opts);
    return { ok: false, text: U_8_GATE(`${file}.takeover`), pid: st.free ? '?' : st.pid, started: st.free ? '?' : st.started };
  }
  return refused(lockState(root, opts));
}

// Removes the lock when this process holds it. -> true when removed.
function releaseLock(root) {
  const file = lockPath(root);
  let lock;
  try {
    lock = parseLock(fs.readFileSync(file, 'utf8'));
  } catch {
    return false;
  }
  if (!lock || lock.pid !== process.pid || lock.host !== os.hostname()) return false;
  try {
    fs.rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The pause file {until, reason, source, run, task, step}

function pauseProblem(p, file) {
  if (!isObj(p) || typeof p.until !== 'string' || !Number.isFinite(Date.parse(p.until)) || typeof p.reason !== 'string') {
    return `${file}: expected {"until": <ISO time>, "reason": <text>, "source", "run", "task", "step"}`;
  }
  for (const k of ['source', 'run', 'task', 'step']) {
    if (p[k] !== undefined && p[k] !== null && typeof p[k] !== 'string') return `${file}: ${k}: expected a string or null`;
  }
  return null;
}

// -> { missing: true } | { problem } | { pause, active } (active: `until` is in the future). Never writes or removes.
// A file that cannot be read is a problem, not "no pause": the caller treats it as a pause until the owner deletes it.
function readPause(root, opts = {}) {
  const file = pausePath(root);
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return { missing: true };
    return { problem: `${file}: not JSON (${lineOf(e.message, 200)})` };
  }
  let pause;
  try {
    pause = JSON.parse(decodeUtf8(buf));
  } catch (e) {
    return { problem: `${file}: not JSON (${lineOf(e.message, 200)})` };
  }
  const problem = pauseProblem(pause, file);
  if (problem) return { problem };
  return { pause, active: Date.parse(pause.until) > toMs(opts.now) };
}

// Writes U/pause.json atomically. `until` is an ISO string, a Date or milliseconds; source is "resetsAt" or "pauseMinutes".
// -> the object written.
function writePause(root, pause) {
  const o = isObj(pause) ? pause : {};
  const untilMs = toMs(o.until);
  if (o.until === undefined || !Number.isFinite(untilMs)) throw new TypeError('writePause: until is not a time');
  if (o.source !== 'resetsAt' && o.source !== 'pauseMinutes') throw new TypeError(`writePause: source must be "resetsAt" or "pauseMinutes", got ${show(o.source)}`);
  const out = {
    until: new Date(untilMs).toISOString(),
    reason: lineOf(o.reason ?? ''),
    source: o.source,
    run: o.run ?? null,
    task: o.task ?? null,
    step: o.step ?? null,
  };
  ensureDir(root);
  atomicWrite(pausePath(root), `${JSON.stringify(out, null, 2)}\n`);
  return out;
}

// Removes U/pause.json. -> true when a file was removed.
function clearPause(root) {
  try {
    fs.unlinkSync(pausePath(root));
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  unattendedDir,
  queuePath,
  readQueue,
  validateQueue,
  writeQueue,
  addTask,
  acquireLock,
  releaseLock,
  readPause,
  writePause,
  clearPause,
  reportPath,
  fence,
  ID_RE,
  TASK_STATES,
  OWNER_STATES,
  // beyond the spec's export list (see the report): the lock state for `status` and `add`, the run-directory retention,
  // control-character removal for texts printed or stored
  lockState,
  pruneRuns,
  stripControl,
};
