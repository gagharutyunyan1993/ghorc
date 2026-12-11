'use strict';
// Unattended work, package M: the merge gate (lib/merge-gate.cjs), the automatic local fast-forward in the runner, and the
// `schedule-line` command. The gate rules are tested on real git repositories in temp directories; the runner side with the fake
// claude (tests/fake-claude.cjs, picked by GHORC_CLAUDE_BIN). No test starts a real claude, pushes, fetches or touches a remote.
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runScript, TEST_TMP } = require('./helpers.cjs');

delete process.env.CLAUDE_PROJECT_DIR;
delete process.env.GHORC_ROLE;
for (const k of Object.keys(process.env)) if (/^GIT_/i.test(k) && !/^GIT_EXEC_PATH$/i.test(k)) delete process.env[k];
const unattended = require('../scripts/lib/unattended.cjs');
const mergeGate = require('../scripts/lib/merge-gate.cjs');
const queue = require('../scripts/lib/queue.cjs');
const clone = require('../scripts/lib/clone.cjs');
const config = require('../scripts/lib/config.cjs');
const headless = require('../scripts/lib/headless.cjs');
const { projectRoot } = require('../scripts/lib/root.cjs');
const { rootHash } = require('../scripts/lib/tmp.cjs');

const WIN = process.platform === 'win32';
const FAKE = path.join(__dirname, 'fake-claude.cjs');
const BIN = JSON.stringify([process.execPath, FAKE]);
const GIT_VERSION = (() => {
  const r = cp.spawnSync('git', ['--version'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : '';
})();
const GIT_OK = clone.gitVersionOk(GIT_VERSION);
const SKIP = `git older than 2.41 (${GIT_VERSION || 'no git'}); worker clones need git --attr-source`;
function T(name, fn) {
  test(name, GIT_OK ? {} : { skip: SKIP }, fn);
}

const made = [];
process.on('exit', () => {
  for (const d of made) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* a file may still be open for a moment */
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// Fixtures

let seq = 0;
const scratch = (label) => {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `ghorc-mg-${label}-`)));
  made.push(d);
  return d;
};
function git(dir, args, o = {}) {
  const r = cp.spawnSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  if (r.status !== 0 && !o.allowFail) throw new Error(`git ${args.join(' ')} -> ${r.status}: ${r.stderr}`);
  return String(r.stdout).trim();
}
const commit = (dir, msg) => {
  git(dir, ['add', '-A']);
  git(dir, ['-c', 'user.name=owner', '-c', 'user.email=owner@x', 'commit', '-q', '-m', msg]);
  return git(dir, ['rev-parse', 'HEAD']);
};
const put = (dir, rel, content) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
};
const tipOf = (dir, ref) => git(dir, ['rev-parse', '--verify', ref], { allowFail: true });
const sha7 = (s) => String(s).slice(0, 7);

// Fake `hc` and `herdr` on PATH: a marker file says one of them was started. The runner starts neither.
const FAKEBIN = scratch('bin');
const MARKER = path.join(FAKEBIN, 'marker.txt');
for (const n of ['hc', 'herdr']) {
  if (WIN) fs.writeFileSync(path.join(FAKEBIN, `${n}.cmd`), `@echo off\r\necho ${n} %* >> "${MARKER}"\r\nexit /b 1\r\n`);
  else {
    fs.writeFileSync(path.join(FAKEBIN, n), `#!/bin/sh\necho ${n} "$@" >> "${MARKER}"\nexit 1\n`);
    fs.chmodSync(path.join(FAKEBIN, n), 0o755);
  }
}
const PATH0 = process.env.PATH;
// No process has it. The pid of a process that has exited will not do: Windows gives it to a new process soon.
const DEAD_PID = 2147483000;
const FAKE_KEYS = [
  'GHORC_FAKE_CLAUDE_MODE', 'GHORC_FAKE_CLAUDE_SEQ', 'GHORC_FAKE_CLAUDE_LOG', 'GHORC_FAKE_CLAUDE_COST', 'GHORC_FAKE_CLAUDE_MODEL',
  'GHORC_FAKE_CLAUDE_RESET', 'GHORC_FAKE_CLAUDE_QUEUE', 'GHORC_FAKE_CLAUDE_NOISE', 'GHORC_FAKE_CLAUDE_PIDS',
];

function freshTmp() {
  const d = path.join(TEST_TMP, `m${++seq}`);
  fs.mkdirSync(d, { recursive: true });
  process.env.GHORC_TMP = d;
  process.env.GHORC_CLAUDE_BIN = BIN;
  process.env.PATH = `${FAKEBIN}${path.delimiter}${PATH0}`;
  delete process.env.GHORC_CAPACITY_HC_JSON;
  delete process.env.GHORC_CAPACITY_HERDR_JSON;
  for (const k of FAKE_KEYS) delete process.env[k];
  fs.rmSync(MARKER, { force: true });
  return d;
}

// Replaces a module function for one test (the code under test calls it through the module object).
function patch(t, obj, name, fn) {
  const orig = obj[name];
  obj[name] = fn(orig);
  t.after(() => {
    obj[name] = orig;
  });
}
// fn({ n, role, o, s }) runs after every claude session of the runner (before its result is judged).
function afterSessions(t, fn) {
  let n = 0;
  patch(t, headless, 'runSession', (orig) => async (o) => {
    const s = await orig(o);
    n += 1;
    await fn({ n, role: /review-brief\.md/.test((o.args || [])[1] || '') ? 'reviewer' : 'implementer', o, s });
    return s;
  });
}
// every argv of every git process of the code under test
function spyGit(t) {
  const calls = [];
  patch(t, cp, 'spawnSync', (orig) => (...a) => {
    if (a[0] === 'git') calls.push(a[1]);
    return orig(...a);
  });
  return calls;
}
const updatesOf = (calls, ref) => calls.filter((a) => a.includes('update-ref') && a.includes(ref));

// ---------------------------------------------------------------------------------------------------------------------
// A small repository for the gate rules: main (checked out) holds the base; `unatt` is the branch to merge into; ghorc/q-a holds
// one commit on top of the base. o: files (path -> string | Buffer in the head commit), critical (criticalPaths), baseAhead (the
// base is a second commit on main; unatt stays at the first one), intoName.
function mkRepo(o = {}) {
  freshTmp();
  const dir = scratch('g');
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  put(dir, 'a.txt', 'one\ntwo\nthree\n');
  put(
    dir,
    '.claude/ghorc.json',
    JSON.stringify({
      unattended: { autoMerge: true, mergeInto: o.intoName || 'unatt' },
      ...(o.critical ? { criticalPaths: o.critical } : {}),
      ...(o.sensitive ? { isolation: { cloneSensitive: o.sensitive } } : {}),
    }),
  );
  const b0 = commit(dir, 'base');
  let base = b0;
  if (o.baseAhead) {
    put(dir, 'ahead.txt', 'ahead\n');
    base = commit(dir, 'ahead');
  }
  git(dir, ['branch', 'unatt', b0]);
  git(dir, ['checkout', '-q', '-b', 'ghorc/q-a', base]);
  const files = o.files || { 'feature.txt': 'feature\n' };
  for (const [rel, c] of Object.entries(files)) put(dir, rel, c);
  const head = commit(dir, 'ghorc q-a take #1: Task a');
  git(dir, ['checkout', '-q', 'main']);
  const root = projectRoot(dir);
  const cfg = config.load(dir);
  assert.equal(cfg.invalid, undefined, cfg.invalid);
  const runner = {
    v: 1, step: 'merge', round: 1, base, head, branch: 'ghorc/q-a',
    check: { head, result: 'pass', why: null, log: null },
    review: { head, verdict: 'approve', why: null, models: ['m'] },
    notTaken: 0,
  };
  return { dir, root, cfg, base, b0, head, task: { id: 'a', runner } };
}
const withRunner = (r, over) => ({ id: 'a', runner: { ...r.task.runner, ...over } });
const G = mergeGate.TEXTS;

T('gate ok: every rule passes, fastForward moves only unatt to the head with the old value given', () => {
  const r = mkRepo();
  const g = mergeGate.gate(r.root, r.cfg, r.task);
  assert.deepEqual(g, { ok: true, into: 'unatt', from: r.b0, to: r.head, base: r.base, branch: 'ghorc/q-a' });
  assert.equal(tipOf(r.dir, 'refs/heads/unatt'), r.b0, 'the gate alone changes nothing');
  const main0 = tipOf(r.dir, 'refs/heads/main');
  const ff = mergeGate.fastForward(r.root, r.cfg, r.task);
  assert.equal(ff.ok, true, ff.text);
  assert.equal(ff.text, `unatt fast-forwarded ${sha7(r.b0)}..${sha7(r.head)}; branch ghorc/q-a kept`);
  assert.deepEqual([ff.into, ff.from, ff.to], ['unatt', r.b0, r.head]);
  assert.equal(tipOf(r.dir, 'refs/heads/unatt'), r.head);
  assert.equal(tipOf(r.dir, 'refs/heads/ghorc/q-a'), r.head, 'the branch is kept');
  assert.equal(tipOf(r.dir, 'refs/heads/main'), main0, 'the owner branch is not moved');
  assert.equal(git(r.dir, ['symbolic-ref', 'HEAD']), 'refs/heads/main');
  assert.equal(git(r.dir, ['status', '--porcelain']), '', 'the owner checkout is untouched');
  assert.match(git(r.dir, ['reflog', 'show', '-1', 'refs/heads/unatt']), /ghorc unattended: fast-forward unatt to/);
});

T('G-1: into is not a local branch (a missing name, a tag of that name, HEAD, an empty value)', () => {
  const r = mkRepo({ intoName: 'nope' });
  assert.deepEqual(mergeGate.gate(r.root, r.cfg, r.task), { ok: false, text: 'merge skipped: nope is not a local branch' });
  git(r.dir, ['tag', 'v9', r.b0]);
  const cfg = (into) => ({ ...r.cfg, unattended: { ...r.cfg.unattended, mergeInto: into } });
  assert.equal(mergeGate.gate(r.root, cfg('v9'), r.task).text, 'merge skipped: v9 is not a local branch');
  assert.equal(mergeGate.gate(r.root, cfg('HEAD'), r.task).text, 'merge skipped: HEAD is not a local branch');
  assert.equal(mergeGate.gate(r.root, cfg('-x'), r.task).text, 'merge skipped: -x is not a local branch');
  assert.equal(mergeGate.gate(r.root, cfg('a..b'), r.task).text, 'merge skipped: a..b is not a local branch');
  assert.equal(mergeGate.gate(r.root, cfg(''), r.task).ok, false);
  assert.equal(tipOf(r.dir, 'refs/heads/unatt'), r.b0);
});

T('G-2: into is checked out in the owner checkout or in a linked worktree', () => {
  const r = mkRepo();
  const text = (into, dir) => `merge skipped: ${into} is checked out in ${dir}; updating it would leave that checkout behind (merge there by hand)`;
  const cfg = (into) => ({ ...r.cfg, unattended: { ...r.cfg.unattended, mergeInto: into } });
  const main = mergeGate.gate(r.root, cfg('main'), r.task);
  assert.equal(main.ok, false);
  assert.equal(main.text, text('main', git(r.dir, ['worktree', 'list', '--porcelain']).split(/\r?\n/)[0].slice('worktree '.length)));
  assert.equal(fs.realpathSync.native(/checked out in (.+); updating/.exec(main.text)[1]), r.dir);
  const wt = path.join(scratch('wt'), 'w');
  git(r.dir, ['worktree', 'add', '-q', wt, 'unatt']);
  const lw = mergeGate.gate(r.root, r.cfg, r.task);
  assert.equal(lw.ok, false);
  assert.equal(fs.realpathSync.native(/^merge skipped: unatt is checked out in (.+); updating it would leave that checkout behind \(merge there by hand\)$/.exec(lw.text)[1]), fs.realpathSync.native(wt));
  assert.equal(tipOf(r.dir, 'refs/heads/unatt'), r.b0);
  assert.equal(mergeGate.fastForward(r.root, r.cfg, r.task).ok, false, 'fastForward never moves a checked-out branch');
  assert.equal(tipOf(r.dir, 'refs/heads/unatt'), r.b0);
});

T('G-3: the review approved another commit than the branch holds (the review is bound to runner.head)', () => {
  const r = mkRepo();
  const other = 'a'.repeat(40);
  let g = mergeGate.gate(r.root, r.cfg, withRunner(r, { review: { head: other, verdict: 'approve', why: null, models: [] } }));
  assert.equal(g.text, `merge skipped: the review approved ${sha7(other)}, but ghorc/q-a is at ${sha7(r.head)}`);
  // the branch moved after the approval
  git(r.dir, ['checkout', '-q', 'ghorc/q-a']);
  put(r.dir, 'more.txt', 'more\n');
  const moved = commit(r.dir, 'more');
  git(r.dir, ['checkout', '-q', 'main']);
  g = mergeGate.gate(r.root, r.cfg, r.task);
  assert.equal(g.text, `merge skipped: the review approved ${sha7(r.head)}, but ghorc/q-a is at ${sha7(moved)}`);
  // no approving review at all: the gate cannot pass, and says what is missing
  for (const review of [null, { head: r.head, verdict: 'changes', why: null, models: [] }, { head: r.head, verdict: 'not usable', why: 'x', models: [] }]) {
    const x = mergeGate.gate(r.root, r.cfg, withRunner(r, { review }));
    assert.equal(x.ok, false);
    assert.equal(x.text, 'merge skipped: the approval check failed (the task has no approving review)');
  }
  assert.equal(tipOf(r.dir, 'refs/heads/unatt'), r.b0);
});

T('G-4: no passing fast check for the head', () => {
  const r = mkRepo();
  const h7 = sha7(r.head);
  const ck = (over) => ({ head: r.head, result: 'pass', why: null, log: null, ...over });
  const text = (c) => mergeGate.gate(r.root, r.cfg, withRunner(r, { check: c })).text;
  assert.equal(text(ck({ result: 'not run', why: 'checks.fast is empty' })), `merge skipped: no passing fast check for ${h7} (not run)`);
  assert.equal(text(ck({ result: 'fail' })), `merge skipped: no passing fast check for ${h7} (fail)`);
  assert.equal(text(null), `merge skipped: no passing fast check for ${h7} (no check result)`);
  assert.equal(text(ck({ head: 'b'.repeat(40) })), `merge skipped: no passing fast check for ${h7} (the check ran on bbbbbbb)`);
  assert.equal(text(ck({ result: 'maybe' })), `merge skipped: no passing fast check for ${h7} (maybe)`);
});

T('G-5: paths were not taken in this task', () => {
  const r = mkRepo();
  for (const n of [1, 3, undefined, '0', null]) {
    assert.equal(mergeGate.gate(r.root, r.cfg, withRunner(r, { notTaken: n })).text, 'merge skipped: paths were not taken in this task', String(n));
  }
});

T('G-6: a changed path is session config or sensitive', () => {
  const cfgOf = (r) => r.cfg;
  let r = mkRepo({ files: { '.claude/settings.json': '{}\n', 'ok.txt': 'x\n' } });
  assert.equal(clone.configPathReason('.claude/settings.json', cfgOf(r)), 'session config');
  assert.equal(mergeGate.gate(r.root, r.cfg, r.task).text, 'merge skipped: .claude/settings.json is session config or sensitive (session config)');
  r = mkRepo({ files: { 'sub/secrets.yml': 'S=1\n' }, sensitive: ['secrets.yml'] });
  const why = clone.configPathReason('sub/secrets.yml', r.cfg);
  assert.equal(why, 'sensitive (isolation.cloneSensitive)');
  assert.equal(mergeGate.gate(r.root, r.cfg, r.task).text, `merge skipped: sub/secrets.yml is session config or sensitive (${why})`);
  r = mkRepo({ files: { 'sub/.env': 'S=1\n' } });
  assert.equal(mergeGate.gate(r.root, r.cfg, r.task).text, 'merge skipped: sub/.env is session config or sensitive (session config)');
  r = mkRepo({ files: { 'CLAUDE.md': 'x\n' } });
  assert.match(mergeGate.gate(r.root, r.cfg, r.task).text, /^merge skipped: CLAUDE\.md is session config or sensitive \(session config\)$/);
  assert.equal(tipOf(r.dir, 'refs/heads/unatt'), r.b0);
});

T('G-6: the hooks directory of the repository, when it is inside the project, is session config', () => {
  const r = mkRepo({ files: { 'tools/hooks/pre-commit': '#!/bin/sh\n', 'x.txt': 'x\n' } });
  assert.equal(mergeGate.gate(r.root, r.cfg, r.task).ok, true, 'a path that is no hook path passes');
  git(r.dir, ['config', 'core.hooksPath', 'tools/hooks']);
  assert.equal(mergeGate.gate(r.root, r.cfg, r.task).text, 'merge skipped: tools/hooks/pre-commit is session config or sensitive (session config)');
});

T('G-7: a changed path matches criticalPaths', () => {
  const r = mkRepo({ files: { 'src/secret/x.js': 'x\n', 'doc.txt': 'd\n' }, critical: ['src/secret/**'] });
  assert.equal(mergeGate.gate(r.root, r.cfg, r.task).text, 'merge skipped: src/secret/x.js matches criticalPaths (src/secret/**)');
  const r2 = mkRepo({ files: { 'a/b/payments.js': 'x\n' }, critical: ['unrelated/*', 'payments.js'] });
  assert.equal(mergeGate.gate(r2.root, r2.cfg, r2.task).text, 'merge skipped: a/b/payments.js matches criticalPaths (payments.js)');
  const r3 = mkRepo({ files: { 'x.txt': 'x\n' }, critical: ['src/**'] });
  assert.equal(mergeGate.gate(r3.root, r3.cfg, r3.task).ok, true);
  const bad = mergeGate.gate(r3.root, { ...r3.cfg, criticalPaths: 'src/**' }, r3.task);
  assert.equal(bad.text, 'merge skipped: the gate failed (criticalPaths is not a list of strings)');
});

T('p07 crit: src/auth, src/auth/, /src/auth/** and ./src/auth all cover everything under src/auth', () => {
  for (const entry of ['src/auth', 'src/auth/', '/src/auth/**', './src/auth', 'src\\auth', 'src/auth/**']) {
    const r = mkRepo({ files: { 'src/auth/deep/login.js': 'x\n' }, critical: [entry] });
    const g = mergeGate.gate(r.root, r.cfg, r.task);
    assert.equal(g.ok, false, entry);
    assert.match(g.text, /^merge skipped: src\/auth\/deep\/login\.js matches criticalPaths \(/, entry);
    assert.equal(tipOf(r.dir, 'refs/heads/unatt'), r.b0, entry);
  }
  // a sibling that only shares the prefix is not covered
  const s = mkRepo({ files: { 'src/authors/x.js': 'x\n' }, critical: ['src/auth'] });
  assert.equal(mergeGate.gate(s.root, s.cfg, s.task).ok, true);
});

T('r4 crit: an entry matches the changed path and every directory above it (clone.globMatch against each prefix)', () => {
  const stops = ['**/auth', 'src/auth*', 'src/auth/*', 'src/auth/**', 'src/auth', 'src/auth/', 'src/au*', '**'];
  for (const entry of stops) {
    const r = mkRepo({ files: { 'src/auth/sub/login.js': 'x\n' }, critical: [entry] });
    const g = mergeGate.gate(r.root, r.cfg, r.task);
    assert.equal(g.ok, false, entry);
    assert.match(g.text, /^merge skipped: src\/auth\/sub\/login\.js matches criticalPaths \(/, entry);
    assert.equal(tipOf(r.dir, 'refs/heads/unatt'), r.b0, entry);
  }
  // an entry that matches neither the path nor a directory above it protects nothing else
  for (const [file, entry] of [['src/auth/sub/login.js', 'src/*/login.js'], ['docs/sub/x.md', 'docs/*.md'], ['src/authors/x.js', 'src/auth'], ['src/authors/x.js', 'src/auth/**']]) {
    const r = mkRepo({ files: { [file]: 'x\n' }, critical: [entry] });
    assert.equal(mergeGate.gate(r.root, r.cfg, r.task).ok, true, `${entry} does not cover ${file}`);
  }
});

T('r4 crit: critForm reads an entry once for the gate and for the config check; absolute and dotted forms can match no path', () => {
  assert.deepEqual(mergeGate.critForm(' ./src\\auth/ '), { g: 'src/auth' });
  assert.deepEqual(mergeGate.critForm('/src/auth/**'), { g: 'src/auth/**' });
  for (const dead of ['', ' ', '.', './', '/', '../x', 'a/../b', 'src/./auth', 'src//auth', 'C:/proj/src', 'C:\\proj\\src', 'c:x', '//server/share', '\\\\server\\share', '\\\\?\\C:\\proj', 'src/[a]uth', 'src/auth]', 'src/{a,b}', 'src/a}', '!src/auth', '~/src/auth', '~', './!x', '(src|lib)/auth', 'src/auth,lib/auth', 'src/auth # billing', '"src/auth"', "'src/auth'", 'src/auth/@(sub)', 'src/+(auth)', 'src/a)', 'a|b', 'a,b', 'a#b']) {
    assert.equal(mergeGate.critForm(dead), null, JSON.stringify(dead));
  }
  // forms made of * ** ? stay entries; a real name with one of the dead characters is written with ?
  for (const live of ['src/**/*.js', 'dir/', 'src/au?h/**', 'src/pages/?id?.js', 'src/a-b_c.d/*']) assert.notEqual(mergeGate.critForm(live), null, JSON.stringify(live));
});

T('p07 crit: an entry that can never match is a gate failure with its text', () => {
  for (const entry of ['../x', 'a/../b', '', './', '/', 'src//auth', 'src/./auth', 'C:/proj', '//server/share', 'src/[a]uth', 'src/{auth,billing}', '!src/auth', '~/src/auth', '(src|lib)/auth', 'src/auth,lib/auth', 'src/auth # billing', '"src/auth"', 'src/auth/@(sub)', 'src/+(auth)']) {
    const r = mkRepo({ files: { 'x.txt': 'x\n' } });
    const g = mergeGate.gate(r.root, { ...r.cfg, criticalPaths: [entry] }, r.task);
    assert.equal(g.ok, false, JSON.stringify(entry));
    assert.equal(g.text, `merge skipped: the gate failed (criticalPaths holds an entry that can match no path: ${JSON.stringify(entry)})`, JSON.stringify(entry));
  }
});

T('p07 caseinto: a name that differs from an existing branch only by letter case is refused with G-1', () => {
  const r = mkRepo();
  const cfg = (into) => ({ ...r.cfg, unattended: { ...r.cfg.unattended, mergeInto: into } });
  for (const into of ['Unatt', 'UNATT']) {
    assert.deepEqual(mergeGate.gate(r.root, cfg(into), r.task), { ok: false, text: `merge skipped: ${into} is not a local branch` }, into);
    assert.equal(mergeGate.fastForward(r.root, cfg(into), r.task).ok, false, into);
  }
  assert.equal(tipOf(r.dir, 'refs/heads/unatt'), r.b0);
  assert.equal(mergeGate.gate(r.root, cfg('unatt'), r.task).ok, true, 'the exact spelling passes');
});

T('p07 symref: a symbolic ref as mergeInto is refused with G-1', () => {
  const r = mkRepo();
  git(r.dir, ['symbolic-ref', 'refs/heads/alias', 'refs/heads/unatt']);
  const cfg = { ...r.cfg, unattended: { ...r.cfg.unattended, mergeInto: 'alias' } };
  assert.deepEqual(mergeGate.gate(r.root, cfg, r.task), { ok: false, text: 'merge skipped: alias is not a local branch' });
  assert.equal(mergeGate.fastForward(r.root, cfg, r.task).ok, false);
  assert.equal(tipOf(r.dir, 'refs/heads/unatt'), r.b0);
});

T('G-2: the checked-out branch is compared without regard to case on win32 and darwin, not on linux', () => {
  const r = mkRepo();
  const wt = path.join(scratch('wt'), 'w');
  git(r.dir, ['worktree', 'add', '-q', wt, 'unatt']);
  // a branch `Unatt` of its own (packed: the working tree of a case-insensitive file system cannot hold both loose refs)
  const packed = path.join(r.dir, '.git', 'packed-refs');
  fs.writeFileSync(packed, `# pack-refs with: peeled fully-peeled sorted\n${r.b0} refs/heads/Unatt\n`);
  const cfg = { ...r.cfg, unattended: { ...r.cfg.unattended, mergeInto: 'Unatt' } };
  const win = mergeGate.gate(r.root, cfg, r.task, { platform: 'win32' });
  const mac = mergeGate.gate(r.root, cfg, r.task, { platform: 'darwin' });
  for (const g of [win, mac]) {
    assert.equal(g.ok, false);
    assert.match(g.text, /^merge skipped: Unatt is checked out in .+; updating it would leave that checkout behind/);
  }
  const lin = mergeGate.gate(r.root, cfg, r.task, { platform: 'linux' });
  assert.doesNotMatch(lin.text || '', /is checked out in/, 'case differs on linux');
});

T('G-8: a changed path is a binary file the reviewer could not read', () => {
  const r = mkRepo({ files: { 'bin/data.dat': Buffer.from([0, 1, 2, 3, 0, 255]), 'ok.txt': 'x\n' } });
  assert.equal(mergeGate.gate(r.root, r.cfg, r.task).text, 'merge skipped: bin/data.dat is a binary file the reviewer could not read');
});

T('G-9: into moved since the base, or is not the base the review judged (fast-forward only)', () => {
  // unatt moved by a commit of its own after the base
  const r = mkRepo();
  git(r.dir, ['checkout', '-q', 'unatt']);
  put(r.dir, 'own.txt', 'own\n');
  const own = commit(r.dir, 'own');
  git(r.dir, ['checkout', '-q', 'main']);
  assert.equal(mergeGate.gate(r.root, r.cfg, r.task).text, `merge skipped: unatt moved since the task's base (${sha7(r.base)} -> ${sha7(own)}); merge by hand`);
  assert.equal(tipOf(r.dir, 'refs/heads/unatt'), own);
  // unatt is an ancestor of the head but behind the base: the commits between were never part of the reviewed diff
  const s = mkRepo({ baseAhead: true });
  assert.equal(mergeGate.gate(s.root, s.cfg, s.task).text, `merge skipped: unatt moved since the task's base (${sha7(s.base)} -> ${sha7(s.b0)}); merge by hand`);
  assert.equal(tipOf(s.dir, 'refs/heads/unatt'), s.b0);
  // unatt already holds the head (somebody merged by hand): not a merge by the runner
  const h = mkRepo();
  git(h.dir, ['branch', '-f', 'unatt', h.head]);
  assert.equal(mergeGate.gate(h.root, h.cfg, h.task).text, `merge skipped: unatt moved since the task's base (${sha7(h.base)} -> ${sha7(h.head)}); merge by hand`);
});

T('G-10: unatt moved between the gate and the update-ref; git refuses and nothing is overwritten', () => {
  const r = mkRepo();
  let moved = null;
  const res = mergeGate.fastForward(r.root, r.cfg, r.task, {
    beforeUpdate: (i) => {
      assert.deepEqual(i, { into: 'unatt', from: r.b0, to: r.head });
      git(r.dir, ['checkout', '-q', 'unatt']);
      put(r.dir, 'race.txt', 'race\n');
      moved = commit(r.dir, 'race');
      git(r.dir, ['checkout', '-q', 'main']);
    },
  });
  assert.equal(res.ok, false);
  assert.match(res.text, /^merge skipped: git update-ref refused \(.+\)$/);
  assert.equal(tipOf(r.dir, 'refs/heads/unatt'), moved, 'the branch that moved is untouched');
});

T('G-11: any other failure skips: no usable data, git that cannot run', (t) => {
  const r = mkRepo();
  assert.equal(mergeGate.gate(r.root, r.cfg, withRunner(r, { head: 'zzz' })).text, 'merge skipped: the gate failed (the task has no recorded base or head commit)');
  assert.equal(mergeGate.gate(r.root, r.cfg, { id: 'A b', runner: r.task.runner }).text, 'merge skipped: the gate failed (the task has no usable id or runner data)');
  assert.equal(mergeGate.gate(r.root, r.cfg, { id: 'a' }).text, 'merge skipped: the gate failed (the task has no usable id or runner data)');
  assert.equal(mergeGate.gate(r.root, r.cfg, null).ok, false);
  // git cannot run at all
  patch(t, cp, 'spawnSync', () => () => ({ status: null, error: new Error('spawn git ENOENT'), stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }));
  const g = mergeGate.gate(r.root, r.cfg, r.task);
  assert.deepEqual(g, { ok: false, text: 'merge skipped: git check-ref-format failed (spawn git ENOENT)' });
});

T('G-11: git that stops after the update-ref was sent: the branch is read before anything is reported', (t) => {
  const r = mkRepo();
  const orig = cp.spawnSync;
  patch(t, cp, 'spawnSync', () => (...a) => {
    const out = orig(...a);
    // the update-ref ran, but git "timed out" for the caller
    if (a[0] === 'git' && a[1].includes('update-ref')) return { ...out, status: null, error: new Error('spawnSync git ETIMEDOUT') };
    return out;
  });
  const ff = mergeGate.fastForward(r.root, r.cfg, r.task);
  assert.equal(ff.ok, true, 'the merge happened and is reported as it is');
  assert.equal(tipOf(r.dir, 'refs/heads/unatt'), r.head);
});

T('gate order: the first failing rule in the spec order is the one reported when two fail', () => {
  // G-1 with every other rule broken too
  let r = mkRepo({ intoName: 'nope', files: { '.claude/settings.json': '{}\n', 'bin/x.dat': Buffer.from([0, 1]) } });
  assert.equal(mergeGate.gate(r.root, r.cfg, withRunner(r, { notTaken: 4, check: null, review: null })).text, G[1]('nope'));
  // G-2 before G-3
  r = mkRepo();
  const cfgMain = { ...r.cfg, unattended: { ...r.cfg.unattended, mergeInto: 'main' } };
  assert.equal(mergeGate.gate(r.root, cfgMain, withRunner(r, { review: { head: 'c'.repeat(40), verdict: 'approve' } })).text, G[2]('main', fwdDir(r.dir)));
  // G-3 before G-4
  assert.match(mergeGate.gate(r.root, r.cfg, withRunner(r, { review: { head: 'c'.repeat(40), verdict: 'approve' }, check: null })).text, /^merge skipped: the review approved/);
  // G-4 before G-5
  assert.match(mergeGate.gate(r.root, r.cfg, withRunner(r, { check: null, notTaken: 2 })).text, /^merge skipped: no passing fast check/);
  // G-5 before G-6
  r = mkRepo({ files: { '.claude/settings.json': '{}\n' } });
  assert.equal(mergeGate.gate(r.root, r.cfg, withRunner(r, { notTaken: 1 })).text, G[5]());
  // G-6 before G-7
  r = mkRepo({ files: { '.claude/settings.json': '{}\n' }, critical: ['.claude/**'] });
  assert.match(mergeGate.gate(r.root, r.cfg, r.task).text, /is session config or sensitive/);
  // G-7 before G-8
  r = mkRepo({ files: { 'data/x.bin': Buffer.from([0, 1, 2]) }, critical: ['data/**'] });
  assert.match(mergeGate.gate(r.root, r.cfg, r.task).text, /matches criticalPaths/);
  // G-8 before G-9
  r = mkRepo({ files: { 'x.bin': Buffer.from([0, 1, 2]) }, baseAhead: true });
  assert.match(mergeGate.gate(r.root, r.cfg, r.task).text, /is a binary file the reviewer could not read/);
  // the three path rules go rule by rule, not path by path: a critical path listed first does not hide a session config path
  r = mkRepo({ files: { 'a-first.js': 'x\n', 'z-last/.env': 'S=1\n' }, critical: ['a-first.js'] });
  assert.match(mergeGate.gate(r.root, r.cfg, r.task).text, /^merge skipped: z-last\/\.env is session config or sensitive/);
});
const fwdDir = (d) => git(d, ['worktree', 'list', '--porcelain']).split(/\r?\n/)[0].slice('worktree '.length);

T('the code of the gate runs no push, fetch, tag or remote command and starts no scheduler command', () => {
  const root = path.join(__dirname, '..');
  const files = [
    'scripts/lib/unattended.cjs', 'scripts/unattended.cjs', 'scripts/lib/merge-gate.cjs', 'scripts/lib/queue.cjs', 'scripts/lib/headless.cjs',
    'scripts/lib/review.cjs',
  ];
  const strip = (s) => s.split(/\r?\n/).filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).map((l) => l.replace(/\s\/\/ .*$/, '')).join('\n');
  const verbs = ['push', 'fetch', 'pull', 'tag', 'remote', 'ls-remote', 'send-pack', 'receive-pack', 'fetch-pack', 'upload-pack', 'submodule', 'schtasks', 'crontab', 'at'];
  for (const f of files) {
    const code = strip(fs.readFileSync(path.join(root, f), 'utf8'));
    for (const v of verbs) {
      assert.equal(new RegExp(`['"\`]${v}['"\`]`).test(code), false, `${f}: a quoted ${v}`);
    }
    assert.equal(/\bgit\s+(push|fetch|pull|tag|remote|ls-remote)\b/.test(code), false, `${f}: a git remote command`);
    assert.equal(/\b(execSync|exec|spawn|execFile|execFileSync)\s*\(\s*['"`](schtasks|crontab)/.test(code), false, `${f}: a scheduler command`);
    // the only git subcommands the gate sends are read commands and one update-ref
    if (f.endsWith('merge-gate.cjs')) {
      const subs = [...code.matchAll(/git\(root, \[\s*'([a-z-]+)'/g)].map((m) => m[1]);
      assert.deepEqual([...new Set(subs)].sort(), ['check-ref-format', 'config', 'diff', 'for-each-ref', 'merge-base', 'rev-parse', 'update-ref', 'worktree']);
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// The runner with autoMerge (fake claude)

function setup(o = {}) {
  const tmp = freshTmp();
  const dir = scratch('p');
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  git(dir, ['config', 'user.name', 'owner']);
  git(dir, ['config', 'user.email', 'owner@x']);
  fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), '.claude/ghorc-out/\n.claude/worktrees/\n');
  put(dir, 'a.txt', 'one\ntwo\nthree\n');
  const cfgObj = { isolation: { workerProfile: true, clone: true }, unattended: { enabled: true, ...(o.un || {}) } };
  if (o.fast !== null) cfgObj.checks = { fast: o.fast || 'node -e "process.exit(0)"' };
  if (o.critical) cfgObj.criticalPaths = o.critical;
  put(dir, '.claude/ghorc.json', JSON.stringify(cfgObj));
  const b0 = commit(dir, 'base');
  let base = b0;
  if (o.mainAhead) {
    put(dir, 'ahead.txt', 'ahead\n');
    base = commit(dir, 'ahead');
  }
  if (o.unattBranch !== false) git(dir, ['branch', 'unatt', b0]);
  const p = { dir, tmp, root: projectRoot(dir), log: path.join(tmp, 'fake.log'), b0, base };
  p.cfg = () => {
    const c = config.load(dir);
    assert.equal(c.invalid, undefined, `test config is valid: ${c.invalid}`);
    return c;
  };
  const c = runScript('worker-profile.cjs', '', { args: ['--canary', '--cwd', dir], env: { GHORC_TMP: tmp, GHORC_CLAUDE_BIN: BIN, GHORC_FAKE_CLAUDE_MODE: 'ok', GHORC_FAKE_CLAUDE_LOG: '' } });
  assert.match(c.out.trim().split(/\r?\n/).pop(), /^verdict: ok$/, c.out + c.err);
  for (const id of o.tasks || ['a']) {
    const r = queue.addTask(p.root, { id, title: `Task ${id}`, text: `Change fake.txt (${id}).`, ...((o.from && o.from[id]) ? { from: o.from[id] } : {}) });
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  for (const k of FAKE_KEYS) delete process.env[k];
  process.env.GHORC_FAKE_CLAUDE_LOG = p.log;
  process.env.GHORC_FAKE_CLAUDE_SEQ = o.seq || 'work,approve';
  return p;
}
const run = (p, o = {}) => unattended.run(p.root, p.cfg(), { platform: 'win32', ...o });
const readQ = (p) => JSON.parse(fs.readFileSync(queue.queuePath(p.root), 'utf8'));
const taskOf = (p, id = 'a') => readQ(p).tasks.find((t) => t.id === id);
const entries = (p) => (fs.existsSync(p.log) ? fs.readFileSync(p.log, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : []);
const sessions = (p) => entries(p).filter((e) => e.argv.includes('-p'));
const lockFile = (p) => path.join(queue.unattendedDir(p.root), 'run.lock');
const killLock = (p) => {
  const l = JSON.parse(fs.readFileSync(lockFile(p), 'utf8'));
  fs.writeFileSync(lockFile(p), `${JSON.stringify({ ...l, pid: DEAD_PID })}\n`);
};
const reportOf = (res) => {
  const m = /report (.+)$/.exec(res.lines.find((l) => l.startsWith('run ')) || '');
  assert.ok(m, `a report path in ${res.lines.join('\n')}`);
  return fs.readFileSync(m[1], 'utf8');
};
const intakeOf = (p, id = 'a') => path.join(p.root, '.claude', 'worktrees', `ghorc-q-${id}`);
const cloneGone = (p, id = 'a') => clone.readEntry(p.root, `q-${id}-implementer`) === null;
const MERGE_ON = { autoMerge: true, mergeInto: 'unatt' };

T('autoMerge: a done task is fast-forwarded into unatt; the owner checkout and main are not touched; the intake is removed', async () => {
  const p = setup({ un: MERGE_ON });
  const bare = path.join(scratch('origin'), 'o.git');
  git(p.dir, ['clone', '-q', '--bare', p.dir, bare]);
  git(p.dir, ['remote', 'add', 'origin', bare]);
  const remote0 = git(p.dir, ['ls-remote', 'origin']);
  const tags0 = git(p.dir, ['tag', '-l']);
  const res = await run(p);
  assert.equal(res.code, 0, res.lines.join('\n'));
  const t = taskOf(p);
  const head = tipOf(p.dir, 'refs/heads/ghorc/q-a');
  assert.equal(t.state, 'merged');
  assert.equal(t.runner.step, 'end');
  assert.equal(t.runner.head, head);
  assert.deepEqual(t.runner.merge, { into: 'unatt', from: p.b0, to: head });
  assert.equal(t.runner.reason, `unatt fast-forwarded ${sha7(p.b0)}..${sha7(head)}; branch ghorc/q-a kept`);
  assert.equal(tipOf(p.dir, 'refs/heads/unatt'), head);
  assert.equal(tipOf(p.dir, 'refs/heads/main'), p.b0, 'main is not moved');
  assert.equal(git(p.dir, ['symbolic-ref', 'HEAD']), 'refs/heads/main');
  assert.equal(git(p.dir, ['status', '--porcelain']), '');
  assert.equal(git(p.dir, ['log', '--format=%an|%s', `${p.b0}..unatt`]), 'ghorc|ghorc q-a take #1: Task a');
  assert.equal(fs.existsSync(intakeOf(p)), false, 'the intake worktree is removed');
  assert.doesNotMatch(git(p.dir, ['worktree', 'list', '--porcelain']), /ghorc-q-a/);
  assert.equal(cloneGone(p), true, 'the clone is dropped');
  assert.ok(res.lines.some((l) => l === `task a: merged - ${t.runner.reason}`), res.lines.join('\n'));
  assert.match(res.lines[res.lines.length - 1], /: 0 done, 1 merged, 0 waiting, 0 failed, 0 paused, 0 held;/);
  const rep = reportOf(res);
  assert.ok(rep.includes(`\nmerge: unatt ${sha7(p.b0)}..${sha7(head)}\n`), rep);
  assert.ok(rep.includes('state: merged - unatt fast-forwarded'), rep);
  // nothing went to a remote, no tag
  assert.equal(git(p.dir, ['ls-remote', 'origin']), remote0);
  assert.equal(git(p.dir, ['tag', '-l']), tags0);
  assert.equal(git(p.dir, ['tag', '-l']), '');
  assert.equal(fs.existsSync(MARKER), false, 'no hc or herdr');
});

for (const un of [{}, { autoMerge: false }, { autoMerge: false, mergeInto: 'unatt' }]) {
  T(`autoMerge ${JSON.stringify(un)}: no gate code runs (no call, no git call naming unatt, no update-ref); the task ends done as before`, async (t) => {
    const p = setup({ un });
    const calls = [];
    patch(t, mergeGate, 'gate', (orig) => (...a) => (calls.push('gate'), orig(...a)));
    patch(t, mergeGate, 'fastForward', (orig) => (...a) => (calls.push('fastForward'), orig(...a)));
    patch(t, mergeGate, 'scheduleLines', (orig) => (...a) => (calls.push('scheduleLines'), orig(...a)));
    const gits = spyGit(t);
    const res = await run(p);
    assert.equal(res.code, 0, res.lines.join('\n'));
    assert.deepEqual(calls, [], JSON.stringify(un));
    assert.equal(gits.some((a) => a.includes('refs/heads/unatt^{commit}') || a.includes('refs/heads/unatt') || a.includes('merge-base')), false, 'no git call names unatt or merge-base');
    const task = taskOf(p);
    assert.equal(task.state, 'done');
    assert.equal(task.runner.merge === undefined || task.runner.merge === null, true);
    assert.match(task.runner.reason, /; review approve; check pass; waiting for the owner$/);
    assert.equal(tipOf(p.dir, 'refs/heads/unatt'), p.b0);
    assert.equal(fs.existsSync(intakeOf(p)), true, 'the intake stays for the owner');
    assert.doesNotMatch(reportOf(res), /^merge:/m);
  });
}

T('a skipped gate through the runner: the task stays done, runner.merge.skipped holds the text, the reason and the report say so', async () => {
  const p = setup({ un: MERGE_ON, fast: null }); // no checks.fast: the check is "not run" (G-4)
  const res = await run(p);
  assert.equal(res.code, 0, res.lines.join('\n'));
  const t = taskOf(p);
  const head = tipOf(p.dir, 'refs/heads/ghorc/q-a');
  const text = `merge skipped: no passing fast check for ${sha7(head)} (not run)`;
  assert.equal(t.state, 'done');
  assert.equal(t.runner.step, 'end');
  assert.deepEqual(t.runner.merge, { skipped: text });
  assert.equal(t.runner.reason, `committed on ghorc/q-a (${sha7(head)}) in ${intakeOf(p).replace(/\\/g, '/')}; review approve; check not run (checks.fast is empty); waiting for the owner; ${text}`);
  assert.equal(tipOf(p.dir, 'refs/heads/unatt'), p.b0);
  assert.equal(fs.existsSync(intakeOf(p)), true, 'the intake stays');
  assert.equal(cloneGone(p), true, 'a done task drops its clone as in R2');
  assert.ok(reportOf(res).includes(`\nmerge: skipped: no passing fast check for ${sha7(head)} (not run)\n`), 'the report line has no doubled "merge skipped"');
});

T('G-2 through the runner: mergeInto checked out in the owner checkout (main) or in a linked worktree', async () => {
  let p = setup({ un: { autoMerge: true, mergeInto: 'main' } });
  let res = await run(p);
  assert.equal(res.code, 0, res.lines.join('\n'));
  let t = taskOf(p);
  assert.equal(t.state, 'done');
  assert.match(t.runner.merge.skipped, /^merge skipped: main is checked out in .+; updating it would leave that checkout behind \(merge there by hand\)$/);
  assert.equal(tipOf(p.dir, 'refs/heads/main'), p.b0, 'the checked-out branch is not moved');
  assert.equal(git(p.dir, ['status', '--porcelain']), '');
  assert.ok(t.runner.reason.endsWith(`; ${t.runner.merge.skipped}`));
  // a linked worktree holds unatt
  p = setup({ un: MERGE_ON });
  const wt = path.join(scratch('wt'), 'w');
  git(p.dir, ['worktree', 'add', '-q', wt, 'unatt']);
  res = await run(p);
  t = taskOf(p);
  assert.equal(t.state, 'done');
  assert.match(t.runner.merge.skipped, /^merge skipped: unatt is checked out in .+; updating it would leave that checkout behind/);
  assert.equal(tipOf(p.dir, 'refs/heads/unatt'), p.b0);
  assert.equal(git(wt, ['status', '--porcelain']), '', 'the linked checkout is not left behind');
});

T('two tasks of one run chain as fast-forwards: the base of the second is the head of the first', async (t) => {
  const p = setup({ un: MERGE_ON, tasks: ['a', 'b'], seq: 'work,approve,work,approve' });
  afterSessions(t, ({ n, o }) => {
    // the second implementer session: fake `work` rewrites fake.txt to the same text, so the task adds its own file
    if (n === 3) put(o.cwd, 'b.txt', 'b\n');
  });
  const res = await run(p);
  assert.equal(res.code, 0, res.lines.join('\n'));
  const a = taskOf(p, 'a');
  const b = taskOf(p, 'b');
  assert.equal(a.state, 'merged', a.runner.reason);
  assert.equal(b.state, 'merged', b.runner.reason);
  assert.equal(b.runner.base, a.runner.head, 'the second task starts from what the first merged');
  assert.deepEqual(a.runner.merge, { into: 'unatt', from: p.b0, to: a.runner.head });
  assert.deepEqual(b.runner.merge, { into: 'unatt', from: a.runner.head, to: b.runner.head });
  assert.equal(tipOf(p.dir, 'refs/heads/unatt'), b.runner.head);
  assert.deepEqual(git(p.dir, ['log', '--format=%s', `${p.b0}..unatt`]).split(/\r?\n/), ['ghorc q-b take #1: Task b', 'ghorc q-a take #1: Task a']);
  assert.equal(git(p.dir, ['rev-list', '--count', '--merges', `${p.b0}..unatt`]), '0', 'only fast-forwards: no merge commit');
  assert.match(res.lines[res.lines.length - 1], /: 0 done, 2 merged,/);
  assert.equal(tipOf(p.dir, 'refs/heads/main'), p.b0);
});

T('the base of a task without from is mergeInto; a task with from main while unatt is behind is not merged (the review judged main..head)', async () => {
  const p = setup({ un: MERGE_ON, mainAhead: true, from: { a: 'main' } });
  const res = await run(p);
  assert.equal(res.code, 0, res.lines.join('\n'));
  const t = taskOf(p);
  assert.equal(t.state, 'done');
  assert.equal(t.runner.base, p.base);
  assert.equal(t.runner.merge.skipped, `merge skipped: unatt moved since the task's base (${sha7(p.base)} -> ${sha7(p.b0)}); merge by hand`);
  assert.equal(tipOf(p.dir, 'refs/heads/unatt'), p.b0);
  // without from the clone is made from unatt
  const q = setup({ un: MERGE_ON, mainAhead: true });
  await run(q);
  const u = taskOf(q);
  assert.equal(u.runner.base, q.b0, 'the base is unatt, not HEAD');
  assert.equal(u.state, 'merged', u.runner.reason);
});

T('mergeInto names a branch that does not exist: the prepare fails (F-6), nothing is merged', async () => {
  const p = setup({ un: MERGE_ON, unattBranch: false });
  const res = await run(p);
  assert.equal(res.code, 0, res.lines.join('\n'));
  const t = taskOf(p);
  assert.equal(t.state, 'failed');
  assert.match(t.runner.reason, /^prepare failed: /);
  assert.equal(sessions(p).length, 0, 'no session started');
});

T('G-10 through the runner: unatt moves between the gate and the update-ref; the task stays done with the skip, no merge', async (t) => {
  const p = setup({ un: MERGE_ON });
  let moved = null;
  patch(t, mergeGate, 'fastForward', (orig) => (root, cfg, task, opts) =>
    orig(root, cfg, task, {
      ...opts,
      beforeUpdate: (i) => {
        opts.beforeUpdate(i);
        const tmp = scratch('race');
        git(p.dir, ['worktree', 'add', '-q', '--detach', tmp, 'unatt']);
        put(tmp, 'race.txt', 'race\n');
        moved = commit(tmp, 'race');
        git(tmp, ['update-ref', 'refs/heads/unatt', moved, i.from]);
        git(p.dir, ['worktree', 'remove', '--force', tmp]);
      },
    }));
  const res = await run(p);
  assert.equal(res.code, 0, res.lines.join('\n'));
  const task = taskOf(p);
  assert.equal(task.state, 'done');
  assert.match(task.runner.merge.skipped, /^merge skipped: git update-ref refused \(.+\)$/);
  assert.equal(Object.keys(task.runner.merge).join(), 'skipped', 'the intent record is replaced by the skip');
  assert.equal(tipOf(p.dir, 'refs/heads/unatt'), moved);
});

// ----- crash and resume

async function crashAt(p, step) {
  const res = await run(p, { crashAfter: { step } });
  assert.equal(res.code, 99, `crashed at ${step}: ${res.lines.join('\n')}`);
  assert.equal(fs.existsSync(lockFile(p)), true, 'the lock stays, as after a killed process');
  killLock(p);
}

T('crash after the merge step was written: the resume runs the gate and merges; the reviewer is not asked again', async () => {
  const p = setup({ un: MERGE_ON });
  await crashAt(p, 'merge');
  let t = taskOf(p);
  assert.equal(t.state, 'running');
  assert.equal(t.runner.step, 'merge');
  assert.equal(t.runner.review.verdict, 'approve');
  assert.equal(t.runner.merge === undefined || t.runner.merge === null, true);
  assert.equal(tipOf(p.dir, 'refs/heads/unatt'), p.b0);
  const n0 = sessions(p).length;
  const res = await run(p);
  assert.equal(res.code, 0, res.lines.join('\n'));
  t = taskOf(p);
  assert.equal(t.state, 'merged', t.runner.reason);
  assert.equal(t.runner.interrupts, 1);
  assert.equal(sessions(p).length, n0, 'no new session: the approval is kept');
  assert.equal(tipOf(p.dir, 'refs/heads/unatt'), t.runner.head);
});

T('crash after the intent was written, before the update-ref: the resume merges once', async (t) => {
  const p = setup({ un: MERGE_ON });
  await crashAt(p, 'mergeIntent');
  let task = taskOf(p);
  assert.equal(task.state, 'running');
  assert.equal(task.runner.step, 'merge');
  assert.deepEqual(task.runner.merge, { into: 'unatt', from: p.b0, to: task.runner.head }, 'the intent is in the queue');
  assert.equal(tipOf(p.dir, 'refs/heads/unatt'), p.b0, 'the update-ref did not happen');
  const gits = spyGit(t);
  const res = await run(p);
  assert.equal(res.code, 0, res.lines.join('\n'));
  task = taskOf(p);
  assert.equal(task.state, 'merged', task.runner.reason);
  assert.deepEqual(task.runner.merge, { into: 'unatt', from: p.b0, to: task.runner.head });
  assert.equal(updatesOf(gits, 'refs/heads/unatt').length, 1, 'one update-ref in the resume');
  assert.equal(tipOf(p.dir, 'refs/heads/unatt'), task.runner.head);
});

T('crash after the update-ref, before the queue write: the resume reports the merge that happened, never a skip, never a second update', async (t) => {
  const p = setup({ un: MERGE_ON });
  await crashAt(p, 'updated');
  let task = taskOf(p);
  const head = task.runner.head;
  assert.equal(task.state, 'running');
  assert.equal(task.runner.step, 'merge');
  assert.equal(tipOf(p.dir, 'refs/heads/unatt'), head, 'the update-ref happened');
  const gate = [];
  patch(t, mergeGate, 'gate', (orig) => (...a) => (gate.push(1), orig(...a)));
  patch(t, mergeGate, 'fastForward', (orig) => (...a) => (gate.push(1), orig(...a)));
  const gits = spyGit(t);
  const res = await run(p);
  assert.equal(res.code, 0, res.lines.join('\n'));
  task = taskOf(p);
  assert.equal(task.state, 'merged', task.runner.reason);
  assert.deepEqual(task.runner.merge, { into: 'unatt', from: p.b0, to: head });
  assert.equal(task.runner.reason, `unatt fast-forwarded ${sha7(p.b0)}..${sha7(head)}; branch ghorc/q-a kept`);
  assert.deepEqual(gate, [], 'the gate is not run again for a merge that happened');
  assert.equal(updatesOf(gits, 'refs/heads/unatt').length, 0, 'no second update-ref');
  assert.ok(reportOf(res).includes(`merge: unatt ${sha7(p.b0)}..${sha7(head)}`));
  assert.doesNotMatch(reportOf(res), /skipped/);
  assert.equal(fs.existsSync(intakeOf(p)), false);
});

T('crash at the intent, then the owner moves unatt: the resume runs the gate again and skips honestly (no overwrite)', async () => {
  const p = setup({ un: MERGE_ON });
  await crashAt(p, 'mergeIntent');
  git(p.dir, ['checkout', '-q', 'unatt']);
  put(p.dir, 'own.txt', 'own\n');
  const own = commit(p.dir, 'own');
  git(p.dir, ['checkout', '-q', 'main']);
  const res = await run(p);
  assert.equal(res.code, 0, res.lines.join('\n'));
  const task = taskOf(p);
  assert.equal(task.state, 'done');
  assert.equal(task.runner.merge.skipped, `merge skipped: unatt moved since the task's base (${sha7(p.b0)} -> ${sha7(own)}); merge by hand`);
  assert.equal(tipOf(p.dir, 'refs/heads/unatt'), own);
});

T('crash after the final write of a merged task: the state is final, a later run starts nothing', async () => {
  const p = setup({ un: MERGE_ON });
  await crashAt(p, 'end');
  const task = taskOf(p);
  assert.equal(task.state, 'merged');
  assert.equal(task.runner.step, 'end');
  assert.equal(tipOf(p.dir, 'refs/heads/unatt'), task.runner.head);
  const n0 = sessions(p).length;
  assert.equal(fs.existsSync(intakeOf(p)), true, 'the crash left the intake and the clone');
  killLock(p);
  const res = await run(p);
  assert.equal(res.code, 0);
  assert.match(res.lines[0], /no task to run in .+ \(1 tasks, none queued or paused\); no session started\.$/);
  assert.equal(sessions(p).length, n0);
  // L5: the cleanup the crash cut short is repeated, and the dead run's lock is removed
  assert.equal(fs.existsSync(intakeOf(p)), false, 'the intake worktree is removed');
  assert.equal(cloneGone(p), true);
  assert.equal(fs.existsSync(lockFile(p)), false);
  assert.equal(tipOf(p.dir, 'refs/heads/ghorc/q-a'), task.runner.head, 'the branch is kept');
});

T('the key is switched off between the approval and the resume: no gate code runs, a merge that did not happen is not made', async (t) => {
  const p = setup({ un: MERGE_ON });
  await crashAt(p, 'merge');
  const cfgFile = path.join(p.dir, '.claude', 'ghorc.json');
  const c = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  c.unattended.autoMerge = false;
  fs.writeFileSync(cfgFile, JSON.stringify(c));
  const calls = [];
  patch(t, mergeGate, 'gate', (orig) => (...a) => (calls.push(1), orig(...a)));
  patch(t, mergeGate, 'fastForward', (orig) => (...a) => (calls.push(1), orig(...a)));
  const res = await run(p);
  assert.equal(res.code, 0, res.lines.join('\n'));
  const task = taskOf(p);
  assert.equal(task.state, 'done');
  assert.deepEqual(calls, []);
  assert.equal(tipOf(p.dir, 'refs/heads/unatt'), p.b0);
});

T('a task at step merge whose stored review or check does not hold ends failed, never merged', async () => {
  const p = setup({ un: MERGE_ON });
  await crashAt(p, 'merge');
  const f = queue.queuePath(p.root);
  const d = JSON.parse(fs.readFileSync(f, 'utf8'));
  d.tasks[0].runner.review.verdict = 'changes';
  fs.writeFileSync(f, JSON.stringify(d));
  const res = await run(p);
  assert.equal(res.code, 0, res.lines.join('\n'));
  const task = taskOf(p);
  assert.equal(task.state, 'failed');
  assert.match(task.runner.reason, /^the task was not marked done: there is no approving review of the reviewed commit$/);
  assert.equal(tipOf(p.dir, 'refs/heads/unatt'), p.b0);
});

// ---------------------------------------------------------------------------------------------------------------------
// schedule-line

const WIN_ARGS = { platform: 'win32', node: 'C:\\Program Files\\nodejs\\node.exe', plugin: 'C:\\Users\\me\\.claude\\plugins\\ghorc\\1.2.3' };
const LIN_ARGS = { platform: 'linux', node: '/usr/bin/node', plugin: '/home/me/.claude/plugins/ghorc/1.2.3', tmp: '/var/lib/ghorc-tmp', claudeDir: '/home/me/.local/bin' };
const NOTE = (plugin) => `note: ${plugin} holds the plugin version; print this line again after a plugin update.`;

test('schedule-line win32: the exact lines, daily at 02:00 by default', () => {
  const root = 'C:\\work\\proj';
  const h = rootHash(root);
  const lines = mergeGate.scheduleLines(root, WIN_ARGS);
  assert.deepEqual(lines, [
    'Windows Task Scheduler: run this line once in cmd.exe (ghorc writes nothing into the scheduler):',
    `schtasks /Create /F /TN "ghorc-unattended-${h}" /SC DAILY /ST 02:00 /TR "\\"C:\\Program Files\\nodejs\\node.exe\\" \\"C:\\Users\\me\\.claude\\plugins\\ghorc\\1.2.3\\scripts\\unattended.cjs\\" run --cwd \\"C:\\work\\proj\\""`,
    `remove it: schtasks /Delete /F /TN "ghorc-unattended-${h}"`,
    'note: the task runs while you are signed in (the schtasks default) and does not wake the computer.',
    NOTE(WIN_ARGS.plugin),
  ]);
  assert.equal(/^[0-9a-f]{8}$/.test(h), true);
});

test('schedule-line win32: --at and --every', () => {
  const root = 'C:\\work\\proj';
  const at = mergeGate.scheduleLines(root, { ...WIN_ARGS, at: '23:45' });
  assert.match(at[1], /^schtasks \/Create \/F \/TN "ghorc-unattended-[0-9a-f]{8}" \/SC DAILY \/ST 23:45 \/TR "/);
  const every = mergeGate.scheduleLines(root, { ...WIN_ARGS, every: 6 });
  assert.match(every[1], /^schtasks \/Create \/F \/TN "ghorc-unattended-[0-9a-f]{8}" \/SC HOURLY \/MO 6 \/TR "/);
  assert.doesNotMatch(every[1], /\/ST/);
  assert.equal(mergeGate.scheduleLines(root, { ...WIN_ARGS, every: '12' })[1].includes('/MO 12 '), true);
});

test('schedule-line win32: a /TR text over 261 characters adds the note with its length', () => {
  const root = `C:\\work\\${'p'.repeat(300)}`;
  const lines = mergeGate.scheduleLines(root, WIN_ARGS);
  const tr = /\/TR "(.*)"$/.exec(lines[1])[1];
  assert.ok(tr.length > 261);
  assert.equal(lines.length, 6);
  assert.equal(lines[5], `note: the /TR text is ${tr.length} characters; schtasks takes at most 261: put the command into a .cmd file and point /TR at it.`);
  // a short one has no such note
  assert.equal(mergeGate.scheduleLines('C:\\p', { ...WIN_ARGS, node: 'C:\\n.exe', plugin: 'C:\\g' }).length, 5);
});

test('p08 roots: a project, node or plugin path with a cmd.exe character prints no schtasks line, only a note', () => {
  for (const c of ['&', '|', '<', '>', '^', '%', '!', '"']) {
    const root = `C:\\R${c}D\\app`;
    const lines = mergeGate.scheduleLines(root, WIN_ARGS);
    assert.equal(lines.length, 1, c);
    assert.equal(lines[0], `note: the project root ${root.replace(/[\u0000-\u001f]/g, ' ')} holds '${c}', which cmd.exe acts on outside quotes; no schtasks line is printed. Put the command into a .cmd file by hand and point schtasks at that file.`);
    assert.ok(!lines.some((l) => l.includes('schtasks /Create')), c);
  }
  const inj = mergeGate.scheduleLines('C:\\Proj\\a&echo INJECTED&b', WIN_ARGS);
  assert.ok(inj.every((l) => !l.startsWith('schtasks')) && inj[0].includes("holds '&'"));
  assert.match(mergeGate.scheduleLines('C:\\p', { ...WIN_ARGS, node: 'C:\\Tools&Co\\node.exe' })[0], /^note: the node path C:\\Tools&Co\\node\.exe holds '&'/);
  assert.match(mergeGate.scheduleLines('C:\\p', { ...WIN_ARGS, plugin: 'C:\\%USERNAME%\\g' })[0], /^note: the plugin path .* holds '%'/);
  const two = mergeGate.scheduleLines('C:\\a&b', { ...WIN_ARGS, node: 'C:\\n^x\\node.exe' });
  assert.equal(two.length, 2, 'one note per path');
  // a clean set still prints the line, and linux is not affected
  assert.equal(mergeGate.scheduleLines('C:\\work\\proj', WIN_ARGS).length, 5);
  assert.equal(mergeGate.scheduleLines('/p&q', LIN_ARGS)[1].includes('/p&q'), true);
});

test('schedule-line linux: the exact lines, daily at 02:00 by default', () => {
  const root = '/home/me/proj';
  const lines = mergeGate.scheduleLines(root, LIN_ARGS);
  assert.deepEqual(lines, [
    'cron: add this line with crontab -e (ghorc writes nothing into the scheduler):',
    "0 2 * * * PATH='/home/me/.local/bin:/usr/bin:/usr/local/bin:/usr/bin:/bin' GHORC_TMP='/var/lib/ghorc-tmp' '/usr/bin/node' '/home/me/.claude/plugins/ghorc/1.2.3/scripts/unattended.cjs' run --cwd '/home/me/proj' >> '/home/me/proj/.claude/unattended/cron.log' 2>&1",
    NOTE(LIN_ARGS.plugin),
  ]);
});

test('schedule-line linux: --at, --every, claude not found, GHORC_TMP under /tmp', () => {
  const root = '/home/me/proj';
  assert.match(mergeGate.scheduleLines(root, { ...LIN_ARGS, at: '07:05' })[1], /^5 7 \* \* \* PATH=/);
  assert.match(mergeGate.scheduleLines(root, { ...LIN_ARGS, every: 4 })[1], /^0 \*\/4 \* \* \* PATH=/);
  const lost = mergeGate.scheduleLines(root, { ...LIN_ARGS, claudeDir: null });
  assert.match(lost[1], /PATH='\/usr\/bin:\/usr\/local\/bin:\/usr\/bin:\/bin' /);
  assert.deepEqual(lost.slice(2), [NOTE(LIN_ARGS.plugin), 'note: claude was not found here; put its directory into PATH= by hand.']);
  const tmp = mergeGate.scheduleLines(root, { ...LIN_ARGS, tmp: '/tmp/ghorc-me' });
  assert.deepEqual(tmp.slice(2), [NOTE(LIN_ARGS.plugin), 'note: GHORC_TMP is under /tmp, which may be emptied at boot; point it at a persistent directory.']);
  const both = mergeGate.scheduleLines(root, { ...LIN_ARGS, claudeDir: null, tmp: '/tmp' });
  assert.equal(both.length, 5);
  assert.match(both[3], /claude was not found/);
  assert.match(both[4], /under \/tmp/);
  assert.equal(mergeGate.scheduleLines(root, { ...LIN_ARGS, tmp: '/tmpfoo/x' }).length, 3, '/tmpfoo is not /tmp');
});

test('schedule-line linux: a path with % and a quote is escaped', () => {
  const root = "/home/me/50%/it's here";
  const lines = mergeGate.scheduleLines(root, { ...LIN_ARGS, tmp: "/var/t'mp%x" });
  assert.ok(lines[1].includes("run --cwd '/home/me/50\\%/it'\\''s here'"), lines[1]);
  assert.ok(lines[1].includes("GHORC_TMP='/var/t'\\''mp\\%x'"), lines[1]);
  assert.ok(lines[1].includes("'/home/me/50\\%/it'\\''s here/.claude/unattended/cron.log'"), lines[1]);
  assert.equal(/(^|[^\\])%/.test(lines[1]), false, 'no unescaped %');
});

test('schedule-line: bad options are refused with a problem, nothing is returned as a line', () => {
  for (const o of [{ at: '25:00' }, { at: '2:00' }, { at: '02:60' }, { at: '0200' }, { every: 0 }, { every: 13 }, { every: 1.5 }, { every: 'x' }, { at: '02:00', every: 2 }]) {
    const r = mergeGate.scheduleLines('/p', { ...LIN_ARGS, ...o });
    assert.equal(Array.isArray(r), false, JSON.stringify(o));
    assert.equal(typeof r.problem, 'string');
    assert.equal(mergeGate.scheduleProblem(o), r.problem);
  }
  assert.equal(mergeGate.scheduleProblem({}), null);
  assert.equal(mergeGate.scheduleProblem({ at: '00:00' }), null);
  assert.equal(mergeGate.scheduleProblem({ every: 12 }), null);
});

test('schedule-line writes nothing and starts no process', (t) => {
  const dir = scratch('sl');
  const before = fs.readdirSync(dir);
  const started = [];
  for (const n of ['spawnSync', 'spawn', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    patch(t, cp, n, () => (...a) => {
      started.push([n, a[0]]);
      throw new Error('no process may be started');
    });
  }
  const writes = [];
  for (const n of ['writeFileSync', 'appendFileSync', 'mkdirSync', 'renameSync', 'copyFileSync']) {
    patch(t, fs, n, () => (...a) => {
      writes.push([n, a[0]]);
      throw new Error('nothing may be written');
    });
  }
  const win = mergeGate.scheduleLines(dir, { ...WIN_ARGS });
  const lin = mergeGate.scheduleLines(dir, { ...LIN_ARGS });
  const def = mergeGate.scheduleLines(dir, {}); // the host's own platform, node, plugin and claude lookup
  assert.ok(Array.isArray(win) && Array.isArray(lin) && Array.isArray(def));
  assert.deepEqual(started, []);
  assert.deepEqual(writes, []);
  assert.deepEqual(fs.readdirSync(dir), before);
});

test('schedule-line through the CLI: the host platform line, exit 0, no file written; bad options exit 2', () => {
  const tmp = freshTmp();
  const dir = scratch('cli');
  git(dir, ['init', '-q']);
  const before = fs.readdirSync(dir).sort();
  const env = { GHORC_TMP: tmp };
  const r = runScript('unattended.cjs', '', { args: ['schedule-line', '--at', '03:30', '--cwd', dir], env });
  assert.equal(r.code, 0, r.out + r.err);
  const lines = r.out.trim().split(/\r?\n/);
  if (WIN) {
    assert.equal(lines[0], 'Windows Task Scheduler: run this line once in cmd.exe (ghorc writes nothing into the scheduler):');
    assert.match(lines[1], /^schtasks \/Create \/F \/TN "ghorc-unattended-[0-9a-f]{8}" \/SC DAILY \/ST 03:30 \/TR "\\".+node(\.exe)?\\" \\".+scripts\\unattended\.cjs\\" run --cwd \\".+\\""$/);
    assert.ok(lines[2].startsWith('remove it: schtasks /Delete /F /TN "ghorc-unattended-'));
  } else {
    assert.equal(lines[0], 'cron: add this line with crontab -e (ghorc writes nothing into the scheduler):');
    assert.match(lines[1], /^30 3 \* \* \* PATH='.+' GHORC_TMP='.+' '.+' '.+\/scripts\/unattended\.cjs' run --cwd '.+' >> '.+\/\.claude\/unattended\/cron\.log' 2>&1$/);
  }
  assert.deepEqual(fs.readdirSync(dir).sort(), before, 'nothing was created in the project');
  // the key is off here: schedule-line only prints, it needs no switch
  const e = runScript('unattended.cjs', '', { args: ['schedule-line', '--every', '13', '--cwd', dir], env });
  assert.equal(e.code, 2);
  assert.match(e.err, /--every expects a whole number of hours from 1 to 12/);
  assert.match(e.err, /^usage: node unattended\.cjs run \| status \| add .*schedule-line \[--at HH:MM \| --every <hours>\]/);
  const b = runScript('unattended.cjs', '', { args: ['schedule-line', '--at', '9:00', '--cwd', dir], env });
  assert.equal(b.code, 2);
  const both = runScript('unattended.cjs', '', { args: ['schedule-line', '--at', '09:00', '--every', '2', '--cwd', dir], env });
  assert.equal(both.code, 2);
  const stray = runScript('unattended.cjs', '', { args: ['run', '--at', '09:00', '--cwd', dir], env });
  assert.equal(stray.code, 2, 'schedule options belong to schedule-line only');
  assert.deepEqual(fs.readdirSync(dir).sort(), before);
});
