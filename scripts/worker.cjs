'use strict';
// node scripts/worker.cjs <verb> ...: the lead's one door to the terminal hosts (0.21.0). It is the only caller of host CLIs
// (through scripts/lib/hosts/*.cjs adapters), writes the registration of every worker it starts, and reads the status files
// the worker's hooks write. Verbs, options, output lines, exit codes and error codes are the contract's
// (scripts/lib/hosts/contract.cjs: API.cli, OUTPUT, EXIT, ERRORS). Worker-supplied text is printed only as a JSON string
// after a fixed key, with controls stripped (B-27).
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const c = require('./lib/hosts/contract.cjs');
const tmp = require('./lib/tmp.cjs');
const rootLib = require('./lib/root.cjs');

const fail = (code, message) => c.hostError(code, message);

// ---------------------------------------------------------------------------------------------------------------------
// Arguments
const COMMON = { val: ['session', 'root'], bool: ['json'] };
const SPECS = {
  host: { val: [], bool: [], pos: [0, 0] },
  spawn: { val: ['name', 'model', 'effort', 'cwd', 'clone', 'brief', 'role', 'host'], bool: ['profile'], pos: [0, 0] },
  wait: { val: ['until', 'after', 'timeout'], bool: ['mine'], pos: [0, Infinity] },
  status: { val: [], bool: ['all'], pos: [0, Infinity] },
  send: { val: [], bool: [], pos: [2, 2] },
  read: { val: ['lines'], bool: [], pos: [1, 1] },
  close: { val: [], bool: ['force'], pos: [1, 1] },
  cancel: { val: ['reason'], bool: ['hard'], pos: [1, 1] },
  resume: { val: [], bool: [], pos: [1, 1] },
  adopt: { val: [], bool: ['all'], pos: [0, 1] },
  list: { val: [], bool: ['all'], pos: [0, 0] },
};

function parseArgs(verb, args) {
  const spec = SPECS[verb];
  const val = [...COMMON.val, ...spec.val];
  const bool = [...COMMON.bool, ...spec.bool];
  const opts = {};
  const pos = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') {
      pos.push(...args.slice(i + 1));
      break;
    }
    if (!a.startsWith('--')) {
      pos.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const key = a.slice(2, eq < 0 ? undefined : eq);
    if (bool.includes(key)) {
      if (eq >= 0) throw fail('bad-args', `--${key} takes no value`);
      opts[key] = true;
    } else if (val.includes(key)) {
      let v;
      if (eq >= 0) v = a.slice(eq + 1);
      else {
        v = args[i + 1];
        if (v === undefined || v.startsWith('--')) throw fail('bad-args', `--${key} needs a value`);
        i++;
      }
      opts[key] = v;
    } else throw fail('bad-args', `unknown option ${a}`);
  }
  if (pos.length < spec.pos[0] || pos.length > spec.pos[1]) throw fail('bad-args', `${verb}: wrong number of arguments`);
  return { opts, pos };
}

// ---------------------------------------------------------------------------------------------------------------------
// Context
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
function sleepDefault(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// One config value by the contract's CONFIG rules; a wrong type or range gives the default.
function conf(cfg, key) {
  const spec = c.CONFIG[key];
  let v = cfg;
  for (const k of key.split('.')) v = isObj(v) ? v[k] : undefined;
  if (v === undefined) return spec.default;
  if (spec.enum) return spec.enum.includes(v) ? v : spec.default;
  if (spec.arrayOf) return Array.isArray(v) && v.every((x) => spec.arrayOf.includes(x)) ? v : spec.default;
  if (spec.min !== undefined) return typeof v === 'number' && Number.isFinite(v) && v >= spec.min && v <= spec.max ? v : spec.default;
  if (spec.string) return typeof v === 'string' && !(spec.noChars && v.includes(spec.noChars)) ? v : spec.default;
  return v;
}
const strings = (v) => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? v : []);

function makeCtx(opts, deps) {
  const env = deps.env || process.env;
  const cwd = deps.cwd || process.cwd();
  const W = deps.workers || require('./lib/workers.cjs');
  const x = {
    deps, env, cwd, W,
    platform: deps.platform || process.platform,
    now: deps.now || Date.now,
    sleep: deps.sleep || sleepDefault,
    out: deps.out || ((s) => process.stdout.write(`${s}\n`)),
    err: deps.err || ((s) => process.stderr.write(`${s}\n`)),
    session: String(opts.session || env[c.ENV.leadSession] || ''),
    root: opts.root ? path.resolve(opts.root) : rootLib.projectRoot(cwd),
    json: Boolean(opts.json),
  };
  let cfg = deps.cfg;
  x.cfg = () => {
    if (!cfg) cfg = require('./lib/config.cjs').load(cwd);
    return cfg;
  };
  let tabs = null;
  x.tabs = () => {
    if (!tabs) tabs = require('./lib/tabs.cjs');
    return tabs;
  };
  x.tset = () => x.tabs().settings(x.cfg());
  let pid;
  x.leadPid = () => {
    if (pid === undefined) {
      try {
        pid = deps.leadPid !== undefined ? deps.leadPid : W.claudePid({ env, exec: deps.exec });
      } catch {
        pid = null;
      }
    }
    return pid;
  };
  x.hosts = () => deps.hosts || require('./lib/hosts/index.cjs');
  x.hostCtx = () => {
    const win = conf(x.cfg(), 'worker.window') || c.WINDOW_DEFAULT;
    return {
      env, session: x.session, root: x.root, cwd, platform: x.platform, exec: deps.exec,
      window: win.replace('<rh>', tmp.rootHash(x.root)), warpChannel: conf(x.cfg(), 'host.warpChannel'),
      leadPid: x.leadPid() || undefined, node: process.execPath,
    };
  };
  x.procOpts = () => ({ platform: x.platform, exec: deps.exec });
  return x;
}

const mine = (x, reg) => {
  const pid = x.leadPid();
  if (!x.session && !pid) return true; // nothing to compare with
  return (Boolean(x.session) && reg.lead_session === x.session) || (Boolean(pid) && reg.lead_pid === pid);
};
function needReg(x, name, { own = false } = {}) {
  if (!c.isName(name)) throw fail('bad-name', `${JSON.stringify(String(name))} is not a worker name`);
  const reg = x.W.findByName(x.root, name);
  if (!reg) throw fail('not-found', `no registration named ${name} in ${x.root}`);
  if (own && !mine(x, reg)) throw fail('not-mine', `${name} belongs to another lead: run worker.cjs adopt ${name} first`);
  return reg;
}

// ---------------------------------------------------------------------------------------------------------------------
// State of a registration
function snapshot(x, reg) {
  const W = x.W;
  return { status: W.readStatus(reg.uuid), launch: W.readLaunch(reg.uuid), ended: W.readEnded(reg.uuid), lead: W.readLead(reg.uuid) };
}
const claudePidOf = (s) => (s.status && Number.isInteger(s.status.claude_pid) ? s.status.claude_pid : s.launch && Number.isInteger(s.launch.claude_child_pid) ? s.launch.claude_child_pid : null);
const launcherPidOf = (s) => (s.launch && Number.isInteger(s.launch.launcher_pid) ? s.launch.launcher_pid : null);

// F8: the start of a processId() record as epoch ms (win32 CIM ticks, darwin lstart text, linux clock ticks since boot), null when it
// cannot be worked out. A process that started before the registration cannot be the worker's, so it is never recorded.
function startMs(x, id) {
  try {
    const p = x.platform;
    if (p === 'win32') return /^[0-9]+$/.test(String(id.start)) ? Math.round((Number(id.start) - 621355968000000000) / 10000) : null;
    if (p === 'linux') {
      const bt = /^btime ([0-9]+)/m.exec(fs.readFileSync('/proc/stat', 'utf8'));
      return bt && /^[0-9]+$/.test(String(id.start)) ? Number(bt[1]) * 1000 + (Number(id.start) / 100) * 1000 : null;
    }
    const t = Date.parse(String(id.start));
    return Number.isFinite(t) ? t : null;
  } catch {
    return null;
  }
}
const STARTED_SLACK_MS = 2000;

// true / false / null for one pid. Only the cheap probe unless `record`: then the first sighting of a live pid records its image
// and start time in U.lead.json (H6); `verify` runs the full identity check (pid reuse reads as gone).
function pidState(x, reg, s, kind, pid, { record = false, verify = false } = {}) {
  if (!Number.isInteger(pid)) return null;
  if (!x.W.pidAlive(pid)) return false;
  const rec = s.lead && s.lead.pids && s.lead.pids[kind];
  if (rec && rec.pid === pid) return verify ? x.W.sameProcess(rec, x.procOpts()) : true;
  if (record) {
    const id = x.W.processId(pid, x.procOpts());
    const born = id ? startMs(x, id) : null;
    const older = born !== null && Number(reg.spawned_at) > 0 && born < Number(reg.spawned_at) - STARTED_SLACK_MS;
    if (id && !older) {
      x.W.writeLead(reg.uuid, { pids: { [kind]: id } });
      if (s.lead) s.lead.pids = { claude: null, launcher: null, ...(s.lead.pids || {}), [kind]: id };
    }
  }
  return true;
}
function aliveOf(x, reg, s, opts) {
  return { claude: pidState(x, reg, s, 'claude', claudePidOf(s), opts), launcher: pidState(x, reg, s, 'launcher', launcherPidOf(s), opts) };
}

function stateOf(x, reg, s, { alive, inHostList = null, hostDown = false, waitedMs, now } = {}) {
  const t = now === undefined ? x.now() : now;
  return x.W.effectiveState({
    reg, status: s.status, launch: s.launch, ended: s.ended, now: t,
    waitedMs: waitedMs === undefined ? t - (Number(reg.spawned_at) || 0) : waitedMs,
    alive: alive || { claude: null, launcher: null }, inHostList, hostDown, idleMin: x.tset().idleMin,
  });
}

const q = (s, n = 300) => JSON.stringify(c.cleanText(s, n, true));
// P-F6: a worker that never reached a hook in full mode: the dialog line on its screen, when there is one.
const START_DIALOG = /trust|do you want|would you like|sign in|log in|login|press enter|choose|select/i;
function dialogHint(x, reg, s) {
  try {
    if (c.HOST_MODE[reg.host] !== 'full' || !s.lead || !s.lead.ref || !can(reg.host, 'read')) return '';
    const text = adapterOf(x, reg.host).read(x.hostCtx(), s.lead.ref, c.LIMITS.readLines);
    const hit = c.cleanText(text, Infinity).split(/\r?\n/).map((l) => l.trim()).filter((l) => START_DIALOG.test(l)).pop();
    return hit ? `screen: ${hit}` : '';
  } catch {
    return '';
  }
}
function workerLine(x, reg, state, s, now) {
  let line = `${reg.name} ${state} u8=${c.u8(reg.uuid)} ts=${s.status ? s.status.ts : reg.spawned_at}`;
  if (s.status) line += ` quiet=${Math.floor(x.W.quietFor(s.status, now) / 1000)}`;
  const fresh = x.W.freshResult(reg);
  if (fresh) line += ` result=${q(fresh.line)}`;
  if (state === 'blocked' && s.status && s.status.waiting_for) line += ` waiting_for=${q(s.status.waiting_for)}`;
  const hint = state === 'never_started' && !(s.status && s.status.detail) ? dialogHint(x, reg, s) : '';
  if ((s.status && s.status.detail) || hint) line += ` detail=${q((s.status && s.status.detail) || hint)}`;
  return line;
}

// ---------------------------------------------------------------------------------------------------------------------
// Hosts
function adapterOf(x, id) {
  const ad = x.hosts().get(id);
  if (!ad) throw fail('unsupported', `no adapter for ${id}`);
  return ad;
}
const can = (id, verb) => (verb === 'send' ? c.HOST_CAPS[id].includes('send') : c.HOST_CAPS[id].includes(verb));

function detectHost(x, forced) {
  let cfg = x.cfg();
  if (forced) {
    if (!c.HOST_IDS.includes(forced)) throw fail('bad-args', `unknown host ${forced}`);
    cfg = { ...cfg, host: { ...(isObj(cfg.host) ? cfg.host : {}), prefer: forced } };
  }
  const a = x.hosts().detect({ env: x.env, session: x.session, cwd: x.cwd, cfg, exec: x.deps.exec });
  if (forced && a.host !== forced) throw fail('unsupported', `host ${forced} is not usable here: ${c.cleanText(a.reason, c.LIMITS.reasonChars, true)}`);
  return a;
}
function refuseRemote(x, mode) {
  if (mode !== 'file') return;
  const hs = x.hosts();
  const why = typeof hs.remote === 'function' ? hs.remote(x.env) : null;
  if (why) throw fail('remote', why);
}

// One list call per host id, with the verdict of what a failure means: host-missing is down at once, host-unresponsive after a
// second failure in a row (fails is kept by the caller), host-error is not a verdict.
function hostRows(x, id, memo) {
  const ad = adapterOf(x, id);
  if (!can(id, 'list')) return { rows: null, down: false };
  const m = memo || {};
  try {
    const rows = ad.list(x.hostCtx());
    m.fails = 0;
    return { rows: Array.isArray(rows) ? rows : [], down: false };
  } catch (e) {
    if (!c.isHostError(e)) return { rows: null, down: false };
    if (e.code === 'host-missing') return { rows: null, down: true };
    if (e.code === 'host-unresponsive' && /server_not_running/.test(String(e.message))) return { rows: null, down: true }; // herdr: its server is stopped
    if (e.code === 'host-unresponsive') {
      m.fails = (m.fails || 0) + 1;
      return { rows: null, down: m.fails >= 2 };
    }
    return { rows: null, down: false };
  }
}
function inList(rows, reg, s) {
  if (!rows) return null;
  const ref = s.lead && s.lead.ref;
  const sid = s.status && s.status.session_id;
  return rows.some((r) => (ref && r.ref === ref) || (sid && r.session === sid) || r.name === reg.name);
}

// A-02: the ref to act on is the one the host list shows now (found by ref, else by the worker's session id); null when gone.
function revalidate(x, reg, ad, s) {
  const lead = s.lead || x.W.readLead(reg.uuid);
  if (!lead || !lead.ref) throw fail('io', `no host reference recorded for ${reg.name}`);
  if (!can(reg.host, 'list')) return { ref: lead.ref, row: null };
  const rows = ad.list(x.hostCtx());
  const sid = s.status && s.status.session_id;
  const row = (Array.isArray(rows) ? rows : []).find((r) => r.ref === lead.ref) || (sid && rows.find((r) => r.session === sid)) || null;
  if (!row) return { ref: null, row: null };
  if (row.ref !== lead.ref) x.W.writeLead(reg.uuid, { ref: row.ref });
  return { ref: row.ref, row };
}
function ownPane(x, ref, row) {
  const pid = x.leadPid();
  if (row && Number.isInteger(row.pid) && (row.pid === pid || row.pid === process.pid || row.pid === process.ppid)) return true;
  for (const k of ['HERDR_PANE_ID', 'TMUX_PANE', 'WEZTERM_PANE', 'HC_TERMINAL_ID']) {
    const v = String(x.env[k] || '').trim();
    if (v && (v === ref || String(ref).split('|').includes(v))) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------------------------------
// host
function cmdHost(x) {
  const a = detectHost(x, null);
  const live = c.HOST_LIVE_CHECK[a.host] || 'unverified';
  if (x.json) {
    x.out(JSON.stringify({ host: a.host, mode: a.mode, verified: a.verified, reason: c.cleanText(a.reason, c.LIMITS.reasonChars, true), caps: a.caps, version: a.version, liveCheck: live }));
    return c.EXIT.OK;
  }
  x.out(`host: ${a.host} (${a.mode}, ${a.verified ? 'verified' : 'weak'})`);
  x.out(`reason: ${c.cleanText(a.reason, c.LIMITS.reasonChars, true)}`);
  x.out(`caps: ${a.caps.length ? a.caps.join(',') : '-'}`);
  x.out(`version: ${a.version || '-'}`);
  x.out(`live-check: ${live}`);
  return c.EXIT.OK;
}

// ---------------------------------------------------------------------------------------------------------------------
// spawn
const canon = (p) => rootLib.canonPath(p);
const within = (child, parent) => {
  const a = canon(child);
  const b = canon(parent);
  const r = path.relative(b, a);
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
};
function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}
function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}
const pluginLaunch = () => path.resolve(__dirname, 'launch.cjs');

function writeLauncher(x, reg, file) {
  const src = c.LAUNCHER_SOURCE.replace('<PLUGIN_LAUNCH>', JSON.stringify(pluginLaunch())).replace('<U>', JSON.stringify(reg.uuid));
  tmp.atomicWrite(file, src);
}

// The host's spawn, and for Warp (a URI the OS may drop, W-F11) the wait for U.launch.json with one retry; the generated
// config file is removed once claude launched, or on failure.
const WARP_LAUNCH_WAIT_MS = 20000;
function startOnHost(x, ad, reg, spec) {
  const hctx = x.hostCtx();
  const waitLaunch = () => {
    const end = x.now() + WARP_LAUNCH_WAIT_MS;
    for (;;) {
      if (x.W.readLaunch(reg.uuid)) return true;
      if (x.now() >= end) return false;
      x.sleep(250);
    }
  };
  const cleanup = (r) => {
    try {
      if (typeof ad.removeConfig === 'function') ad.removeConfig(hctx, r.ref);
    } catch {
      /* removeConfig never throws; a stray file is harmless */
    }
  };
  let res = ad.spawn(hctx, spec);
  if (reg.host === 'warp') {
    if (!waitLaunch()) {
      cleanup(res);
      res = ad.spawn(hctx, spec);
      waitLaunch();
    }
    cleanup(res);
  }
  return res;
}

// B-08, fail closed: the env names a profile drops (spec.unsetEnv) must really be dropped. An adapter that consumes
// spec.unsetEnv itself says so with appliesUnsetEnv === true. Otherwise, on POSIX, tmux and hc get an env -u prefix of argv (hc
// scrubs the launcher names itself, so it gets only the extra names; tmux runs argv as given, so it gets both). A direct host
// that can do neither (herdr: its adapter keeps argv from --session-id on and passes env only as pairs; any direct host on win32)
// is refused with "unsupported" and nothing is started. Launcher hosts scrub inside the launcher and never come here.
const SCRUB_PREFIX = { tmux: true, hc: false };
function scrubArgv(x, host, ad, argv, unsetEnv) {
  const extra = Array.isArray(unsetEnv) ? unsetEnv : [];
  if (ad && ad.appliesUnsetEnv === true) return argv;
  const canPrefix = x.platform !== 'win32' && host in SCRUB_PREFIX;
  if (!canPrefix) {
    if (extra.length) throw fail('unsupported', `${host} cannot drop the environment a worker profile asks to drop (${extra.join(', ')}) on ${x.platform}: use a host that runs the launcher (wezterm, wt, warp) or tmux/hc on a POSIX system`);
    return argv;
  }
  const base = SCRUB_PREFIX[host] ? [...c.LAUNCHER_UNSET, ...Object.keys(x.env).filter((k) => k.startsWith(c.LAUNCHER_UNSET_PREFIX))] : [];
  const names = [...new Set([...base, ...extra])];
  if (!names.length) return argv;
  return ['env', ...names.flatMap((n) => ['-u', n]), ...argv];
}

function profileModule(x) {
  if (x && x.deps && x.deps.profile) return x.deps.profile;
  return require('./lib/profile.cjs');
}

// The service answers the known dialogs of a starting session (the trust question above all) only in a pane this call has
// named: `ghorc expect` (protocol 4.9). The herdr adapter calls it between `tab create` and `agent start`, so that the
// question is answered while herdr waits for the agent. A `conflict` (a storm, a quarantine or the limit episode: protocol
// 4.12, 4.13) holds the start. No service, no ghorc.exe beside the plugin, or any other error: the spawn goes on as it did
// without it.
function expectDialogs(x, pane, cwd, name, uuid) {
  const exe = path.join(__dirname, '..', 'bin', 'ghorc.exe');
  const args = ['expect', '--pane', pane, '--cwd', cwd, '--title', name, '--session-id', uuid, '--ttl', '120', '--json'];
  let held = null;
  try {
    let said = null;
    if (x.deps.expect) said = x.deps.expect(exe, args);
    else if (isFile(exe)) said = spawnSync(exe, args, { timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', windowsHide: true, env: x.env });
    const answer = JSON.parse(said.stdout);
    if (answer.ok === false && answer.error.code === 'conflict') held = String(answer.error.message);
  } catch {
    /* no answer to read: the dialog waits for the owner, as before */
  }
  if (held !== null) throw fail('held', held);
}

function cmdSpawn(x, o) {
  const W = x.W;
  const cfg = x.cfg();
  const ts = x.tset();
  for (const k of ['name', 'model', 'effort', 'brief']) if (!o[k]) throw fail('bad-args', `spawn needs --${k}`);
  if (Boolean(o.cwd) === Boolean(o.clone)) throw fail('bad-args', 'spawn needs exactly one of --cwd and --clone');
  const name = o.name;
  if (!c.isName(name)) throw fail('bad-name', `${JSON.stringify(name)} does not match ${c.NAME_RE}`);
  const parsed = x.tabs().parseName(name, ts.leadPrefix, ts.talkPrefix);
  if (!parsed || !parsed.ok) throw fail('bad-name', `${name}: ${parsed && parsed.why}`);
  const role = o.role || parsed.role;
  if (!c.ROLES.includes(role)) throw fail('bad-args', `--role is one of ${c.ROLES.join(', ')}`);
  if (role !== parsed.role) throw fail('bad-name', `${name} is named as ${parsed.role === 'interlocutor' ? 'an' : 'a'} ${parsed.role}, not a ${role}`);
  if (!x.tabs().MODELS.includes(o.model)) throw fail('bad-args', `--model is one of ${x.tabs().MODELS.join(', ')}`);
  if (!x.tabs().EFFORTS.includes(o.effort)) throw fail('bad-args', `--effort is one of ${x.tabs().EFFORTS.join(', ')}`);

  // the worker profile (G-a, G-b): the words come from the profile code, never from the command line
  const profOn = isObj(cfg.isolation) && cfg.isolation.workerProfile === true;
  if (o.clone && !o.profile) throw fail(profOn ? 'profile-required' : 'profile-off', '--clone needs --profile (and isolation.workerProfile)');
  if (o.profile && !profOn) throw fail('profile-off', '--profile given while isolation.workerProfile is off');
  if (o.profile && role !== 'worker') throw fail('bad-args', 'a lead is never started with the worker profile');
  if (profOn && role === 'worker' && !o.profile) throw fail('profile-required', 'isolation.workerProfile is on: a worker spawn needs --profile');
  let profileWords = [];
  let profileEnv = null;
  let outbox = null;
  if (o.profile) {
    const prof = profileModule(x);
    const st = prof.startState(x.root, cfg);
    if (!st.ok) throw fail('profile-refused', st.text);
    profileWords = prof.claudeWords(x.root, cfg);
    profileEnv = prof.envWords(cfg, x.root);
    outbox = prof.outboxDir(x.root);
  }
  let cwd = path.resolve(x.cwd, o.cwd || o.clone || '.');
  if (o.clone) {
    const cl = require('./lib/clone.cjs');
    if (!cl.cloneOn(cfg)) throw fail('profile-off', '--clone given while isolation.clone is off');
    if (!cl.insideClones(cwd)) throw fail('bad-path', `${cwd} is not a ghorc clone directory`);
  }
  if (!isDir(cwd)) throw fail('bad-path', `${cwd} is not a directory`);
  const brief = path.resolve(x.cwd, o.brief);
  if (!isFile(brief)) throw fail('bad-path', `${brief} is not a file`);
  for (const p of [cwd, brief, x.root, tmp.tmpDir()]) if (c.PATH_BAD_ALL.test(p)) throw fail('bad-path', 'a path holds NUL, CR or LF');
  if (o.profile) {
    if (canon(brief) !== canon(path.join(outbox, `${name}-brief.md`))) throw fail('bad-path', `with --profile the brief is ${outbox}/${name}-brief.md`);
  } else if (![x.root, cwd].some((d) => within(brief, d))) throw fail('bad-path', 'the brief must lie inside the lead root or the spawn cwd');
  const prompt = c.launchPrompt(brief, cwd); // throws bad-path

  const ans = detectHost(x, o.host || null);
  if (ans.mode === 'none' || !can(ans.host, 'spawn')) throw fail('unsupported', `no terminal host to spawn in (${c.cleanText(ans.reason, 120, true)}): use the Agent tool`);
  refuseRemote(x, ans.mode);
  const ad = adapterOf(x, ans.host);
  const base = (x.deps.claudeArgv || require('./lib/claude-argv.cjs')).resolve({ env: x.env, platform: x.platform });
  const cargv = x.deps.claudeArgv || require('./lib/claude-argv.cjs');

  if (!W.ensureDir()) throw fail('io', `${W.dir()} is not a private directory`);
  try {
    W.prune(x.now());
  } catch {
    /* housekeeping only */
  }
  const lock = W.spawnLockPath(x.root);
  if (!W.acquireLock(lock, 15000)) throw fail('busy', 'another spawn of this project is in progress');
  try {
    const now0 = x.now();
    const existing = W.findByName(x.root, name);
    if (existing) {
      const es = snapshot(x, existing);
      const st = stateOf(x, existing, es, { alive: aliveOf(x, existing, es, {}), now: now0 }); // F4: a dead worker does not hold its name
      if (!W.isTerminal(st)) throw fail('name-taken', `${name} is registered and ${st} (B-17)`);
    }
    const live = W.liveCount({ root: x.root, leadSession: x.session || undefined, leadPid: x.leadPid() || undefined, now: now0 });
    if (live >= ts.maxWorkers) throw fail('capacity', `tabs.maxWorkers is ${ts.maxWorkers} and ${live} workers are live`);
    if (isObj(cfg.capacity) && cfg.capacity.enabled === true) {
      const n = x.deps.agentCount ? x.deps.agentCount() : require('./lib/capacity.cjs').liveWorkers(x.session, ts.leadPrefix, undefined, { talkPrefix: ts.talkPrefix });
      const limit = require('./lib/capacity.cjs').settings(cfg).agents;
      if (Number.isInteger(n) && n >= limit) throw fail('capacity', `capacity.agents is ${limit} and ${n} agents run on this machine`);
    }
    const recent = W.listRegistrations({ root: x.root }).slice(0, c.LIMITS.neverStartedInARow);
    if (recent.length === c.LIMITS.neverStartedInARow && recent.every((r) => { const rs = snapshot(x, r); return stateOf(x, r, rs, { alive: aliveOf(x, r, rs, {}), now: now0 }) === 'never_started'; })) {
      throw fail('start-failures', `the last ${c.LIMITS.neverStartedInARow} spawns never reached a hook (B-19): see docs/troubleshooting.md`);
    }

    const uuid = W.newUuid();
    const paths = W.paths(uuid);
    const permArgs = role === 'lead' ? ts.leadPerm : ts.workerPerm;
    const argv = cargv.build({ base: base.argv, uuid, name, model: o.model, effort: o.effort, permArgs: strings(permArgs), profileWords, prompt });
    const report = c.reportPathFor(x.root, name, outbox);
    const reg = {
      uuid, name, role, lead_session: x.session || null, lead_pid: x.leadPid() || null, root: x.root, cwd, report, brief,
      host: ans.host, claude_argv: argv, spawned_at: x.now(), last_send_at: 0,
      start_s: conf(cfg, 'worker.startTimeoutS') + (ans.host === 'warp' ? c.WARP_EXTRA_START_S : 0),
      fileModeEnd: conf(cfg, 'worker.fileModeEnd'), profile: Boolean(o.profile), clone: o.clone ? cwd : null,
    };
    if (!W.writeRegistration(reg)) throw fail('io', `cannot write ${paths.reg}`);
    const undo = () => {
      for (const k of ['reg', 'lead', 'status', 'launch', 'launcher']) {
        try {
          fs.rmSync(paths[k], { force: true });
        } catch {
          /* leave it */
        }
      }
    };
    let res;
    try {
      try {
        fs.mkdirSync(path.dirname(report), { recursive: true, mode: 0o700 });
      } catch {
        /* the worker creates it when it writes */
      }
      const viaLauncher = c.LAUNCHER_HOSTS.includes(ans.host);
      if (viaLauncher) writeLauncher(x, reg, paths.launcher);
      const env = { [c.ENV.role]: role, [c.ENV.uuid]: uuid, [c.ENV.tmp]: tmp.tmpDir() };
      const spec = {
        uuid, name, role, cwd, tabCwd: viaLauncher ? W.dir() : cwd, title: name, argv, launcher: paths.launcher, env,
        outliveParent: role === 'lead',
        beforeStart: (pane) => expectDialogs(x, pane, cwd, name, uuid),
      };
      if (profileEnv && !viaLauncher) {
        for (const w of profileEnv.set) {
          const i = w.indexOf('=');
          env[w.slice(0, i)] = w.slice(i + 1);
        }
        spec.unsetEnv = profileEnv.unset;
      }
      if (!viaLauncher) spec.argv = scrubArgv(x, ans.host, ad, argv, spec.unsetEnv);
      res = startOnHost(x, ad, reg, spec);
    } catch (e) {
      // herdr agent_not_ready: the tab exists. Keep the registration and its ref, so nothing starts it a second time.
      if (e && e.ref && c.isHostError(e)) {
        W.writeLead(uuid, { host: ans.host, ref: String(e.ref), title: name, pids: { claude: null, launcher: null } });
      } else undo();
      throw e;
    }
    W.writeLead(uuid, { host: ans.host, ref: res.ref, title: res.title, pane_pid: Number.isInteger(res.pane_pid) ? res.pane_pid : null, pids: { claude: null, launcher: null } });
    x.out(`spawned ${name} u8=${c.u8(uuid)} host=${ans.host} mode=${ans.mode} title=${q(res.title || name)}`);
    x.out(`report: ${report}`);
    x.out(`after: ${reg.spawned_at}`);
    if (ans.mode === 'file') x.out(`note: file mode: tell the owner the tab title ${q(res.title || name)}; nothing is typed there`);
    return c.EXIT.OK;
  } finally {
    W.releaseLock(lock);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// wait, status, list
function scopeRegs(x, all) {
  if (all) return x.W.listRegistrations({ root: x.root });
  const pid = x.leadPid();
  return x.W.listRegistrations({ root: x.root, leadSession: x.session || undefined, leadPid: pid || undefined });
}

// herdr starts claude with the prompt in its argv, but a pane that missed it stays at "starting" with no UserPromptSubmit. After
// 20 s of quiet (a slow start is not a missed prompt) and a screen with no dialog and an empty composer, the one-line pointer is
// typed once. last_send_at is the guard (set before the send, so never twice).
const LAUNCH_FALLBACK_MS = 20000;
function launchPromptFallback(x, reg, s, t) {
  if (reg.host !== 'herdr' || !s.status || s.status.state !== 'starting') return;
  if (Number(s.status.prompt_count) > 0 || x.W.quietFor(s.status, t) < LAUNCH_FALLBACK_MS) return;
  if ((Number(reg.last_send_at) || 0) > (Number(reg.spawned_at) || 0)) return;
  try {
    const ad = adapterOf(x, reg.host);
    const { ref, row } = revalidate(x, reg, ad, s);
    if (!ref || ownPane(x, ref, row)) return;
    // the same screen checks as `send`: a dialog on screen or text already in the composer means the prompt is there or is not ours to type over
    const screen = c.cleanText(ad.read(x.hostCtx(), ref, c.LIMITS.readLines), Infinity);
    if (DIALOG.test(screen) || composerHasText(screen)) return;
    const text = c.launchPrompt(reg.brief, reg.cwd);
    if (!x.W.updateRegistration(reg.uuid, { last_send_at: t })) return;
    reg.last_send_at = t;
    ad.sendText(x.hostCtx(), ref, text);
    if (!ad.sendSubmits) ad.sendEnter(x.hostCtx(), ref);
  } catch {
    /* the wait goes on; the guard already says it was tried */
  }
}

function cmdWait(x, o, pos) {
  const W = x.W;
  let regs;
  if (o.mine) regs = scopeRegs(x, false);
  else {
    if (!pos.length) throw fail('bad-args', 'wait needs worker names or --mine');
    regs = pos.map((n) => needReg(x, n));
  }
  let until = c.WAIT_DEFAULT_UNTIL;
  if (o.until !== undefined) {
    until = String(o.until).split(',').map((s) => s.trim()).filter(Boolean);
    if (!until.length || !until.every((s) => c.STATES.includes(s))) throw fail('bad-args', `--until is a comma list of ${c.STATES.join(' ')}`);
  }
  const num = (v, what) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) throw fail('bad-args', `${what} must be a number of milliseconds`);
    return n;
  };
  const after = o.after === undefined ? 0 : num(o.after, '--after');
  const timeoutMs = o.timeout === undefined ? c.TIMING.waitDefaultTimeoutMs : num(o.timeout, '--timeout');
  const explicitFailed = o.until !== undefined && until.includes('failed');
  const t0 = x.now();
  const per = regs.map((reg) => ({ reg, accum: Math.max(0, t0 - (Number(reg.spawned_at) || 0)), alive: { claude: null, launcher: null }, state: null, s: null }));
  const hostMemo = {};
  const hostView = {};
  const deadline = t0 + timeoutMs;
  let last = t0;
  let nextPid = t0;
  let nextList = t0;
  const lines = (t) => {
    if (!per.length) return;
    for (const p of per) x.out(workerLine(x, p.reg, p.state || 'spawned', p.s || snapshot(x, p.reg), t));
  };
  for (;;) {
    const t = x.now();
    const gap = t - last;
    last = t;
    const jump = gap > c.TIMING.clockJumpFactor * c.TIMING.waitStatMs; // B-06: the machine slept
    const doPid = t >= nextPid;
    const doList = t >= nextList;
    if (jump) {
      nextPid = t + c.TIMING.waitPidMs;
      nextList = t + c.TIMING.waitListMs;
    } else {
      for (const p of per) p.accum += gap;
      if (doPid) nextPid = t + c.TIMING.waitPidMs;
      if (doList) nextList = t + c.TIMING.waitListMs;
    }
    if (doList && !jump) {
      for (const id of new Set(per.map((p) => p.reg.host))) {
        if (c.HOST_MODE[id] === 'full') hostView[id] = hostRows(x, id, (hostMemo[id] = hostMemo[id] || {}));
      }
    }
    let wake = false;
    for (const p of per) {
      const s = snapshot(x, p.reg);
      p.s = s;
      if (doPid && !jump) {
        const idleMs = x.tset().idleMin * 60000;
        const verify = Boolean(s.status) && x.W.quietFor(s.status, t) >= idleMs;
        p.alive = aliveOf(x, p.reg, s, { record: true, verify });
      }
      const hv = hostView[p.reg.host];
      const st = stateOf(x, p.reg, s, {
        alive: p.alive, inHostList: hv ? inList(hv.rows, p.reg, s) : null, hostDown: Boolean(hv && hv.down),
        waitedMs: Math.min(p.accum, t - (Number(p.reg.spawned_at) || 0) + 1), now: t,
      });
      p.state = st;
      if (st === 'starting') launchPromptFallback(x, p.reg, s, t);
      if (!until.includes(st)) continue;
      if (s.status && st === s.status.state) {
        if (!(Number(s.status.ts) > after)) continue;
        if (st === 'failed' && /rate_limit/.test(s.status.detail || '') && !explicitFailed) continue; // B-25
        if (c.SETTLE_STATES.includes(st)) {
          const need = c.TIMING.settleMs * (s.status.stop_hook_active === true ? 2 : 1); // B-07
          if (W.quietFor(s.status, t) < need) continue;
        }
      }
      wake = true;
    }
    if (wake) {
      lines(t);
      return c.EXIT.OK;
    }
    if (t >= deadline) {
      lines(t);
      return c.EXIT.TIMEOUT;
    }
    x.sleep(Math.max(1, Math.min(c.TIMING.waitStatMs, deadline - t)));
  }
}

function cmdStatus(x, o, pos) {
  let regs = scopeRegs(x, o.all);
  if (pos.length) {
    regs = pos.map((n) => needReg(x, n));
  }
  const t = x.now();
  const views = {};
  const rows = [];
  for (const reg of regs) {
    const s = snapshot(x, reg);
    const alive = aliveOf(x, reg, s, { record: true });
    if (c.HOST_MODE[reg.host] === 'full' && !(reg.host in views)) views[reg.host] = hostRows(x, reg.host, {});
    const hv = views[reg.host];
    const st = stateOf(x, reg, s, { alive, inHostList: hv ? inList(hv.rows, reg, s) : null, hostDown: Boolean(hv && hv.down), now: t });
    rows.push({ reg, s, st });
  }
  if (x.json) {
    x.out(JSON.stringify({
      workers: rows.map(({ reg, s, st }) => ({
        name: reg.name, state: st, u8: c.u8(reg.uuid), uuid: reg.uuid, host: reg.host, ts: s.status ? s.status.ts : reg.spawned_at,
        quiet: s.status ? Math.floor(x.W.quietFor(s.status, t) / 1000) : null, report: reg.report,
        result: (x.W.freshResult(reg) || {}).line ? c.cleanText(x.W.freshResult(reg).line, 200, true) : '',
        waiting_for: s.status ? c.cleanText(s.status.waiting_for, 100, true) : '', detail: s.status ? c.cleanText(s.status.detail, 100, true) : '',
        last_message: s.status ? c.cleanText(s.status.last_message, c.LIMITS.lastMessage, true) : '',
        warnings: s.status && Array.isArray(s.status.warnings) ? s.status.warnings.map((w) => c.cleanText(w, 100, true)) : [],
      })),
    }));
    return c.EXIT.OK;
  }
  for (const { reg, s, st } of rows) {
    x.out(workerLine(x, reg, st, s, t));
    if (s.status && Array.isArray(s.status.warnings) && s.status.warnings.length) x.out(`  warnings=${JSON.stringify(s.status.warnings.map((w) => c.cleanText(w, 100, true)))}`);
  }
  return c.EXIT.OK;
}

function cmdList(x, o) {
  const regs = o.all ? x.W.listRegistrations({}) : x.W.listRegistrations({ root: x.root });
  const t = x.now();
  const rows = regs.map((reg) => {
    const s = snapshot(x, reg);
    const st = stateOf(x, reg, s, { alive: aliveOf(x, reg, s, {}), now: t });
    let lead = 'mine';
    if (!mine(x, reg)) lead = reg.lead_pid && !x.W.pidAlive(reg.lead_pid) ? 'orphan' : 'other';
    return { reg, st, lead };
  });
  if (x.json) {
    x.out(JSON.stringify({ workers: rows.map(({ reg, st, lead }) => ({ name: reg.name, state: st, host: reg.host, u8: c.u8(reg.uuid), uuid: reg.uuid, lead, root: reg.root })) }));
    return c.EXIT.OK;
  }
  for (const { reg, st, lead } of rows) x.out(`${reg.name} ${st} host=${reg.host} u8=${c.u8(reg.uuid)} lead=${lead}`);
  return c.EXIT.OK;
}

// ---------------------------------------------------------------------------------------------------------------------
// read, send
function cmdRead(x, o, pos) {
  const reg = needReg(x, pos[0]);
  let lines = c.LIMITS.readLines;
  if (o.lines !== undefined) {
    lines = Number(o.lines);
    if (!Number.isInteger(lines) || lines < 1 || lines > 500) throw fail('bad-args', '--lines is a whole number from 1 to 500');
  }
  if (c.HOST_MODE[reg.host] !== 'full') {
    const st = x.W.readStatus(reg.uuid);
    x.out(`last_message: ${q(st ? st.last_message : '', c.LIMITS.lastMessage)}`);
    return c.EXIT.OK;
  }
  const ad = adapterOf(x, reg.host);
  const s = snapshot(x, reg);
  const { ref } = revalidate(x, reg, ad, s);
  if (!ref) throw fail('not-found', `${reg.name}: the host no longer lists its tab`);
  const text = ad.read(x.hostCtx(), ref, lines);
  for (const l of c.cleanText(text, Infinity).split(/\r?\n/)) x.out(`${c.OUTPUT.readPrefix}${l}`);
  return c.EXIT.OK;
}

const DIALOG = /Do you want to|Would you like to|Esc to cancel|esc to cancel|\u276f\s*1\.\s|^\s*1\.\s+Yes\b/m;
// The composer line of Claude Code's screen: `> text` (or a box line). Placeholder hints ("Try ...") are not text (UNVERIFIED).
function composerHasText(screen) {
  const lines = String(screen).split(/\r?\n/).map((l) => l.replace(/[\u2502|]\s*$/, '').trimEnd());
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^[\s\u2502|]*[>\u276f]\s?(.*)$/.exec(lines[i]);
    if (!m) continue;
    const t = m[1].trim();
    return Boolean(t) && !/^Try "/.test(t);
  }
  return false;
}
const squash = (s) => String(s).replace(/\s+/g, '');
function screenHolds(screen, text) {
  const s = squash(screen);
  return s.includes(squash(text).slice(0, 60)) || /\[Pasted text/.test(screen);
}

function cmdSend(x, o, pos) {
  const W = x.W;
  const reg = needReg(x, pos[0], { own: true });
  const text = pos[1];
  if (c.HOST_MODE[reg.host] !== 'full' || !can(reg.host, 'send')) throw fail('unsupported', `${reg.host} (${c.HOST_MODE[reg.host]} mode) cannot take a message: write a new brief and start a new worker`);
  if (/[\r\n]/.test(text)) throw fail('too-long', 'a message is one line (H9): put longer text in a file and send "Read <file>"');
  if (text.length > c.LIMITS.sendChars) throw fail('too-long', `a message is at most ${c.LIMITS.sendChars} characters (H9)`);
  const clean = c.cleanText(text, Infinity, true).trim();
  if (!clean) throw fail('bad-args', 'the message is empty');
  const ad = adapterOf(x, reg.host);
  const paths = W.paths(reg.uuid);
  if (!W.acquireLock(paths.sendlock, 0)) throw fail('busy', `another send to ${reg.name} holds ${path.basename(paths.sendlock)}`);
  try {
    const s = snapshot(x, reg);
    const t = x.now();
    const state = stateOf(x, reg, s, { alive: aliveOf(x, reg, s, {}), now: t });
    if (state === 'blocked') throw fail('blocked', `${reg.name} waits on a dialog (${c.cleanText((s.status || {}).waiting_for, 40, true) || 'unknown'})`);
    if (!['idle', 'done'].includes(state) || !s.status) throw fail('not-idle', `${reg.name} is ${state}, not idle or done`);
    if (W.quietFor(s.status, t) < c.TIMING.settleMs) throw fail('not-idle', `${reg.name} changed less than ${c.TIMING.settleMs / 1000} s ago`);
    const hctx = x.hostCtx();
    const { ref, row } = revalidate(x, reg, ad, s);
    if (!ref) throw fail('not-found', `${reg.name}: the host no longer lists its tab`);
    if (ownPane(x, ref, row)) throw fail('own-pane', 'the worker reference is the lead\'s own pane');
    let hs = 'unknown';
    if (can(reg.host, 'hostStatus') && typeof ad.hostStatus === 'function') {
      try {
        hs = ad.hostStatus(hctx, ref);
      } catch {
        hs = 'unknown';
      }
    }
    if (hs === 'blocked') throw fail('blocked', `the host reports ${reg.name} blocked`);
    const readScreen = () => {
      try {
        return c.cleanText(ad.read(hctx, ref, c.LIMITS.readLines), Infinity);
      } catch (e) {
        if (c.isHostError(e) && e.code === 'unsupported') return null;
        throw e;
      }
    };
    const screen0 = can(reg.host, 'read') ? readScreen() : null;
    if (screen0 !== null) {
      if (hs === 'unknown' && DIALOG.test(screen0)) throw fail('blocked', `a dialog is on ${reg.name}'s screen`);
      if (composerHasText(screen0)) throw fail('not-idle', `the composer of ${reg.name} is not empty (B-15)`);
    }
    const before = Number(s.status.prompt_count) || 0;
    const hash = W.promptHash(clean);
    const submits = ad.sendSubmits === true;
    let tSend = x.now();
    ad.sendText(hctx, ref, clean);
    x.sleep(c.TIMING.sendSettleMs);
    let screen = null;
    if (screen0 !== null) {
      const end = x.now() + c.TIMING.sendEchoMs;
      for (;;) {
        screen = readScreen();
        if (screen === null || screenHolds(screen, clean) || x.now() >= end) break;
        x.sleep(100);
      }
    }
    if (!submits) {
      const st2 = W.readStatus(reg.uuid); // A-08: the state right before Enter
      if (st2 && st2.state === 'blocked') throw fail('blocked', `${reg.name} became blocked before Enter; its composer holds the text`);
      if (st2 && !['idle', 'done'].includes(st2.state)) throw fail('not-idle', `${reg.name} became ${st2.state} before Enter; its composer holds the text`);
      tSend = x.now();
      ad.sendEnter(hctx, ref);
    }
    const confirm = (ms) => {
      const end = x.now() + ms;
      for (;;) {
        const st = W.readStatus(reg.uuid);
        if (st && st.last_prompt_hash === hash && (Number(st.prompt_count) || 0) > before) return true;
        if (x.now() >= end) return false;
        x.sleep(200);
      }
    };
    let ok = confirm(c.TIMING.deliveryMs / 2);
    if (!ok && !submits) {
      const st = W.readStatus(reg.uuid);
      const scr = can(reg.host, 'read') ? readScreen() : null;
      if (st && ['idle', 'done'].includes(st.state) && scr !== null && screenHolds(scr, clean)) {
        ad.sendEnter(hctx, ref); // one retry, never a resend (H11)
        ok = confirm(c.TIMING.deliveryMs / 2);
      }
    }
    if (!ok) {
      const e = fail('submit-not-observed', `no UserPromptSubmit with the hash of the sent text within ${c.TIMING.deliveryMs / 1000} s`);
      const scr = can(reg.host, 'read') ? readScreen() : null;
      if (scr) e.excerpt = scr.split(/\r?\n/).slice(-8);
      throw e;
    }
    W.updateRegistration(reg.uuid, { last_send_at: tSend });
    x.out(`sent ${reg.name} after=${tSend}`);
    return c.EXIT.OK;
  } finally {
    W.releaseLock(paths.sendlock);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// close, cancel
// F3: the pid map of a registration that ends here must not name a later process with the same pid.
const dropPidMap = (x, reg, s) => { const p = claudePidOf(s); if (p && typeof x.W.removePidMap === 'function') x.W.removePidMap(p, reg.uuid); };
function cmdClose(x, o, pos) {
  const W = x.W;
  const reg = needReg(x, pos[0], { own: true });
  const s = snapshot(x, reg);
  const initial = reg.claude_argv.length ? W.promptHash(reg.claude_argv[reg.claude_argv.length - 1]) : '';
  const st = s.status;
  // B-15, approximate (the store keeps no list of the lead's own sends): a prompt that is not the launch prompt although the
  // lead never sent one, or a UserPromptSubmit well after the lead's last send, is the owner's.
  const ownerTyped = Boolean(st) && (Number(st.prompt_count) || 0) >= 1 && (
    (!reg.last_send_at && st.last_prompt_hash && st.last_prompt_hash !== initial) ||
    (reg.last_send_at > 0 && st.event === 'UserPromptSubmit' && st.ts > reg.last_send_at + c.TIMING.deliveryMs));
  if (ownerTyped && !o.force) throw fail('owner-prompt', `the owner typed into ${reg.name}; close it with --force only on the owner's word`);
  if (c.HOST_MODE[reg.host] === 'full') {
    const ad = adapterOf(x, reg.host);
    const { ref, row } = revalidate(x, reg, ad, s);
    if (ref) {
      if (ownPane(x, ref, row)) throw fail('own-pane', `${reg.name}'s reference is the lead's own pane (B-18)`);
      ad.close(x.hostCtx(), ref);
    }
    W.setState(reg.uuid, 'closed', { event: 'lead', detail: 'closed' }, x.now());
    dropPidMap(x, reg, s);
    x.out(`closed ${reg.name}`);
    return c.EXIT.OK;
  }
  W.setState(reg.uuid, 'closed', { event: 'lead', detail: 'closed' }, x.now());
  dropPidMap(x, reg, s);
  x.out(`closed ${reg.name}`);
  if (reg.fileModeEnd !== 'exit') {
    const lead = s.lead || {};
    x.out(`note: the tab ${q(lead.title || reg.name)} stays open: close it yourself`);
  }
  return c.EXIT.OK;
}

function killProcess(x, pid, sig) {
  if (x.deps.kill) return x.deps.kill(pid, sig);
  if (x.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return undefined;
  }
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {
      /* gone */
    }
  }
  return undefined;
}

function leftoversDefault(cwd) {
  const out = [];
  try {
    for (const n of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(n)) continue;
      try {
        const p = fs.readlinkSync(`/proc/${n}/cwd`);
        if (within(p, cwd)) out.push({ pid: Number(n), image: path.basename(fs.readlinkSync(`/proc/${n}/exe`)) });
      } catch {
        /* not ours to read */
      }
    }
  } catch {
    /* no /proc */
  }
  return out;
}

// H6: a pid is killed only after its image and start time match what the waiter recorded.
function hardKillFile(x, reg, s) {
  const targets = [
    { kind: 'launcher', pid: launcherPidOf(s) },
    { kind: 'claude', pid: claudePidOf(s) },
  ].filter((t) => Number.isInteger(t.pid) && x.W.pidAlive(t.pid));
  const own = [process.pid, x.leadPid()];
  for (const t of targets) if (own.includes(t.pid)) throw fail('own-pane', `the ${t.kind} pid ${t.pid} is the lead itself (B-18)`);
  for (const t of targets) {
    const rec = s.lead && s.lead.pids && s.lead.pids[t.kind];
    if (!rec || rec.pid !== t.pid) throw fail('host-error', `the ${t.kind} pid ${t.pid} was never recorded with its start time (H6); run worker.cjs status first, or close the tab yourself`);
    const same = x.W.sameProcess(rec, x.procOpts());
    if (same === null) throw fail('host-error', `the ${t.kind} pid ${t.pid} cannot be identified (H6): close the tab yourself`);
    if (same === false) continue; // the pid was reused: it is not the worker
    killProcess(x, t.pid, 'SIGTERM');
    if (x.platform !== 'win32') {
      const end = x.now() + c.TIMING.killGraceMs;
      while (x.W.pidAlive(t.pid) && x.now() < end) x.sleep(100);
      if (x.W.pidAlive(t.pid) && x.W.sameProcess(rec, x.procOpts()) === true) killProcess(x, t.pid, 'SIGKILL');
    }
    return;
  }
}

function cmdCancel(x, o, pos) {
  const W = x.W;
  const reg = needReg(x, pos[0], { own: true });
  const s = snapshot(x, reg);
  const t = x.now();
  const state = stateOf(x, reg, s, { alive: aliveOf(x, reg, s, {}), now: t });
  const reason = c.cleanText(o.reason || 'cancelled by the lead', 200, true);
  if (W.isTerminal(state)) {
    // F4: a worker that is dead is recorded as cancelled, so the answer is true and the name is free
    if (state === 'dead') {
      W.setState(reg.uuid, 'cancelled', { event: 'lead', detail: reason }, t);
      dropPidMap(x, reg, s);
    }
    x.out(`cancelled ${reg.name} soft`);
    return c.EXIT.OK;
  }
  const stop = W.readStop(reg.uuid);
  const hard = Boolean(o.hard) || Boolean(stop && t - Number(stop.ts) >= c.TIMING.hardCancelAfterMs);
  if (!hard) {
    if (!W.writeStop(reg.uuid, reason, t)) throw fail('io', `cannot write ${path.basename(W.paths(reg.uuid).stop)}`);
    x.out(`cancelled ${reg.name} soft`);
    return c.EXIT.OK;
  }
  if (!stop) W.writeStop(reg.uuid, reason, t);
  if (c.HOST_MODE[reg.host] === 'full') {
    const ad = adapterOf(x, reg.host);
    const { ref, row } = revalidate(x, reg, ad, s);
    if (ref) {
      if (ownPane(x, ref, row)) throw fail('own-pane', `${reg.name}'s reference is the lead's own pane (B-18)`);
      ad.close(x.hostCtx(), ref);
    }
  } else hardKillFile(x, reg, s);
  W.setState(reg.uuid, 'cancelled', { event: 'lead', detail: reason }, x.now());
  dropPidMap(x, reg, s);
  x.out(`cancelled ${reg.name} hard`);
  const left = (x.deps.leftovers || leftoversDefault)(reg.cwd) || [];
  for (const p of left) x.out(`leftover: pid=${p.pid} image=${JSON.stringify(c.cleanText(p.image, 60, true))} (still running in the worktree; not killed)`);
  return c.EXIT.OK;
}

// ---------------------------------------------------------------------------------------------------------------------
// resume, adopt
function resumePrompt(reg) {
  return c.launchPrompt(reg.brief, reg.cwd).replace(/^Read (.*) and do the task in it\.$/, 'Continue the task in $1 from where you stopped.');
}

function cmdResume(x, o, pos) {
  const W = x.W;
  const reg = needReg(x, pos[0], { own: true });
  const s = snapshot(x, reg);
  for (const [kind, pid] of [['claude', claudePidOf(s)], ['launcher', launcherPidOf(s)]]) {
    if (!Number.isInteger(pid) || !W.pidAlive(pid)) continue;
    const rec = s.lead && s.lead.pids && s.lead.pids[kind];
    const same = rec && rec.pid === pid ? W.sameProcess(rec, x.procOpts()) : null;
    if (same !== false) throw fail('live-pid', `the ${kind} process ${pid} of ${reg.name} is alive`);
  }
  const ts = x.tset();
  if (W.liveCount({ root: x.root, leadSession: x.session || undefined, leadPid: x.leadPid() || undefined, now: x.now() }) >= ts.maxWorkers) {
    throw fail('capacity', `tabs.maxWorkers is ${ts.maxWorkers} and all slots are live`);
  }
  const ad = adapterOf(x, reg.host);
  if (!can(reg.host, 'spawn')) throw fail('unsupported', `${reg.host} cannot start a tab`);
  refuseRemote(x, c.HOST_MODE[reg.host]);
  // the spawn gates again (a resume starts a process too)
  const cfg = x.cfg();
  const profOn = isObj(cfg.isolation) && cfg.isolation.workerProfile === true;
  if (profOn && reg.role === 'worker' && !reg.profile) throw fail('profile-required', 'isolation.workerProfile is on: this worker was not started with the profile, so it is not resumed without it');
  let profileWords = null;
  if (reg.profile) {
    if (!profOn) throw fail('profile-off', 'this worker has a profile but isolation.workerProfile is off');
    const prof = profileModule(x);
    const st = prof.startState(x.root, cfg);
    if (!st.ok) throw fail('profile-refused', st.text);
    profileWords = prof.claudeWords(x.root, cfg);
  }
  if (reg.profile && !c.LAUNCHER_HOSTS.includes(reg.host)) scrubArgv(x, reg.host, ad, [], profileModule(x).envWords(cfg, reg.root).unset); // fail closed before anything is touched
  const paths = W.paths(reg.uuid);
  const lock = W.spawnLockPath(x.root);
  if (!W.acquireLock(lock, 15000)) throw fail('busy', 'another spawn of this project is in progress');
  try {
    let argv = reg.claude_argv.slice();
    try {
      const base = (x.deps.claudeArgv || require('./lib/claude-argv.cjs')).resolve({ env: x.env, platform: x.platform }).argv; // B-43
      const i = argv.findIndex((a) => a === '--session-id' || a === '--resume');
      if (i > 0) argv = [...base, ...argv.slice(i)];
    } catch {
      /* the registered program stays */
    }
    const cargv = x.deps.claudeArgv || require('./lib/claude-argv.cjs');
    if (profileWords) {
      // the words come from the profile code now, not from the stored argv
      const arg = (n) => {
        const i = argv.indexOf(n);
        return i >= 0 ? argv[i + 1] : '';
      };
      const j = argv.findIndex((a) => a === '--session-id' || a === '--resume');
      const baseArgv = j > 0 ? argv.slice(0, j) : [argv[0]];
      argv = cargv.build({
        base: baseArgv, uuid: reg.uuid, name: reg.name, model: arg('--model'), effort: arg('--effort'),
        permArgs: strings(x.tset().workerPerm), profileWords, prompt: resumePrompt(reg), resume: true,
      });
    } else argv = cargv.resumeArgv(argv, reg.uuid, resumePrompt(reg));
    for (const k of ['status', 'stop', 'launch', 'ended']) {
      try {
        fs.rmSync(paths[k], { force: true });
      } catch {
        /* the next write replaces it */
      }
    }
    const now = x.now();
    const next = W.updateRegistration(reg.uuid, { spawned_at: now, last_send_at: now, claude_argv: argv });
    if (!next) throw fail('io', `cannot rewrite ${paths.reg}`);
    const viaLauncher = c.LAUNCHER_HOSTS.includes(reg.host);
    if (viaLauncher) writeLauncher(x, next, paths.launcher);
    const env = { [c.ENV.role]: next.role, [c.ENV.uuid]: next.uuid, [c.ENV.tmp]: tmp.tmpDir() };
    const lead = W.readLead(reg.uuid) || {};
    const spec = {
      uuid: next.uuid, name: next.name, role: next.role, cwd: next.cwd, tabCwd: viaLauncher ? W.dir() : next.cwd,
      title: lead.title || next.name, argv, launcher: paths.launcher, env, outliveParent: next.role === 'lead',
    };
    if (next.profile && !viaLauncher) {
      const prof = profileModule(x);
      const w = prof.envWords(cfg, next.root);
      for (const e of w.set) {
        const i = e.indexOf('=');
        env[e.slice(0, i)] = e.slice(i + 1);
      }
      spec.unsetEnv = w.unset;
    }
    if (!viaLauncher) spec.argv = scrubArgv(x, reg.host, ad, argv, spec.unsetEnv);
    const res = startOnHost(x, ad, next, spec);
    W.writeLead(reg.uuid, { host: reg.host, ref: res.ref, title: res.title, pane_pid: Number.isInteger(res.pane_pid) ? res.pane_pid : null, pids: { claude: null, launcher: null } });
    x.out(`resumed ${reg.name} u8=${c.u8(reg.uuid)}`);
    x.out(`after: ${now}`);
    return c.EXIT.OK;
  } finally {
    W.releaseLock(lock);
  }
}

function cmdAdopt(x, o, pos) {
  const W = x.W;
  if (Boolean(pos.length) === Boolean(o.all)) throw fail('bad-args', 'adopt needs a worker name or --all');
  const orphaned = (reg) => !reg.lead_pid || !W.pidAlive(reg.lead_pid);
  const take = (reg) => {
    W.updateRegistration(reg.uuid, { lead_session: x.session || null, lead_pid: x.leadPid() || null });
    x.out(`adopted ${reg.name}`);
  };
  if (o.all) {
    for (const reg of W.listRegistrations({ root: x.root })) if (!mine(x, reg) && orphaned(reg)) take(reg);
    return c.EXIT.OK;
  }
  const reg = needReg(x, pos[0]);
  if (!mine(x, reg) && !orphaned(reg)) throw fail('not-mine', `the lead of ${reg.name} (pid ${reg.lead_pid}) is still alive`);
  take(reg);
  return c.EXIT.OK;
}

// ---------------------------------------------------------------------------------------------------------------------
const HANDLERS = {
  host: cmdHost, spawn: cmdSpawn, wait: cmdWait, status: cmdStatus, send: cmdSend, read: cmdRead, close: cmdClose,
  cancel: cmdCancel, resume: cmdResume, adopt: cmdAdopt, list: cmdList,
};
const USAGE = `usage: worker.cjs <${c.VERBS.join('|')}> [options]; common options: --session <id> --root <dir> --json`;

// run(argv, deps) -> exit code. deps (tests): env, cwd, platform, now, sleep, out, err, hosts, workers, exec, cfg, claudeArgv,
// leadPid, kill, leftovers, agentCount.
function run(argv, deps = {}) {
  const err = deps.err || ((s) => process.stderr.write(`${s}\n`));
  try {
    const [verb, ...rest] = argv;
    if (verb === '--help' || verb === '-h') {
      (deps.out || ((s) => process.stdout.write(`${s}\n`)))(USAGE);
      return c.EXIT.OK;
    }
    if (!verb || !c.VERBS.includes(verb)) throw fail('bad-args', `${verb ? `unknown verb ${JSON.stringify(verb)}` : 'no verb'}; ${USAGE}`);
    const { opts, pos } = parseArgs(verb, rest);
    const x = makeCtx(opts, deps);
    return HANDLERS[verb](x, opts, pos);
  } catch (e) {
    if (c.isHostError(e)) {
      err(`worker.cjs: ${e.code}: ${c.cleanText(e.message, 400, true)}`);
      if (Array.isArray(e.excerpt)) for (const l of e.excerpt) err(`${c.OUTPUT.readPrefix}${c.cleanText(l, 200, true)}`);
      return c.EXIT_FOR_ERROR[e.code];
    }
    err(`worker.cjs: io: ${c.cleanText(e && e.message, 400, true)}`);
    return c.EXIT.FAIL;
  }
}

module.exports = { run, conf, composerHasText, screenHolds };

if (require.main === module) process.exitCode = run(process.argv.slice(2));
