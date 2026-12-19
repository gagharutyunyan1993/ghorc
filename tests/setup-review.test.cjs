'use strict';
// Release 0.18.0, setup and status of the review feature: the review box and the reviewLevel answer of the features screen,
// the refusal of a wrong level, and the one status line (project, user and default sources).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { runScript, tmpProject } = require('./helpers.cjs');

const mk = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const rm = (...dirs) => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
const lastJson = (o) => JSON.parse(o.trim().split('\n').pop());
const readCfg = (proj) => JSON.parse(fs.readFileSync(path.join(proj, '.claude', 'ghorc.json'), 'utf8'));
const BLANK = { GHORC_USER_FILE: '', GHORC_DENYLIST_FILE: '', GHORC_OWNER: '', GHORC_COMMENT_GUARD: '', CLAUDE_PROJECT_DIR: '' };

function setup(home, proj, args, stdin = '', env = {}) {
  return runScript('setup.cjs', stdin, { args: [...args, '--cwd', proj], env: { ...BLANK, GHORC_HOME: home, ...env } });
}
const answer = (home, proj, body) => setup(home, proj, ['--interview', 'features', '--answers-stdin'], typeof body === 'string' ? body : JSON.stringify(body));
const reviewLines = (home, proj, env) => setup(home, proj, ['--check', '--status'], '', env).out.split('\n').filter((l) => /^status: review/.test(l));
const reviewBox = (home, proj) => lastJson(setup(home, proj, ['--interview', 'features']).out).boxes.find((b) => b.id === 'review');
const addOrigin = (proj, url) => {
  spawnSync('git', ['init', '-q'], { cwd: proj });
  spawnSync('git', ['remote', 'add', 'origin', url], { cwd: proj });
};

test('the review box is on the screen, checked (1.1.0: unset means on), with an empty level; the setup keeps 32 items', () => {
  const home = mk('ghorc-sr-home-');
  const proj = tmpProject();
  try {
    assert.deepEqual(reviewBox(home, proj), { id: 'review', label: 'MR review (/ghorc:mr-review)', key: 'review.enabled', checked: true, level: '' });
    assert.equal(lastJson(setup(home, proj, ['--check']).out).items.length, 32);
    assert.deepEqual(readCfg(proj), { thresholds: { ctxPrepare: 120000, ctxHandoff: 150000 } }, 'the screen writes nothing');
  } finally {
    rm(home, proj);
  }
});

test('answers: the box on with a level writes both keys; off writes false and leaves the level; no level leaves the key alone', () => {
  const home = mk('ghorc-sr-home-');
  const proj = tmpProject();
  try {
    const on = answer(home, proj, { checked: ['methods', 'review'], reviewLevel: 'xhigh' });
    assert.equal(on.code, 0, on.out + on.err);
    assert.equal(readCfg(proj).review.enabled, true);
    assert.equal(readCfg(proj).review.level, 'xhigh');
    assert.match(on.out, /review\.enabled = true/);
    assert.match(on.out, /review\.level = "xhigh"/);
    assert.deepEqual(reviewBox(home, proj), { id: 'review', label: 'MR review (/ghorc:mr-review)', key: 'review.enabled', checked: true, level: 'xhigh' });
    const noLevel = answer(home, proj, { checked: ['review'] });
    assert.equal(noLevel.code, 0, noLevel.out + noLevel.err);
    assert.equal(readCfg(proj).review.enabled, true);
    assert.equal(readCfg(proj).review.level, 'xhigh', 'an answer without reviewLevel does not touch the level');
    const off = answer(home, proj, { checked: [] });
    assert.equal(off.code, 0, off.out + off.err);
    assert.equal(readCfg(proj).review.enabled, false);
    assert.equal(readCfg(proj).review.level, 'xhigh');
  } finally {
    rm(home, proj);
  }
});

test('answers: a first answer without the review box writes review.enabled false and no level', () => {
  const home = mk('ghorc-sr-home-');
  const proj = tmpProject();
  try {
    assert.equal(answer(home, proj, { checked: ['methods'] }).code, 0);
    assert.equal(readCfg(proj).review.enabled, false);
    assert.equal(Object.hasOwn(readCfg(proj).review, 'level'), false);
  } finally {
    rm(home, proj);
  }
});

test('answers: a wrong level, a level without the box, or a null level is refused and nothing is written', () => {
  const home = mk('ghorc-sr-home-');
  const proj = tmpProject();
  const before = fs.readFileSync(path.join(proj, '.claude', 'ghorc.json'), 'utf8');
  try {
    for (const body of [
      { checked: ['review'], reviewLevel: 'ultra' },
      { checked: ['review'], reviewLevel: 'High' },
      { checked: ['review'], reviewLevel: '' },
      { checked: ['review'], reviewLevel: null },
      { checked: ['review'], reviewLevel: 3 },
      { checked: ['methods'], reviewLevel: 'high' },
    ]) {
      const r = answer(home, proj, body);
      assert.notEqual(r.code, 0, JSON.stringify(body));
      assert.match(r.err + r.out, /reviewLevel/, JSON.stringify(body));
      assert.equal(fs.readFileSync(path.join(proj, '.claude', 'ghorc.json'), 'utf8'), before, 'nothing written for ' + JSON.stringify(body));
    }
  } finally {
    rm(home, proj);
  }
});

test('without a project file the review box is not offered and a review answer is refused', () => {
  const home = mk('ghorc-sr-home-');
  const bare = tmpProject(null);
  try {
    const screen = lastJson(setup(home, bare, ['--interview', 'features']).out);
    assert.equal(screen.project, false);
    assert.equal(screen.boxes.some((b) => b.id === 'review'), false);
    const r = answer(home, bare, { checked: ['review'], reviewLevel: 'high' });
    assert.notEqual(r.code, 0);
    assert.equal(fs.existsSync(path.join(bare, '.claude', 'ghorc.json')), false);
  } finally {
    rm(home, bare);
  }
});

test('the features item stays a warning until review.enabled is chosen too', () => {
  const home = mk('ghorc-sr-home-');
  const proj = tmpProject({ methods: { enabled: true }, commentTone: { enabled: false, mode: '' } });
  try {
    const feat = () => lastJson(setup(home, proj, ['--check']).out).items.find((i) => i.id === 'features');
    assert.equal(feat().ok, false);
    assert.match(feat().current, /MR review not chosen \(on\)$/);
    assert.equal(answer(home, proj, { checked: ['methods'] }).code, 0);
    assert.equal(feat().ok, true);
    assert.match(feat().current, /MR review off$/);
  } finally {
    rm(home, proj);
  }
});

test('status: exactly one review line; default source with no keys', () => {
  const home = mk('ghorc-sr-home-');
  const proj = tmpProject();
  try {
    assert.deepEqual(reviewLines(home, proj), ['status: review: enabled (level medium, default)']);
    assert.equal(setup(home, proj, ['--check', '--status']).out.includes('status: feature review'), false, 'no second line for the box');
  } finally {
    rm(home, proj);
  }
});

test('status: project level and enabled flag', () => {
  const home = mk('ghorc-sr-home-');
  const proj = tmpProject({ review: { enabled: true, level: 'medium' } });
  try {
    assert.deepEqual(reviewLines(home, proj), ['status: review: enabled (level medium, project)']);
  } finally {
    rm(home, proj);
  }
});

test('status: the user layer by origin, below the project layer, and a repository without an entry stays on the default', () => {
  const home = mk('ghorc-sr-home-');
  const userFile = path.join(home, 'user-prefs.json');
  fs.writeFileSync(userFile, JSON.stringify({ repos: { 'example.test/team/project': 'low' } }));
  const env = { GHORC_USER_FILE: userFile };
  const proj = tmpProject({ review: { enabled: true } });
  const other = tmpProject({ review: { enabled: true } });
  const both = tmpProject({ review: { enabled: false, level: 'max' } });
  const cred = tmpProject({ review: { enabled: true } });
  try {
    addOrigin(proj, 'https://Example.test/Team/Project.git');
    addOrigin(cred, 'https://user:pw@Example.test/Team/Project.git');
    addOrigin(other, 'https://example.test/team/elsewhere.git');
    addOrigin(both, 'git@example.test:team/project.git');
    assert.deepEqual(reviewLines(home, proj, env), ['status: review: enabled (level low, user)']);
    assert.deepEqual(reviewLines(home, other, env), ['status: review: enabled (level medium, default)']);
    assert.deepEqual(reviewLines(home, both, env), ['status: review: disabled (level max, project)'], 'the project layer wins');
    // an origin that holds credentials is refused: the user layer is not asked, and nothing of the URL is printed
    const refused = reviewLines(home, cred, env);
    assert.equal(refused[0], 'status: review: enabled (level medium, default)');
    assert.match(refused[1], /^status: review warning: the origin remote holds credentials/);
    assert.equal(refused.join('').includes('pw'), false);
  } finally {
    rm(home, proj, other, both, cred);
  }
});

test('status: an invalid level in the project file is a warning line and the next layer answers', () => {
  const home = mk('ghorc-sr-home-');
  const userFile = path.join(home, 'user-prefs.json');
  fs.writeFileSync(userFile, JSON.stringify({ repos: { 'example.test/team/project': 'medium' } }));
  const proj = tmpProject({ review: { enabled: true, level: 'Ultra' } });
  try {
    addOrigin(proj, 'https://example.test/team/project.git');
    const lines = reviewLines(home, proj, { GHORC_USER_FILE: userFile });
    assert.equal(lines[0], 'status: review: enabled (level medium, user)');
    assert.equal(lines.length, 2, lines.join('\n'));
    assert.match(lines[1], /^status: review warning: .*review\.level/);
  } finally {
    rm(home, proj);
  }
});
