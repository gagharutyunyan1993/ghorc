'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { runScript, isDeny, tmpProject, bareProject, sid } = require('./helpers.cjs');

const bash = (cwd, command, tool = 'Bash') => ({ hook_event_name: 'PreToolUse', session_id: sid(), cwd, tool_name: tool, tool_input: { command } });
const mcp = (cwd, tool_name) => ({ hook_event_name: 'PreToolUse', session_id: sid(), cwd, tool_name, tool_input: { project_id: '1', pipeline_id: 2 } });
const ON = { ciRetry: { enabled: true } };
// Every run of the guard gets a stand-in ghorc: a dummy program file (Windows: in a stand-in Program Files, with a second
// one first on PATH that must never run; elsewhere first on PATH), the calls answered by tests/fakes.
const envName = (name) => Object.keys(process.env).find((k) => k.toUpperCase() === name.toUpperCase()) || name;
const WIN = process.platform === 'win32';
const PROGRAM = WIN ? 'ghorc.exe' : 'ghorc';
const programIn = (dir) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, PROGRAM), '', { mode: 0o755 });
  return dir;
};
const INSTALL = bareProject();
const BIN = programIn(path.join(INSTALL, WIN ? 'ghorc' : 'bin')); // the program the guard must run
const ON_PATH = WIN ? programIn(path.join(bareProject(), 'bin')) : BIN;
const NO_PROGRAMS = bareProject();
const PRELOAD = path.join(__dirname, 'fakes', 'ghorc-preload.cjs').split(path.sep).join('/');
// Windows rebuilds ProgramFiles of a 64-bit child from ProgramW6432, so both are set
const programFiles = (dir) => ({ [envName('ProgramFiles')]: dir, [envName('ProgramW6432')]: dir });
const gateEnv = () => ({
  NODE_OPTIONS: `--require "${PRELOAD}"`,
  [envName('PATH')]: `${ON_PATH}${path.delimiter}${process.env[envName('PATH')]}`,
  ...programFiles(INSTALL),
});
const guard = (input, env) => runScript('ci-retry-guard.cjs', input, { env: { CLAUDE_PROJECT_DIR: input.cwd, ...gateEnv(), ...(env || {}) } });
const reason = (r) => JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason;
const ledgerOf = (cwd) => path.join(cwd, '.claude', 'ghorc-out', 'ci-retry-ledger.jsonl');
const reasonOf = (cwd) => path.join(cwd, '.claude', 'ghorc-out', 'ci-retry-reason.md');
const lines = (cwd) => {
  try {
    return fs.readFileSync(ledgerOf(cwd), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};
const writeLedger = (cwd, hoursAgo) => {
  fs.mkdirSync(path.dirname(ledgerOf(cwd)), { recursive: true });
  fs.writeFileSync(ledgerOf(cwd), hoursAgo.map((h) => JSON.stringify({ ts: new Date(Date.now() - h * 3600000).toISOString(), command: 'glab ci retry 1', session: 'x' })).join('\n') + '\n');
};
const writeReason = (cwd, minutesAgo = 0) => {
  fs.mkdirSync(path.dirname(reasonOf(cwd)), { recursive: true });
  fs.writeFileSync(reasonOf(cwd), 'what failed: e2e job\nsignature: ETIMEDOUT\nwhy retry: runner network\n');
  if (minutesAgo) {
    const t = new Date(Date.now() - minutesAgo * 60000);
    fs.utimesSync(reasonOf(cwd), t, t);
  }
};

test('silent without .claude/ghorc.json and off by default; nothing is written', () => {
  for (const cwd of [bareProject(), tmpProject()]) {
    for (let i = 0; i < 4; i++) {
      const r = guard(bash(cwd, 'glab ci retry 123'));
      assert.equal(r.code, 0);
      assert.equal(r.out, '');
    }
    assert.equal(fs.existsSync(ledgerOf(cwd)), false);
  }
  const d = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'lib', 'defaults.json'), 'utf8')).ciRetry;
  assert.deepEqual(d, { enabled: false, freeRetries: 1, hardCap: 3, windowHours: 24, infraMax: 6 });
});

test('the free restart is allowed and recorded; the next one is denied without a reason file', () => {
  const cwd = tmpProject(ON);
  const first = guard(bash(cwd, 'glab ci retry 123'));
  assert.equal(isDeny(first), false);
  const l = lines(cwd);
  assert.equal(l.length, 1);
  assert.equal(l[0].command, 'glab ci retry 123');
  assert.ok(l[0].ts && l[0].session);
  const second = guard(bash(cwd, 'gh run rerun 77', 'PowerShell'));
  assert.equal(isDeny(second), true);
  assert.match(reason(second), /ci-retry-reason\.md/);
  assert.match(reason(second), /error signature/);
  assert.equal(lines(cwd).length, 1);
});

test('a fresh reason file allows the next restart once; a stale or reused one does not', () => {
  const cwd = tmpProject(ON);
  writeLedger(cwd, [1]);
  writeReason(cwd, 45); // older than 30 minutes
  assert.equal(isDeny(guard(bash(cwd, 'glab ci retry 5'))), true);
  writeReason(cwd);
  assert.equal(isDeny(guard(bash(cwd, 'glab ci retry 5'))), false);
  assert.equal(lines(cwd).length, 2);
  assert.equal(lines(cwd)[1].reason, true);
  // the same file again: it was written before the last restart
  assert.equal(isDeny(guard(bash(cwd, 'glab ci retry 5'))), true);
});

test('the hard cap denies even with a fresh reason file', () => {
  const cwd = tmpProject(ON);
  writeLedger(cwd, [3, 2, 1]);
  writeReason(cwd);
  const r = guard(bash(cwd, 'gh workflow run ci.yml'));
  assert.equal(isDeny(r), true);
  assert.match(reason(r), /hard cap/);
  assert.match(reason(r), /owner/);
  assert.equal(lines(cwd).length, 3);
});

test('ledger lines outside the window do not count', () => {
  const cwd = tmpProject(ON);
  writeLedger(cwd, [30, 26, 25]);
  assert.equal(isDeny(guard(bash(cwd, 'glab ci retry 9'))), false);
  const short = tmpProject({ ciRetry: { enabled: true, windowHours: 2 } });
  writeLedger(short, [5, 4, 3]);
  assert.equal(isDeny(guard(bash(short, 'glab pipeline retry 9'))), false);
  writeLedger(short, [1.5, 1]);
  assert.equal(isDeny(guard(bash(short, 'glab pipeline retry 9'))), true);
});

test('freeRetries and hardCap come from the config', () => {
  const cwd = tmpProject({ ciRetry: { enabled: true, freeRetries: 2, hardCap: 2 } });
  assert.equal(isDeny(guard(bash(cwd, 'glab ci retry 1'))), false);
  assert.equal(isDeny(guard(bash(cwd, 'glab ci retry 1'))), false);
  writeReason(cwd);
  assert.match(reason(guard(bash(cwd, 'glab ci retry 1'))), /hard cap/);
});

test('MCP retry tools count; other MCP tools and other commands pass untouched', () => {
  const cwd = tmpProject(ON);
  assert.equal(isDeny(guard(mcp(cwd, 'mcp__gitlab__retry_pipeline'))), false);
  assert.equal(lines(cwd)[0].command, 'mcp__gitlab__retry_pipeline');
  assert.equal(isDeny(guard(mcp(cwd, 'mcp__gitlab__play_job'))), true);
  assert.equal(guard(mcp(cwd, 'mcp__gitlab__get_pipeline')).out, '');
  for (const c of ['glab ci view', 'glab ci status', 'gh run list', 'gh run view 5', 'glab ci retry --help', 'gh workflow run -h', 'echo glab ci retry', 'gh api repos/o/r/actions/runs/3', 'glab api projects/1/pipelines/2/jobs']) {
    assert.equal(guard(bash(cwd, c)).out, '', c);
  }
  assert.equal(lines(cwd).length, 1);
});

test('restart forms: glab with options and aliases, gh rerun, inside a chain', () => {
  const cwd = tmpProject({ ciRetry: { enabled: true, freeRetries: 0 } });
  for (const c of ['glab ci retry 1', 'glab -R grp/proj ci run', 'glab pipe retry 2', 'glab ci trigger 3', 'gh run rerun 4 --failed', 'gh workflow run ci.yml', 'cd app && glab ci retry 1', 'glab.exe ci retry 1', 'glab api -X POST projects/1/pipelines/2/retry', 'gh api -X POST repos/o/r/actions/runs/3/rerun-failed-jobs']) {
    assert.equal(isDeny(guard(bash(cwd, c))), true, c);
  }
  assert.equal(isDeny(guard(bash(cwd, 'gh run rerun 4', 'PowerShell'))), true);
});

test('the ledger lives in the project root and the deny goes to the denial log; garbage does not crash', () => {
  const cwd = tmpProject(ON);
  const sub = path.join(cwd, 'pkg');
  fs.mkdirSync(sub);
  assert.equal(isDeny(guard({ ...bash(sub, 'glab ci retry 1'), cwd: sub }, { CLAUDE_PROJECT_DIR: cwd })), false);
  assert.equal(lines(cwd).length, 1);
  const bad = tmpProject(ON);
  fs.mkdirSync(path.dirname(ledgerOf(bad)), { recursive: true });
  fs.writeFileSync(ledgerOf(bad), 'not json\n{"ts":"garbage"}\n');
  assert.equal(isDeny(guard(bash(bad, 'glab ci retry 1'))), false);
  assert.equal(runScript('ci-retry-guard.cjs', '###').code, 0);
});

test('hooks.json registers ci-retry-guard on Bash|PowerShell and the MCP retry matcher; --help prints', () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'hooks', 'hooks.json'), 'utf8')).hooks;
  const pre = hooks.PreToolUse.filter((g) => g.hooks.some((h) => h.command.includes('ci-retry-guard.cjs')));
  assert.equal(pre.length, 2);
  const matchers = pre.map((g) => g.matcher);
  assert.ok(matchers.includes('Bash|PowerShell'));
  const m = matchers.find((x) => x !== 'Bash|PowerShell');
  for (const name of ['mcp__gitlab__retry_pipeline', 'mcp__gitlab__retry_job', 'mcp__gitlab__play_job', 'mcp__gitlab__play_pipeline_job', 'mcp__gitlab__play_pipeline_jobs', 'mcp__github__rerun_workflow_run', 'mcp__gitlab__trigger_pipeline', 'mcp__gitlab__create_pipeline', 'mcp__gitlab__play_pipeline_schedule']) {
    assert.ok(new RegExp(m).test(name), name);
  }
  for (const name of ['mcp__gitlab__create_pipeline_schedule', 'mcp__gitlab__create_pipeline_trigger', 'mcp__gitlab__create_pipeline_schedule_variable', 'mcp__gitlab__list_pipeline_triggers', 'mcp__gitlab__get_pipeline']) {
    assert.equal(new RegExp(m).test(name), false, name);
  }
  // above the 8 s of `gate take`: a hook killed by its timeout would let the restart through
  for (const g of pre) assert.equal(g.hooks[0].timeout, 20);
  const r = runScript('ci-retry-guard.cjs', '', { args: ['--help'] });
  assert.equal(r.code, 0);
  assert.match(r.out, /ci-retry-guard\.cjs: PreToolUse/);
});

test('validator: ciRetry ranges and git.protectedBranches', () => {
  const validate = require('../scripts/lib/validate.cjs');
  assert.deepEqual(validate.check(tmpProject({ ciRetry: { enabled: true, freeRetries: 0, hardCap: 5, windowHours: 1.5 }, git: { guard: true, protectedBranches: ['develop'] } })).problems, []);
  const bad = validate.check(tmpProject({ ciRetry: { freeRetries: 4, hardCap: 2, windowHours: 0 }, git: { protectedBranches: [''] } })).fatal.join('\n');
  assert.match(bad, /ciRetry\.freeRetries \(4\) must not exceed ciRetry\.hardCap \(2\)/);
  assert.match(bad, /ciRetry\.windowHours/);
  assert.match(bad, /git\.protectedBranches\[0\]/);
  assert.match(validate.check(tmpProject({ git: { guard: 'yes' } })).fatal.join('\n'), /git\.guard: expected boolean/);
});

test('help only right after the verb: a --help further on is a value or a file name and does not skip the count', () => {
  const cwd = tmpProject(ON);
  assert.ok(!isDeny(guard(bash(cwd, 'glab ci retry --help'))));
  assert.ok(!isDeny(guard(bash(cwd, 'gh run rerun -h'))));
  const first = guard(bash(cwd, 'glab ci retry 123 > --help'));
  assert.ok(!isDeny(first), 'the free retry is used and recorded');
  assert.ok(isDeny(guard(bash(cwd, 'gh run rerun 77 --job --help'))), 'the second restart is counted, --help is the --job value');
});

// Writes the reason file with infra lines, restarts, and tells whether the call passed; the file is rewritten each time.
const restart = (cwd, input, ...notes) => {
  fs.mkdirSync(path.dirname(reasonOf(cwd)), { recursive: true });
  fs.writeFileSync(reasonOf(cwd), notes.join('\n') + '\n');
  return !isDeny(guard(input));
};
const counted = (cwd) => lines(cwd).filter((l) => l.infra !== true).length;
const infra = (cwd) => lines(cwd).filter((l) => l.infra === true);
const note = (id, kind = 'job', signature = 'runner_system_failure') => `infra: ${signature} ${kind} ${id}`;
const tool = (cwd, tool_name, tool_input) => ({ hook_event_name: 'PreToolUse', session_id: sid(), cwd, tool_name, tool_input });

test('19:25: three jobs of a broken runner, each restarted once with an infra note, are not counted even at the cap', () => {
  const cwd = tmpProject(ON);
  writeLedger(cwd, [3, 2, 1]);
  for (const id of [11, 12, 13]) assert.equal(restart(cwd, bash(cwd, `glab ci retry ${id}`), note(id)), true, String(id));
  assert.equal(counted(cwd), 3);
  assert.deepEqual(infra(cwd).map((l) => [l.id, l.signature, l.target, l.kind]), [11, 12, 13].map((id) => [String(id), 'runner_system_failure', 'job', 'infra']));
  const r = guard(bash(cwd, 'glab ci retry 14'));
  assert.match(reason(r), /hard cap/);
  assert.match(reason(r), /infra: <signature> job <id>/);
  assert.match(reason(r), /written after the last counted restart/);
  assert.match(reason(r), /each id once, at most 6 per window/);
});

test('the same job a second time, a script_failure note and a note naming another id are counted as before', () => {
  const cwd = tmpProject(ON);
  writeLedger(cwd, [3, 2, 1]);
  assert.equal(restart(cwd, bash(cwd, 'glab ci retry 21'), note(21)), true);
  assert.equal(restart(cwd, bash(cwd, 'glab ci retry 21'), note(21)), false);
  assert.equal(restart(cwd, bash(cwd, 'glab ci retry 22'), note(22, 'job', 'script_failure')), false);
  assert.equal(restart(cwd, bash(cwd, 'glab ci retry 23'), note(24)), false);
  assert.equal(restart(cwd, bash(cwd, 'glab ci retry 23'), note(23, 'pipeline')), false);
  assert.equal(restart(cwd, bash(cwd, 'glab ci retry 23'), note(23, 'job', 'it is flaky')), false);
  assert.equal(lines(cwd).length, 4);
});

test('the 7th infra restart is counted; infraMax lowers the limit and cannot raise it', () => {
  const cwd = tmpProject(ON);
  for (let id = 1; id <= 6; id++) assert.equal(restart(cwd, bash(cwd, `glab ci retry ${id}`), note(id)), true);
  assert.equal(counted(cwd), 0);
  assert.equal(restart(cwd, bash(cwd, 'glab ci retry 7'), note(7)), true); // the free restart
  assert.equal(counted(cwd), 1);
  assert.equal(infra(cwd).length, 6);
  const low = tmpProject({ ciRetry: { enabled: true, infraMax: 1 } });
  assert.equal(restart(low, bash(low, 'glab ci retry 1'), note(1)), true);
  assert.equal(restart(low, bash(low, 'glab ci retry 2'), note(2)), true);
  assert.equal(counted(low), 1);
  const { limits } = require('../scripts/ci-retry-guard.cjs');
  assert.equal(limits({ ciRetry: { infraMax: 50 } }).infraMax, 6);
  assert.equal(limits({ ciRetry: { infraMax: 0 } }).infraMax, 0);
  const validate = require('../scripts/lib/validate.cjs');
  assert.match(validate.check(tmpProject({ ciRetry: { infraMax: 7 } })).fatal.join('\n'), /ciRetry\.infraMax/);
});

test('the infra exemption works in every guards.ciRetry.mode, and the hard cap stays hard in every mode', () => {
  for (const mode of ['enforce', 'observe', 'off']) {
    const cwd = tmpProject({ ...ON, guards: { ciRetry: { mode } } });
    writeLedger(cwd, [3, 2, 1]);
    assert.equal(restart(cwd, bash(cwd, 'glab ci retry 11'), note(11)), true, mode);
    assert.deepEqual(infra(cwd).map((l) => l.id), ['11'], mode);
    assert.equal(counted(cwd), 3, mode);
    const over = bash(cwd, 'glab ci retry 12'); // one session, no note for this id
    for (let i = 1; i <= 4; i++) {
      const r = guard(over);
      assert.ok(isDeny(r), `${mode}, try ${i}`);
      assert.match(reason(r), /hard cap/);
    }
    assert.equal(lines(cwd).length, 4, mode);
  }
});

test('a stale or already used note does not make a restart uncounted', () => {
  const cwd = tmpProject(ON);
  writeLedger(cwd, [3, 2, 1]);
  fs.writeFileSync(reasonOf(cwd), `${note(1)}\n${note(2)}\n`);
  const old = new Date(Date.now() - 45 * 60000);
  fs.utimesSync(reasonOf(cwd), old, old);
  assert.equal(isDeny(guard(bash(cwd, 'glab ci retry 1'))), true);
  fs.utimesSync(reasonOf(cwd), new Date(), new Date());
  assert.equal(isDeny(guard(bash(cwd, 'glab ci retry 1'))), false);
  writeLedger(cwd, [3, 2, 0]);
  const before = new Date(Date.now() - 60000);
  fs.utimesSync(reasonOf(cwd), before, before);
  assert.equal(isDeny(guard(bash(cwd, 'glab ci retry 2'))), true, 'written before the last counted restart');
});

test('one note with three infra lines covers three restarts at the cap, each id once', () => {
  const cwd = tmpProject(ON);
  writeLedger(cwd, [3, 2, 1]);
  fs.writeFileSync(reasonOf(cwd), [11, 12, 13].map((id) => note(id)).join('\n') + '\n');
  for (const id of [11, 12, 13]) assert.equal(isDeny(guard(bash(cwd, `glab ci retry ${id}`))), false, String(id));
  assert.equal(isDeny(guard(bash(cwd, 'glab ci retry 14'))), true, 'not in the note');
  assert.equal(isDeny(guard(bash(cwd, 'glab ci retry 11'))), true, 'already exempted');
  assert.equal(infra(cwd).length, 3);
  assert.equal(counted(cwd), 3);
  const free = tmpProject(ON);
  assert.equal(restart(free, bash(free, 'glab ci retry 11'), note(11)), true);
  assert.equal(isDeny(guard(bash(free, 'glab ci retry 11'))), false, 'the free restart');
  assert.equal(infra(free).length, 1);
  assert.equal(counted(free), 1);
});

test('pipeline retry by API, gh rerun and MCP tools take the id they restart', () => {
  const cwd = tmpProject(ON);
  writeLedger(cwd, [3, 2, 1]);
  const log = 'infra: "ERROR: Cannot connect to the Docker daemon at npipe" pipeline 31';
  assert.equal(restart(cwd, bash(cwd, 'glab api -X POST projects/1/pipelines/31/retry'), log), true);
  assert.equal(restart(cwd, bash(cwd, 'glab api -X POST projects/1/pipelines/31/retry'), log), false);
  assert.equal(restart(cwd, bash(cwd, 'gh run rerun 32 --failed', 'PowerShell'), note(32, 'pipeline')), true);
  assert.equal(restart(cwd, tool(cwd, 'mcp__gitlab__retry_pipeline_job', { project_id: '1', job_id: '33' }), note(33)), true);
  assert.equal(restart(cwd, tool(cwd, 'mcp__gitlab__retry_pipeline', { project_id: '1', pipeline_id: 34 }), note(34, 'pipeline', 'failed to remove x: Invalid argument')), true);
  assert.equal(restart(cwd, tool(cwd, 'mcp__gitlab__retry_pipeline', { project_id: '1', pipeline_id: 35, job_id: 36 }), note(36)), false);
  assert.equal(counted(cwd), 3);
  assert.equal(infra(cwd).length, 4);
});

test('infraTarget: one restart alone has an id; chains, loops and unknown forms have none', () => {
  const { infraTarget } = require('../scripts/ci-retry-guard.cjs');
  const of = (command) => infraTarget({ tool_name: 'Bash', tool_input: { command } });
  const job = { target: 'job', id: '5' };
  for (const c of ['glab ci retry 5', 'glab -R grp/proj ci retry 5', 'glab.exe pipeline retry 5 --repo=g/p', 'cd app && glab ci retry 5 2>&1 | tail -n 5', 'glab api --method POST "projects/g%2Fp/jobs/5/play"', 'gh run rerun --job 5']) {
    assert.deepEqual(of(c), job, c);
  }
  for (const c of ['glab ci retry 5 && glab ci retry 6', 'glab ci retry 5; glab ci retry 5', 'glab ci retry 5\nglab ci retry 6', 'for i in 1 2; do glab ci retry 5; done', 'glab ci retry $(cat id)', 'glab ci retry build', 'glab ci retry', 'glab ci retry 5 6', 'glab ci run', 'glab ci trigger 5', 'gh workflow run 5', 'bash -c "glab ci retry 5"']) {
    assert.equal(of(c), null, c);
  }
});

// The owner gate at the hard cap: a capped project whose stand-in ghorc logs what it receives.
const gateLog = (cwd) => path.join(cwd, 'gate.log');
const gateCalls = (cwd) => (fs.existsSync(gateLog(cwd)) ? fs.readFileSync(gateLog(cwd), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const argvs = (cwd) => gateCalls(cwd).filter((c) => c.argv).map((c) => c.argv);
const capped = (config = ON, dir = tmpProject(config)) => {
  writeLedger(dir, [3, 2, 1]);
  return dir;
};
const gated = (cwd, command, answer, { tool: name = 'Bash', env } = {}) =>
  guard(bash(cwd, command, name), { GHORC_FAKE_GATE: answer, GHORC_FAKE_GATE_LOG: gateLog(cwd), ...(env || {}) });
const takeArgs = (project, subject) => ['gate', 'take', '--project', project, '--gate', 'ci-retry', '--subject', subject];
const BUTTON = '\u00ab\u0420\u0430\u0437\u0440\u0435\u0448\u0438\u0442\u044c \u043e\u0434\u0438\u043d \u0440\u0430\u0437\u00bb';

test('gate: exit 1 denies and prints the ask command with the subject of the take, and the line of the take', () => {
  const cwd = capped();
  const r = gated(cwd, 'glab ci retry 5', 'no');
  assert.ok(isDeny(r));
  const text = reason(r);
  assert.ok(text.includes(`ghorc gate ask --project ${path.basename(cwd)} --gate ci-retry --subject 'job 5' --reason "<what failed, error signature>"`), text);
  assert.ok(text.includes(BUTTON), text);
  for (const part of [/hard cap/, /one restart, 30 minutes/, /you cannot grant it yourself/, /Not allowed now: no: no ask and no grant/]) assert.match(text, part);
  assert.doesNotMatch(text, /could not answer/);
  assert.deepEqual(argvs(cwd), [takeArgs(path.basename(cwd), 'job 5')]);
  assert.equal(lines(cwd).length, 3);
});

test('gate: exit 0 allows exactly one restart, recorded with the gate; the next one calls take again and is denied', () => {
  const cwd = capped();
  assert.equal(isDeny(gated(cwd, 'glab ci retry 5', 'once')), false);
  assert.equal(lines(cwd).length, 4);
  assert.deepEqual([lines(cwd)[3].gate, lines(cwd)[3].subject, lines(cwd)[3].infra], ['ci-retry', 'job 5', undefined]);
  assert.ok(isDeny(gated(cwd, 'glab ci retry 5', 'once')));
  assert.equal(argvs(cwd).length, 2);
  assert.equal(lines(cwd).length, 4);
});

test('gate: no ghorc.json key, mode, repeat or ask alone passes the cap; exit 1 and 2, a hang and no program deny', () => {
  const tricks = [
    { ciRetry: { enabled: true, gate: false, gateProgram: process.execPath, ghorc: process.execPath, ownerAllow: true } },
    { ...ON, guards: { ciRetry: { mode: 'off' } } },
    { ...ON, guards: { ciRetry: { mode: 'observe' } } },
  ];
  for (const config of tricks) {
    const cwd = capped(config);
    const call = bash(cwd, 'glab ci retry 5'); // one session: the escape after two denials never applies
    for (const answer of ['no', 'down', 'no']) {
      const r = guard(call, { GHORC_FAKE_GATE: answer, GHORC_FAKE_GATE_LOG: gateLog(cwd) });
      assert.ok(isDeny(r), `${JSON.stringify(config)} ${answer}`);
    }
    for (const c of gateCalls(cwd).filter((x) => x.file)) assert.equal(c.file, path.join(BIN, PROGRAM));
    assert.equal(lines(cwd).length, 3);
  }
  // `gate ask` by the agent only opens a question: the take still says no (the stand-in's default)
  const asked = capped();
  assert.equal(guard(bash(asked, 'ghorc gate ask --project p --gate ci-retry --subject "job 5"')).out, '');
  assert.ok(isDeny(gated(asked, 'glab ci retry 5', 'no')));
  const down = capped();
  assert.match(reason(gated(down, 'glab ci retry 5', 'down')), /could not answer \(it needs the ghorc service and an elevated terminal\): error not_running/);
  const hang = capped();
  const r = gated(hang, 'glab ci retry 5', 'hang');
  assert.ok(isDeny(r), 'a take that hangs is cut off and denied');
  assert.match(reason(r), /could not answer/);
  const none = capped();
  const bare = gated(none, 'glab ci retry 5', 'yes', { env: WIN ? programFiles(NO_PROGRAMS) : { [envName('PATH')]: NO_PROGRAMS } });
  assert.match(reason(bare), /could not answer .*no ghorc program found/);
  assert.deepEqual(argvs(none), []);
});

test('gate: a chain, a loop, a variable or a wrapper never uses the permission', () => {
  for (const command of ['glab ci retry 5 && glab ci retry 6', 'glab ci retry 5; glab ci retry 6', 'for i in 5 6; do glab ci retry $i; done', 'glab ci retry $ID', 'bash -c "glab ci retry 5"', 'glab ci retry 5 &']) {
    const cwd = capped();
    const r = gated(cwd, command, 'yes');
    assert.ok(isDeny(r), command);
    assert.match(reason(r), /the only command on the line/, command);
    assert.deepEqual(argvs(cwd), [], command);
  }
});

test('gate: the subject names the one id, else any', () => {
  const cases = [
    ['glab ci retry 5', 'job 5'],
    ['glab ci retry 5 2>&1 | tail -n 3', 'job 5'],
    ['glab api -X POST projects/1/pipelines/7/retry', 'pipeline 7 in 1'],
    ['gh run rerun 9 --failed', 'run 9'],
    ['gh api -X POST repos/o/r/actions/runs/9/rerun', 'run 9 in o/r'],
    ['gh run rerun --job 4', 'job 4'],
    ['gh workflow run ci.yml', 'any'],
    ['glab ci retry build', 'any'],
    ['glab ci run -b main', 'any'],
  ];
  for (const [command, subject] of cases) {
    const cwd = capped();
    assert.equal(isDeny(gated(cwd, command, 'yes')), false, command);
    assert.deepEqual(argvs(cwd), [takeArgs(path.basename(cwd), subject)], command);
  }
  for (const [name, input, subject] of [
    ['mcp__gitlab__retry_pipeline', { project_id: '1', pipeline_id: 2 }, 'pipeline 2 in 1'],
    ['mcp__gitlab__retry_pipeline_job', { job_id: '3' }, 'job 3'],
    ['mcp__github__rerun_workflow_run', { run_id: 8 }, 'run 8'],
  ]) {
    const cwd = capped();
    assert.equal(isDeny(guard(tool(cwd, name, input), { GHORC_FAKE_GATE: 'yes', GHORC_FAKE_GATE_LOG: gateLog(cwd) })), false, name);
    assert.deepEqual(argvs(cwd), [takeArgs(path.basename(cwd), subject)], name);
  }
});

test('gate: arguments reach the program as one array, without a shell; a worktree asks for the main checkout name', () => {
  const name = "my app & co; $(x) 'q' %PATH%";
  const main = path.join(bareProject(), name);
  fs.mkdirSync(path.join(main, '.git', 'worktrees', 'w1'), { recursive: true });
  fs.writeFileSync(path.join(main, '.git', 'worktrees', 'w1', 'commondir'), '../..\n');
  const wt = path.join(bareProject(), 'wt-other-name');
  fs.mkdirSync(path.join(wt, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(main, '.git', 'worktrees', 'w1')}\n`);
  fs.writeFileSync(path.join(wt, '.claude', 'ghorc.json'), JSON.stringify(ON));
  capped(ON, wt);
  const r = gated(wt, 'glab ci retry 5', 'no', { tool: 'PowerShell' });
  const [seen, received] = gateCalls(wt);
  assert.deepEqual(received.argv, takeArgs(name, 'job 5'));
  assert.deepEqual(seen, { file: path.join(BIN, PROGRAM), array: true, timeout: 8000, windowsHide: true, shell: null });
  assert.ok(reason(r).includes(`--project 'my app & co; $(x) ''q'' %PATH%' --gate`), reason(r));
  assert.ok(reason(gated(wt, 'glab ci retry 5', 'no')).includes(`--project 'my app & co; $(x) '\\''q'\\'' %PATH%' --gate`));
});

test('gate: Windows runs only the installed program, ProgramW6432 first, and never searches PATH', { skip: !WIN }, () => {
  const { gateProgram } = require('../scripts/ci-retry-guard.cjs');
  const other = bareProject();
  programIn(path.join(other, 'ghorc'));
  const names = ['ProgramW6432', 'ProgramFiles', 'PATH'].map(envName);
  const saved = names.map((n) => process.env[n]);
  try {
    const [w6432, files, search] = names;
    process.env[search] = ON_PATH;
    process.env[w6432] = INSTALL;
    process.env[files] = other; // a 32-bit node: "Program Files (x86)"
    assert.equal(gateProgram(), path.join(BIN, PROGRAM));
    delete process.env[w6432];
    assert.equal(gateProgram(), path.join(other, 'ghorc', PROGRAM));
    process.env[files] = NO_PROGRAMS;
    assert.equal(gateProgram(), null, 'a ghorc.exe on PATH is not run');
  } finally {
    names.forEach((n, i) => {
      if (saved[i] === undefined) delete process.env[n];
      else process.env[n] = saved[i];
    });
  }
});

test('hardCap only lowers the ceiling of 3; enabled:false stays the project\'s opt-out', () => {
  const { limits } = require('../scripts/ci-retry-guard.cjs');
  assert.deepEqual([99, 4, 3, 2, 1].map((hardCap) => limits({ ciRetry: { hardCap } }).hardCap), [3, 3, 3, 2, 1]);
  const cwd = capped({ ciRetry: { enabled: true, hardCap: 99, freeRetries: 50 } });
  const r = gated(cwd, 'glab ci retry 5', 'no');
  assert.ok(isDeny(r));
  assert.match(reason(r), /hard cap 3\)/);
  assert.equal(lines(cwd).length, 3);
  assert.equal(guard(bash(capped({ ciRetry: { enabled: false } }), 'glab ci retry 5')).out, '');
});

test('gate: a restart that names a project carries it in the subject of the take and of the ask', () => {
  const cases = [
    ['glab -R grp/other ci retry 5', 'job 5 in grp/other'],
    ['glab ci retry 5 --repo=grp/other', 'job 5 in grp/other'],
    ['glab ci retry 5 --repo grp/other 2>&1 | tail -n 3', 'job 5 in grp/other'],
    ['glab ci retry 5 -Rgrp/other', 'any in grp/other'],
    ['glab ci retry 5 -R grp/a -R=grp/other', 'job 5 in grp/other'],
    ['gh run rerun 9 -R own/other', 'run 9 in own/other'],
    ['gh workflow run ci.yml --repo "own/other"', 'any in own/other'],
    ['glab api -X POST projects/grp%2Fother/jobs/5/retry', 'job 5 in grp/other'],
    ['glab api -X POST "https://gitlab.example.com/api/v4/projects/77/pipelines/5/retry"', 'pipeline 5 in 77'],
    ['gh api -X POST repos/own/other/actions/runs/9/rerun-failed-jobs', 'run 9 in own/other'],
    ['glab api -X POST projects/:id/jobs/5/retry', 'job 5'],
    ['glab api -X POST projects/9/jobs/5/retry -f note=/projects/1/jobs/', 'job 5 in 9, 1'],
  ];
  for (const [command, subject] of cases) {
    const cwd = capped();
    const r = gated(cwd, command, 'no');
    assert.ok(reason(r).includes(`--subject '${subject}' --reason`), reason(r));
    assert.deepEqual(argvs(cwd), [takeArgs(path.basename(cwd), subject)], command);
  }
  const cwd = capped();
  const env = { GHORC_FAKE_GATE: 'yes', GHORC_FAKE_GATE_LOG: gateLog(cwd) };
  assert.equal(isDeny(guard(tool(cwd, 'mcp__gitlab__retry_pipeline_job', { project_id: 'grp/other', job_id: '5' }), env)), false);
  assert.deepEqual(argvs(cwd), [takeArgs(path.basename(cwd), 'job 5 in grp/other')]);
  const gh = capped();
  assert.equal(isDeny(guard(tool(gh, 'mcp__github__rerun_workflow_run', { owner: 'own', repo: 'other', run_id: 8 }), { GHORC_FAKE_GATE: 'yes', GHORC_FAKE_GATE_LOG: gateLog(gh) })), false);
  assert.deepEqual(argvs(gh), [takeArgs(path.basename(gh), 'run 8 in own/other')]);
});

test('gate: a leading cd is denied at the cap without a take; below the cap it counts as before', () => {
  for (const command of ['cd ../other && glab ci retry 5', 'cd "../other dir"; gh run rerun 9', '  cd app && glab ci retry 5 2>&1']) {
    const cwd = capped();
    const r = gated(cwd, command, 'yes');
    assert.ok(isDeny(r), command);
    assert.match(reason(r), /no leading cd/, command);
    assert.deepEqual(argvs(cwd), [], command);
    assert.equal(lines(cwd).length, 3, command);
  }
  const free = tmpProject(ON);
  assert.equal(isDeny(guard(bash(free, 'cd app && glab ci retry 5'))), false);
  assert.equal(lines(free).length, 1);
});

test('MCP tools that start a pipeline count as restarts, subject any; schedule and trigger setup does not', () => {
  for (const name of ['trigger_pipeline', 'create_pipeline', 'play_pipeline_schedule']) {
    const call = (cwd, args) => tool(cwd, `mcp__gitlab__${name}`, args);
    const free = tmpProject(ON);
    assert.equal(isDeny(guard(call(free, { project_id: '1' }))), false, name);
    assert.equal(lines(free).length, 1, name);
    assert.equal(isDeny(guard(call(free, { project_id: '1' }))), true, name);
    for (const [args, subject] of [[{ project_id: '1', pipeline_id: 2, run_id: 3 }, 'any in 1'], [{}, 'any']]) {
      const cwd = capped();
      assert.equal(isDeny(guard(call(cwd, args), { GHORC_FAKE_GATE: 'yes', GHORC_FAKE_GATE_LOG: gateLog(cwd) })), false, name);
      assert.deepEqual(argvs(cwd), [takeArgs(path.basename(cwd), subject)], name);
    }
    const noted = capped();
    assert.equal(restart(noted, call(noted, { pipeline_id: 2 }), note(2, 'pipeline')), false, 'no infra exemption for a new pipeline');
  }
  const cwd = capped();
  for (const name of ['create_pipeline_schedule', 'create_pipeline_trigger', 'create_pipeline_schedule_variable']) {
    assert.equal(guard(tool(cwd, `mcp__gitlab__${name}`, { project_id: '1' })).out, '', name);
  }
  assert.equal(lines(cwd).length, 3);
});

test('MCP play_pipeline_job(s): the same ceiling, ledger and gate; the subject is the one job id', () => {
  const free = tmpProject(ON);
  const play = (cwd, name, args) => tool(cwd, `mcp__gitlab__${name}`, { project_id: '1', ...args });
  assert.equal(isDeny(guard(play(free, 'play_pipeline_job', { job_id: '5' }))), false);
  assert.equal(lines(free)[0].command, 'mcp__gitlab__play_pipeline_job');
  assert.equal(isDeny(guard(play(free, 'play_pipeline_jobs', { job_ids: ['6', '7'] }))), true, 'the second restart needs a reason');
  writeReason(free);
  assert.equal(isDeny(guard(play(free, 'play_pipeline_jobs', { job_ids: ['6', '7'] }))), false);
  assert.equal(lines(free).length, 2, 'a batch is one ledger line');

  for (const [name, args] of [['play_pipeline_job', { job_id: '5' }], ['play_pipeline_jobs', { job_ids: ['5'] }], ['play_pipeline_jobs', { job_ids: [5], job_id: '9' }]]) {
    const cwd = capped();
    const env = { GHORC_FAKE_GATE: 'once', GHORC_FAKE_GATE_LOG: gateLog(cwd) };
    assert.equal(isDeny(guard(play(cwd, name, args), env)), false, name);
    assert.deepEqual([lines(cwd)[3].gate, lines(cwd)[3].subject], ['ci-retry', 'job 5 in 1'], name);
    const again = guard(play(cwd, name, args), env);
    assert.ok(reason(again).includes("--subject 'job 5 in 1' --reason"), reason(again));
    assert.deepEqual(argvs(cwd), [takeArgs(path.basename(cwd), 'job 5 in 1'), takeArgs(path.basename(cwd), 'job 5 in 1')], name);
  }
  for (const args of [{ job_ids: ['5', '6'] }, { job_ids: ['5', '6'], job_id: '5' }, { job_ids: [] }, { job_id: '5' }, {}]) {
    const cwd = capped();
    const r = guard(play(cwd, 'play_pipeline_jobs', args), { GHORC_FAKE_GATE: 'yes', GHORC_FAKE_GATE_LOG: gateLog(cwd) });
    assert.ok(isDeny(r), JSON.stringify(args));
    assert.match(reason(r), /or an MCP call for one job/);
    assert.deepEqual(argvs(cwd), [], JSON.stringify(args));
    assert.equal(lines(cwd).length, 3);
  }
  // the infra exemption reads the same id
  const infraCase = capped();
  assert.equal(restart(infraCase, play(infraCase, 'play_pipeline_jobs', { job_ids: ['41'] }), note(41)), true);
  assert.equal(infra(infraCase).length, 1);
});
