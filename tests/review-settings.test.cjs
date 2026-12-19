'use strict';
// scripts/review-settings.cjs: the one call of the review skill for its settings. Temp repositories, a temp user file, synthetic
// remotes; the real user file is never read.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { runScript } = require('./helpers.cjs');

const made = [];
test.after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const mk = (p) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  made.push(d);
  return d;
};
// a git repository with an optional origin and an optional project file
function repo({ origin, project } = {}) {
  const dir = mk('ghorc-rs-repo-');
  spawnSync('git', ['init', '-q'], { cwd: dir });
  if (origin) spawnSync('git', ['remote', 'add', 'origin', origin], { cwd: dir });
  if (project) {
    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.claude', 'ghorc.json'), JSON.stringify(project));
  }
  return dir;
}
const userFileIn = (data) => {
  const f = path.join(mk('ghorc-rs-user-'), 'user.json');
  if (data) fs.writeFileSync(f, JSON.stringify(data));
  return f;
};
const run = (cwd, args = [], userFile = path.join(os.tmpdir(), 'ghorc-rs-none', 'user.json')) =>
  runScript('review-settings.cjs', '', { args, cwd, env: { GHORC_USER_FILE: userFile } });
// the key: value lines of an output as an object (a key that repeats keeps a list)
function parse(out) {
  const o = {};
  for (const line of out.trimEnd().split('\n')) {
    const i = line.indexOf(': ');
    const k = line.slice(0, i);
    (o[k] = o[k] || []).push(line.slice(i + 2));
  }
  return o;
}
const first = (o, k) => (o[k] || [])[0];
const sha8 = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 8);

test('--help exits 0 and names the keys; a bad argument exits 2 with a message on stderr', () => {
  const h = runScript('review-settings.cjs', '', { args: ['--help'] });
  assert.equal(h.code, 0);
  assert.match(h.out, /slug-suffix/);
  for (const args of [['--bogus'], ['--arg'], ['--remember']]) {
    const r = runScript('review-settings.cjs', '', { args });
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.err, /review-settings:/);
  }
});

test('no project file and no origin: enabled is true, the origin is none, the suffix is zeros, the level is the default', () => {
  const dir = repo();
  const r = run(dir);
  assert.equal(r.code, 0, r.err);
  const o = parse(r.out);
  assert.deepEqual(r.out.trimEnd().split('\n').map((l) => l.split(': ')[0]), ['project-file', 'enabled', 'host', 'repo', 'origin', 'slug-suffix', 'level', 'source']);
  assert.equal(first(o, 'project-file'), 'no');
  assert.equal(first(o, 'enabled'), 'true');
  assert.equal(first(o, 'host'), 'auto');
  assert.equal(first(o, 'repo'), '');
  assert.equal(first(o, 'origin'), 'none');
  assert.equal(first(o, 'slug-suffix'), '00000000');
  assert.equal(first(o, 'level'), 'medium');
  assert.equal(first(o, 'source'), 'default');
});

test('a project file: enabled follows review.enabled, host, repo and level come from it', () => {
  const dir = repo({ origin: 'git@Example.test:Team/Project.git', project: { review: { enabled: false, level: 'xhigh' }, project: { host: 'gitlab', repo: 'team/project' } } });
  const o = parse(run(dir).out);
  assert.equal(first(o, 'project-file'), 'yes');
  assert.equal(first(o, 'enabled'), 'false');
  assert.equal(first(o, 'host'), 'gitlab');
  assert.equal(first(o, 'repo'), 'team/project');
  assert.equal(first(o, 'origin'), 'example.test/team/project');
  assert.equal(first(o, 'slug-suffix'), sha8('example.test/team/project'));
  assert.equal(first(o, 'level'), 'xhigh');
  assert.equal(first(o, 'source'), 'project');
  // 1.1.0: a project file without a review section is enabled (only an explicit false stops it); a bad host is a warning
  const bare = repo({ project: { project: { host: 'bitbucket' } } });
  const b = parse(run(bare).out);
  assert.equal(first(b, 'enabled'), 'true');
  assert.equal(first(b, 'host'), 'auto');
  assert.match(first(b, 'warning'), /project\.host/);
});

test('an origin with credentials is refused: nothing of it is printed, the suffix is zeros, the user layer is not asked', () => {
  const user = userFileIn({ repos: { 'example.test/team/project': 'low' } });
  for (const url of ['https://user:tok3n-value@example.test/team/project.git', 'https://ghp_abcdefghijklmnopqrstuvwxyz0123456789ab@example.test/team/project.git']) {
    const dir = repo({ origin: url });
    const r = run(dir, [], user);
    assert.equal(r.code, 0, r.err);
    const o = parse(r.out);
    assert.equal(first(o, 'origin'), 'refused', url);
    assert.equal(first(o, 'slug-suffix'), '00000000');
    assert.equal(first(o, 'level'), 'medium');
    assert.equal(first(o, 'source'), 'default');
    for (const secret of ['tok3n', 'ghp_', 'user:', 'example.test']) assert.ok(!r.out.includes(secret) && !r.err.includes(secret), `${secret} is not printed`);
    assert.match(first(o, 'warning'), /credentials or a token/);
  }
});

test('no argument, project file, user file or setting: the depth is medium from the default', () => {
  const o = parse(run(repo(), []).out);
  assert.equal(first(o, 'level'), 'medium');
  assert.equal(first(o, 'source'), 'default');
});

test('the layers: argument over project over user over setting over default, and the source says which', () => {
  const user = userFileIn({ repos: { 'example.test/team/project': 'low' } });
  const remote = 'https://example.test/team/project.git';
  const withProject = repo({ origin: remote, project: { review: { level: 'medium' } } });
  const noLevel = repo({ origin: remote, project: { review: { enabled: true } } });
  const other = repo({ origin: 'https://example.test/team/elsewhere.git' });
  const lv = (dir, args, uf) => {
    const o = parse(run(dir, args, uf).out);
    return `${first(o, 'level')}/${first(o, 'source')}`;
  };
  assert.equal(lv(withProject, ['--arg', 'max', '--userconfig', 'xhigh'], user), 'max/argument');
  assert.equal(lv(withProject, ['--userconfig', 'xhigh'], user), 'medium/project');
  assert.equal(lv(noLevel, ['--userconfig', 'xhigh'], user), 'low/user');
  assert.equal(lv(other, ['--userconfig', 'xhigh'], user), 'xhigh/userConfig');
  assert.equal(lv(other, [], user), 'medium/default');
  assert.equal(lv(other, ['--arg', '', '--userconfig', ''], user), 'medium/default', 'empty values are not given');
});

test('an unreplaced ${user_config.reviewLevel} placeholder is a warning and the next layer answers', () => {
  const placeholder = '${user_config.reviewLevel}';
  // the layers above the setting answer first: the setting is not even looked at
  const dir = repo({ origin: 'https://example.test/team/project.git' });
  const user = userFileIn({ repos: { 'example.test/team/project': 'medium' } });
  const above = parse(run(dir, ['--userconfig', placeholder], user).out);
  assert.equal(first(above, 'level'), 'medium');
  assert.equal(first(above, 'source'), 'user');
  assert.equal(above.warning, undefined);
  // nothing above it: one warning, then the default, still exit 0
  const r = run(repo(), ['--userconfig', placeholder]);
  assert.equal(r.code, 0, r.err);
  const none = parse(r.out);
  assert.equal(first(none, 'level'), 'medium');
  assert.equal(first(none, 'source'), 'default');
  assert.equal(none.warning.length, 1);
  assert.match(none.warning[0], /reviewLevel setting is not one of low, medium, high, xhigh, max/);
  // a bad argument word is a warning too and the next layer answers
  const badArg = run(repo(), ['--arg', 'ultra', '--userconfig', 'low']);
  assert.equal(badArg.code, 0);
  const b = parse(badArg.out);
  assert.match(first(b, 'warning'), /level argument/);
  assert.equal(`${first(b, 'level')}/${first(b, 'source')}`, 'low/userConfig');
});

test('--remember round trip: the depth is stored under the normalised origin and read back as the user layer', () => {
  const userFile = userFileIn();
  const dir = repo({ origin: 'ssh://git@Example.test:2222/Team/Project.git' });
  const w = run(dir, ['--remember', 'low'], userFile);
  assert.equal(w.code, 0, w.err);
  assert.match(w.out, /^remembered: low$/m);
  assert.deepEqual(JSON.parse(fs.readFileSync(userFile, 'utf8')), { repos: { 'example.test/team/project': 'low' } });
  const o = parse(run(dir, [], userFile).out);
  assert.equal(first(o, 'level'), 'low');
  assert.equal(first(o, 'source'), 'user');
  // the stored answer is replaced, not duplicated
  run(dir, ['--remember', 'max'], userFile);
  assert.deepEqual(JSON.parse(fs.readFileSync(userFile, 'utf8')), { repos: { 'example.test/team/project': 'max' } });
});

test('--remember never stores what it cannot: a bad word, no origin, a refused origin', () => {
  const userFile = userFileIn();
  const cases = [
    [repo({ origin: 'https://example.test/team/project.git' }), 'ultra', /not remembered: ultra is not one of/],
    [repo(), 'low', /not remembered: this repository has no origin remote/],
    [repo({ origin: 'https://user:tok3n-value@example.test/team/project.git' }), 'low', /not remembered: the origin remote holds credentials/],
  ];
  for (const [dir, word, re] of cases) {
    const r = run(dir, ['--remember', word], userFile);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, re);
    assert.ok(!r.out.includes('tok3n'));
  }
  assert.ok(!fs.existsSync(userFile), 'nothing was written');
});

test('an ssh host alias origin is a usable origin (R25)', () => {
  const userFile = userFileIn();
  const dir = repo({ origin: 'work-alias:team/project.git' });
  const o = parse(run(dir, ['--remember', 'medium'], userFile).out);
  assert.equal(first(o, 'origin'), 'work-alias/team/project');
  assert.equal(first(o, 'remembered'), 'medium');
  assert.equal(first(parse(run(dir, [], userFile).out), 'level'), 'medium');
});

test('the status line and the skill agree: setup --status uses the same module', () => {
  const home = mk('ghorc-rs-home-');
  const userFile = userFileIn({ repos: { 'example.test/team/project': 'low' } });
  const dir = repo({ origin: 'https://example.test/team/project.git', project: { review: { enabled: true } } });
  const s = runScript('setup.cjs', '', { args: ['--check', '--status', '--cwd', dir], env: { GHORC_HOME: home, GHORC_USER_FILE: userFile } });
  assert.match(s.out, /^status: review: enabled \(level low, user\)$/m);
  const o = parse(run(dir, [], userFile).out);
  assert.equal(`${first(o, 'level')}/${first(o, 'source')}`, 'low/user');
});

test('S23: the project file is looked up from the cwd, CLAUDE_PROJECT_DIR pointing elsewhere is ignored', () => {
  // the review repository has its own project file and origin; the environment points at another project with other values
  const here = repo({ origin: 'https://example.test/team/project.git', project: { review: { enabled: true, level: 'low' }, project: { host: 'gitlab', repo: 'team/project' } } });
  const elsewhere = repo({ origin: 'https://example.test/other/place.git', project: { review: { enabled: false, level: 'max' }, project: { host: 'github', repo: 'other/place' } } });
  const r = runScript('review-settings.cjs', '', { args: [], cwd: here, env: { GHORC_USER_FILE: userFileIn(), CLAUDE_PROJECT_DIR: elsewhere } });
  assert.equal(r.code, 0, r.err);
  const o = parse(r.out);
  assert.equal(first(o, 'enabled'), 'true');
  assert.equal(first(o, 'host'), 'gitlab');
  assert.equal(first(o, 'repo'), 'team/project');
  assert.equal(first(o, 'origin'), 'example.test/team/project');
  assert.equal(`${first(o, 'level')}/${first(o, 'source')}`, 'low/project');
  // a repository without a project file does not borrow the one CLAUDE_PROJECT_DIR names
  const bare = repo({ origin: 'https://example.test/team/bare.git' });
  const b = parse(runScript('review-settings.cjs', '', { args: [], cwd: bare, env: { GHORC_USER_FILE: userFileIn(), CLAUDE_PROJECT_DIR: elsewhere } }).out);
  assert.equal(first(b, 'project-file'), 'no');
  assert.equal(first(b, 'enabled'), 'true');
  assert.equal(first(b, 'repo'), '');
});

test('S4: the documented settings line, run through bash with the placeholder single-quoted, exits 0 with a warning and the next layer', (t) => {
  const bash = spawnSync('bash', ['-c', 'echo ok'], { encoding: 'utf8' });
  if (bash.error || bash.status !== 0) return t.skip('no bash on this machine');
  const dir = repo({ origin: 'https://example.test/team/project.git' });
  const script = path.join(__dirname, '..', 'scripts', 'review-settings.cjs').split(path.sep).join('/');
  // the line as the skill documents it: the placeholder reaches the script literally, in single quotes
  const line = 'node "$SCRIPT" --userconfig \'${user_config.reviewLevel}\'';
  const r = spawnSync('bash', ['-c', line], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, SCRIPT: script, GHORC_USER_FILE: userFileIn() },
  });
  assert.equal(r.status, 0, r.stderr);
  const o = parse(r.stdout);
  assert.equal(first(o, 'level'), 'medium');
  assert.equal(first(o, 'source'), 'default');
  assert.match(first(o, 'warning'), /reviewLevel setting is not one of low, medium, high, xhigh, max/);
  // the same line with the placeholder unquoted would be a shell expansion error: the quotes are what make it work
  const unquoted = spawnSync('bash', ['-c', 'node "$SCRIPT" --userconfig ${user_config.reviewLevel}'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, SCRIPT: script, GHORC_USER_FILE: userFileIn() },
  });
  assert.notEqual(unquoted.status, 0, 'a bad substitution without the quotes');
});

test('1.1.0: --repo reads another repository than the current directory; a missing directory is exit 2', () => {
  const target = repo({ origin: 'https://example.test/team/other.git', project: { review: { level: 'low' } } });
  const elsewhere = mk('ghorc-rs-cwd-');
  const o = parse(run(elsewhere, ['--repo', target]).out);
  assert.equal(first(o, 'origin'), 'example.test/team/other');
  assert.equal(first(o, 'project-file'), 'yes');
  assert.equal(first(o, 'enabled'), 'true');
  assert.equal(first(o, 'level'), 'low');
  const bad = run(elsewhere, ['--repo', path.join(elsewhere, 'missing')]);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /--repo is not a directory/);
});

test('review.verify is printed only when the project file sets it; another word works as each with a warning', () => {
  const out = (verify) => parse(run(repo({ project: { review: verify === undefined ? {} : { verify } } })).out);
  assert.equal(first(out(undefined), 'verify'), undefined, 'unset: the output is as before');
  assert.equal(first(out('each'), 'verify'), 'each');
  assert.equal(first(out('p0p1'), 'verify'), 'p0p1');
  const bad = out('p0');
  assert.equal(first(bad, 'verify'), 'each');
  assert.match(first(bad, 'warning'), /review\.verify/);
});
