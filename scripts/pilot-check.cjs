#!/usr/bin/env node
'use strict';
// Stage 6 pilot measurements (docs/v2/stage6-plan.md, "pilot-check.cjs"). Read-only: it asks the service `list`,
// `events` and `get`, reads `Win32_Process`, the CPU counter and `denials.log`. It submits, cancels and ends nothing.
//
// Usage: node scripts/pilot-check.cjs --project P [--pipe NAME | GHORC_PIPE] [--out report.json]
//          [--watch --stop-file F | --watch --for SECONDS]  check 2 s after every run_finished until stopped
//          [--snapshot [--lead-sessions N]]                 append one process and CPU snapshot to the report
//          [--since ISO] [--denials FILE]...                hook timeouts counted from --denials (default: of this user)
//          [--indirect-root DIR]                            processes without the attempt sign: path and creation time
// Exit code: 0 clean, 1 an orphan or a double attempt, 2 wrong call or the service did not answer.
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const SETTLE_MS = 2000; // the plan: the snapshot is taken 2 s after run_finished
const SLACK_MS = 500; // process creation time against the service's clock
const HEAVY = /^(cargo|cargo-tauri|msbuild|link)\.exe$/i;
const OWN_DEADLINE = /cannot decide: no decision within 2 s|could not be judged in time/;

// ---- service --------------------------------------------------------------------------------------------------------

/** One request, one answer, one connection (protocol.md, section 2). */
function call(pipe, cmd, args, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(pipe);
    const chunks = [];
    const timer = setTimeout(() => socket.destroy(new Error(`${cmd}: no answer`)), timeoutMs);
    socket.on('connect', () => socket.write(`${JSON.stringify({ proto: 1, id: `pilot-${process.pid}`, cmd, args })}\n`));
    socket.on('data', (d) => {
      chunks.push(d);
      if (d.includes(10)) socket.end();
    });
    socket.on('error', reject);
    socket.on('close', () => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error(`${cmd}: no answer from ${pipe}`));
      }
    });
  });
}

async function ask(pipe, cmd, args) {
  const r = await call(pipe, cmd, args);
  if (!r.ok) throw Object.assign(new Error(`${cmd}: ${r.error.code}: ${r.error.message}`), { code: r.error.code });
  return r.result;
}

// ---- processes ------------------------------------------------------------------------------------------------------

const QUERY = [
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
  "$p = @(Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; ppid = $_.ParentProcessId; name = $_.Name; exe = $_.ExecutablePath; cmd = $_.CommandLine; created = $(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') }) } })",
  "$c = (Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter \"Name='_Total'\").PercentProcessorTime",
  'ConvertTo-Json -Compress -Depth 3 @{ processes = $p; cpu = $c }',
].join('; ');

/** All processes and the machine's CPU load; this process and the query it runs are left out. */
function processes() {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(QUERY, 'utf16le').toString('base64');
    const query = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 60000 }, (error, stdout) => {
        if (error) return reject(error);
        const seen = JSON.parse(stdout.replace(/^﻿/, ''));
        const list = seen.processes.map((p) => ({ ...p, at: p.created ? Date.parse(p.created) : 0 }));
        const own = tree(list, query.pid).add(process.pid);
        resolve({ cpu: seen.cpu, list: list.filter((p) => !own.has(p.pid)) });
      });
  });
}

/** The parent of `p`, if it is still alive: a process younger than its child only reuses the number. */
const parentOf = (byPid, p) => {
  const parent = byPid.get(p.ppid);
  return parent && parent.at <= p.at ? parent : null;
};

/** `root` and every live descendant of it. */
function tree(list, root) {
  const byPid = new Map(list.map((p) => [p.pid, p]));
  const found = new Set([root]);
  for (let grown = true; grown;) {
    grown = false;
    for (const p of list) {
      if (!found.has(p.pid) && found.has(parentOf(byPid, p)?.pid)) {
        found.add(p.pid);
        grown = true;
      }
    }
  }
  return found;
}

// ---- the attempt sign -----------------------------------------------------------------------------------------------

const norm = (s) => String(s ?? '').replace(/\\+/g, '/').toLowerCase();
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** `what` as a whole token of `text`: `t1` is not found in `t10`, a worktree not in its sibling `wt-2`. */
const has = (text, what) => new RegExp(`(^|[^a-z0-9_-])${escape(what)}($|[^a-z0-9_.-]|\\.(?![a-z0-9_-]))`).test(text);
const byRunId = (p, run) => has(norm(p.cmd), norm(run.run_id));
const byCwd = (p, run) => has(norm(p.cmd), norm(run.cwd).replace(/\/$/, ''));

/**
 * What is left of one finished attempt. `run_id` in the command line is enough by itself; the worktree path also needs
 * the creation inside the attempt's window (a shared directory holds other processes too). With `indirectRoot`, a
 * process without the sign, made inside the window from that directory, is an orphan when its parent is gone and a
 * suspect when it lives.
 */
function leftovers(run, list, running, indirectRoot) {
  if (!run.started_at) return { orphans: [], suspects: [] };
  const from = Date.parse(run.started_at) - SLACK_MS;
  const to = Date.parse(run.finished_at) + SLACK_MS;
  const byPid = new Map(list.map((p) => [p.pid, p]));
  const busy = new Set();
  for (const r of running) {
    if (r.pid) for (const pid of tree(list, r.pid)) busy.add(pid);
    for (const p of list) if (byRunId(p, r)) busy.add(p.pid);
  }
  const sharedCwd = running.some((r) => norm(r.cwd) === norm(run.cwd));
  const orphans = [];
  const suspects = [];
  for (const p of list) {
    if (p.at < from || busy.has(p.pid)) continue;
    const inWindow = p.at <= to;
    const parent = parentOf(byPid, p);
    let match = null;
    if (byRunId(p, run)) match = 'run_id';
    else if (inWindow && !sharedCwd && byCwd(p, run)) match = 'cwd';
    else if (inWindow && indirectRoot && `${norm(p.exe)} ${norm(p.cmd)}`.includes(norm(indirectRoot))) match = 'indirect';
    if (!match) continue;
    const found = {
      pid: p.pid, ppid: p.ppid, name: p.name, created: p.created, parent_alive: Boolean(parent), match,
      run_id: run.run_id, cmd: String(p.cmd ?? '').slice(0, 300),
    };
    (match === 'indirect' && parent ? suspects : orphans).push(found);
  }
  return { orphans, suspects };
}

/** Pairs of attempts of one engine task (`task`) that were starting or running at the same time. */
function doubles(runs, now = Date.now()) {
  const spans = runs.filter((r) => r.task && (r.started_at || r.state === 'starting')).map((r) => ({
    run_id: r.run_id,
    task: r.task,
    from: Date.parse(r.started_at ?? r.submitted_at),
    to: r.finished_at ? Date.parse(r.finished_at) : Math.max(now, Date.parse(r.started_at ?? r.submitted_at) + 1),
  }));
  const found = [];
  spans.forEach((a, i) => {
    for (const b of spans.slice(i + 1)) {
      if (a.task === b.task && a.from < b.to && b.from < a.to) found.push({ task: a.task, run_ids: [a.run_id, b.run_id].sort() });
    }
  });
  return found;
}

// ---- hook timeouts --------------------------------------------------------------------------------------------------

function defaultDenials() {
  const user = (process.env.USERNAME ?? '').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 40) || 'user';
  return path.join(process.env.GHORC_TMP || path.join(os.tmpdir(), `ghorc-${user}`), 'denials.log');
}

/** Answers the hook gave at its own deadline (rule 0), from `since`. No file read: the count is unknown. */
function hookTimeouts(files, since) {
  const lines = [];
  const read = [];
  for (const file of files) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    read.push(file);
    for (const line of text.split('\n')) {
      if (OWN_DEADLINE.test(line) && !(since && Date.parse(line.split(' ')[0]) < Date.parse(since))) lines.push(line.trim());
    }
  }
  return { count: read.length ? lines.length : null, files_read: read, files_asked: files, lines };
}

// ---- snapshot -------------------------------------------------------------------------------------------------------

function snapshot({ list, cpu }, running, leadSessions) {
  const inside = new Set();
  for (const r of running) {
    if (r.pid) for (const pid of tree(list, r.pid)) inside.add(pid);
    for (const p of list) if (byRunId(p, r) || byCwd(p, r)) inside.add(p.pid);
  }
  const count = (test) => {
    const found = list.filter(test);
    return { total: found.length, in_attempts: found.filter((p) => inside.has(p.pid)).length };
  };
  const named = (name) => count((p) => String(p.name).toLowerCase() === name);
  return {
    at: new Date().toISOString(),
    node: named('node.exe'),
    electron: named('electron.exe'),
    claude: named('claude.exe'),
    cpu_percent: cpu,
    conditions: {
      running_attempts: running.length,
      lead_sessions: leadSessions,
      heavy_processes: count((p) => HEAVY.test(p.name)),
      heavy_attempts: running.filter((r) => r.slot === 'heavy').length,
    },
    // The baseline (244 node, 30 electron, 77 % CPU) is compared with only under three attempts at once.
    comparable: running.length >= 3,
  };
}

// ---- report ---------------------------------------------------------------------------------------------------------

function readReport(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw new Error(`cannot read the report ${file}: ${e.message}`);
  }
}

const unique = (items, key) => [...new Map(items.map((x) => [key(x), x])).values()];

/** Findings of earlier calls stay: a later clean pass does not erase an orphan that has since exited. */
function writeReport(file, part) {
  const old = readReport(file);
  const r = {
    project: part.project,
    updated_at: new Date().toISOString(),
    checked_runs: unique([...(old.checked_runs ?? []), ...part.checked], (x) => x),
    orphans: unique([...(old.orphans ?? []), ...part.orphans], (x) => `${x.pid} ${x.created}`),
    suspects: unique([...(old.suspects ?? []), ...part.suspects], (x) => `${x.pid} ${x.created}`),
    doubles: unique([...(old.doubles ?? []), ...part.doubles], (x) => `${x.task} ${x.run_ids.join(' ')}`),
    runs_without_task: part.withoutTask,
    hook_timeouts: part.timeouts,
    snapshots: [...(old.snapshots ?? []), ...part.snapshots],
  };
  const three = r.snapshots.length >= 3 && r.snapshots.some((s) => s.comparable);
  r.processes_and_cpu = three ? 'measured' : 'not measured';
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(r, null, 2)}\n`);
  fs.renameSync(`${file}.tmp`, file);
  return r;
}

const summary = (r) => `pilot-check: runs ${r.checked_runs.length}, orphans ${r.orphans.length}, `
  + `suspects ${r.suspects.length}, doubles ${r.doubles.length}, hook timeouts ${r.hook_timeouts.count ?? 'not measured'}, `
  + `snapshots ${r.snapshots.length} (${r.processes_and_cpu})`;

// ---- main -----------------------------------------------------------------------------------------------------------

function options(argv, env = process.env) {
  const o = { pipe: env.GHORC_PIPE, out: 'pilot-check.json', denials: [] };
  const flags = { '--watch': 'watch', '--snapshot': 'snapshot' };
  const values = {
    '--pipe': 'pipe', '--project': 'project', '--out': 'out', '--stop-file': 'stopFile', '--for': 'seconds',
    '--since': 'since', '--indirect-root': 'indirectRoot', '--lead-sessions': 'leadSessions', '--denials': 'denials',
  };
  for (let i = 0; i < argv.length; i++) {
    if (Object.hasOwn(flags, argv[i])) o[flags[argv[i]]] = true;
    else if (Object.hasOwn(values, argv[i]) && argv[i + 1] !== undefined) {
      const key = values[argv[i]];
      if (key === 'denials') o.denials.push(argv[++i]);
      else o[key] = argv[++i];
    } else throw new Error(`unknown or incomplete argument: ${argv[i]}`);
  }
  // No default channel: the pipe of the account is named by whoever means it.
  if (!o.pipe) throw new Error('no channel: set GHORC_PIPE or --pipe');
  if (!o.project) throw new Error('--project is required');
  if (o.watch && !o.stopFile && !o.seconds) throw new Error('--watch needs --stop-file or --for');
  if (!o.denials.length) o.denials = [defaultDenials()];
  return o;
}

async function check(o) {
  const cursor = { after: 0, epoch: undefined };
  const pending = new Map(); // run_id -> finished run not yet looked at
  const done = new Set();
  const end = o.seconds ? Date.now() + Number(o.seconds) * 1000 : Infinity;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const listRuns = () => ask(o.pipe, 'list', { project: o.project, limit: 1000 });
  let report;
  for (;;) {
    // Asked before the reads, so that the pass after the stop sees everything finished before it.
    const last = !o.watch || Date.now() >= end || Boolean(o.stopFile && fs.existsSync(o.stopFile));
    const finished = [];
    for (;;) {
      let page;
      try {
        page = await ask(o.pipe, 'events', { after: cursor.after, ...(cursor.epoch && { epoch: cursor.epoch }) });
      } catch (e) {
        if (e.code !== 'cursor_expired') throw e;
        const l = await listRuns();
        finished.push(...l.runs.filter((r) => r.state === 'finished').map((r) => r.run_id));
        Object.assign(cursor, { after: l.as_of_seq, epoch: l.epoch });
        continue;
      }
      cursor.epoch = page.epoch;
      if (!page.events.length) break;
      cursor.after = page.events.at(-1).seq;
      finished.push(...page.events.filter((e) => e.kind === 'run_finished' && e.project === o.project).map((e) => e.run_id));
    }
    for (const id of finished) {
      if (done.has(id) || pending.has(id)) continue;
      pending.set(id, (await ask(o.pipe, 'get', { project: o.project, run_id: id })).run);
    }
    // In one pass every finished run is waited for; while watching, the next turn takes the young ones.
    const ripeAt = (r) => Date.parse(r.finished_at) + SETTLE_MS;
    if (last && pending.size) await sleep(Math.max(0, ...[...pending.values()].map((r) => ripeAt(r) - Date.now())));
    const ripe = [...pending.values()].filter((r) => Date.now() >= ripeAt(r));
    const { runs, truncated } = await listRuns();
    const part = {
      project: o.project, checked: [], orphans: [], suspects: [], snapshots: [], doubles: doubles(runs),
      withoutTask: runs.filter((r) => !r.task).length, timeouts: hookTimeouts(o.denials, o.since),
    };
    if (truncated) console.error('pilot-check: list is truncated, the oldest attempts are not compared');
    const running = runs.filter((r) => r.state === 'starting' || r.state === 'running');
    const seen = ripe.length || (last && o.snapshot) ? await processes() : null;
    for (const run of ripe) {
      const found = leftovers(run, seen.list, running, o.indirectRoot);
      part.orphans.push(...found.orphans);
      part.suspects.push(...found.suspects);
      part.checked.push(run.run_id);
      done.add(run.run_id);
      pending.delete(run.run_id);
    }
    if (last && o.snapshot) {
      part.snapshots.push(snapshot(seen, running, o.leadSessions === undefined ? null : Number(o.leadSessions)));
    }
    report = writeReport(o.out, part);
    if (last) return report;
    await sleep(500);
  }
}

async function main(argv) {
  try {
    const report = await check(options(argv));
    console.log(summary(report));
    return report.orphans.length || report.doubles.length ? 1 : 0;
  } catch (e) {
    console.error(`pilot-check: ${e.message}`);
    return 2;
  }
}

module.exports = { call, doubles, hookTimeouts, leftovers, options, processes, tree };

if (require.main === module) main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
