'use strict';
// The tmux adapter (full mode, POSIX only): a worker is a new window of the lead's own session, started directly with the
// claude argv (DIRECT_HOSTS). Every call is `tmux -u -S <socket> ...` through contract.hostRun (H1). Text goes to the pane
// through a per-pane buffer on stdin, never as an argv value (a trailing ';' in an argv value is a tmux command separator,
// T-F18). The ref binds the socket, the pane id and the server start time, so a reused pane id is never acted on (T-F3).
const c = require('./contract.cjs');

const MIN_VERSION = [3, 2]; // -e on new-window / split-window / new-session
const PANE_ID = /^%\d+$/;
const GONE = /can't find (pane|window|session)|no such (pane|window)/i;
// Server down or socket unreachable: hostRun retries once after TIMING.connectRetryMs, then host-unresponsive.
const CONNECT = /no server running|error connecting to|server exited unexpectedly|failed to connect|lost server/i;
const UTF8 = /utf-?8/i;
const LIST_FORMAT = '#{pane_id}|#{pane_dead}|#{pane_pid}|#{start_time}|#{session_name}|#{window_name}|#{pane_current_path}';
const PROBE_FORMAT = '#{pane_id}|#{pane_dead}|#{pane_in_mode}|#{start_time}';

const envOf = (ctx) => (ctx && ctx.env) || process.env;
const platformOf = (ctx) => (ctx && ctx.platform) || process.platform;
const brief = (s) => c.cleanText(s, c.LIMITS.reasonChars, true).trim();

// The program: GHORC_TMUX_BIN (path or JSON array) or `tmux`. backend.cjs is required lazily: it is large and not mine.
function spec(ctx) {
  return require('../backend.cjs').binSpec(c.BIN_ENV.tmux, c.DEFAULT_BIN.tmux, envOf(ctx));
}

// The socket of the lead's server: the first comma field of $TMUX.
function socketOf(ctx) {
  const v = String(envOf(ctx).TMUX || '');
  const s = v.split(',')[0];
  return s || null;
}

// One tmux call. socket null: no -S (only `-V`). Throws hostError host-missing / host-unresponsive.
function tmux(ctx, socket, args, opts = {}) {
  const globals = socket ? ['-u', '-S', socket] : ['-u'];
  return c.hostRun(spec(ctx), [...globals, ...args], {
    timeoutMs: opts.timeoutMs || (ctx && ctx.timeoutMs) || c.TIMING.hostListMs,
    input: opts.input,
    exec: ctx && ctx.exec,
    connectError: CONNECT,
  });
}

function fail(what, r) {
  return c.hostError('host-error', `tmux ${what}: ${brief(r.stderr || r.stdout) || `exit ${r.status}`}`);
}

function mkRef(socket, pane, start) {
  return JSON.stringify({ h: 'tmux', s: socket, p: pane, t: start || '' });
}
function parseRef(ref) {
  let o = null;
  try {
    o = JSON.parse(String(ref));
  } catch {
    /* handled below */
  }
  if (!o || o.h !== 'tmux' || typeof o.s !== 'string' || !o.s || !PANE_ID.test(String(o.p))) {
    throw c.hostError('host-error', 'not a tmux ref');
  }
  return { s: o.s, p: o.p, t: typeof o.t === 'string' ? o.t : '' };
}

// H3: values handed to tmux. NUL, CR, LF anywhere; a trailing ';' (tmux would read a command separator).
function checkArg(label, v) {
  const s = String(v);
  if (c.PATH_BAD_ALL.test(s)) throw c.hostError('bad-path', `${label} holds a NUL, CR or LF`);
  if (c.PATH_BAD_TMUX_TAIL.test(s)) throw c.hostError('bad-path', `${label} ends with ';', which tmux reads as a command separator`);
  return s;
}

function parseVersion(text) {
  const m = /(\d+)\.(\d+)([a-z]?)/.exec(String(text || ''));
  return m ? { major: Number(m[1]), minor: Number(m[2]), text: `${m[1]}.${m[2]}${m[3]}` } : null;
}

function version(ctx) {
  try {
    const r = tmux(ctx, null, ['-V']);
    if (r.status !== 0) return null;
    const v = parseVersion(r.stdout);
    return v ? v.text : null;
  } catch {
    return null;
  }
}

// The tty of the lead's claude: the first ancestor of this process that has one, as `ps` shows it ("pts/3", "ttys001").
// ctx.leadTty is a seam (string, or null for "cannot tell"); null on Windows and when ps is not usable.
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
  return e.TMUX && e.TMUX_PANE ? 'TMUX, TMUX_PANE' : null;
}

// The lead-in-host proof (design 3/4): own pane id echoes and its tty is the lead's tty. Never throws.
function verify(ctx) {
  const no = (reason) => ({ ok: false, strength: 'weak', reason: brief(reason) });
  try {
    const env = envOf(ctx);
    if (!markers(env)) return no('TMUX and TMUX_PANE are not both set');
    if (platformOf(ctx) === 'win32') return no('tmux is not a native Windows host');
    const pane = String(env.TMUX_PANE);
    if (!PANE_ID.test(pane)) return no(`TMUX_PANE ${JSON.stringify(c.cleanText(pane, 20, true))} is not a pane id`);
    const socket = socketOf(ctx);
    const v = parseVersion(version(ctx));
    if (v && (v.major < MIN_VERSION[0] || (v.major === MIN_VERSION[0] && v.minor < MIN_VERSION[1]))) {
      return no(`tmux ${v.text} is older than ${MIN_VERSION.join('.')}`);
    }
    const r = tmux(ctx, socket, ['display-message', '-p', '-t', pane, '#{pane_id}|#{pane_tty}']);
    if (r.status !== 0) return no(`display-message failed: ${r.stderr || r.stdout}`);
    const [id, tty] = r.stdout.trim().split('|');
    if (id !== pane) return no(`display-message answered ${JSON.stringify(c.cleanText(id, 20, true))} for ${pane}`);
    const lead = leadTty(ctx);
    const paneTty = String(tty || '').replace(/^\/dev\//, '');
    if (lead === null || lead === undefined || !paneTty) {
      return { ok: true, strength: 'weak', reason: 'the pane answers; the lead tty could not be read' };
    }
    if (lead !== paneTty) return no(`the lead is on ${lead}, the pane on ${paneTty}: a stale TMUX`);
    return { ok: true, strength: 'proof', reason: 'pane id and tty match the lead' };
  } catch (e) {
    return no(e && e.message);
  }
}

// The pane behind a ref, re-validated: null when it is gone, throws when the server restarted (a reused id, T-F3).
function probe(ctx, r) {
  const out = tmux(ctx, r.s, ['display-message', '-p', '-t', r.p, PROBE_FORMAT]);
  if (out.status !== 0) {
    if (GONE.test(`${out.stderr}\n${out.stdout}`)) return null;
    throw fail('display-message', out);
  }
  const [id, dead, mode, start] = out.stdout.trim().split('|');
  if (id !== r.p) return null;
  if (r.t && start && start !== r.t) {
    throw c.hostError('host-error', `the tmux server of ${r.p} restarted (start ${start}, expected ${r.t}); the pane id may be reused`);
  }
  return { dead: dead === '1', inMode: Number(mode) || 0 };
}

// Before each text or Enter (T-F8): alive, and out of copy mode (leave it with `-X cancel`, then look again).
function ready(ctx, r) {
  let p = probe(ctx, r);
  if (!p) throw c.hostError('host-error', `the tmux pane ${r.p} is gone`);
  if (p.dead) throw c.hostError('host-error', `the tmux pane ${r.p} has exited`);
  if (p.inMode > 0) {
    tmux(ctx, r.s, ['send-keys', '-t', r.p, '-X', 'cancel']);
    p = probe(ctx, r);
    if (!p) throw c.hostError('host-error', `the tmux pane ${r.p} is gone`);
    if (p.inMode > 0) throw c.hostError('host-error', `the tmux pane ${r.p} stays in copy mode`);
  }
}

function spawn(ctx, s) {
  const env = envOf(ctx);
  const socket = socketOf(ctx);
  const lead = String(env.TMUX_PANE || '');
  if (!socket || !PANE_ID.test(lead)) throw c.hostError('host-error', 'tmux spawn needs TMUX and TMUX_PANE (the lead pane)');
  const cwd = checkArg('cwd', s.cwd);
  const title = checkArg('title', s.title || s.name);
  const argv = (s.argv || []).map((a, i) => checkArg(`argv[${i}]`, a));
  if (!argv.length) throw c.hostError('bad-args', 'tmux spawn needs the claude argv');
  const vars = [];
  for (const [k, v] of Object.entries(s.env || {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw c.hostError('bad-path', `env name ${JSON.stringify(c.cleanText(k, 40, true))} is not a plain name`);
    vars.push('-e', `${k}=${checkArg(`env ${k}`, v)}`);
  }
  // A UTF-8 locale for the worker when the lead has none (T-F11).
  const lang = `${env.LC_ALL || ''}${env.LC_CTYPE || ''}${env.LANG || ''}`;
  if (!UTF8.test(lang) && !(s.env && s.env.LANG)) vars.push('-e', 'LANG=C.UTF-8');
  // A window of the lead's own session, after the lead's window, not selected (-d: focus stays on the lead, T-F13).
  const r = tmux(ctx, socket, ['new-window', '-d', '-P', '-F', '#{pane_id}', '-a', '-t', lead, '-n', title, '-c', cwd, ...vars, '--', ...argv], {
    timeoutMs: (ctx && ctx.timeoutMs) || c.TIMING.hostSpawnMs,
  });
  if (r.status !== 0) throw fail('new-window', r);
  const pane = r.stdout.trim().split(/\r?\n/)[0].trim();
  if (!PANE_ID.test(pane)) throw c.hostError('host-error', `tmux new-window answered ${JSON.stringify(c.cleanText(pane, 40, true))}, not a pane id`);
  // Keep the screen of a worker that crashed (T-F12); the race before this call is accepted.
  try {
    tmux(ctx, socket, ['set-option', '-p', '-t', pane, 'remain-on-exit', 'failed']);
  } catch {
    /* the status file still tells the end */
  }
  let panePid = null;
  let start = '';
  try {
    const q = tmux(ctx, socket, ['display-message', '-p', '-t', pane, '#{pane_pid}|#{start_time}']);
    if (q.status === 0) {
      const [pid, st] = q.stdout.trim().split('|');
      if (/^\d+$/.test(pid || '')) panePid = Number(pid);
      start = /^\d+$/.test(st || '') ? st : '';
    }
  } catch {
    /* ref without a start time: the pane id alone */
  }
  return { ref: mkRef(socket, pane, start), title, pane_pid: panePid };
}

// One line through a per-pane buffer (stdin), pasted as bracketed paste with LF kept (-p -r), buffer deleted by -d.
function sendText(ctx, ref, text) {
  const r = parseRef(ref);
  const t = c.cleanText(text, Infinity, true);
  if (!t) throw c.hostError('bad-args', 'tmux sendText: empty text');
  ready(ctx, r);
  const buf = `gh-${r.p}`;
  const load = tmux(ctx, r.s, ['load-buffer', '-b', buf, '-'], { input: t });
  if (load.status !== 0) throw fail('load-buffer', load);
  const paste = tmux(ctx, r.s, ['paste-buffer', '-b', buf, '-t', r.p, '-p', '-r', '-d']);
  if (paste.status !== 0) {
    try {
      tmux(ctx, r.s, ['delete-buffer', '-b', buf]);
    } catch {
      /* the buffer is per pane and replaced by the next send */
    }
    throw fail('paste-buffer', paste);
  }
}

function sendEnter(ctx, ref) {
  const r = parseRef(ref);
  ready(ctx, r);
  const k = tmux(ctx, r.s, ['send-keys', '-t', r.p, 'Enter']);
  if (k.status !== 0) throw fail('send-keys', k);
}

function tail(text, lines) {
  const all = c.cleanText(text).split(/\r?\n/);
  while (all.length && !all[all.length - 1].trim()) all.pop();
  return all.slice(-lines).join('\n');
}

function read(ctx, ref, lines = c.LIMITS.readLines) {
  const r = parseRef(ref);
  const n = Math.max(1, Math.min(2000, Math.floor(Number(lines)) || c.LIMITS.readLines));
  const out = tmux(ctx, r.s, ['capture-pane', '-p', '-J', '-t', r.p, '-S', `-${n}`]);
  if (out.status !== 0) {
    if (GONE.test(`${out.stderr}\n${out.stdout}`)) throw c.hostError('host-error', `the tmux pane ${r.p} is gone`);
    throw fail('capture-pane', out);
  }
  return tail(out.stdout, n);
}

function list(ctx) {
  const socket = socketOf(ctx);
  if (!socket) throw c.hostError('host-error', 'tmux list needs TMUX');
  const out = tmux(ctx, socket, ['list-panes', '-a', '-F', LIST_FORMAT]);
  if (out.status !== 0) throw fail('list-panes', out);
  const rows = [];
  for (const line of out.stdout.split(/\r?\n/)) {
    const f = line.split('|');
    if (f.length < 7 || !PANE_ID.test(f[0])) continue;
    rows.push({
      ref: mkRef(socket, f[0], /^\d+$/.test(f[3]) ? f[3] : ''),
      name: f[5],
      state: 'unknown', // tmux knows nothing of claude's state; the status file does
      pid: /^\d+$/.test(f[2]) ? Number(f[2]) : null,
      cwd: f.slice(6).join('|') || null,
      session: null,
      dead: f[1] === '1',
    });
  }
  return rows;
}

// Refuses the lead's own pane (B-18); an absent pane is already closed; a reused id is refused by probe.
function close(ctx, ref) {
  const r = parseRef(ref);
  const env = envOf(ctx);
  if (String(env.TMUX_PANE || '') === r.p && socketOf(ctx) === r.s) throw c.hostError('own-pane', `${r.p} is the lead's own pane`);
  if (!probe(ctx, r)) return;
  const k = tmux(ctx, r.s, ['kill-pane', '-t', r.p]);
  if (k.status !== 0 && !GONE.test(`${k.stderr}\n${k.stdout}`)) throw fail('kill-pane', k);
}

function hostStatus() {
  throw c.hostError('unsupported', 'tmux has no host status');
}

const adapter = {
  id: 'tmux',
  mode: c.HOST_MODE.tmux,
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

module.exports = { adapters: { tmux: adapter } };
