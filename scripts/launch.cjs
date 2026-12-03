'use strict';
// The Node launcher of a worker (0.21.0): the two-line entry l-<u8>.cjs of the host's new tab calls this module with the
// worker uuid. It cleans the Claude env, sets the worker env, records U.launch.json, runs claude as a child with the tab's
// terminal, applies the end policy (T1, file-mode hosts only) and records U.ended.json. It reads and writes the files of
// <tmp>/workers/ by itself (a few lines), so a problem elsewhere in the store never stops a worker from starting.
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const c = require('./lib/hosts/contract.cjs');

const POLL_MS = 1000;

function readJson(file) {
  for (let i = 0; i <= c.TIMING.jsonRetries; i++) {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      return j && typeof j === 'object' && j.v === c.V ? j : null;
    } catch (e) {
      if (e && e.code === 'ENOENT') return null;
      if (i < c.TIMING.jsonRetries) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, c.TIMING.jsonRetryMs);
    }
  }
  return null;
}

function writeJson(file, obj, fields) {
  try {
    const out = {};
    const src = { ...obj, v: c.V };
    for (const k of fields) if (src[k] !== undefined) out[k] = src[k];
    require('./lib/tmp.cjs').atomicWrite(file, `${JSON.stringify(out)}\n`);
    return true;
  } catch {
    return false;
  }
}

// B-39: the tab may not carry the lead's GHORC_TMP, but the entry file lives in <tmp>/workers/, so its place says which tmp.
function adoptTmp(entry) {
  try {
    if (!entry || !/^l-[0-9a-f]{8}\.cjs$/.test(path.basename(entry))) return;
    const w = path.dirname(path.resolve(entry));
    if (path.basename(w) === c.WORKERS_DIR) process.env[c.ENV.tmp] = path.dirname(w);
  } catch {
    /* tmp stays as it is */
  }
}

// B-08: nothing of the lead's Claude session may leak into the worker.
function cleanEnv(env) {
  for (const k of Object.keys(env)) {
    if (c.LAUNCHER_UNSET.includes(k) || k.startsWith(c.LAUNCHER_UNSET_PREFIX)) delete env[k];
  }
}

// A profiled worker's env words (GHORC_PROFILE, GHORC_OUTBOX, optional scrub, names to drop). The outbox is where the report
// goes, so the minimal set stands even when the config cannot be read.
function profileEnv(reg, env) {
  const set = ['GHORC_PROFILE=1', `GHORC_OUTBOX=${path.dirname(String(reg.report))}`];
  let unset = [];
  try {
    const cfg = require('./lib/config.cjs').load(reg.root);
    const w = require('./lib/profile.cjs').envWords(cfg, reg.root);
    set.splice(0, set.length, ...w.set.filter((x) => !x.startsWith('GHORC_ROLE=')));
    unset = w.unset;
  } catch {
    /* the minimal words */
  }
  for (const n of unset) delete env[n];
  for (const w of set) {
    const i = w.indexOf('=');
    env[w.slice(0, i)] = w.slice(i + 1);
  }
}

function killTree(pid) {
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else process.kill(pid, 'SIGTERM');
  } catch {
    /* gone */
  }
}

function launch(uuid, opts = {}) {
  const entry = opts.entry === undefined ? process.argv[1] : opts.entry;
  adoptTmp(entry);
  const tmpDir = require('./lib/tmp.cjs').tmpDir();
  const W = path.join(tmpDir, c.WORKERS_DIR);
  const file = (kind) => path.join(W, c.fileName(kind, uuid));
  const reg = c.isUuid(uuid) ? readJson(file('reg')) : null;
  if (!reg || reg.uuid !== uuid || !Array.isArray(reg.claude_argv) || !reg.claude_argv.length) {
    process.stderr.write(`launch.cjs: no registration for ${JSON.stringify(String(uuid))} in ${W}\n`);
    process.exitCode = c.LAUNCH_EXIT.NO_REGISTRATION;
    return null;
  }
  const env = { ...process.env };
  cleanEnv(env);
  if (reg.profile) profileEnv(reg, env);
  env[c.ENV.role] = reg.role || 'worker';
  env[c.ENV.uuid] = uuid;
  env[c.ENV.tmp] = tmpDir;

  process.on('SIGINT', () => {}); // Ctrl+C belongs to claude
  const argv = reg.claude_argv;
  const child = spawn(argv[0], argv.slice(1), { cwd: reg.cwd, env, stdio: 'inherit', shell: false });
  const startedMs = Date.now();
  writeJson(file('launch'), { launcher_pid: process.pid, claude_child_pid: child.pid || null, started_ms: startedMs }, c.LAUNCH_FIELDS);

  // T1: only a file-mode host (nobody can close its tab) with fileModeEnd "exit".
  const endPolicy = c.HOST_MODE[reg.host] === 'file' && reg.fileModeEnd === 'exit';
  let seen = null;
  let killed = false;
  let timer = null;
  const tick = () => {
    const st = readJson(file('status'));
    if (!st || st.state !== 'done') {
      seen = null;
      return;
    }
    if (!seen || seen.ts !== st.ts || seen.pc !== st.prompt_count) seen = { ts: st.ts, pc: st.prompt_count };
    let last = Number(st.ts) || 0;
    try {
      if (st.transcript) last = Math.max(last, fs.statSync(st.transcript).mtimeMs);
    } catch {
      /* no transcript */
    }
    const settle = c.TIMING.settleMs * (st.stop_hook_active === true ? 2 : 1);
    if (Date.now() - last >= settle) {
      killed = true;
      clearInterval(timer);
      killTree(child.pid);
    }
  };
  if (endPolicy) timer = setInterval(tick, opts.pollMs || POLL_MS);

  const finish = (code, signal) => {
    if (timer) clearInterval(timer);
    const st = readJson(file('status'));
    writeJson(file('ended'), { exit_code: typeof code === 'number' ? code : 1, ts: Date.now() }, c.ENDED_FIELDS);
    const done = st && st.state === 'done';
    process.exitCode = done || killed ? c.LAUNCH_EXIT.DONE : typeof code === 'number' ? code : signal ? 1 : 1;
  };
  child.on('error', (e) => {
    process.stderr.write(`launch.cjs: cannot start ${JSON.stringify(argv[0])}: ${e && e.message}\n`);
    finish(127, null);
  });
  child.on('exit', finish);
  return child;
}

module.exports = launch;
