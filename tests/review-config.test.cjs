'use strict';
// Release 0.18.0 config: the review and project keys, their validation (never fatal except as noted), the per-user repos.<origin>
// key, the depth precedence and the review reports directory of the tmp sweep. Synthetic values only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runScript } = require('./helpers.cjs');
const validate = require('../scripts/lib/validate.cjs');
const prefsLib = require('../scripts/user-prefs.cjs');
const { resolveLevel, statusLine, LEVELS } = require('../scripts/lib/review-level.cjs');
const tmpLib = require('../scripts/lib/tmp.cjs');

const mk = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const rm = (...dirs) => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
const defaults = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'lib', 'defaults.json'), 'utf8'));
const prefs = (env, ...args) => runScript('user-prefs.cjs', '', { args, env: { GHORC_USER_FILE: '', ...env } });

function check(cfg) {
  const dir = mk('ghorc-rc-');
  try {
    const f = path.join(dir, 'ghorc.json');
    fs.writeFileSync(f, JSON.stringify(cfg));
    return validate.checkFile(f);
  } finally {
    rm(dir);
  }
}

test('defaults: the new keys are there and the defaults validate', () => {
  assert.equal(defaults.review.enabled, true, '1.1.0: an unset key means on');
  assert.equal(defaults.review.level, '');
  assert.equal(defaults.review.maxFixRounds, 2, 'untouched');
  assert.deepEqual(Object.keys(defaults.project).sort(), ['baseBranch', 'branchPattern', 'commitLanguage', 'host', 'mrTemplate', 'repo']);
  assert.equal(defaults.project.host, 'auto');
  assert.equal(defaults.project.repo, '');
  assert.deepEqual(check(defaults).problems, []);
  assert.deepEqual(check({ review: { enabled: true, level: 'xhigh' }, project: { host: 'gitlab', repo: 'team/project' } }).problems, []);
});

test('review.level: "" and the five words pass, anything else is reported and not fatal', () => {
  for (const level of ['', ...LEVELS]) assert.deepEqual(check({ review: { level } }).problems, [], level);
  for (const level of ['HIGH', 'ultra', ' high']) {
    const r = check({ review: { level } });
    assert.equal(r.problems.length, 1, level);
    assert.match(r.problems[0], /^review\.level: must be/);
    assert.deepEqual(r.fatal, [], level);
  }
});

test('project.host: auto, gitlab, github pass; another word or type is reported and not fatal; project.repo is a string', () => {
  for (const host of ['auto', 'gitlab', 'github']) assert.deepEqual(check({ project: { host } }).problems, [], host);
  const bad = check({ project: { host: 'bitbucket' } });
  assert.match(bad.problems[0], /^project\.host: must be/);
  assert.deepEqual(bad.fatal, []);
  const type = check({ project: { repo: 7 } });
  assert.match(type.problems[0], /^project\.repo: expected string/);
  assert.deepEqual(type.fatal, []);
  assert.deepEqual(check({ project: 'x' }).fatal, [], 'the section itself');
  assert.equal(check({ project: 'x' }).problems.length, 1);
  assert.deepEqual(check({ project: { nope: 1 } }).fatal, [], 'unknown key');
});

test('review type errors: enabled and level are not fatal, maxFixRounds and the section stay fatal', () => {
  const en = check({ review: { enabled: 'yes' } });
  assert.match(en.problems[0], /^review\.enabled: expected boolean/);
  assert.deepEqual(en.fatal, []);
  const lv = check({ review: { level: 3 } });
  assert.match(lv.problems[0], /^review\.level: expected string/);
  assert.deepEqual(lv.fatal, []);
  const rounds = check({ review: { maxFixRounds: 'x' } });
  assert.equal(rounds.fatal.length, 1);
  assert.match(rounds.fatal[0], /^review\.maxFixRounds/);
  const section = check({ review: 'x' });
  assert.equal(section.fatal.length, 1);
  assert.match(section.fatal[0], /^review: expected object/);
  // a bad level next to a bad maxFixRounds: only the second is fatal
  assert.equal(check({ review: { level: 'zz', maxFixRounds: 'x' } }).fatal.length, 1);
});

test('user-prefs repos.<origin>: set and get round-trip in any spelling of the remote; the file keeps the normalised form', () => {
  const home = mk('ghorc-rc-home-');
  try {
    const env = { GHORC_HOME: home };
    const w = prefs(env, 'set', 'repos.https://Example.com/Team/Project.git', '"max"');
    assert.equal(w.code, 0, w.err);
    assert.match(w.out, /repos\.example\.com\/team\/project: max$/m);
    const file = path.join(home, '.ghorc', 'user.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { repos: { 'example.com/team/project': 'max' } });
    for (const spelling of ['example.com/team/project', 'git@example.com:Team/Project.git', 'ssh://git@EXAMPLE.com:2222/team/project/']) {
      const g = prefs(env, 'get', `repos.${spelling}`);
      assert.equal(g.code, 0, `${spelling}: ${g.err}`);
      assert.equal(g.out, '"max"\n', spelling);
    }
    assert.equal(prefs(env, 'get', 'repos.example.com/team/other').out, '', 'unset: nothing printed');
    // a second repository and another key keep the first
    assert.equal(prefs(env, 'set', 'repos.example.com/team/two', '"low"').code, 0);
    assert.equal(prefs(env, 'set', 'commentGuard', '"observe"').code, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { repos: { 'example.com/team/project': 'max', 'example.com/team/two': 'low' }, commentGuard: 'observe' });
    assert.equal(prefs(env, 'set', 'repos.example.com/team/two', '"high"').code, 0, 'an answer is replaced');
    assert.equal(prefsLib.repoDepth(JSON.parse(fs.readFileSync(file, 'utf8')), 'https://example.com/team/two.git'), 'high');
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['user.json']);
  } finally {
    rm(home);
  }
});

test('R25: an ssh host alias (a host without a dot) is a valid repos.<origin>, in each spelling of the remote', () => {
  const home = mk('ghorc-rc-home-');
  try {
    const env = { GHORC_HOME: home };
    const file = path.join(home, '.ghorc', 'user.json');
    const w = prefs(env, 'set', 'repos.work-alias:Team/Project.git', '"medium"');
    assert.equal(w.code, 0, w.err);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { repos: { 'work-alias/team/project': 'medium' } });
    for (const spelling of ['work-alias/team/project', 'git@work-alias:team/project.git', 'ssh://git@work-alias/team/project']) {
      assert.equal(prefs(env, 'get', `repos.${spelling}`).out, '"medium"\n', spelling);
    }
    assert.equal(prefsLib.repoDepth(JSON.parse(fs.readFileSync(file, 'utf8')), 'git@work-alias:team/project.git'), 'medium');
    assert.equal(prefsLib.repoOrigin('repos.work-alias:team/project'), 'work-alias/team/project');
  } finally {
    rm(home);
  }
});

test('user-prefs repos.<origin>: bad depth, bad origin and secret shapes are refused and nothing is written', () => {
  const home = mk('ghorc-rc-home-');
  try {
    const env = { GHORC_HOME: home };
    const file = path.join(home, '.ghorc', 'user.json');
    const cases = [
      [['set', 'repos.example.com/team/project', '"ultra"'], /must be one of low, medium, high, xhigh, max/],
      [['set', 'repos.example.com/team/project', '"HIGH"'], /must be one of/],
      [['set', 'repos.example.com/team/project', '""'], /must be one of/],
      [['set', 'repos.example.com/team/project', '3'], /must be one of/],
      [['set', 'repos.example.com/team/project', '["high"]'], /must be one of/],
      [['set', 'repos.', '"high"'], /host\/path/],
      [['set', 'repos.localhost', '"high"'], /host\/path/],
      [['set', 'repos.nodot', '"high"'], /host\/path/],
      [['set', 'repos.alias:', '"high"'], /host\/path/],
      [['set', 'repos.https://user:hunter2@alias/team/project', '"high"'], /credentials in a URL/],
      [['set', 'repos.example.com', '"high"'], /host\/path/],
      [['set', 'repos.https://user:hunter2@example.com/team/project', '"high"'], /credentials in a URL/],
      [['set', `repos.https://${'a'.repeat(40)}@example.com/team/project`, '"high"'], /answers refused/],
      [['set', 'repos', '"high"'], /unknown key/],
      [['get', 'repos'], /unknown key/],
    ];
    for (const [args, re] of cases) {
      const r = prefs(env, ...args);
      assert.equal(r.code, 1, args.join(' '));
      assert.match(r.err, re, args.join(' '));
      assert.ok(!r.err.includes('hunter2') && !r.out.includes('hunter2'), 'a secret is never echoed');
    }
    assert.ok(!fs.existsSync(file), 'nothing was written');
  } finally {
    rm(home);
  }
});

test('user-prefs: KEYS keeps the fixed keys; isKey accepts repos.<origin>; repoDepth ignores odd data', () => {
  assert.deepEqual(prefsLib.KEYS, ['publicRemotes', 'commentGuard']);
  assert.equal(prefsLib.isKey('repos.example.com/a/b'), true);
  assert.equal(prefsLib.isKey('commentGuard'), true);
  assert.equal(prefsLib.isKey('repo.example.com/a/b'), false);
  const data = { repos: { 'example.com/a/b': 'high', 'example.com/a/c': 'bogus' } };
  assert.equal(prefsLib.repoDepth(data, 'HTTPS://user@Example.com/a/b.git'), 'high');
  assert.equal(prefsLib.repoDepth(data, 'example.com/a/c'), null, 'not a depth word');
  assert.equal(prefsLib.repoDepth(data, 'example.com/a/missing'), null);
  assert.equal(prefsLib.repoDepth(data, '__proto__'), null);
  assert.equal(prefsLib.repoDepth(data, ''), null);
  for (const odd of [null, undefined, 'x', { repos: 'x' }, { repos: ['high'] }, {}]) assert.equal(prefsLib.repoDepth(odd, 'example.com/a/b'), null);
  assert.throws(() => prefsLib.validate('repos.example.com/a/b', 'nope'), /must be one of/);
  assert.equal(prefsLib.validate('repos.example.com/a/b', 'low'), 'low');
});

test('the depth precedence: argument, project, user, userConfig, default; the source is named', () => {
  const all = { arg: 'low', project: 'medium', user: 'high', userConfig: 'xhigh' };
  assert.deepEqual(resolveLevel(all), { level: 'low', source: 'argument', warnings: [] });
  assert.deepEqual(resolveLevel({ ...all, arg: undefined }), { level: 'medium', source: 'project', warnings: [] });
  assert.deepEqual(resolveLevel({ ...all, arg: '', project: '' }), { level: 'high', source: 'user', warnings: [] });
  assert.deepEqual(resolveLevel({ userConfig: 'max' }), { level: 'max', source: 'userConfig', warnings: [] });
  assert.deepEqual(resolveLevel({}), { level: 'medium', source: 'default', warnings: [] });
  assert.deepEqual(resolveLevel(), { level: 'medium', source: 'default', warnings: [] });
  assert.deepEqual(resolveLevel({ fallback: null }), { level: null, source: 'default', warnings: [] });
  assert.deepEqual(resolveLevel({ fallback: 'low' }), { level: 'low', source: 'default', warnings: [] });
});

test('the depth precedence: an unknown word at any layer is ignored with one warning and the next layer decides', () => {
  const r = resolveLevel({ arg: 'ultra', project: 'High', user: 'medium' });
  assert.equal(r.level, 'medium');
  assert.equal(r.source, 'user');
  assert.equal(r.warnings.length, 2);
  assert.match(r.warnings[0], /level argument/);
  assert.match(r.warnings[1], /review\.level/);
  const placeholder = resolveLevel({ userConfig: '${user_config.reviewLevel}' });
  assert.equal(placeholder.level, 'medium');
  assert.equal(placeholder.source, 'default');
  assert.equal(placeholder.warnings.length, 1);
  assert.equal(resolveLevel({ arg: 5, user: {} }).warnings.length, 2, 'wrong types are unknown words too');
  assert.equal(resolveLevel({ arg: ' low' }).source, 'default', 'spaces and case are not guessed');
});

test('the status line text of contract C-11', () => {
  assert.equal(statusLine({ enabled: true, level: 'high', source: 'project' }), 'review: enabled (level high, project)');
  assert.equal(statusLine({ enabled: false, level: 'low', source: 'user' }), 'review: disabled (level low, user)');
  assert.equal(statusLine({ enabled: false, level: null, source: 'default' }), 'review: disabled (level none, default)');
  assert.equal(statusLine({ enabled: true, level: 'max', source: 'userConfig' }), 'review: enabled (level max, userConfig)');
  assert.equal(statusLine({ enabled: 'yes', level: 'max', source: 'argument' }), 'review: disabled (level max, default)');
  assert.equal(statusLine(), 'review: disabled (level none, default)');
});

test('cleanup(): the review directory of the tmp dir keeps files 30 days; older ones go; other old directories still go at 7 days', () => {
  const tmp = mk('ghorc-rc-tmp-');
  const root = mk('ghorc-rc-root-');
  const saved = process.env.GHORC_TMP;
  process.env.GHORC_TMP = tmp;
  try {
    const DAY = 24 * 3600 * 1000;
    const now = Date.now();
    const age = (p, days) => fs.utimesSync(p, new Date(now - days * DAY), new Date(now - days * DAY));
    const rev = path.join(tmp, 'review');
    fs.mkdirSync(rev);
    const fresh = path.join(rev, 'mr1.md');
    const mid = path.join(rev, 'mr2.md');
    const old = path.join(rev, 'mr3.md');
    for (const f of [fresh, mid, old]) fs.writeFileSync(f, 'VERDICT ACCEPT\n');
    age(mid, 20);
    age(old, 40);
    age(rev, 10); // the directory itself is 10 days old: the general sweep would remove it
    const other = path.join(tmp, 'sess-old');
    fs.mkdirSync(other);
    age(other, 10);
    const n = tmpLib.cleanup(root, 7, now);
    assert.ok(fs.existsSync(rev), 'the review directory stays');
    assert.ok(fs.existsSync(fresh) && fs.existsSync(mid), 'files under 30 days stay');
    assert.ok(!fs.existsSync(old), 'a 40-day-old file is removed');
    assert.ok(!fs.existsSync(other), 'another old directory is removed at 7 days');
    assert.equal(n, 2);
    // an old review directory of 40 days with only fresh files is still kept
    age(rev, 40);
    tmpLib.cleanup(root, 7, now);
    assert.ok(fs.existsSync(fresh), 'the directory age does not matter');
  } finally {
    if (saved === undefined) delete process.env.GHORC_TMP;
    else process.env.GHORC_TMP = saved;
    rm(tmp, root);
  }
});

test('R10: cleanup() removes <slug>/ review folders whose newest plain file is over 30 days old, keeps the others whole', () => {
  const tmp = mk('ghorc-rc-tmp-');
  const root = mk('ghorc-rc-root-');
  const saved = process.env.GHORC_TMP;
  process.env.GHORC_TMP = tmp;
  try {
    const DAY = 24 * 3600 * 1000;
    const now = Date.now();
    const age = (p, days) => fs.utimesSync(p, new Date(now - days * DAY), new Date(now - days * DAY));
    const rev = path.join(tmp, 'review');
    fs.mkdirSync(rev);
    const folder = (name, files) => {
      const d = path.join(rev, name);
      fs.mkdirSync(d);
      for (const [f, days] of Object.entries(files)) {
        fs.writeFileSync(path.join(d, f), 'x\n');
        age(path.join(d, f), days);
      }
      age(d, 50);
      return d;
    };
    const stale = folder('gitlab-1-aaaaaaaa', { 'a.md': 45, 'b.md': 40 });
    const mixed = folder('gitlab-2-bbbbbbbb', { 'a.md': 45, 'b.md': 5 }); // one fresh file keeps the whole folder
    const recent = folder('github-3-cccccccc', { 'a.md': 2 });
    const empty = folder('github-4-dddddddd', {});
    const emptyFresh = folder('github-5-eeeeeeee', {});
    age(emptyFresh, 1);
    const loose = path.join(rev, 'gitlab-1-aaaaaaaa.md');
    fs.writeFileSync(loose, 'VERDICT ACCEPT\n');
    age(loose, 45);
    tmpLib.cleanup(root, 7, now);
    assert.ok(!fs.existsSync(stale), 'a folder whose files are all older than 30 days is removed');
    assert.ok(fs.existsSync(mixed), 'a folder with one fresh file stays');
    assert.ok(fs.existsSync(path.join(mixed, 'a.md')), 'and its old file is not touched');
    assert.ok(fs.existsSync(recent));
    assert.ok(!fs.existsSync(empty), 'an empty folder goes by its own age');
    assert.ok(fs.existsSync(emptyFresh));
    assert.ok(!fs.existsSync(loose), 'a loose old report still goes');
    assert.ok(fs.existsSync(rev));
  } finally {
    if (saved === undefined) delete process.env.GHORC_TMP;
    else process.env.GHORC_TMP = saved;
    rm(tmp, root);
  }
});

test('R10: the review trim never follows or removes a link (POSIX only)', { skip: process.platform === 'win32' && 'links as on POSIX' }, () => {
  const tmp = mk('ghorc-rc-tmp-');
  const root = mk('ghorc-rc-root-');
  const away = mk('ghorc-rc-away-');
  const saved = process.env.GHORC_TMP;
  process.env.GHORC_TMP = tmp;
  try {
    const DAY = 24 * 3600 * 1000;
    const now = Date.now();
    const age = (p, days) => fs.utimesSync(p, new Date(now - days * DAY), new Date(now - days * DAY));
    const victim = path.join(away, 'keep.md');
    fs.writeFileSync(victim, 'x\n');
    age(victim, 90);
    age(away, 90);
    const rev = path.join(tmp, 'review');
    fs.mkdirSync(rev);
    fs.symlinkSync(away, path.join(rev, 'gitlab-9-ffffffff'), 'dir');
    fs.symlinkSync(victim, path.join(rev, 'gitlab-9-ffffffff.md'));
    // a real folder holding a link to an old file: the link says nothing about freshness and is not followed
    const d = path.join(rev, 'gitlab-8-99999999');
    fs.mkdirSync(d);
    fs.symlinkSync(victim, path.join(d, 'link.md'));
    fs.writeFileSync(path.join(d, 'a.md'), 'x\n');
    age(path.join(d, 'a.md'), 3);
    tmpLib.cleanup(root, 7, now);
    assert.ok(fs.existsSync(victim), 'the target of a link is never removed');
    assert.ok(fs.lstatSync(path.join(rev, 'gitlab-9-ffffffff')).isSymbolicLink(), 'the link itself stays');
    assert.ok(fs.lstatSync(path.join(rev, 'gitlab-9-ffffffff.md')).isSymbolicLink());
    assert.ok(fs.existsSync(path.join(d, 'a.md')), 'a folder with a fresh file stays whole');
  } finally {
    if (saved === undefined) delete process.env.GHORC_TMP;
    else process.env.GHORC_TMP = saved;
    rm(tmp, root, away);
  }
});

test('review.verify: each by default; another word or type is reported and not fatal', () => {
  assert.equal(defaults.review.verify, 'each');
  for (const verify of ['each', 'p0p1']) assert.deepEqual(check({ review: { verify } }).problems, [], verify);
  for (const verify of ['P0P1', '', 2]) {
    const r = check({ review: { verify } });
    assert.equal(r.problems.length, 1, String(verify));
    assert.match(r.problems[0], /^review\.verify: /);
    assert.deepEqual(r.fatal, []);
  }
});
