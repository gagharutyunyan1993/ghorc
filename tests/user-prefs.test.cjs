'use strict';
// scripts/user-prefs.cjs: `set <key> <json>` and `get <key>` on the per-user file. Every test points GHORC_USER_FILE or
// GHORC_HOME at a temp dir, so the real <home>/.ghorc is never read or written.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runScript } = require('./helpers.cjs');

const mk = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const rm = (...dirs) => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
const prefs = (env, ...args) => runScript('user-prefs.cjs', '', { args, env: { GHORC_USER_FILE: '', ...env } });

test('set then get: the answer is written under <GHORC_HOME>/.ghorc/user.json and read back as JSON', () => {
  const home = mk('ghorc-up-home-');
  try {
    const env = { GHORC_HOME: home };
    assert.equal(prefs(env, 'get', 'publicRemotes').out, '', 'unset: nothing printed');
    assert.equal(prefs(env, 'get', 'publicRemotes').code, 0, 'unset is not an error');
    const w = prefs(env, 'set', 'publicRemotes', '["example.test/acme", " other.test "]');
    assert.equal(w.code, 0, w.err);
    const file = path.join(home, '.ghorc', 'user.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { publicRemotes: ['example.test/acme', 'other.test'] }, 'entries are trimmed');
    assert.equal(prefs(env, 'get', 'publicRemotes').out, '["example.test/acme","other.test"]\n');
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['user.json'], 'no temp file is left behind');
  } finally {
    rm(home);
  }
});

test('[] is an answer: it is written and read back', () => {
  const home = mk('ghorc-up-home-');
  try {
    assert.equal(prefs({ GHORC_HOME: home }, 'set', 'publicRemotes', '[]').code, 0);
    assert.equal(prefs({ GHORC_HOME: home }, 'get', 'publicRemotes').out, '[]\n');
  } finally {
    rm(home);
  }
});

test('GHORC_USER_FILE overrides the path, and its directory is created', () => {
  const dir = mk('ghorc-up-dir-');
  const home = mk('ghorc-up-home-');
  try {
    const file = path.join(dir, 'sub', 'mine.json');
    const r = runScript('user-prefs.cjs', '', { args: ['set', 'publicRemotes', '["x.test"]'], env: { GHORC_USER_FILE: file, GHORC_HOME: home } });
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { publicRemotes: ['x.test'] });
    assert.ok(!fs.existsSync(path.join(home, '.ghorc')), 'the default location is not touched');
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700, 'the directory is created 0700');
  } finally {
    rm(dir, home);
  }
});

test('the default directory is created 0700 (not on Windows)', { skip: process.platform === 'win32' }, () => {
  const home = mk('ghorc-up-home-');
  try {
    assert.equal(prefs({ GHORC_HOME: home }, 'set', 'publicRemotes', '[]').code, 0);
    assert.equal(fs.statSync(path.join(home, '.ghorc')).mode & 0o777, 0o700);
  } finally {
    rm(home);
  }
});

test('an unknown key, bad JSON and a wrong shape are refused with exit 1 and write nothing', () => {
  const home = mk('ghorc-up-home-');
  try {
    const env = { GHORC_HOME: home };
    const cases = [
      [['set', 'commentGuard', '"on"'], /commentGuard must be one of/],
      [['set', 'commentGuard', '["observe"]'], /commentGuard must be one of/],
      [['set', 'commentGuard', '3'], /commentGuard must be one of/],
      [['set', 'frobnicate', '"observe"'], /unknown key/],
      [['set', 'publicRemotes', 'not json'], /not valid JSON/],
      [['set', 'publicRemotes', '"example.test"'], /array of strings/],
      [['set', 'publicRemotes', '[1]'], /array of strings/],
      [['set', 'publicRemotes', '{"a":1}'], /array of strings/],
      [['set', 'publicRemotes', '["ok", "  "]'], /empty entry/],
      [['set', 'publicRemotes', '["/"]'], /names no host/],
      [['set', 'publicRemotes', '[".git"]'], /names no host/],
      [['set', 'publicRemotes', '["https://"]'], /names no host/],
      [['set', 'publicRemotes', '["localhost"]'], /without a dot/],
      [['set', 'publicRemotes', '["a"]'], /without a dot/],
      [['set', 'publicRemotes', JSON.stringify(['x'.repeat(300)])], /longer than/],
      [['set', 'publicRemotes', JSON.stringify(Array.from({ length: 101 }, (_, i) => `h${i}.test`))], /at most/],
      [['set', 'publicRemotes'], /usage/],
      [['get', 'frobnicate'], /unknown key/],
      [['get'], /usage/],
      [['frobnicate'], /usage/],
    ];
    for (const [args, re] of cases) {
      const r = prefs(env, ...args);
      assert.equal(r.code, 1, args.join(' '));
      assert.match(r.err, re, args.join(' '));
    }
    assert.ok(!fs.existsSync(path.join(home, '.ghorc')), 'nothing was created');
  } finally {
    rm(home);
  }
});

test('other keys of an existing file stay; a file that is not a JSON object is never overwritten', () => {
  const dir = mk('ghorc-up-dir-');
  try {
    const file = path.join(dir, 'user.json');
    const env = { GHORC_USER_FILE: file };
    fs.writeFileSync(file, JSON.stringify({ later: { a: 1 } }));
    assert.equal(prefs(env, 'set', 'publicRemotes', '["x.test"]').code, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { later: { a: 1 }, publicRemotes: ['x.test'] });
    for (const bad of ['not json', '[1,2]', 'null']) {
      fs.writeFileSync(file, bad);
      const r = prefs(env, 'set', 'publicRemotes', '[]');
      assert.equal(r.code, 1, bad);
      assert.match(r.err, /not a JSON object/);
      assert.equal(fs.readFileSync(file, 'utf8'), bad, 'left as it was');
      assert.equal(prefs(env, 'get', 'publicRemotes').code, 1, 'get refuses it too');
    }
  } finally {
    rm(dir);
  }
});

test('--help prints the usage and exits 0; the module exposes the path and the checked set', () => {
  const r = prefs({}, '--help');
  assert.equal(r.code, 0);
  assert.match(r.out, /user-prefs\.cjs set <key> <json\|->/);
  assert.match(r.out, /publicRemotes/);
  const lib = require('../scripts/user-prefs.cjs');
  assert.deepEqual(lib.KEYS, ['publicRemotes', 'commentGuard']);
  assert.throws(() => lib.validate('publicRemotes', 'x'), /array of strings/);
});

test('set refuses a secret shape and never echoes what it stores (it prints a count)', () => {
  const home = mk('ghorc-up-home-');
  try {
    const env = { GHORC_HOME: home };
    const w = prefs(env, 'set', 'publicRemotes', '["example.test/acme", "example.test/other"]');
    assert.equal(w.code, 0, w.err);
    assert.match(w.out, /publicRemotes: 2 entries$/m);
    assert.ok(!w.out.includes('example.test'), 'the stored entries are not echoed');
    assert.match(prefs(env, 'set', 'publicRemotes', '["example.test/acme"]').out, /publicRemotes: 1 entry$/m);
    const before = fs.readFileSync(path.join(home, '.ghorc', 'user.json'), 'utf8');
    const secret = ['https://', 'someone:hunter2', '@example.test/x'].join('');
    const r = prefs(env, 'set', 'publicRemotes', JSON.stringify([secret]));
    assert.equal(r.code, 1);
    assert.match(r.err, /answers refused: they hold credentials in a URL; refer to an environment variable or a role/);
    assert.ok(!r.out.includes('hunter2') && !r.err.includes('hunter2'), 'the secret is not echoed');
    assert.equal(fs.readFileSync(path.join(home, '.ghorc', 'user.json'), 'utf8'), before, 'nothing was written');
    // get is the explicit read of the user's own answer
    assert.equal(prefs(env, 'get', 'publicRemotes').out, '["example.test/acme"]\n');
  } finally {
    rm(home);
  }
});

test('set <key> - reads the JSON from stdin, so free text never sits on the command line', () => {
  const home = mk('ghorc-up-home-');
  try {
    const env = { GHORC_HOME: home };
    const r = runScript('user-prefs.cjs', '["example.test/acme"]', { args: ['set', 'publicRemotes', '-'], env: { GHORC_USER_FILE: '', ...env } });
    assert.equal(r.code, 0, r.err);
    assert.equal(prefs(env, 'get', 'publicRemotes').out, '["example.test/acme"]\n');
    const bad = runScript('user-prefs.cjs', 'not json', { args: ['set', 'publicRemotes', '-'], env: { GHORC_USER_FILE: '', ...env } });
    assert.equal(bad.code, 1);
    assert.match(bad.err, /not valid JSON/);
    const secret = runScript('user-prefs.cjs', JSON.stringify([['Bearer', ' abc.123'].join('')]), { args: ['set', 'publicRemotes', '-'], env: { GHORC_USER_FILE: '', ...env } });
    assert.equal(secret.code, 1);
    assert.match(secret.err, /a Bearer token/);
    assert.match(prefs({}, '--help').out, /set <key> <json\|->/);
  } finally {
    rm(home);
  }
});

// Fixtures are assembled from pieces, so no scanner sees a token in this file.
const SHAPES = [
  ['credentials in a URL', ['https://', 'someone:hunter2', '@example.test/x']],
  ['credentials in a URL', ['https%3A%2F%2F', 'someone%3Ahunter2', '%40example.test']],
  ['a Bearer token', ['Bearer ', 'abc123']],
  ['a Bearer token', ['bear', 'er ', 'abc123']],
  ['a PEM header', ['-----', 'BEGIN PRIVATE KEY-----']],
  ['a TOKEN, SECRET, PASSWORD or KEY assignment', ['API_', 'KEY=', 'abc']],
  ['a TOKEN, SECRET, PASSWORD or KEY assignment', ['password', ': ', 'hunter2']],
  ['a TOKEN, SECRET, PASSWORD or KEY assignment', ['API_KEY', ' = ', 'abc']],
  ['a TOKEN, SECRET, PASSWORD or KEY assignment', ['my_token', ':', 'x']],
  ['a TOKEN, SECRET, PASSWORD or KEY assignment', ['"api_', 'key"', ': ', '"abc"']],
  ['a TOKEN, SECRET, PASSWORD or KEY assignment', ["'pass", "word'", '=', 'x']],
  ['a TOKEN, SECRET, PASSWORD or KEY assignment', ['example.test/acme?tok', 'en=', 'x']],
  ['an Authorization header', ['Authorization', ': ', 'Token ', 'abc123']],
  ['an Authorization header', ['"authorization":', ' "Basic ', 'abc123"']],
  ['an ssh public key', ['ssh-', 'ed25519 ', 'AAAAC3NzaC1lZDI1NTE5']],
  ['a known token prefix', ['gh', 'p_', 'A'.repeat(30)]],
  ['a known token prefix', ['github_', 'pat_', 'A'.repeat(30)]],
  ['a known token prefix', ['gl', 'pat-', 'B'.repeat(20)]],
  ['a known token prefix', ['gl', 'rt-', 'B'.repeat(20)]],
  ['a known token prefix', ['AK', 'IA', 'C'.repeat(16)]],
  ['a known token prefix', ['sk', '-', 'D'.repeat(24)]],
  ['a known token prefix', ['sk_', 'live_', 'E'.repeat(14)]],
  ['a known token prefix', ['sk_', 'test_', 'E'.repeat(14)]],
  ['a known token prefix', ['hf', '_', 'F'.repeat(24)]],
  ['a known token prefix', ['ya29', '.', 'H'.repeat(24)]],
  ['a known token prefix', ['xo', 'xe-', '1234567890', 'abc']],
  ['a JSON web token', ['ey', 'Jabcdefghijkl', '.', 'mnopqrstuvwx', '.', 'yzabcdef']],
  ['an e-mail address', ['some.one', '@', 'example.test']],
  ['an e-mail address', ['some.one', '%40', 'example.test']],
  ['an e-mail address', ['deploy', '@', 'host.example']],
];

test('secretShape: every shape, in every spelling the review found, is named; ordinary remotes pass', () => {
  const { secretShape } = require('../scripts/user-prefs.cjs');
  for (const [name, parts] of SHAPES) assert.equal(secretShape(parts.join('')), name, parts.join(''));
  assert.equal(secretShape({ nested: [{ deeper: [['Bearer', ' x'].join('')] }] }), 'a Bearer token', 'nested values');
  assert.equal(secretShape({ [['Bearer', ' x'].join('')]: 1 }), 'a Bearer token', 'object keys are scanned too');
  assert.equal(secretShape([['pass', 'word=x'].join('')]), 'a TOKEN, SECRET, PASSWORD or KEY assignment');
  const remotes = [
    'git@example.test:acme/widgets.git', 'example.test/acme', 'https://example.test/acme/x.git', 'host-1.test', 'the monkey wrench',
    'https://example.test:8443/x', 42, null,
    // a remote is not an assignment or an e-mail whatever its host or its user is called
    'monkey.example/owner', 'deploy@host.example:owner/repo', 'ssh://deploy@host.example:2222/owner/repo.git', 'keycloak.example/o',
    'host.key:owner/repo', 'secret.example:owner/repo', 'my.password:owner/repo', 'api.token.example/owner', 'turnkey.example/x/y.git',
  ];
  for (const ok of remotes) assert.equal(secretShape(ok), null, String(ok));
  assert.equal(secretShape(['pass', 'word:hunter2'].join('')), 'a TOKEN, SECRET, PASSWORD or KEY assignment', 'no dot in the host: an assignment');
});

test('validate: an entry that normalises to nothing, and an entry without a dot, are refused; normRemote drops ports after a scheme', () => {
  const { validate, normRemote } = require('../scripts/user-prefs.cjs');
  // P6: also an entry whose host is empty (git@:o/r is stored as :o/r and could never match)
  for (const bad of ['/', '.git', 'https://', 'ssh://', '///', 'git@:o/r', ':o/r', 'https:///o/r']) assert.throws(() => validate('publicRemotes', [bad]), /names no host/, bad);
  for (const bad of ['localhost', 'a', 'work-alias']) assert.throws(() => validate('publicRemotes', [bad]), /without a dot/, bad);
  // M8: an ssh host alias is fine with an owner part after it
  assert.deepEqual(validate('publicRemotes', ['work-alias/owner', 'git@work-alias:owner/repo.git']), ['work-alias/owner', 'work-alias/owner/repo']);
  // M7: entries are stored normalised, so nothing before an @ is written; a token as the user part is refused first
  assert.deepEqual(validate('publicRemotes', [' example.test/acme ']), ['example.test/acme']);
  assert.deepEqual(validate('publicRemotes', ['https://someone@host.example/owner/repo']), ['host.example/owner/repo']);
  assert.deepEqual(validate('publicRemotes', ['ssh://git@Host.Example:2222/Owner/Repo.git']), ['host.example/owner/repo']);
  for (const bad of [['https://', 'a1'.repeat(20), '@host.example/owner/repo'], [['b2'.repeat(20), '@host.example:owner/repo']], ['https://', 'c3'.repeat(20), ':x@host.example/o']]) {
    const entry = bad.flat().join('');
    assert.throws(() => validate('publicRemotes', [entry]), (e) => /answers refused/.test(e.message) && !e.message.includes('a1a1'), entry);
  }
  assert.deepEqual(validate('publicRemotes', ['https://' + 'd'.repeat(32) + '@host.example/o']), ['host.example/o'], 'a 32-character user part is still a name');
  assert.equal(normRemote('ssh://git@Example.test:2222/Acme/x.git'), 'example.test/acme/x');
  assert.equal(normRemote('https://example.test:8443/acme/x'), 'example.test/acme/x');
  assert.equal(normRemote('git@example.test:acme/x.git'), 'example.test/acme/x');
  assert.equal(normRemote('git@example.test:2222/acme/x'), 'example.test/2222/acme/x');
  assert.equal(normRemote(null), '');
});

test('the source holds no literal non-ASCII character (a BOM is written as an escape)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'user-prefs.cjs'), 'utf8');
  assert.ok(!/[^\x00-\x7f]/.test(src));
  assert.ok(src.includes('\\ufeff'));
  const dir = mk('ghorc-up-dir-');
  try {
    const file = path.join(dir, 'user.json');
    fs.writeFileSync(file, '\ufeff{"publicRemotes": ["x.test"]}');
    assert.equal(prefs({ GHORC_USER_FILE: file }, 'get', 'publicRemotes').out, '["x.test"]\n', 'a file that starts with a BOM is read');
  } finally {
    rm(dir);
  }
});
