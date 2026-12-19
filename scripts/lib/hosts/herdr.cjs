'use strict';
// Adapter of the herdr CLI (full mode, DIRECT host: claude is started by `herdr agent start`, env goes on `tab create`).
// Every call goes through contract.hostRun (argv arrays, no shell, a timeout). A verb the host cannot do throws
// `unsupported`; a host answer that is an error throws host-error, a stopped server host-unresponsive.
// ref = '<pane_id>|<tab_id>|<name>': the pane for text and screen, the tab for close, the agent name for `agent get`.
const c = require('./contract.cjs');

const ID = 'herdr';
const STATUS = { working: 'working', blocked: 'blocked', idle: 'idle', done: 'done' };
const PROMPT_REGEX = '[>$#%] ?$'; // the shell prompt (B-33: a timeout is not an error, the start goes on)
const PROMPT_WAIT_MS = 15000;
const SAFE_ID = /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/; // never a leading "-": an id is not an option
const NOT_READY = /agent_not_ready/;
const NOT_FOUND = /not_found/;

// backend.cjs is required on first use: it delegates to hosts/index.cjs, which requires the adapters
const programSpec = (ctx) => require('../backend.cjs').binSpec(c.BIN_ENV.herdr, c.DEFAULT_BIN.herdr, ctx.env || process.env);

function run(ctx, args, opts = {}) {
  const o = { exec: ctx.exec, timeoutMs: ctx.timeoutMs || opts.timeoutMs || c.TIMING.hostListMs, input: opts.input, cwd: opts.cwd };
  const env = ctx.env || process.env;
  try {
    return c.hostRun(programSpec(ctx), args, o);
  } catch (e) {
    // X7: herdr not on PATH and no override: the binary herdr itself names in its panes, tried once
    const alt = String(env.HERDR_BIN_PATH || '').trim();
    if (!(c.isHostError(e) && e.code === 'host-missing') || !alt || String(env.GHORC_HERDR_BIN || '').trim()) throw e;
    return c.hostRun([alt], args, o);
  }
}

const text = (r) => c.cleanText(`${r.stderr || ''} ${r.stdout || ''}`.trim(), c.LIMITS.reasonChars, true);
const parse = (s) => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};

// a failed call: a stopped server is host-unresponsive (the host is down), anything else host-error
function check(r, what) {
  const body = `${r.stdout}\n${r.stderr}`;
  if (/"server_not_running"|server_not_running/.test(body)) throw c.hostError('host-unresponsive', `${what}: server_not_running: the herdr server is not running`);
  if (r.status !== 0) throw c.hostError('host-error', `${what} exited with ${r.status}: ${text(r)}`);
  const j = parse(r.stdout);
  if (j && j.error) throw c.hostError('host-error', `${what}: ${c.cleanText(JSON.stringify(j.error), c.LIMITS.reasonChars, true)}`);
  return j;
}

const refOf = (pane, tab, name) => `${pane}|${tab}|${name}`;
function parseRef(ref) {
  const [pane, tab = '', name = ''] = String(ref || '').split('|');
  if (!SAFE_ID.test(pane) || (tab && !SAFE_ID.test(tab)) || (name && !SAFE_ID.test(name))) throw c.hostError('host-error', `not a herdr ref: ${c.cleanText(ref, 60, true)}`);
  return { pane, tab, name };
}

function rawAgents(ctx) {
  const j = check(run(ctx, ['agent', 'list']), 'herdr agent list');
  const list = j && j.result && j.result.agents;
  if (!Array.isArray(list)) throw c.hostError('host-error', 'herdr agent list: the answer has no result.agents list');
  return list.filter((a) => a && typeof a === 'object');
}
const sessionOf = (a) => (a.agent_session && a.agent_session.value ? String(a.agent_session.value) : null);
const str = (v) => (v == null ? '' : String(v));

function list(ctx) {
  return rawAgents(ctx).map((a) => ({
    ref: refOf(str(a.pane_id), str(a.tab_id), str(a.name)),
    name: str(a.name),
    state: STATUS[str(a.agent_status).toLowerCase()] || 'unknown',
    pid: null, // herdr does not tell the process
    cwd: a.cwd == null ? null : String(a.cwd),
    session: sessionOf(a),
    dead: false, // a listed agent is live; a closed tab leaves the list (herdr re-resolves by session, A-02)
  }));
}

// X6: the workspace of this session's own list row, the environment as the fallback
function ownWorkspace(ctx) {
  const env = ctx.env || process.env;
  let failure = null;
  if (ctx.session) {
    try {
      const me = rawAgents(ctx).find((a) => sessionOf(a) === ctx.session);
      const w = me && (str(me.workspace_id) || str(me.pane_id).split(':')[0]);
      if (w) return w;
    } catch (e) {
      failure = e;
    }
  }
  const fromEnv = str(env.HERDR_WORKSPACE_ID).trim() || str(env.HERDR_PANE_ID).trim().split(':')[0];
  if (fromEnv && SAFE_ID.test(fromEnv)) return fromEnv;
  throw failure || c.hostError('host-error', 'the own herdr workspace is unknown (no list row for this session, no HERDR_WORKSPACE_ID)');
}

// the arguments of claude after its program: from --session-id / --resume on (the program may be [node, cli.js])
function claudeArgs(argv) {
  const i = argv.findIndex((a) => a === '--session-id' || a === '--resume');
  return argv.slice(i >= 0 ? i : 1);
}

function spawn(ctx, spec) {
  if (!c.isName(spec.name)) throw c.hostError('bad-name', `${spec.name}`);
  // The pane env comes from the herdr server, not from the lead, so nothing inherited needs unsetting; but a name in
  // spec.unsetEnv (and the launcher-unset names) is still passed as `--env NAME=`. An empty value is the closest herdr
  // offers to unset.
  const blank = [...new Set([...c.LAUNCHER_UNSET, ...(Array.isArray(spec.unsetEnv) ? spec.unsetEnv.map(String) : [])])];
  for (const n of blank) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(n)) throw c.hostError('bad-args', `not an environment name: ${c.cleanText(n, 40, true)}`);
  const set = Object.entries(spec.env || {}).map(([k, v]) => `${k}=${v}`);
  const envPairs = [...set, ...blank.filter((n) => !(n in (spec.env || {}))).map((n) => `${n}=`)];
  for (const p of [spec.cwd, ...envPairs]) if (c.PATH_BAD_ALL.test(String(p))) throw c.hostError('bad-path', 'a path holds NUL, CR or LF');
  const workspace = ownWorkspace(ctx);
  const create = ['tab', 'create', '--workspace', workspace, '--no-focus', '--label', spec.title || spec.name, '--cwd', spec.cwd];
  for (const p of envPairs) create.push('--env', p);
  const j = check(run(ctx, create, { timeoutMs: c.TIMING.hostSpawnMs }), 'herdr tab create');
  const res = (j && j.result) || {};
  const pane = str(res.root_pane && res.root_pane.pane_id).trim();
  const tab = str((res.tab && res.tab.tab_id) || (res.root_pane && res.root_pane.tab_id) || res.tab_id).trim();
  if (!SAFE_ID.test(pane)) throw c.hostError('host-error', 'herdr tab create: the answer has no result.root_pane.pane_id');
  // H-F12: `agent start` types into the pane's shell; wait for its prompt first. A timeout or an error here is not fatal.
  try {
    run(ctx, ['pane', 'wait-output', pane, '--regex', PROMPT_REGEX, '--timeout', String(PROMPT_WAIT_MS)], { timeoutMs: PROMPT_WAIT_MS + 5000 });
  } catch (e) {
    if (c.isHostError(e) && e.code === 'host-missing') throw e;
  }
  const ref = refOf(pane, tab, spec.name);
  // The caller's word before claude runs: who names the pane later is too late for a dialog that stops `agent start`.
  // A caller that throws holds the start: the empty tab made for it goes too.
  try {
    if (typeof spec.beforeStart === 'function') spec.beforeStart(pane);
  } catch (e) {
    if (tab) {
      try {
        run(ctx, ['tab', 'close', tab]);
      } catch {
        /* the empty tab is the owner's to close */
      }
    }
    throw e;
  }
  const start = run(ctx, ['agent', 'start', spec.name, '--kind', 'claude', '--pane', pane, '--', ...claudeArgs(spec.argv)], { timeoutMs: c.TIMING.hostSpawnMs });
  try {
    check(start, 'herdr agent start');
  } catch (e) {
    if (NOT_READY.test(`${start.stdout}\n${start.stderr}`)) {
      // the session stopped on a dialog: the agent stays for the owner to see, so the ref travels with the error
      e.ref = ref;
      e.message = `herdr agent start: agent_not_ready: ${text(start)}`;
    } else if (tab) {
      try {
        run(ctx, ['tab', 'close', tab]);
      } catch {
        /* the empty tab is the owner's to close */
      }
    }
    throw e;
  }
  return { ref, title: spec.title || spec.name, pane_pid: null };
}

function oneLine(t) {
  const s = String(t == null ? '' : t);
  if (/[\r\n]/.test(s) || s.length > c.LIMITS.sendChars) throw c.hostError('too-long');
  return c.cleanText(s, c.LIMITS.sendChars, true);
}

function sendText(ctx, ref, t) {
  const { pane } = parseRef(ref);
  check(run(ctx, ['pane', 'send-text', pane, oneLine(t)]), 'herdr pane send-text');
}

function sendEnter(ctx, ref) {
  const { pane } = parseRef(ref);
  check(run(ctx, ['pane', 'send-keys', pane, 'enter']), 'herdr pane send-keys');
}

function read(ctx, ref, lines = c.LIMITS.readLines) {
  const { pane } = parseRef(ref);
  const n = Math.min(Math.max(parseInt(lines, 10) || c.LIMITS.readLines, 1), 1000);
  const r = run(ctx, ['pane', 'read', pane, '--source', 'recent', '--lines', String(n)]);
  if (r.status !== 0) check(r, 'herdr pane read');
  return c.cleanText(r.stdout);
}

function close(ctx, ref) {
  const r0 = parseRef(ref);
  const env = ctx.env || process.env;
  if (str(env.HERDR_PANE_ID).trim() === r0.pane) throw c.hostError('own-pane', `the pane ${r0.pane} is the lead's own`);
  let tab = r0.tab;
  try {
    const row = rawAgents(ctx).find((a) => str(a.pane_id) === r0.pane);
    if (row && ctx.session && sessionOf(row) === ctx.session) throw c.hostError('own-pane', `the pane ${r0.pane} runs the lead's own session`);
    if (!tab && row) tab = str(row.tab_id);
  } catch (e) {
    if (c.isHostError(e) && e.code === 'own-pane') throw e;
  }
  if (!tab || !SAFE_ID.test(tab)) throw c.hostError('host-error', `no tab id for ${r0.pane}`);
  const r = run(ctx, ['tab', 'close', tab]);
  if (r.status !== 0 && NOT_FOUND.test(`${r.stdout}\n${r.stderr}`)) return; // already closed
  check(r, 'herdr tab close');
}

function hostStatus(ctx, ref) {
  const { name } = parseRef(ref);
  if (!name) return 'unknown';
  const r = run(ctx, ['agent', 'get', name]);
  if (r.status !== 0) return 'unknown';
  const j = parse(r.stdout);
  const res = j && j.result;
  const a = res && (res.agent || res);
  return STATUS[str(a && a.agent_status).toLowerCase()] || 'unknown';
}

function markers(env) {
  return str((env || {}).HERDR_ENV).trim() === '1' ? 'HERDR_ENV=1' : null;
}

// the lead-in-host proof: the agent list holds this session (proof), or this pane id (weak)
function verify(ctx) {
  try {
    const env = ctx.env || process.env;
    const agents = rawAgents(ctx);
    if (ctx.session && agents.some((a) => sessionOf(a) === ctx.session)) return { ok: true, strength: 'proof', reason: 'herdr agent list holds this session' };
    const pane = str(env.HERDR_PANE_ID).trim();
    if (pane && agents.some((a) => str(a.pane_id) === pane)) return { ok: true, strength: 'weak', reason: 'herdr agent list holds this pane id, not this session' };
    return { ok: false, strength: 'weak', reason: 'herdr answers but its agent list holds neither this session nor this pane' };
  } catch (e) {
    return { ok: false, strength: 'weak', reason: c.cleanText(e && e.message, c.LIMITS.reasonChars, true) };
  }
}

function version(ctx) {
  try {
    const r = run(ctx, ['status']);
    if (r.status !== 0) return null;
    const m = /client[^\n]*?(\d+\.\d+\.\d+[\w.+-]*)/i.exec(r.stdout) || /(\d+\.\d+\.\d+[\w.+-]*)/.exec(r.stdout);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

const adapter = { appliesUnsetEnv: true, id: ID, mode: c.HOST_MODE[ID], sendSubmits: c.SEND_SUBMITS.includes(ID), markers, verify, version, spawn, sendText, sendEnter, read, list, close, hostStatus };
module.exports = { adapters: { herdr: adapter } };
