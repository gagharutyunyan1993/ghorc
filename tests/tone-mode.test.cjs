'use strict';
// effectiveMode (scripts/lib/tone-mode.cjs): the precedence of the comment guard, every row of the table.
const test = require('node:test');
const assert = require('node:assert/strict');
const { effectiveMode, MODES } = require('../scripts/lib/tone-mode.cjs');

const P = (enabled, mode) => ({ enabled, mode });
const rows = [
  // [name, input, mode, source]
  ['nothing set', {}, 'off', 'default'],
  ['no argument at all', undefined, 'off', 'default'],
  ['empty env is not set', { env: '' }, 'off', 'default'],
  ['whitespace env is not set', { env: '  ' }, 'off', 'default'],
  ['env off', { env: 'off' }, 'off', 'env'],
  ['env OFF (any case)', { env: 'OFF' }, 'off', 'env'],
  ['env off beats user enforce', { env: 'off', user: 'enforce' }, 'off', 'env'],
  ['env off beats project enforce', { env: 'off', project: P(true, 'enforce') }, 'off', 'env'],
  ['user observe', { user: 'observe' }, 'observe', 'user'],
  ['user enforce', { user: 'enforce' }, 'enforce', 'user'],
  ['user off', { user: 'off' }, 'off', 'user'],
  ['user unknown value is nothing', { user: 'maybe' }, 'off', 'default'],
  ['project observe, enabled', { project: P(true, 'observe') }, 'observe', 'project'],
  ['project enforce, enabled', { project: P(true, 'enforce') }, 'enforce', 'project'],
  ['project enabled with empty mode contributes nothing', { project: P(true, '') }, 'off', 'default'],
  ['project enforce but not enabled contributes nothing', { project: P(false, 'enforce') }, 'off', 'default'],
  ['project mode off is not a mode', { project: P(true, 'off') }, 'off', 'default'],
  ['project enabled as a string is not true', { project: P('true', 'enforce') }, 'off', 'default'],
  ['project raises user off', { user: 'off', project: P(true, 'observe') }, 'observe', 'project'],
  ['project raises user observe', { user: 'observe', project: P(true, 'enforce') }, 'enforce', 'project'],
  ['project enabled:false does not lower user enforce', { user: 'enforce', project: P(false, 'observe') }, 'enforce', 'user'],
  ['project observe does not lower user enforce', { user: 'enforce', project: P(true, 'observe') }, 'enforce', 'user'],
  ['project equal to user keeps the user as source', { user: 'observe', project: P(true, 'observe') }, 'observe', 'user'],
  ['project enabled with empty mode does not lower user enforce', { user: 'enforce', project: P(true, '') }, 'enforce', 'user'],
  ['project that is not an object', { project: 'enforce' }, 'off', 'default'],
  ['project null', { project: null }, 'off', 'default'],
];

for (const [name, input, mode, source] of rows) {
  test(`effectiveMode: ${name}`, () => {
    const r = effectiveMode(input);
    assert.equal(r.mode, mode);
    assert.equal(r.source, source);
    assert.equal(r.warning, null);
  });
}

test('effectiveMode: an invalid env value is off, source env, with a warning, and beats everything', () => {
  for (const env of ['on', 'enforce', 'observe', '0', 'false', 'offf']) {
    const r = effectiveMode({ env, user: 'enforce', project: P(true, 'enforce') });
    assert.equal(r.mode, 'off', env);
    assert.equal(r.source, 'env', env);
    assert.match(r.warning, /GHORC_COMMENT_GUARD/, env);
    assert.ok(!r.warning.includes(env === 'off' ? '\0' : `"${env}"`), 'the invalid value is not echoed');
  }
});

test('effectiveMode: source is one of env, user, project, default; MODES is ordered; the call is pure', () => {
  assert.deepEqual(MODES, ['off', 'observe', 'enforce']);
  const input = { env: undefined, user: 'observe', project: P(true, 'enforce') };
  const copy = JSON.stringify(input);
  const a = effectiveMode(input);
  assert.deepEqual(effectiveMode(input), a);
  assert.equal(JSON.stringify(input), copy);
  for (const [, i] of rows) assert.ok(['env', 'user', 'project', 'default'].includes(effectiveMode(i).source));
});

test('effectiveMode: a user value in another case is unknown, with a warning that does not echo it', () => {
  for (const user of ['ENFORCE', 'Observe', ' Off ', 'OFF']) {
    const r = effectiveMode({ user });
    assert.deepEqual([r.mode, r.source], ['off', 'default'], user);
    assert.match(r.warning, /commentGuard in the user file/, user);
    assert.ok(!r.warning.includes(user), 'the value is not echoed');
    const raised = effectiveMode({ user, project: P(true, 'observe') });
    assert.deepEqual([raised.mode, raised.source], ['observe', 'project'], 'a project can still raise it');
    assert.ok(raised.warning, 'and the warning stays');
  }
  for (const user of ['maybe', '', undefined, null, 5]) assert.equal(effectiveMode({ user }).warning, null, String(user));
  assert.equal(effectiveMode({ user: 'enforce' }).warning, null);
  // padded with spaces but in the right case: not read, and a warning that names the spaces
  for (const user of [' off ', 'enforce ', ' observe', '	enforce	']) {
    const r = effectiveMode({ user });
    assert.deepEqual([r.mode, r.source], ['off', 'default'], user);
    assert.match(r.warning, /has spaces around a known mode/, user);
    assert.ok(!r.warning.includes('	'), 'the value is not echoed');
  }
  assert.match(effectiveMode({ user: ' ENFORCE ' }).warning, /another case/, 'a case difference still says case');
  assert.equal(effectiveMode({ env: 'off', user: 'ENFORCE' }).warning, null, 'the env switch decides first');
});

test('projectTone: the commentTone object of the project file as the guard finds it, undefined otherwise', (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { projectTone } = require('../scripts/lib/tone-mode.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-tm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const saved = process.env.CLAUDE_PROJECT_DIR;
  process.env.CLAUDE_PROJECT_DIR = '';
  t.after(() => (saved === undefined ? delete process.env.CLAUDE_PROJECT_DIR : (process.env.CLAUDE_PROJECT_DIR = saved)));
  assert.equal(projectTone(dir), undefined, 'no file');
  fs.mkdirSync(path.join(dir, '.claude'));
  const file = path.join(dir, '.claude', 'ghorc.json');
  fs.writeFileSync(file, JSON.stringify({ commentTone: { enabled: true, mode: 'enforce' } }));
  assert.deepEqual(projectTone(dir), { enabled: true, mode: 'enforce' });
  fs.mkdirSync(path.join(dir, 'sub'));
  assert.deepEqual(projectTone(path.join(dir, 'sub')), { enabled: true, mode: 'enforce' }, 'found from a subdirectory');
  fs.writeFileSync(file, '{ broken');
  assert.equal(projectTone(dir), undefined, 'an unreadable file contributes nothing');
  fs.writeFileSync(file, JSON.stringify({ methods: {} }));
  assert.equal(projectTone(dir), undefined, 'no such key');
});
