'use strict';
// scripts/pilot-check.cjs against its own debug service (own pipe and home in a temporary directory) with ghorc-stub
// attempts. Needs Windows and the built binaries; GHORC_S6_REQUIRE=1 (CI) turns a missing binary into a failure.
const assert = require('node:assert');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, test } = require('node:test');
const { call, doubles, hookTimeouts, leftovers, options, processes, tree } = require('../scripts/pilot-check.cjs');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'rust', 'target', 'debug');
const EXE = path.join(BIN, 'ghorc.exe');
const STUB = path.join(BIN, 'ghorc-stub.exe');
const SCRIPT = path.join(ROOT, 'scripts', 'pilot-check.cjs');
const skip = process.platform !== 'win32' ? 'the service is Windows only'
  : !process.env.GHORC_S6_REQUIRE && !(fs.existsSync(EXE) && fs.existsSync(STUB)) ? 'no built ghorc and ghorc-stub' : false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('a run id and a worktree are whole tokens of a command line', () => {
  const run = { run_id: 't1', cwd: 'C:\\w\\wt', started_at: '2026-01-01T00:00:00.000Z', finished_at: '2026-01-01T00:01:00.000Z' };
  const at = Date.parse(run.started_at) + 1000;
  const p = (pid, cmd) => ({ pid, ppid: 0, name: 'x.exe', cmd, at });
  const list = [p(1, 'x t10'), p(2, 'x c:/w/wt-2/a'), p(3, 'x --run t1'), p(4, 'x "C:\\w\\wt\\a.js"')];
  assert.deepStrictEqual(leftovers(run, list, []).orphans.map((o) => o.pid), [3, 4]);
  // Outside the window the worktree alone proves nothing; the run id still does. A running neighbour keeps its own.
  const late = list.map((x) => ({ ...x, at: at + 3600_000 }));
  assert.deepStrictEqual(leftovers(run, late, []).orphans.map((o) => o.pid), [3]);
  assert.deepStrictEqual(leftovers(run, list, [{ run_id: 'u', cwd: run.cwd, pid: 3 }]).orphans.map((o) => o.pid), []);
});

test('two attempts of one task are double only when their times cross', () => {
  const r = (run_id, task, from, to) => ({ run_id, task, started_at: `2026-01-01T00:0${from}:00Z`, finished_at: `2026-01-01T00:0${to}:00Z` });
  assert.deepStrictEqual(doubles([r('a', 'T', 0, 2), r('b', 'T', 2, 3), r('c', 'U', 0, 3)]), []);
  assert.deepStrictEqual(doubles([r('a', 'T', 0, 2), r('b', 'T', 1, 3)]), [{ task: 'T', run_ids: ['a', 'b'] }]);
});

test('hook timeouts are the own-deadline answers since the start; no file is not zero', () => {
  const file = path.join(os.tmpdir(), `s6-denials-${process.pid}.log`);
  fs.writeFileSync(file, [
    '2026-01-01T00:00:00.000Z aaaaaaaa ghorc-hook ghorc hook: cannot decide: no decision within 2 s',
    '2026-02-01T00:00:00.000Z aaaaaaaa ghorc-hook ghorc hook: cannot decide: no decision within 2 s',
    '2026-02-01T00:00:00.000Z aaaaaaaa context-guard isolation.subagents: the command could not be judged in time, so it is refused',
    '2026-02-01T00:00:00.000Z aaaaaaaa ghorc-hook ghorc hook: cannot decide: stdin is not JSON',
  ].join('\n'));
  try {
    assert.strictEqual(hookTimeouts([file], '2026-01-15T00:00:00Z').count, 2);
    assert.strictEqual(hookTimeouts([`${file}.none`]).count, null);
  } finally {
    fs.rmSync(file);
  }
});

test('the channel is never guessed', () => {
  assert.throws(() => options(['--project', 'p'], {}), /no channel/);
  assert.strictEqual(options(['--project', 'p'], { GHORC_PIPE: 'x' }).pipe, 'x');
});

describe('on a service of its own', { skip, timeout: 240_000 }, () => {
  const PIPE = `\\\\.\\pipe\\ghorc-s6pilot-${process.pid}`;
  let dir;
  let daemon;
  const started = []; // PIDs this test started outside the service: ended by number in `after`

  const ask = async (cmd, args) => {
    const r = await call(PIPE, cmd, args);
    assert.ok(r.ok, JSON.stringify(r.error));
    return r.result;
  };
  const worktree = (name) => {
    const d = path.join(dir, name);
    fs.mkdirSync(d, { recursive: true });
    return d;
  };
  const submit = (project, run_id, task, args) => ask('submit', {
    project, run_id, task, cmd: [STUB, ...args], cwd: worktree(`wt-${run_id}`), timeout_s: 60,
  });
  const until = async (project, run_id, state) => {
    for (const end = Date.now() + 40_000; Date.now() < end; await sleep(100)) {
      const { run } = await ask('get', { project, run_id });
      if (run.state === state) return run;
    }
    throw new Error(`${run_id} is not ${state}`);
  };
  const args = (project, more = []) => [SCRIPT, '--pipe', PIPE, '--project', project, '--out',
    path.join(dir, `${project}.json`), '--denials', path.join(dir, 'denials.log'), ...more];
  const report = (project) => JSON.parse(fs.readFileSync(path.join(dir, `${project}.json`), 'utf8'));
  const pilot = (project, more) => spawnSync(process.execPath, args(project, more), { encoding: 'utf8', windowsHide: true });
  /** A stub that outlives its attempt, started by this process (its parent stays alive). */
  const linger = (exe, ...extra) => {
    const child = spawn(exe, ['sleep', '--ms', '120000', ...extra], { stdio: 'ignore', windowsHide: true, detached: true });
    started.push(child.pid);
    return child.pid;
  };
  /** The same through a parent that exits at once. */
  const orphaned = (exe, ...extra) => {
    const code = `const c = require('node:child_process').spawn(${JSON.stringify(exe)}, ${JSON.stringify(['sleep', '--ms', '120000', ...extra])}, `
      + '{ stdio: "ignore", detached: true, windowsHide: true }); process.stdout.write(String(c.pid)); c.unref();';
    const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', windowsHide: true });
    started.push(Number(r.stdout));
    return Number(r.stdout);
  };

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 's6-pilot-'));
    fs.writeFileSync(path.join(dir, 'denials.log'), '');
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GHORC_/i.test(k)));
    daemon = spawn(EXE, ['daemon', '--home', path.join(dir, 'home'), '--pipe', PIPE, '--slots', '4',
      '--min-free-memory-mib', '0'], { env, stdio: 'ignore', windowsHide: true });
    for (const end = Date.now() + 20_000; ; await sleep(100)) {
      try { await ask('hello', {}); return; } catch (e) { if (Date.now() > end) throw e; }
    }
  });

  after(async () => {
    for (const pid of started) try { process.kill(pid); } catch { /* already gone */ }
    // Ending the service closes the Job of every attempt.
    if (daemon && daemon.exitCode === null) {
      const gone = new Promise((r) => daemon.once('exit', r));
      daemon.kill();
      await gone;
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  });

  test('a clean run has no findings', async () => {
    await submit('clean', 'clean-1', 'T1', ['sleep', '--ms', '500']);
    await submit('clean', 'clean-2', 'T2', ['sleep', '--ms', '500']);
    await until('clean', 'clean-1', 'finished');
    await until('clean', 'clean-2', 'finished');
    const r = pilot('clean');
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    const out = report('clean');
    assert.deepStrictEqual([out.orphans, out.suspects, out.doubles], [[], [], []]);
    assert.strictEqual(out.checked_runs.length, 2);
    assert.strictEqual(out.hook_timeouts.count, 0);
  });

  test('two run ids of one task at once are caught', async () => {
    await submit('dup', 'dup-a', 'T7', ['sleep', '--ms', '1500']);
    await submit('dup', 'dup-b', 'T7', ['sleep', '--ms', '1500']);
    await until('dup', 'dup-a', 'finished');
    await until('dup', 'dup-b', 'finished');
    const r = pilot('dup');
    assert.strictEqual(r.status, 1, r.stdout + r.stderr);
    assert.deepStrictEqual(report('dup').doubles, [{ task: 'T7', run_ids: ['dup-a', 'dup-b'] }]);
  });

  test('watching: orphans with a live and a dead parent are caught, and an unsigned one indirectly', async () => {
    const vids = worktree('vids');
    const copy = path.join(vids, 'ghorc-stub.exe');
    fs.copyFileSync(STUB, copy);
    const stop = path.join(dir, 'stop');
    const watcher = spawn(process.execPath, args('orph', ['--watch', '--stop-file', stop, '--indirect-root', vids]),
      { stdio: 'ignore', windowsHide: true });
    const exit = new Promise((r) => watcher.once('exit', r));
    started.push(watcher.pid);
    await submit('orph', 'orph-1', 'T1', ['sleep', '--ms', '5000']);
    await until('orph', 'orph-1', 'running');
    const alive = linger(STUB, '--tag', 'orph-1');
    const dead = orphaned(STUB, '--tree', path.join(dir, 'wt-orph-1'));
    const unsigned = orphaned(copy);
    await until('orph', 'orph-1', 'finished');
    // The report appears by itself, before the watcher is told to stop.
    for (const end = Date.now() + 40_000; ; await sleep(200)) {
      if (fs.existsSync(path.join(dir, 'orph.json')) && report('orph').checked_runs.includes('orph-1')) break;
      assert.ok(Date.now() < end, 'no report');
    }
    fs.writeFileSync(stop, '');
    assert.strictEqual(await exit, 1);
    const found = Object.fromEntries(report('orph').orphans.map((o) => [o.pid, [o.match, o.parent_alive]]));
    assert.deepStrictEqual(found, { [alive]: ['run_id', true], [dead]: ['cwd', false], [unsigned]: ['indirect', false] });
  });

  test('the sign is in a descendant only when its parent passes it on', async () => {
    await submit('sign', 'sign-1', 'T1', ['tree', '--parent-ms', '8000', '--linger-ms', '8000', '--tag', 'sign-1']);
    const run = await until('sign', 'sign-1', 'running');
    let below = [];
    let list;
    for (const end = Date.now() + 6000; below.length < 3 && Date.now() < end;) {
      ({ list } = await processes());
      const ids = tree(list, run.pid);
      below = list.filter((p) => ids.has(p.pid));
    }
    const signed = below.filter((p) => p.cmd.includes('sign-1')).map((p) => p.pid);
    assert.ok(below.length >= 3, `tree of ${below.length}`);
    assert.deepStrictEqual(signed, [run.pid], 'the stub does not pass its arguments down');
    await until('sign', 'sign-1', 'finished');
  });

  test('a snapshot counts the running attempts; three make the criterion measured', async () => {
    for (const n of [1, 2, 3]) await submit('snap', `snap-${n}`, `T${n}`, ['sleep', '--ms', '30000']);
    for (const n of [1, 2, 3]) await until('snap', `snap-${n}`, 'running');
    for (const n of [1, 2, 3]) assert.strictEqual(pilot('snap', ['--snapshot', '--lead-sessions', '2']).status, 0, `${n}`);
    const out = report('snap');
    assert.strictEqual(out.snapshots.length, 3);
    assert.strictEqual(out.snapshots[0].conditions.running_attempts, 3);
    assert.strictEqual(out.snapshots[0].conditions.lead_sessions, 2);
    assert.strictEqual(out.processes_and_cpu, 'measured');
  });
});
