'use strict';
// Windows Terminal adapters. One module, two hosts (ADAPTER_MODULE):
//   wtcli  Intelligent Terminal CLI, full mode: new-tab, send-keys, capture-pane, list-panes, pane-status, kill-pane.
//   wt     wt.exe, file mode: it can only open a tab and run a command in it, so every other verb throws `unsupported`.
// Both tabs run the fixed ASCII command `node l-<u8>.cjs` in the tab cwd W (the launcher sets env and starts claude), so a
// path with spaces or non-ASCII letters never reaches a command string (H1, H3). Every host call goes through hostRun.
const fs = require('node:fs');
const path = require('node:path');
const c = require('./contract.cjs');

const WTCLI_CONNECT = /not connected|failed to connect|cannot connect|could not connect|connection refused|no terminal/i;
const LAUNCHER_NAME = /^l-[0-9a-f]{8}\.cjs$/;
// wtcli ids come back as a number or a GUID-like word; nothing else is used as a --target value.
const REF_OK = /^[A-Za-z0-9{}_.:-]{1,80}$/;

function binSpec(id, env) {
  // backend.cjs owns the one parser of GHORC_<HOST>_BIN; required late so a half-edited backend never breaks loading.
  return require('../backend.cjs').binSpec(c.BIN_ENV[id], c.DEFAULT_BIN[id], env);
}

const ms = (ctx, dflt) => ctx.timeoutMs || dflt;
const envOf = (ctx) => (ctx && ctx.env) || process.env;

function run(id, ctx, args, o = {}) {
  return c.hostRun(binSpec(id, envOf(ctx)), args, {
    timeoutMs: ms(ctx, c.TIMING.hostListMs),
    exec: ctx.exec,
    env: ctx.env,
    cwd: o.cwd,
    input: o.input,
    connectError: o.connectError,
  });
}

function parseJson(text) {
  try {
    return JSON.parse(String(text).trim());
  } catch {
    return undefined;
  }
}

function tail(text, lines) {
  const all = String(text).replace(/\r\n/g, '\n').split('\n');
  while (all.length && all[all.length - 1] === '') all.pop();
  return all.slice(-lines).join('\n');
}

function reason(r) {
  return c.cleanText(r.stderr || r.stdout, c.LIMITS.reasonChars, true);
}

// H3 for every path and word that becomes an argv element of a host.
function checkWord(label, value, { semicolon = false } = {}) {
  const s = String(value);
  if (c.PATH_BAD_ALL.test(s) || (semicolon && c.PATH_BAD_WT.test(s))) {
    throw c.hostError('bad-path', `${label} holds a character the host would misparse`);
  }
  return s;
}

function launcherCommand(spec) {
  const name = path.basename(String(spec.launcher || ''));
  if (!LAUNCHER_NAME.test(name)) throw c.hostError('bad-path', `the launcher name ${JSON.stringify(name)} is not l-<u8>.cjs`);
  return name;
}

// ---------------------------------------------------------------------------------------------------------------------
// wtcli (Intelligent Terminal), full mode
function idFrom(v) {
  if (v == null) return null;
  if (typeof v === 'number' || typeof v === 'string') return String(v);
  if (typeof v === 'object') {
    for (const k of ['pane_id', 'paneId', 'target', 'id', 'tab_id', 'tabId']) {
      const x = v[k];
      if (x != null && typeof x !== 'object') return String(x);
    }
    if (v.pane) return idFrom(v.pane);
    if (v.tab) return idFrom(v.tab);
  }
  return null;
}

function refArg(ref) {
  const s = String(ref == null ? '' : ref);
  if (!REF_OK.test(s)) throw c.hostError('bad-args', `${JSON.stringify(c.cleanText(s, 40, true))} is not a wtcli target`);
  return s;
}

function connected(j) {
  if (!j || typeof j !== 'object') return false;
  if (j.connected === true) return true;
  if (typeof j.status === 'string' && /^connected$/i.test(j.status)) return true;
  if (typeof j.state === 'string' && /^connected$/i.test(j.state)) return true;
  return false;
}

function mapState(v) {
  const s = String(v == null ? '' : v).toLowerCase();
  if (/block|wait|prompt|input/.test(s)) return 'blocked';
  if (/work|run|busy|active/.test(s)) return 'working';
  if (/idle|ready/.test(s)) return 'idle';
  if (/done|finish|complete/.test(s)) return 'done';
  return 'unknown';
}

const wtcli = {
  id: 'wtcli',
  mode: 'full',
  sendSubmits: false,
  markers(env) {
    return env && env.WT_COM_CLSID ? 'WT_COM_CLSID=set' : null;
  },
  verify(ctx) {
    try {
      const r = run('wtcli', ctx, ['--json', 'info'], { connectError: WTCLI_CONNECT });
      if (r.status !== 0) return { ok: false, strength: 'weak', reason: `wtcli info failed: ${reason(r)}` };
      const j = parseJson(r.stdout);
      if (!connected(j)) return { ok: false, strength: 'weak', reason: 'wtcli is not connected to a terminal (W-F25)' };
      return { ok: true, strength: 'proof', reason: 'wtcli info reports a connected terminal' };
    } catch (e) {
      return { ok: false, strength: 'weak', reason: c.cleanText(e && e.message, c.LIMITS.reasonChars, true) };
    }
  },
  version(ctx) {
    try {
      const r = run('wtcli', ctx, ['--version']);
      if (r.status !== 0) return null;
      const m = /\d+(\.\d+)+\S*/.exec(r.stdout);
      return m ? m[0] : c.cleanText(r.stdout, 40, true) || null;
    } catch {
      return null;
    }
  },
  spawn(ctx, spec) {
    const cmd = `node ${launcherCommand(spec)}`;
    const tabCwd = checkWord('the tab cwd', spec.tabCwd);
    const args = ['--json', 'new-tab', '-c', cmd, '-n', checkWord('the tab title', spec.title), '-d', tabCwd, '--background'];
    const r = run('wtcli', ctx, args, { timeoutMs: ms(ctx, c.TIMING.hostSpawnMs), connectError: WTCLI_CONNECT });
    if (r.status !== 0) throw c.hostError('host-error', `wtcli new-tab: ${reason(r)}`);
    const j = parseJson(r.stdout);
    const ref = j === undefined ? c.cleanText(r.stdout, 80, true).trim() : idFrom(j);
    if (!ref || !REF_OK.test(ref)) throw c.hostError('host-error', 'wtcli new-tab answered without a pane id');
    const pid = j && typeof j === 'object' ? Number(j.pid || j.pane_pid || j.panePid) : NaN;
    return { ref, title: spec.title, pane_pid: Number.isInteger(pid) && pid > 0 ? pid : null };
  },
  sendText(ctx, ref, text) {
    const t = c.cleanText(text, Infinity, true);
    if (t.length > c.LIMITS.sendChars) throw c.hostError('too-long');
    const r = run('wtcli', ctx, ['send-keys', '-t', refArg(ref), t], { connectError: WTCLI_CONNECT });
    if (r.status !== 0) throw c.hostError('host-error', `wtcli send-keys: ${reason(r)}`);
  },
  sendEnter(ctx, ref) {
    const r = run('wtcli', ctx, ['send-keys', '-t', refArg(ref), '--raw', '\r'], { connectError: WTCLI_CONNECT });
    if (r.status !== 0) throw c.hostError('host-error', `wtcli send-keys enter: ${reason(r)}`);
  },
  read(ctx, ref, lines = c.LIMITS.readLines) {
    const r = run('wtcli', ctx, ['capture-pane', '-t', refArg(ref)], { connectError: WTCLI_CONNECT });
    if (r.status !== 0) throw c.hostError('host-error', `wtcli capture-pane: ${reason(r)}`);
    return c.cleanText(tail(r.stdout, lines));
  },
  list(ctx) {
    const r = run('wtcli', ctx, ['--json', 'list-panes'], { connectError: WTCLI_CONNECT });
    if (r.status !== 0) throw c.hostError('host-error', `wtcli list-panes: ${reason(r)}`);
    const j = parseJson(r.stdout);
    const rows = Array.isArray(j) ? j : j && Array.isArray(j.panes) ? j.panes : [];
    const out = [];
    for (const p of rows) {
      const ref = idFrom(p);
      if (!ref) continue;
      const pid = Number(p.pid || p.pane_pid || p.panePid);
      out.push({
        ref,
        name: c.cleanText(p.title || p.name || '', 80, true),
        state: mapState(p.state || p.status),
        pid: Number.isInteger(pid) && pid > 0 ? pid : null,
        cwd: typeof p.cwd === 'string' && p.cwd ? c.cleanText(p.cwd, 400, true) : null,
        session: null,
        dead: Boolean(p.dead || p.exited || p.closed),
      });
    }
    return out;
  },
  close(ctx, ref) {
    const target = refArg(ref);
    const env = envOf(ctx);
    // B-18: never close the lead's own pane. The own-pane variables of Intelligent Terminal are UNVERIFIED; both are read.
    if ([env.WT_PANE_ID, env.WT_SESSION].some((own) => own && String(own) === target)) {
      throw c.hostError('own-pane', 'the ref is the lead\'s own pane');
    }
    const r = run('wtcli', ctx, ['kill-pane', '-t', target], { connectError: WTCLI_CONNECT });
    if (r.status !== 0) throw c.hostError('host-error', `wtcli kill-pane: ${reason(r)}`);
  },
  hostStatus(ctx, ref) {
    const r = run('wtcli', ctx, ['--json', 'pane-status', '-t', refArg(ref)], { connectError: WTCLI_CONNECT });
    if (r.status !== 0) return 'unknown';
    const j = parseJson(r.stdout);
    return mapState(j && typeof j === 'object' ? j.state || j.status : j);
  },
};

// ---------------------------------------------------------------------------------------------------------------------
// wt.exe, file mode
function windowsAppsWt(env) {
  const base = env.LOCALAPPDATA;
  return base ? path.join(base, 'Microsoft', 'WindowsApps', 'wt.exe') : null;
}

// wt.exe is never run to ask for its version: --help and --version open a message box. Presence is the whole check.
function wtProgram(ctx) {
  const env = envOf(ctx);
  const spec = binSpec('wt', env);
  const own = env[c.BIN_ENV.wt];
  if (own && String(own).trim()) return { spec, found: fs.existsSync(spec[0]) };
  const dirs = String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  for (const d of dirs) {
    const f = path.join(d, 'wt.exe');
    if (fs.existsSync(f)) return { spec: [f], found: true };
  }
  const alt = windowsAppsWt(env);
  if (alt && fs.existsSync(alt)) return { spec: [alt], found: true };
  return { spec, found: false };
}

function windowName(ctx) {
  const w = ctx.window && String(ctx.window).trim() ? String(ctx.window).trim() : c.WINDOW_DEFAULT;
  if (!w.includes('<rh>')) return w;
  const root = ctx.root || ctx.cwd || process.cwd();
  return w.replace('<rh>', require('../tmp.cjs').rootHash(root));
}

const wt = {
  id: 'wt',
  mode: 'file',
  sendSubmits: false,
  markers(env) {
    return env && env.WT_SESSION ? 'WT_SESSION=set' : null;
  },
  verify(ctx) {
    try {
      const p = wtProgram(ctx);
      if (!p.found) return { ok: false, strength: 'weak', reason: 'wt.exe was not found on PATH or in the WindowsApps folder (W-F16)' };
      return { ok: true, strength: 'weak', reason: 'wt.exe is present; file mode has no proof that the lead runs in it' };
    } catch (e) {
      return { ok: false, strength: 'weak', reason: c.cleanText(e && e.message, c.LIMITS.reasonChars, true) };
    }
  },
  version() {
    return null;
  },
  spawn(ctx, spec) {
    const cmd = launcherCommand(spec);
    const win = checkWord('the window name', windowName(ctx), { semicolon: true });
    const tabCwd = checkWord('the tab cwd', spec.tabCwd, { semicolon: true });
    const title = checkWord('the tab title', spec.title, { semicolon: true });
    const p = wtProgram(ctx);
    // `-w <name>` keeps every worker of one root in one window (W-F14); no `;` anywhere, wt.exe splits its argv on it.
    const args = ['-w', win, 'new-tab', '--title', title, '--suppressApplicationTitle', '-d', tabCwd, 'node.exe', cmd];
    const r = c.hostRun(p.spec, args, { timeoutMs: ms(ctx, c.TIMING.hostSpawnMs), exec: ctx.exec, env: ctx.env });
    if (r.status !== 0) throw c.hostError('host-error', `wt.exe new-tab: ${reason(r)}`);
    return { ref: `${win}:${title}`, title: spec.title, pane_pid: null };
  },
  sendText() {
    throw c.hostError('unsupported', 'wt.exe has no way to type into a tab');
  },
  sendEnter() {
    throw c.hostError('unsupported', 'wt.exe has no way to type into a tab');
  },
  read() {
    throw c.hostError('unsupported', 'wt.exe cannot read a tab');
  },
  list() {
    throw c.hostError('unsupported', 'wt.exe cannot list tabs');
  },
  close() {
    throw c.hostError('unsupported', 'wt.exe cannot close a tab');
  },
};

module.exports = { adapters: { wtcli, wt }, windowName };
