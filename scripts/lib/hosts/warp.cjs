'use strict';
// Warp adapter, file mode. Warp has no CLI to open a tab, so a spawn writes a one-tab "tab config" TOML into the channel's
// tab_configs folder and opens the deeplink <scheme>://tab_config/<stem> through the platform URI opener. The tab runs the
// fixed ASCII command `node l-<u8>.cjs` in W; nothing else is typed. Every other verb throws `unsupported`.
// The folder names, the TOML keys and the new_window query are UNVERIFIED (live checks L-W0, L-W1): they are kept in the
// constants below so a live check changes one line.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const c = require('./contract.cjs');

const CONFIG_DIR = { stable: '.warp', preview: '.warp-preview' }; // under the home directory, then tab_configs
const TAB_DIR = 'tab_configs';
// W-F8: the oldest Warp that reads tab_config deeplinks. UNVERIFIED (L-W0); an unknown version passes the gate.
const MIN_VERSION = [2025, 10, 0];
const STEM_RE = /^ghorc-[0-9a-f]{8}$/;
const CTRL = /[\x00-\x1f\x7f]/;

function binSpec(id, env, dflt) {
  return require('../backend.cjs').binSpec(c.BIN_ENV[id], dflt, env);
}
const envOf = (ctx) => (ctx && ctx.env) || process.env;
const homeOf = (ctx) => envOf(ctx).HOME || envOf(ctx).USERPROFILE || os.homedir();

function opener(ctx) {
  const platform = ctx.platform || process.platform;
  const dflt = c.WARP_OPENER[platform] || c.WARP_OPENER.other;
  return binSpec('warp-open', envOf(ctx), dflt);
}

function dirFor(ctx, channel) {
  return path.join(homeOf(ctx), CONFIG_DIR[channel], TAB_DIR);
}

// auto: the stable folder unless only the preview folder exists on this machine.
function channelOf(ctx) {
  const want = ctx.warpChannel || c.CONFIG['host.warpChannel'].default;
  if (want === 'stable' || want === 'preview') return want;
  const has = (ch) => fs.existsSync(path.join(homeOf(ctx), CONFIG_DIR[ch]));
  return !has('stable') && has('preview') ? 'preview' : 'stable';
}

// "v0.2026.01.14.08.02.stable_01" or "0.2026.1.14": the first numbers after the leading zero are year, month, day.
function parseVersion(text) {
  const m = /v?0?\.?(\d{4})\.(\d{1,2})\.(\d{1,2})/.exec(String(text || ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
function olderThan(v, min) {
  for (let i = 0; i < 3; i += 1) {
    if (v[i] !== min[i]) return v[i] < min[i];
  }
  return false;
}

function nearestWritable(dir) {
  let d = dir;
  for (let i = 0; i < 6 && d; i += 1) {
    if (fs.existsSync(d)) {
      try {
        fs.accessSync(d, fs.constants.W_OK);
        return true;
      } catch {
        return false;
      }
    }
    const up = path.dirname(d);
    if (up === d) return false;
    d = up;
  }
  return false;
}

// A TOML basic string. JSON escapes cover backslash, quote and every C0 control; DEL and CR/LF are refused earlier.
function tomlString(s) {
  return JSON.stringify(String(s));
}

function tomlFor(title, tabCwd, command) {
  return [
    `name = ${tomlString(title)}`,
    '',
    '[[panes]]',
    'id = "main"',
    'type = "terminal"',
    `directory = ${tomlString(tabCwd)}`,
    `commands = [${tomlString(command)}]`,
    '',
  ].join('\n');
}

function refOf(channel, stem) {
  return `${channel}:${stem}`;
}
function parseRef(ref) {
  const m = /^(stable|preview):(ghorc-[0-9a-f]{8})$/.exec(String(ref || ''));
  return m ? { channel: m[1], stem: m[2] } : null;
}

const warp = {
  id: 'warp',
  mode: 'file',
  sendSubmits: false,
  markers(env) {
    return env && env.TERM_PROGRAM === 'WarpTerminal' ? 'TERM_PROGRAM=WarpTerminal' : null;
  },
  verify(ctx) {
    try {
      const v = warp.version(ctx);
      const parsed = parseVersion(v);
      if (parsed && olderThan(parsed, MIN_VERSION)) {
        return { ok: false, strength: 'weak', reason: `Warp ${v} is older than the tab_config deeplink release; update Warp (W-F8)` };
      }
      const dir = dirFor(ctx, channelOf(ctx));
      if (!nearestWritable(dir)) return { ok: false, strength: 'weak', reason: `the tab_configs folder ${dir} is not writable` };
      return { ok: true, strength: 'weak', reason: 'Warp tab_configs folder is writable; file mode has no proof that the lead runs in it' };
    } catch (e) {
      return { ok: false, strength: 'weak', reason: c.cleanText(e && e.message, c.LIMITS.reasonChars, true) };
    }
  },
  version(ctx) {
    const v = envOf(ctx).TERM_PROGRAM_VERSION;
    return v ? c.cleanText(v, 60, true) : null;
  },
  spawn(ctx, spec) {
    const name = path.basename(String(spec.launcher || ''));
    const m = /^l-([0-9a-f]{8})\.cjs$/.exec(name);
    if (!m) throw c.hostError('bad-path', `the launcher name ${JSON.stringify(name)} is not l-<u8>.cjs`);
    const stem = `ghorc-${m[1]}`;
    const tabCwd = String(spec.tabCwd || '');
    const title = String(spec.title || spec.name || '');
    for (const [label, v] of [['the tab cwd', tabCwd], ['the tab title', title]]) {
      if (!v || c.PATH_BAD_ALL.test(v) || CTRL.test(v)) throw c.hostError('bad-path', `${label} holds a character the host would misparse`);
    }
    const channel = channelOf(ctx);
    const dir = dirFor(ctx, channel);
    try {
      fs.mkdirSync(dir, { recursive: true }); // W-F9: the folder is created when Warp has not made it yet
      fs.writeFileSync(path.join(dir, `${stem}.toml`), tomlFor(title, tabCwd, `node ${name}`), { mode: 0o600 });
    } catch (e) {
      throw c.hostError('host-error', `cannot write the Warp tab config: ${c.cleanText(e && e.message, c.LIMITS.reasonChars, true)}`);
    }
    // W-F12: a lead outside Warp has no window to add a tab to, so ask for a new one (the query name is UNVERIFIED).
    const outside = envOf(ctx).TERM_PROGRAM !== 'WarpTerminal';
    const uri = `${c.WARP_SCHEME[channel]}://tab_config/${stem}${outside ? '?new_window=true' : ''}`;
    const prog = opener(ctx);
    const platform = ctx.platform || process.platform;
    const args = platform === 'darwin' ? ['-g', uri] : [uri]; // -g: do not steal focus
    let r;
    try {
      r = c.hostRun(prog, args, { timeoutMs: ctx.timeoutMs || c.TIMING.hostSpawnMs, exec: ctx.exec, env: ctx.env });
    } catch (e) {
      warp.removeConfig(ctx, refOf(channel, stem));
      throw e;
    }
    // explorer.exe answers 1 for a URI it handled; every other opener answers 0.
    const explorer = /(^|[\\/])explorer(\.exe)?$/i.test(prog[0]);
    if (r.status !== 0 && !(explorer && r.status === 1)) {
      warp.removeConfig(ctx, refOf(channel, stem));
      throw c.hostError('host-error', `${path.basename(prog[0])}: ${c.cleanText(r.stderr || r.stdout, c.LIMITS.reasonChars, true)}`);
    }
    return { ref: refOf(channel, stem), title: spec.title, pane_pid: null };
  },
  // Not in the adapter interface: worker.cjs may call it once U.launch.json exists (A-10). Never throws.
  removeConfig(ctx, ref) {
    const p = parseRef(ref);
    if (!p || !STEM_RE.test(p.stem)) return false;
    try {
      fs.rmSync(path.join(dirFor(ctx, p.channel), `${p.stem}.toml`), { force: true });
      return true;
    } catch {
      return false;
    }
  },
  sendText() {
    throw c.hostError('unsupported', 'Warp has no way to type into a tab');
  },
  sendEnter() {
    throw c.hostError('unsupported', 'Warp has no way to type into a tab');
  },
  read() {
    throw c.hostError('unsupported', 'Warp cannot read a tab');
  },
  list() {
    throw c.hostError('unsupported', 'Warp cannot list tabs');
  },
  close() {
    throw c.hostError('unsupported', 'Warp cannot close a tab');
  },
};

module.exports = { adapters: { warp }, MIN_VERSION, parseVersion, dirFor };
