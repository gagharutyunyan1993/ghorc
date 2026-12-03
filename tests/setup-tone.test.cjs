'use strict';
// Release 0.17.0, config and setup of the comment guard: the commentTone keys and their validation, the commentGuard user key,
// the features box with its mode answer (project level and user level), the ownGuard item, the status line.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runScript, tmpProject, bareProject } = require('./helpers.cjs');

const ROOT = path.join(__dirname, '..');
const mk = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const rm = (...dirs) => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
const lastJson = (o) => JSON.parse(o.trim().split('\n').pop());
const readCfg = (proj) => JSON.parse(fs.readFileSync(path.join(proj, '.claude', 'ghorc.json'), 'utf8'));
const BLANK = { GHORC_USER_FILE: '', GHORC_DENYLIST_FILE: '', GHORC_OWNER: '', GHORC_COMMENT_GUARD: '', CLAUDE_PROJECT_DIR: '' };

function setup(home, proj, args, stdin = '', env = {}) {
  return runScript('setup.cjs', stdin, { args: [...args, '--cwd', proj], env: { ...BLANK, GHORC_HOME: home, ...env } });
}
const answer = (home, proj, body, env) => setup(home, proj, ['--interview', 'features', '--answers-stdin'], typeof body === 'string' ? body : JSON.stringify(body), env);
const item = (home, proj, id, env) => lastJson(setup(home, proj, ['--check'], '', env).out).items.find((i) => i.id === id);
const userFileOf = (home) => path.join(home, '.ghorc', 'user.json');
const readUser = (home) => JSON.parse(fs.readFileSync(userFileOf(home), 'utf8'));
const statusLines = (home, proj, env) => setup(home, proj, ['--check', '--status'], '', env).out.split('\n').filter((l) => l.startsWith('status: comment guard'));

test('defaults.json carries commentTone { enabled: false, mode: "" }; the project template stays at six keys', () => {
  const d = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'defaults.json'), 'utf8'));
  assert.deepEqual(d.commentTone, { enabled: false, mode: '' });
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(path.join(ROOT, 'templates', 'ghorc.json'), 'utf8'))).filter((k) => !k.startsWith('_')).length, 6);
});

test('validate: commentTone.mode takes "", observe, enforce; a wrong value or type is reported and never fatal', () => {
  const { checkFile } = require('../scripts/lib/validate.cjs');
  const dir = mk('ghorc-st-val-');
  try {
    const run = (commentTone) => {
      const f = path.join(dir, 'ghorc.json');
      fs.writeFileSync(f, JSON.stringify({ commentTone }));
      return checkFile(f);
    };
    for (const ok of [{}, { enabled: true, mode: 'observe' }, { enabled: false, mode: 'enforce' }, { enabled: true, mode: '' }]) {
      assert.deepEqual(run(ok).problems, [], JSON.stringify(ok));
    }
    for (const [bad, re] of [
      [{ mode: 'off' }, /^commentTone\.mode: must be/],
      [{ mode: 'ENFORCE' }, /^commentTone\.mode: must be/],
      [{ mode: 1 }, /^commentTone\.mode: expected string/],
      [{ enabled: 'yes' }, /^commentTone\.enabled: expected boolean/],
      [{ enabled: true, extra: 1 }, /^unknown key: commentTone\.extra/],
      ['observe', /^commentTone: expected object/],
    ]) {
      const r = run(bad);
      assert.equal(r.problems.length, 1, JSON.stringify(bad) + JSON.stringify(r.problems));
      assert.match(r.problems[0], re);
      assert.deepEqual(r.fatal, [], `${JSON.stringify(bad)}: a typo must not make a guard deny everything`);
    }
  } finally {
    rm(dir);
  }
});

test('user-prefs: commentGuard takes off, observe, enforce through set/get and keeps the other keys', () => {
  const home = mk('ghorc-st-home-');
  try {
    const prefs = (...args) => runScript('user-prefs.cjs', '', { args, env: { ...BLANK, GHORC_HOME: home } });
    assert.equal(prefs('get', 'commentGuard').out, '', 'unset prints nothing');
    assert.equal(prefs('set', 'publicRemotes', '["example.test/org"]').code, 0);
    for (const m of ['observe', 'enforce', 'off']) {
      const r = prefs('set', 'commentGuard', JSON.stringify(m));
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, new RegExp(`commentGuard: ${m}$`, 'm'));
      assert.equal(prefs('get', 'commentGuard').out, JSON.stringify(m) + '\n');
    }
    assert.deepEqual(readUser(home), { publicRemotes: ['example.test/org'], commentGuard: 'off' });
    for (const bad of ['"on"', '"Enforce"', '""', 'true', '["enforce"]', 'null']) {
      const r = prefs('set', 'commentGuard', bad);
      assert.equal(r.code, 1, bad);
      assert.match(r.err, /commentGuard must be one of/, bad);
    }
    assert.equal(readUser(home).commentGuard, 'off', 'refusals write nothing');
    const lib = require('../scripts/user-prefs.cjs');
    assert.equal(lib.validate('commentGuard', 'enforce'), 'enforce');
    assert.ok(lib.KEYS.includes('commentGuard'));
  } finally {
    rm(home);
  }
});

test('features, project level: the guard box is unchecked by default; checked it needs commentToneMode and writes both keys', () => {
  const home = mk('ghorc-st-home-');
  const proj = tmpProject();
  try {
    const box = lastJson(setup(home, proj, ['--interview', 'features']).out).boxes.find((b) => b.id === 'commentTone');
    assert.deepEqual(box, { id: 'commentTone', label: 'comment-tone guard', key: 'commentTone.enabled', checked: false, mode: '' });
    const r = answer(home, proj, { checked: ['methods', 'commentTone'], commentToneMode: 'enforce' });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /commentTone\.enabled = true/);
    assert.match(r.out, /commentTone\.mode = "enforce"/);
    assert.deepEqual(readCfg(proj).commentTone, { enabled: true, mode: 'enforce' });
    const again = lastJson(setup(home, proj, ['--interview', 'features']).out).boxes.find((b) => b.id === 'commentTone');
    assert.equal(again.checked, true);
    assert.equal(again.mode, 'enforce');
    assert.ok(!fs.existsSync(userFileOf(home)), 'a project answer never writes the user file');
    const off = answer(home, proj, { checked: ['methods'] });
    assert.equal(off.code, 0, off.out);
    assert.deepEqual(readCfg(proj).commentTone, { enabled: false, mode: '' }, 'unchecked writes enabled false and an empty mode');
    assert.equal(item(home, proj, 'features').ok, true);
  } finally {
    rm(home, proj);
  }
});

test('features: a checked guard box without a valid mode is refused and writes nothing; a mode without the box is refused', () => {
  const home = mk('ghorc-st-home-');
  const proj = tmpProject();
  try {
    const before = fs.readFileSync(path.join(proj, '.claude', 'ghorc.json'), 'utf8');
    for (const body of [
      { checked: ['commentTone'] },
      { checked: ['commentTone'], commentToneMode: '' },
      { checked: ['commentTone'], commentToneMode: 'off' },
      { checked: ['commentTone'], commentToneMode: 'on' },
      { checked: ['commentTone'], commentToneMode: 'ENFORCE' },
      { checked: ['commentTone'], commentToneMode: 1 },
      { checked: ['methods'], commentToneMode: 'observe' },
      { checked: ['methods'], commentToneMode: 'off' },
    ]) {
      const r = answer(home, proj, body);
      assert.equal(r.code, 1, JSON.stringify(body));
      assert.match(r.out, /commentToneMode/, JSON.stringify(body));
    }
    assert.equal(fs.readFileSync(path.join(proj, '.claude', 'ghorc.json'), 'utf8'), before);
    assert.ok(!fs.existsSync(userFileOf(home)));
  } finally {
    rm(home, proj);
  }
});

test('features, user level: with no project file only the guard box is offered and the answer goes to commentGuard', () => {
  const home = mk('ghorc-st-home-');
  const bare = bareProject();
  try {
    const s = lastJson(setup(home, bare, ['--interview', 'features']).out);
    assert.equal(s.project, false);
    assert.deepEqual(s.boxes.map((b) => [b.id, b.key, b.level, b.checked]), [['commentTone', 'commentGuard', 'user', false]]);
    const r = answer(home, bare, { checked: ['commentTone'], commentToneMode: 'observe' });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /commentGuard: observe/);
    assert.deepEqual(readUser(home), { commentGuard: 'observe' });
    assert.ok(!fs.existsSync(path.join(bare, '.claude', 'ghorc.json')), 'the answers never opt a project in');
    const box = lastJson(setup(home, bare, ['--interview', 'features']).out).boxes[0];
    assert.equal(box.checked, true);
    assert.equal(box.mode, 'observe');
    assert.equal(answer(home, bare, { checked: ['commentTone'], commentToneMode: 'enforce' }).code, 0);
    assert.equal(readUser(home).commentGuard, 'enforce');
    assert.equal(answer(home, bare, { checked: [] }).code, 0);
    assert.equal(readUser(home).commentGuard, 'off', 'unchecked is off');
    assert.equal(answer(home, bare, { checked: [], commentToneMode: 'off' }).code, 0);
    for (const body of [{ checked: ['commentTone'] }, { checked: ['commentTone'], commentToneMode: 'off' }, { checked: ['methods'] }, { checked: [], commentToneMode: 'enforce' }]) {
      assert.equal(answer(home, bare, body).code, 1, JSON.stringify(body));
    }
    assert.equal(readUser(home).commentGuard, 'off', 'refusals write nothing');
  } finally {
    rm(home, bare);
  }
});

test('features item: ok needs methods.enabled and commentTone.enabled; the interview userPrefs also takes commentGuard', () => {
  const home = mk('ghorc-st-home-');
  const proj = tmpProject({ methods: { enabled: true } });
  try {
    const f = item(home, proj, 'features');
    assert.equal(f.ok, false, 'methods chosen but the guard box is not');
    assert.match(f.current, /^decision methods on; comment-tone guard not chosen/);
    assert.equal(answer(home, proj, { checked: ['methods'] }).code, 0);
    assert.equal(item(home, proj, 'features').ok, true);
    const r = setup(home, proj, ['--interview', 'userPrefs', '--answers-stdin'], '{"commentGuard": "enforce"}');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /commentGuard: enforce/);
    assert.deepEqual(readUser(home), { commentGuard: 'enforce' });
    const up = item(home, proj, 'userPrefs');
    assert.equal(up.current, 'not set; commentGuard enforce');
    assert.equal(up.ok, true, 'off-owner nothing is asked');
    const screen = lastJson(setup(home, proj, ['--interview', 'userPrefs']).out);
    assert.deepEqual(screen.keys.find((k) => k.key === 'commentGuard'), { key: 'commentGuard', question: 'Comment guard mode for every project of this user (off, observe or enforce)', set: true, value: 'enforce' });
    for (const body of ['{"commentGuard": "on"}', '{"commentGuard": "observe", "x": 1}', '{"commentGuard": "observe", "publicRemotes": "x"}']) {
      assert.equal(setup(home, proj, ['--interview', 'userPrefs', '--answers-stdin'], body).code, 1, body);
    }
    assert.deepEqual(readUser(home), { commentGuard: 'enforce' }, 'a partly wrong answer writes nothing');
  } finally {
    rm(home, proj);
  }
});

test('ownGuard: ok and not applicable off-owner; for the owner it warns below enforce and follows the precedence of tone-mode', () => {
  const home = mk('ghorc-st-home-');
  const proj = tmpProject();
  try {
    const off = item(home, proj, 'ownGuard');
    assert.equal(off.ok, true);
    assert.equal(off.warn, true);
    assert.equal(off.ownerOnly, true);
    assert.equal(off.applicable, false);
    assert.equal(off.current, 'not checked (GHORC_OWNER is not 1)');
    const owner = { GHORC_OWNER: '1' };
    let g = item(home, proj, 'ownGuard', owner);
    assert.equal(g.ok, false);
    assert.equal(g.current, 'off (default)');
    assert.match(g.recommended, /\/ghorc:setup/);
    assert.match(setup(home, proj, ['--check'], '', owner).out, /^WARN +ownGuard \[global\]/m);
    assert.equal(setup(home, proj, ['--check'], '', { GHORC_OWNER: 'yes' }).out.includes('WARN   ownGuard'), false, 'only GHORC_OWNER=1 turns the gate on');
    assert.equal(answer(home, proj, { checked: ['commentTone'], commentToneMode: 'observe' }).code, 0);
    g = item(home, proj, 'ownGuard', owner);
    assert.equal(g.ok, false);
    assert.equal(g.current, 'observe (project)');
    assert.equal(runScript('user-prefs.cjs', '', { args: ['set', 'commentGuard', '"enforce"'], env: { ...BLANK, GHORC_HOME: home } }).code, 0);
    g = item(home, proj, 'ownGuard', owner);
    assert.equal(g.ok, true);
    assert.equal(g.current, 'enforce (user)');
    g = item(home, proj, 'ownGuard', { ...owner, GHORC_COMMENT_GUARD: 'off' });
    assert.equal(g.ok, false, 'the env switch lowers it');
    assert.equal(g.current, 'off (env)');
    g = item(home, proj, 'ownGuard', { ...owner, GHORC_COMMENT_GUARD: 'bogus' });
    assert.equal(g.ok, false);
    assert.match(g.current, /^off \(env\); GHORC_COMMENT_GUARD has an invalid value/);
    assert.ok(!g.current.includes('bogus'));
  } finally {
    rm(home, proj);
  }
});

test('--apply all skips ownGuard and the guard keys; naming ownGuard is refused and writes nothing', () => {
  const home = mk('ghorc-st-home-');
  const proj = tmpProject();
  try {
    assert.equal(setup(home, proj, ['--apply', 'all']).code, 0);
    assert.equal(readCfg(proj).commentTone, undefined, 'all never writes the guard keys');
    assert.ok(!fs.existsSync(userFileOf(home)));
    const r = setup(home, proj, ['--apply', 'ownGuard']);
    assert.equal(r.code, 1);
    assert.match(r.out, /ownGuard has no apply/);
    assert.ok(!fs.existsSync(userFileOf(home)));
    const all = lastJson(setup(home, proj, ['--check']).out).items;
    assert.equal(all.length, 32);
    assert.equal(all.find((i) => i.id === 'ownGuard').warn, true);
  } finally {
    rm(home, proj);
  }
});

test('the status block prints "comment guard: <mode> (<source>)" and the warning of an invalid env value', () => {
  const home = mk('ghorc-st-home-');
  const proj = tmpProject();
  const bare = bareProject();
  try {
    assert.deepEqual(statusLines(home, proj), ['status: comment guard: off (default)']);
    assert.equal(answer(home, proj, { checked: ['commentTone'], commentToneMode: 'observe' }).code, 0);
    assert.deepEqual(statusLines(home, proj), ['status: comment guard: observe (project)']);
    assert.equal(runScript('user-prefs.cjs', '', { args: ['set', 'commentGuard', '"enforce"'], env: { ...BLANK, GHORC_HOME: home } }).code, 0);
    assert.deepEqual(statusLines(home, proj), ['status: comment guard: enforce (user)']);
    assert.deepEqual(statusLines(home, bare), ['status: comment guard: enforce (user)'], 'no project file: the user level still counts');
    assert.deepEqual(statusLines(home, proj, { GHORC_COMMENT_GUARD: 'OFF' }), ['status: comment guard: off (env)']);
    const bad = statusLines(home, proj, { GHORC_COMMENT_GUARD: 'nope' });
    assert.equal(bad[0], 'status: comment guard: off (env)');
    assert.match(bad[1], /^status: comment guard warning: GHORC_COMMENT_GUARD has an invalid value/);
    assert.equal(bad.length, 2);
  } finally {
    rm(home, proj, bare);
  }
});

test('status and ownGuard find the project file the way the guard does: a linked worktree reads the main checkout', (t) => {
  const { spawnSync } = require('node:child_process');
  const home = mk('ghorc-st-home-');
  const main = mk('ghorc-st-main-');
  const wt = path.join(mk('ghorc-st-wtbase-'), 'wt');
  t.after(() => rm(home, main, path.dirname(wt)));
  const git = (...args) => spawnSync('git', ['-c', 'user.email=t@example.test', '-c', 'user.name=t', '-C', main, ...args], { encoding: 'utf8' });
  if (git('init', '-q').status !== 0) return t.skip('git is not available');
  assert.equal(git('commit', '-q', '--allow-empty', '-m', 'init').status, 0);
  assert.equal(git('worktree', 'add', '-q', wt).status, 0);
  // the project file lives only in the main checkout, untracked (the normal case for an excluded local file)
  fs.mkdirSync(path.join(main, '.claude'));
  fs.writeFileSync(path.join(main, '.claude', 'ghorc.json'), JSON.stringify({ commentTone: { enabled: true, mode: 'enforce' } }));
  assert.ok(!fs.existsSync(path.join(wt, '.claude', 'ghorc.json')));
  const owner = { GHORC_OWNER: '1' };
  assert.deepEqual(statusLines(home, main), ['status: comment guard: enforce (project)']);
  assert.deepEqual(statusLines(home, wt), ['status: comment guard: enforce (project)'], 'the linked worktree shows what the guard acts on');
  const g = item(home, wt, 'ownGuard', owner);
  assert.equal(g.current, 'enforce (project)');
  assert.equal(g.ok, true);
  // and the guard itself agrees
  const call = runScript('comment-guard.cjs', { session_id: 's1', cwd: wt, tool_name: 'mcp__gitlab__create_note', tool_input: { body: 'This is wrong and obviously broken.' } }, { cwd: wt, env: { ...BLANK, GHORC_HOME: home, GHORC_TMP: mk('ghorc-st-tmp-') } });
  assert.match(call.out, /"permissionDecision":"deny"/);
});

test('a user value in another case (ENFORCE) is unknown and the status line and ownGuard say so', (t) => {
  const home = mk('ghorc-st-home-');
  const proj = tmpProject();
  t.after(() => rm(home, proj));
  fs.mkdirSync(path.dirname(userFileOf(home)), { recursive: true });
  fs.writeFileSync(userFileOf(home), JSON.stringify({ commentGuard: 'ENFORCE' }));
  const lines = statusLines(home, proj);
  assert.equal(lines[0], 'status: comment guard: off (default)');
  assert.match(lines[1], /^status: comment guard warning: commentGuard in the user file/);
  assert.ok(!lines[1].includes('ENFORCE'));
  assert.equal(lines.length, 2);
  const g = item(home, proj, 'ownGuard', { GHORC_OWNER: '1' });
  assert.equal(g.ok, false);
  assert.match(g.current, /^off \(default\); commentGuard in the user file/);
});

test('the skills name the guard box, the mode answer, ownGuard and the status line; the status skill keeps its cap', () => {
  const setupSkill = fs.readFileSync(path.join(ROOT, 'skills', 'setup', 'SKILL.md'), 'utf8');
  for (const word of ['commentTone', 'commentToneMode', 'observe', 'enforce', 'ownGuard', 'commentGuard', 'GHORC_COMMENT_GUARD']) {
    assert.ok(setupSkill.includes(word), `skills/setup/SKILL.md names ${word}`);
  }
  const statusSkill = fs.readFileSync(path.join(ROOT, 'skills', 'status', 'SKILL.md'), 'utf8');
  assert.ok(statusSkill.includes('comment guard:'));
  assert.match(statusSkill, /at most 12 lines/);
  for (const skill of ['setup', 'status']) {
    const d = /^description: (.*)$/m.exec(fs.readFileSync(path.join(ROOT, 'skills', skill, 'SKILL.md'), 'utf8'))[1];
    assert.ok(d.length <= 1536, `${skill} description length ${d.length}`);
  }
});
