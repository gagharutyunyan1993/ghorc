'use strict';
// Release 0.19.0 config: the ticket and project keys of the ticket pipeline, their validation (all fatal except host, repo and the project section type), check-config --get and
// the per-user authorPrefix. Synthetic values only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runScript } = require('./helpers.cjs');
const validate = require('../scripts/lib/validate.cjs');
const prefsLib = require('../scripts/user-prefs.cjs');

const mk = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const rm = (...dirs) => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
const defaults = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'lib', 'defaults.json'), 'utf8'));

function check(cfg) {
  const dir = mk('ghorc-tc-');
  try {
    const f = path.join(dir, 'ghorc.json');
    fs.writeFileSync(f, JSON.stringify(cfg));
    return validate.checkFile(f);
  } finally {
    rm(dir);
  }
}

test('defaults: the ticket and project keys, the 0.18.0 keys kept, and the defaults validate', () => {
  assert.deepEqual(defaults.ticket, { enabled: false, dir: '.claude/ghorc-tickets', small: false });
  assert.deepEqual(defaults.project, {
    host: 'auto',
    repo: '',
    baseBranch: '',
    mrTemplate: '',
    branchPattern: '{author}/{id}-{slug}',
    commitLanguage: 'en',
  });
  assert.equal(defaults.review.maxFixRounds, 2, 'untouched');
  assert.deepEqual(check(defaults).problems, []);
  assert.deepEqual(check({ ticket: { enabled: true, dir: 'work/tickets' }, project: { baseBranch: 'main', commitLanguage: 'de' } }).problems, []);
});

test('ticket.dir: relative, no "..", not under .claude/ghorc-out; every problem is fatal', () => {
  for (const dir of ['.claude/ghorc-tickets', 'tickets', './tickets', 'a/b/c', '.claude/ghorc-outer']) {
    assert.deepEqual(check({ ticket: { dir } }).problems, [], dir);
  }
  for (const dir of ['../x', 'a/../../x', '..\\x', '/abs', 'C:\\abs', 'C:/abs', '', '.', './', '.claude/ghorc-out', '.claude/ghorc-out/t', './.claude//ghorc-out/t', '.CLAUDE\\GHORC-OUT\\t', '.git', '.git/tickets', './.GIT\\t', 'a.', 'a /t', 'tick~1', 'x/PROGRA~2/t', 'x./y']) {
    const r = check({ ticket: { dir } });
    assert.equal(r.problems.length, 1, JSON.stringify(dir));
    assert.match(r.problems[0], /^ticket\.dir: /, dir);
    assert.deepEqual(r.fatal, r.problems, `${JSON.stringify(dir)} is fatal`);
  }
});

test('ticket types, unknown keys and the section itself', () => {
  const en = check({ ticket: { enabled: 'yes' } });
  assert.match(en.problems[0], /^ticket\.enabled: expected boolean/);
  assert.deepEqual(en.fatal, en.problems, 'a type error is fatal');
  const dir = check({ ticket: { dir: 3 } });
  assert.match(dir.problems[0], /^ticket\.dir: expected string/);
  assert.deepEqual(dir.fatal, dir.problems);
  const sec = check({ ticket: 'x' });
  assert.equal(sec.problems.length, 1);
  assert.deepEqual(sec.fatal, sec.problems);
  const unknown = check({ ticket: { nope: 1 } });
  assert.match(unknown.problems[0], /^unknown key: ticket\.nope/);
  assert.deepEqual(unknown.fatal, [], 'an unknown key is never fatal');
});

test('project.branchPattern must contain {slug}; project.commitLanguage is two letters; both fatal', () => {
  for (const branchPattern of ['{slug}', '{author}/{id}-{slug}', 'feature/{slug}-x']) {
    assert.deepEqual(check({ project: { branchPattern } }).problems, [], branchPattern);
  }
  for (const branchPattern of ['', '{author}/{id}', '{SLUG}', 'slug']) {
    const r = check({ project: { branchPattern } });
    assert.equal(r.problems.length, 1, branchPattern);
    assert.match(r.problems[0], /^project\.branchPattern: must contain \{slug\}/);
    assert.deepEqual(r.fatal, r.problems);
  }
  for (const commitLanguage of ['en', 'DE', 'ru']) assert.deepEqual(check({ project: { commitLanguage } }).problems, [], commitLanguage);
  for (const commitLanguage of ['', 'e', 'eng', 'e1', 'en-US', ' en']) {
    const r = check({ project: { commitLanguage } });
    assert.equal(r.problems.length, 1, JSON.stringify(commitLanguage));
    assert.match(r.problems[0], /^project\.commitLanguage: must be two letters/);
    assert.deepEqual(r.fatal, r.problems);
  }
});

test('project.mrTemplate and project.baseBranch are strings; a template path stays inside the project', () => {
  assert.deepEqual(check({ project: { mrTemplate: '.github/pull_request_template.md', baseBranch: 'main' } }).problems, []);
  assert.deepEqual(check({ project: { mrTemplate: '' } }).problems, []);
  for (const mrTemplate of ['../t.md', '/etc/t.md', 'C:\\t.md', 'a/../../t.md']) {
    const r = check({ project: { mrTemplate } });
    assert.equal(r.problems.length, 1, mrTemplate);
    assert.match(r.problems[0], /^project\.mrTemplate: /);
    assert.deepEqual(r.fatal, r.problems);
  }
  for (const key of ['baseBranch', 'mrTemplate', 'branchPattern', 'commitLanguage']) {
    const r = check({ project: { [key]: 7 } });
    assert.match(r.problems[0], new RegExp(`^project\\.${key}: expected string`), key);
    assert.deepEqual(r.fatal, r.problems, `${key} type error is fatal`);
  }
});

test('project.host and project.repo stay reported but not fatal; so does the type of the project section', () => {
  for (const host of ['auto', 'gitlab', 'github']) assert.deepEqual(check({ project: { host } }).problems, [], host);
  const bad = check({ project: { host: 'bitbucket' } });
  assert.match(bad.problems[0], /^project\.host: must be/);
  assert.deepEqual(bad.fatal, []);
  const rt = check({ project: { host: 5, repo: 7 } });
  assert.equal(rt.problems.length, 2);
  assert.deepEqual(rt.fatal, []);
  assert.deepEqual(check({ project: { nope: 1 } }).fatal, [], 'unknown key');
  const sec = check({ project: 'x' });
  assert.equal(sec.problems.length, 1);
  assert.deepEqual(sec.fatal, []);
  assert.equal(check({ project: { host: 'x', baseBranch: 3 } }).fatal.length, 1, 'only the other key is fatal');
});

test('methods and commentTone problems stay non-fatal; the review split is unchanged', () => {
  assert.deepEqual(check({ methods: { enabled: 'x' } }).fatal, []);
  assert.deepEqual(check({ commentTone: { mode: 'loud' } }).fatal, []);
  assert.deepEqual(check({ review: { level: 'ultra' } }).fatal, []);
  assert.equal(check({ review: { maxFixRounds: 'x' } }).fatal.length, 1);
});

test('check-config --get prints the defaults and the project value; a fatal ticket problem exits 1', () => {
  const dir = mk('ghorc-tc-proj-');
  const get = (key) => runScript('check-config.cjs', '', { args: ['--get', key, '--cwd', dir], env: { CLAUDE_PROJECT_DIR: '' } });
  try {
    fs.mkdirSync(path.join(dir, '.claude'));
    fs.writeFileSync(path.join(dir, '.claude', 'ghorc.json'), JSON.stringify({ ticket: { enabled: true }, project: { baseBranch: 'develop' } }));
    assert.equal(get('ticket.enabled').out, 'true\n');
    assert.equal(get('ticket.dir').out, '".claude/ghorc-tickets"\n');
    assert.equal(get('project.baseBranch').out, '"develop"\n');
    assert.equal(get('project.branchPattern').out, '"{author}/{id}-{slug}"\n');
    assert.equal(get('project.commitLanguage').out, '"en"\n');
    assert.equal(get('project.mrTemplate').out, '""\n');
    fs.writeFileSync(path.join(dir, '.claude', 'ghorc.json'), JSON.stringify({ ticket: { dir: '../out' } }));
    const bad = get('ticket.dir');
    assert.equal(bad.code, 1, 'the file is unusable');
    assert.equal(bad.out, '"../out"\n', 'the value is still printed');
    const cc = runScript('check-config.cjs', '', { args: ['--cwd', dir], env: { CLAUDE_PROJECT_DIR: '' } });
    assert.equal(cc.code, 1);
  } finally {
    rm(dir);
  }
});

test('authorPrefix: a per-user key, validated, never accepted as a secret shape or a path', () => {
  const home = mk('ghorc-tc-home-');
  const env = { GHORC_HOME: home, GHORC_USER_FILE: '' };
  const prefs = (...args) => runScript('user-prefs.cjs', '', { args, env });
  try {
    assert.ok(prefsLib.isKey('authorPrefix'));
    assert.ok(!prefsLib.KEYS.includes('authorPrefix'), 'not one of the fixed keys the setup screens ask');
    assert.equal(prefs('get', 'authorPrefix').out, '', 'nothing before it is set');
    assert.equal(prefs('set', 'authorPrefix', '"alice"').code, 0);
    assert.equal(prefs('get', 'authorPrefix').out, '"alice"\n');
    assert.equal(prefs('set', 'authorPrefix', '""').code, 0, 'an empty answer is an answer');
    assert.equal(prefs('get', 'authorPrefix').out, '""\n');
    for (const v of ['"a b"', '"../x"', '"a/b"', '"-x"', '7', '["alice"]', `"${'a'.repeat(33)}"`, '"a@b.example"']) {
      const r = prefs('set', 'authorPrefix', v);
      assert.equal(r.code, 1, v);
      assert.match(r.out + r.err, /authorPrefix must be/, v);
    }
    assert.equal(prefs('get', 'authorPrefix').out, '""\n', 'a refused value leaves the stored one');
    const raw = JSON.parse(fs.readFileSync(path.join(home, '.ghorc', 'user.json'), 'utf8'));
    assert.deepEqual(Object.keys(raw), ['authorPrefix']);
    const unknown = prefs('set', 'nickname', '"x"');
    assert.equal(unknown.code, 1);
    assert.match(unknown.out + unknown.err, /known: publicRemotes, commentGuard, authorPrefix, repos/);
  } finally {
    rm(home);
  }
});

test('the project file template does not carry the new sections; the repository ignores the working files', () => {
  const tpl = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'ghorc.json'), 'utf8'));
  assert.ok(!('ticket' in tpl) && !('project' in tpl));
  const gi = fs.readFileSync(path.join(__dirname, '..', '.gitignore'), 'utf8').split(/\r?\n/);
  assert.ok(gi.includes('/.claude/ghorc-profile.md'));
  assert.ok(gi.includes('/.claude/ghorc-tickets/'));
});
