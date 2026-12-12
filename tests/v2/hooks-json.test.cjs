'use strict';
// ghorc 2, work H4 (docs/v2/hooks-plan.md, section 2): hooks/hooks.json of plugin 2.0 - 7 entries in exec form, one run per event,
// onFailure "block" on PreToolUse only, timeout 10. Replaces the 1.1.x registration cases (context-guard 365, git-guard 147, v040 127).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const doc = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'hooks', 'hooks.json'), 'utf8'));
const EVENTS = ['PreToolUse', 'SessionStart', 'PermissionRequest', 'Notification', 'Stop', 'StopFailure', 'SessionEnd'];

test('hooks.json 2.0: seven events, one registration each, no matcher', () => {
  assert.deepEqual(Object.keys(doc.hooks).sort(), [...EVENTS].sort());
  for (const e of EVENTS) {
    assert.equal(doc.hooks[e].length, 1, e);
    assert.equal(doc.hooks[e][0].matcher, undefined, `${e}: every tool and notification reaches the binary`);
    assert.equal(doc.hooks[e][0].hooks.length, 1, e);
  }
});

test('hooks.json 2.0: exec form without a shell, the event name in args, timeout 10', () => {
  for (const e of EVENTS) {
    const h = doc.hooks[e][0].hooks[0];
    assert.equal(h.type, 'command');
    assert.equal(h.command, '${CLAUDE_PLUGIN_ROOT}/bin/ghorc.exe');
    assert.deepEqual(h.args, ['hook', e]);
    assert.equal(h.timeout, 10);
  }
});

test('hooks.json 2.0: onFailure "block" on PreToolUse only', () => {
  for (const e of EVENTS) assert.equal(doc.hooks[e][0].hooks[0].onFailure, e === 'PreToolUse' ? 'block' : undefined, e);
});

test('hooks.json 2.0: no 1.1.x script is registered', () => {
  assert.doesNotMatch(JSON.stringify(doc), /scripts\/|\.cjs|node /);
});
