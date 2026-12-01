'use strict';
// The leak guard (scripts/check-public.cjs). Every fixture is isolated: the home, the user file, the denylist and the git
// configuration live in a temp directory, and the terms are made-up words. Look-alike, zero-width and full-width spellings
// are written as \u escapes; strings that look like personal data are assembled from parts so that this file passes the
// pattern pass itself.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'check-public.cjs');
const ZERO_SHA = '0'.repeat(40);
const PUBLIC_URL = 'https://pub.invalid/org/repo.git';
const made = [];
test.after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

function sandbox({ user = { publicRemotes: ['pub.invalid'] }, denylist = 'word:zorblax\n' } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-cp-'));
  made.push(base);
  const home = path.join(base, 'home');
  const repo = path.join(base, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(base, 'gitconfig'), '');
  const sb = {
    base,
    home,
    repo,
    env: {
      ...process.env,
      GHORC_HOME: home,
      GHORC_USER_FILE: path.join(home, 'user.json'),
      GHORC_DENYLIST_FILE: path.join(home, 'denylist.txt'),
      GHORC_DENYLIST: '',
      CI: '',
      GITHUB_ACTIONS: '',
      GIT_CONFIG_GLOBAL: path.join(base, 'gitconfig'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Pat Tester',
      GIT_AUTHOR_EMAIL: 'pat@tester.invalid',
      GIT_COMMITTER_NAME: 'Pat Tester',
      GIT_COMMITTER_EMAIL: 'pat@tester.invalid',
      PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`,
    },
  };
  if (user !== null) fs.writeFileSync(sb.env.GHORC_USER_FILE, typeof user === 'string' ? user : JSON.stringify(user));
  if (denylist !== null) fs.writeFileSync(sb.env.GHORC_DENYLIST_FILE, denylist);
  git(sb, ['init', '-q', '-b', 'main']);
  return sb;
}

function git(sb, args, opts = {}) {
  const r = spawnSync('git', args, { cwd: opts.cwd || sb.repo, env: { ...sb.env, ...(opts.env || {}) }, encoding: 'utf8', input: opts.input });
  if (!opts.loose) assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r;
}

function commit(sb, files, message = 'add files', env = {}) {
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(sb.repo, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  git(sb, ['add', '-A']);
  git(sb, ['commit', '-q', '--allow-empty', '-m', message], { env });
  return git(sb, ['rev-parse', 'HEAD']).stdout.trim();
}

function guard(sb, args = [], opts = {}) {
  const r = spawnSync(process.execPath, [opts.script || SCRIPT, ...args], {
    cwd: opts.cwd || sb.repo,
    env: { ...sb.env, ...(opts.env || {}) },
    input: opts.input === undefined ? '' : opts.input,
    encoding: 'utf8',
  });
  return { code: r.status, out: r.stdout, err: r.stderr, all: `${r.stdout}${r.stderr}` };
}

// What git sends to a pre-push hook: the remote name and URL as arguments, one line per ref on stdin.
function push(sb, { ref = 'refs/heads/main', sha, remoteRef = ref, remoteSha = ZERO_SHA, name = 'origin', url = PUBLIC_URL, env, script, cwd } = {}) {
  return guard(sb, [name, url], { input: `${ref} ${sha} ${remoteRef} ${remoteSha}\n`, env, script, cwd });
}

const head = (sb) => git(sb, ['rev-parse', 'HEAD']).stdout.trim();
// a new commit on top of HEAD, with the HEAD before it as the id the remote already has
const step = (sb, files, message) => {
  const remoteSha = head(sb);
  return { sha: commit(sb, files, message), remoteSha };
};
const leaky = (term) => ({ 'a.txt': `line one\n${term}\nline three\n` });

test('is one self-contained file: nothing is required from ./lib or a sibling', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  assert.doesNotMatch(src, /require\(\s*['"]\.{1,2}\//);
  assert.doesNotMatch(src, /\bfetch\s*\(|https?\.request|require\(['"]node:(https?|net|dns)['"]\)/);
  assert.ok(!src.includes('\r'), 'LF only');
});

test('--help prints and exits 0', () => {
  const r = guard(sandbox(), ['--help']);
  assert.equal(r.code, 0);
  assert.match(r.out, /--install-hook/);
  assert.match(r.out, /--no-verify/);
});

// ---------------------------------------------------------------------------------------------- the four entry kinds
for (const [name, entry, text, miss] of [
  ['word', 'word:zorblax', 'const a = "zorblax";', 'const a = "zorblaxes";'],
  ['sub', 'sub:quuxify', 'x = "qu-ux-ify"', 'x = "quux"'],
  ['re', 're:plim+bo\\d', 'plimmmbo7', 'plimbo'],
  ['id', 'id:48213', 'ticket 48213 done', 'ticket 1048213 done'],
]) {
  test(`entry kind ${name}: a hit prints file, line and entry number, never the term`, () => {
    const sb = sandbox({ denylist: `# comment\n\n${entry}\n` });
    const sha = commit(sb, leaky(text));
    const r = push(sb, { sha });
    assert.equal(r.code, 1, r.all);
    assert.match(r.err, /a\.txt:2 \(commit [0-9a-f]{12}\): denylist entry #1/);
    for (const t of [entry.split(':')[1], text]) assert.ok(!r.all.includes(t), `the output holds ${t}`);
    const withShow = guard(sb, ['origin', PUBLIC_URL, '--show'], { input: `refs/heads/main ${sha} refs/heads/main ${ZERO_SHA}\n` });
    assert.match(withShow.err, new RegExp(`entry #1 \\(${entry.split(':')[1].replace(/[\\+]/g, '\\$&')}\\)`));
  });
  test(`entry kind ${name}: a near miss is not a hit`, () => {
    const sb = sandbox({ denylist: `${entry}\n` });
    const r = push(sb, { sha: commit(sb, leaky(miss)) });
    assert.equal(r.code, 0, r.all);
  });
}

test('terms under 4 characters are valid only as word: or id:', () => {
  const sb = sandbox({ denylist: 'word:zq\nid:77\n' });
  assert.equal(push(sb, { sha: commit(sb, leaky('zq here')) }).code, 1);
  const bad = sandbox({ denylist: 'word:zorblax\nsub:zq\nre:ab\n' });
  const r = push(bad, { sha: commit(bad, { 'a.txt': 'x\n' }) });
  assert.equal(r.code, 2);
  assert.match(r.err, /entry #2 invalid/);
  assert.match(r.err, /entry #3 invalid/);
  assert.doesNotMatch(r.err, /entry #1 invalid/);
  assert.ok(!r.all.includes('zorblax'));
});

test('a line without a known kind is "entry #N invalid"', () => {
  const sb = sandbox({ denylist: 'word:zorblax\nzorblax\nre:(unclosed\nid:12ab\nword:\n' });
  const r = push(sb, { sha: commit(sb, { 'a.txt': 'x\n' }) });
  assert.equal(r.code, 2);
  for (const n of [2, 3, 4, 5]) assert.match(r.err, new RegExp(`entry #${n} invalid`));
});

// ------------------------------------------------------------------------------------------------------ normalisation
for (const [name, text] of [
  ['url-encoded once', 'see zorbl%61x here'],
  ['url-encoded twice', 'see zorbl%2561x here'],
  ['split by a zero-width character', 'zor\u200bblax'],
  ['split by a soft hyphen and a word joiner', 'zo\u00adr\u2060blax'],
  ['full-width letters (NFKC)', '\uff5a\uff4f\uff52\uff42\uff4c\uff41\uff58'],
  ['a Cyrillic look-alike letter', 'z\u043erblax'],
  ['a Greek look-alike letter', 'zorbl\u03b1x'],
  ['upper case', 'ZORBLAX'],
  ['camelCase', 'myZorblaxValue'],
  ['snake and kebab case', 'my_zorblax_value my-zorblax-value'],
]) {
  test(`normalisation: ${name}`, () => {
    const sb = sandbox();
    const r = push(sb, { sha: commit(sb, leaky(text)) });
    assert.equal(r.code, 1, r.all);
  });
}

test('normalisation: a multi-word term matches camelCase, snake_case, kebab-case and plain spelling', () => {
  for (const text of ['ZorBlax', 'zor_blax', 'zor-blax', 'zor blax', 'zorblax']) {
    const sb = sandbox({ denylist: 'word:zor blax\n' });
    assert.equal(push(sb, { sha: commit(sb, leaky(text)) }).code, 1, text);
  }
});

test('normalisation: a term that spans two added lines is found as a paragraph', () => {
  const sb = sandbox({ denylist: 'word:zorblax quuxify\n' });
  const r = push(sb, { sha: commit(sb, { 'a.txt': 'start\nzorblax\nquuxify\nend\n' }) });
  assert.equal(r.code, 1, r.all);
  assert.match(r.err, /a\.txt:1 /, 'reported at the first line of the added run');
  const apart = sandbox({ denylist: 'word:zorblax quuxify\n' });
  commit(apart, { 'a.txt': 'zorblax\nmiddle\nend\n' });
  const base = head(apart);
  const second = commit(apart, { 'a.txt': 'zorblax\nmiddle\nend\nquuxify\n' });
  assert.equal(push(apart, { sha: second, remoteSha: base }).code, 0, 'the two halves are not in one added run');
});

test('only added lines count: a line that is already there is not scanned again', () => {
  const sb = sandbox();
  commit(sb, leaky('zorblax'));
  const r = push(sb, step(sb, { 'b.txt': 'clean\n' }));
  assert.equal(r.code, 0, r.all);
});

// ------------------------------------------------------------------------------------------------------ push scope
test('scope: a commit message, line by line and as a paragraph', () => {
  const sb = sandbox();
  const r = push(sb, { sha: commit(sb, { 'a.txt': 'x\n' }, 'subject\n\nbody mentions zorblax here') });
  assert.equal(r.code, 1);
  assert.match(r.err, /message:3/);
  const joined = sandbox({ denylist: 'word:zorblax quuxify\n' });
  assert.equal(push(joined, { sha: commit(joined, { 'a.txt': 'x\n' }, 'subject\n\nzorblax\nquuxify') }).code, 1);
});

test('scope: a branch name and a tag name', () => {
  const sb = sandbox();
  const sha = commit(sb, { 'a.txt': 'x\n' });
  const branch = push(sb, { sha, ref: 'refs/heads/zorblax-fix' });
  assert.equal(branch.code, 1);
  // a ref name that holds a term is named by number, never printed (R4); --show prints it
  assert.match(branch.err, /ref #1/);
  assert.ok(!branch.all.includes('zorblax'), branch.all);
  const shown = guard(sb, ['origin', PUBLIC_URL, '--show'], { input: `refs/heads/zorblax-fix ${sha} refs/heads/zorblax-fix ${ZERO_SHA}\n` });
  assert.match(shown.err, /zorblax-fix/);
  git(sb, ['tag', 'zorblax-1']);
  const tagged = push(sb, { sha, ref: 'refs/tags/zorblax-1' });
  assert.equal(tagged.code, 1);
  assert.ok(!tagged.all.includes('zorblax'), tagged.all);
});

test('scope: a tag annotation and its tagger', () => {
  const sb = sandbox();
  commit(sb, { 'a.txt': 'x\n' });
  git(sb, ['tag', '-a', 'v1', '-m', 'release notes about zorblax']);
  const tag = git(sb, ['rev-parse', 'v1']).stdout.trim();
  const r = push(sb, { sha: tag, ref: 'refs/tags/v1' });
  assert.equal(r.code, 1, r.all);
  assert.match(r.err, /annotation:1/);
  git(sb, ['tag', '-a', 'v2', '-m', 'clean'], { env: { GIT_COMMITTER_NAME: 'Zorblax Person' } });
  const tagger = push(sb, { sha: git(sb, ['rev-parse', 'v2']).stdout.trim(), ref: 'refs/tags/v2' });
  assert.equal(tagger.code, 1, tagger.all);
  assert.match(tagger.err, /header:/);
});

test('scope: a changed path', () => {
  const sb = sandbox();
  const r = push(sb, { sha: commit(sb, { 'docs/zorblax-notes.md': 'clean\n' }) });
  assert.equal(r.code, 1);
  assert.match(r.err, /\(path, commit [0-9a-f]{12}\)/);
});

test('scope: author and committer name and e-mail', () => {
  for (const [env, what] of [
    [{ GIT_AUTHOR_NAME: 'Zorblax Person' }, 'author name'],
    [{ GIT_AUTHOR_EMAIL: 'x@zorblax.invalid' }, 'author e-mail'],
    [{ GIT_COMMITTER_NAME: 'Zorblax Person' }, 'committer name'],
    [{ GIT_COMMITTER_EMAIL: 'x@zorblax.invalid' }, 'committer e-mail'],
  ]) {
    const sb = sandbox();
    const r = push(sb, { sha: commit(sb, { 'a.txt': 'x\n' }, 'clean', env) });
    assert.equal(r.code, 1, what);
    assert.match(r.err, new RegExp(what));
  }
});

test('scope: with an identity allowlist every author and committer e-mail has to be on it', () => {
  const sb = sandbox();
  fs.writeFileSync(path.join(sb.home, 'allowlist.txt'), 'identity @tester.invalid\n');
  assert.equal(push(sb, { sha: commit(sb, { 'a.txt': 'x\n' }) }).code, 0);
  const other = commit(sb, { 'b.txt': 'y\n' }, 'other', { GIT_AUTHOR_EMAIL: 'who@elsewhere.invalid' });
  const r = push(sb, { sha: other, remoteSha: git(sb, ['rev-parse', 'HEAD~1']).stdout.trim() });
  assert.equal(r.code, 1);
  assert.match(r.err, /author e-mail: not on the allowed identity list/);
});

test('scope: tracked per-user files fail outright, the shipped templates do not', () => {
  for (const rel of ['.claude/ghorc-profile.md', 'STATE.md', 'docs/HANDOFF.md', 'STATE-lessons.md', 'x/ghorc-tickets/a.md']) {
    const sb = sandbox();
    const r = push(sb, { sha: commit(sb, { [rel]: 'plain text\n' }) });
    assert.equal(r.code, 1, rel);
    assert.match(r.err, /per-user file/);
  }
  const sb = sandbox();
  assert.equal(push(sb, { sha: commit(sb, { 'templates/STATE.md': 'plain\n', 'docs/handoff.md': 'plain\n' }) }).code, 0);
  // already in an earlier push: only the paths added or changed in the pushed range count (R7)
  const old = sandbox();
  commit(old, { 'STATE.md': 'plain\n' });
  const r = push(old, step(old, { 'b.txt': 'x\n' }));
  assert.equal(r.code, 0, r.all);
  // a modified per-user file is a change: it fails
  const modified = push(old, step(old, { 'STATE.md': 'plain, edited\n' }));
  assert.equal(modified.code, 1);
  assert.match(modified.err, /per-user file/);
  // a deletion of one passes
  const base = head(old);
  fs.rmSync(path.join(old.repo, 'STATE.md'));
  git(old, ['add', '-A']);
  git(old, ['commit', '-q', '-m', 'remove it']);
  assert.equal(push(old, { sha: head(old), remoteSha: base }).code, 0);
});

test('R7: "peruser <path>" in the allowlist exempts one exact path only', () => {
  const sb = sandbox();
  fs.writeFileSync(path.join(sb.home, 'allowlist.txt'), 'peruser docs/STATE.md  # the documented example\n');
  assert.equal(push(sb, { sha: commit(sb, { 'docs/STATE.md': 'plain\n' }) }).code, 0);
  const other = push(sb, step(sb, { 'docs/more/STATE.md': 'plain\n' }));
  assert.equal(other.code, 1);
  assert.match(other.err, /per-user file/);
});

test('R7: only the shipped templates are exempt, by exact path', () => {
  const sb = sandbox();
  assert.equal(push(sb, { sha: commit(sb, { 'templates/STATE.md': 'a\n', 'templates/HANDOFF.md': 'b\n' }) }).code, 0);
  const deeper = push(sb, step(sb, { 'templates/other/STATE.md': 'a\n' }));
  assert.equal(deeper.code, 1);
  assert.equal(push(sb, step(sb, { 'templates/ghorc-profile.md': 'a\n' })).code, 1);
});

test('R7: a deleted path that holds a term is not a path finding', () => {
  const sb = sandbox();
  commit(sb, { 'zorblax-old.txt': 'plain\n', 'keep.txt': 'x\n' });
  const base = head(sb);
  fs.rmSync(path.join(sb.repo, 'zorblax-old.txt'));
  git(sb, ['add', '-A']);
  git(sb, ['commit', '-q', '-m', 'drop it']);
  const r = push(sb, { sha: head(sb), remoteSha: base });
  assert.equal(r.code, 0, r.all);
});

test('scope: a new binary file fails unless it is on the allowlist', () => {
  const sb = sandbox();
  fs.writeFileSync(path.join(sb.repo, 'logo.bin'), Buffer.from([0, 1, 2, 3, 0, 255]));
  const sha = commit(sb, { 'a.txt': 'x\n' });
  const r = push(sb, { sha });
  assert.equal(r.code, 1, r.all);
  assert.match(r.err, /logo\.bin .*binary file/);
  fs.writeFileSync(path.join(sb.home, 'allowlist.txt'), 'binary logo.bin\n');
  assert.equal(push(sb, { sha }).code, 0);
});

test('R3: a modified binary file fails as well, unless it is allowlisted', () => {
  const sb = sandbox();
  fs.writeFileSync(path.join(sb.repo, 'logo.bin'), Buffer.from([0, 1, 2, 3, 0, 255]));
  fs.writeFileSync(path.join(sb.home, 'allowlist.txt'), 'binary logo.bin\n');
  const first = commit(sb, { 'a.txt': 'x\n' });
  assert.equal(push(sb, { sha: first }).code, 0);
  fs.writeFileSync(path.join(sb.repo, 'logo.bin'), Buffer.from([0, 9, 9, 9, 0, 255]));
  const second = commit(sb, { 'a.txt': 'y\n' });
  assert.equal(push(sb, { sha: second, remoteSha: first }).code, 0, 'allowlisted');
  fs.writeFileSync(path.join(sb.home, 'allowlist.txt'), '# nothing\n');
  const r = push(sb, { sha: second, remoteSha: first });
  assert.equal(r.code, 1, r.all);
  assert.match(r.err, /logo\.bin .*binary file/);
});

test('R3: a -diff attribute does not hide text from the scan', () => {
  const sb = sandbox();
  const r = push(sb, { sha: commit(sb, { '.gitattributes': '*.dat -diff\n', 'x.dat': 'one\nzorblax\n' }) });
  assert.equal(r.code, 1, r.all);
  assert.match(r.err, /x\.dat:2/);
  const info = sandbox();
  fs.mkdirSync(path.join(info.repo, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(info.repo, '.git', 'info', 'attributes'), '*.dat binary\n');
  assert.equal(push(info, { sha: commit(info, { 'x.dat': 'one\nzorblax\n' }) }).code, 1);
});

test('R3: UTF-16 text with a byte order mark is decoded and scanned', () => {
  const sb = sandbox();
  const body = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('first\nzorblax\n', 'utf16le')]);
  fs.writeFileSync(path.join(sb.repo, 'wide.txt'), body);
  const r = push(sb, { sha: commit(sb, { 'a.txt': 'x\n' }) });
  assert.equal(r.code, 1, r.all);
  assert.match(r.err, /wide\.txt:2 .*denylist entry #1/);
  assert.ok(!r.all.includes('zorblax'));
});

test('an allowlist entry "allow <path> <N>" silences one entry in one file only', () => {
  const sb = sandbox();
  const sha = commit(sb, { 'a.txt': 'zorblax\n', 'b.txt': 'zorblax\n' });
  fs.writeFileSync(path.join(sb.home, 'allowlist.txt'), 'allow a.txt 1\n');
  const r = push(sb, { sha });
  assert.equal(r.code, 1);
  assert.match(r.err, /b\.txt:1/);
  assert.doesNotMatch(r.err, /a\.txt:1/);
});

test('a deleted ref sends no text and is not scanned', () => {
  const sb = sandbox();
  const r = guard(sb, ['origin', PUBLIC_URL], { input: `(delete) ${ZERO_SHA} refs/heads/zorblax ${'1'.repeat(40)}\n` });
  assert.equal(r.code, 0, r.all);
});

// A sandbox with a local bare repository as the public remote "origin" (public because the user file says so).
function remoteSandbox({ install = false } = {}) {
  const sb = sandbox();
  const bare = path.join(sb.base, 'pubremote.git');
  git(sb, ['init', '-q', '--bare', bare]);
  git(sb, ['remote', 'add', 'origin', bare]);
  fs.writeFileSync(sb.env.GHORC_USER_FILE, JSON.stringify({ publicRemotes: ['pubremote.git'] }));
  if (install) assert.equal(guard(sb, ['--install-hook']).code, 0);
  return { sb, bare, url: git(sb, ['config', '--get', 'remote.origin.url']).stdout.trim() };
}
const stateFile = (sb) => path.join(sb.repo, '.git', 'ghorc-check-public.seen');
const VERBOSE = { GHORC_CHECK_VERBOSE: '1' };

test('R1: --baseline records what the remote-tracking refs hold; a new branch is then scanned from its own commits only', () => {
  const { sb, url } = remoteSandbox();
  commit(sb, leaky('zorblax')); // a term in old history that is already public
  git(sb, ['push', '-q', '--no-verify', 'origin', 'main']);
  const b = guard(sb, ['--baseline', 'origin']);
  assert.equal(b.code, 0, b.all);
  assert.match(b.out, /baseline: 1 tip\(s\) recorded as already public for 1 push URL\(s\)/);
  assert.ok(!b.all.includes('pubremote'), 'no URL is printed');
  git(sb, ['checkout', '-q', '-b', 'topic']);
  const clean = commit(sb, { 'b.txt': 'fine\n' });
  const ok = push(sb, { sha: clean, ref: 'refs/heads/topic', name: 'origin', url, env: VERBOSE });
  assert.equal(ok.code, 0, ok.all);
  assert.match(ok.err, /1 commit\(s\) scanned/);
  const dirty = commit(sb, { 'c.txt': 'zorblax again\n' });
  const r = push(sb, { sha: dirty, ref: 'refs/heads/topic', name: 'origin', url });
  assert.equal(r.code, 1);
  assert.match(r.err, /c\.txt:1/);
  assert.doesNotMatch(r.err, /a\.txt/);
});

test('R1: --baseline refuses a remote that does not exist and a missing name', () => {
  const { sb } = remoteSandbox();
  assert.equal(guard(sb, ['--baseline', 'nosuch']).code, 2);
  assert.equal(guard(sb, ['--baseline']).code, 2);
  assert.equal(guard(sb, ['--baseline=nosuch']).code, 2);
  assert.ok(!fs.existsSync(stateFile(sb)));
});

test('R1: remote-tracking refs are not trusted: a remote re-pointed with set-url gets its whole history scanned', () => {
  const sb = sandbox();
  const priv = path.join(sb.base, 'private.git');
  const pub = path.join(sb.base, 'pubremote.git');
  git(sb, ['init', '-q', '--bare', priv]);
  git(sb, ['init', '-q', '--bare', pub]);
  fs.writeFileSync(sb.env.GHORC_USER_FILE, JSON.stringify({ publicRemotes: ['pubremote.git'] }));
  git(sb, ['remote', 'add', 'origin', priv]);
  assert.equal(guard(sb, ['--install-hook']).code, 0);
  commit(sb, leaky('zorblax'), 'old work');
  git(sb, ['push', '-q', 'origin', 'main']); // a private remote: not scanned
  git(sb, ['remote', 'set-url', 'origin', pub]);
  git(sb, ['checkout', '-q', '-b', 'topic']);
  commit(sb, { 'b.txt': 'clean\n' });
  const blocked = git(sb, ['push', 'origin', 'topic'], { loose: true });
  assert.notEqual(blocked.status, 0, blocked.stderr);
  assert.match(blocked.stderr, /denylist entry #1/);
  assert.equal(git(sb, ['ls-remote', pub]).stdout.trim(), '', 'nothing reached the public remote');
});

test('R1: a second push URL gets its whole history scanned too', () => {
  const sb = sandbox();
  const priv = path.join(sb.base, 'private.git');
  const pub = path.join(sb.base, 'pubremote.git');
  git(sb, ['init', '-q', '--bare', priv]);
  git(sb, ['init', '-q', '--bare', pub]);
  fs.writeFileSync(sb.env.GHORC_USER_FILE, JSON.stringify({ publicRemotes: ['pubremote.git'] }));
  git(sb, ['remote', 'add', 'origin', priv]);
  assert.equal(guard(sb, ['--install-hook']).code, 0);
  commit(sb, leaky('zorblax'), 'old work');
  git(sb, ['push', '-q', 'origin', 'main']);
  git(sb, ['remote', 'set-url', '--push', 'origin', pub]);
  const blocked = git(sb, ['push', 'origin', 'main'], { loose: true });
  assert.notEqual(blocked.status, 0, blocked.stderr);
  assert.equal(git(sb, ['ls-remote', pub]).stdout.trim(), '');
});

test('R1: after a clean push a new branch is scanned from its own commits, not from the root', () => {
  const { sb, url } = remoteSandbox();
  commit(sb, { 'a.txt': 'one\n' });
  const tip = commit(sb, { 'b.txt': 'two\n' });
  const first = push(sb, { sha: tip, name: 'origin', url, env: VERBOSE });
  assert.equal(first.code, 0, first.all);
  assert.match(first.err, /2 commit\(s\) scanned/);
  assert.ok(fs.existsSync(stateFile(sb)), 'the clean scan was recorded');
  git(sb, ['checkout', '-q', '-b', 'topic']);
  const next = commit(sb, { 'c.txt': 'three\n' });
  const second = push(sb, { sha: next, ref: 'refs/heads/topic', name: 'origin', url, env: VERBOSE });
  assert.equal(second.code, 0, second.all);
  assert.match(second.err, /1 commit\(s\) scanned/);
  const other = push(sb, { sha: next, ref: 'refs/heads/topic', name: 'origin', url: 'https://pubremote.git.invalid/other/repo.git', env: VERBOSE });
  assert.match(other.err, /3 commit\(s\) scanned/, 'another URL has no state');
});

test('R1: a blocked scan is not recorded', () => {
  const { sb, url } = remoteSandbox();
  const sha = commit(sb, leaky('zorblax'));
  assert.equal(push(sb, { sha, name: 'origin', url }).code, 1);
  assert.ok(!fs.existsSync(stateFile(sb)));
  assert.equal(push(sb, { sha, name: 'origin', url }).code, 1, 'and it is blocked again');
});

test('R1: a changed denylist or allowlist empties the state: everything is scanned again', () => {
  const { sb, url } = remoteSandbox();
  commit(sb, leaky('zorblax'));
  git(sb, ['push', '-q', '--no-verify', 'origin', 'main']);
  assert.equal(guard(sb, ['--baseline', 'origin']).code, 0);
  git(sb, ['checkout', '-q', '-b', 'topic']);
  const sha = commit(sb, { 'b.txt': 'fine\n' });
  assert.equal(push(sb, { sha, ref: 'refs/heads/topic', name: 'origin', url }).code, 0);
  fs.appendFileSync(sb.env.GHORC_DENYLIST_FILE, 'word:quuxify\n');
  const r = push(sb, { sha, ref: 'refs/heads/topic', name: 'origin', url });
  assert.equal(r.code, 1, r.all);
  assert.match(r.err, /a\.txt:2/);
  assert.equal(guard(sb, ['--baseline', 'origin']).code, 0);
  assert.equal(push(sb, { sha, ref: 'refs/heads/topic', name: 'origin', url }).code, 0);
  fs.writeFileSync(path.join(sb.home, 'allowlist.txt'), '# a rule changes the content\n');
  assert.equal(push(sb, { sha, ref: 'refs/heads/topic', name: 'origin', url }).code, 1);
});

test('R1: a missing, unreadable or malformed state file means a full scan, never a pass', () => {
  for (const damage of ['{not json', '[]', '{"hash":1}', '{"v":1,"hash":"x","urls":5}', '', null]) {
    const { sb, url } = remoteSandbox();
    commit(sb, leaky('zorblax'));
    git(sb, ['push', '-q', '--no-verify', 'origin', 'main']);
    assert.equal(guard(sb, ['--baseline', 'origin']).code, 0);
    git(sb, ['checkout', '-q', '-b', 'topic']);
    const sha = commit(sb, { 'b.txt': 'fine\n' });
    assert.equal(push(sb, { sha, ref: 'refs/heads/topic', name: 'origin', url }).code, 0, 'with the state');
    if (damage === null) {
      fs.rmSync(stateFile(sb));
      fs.mkdirSync(stateFile(sb)); // unreadable as a file
    } else fs.writeFileSync(stateFile(sb), damage);
    const r = push(sb, { sha, ref: 'refs/heads/topic', name: 'origin', url });
    assert.equal(r.code, 1, `${damage}: ${r.all}`);
  }
});

test('R1: the remote ids git sends on stdin are the negatives, when the object exists locally', () => {
  const a = sandbox();
  const known = commit(a, leaky('zorblax'));
  const next = commit(a, { 'b.txt': 'fine\n' });
  assert.equal(push(a, { sha: next, remoteSha: known }).code, 0);
  const b = sandbox();
  commit(b, leaky('zorblax'));
  const tip = commit(b, { 'b.txt': 'fine\n' });
  assert.equal(push(b, { sha: tip, remoteSha: 'f'.repeat(40) }).code, 1, 'an unknown remote id vouches for nothing');
});

// ------------------------------------------------------------------------------------- v9: what the record may vouch for
test('M1: a shallow repository scans what it sees, says so, records nothing; after it is deepened the deeper term blocks', () => {
  const { pathToFileURL } = require('node:url');
  const src = sandbox();
  commit(src, { 'a.txt': 'contact zorblax\n' }, 'c1 adds a term line');
  commit(src, { 'a.txt': 'contact removed\n' }, 'c2 removes it');
  commit(src, { 'b.txt': 'clean\n' }, 'c3');
  const work = path.join(src.base, 'work');
  git(src, ['clone', '-q', '--depth', '1', pathToFileURL(src.repo).href, work]);
  const sb = { ...src, repo: work };
  assert.equal(git(sb, ['rev-parse', '--is-shallow-repository']).stdout.trim(), 'true');
  const tip = commit(sb, { 'c.txt': 'new work\n' }, 'c4');
  const first = push(sb, { sha: tip, env: VERBOSE });
  assert.equal(first.code, 0, first.all);
  assert.match(first.err, /2 commit\(s\) scanned/);
  assert.match(first.err, /shallow.*truncated/);
  assert.ok(!fs.existsSync(stateFile(sb)), 'nothing is recorded from a truncated history');
  git(sb, ['fetch', '-q', '--unshallow', 'origin']);
  const second = push(sb, { sha: tip, env: VERBOSE });
  assert.equal(second.code, 1, second.all);
  assert.match(second.err, /4 commit\(s\) scanned/);
  assert.match(second.err, /a\.txt:1/);
  assert.doesNotMatch(second.err, /shallow/);
});

test('M1: --baseline refuses in a shallow repository', () => {
  const { pathToFileURL } = require('node:url');
  const src = sandbox();
  commit(src, { 'a.txt': 'one\n' });
  commit(src, { 'b.txt': 'two\n' });
  const work = path.join(src.base, 'work');
  git(src, ['clone', '-q', '--depth', '1', pathToFileURL(src.repo).href, work]);
  const sb = { ...src, repo: work };
  const r = guard(sb, ['--baseline', 'origin']);
  assert.equal(r.code, 2, r.all);
  assert.match(r.err, /shallow/);
  assert.ok(!fs.existsSync(stateFile(sb)));
});

test('M1: a graft file does not hide a commit from the scan', () => {
  const sb = sandbox();
  const first = commit(sb, { 'a.txt': 'one\n' }, 'one');
  commit(sb, { 'b.txt': 'two\n' }, 'message with zorblax');
  const tip = commit(sb, { 'c.txt': 'three\n' }, 'three');
  fs.mkdirSync(path.join(sb.repo, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(sb.repo, '.git', 'info', 'grafts'), `${tip} ${first}\n`);
  const r = push(sb, { sha: tip, env: VERBOSE });
  assert.equal(r.code, 1, r.all);
  assert.match(r.err, /3 commit\(s\) scanned/);
  assert.match(r.err, /message/);
  assert.ok(!fs.existsSync(stateFile(sb)));
});

test('M2: --baseline refuses a remote whose fetch URL is not among its push URLs; the help says so', () => {
  const { sb } = remoteSandbox();
  commit(sb, leaky('zorblax'));
  git(sb, ['push', '-q', '--no-verify', 'origin', 'main']);
  git(sb, ['remote', 'set-url', '--push', 'origin', path.join(sb.base, 'elsewhere.git')]);
  const r = guard(sb, ['--baseline', 'origin']);
  assert.equal(r.code, 2, r.all);
  assert.match(r.err, /a push URL of that remote differs from the URL it reads from/);
  assert.doesNotMatch(r.err, /re-pointed/, 'the message does not claim to catch a set-url');
  assert.ok(!r.all.includes('elsewhere') && !r.all.includes('pubremote') && !r.all.includes(sb.base), 'no URL is printed');
  assert.ok(!fs.existsSync(stateFile(sb)));
  // the same URL twice (a pushurl equal to the url) is fine
  git(sb, ['remote', 'set-url', '--push', 'origin', git(sb, ['config', '--get', 'remote.origin.url']).stdout.trim()]);
  assert.equal(guard(sb, ['--baseline', 'origin']).code, 0);
  const help = guard(sb, ['--help']).out;
  assert.match(help, /a push URL differs from the read URL/);
  assert.match(help, /shallow/);
});

test('P3: the help does not claim that a re-pointed remote is refused; it says the guard cannot tell', () => {
  const help = guard(sandbox(), ['--help']).out;
  const flat = help.replace(/\s+/g, ' ');
  assert.match(flat, /It cannot tell a remote re-pointed with git remote set-url from an unchanged one: never run it after git remote set-url; run git fetch --prune <remote> first if in doubt\./);
  assert.doesNotMatch(flat, /or a remote re-pointed with git remote set-url\): those refs/);
  // the remote that was re-pointed is NOT refused (the guard cannot tell); the warning is all there is
  const { sb } = remoteSandbox();
  git(sb, ['remote', 'set-url', 'origin', path.join(sb.base, 'otherplace.git')]);
  assert.equal(guard(sb, ['--baseline', 'origin']).code, 0);
});

test('P4: the header and the help say "no network call of its own" and name the partial clone', () => {
  const flat = guard(sandbox(), ['--help']).out.replace(/\s+/g, ' ');
  assert.match(flat, /It makes no network call of its own; in a partial clone git itself may download the objects a scan needs\./);
  assert.doesNotMatch(flat, /never fetches/);
  assert.match(fs.readFileSync(SCRIPT, 'utf8').split('\n').slice(0, 8).join(' ').replace(/ \/\/ /g, ' '), /no network call of its own.*partial clone git itself may download the objects a scan needs/);
});

test('P5: --baseline compares local paths exactly: x and x.git are two repositories; host URLs are compared normalised', () => {
  const { sb } = remoteSandbox();
  commit(sb, { 'a.txt': 'one\n' });
  const readPath = path.join(sb.base, 'pubremote');
  const pushPath = path.join(sb.base, 'pubremote.git');
  git(sb, ['remote', 'set-url', 'origin', readPath]);
  git(sb, ['remote', 'set-url', '--push', 'origin', pushPath]);
  const r = guard(sb, ['--baseline', 'origin']);
  assert.equal(r.code, 2, r.all);
  assert.match(r.err, /differs from the URL it reads from/);
  assert.ok(!fs.existsSync(stateFile(sb)));
  // https to read and ssh to push, one host and path: the same repository
  git(sb, ['remote', 'set-url', 'origin', 'https://pub.invalid/org/repo.git']);
  git(sb, ['remote', 'set-url', '--push', 'origin', 'git@pub.invalid:org/repo.git']);
  assert.equal(guard(sb, ['--baseline', 'origin']).code, 0);
  // and one push URL out of two that differs is refused
  git(sb, ['remote', 'set-url', '--add', '--push', 'origin', 'https://pub.invalid/org/other.git']);
  assert.equal(guard(sb, ['--baseline', 'origin']).code, 2);
});

test('P7: the record drops the user part of a scheme URL', () => {
  const { sb } = remoteSandbox();
  commit(sb, { 'a.txt': 'one\n' });
  const tip = commit(sb, { 'b.txt': 'two\n' });
  const withUser = `https://dev:${'tok'}123@pub.invalid/org/pubremote.git`;
  const bare = 'https://pub.invalid/org/pubremote.git';
  assert.match(push(sb, { sha: tip, url: withUser, env: VERBOSE }).err, /2 commit\(s\) scanned/);
  const text = fs.readFileSync(stateFile(sb), 'utf8');
  assert.ok(!text.includes('tok123') && !text.includes('dev:'), 'no credential in the record');
  assert.deepEqual(Object.keys(JSON.parse(text).urls), [bare]);
  const next = commit(sb, { 'c.txt': 'three\n' });
  assert.match(push(sb, { sha: next, url: bare, env: VERBOSE }).err, /1 commit\(s\) scanned/, 'the same URL without the user part uses it');
});

test('P1: a file at the old graft-file name in the temp directory does not hide a commit', () => {
  const sb = sandbox();
  const first = commit(sb, { 'a.txt': 'one\n' }, 'one');
  commit(sb, { 'b.txt': 'two\n' }, 'message with zorblax');
  const tip = commit(sb, { 'c.txt': 'three\n' }, 'three');
  const tmp = path.join(sb.base, 'tmpdir');
  fs.mkdirSync(tmp);
  fs.writeFileSync(path.join(tmp, 'ghorc-check-public-no-such-graft-file'), `${tip} ${first}\n`);
  const r = push(sb, { sha: tip, env: { ...VERBOSE, TMPDIR: tmp, TEMP: tmp, TMP: tmp } });
  assert.equal(r.code, 1, r.all);
  assert.match(r.err, /3 commit\(s\) scanned/);
  // the path the guard uses is a child of its own file: it cannot exist
  assert.match(fs.readFileSync(SCRIPT, 'utf8'), /path\.join\(__filename, 'no-grafts'\)/);
});

test('P2: a tip that is not a commit after peeling is a finding, also a marker chain deeper than the cap', () => {
  const sb = sandbox();
  commit(sb, { 'a.txt': 'fine\n' });
  const blob = git(sb, ['hash-object', '-w', '--stdin'], { input: 'a blob with zorblax\n' }).stdout.trim();
  const chain = (n) => {
    let obj = blob;
    let type = 'blob';
    for (let i = 1; i <= n; i++) {
      const body = `object ${obj}\ntype ${type}\ntag marker${i}\ntagger Pat Tester <pat@tester.invalid> 0 +0000\n\nnote ${i}\n`;
      obj = git(sb, ['hash-object', '-t', 'tag', '-w', '--stdin'], { input: body }).stdout.trim();
      type = 'tag';
    }
    return obj;
  };
  const five = push(sb, { ref: 'refs/tags/m5', sha: chain(5) });
  assert.equal(five.code, 1, five.all);
  assert.match(five.err, /a ref on a tree or blob is not scanned/);
  const six = push(sb, { ref: 'refs/tags/m6', sha: chain(6) });
  assert.equal(six.code, 1, six.all);
  assert.match(six.err, /a ref on more than 5 nested tags is not scanned/);
  assert.equal(push(sb, { sha: head(sb) }).code, 0, 'a branch on a commit is still fine');
});

test('M3: a ref on a tree or a blob is a finding: it holds no commit, so nothing would be scanned', () => {
  const sb = sandbox();
  commit(sb, { 'a.txt': 'fine\n' });
  const blob = git(sb, ['hash-object', '-w', '--stdin'], { input: 'a blob with zorblax\n' }).stdout.trim();
  const tree = git(sb, ['rev-parse', 'HEAD^{tree}']).stdout.trim();
  git(sb, ['tag', 'blob-marker', blob]);
  git(sb, ['tag', 'tree-marker', tree]);
  git(sb, ['tag', '-a', '-m', 'note', 'blob-note', blob]);
  const annotated = git(sb, ['rev-parse', 'blob-note']).stdout.trim();
  for (const [ref, sha] of [['refs/tags/blob-marker', blob], ['refs/tags/tree-marker', tree], ['refs/tags/blob-note', annotated]]) {
    const r = push(sb, { ref, sha });
    assert.equal(r.code, 1, `${ref}: ${r.all}`);
    assert.match(r.err, /a ref on a tree or blob is not scanned/);
  }
  assert.equal(push(sb, { sha: head(sb) }).code, 0, 'a branch on a commit is still fine');
});

test('M4: the record is keyed by the URL as git passed it: x.git and x are two repositories', () => {
  const { sb } = remoteSandbox();
  commit(sb, { 'a.txt': 'one\n' });
  const tip = commit(sb, { 'b.txt': 'two\n' });
  const dotGit = path.join(sb.base, 'pubremote.git');
  const bare = path.join(sb.base, 'pubremote');
  const first = push(sb, { sha: tip, url: dotGit, env: VERBOSE });
  assert.equal(first.code, 0, first.all);
  assert.match(first.err, /2 commit\(s\) scanned/);
  const other = push(sb, { sha: tip, url: bare, env: VERBOSE });
  assert.match(other.err, /2 commit\(s\) scanned/, 'another spelling has no record');
  const again = push(sb, { sha: commit(sb, { 'c.txt': 'three\n' }), url: dotGit, env: VERBOSE });
  assert.match(again.err, /1 commit\(s\) scanned/, 'the same spelling does');
});

test('M4: a relative URL is made absolute: the same string from another checkout is another repository', () => {
  const { sb } = remoteSandbox();
  commit(sb, { 'a.txt': 'one\n' });
  const tip = commit(sb, { 'b.txt': 'two\n' });
  const rel = '../pubremote.git';
  assert.match(push(sb, { sha: tip, url: rel, env: VERBOSE }).err, /2 commit\(s\) scanned/);
  const keys = Object.keys(JSON.parse(fs.readFileSync(stateFile(sb), 'utf8')).urls);
  assert.ok(keys.length === 1 && path.isAbsolute(keys[0]), keys.join(','));
  const deep = path.join(sb.base, 'deep', 'wt');
  git(sb, ['worktree', 'add', '-q', '-b', 'wt', deep]);
  const r = push(sb, { sha: tip, url: rel, env: VERBOSE, cwd: deep });
  assert.match(r.err, /2 commit\(s\) scanned/, `from another depth: ${r.all}`);
});

test('M5b: "plain text at the tip" counts only the pushed tips that contain the commit', () => {
  const sb = sandbox();
  const base = commit(sb, { 'base.txt': 'base\n' });
  git(sb, ['checkout', '-q', '-b', 'a']);
  const a = commit(sb, { 'data.dat': 'plain text\n' }, 'text on a');
  git(sb, ['checkout', '-q', '-b', 'b', base]);
  commit(sb, { 'data.dat': Buffer.from([0, 1, 2, 0]) }, 'binary on b');
  fs.rmSync(path.join(sb.repo, 'data.dat'));
  const b = commit(sb, { 'e.txt': 'gone\n' }, 'binary deleted again on b');
  const both = guard(sb, ['origin', PUBLIC_URL], { input: `refs/heads/a ${a} refs/heads/a ${ZERO_SHA}\nrefs/heads/b ${b} refs/heads/b ${ZERO_SHA}\n` });
  assert.equal(both.code, 1, both.all);
  assert.match(both.err, /binary file/);
  assert.equal(push(sb, { ref: 'refs/heads/a', sha: a }).code, 0, 'the text branch alone is fine');
});

test('M6: a guard call that something follows on its line, or a run line that can lose its exit code, is not "installed"', () => {
  const { sb } = remoteSandbox();
  const hook = path.join(sb.repo, '.git', 'hooks', 'pre-push');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, '#!/bin/sh\necho mine\n');
  const call = 'node "$(git rev-parse --git-common-dir)/ghorc-check-public.cjs" "$@"';
  const block = pasteBlock(guard(sb, ['--install-hook']).out);
  assert.equal(block.length, 4);
  const exit = / \|\| exit \$\?$/;
  assert.match(block[2], exit);
  const withRun = (run) => ['#!/bin/sh', block[0], block[1], run, block[3], ''].join('\n');
  for (const [name, text, state] of [
    ['the call and || true', `#!/bin/sh\n${call} || true\n`, 'missing'],
    ['the call and ; exit 0', `#!/bin/sh\n${call}; exit 0\n`, 'missing'],
    ['the call in the background', `#!/bin/sh\n${call} &\n`, 'missing'],
    ['the run line and || true', withRun(block[2].replace(exit, ' || true')), 'missing'],
    ['the run line without || exit $?', withRun(block[2].replace(exit, '')), 'missing'],
    ['the run line in the background', withRun(`${block[2]} &`), 'missing'],
    ['the call and || exit $?', `#!/bin/sh\n${call} || exit $?\n`, 'installed'],
    ['the block as printed', withRun(block[2]), 'installed'],
  ]) {
    fs.writeFileSync(hook, text);
    assert.match(guard(sb, ['--preflight']).out, new RegExp(`^hook: ${state}$`, 'm'), name);
  }
});

test('M9: the hook says the copy is missing without printing its absolute path', () => {
  const { sb, bare } = remoteSandbox({ install: true });
  fs.rmSync(path.join(sb.repo, '.git', 'ghorc-check-public.cjs'));
  commit(sb, { 'a.txt': 'fine\n' });
  const r = git(sb, ['push', 'origin', 'main'], { loose: true });
  assert.notEqual(r.status, 0);
  const line = r.stderr.split('\n').find((l) => /is missing/.test(l));
  assert.ok(line, r.stderr);
  assert.match(line, /ghorc-check-public\.cjs is missing from the git directory/);
  assert.ok(!line.includes(sb.base), line);
  assert.equal(git(sb, ['ls-remote', bare]).stdout.trim(), '');
});

test('M9: the record belongs to one text of the guard: a changed guard rescans', () => {
  const { sb, url } = remoteSandbox();
  commit(sb, { 'a.txt': 'one\n' });
  const tip = commit(sb, { 'b.txt': 'two\n' });
  assert.match(push(sb, { sha: tip, url, env: VERBOSE }).err, /2 commit\(s\) scanned/);
  const next = commit(sb, { 'c.txt': 'three\n' });
  assert.match(push(sb, { sha: next, url, env: VERBOSE }).err, /1 commit\(s\) scanned/, 'the same guard trusts its record');
  const newer = path.join(sb.base, 'guard-newer.cjs');
  fs.writeFileSync(newer, `${fs.readFileSync(SCRIPT, 'utf8')}\n// a later fix\n`);
  const last = commit(sb, { 'd.txt': 'four\n' });
  assert.match(push(sb, { sha: last, url, env: VERBOSE, script: newer }).err, /4 commit\(s\) scanned/, 'another guard text rescans');
});

// ----------------------------------------------------------------------------------------- public or not, fail closed
test('a remote that is not public is not scanned, whatever its name says', () => {
  const sb = sandbox({ denylist: null });
  const sha = commit(sb, leaky('zorblax'));
  const r = push(sb, { sha, url: 'https://private.invalid/org/repo.git', name: 'pub.invalid' });
  assert.equal(r.code, 0, r.all);
});

test('publicRemotes: the URL contains the pattern, compared without regard to case', () => {
  const sb = sandbox({ user: { publicRemotes: ['PUB.Invalid/ORG'] } });
  const sha = commit(sb, leaky('zorblax'));
  assert.equal(push(sb, { sha, url: 'https://PUB.invalid/ORG/x.git' }).code, 1);
  assert.equal(push(sb, { sha, url: 'https://pub.invalid/other/repo.git' }).code, 0);
});

test('the repository root with the ghorc manifest is public without any publicRemotes', () => {
  const sb = sandbox({ user: null });
  const sha = commit(sb, { '.claude-plugin/plugin.json': '{"name":"ghorc","version":"1.0.0"}\n', ...leaky('zorblax') });
  const r = push(sb, { sha, url: 'https://anywhere.invalid/x.git' });
  assert.equal(r.code, 1, r.all);
  const other = sandbox({ user: null });
  assert.equal(push(other, { sha: commit(other, { '.claude-plugin/plugin.json': '{"name":"other"}\n', ...leaky('zorblax') }), url: 'https://anywhere.invalid/x.git' }).code, 0);
});

for (const [name, content, state] of [
  ['missing', null, 'missing'],
  ['empty', '# nothing here\n\n', 'empty'],
  ['unparsable', 'word:zorblax\nnot an entry\n', 'unparsable'],
]) {
  test(`fail closed: a ${name} denylist blocks a push to a public remote`, () => {
    const sb = sandbox({ denylist: content });
    const sha = commit(sb, { 'a.txt': 'clean\n' });
    const r = push(sb, { sha });
    assert.equal(r.code, 2, r.all);
    assert.match(r.err, new RegExp(`denylist ${state}`));
    assert.equal(push(sb, { sha, url: 'https://private.invalid/x.git' }).code, 0, 'a private remote is not blocked');
  });
}

test('fail closed: an unparsable user file blocks, the guard cannot tell what is public', () => {
  for (const user of ['{not json', '{"publicRemotes": "pub.invalid"}', '{"publicRemotes": [""]}', '[]']) {
    const sb = sandbox({ user });
    const r = push(sb, { sha: commit(sb, { 'a.txt': 'clean\n' }) });
    assert.equal(r.code, 2, user);
    assert.match(r.err, /user file/);
  }
});

test('--range scans like a push to a public remote, with no range the commits not on any remote', () => {
  const sb = sandbox();
  const first = commit(sb, { 'a.txt': 'clean\n' });
  commit(sb, { 'b.txt': 'zorblax\n' });
  assert.equal(guard(sb, ['--range', `${first}..HEAD`]).code, 1);
  assert.equal(guard(sb, ['--range', `${first}..${first}`]).code, 0);
  assert.equal(guard(sb, []).code, 1);
  const none = sandbox({ denylist: null });
  commit(none, { 'a.txt': 'x\n' });
  assert.equal(guard(none, ['--range', 'HEAD']).code, 2);
  assert.equal(guard(none, ['--range']).code, 2);
});

test('outside a git repository the guard cannot run', () => {
  const sb = sandbox();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-cp-nogit-'));
  made.push(dir);
  for (const flag of ['--ci', '--preflight', '--install-hook']) assert.equal(guard(sb, [flag], { cwd: dir, env: { GIT_CEILING_DIRECTORIES: path.dirname(dir) } }).code, 2, flag);
});

// ------------------------------------------------------------------------------------------ preflight and the hook
test('--preflight reports hook, copy, denylist and user file', () => {
  const sb = sandbox();
  let r = guard(sb, ['--preflight']);
  assert.equal(r.code, 1);
  assert.match(r.out, /^hook: missing$/m);
  assert.match(r.out, /^denylist: present$/m);
  assert.match(r.out, /user file: present, 1 public remote pattern/);
  assert.equal(guard(sb, ['--install-hook']).code, 0);
  r = guard(sb, ['--preflight']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^hook: installed$/m);
  assert.match(r.out, /^copy: current$/m);
  fs.appendFileSync(path.join(sb.repo, '.git', 'ghorc-check-public.cjs'), '\n// changed\n');
  fs.mkdirSync(path.join(sb.repo, 'scripts'), { recursive: true });
  fs.copyFileSync(SCRIPT, path.join(sb.repo, 'scripts', 'check-public.cjs'));
  r = guard(sb, ['--preflight']);
  assert.equal(r.code, 1);
  assert.match(r.out, /^copy: stale$/m);
});

for (const [name, content, state, code] of [
  ['missing', null, 'missing', 2],
  ['empty', '\n', 'empty', 2],
  ['unparsable', 'word:zorblax\nsub:ab\n', 'unparsable', 2],
]) {
  test(`--preflight: denylist ${name}`, () => {
    const sb = sandbox({ denylist: content });
    const r = guard(sb, ['--preflight']);
    assert.equal(r.code, code);
    assert.match(r.out, new RegExp(`^denylist: ${state}$`, 'm'));
    if (state === 'unparsable') {
      assert.match(r.out, /entry #2 invalid/);
      assert.ok(!r.out.includes('zorblax'));
    }
  });
}

test('--install-hook in a plain repository: LF, #!/bin/sh, a copy in .git, idempotent', () => {
  const sb = sandbox();
  const r = guard(sb, ['--install-hook']);
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /^hook: installed$/m);
  const hook = fs.readFileSync(path.join(sb.repo, '.git', 'hooks', 'pre-push'), 'utf8');
  assert.ok(hook.startsWith('#!/bin/sh\n'));
  assert.ok(!hook.includes('\r'));
  assert.match(hook, /exec node "\$copy" "\$@"/);
  assert.equal(fs.readFileSync(path.join(sb.repo, '.git', 'ghorc-check-public.cjs'), 'utf8'), fs.readFileSync(SCRIPT, 'utf8').replace(/\r\n/g, '\n'));
  assert.equal(guard(sb, ['--install-hook']).code, 0);
  assert.equal(git(sb, ['status', '--porcelain']).stdout.trim(), '', 'nothing in the working tree');
});

test('--install-hook from a linked worktree writes to the common git directory', () => {
  const sb = sandbox();
  commit(sb, { 'a.txt': 'x\n' });
  const wt = path.join(sb.base, 'wt');
  git(sb, ['worktree', 'add', '-q', wt, '-b', 'other']);
  const r = guard(sb, ['--install-hook'], { cwd: wt });
  assert.equal(r.code, 0, r.all);
  assert.ok(fs.existsSync(path.join(sb.repo, '.git', 'hooks', 'pre-push')));
  assert.ok(fs.existsSync(path.join(sb.repo, '.git', 'ghorc-check-public.cjs')));
  assert.match(guard(sb, ['--preflight'], { cwd: wt }).out, /^hook: installed$/m);
});

test('--install-hook does not write over core.hooksPath or a foreign pre-push hook', () => {
  const sb = sandbox();
  git(sb, ['config', 'core.hooksPath', path.join(sb.base, 'elsewhere')]);
  let r = guard(sb, ['--install-hook']);
  assert.equal(r.code, 1);
  assert.match(r.out, /core\.hooksPath is set/);
  assert.ok(!fs.existsSync(path.join(sb.repo, '.git', 'hooks', 'pre-push')));
  assert.ok(!fs.existsSync(path.join(sb.base, 'elsewhere', 'pre-push')));
  git(sb, ['config', '--unset', 'core.hooksPath']);
  const hooks = path.join(sb.repo, '.git', 'hooks');
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(path.join(hooks, 'pre-push'), '#!/bin/sh\necho mine\n');
  r = guard(sb, ['--install-hook']);
  assert.equal(r.code, 1);
  assert.match(r.out, /not the ghorc one|not overwritten/);
  assert.equal(fs.readFileSync(path.join(hooks, 'pre-push'), 'utf8'), '#!/bin/sh\necho mine\n');
  assert.match(guard(sb, ['--preflight']).out, /^hook: missing$/m);
});

test('the installed copy, run by git from a temp repository, blocks and lets a push through', () => {
  const sb = sandbox();
  const bare = path.join(sb.base, 'pubremote.git');
  git(sb, ['init', '-q', '--bare', bare]);
  git(sb, ['remote', 'add', 'origin', bare]);
  fs.writeFileSync(sb.env.GHORC_USER_FILE, JSON.stringify({ publicRemotes: ['pubremote.git'] }));
  assert.equal(guard(sb, ['--install-hook']).code, 0);
  commit(sb, { 'a.txt': 'clean start\n' }, 'clean start');
  commit(sb, leaky('zorblax'), 'leaky');
  const blocked = git(sb, ['push', 'origin', 'main'], { loose: true });
  assert.notEqual(blocked.status, 0, blocked.stderr);
  assert.match(blocked.stderr, /denylist entry #1/);
  assert.ok(!blocked.stderr.includes('zorblax'));
  assert.equal(git(sb, ['ls-remote', bare]).stdout.trim(), '', 'nothing reached the remote');
  git(sb, ['reset', '-q', '--hard', 'HEAD~1']);
  commit(sb, { 'a.txt': 'clean again\n' }, 'clean again');
  git(sb, ['push', '-q', 'origin', 'main']);
  assert.match(git(sb, ['ls-remote', bare]).stdout, /refs\/heads\/main/);
  fs.rmSync(sb.env.GHORC_DENYLIST_FILE);
  commit(sb, { 'b.txt': 'more\n' });
  const closed = git(sb, ['push', 'origin', 'main'], { loose: true });
  assert.notEqual(closed.status, 0);
  assert.match(closed.stderr, /denylist missing/);
});

test('the copy installed by a linked worktree runs from the worktree too', () => {
  const sb = sandbox();
  commit(sb, { 'a.txt': 'x\n' });
  const wt = path.join(sb.base, 'wt');
  git(sb, ['worktree', 'add', '-q', wt, '-b', 'other']);
  assert.equal(guard(sb, ['--install-hook'], { cwd: wt }).code, 0);
  const sha = commit(sb, leaky('zorblax'), 'in the worktree');
  const copy = path.join(sb.repo, '.git', 'ghorc-check-public.cjs');
  assert.equal(push(sb, { sha, script: copy, cwd: wt }).code, 1);
});

// ------------------------------------------------------------------------------------------------------ pattern pass
function ciRepo(files, extra = {}) {
  const sb = sandbox({ user: null, denylist: null });
  commit(sb, files);
  return { sb, run: (env = {}, args = ['--ci']) => guard(sb, args, { env: { ...extra, ...env } }) };
}
const join = (...p) => p.join('');

test('pattern pass: placeholders, reserved names and the allowlisted hosts are clean', () => {
  const { run } = ciRepo({
    'a.md': [
      'C:/Users/someone/x, /home/me/y, /Users/x/z, C:\\Users\\%USERNAME%\\q, /home/runner/work, /home/<user>/n',
      'https://example.com/a http://x.invalid/b http://localhost:3000 http://server/c https://github.com/o/r https://x.com/y',
      'mail a@example.com and b@host.test, ssh git@github.com:o/r.git, pkg@1.2.3, vitest@2.1.0',
      'UTF-8 UTF-16 SHA-256 ISO-8601 R3-1 P2-4 EOF-1 settings.local.json this.opts.onLine',
      'drive paths such as D:/proj/app and C:/Program Files/Git/bin are not identities',
    ].join('\n'),
  });
  const r = run();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /clean/);
  assert.match(r.out, /denylist pass: skipped/);
});

test('pattern pass: a real-looking user name in a home path fails', () => {
  for (const text of [join('C:/Users/', 'jsmith', '/proj'), join('/home/', 'jsmith', '/proj'), join('/Users/', 'jsmith', '/x'), join('C:\\Users\\', 'jsmith', '\\x'), join('/c/Users/', 'jsmith')]) {
    const { run } = ciRepo({ 'a.md': `line\npath ${text}\n` });
    const r = run();
    assert.equal(r.code, 1, text);
    assert.match(r.out, /a\.md:2: home path/);
    assert.ok(!r.out.includes('jsmith'));
  }
});

test('pattern pass: a host that is not on the allowlist fails, in a URL or bare', () => {
  for (const text of [join('see https://wiki.', 'widgets-corp', '.com/page'), join('host build', '-box.', 'widgets-corp', '.net'), join('git@', 'git.widgets-corp', '.org:team/r.git'), join('http://svc.', 'widgets-corp', '.dev/x')]) {
    const { run } = ciRepo({ 'a.md': `${text}\n` });
    const r = run();
    assert.equal(r.code, 1, text);
    assert.match(r.out, /a\.md:1: host/);
    assert.ok(!r.out.includes('widgets-corp'));
  }
});

test('pattern pass: an e-mail address outside the manifest author and reserved domains fails', () => {
  const mail = [join('bob', ''), join('widgets-corp', '.net')].join('@');
  const { run } = ciRepo({ 'a.md': `contact ${mail}\n` });
  const r = run();
  assert.equal(r.code, 1);
  assert.match(r.out, /a\.md:1: e-mail/);
  assert.ok(!r.out.includes(mail));
  const author = [join('pat', ''), join('author-mail', '.net')].join('@');
  const ok = ciRepo({ 'a.md': `contact ${author}\n`, '.claude-plugin/plugin.json': JSON.stringify({ name: 'x', author: { name: 'P', email: author } }) });
  assert.equal(ok.run().code, 0, 'the manifest author is allowed');
});

test('pattern pass: a tracker-like id fails', () => {
  for (const id of [join('ACME', '-1234'), join('CU-', '86abc123x')]) {
    const { run } = ciRepo({ 'a.md': `fixes ${id} today\n` });
    const r = run();
    assert.equal(r.code, 1, id);
    assert.match(r.out, /a\.md:1: tracker id/);
    assert.ok(!r.out.includes(id));
  }
});

test('pattern pass: a tracked per-user file fails, a template does not', () => {
  assert.equal(ciRepo({ 'STATE.md': 'plain\n' }).run().code, 1);
  assert.equal(ciRepo({ '.claude/ghorc-profile.md': 'plain\n' }).run().code, 1);
  assert.equal(ciRepo({ 'templates/HANDOFF.md': 'plain\n' }).run().code, 0);
});

test('pattern pass: binary files are skipped, the output names categories and places only', () => {
  const { sb, run } = ciRepo({ 'a.md': join('path /home/', 'jsmith', '/x\n') });
  fs.writeFileSync(path.join(sb.repo, 'b.bin'), Buffer.concat([Buffer.from([0, 0]), Buffer.from(join('/home/', 'jsmith', '/x'))]));
  git(sb, ['add', '-A']);
  const r = run({ CI: 'true' }, ['--ci', '--show']);
  assert.equal(r.code, 1);
  assert.equal(r.out.split('\n').filter((l) => /home path/.test(l)).length, 1);
  assert.ok(!r.out.includes('jsmith'));
});

test('--ci with denylist text: a hit prints no term, no content and not even a path that holds a term', () => {
  const { run } = ciRepo({ 'docs/zorblax-notes.md': 'clean\n', 'src/b.txt': 'a line with zorblax inside\n', 'src/c.txt': 'fine\n' });
  const r = run({ GHORC_DENYLIST: 'word:zorblax\n' }, ['--ci', '--show']);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /src\/b\.txt:1: denylist entry #1/);
  assert.match(r.out, /tracked file #\d+/);
  assert.ok(!r.all.includes('zorblax'), r.all);
  assert.doesNotMatch(r.out, /denylist pass: skipped/);
  const bad = run({ GHORC_DENYLIST: 'word:zorblax\nsub:zq\n' });
  assert.equal(bad.code, 2);
  assert.match(bad.out, /entry #2 invalid/);
  assert.ok(!bad.all.includes('zorblax'));
});

// ------------------------------------------------------------------------------------------------------------- round v5
test('R2: a word: term is found in its camelCase, kebab, snake, dotted, spaced-letter and digit-suffixed spellings', () => {
  for (const text of ['ZorBlax', 'zor-blax', 'zor_blax', 'z.o.r.b.l.a.x', 'zorblax2', 'Z o r b l a x', 'ZORBLAX', 'zorBlax.v2']) {
    const sb = sandbox();
    assert.equal(push(sb, { sha: commit(sb, leaky(text)) }).code, 1, text);
  }
  for (const text of ['zorblaxes', 'azorblax', 'unzorblaxed', 'zorblaxx']) {
    const sb = sandbox();
    assert.equal(push(sb, { sha: commit(sb, leaky(text)) }).code, 0, `${text} is a longer, unrelated word`);
  }
});

test('R5: the URL and the publicRemotes entries are normalised the same way before the substring test', () => {
  const sha = (sb) => commit(sb, leaky('zorblax'));
  const cases = [
    // [publicRemotes entry, url, public?]
    ['git@pub.invalid:org/repo.git', 'https://pub.invalid/org/repo', true],
    ['https://PUB.invalid/org/repo.git', 'git@pub.invalid:org/repo.git', true],
    ['pub.invalid/org', 'ssh://git@pub.invalid/org/repo.git', true],
    ['pub.invalid/org/repo', 'https://user:token@pub.invalid/org/repo/', true],
    ['pub.invalid', 'ssh://git@pub.invalid:2222/org/repo.git', true],
    ['pub.invalid/org', 'ssh://git@pub.invalid:2222/org/repo.git', true],
    ['pub.invalid/org', 'https://pub.invalid:8443/org/repo', true],
    ['pub.invalid/org', 'git@pub.invalid:org/repo.git', true],
    ['pub.invalid/12345/repo', 'git@pub.invalid:12345/repo.git', true],
    ['pub.invalid/org', 'ssh://pub.invalid:2222', false],
    ['pub.invalid/org/repo', 'https://pub.invalid@other.invalid/x', false],
    ['pub.invalid/org/repo', 'https://other.invalid/pub.invalid/org/repos', true],
    ['pub.invalid/org/repo', 'https://other.invalid/x.git', false],
  ];
  for (const [entry, url, expected] of cases) {
    const sb = sandbox({ user: { publicRemotes: [entry] } });
    assert.equal(push(sb, { sha: sha(sb), url }).code, expected ? 1 : 0, `${entry} vs ${url}`);
  }
  const bad = sandbox({ user: { publicRemotes: ['https://', '  '] } });
  assert.equal(push(bad, { sha: sha(bad) }).code, 2, 'an entry that normalises to nothing is unparsable');
});

test('R6: an inline comment after whitespace is stripped from a denylist entry', () => {
  const sb = sandbox({ denylist: 'word:zorblax   # the codename\nid:48213\t# a ticket\n' });
  assert.equal(guard(sb, ['--preflight']).out.match(/^denylist: present$/m) !== null, true);
  assert.equal(push(sb, { sha: commit(sb, leaky('zorblax')) }).code, 1);
  const hash = sandbox({ denylist: 're:abc#def\n' });
  assert.equal(push(hash, { sha: commit(hash, leaky('xx abc#def xx')) }).code, 1, 'a # without whitespace before it is part of the entry');
});

test('R10 and R20: arguments and stdin', () => {
  const sb = sandbox();
  const first = commit(sb, { 'a.txt': 'clean\n' });
  commit(sb, { 'b.txt': 'zorblax\n' });
  assert.equal(guard(sb, [`--range=${first}..HEAD`]).code, 1);
  assert.equal(guard(sb, [`--range=${first}..${first}`]).code, 0);
  for (const bad of ['--bogus', '--shw', '-x', '--ranges=a..b']) {
    const r = guard(sb, [bad]);
    assert.equal(r.code, 2, bad);
    assert.match(r.err, /unknown option/);
  }
  assert.equal(guard(sb, ['--range']).code, 2);
  assert.equal(guard(sb, ['--range=']).code, 2);
  if (process.platform !== 'win32') {
    // a read error on stdin (a directory) is "cannot run", not "nothing to push"
    const fd = fs.openSync(sb.base, 'r');
    const r = spawnSync(process.execPath, [SCRIPT, 'origin', PUBLIC_URL], { cwd: sb.repo, env: sb.env, stdio: [fd, 'pipe', 'pipe'], encoding: 'utf8' });
    fs.closeSync(fd);
    assert.equal(r.status, 2, r.stderr);
  }
});

test('R8 and R21: the help documents the allowlist, its kinds, the comment rule and the re: warning', () => {
  const out = guard(sandbox(), ['--help']).out;
  for (const word of ['allowlist.txt', 'GHORC_DENYLIST_FILE', 'binary <path|prefix/>', 'allow <path|prefix/> <N>', 'identity <email|@domain>', 'peruser <path>', '--range=<a..b>']) {
    assert.ok(out.includes(word), word);
  }
  assert.match(out, /comment after whitespace/);
  assert.match(out, /nested repetition can hang a push/);
  assert.match(out, /changed path #N/);
});

test('R9: settings in the user git configuration do not skew what the guard reads', () => {
  const sb = sandbox();
  fs.writeFileSync(
    path.join(sb.base, 'gitconfig'),
    ['[diff]', '  noprefix = true', '  mnemonicPrefix = true', '  relative = true', '  external = /nonexistent/tool', '[diff "weird"]', '  textconv = /nonexistent/conv',
      '[log]', '  showSignature = true', '  diffMerges = first-parent', '[i18n]', '  logOutputEncoding = iso-8859-1', '[color]', '  ui = always', ''].join('\n'),
  );
  commit(sb, { '.gitattributes': '*.txt diff=weird\n', 'sub/keep.md': 'x\n' });
  const base = head(sb);
  git(sb, ['checkout', '-q', '-b', 'side']);
  commit(sb, { 'sub/a.txt': 'side line\n' });
  git(sb, ['checkout', '-q', 'main']);
  commit(sb, { 'sub/b.txt': 'main line\n' });
  git(sb, ['merge', '-q', '--no-commit', '--no-ff', 'side']);
  fs.writeFileSync(path.join(sb.repo, 'sub', 'c.txt'), 'only in the merge: zorblax\n');
  git(sb, ['add', '-A']);
  git(sb, ['commit', '-q', '-m', 'merge']);
  const r = push(sb, { sha: head(sb), remoteSha: base });
  assert.equal(r.code, 1, r.all);
  assert.match(r.err, /sub\/c\.txt:1/);
  const clean = sandbox();
  fs.copyFileSync(path.join(sb.base, 'gitconfig'), path.join(clean.base, 'gitconfig'));
  assert.equal(push(clean, { sha: commit(clean, { 'sub/x.txt': 'fine\n' }) }).code, 0);
});

// the lines the guard prints for a foreign hook: the first block under "Paste these lines"
const pasteBlock = (out) => {
  const lines = out.split('\n');
  const at = lines.findIndex((l) => /^ {2}# ghorc check-public hook \(chained\)$/.test(l));
  return at < 0 ? [] : lines.slice(at, at + 4).map((l) => l.trim());
};

test('R11 and N5: the copy is written before a refusal; the block saves stdin once for the guard and the foreign hook', () => {
  const { sb, bare } = remoteSandbox();
  const hooks = path.join(sb.repo, '.git', 'hooks');
  fs.mkdirSync(hooks, { recursive: true });
  const seen = path.join(sb.base, 'foreign-saw.txt');
  const foreign = '#!/bin/sh\ncat > "$FOREIGN_SEEN"\n';
  fs.writeFileSync(path.join(hooks, 'pre-push'), foreign);
  const r = guard(sb, ['--install-hook']);
  assert.equal(r.code, 1);
  assert.ok(fs.existsSync(path.join(sb.repo, '.git', 'ghorc-check-public.cjs')), 'the copy is there');
  const block = pasteBlock(r.out);
  assert.equal(block.length, 4, r.out);
  assert.match(block[0], /^# ghorc check-public hook \(chained\)$/);
  assert.match(r.out, /TOP of that pre-push hook/);
  assert.match(r.out, /pre-push\.local/);
  assert.ok(!r.out.includes(sb.base), 'no absolute path is printed');
  assert.equal(fs.readFileSync(path.join(hooks, 'pre-push'), 'utf8'), foreign, 'the foreign hook is untouched');
  assert.match(guard(sb, ['--preflight']).out, /^hook: missing$/m);
  // pasted at the top: the hook is "installed", and a later --install-hook leaves it alone
  const chained = `#!/bin/sh\n${block.join('\n')}\ncat > "$FOREIGN_SEEN"\n`;
  fs.writeFileSync(path.join(hooks, 'pre-push'), chained);
  fs.chmodSync(path.join(hooks, 'pre-push'), 0o755); // git on Linux does not run a hook without the executable bit
  const pre = guard(sb, ['--preflight']);
  assert.match(pre.out, /^hook: installed$/m);
  assert.equal(pre.code, 0, pre.out);
  assert.equal(guard(sb, ['--install-hook']).code, 0);
  assert.equal(fs.readFileSync(path.join(hooks, 'pre-push'), 'utf8'), chained);
  // a real push: the guard and the foreign hook both see the ref lines
  commit(sb, { 'a.txt': 'clean\n' });
  const ok = git(sb, ['push', 'origin', 'main'], { loose: true, env: { FOREIGN_SEEN: seen } });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(fs.readFileSync(seen, 'utf8'), /^refs\/heads\/main [0-9a-f]{40} refs\/heads\/main 0{40}$/m, 'the foreign hook got the ref lines');
  // a push that holds a term is stopped by the guard, before the rest of the hook
  fs.rmSync(seen);
  commit(sb, leaky('zorblax'), 'leaky');
  const bad = git(sb, ['push', 'origin', 'main'], { loose: true, env: { FOREIGN_SEEN: seen } });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /denylist entry #1/);
  assert.ok(!fs.existsSync(seen), 'the foreign hook did not run');
  assert.equal(git(sb, ['ls-remote', bare]).stdout.split('\n').filter((l) => /main/.test(l)).length, 1);
});

test('N5: a hook that calls the guard after another command, or before more commands that read stdin, is not "installed"', () => {
  const { sb } = remoteSandbox();
  const hook = path.join(sb.repo, '.git', 'hooks', 'pre-push');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, '#!/bin/sh\necho mine\n');
  const call = 'node "$(git rev-parse --git-common-dir)/ghorc-check-public.cjs" "$@"';
  const block = pasteBlock(guard(sb, ['--install-hook']).out);
  const wrap = ['#!/bin/sh', ...block.slice(0, 3), 'exec "$(dirname "$0")/pre-push.local" "$@" < "$ghorc_in"', ''].join('\n');
  for (const [name, text, state] of [
    ['the guard, then a hook that reads stdin', `#!/bin/sh\n${call} || exit $?\ncat > /dev/null\n`, 'missing'],
    ['the save-and-feed lines after another command', `#!/bin/sh\necho mine\n${block.join('\n')}\n`, 'missing'],
    ['the guard only', `#!/bin/sh\n${call}\n`, 'installed'],
    ['exec of the guard', `#!/bin/sh\nexec ${call}\n`, 'installed'],
    ['the block alone', `#!/bin/sh\n${block.join('\n')}\n`, 'installed'],
    ['the wrapper recipe', wrap, 'installed'],
  ]) {
    fs.writeFileSync(hook, text);
    assert.match(guard(sb, ['--preflight']).out, new RegExp(`^hook: ${state}$`, 'm'), name);
  }
});

test('N6: --install-hook and --preflight never print core.hooksPath unless --show', () => {
  const sb = sandbox();
  const dir = path.join(sb.base, 'zorblax-hooks');
  git(sb, ['config', 'core.hooksPath', dir]);
  for (const flag of ['--install-hook', '--preflight']) {
    const r = guard(sb, [flag]);
    assert.ok(!r.all.includes('zorblax') && !r.all.includes(sb.base), `${flag}: ${r.all}`);
    assert.match(r.out, /core\.hooksPath is set/);
    assert.ok(guard(sb, [flag, '--show']).out.includes('zorblax-hooks'), `${flag} --show`);
  }
});

test('R14: a URL host ends at the first character that is not part of a host name', () => {
  for (const tail of ['?x=1', '#frag', ':8443/x', '/x', ',', ')', '"']) {
    const { run } = ciRepo({ 'a.md': `${join('see https://wiki.', 'widgets-corp', '.com')}${tail}\n` });
    const r = run();
    assert.equal(r.code, 1, tail);
    assert.match(r.out, /a\.md:1: host/);
  }
  const userinfo = ciRepo({ 'a.md': `${join('https://u:p@svc.', 'widgets-corp', '.com')}/x\n` }).run();
  assert.equal(userinfo.code, 1);
  const ok = ciRepo({ 'a.md': 'https://github.com?tab=1 https://github.com#readme https://github.com:443/x (https://github.com)\n' }).run();
  assert.equal(ok.code, 0, ok.out);
});

test('R15: home paths with a non-ASCII name, /var/home, backslash \\home and URL-encoded forms are found', () => {
  const name = '\u0434\u043c\u0438\u0442\u0440\u0438\u0439';
  for (const text of [join('/home/', name, '/x'), join('C:\\Users\\', name, '\\x'), join('/var/home/', 'jsmith', '/x'), join('\\home\\', 'jsmith', '\\x'),
    join('file:///home/%6a', 'smith', '/x'), join('%2Fhome%2F', 'jsmith', '%2Fx'), join('/home/%d0%b4', '%d0%bc', '%d0%b8/x')]) {
    const { run } = ciRepo({ 'a.md': `line\npath ${text}\n` });
    const r = run();
    assert.equal(r.code, 1, text);
    assert.match(r.out, /a\.md:2: home path/);
    assert.ok(!r.out.includes('jsmith') && !r.out.includes(name));
  }
  const clean = ciRepo({ 'a.md': 'C:/Users/someone/x /home/example/y /Users/test/z /var/home/user/w /home/%USERNAME%/q \n' });
  assert.equal(clean.run().code, 0, clean.run().out);
  const ok = ciRepo({ 'a.md': 'C:/Users/someone/x /home/example/y /Users/test/z /var/home/user/w /home/%USERNAME%/q ...\\Users\\...\\x.diff\n' });
  assert.equal(ok.run().code, 0, ok.run().out);
});

test('R17: --ci names a per-user file by its label when the path holds a term', () => {
  const { run } = ciRepo({ 'docs/zorblax/STATE.md': 'plain\n', 'other/HANDOFF.md': 'plain\n' });
  const r = run({ GHORC_DENYLIST: 'word:zorblax\n' }, ['--ci', '--show']);
  assert.equal(r.code, 1, r.all);
  assert.ok(!r.all.includes('zorblax'), r.all);
  assert.match(r.out, /tracked file #\d+: a per-user file is tracked/);
  assert.match(r.out, /other\/HANDOFF\.md: a per-user file is tracked/);
});

test('R18: marks, format characters and further look-alike letters are folded away', () => {
  for (const text of ['z\u0301orblax', 'zor\u034fblax', 'zor\u{e0041}blax', 'z\u0585rblax', 'zorbl\u0430x', 'zor\u180eblax', 'zor\u00adblax']) {
    const sb = sandbox();
    assert.equal(push(sb, { sha: commit(sb, leaky(text)) }).code, 1, JSON.stringify(text));
  }
  const dot = sandbox({ denylist: 'word:plimbo\n' });
  assert.equal(push(dot, { sha: commit(dot, leaky('pl\u0131mbo')) }).code, 1, 'dotless i');
  const near = sandbox();
  assert.equal(push(near, { sha: commit(near, leaky('zorblax\u0301es')) }).code, 0, 'a longer word stays a longer word');
});

test('R22: the ghorc manifest is read from HEAD, also in a bare repository, and from the working tree', () => {
  const sb = sandbox({ user: null });
  const sha = commit(sb, { '.claude-plugin/plugin.json': '{"name":"ghorc"}\n', ...leaky('zorblax') });
  const bare = path.join(sb.base, 'mirror.git');
  git(sb, ['clone', '-q', '--bare', sb.repo, bare]);
  const inBare = push(sb, { sha, url: 'https://anywhere.invalid/x.git', cwd: bare });
  assert.equal(inBare.code, 1, inBare.all);
  // deleted from the working tree but still in HEAD: public
  fs.rmSync(path.join(sb.repo, '.claude-plugin'), { recursive: true });
  assert.equal(push(sb, { sha, url: 'https://anywhere.invalid/x.git' }).code, 1);
  // present only in the working tree: public
  const fresh = sandbox({ user: null });
  const second = commit(fresh, leaky('zorblax'));
  fs.mkdirSync(path.join(fresh.repo, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(fresh.repo, '.claude-plugin', 'plugin.json'), '{"name":"ghorc"}\n');
  assert.equal(push(fresh, { sha: second, url: 'https://anywhere.invalid/x.git' }).code, 1);
});

test('R25: an installed copy that differs from the tracked script warns on stderr and still scans', () => {
  const sb = sandbox({ denylist: 'word:plimbo\n' });
  assert.equal(guard(sb, ['--install-hook']).code, 0);
  const copy = path.join(sb.repo, '.git', 'ghorc-check-public.cjs');
  fs.mkdirSync(path.join(sb.repo, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(sb.repo, 'scripts', 'check-public.cjs'), `${fs.readFileSync(SCRIPT, 'utf8')}\n// newer\n`);
  const sha = commit(sb, { 'a.txt': 'clean\n' });
  const stale = push(sb, { sha, script: copy });
  assert.equal(stale.code, 0, stale.all);
  assert.match(stale.err, /differs from scripts\/check-public\.cjs/);
  const dirty = push(sb, { sha: commit(sb, leaky('plimbo')), script: copy });
  assert.equal(dirty.code, 1, 'the scan still runs');
  fs.copyFileSync(SCRIPT, path.join(sb.repo, 'scripts', 'check-public.cjs'));
  assert.doesNotMatch(push(sb, { sha, script: copy }).err, /differs from/);
});

test('R36: only the two shipped templates are exempt; a home path in a placeholder list is not', () => {
  const sb = sandbox();
  assert.equal(push(sb, { sha: commit(sb, { 'templates/STATE.md': 'a\n', 'templates/HANDOFF.md': 'b\n' }) }).code, 0);
  assert.equal(ciRepo({ 'templates/STATE.md': 'a\n', 'templates/HANDOFF.md': 'b\n' }).run().code, 0);
  assert.equal(ciRepo({ 'templates/extra/STATE.md': 'a\n' }).run().code, 1);
  assert.equal(ciRepo({ 'a.md': join('/Users/', 'shared', '/x\n') }).run().code, 1);
});

// ------------------------------------------------------------------------------------------------------------- round v7
test('N1 and N11: log.showRoot=false and diff.interHunkContext in the user configuration change nothing', () => {
  const sb = sandbox();
  fs.writeFileSync(path.join(sb.base, 'gitconfig'), '[log]\n  showRoot = false\n[diff]\n  interHunkContext = 5\n');
  const root = push(sb, { sha: commit(sb, leaky('zorblax')) });
  assert.equal(root.code, 1, 'a term in the first commit of a repository');
  assert.match(root.err, /a\.txt:2/);
  const other = sandbox();
  fs.copyFileSync(path.join(sb.base, 'gitconfig'), path.join(other.base, 'gitconfig'));
  commit(other, { 'b.txt': 'l1\nl2\nl3\nl4\nl5\n' });
  const r = push(other, step(other, { 'b.txt': 'L1\nl2\nl3\nzorblax\nl5\n' }));
  assert.equal(r.code, 1, r.all);
  assert.match(r.err, /b\.txt:4 /, 'the line number is the line of the change');
});

test('N2: replace refs do not change what is scanned: the push sends the original object', () => {
  const sb = sandbox();
  const clean = commit(sb, { 'a.txt': 'fine\n' });
  const bad = commit(sb, leaky('zorblax'), 'bad');
  git(sb, ['replace', bad, clean]);
  const r = push(sb, { sha: bad });
  assert.equal(r.code, 1, r.all);
});

test('N3: a change that removes NUL bytes makes the file text again: it is not "binary"', () => {
  const sb = sandbox();
  fs.writeFileSync(path.join(sb.repo, 'data.bin'), Buffer.from([0, 1, 2, 0, 3, 0]));
  const first = commit(sb, { 'a.txt': 'x\n' });
  assert.equal(push(sb, { sha: first }).code, 1, 'new binary content is flagged');
  const second = commit(sb, { 'data.bin': 'plain text now\n' });
  const r = push(sb, { sha: second, remoteSha: first });
  assert.equal(r.code, 0, r.all);
});

test('N3: a file with NUL bytes in an early commit that is plain text at the end of the pushed range is text', () => {
  const sb = sandbox();
  fs.writeFileSync(path.join(sb.repo, 'data.src'), Buffer.from('const a = 1;\0\n'));
  commit(sb, { 'a.txt': 'x\n' }, 'adds NUL bytes');
  const tip = commit(sb, { 'data.src': 'const a = 1;\n' }, 'fixes them');
  const r = push(sb, { sha: tip });
  assert.equal(r.code, 0, r.all);
  // but a binary that is deleted again, or still binary at the tip, is still flagged
  const gone = sandbox();
  fs.writeFileSync(path.join(gone.repo, 'data.bin'), Buffer.from([0, 1, 2, 0]));
  commit(gone, { 'a.txt': 'x\n' });
  fs.rmSync(path.join(gone.repo, 'data.bin'));
  assert.equal(push(gone, { sha: commit(gone, { 'b.txt': 'y\n' }) }).code, 1);
});

test('N4: a word: term of fewer than 5 characters matches whole tokens only', () => {
  for (const text of ['(a, b)', 'a.b', 'a_b', 'grab', 'xaby', 'a b']) {
    const sb = sandbox({ denylist: 'word:ab\n' });
    assert.equal(push(sb, { sha: commit(sb, leaky(text)) }).code, 0, text);
  }
  for (const text of ['ab', 'Ab', 'my-ab-thing', 'abValue', 'ab2', 'x.ab.y']) {
    const sb = sandbox({ denylist: 'word:ab\n' });
    assert.equal(push(sb, { sha: commit(sb, leaky(text)) }).code, 1, text);
  }
  const multi = sandbox({ denylist: 'word:ab cd\n' });
  assert.equal(push(multi, { sha: commit(multi, leaky('x ab cd y')) }).code, 1);
  const none = sandbox({ denylist: 'word:ab cd\n' });
  assert.equal(push(none, { sha: commit(none, leaky('abcd')) }).code, 0, 'joined tokens are not a short term');
});

test('N14: a WSL home path and an URL-encoded e-mail address are found', () => {
  for (const text of [join('\\\\wsl$\\Ubuntu\\home\\', 'jsmith', '\\x'), join('\\\\wsl.localhost\\Debian\\home\\', 'jsmith', '\\x')]) {
    const r = ciRepo({ 'a.md': `line\npath ${text}\n` }).run();
    assert.equal(r.code, 1, text);
    assert.match(r.out, /a\.md:2: home path/);
  }
  const mail = ciRepo({ 'a.md': `contact ${join('bob%40', 'widgets-corp', '.net')}\n` }).run();
  assert.equal(mail.code, 1);
  assert.match(mail.out, /a\.md:1: e-mail/);
  assert.ok(!mail.out.includes('widgets-corp'));
});

test('the pattern pass is clean on this repository (the CI step)', () => {
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: __dirname, encoding: 'utf8' });
  if (top.status !== 0) return; // an unpacked copy without git history
  const r = spawnSync(process.execPath, [SCRIPT, '--ci'], { cwd: top.stdout.trim(), encoding: 'utf8', env: { ...process.env, GHORC_DENYLIST: '' } });
  assert.equal(r.status, 0, r.stdout);
});
