'use strict';
// ghorc 2, work H1 (docs/v2/hooks-plan.md 1.1, 4, F5, F11): the config lookup, the denial log and the rule tag through the
// binary. P6 is the observable rule of H1, so review1:96/105 (config lookup through P4) are mirrored here with an Agent call.
// Runs only with GHORC_HOOK_BIN set.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { runScript, isDeny, tmpProject, bareProject, sid, TEST_TMP, HOOK_BIN } = require('../helpers.cjs');

const skip = HOOK_BIN ? false : 'GHORC_HOOK_BIN is not set';
const agent = (cwd, extra = {}) => ({ hook_event_name: 'PreToolUse', session_id: sid(), cwd, tool_name: 'Agent', tool_input: { subagent_type: 'Explore' }, ...extra });
const p6 = (input, env) => runScript('agent-guard.cjs', input, { env });

test('config lookup: a project subdirectory walks up to the git root, and stops there', { skip }, () => {
  const root = tmpProject({});
  fs.mkdirSync(path.join(root, '.git'));
  const sub = path.join(root, 'a', 'b');
  fs.mkdirSync(sub, { recursive: true });
  assert.ok(isDeny(p6(agent(sub))));
  const inner = path.join(root, 'inner');
  fs.mkdirSync(path.join(inner, '.git'), { recursive: true });
  assert.equal(p6(agent(inner)).out, '', 'a nested checkout without a config is not the project');
});

test('config lookup: CLAUDE_PROJECT_DIR comes first, without it cwd', { skip }, () => {
  const off = tmpProject({ agentGuard: { enabled: false } });
  const on = tmpProject({});
  assert.equal(p6(agent(on), { CLAUDE_PROJECT_DIR: off }).out, '');
  assert.ok(isDeny(p6(agent(off), { CLAUDE_PROJECT_DIR: on })));
  assert.equal(p6(agent(off)).out, '');
  assert.equal(p6(agent(bareProject())).out, '', 'no config: empty');
});

test('a deny goes to denials.log with the 1.1.x script name and no tag; the out keeps the tag', { skip }, () => {
  const cwd = tmpProject({});
  const s = sid();
  const r = spawnSync(HOOK_BIN, ['hook', 'PreToolUse'], { input: JSON.stringify(agent(cwd, { session_id: s })), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '', GHORC_TMP: TEST_TMP, GHORC_HOOK_RULE_TAG: '1' } });
  assert.equal(r.status, 0);
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason, /^\[P6\] the built-in Explore agent/);
  const log = fs.readFileSync(path.join(TEST_TMP, 'denials.log'), 'utf8');
  assert.match(log, new RegExp(`^\\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z ${s.slice(0, 8)} agent-guard the built-in Explore agent`, 'm'));
  const plain = spawnSync(HOOK_BIN, ['hook', 'PreToolUse'], { input: JSON.stringify(agent(cwd)), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '', GHORC_TMP: TEST_TMP, GHORC_HOOK_RULE_TAG: '' } });
  assert.match(JSON.parse(plain.stdout).hookSpecificOutput.permissionDecisionReason, /^the built-in Explore agent/, 'no tag without the variable');
});

test('a foreign rule tag fails the call in runScript', { skip }, () => {
  const r = runScript('git-guard.cjs', agent(tmpProject({})));
  assert.equal(isDeny(r), false);
  assert.match(r.err, /git-guard\.cjs got a deny of rule P6/);
});

test('an invalid config: P6 runs with its default and the reason names the problem', { skip }, () => {
  const cwd = tmpProject({ agentGuard: { enabled: false }, heavyCommands: 'x' });
  const r = p6(agent(cwd));
  assert.ok(isDeny(r));
  assert.match(JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason, /\(config invalid: heavyCommands: expected array, got string\)$/);
});
