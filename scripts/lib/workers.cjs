'use strict';
// The worker store of the multi-terminal protocol (0.21.0): registrations, lead records, status files, stop files, the pid map,
// locks, the lookup chain, liveness per pid kind and the effective-state rules. Files live in <tmpDir()>/workers/ (0700).
// The signatures are the contract's (hosts/contract.cjs API.workers). Nothing here throws on a disk problem: readers answer
// null, writers answer false. Node built-ins and the shared lib files only.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const tmp = require('./tmp.cjs');
const rootLib = require('./root.cjs');
const c = require('./hosts/contract.cjs');

const DAY_MS = 24 * 3600 * 1000;

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// ---------------------------------------------------------------------------------------------------------------------
// Locations
const dir = () => path.join(tmp.tmpDir(), c.WORKERS_DIR);

// W made (0700) and checked private: the tmp dir first, then W. null when either is not a real directory of this user.
function ensureDir() {
  const base = tmp.tmpDir();
  if (!tmp.privateReady(base)) return null;
  const w = dir();
  return tmp.privateReady(w) ? w : null;
}

function paths(uuid) {
  const w = dir();
  const out = {};
  for (const k of ['reg', 'lead', 'status', 'launch', 'ended', 'stop', 'sendlock', 'launcher']) out[k] = path.join(w, c.fileName(k, uuid));
  return out;
}
const pidMapPath = (pid) => path.join(dir(), c.fileName('pidmap', pid));
const spawnLockPath = (root) => path.join(dir(), c.fileName('spawnlock', tmp.rootHash(root)));
const newUuid = () => crypto.randomUUID();

// ---------------------------------------------------------------------------------------------------------------------
// JSON files
// readFileSync only. A missing file is null at once; a parse error (a writer mid-rename on some systems) is retried.
function readJson(file) {
  for (let i = 0; i <= c.TIMING.jsonRetries; i++) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return null;
    }
    try {
      const j = JSON.parse(text);
      return j && typeof j === 'object' && !Array.isArray(j) && j.v === c.V ? j : null;
    } catch {
      if (i < c.TIMING.jsonRetries) sleepMs(c.TIMING.jsonRetryMs);
    }
  }
  return null;
}

// The field list of a file, chosen by its name.
function fieldsFor(file) {
  const b = path.basename(file);
  if (/\.reg\.json$/.test(b)) return c.REG_FIELDS;
  if (/\.lead\.json$/.test(b)) return c.LEAD_FIELDS;
  if (/\.launch\.json$/.test(b)) return c.LAUNCH_FIELDS;
  if (/\.ended\.json$/.test(b)) return c.ENDED_FIELDS;
  if (/\.stop$/.test(b)) return c.STOP_FIELDS;
  if (/^pid-\d+\.json$/.test(b)) return c.PIDMAP_FIELDS;
  return c.STATUS_FIELDS;
}

// v:1 added, the known keys in their list order, any other key after them. false on any failure. Never through a link.
function writeJson(file, obj) {
  try {
    if (!obj || typeof obj !== 'object' || !ensureDir()) return false;
    if (path.resolve(path.dirname(file)) !== path.resolve(dir()) || !tmp.plainOrMissing(file)) return false;
    const out = {};
    const known = fieldsFor(file);
    const src = { ...obj, v: c.V };
    for (const k of known) if (src[k] !== undefined) out[k] = src[k];
    for (const k of Object.keys(src)) if (!(k in out) && src[k] !== undefined) out[k] = src[k];
    tmp.atomicWrite(file, `${JSON.stringify(out)}\n`);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Registration, lead record
function writeRegistration(reg) {
  if (!reg || !c.isUuid(reg.uuid) || !c.isName(reg.name) || typeof reg.root !== 'string' || !reg.root) return false;
  const full = { last_send_at: 0, profile: false, clone: null, lead_session: null, lead_pid: null, ...reg };
  return writeJson(paths(reg.uuid).reg, full);
}
function readRegistration(uuid) {
  if (!c.isUuid(uuid)) return null;
  const r = readJson(paths(uuid).reg);
  return r && r.uuid === uuid ? r : null;
}
function updateRegistration(uuid, patch) {
  const cur = readRegistration(uuid);
  if (!cur) return null;
  const next = { ...cur, ...(patch || {}), uuid: cur.uuid, v: c.V };
  return writeRegistration(next) ? next : null;
}

const REG_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.reg\.json$/;
function listRegistrations(f = {}) {
  let names;
  try {
    names = fs.readdirSync(dir());
  } catch {
    return [];
  }
  const root = f.root ? rootLib.canonPath(f.root) : null;
  const byLead = f.leadSession !== undefined && f.leadSession !== null ? true : f.leadPid !== undefined && f.leadPid !== null;
  const out = [];
  for (const n of names) {
    const m = REG_FILE.exec(n);
    if (!m) continue;
    const r = readRegistration(m[1]);
    if (!r) continue;
    if (root && rootLib.canonPath(r.root) !== root) continue;
    if (f.name && r.name !== f.name) continue;
    if (byLead) {
      const s = f.leadSession !== undefined && f.leadSession !== null && r.lead_session === f.leadSession;
      const p = f.leadPid !== undefined && f.leadPid !== null && r.lead_pid === f.leadPid;
      if (!s && !p) continue;
    }
    out.push(r);
  }
  return out.sort((a, b) => (b.spawned_at || 0) - (a.spawned_at || 0));
}
const findByName = (root, name) => listRegistrations({ root, name })[0] || null;

// Merges into U.lead.json; `pids` merges one level down so the waiter can record claude and launcher separately.
function writeLead(uuid, patch) {
  if (!c.isUuid(uuid)) return false;
  const cur = readLead(uuid) || {};
  const next = { ...cur, ...(patch || {}), uuid, ts: Date.now() };
  if (patch && patch.pids) next.pids = { claude: null, launcher: null, ...(cur.pids || {}), ...patch.pids };
  return writeJson(paths(uuid).lead, next);
}
const readLead = (uuid) => (c.isUuid(uuid) ? readJson(paths(uuid).lead) : null);

// ---------------------------------------------------------------------------------------------------------------------
// Status, launch, ended, stop, pid map
const readStatus = (uuid) => (c.isUuid(uuid) ? readJson(paths(uuid).status) : null);
const readLaunch = (uuid) => (c.isUuid(uuid) ? readJson(paths(uuid).launch) : null);
const readEnded = (uuid) => (c.isUuid(uuid) ? readJson(paths(uuid).ended) : null);
const readStop = (uuid) => (c.isUuid(uuid) ? readJson(paths(uuid).stop) : null);

const STATUS_DEFAULTS = {
  detail: '', waiting_for: '', claude_pid: null, session_id: '', transcript: '', prompt_count: 0, last_prompt_hash: '',
  report_line: '', last_message: '', stop_hook_active: false, warnings: [],
};

// The one status write. Merges `fields` onto the current status; sets state, ts, event ('lead' by default), name and uuid from
// the registration. A change of state clears `detail` and (unless the new state is blocked) `waiting_for` when the caller does
// not set them, so a note of one state never lingers into the next. null when there is no registration or the write fails.
function setState(uuid, state, fields = {}, now = Date.now()) {
  const reg = readRegistration(uuid);
  if (!reg || !(c.HOOK_STATES.includes(state) || c.LEAD_STATES.includes(state))) return null;
  const f = fields || {};
  const cur = readStatus(uuid) || {};
  const next = { ...STATUS_DEFAULTS, ...cur, ...f };
  if (f.detail === undefined && cur.state !== state) next.detail = '';
  if (f.waiting_for === undefined && (state !== 'blocked' || cur.state !== state)) next.waiting_for = '';
  next.uuid = reg.uuid;
  next.name = reg.name;
  next.state = state;
  next.ts = now;
  next.event = f.event || 'lead';
  next.last_message = c.cleanText(next.last_message, c.LIMITS.lastMessage);
  next.warnings = (Array.isArray(next.warnings) ? next.warnings : []).slice(-c.LIMITS.warnings);
  return writeJson(paths(uuid).status, next) ? next : null;
}

function writeStop(uuid, reason, now = Date.now()) {
  if (!c.isUuid(uuid)) return false;
  return writeJson(paths(uuid).stop, { reason: c.cleanText(reason, 200, true), ts: now });
}
// session_id is the proof of the map (lookup); cleared_at: the time of a /clear of that session, after which the next session of
// the same process takes the map over.
function writePidMap(pid, m) {
  if (!Number.isInteger(pid) || pid <= 0 || !m || !c.isUuid(m.uuid)) return false;
  return writeJson(pidMapPath(pid), { uuid: m.uuid, session_id: String(m.session_id || ''), ...(m.cleared_at ? { cleared_at: m.cleared_at } : {}) });
}
// Removes pid-<pid>.json, only when it names this registration (a map of another worker is not ours to delete).
function removePidMap(pid, uuid) {
  try {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    const pm = readPidMap(pid);
    if (!pm || (uuid && pm.uuid !== uuid)) return false;
    fs.unlinkSync(pidMapPath(pid));
    return true;
  } catch {
    return false;
  }
}
const readPidMap = (pid) => (Number.isInteger(pid) && pid > 0 ? readJson(pidMapPath(pid)) : null);

// ---------------------------------------------------------------------------------------------------------------------
// The lookup chain (A-01)
const STATUS_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/;
const CLEAR_MS = 60 * 1000; // from SessionEnd (clear) to the SessionStart that follows it
// Called by the guards on every tool call: it reads files only and asks the system nothing (P0 13.12).
function lookup({ sessionId, mapSession = sessionId, claudePid: cpid, env = process.env } = {}) {
  try {
    const w = dir();
    if (!fs.existsSync(w)) return null;
    const hit = (uuid) => {
      const reg = readRegistration(uuid);
      return reg ? { uuid, reg } : null;
    };
    if (sessionId) {
      const sid = String(sessionId);
      let h = c.isUuid(sid) ? hit(sid) : null;
      if (h) return h;
      for (const n of fs.readdirSync(w)) {
        const m = STATUS_FILE.exec(n);
        if (!m) continue;
        const st = readJson(path.join(w, n));
        if (st && st.session_id === sid && (h = hit(m[1]))) return h;
      }
    }
    if (Number.isInteger(cpid) && cpid > 0) {
      const pm = readPidMap(cpid);
      // F3/H6: a pid can be given to a later process, so the map counts only for the session that wrote it, or right after a /clear
      // of that session; anything else is "not proven"
      const age = pm ? Date.now() - Number(pm.cleared_at) : NaN;
      const own = sessionId || mapSession;
      const mine = pm && ((own && pm.session_id === String(own)) || (age >= 0 && age < CLEAR_MS));
      const h = mine && hit(pm.uuid);
      if (h) return h;
    }
    const e = env && env[c.ENV.uuid];
    return c.isUuid(e) ? hit(e) : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Pids (H6)
const baseLower = (p) => String(p || '').split(/[\\/]/).pop().toLowerCase();
const CLAUDE_ENTRY = /@anthropic-ai[\\/]claude-code|claude-code[\\/](?:cli|bin)|[\\/]claude(?:\.exe|\.js|\.cjs)?(?:\s|"|$)/i;

// One run of a host-independent system tool; the seam `exec` has execFileSync's signature. 15 s: a cold PowerShell CIM
// query took more than 5 s on a loaded CI runner, and a timeout here means "cannot be told" (no kill), never a wrong answer.
const SYS_TIMEOUT_MS = 15000;
function sys(exec, program, args) {
  return String((exec || execFileSync)(program, args, { encoding: 'utf8', shell: false, windowsHide: true, timeout: SYS_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] }));
}
const POWERSHELL = ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'];

// pid -> { ppid, image (lower-case basename), cmd } per platform; null when unreadable.
function procInfo(pid, { platform, exec, procDir }) {
  try {
    if (platform === 'win32') {
      const script = `$p=Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if($p){ [string]$p.ParentProcessId + '|' + $p.Name + '|' + $p.CommandLine }`;
      const out = sys(exec, POWERSHELL[0], [...POWERSHELL.slice(1), script]).trim();
      if (!out) return null;
      const [ppid, name, ...rest] = out.split('|');
      return { ppid: Number(ppid), image: baseLower(name), cmd: rest.join('|') };
    }
    if (platform === 'linux') {
      const stat = fs.readFileSync(path.join(procDir, String(pid), 'stat'), 'utf8');
      const close = stat.lastIndexOf(')');
      const comm = stat.slice(stat.indexOf('(') + 1, close);
      const f = stat.slice(close + 2).split(' ');
      let cmd = '';
      try {
        cmd = fs.readFileSync(path.join(procDir, String(pid), 'cmdline'), 'utf8').replace(/\0/g, ' ');
      } catch {
        /* the stat answer is enough */
      }
      return { ppid: Number(f[1]), image: baseLower(comm), cmd };
    }
    const out = sys(exec, 'ps', ['-o', 'ppid=', '-o', 'comm=', '-o', 'command=', '-p', String(pid)]).trim();
    const m = /^(\d+)\s+(\S+)\s*(.*)$/.exec(out);
    return m ? { ppid: Number(m[1]), image: baseLower(m[2]), cmd: m[3] } : null;
  } catch {
    return null;
  }
}

// CLAUDE_PID when set; else the nearest ancestor (from startPid) whose image is claude* or node* with the Claude Code entry in
// its command line. null when not found (L-P1 decides how reliable the walk is on each OS).
function claudePid({ env = process.env, startPid = process.ppid, exec, platform = process.platform, procDir = '/proc' } = {}) {
  const fromEnv = Number(env && env.CLAUDE_PID);
  if (Number.isInteger(fromEnv) && fromEnv > 0) return fromEnv;
  let pid = startPid;
  for (let hop = 0; hop < 8 && Number.isInteger(pid) && pid > 1; hop++) {
    const i = procInfo(pid, { platform, exec, procDir });
    if (!i) return null;
    if (/^claude/.test(i.image) || (/^node/.test(i.image) && CLAUDE_ENTRY.test(i.cmd))) return pid;
    pid = i.ppid;
  }
  return null;
}

// { pid, image, start }: win32 one CIM call (CreationDate ticks, UTC), linux /proc field 22, other ps lstart. null when the
// process is not there or cannot be read.
function processId(pid, { platform = process.platform, exec, procDir = '/proc' } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (platform === 'win32') {
      const script = `$p=Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if($p){ [string]$p.CreationDate.ToUniversalTime().Ticks + '|' + $p.ExecutablePath + '|' + $p.Name }`;
      const out = sys(exec, POWERSHELL[0], [...POWERSHELL.slice(1), script]).trim();
      const [start, exe, name] = out.split('|');
      if (!start || !/^\d+$/.test(start)) return null;
      return { pid, image: baseLower(exe || name), start };
    }
    if (platform === 'linux') {
      const stat = fs.readFileSync(path.join(procDir, String(pid), 'stat'), 'utf8');
      const close = stat.lastIndexOf(')');
      const f = stat.slice(close + 2).split(' '); // f[0] is field 3 (state), so field 22 is f[19]
      let image = baseLower(stat.slice(stat.indexOf('(') + 1, close));
      try {
        image = baseLower(fs.readlinkSync(path.join(procDir, String(pid), 'exe')));
      } catch {
        /* comm is the fallback */
      }
      return f[19] ? { pid, image, start: f[19] } : null;
    }
    const out = sys(exec, 'ps', ['-o', 'lstart=,comm=', '-p', String(pid)]).trim();
    if (out.length < 26) return null;
    return { pid, image: baseLower(out.slice(24).trim()), start: out.slice(0, 24).trim() };
  } catch {
    return null;
  }
}

const pidAlive = (pid) => tmp.isAlive(pid);

// true / false / null (null: it cannot be told, so neither a kill nor a `dead` verdict follows: H6).
function sameProcess(pidId, opts = {}) {
  if (!pidId || !Number.isInteger(pidId.pid) || !pidId.image || !pidId.start) return null;
  if (!pidAlive(pidId.pid)) return false;
  const now = processId(pidId.pid, opts);
  if (!now) return null;
  return now.image === pidId.image && String(now.start) === String(pidId.start);
}

// ---------------------------------------------------------------------------------------------------------------------
// States
const isTerminal = (state) => c.FINAL_STATES.includes(state);
// B-28: a hook event for a stored terminal state older than an hour is ignored (resume re-arms by removing the status).
const ignoreEvent = (status, now = Date.now()) =>
  Boolean(status && c.STORED_TERMINAL.includes(status.state) && now - Number(status.ts || 0) > c.TIMING.terminalIgnoreMs);

// The result-line form of tabs.cjs (copied, not required: that module is large and edited elsewhere): the last non-empty line
// of the report, after the same trimming of markdown marks.
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const cleanLine = (l) => l.replace(/^[\s>*_`#-]+|[\s*_`]+$/g, '');
function resultRegex(name) {
  const n = esc(name);
  return new RegExp(`^(?:DONE ${n}(?:\\s.*)?|BLOCKED ${n}(?:[:\\s].*)?|HANDOFF ${n}(?:\\s.*)?|VERDICT (?:ACCEPT_WITH_NOTES|ACCEPT|CHANGES_REQUIRED|BLOCKED)(?:\\s.*)?)$`);
}
function freshResult(reg) {
  try {
    if (!reg || !reg.report) return null;
    const st = fs.statSync(reg.report);
    if (st.mtimeMs < Math.max(Number(reg.spawned_at) || 0, Number(reg.last_send_at) || 0)) return null;
    const fd = fs.openSync(reg.report, 'r');
    let text;
    try {
      const len = Math.min(st.size, 8192);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, st.size - len);
      text = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    const lines = text.split(/\r?\n/).map(cleanLine).filter(Boolean);
    const last = lines[lines.length - 1];
    return last && resultRegex(reg.name).test(last) ? { line: last, mtimeMs: st.mtimeMs } : null;
  } catch {
    return null;
  }
}

// ms since the last sign of life: the later of the status write and the transcript's mtime.
function quietFor(status, now = Date.now()) {
  if (!status) return 0;
  let last = Number(status.ts) || 0;
  try {
    if (status.transcript) last = Math.max(last, fs.statSync(status.transcript).mtimeMs);
  } catch {
    /* no transcript yet */
  }
  return Math.max(0, now - last);
}

// The rules in order (contract). `quiet` and `fresh` may be passed in (tests, or a caller that already has them).
function effectiveState(a = {}) {
  const { reg, status, launch, ended, waitedMs = 0, hostDown = false, inHostList = null, idleMin } = a;
  const alive = a.alive || {};
  const now = a.now === undefined ? Date.now() : a.now;
  if (status && c.STORED_TERMINAL.includes(status.state)) return status.state;
  if (hostDown) return 'host-gone';
  if (!status) {
    if (ended || (reg && waitedMs > Number(reg.start_s) * 1000)) return 'never_started';
    return launch ? 'launched' : 'spawned';
  }
  if (alive.claude === false && alive.launcher !== true) return 'dead';
  if (reg && c.HOST_MODE[reg.host] === 'full' && inHostList === false) {
    const quiet = a.quiet === undefined ? quietFor(status, now) : a.quiet;
    const idle = alive.claude === false || (Number.isFinite(idleMin) && quiet >= idleMin * 60000);
    if (idle && !(a.fresh === undefined ? freshResult(reg) : a.fresh)) return 'gone';
  }
  return status.state;
}

// Registrations of this lead holding a slot (B-13), judged without any host call: pids by process.kill only.
function liveCount({ root, leadSession, leadPid, now = Date.now() } = {}) {
  let n = 0;
  for (const reg of listRegistrations({ root, leadSession, leadPid })) {
    const status = readStatus(reg.uuid);
    const launch = readLaunch(reg.uuid);
    const ended = readEnded(reg.uuid);
    const alive = {
      claude: status && Number.isInteger(status.claude_pid) ? pidAlive(status.claude_pid) : null,
      launcher: launch && Number.isInteger(launch.launcher_pid) ? pidAlive(launch.launcher_pid) : null,
    };
    const s = effectiveState({ reg, status, launch, ended, now, waitedMs: now - (Number(reg.spawned_at) || 0), alive, inHostList: null, hostDown: false });
    if (c.LIVE_STATES.includes(s)) n++;
  }
  return n;
}

const promptHash = (text) => crypto.createHash('sha1').update(String(text == null ? '' : text).slice(0, c.LIMITS.promptHashChars)).digest('hex');

// ---------------------------------------------------------------------------------------------------------------------
// Locks (B-31, B-38): O_EXCL file with { pid, started_ms, ts }; stale when its holder is dead, or it is older than
// lockStaleFactor x timeoutMs (with a timeout of 0 only the dead holder counts).
function acquireLock(file, timeoutMs) {
  try {
    if (!ensureDir()) return false;
    const limit = Math.max(0, Number(timeoutMs) || 0);
    const t0 = Date.now();
    for (;;) {
      try {
        const fd = fs.openSync(file, 'wx', 0o600);
        try {
          const now = Date.now();
          fs.writeSync(fd, `${JSON.stringify({ pid: process.pid, started_ms: now, ts: now })}\n`);
        } finally {
          fs.closeSync(fd);
        }
        return true;
      } catch (e) {
        if (e.code !== 'EEXIST') return false;
      }
      let holder = null;
      try {
        holder = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        /* unreadable: judged by its age below */
      }
      let age = 0;
      try {
        age = Date.now() - fs.statSync(file).mtimeMs;
      } catch {
        continue; // it went away meanwhile: take it
      }
      const dead = holder && Number.isInteger(holder.pid) ? !pidAlive(holder.pid) : age > 1000;
      const old = limit > 0 && Date.now() - (Number(holder && holder.ts) || Date.now() - age) > c.TIMING.lockStaleFactor * limit;
      if (dead || old) {
        try {
          fs.unlinkSync(file);
        } catch {
          /* somebody else took it over */
        }
        continue;
      }
      if (Date.now() - t0 >= limit) return false;
      sleepMs(25);
    }
  } catch {
    return false;
  }
}
function releaseLock(file) {
  try {
    const holder = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (holder && holder.pid === process.pid) fs.unlinkSync(file);
  } catch {
    /* nothing of ours to remove */
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Prune: plain files in W older than 7 days whose registration is final or missing. A link is never followed or removed.
function prune(now = Date.now()) {
  let n = 0;
  let names;
  try {
    names = fs.readdirSync(dir());
  } catch {
    return 0;
  }
  const finalFor = (uuid) => {
    const reg = readRegistration(uuid);
    if (!reg) return true;
    const st = readStatus(uuid);
    return !st || isTerminal(st.state);
  };
  const byU8 = new Map(); // u8 -> every uuid with it (eight hex digits can collide: then all of them must be final)
  for (const f of names) {
    const m = REG_FILE.exec(f);
    if (m) byU8.set(c.u8(m[1]), [...(byU8.get(c.u8(m[1])) || []), m[1]]);
  }
  for (const f of names) {
    const p = path.join(dir(), f);
    try {
      const st = fs.lstatSync(p);
      if (!st.isFile() || now - st.mtimeMs <= 7 * DAY_MS) continue;
      let ok;
      let m;
      if ((m = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\./.exec(f))) ok = finalFor(m[1]);
      else if ((m = /^l-([0-9a-f]{8})\.cjs$/.exec(f))) ok = (byU8.get(m[1]) || []).every(finalFor);
      else if (/^pid-\d+\.json$/.test(f)) {
        const pm = readJson(p);
        ok = !pm || !c.isUuid(pm.uuid) || finalFor(pm.uuid);
      } else ok = /^spawn-[0-9a-f]+\.lock$/.test(f);
      if (ok) {
        fs.unlinkSync(p);
        n++;
      }
    } catch {
      /* the next prune retries */
    }
  }
  return n;
}

module.exports = {
  dir,
  ensureDir,
  paths,
  pidMapPath,
  spawnLockPath,
  newUuid,
  readJson,
  writeJson,
  writeRegistration,
  readRegistration,
  updateRegistration,
  listRegistrations,
  findByName,
  writeLead,
  readLead,
  readStatus,
  setState,
  readLaunch,
  readEnded,
  writeStop,
  readStop,
  writePidMap,
  removePidMap,
  readPidMap,
  lookup,
  claudePid,
  processId,
  sameProcess,
  pidAlive,
  isTerminal,
  ignoreEvent,
  freshResult,
  quietFor,
  effectiveState,
  liveCount,
  promptHash,
  acquireLock,
  releaseLock,
  prune,
};
