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

test('the interlocutor is a worker and never a lead', () => {
  const env = { GHORC_ROLE: 'interlocutor' };
  assert.equal(isInterlocutor({ env }), true);
  assert.equal(isWorker({ env }), true);
  assert.equal(isLead({ env }), false);
  const exec = () => assert.fail('the terminal is not asked');
  assert.equal(provenLead({ env, exec }), false);
});
