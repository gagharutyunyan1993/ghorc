'use strict';
// Bounded time of subagent confinement (finding 1 of the review of 0.12.0): the matching of a command is linear, and the hook
// refuses a call whose judging is not ready 3 s after the process started.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { runScript, isDeny, tmpProject, bareProject, sid, TEST_TMP, HOOK_BIN, binSeam } = require('./helpers.cjs');
// ghorc 2 (O2): a panic in a rule refuses every PreToolUse call of a project with a config, with the P0 text
const CANNOT = 'ghorc hook: cannot decide: internal error';
const confine = require('../scripts/lib/confine.cjs');
const config = require('../scripts/lib/config.cjs');
const { segments, variants, matches, BUILTIN_SUBAGENT_DENY } = require('../scripts/lib/cmd.cjs');

const rep = (t, n) => Array(n).fill(t).join(' ');
const reasonOf = (r) => JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason;

// check() for a subagent call in `project`: { reason, ms }
function timed(project, tool, toolInput) {
  const saved = { CLAUDE_PROJECT_DIR: process.env.CLAUDE_PROJECT_DIR, GHORC_TMP: process.env.GHORC_TMP };
  process.env.CLAUDE_PROJECT_DIR = project;
  process.env.GHORC_TMP = TEST_TMP;
  try {
    const input = { tool_name: tool, tool_input: toolInput, cwd: project, session_id: sid(), agent_id: 'agent-1' };
    const cfg = config.load(project);
    const roots = confine.rootsOf(input, cfg);
    const t0 = process.hrtime.bigint();
    const reason = confine.check(input, cfg, roots);
    return { reason, ms: Number(process.hrtime.bigint() - t0) / 1e6 };
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('confine time: the reviewer input (` -o` repeated) is decided in under 500 ms, in three forms', () => {
  const p = tmpProject({ isolation: { subagents: 'on' } });
  for (const n of [40, 60]) {
    const run = rep('-o', n);
    const forms = [
      ['Bash', `cat in.txt script ${run}`],
      ['PowerShell', `cat in.txt script ${run}`],
      ['Bash', `git commit -m "script ${run}"`],
      ['PowerShell', `git commit -m "script ${run}"`],
      ['Bash', `cat in.txt && script ${run} x`],
    ];
    for (const [tool, command] of forms) {
      const { reason, ms } = timed(p, tool, { command });
      assert.ok(ms < 500, `${tool} n=${n} took ${ms.toFixed(0)} ms: ${command.slice(0, 60)}`);
      assert.equal(typeof reason === 'string' || reason === null, true);
    }
  }
});

test('confine time: every wrapper head with a run of options, with and without a failing tail, stays linear', () => {
  const p = tmpProject({ isolation: { subagents: 'on' } });
  const heads = ['script', 'flock', 'timeout', 'chroot', 'node scripts/heavy-slot.cjs run', 'sudo', 'env', 'xargs', 'nice', 'herdr', 'hc', 'npm', 'bash -c'];
  const toks = ['-o', '-w', '-k', '-n', '-s', '--a', '-iu', '--label x', '-c'];
  let worst = 0;
  for (const head of heads) {
    for (const tok of toks) {
      for (const tail of ['', ' x', ' -c "q"']) {
        const command = `cat in.txt ${head} ${rep(tok, 60)}${tail}`;
        const t0 = process.hrtime.bigint();
        for (const s of segments(command)) variants(s);
        matches(command, BUILTIN_SUBAGENT_DENY);
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        worst = Math.max(worst, ms);
        assert.ok(ms < 500, `${head} ${tok}${tail}: ${ms.toFixed(0)} ms`);
      }
    }
  }
  assert.ok(worst < 500);
  // the same through check(), with a few longer runs
  for (const n of [200, 1000]) {
    for (const head of ['script', 'flock', 'timeout', 'chroot']) {
      const { ms } = timed(p, 'Bash', { command: `cat in.txt ${head} ${rep('-o', n)} x` });
      assert.ok(ms < 500, `${head} n=${n}: ${ms.toFixed(0)} ms`);
    }
  }
});

test('confine time: a path of dots and blanks and a long digit run do not blow up (winSegment, FD_REDIRECT)', () => {
  const p = tmpProject({ isolation: { subagents: 'on' } });
  const t0 = process.hrtime.bigint();
  timed(p, 'Read', { file_path: `${p}${require('node:path').sep}${'. '.repeat(20000)}x` });
  timed(p, 'Bash', { command: `cat ${'1'.repeat(50000)}x` });
  assert.ok(Number(process.hrtime.bigint() - t0) / 1e6 < 1500);
});

test('confine time: the hook refuses a call that is not judged in time (watchdog), with the text of the session kind', { skip: binSeam() }, () => {
  const p = tmpProject({ isolation: { subagents: 'on' } });
  const call = (extraEnv = {}, extra = {}) => {
    const t0 = Date.now();
    const r = runScript(
      'context-guard.cjs',
      { hook_event_name: 'PreToolUse', session_id: sid(), agent_id: 'agent-1', ...(HOOK_BIN ? { tool_name: 'Read', tool_input: { file_path: path.join(p, 'a.txt') } } : { tool_name: 'Bash', tool_input: { command: 'git status' } }), cwd: p, ...extra }, // shell commands: H3 phase 2
      { env: { CLAUDE_PROJECT_DIR: p, GHORC_PROFILE: '', GHORC_OUTBOX: '', ...extraEnv } },
    );
    return { r, ms: Date.now() - t0 };
  };
  const fast = call();
  assert.equal(fast.r.out.trim(), '', fast.r.out); // without the seam the call is judged and allowed
  const slow = call({ GHORC_TEST_CONFINE_DELAY_MS: '20000' });
  assert.ok(isDeny(slow.r), slow.r.out + slow.r.err);
  assert.equal(reasonOf(slow.r), 'isolation.subagents: the command could not be judged in time, so it is refused; write it shorter and simpler.');
  assert.ok(slow.ms < 4000, `the deny took ${slow.ms} ms`);
  // a profiled worker session: the prefix of the profile
  const w = call({ GHORC_TEST_CONFINE_DELAY_MS: '20000', GHORC_ROLE: HOOK_BIN ? '' : 'worker', GHORC_PROFILE: '1' }, { agent_id: undefined, agent_type: undefined });
  assert.ok(isDeny(w.r), w.r.out + w.r.err);
  assert.equal(reasonOf(w.r), 'worker profile: the command could not be judged in time, so it is refused; write it shorter and simpler.');
  assert.ok(w.ms < 4000, `the deny took ${w.ms} ms`);
});

test('confine time: a call that is not confined never waits: no key, no record, no worker', () => {
  const bare = bareProject();
  const t0 = Date.now();
  const r = runScript(
    'context-guard.cjs',
    { hook_event_name: 'PreToolUse', session_id: sid(), agent_id: 'agent-1', tool_name: 'Bash', tool_input: { command: 'curl x' }, cwd: bare },
    { env: { CLAUDE_PROJECT_DIR: bare, GHORC_TEST_CONFINE_DELAY_MS: '20000' } },
  );
  assert.equal(r.out.trim(), '');
  assert.ok(Date.now() - t0 < 3000, 'the slow judge was not started for a call that is not confined');
  // the lead's own call is not judged at all
  const q = tmpProject({ isolation: { subagents: 'on' } });
  const r2 = runScript(
    'context-guard.cjs',
    { hook_event_name: 'PreToolUse', session_id: sid(), tool_name: 'Bash', tool_input: { command: 'curl x' }, cwd: q },
    { env: { CLAUDE_PROJECT_DIR: q, GHORC_TEST_CONFINE_DELAY_MS: '20000' } },
  );
  assert.equal(r2.out.trim(), '');
});

// b7 step 2: a hook that cannot load or run must not leave a profiled worker without its second layer
const BROKEN = /^worker profile: the ghorc hook could not run \((.*)\), so the call is refused; repair the plugin installation\.$/;
const WORKER_ENV = { GHORC_ROLE: 'worker', GHORC_PROFILE: '1', GHORC_OUTBOX: '' };

test('hook failure: a guard that throws refuses the call of a profiled worker, and only of a profiled worker', { skip: binSeam() }, () => {
  const p = tmpProject({});
  const payload = (event, extra = {}) => ({ hook_event_name: event, session_id: sid(), tool_name: 'Read', tool_input: { file_path: `${p}/a.txt` }, cwd: p, ...extra });
  const env = (extra = {}) => ({ CLAUDE_PROJECT_DIR: p, ...extra });
  // profiled worker environment, seam on: a deny with the text
  const w = runScript('context-guard.cjs', payload('PreToolUse'), { env: env({ ...WORKER_ENV, GHORC_TEST_GUARD_THROW: '1' }) });
  assert.ok(isDeny(w), w.out + w.err);
  assert.equal(reasonOf(w), HOOK_BIN ? CANNOT : 'worker profile: the ghorc hook could not run (GHORC_TEST_GUARD_THROW is set), so the call is refused; repair the plugin installation.');
  assert.equal(w.code, 0);
  // the same for a subagent call inside a profiled worker session
  const s = runScript('context-guard.cjs', payload('PreToolUse', { agent_id: 'a1' }), { env: env({ ...WORKER_ENV, GHORC_TEST_GUARD_THROW: '1' }) });
  if (HOOK_BIN) assert.equal(reasonOf(s), CANNOT);
  else assert.match(reasonOf(s), BROKEN);
  // an event other than PreToolUse has no decision to refuse
  const stop = runScript('context-guard.cjs', payload('Stop'), { env: env({ ...WORKER_ENV, GHORC_TEST_GUARD_THROW: '1' }) });
  assert.equal(stop.out.trim(), '');
  assert.equal(stop.code, 0);
  // without the seam the same call is judged as before (a Read inside the project is allowed)
  const ok = runScript('context-guard.cjs', payload('PreToolUse'), { env: env(WORKER_ENV) });
  assert.equal(ok.out.trim(), '', ok.out + ok.err);
  // any other session: the throw stays a silent exit 0, as today
  for (const e of [{}, { GHORC_ROLE: 'worker' }, { GHORC_PROFILE: '1' }, { GHORC_ROLE: 'lead', GHORC_PROFILE: '1' }]) {
    const r = runScript('context-guard.cjs', payload('PreToolUse'), { env: env({ GHORC_PROFILE: '', ...e, GHORC_TEST_GUARD_THROW: '1' }) });
    if (HOOK_BIN) assert.equal(reasonOf(r), CANNOT, JSON.stringify(e)); // O2: every session
    else assert.equal(r.out.trim(), '', JSON.stringify(e) + r.out);
    assert.equal(r.code, 0);
  }
});

// b8 L-2: the fail-closed block reads the role like the rest of ghorc (trimmed, lower case) and GHORC_PROFILE trimmed.
test('hook failure: a profiled worker whose role is written Worker, " worker " or WORKER is refused like worker (L-2)', { skip: binSeam() }, () => {
  const p = tmpProject({});
  const payload = { hook_event_name: 'PreToolUse', session_id: sid(), tool_name: 'Read', tool_input: { file_path: `${p}/a.txt` }, cwd: p };
  for (const role of ['Worker', ' worker ', 'WORKER', 'worker	']) {
    for (const profile of ['1', ' 1 ']) {
      const r = runScript('context-guard.cjs', payload, { env: { CLAUDE_PROJECT_DIR: p, GHORC_ROLE: role, GHORC_PROFILE: profile, GHORC_OUTBOX: '', GHORC_TEST_GUARD_THROW: '1' } });
      if (HOOK_BIN) assert.equal(reasonOf(r), CANNOT, JSON.stringify([role, profile]));
      else assert.match(reasonOf(r), BROKEN, JSON.stringify([role, profile]) + r.out + r.err);
    }
  }
  // not a worker, or not profiled: the throw stays a silent exit 0
  for (const e of [{ GHORC_ROLE: 'workers', GHORC_PROFILE: '1' }, { GHORC_ROLE: 'Worker', GHORC_PROFILE: '' }, { GHORC_ROLE: 'Worker', GHORC_PROFILE: '2' }]) {
    const r = runScript('context-guard.cjs', payload, { env: { CLAUDE_PROJECT_DIR: p, GHORC_OUTBOX: '', ...e, GHORC_TEST_GUARD_THROW: '1' } });
    if (HOOK_BIN) assert.equal(reasonOf(r), CANNOT, JSON.stringify(e)); // O16: the spelling of the role plays no part, O2: every session
    else assert.equal(r.out.trim(), '', JSON.stringify(e) + r.out);
  }
});

test('hook failure: a lib file that does not load refuses a profiled worker (message cut at 120 characters), and exits 0 silently elsewhere', { skip: binSeam() }, () => {
  const p = tmpProject({});
  if (HOOK_BIN) {
    // ghorc 2 (O2): one binary, no lib to fail loading; a panic stands in for it and refuses any session, Stop stays empty
    const call = (event, env) => runScript('context-guard.cjs', { hook_event_name: event, session_id: sid(), tool_name: 'Read', tool_input: { file_path: `${p}/a.txt` }, cwd: p }, { env: { CLAUDE_PROJECT_DIR: p, GHORC_TEST_GUARD_THROW: '1', ...env } });
    for (const env of [WORKER_ENV, {}]) {
      const r = call('PreToolUse', env);
      assert.equal(r.code, 0);
      assert.equal(reasonOf(r), CANNOT);
    }
    const stop = call('Stop', WORKER_ENV);
    assert.equal(stop.code, 0);
    assert.equal(stop.out.trim(), '');
    return;
  }
  const copy = path.join(TEST_TMP, `hook-copy-${process.pid}-${Date.now()}`);
  fs.cpSync(path.join(__dirname, '..', 'scripts'), copy, { recursive: true });
  fs.writeFileSync(path.join(copy, 'lib', 'hook-io.cjs'), `throw new Error('boom ' + 'x'.repeat(300));\n`);
  const call = (env) =>
    spawnSync(process.execPath, [path.join(copy, 'context-guard.cjs')], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: sid(), tool_name: 'Read', tool_input: { file_path: `${p}/a.txt` }, cwd: p }),
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_PROJECT_DIR: p, GHORC_TMP: TEST_TMP, GHORC_ROLE: '', GHORC_PROFILE: '', ...env },
    });
  const w = call(WORKER_ENV);
  assert.equal(w.status, 0, w.stderr);
  const reason = JSON.parse(w.stdout).hookSpecificOutput.permissionDecisionReason;
  const m = BROKEN.exec(reason);
  assert.ok(m, reason);
  assert.equal(m[1].length, 120);
  assert.ok(m[1].startsWith('boom xxxx'), m[1]);
  // a lead or roleless session: nothing printed on stdout (the process dies on the load error, as before this round)
  assert.equal(call({}).stdout.trim(), '');
  // a stop event: no decision to refuse
  const stop = spawnSync(process.execPath, [path.join(copy, 'context-guard.cjs')], {
    input: JSON.stringify({ hook_event_name: 'Stop', session_id: sid(), cwd: p }),
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_PROJECT_DIR: p, GHORC_TMP: TEST_TMP, ...WORKER_ENV },
  });
  assert.equal(stop.status, 0);
  assert.equal(stop.stdout.trim(), '');
});

test('confine time: an internal error of the judge in the worker still fails closed with the T-B8 text', { skip: binSeam() }, () => {
  const p = tmpProject({ isolation: { subagents: 'on' } });
  const r = runScript(
    'context-guard.cjs',
    { hook_event_name: 'PreToolUse', session_id: sid(), agent_id: 'agent-1', tool_name: 'Read', tool_input: { file_path: `${p}/a.txt` }, cwd: p },
    { env: { CLAUDE_PROJECT_DIR: p, GHORC_CONFINE_TEST_THROW: '1' } },
  );
  assert.ok(isDeny(r), r.out + r.err);
  assert.match(reasonOf(r), /^isolation\.subagents: the confinement check failed \(GHORC_CONFINE_TEST_THROW is set\)/);
});
