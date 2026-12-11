#!/usr/bin/env node
'use strict';
// p95 of `ghorc hook PreToolUse` (docs/v2/hooks-plan.md, section 7). No dependencies: spawnSync of the binary without a
// shell (the exec form of Claude Code), time from the start to the exit by process.hrtime.bigint(), one run after another.
//   node tests/v2/bench-hook.cjs --bin <ghorc.exe> --config <ghorc.json> [--n 500] [--warm 20] [--cold 0] [--out <file>]
// Inputs: Bash `npm test` and Read of a project file in a project with the given config, Bash `ls` in a project without
// one. --cold N: N copies of the binary under new names, one run each (replay 2). On Windows the machine load (CPU %, the
// count of claude/node/cargo processes) is sampled before and after the runs, outside the timed part.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function args(argv) {
  const o = { n: 500, warm: 20, cold: 0 };
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i].replace(/^--/, '');
    o[k] = ['n', 'warm', 'cold'].includes(k) ? Number(argv[i + 1]) : argv[i + 1];
  }
  if (!o.bin || !o.config) {
    console.error('usage: bench-hook.cjs --bin <ghorc.exe> --config <ghorc.json> [--n 500] [--warm 20] [--cold 0] [--out <file>]');
    process.exit(2);
  }
  return o;
}

function pct(sorted, p) {
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
}

function stats(ms) {
  const s = [...ms].sort((a, b) => a - b);
  const r = (v) => Math.round(v * 100) / 100;
  return { n: s.length, min: r(s[0]), p50: r(pct(s, 0.5)), p95: r(pct(s, 0.95)), p99: r(pct(s, 0.99)), max: r(s[s.length - 1]), mean: r(s.reduce((a, b) => a + b, 0) / s.length) };
}

function load() {
  if (process.platform !== 'win32') return { loadavg: os.loadavg() };
  const ps =
    "$c=(Get-CimInstance Win32_Processor | Measure-Object LoadPercentage -Average).Average; " +
    "$p=Get-Process -Name claude,node,cargo,rustc -ErrorAction SilentlyContinue | Group-Object Name | ForEach-Object { $_.Name + '=' + $_.Count }; " +
    "Write-Output ('cpu=' + $c); $p";
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true });
  const out = { cpuPct: null, procs: {} };
  for (const line of String(r.stdout || '').split(/\r?\n/)) {
    const m = /^(\w+)=(\d+(?:\.\d+)?)$/.exec(line.trim());
    if (!m) continue;
    if (m[1] === 'cpu') out.cpuPct = Number(m[2]);
    else out.procs[m[1]] = Number(m[2]);
  }
  return out;
}

function main() {
  const o = args(process.argv.slice(2));
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-bench-'));
  const proj = path.join(base, 'proj');
  const bare = path.join(base, 'bare');
  for (const d of [proj, bare]) fs.mkdirSync(path.join(d, '.git'), { recursive: true }); // the walk up stops at the project
  fs.mkdirSync(path.join(proj, '.claude'));
  fs.copyFileSync(o.config, path.join(proj, '.claude', 'ghorc.json'));
  fs.writeFileSync(path.join(proj, 'README.md'), '# bench\n');
  const env = { ...process.env, CLAUDE_PROJECT_DIR: '', GHORC_TMP: path.join(base, 'tmp'), GHORC_HOOK_RULE_TAG: '' };
  const call = (cwd, tool_name, tool_input) =>
    JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'bench-session', transcript_path: path.join(base, 't.jsonl'), cwd, permission_mode: 'default', tool_name, tool_input });
  const inputs = {
    'bash-npm-test': { cwd: proj, stdin: call(proj, 'Bash', { command: 'npm test', description: 'Run the tests' }) },
    'read-file': { cwd: proj, stdin: call(proj, 'Read', { file_path: path.join(proj, 'README.md') }) },
    'bash-ls-no-config': { cwd: bare, stdin: call(bare, 'Bash', { command: 'ls' }) },
  };
  const once = (bin, x) => {
    const t0 = process.hrtime.bigint();
    const r = spawnSync(bin, ['hook', 'PreToolUse'], { input: x.stdin, cwd: x.cwd, env, encoding: 'utf8', shell: false, windowsHide: true });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    if (r.status !== 0 || r.error) throw new Error(`run failed: status ${r.status} ${r.error || ''} ${r.stderr}`);
    return { ms, out: r.stdout };
  };
  const result = { bin: o.bin, config: o.config, n: o.n, warm: o.warm, at: new Date().toISOString(), host: { cpus: os.cpus().length, model: os.cpus()[0] && os.cpus()[0].model }, loadBefore: load(), inputs: {} };
  for (const [name, x] of Object.entries(inputs)) {
    for (let i = 0; i < o.warm; i++) once(o.bin, x);
    const ms = [];
    let out = '';
    for (let i = 0; i < o.n; i++) {
      const r = once(o.bin, x);
      ms.push(r.ms);
      out = r.out;
    }
    result.inputs[name] = { ...stats(ms), output: out.slice(0, 120) };
  }
  if (o.cold > 0) {
    const ms = [];
    for (let i = 0; i < o.cold; i++) {
      const copy = path.join(base, `ghorc-cold-${process.pid}-${i}${path.extname(o.bin)}`);
      fs.copyFileSync(o.bin, copy);
      ms.push(once(copy, inputs['bash-npm-test']).ms);
    }
    result.cold = stats(ms);
  }
  result.loadAfter = load();
  try {
    fs.rmSync(base, { recursive: true, force: true });
  } catch {
    /* a copy may still be locked for a moment */
  }
  const text = JSON.stringify(result, null, 2);
  if (o.out) fs.writeFileSync(o.out, text + '\n');
  console.log(text);
}

main();
