#!/usr/bin/env node
// Stage 5 stand engine (docs/v2/stage5-plan.md, sections 1-3): plays the role of vids against the debug daemon.
// Every ghorc call goes through xp/s5-ghorc.mjs.
// Usage: node xp/s5-drive.mjs daemon | env-stub | p1 | ticket [t1|t2|t3] | review | check-reports | stop
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EXE, HOME, PIPE, runGhorc, s5Env, startGhorc } from './s5-ghorc.mjs';
import {
  attemptReasons, checkReports, DENIED_TOOLS, oneTicket, reportFiles, reviewPrompt, SESSION_CAP, stageReasons, streamFacts,
  ticketPrompt, tickets,
} from './s5-stages.mjs';

const XP = dirname(fileURLToPath(import.meta.url)).replace(/\\/g, '/');
export const ROOT = 'D:/ghorc-s5';
export const PLUGIN = `${ROOT}/plugin`;
// S5_STUB=<script> is a dry run of the stand: <script> stands for claude, with its own project, outputs and run keys.
const STUB = process.env.S5_STUB?.replace(/\\/g, '/');
const WORK = STUB ? `${ROOT}/stub` : ROOT;
const PROJECT = STUB ? 's5stub' : 's5';
export const PROJ = `${WORK}/proj`;
export const MCP = `${ROOT}/mcp-empty.json`;
// The daemon with B1 (a client inside an attempt's Job may only read).
const DAEMON_EXE = `${ROOT}/v1/ghorc.exe`;
const OUT = `${WORK}/out`;
const TMP = `${WORK}/tmp`;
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
export function claudeCmd({ exe = CLAUDE, debug = false, deny = false } = {}) {
  return [...(STUB ? [process.execPath, STUB] : [exe]), '-p', '--plugin-dir', PLUGIN, '--output-format', 'stream-json', '--verbose',
    '--dangerously-skip-permissions', '--strict-mcp-config', '--mcp-config', MCP,
    ...(deny ? ['--disallowedTools', DENIED_TOOLS] : []), '--model', 'sonnet', '--effort', 'low', ...(debug ? ['--debug'] : [])];
}

export function request(runId, cmd, extra = {}) {
  return {
    project: PROJECT, run_id: runId, cmd, cwd: PROJ, env: attemptEnv(),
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
    const r = ok('logs', { project: PROJECT, run_id: runId, stream, offset, max_bytes: 512 * 1024 });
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
    const g = ok('get', { project: PROJECT, run_id: 's5-env' }).run;
    return g.state === 'finished' && g;
  });
  const names = JSON.parse(readLog('s5-env', 'stdout'));
  writeFileSync(`${OUT}/env-names.json`, JSON.stringify(names));
  console.log(`outcome ${JSON.stringify(run.outcome)}\nnames (${names.length}): ${names.join(', ')}`);
  console.log(`ANTHROPIC*: ${anthropicNames(names).join(', ') || 'none'}`);
  if (canary.ok || canary.error?.code !== 'invalid_request' || anthropicNames(names).length) process.exitCode = 1;
}

/**
 * One attempt under the tree watcher, cancelled when `init` breaks a stop rule. Leaves <out>/<id>-attempt.json with the
 * facts, beside the raw output, and returns them.
 */
async function attempt(runId, { prompt, cmd, needAgent = false }) {
  const stub = JSON.parse(readFileSync(`${OUT}/env-names.json`, 'utf8'));
  if (anthropicNames(stub).length) throw new Error('STOP: the stub saw ANTHROPIC*');
  writeFileSync(`${OUT}/${runId}-prompt.txt`, `${prompt}\n`);
  const [pidFile, stopFile, tree] = [`${OUT}/${runId}.pid`, `${OUT}/${runId}.stop`, `${OUT}/${runId}-tree.json`];
  for (const f of [pidFile, stopFile, tree, `${tree}.ready`]) rmSync(f, { force: true });
  const watcher = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', `${XP}/s5-tree.ps1`,
    '-PidFile', pidFile, '-StopFile', stopFile, '-Out', tree, '-MaxSeconds', '2400'],
  { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
  const watched = new Promise((r) => watcher.on('exit', r));
  let run;
  try {
    await until('tree watcher', 30_000, () => existsSync(`${tree}.ready`));
    const sub = ok('submit', request(runId, cmd, { stdin: { path: `${OUT}/${runId}-prompt.txt` } }));
    if (!sub.created) throw new Error(`${runId} exists already`);
    console.log(`${runId}: submitted`);
    let init = null;
    // The attempt's own limit is 30 min; the rest is time in the queue.
    run = await until(runId, 35 * 60_000, () => {
      const g = ok('get', { project: PROJECT, run_id: runId }).run;
      if (g.pid && !existsSync(pidFile)) writeFileSync(pidFile, `${g.pid}\n`);
      if (!init && g.state !== 'queued') {
        init = initFacts(readLog(runId, 'stdout'));
        if (init && stopReasons(init).length) ok('cancel', { project: PROJECT, run_id: runId, reason: 'stand stop rule' });
      }
      return g.state === 'finished' && g;
    });
  } catch (e) {
    const c = ghorc('cancel', { project: PROJECT, run_id: runId, reason: 'stand failure' });
    console.log(`cancel after failure: ok=${c.ok}`);
    throw e;
  } finally {
    writeFileSync(stopFile, `${run?.finished_at ?? new Date().toISOString()}\n`);
    await watched;
  }
  const stdout = readLog(runId, 'stdout');
  writeFileSync(`${OUT}/${runId}-stdout.jsonl`, stdout);
  writeFileSync(`${OUT}/${runId}-stderr.log`, readLog(runId, 'stderr'));
  const init = initFacts(stdout);
  const stream = streamFacts(stdout);
  const seen = existsSync(tree) ? JSON.parse(readFileSync(tree, 'utf8').replace(/^\uFEFF/, '')) : null;
  const why = attemptReasons({ run, init, initWhy: init ? stopReasons(init) : [], stream, tree: seen, needAgent });
  const facts = {
    run, init, ...stream, why,
    tree: seen && { root_seen: seen.root_seen, processes: seen.processes.length, alive: seen.alive_count },
  };
  saveFacts(runId, facts);
  console.log(`${runId}: ${JSON.stringify(run.outcome)} ${run.started_at} -> ${run.finished_at}, peak ${run.peak_processes} `
    + `processes ${run.peak_memory_mib} MiB, tree ${facts.tree?.processes} seen ${facts.tree?.alive} alive, `
    + `turns ${stream.result?.num_turns}, denials ${stream.result?.denials.length}`);
  console.log(`  agents: ${stream.agents.map((x) => `${x.subagent_type}${x.error === false ? '' : '!'}`).join(', ') || 'none'}`);
  return facts;
}

const saveFacts = (runId, facts) => writeFileSync(`${OUT}/${runId}-attempt.json`, JSON.stringify(facts, null, 2));

/** The first run id of the step that the daemon does not know, so a repeated step keeps the earlier evidence. */
function freeId(step) {
  for (let i = 1; ; i++) {
    const id = i === 1 ? step : `${step}-r${i}`;
    const g = ghorc('get', { project: PROJECT, run_id: id });
    if (g.ok) continue;
    if (g.error?.code !== 'not_found') throw new Error(`get: ${JSON.stringify(g.error)}`);
    return id;
  }
}

/** Section 6, rule 6: p1 and E7 plus every attempt of these verbs. */
function sessionLeft() {
  const used = 2 + readdirSync(OUT).filter((n) => n.endsWith('-attempt.json')).length;
  if (used >= SESSION_CAP) throw new Error(`STOP: ${used} sessions used, the cap is ${SESSION_CAP}`);
}

const git = (...args) => execFileSync('git', ['-C', PROJ, ...args], { encoding: 'utf8', windowsHide: true }).trim();

/** The one branch beside main. */
function ticketBranch() {
  const other = git('for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').filter((b) => b !== 'main');
  if (other.length !== 1) throw new Error(`STOP: ${other.length} branches beside main: ${other.join(', ') || '-'}`);
  return other[0];
}

function stop(why) {
  console.log(`STOP: ${why.join('; ')}`);
  process.exitCode = 1;
}

function writeReports(slug) {
  mkdirSync(`${PROJ}/.s5`, { recursive: true });
  const list = reportFiles(PROJ, slug);
  writeFileSync(`${PROJ}/.s5/reports.txt`, list.map((f) => `${f}\n`).join(''));
  console.log(`reports (${list.length}): ${list.join(', ')}`);
  return list;
}

async function ticket(from = 't1') {
  const steps = ['t1', 't2', 't3'];
  if (!steps.includes(from)) throw new Error('usage: ticket [t1|t2|t3]');
  if (git('remote')) return stop(['the project has a remote']);
  if (from === 't1' && tickets(PROJ).length) return stop(['a ticket exists already: resume with ticket t2 or t3']);
  for (const step of steps.slice(steps.indexOf(from))) {
    let slug;
    if (step !== 't1') {
      const found = oneTicket(tickets(PROJ));
      if (found.why) return stop([found.why]);
      slug = found.ticket.slug;
    }
    sessionLeft();
    const runId = freeId(step);
    const facts = await attempt(runId, { prompt: ticketPrompt(step, slug), cmd: claudeCmd({ deny: true }), needAgent: true });
    const found = oneTicket(tickets(PROJ));
    const why = [...facts.why];
    let ahead = 0;
    if (found.why) why.push(found.why);
    else {
      if (step === 't3') ahead = Number(git('rev-list', '--count', `main..${ticketBranch()}`));
      why.push(...stageReasons(step, found.ticket, { ahead }));
    }
    if (git('remote')) why.push('the project has a remote');
    Object.assign(facts, { slug: found.ticket?.slug, state: found.ticket?.status, why });
    if (step === 't3') {
      const test = spawnSync(NODE, ['--test'], { cwd: PROJ, encoding: 'utf8', windowsHide: true, timeout: 120_000 });
      facts.npm_test = { status: test.status, branch: git('branch', '--show-current'), ahead };
      if (test.status !== 0) why.push(`node --test exit ${test.status}`);
    }
    saveFacts(runId, facts);
    console.log(`  ${facts.slug}: stage ${facts.state?.stage}, gates ${Object.keys(facts.state?.gates ?? {}).join('+') || 'none'}`);
    if (why.length) return stop(why);
  }
  writeReports(oneTicket(tickets(PROJ)).ticket.slug);
  console.log('ticket: done, stopped before Deliver');
}

function verifyReports() {
  const read = (f) => (existsSync(f) ? readFileSync(f, 'utf8') : null);
  const list = (read(`${PROJ}/.s5/reports.txt`) ?? '').split('\n').filter(Boolean);
  const r = checkReports(PROJ, list, read(`${PROJ}/.s5/review.md`));
  console.log(`check-reports: ${list.length} listed, verdict ${r.verdict}, ${r.why.join('; ') || 'ok'}`);
  return r;
}

async function review() {
  if (git('remote')) return stop(['the project has a remote']);
  const found = oneTicket(tickets(PROJ));
  if (found.why) return stop([found.why]);
  const branch = ticketBranch();
  const list = writeReports(found.ticket.slug);
  if (!list.length) return stop(['no reports to hand over']);
  rmSync(`${PROJ}/.s5/review.md`, { force: true });
  sessionLeft();
  const runId = freeId('r1');
  const facts = await attempt(runId, { prompt: reviewPrompt(branch), cmd: claudeCmd({ deny: true }), needAgent: true });
  const reports = verifyReports();
  const why = [...facts.why, ...reports.why];
  if (!facts.agents.some((x) => x.subagent_type === 'ghorc:reviewer' && x.error === false)) why.push('no ghorc:reviewer call');
  Object.assign(facts, { branch, reports: list, verdict: reports.verdict, why });
  saveFacts(runId, facts);
  if (why.length) return stop(why);
  console.log(`review: done, verdict ${reports.verdict}`);
}

async function p1(id = 'p1') {
  // A repeat of the smoke attempt (S5-6, on the B1 service) takes its own id, e.g. `p1-v1`.
  if (!/^p1(-[a-z0-9]+)?$/.test(id)) throw new Error(`bad p1 id: ${id}`);
  const g = ghorc('get', { project: PROJECT, run_id: id });
  if (g.ok) throw new Error(`${id} exists already: one real session per id`);
  const facts = await attempt(id, { prompt: P1_PROMPT, cmd: claudeCmd({ debug: true }) });
  console.log(`init stop reasons: ${facts.why.join('; ') || 'none'}`);
  if (facts.why.length) process.exitCode = 1;
}

async function main(verb, arg) {
  mkdirSync(OUT, { recursive: true });
  mkdirSync(TMP, { recursive: true });
  if (verb === 'daemon') {
    if (!existsSync(MCP)) writeFileSync(MCP, '{"mcpServers": {}}\n');
    if (!existsSync(DAEMON_EXE)) throw new Error(`no daemon with B1: ${DAEMON_EXE}`);
    startDaemon(DAEMON_EXE);
  } else if (verb === 'env-stub') await envStub();
  else if (verb === 'p1') await p1(arg);
  else if (verb === 'ticket') await ticket(arg);
  else if (verb === 'review') await review();
  else if (verb === 'check-reports') process.exitCode = verifyReports().why.length ? 1 : 0;
  else if (verb === 'stop') console.log(JSON.stringify(ghorc('drain', {})));
  else throw new Error('usage: node xp/s5-drive.mjs daemon | env-stub | p1 [p1-<tag>] | ticket [t1|t2|t3] | review | check-reports | stop');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv[2], process.argv[3]);
