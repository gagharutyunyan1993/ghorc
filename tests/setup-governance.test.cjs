'use strict';
// Setup items of 0.16.0: localFiles (local-files mode), userPrefs (<home>/.ghorc/user.json) and denylist (owner only), their
// interviews, the secret-shape refusal of --answers-stdin, and the feature block of the status. Every run uses an empty
// GHORC_HOME and blank GHORC_USER_FILE / GHORC_DENYLIST_FILE / GHORC_OWNER, so nothing of the real <home>/.ghorc is read.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { runScript, tmpProject, bareProject } = require('./helpers.cjs');

const ROOT = path.join(__dirname, '..');
const mk = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const rm = (...dirs) => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
const git = (cwd, ...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' });
const lastJson = (o) => JSON.parse(o.trim().split('\n').pop());

const BLANK = { GHORC_USER_FILE: '', GHORC_DENYLIST_FILE: '', GHORC_OWNER: '', CLAUDE_PROJECT_DIR: '' };
function setup(home, proj, args, stdin = '', env = {}) {
  return runScript('setup.cjs', stdin, { args: [...args, '--cwd', proj], env: { ...BLANK, GHORC_HOME: home, ...env } });
}
const item = (home, proj, id, env) => lastJson(setup(home, proj, ['--check'], '', env).out).items.find((i) => i.id === id);
const answer = (home, proj, which, obj, env) => setup(home, proj, ['--interview', which, '--answers-stdin'], typeof obj === 'string' ? obj : JSON.stringify(obj), env);
const screen = (home, proj, which, env) => lastJson(setup(home, proj, ['--interview', which], '', env).out);
const userFileOf = (home) => path.join(home, '.ghorc', 'user.json');

// a git repository that has opted in: .claude/ghorc.json present and untracked; optional origin URL
function gitProject(origin) {
  const dir = mk('ghorc-sg-repo-');
  assert.equal(git(dir, 'init', '-q').status, 0);
  fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.claude', 'ghorc.json'), JSON.stringify({ methods: { enabled: false } }));
  if (origin) git(dir, 'remote', 'add', 'origin', origin);
  return dir;
}
const excludeLines = (repo) => {
  const f = path.resolve(repo, git(repo, 'rev-parse', '--git-path', 'info/exclude').stdout.trim());
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split(/\r?\n/) : [];
};

test('the three items exist, are warn items, never owner decisions, and only denylist has the env gate', () => {
  const home = mk('ghorc-sg-home-');
  const proj = tmpProject();
  try {
    const all = lastJson(setup(home, proj, ['--check']).out).items;
    assert.equal(all.length, 33);
    assert.equal(all.filter((i) => i.warn).length, 24, 'warn items: 18 before plus the three, plus ownGuard, host and denyRules');
    for (const id of ['localFiles', 'userPrefs', 'denylist']) {
      const i = all.find((x) => x.id === id);
      assert.ok(i, id);
      assert.equal(i.warn, true, id);
      assert.equal(i.owner, false, `${id}: the item flag owner means "owner decision" and stays false`);
      assert.equal(i.applicable, false, id);
      assert.equal(i.ok, true, `${id}: nothing to do without a project file, GHORC_OWNER or a git repository`);
    }
    assert.equal(all.find((i) => i.id === 'denylist').ownerOnly, true);
    assert.deepEqual(all.filter((i) => i.ownerOnly).map((i) => i.id), ['denylist', 'ownGuard']);
  } finally {
    rm(home, proj);
  }
});

test('--apply all skips the three items; naming one is refused and writes nothing', () => {
  const home = mk('ghorc-sg-home-');
  const repo = gitProject();
  try {
    assert.equal(setup(home, repo, ['--apply', 'all']).code, 0);
    assert.ok(!excludeLines(repo).includes('.claude/ghorc.json'), 'all never excludes the project file');
    assert.ok(!fs.existsSync(path.join(home, '.ghorc')), 'all never writes the user file');
    for (const id of ['localFiles', 'userPrefs', 'denylist']) {
      const r = setup(home, repo, ['--apply', id]);
      assert.equal(r.code, 1, id);
      assert.match(r.out, id === 'denylist' ? /no apply/ : /--interview localFiles \| userPrefs/, id);
    }
    assert.ok(!excludeLines(repo).includes('.claude/ghorc.json'));
  } finally {
    rm(home, repo);
  }
});

test('localFiles: not decided, then yes adds the exclude line once and the item turns ok', () => {
  const home = mk('ghorc-sg-home-');
  const repo = gitProject();
  try {
    const before = item(home, repo, 'localFiles');
    assert.equal(before.ok, false);
    assert.equal(before.current, 'not decided');
    assert.match(before.what, /\.claude\/ghorc\.json/);
    assert.deepEqual(screen(home, repo, 'localFiles'), {
      screen: 'localFiles',
      question: 'Is this a shared repository whose files you do not own? (yes keeps ghorc files local)',
      project: true,
      git: true,
      public: false,
      publicReason: null,
      excluded: false,
      tracked: false,
    });
    const yes = answer(home, repo, 'localFiles', { shared: true });
    assert.equal(yes.code, 0, yes.out);
    assert.match(yes.out, /\+ .*exclude: \.claude\/ghorc\.json/);
    assert.equal(excludeLines(repo).filter((l) => l === '.claude/ghorc.json').length, 1);
    assert.equal(item(home, repo, 'localFiles').ok, true);
    assert.equal(item(home, repo, 'localFiles').current, 'local (excluded)');
    assert.equal(git(repo, 'status', '--porcelain', '--', '.claude/ghorc.json').stdout.trim(), '', 'git no longer sees the file');
    const again = answer(home, repo, 'localFiles', { shared: true });
    assert.match(again.out, /already there/);
    assert.equal(excludeLines(repo).filter((l) => l === '.claude/ghorc.json').length, 1, 'no second line');
  } finally {
    rm(home, repo);
  }
});

test('localFiles: a tracked file is ok as shared; excluded and tracked at once is reported with the command, and yes warns', () => {
  const home = mk('ghorc-sg-home-');
  const repo = gitProject();
  try {
    git(repo, 'add', '.claude/ghorc.json');
    assert.equal(git(repo, 'commit', '-q', '-m', 'x').status, 0);
    const shared = item(home, repo, 'localFiles');
    assert.equal(shared.ok, true);
    assert.equal(shared.current, 'tracked (shared with the repository)');
    const yes = answer(home, repo, 'localFiles', { shared: true });
    assert.equal(yes.code, 0, yes.out);
    assert.match(yes.out, /warning: \.claude\/ghorc\.json is already tracked/);
    assert.match(yes.out, /git rm --cached \.claude\/ghorc\.json/);
    const both = item(home, repo, 'localFiles');
    assert.equal(both.ok, false, 'the exclude line does not hide a tracked file');
    assert.equal(both.current, 'excluded, but the file is already tracked');
    assert.match(both.recommended, /git rm --cached \.claude\/ghorc\.json/);
    assert.match(setup(home, repo, ['--check']).out, /^WARN +localFiles \[project\]/m);
  } finally {
    rm(home, repo);
  }
});

test('localFiles: no project file and no git are both ok; yes needs a git repository', () => {
  const home = mk('ghorc-sg-home-');
  const bare = bareProject();
  const noGit = tmpProject();
  const repo = mk('ghorc-sg-repo-');
  try {
    git(repo, 'init', '-q');
    assert.equal(item(home, repo, 'localFiles').current, 'no project file');
    assert.equal(item(home, repo, 'localFiles').ok, true);
    assert.equal(item(home, noGit, 'localFiles').ok, true);
    assert.equal(item(home, noGit, 'localFiles').current, 'n/a (not a git repository)');
    const r = answer(home, noGit, 'localFiles', { shared: true });
    assert.equal(r.code, 1);
    assert.match(r.out, /not a git repository/);
    assert.ok(!fs.existsSync(path.join(noGit, '.git')));
    assert.equal(answer(home, repo, 'localFiles', { shared: true }).code, 0, 'yes before the project file exists keeps it local from the start');
    assert.ok(excludeLines(repo).includes('.claude/ghorc.json'));
    assert.ok(!fs.existsSync(path.join(repo, '.claude', 'ghorc.json')), 'the answer never creates the project file');
    assert.equal(screen(home, bare, 'localFiles').git, false);
  } finally {
    rm(home, bare, noGit, repo);
  }
});

test('localFiles: "no" changes nothing and is not stored', () => {
  const home = mk('ghorc-sg-home-');
  const repo = gitProject('https://example.test/solo/x.git');
  try {
    const before = excludeLines(repo);
    const r = answer(home, repo, 'localFiles', { shared: false });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^no change: .*not stored/);
    assert.deepEqual(excludeLines(repo), before);
    assert.equal(item(home, repo, 'localFiles').ok, false, 'still undecided: a "no" leaves no trace');
  } finally {
    rm(home, repo);
  }
});

test('localFiles: "no" is refused in a public repository (a remote matches publicRemotes, or the ghorc manifest is in the root); yes is accepted', () => {
  const home = mk('ghorc-sg-home-');
  const byOrigin = gitProject('https://Example.test/Acme/widgets.git');
  const byManifest = gitProject();
  try {
    assert.equal(answer(home, byOrigin, 'localFiles', { shared: false }).code, 0, 'publicRemotes unset: "no" is allowed');
    const userFile = path.join(home, 'user.json');
    fs.writeFileSync(userFile, JSON.stringify({ publicRemotes: ['example.test/acme'] }));
    const env = { GHORC_USER_FILE: userFile };
    assert.equal(screen(home, byOrigin, 'localFiles', env).public, true);
    assert.equal(screen(home, byOrigin, 'localFiles', env).publicReason, 'a remote matches publicRemotes');
    const no = answer(home, byOrigin, 'localFiles', { shared: false }, env);
    assert.equal(no.code, 1);
    assert.match(no.out, /refused: a remote matches publicRemotes, so the ghorc files must stay local/);
    assert.match(item(home, byOrigin, 'localFiles', env).recommended, /only yes is accepted/);
    assert.equal(answer(home, byOrigin, 'localFiles', { shared: true }, env).code, 0);
    assert.ok(excludeLines(byOrigin).includes('.claude/ghorc.json'));
    // a different origin is not public
    git(byManifest, 'remote', 'add', 'origin', 'https://other.test/me/x.git');
    assert.equal(answer(home, byManifest, 'localFiles', { shared: false }, env).code, 0);
    // the manifest of ghorc itself
    fs.mkdirSync(path.join(byManifest, '.claude-plugin'));
    fs.writeFileSync(path.join(byManifest, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'ghorc', version: '0.0.0' }));
    const m = answer(home, byManifest, 'localFiles', { shared: false }, env);
    assert.equal(m.code, 1);
    assert.match(m.out, /refused: the repository holds the ghorc manifest/);
    fs.writeFileSync(path.join(byManifest, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'something-else' }));
    assert.equal(answer(home, byManifest, 'localFiles', { shared: false }, env).code, 0, 'another manifest does not count');
  } finally {
    rm(home, byOrigin, byManifest);
  }
});

test('localFiles: wrong answers are refused and write nothing', () => {
  const home = mk('ghorc-sg-home-');
  const repo = gitProject();
  try {
    for (const body of ['{"shared": "yes"}', '{"shared": true, "x": 1}', '{}', '[true]', 'not json']) {
      const r = answer(home, repo, 'localFiles', body);
      assert.equal(r.code, 1, body);
      assert.match(r.out, /answers must be JSON like \{"shared": true\}|stdin must hold JSON like \{"shared": true\}/, body);
    }
    assert.ok(!excludeLines(repo).includes('.claude/ghorc.json'));
  } finally {
    rm(home, repo);
  }
});

test('R-G: an excluded project file is still found from a linked worktree, and the exclude line is shared with it', () => {
  const home = mk('ghorc-sg-home-');
  const main = gitProject();
  const parent = mk('ghorc-sg-wt-');
  const wt = path.join(parent, 'wt');
  try {
    git(main, 'commit', '-q', '--allow-empty', '-m', 'x');
    assert.equal(answer(home, main, 'localFiles', { shared: true }).code, 0);
    const w = git(main, 'worktree', 'add', '-q', wt, '-b', 'wtb');
    assert.equal(w.status, 0, w.stderr);
    assert.ok(!fs.existsSync(path.join(wt, '.claude', 'ghorc.json')), 'an excluded file is not in the worktree');
    const got = runScript('check-config.cjs', '', { args: ['--get', 'methods.enabled', '--cwd', wt], env: { ...BLANK, GHORC_HOME: home } });
    assert.equal(got.out, 'false\n', got.err);
    assert.equal(git(wt, 'check-ignore', '-q', '.claude/ghorc.json').status, 0, 'the worktree shares the exclude file');
    const lf = item(home, wt, 'localFiles');
    assert.equal(lf.ok, true);
    assert.equal(lf.current, 'no project file', 'setup works from the worktree root and does not claim a file there');
  } finally {
    rm(home, parent, main);
  }
});

test('userPrefs: unset is ok off-owner and a warning for the owner; the interview writes the file; [] is an answer', () => {
  const home = mk('ghorc-sg-home-');
  const proj = tmpProject();
  try {
    const off = item(home, proj, 'userPrefs');
    assert.equal(off.ok, true, 'not the owner, not named: nothing to ask');
    assert.equal(off.current, 'not set; commentGuard not set');
    assert.equal(off.what, `${userFileOf(home)}: publicRemotes, commentGuard`);
    const owner = { GHORC_OWNER: '1' };
    assert.equal(item(home, proj, 'userPrefs', owner).ok, false, 'owner and unset');
    assert.match(setup(home, proj, ['--check'], '', owner).out, /^WARN +userPrefs \[global\]/m);
    const s = screen(home, proj, 'userPrefs');
    assert.deepEqual(s, {
      screen: 'userPrefs',
      file: userFileOf(home),
      invalid: false,
      keys: [
        { key: 'publicRemotes', question: 'Remotes you consider public (comma list, each as host/owner or host/owner/repo)', set: false, count: 0 },
        { key: 'commentGuard', question: 'Comment guard mode for every project of this user (off, observe or enforce)', set: false, value: null },
      ],
    });
    const r = answer(home, proj, 'userPrefs', { publicRemotes: ['example.test/acme'] });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /publicRemotes: 1 entry$/m);
    assert.ok(!r.out.includes('example.test/acme'), 'the stored entry is counted, not printed');
    assert.deepEqual(JSON.parse(fs.readFileSync(userFileOf(home), 'utf8')), { publicRemotes: ['example.test/acme'] });
    assert.equal(item(home, proj, 'userPrefs', owner).ok, true);
    assert.equal(item(home, proj, 'userPrefs', owner).current, '1 entry; commentGuard not set');
    assert.ok(!setup(home, proj, ['--check'], '', owner).out.includes('example.test/acme'), 'setup --check never echoes the entries');
    assert.ok(!JSON.stringify(screen(home, proj, 'userPrefs')).includes('example.test/acme'), 'nor does the screen');
    assert.equal(screen(home, proj, 'userPrefs').keys[0].set, true);
    assert.equal(answer(home, proj, 'userPrefs', { publicRemotes: [] }).code, 0);
    assert.equal(item(home, proj, 'userPrefs', owner).ok, true, '[] counts as an answer');
    assert.equal(item(home, proj, 'userPrefs', owner).current, '0 entries; commentGuard not set');
    assert.equal(runScript('user-prefs.cjs', '', { args: ['get', 'publicRemotes'], env: { ...BLANK, GHORC_HOME: home } }).out, '[]\n', 'the same file the prefs script reads');
  } finally {
    rm(home, proj);
  }
});

test('userPrefs: GHORC_USER_FILE moves the file; wrong answers and an unreadable file write nothing', () => {
  const home = mk('ghorc-sg-home-');
  const dir = mk('ghorc-sg-dir-');
  const proj = tmpProject();
  try {
    const file = path.join(dir, 'mine.json');
    const env = { GHORC_USER_FILE: file };
    assert.equal(answer(home, proj, 'userPrefs', { publicRemotes: ['x.test'] }, env).code, 0);
    assert.ok(fs.existsSync(file) && !fs.existsSync(path.join(home, '.ghorc')));
    for (const body of ['{"publicRemotes": "x.test"}', '{"publicRemotes": [1]}', '{"other": []}', '{"publicRemotes": [], "x": 1}', '{}', 'not json', '{"publicRemotes": [" "]}']) {
      const r = answer(home, proj, 'userPrefs', body, env);
      assert.equal(r.code, 1, body);
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { publicRemotes: ['x.test'] }, 'untouched');
    fs.writeFileSync(file, 'garbage');
    const bad = item(home, proj, 'userPrefs', env);
    assert.equal(bad.ok, false, 'an unreadable file is reported, owner or not');
    assert.equal(bad.current, 'not a JSON object');
    const w = answer(home, proj, 'userPrefs', { publicRemotes: [] }, env);
    assert.equal(w.code, 1);
    assert.match(w.out, /not a JSON object/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'garbage');
  } finally {
    rm(home, dir, proj);
  }
});

test('denylist: ok and "not checked" off-owner; for the owner only the existence of the file counts, and the file is never read', () => {
  const home = mk('ghorc-sg-home-');
  const proj = tmpProject();
  try {
    const off = item(home, proj, 'denylist');
    assert.equal(off.ok, true);
    assert.equal(off.current, 'not checked (GHORC_OWNER is not 1)');
    const owner = { GHORC_OWNER: '1' };
    const missing = item(home, proj, 'denylist', owner);
    assert.equal(missing.ok, false);
    assert.equal(missing.current, 'missing');
    assert.equal(missing.what, `${path.join(home, '.ghorc', 'denylist.txt')}: exists`);
    assert.ok(missing.recommended.includes('node scripts/check-public.cjs --install-hook'), missing.recommended);
    assert.ok(missing.recommended.includes('node scripts/check-public.cjs --preflight'), missing.recommended);
    assert.match(setup(home, proj, ['--check'], '', owner).out, /^WARN +denylist \[global\]/m);
    assert.equal(setup(home, proj, ['--check'], '', { GHORC_OWNER: 'yes' }).out.includes('denylist'), true);
    assert.equal(item(home, proj, 'denylist', { GHORC_OWNER: 'yes' }).ok, true, 'only GHORC_OWNER=1 turns the gate on');
    // a directory stands in for a file nobody may open: only its existence is looked at
    const there = path.join(home, '.ghorc', 'denylist.txt');
    fs.mkdirSync(there, { recursive: true });
    assert.equal(item(home, proj, 'denylist', owner).ok, true);
    assert.equal(item(home, proj, 'denylist', owner).current, 'present');
    fs.rmSync(there, { recursive: true });
    // a real file with made-up content: the content never reaches the output
    const own = path.join(home, 'elsewhere.txt');
    fs.writeFileSync(own, 'word:zyxwvut\n');
    const env = { ...owner, GHORC_DENYLIST_FILE: own };
    const r = setup(home, proj, ['--check'], '', env);
    assert.ok(!r.out.includes('zyxwvut'));
    assert.equal(lastJson(r.out).items.find((i) => i.id === 'denylist').ok, true, 'GHORC_DENYLIST_FILE moves the path');
  } finally {
    rm(home, proj);
  }
});

test('denylist has no interview; an unknown interview is refused with the list that exists', () => {
  const home = mk('ghorc-sg-home-');
  const proj = tmpProject();
  try {
    const d = setup(home, proj, ['--interview', 'denylist']);
    assert.equal(d.code, 1);
    assert.match(d.out, /denylist has no interview/);
    const u = setup(home, proj, ['--interview', 'tickets']);
    assert.equal(u.code, 1);
    assert.match(u.out, /--interview knows only: features, localFiles, userPrefs/);
  } finally {
    rm(home, proj);
  }
});

// Secret shapes are built from pieces, so no scanner sees a token in this file.
const SECRETS = [
  ['credentials in a URL', ['https://', 'someone:hunter2', '@example.test/x']],
  ['a Bearer token', ['Bearer ', 'abc123']],
  ['a PEM header', ['-----', 'BEGIN PRIVATE KEY-----']],
  ['a TOKEN, SECRET, PASSWORD or KEY assignment', ['API_', 'KEY=', 'abc']],
  ['a TOKEN, SECRET, PASSWORD or KEY assignment', ['password', '=hunter2']],
  ['a known token prefix', ['gh', 'p_', 'A'.repeat(30)]],
  ['a known token prefix', ['gl', 'pat-', 'B'.repeat(20)]],
  ['a known token prefix', ['AK', 'IA', 'C'.repeat(16)]],
  ['a known token prefix', ['sk', '-', 'D'.repeat(24)]],
  ['an e-mail address', ['some.one', '@', 'example.test']],
  // R13: spelling variants
  ['a Bearer token', ['bear', 'er ', 'abc123']],
  ['a TOKEN, SECRET, PASSWORD or KEY assignment', ['password', ': ', 'hunter2']],
  ['a TOKEN, SECRET, PASSWORD or KEY assignment', ['API_KEY', ' = ', 'abc']],
  ['a TOKEN, SECRET, PASSWORD or KEY assignment', ['my_secret', ':', 'x']],
  ['a JSON web token', ['ey', 'Jabcdefghijkl', '.', 'mnopqrstuvwx', '.', 'yzabcdef']],
  ['a known token prefix', ['sk_', 'live_', 'E'.repeat(14)]],
  ['a known token prefix', ['sk_', 'test_', 'E'.repeat(14)]],
  ['a known token prefix', ['hf', '_', 'F'.repeat(24)]],
  ['a known token prefix', ['gl', 'rt-', 'G'.repeat(20)]],
  ['a known token prefix', ['ya29', '.', 'H'.repeat(24)]],
  // URL-encoded: decoded before matching
  ['credentials in a URL', ['https%3A%2F%2F', 'someone%3Ahunter2', '%40example.test']],
  ['an e-mail address', ['some.one', '%40', 'example.test']],
];

test('free text with a secret shape is refused before anything is written, and never echoed', () => {
  const home = mk('ghorc-sg-home-');
  const proj = tmpProject();
  try {
    for (const [name, parts] of SECRETS) {
      const secret = parts.join('');
      const r = answer(home, proj, 'userPrefs', { publicRemotes: [`ok.test, ${secret}`] });
      assert.equal(r.code, 1, name);
      assert.ok(r.out.includes(`they hold ${name}`), `${name}: ${r.out}`);
      assert.ok(r.out.includes('refer to an environment variable or a role'), name);
      assert.ok(!r.out.includes(secret) && !r.err.includes(secret), `${name}: the answer is not echoed`);
      assert.ok(!r.out.includes(parts[parts.length - 1]) || parts.length === 1, name);
    }
    assert.ok(!fs.existsSync(path.join(home, '.ghorc')), 'nothing was written');
    // nested, and in the other interviews too
    assert.equal(answer(home, proj, 'userPrefs', { publicRemotes: [], note: { deep: ['Bearer x'] } }).code, 1);
    const keyed = answer(home, proj, 'userPrefs', '{"publicRemotes": [], "Bearer abc": 1}');
    assert.equal(keyed.code, 1, 'an object key is scanned too');
    assert.match(keyed.out, /answers refused: they hold a Bearer token/);
    const f = answer(home, proj, 'features', { checked: ['Bearer x'] });
    assert.equal(f.code, 1);
    assert.match(f.out, /answers refused: they hold a Bearer token/, 'the secret check runs before the box check');
    const l = answer(home, proj, 'localFiles', { shared: 'API_KEY=abc' });
    assert.match(l.out, /answers refused/);
  } finally {
    rm(home, proj);
  }
});

test('a remote written as ssh user@host:path is not taken for a personal e-mail; ordinary fragments pass', () => {
  const home = mk('ghorc-sg-home-');
  const proj = tmpProject();
  try {
    const ok = ['git@example.test:acme', 'example.test/acme', 'https://example.test/acme/x.git', 'host-1.test', 'monkey.example/owner', 'deploy@host.example:owner/repo', 'ssh://git@keycloak.example:2222/o/r'];
    const r = answer(home, proj, 'userPrefs', { publicRemotes: ok });
    assert.equal(r.code, 0, r.out);
    // entries are stored normalised: no scheme, no user part, no port
    assert.deepEqual(JSON.parse(fs.readFileSync(userFileOf(home), 'utf8')).publicRemotes, [
      'example.test/acme', 'example.test/acme', 'example.test/acme/x', 'host-1.test', 'monkey.example/owner', 'host.example/owner/repo', 'keycloak.example/o/r',
    ]);
    // an ssh host alias is accepted with an owner part; a bare dotless word and a token as the URL user are refused and nothing changes
    const alias = answer(home, proj, 'userPrefs', { publicRemotes: ['git@work-alias:owner/repo.git', 'work-alias/owner'] });
    assert.equal(alias.code, 0, alias.out);
    assert.deepEqual(JSON.parse(fs.readFileSync(userFileOf(home), 'utf8')).publicRemotes, ['work-alias/owner/repo', 'work-alias/owner']);
    for (const bad of ['localhost', ['https://', 'a'.repeat(40), '@host.example/owner/repo'].join(''), 'https://x:y@host.example/o']) {
      const r = answer(home, proj, 'userPrefs', { publicRemotes: [bad] });
      assert.notEqual(r.code, 0, bad);
      assert.ok(!r.out.includes('aaaa'), 'the token is not echoed');
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(userFileOf(home), 'utf8')).publicRemotes, ['work-alias/owner/repo', 'work-alias/owner']);
    const { secretShape } = require('../scripts/setup.cjs');
    assert.equal(secretShape({ a: ['plain text', 'nothing here'] }), null);
    assert.equal(secretShape(['x', { y: 'Bearer z' }]), 'a Bearer token');
    assert.equal(secretShape(42), null);
  } finally {
    rm(home, proj);
  }
});

test('the status block opens with the feature block: opted in, and each shipped feature with value and source', () => {
  const home = mk('ghorc-sg-home-');
  const proj = tmpProject();
  const bare = bareProject();
  try {
    const status = (dir) => setup(home, dir, ['--check', '--status']).out.split('\n').filter((l) => l.startsWith('status:'));
    let lines = status(proj);
    assert.ok(lines.includes('status: opted in: yes'), lines.join('\n'));
    assert.ok(lines.includes('status: feature methods: on (default)'), 'the key is unset: the shipped default');
    assert.equal(answer(home, proj, 'features', { checked: [] }).code, 0);
    lines = status(proj);
    assert.ok(lines.includes('status: feature methods: off (project)'), lines.join('\n'));
    assert.equal(answer(home, proj, 'features', { checked: ['methods'] }).code, 0);
    assert.ok(status(proj).includes('status: feature methods: on (project)'));
    lines = status(bare);
    assert.ok(lines.includes('status: opted in: no (run /ghorc:setup)'), lines.join('\n'));
    assert.ok(lines.includes('status: feature methods: on (default)'));
    assert.deepEqual(lines.filter((l) => l.startsWith('status: feature ')).map((l) => l.split(':')[1].trim().split(' ')[1]), ['methods', 'commentTone', 'ticket'], 'one line per shipped feature');
    assert.ok(lines.includes('status: feature commentTone: off (default)'));
  } finally {
    rm(home, proj, bare);
  }
});

test('the skills name the new items and the interview commands; the status skill keeps its 12-line cap; --help names them', () => {
  const setupSkill = fs.readFileSync(path.join(ROOT, 'skills', 'setup', 'SKILL.md'), 'utf8');
  for (const word of ['localFiles', 'userPrefs', 'denylist', '--interview localFiles', '--interview userPrefs', '--answers-stdin', 'publicRemotes', 'GHORC_OWNER', 'node scripts/check-public.cjs --install-hook', 'node scripts/check-public.cjs --preflight']) {
    assert.ok(setupSkill.includes(word), `skills/setup/SKILL.md names ${word}`);
  }
  const statusSkill = fs.readFileSync(path.join(ROOT, 'skills', 'status', 'SKILL.md'), 'utf8');
  assert.match(statusSkill, /at most 12 lines/);
  assert.match(statusSkill, /opted in/);
  assert.match(statusSkill, /feature/);
  const help = runScript('setup.cjs', '', { args: ['--help'] }).out;
  assert.match(help, /features, dupMethods, localFiles, userPrefs, denylist/);
  assert.match(help, /--interview <localFiles\|userPrefs>/);
});

test('normRemote: https and ssh spellings of one remote meet in the same form', () => {
  const { normRemote } = require('../scripts/setup.cjs');
  const same = [
    'example.test/acme/widgets',
    'https://example.test/acme/widgets.git',
    'HTTPS://Example.Test/Acme/Widgets/',
    'https://someone:pw@example.test/acme/widgets.git',
    'git@example.test:acme/widgets.git',
    'ssh://git@example.test/acme/widgets',
    'git://example.test/acme/widgets',
  ];
  assert.deepEqual([...new Set(same.map(normRemote))], ['example.test/acme/widgets']);
  assert.equal(normRemote('https://example.test:8443/acme/x.git'), 'example.test/acme/x', 'a port after a scheme is dropped');
  assert.equal(normRemote('ssh://git@example.test:2222/acme/x.git'), 'example.test/acme/x');
  assert.equal(normRemote('ssh://git@example.test:2222'), 'example.test');
  assert.equal(normRemote('git@example.test:2222/acme/x'), 'example.test/2222/acme/x', 'scp-like: the first : is a path separator');
  assert.equal(normRemote(undefined), '');
  assert.equal(normRemote('https://'), '');
  assert.equal(require('../scripts/user-prefs.cjs').normRemote, normRemote, 'setup uses the one in user-prefs.cjs');
  assert.equal(normRemote('example.test:acme'), 'example.test/acme');
  assert.equal(normRemote('  Example.Test/Acme  '), 'example.test/acme');
  assert.equal(normRemote('https://example.test/a@b/x'), 'example.test/a@b/x', 'an @ after the first / is not userinfo');
});

test('R5/R24: an entry written host/owner matches the ssh scp-like form, the https form and a remote that is not origin', () => {
  const home = mk('ghorc-sg-home-');
  const dir = mk('ghorc-sg-dir-');
  try {
    const userFile = path.join(dir, 'user.json');
    const env = { GHORC_USER_FILE: userFile };
    const refused = (repo) => answer(home, repo, 'localFiles', { shared: false }, env);
    const cases = [
      ['git@Example.test:acme/widgets.git', true, 'scp-like ssh'],
      ['https://example.test/ACME/widgets', true, 'https'],
      ['https://example.test/other/widgets', false, 'another owner'],
      ['ssh://git@example.test:2222/acme/widgets.git', true, 'ssh with a port'],
      ['https://example.test:8443/acme/widgets', true, 'https with a port'],
      ['https://example.test/acme-x/widgets', true, 'an owner that only starts with the entry (substring rule)'],
    ];
    fs.writeFileSync(userFile, JSON.stringify({ publicRemotes: ['example.test/acme'] }));
    for (const [url, isPublic, name] of cases) {
      const repo = gitProject(url);
      try {
        assert.equal(refused(repo).code, isPublic ? 1 : 0, name);
      } finally {
        rm(repo);
      }
    }
    // an entry written as the ssh form still matches the https remote
    fs.writeFileSync(userFile, JSON.stringify({ publicRemotes: ['git@example.test:acme/widgets.git'] }));
    const https = gitProject('https://example.test/acme/widgets');
    try {
      assert.equal(refused(https).code, 1, 'entries are normalised too');
    } finally {
      rm(https);
    }
    fs.writeFileSync(userFile, JSON.stringify({ publicRemotes: ['example.test/acme'] }));
    // a remote that is not named origin, and a pushurl
    const other = gitProject();
    const push = gitProject('https://private.test/me/x');
    try {
      git(other, 'remote', 'add', 'mirror', 'git@example.test:acme/widgets.git');
      assert.equal(refused(other).code, 1, 'any remote counts, not only origin');
      git(push, 'remote', 'set-url', '--push', 'origin', 'https://example.test/acme/widgets.git');
      assert.equal(refused(push).code, 1, 'a pushurl counts');
      assert.match(screen(home, push, 'localFiles', env).publicReason, /a remote matches publicRemotes/);
    } finally {
      rm(other, push);
    }
    // an entry that normalises to nothing never matches everything
    fs.writeFileSync(userFile, JSON.stringify({ publicRemotes: ['.git', '/'] }));
    const plain = gitProject('https://example.test/anyone/x');
    try {
      assert.equal(refused(plain).code, 0);
    } finally {
      rm(plain);
    }
  } finally {
    rm(home, dir);
  }
});

test('R23: a file that git ignores through .gitignore counts as local; the item is ok and "no" keeps working', () => {
  const home = mk('ghorc-sg-home-');
  const repo = gitProject();
  try {
    assert.equal(item(home, repo, 'localFiles').ok, false);
    fs.writeFileSync(path.join(repo, '.gitignore'), '/.claude/ghorc.json\n');
    const i = item(home, repo, 'localFiles');
    assert.equal(i.ok, true);
    assert.equal(i.current, 'local (excluded)');
    assert.equal(screen(home, repo, 'localFiles').excluded, true);
    fs.writeFileSync(path.join(repo, '.gitignore'), '.claude/\n');
    assert.equal(item(home, repo, 'localFiles').ok, true, 'a broader pattern counts');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'something-else\n');
    assert.equal(item(home, repo, 'localFiles').ok, false);
  } finally {
    rm(home, repo);
  }
});
