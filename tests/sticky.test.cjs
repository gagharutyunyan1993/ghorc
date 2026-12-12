'use strict';
// Sticky handoff: a compaction writes the flag, only SENT of this session clears it, Stop blocks once per turn,
// ctx.cjs says the number is unreliable, a broken ctx file is named, unpushed.cjs and handoff.pushGuard.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { runScript, isDeny, tmpProject, ctxPath, bareProject, sid, TEST_TMP, HOOK_BIN, AGENT_ENV } = require('./helpers.cjs');

process.env.GHORC_TMP = TEST_TMP;
const cg = require('../scripts/lib/ctxguard.cjs');

const SEC = 1000;
const LEAD = { GHORC_ROLE: 'lead', GHORC_HOOK_GIT_TIMEOUT_MS: '15000' }; // the sticky tests run as the lead unless a test says otherwise
const STICKY = { handoff: { stickyOnCompact: true } };
function writeCtx(cwd, s, tokens, ageMin = 0) {
  const p = ctxPath(cwd, s);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ used_percentage: 9, current_usage: { input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: tokens - 1000 }, context_window_size: 1000000 }));
  const t = new Date(Date.now() - ageMin * 60 * SEC);
  fs.utimesSync(p, t, t);
  return p;
}
// a project with a fresh low ctx file (a session right after a compaction) and a STATE file
function project(tokens = 12000, config = STICKY) {
  const cwd = tmpProject(config);
  const s = sid();
  writeCtx(cwd, s, tokens);
  fs.writeFileSync(path.join(cwd, 'STATE.md'), 'state\n');
  return { cwd, s };
}
const hook = (cwd, s, event, extra = {}) => ({ hook_event_name: event, session_id: s, cwd, ...extra });
const call = (input, env = LEAD) => runScript('context-guard.cjs', input, { env });
const compact = (cwd, s, env) => call(hook(cwd, s, 'SessionStart', { source: 'compact' }), env);
const json = (r) => (r.out.trim() ? JSON.parse(r.out) : {});
const text = (r) => {
  const j = json(r);
  return (j.hookSpecificOutput && j.hookSpecificOutput.additionalContext) || j.systemMessage || j.reason || '';
};
const blocks = (r) => json(r).decision === 'block';
const stop = (cwd, s, active = false, env) => call(hook(cwd, s, 'Stop', { stop_hook_active: active }), env);
// the Stop backstop (a repeat block within 60 s passes): move the last block back in time
const rewind = (s, ms = 61 * SEC) => {
  const file = path.join(TEST_TMP, s, 'ctxguard.json');
  const st = JSON.parse(fs.readFileSync(file, 'utf8'));
  st.stopBlockAt -= ms;
  fs.writeFileSync(file, JSON.stringify(st));
};
const noNumbers = (reason, s) => assert.doesNotMatch(reason.split(s).join('<sid>'), /\d+K\b|\d{3,}/);
const agentDenied = (cwd, s, env) => isDeny(call(hook(cwd, s, 'PreToolUse', { tool_name: 'Agent', tool_input: {} }), env));
const editDenied = (cwd, s, file, env) => isDeny(call(hook(cwd, s, 'PreToolUse', { tool_name: 'Edit', tool_input: { file_path: file } }), env));
const ROLELESS = { GHORC_HOOK_GIT_TIMEOUT_MS: '15000' }; // no GHORC_ROLE at all (the helper clears it)
const writeHandoff = (cwd, status, old) => fs.writeFileSync(path.join(cwd, 'HANDOFF.md'), `# HANDOFF\nhandoff_id: h-1   status: ${status}   old_session_id: ${old}\n`);

test('inFlightBranches: branch: and branches: fields of the in_flight section only', () => {
  const dir = fs.mkdtempSync(path.join(TEST_TMP, 'state-'));
  const f = path.join(dir, 'STATE.md');
  const read = (body) => {
    fs.writeFileSync(f, body);
    return cg.inFlightBranches(f);
  };
  assert.equal(cg.inFlightBranches(path.join(dir, 'none.md')), null, 'no file');
  assert.equal(read('# STATE\n## Next\n- branch: feat/other\n'), null, 'no in_flight section');
  assert.deepEqual(read('## in_flight (mandatory)\n- none\n## Decisions\n- branch: feat/not-me\n'), []);
  assert.deepEqual(read('## in_flight (mandatory)\n- w1, impl, branch: feat/a, out: x.md\n- w2 `branch: fix/b`; collect: y\n'), ['feat/a', 'fix/b']);
  assert.deepEqual(read('## in_flight\n- w3 branches: feat/c, feat/d (two)\n'), ['feat/c', 'feat/d']);
  assert.deepEqual(read('## in_flight\n- agent, branch: <name>\n'), [], 'a template placeholder is ignored');
});

// ---- push before handoff ----

const GIT_ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.com'];
function git(cwd, ...args) {
  const r = spawnSync('git', [...GIT_ID, ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
// a repo with a bare origin, main pushed, a feature branch with one local commit (not pushed) and a STATE file
function repo(config) {
  const cwd = tmpProject(config);
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-bare-'));
  const cleanup = () => fs.rmSync(bare, { recursive: true, force: true });
  process.on('exit', cleanup);
  git(bare, 'init', '--bare', '-q');
  git(cwd, 'init', '-q', '-b', 'main');
  git(cwd, 'remote', 'add', 'origin', bare);
  fs.writeFileSync(path.join(cwd, 'a.txt'), 'a\n');
  git(cwd, 'add', 'a.txt');
  git(cwd, 'commit', '-q', '-m', 'init');
  git(cwd, 'push', '-q', 'origin', 'main');
  git(cwd, 'checkout', '-q', '-b', 'feat/x');
  fs.writeFileSync(path.join(cwd, 'b.txt'), 'b\n');
  git(cwd, 'add', 'b.txt');
  git(cwd, 'commit', '-q', '-m', 'work');
  return cwd;
}

test('unpushed.cjs: lists branches ahead of or missing on origin, exit 1 when any, no network', () => {
  const cwd = repo({});
  const run = (...args) => runScript('unpushed.cjs', '', { args: [...args, '--cwd', cwd], env: { GHORC_HOOK_GIT_TIMEOUT_MS: '15000' } });
  let r = run();
  assert.equal(r.code, 1);
  assert.match(r.out, /feat\/x: not on origin/);
  assert.doesNotMatch(r.out, /^main:/m, 'main is pushed and not listed');
  r = run('--branches', 'feat/x,main');
  assert.equal(r.code, 1);
  assert.match(r.out, /feat\/x: not on origin.*head [0-9a-f]{12}/);
  assert.match(r.out, /main: pushed, head [0-9a-f]{12}/);
  git(cwd, 'push', '-q', 'origin', 'feat/x');
  r = run();
  assert.equal(r.code, 0);
  assert.match(r.out, /all local branches are on origin/);
  fs.appendFileSync(path.join(cwd, 'b.txt'), 'more\n');
  git(cwd, 'commit', '-q', '-am', 'more');
  r = run('--branches', 'feat/x');
  assert.equal(r.code, 1);
  assert.match(r.out, /feat\/x: 1 commit\(s\) ahead of origin\/feat\/x/);
  assert.equal(run('--branches', 'nope').code, 1);
  assert.match(run('--branches', 'nope').out, /nope: no local branch/);
  const plain = fs.mkdtempSync(path.join(TEST_TMP, 'norepo-'));
  const nr = runScript('unpushed.cjs', '', { args: ['--cwd', plain], env: { GHORC_HOOK_GIT_TIMEOUT_MS: '15000' } });
  assert.equal(nr.code, 2);
  assert.match(nr.out, /not a git repository/);
});

// ---- fix round 1: opt-in, roles, parsers, pushGuard fail-open, backstop ----

const noFile = (cfg) => {
  const cwd = cfg === undefined ? bareProject() : tmpProject(cfg); // undefined: no .claude/ghorc.json at all
  const s = sid();
  writeCtx(cwd, s, 9000);
  fs.writeFileSync(path.join(cwd, 'STATE.md'), 'state\n');
  return { cwd, s };
};

test('GHORC_ROLE is trimmed and lowercased: worker, Worker and "worker " are all workers', () => {
  const role = require('../scripts/lib/role.cjs');
  const saved = process.env.GHORC_ROLE;
  try {
    for (const v of ['worker', 'Worker', 'WORKER', 'worker ', ' worker']) {
      process.env.GHORC_ROLE = v;
      assert.equal(role.isWorker(), true, JSON.stringify(v));
      assert.equal(role.isLead(), false);
    }
    process.env.GHORC_ROLE = ' Lead';
    assert.equal(role.isLead(), true);
    delete process.env.GHORC_ROLE;
    assert.equal(role.role(), '');
  } finally {
    if (saved === undefined) delete process.env.GHORC_ROLE;
    else process.env.GHORC_ROLE = saved;
  }
  const cwd = tmpProject({ heavyCommands: [] });
  const hv = (env) => runScript('heavy-check-guard.cjs', { hook_event_name: 'PreToolUse', session_id: sid(), cwd, tool_name: 'Bash', tool_input: { command: 'herdr agent start w1 --kind claude' } }, { env });
  for (const v of ['worker ', 'Worker', 'WORKER']) assert.equal(isDeny(hv({ GHORC_ROLE: v })), !HOOK_BIN, `heavy guard: ${JSON.stringify(v)}`);
  assert.equal(isDeny(hv({ GHORC_ROLE: 'lead' })), false);
  if (HOOK_BIN) {
    // ghorc 2 (O16): GHORC_ROLE means nothing to P3, a daemon attempt is denied; the context-guard half goes with sticky (O3)
    assert.equal(isDeny(hv(AGENT_ENV)), true);
    return;
  }
  // the context guard: a padded "worker " gets the worker reminder, not the lead's deny
  const { cwd: c2, s } = project(9000);
  const env = { GHORC_ROLE: 'Worker ' };
  compact(c2, s, env);
  assert.match(text(call(hook(c2, s, 'UserPromptSubmit'), env)), /Finish the task/);
  assert.equal(agentDenied(c2, s, env), false);
});

test('inFlightBranches: field-initial branch only, no default branch, sub-headings stay in, CRLF', () => {
  const dir = fs.mkdtempSync(path.join(TEST_TMP, 'state2-'));
  const f = path.join(dir, 'STATE.md');
  const read = (body) => {
    fs.writeFileSync(f, body);
    return cg.inFlightBranches(f);
  };
  assert.deepEqual(read('## in_flight\n- w1 base branch: develop, branch: feat/a\n'), ['feat/a'], 'a qualified branch is not a package branch');
  assert.deepEqual(read('## in_flight\n- base branch: main\n'), [], 'base branch: main');
  assert.deepEqual(read('## in_flight\n- branch: main\n- branch: master\n'), [], 'the default branch is never required');
  assert.deepEqual(read('## in_flight\n- w1 branches: feat/a, feat/b, worktree D:\\p, out: x.md\n'), ['feat/a', 'feat/b'], 'a list ends at the first key');
  assert.deepEqual(read('## in_flight\n### w1\n- branch: feat/sub\n### w2\n- branch: "feat/q"\n- **branch:** **feat/r**\n'), ['feat/sub', 'feat/q', 'feat/r']);
  assert.deepEqual(read('## in_flight\n#### w1\n- branch: feat/deep\n## Next\n- branch: feat/other\n'), ['feat/deep'], 'a same-level heading ends the section');
  assert.deepEqual(read('### in_flight\n- branch: feat/x\n## Up\n- branch: feat/y\n'), ['feat/x'], 'a higher heading ends it');
  assert.deepEqual(read('## in_flight\r\n- w1, branch: feat/crlf\r\n- w2, `branch: feat/tick`\r\n## Next\r\n'), ['feat/crlf', 'feat/tick'], 'CRLF');
  assert.deepEqual(read('\uFEFF## in_flight\n- branch: feat/bom\n'), ['feat/bom'], 'BOM');
});

test('skills/handoff: the candidate accepts exactly READY seq + 1 together with SENT (no self-contradiction)', () => {
  const skill = fs.readFileSync(path.join(__dirname, '..', 'skills', 'handoff', 'SKILL.md'), 'utf8');
  assert.match(skill, /accepts exactly the `seq` it reported in READY plus 1, together with `status: SENT`/);
  assert.match(skill, /any other `seq`, or `seq` \+ 1 without SENT, is refused/);
  assert.doesNotMatch(skill, /if `seq` moved since READY/);
  assert.match(skill, /State read: <path>, seq=<N>/, 'READY carries the seq it read');
  assert.match(skill, /writes `status: SENT` to the file and STATE \(`seq` \+ 1\)/);
});

// ---- pushGuard fails open ----

// ---- fix round 2 ----

test('N7: SKILL.md states the sticky qualifier, exit 2 / cannot tell and the lead role; session-start warns about a roleless sticky session', () => {
  const skill = fs.readFileSync(path.join(__dirname, '..', 'skills', 'handoff', 'SKILL.md'), 'utf8');
  assert.match(skill, /With `handoff\.stickyOnCompact` and a proven lead, Stop blocks you until/);
  assert.match(skill, /at most 2 blocks, released once STATE is newer/);
  assert.match(skill, /Exit 2 .*"cannot tell"/);
  assert.doesNotMatch(skill, /optional, a plain main session is the lead\)/);
  assert.match(skill, /created with `--env GHORC_ROLE=lead`/);
  const startWith = (cfg, role) =>
    runScript('session-start.cjs', { hook_event_name: 'SessionStart', session_id: sid(), cwd: tmpProject(cfg) }, { env: { GHORC_NO_AUTOSTART: '1', ...(role ? { GHORC_ROLE: role } : {}) } }).out;
  assert.match(startWith(STICKY), /stickyOnCompact is on, but GHORC_ROLE is not set.*applies only to a proven lead.*otherwise set GHORC_ROLE=lead/);
  assert.doesNotMatch(startWith(STICKY, 'lead'), /enforced only/);
  assert.doesNotMatch(startWith({}), /enforced only/);
});

test('statusline prints the role through the helper: trimmed and lowercased', () => {
  const run = (role) => runScript('statusline.cjs', { session_id: sid(), cwd: tmpProject({}), context_window: { used_percentage: 5 } }, { env: { GHORC_ROLE: role, NO_COLOR: '1' } }).out;
  assert.match(run(' Worker '), /│ worker │/);
  assert.doesNotMatch(run('   '), /│ {2}│/);
});
