'use strict';
// ticket.small: the short path of scripts/ticket.cjs and the boundary the script holds for it. Synthetic ids only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { runScript, tmpProject } = require('./helpers.cjs');

const ON = { ticket: { enabled: true, small: true }, criticalPaths: ['src/auth'] };
const t = (p, ...args) => runScript('ticket.cjs', '', { cwd: p, args });
const ticketFile = (p, name) => path.join(p, '.claude', 'ghorc-tickets', 's1', name);
const status = (p) => JSON.parse(fs.readFileSync(ticketFile(p, 'status.json'), 'utf8'));
const goal = (p, text = '# Goal\n\nA1: the list shows the field.\n') => fs.writeFileSync(ticketFile(p, 'goal.md'), text);

// A repository with main, a ticket branch holding one commit of `files`, and a small ticket with its goal.
function repo(files, config = ON) {
  const p = tmpProject(config);
  const git = (...a) => cp.execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: p, encoding: 'utf8' }).trim();
  const commit = (names) => {
    for (const f of names) {
      fs.mkdirSync(path.join(p, path.dirname(f)), { recursive: true });
      fs.appendFileSync(path.join(p, f), 'x\n');
    }
    git('add', '--', ...names);
    git('commit', '-q', '-m', 'change');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  git('symbolic-ref', 'HEAD', 'refs/heads/main');
  commit(['base.txt']);
  git('checkout', '-q', '-b', 'ticket');
  assert.equal(t(p, 'new', 's1', '--size', 'small').code, 0);
  goal(p);
  const head = files.length ? commit(files) : git('rev-parse', 'HEAD');
  return { p, git, commit, head };
}

test('ticket.small off: new --size small is refused in one line naming the key', () => {
  const p = tmpProject({ ticket: { enabled: true } });
  const r = t(p, 'new', 's1', '--size', 'small');
  assert.equal(r.code, 1);
  assert.match(r.err, /^ticket: --size small needs ticket\.small: true[^\n]*\n$/);
  assert.ok(!fs.existsSync(ticketFile(p, 'status.json')));
});

test('small: starts at implement without gates, and implement and review need goal.md with a criterion', () => {
  const p = tmpProject(ON);
  assert.equal(t(p, 'new', 's1', '--size', 'small').code, 0);
  assert.equal(status(p).stage, 'implement');
  assert.deepEqual(status(p).gates, {});
  for (const name of ['implement', 'review']) assert.match(t(p, 'stage', 's1', name).err, /goal\.md/, name);
  goal(p, '# Goal\n\nNo criteria yet.\n');
  assert.match(t(p, 'stage', 's1', 'implement').err, /acceptance id/);
  goal(p);
  assert.equal(t(p, 'stage', 's1', 'implement').code, 0);
  for (const name of ['spec', 'plan', 'tasks', 'analyze']) assert.match(t(p, 'stage', 's1', name).err, /size s1 full/, name);
  assert.match(t(p, 'gate', 's1', 'spec').err, /no gates/);
});

test('small: two plain files pass review, reviewed, update and deliver', () => {
  const { p, head } = repo(['src/a.js', 'src/b.js']);
  for (const name of ['update', 'deliver']) assert.match(t(p, 'stage', 's1', name).err, /reviewedSha/, name);
  let r = t(p, 'stage', 's1', 'review');
  assert.equal(r.code, 0, r.err);
  r = t(p, 'reviewed', 's1', head);
  assert.equal(r.code, 0, r.err);
  assert.equal(t(p, 'stage', 's1', 'update').code, 0);
  assert.equal(t(p, 'stage', 's1', 'deliver').code, 0);
});

test('small: four files are refused before review and at reviewed', () => {
  const { p, head } = repo(['a', 'b', 'c', 'd']);
  for (const r of [t(p, 'stage', 's1', 'review'), t(p, 'reviewed', 's1', head)]) {
    assert.equal(r.code, 1);
    assert.match(r.err, /4 files changed.*size s1 full/);
  }
  assert.equal(status(p).reviewedSha, null);
});

test('small: an uncommitted edit of a tracked file counts before review', () => {
  const { p } = repo(['a', 'b', 'c']);
  assert.equal(t(p, 'stage', 's1', 'review').code, 0);
  fs.appendFileSync(path.join(p, 'base.txt'), 'y\n');
  assert.match(t(p, 'stage', 's1', 'review').err, /4 files changed/);
});

test('small: one file under criticalPaths is refused, and so is a dead criticalPaths entry', () => {
  const { p } = repo(['src/auth/login.js']);
  assert.match(t(p, 'stage', 's1', 'review').err, /src\/auth\/login\.js is under criticalPaths \(src\/auth\).*size s1 full/);
  const dead = repo(['a'], { ...ON, criticalPaths: ['[x]'] });
  assert.match(t(dead.p, 'stage', 's1', 'review').err, /can match no path/);
});

test('small: an empty change is refused (the base branch checked out)', () => {
  const { p, git } = repo(['a']);
  git('checkout', '-q', 'main');
  assert.match(t(p, 'stage', 's1', 'review').err, /no changed file/);
});

test('small: the docs commit of Update is recorded even when it passes the file limit', () => {
  const { p, commit, head } = repo(['a', 'b', 'c']);
  fs.writeFileSync(path.join(p, '.claude', 'ghorc-profile.md'), '## Docs\n- `docs/g.md`\n');
  assert.equal(t(p, 'reviewed', 's1', head).code, 0);
  const next = commit(['docs/g.md']);
  const r = t(p, 'reviewed', 's1', next);
  assert.equal(r.code, 0, r.err);
});

test('size <slug> full returns to spec, wants the gates, and a ticket never shrinks', () => {
  const { p, head } = repo(['a']);
  assert.equal(t(p, 'reviewed', 's1', head).code, 0);
  assert.equal(t(p, 'size', 's1', 'small').code, 2);
  assert.equal(t(p, 'size', 's1', 'full').code, 0);
  const st = status(p);
  assert.deepEqual([st.size, st.stage, st.gates, st.reviewedSha], ['full', 'spec', {}, null]);
  assert.match(t(p, 'stage', 's1', 'implement').err, /gate spec is not recorded/);
  assert.match(t(p, 'size', 's1', 'full').err, /already full/);
});

test('small: Deliver stays refused under unattended.enabled', () => {
  const { p, head } = repo(['a'], { ...ON, isolation: { workerProfile: true, clone: true }, unattended: { enabled: true } });
  assert.equal(t(p, 'reviewed', 's1', head).code, 0);
  assert.match(t(p, 'stage', 's1', 'deliver').err, /unattended/);
});
