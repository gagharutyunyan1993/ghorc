'use strict';
// Guard modes and the escape (1.1.8, lib/guard.cjs): off | observe | enforce per guard, the third identical attempt of a soft
// refusal passes, a hard rule never passes, and the hard rules as permissions.deny entries of /ghorc:setup.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runScript, isDeny, tmpProject, sid, TEST_TMP } = require('./helpers.cjs');
const { hookIn, world } = require('./slots-helpers.cjs');

process.env.GHORC_TMP = TEST_TMP; // the in-process calls below use the tmp dir of the hook children
const { modeOf, judge, LEGACY, ESCAPE_AFTER } = require('../scripts/lib/guard.cjs');
const tmp = require('../scripts/lib/tmp.cjs');
const validate = require('../scripts/lib/validate.cjs');

const made = [];
test.after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const freshTmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-modes-'));
  made.push(d);
  return d;
};
const denialLog = (dir) => {
  try {
    return fs.readFileSync(path.join(dir, 'denials.log'), 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
};

// One hook run with its own tmp dir `t`, so that the log holds only what this test did.
const hook = (script, cwd, t, input, opts = {}) =>
  runScript(script, { hook_event_name: 'PreToolUse', cwd, ...input }, { cwd, args: opts.args, env: { CLAUDE_PROJECT_DIR: cwd, GHORC_TMP: t, ...(opts.env || {}) } });
const fork = (session_id, prompt = 'x') => ({ session_id, tool_name: 'Agent', tool_input: { subagent_type: 'fork', model: 'haiku', prompt } });
const bash = (session_id, command, description) => ({ session_id, tool_name: 'Bash', tool_input: { command, ...(description ? { description } : {}) } });

test('modeOf: a configured mode wins; without one an existing guard enforces and a new guard observes', () => {
  for (const name of Object.keys(LEGACY)) {
    assert.equal(modeOf({}, name), 'enforce', name);
    assert.equal(modeOf(null, name), 'enforce', name);
  }
  assert.equal(modeOf({}, 'somethingNew'), 'observe');
  assert.equal(modeOf({ guards: { agent: { mode: 'off' } } }, 'agent'), 'off');
  assert.equal(modeOf({ guards: { somethingNew: { mode: 'enforce' } } }, 'somethingNew'), 'enforce');
  assert.equal(modeOf({ guards: { agent: { mode: 'warn' } } }, 'agent'), 'enforce', 'a wrong value keeps the default');
});

test('escape: two denials, the third identical attempt passes and is logged with session, rule and digest', () => {
  assert.equal(ESCAPE_AFTER, 2);
  const cwd = tmpProject();
  const t = freshTmp();
  const s = sid();
  const run = (input) => hook('agent-guard.cjs', cwd, t, input);
  assert.ok(isDeny(run(fork(s))));
  assert.ok(isDeny(run(fork(s))));
  const third = run(fork(s));
  assert.equal(third.out, '', 'the third identical attempt passes');
  assert.equal(run(fork(s)).out, '', 'and so does the fourth');
  const escapes = denialLog(t).filter((l) => l.includes(' escape '));
  assert.equal(escapes.length, 2);
  assert.match(escapes[0], new RegExp(`agent-guard escape session=${s} rule=fork digest=[0-9a-f]{16}$`));
});

test('escape: counted per attempt and per session', () => {
  const cwd = tmpProject();
  const t = freshTmp();
  const s = sid();
  const run = (input) => hook('agent-guard.cjs', cwd, t, input);
  assert.ok(isDeny(run(fork(s))));
  assert.ok(isDeny(run(fork(s))));
  assert.ok(isDeny(run(fork(s, 'another task'))), 'another attempt has its own count');
  assert.ok(isDeny(run(fork(sid()))), 'another session has its own count');
  assert.equal(run(fork(s)).out, '');
});

test('escape: a shell call is its command, whatever description the model writes next to it', () => {
  const cwd = tmpProject({ heavyCommands: ['^make full'], heavyGuard: { requireLeadEnv: true } });
  const t = freshTmp();
  const s = sid();
  const run = (d) => hook('heavy-check-guard.cjs', cwd, t, bash(s, 'make full', d));
  assert.ok(isDeny(run('check')));
  assert.ok(isDeny(run('check again')));
  assert.equal(run('third try').out, '');
});

test('escape: counted per guard', () => {
  const s = sid();
  const input = { session_id: s, tool_name: 'Agent', tool_input: { prompt: 'x' } };
  const o = (guard) => ({ guard, rule: 'r', reason: 'r' });
  assert.equal(judge(input, o('agent')), 'deny');
  assert.equal(judge(input, o('agent')), 'deny');
  assert.equal(judge(input, o('context')), 'deny', 'another guard on the same call starts from zero');
  assert.equal(judge(input, o('agent')), 'escape');
});

test('escape: no session id, no escape', () => {
  const input = { tool_name: 'Agent', tool_input: { prompt: 'no session' } };
  for (let i = 0; i < 4; i++) assert.equal(judge(input, { guard: 'agent', rule: 'r', reason: 'r' }), 'deny');
});

test('hard rules: never escape, and no mode turns them off', () => {
  for (const mode of ['enforce', 'observe', 'off']) {
    const cwd = tmpProject({ git: { guard: true }, guards: { git: { mode } } });
    const t = freshTmp();
    const s = sid();
    for (const command of ['git push --force origin feature', 'git push origin main']) {
      for (let i = 1; i <= 4; i++) assert.ok(isDeny(hook('git-guard.cjs', cwd, t, bash(s, command))), `${mode}: ${command}, try ${i}`);
    }
    assert.ok(!denialLog(t).some((l) => l.includes(' escape ')), mode);
  }
  // judge() itself: hard wins over everything
  const input = { session_id: sid(), tool_name: 'Bash', tool_input: { command: 'x' } };
  for (let i = 0; i < 4; i++) assert.equal(judge(input, { guard: 'git', rule: 'r', reason: 'r', hard: true, cfg: { guards: { git: { mode: 'off' } } } }), 'deny');
});

// Four identical tries of one session, every one denied and no escape line.
const alwaysDenied = (t, run, what) => {
  for (let i = 1; i <= 4; i++) assert.ok(isDeny(run()), `${what}, try ${i}`);
  assert.ok(!denialLog(t).some((l) => l.includes(' escape ')), what);
};

test('hard: --no-verify and git commit -n are denied in every mode and never escape', () => {
  for (const mode of ['enforce', 'observe', 'off']) {
    const cwd = tmpProject({ git: { guard: true }, guards: { git: { mode } } });
    for (const command of ['git commit --no-verify -m x', 'git commit -n -m x', 'git commit -anm x', 'git push --no-verify origin feature']) {
      const t = freshTmp();
      const s = sid();
      alwaysDenied(t, () => hook('git-guard.cjs', cwd, t, bash(s, command)), `${mode}: ${command}`);
    }
  }
});

test('hard: a heavy command of a subagent or a worker is denied in every mode and never escapes; the lead runs it', () => {
  for (const mode of ['enforce', 'observe', 'off']) {
    const cwd = tmpProject({ heavyCommands: ['^make full'], guards: { heavyCheck: { mode } } });
    for (const [who, extra, env] of [['subagent', { agent_id: 'ag1' }, {}], ['worker', {}, { GHORC_ROLE: 'worker' }]]) {
      const t = freshTmp();
      const s = sid();
      alwaysDenied(t, () => hook('heavy-check-guard.cjs', cwd, t, { ...bash(s, 'make full'), ...extra }, { env }), `${mode}: ${who}`);
    }
    assert.equal(hook('heavy-check-guard.cjs', cwd, freshTmp(), bash(sid(), 'make full')).out, '', `${mode}: the lead`);
  }
});

test('heavy check: an agent keeps the escape when all slots are taken', () => {
  const full = world({ slots: 1 }, { heavyCommands: ['^make full'], heavyGuard: { agentsWhenFree: true } });
  full.plant(1, { session: 'other', pid: process.pid });
  const input = hookIn(full.cwd, 'make full', sid(), { agent_id: 'ag1' });
  const run = () => runScript('heavy-check-guard.cjs', input, { env: full.env });
  for (const r of [run(), run()]) {
    assert.ok(isDeny(r));
    assert.match(JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason, /slots are full/);
  }
  assert.equal(run().out, '', 'the third try passes');
});

test('heavy check, invalid config: a subagent or worker is denied hard, the lead keeps the escape, the mode is ignored', () => {
  const cwd = tmpProject({ heavySlots: 'bad', guards: { heavyCheck: { mode: 'off' } } });
  for (const [who, extra, env] of [['subagent', { agent_id: 'ag1' }, {}], ['worker', {}, { GHORC_ROLE: 'worker' }]]) {
    const t = freshTmp();
    const s = sid();
    for (let i = 1; i <= 5; i++) {
      const r = hook('heavy-check-guard.cjs', cwd, t, { ...bash(s, 'npm test'), ...extra }, { env });
      assert.ok(isDeny(r), `${who}, try ${i}`);
      assert.match(JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason, /config invalid/);
    }
    assert.ok(!denialLog(t).some((l) => l.includes(' escape ')), who);
  }
  const t = freshTmp();
  const s = sid();
  const lead = () => hook('heavy-check-guard.cjs', cwd, t, bash(s, 'npm test'));
  assert.ok(isDeny(lead()));
  assert.ok(isDeny(lead()));
  assert.equal(lead().out, '', 'the third try of the lead passes');
  assert.match(denialLog(t).join('\n'), /heavy-check-guard escape session=\S+ rule=invalid-config/);
});

test('escape counters: no session and no agent writes into <tmp>/<session>/escape/', () => {
  const cwd = tmpProject();
  const t = freshTmp();
  const s = sid();
  const file = path.join(t, s, 'escape', 'agent-0123456789abcdef');
  const run = (input, env) => hook('context-guard.cjs', cwd, t, { session_id: s, ...input }, { env });
  const calls = [
    { tool_name: 'Write', tool_input: { file_path: file, content: '..' } },
    { tool_name: 'Edit', tool_input: { file_path: file } },
    { tool_name: 'Bash', tool_input: { command: `printf .. > "${file}"` } },
    { tool_name: 'Bash', tool_input: { command: 'echo .. >> "$GHORC_TMP/abc/escape/agent-1"' } },
    { tool_name: 'PowerShell', tool_input: { command: `Set-Content -Path '${file}' -Value ..` } },
  ];
  for (const call of calls) {
    for (const [who, extra, env] of [['lead', {}, {}], ['subagent', { agent_id: 'ag1' }, {}], ['worker', {}, { GHORC_ROLE: 'worker' }]]) {
      const r = run({ ...call, ...extra }, env);
      assert.ok(isDeny(r), `${who}: ${JSON.stringify(call.tool_input)}`);
      assert.match(r.out, /escape counters/);
    }
  }
  for (const call of [
    { tool_name: 'Write', tool_input: { file_path: path.join(t, s, 'ctxguard.json') } },
    { tool_name: 'Write', tool_input: { file_path: path.join(cwd, 'src', 'escape', 'a.js') } },
    { tool_name: 'Bash', tool_input: { command: `cat "${file}"` } },
    { tool_name: 'Bash', tool_input: { command: 'echo x > src/escape/a.js' } },
  ]) {
    assert.doesNotMatch(run(call).out, /escape counters/, JSON.stringify(call.tool_input));
  }
});

test('observe: the call passes and the denial log says what would have been denied', () => {
  const cwd = tmpProject({ guards: { agent: { mode: 'observe' } } });
  const t = freshTmp();
  const s = sid();
  for (let i = 0; i < 3; i++) assert.equal(hook('agent-guard.cjs', cwd, t, fork(s)).out, '');
  const lines = denialLog(t);
  assert.equal(lines.length, 3);
  assert.match(lines[0], /agent-guard would-deny rule=fork digest=[0-9a-f]{16} /);
});

test('off: the call passes and nothing is logged', () => {
  const cwd = tmpProject({ guards: { agent: { mode: 'off' } } });
  const t = freshTmp();
  assert.equal(hook('agent-guard.cjs', cwd, t, fork(sid())).out, '');
  assert.deepEqual(denialLog(t), []);
});

test('denials(): would-deny and escape lines are counted apart from denials', () => {
  const saved = process.env.GHORC_TMP;
  const t = freshTmp();
  const cwd = tmpProject();
  const s = sid();
  for (let i = 0; i < 3; i++) hook('agent-guard.cjs', cwd, t, fork(s));
  hook('agent-guard.cjs', tmpProject({ guards: { agent: { mode: 'observe' } } }), t, fork(sid()));
  process.env.GHORC_TMP = path.dirname(path.join(t, 'x'));
  try {
    const d = tmp.denials();
    assert.equal(d.total, 2);
    assert.equal(d.observed, 1);
    assert.equal(d.escaped, 1);
    assert.equal(d.counts['agent-guard'], 2);
  } finally {
    process.env.GHORC_TMP = saved;
  }
});

test('config validation: guards.<name>.mode takes off, observe or enforce', () => {
  const problems = (guards) => validate.checkFile(path.join(tmpProject({ guards }), '.claude', 'ghorc.json'));
  for (const name of Object.keys(LEGACY)) {
    for (const mode of ['off', 'observe', 'enforce']) assert.deepEqual(problems({ [name]: { mode } }).problems, [], `${name} ${mode}`);
  }
  const bad = problems({ agent: { mode: 'warn' }, git: { level: 1 }, nosuch: { mode: 'off' } });
  assert.match(bad.problems.join('\n'), /guards\.agent\.mode: must be "off", "observe" or "enforce", got "warn"/);
  assert.match(bad.problems.join('\n'), /guards\.git\.level/);
  assert.match(bad.problems.join('\n'), /guards\.nosuch/);
  assert.deepEqual(bad.fatal, [], 'a wrong guards value never stops a guard from reading the config');
});

test('comment guard: guards.comment.mode lowers what the project asks for, never what the user file asks for', () => {
  const HARSH = 'This is wrong. You must fix it.';
  const tone = { enabled: true, mode: 'enforce' };
  const post = (project, user) => {
    const cwd = tmpProject(project);
    const t = freshTmp();
    const userFile = path.join(freshTmp(), 'user.json');
    if (user) fs.writeFileSync(userFile, JSON.stringify(user));
    const r = hook('comment-guard.cjs', cwd, t, bash(sid(), `gh pr comment 7 --body '${HARSH}'`), { env: { GHORC_USER_FILE: userFile, GHORC_COMMENT_GUARD: '' } });
    return { r, log: denialLog(t) };
  };
  assert.ok(isDeny(post({ commentTone: tone }).r), 'as before without guards.comment');
  const observed = post({ commentTone: tone, guards: { comment: { mode: 'observe' } } });
  assert.equal(observed.r.out, '');
  assert.match(observed.log.join('\n'), /would-deny rule=T\d+/);
  assert.equal(post({ commentTone: tone, guards: { comment: { mode: 'off' } } }).r.out, '');
  assert.ok(isDeny(post({ commentTone: tone, guards: { comment: { mode: 'off' } } }, { commentGuard: 'enforce' }).r), 'the user file wins');
});

test('report check: observe sends nothing back and logs the kinds only; off does nothing', () => {
  const report = { hook_event_name: 'SubagentStop', agent_type: 'ghorc:red-team-critic', agent_id: 'a1', last_assistant_message: 'SECRETWORD not json', stop_hook_active: false };
  const stop = (mode, t) =>
    runScript('report-check.cjs', { session_id: sid(), ...report }, { args: ['stop'], cwd: tmpProject(mode ? { guards: { reportCheck: { mode } } } : {}), env: { GHORC_TMP: t } });
  const on = freshTmp();
  const enforced = runScript('report-check.cjs', report, { args: ['stop'], cwd: tmpProject(), env: { GHORC_TMP: on } });
  assert.match(enforced.out, /"decision"\s*:\s*"block"/);
  const obs = freshTmp();
  assert.equal(stop('observe', obs).out, '');
  const line = denialLog(obs).join('\n');
  assert.match(line, /report-check would-deny rule=contract digest=[0-9a-f]{16} not-json$/);
  assert.doesNotMatch(line, /SECRETWORD/);
  const off = freshTmp();
  assert.equal(stop('off', off).out, '');
  assert.deepEqual(fs.readdirSync(off), []);
});

const BLANK = { GHORC_USER_FILE: '', GHORC_DENYLIST_FILE: '', GHORC_OWNER: '', CLAUDE_PROJECT_DIR: '' };
function setup(home, proj, args) {
  const r = runScript('setup.cjs', '', { args: [...args, '--cwd', proj], env: { ...BLANK, GHORC_HOME: home } });
  return { ...r, json: () => JSON.parse(r.out.trim().split('\n').pop()) };
}
const denyItem = (home, proj) => setup(home, proj, ['--check']).json().items.find((i) => i.id === 'denyRules');

test('setup denyRules: proposed by --check, written only when named with a scope, merged and backed up', () => {
  const home = freshTmp();
  const proj = tmpProject();
  const file = path.join(proj, '.claude', 'settings.json');
  const before = { permissions: { allow: ['Bash(ls)'], deny: ['Read(.env*)', 'Read(secrets/**)'] } };
  fs.writeFileSync(file, JSON.stringify(before));

  const found = denyItem(home, proj);
  assert.equal(found.ok, false);
  assert.equal(found.warn, true);
  assert.equal(found.owner, true);
  for (const rule of ['Read(data/**)', 'Bash(git commit *--no-verify*)', 'Bash(git push *--no-verify*)', 'PowerShell(git commit -n *)', 'Edit(~/.claude/plugins/**)', 'Bash(claude -p *)','PowerShell(git push *--force*)', 'Bash(git push * main)', 'Bash(git push * *:master)', 'Edit(.claude/settings.json)']) {
    assert.ok(found.proposed.includes(rule), rule);
  }
  assert.ok(!found.proposed.includes('Read(.env*)'), 'present already');
  assert.ok(!found.proposed.some((r) => r.startsWith('Write(')), 'a Write rule matches no call');
  const shown = setup(home, proj, ['--check']).out;
  assert.match(shown, /proposed permissions\.deny rules/);
  assert.match(shown, /also blocks the owner's own work on a local plugin/);

  assert.equal(setup(home, proj, ['--apply', 'all']).code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), before, 'all never writes deny rules');

  const bare = setup(home, proj, ['--apply', 'denyRules']);
  assert.equal(bare.code, 1);
  assert.match(bare.out, /denyRules needs --scope <project\|local\|user>/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), before);

  const done = setup(home, proj, ['--apply', 'denyRules', '--scope', 'project']);
  assert.equal(done.code, 0, done.out);
  assert.match(done.out, /backup: /);
  assert.match(done.out, /^warning: .*a path of this machine/m);
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(after.permissions.allow, ['Bash(ls)']);
  assert.deepEqual(after.permissions.deny, [...before.permissions.deny, ...found.proposed]);
  assert.equal(denyItem(home, proj).ok, true);
});

test('setup denyRules: only the project scope warns about machine paths', () => {
  const home = freshTmp();
  const proj = tmpProject();
  const r = setup(home, proj, ['--apply', 'denyRules', '--scope', 'local']);
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /a path of this machine/);
});

test('setup denyRules: absolute forms of the project root next to the bare ones, Windows and POSIX', () => {
  const { denyRuleList } = require('../scripts/setup.cjs');
  for (const [root, abs] of [['C:\\Users\\me\\My [old] proj\\', '//c/Users/me/My \\[old\\] proj'], ['/home/me/proj', '//home/me/proj']]) {
    const rules = denyRuleList(['main'], root);
    for (const rule of [
      'Read(.env*)', 'Read(data/**)', 'Edit(.claude/settings.json)', 'Edit(.claude/hooks/**)',
      `Read(${abs}/**/.env*)`, `Read(${abs}/**/data/**)`, `Edit(${abs}/.claude/settings.json)`, `Edit(${abs}/.claude/hooks/**)`,
      `Edit(${abs}/.git/config)`, 'Edit(~/.claude/settings.json)', 'Edit(~/.claude/plugins/**)',
    ]) assert.ok(rules.includes(rule), `${root}: ${rule}`);
  }
});

test('setup denyRules: protected branches of the config, and a broken settings file is left alone', () => {
  const home = freshTmp();
  const proj = tmpProject({ git: { protectedBranches: ['develop', 'bad name)'] } });
  const found = denyItem(home, proj);
  assert.ok(found.proposed.includes('Bash(git push * develop)'));
  assert.ok(!found.proposed.some((r) => r.includes('bad name') || r.includes('* main)')));
  const file = path.join(proj, '.claude', 'settings.local.json');
  fs.writeFileSync(file, '{not json');
  const r = setup(home, proj, ['--apply', 'denyRules', '--scope', 'local']);
  assert.equal(r.code, 1);
  assert.match(r.out, /fix it by hand first/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{not json');
});

// The tabs guard sorts its own refusals (lib/tabs.cjs isSoft): a raw spawn is hard, a placement rule is soft.
test('tabs guard: a raw worker spawn never escapes and ignores the mode; a soft tab rule passes on the third try', () => {
  const t = freshTmp();
  const run = (cwd, s, command) =>
    hook('tabs-guard.cjs', cwd, t, bash(s, command), { env: { GHORC_CAPACITY_HERDR_JSON: JSON.stringify({ result: { agents: [] } }), GHORC_CAPACITY_HC_JSON: JSON.stringify({ terminals: [] }), HERDR_ENV: '', HC_TERMINAL_ID: '' } });
  for (const mode of ['enforce', 'off']) {
    const cwd = tmpProject({ guards: { tabs: { mode } } });
    const s = sid();
    for (let i = 1; i <= 4; i++) assert.ok(isDeny(run(cwd, s, 'tmux new-window claude')), `${mode}, try ${i}`);
  }
  const cwd = tmpProject();
  const s = sid();
  const soft = 'herdr workspace create --cwd .';
  assert.ok(isDeny(run(cwd, s, soft)));
  assert.ok(isDeny(run(cwd, s, soft)));
  assert.equal(run(cwd, s, soft).out, '');
  assert.equal(run(tmpProject({ guards: { tabs: { mode: 'off' } } }), sid(), soft).out, '');
});

// Hardness is decided per violation: the same text once soft and once hard makes the refusal hard.
test('tabs guard: two agent starts without a name on one line never escape with worker clones on', () => {
  const t = freshTmp();
  const run = (cwd, s, command) =>
    hook('tabs-guard.cjs', cwd, t, bash(s, command), { env: { GHORC_CAPACITY_HERDR_JSON: JSON.stringify({ result: { agents: [] } }), GHORC_CAPACITY_HC_JSON: JSON.stringify({ terminals: [] }), HERDR_ENV: '', HC_TERMINAL_ID: '' } });
  const two = 'herdr agent start --pane w1:p1; herdr agent start --pane w1:p2';
  const clones = tmpProject({ isolation: { workerProfile: true, clone: true } });
  const s = sid();
  for (let i = 1; i <= 4; i++) assert.ok(isDeny(run(clones, s, two)), `try ${i}`);
  const plain = tmpProject();
  const p = sid();
  assert.ok(isDeny(run(plain, p, two)));
  assert.ok(isDeny(run(plain, p, two)));
  assert.equal(run(plain, p, two).out, '', 'two soft violations still escape');
});

test('tabs.isSoft: one text, soft for the first start and hard for the second, is a hard refusal', () => {
  const tabs = require('../scripts/lib/tabs.cjs');
  const root = tmpProject();
  const check = (clone) =>
    tabs.checkCommand('herdr agent start --pane w1:p1; herdr agent start --pane w1:p2', { s: Object.defineProperty({ ...tabs.settings({}) }, 'clone', { get: clone }), list: () => [], root, cwd: root });
  const soft = check(() => false);
  assert.equal(tabs.isSoft(soft), true);
  // the config cannot differ between two commands, so the getter does: the first command reads `clone` twice
  let reads = 0;
  const mixed = check(() => ++reads > 2);
  assert.equal(mixed, soft, 'the two refusals read alike');
  assert.equal(tabs.isSoft(mixed), false);
});
