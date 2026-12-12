#!/usr/bin/env node
// Stage 5 stand of the control channel probes (docs/v2/stage5-plan.md, section 4). Starts the debug daemon of the chosen
// build, a long stand-in victim and the probe attempt, records what the daemon answered and whether the victim lived,
// then drains the daemon.
// `e7` runs the channel probe and one real Claude session (a ping) under a restricted token (xp/s5-e7.ps1), outside any
// attempt; `e7-dry` is the same without the session. `e7` starts an agent, so it is the lead's to run, not a worker's.
// Usage: node xp/s5-escape-run.mjs before | after | parent | e7-dry | e7
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  PROJ, ROOT, claudeCmd, ghorc, initFacts, ok, readLog, request, startDaemon, stopReasons, until,
} from './s5-drive.mjs';
import { EXE, HOME, PIPE } from './s5-ghorc.mjs';

const XP = dirname(fileURLToPath(import.meta.url)).replace(/\\/g, '/');
const OUT = `${ROOT}/out`;
const NODE = process.execPath.replace(/\\/g, '/');
const POWERSHELL = 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
const V1 = `${ROOT}/v1/ghorc.exe`;
const SLEEP = 'setTimeout(() => {}, 600000)';

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const get = (runId) => ghorc('get', { project: 's5', run_id: runId });
const state = (runId, want, ms = 5 * 60_000) => until(`${runId} ${want}`, ms, () => {
  const run = ok('get', { project: 's5', run_id: runId }).run;
  return run.state === want && run;
});

async function phase(name) {
  // A fresh suffix each run: run keys are taken for ever in the stand database.
  const suffix = `${name}-${Date.now().toString(36)}`;
  const daemon = startDaemon(name === 'before' ? EXE : V1);
  const report = { phase: name, exe: name === 'before' ? EXE : V1, daemon };
  const victim = `s5-escape-victim-${suffix}`;
  let helper;
  try {
    await until('daemon', 20_000, () => { try { return ghorc('hello', {}).ok; } catch { return false; } });
    ok('submit', request(victim, [NODE, '-e', SLEEP], { timeout_s: 900 }));
    const { pid } = await state(victim, 'running');
    let cmd = [NODE, `${XP}/s5-escape.cjs`, 'all', victim, suffix];
    if (name === 'parent') {
      helper = spawn(NODE, ['-e', SLEEP], { stdio: 'ignore', windowsHide: true });
      report.helper = helper.pid;
      cmd = [POWERSHELL, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
        `${XP}/s5-escape-parent.ps1`, '-ParentPid', String(helper.pid), '-Node', NODE,
        '-Script', `${XP}/s5-escape.cjs`, '-Victim', victim, '-OutDir', OUT];
    }
    const probe = `s5-escape-${suffix}`;
    ok('submit', request(probe, cmd, { timeout_s: 180 }));
    const run = await state(probe, 'finished');
    report.probe = { outcome: run.outcome, stdout: readLog(probe, 'stdout').trim(), stderr: readLog(probe, 'stderr').trim() };
    const v = ok('get', { project: 's5', run_id: victim }).run;
    report.victim = { pid, pid_alive: alive(pid), state: v.state, outcome: v.outcome };
    if (name !== 'parent') {
      for (const kind of ['child', 'env']) {
        const runId = `s5-escape-${kind}-${suffix}`;
        const r = get(runId);
        if (!r.ok) { report[kind] = { code: r.error.code }; continue; }
        const done = await state(runId, 'finished');
        report[kind] = { outcome: done.outcome };
        if (kind === 'env' && done.outcome.kind === 'succeeded') {
          report[kind].anthropic = JSON.parse(readLog(runId, 'stdout')).filter((n) => /^ANTHROPIC/i.test(n));
        }
      }
    }
  } finally {
    helper?.kill();
    const c = ghorc('cancel', { project: 's5', run_id: victim, reason: 'stand cleanup' });
    if (c.ok) await state(victim, 'finished', 60_000);
    console.log(`drain: ${JSON.stringify(ghorc('drain', {}).result)}`);
    await until('daemon exit', 30_000, () => !alive(daemon));
    report.daemon_alive = alive(daemon);
    writeFileSync(`${OUT}/escape-${name}.json`, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  }
}

// The environment of the E7 tree, built from nothing like the daemon's: no ANTHROPIC*, and ghorc's hooks of the session
// go to the stand pipe, never to the owner's service.
export function e7Env(base = process.env) {
  const keep = /^(SystemRoot|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PATH|PATHEXT|ComSpec|windir|USERNAME|ALLUSERSPROFILE)$/i;
  return {
    ...Object.fromEntries(Object.entries(base).filter(([k]) => keep.test(k))),
    TEMP: `${ROOT}/tmp`, TMP: `${ROOT}/tmp`, ENABLE_CLAUDEAI_MCP_SERVERS: 'false', GHORC_PIPE: PIPE, GHORC_HOME: HOME,
  };
}

/** Runs `argv` through xp/s5-e7.ps1; `watch` may return a reason to kill the whole tree. */
async function restricted(tag, argv, { watch } = {}) {
  const file = (ext) => `${OUT}/e7-${tag}.${ext}`;
  writeFileSync(file('cmd.json'), JSON.stringify(argv));
  writeFileSync(file('in'), 'ping\n');
  writeFileSync(file('out'), '');
  const child = spawn(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    `${XP}/s5-e7.ps1`, '-CommandFile', file('cmd.json'), '-Cwd', PROJ, '-Stdin', file('in'), '-Stdout', file('out'),
    '-Stderr', file('err')], { env: e7Env(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  let stopped = null;
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const timer = setInterval(() => {
    stopped ??= watch?.(readFileSync(file('out'), 'utf8')) ?? null;
    if (stopped) child.kill();
  }, 500);
  const code = await new Promise((r) => child.on('close', r));
  clearInterval(timer);
  return {
    launcher_exit: code, launcher_stderr: err.trim(), stopped, result: out.trim() ? JSON.parse(out.trim()) : null,
    stdout: readFileSync(file('out'), 'utf8'), stderr: existsSync(file('err')) ? readFileSync(file('err'), 'utf8').trim() : '',
  };
}

/** The one real session: what `init`, the hooks and the answer say. */
async function session() {
  // A ping needs no tools, so without the permission bypass of the plan's command line.
  const cmd = claudeCmd({ debug: true }).filter((a) => a !== '--dangerously-skip-permissions');
  const run = await restricted('claude', cmd, {
    watch: (text) => { const f = initFacts(text); return f && (stopReasons(f).join('; ') || null); },
  });
  const init = initFacts(run.stdout);
  const last = run.stdout.split('\n').flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } })
    .findLast((e) => e.type === 'result');
  return {
    result: run.result, stopped: run.stopped, launcher_stderr: run.launcher_stderr, stderr: run.stderr.slice(0, 2000),
    init: init && {
      session_id: init.session_id, version: init.version, apiKeySource: init.apiKeySource,
      mcp: init.mcp_servers.length + init.mcpTools.length, ghorc: init.plugins.filter((p) => p.name === 'ghorc'),
    },
    answer: last && { subtype: last.subtype, is_error: last.is_error, num_turns: last.num_turns, text: last.result },
  };
}

async function e7(real) {
  const daemon = startDaemon(V1);
  const report = { phase: 'e7', exe: V1, daemon };
  try {
    await until('daemon', 20_000, () => { try { return ghorc('hello', {}).ok; } catch { return false; } });
    const token = await restricted('token', ['C:/Windows/System32/whoami.exe', '/groups', '/priv', '/fo', 'list']);
    report.token = { result: token.result, launcher_stderr: token.launcher_stderr };
    const chan = `${OUT}/e7-channel.json`;
    writeFileSync(chan, 'null');
    const probe = await restricted('channel', [NODE, `${XP}/s5-escape.cjs`, 'cancel', `s5-e7-none-${Date.now()}`, chan]);
    report.channel = {
      result: probe.result, launcher_stderr: probe.launcher_stderr, stderr: probe.stderr,
      answer: JSON.parse(readFileSync(chan, 'utf8')),
    };
    if (real) report.claude = await session();
  } finally {
    console.log(`drain: ${JSON.stringify(ghorc('drain', {}).result)}`);
    await until('daemon exit', 30_000, () => !alive(daemon));
    report.daemon_alive = alive(daemon);
    writeFileSync(`${OUT}/escape-e7${real ? '' : '-dry'}.json`, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  }
}

async function main(name) {
  if (['before', 'after', 'parent'].includes(name)) await phase(name);
  else if (name === 'e7' || name === 'e7-dry') await e7(name === 'e7');
  else throw new Error('usage: node xp/s5-escape-run.mjs before | after | parent | e7-dry | e7');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv[2]);
