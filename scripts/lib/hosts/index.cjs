'use strict';
// The registry and detection of terminal hosts (design 4). Which host runs this lead session, with a proof, as the answer
// { host, mode, verified, reason, caps, version } (contract DETECT_FIELDS). Adapters are loaded lazily through
// contract.ADAPTER_MODULE, so a missing or broken adapter module only removes that host. Only the verdict is cached
// (<tmp>/host-<session>.json, 30 s); lists, screens and registrations are always read fresh by their callers.
// Order: host.prefer (when named), then full-mode hosts with an env marker, strongest proof first, then file mode (never in
// a remote session), then none. A host whose live check has not run (HOST_LIVE_CHECK 'unverified') is chosen only by an
// explicit host.prefer (M-D3). X1: herdr and hc both marked: herdr wins on the session proof; otherwise backend.prefer breaks
// the tie (default hc).
const fs = require('node:fs');
const path = require('node:path');
const C = require('./contract.cjs');

// Env variables the verdict depends on: a change of any of them makes a cached verdict stale.
const FINGERPRINT_ENV = [
  'HERDR_ENV', 'HERDR_PANE_ID', 'HC_TERMINAL_ID', 'TMUX', 'TMUX_PANE', 'WEZTERM_PANE', 'WEZTERM_UNIX_SOCKET',
  'WT_SESSION', 'WT_COM_CLSID', 'TERM_PROGRAM',
];
const COUNTED = ['verified', 'weak'];

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const text = (s, max = C.LIMITS.reasonChars) => C.cleanText(s, max, true);

// prefer(cfg): the host preferences of a config object (a missing or odd value falls back to the contract default).
// tie is backend.prefer, read only as the hc/herdr tie-break (M-D2).
function prefer(cfg) {
  const host = isObj(cfg) && isObj(cfg.host) ? cfg.host : {};
  const backend = isObj(cfg) && isObj(cfg.backend) ? cfg.backend : {};
  const p = C.CONFIG['host.prefer'].enum.includes(host.prefer) ? host.prefer : C.CONFIG['host.prefer'].default;
  const disabled = Array.isArray(host.disabled) ? host.disabled.filter((x) => C.HOST_IDS.includes(x)) : [];
  const tie = backend.prefer === 'herdr' ? 'herdr' : 'hc';
  return { prefer: p, disabled: [...new Set(disabled)], tie };
}

// remote(env, opts): why file mode is refused here, or null. opts: { exists (fs.existsSync seam), platform }.
function remote(env = process.env, opts = {}) {
  const exists = opts.exists || fs.existsSync;
  const platform = opts.platform || process.platform;
  for (const k of C.REMOTE_ENV) if (String(env[k] || '').trim()) return `${k} is set (remote or container session)`;
  for (const f of C.REMOTE_FILES) {
    try {
      if (exists(f)) return `${f} exists (container)`;
    } catch {
      /* unreadable: not a proof */
    }
  }
  if (String(env.VSCODE_IPC_HOOK_CLI || '').trim()) {
    const probe = [env.VSCODE_GIT_ASKPASS_NODE, env.VSCODE_GIT_ASKPASS_MAIN, env.BROWSER].map((v) => String(v || '')).join('\n');
    if (/vscode-server|vscode-remote/i.test(probe)) return 'a VS Code remote session';
  }
  if (platform === 'linux' && (String(env.WSL_DISTRO_NAME || '').trim() || String(env.WSL_INTEROP || '').trim())) {
    return 'a WSL lead cannot drive a Windows terminal in file mode';
  }
  return null;
}

// get(id): the adapter of a host. Throws unsupported for an unknown id or an adapter module that is missing.
function get(id) {
  if (!C.HOST_IDS.includes(id)) throw C.hostError('unsupported', `unknown host ${JSON.stringify(String(id).slice(0, 40))}`);
  let mod;
  try {
    mod = require(path.join(__dirname, C.ADAPTER_MODULE[id]));
  } catch (e) {
    throw C.hostError('unsupported', `the adapter of ${id} cannot be loaded: ${text(e && e.message, 120)}`);
  }
  const a = mod && mod.adapters && mod.adapters[id];
  if (!a) throw C.hostError('unsupported', `the module of ${id} exports no adapter`);
  return a;
}

// --- the verdict cache -------------------------------------------------------------------------------------------------
const cacheFile = (session) => {
  const tmp = require('../tmp.cjs');
  return path.join(tmp.tmpDir(), C.HOST_CACHE_FILE.replace('<session>', String(session).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64)));
};
function clearCache(session) {
  if (!session) return;
  try {
    fs.rmSync(cacheFile(session), { force: true });
  } catch {
    /* the cache is optional */
  }
}
const fingerprint = (env, prefs) => JSON.stringify([FINGERPRINT_ENV.map((k) => String(env[k] || '')), prefs]);
function readCache(session, fp, now) {
  try {
    const c = JSON.parse(fs.readFileSync(cacheFile(session), 'utf8'));
    const age = now - c.at;
    if (c.v === C.V && c.fp === fp && age >= 0 && age < C.TIMING.verdictCacheMs && isObj(c.answer) && C.DETECT_FIELDS.every((k) => k in c.answer)) return c.answer;
  } catch {
    /* no cache */
  }
  return null;
}
function writeCache(session, fp, answer, now) {
  try {
    const tmp = require('../tmp.cjs');
    fs.mkdirSync(tmp.tmpDir(), { recursive: true, mode: 0o700 });
    tmp.atomicWrite(cacheFile(session), JSON.stringify({ v: C.V, at: now, fp, answer }));
  } catch {
    /* the cache is optional */
  }
}

// --- detection ---------------------------------------------------------------------------------------------------------
// detect(opts): opts { env, session, cwd, cfg, exec, noCache, timeoutMs, platform, root, leadPid, leadTty, node } plus test seams:
//   adapters (map id -> adapter, replaces the modules), liveCheck (map id -> status, replaces HOST_LIVE_CHECK),
//   exists (fs.existsSync for remote()), now. Never throws.
function detect(opts = {}) {
  const env = opts.env || process.env;
  const now = typeof opts.now === 'number' ? opts.now : Date.now();
  const session = String(opts.session || env[C.ENV.leadSession] || '').trim();
  let hadError = false;
  try {
    const cwd = opts.cwd || process.cwd();
    let cfg = opts.cfg;
    if (cfg === undefined) {
      try {
        cfg = require('../config.cjs').load(cwd);
      } catch {
        cfg = {};
      }
    }
    const prefs = prefer(cfg);
    const fp = fingerprint(env, prefs);
    if (session && !opts.noCache) {
      const hit = readCache(session, fp, now);
      if (hit) return hit;
    }
    const platform = opts.platform || process.platform;
    const worker = isObj(cfg) && isObj(cfg.worker) ? cfg.worker : {};
    const hostCfg = isObj(cfg) && isObj(cfg.host) ? cfg.host : {};
    const root = opts.root || cwd;
    let win = typeof worker.window === 'string' && worker.window && !worker.window.includes(';') ? worker.window : '';
    if (!win) {
      try {
        win = C.WINDOW_DEFAULT.replace('<rh>', require('../tmp.cjs').rootHash(root));
      } catch {
        win = C.WINDOW_DEFAULT.replace('<rh>', 'x');
      }
    }
    const ctx = {
      env, session, root, cwd, platform, exec: opts.exec, timeoutMs: opts.timeoutMs,
      // for the tmux and WezTerm proofs; the adapters work out leadTty themselves when it is absent
      leadPid: opts.leadPid === undefined ? process.ppid : opts.leadPid, node: opts.node || process.execPath,
      ...(opts.leadTty ? { leadTty: opts.leadTty } : {}),
      window: win, warpChannel: C.WARP_CHANNELS.includes(hostCfg.warpChannel) ? hostCfg.warpChannel : C.CONFIG['host.warpChannel'].default,
    };
    const live = opts.liveCheck || C.HOST_LIVE_CHECK;
    const notes = [];
    const adapterOf = (id) => {
      try {
        return opts.adapters ? opts.adapters[id] || null : get(id);
      } catch (e) {
        notes.push(`${id}: ${text(e && e.message, 80)}`);
        return null;
      }
    };
    const markerOf = (ad) => {
      try {
        return ad && typeof ad.markers === 'function' ? ad.markers(env) : null;
      } catch {
        return null;
      }
    };
    // -> { id, ad, strength, reason } for a host that verified, else null (the failure goes to notes)
    const check = (id) => {
      const ad = adapterOf(id);
      if (!ad) return null;
      let v;
      try {
        v = ad.verify(ctx);
      } catch (e) {
        // a stopped herdr server (host-unresponsive, message starting server_not_running) is an answer: the host is gone,
        // not a failure, so the cache is not dropped for it
        if (e && /server_not_running/.test(String(e.message || ''))) notes.push(`${id}: host-gone (server_not_running)`);
        else {
          hadError = true;
          notes.push(`${id}: verify failed: ${text(e && e.message, 80)}`);
        }
        return null;
      }
      if (!v || v.ok !== true) {
        // herdr verify swallows its own errors into a reason, so a stopped server arrives here
        if (v && /server_not_running/.test(String(v.reason || ''))) notes.push(`${id}: host-gone (server_not_running)`);
        else notes.push(`${id}: ${text(v && v.reason, 100) || 'not verified'}`);
        return null;
      }
      return { id, ad, strength: v.strength === 'proof' ? 'proof' : 'weak', reason: text(v.reason) };
    };
    const answer = (hit, extra) => {
      let version = null;
      try {
        const x = hit.ad.version(ctx);
        version = typeof x === 'string' && x ? text(x, 80) : null;
      } catch {
        version = null;
      }
      const reason = text([hit.reason, extra, ...notes].filter(Boolean).join('; '));
      return { host: hit.id, mode: C.HOST_MODE[hit.id], verified: hit.strength === 'proof', reason, caps: [...C.HOST_CAPS[hit.id]], version };
    };
    const none = () => ({
      host: 'none', mode: 'none', verified: true, caps: [], version: null,
      reason: text(notes.length ? `no terminal host verified (${notes.join('; ')})` : 'no terminal host detected'),
    });
    const isFile = (id) => C.HOST_MODE[id] === 'file';
    const finish = (a) => {
      if (hadError) clearCache(session);
      else if (session) writeCache(session, fp, a, now);
      return a;
    };

    // 1. an explicit host.prefer
    if (prefs.prefer !== 'auto') {
      if (prefs.disabled.includes(prefs.prefer)) notes.push(`host.prefer ${prefs.prefer} is in host.disabled`);
      else if (prefs.prefer === 'none') return finish({ host: 'none', mode: 'none', verified: true, reason: 'host.prefer is none', caps: [], version: null });
      else {
        const why = isFile(prefs.prefer) ? remote(env, { exists: opts.exists, platform }) : null;
        if (why) notes.push(`host.prefer ${prefs.prefer} refused: ${why}`);
        else {
          const hit = check(prefs.prefer);
          if (hit) return finish(answer(hit, `host.prefer=${prefs.prefer}`));
          notes.push(`host.prefer ${prefs.prefer} did not verify`);
        }
      }
    }

    // 2. full-mode hosts with an env marker, strongest proof first
    const usable = (id) => !prefs.disabled.includes(id);
    const hits = [];
    for (const id of C.DETECT_FULL_ORDER) {
      if (!usable(id) || id === prefs.prefer) continue; // a failed explicit prefer is not asked twice
      const ad = adapterOf(id);
      if (!ad || !markerOf(ad)) continue;
      if (!COUNTED.includes(live[id])) {
        notes.push(`${id} is ${live[id] || 'unverified'}: only host.prefer=${id} selects it`);
        continue;
      }
      const hit = check(id);
      if (hit) hits.push(hit);
    }
    if (hits.length) {
      const proofs = hits.filter((h) => h.strength === 'proof');
      const pool = proofs.length ? proofs : hits;
      let win = pool[0];
      const pair = pool.filter((h) => h.id === 'herdr' || h.id === 'hc');
      if (pair.length === 2) win = pair.find((h) => h.id === prefs.tie) || pair[0];
      const others = hits.filter((h) => h !== win).map((h) => h.id);
      return finish(answer(win, others.length ? `also verified: ${others.join(', ')}; /ghorc:setup host picks one` : ''));
    }

    // 3. file mode: only when no full host verified, never in a remote or container session
    const why = remote(env, { exists: opts.exists, platform });
    if (why) notes.push(`file mode refused: ${why}`);
    else {
      for (const id of C.DETECT_FILE_ORDER) {
        if (!usable(id) || id === prefs.prefer) continue;
        const ad = adapterOf(id);
        if (!ad || !markerOf(ad)) continue;
        if (!COUNTED.includes(live[id])) {
          notes.push(`${id} is ${live[id] || 'unverified'}: only host.prefer=${id} selects it`);
          continue;
        }
        const hit = check(id);
        if (hit) return finish(answer(hit, ''));
      }
    }

    // 4. none
    return finish(none());
  } catch (e) {
    return { host: 'none', mode: 'none', verified: true, reason: text(`detection failed: ${e && e.message}`), caps: [], version: null };
  }
}

module.exports = { ids: C.HOST_IDS, get, detect, clearCache, prefer, remote };
