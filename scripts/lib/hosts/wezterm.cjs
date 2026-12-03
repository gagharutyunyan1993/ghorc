'use strict';
// The WezTerm adapter (full mode): a worker is a new tab of the lead's window, started through the Node launcher
// (`node l-<u8>.cjs`: `wezterm cli spawn` has no --env flag, B-11). Every call is `wezterm cli --no-auto-start ...` through
// contract.hostRun (H1), always with an explicit --pane-id (never the focused-pane fallback). Text goes on stdin as a paste;
// Enter is a separate `--no-paste` CR. The ref binds the socket, the pane id and the pane tty (when the host tells one), so
// a restarted GUI that reuses a pane id is not acted on.
const url = require('node:url');
const path = require('node:path');
const c = require('./contract.cjs');

const MIN_DATE = 20230320; // get-text
const PANE_ID = /^\d+$/;
const CONNECT = /failed to connect|connection refused|could not connect|no such file or directory.*sock/i;

const envOf = (ctx) => (ctx && ctx.env) || process.env;
const platformOf = (ctx) => (ctx && ctx.platform) || process.platform;
const brief = (s) => c.cleanText(s, c.LIMITS.reasonChars, true).trim();

function spec(ctx) {
  return require('../backend.cjs').binSpec(c.BIN_ENV.wezterm, c.DEFAULT_BIN.wezterm, envOf(ctx));
}

// The CLI finds its instance through WEZTERM_UNIX_SOCKET: pass the lead's own on every call.
function callEnv(ctx) {
  const e = { ...process.env };
  const sock = envOf(ctx).WEZTERM_UNIX_SOCKET;
  if (sock) e.WEZTERM_UNIX_SOCKET = sock;
  return e;
}

function cli(ctx, args, opts = {}) {
  return c.hostRun(spec(ctx), ['cli', '--no-auto-start', ...args], {
    timeoutMs: opts.timeoutMs || (ctx && ctx.timeoutMs) || c.TIMING.hostListMs,
    input: opts.input,
    exec: ctx && ctx.exec,
    env: callEnv(ctx),
    connectError: CONNECT,
  });
}

function fail(what, r) {
  return c.hostError('host-error', `wezterm ${what}: ${brief(r.stderr || r.stdout) || `exit ${r.status}`}`);
}

function mkRef(socket, pane, tty) {
  return JSON.stringify({ h: 'wezterm', s: socket || '', p: String(pane), t: tty || '' });
}
function parseRef(ref) {
  let o = null;
  try {
    o = JSON.parse(String(ref));
  } catch {
    /* handled below */
  }
  if (!o || o.h !== 'wezterm' || typeof o.s !== 'string' || !PANE_ID.test(String(o.p))) throw c.hostError('host-error', 'not a wezterm ref');
  return { s: o.s, p: String(o.p), t: typeof o.t === 'string' ? o.t : '' };
}

function checkArg(label, v) {
  const s = String(v);
  if (c.PATH_BAD_ALL.test(s)) throw c.hostError('bad-path', `${label} holds a NUL, CR or LF`);
  return s;
}

function parseVersion(text) {
  const m = /(\d{8})-\d{6}-[0-9a-f]+/i.exec(String(text || ''));
  return m ? { date: Number(m[1]), text: m[0] } : null;
}

function version(ctx) {
  try {
    const r = c.hostRun(spec(ctx), ['--version'], { timeoutMs: (ctx && ctx.timeoutMs) || c.TIMING.hostListMs, exec: ctx && ctx.exec, env: callEnv(ctx) });
    if (r.status !== 0) return null;
    const v = parseVersion(r.stdout);
    return v ? v.text : null;
  } catch {
    return null;
  }
}

// `list --format json`: an array of pane rows. A malformed answer is a host error, never an empty list.
function panes(ctx) {
  const r = cli(ctx, ['list', '--format', 'json']);
  if (r.status !== 0) throw fail('list', r);
  let a;
  try {
    a = JSON.parse(r.stdout);
  } catch {
    throw c.hostError('host-error', 'wezterm list did not answer JSON');
  }
  if (!Array.isArray(a)) throw c.hostError('host-error', 'wezterm list did not answer an array');
  return a.filter((x) => x && Number.isInteger(Number(x.pane_id)) && String(x.pane_id).trim() !== '');
}

// cwd comes as a file:// URI (file:///C:/... on Windows).
function cwdOf(row) {
  const v = row && row.cwd;
  if (typeof v !== 'string' || !v) return null;
  if (!v.startsWith('file:')) return v;
  try {
    return url.fileURLToPath(v);
  } catch {
    return null;
  }
}

function sameOrNested(a, b, platform) {
  const norm = (p) => {
    let q = (platform === 'win32' ? path.win32 : path.posix).resolve(p);
    q = q.replace(/\\/g, '/').replace(/\/+$/, '');
    return platform === 'win32' ? q.toLowerCase() : q;
  };
  const x = norm(a);
  const y = norm(b);
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

// The tty of the lead's claude, as `ps` shows it (ctx.leadTty is a seam; null = cannot tell, always null on Windows).
function leadTty(ctx) {
  if (ctx && ctx.leadTty !== undefined) return ctx.leadTty;
  if (platformOf(ctx) === 'win32') return null;
  let pid = (ctx && ctx.leadPid) || process.pid;
  for (let hop = 0; hop < 16 && pid > 1; hop++) {
    let r;
    try {
      r = c.hostRun(['ps'], ['-o', 'ppid=,tty=', '-p', String(pid)], { timeoutMs: c.TIMING.hostListMs, exec: ctx && ctx.exec });
    } catch {
      return null;
    }
    const m = /^\s*(\d+)\s+(\S+)/.exec(r.stdout);
    if (r.status !== 0 || !m) return null;
    if (!/^[?-]+$/.test(m[2])) return m[2].replace(/^\/dev\//, '');
    pid = Number(m[1]);
  }
  return null;
}

function markers(env) {
  const e = env || process.env;
  if (!e.WEZTERM_PANE || !PANE_ID.test(String(e.WEZTERM_PANE))) return null;
  return e.WEZTERM_UNIX_SOCKET ? 'WEZTERM_PANE, WEZTERM_UNIX_SOCKET' : 'WEZTERM_PANE';
}

// The lead-in-host proof: the lead's pane is in the list. POSIX adds the tty (proof); Windows has only pane + cwd (weak).
function verify(ctx) {
  const no = (reason) => ({ ok: false, strength: 'weak', reason: brief(reason) });
  try {
    const env = envOf(ctx);
    if (!markers(env)) return no('WEZTERM_PANE is not set');
    const v = parseVersion(version(ctx));
    if (v && v.date < MIN_DATE) return no(`wezterm ${v.text} is older than ${MIN_DATE}`);
    const own = String(env.WEZTERM_PANE);
    const row = panes(ctx).find((x) => String(x.pane_id) === own);
    if (!row) return no(`pane ${own} is not in wezterm list`);
    const platform = platformOf(ctx);
    if (platform === 'win32') {
      const cwd = cwdOf(row);
      if (ctx && ctx.cwd && cwd && !sameOrNested(ctx.cwd, cwd, platform)) return no('the pane cwd is not the lead cwd');
      return { ok: true, strength: 'weak', reason: 'the pane is listed; on Windows only pane and cwd can be compared' };
    }
    const lead = leadTty(ctx);
    const paneTty = String(row.tty_name || '').replace(/^\/dev\//, '');
    if (lead === null || lead === undefined || !paneTty) return { ok: true, strength: 'weak', reason: 'the pane is listed; the tty could not be compared' };
    if (lead !== paneTty) return no(`the lead is on ${lead}, the pane on ${paneTty}`);
    return { ok: true, strength: 'proof', reason: 'pane id and tty match the lead' };
  } catch (e) {
    return no(e && e.message);
  }
}

// The pane behind a ref, re-validated against the list: null when it is gone; a tty that changed means a reused id.
function probe(ctx, r) {
  const row = panes(ctx).find((x) => String(x.pane_id) === r.p);
  if (!row) return null;
  const tty = String(row.tty_name || '');
  if (r.t && tty && tty !== r.t) throw c.hostError('host-error', `wezterm pane ${r.p} now has another tty; the pane id may be reused`);
  return row;
}

function ready(ctx, r) {
  if (!probe(ctx, r)) throw c.hostError('host-error', `the wezterm pane ${r.p} is gone`);
}

function spawn(ctx, s) {
  const env = envOf(ctx);
  const own = String(env.WEZTERM_PANE || '');
  if (!PANE_ID.test(own)) throw c.hostError('host-error', 'wezterm spawn needs WEZTERM_PANE (the lead pane)');
  const tabCwd = checkArg('cwd', s.tabCwd || s.cwd);
  const launcher = checkArg('launcher', s.launcher);
  const title = checkArg('title', s.title || s.name);
  const node = (ctx && ctx.node) || process.execPath;
  // The tab starts in W with `node l-<u8>.cjs`: the launcher sets the env and starts claude in reg.cwd (no --env flag here).
  const r = cli(ctx, ['spawn', '--pane-id', own, '--cwd', tabCwd, '--', node, launcher], { timeoutMs: (ctx && ctx.timeoutMs) || c.TIMING.hostSpawnMs });
  if (r.status !== 0) throw fail('spawn', r);
  const pane = r.stdout.trim().split(/\r?\n/)[0].trim();
  if (!PANE_ID.test(pane)) throw c.hostError('host-error', `wezterm spawn answered ${JSON.stringify(c.cleanText(pane, 40, true))}, not a pane id`);
  const best = (fn) => {
    try {
      fn();
    } catch {
      /* cosmetic or best effort */
    }
  };
  best(() => cli(ctx, ['set-tab-title', '--pane-id', pane, title]));
  // A spawn may select the new tab: give the view back to the lead (T-F13).
  best(() => cli(ctx, ['activate-pane', '--pane-id', own]));
  let tty = '';
  best(() => {
    const row = panes(ctx).find((x) => String(x.pane_id) === pane);
    if (row && row.tty_name) tty = String(row.tty_name);
  });
  return { ref: mkRef(env.WEZTERM_UNIX_SOCKET, pane, tty), title, pane_pid: null };
}

// A paste (bracketed when claude enabled it), the text on stdin: never argv.
function sendText(ctx, ref, text) {
  const r = parseRef(ref);
  const t = c.cleanText(text, Infinity, true);
  if (!t) throw c.hostError('bad-args', 'wezterm sendText: empty text');
  ready(ctx, r);
  const k = cli(ctx, ['send-text', '--pane-id', r.p], { input: t });
  if (k.status !== 0) throw fail('send-text', k);
}

function sendEnter(ctx, ref) {
  const r = parseRef(ref);
  ready(ctx, r);
  const k = cli(ctx, ['send-text', '--pane-id', r.p, '--no-paste', '\r']);
  if (k.status !== 0) throw fail('send-text', k);
}

function tail(text, lines) {
  const all = c.cleanText(text).split(/\r?\n/);
  while (all.length && !all[all.length - 1].trim()) all.pop();
  return all.slice(-lines).join('\n');
}

function read(ctx, ref, lines = c.LIMITS.readLines) {
  const r = parseRef(ref);
  const n = Math.max(1, Math.min(2000, Math.floor(Number(lines)) || c.LIMITS.readLines));
  ready(ctx, r);
  // `=` form: a leading '-' in a separate value can be read as a flag.
  const out = cli(ctx, ['get-text', '--pane-id', r.p, `--start-line=-${n}`]);
  if (out.status !== 0) throw fail('get-text', out);
  return tail(out.stdout, n);
}

function list(ctx) {
  const sock = envOf(ctx).WEZTERM_UNIX_SOCKET;
  return panes(ctx).map((x) => ({
    ref: mkRef(sock, x.pane_id, x.tty_name),
    name: String(x.tab_title || x.title || ''),
    state: 'unknown', // wezterm knows nothing of claude's state; the status file does
    pid: null, // list carries no pid
    cwd: cwdOf(x),
    session: null,
    dead: false,
  }));
}

// Refuses the lead's own pane (B-18); an absent pane is already closed.
function close(ctx, ref) {
  const r = parseRef(ref);
  if (String(envOf(ctx).WEZTERM_PANE || '') === r.p) throw c.hostError('own-pane', `pane ${r.p} is the lead's own pane`);
  if (!probe(ctx, r)) return;
  const k = cli(ctx, ['kill-pane', '--pane-id', r.p]);
  if (k.status !== 0) throw fail('kill-pane', k);
}

function hostStatus() {
  throw c.hostError('unsupported', 'wezterm has no host status');
}

const adapter = {
  id: 'wezterm',
  mode: c.HOST_MODE.wezterm,
  sendSubmits: false,
  markers,
  verify,
  version,
  spawn,
  sendText,
  sendEnter,
  read,
  list,
  close,
  hostStatus,
};

module.exports = { adapters: { wezterm: adapter } };
