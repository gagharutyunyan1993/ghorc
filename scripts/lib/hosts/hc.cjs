'use strict';
// Adapter of `hc` (herdr-app, full mode, DIRECT host). Most hc forms are UNVERIFIED against a live hc (HOST_LIVE_CHECK: weak):
// `hc kill` / `hc rm`, `hc ls --json`, `--cwd` without `--on`, the Enter of `hc send`. So: the proof is weak, `hc send`
// submits by itself (sendSubmits, no sendEnter, Hc-4), a list answer is read only in the known JSON shape (Hc-2), and a
// close is judged by the name being gone from `hc ls` (Hc-1). ref = the terminal name (hc addresses by name).
const fs = require('node:fs');
const path = require('node:path');
const c = require('./contract.cjs');

const ID = 'hc';
const STATUS = { working: 'working', blocked: 'blocked', idle: 'idle', done: 'done' };
const SAFE_REF = /^[A-Za-z0-9_.:-]+$/;

const programSpec = (ctx) => require('../backend.cjs').binSpec(c.BIN_ENV.hc, c.DEFAULT_BIN.hc, ctx.env || process.env);
function run(ctx, args, opts = {}) {
  return c.hostRun(programSpec(ctx), args, { exec: ctx.exec, timeoutMs: ctx.timeoutMs || opts.timeoutMs || c.TIMING.hostListMs, input: opts.input });
}
const str = (v) => (v == null ? '' : String(v));
const text = (r) => c.cleanText(`${r.stderr || ''} ${r.stdout || ''}`.trim(), c.LIMITS.reasonChars, true);
const parse = (s) => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};
function check(r, what) {
  if (r.status !== 0) throw c.hostError('host-error', `${what} exited with ${r.status}: ${text(r)}`);
  return r;
}
function safeRef(ref) {
  const s = str(ref);
  if (!SAFE_REF.test(s) || s[0] === '-') throw c.hostError('host-error', `not an hc terminal name: ${c.cleanText(s, 60, true)}`);
  return s;
}

// `hc ls --json`: { terminals: [...] } or host-error (Hc-2: no other shape is guessed at)
function terminals(ctx) {
  const r = check(run(ctx, ['ls', '--json']), 'hc ls');
  const j = parse(r.stdout);
  if (!j || !Array.isArray(j.terminals)) throw c.hostError('host-error', 'hc ls --json: the answer is not { terminals: [...] }');
  return j.terminals.filter((t) => t && typeof t === 'object');
}

function list(ctx) {
  return terminals(ctx).map((t) => {
    const state = str(t.state).toLowerCase();
    const known = STATUS[str(t.status).toLowerCase()];
    return {
      ref: str(t.name) || str(t.address),
      name: str(t.name),
      state: known || 'unknown', // Hc-3: a status hc does not report is unknown, never idle
      pid: Number.isInteger(t.pid) ? t.pid : null,
      cwd: t.cwd == null ? null : String(t.cwd),
      session: null,
      dead: state !== '' && state !== 'live',
    };
  });
}

// env.exe: hc run has no --env, so the command is `<env> -u ... K=V <claude argv>`. Windows needs GNU env.exe from the Git
// install; GHORC_ENV_BIN overrides (tests, an unusual install). POSIX has `env`.
function envProgram(ctx) {
  const env = ctx.env || process.env;
  const forced = str(env.GHORC_ENV_BIN).trim();
  if (forced) return forced;
  if ((ctx.platform || process.platform) !== 'win32') return 'env';
  const candidates = [];
  for (const dir of str(env.PATH || env.Path).split(path.delimiter)) if (dir) candidates.push(path.join(dir, 'env.exe'));
  for (const base of [env.ProgramFiles, env.ProgramW6432, env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')]) {
    if (base) candidates.push(path.join(base, 'Git', 'usr', 'bin', 'env.exe'));
  }
  const hit = candidates.find((p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });
  if (!hit) throw c.hostError('host-error', 'env.exe was not found (hc run has no --env); set GHORC_ENV_BIN');
  return hit;
}

function spawn(ctx, spec) {
  if (!c.isName(spec.name)) throw c.hostError('bad-name', `${spec.name}`);
  const pairs = Object.entries(spec.env || {}).map(([k, v]) => `${k}=${v}`);
  for (const p of [spec.cwd, ...pairs, ...spec.argv]) if (c.PATH_BAD_ALL.test(str(p))) throw c.hostError('bad-path', 'a path or argument holds NUL, CR or LF');
  // B-08: the new session must not inherit the lead's Claude environment
  const env = ctx.env || process.env;
  const unset = [...c.LAUNCHER_UNSET, ...Object.keys(env).filter((k) => k.startsWith(c.LAUNCHER_UNSET_PREFIX)), ...(Array.isArray(spec.unsetEnv) ? spec.unsetEnv.map(String) : [])];
  for (const n of unset) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(n)) throw c.hostError('bad-args', `not an environment name: ${c.cleanText(n, 40, true)}`);
  const unsetArgs = [...new Set(unset)].flatMap((k) => ['-u', k]);
  // B-02: a lead (and a worker that must outlive it) always gets --outlive-parent
  const outlive = spec.outliveParent === true || spec.role === 'lead';
  const args = ['run', '--bg', ...(outlive ? ['--outlive-parent'] : []), '--name', spec.name, '--cwd', spec.cwd, envProgram(ctx), ...unsetArgs, ...pairs, ...spec.argv];
  check(run(ctx, args, { timeoutMs: c.TIMING.hostSpawnMs }), 'hc run');
  return { ref: spec.name, title: spec.title || spec.name, pane_pid: null };
}

function sendText(ctx, ref, t) {
  const s = str(t);
  if (/[\r\n]/.test(s) || s.length > c.LIMITS.sendChars) throw c.hostError('too-long');
  // `hc send` submits by itself (sendSubmits); the text goes as one argv element
  check(run(ctx, ['send', safeRef(ref), c.cleanText(s, c.LIMITS.sendChars, true)]), 'hc send');
}

function sendEnter() {
  throw c.hostError('unsupported', 'hc has no known Enter key form: hc send submits by itself');
}

function read(ctx, ref, lines = c.LIMITS.readLines) {
  const n = Math.min(Math.max(parseInt(lines, 10) || c.LIMITS.readLines, 1), 1000);
  const r = check(run(ctx, ['read', safeRef(ref), '--lines', String(n)]), 'hc read');
  return c.cleanText(r.stdout);
}

function close(ctx, ref) {
  const name = safeRef(ref);
  const env = ctx.env || process.env;
  const own = str(env.HC_TERMINAL_ID).trim();
  if (own && (name === own)) throw c.hostError('own-pane', `${name} is the lead's own terminal`);
  if (own) {
    try {
      const me = terminals(ctx).find((t) => str(t.address) === own);
      if (me && (str(me.name) === name || str(me.address) === name)) throw c.hostError('own-pane', `${name} is the lead's own terminal`);
    } catch (e) {
      if (c.isHostError(e) && e.code === 'own-pane') throw e;
    }
  }
  // Hc-1: kill and rm are UNVERIFIED forms: run both, then judge by the list
  const killed = run(ctx, ['kill', name]);
  const removed = run(ctx, ['rm', name]);
  const still = terminals(ctx).some((t) => str(t.name) === name || str(t.address) === name);
  if (still) {
    throw c.hostError('host-error', `${name} is still listed by hc ls after hc kill / hc rm (kill ${killed.status}, rm ${removed.status}): the close did not take; close it by hand`);
  }
}

function hostStatus(ctx, ref) {
  const r = run(ctx, ['get', safeRef(ref)]);
  if (r.status !== 0) return 'unknown';
  const j = parse(r.stdout);
  return STATUS[str(j && j.status).toLowerCase()] || 'unknown'; // Hc-3: no status reported is unknown
}

function markers(env) {
  const id = str((env || {}).HC_TERMINAL_ID).trim();
  return id ? `HC_TERMINAL_ID=${c.cleanText(id, 60, true)}` : null;
}

// weak by design (Hc-7): `hc get <own id>` answers an object whose address is this id
function verify(ctx) {
  try {
    const id = str((ctx.env || process.env).HC_TERMINAL_ID).trim();
    if (!id) return { ok: false, strength: 'weak', reason: 'HC_TERMINAL_ID is not set' };
    const r = run(ctx, ['get', id]);
    if (r.status !== 0) return { ok: false, strength: 'weak', reason: `hc get exited with ${r.status}: ${text(r)}` };
    const j = parse(r.stdout);
    if (!j || typeof j !== 'object' || Array.isArray(j) || j.address !== id) return { ok: false, strength: 'weak', reason: 'hc get did not answer an object with this terminal address' };
    return { ok: true, strength: 'weak', reason: 'hc get answers this terminal (the shape of the answer is not documented)' };
  } catch (e) {
    return { ok: false, strength: 'weak', reason: c.cleanText(e && e.message, c.LIMITS.reasonChars, true) };
  }
}

function version(ctx) {
  try {
    const r = run(ctx, ['--version']);
    if (r.status !== 0) return null;
    const m = /(\d+\.\d+\.\d+[\w.+-]*)/.exec(r.stdout);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

// appliesUnsetEnv: spec.unsetEnv names are really unset (env -u) in the new session, which worker.cjs needs for profiled spawns
const adapter = { appliesUnsetEnv: true, id: ID, mode: c.HOST_MODE[ID], sendSubmits: c.SEND_SUBMITS.includes(ID), markers, verify, version, spawn, sendText, sendEnter, read, list, close, hostStatus };
module.exports = { adapters: { hc: adapter } };
