#!/usr/bin/env node
'use strict';
// p95 of `ghorc hook PreToolUse` (docs/v2/hooks-plan.md, section 7). No dependencies: spawnSync of the binary without a
// shell (the exec form of Claude Code), time from the start to the exit by process.hrtime.bigint(), one run after another.
//   node tests/v2/bench-hook.cjs --bin <ghorc.exe> --config <ghorc.json> [--n 500] [--warm 20] [--cold 0] [--out <file>]
//     [--argv 'hook PreToolUse'] [--inputs a,b] [--mockd <ghorc-mockd.exe>] [--chain <scripts dir> --scripts x.cjs,y.cjs]
// --argv: the arguments of every run (--argv --version for the bare start). --chain: instead of --bin, the 1.1.x hooks of one
// call, `node <dir>/<script>` one after another with the same stdin; the time is the sum per call. --baseline <exe>: before
// every timed run the baseline exe runs on the same input, so both see the same load; `margin` = p95(bin) - p95(baseline).
// Inputs: Bash `npm test` and Read of a project file in a project with the given config, Bash `ls` in a project without
// one. --cold N: N copies of the binary under new names, one run each (replay 2). On Windows the machine load (CPU %, the
// count of claude/node/cargo processes) is sampled before and after the runs, outside the timed part.
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function args(argv) {
  const o = { n: 500, warm: 20, cold: 0, argv: 'hook PreToolUse' };
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i].replace(/^--/, '');
    o[k] = ['n', 'warm', 'cold'].includes(k) ? Number(argv[i + 1]) : argv[i + 1];
  }
  if ((!o.bin && !o.chain) || !o.config) {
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
  const call = (cwd, tool_name, tool_input, extra = {}) =>
    JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'bench-session', transcript_path: path.join(base, 't.jsonl'), cwd, permission_mode: 'default', tool_name, tool_input, ...extra });
  const inputs = {
    'bash-npm-test': { cwd: proj, stdin: call(proj, 'Bash', { command: 'npm test', description: 'Run the tests' }) },
    'read-file': { cwd: proj, stdin: call(proj, 'Read', { file_path: path.join(proj, 'README.md') }) },
    'bash-ls-no-config': { cwd: bare, stdin: call(bare, 'Bash', { command: 'ls' }) },
    // Q-H2-1: the inputs whose p95 was 47-79 ms in H2
    'nested-agent-ls': { cwd: proj, stdin: call(proj, 'Bash', { command: 'ls' }, { agent_id: 'bench-agent' }) },
    'main-git-status': { cwd: proj, stdin: call(proj, 'Bash', { command: 'git status' }) },
    'build-and-git-status': { cwd: proj, stdin: call(proj, 'Bash', { command: 'npm run build && git status' }) },
    'cargo-check': { cwd: proj, stdin: call(proj, 'Bash', { command: 'cargo check' }) },
  };
  // section 7 of the plan: PermissionRequest with a daemon (--mockd <ghorc-mockd.exe>) and without one
  const status = (pipe) => ({ cwd: proj, argv: ['hook', 'PermissionRequest'], env: { GHORC_PIPE: pipe }, stdin: JSON.stringify({ hook_event_name: 'PermissionRequest', session_id: 'bench-session', cwd: proj, tool_name: 'Bash', tool_input: { command: 'npm test' } }) });
  inputs['permission-request-no-daemon'] = status(`\\\\.\\pipe\\ghorc-bench-none-${process.pid}`);
  let mockd = null;
  if (o.mockd) {
    const pipe = `\\\\.\\pipe\\ghorc-bench-${process.pid}`;
    mockd = spawn(o.mockd, ['--pipe', pipe, '--lifetime-s', '3600'], { stdio: 'ignore', windowsHide: true });
    spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},500)']);
    inputs['permission-request-daemon'] = status(pipe);
  }
  const argv = String(o.argv).split(' ').filter(Boolean);
  const runs = (bin, x) => (o.chain ? String(o.scripts).split(',').map((f) => [process.execPath, [path.join(o.chain, f)]]) : [[bin, x.argv || argv]]);
  const once = (bin, x) => {
    let ms = 0;
    let out = '';
    for (const [cmd, a] of runs(bin, x)) {
      const t0 = process.hrtime.bigint();
      const r = spawnSync(cmd, a, { input: x.stdin, cwd: x.cwd, env: { ...env, ...(x.env || {}) }, encoding: 'utf8', shell: false, windowsHide: true });
      ms += Number(process.hrtime.bigint() - t0) / 1e6;
      if (r.status !== 0 || r.error) throw new Error(`run failed: status ${r.status} ${r.error || ''} ${r.stderr}`);
      out += r.stdout;
    }
    return { ms, out };
  };
  const timeOf = (exe, x) => {
    const t0 = process.hrtime.bigint();
    spawnSync(exe, argv, { input: x.stdin, cwd: x.cwd, env, shell: false, windowsHide: true });
    return Number(process.hrtime.bigint() - t0) / 1e6;
  };
  const result = { bin: o.chain ? `node ${o.chain}: ${o.scripts}` : `${o.bin} ${o.argv}`, config: o.config, n: o.n, warm: o.warm, at: new Date().toISOString(), host: { cpus: os.cpus().length, model: os.cpus()[0] && os.cpus()[0].model }, loadBefore: load(), inputs: {} };
  const only = o.inputs ? String(o.inputs).split(',') : null;
  for (const [name, x] of Object.entries(inputs)) {
    if (only && !only.includes(name)) continue;
    for (let i = 0; i < o.warm; i++) {
      if (o.baseline) timeOf(o.baseline, x);
      once(o.bin, x);
    }
    const ms = [];
    const base = [];
    let out = '';
    for (let i = 0; i < o.n; i++) {
      if (o.baseline) base.push(timeOf(o.baseline, x));
      const r = once(o.bin, x);
      ms.push(r.ms);
      out = r.out;
    }
    result.inputs[name] = { ...stats(ms), output: out.slice(0, 120) };
    if (o.baseline) {
      const b = stats(base);
      result.inputs[name].baseline = b;
      result.inputs[name].margin = { p50: Math.round((result.inputs[name].p50 - b.p50) * 100) / 100, p95: Math.round((result.inputs[name].p95 - b.p95) * 100) / 100 };
    }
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
  if (mockd) mockd.kill();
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
