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

// ---- the four rare events (worker-status.cjs) --------------------------------------------------------------------------------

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

// ---- placement (B-29, B-09) and robustness -----------------------------------------------------------------------------------

test('B-20 no-posttooluse-any: every PostToolUse registration has a matcher, and none of them is a status writer', () => {
  const hooks = JSON.parse(fs.readFileSync(HOOKS_JSON, 'utf8')).hooks;
  assert.ok(hooks.PostToolUse.length >= 1);
  for (const g of hooks.PostToolUse) {
    assert.ok(typeof g.matcher === 'string' && g.matcher.length > 0, JSON.stringify(g));
    assert.ok(!JSON.stringify(g).includes('worker-status'));
  }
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
