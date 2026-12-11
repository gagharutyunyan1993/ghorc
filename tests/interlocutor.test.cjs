'use strict';
// The interlocutor role (GHORC_ROLE=interlocutor): a worker for every hook, with one exception in heavy-check-guard.cjs, a
// single herdr pane run|send-keys|send-text command.
const test = require('node:test');
const assert = require('node:assert');
const { runScript, isDeny, tmpProject, sid } = require('./helpers.cjs');
const { isPaneSend } = require('../scripts/lib/cmd.cjs');
const { isWorker, isLead, isInterlocutor, provenLead } = require('../scripts/lib/role.cjs');

const CFG = { heavyCommands: ['^make\\s+full'] };
const guard = (cwd, command, { role = 'interlocutor', agent_id, tool = 'Bash' } = {}) =>
  isDeny(
    runScript(
      'heavy-check-guard.cjs',
      { hook_event_name: 'PreToolUse', session_id: sid(), cwd, agent_id, tool_name: tool, tool_input: { command } },
      { env: { GHORC_ROLE: role } },
    ),
  );

const SENDS = [
  'herdr pane run w1:p2 "report ready; see a | b & c (1) > 2 #3"',
  "herdr pane send-text w1:p2 'literal $(x) `y`'",
  'herdr pane send-keys w1:p2 enter',
  'herdr pane run w1:p2 "first line\nsecond line"',
  'herdr pane run w1:p2 "say \\"hi\\" for \\$5"',
];

test('interlocutor: a single pane send is allowed, a worker gets the same command denied', () => {
  const cwd = tmpProject(CFG);
  for (const c of SENDS.slice(0, 3)) {
    assert.equal(guard(cwd, c), false, c);
    assert.equal(guard(cwd, c, { role: 'worker' }), true, c);
  }
  assert.equal(guard(cwd, 'herdr pane run w1:p2 hi', { tool: 'PowerShell' }), false);
  assert.equal(guard(cwd, 'herdr pane run w1:p2 hi', { role: ' Interlocutor ' }), false);
});

test('interlocutor: everything else a worker may not do stays denied', () => {
  const cwd = tmpProject(CFG);
  const denied = [
    'make full',
    'claude -p hi',
    'herdr agent start x-implementer --kind claude',
    'herdr agent prompt x hi',
    'herdr tab create --label x',
    'hc run claude',
    'hc send t1 hi',
    'herdr pane run p x; claude -p hi',
    'herdr pane run p x && claude -p hi',
    'herdr pane run p x | claude -p hi',
    'herdr pane run p x\nclaude -p hi',
    'herdr pane run p "$(claude -p hi)"',
    'herdr pane run p "`claude -p hi`"',
    'claude -p hi; herdr pane run p x',
    'bash -c "herdr pane run p x; claude -p hi"',
  ];
  for (const c of denied) assert.equal(guard(cwd, c), true, c);
});

test('interlocutor: its subagents get no exception', () => {
  const cwd = tmpProject(CFG);
  assert.equal(guard(cwd, 'herdr pane run p x', { agent_id: 'ag1' }), true);
});

test('isPaneSend: bash forms', () => {
  for (const c of SENDS) assert.equal(isPaneSend(c), true, c);
  const no = [
    'herdr pane list',
    'herdr agent send-keys p x',
    'MSYS=1 herdr pane run p x',
    'herdr pane run p x > out.txt',
    'herdr pane run p <(claude)',
    'herdr pane run p x & claude',
    'herdr pane run p "unfinished',
    'herdr pane run p x #"\nclaude -p hi #"',
    "herdr pane run p $'\\''; claude -p hi #'",
    'herdr pane run p "${ claude; }"',
    'herdr pane run p x \\\r\nclaude',
  ];
  for (const c of no) assert.equal(isPaneSend(c), false, JSON.stringify(c));
});

test('isPaneSend: PowerShell quoting', () => {
  const ps = (c) => isPaneSend(c, { powershell: true });
  assert.equal(ps('herdr pane run p "a; b `" c `$(d)"'), true);
  assert.equal(ps("herdr pane run p 'it''s; fine'"), true);
  assert.equal(ps('herdr pane run p “a; b”'), true);
  const no = [
    'herdr pane run p "a\\"; claude -p hi; \\"b"', // a backslash escapes nothing here
    'herdr pane run p "x”; claude -p hi; “y"', // a typographic quote ends the string
    'herdr pane run p (claude -p hi)',
    'herdr pane run p @{a=1}',
    'herdr pane run p "$(claude -p hi)"',
    'herdr pane run p @"\nx\n"@',
    'herdr pane run p --% "x" | claude',
    'herdr pane run p x `\nclaude',
  ];
  for (const c of no) assert.equal(ps(c), false, JSON.stringify(c));
});

test('the interlocutor is a worker and never a lead', () => {
  const env = { GHORC_ROLE: 'interlocutor' };
  assert.equal(isInterlocutor({ env }), true);
  assert.equal(isWorker({ env }), true);
  assert.equal(isLead({ env }), false);
  const exec = () => assert.fail('the terminal is not asked');
  assert.equal(provenLead({ env, exec }), false);
});
