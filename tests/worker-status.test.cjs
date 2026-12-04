'use strict';
// The status hooks of the worker protocol (0.21.0, design 6b): worker-status.cjs and the folded steps of context-guard.cjs,
// session-start.cjs and ledger.cjs end. The tests run the hook scripts as child processes against a COPY of scripts/ (so the
// copy can hold a stub lib/workers.cjs while the store package is not there yet; once scripts/lib/workers.cjs exists the real
// one is copied and used). Registrations and status files are written directly from the contract field lists.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');
const C = require('../scripts/lib/hosts/contract.cjs');

const SCRIPTS = path.join(__dirname, '..', 'scripts');
const HOOKS_JSON = path.join(__dirname, '..', 'hooks', 'hooks.json');
const REAL_WORKERS = path.join(SCRIPTS, 'lib', 'workers.cjs');
const made = [];
process.on('exit', () => {
  for (const d of made) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* still open for a moment */
    }
  }
});

// A faithful subset of the workers.cjs API (contract API.workers), file based, for the copy of scripts/ when the real
// module is absent. No `${` inside: the source is a raw template.
const STUB_WORKERS = String.raw`'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const C = require('./hosts/contract.cjs');
const tmp = require('./tmp.cjs');
const dir = () => path.join(tmp.tmpDir(), C.WORKERS_DIR);
const P = (kind, id) => path.join(dir(), C.fileName(kind, id));
const rj = (f) => { try { const o = JSON.parse(fs.readFileSync(f, 'utf8')); return o && o.v === 1 ? o : null; } catch { return null; } };
const wj = (f, o) => { try { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(Object.assign({ v: 1 }, o))); return true; } catch { return false; } };
const readRegistration = (u) => rj(P('reg', u));
const readStatus = (u) => rj(P('status', u));
const listRegs = () => { try { return fs.readdirSync(dir()).filter((n) => n.endsWith('.reg.json')).map((n) => rj(path.join(dir(), n))).filter(Boolean); } catch { return []; } };
function lookup(o) {
  if (!fs.existsSync(dir())) return null;
  const env = o.env || process.env;
  if (o.sessionId) {
    for (const reg of listRegs()) {
      const st = readStatus(reg.uuid);
      if (reg.uuid === o.sessionId || (st && st.session_id === o.sessionId)) return { uuid: reg.uuid, reg };
    }
  }
  if (o.claudePid) {
    const m = rj(path.join(dir(), C.fileName('pidmap', o.claudePid)));
    const reg = m && readRegistration(m.uuid);
    if (reg) return { uuid: reg.uuid, reg };
  }
  if (env.GHORC_WORKER_UUID) {
    const reg = readRegistration(env.GHORC_WORKER_UUID);
    if (reg) return { uuid: reg.uuid, reg };
  }
  return null;
}
function setState(uuid, state, fields, now) {
  const reg = readRegistration(uuid);
  if (!reg) return null;
  const cur = readStatus(uuid) || {};
  const f = fields || {};
  const base = { uuid, name: reg.name, state: '', ts: 0, event: 'lead', detail: '', waiting_for: '', claude_pid: null, session_id: '', transcript: '', prompt_count: 0, last_prompt_hash: '', report_line: '', last_message: '', stop_hook_active: false, warnings: [] };
  const o = Object.assign(base, cur, f, { state: state, ts: now === undefined ? Date.now() : now, event: f.event || 'lead', name: reg.name, uuid: uuid });
  o.warnings = (o.warnings || []).slice(-C.LIMITS.warnings);
  o.last_message = C.cleanText(o.last_message, C.LIMITS.lastMessage);
  const out = {};
  for (const k of C.STATUS_FIELDS) if (k !== 'v') out[k] = o[k];
  return wj(P('status', uuid), out) ? out : null;
}
const ignoreEvent = (st, now) => Boolean(st && C.STORED_TERMINAL.includes(st.state) && (now === undefined ? Date.now() : now) - st.ts > C.TIMING.terminalIgnoreMs);
const readStop = (u) => rj(P('stop', u));
const promptHash = (t) => crypto.createHash('sha1').update(String(t).slice(0, C.LIMITS.promptHashChars)).digest('hex');
function writePidMap(pid, o) { return wj(path.join(dir(), C.fileName('pidmap', pid)), { uuid: o.uuid, session_id: o.session_id }); }
const claudePid = (o) => { const n = Number((o && o.env || process.env).CLAUDE_PID); return Number.isInteger(n) && n > 0 ? n : null; };
function quietFor(st, now) {
  let m = 0;
  try { m = fs.statSync(st.transcript).mtimeMs; } catch { /* no transcript */ }
  return (now === undefined ? Date.now() : now) - Math.max(st.ts || 0, m);
}
function freshResult(reg) {
  try {
    const st = fs.statSync(reg.report);
    if (st.mtimeMs < Math.max(reg.spawned_at || 0, reg.last_send_at || 0)) return null;
    const lines = fs.readFileSync(reg.report, 'utf8').split(/\r?\n/).map((l) => l.replace(/^[\s>*_\x60#-]+|[\s*_\x60]+$/g, '')).filter(Boolean);
    const line = lines[lines.length - 1];
    const n = reg.name.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&');
    const re = new RegExp('^(?:DONE ' + n + '(?:\\s.*)?|BLOCKED ' + n + '(?:[:\\s].*)?|HANDOFF ' + n + '(?:\\s.*)?|VERDICT (?:ACCEPT_WITH_NOTES|ACCEPT|CHANGES_REQUIRED|BLOCKED)(?:\\s.*)?)$');
    return line && re.test(line) ? { line: line, mtimeMs: st.mtimeMs } : null;
  } catch { return null; }
}
module.exports = { readRegistration, readStatus, lookup, setState, ignoreEvent, readStop, promptHash, writePidMap, claudePid, quietFor, freshResult };
`;

// ---- sandbox ---------------------------------------------------------------------------------------------------------------

const copies = new Map();
// A copy of scripts/ with lib/workers.cjs: 'real' (the real one when it exists, else the stub), 'throw' (a module that throws
// on load) or 'none' (no module at all).
function plugin(kind = 'real') {
  if (copies.has(kind)) return copies.get(kind);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-wsplugin-'));
  made.push(base);
  const dest = path.join(base, 'scripts');
  fs.cpSync(SCRIPTS, dest, { recursive: true });
  const file = path.join(dest, 'lib', 'workers.cjs');
  if (kind === 'throw') fs.writeFileSync(file, "throw new Error('broken store');\n");
  else if (kind === 'none') fs.rmSync(file, { force: true });
  else if (!fs.existsSync(REAL_WORKERS)) fs.writeFileSync(file, STUB_WORKERS);
  copies.set(kind, dest);
  return dest;
}

let counter = 0;
function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-ws-'));
  made.push(dir);
  const sb = {
    dir,
    tmp: path.join(dir, 'tmp'),
    root: path.join(dir, 'proj'),
    bare: path.join(dir, 'bare'),
    W: path.join(dir, 'tmp', C.WORKERS_DIR),
    transcript: path.join(dir, 't.jsonl'),
  };
  fs.mkdirSync(sb.W, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(sb.root, '.claude', 'ghorc-out'), { recursive: true });
  fs.writeFileSync(path.join(sb.root, '.claude', 'ghorc.json'), '{}');
  fs.mkdirSync(sb.bare, { recursive: true });
  process.env.GHORC_TMP = sb.tmp; // for the in-process calls
  process.env.GHORC_HOME = path.join(dir, 'home');
  process.env.GHORC_USER_FILE = path.join(dir, 'user.json');
  return sb;
}

// F3: a pid map counts only for the process that wrote it, so these tests need a process that really lives.
const kids = [];
process.on('exit', () => { for (const k of kids) { try { k.kill(); } catch { /* gone */ } } });
function livePid() {
  const k = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });
  k.unref();
  kids.push(k);
  return k.pid;
}
const startOf = (pid) => String(require('../scripts/lib/workers.cjs').processId(pid).start);

// The hook runs as a child process, so the exec seam of processId cannot be reached from here. On Windows the identity read is
// a PowerShell CIM call, which took longer than its timeout on a loaded CI runner and left the pid map without a start time.
// A preload answers that one call (a live pid has a fixed start, a dead pid no answer); other child calls run as usual.
const FAKE_START = (pid) => `638000000${String(pid).padStart(9, '0')}`;
const FAKE_PRELOAD = `
const cp = require('node:child_process');
const real = cp.execFileSync;
cp.execFileSync = function (program, args, ...rest) {
  const m = /ProcessId=([0-9]+)[^]*CreationDate/.exec(String((args || [])[(args || []).length - 1] || ''));
  if (!m) return real.call(this, program, args, ...rest);
  const pid = Number(m[1]);
  try { process.kill(pid, 0); } catch (e) { if (e.code !== 'EPERM') return ''; }
  return '638000000' + String(pid).padStart(9, '0') + '|C:/fake/node.exe|node.exe';
};
`;
function fakeIdentityEnv(sb) {
  if (process.platform !== 'win32') return {};
  const file = path.join(sb.dir, 'fake-identity.cjs');
  fs.writeFileSync(file, FAKE_PRELOAD);
  return { NODE_OPTIONS: `--require "${file.split(path.sep).join('/')}"` };
}

function childEnv(sb, extra = {}) {
  return {
    ...process.env,
    CLAUDE_PROJECT_DIR: '', GHORC_ROLE: '', GHORC_WORKER_UUID: '', CLAUDE_PID: '', GHORC_PROFILE: '',
    HC_TERMINAL_ID: '', HERDR_ENV: '', HERDR_PANE_ID: '', HERDR_WORKSPACE_ID: '', HERDR_TAB_ID: '', HERDR_BIN_PATH: '',
    GHORC_TMP: sb.tmp, GHORC_HOME: path.join(sb.dir, 'home'), GHORC_USER_FILE: path.join(sb.dir, 'user.json'),
    GHORC_NO_AUTOSTART: '1', GHORC_TOOL_TIMEOUT_MS: '30000', GHORC_HOOK_GIT_TIMEOUT_MS: '15000',
    ...extra,
  };
}

// Runs a hook script of the copy with the payload on stdin.
function hook(sb, script, input, { env = {}, args = [], kind = 'real' } = {}) {
  const r = spawnSync(process.execPath, [path.join(plugin(kind), script), ...args], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    env: childEnv(sb, env),
    cwd: sb.root,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function uuidOf(n) {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}
// A registration (REG_FIELDS) written straight from the contract.
function register(sb, n, over = {}) {
  const uuid = uuidOf(n);
  const name = over.name || `pkg-w${n}`;
  const reg = {
    v: 1, uuid, name, role: 'worker', lead_session: 'lead-session-1', lead_pid: 1, root: sb.root, cwd: sb.root,
    report: C.reportPathFor(sb.root, name), brief: path.join(sb.root, '.claude', 'ghorc-out', `${name}-brief.md`),
    host: 'herdr', claude_argv: ['claude'], spawned_at: Date.now() - 600000, last_send_at: 0, start_s: 90,
    fileModeEnd: 'exit', profile: false, clone: null, ...over,
  };
  const ordered = {};
  for (const k of C.REG_FIELDS) ordered[k] = reg[k];
  fs.writeFileSync(path.join(sb.W, C.fileName('reg', uuid)), JSON.stringify(ordered));
  return reg;
}
function putStatus(sb, reg, fields = {}) {
  const st = {
    v: 1, uuid: reg.uuid, name: reg.name, state: 'idle', ts: Date.now() - 1000, event: 'Stop', detail: '', waiting_for: '', claude_pid: null,
    session_id: reg.uuid, transcript: sb.transcript, prompt_count: 1, last_prompt_hash: '', report_line: '', last_message: '', stop_hook_active: false,
    warnings: [], ...fields,
  };
  fs.writeFileSync(path.join(sb.W, C.fileName('status', reg.uuid)), JSON.stringify(st));
  return st;
}
const statusFile = (sb, reg) => path.join(sb.W, C.fileName('status', reg.uuid));
const readStatus = (sb, reg) => {
  try {
    return JSON.parse(fs.readFileSync(statusFile(sb, reg), 'utf8'));
  } catch {
    return null;
  }
};
const rawStatus = (sb, reg) => {
  try {
    return fs.readFileSync(statusFile(sb, reg), 'utf8');
  } catch {
    return null;
  }
};
function putReport(reg, text, mtimeMs) {
  fs.mkdirSync(path.dirname(reg.report), { recursive: true });
  fs.writeFileSync(reg.report, text);
  if (mtimeMs) fs.utimesSync(reg.report, new Date(mtimeMs), new Date(mtimeMs));
}
function payload(sb, reg, event, extra = {}) {
  return { session_id: reg.uuid, hook_event_name: event, cwd: sb.root, transcript_path: sb.transcript, ...extra };
}
const cg = (sb, reg, event, extra, opts) => hook(sb, 'context-guard.cjs', payload(sb, reg, event, extra), opts);
const ws = (sb, reg, event, extra, opts) => hook(sb, 'worker-status.cjs', payload(sb, reg, event, extra), opts);
// a hook that is not a status writer may still print its own lines (a lead-like session gets context-guard's notes): these
// calls only have to exit 0 and never deny
const ok = (r, why = '') => {
  assert.equal(r.code, 0, `${why} exit ${r.err}`);
  assert.ok(!r.out.includes('permissionDecision'), `${why} no decision`);
};
const silent = (r, why = '') => {
  assert.equal(r.code, 0, `${why} exit ${r.err}`);
  assert.equal(r.out, '', `${why} stdout`);
};

// ---- the folded steps: state per event (design 6b) -------------------------------------------------------------------------

test('UserPromptSubmit: working, prompt_count + 1, last_prompt_hash of the first 500 characters', () => {
  const sb = sandbox();
  const reg = register(sb, 1);
  putStatus(sb, reg, { state: 'idle', prompt_count: 2 });
  const text = 'x'.repeat(700);
  ok(cg(sb, reg, 'UserPromptSubmit', { prompt: text }));
  const st = readStatus(sb, reg);
  assert.equal(st.state, 'working');
  assert.equal(st.event, 'UserPromptSubmit');
  assert.equal(st.prompt_count, 3);
  assert.equal(st.last_prompt_hash, require('node:crypto').createHash('sha1').update('x'.repeat(C.LIMITS.promptHashChars)).digest('hex'));
  assert.equal(st.v, 1);
  assert.equal(st.name, reg.name);
  assert.ok(Math.abs(st.ts - Date.now()) < 60000);
});

test('P-F7 clear-chain: after /clear a tmux worker without launcher env is found through the pid map, then by its new session id', () => {
  const sb = sandbox();
  const reg = register(sb, 1, { host: 'tmux' });
  const pid = livePid();
  const env = { CLAUDE_PID: String(pid), ...fakeIdentityEnv(sb) }; // no GHORC_WORKER_UUID, no GHORC_ROLE
  ok(hook(sb, 'session-start.cjs', payload(sb, reg, 'SessionStart', { source: 'startup' }), { env }));
  let st = readStatus(sb, reg);
  assert.equal(st.state, 'starting');
  assert.equal(st.claude_pid, pid);
  assert.equal(st.session_id, reg.uuid);
  const map = JSON.parse(fs.readFileSync(path.join(sb.W, C.fileName('pidmap', pid)), 'utf8'));
  assert.deepEqual([map.uuid, map.session_id], [reg.uuid, reg.uuid]);
  assert.equal(map.claude_start, process.platform === 'win32' ? FAKE_START(pid) : startOf(pid), 'the map carries the start time of the claude process');
  // /clear: a new session id; only the pid map can find the registration
  const cleared = { session_id: 'sess-after-clear', hook_event_name: 'SessionStart', source: 'clear', cwd: sb.root, transcript_path: sb.transcript };
  hook(sb, 'session-start.cjs', cleared, { env });
  st = readStatus(sb, reg);
  assert.equal(st.state, 'idle');
  assert.equal(st.detail, 'cleared');
  assert.equal(st.session_id, 'sess-after-clear');
  assert.equal(JSON.parse(fs.readFileSync(path.join(sb.W, C.fileName('pidmap', pid)), 'utf8')).session_id, 'sess-after-clear');
  // the next event carries no pid at all: the new session id is the key now
  cg(sb, { ...reg, uuid: reg.uuid }, 'UserPromptSubmit', { session_id: 'sess-after-clear', prompt: 'next' });
  assert.equal(readStatus(sb, reg).state, 'working');
});

test('A-01 lookup chain: session id, then the pid map, then GHORC_WORKER_UUID', () => {
  const sb = sandbox();
  const reg = register(sb, 1);
  putStatus(sb, reg, { state: 'idle', session_id: 'old-session' });
  // third link: only the environment names the worker
  cg(sb, reg, 'UserPromptSubmit', { session_id: 'unknown-session', prompt: 'a' }, { env: { GHORC_WORKER_UUID: reg.uuid } });
  assert.equal(readStatus(sb, reg).state, 'working');
  // first link: the status holds the session id
  putStatus(sb, reg, { state: 'idle', session_id: 'known-session' });
  cg(sb, reg, 'UserPromptSubmit', { session_id: 'known-session', prompt: 'b' });
  assert.equal(readStatus(sb, reg).state, 'working');
  // second link: the pid map
  putStatus(sb, reg, { state: 'idle', session_id: 'other' });
  const p777 = livePid();
  fs.writeFileSync(path.join(sb.W, C.fileName('pidmap', p777)), JSON.stringify({ v: 1, uuid: reg.uuid, session_id: 'other', claude_start: startOf(p777) }));
  cg(sb, reg, 'UserPromptSubmit', { session_id: 'unknown-session', prompt: 'c' }, { env: { CLAUDE_PID: String(p777) } });
  assert.equal(readStatus(sb, reg).state, 'working');
  // no link: an ordinary session changes nothing
  putStatus(sb, reg, { state: 'idle', session_id: 'other' });
  const before = rawStatus(sb, reg);
  ok(cg(sb, reg, 'UserPromptSubmit', { session_id: 'stranger', prompt: 'd' }));
  assert.equal(rawStatus(sb, reg), before);
});

test('P-F8 no-claude-pid: without CLAUDE_PID a worker session finds its pid by the ancestor walk; an ordinary session never walks', () => {
  const sb = sandbox();
  const reg = register(sb, 1);
  putStatus(sb, reg, { state: 'idle', session_id: 'old' });
  const live = livePid();
  fs.writeFileSync(path.join(sb.W, C.fileName('pidmap', live)), JSON.stringify({ v: 1, uuid: reg.uuid, session_id: 'old', claude_start: startOf(live) }));
  const mod = require(path.join(plugin(), 'lib', 'workers.cjs'));
  let walks = 0;
  const workers = { ...mod, claudePid: () => { walks++; return live; } };
  const step = require(path.join(plugin(), 'worker-status.cjs')).step;
  const input = payload(sb, reg, 'UserPromptSubmit', { session_id: 'new-session', prompt: 'p' });
  // an ordinary session (no role): PreToolUse and UserPromptSubmit stay cheap, no walk
  assert.equal(step(input, { env: { GHORC_ROLE: '' }, workers }), null);
  assert.equal(walks, 0);
  assert.equal(readStatus(sb, reg).state, 'idle');
  // a session that says it is a worker walks once and is found
  assert.equal(step(input, { env: { GHORC_ROLE: 'worker' }, workers }), null);
  assert.equal(walks, 1);
  assert.equal(readStatus(sb, reg).state, 'working');
});

test('B-37 clear-idle: SessionStart with source clear is idle (detail cleared), not starting', () => {
  const sb = sandbox();
  const reg = register(sb, 1);
  putStatus(sb, reg, { state: 'working' });
  ok(hook(sb, 'session-start.cjs', payload(sb, reg, 'SessionStart', { source: 'clear' })));
  const st = readStatus(sb, reg);
  assert.equal(st.state, 'idle');
  assert.equal(st.detail, 'cleared');
  assert.equal(st.event, 'SessionStart');
});

test('SessionStart: resume and fork are starts like a new id; compact is not a start', () => {
  const sb = sandbox();
  const reg = register(sb, 1);
  putStatus(sb, reg, { state: 'idle' });
  const before = rawStatus(sb, reg);
  cg(sb, reg, 'SessionStart', { source: 'compact' }); // context-guard has the compact matcher
  hook(sb, 'session-start.cjs', payload(sb, reg, 'SessionStart', { source: 'compact' }));
  assert.equal(rawStatus(sb, reg), before, 'compaction leaves the state alone');
  for (const source of ['resume', 'startup']) {
    putStatus(sb, reg, { state: 'idle' });
    hook(sb, 'session-start.cjs', payload(sb, reg, 'SessionStart', { source }));
    assert.equal(readStatus(sb, reg).state, 'starting', source);
  }
});

test('session-start prints the same lines for a registered worker and for an ordinary session (no new output line, 299 characters)', () => {
  const a = sandbox();
  const plain = hook(a, 'session-start.cjs', { session_id: uuidOf(1), hook_event_name: 'SessionStart', source: 'startup', cwd: a.root, transcript_path: a.transcript });
  const b = sandbox();
  const reg = register(b, 1);
  const worker = hook(b, 'session-start.cjs', payload(b, reg, 'SessionStart', { source: 'startup' }));
  assert.equal(readStatus(b, reg).state, 'starting');
  assert.equal(worker.code, 0);
  assert.equal(worker.out.replace(/\r/g, ''), plain.out.replace(/\r/g, ''));
  assert.ok(worker.out.length <= 300, `length ${worker.out.length}`);
});

test('B-40 start-pretool: PreToolUse moves starting, blocked, idle and failed to working, and writes nothing while already working', () => {
  const sb = sandbox();
  const reg = register(sb, 1);
  for (const from of C.RESUME_TO_WORKING) {
    putStatus(sb, reg, { state: from, waiting_for: from === 'blocked' ? 'permission' : '', detail: from === 'failed' ? 'error=rate_limit' : '' });
    silent(cg(sb, reg, 'PreToolUse', { tool_name: 'Read', tool_input: { file_path: 'a.txt' } }), from);
    const st = readStatus(sb, reg);
    assert.equal(st.state, 'working', from);
    assert.equal(st.waiting_for, '', from);
    assert.equal(st.detail, '', from);
  }
  putStatus(sb, reg, { state: 'working', ts: Date.now() - 5000 });
  const before = rawStatus(sb, reg);
  silent(cg(sb, reg, 'PreToolUse', { tool_name: 'Read', tool_input: {} }));
  assert.equal(rawStatus(sb, reg), before, 'a tool call while working costs no write');
  // a state that is not in the resume list stays: done, idle-bg
  for (const keep of ['done', 'idle-bg']) {
    putStatus(sb, reg, { state: keep });
    const raw = rawStatus(sb, reg);
    cg(sb, reg, 'PreToolUse', { tool_name: 'Read', tool_input: {} });
    assert.equal(rawStatus(sb, reg), raw, keep);
  }
});

test('B-41 plan-blocked: ExitPlanMode and AskUserQuestion write blocked with the dialog kind, once', () => {
  const sb = sandbox();
  const reg = register(sb, 1);
  putStatus(sb, reg, { state: 'working' });
  cg(sb, reg, 'PreToolUse', { tool_name: 'ExitPlanMode', tool_input: {} });
  let st = readStatus(sb, reg);
  assert.deepEqual([st.state, st.waiting_for], ['blocked', 'plan']);
  const first = st.ts;
  const raw = rawStatus(sb, reg);
  cg(sb, reg, 'PreToolUse', { tool_name: 'ExitPlanMode', tool_input: {} });
  assert.equal(rawStatus(sb, reg), raw, 'the same dialog is not rewritten');
  assert.equal(readStatus(sb, reg).ts, first);
  cg(sb, reg, 'PreToolUse', { tool_name: 'AskUserQuestion', tool_input: {} });
  st = readStatus(sb, reg);
  assert.deepEqual([st.state, st.waiting_for], ['blocked', 'question']);
  for (const t of C.BLOCKING_TOOLS) assert.ok(['ExitPlanMode', 'AskUserQuestion'].includes(t));
});

test('Stop: done with a fresh result line, idle-bg with background tasks, idle otherwise; stop_hook_active and last_message are recorded', () => {
  const sb = sandbox();
  const reg = register(sb, 1, { name: 'pkg-done' });
  putStatus(sb, reg, { state: 'working' });
  putReport(reg, '# report\nsome text\nDONE pkg-done all green\n');
  silent(cg(sb, reg, 'Stop', { last_assistant_message: 'finished', stop_hook_active: true }));
  let st = readStatus(sb, reg);
  assert.equal(st.state, 'done');
  assert.equal(st.report_line, 'DONE pkg-done all green');
  assert.equal(st.last_message, 'finished');
  assert.equal(st.stop_hook_active, true);
  assert.equal(st.event, 'Stop');
  // no result line, nothing in the background
  fs.rmSync(reg.report);
  putStatus(sb, reg, { state: 'working' });
  cg(sb, reg, 'Stop', {});
  st = readStatus(sb, reg);
  assert.equal(st.state, 'idle');
  assert.equal(st.report_line, '');
  assert.equal(st.stop_hook_active, false);
});

test('P-F12 idle-bg: a Stop with a non-empty background_tasks and no result line is idle-bg', () => {
  const sb = sandbox();
  const reg = register(sb, 1);
  putStatus(sb, reg, { state: 'working' });
  cg(sb, reg, 'Stop', { background_tasks: [{ id: 'b1', command: 'npm test' }] });
  assert.equal(readStatus(sb, reg).state, 'idle-bg');
  putStatus(sb, reg, { state: 'working' });
  cg(sb, reg, 'Stop', { background_tasks: [] });
  assert.equal(readStatus(sb, reg).state, 'idle');
});

test('P-F14 bad-result: a malformed last line is idle, not done', () => {
  const sb = sandbox();
  const reg = register(sb, 1, { name: 'pkg-bad' });
  for (const text of ['all done, thanks\n', 'DONE other-name\n', 'DONE pkg-bad\n\ntrailing prose line\n']) {
    putStatus(sb, reg, { state: 'working' });
    putReport(reg, text);
    cg(sb, reg, 'Stop', {});
    const st = readStatus(sb, reg);
    assert.equal(st.state, 'idle', JSON.stringify(text));
    assert.equal(st.report_line, '');
  }
});

test('B-01 stale-report: a result line written before spawned_at or before the last send is not done', () => {
  const sb = sandbox();
  const now = Date.now();
  const reg = register(sb, 1, { name: 'pkg-stale', spawned_at: now - 60000 });
  putStatus(sb, reg, { state: 'working' });
  putReport(reg, 'DONE pkg-stale\n', now - 120000); // older than the spawn
  cg(sb, reg, 'Stop', {});
  assert.equal(readStatus(sb, reg).state, 'idle');
  // fresh against the spawn, but the lead sent a new task after it was written
  const reg2 = register(sb, 2, { name: 'pkg-resent', spawned_at: now - 600000, last_send_at: now - 30000 });
  putStatus(sb, reg2, { state: 'working' });
  putReport(reg2, 'DONE pkg-resent\n', now - 90000);
  cg(sb, reg2, 'Stop', {});
  assert.equal(readStatus(sb, reg2).state, 'idle');
  // at or after both: done
  putReport(reg2, 'DONE pkg-resent\n', now - 1000);
  putStatus(sb, reg2, { state: 'working' });
  cg(sb, reg2, 'Stop', {});
  assert.equal(readStatus(sb, reg2).state, 'done');
});

test('P-F19 abs-report / B-10: the result line is read from the absolute reg.report, wherever the worker runs', () => {
  const sb = sandbox();
  const elsewhere = path.join(sb.dir, 'worktree');
  fs.mkdirSync(elsewhere, { recursive: true });
  const reg = register(sb, 1, { name: 'pkg-abs', cwd: elsewhere });
  assert.ok(path.isAbsolute(reg.report) && !reg.report.startsWith(elsewhere));
  putStatus(sb, reg, { state: 'working' });
  putReport(reg, 'DONE pkg-abs\n');
  hook(sb, 'context-guard.cjs', { ...payload(sb, reg, 'Stop'), cwd: elsewhere });
  assert.equal(readStatus(sb, reg).state, 'done');
});

test('T-F14 last-message: last_message is the Stop payload text, controls stripped, at most 500 characters', () => {
  const sb = sandbox();
  const reg = register(sb, 1);
  putStatus(sb, reg, { state: 'working' });
  const text = `\u001b[31mred\u001b[0m line\u0007\n${'y'.repeat(900)}`;
  cg(sb, reg, 'Stop', { last_assistant_message: text });
  const st = readStatus(sb, reg);
  assert.equal(st.last_message.length, C.LIMITS.lastMessage);
  assert.ok(!/[\u001b\u0007]/.test(st.last_message));
  assert.ok(st.last_message.startsWith('[31mred[0m line'));
});

test('Hc-3 hc-no-osc: an hc worker without any host signal still gets a status file, and its state is never "unknown"', () => {
  const sb = sandbox();
  const reg = register(sb, 1, { host: 'hc' });
  hook(sb, 'session-start.cjs', payload(sb, reg, 'SessionStart', { source: 'startup' }));
  cg(sb, reg, 'UserPromptSubmit', { prompt: 'go' });
  cg(sb, reg, 'Stop', { last_assistant_message: 'ok' });
  const st = readStatus(sb, reg);
  assert.equal(st.state, 'idle');
  assert.ok(C.HOOK_STATES.includes(st.state));
});

test('P-F18 no-env-role: a host that cannot pass env still works, the registration is the role', () => {
  const sb = sandbox();
  const reg = register(sb, 1, { host: 'wezterm' });
  putStatus(sb, reg, { state: 'starting' });
  ok(cg(sb, reg, 'UserPromptSubmit', { prompt: 'x' }, { env: { GHORC_ROLE: '', GHORC_WORKER_UUID: '' } }));
  assert.equal(readStatus(sb, reg).state, 'working');
});

test('W-F24 two-workers: each session id updates only its own registration', () => {
  const sb = sandbox();
  const a = register(sb, 1);
  const b = register(sb, 2);
  putStatus(sb, a, { state: 'idle' });
  putStatus(sb, b, { state: 'idle' });
  const rawB = rawStatus(sb, b);
  cg(sb, a, 'UserPromptSubmit', { prompt: 'for a' });
  assert.equal(readStatus(sb, a).state, 'working');
  assert.equal(rawStatus(sb, b), rawB);
  cg(sb, b, 'Stop', {});
  assert.equal(readStatus(sb, b).state, 'idle');
  assert.equal(readStatus(sb, a).state, 'working');
});

test('W-F21 torn-read: a half-written status file does not break the hook; the next event leaves a valid file', () => {
  const sb = sandbox();
  const reg = register(sb, 1);
  fs.writeFileSync(statusFile(sb, reg), '{"v":1,"uuid":"' + reg.uuid + '","state":"wor');
  ok(cg(sb, reg, 'UserPromptSubmit', { prompt: 'x' }));
  const st = readStatus(sb, reg);
  assert.ok(st, 'valid JSON again');
  assert.equal(st.state, 'working');
});

// ---- the four rare events (worker-status.cjs) --------------------------------------------------------------------------------

test('PermissionRequest is blocked at once with waiting_for permission; W-F5 blocked-file-mode: same on a file-mode host', () => {
  for (const host of ['herdr', 'wt', 'warp']) {
    const sb = sandbox();
    const reg = register(sb, 1, { host });
    putStatus(sb, reg, { state: 'working' });
    silent(ws(sb, reg, 'PermissionRequest', { tool_name: 'Bash' }), host);
    const st = readStatus(sb, reg);
    assert.equal(st.state, 'blocked', host);
    assert.equal(st.waiting_for, 'permission', host);
    assert.equal(st.event, 'PermissionRequest');
  }
});

test('Notification: blocked types write blocked with the dialog kind; the permission_prompt that follows a PermissionRequest keeps the first blocked ts', () => {
  const sb = sandbox();
  const reg = register(sb, 1);
  putStatus(sb, reg, { state: 'working' });
  ws(sb, reg, 'PermissionRequest', {});
  const first = readStatus(sb, reg).ts;
  const raw = rawStatus(sb, reg);
  ws(sb, reg, 'Notification', { notification_type: 'permission_prompt' });
  assert.equal(rawStatus(sb, reg), raw);
  assert.equal(readStatus(sb, reg).ts, first);
  const kinds = { elicitation_dialog: 'elicitation', elicitation_request: 'elicitation', agent_needs_input: 'input' };
  for (const [type, kind] of Object.entries(kinds)) {
    putStatus(sb, reg, { state: 'working' });
    ws(sb, reg, 'Notification', { notification_type: type });
    const st = readStatus(sb, reg);
    assert.deepEqual([st.state, st.waiting_for], ['blocked', kind], type);
  }
  assert.deepEqual(Object.keys(kinds).sort(), C.BLOCKED_NOTIFICATIONS.filter((t) => t !== 'permission_prompt').sort());
});

test('P-F2 idle-prompt-after-blocked / W-F4: a dialog denied with Esc leaves blocked; idle_prompt after 55 s of quiet makes it idle', () => {
  const sb = sandbox();
  const reg = register(sb, 1);
  putStatus(sb, reg, { state: 'blocked', waiting_for: 'permission', ts: Date.now() - (C.TIMING.idlePromptQuietMs + 5000) });
  silent(ws(sb, reg, 'Notification', { notification_type: 'idle_prompt' }));
  const st = readStatus(sb, reg);
  assert.equal(st.state, 'idle');
  assert.equal(st.waiting_for, '');
});

test('P-F9 idle-prompt-race: idle_prompt within 55 s of activity changes nothing, and never turns done into idle', () => {
  const sb = sandbox();
  const reg = register(sb, 1);
  putStatus(sb, reg, { state: 'working', ts: Date.now() - 5000 });
  let raw = rawStatus(sb, reg);
  ws(sb, reg, 'Notification', { notification_type: 'idle_prompt' });
  assert.equal(rawStatus(sb, reg), raw, 'a recent working state stays');
  // transcript activity counts as activity too
  putStatus(sb, reg, { state: 'blocked', ts: Date.now() - 600000 });
  fs.writeFileSync(sb.transcript, 'x');
  raw = rawStatus(sb, reg);
  ws(sb, reg, 'Notification', { notification_type: 'idle_prompt' });
  assert.equal(rawStatus(sb, reg), raw, 'a fresh transcript write keeps blocked');
  fs.rmSync(sb.transcript, { force: true });
  for (const keep of ['done', 'idle', 'idle-bg']) {
    putStatus(sb, reg, { state: keep, ts: Date.now() - 600000 });
    raw = rawStatus(sb, reg);
    ws(sb, reg, 'Notification', { notification_type: 'idle_prompt' });
    assert.equal(rawStatus(sb, reg), raw, keep);
  }
});

test('B-26 unknown-type: an unknown notification type goes to warnings (once, at most 20), the state stays', () => {
  const sb = sandbox();
  const reg = register(sb, 1);
  putStatus(sb, reg, { state: 'working' });
  ws(sb, reg, 'Notification', { notification_type: 'novel_kind' });
  ws(sb, reg, 'Notification', { notification_type: 'novel_kind' });
  let st = readStatus(sb, reg);
  assert.equal(st.state, 'working');
  assert.equal(st.warnings.length, 1);
  assert.match(st.warnings[0], /novel_kind/);
  ws(sb, reg, 'Notification', { notification_type: 'auth_success' }); // known and quiet
  assert.equal(readStatus(sb, reg).warnings.length, 1);
  putStatus(sb, reg, { state: 'working', warnings: Array.from({ length: C.LIMITS.warnings }, (_, i) => `old ${i}`) });
  ws(sb, reg, 'Notification', { notification_type: 'another_kind' });
  st = readStatus(sb, reg);
  assert.equal(st.warnings.length, C.LIMITS.warnings);
  assert.match(st.warnings[st.warnings.length - 1], /another_kind/);
});

test('StopFailure is failed with detail error=<type>; the next prompt or tool call resumes working', () => {
  const sb = sandbox();
  const reg = register(sb, 1);
  putStatus(sb, reg, { state: 'working' });
  silent(ws(sb, reg, 'StopFailure', { error: 'rate_limit' }));
  let st = readStatus(sb, reg);
  assert.deepEqual([st.state, st.detail], ['failed', 'error=rate_limit']);
  cg(sb, reg, 'PreToolUse', { tool_name: 'Read', tool_input: {} });
  st = readStatus(sb, reg);
  assert.deepEqual([st.state, st.detail], ['working', '']);
  ws(sb, reg, 'StopFailure', {});
  assert.equal(readStatus(sb, reg).detail, 'error=unknown');
});

test('PreCompact leaves the state and adds the compacting note; the next tool call clears it', () => {
  const sb = sandbox();
  const reg = register(sb, 1);
  putStatus(sb, reg, { state: 'working' });
  silent(ws(sb, reg, 'PreCompact', { trigger: 'auto' }));
  let st = readStatus(sb, reg);
  assert.deepEqual([st.state, st.detail], ['working', 'compacting']);
  cg(sb, reg, 'PreToolUse', { tool_name: 'Read', tool_input: {} });
  st = readStatus(sb, reg);
  assert.deepEqual([st.state, st.detail], ['working', '']);
});

test('P-F13 subagent: a subagent event changes the state only to blocked', () => {
  const sb = sandbox();
  const reg = register(sb, 1);
  putStatus(sb, reg, { state: 'idle' });
  const raw = rawStatus(sb, reg);
  cg(sb, reg, 'PreToolUse', { agent_id: 'sub-1', tool_name: 'Read', tool_input: {} });
  assert.equal(rawStatus(sb, reg), raw, 'a subagent tool call does not make the worker working');
  ws(sb, reg, 'StopFailure', { agent_id: 'sub-1', error: 'rate_limit' });
  assert.equal(rawStatus(sb, reg), raw, 'nor failed');
  ws(sb, reg, 'PermissionRequest', { agent_id: 'sub-1' });
  assert.equal(readStatus(sb, reg).state, 'blocked');
  putStatus(sb, reg, { state: 'working' });
  cg(sb, reg, 'PreToolUse', { agent_id: 'sub-1', tool_name: 'AskUserQuestion', tool_input: {} });
  assert.equal(readStatus(sb, reg).state, 'blocked');
});

test('P-F10 one-writer: the four rare events belong to worker-status.cjs alone; it ignores every other event', () => {
  const hooks = JSON.parse(fs.readFileSync(HOOKS_JSON, 'utf8')).hooks;
  for (const ev of C.WORKER_STATUS_EVENTS) {
    const cmds = hooks[ev].flatMap((g) => g.hooks.map((h) => h.command));
    assert.deepEqual(cmds, ['node "${CLAUDE_PLUGIN_ROOT}/scripts/worker-status.cjs"'], ev);
    assert.ok(hooks[ev].every((g) => g.hooks.every((h) => h.timeout >= 1 && h.timeout <= 10)), ev);
  }
  // the other events keep the writer they have: worker-status.cjs is registered nowhere else
  for (const [ev, groups] of Object.entries(hooks)) {
    if (!C.WORKER_STATUS_EVENTS.includes(ev)) assert.ok(!JSON.stringify(groups).includes('worker-status'), ev);
  }
  const sb = sandbox();
  const reg = register(sb, 1);
  putStatus(sb, reg, { state: 'working' });
  const raw = rawStatus(sb, reg);
  silent(ws(sb, reg, 'Stop', {}));
  silent(ws(sb, reg, 'UserPromptSubmit', { prompt: 'x' }));
  assert.equal(rawStatus(sb, reg), raw);
});

// ---- ends, terminal states, cancel -------------------------------------------------------------------------------------------

test('ledger end writes exited; P-F15 sessionend-timeout: the SessionEnd hook keeps its 30 s', () => {
  const hooks = JSON.parse(fs.readFileSync(HOOKS_JSON, 'utf8')).hooks;
  const end = hooks.SessionEnd.flatMap((g) => g.hooks).find((h) => /ledger\.cjs" end$/.test(h.command));
  assert.ok(end, 'ledger end is on SessionEnd');
  assert.ok(end.timeout >= 30);
  const sb = sandbox();
  const reg = register(sb, 1);
  putStatus(sb, reg, { state: 'idle' });
  silent(hook(sb, 'ledger.cjs', payload(sb, reg, 'SessionEnd', { reason: 'other' }), { args: ['end'] }));
  const st = readStatus(sb, reg);
  assert.equal(st.state, 'exited');
  assert.equal(st.event, 'SessionEnd');
});

test('B-28 terminal-ignored: an event for an exited registration older than 1 h is ignored; a recent one is not; cancelled and closed stay', () => {
  const sb = sandbox();
  const reg = register(sb, 1);
  putStatus(sb, reg, { state: 'exited', ts: Date.now() - C.TIMING.terminalIgnoreMs - 60000 });
  let raw = rawStatus(sb, reg);
  ok(cg(sb, reg, 'UserPromptSubmit', { prompt: 'late' }));
  assert.equal(rawStatus(sb, reg), raw, 'old exited: ignored');
  putStatus(sb, reg, { state: 'exited', ts: Date.now() - 300000 });
  cg(sb, reg, 'UserPromptSubmit', { prompt: 'again' });
  assert.equal(readStatus(sb, reg).state, 'working', 'recent exited: a resumed session counts');
  // the lead's own words are not overwritten by the worker's last Stop
  for (const lead of C.LEAD_STATES) {
    putStatus(sb, reg, { state: lead, ts: Date.now() - 2000 });
    raw = rawStatus(sb, reg);
    cg(sb, reg, 'Stop', {});
    hook(sb, 'ledger.cjs', payload(sb, reg, 'SessionEnd', {}), { args: ['end'] });
    assert.equal(rawStatus(sb, reg), raw, lead);
  }
});

test('cancel deny: with <U>.stop present every tool is denied except Write/Edit of the registered report', () => {
  const sb = sandbox();
  const reg = register(sb, 1, { name: 'pkg-stop' });
  putStatus(sb, reg, { state: 'working' });
  fs.writeFileSync(path.join(sb.W, C.fileName('stop', reg.uuid)), JSON.stringify({ v: 1, reason: 'owner asked', ts: Date.now() }));
  const denied = cg(sb, reg, 'PreToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' } });
  assert.equal(denied.code, 0);
  const d = JSON.parse(denied.out).hookSpecificOutput;
  assert.equal(d.permissionDecision, 'deny');
  assert.match(d.permissionDecisionReason, /BLOCKED pkg-stop: cancelled/);
  assert.ok(denied.out.trim().split('\n').length === 1, 'one JSON');
  const other = cg(sb, reg, 'PreToolUse', { tool_name: 'Write', tool_input: { file_path: path.join(sb.root, 'src', 'a.js'), content: 'x' } });
  assert.equal(JSON.parse(other.out).hookSpecificOutput.permissionDecision, 'deny');
  for (const tool of ['Write', 'Edit']) {
    silent(cg(sb, reg, 'PreToolUse', { tool_name: tool, tool_input: { file_path: reg.report } }), tool);
  }
  // a subagent of the cancelled worker is stopped too
  const sub = cg(sb, reg, 'PreToolUse', { agent_id: 'sub-1', tool_name: 'Read', tool_input: {} });
  assert.equal(JSON.parse(sub.out).hookSpecificOutput.permissionDecision, 'deny');
  // no stop file, no deny
  fs.rmSync(path.join(sb.W, C.fileName('stop', reg.uuid)));
  silent(cg(sb, reg, 'PreToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' } }));
});

// ---- placement (B-29, B-09) and robustness -----------------------------------------------------------------------------------

test('B-29 status-first / B-09 no-optin: the status step runs before the worker, subagent and opt-in returns of context-guard', () => {
  const sb = sandbox();
  const reg = register(sb, 1, { cwd: sb.bare });
  const env = { GHORC_ROLE: 'worker' };
  const at = { cwd: sb.bare }; // a worktree that never opted in (no .claude/ghorc.json)
  putStatus(sb, reg, { state: 'idle' });
  silent(hook(sb, 'context-guard.cjs', payload(sb, reg, 'UserPromptSubmit', { ...at, prompt: 'go' }), { env }));
  assert.equal(readStatus(sb, reg).state, 'working');
  silent(hook(sb, 'context-guard.cjs', payload(sb, reg, 'PreToolUse', { ...at, agent_id: 'sub-1', tool_name: 'AskUserQuestion', tool_input: {} }), { env }));
  assert.equal(readStatus(sb, reg).state, 'blocked');
  silent(hook(sb, 'context-guard.cjs', payload(sb, reg, 'Stop', at), { env }));
  assert.equal(readStatus(sb, reg).state, 'idle');
  // session-start of the same worktree: no opt-in either, still starting, still no output
  silent(hook(sb, 'session-start.cjs', payload(sb, reg, 'SessionStart', { ...at, source: 'startup' }), { env }));
  assert.equal(readStatus(sb, reg).state, 'starting');
});

test('a broken or missing workers.cjs never breaks a hook: exit 0 and the output the hook had before', () => {
  for (const kind of ['throw', 'none']) {
    const sb = sandbox();
    const reg = register(sb, 1);
    for (const [script, event, args] of [
      ['context-guard.cjs', 'UserPromptSubmit', []],
      ['context-guard.cjs', 'PreToolUse', []],
      ['context-guard.cjs', 'Stop', []],
      ['worker-status.cjs', 'PermissionRequest', []],
      ['ledger.cjs', 'SessionEnd', ['end']],
    ]) {
      const r = hook(sb, script, payload(sb, reg, event, { tool_name: 'Read', tool_input: {}, prompt: 'x' }), { kind, args });
      assert.equal(r.code, 0, `${kind} ${script} ${event}: ${r.err}`);
      assert.ok(!r.out.includes('permissionDecision'), `${kind} ${script} ${event}`);
    }
    const s = hook(sb, 'session-start.cjs', payload(sb, reg, 'SessionStart', { source: 'startup' }), { kind });
    assert.equal(s.code, 0);
    assert.ok(s.out.length <= 300);
  }
});

test('worker-status.cjs prints nothing and exits 0 for garbage, an empty payload, an unknown event and an ordinary session', () => {
  const sb = sandbox();
  const reg = register(sb, 1);
  for (const input of ['', 'not json', '[]', '{}', JSON.stringify({ hook_event_name: 'Notification' }), JSON.stringify(payload(sb, reg, 'Bogus', {}))]) {
    silent(hook(sb, 'worker-status.cjs', input), JSON.stringify(input));
  }
  silent(ws(sb, { ...reg, uuid: 'stranger' }, 'PermissionRequest', {}));
  assert.equal(readStatus(sb, reg), null, 'nothing was written for the others');
  const none = sandbox();
  fs.rmSync(none.W, { recursive: true });
  silent(ws(none, reg, 'PermissionRequest', {}), 'no workers dir at all');
  const help = spawnSync(process.execPath, [path.join(SCRIPTS, 'worker-status.cjs'), '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /worker-status\.cjs/);
});

test('B-20 no-posttooluse-any: every PostToolUse registration has a matcher, and none of them is a status writer', () => {
  const hooks = JSON.parse(fs.readFileSync(HOOKS_JSON, 'utf8')).hooks;
  assert.ok(hooks.PostToolUse.length >= 1);
  for (const g of hooks.PostToolUse) {
    assert.ok(typeof g.matcher === 'string' && g.matcher.length > 0, JSON.stringify(g));
    assert.ok(!JSON.stringify(g).includes('worker-status'));
  }
});

test('hooks.json: the four events are new groups with no matcher and a 5 s timeout; the rest of the file is intact', () => {
  const doc = JSON.parse(fs.readFileSync(HOOKS_JSON, 'utf8'));
  for (const ev of C.WORKER_STATUS_EVENTS) {
    assert.equal(doc.hooks[ev].length, 1);
    assert.equal(doc.hooks[ev][0].matcher, undefined);
    assert.equal(doc.hooks[ev][0].hooks[0].type, 'command');
    assert.equal(doc.hooks[ev][0].hooks[0].timeout, 5);
  }
  assert.match(doc.description, /worker status \(PermissionRequest, Notification, StopFailure, PreCompact/);
  assert.equal(doc.hooks.SessionStart[0].hooks[0].command, 'node "${CLAUDE_PLUGIN_ROOT}/scripts/session-start.cjs"');
  assert.match(doc.hooks.SessionEnd[0].hooks[0].command, /ledger\.cjs" end$/);
});

test('the status step is the first statement of context-guard run(), the first of session-start run() and ledger end, each inside a try', () => {
  const g = fs.readFileSync(path.join(SCRIPTS, 'context-guard.cjs'), 'utf8');
  const at = g.indexOf('run(refusing((input) => {');
  assert.ok(at > 0);
  assert.match(g.slice(at, at + 200), /run\(refusing\(\(input\) => \{\n {2}const status = workerStatus\(input\);/);
  assert.match(g, /function workerStatus\(input\) \{\n {2}try \{\n {4}return require\('\.\/worker-status\.cjs'\)\.step\(input\);\n {2}\} catch/);
  const s = fs.readFileSync(path.join(SCRIPTS, 'session-start.cjs'), 'utf8');
  assert.match(s, /run\(\(input\) => \{\n {2}\/\/[^\n]*\n {2}try \{\n {4}require\('\.\/worker-status\.cjs'\)/);
  const l = fs.readFileSync(path.join(SCRIPTS, 'ledger.cjs'), 'utf8');
  assert.match(l, /require\('\.\/worker-status\.cjs'\)\.step\(\{ \.\.\.input, hook_event_name: 'SessionEnd' \}\)/);
});

test('F3 stale-pid-map: a leftover pid map of a dead claude is not taken for a later process with the same pid', () => {
  const sb = sandbox();
  const reg = register(sb, 1);
  putStatus(sb, reg, { state: 'idle', session_id: 'old' });
  const pid = livePid();
  const W = require('../scripts/lib/workers.cjs');
  // a map written for another process that once had this pid (another start time), and one without any start time
  fs.writeFileSync(path.join(sb.W, C.fileName('pidmap', pid)), JSON.stringify({ v: 1, uuid: reg.uuid, session_id: 'old', claude_start: '1' }));
  assert.equal(W.lookup({ sessionId: 'ordinary', claudePid: pid, env: {} }), null);
  fs.writeFileSync(path.join(sb.W, C.fileName('pidmap', pid)), JSON.stringify({ v: 1, uuid: reg.uuid, session_id: 'old' }));
  assert.equal(W.lookup({ sessionId: 'ordinary', claudePid: pid, env: {} }), null, 'an unknown start is not accepted');
  assert.equal(require('../scripts/lib/role.cjs').role({ env: { CLAUDE_PID: String(pid) }, sessionId: 'ordinary' }), '');
  // the real record of this very process is accepted
  assert.equal(W.writePidMap(pid, { uuid: reg.uuid, session_id: 'old' }), true);
  assert.equal(W.lookup({ sessionId: 'ordinary', claudePid: pid, env: {} }).uuid, reg.uuid);
});

test('F3 role: a registration whose stored state is final no longer gives a role; a live one does', () => {
  const sb = sandbox();
  const reg = register(sb, 1);
  const role = require('../scripts/lib/role.cjs');
  putStatus(sb, reg, { state: 'working', session_id: 'sess-x' });
  assert.equal(role.registeredRole({ sessionId: 'sess-x', env: {} }), 'worker');
  putStatus(sb, reg, { state: 'exited', session_id: 'sess-x' });
  assert.equal(role.registeredRole({ sessionId: 'sess-x', env: {} }), '');
});

test('F3 session-end: SessionEnd removes the pid map, /clear keeps it', () => {
  const sb = sandbox();
  const reg = register(sb, 1);
  const pid = livePid();
  const env = { CLAUDE_PID: String(pid) };
  ok(hook(sb, 'session-start.cjs', payload(sb, reg, 'SessionStart', { source: 'startup' }), { env }));
  const map = path.join(sb.W, C.fileName('pidmap', pid));
  assert.ok(fs.existsSync(map));
  hook(sb, 'ledger.cjs', { ...payload(sb, reg, 'SessionEnd', {}), reason: 'clear' }, { env, args: ['end'] });
  assert.ok(fs.existsSync(map), '/clear keeps the map');
  hook(sb, 'ledger.cjs', { ...payload(sb, reg, 'SessionEnd', {}), reason: 'logout' }, { env, args: ['end'] });
  assert.ok(!fs.existsSync(map), 'the end of the session removes it');
});

test('F5 no-walk: an ordinary SessionStart does no ancestry walk; a session with GHORC_WORKER_UUID is looked up', () => {
  const sb = sandbox();
  const reg = register(sb, 1);
  const mod = require(path.join(plugin(), 'lib', 'workers.cjs'));
  let walks = 0;
  const workers = { ...mod, claudePid: () => { walks++; return null; } };
  const step = require(path.join(plugin(), 'worker-status.cjs')).step;
  const input = { session_id: 'plain-session', hook_event_name: 'SessionStart', source: 'startup', cwd: sb.root };
  assert.equal(step(input, { env: { GHORC_ROLE: '' }, workers }), null);
  assert.equal(walks, 0, 'no role, no walk');
  step(input, { env: { GHORC_WORKER_UUID: reg.uuid }, workers });
  assert.equal(readStatus(sb, reg).state, 'starting');
});
