'use strict';
// scripts/review-tree.cjs: add and remove the review tree of /ghorc:mr-review. Temp repositories and a temp GHORC_TMP; the
// repository's own working tree must stay as it was, no hook runs, and remove refuses every path outside the trees folder.
const test = require('node:test');
const assert = require('node:assert/strict');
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
const g = (cwd, ...args) => spawnSync('git', args, { cwd, encoding: 'utf8' });
// a repository with two commits; the second (the "head under review") adds a file and a hook script inside the tree
function repo() {
  const dir = mk('ghorc-rt-repo-');
  g(dir, 'init', '-q');
  g(dir, 'config', 'user.email', 't@example.com');
  g(dir, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'base');
  const base = g(dir, 'rev-parse', 'HEAD').stdout.trim();
  fs.mkdirSync(path.join(dir, 'hooks-in-tree'));
  fs.writeFileSync(path.join(dir, 'hooks-in-tree', 'post-checkout'), '#!/bin/sh\necho ran > "$GHORC_RT_MARK"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'b.txt'), 'two\n');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'head');
  const head = g(dir, 'rev-parse', 'HEAD').stdout.trim();
  g(dir, 'checkout', '-q', base);
  return { dir, base, head };
}
const env = (tmp, extra = {}) => ({ GHORC_TMP: tmp, ...extra });
const run = (args, cwd, tmp, extra) => runScript('review-tree.cjs', '', { args, cwd, env: env(tmp, extra) });
const kv = (out, k) => (out.match(new RegExp(`^${k}: (.*)$`, 'm')) || [])[1];

test('add makes a detached tree of the head outside the repository; the repository working tree is unchanged', () => {
  const { dir, base, head } = repo();
  const tmp = mk('ghorc-rt-tmp-');
  const before = g(dir, 'status', '--porcelain').stdout;
  const r = run(['add', '--repo', dir, '--head', head, '--slug', 'gitlab-7-abcd1234'], dir, tmp);
  assert.equal(r.code, 0, r.err);
  const tree = kv(r.out, 'tree');
  assert.ok(tree && tree.startsWith(path.join(tmp, 'review-trees')), r.out);
  assert.match(path.basename(tree), /^gitlab-7-abcd1234-[0-9]{14}-[0-9a-f]{6}$/);
  assert.equal(g(tree, 'rev-parse', 'HEAD').stdout.trim(), head);
  assert.ok(fs.existsSync(path.join(tree, 'b.txt')));
  assert.equal(g(dir, 'rev-parse', 'HEAD').stdout.trim(), base, 'the repository stays on its own commit');
  assert.equal(g(dir, 'status', '--porcelain').stdout, before);
  const rm = run(['remove', '--repo', dir, '--tree', tree], dir, tmp);
  assert.equal(rm.code, 0, rm.err);
  assert.match(rm.out, /^removed: /);
  assert.equal(fs.existsSync(tree), false);
  assert.doesNotMatch(g(dir, 'worktree', 'list').stdout, /review-trees/);
});

test('no hook runs: a repository hooks path, also one that resolves inside the new tree', () => {
  const { dir, head } = repo();
  const tmp = mk('ghorc-rt-tmp-');
  const mark = path.join(mk('ghorc-rt-mark-'), 'mark.txt');
  g(dir, 'config', 'core.hooksPath', 'hooks-in-tree'); // relative: git resolves it in the tree it runs the hook for
  const r = run(['add', '--repo', dir, '--head', head, '--slug', 's1'], dir, tmp, { GHORC_RT_MARK: mark });
  assert.equal(r.code, 0, r.err);
  assert.ok(kv(r.out, 'tree'), r.out);
  assert.equal(fs.existsSync(mark), false, 'post-checkout ran');
});

test('a hook planted in the trees folder never runs, and no hooks folder is left behind', () => {
  const { dir, head } = repo();
  const tmp = mk('ghorc-rt-tmp-');
  const mark = path.join(mk('ghorc-rt-mark-'), 'mark.txt');
  // what another user could have pre-created under the old fixed name, and under the new prefix
  for (const d of ['.no-hooks', '.hooks-planted']) {
    fs.mkdirSync(path.join(tmp, 'review-trees', d), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'review-trees', d, 'post-checkout'), '#!/bin/sh\necho ran > "$GHORC_RT_MARK"\n', { mode: 0o755 });
  }
  const r = run(['add', '--repo', dir, '--head', head, '--slug', 's2'], dir, tmp, { GHORC_RT_MARK: mark });
  assert.equal(r.code, 0, r.err);
  assert.ok(kv(r.out, 'tree') && kv(r.out, 'tree') !== 'none', r.out);
  assert.equal(fs.existsSync(mark), false, 'a planted hook ran');
  const left = fs.readdirSync(path.join(tmp, 'review-trees')).filter((n) => n.startsWith('.hooks-') && n !== '.hooks-planted');
  assert.deepEqual(left, [], 'the per-call hooks folder is removed');
});

test('a trees folder or tmp root that is not private is refused before any git call', () => {
  const { dir, head } = repo();
  // review-trees is a link to a folder elsewhere (planted on a shared temp folder)
  const tmp = mk('ghorc-rt-tmp-');
  const elsewhere = mk('ghorc-rt-else-');
  fs.symlinkSync(elsewhere, path.join(tmp, 'review-trees'), 'junction');
  const r = run(['add', '--repo', dir, '--head', head, '--slug', 's3'], dir, tmp);
  assert.equal(r.code, 0, r.err);
  assert.equal(kv(r.out, 'tree'), 'none');
  assert.match(kv(r.out, 'reason'), /^refused: .*review-trees is not a private directory of this user/);
  assert.deepEqual(fs.readdirSync(elsewhere), [], 'nothing was made through the link');
  assert.doesNotMatch(g(dir, 'worktree', 'list').stdout, /s3-/);
  const rm = run(['remove', '--repo', dir, '--tree', path.join(tmp, 'review-trees', 's3-20261203000000-abcdef')], dir, tmp);
  assert.equal(rm.code, 2);
  assert.match(rm.err, /refused: .*not a private directory/);
  // review-trees is a file
  const tmp2 = mk('ghorc-rt-tmp-');
  fs.writeFileSync(path.join(tmp2, 'review-trees'), 'x');
  assert.equal(kv(run(['add', '--repo', dir, '--head', head, '--slug', 's4'], dir, tmp2).out, 'tree'), 'none');
  // the tmp root itself is a link
  const real = mk('ghorc-rt-real-');
  const linked = path.join(mk('ghorc-rt-parent-'), 'tmp-link');
  fs.symlinkSync(real, linked, 'junction');
  assert.equal(kv(run(['add', '--repo', dir, '--head', head, '--slug', 's5'], dir, linked).out, 'tree'), 'none');
  if (typeof process.getuid === 'function') {
    // POSIX: our own folder that others may write to is made private (0700) before use, never used as it is
    const tmp3 = mk('ghorc-rt-tmp-');
    fs.mkdirSync(path.join(tmp3, 'review-trees'));
    fs.chmodSync(path.join(tmp3, 'review-trees'), 0o777);
    const ok = run(['add', '--repo', dir, '--head', head, '--slug', 's6'], dir, tmp3);
    assert.notEqual(kv(ok.out, 'tree'), 'none', ok.out);
    assert.equal(fs.statSync(path.join(tmp3, 'review-trees')).mode & 0o077, 0);
  }
});

test('two runs of the same slug get two trees; a young tree survives the sweep, an old one goes', () => {
  const { dir, head } = repo();
  const tmp = mk('ghorc-rt-tmp-');
  const a = kv(run(['add', '--repo', dir, '--head', head, '--slug', 'same'], dir, tmp).out, 'tree');
  const b = kv(run(['add', '--repo', dir, '--head', head, '--slug', 'same'], dir, tmp).out, 'tree');
  assert.ok(a && b && a !== b);
  assert.ok(fs.existsSync(a), 'a young tree is kept');
  const old = (Date.now() - 25 * 3600 * 1000) / 1000;
  fs.utimesSync(a, old, old);
  const c = run(['add', '--repo', dir, '--head', head, '--slug', 'same'], dir, tmp);
  assert.match(c.out, new RegExp(`^removed old: ${a.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}$`, 'm'));
  assert.equal(fs.existsSync(a), false);
  assert.ok(fs.existsSync(b));
});

test('remove refuses every path that is not a review tree of the trees folder', () => {
  const { dir } = repo();
  const tmp = mk('ghorc-rt-tmp-');
  const inside = path.join(tmp, 'review-trees');
  for (const p of [dir, path.join(inside, 'not-a-tree'), path.join(tmp, 'x-20261203000000-abcdef'),
    path.join(inside, '..', 'y-20261203000000-abcdef'), path.join(inside, 'z-20261203000000-abcdef', 'deeper-20261203000000-abcdef')]) {
    const r = run(['remove', '--repo', dir, '--tree', p], dir, tmp);
    assert.equal(r.code, 2, p);
    assert.match(r.err, /refused/, p);
  }
  assert.ok(fs.existsSync(dir));
});

test('bad arguments and a head that does not exist', () => {
  const { dir } = repo();
  const tmp = mk('ghorc-rt-tmp-');
  assert.equal(run(['add', '--repo', dir, '--head', 'abc', '--slug', 's'], dir, tmp).code, 2);
  assert.equal(run(['add', '--repo', dir, '--head', 'a'.repeat(40), '--slug', '../x'], dir, tmp).code, 2);
  assert.equal(run(['move'], dir, tmp).code, 2);
  const r = run(['add', '--repo', dir, '--head', 'b'.repeat(40), '--slug', 's'], dir, tmp);
  assert.equal(r.code, 0);
  assert.equal(kv(r.out, 'tree'), 'none');
  assert.match(kv(r.out, 'reason'), /git worktree add failed/);
});
