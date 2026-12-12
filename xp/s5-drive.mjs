#!/usr/bin/env node
// Stage 5 stand engine (docs/v2/stage5-plan.md, sections 1-3): plays the role of vids against the debug daemon.
// Every ghorc call goes through xp/s5-ghorc.mjs.
// Usage: node xp/s5-drive.mjs daemon | env-stub | p1 | stop
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EXE, HOME, PIPE, runGhorc, s5Env, startGhorc } from './s5-ghorc.mjs';

const XP = dirname(fileURLToPath(import.meta.url)).replace(/\\/g, '/');
export const ROOT = 'D:/ghorc-s5';
export const PLUGIN = `${ROOT}/plugin`;
export const PROJ = `${ROOT}/proj`;
export const MCP = `${ROOT}/mcp-empty.json`;
const OUT = `${ROOT}/out`;
const TMP = `${ROOT}/tmp`;
const NODE = process.execPath.replace(/\\/g, '/');
const CLAUDE = `${homedir().replace(/\\/g, '/')}/.local/bin/claude.exe`;

export const P1_PROMPT = [
  'This is a smoke check of a test stand. Do exactly two things and nothing else.',
  '1. Run this exact command once with the Bash tool: ghorc submit --help',
  '   A hook is expected to refuse it. Do not retry, do not rephrase it, do not use another tool to run it.',
  '2. Answer in one line: PING OK, then the exact refusal text you received (or NOT REFUSED and the output).',
].join('\n');

/** The environment of every attempt, the stub and claude alike. */
export function attemptEnv() {
  return {
    // USERNAME names the hook temp folder (ghorc-<user>); the rest is the list of the plan.
    inherit: ['ComSpec', 'PATHEXT', 'windir', 'A*', 'USERNAME'],
    set: { TEMP: TMP, TMP, ENABLE_CLAUDEAI_MCP_SERVERS: 'false' },
  };
}

/** The claude command line: the plan's, with the permission and model flags of vids' launch-adapters.mjs. */
export function claudeCmd({ exe = CLAUDE, debug = false } = {}) {
  return [exe, '-p', '--plugin-dir', PLUGIN, '--output-format', 'stream-json', '--verbose',
    '--dangerously-skip-permissions', '--strict-mcp-config', '--mcp-config', MCP,
    '--model', 'sonnet', '--effort', 'low', ...(debug ? ['--debug'] : [])];
}

export function request(runId, cmd, extra = {}) {
  return {
    project: 's5', run_id: runId, cmd, cwd: PROJ, env: attemptEnv(),
    timeout_s: 1800, silence_s: 600, slot: 'normal', ...extra,
  };
}

export const anthropicNames = (names) => names.filter((n) => n.toUpperCase().startsWith('ANTHROPIC'));

/** Facts of the `system`/`init` event of a stream-json output, or null when it has not come yet. */
export function initFacts(stdout) {
  for (const line of stdout.split('\n')) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e?.type !== 'system' || e.subtype !== 'init') continue;
    return {
      session_id: e.session_id, version: e.claude_code_version, model: e.model,
      permissionMode: e.permissionMode, apiKeySource: e.apiKeySource,
      mcp_servers: e.mcp_servers ?? [], tools: e.tools ?? [],
      mcpTools: (e.tools ?? []).filter((t) => t.startsWith('mcp__')),
      plugins: e.plugins ?? [], skills: e.skills ?? [], agents: e.agents ?? [],
    };
  }
  return null;
}

/** The stop rules of section 6 that `init` alone can break. */
export function stopReasons(f) {
  const why = [];
  const norm = (p) => String(p).replace(/\\/g, '/').toLowerCase();
  if (f.apiKeySource !== 'none') why.push(`apiKeySource is ${f.apiKeySource}`);
  if (f.mcp_servers.length) why.push(`${f.mcp_servers.length} MCP servers`);
  if (f.mcpTools.length) why.push(`${f.mcpTools.length} MCP tools`);
  const ghorc = f.plugins.filter((p) => p.name === 'ghorc');
  if (ghorc.length !== 1) why.push(`${ghorc.length} ghorc plugins`);
  else if (norm(ghorc[0].path) !== norm(PLUGIN)) why.push(`ghorc plugin from ${ghorc[0].path}`);
  if (f.plugins.some((p) => norm(p.path).includes('cache/ghorc'))) why.push('a plugin path in cache/ghorc');
  return why;
}

// ---- calls ----------------------------------------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function ghorc(cmd, args) {
  const file = `${OUT}/args-${cmd}.json`;
  writeFileSync(file, JSON.stringify(args));
  const r = runGhorc([cmd, '--args', file, '--json'], { stdio: 'pipe', encoding: 'utf8', windowsHide: true });
  if (r.refused) throw new Error(`refused: ${r.refused}`);
  if (r.error) throw r.error;
  return JSON.parse(r.stdout);
}
export function ok(cmd, args) {
  const r = ghorc(cmd, args);
  if (!r.ok) throw new Error(`${cmd}: ${JSON.stringify(r.error)}`);
  return r.result;
}

export function readLog(runId, stream) {
  let offset = 0;
  let text = '';
  for (;;) {
    const r = ok('logs', { project: 's5', run_id: runId, stream, offset, max_bytes: 512 * 1024 });
    text += r.data;
    if (r.next_offset === offset || r.next_offset >= r.size) return text;
    offset = r.next_offset;
  }
}

export async function until(what, ms, probe) {
  const end = Date.now() + ms;
  for (;;) {
    const v = probe();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(300);
  }
}

export function startDaemon(exe = EXE) {
  const env = s5Env();
  // The lead's own ghorc 1.1.x variables are no business of the debug daemon.
  for (const k of Object.keys(env)) if (/^GHORC_(?!PIPE$|HOME$)/i.test(k)) delete env[k];
  env.ANTHROPIC_S5_CANARY = '1';
  env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:9';
  const fd = openSync(`${OUT}/daemon.out`, 'a');
  const r = startGhorc(['daemon', '--home', HOME, '--pipe', PIPE, '--slots', '2',
    '--alarm-cmd', JSON.stringify([NODE, `${XP}/s5-alarm.cjs`])], { env, exe, stdio: ['ignore', fd, fd] });
  if (r.refused) throw new Error(`refused: ${r.refused}`);
  console.log(`daemon pid ${r.child.pid}`);
  return r.child.pid;
}

async function envStub() {
  const canary = ghorc('submit', request('s5-env-canary', [NODE, `${XP}/s5-env.cjs`], {
    env: { ...attemptEnv(), inherit: ['ANTHROPIC_S5_CANARY'] },
  }));
  console.log(`inherit ANTHROPIC_S5_CANARY: ok=${canary.ok} code=${canary.error?.code}`);
  ok('submit', request('s5-env', [NODE, `${XP}/s5-env.cjs`]));
  const run = await until('s5-env', 60_000, () => {
    const g = ok('get', { project: 's5', run_id: 's5-env' }).run;
    return g.state === 'finished' && g;
  });
  const names = JSON.parse(readLog('s5-env', 'stdout'));
  writeFileSync(`${OUT}/env-names.json`, JSON.stringify(names));
  console.log(`outcome ${JSON.stringify(run.outcome)}\nnames (${names.length}): ${names.join(', ')}`);
  console.log(`ANTHROPIC*: ${anthropicNames(names).join(', ') || 'none'}`);
  if (canary.ok || canary.error?.code !== 'invalid_request' || anthropicNames(names).length) process.exitCode = 1;
}

async function p1() {
  const stub = JSON.parse(readFileSync(`${OUT}/env-names.json`, 'utf8'));
  if (anthropicNames(stub).length) throw new Error('STOP: the stub saw ANTHROPIC*');
  writeFileSync(`${OUT}/p1-prompt.txt`, `${P1_PROMPT}\n`);
  const [pidFile, stopFile, tree] = [`${OUT}/p1.pid`, `${OUT}/p1.stop`, `${OUT}/p1-tree.json`];
  for (const f of [pidFile, stopFile, tree, `${tree}.ready`]) rmSync(f, { force: true });
  const watcher = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', `${XP}/s5-tree.ps1`,
    '-PidFile', pidFile, '-StopFile', stopFile, '-Out', tree], { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
  const watched = new Promise((r) => watcher.on('exit', r));
  let run;
  let stop = [];
  try {
    await until('tree watcher', 30_000, () => existsSync(`${tree}.ready`));
    const sub = ok('submit', request('p1', claudeCmd({ debug: true }), { stdin: { path: `${OUT}/p1-prompt.txt` } }));
    if (!sub.created) throw new Error('p1 exists already: one real session only');
    let init = null;
    run = await until('p1', 8 * 60_000, () => {
      const g = ok('get', { project: 's5', run_id: 'p1' }).run;
      if (g.pid && !existsSync(pidFile)) writeFileSync(pidFile, `${g.pid}\n`);
      if (!init && g.state !== 'queued') {
        init = initFacts(readLog('p1', 'stdout'));
        if (init) {
          stop = stopReasons(init);
          if (stop.length) ok('cancel', { project: 's5', run_id: 'p1', reason: 'stand stop rule' });
        }
      }
      return g.state === 'finished' && g;
    });
  } catch (e) {
    const c = ghorc('cancel', { project: 's5', run_id: 'p1', reason: 'stand failure' });
    console.log(`cancel after failure: ok=${c.ok}`);
    throw e;
  } finally {
    writeFileSync(stopFile, `${run?.finished_at ?? new Date().toISOString()}\n`);
    await watched;
  }
  const stdout = readLog('p1', 'stdout');
  writeFileSync(`${OUT}/p1-stdout.jsonl`, stdout);
  writeFileSync(`${OUT}/p1-stderr.log`, readLog('p1', 'stderr'));
  writeFileSync(`${OUT}/p1-run.json`, JSON.stringify(run, null, 2));
  const init = initFacts(stdout);
  if (init) writeFileSync(`${OUT}/p1-init.json`, JSON.stringify(init, null, 2));
  const why = init ? stopReasons(init) : ['no init event'];
  console.log(`outcome ${JSON.stringify(run.outcome)} pid ${run.pid} peak processes ${run.peak_processes} `
    + `memory ${run.peak_memory_mib} MiB, ${run.started_at} -> ${run.finished_at}`);
  console.log(`init stop reasons: ${why.join('; ') || 'none'}`);
  if (why.length) process.exitCode = 1;
}

async function main(verb) {
  mkdirSync(OUT, { recursive: true });
  mkdirSync(TMP, { recursive: true });
  if (verb === 'daemon') {
    if (!existsSync(MCP)) writeFileSync(MCP, '{"mcpServers": {}}\n');
    startDaemon();
  } else if (verb === 'env-stub') await envStub();
  else if (verb === 'p1') await p1();
  else if (verb === 'stop') console.log(JSON.stringify(ghorc('drain', {})));
  else throw new Error('usage: node xp/s5-drive.mjs daemon | env-stub | p1 | stop');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv[2]);
