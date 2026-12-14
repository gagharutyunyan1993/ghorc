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

// A repository with main, a ticket branch holding one commit of `files`, and a small ticket with its goal. opts.sub: the project
// is that subdirectory of the repository; opts.base: files main already holds. Paths are from the repository root.
function repo(files, config = ON, opts = {}) {
  const top = tmpProject(opts.sub ? undefined : config);
  const p = opts.sub ? path.join(top, opts.sub) : top;
  if (opts.sub) {
    fs.mkdirSync(path.join(p, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(p, '.claude', 'ghorc.json'), JSON.stringify(config));
  }
  const git = (...a) => cp.execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: top, encoding: 'utf8' }).trim();
  const commit = (names) => {
    for (const f of names) {
      fs.mkdirSync(path.join(top, path.dirname(f)), { recursive: true });
      fs.appendFileSync(path.join(top, f), 'x\n');
    }
    git('add', '--', ...names);
    git('commit', '-q', '-m', 'change');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  git('symbolic-ref', 'HEAD', 'refs/heads/main');
  commit(['base.txt', ...(opts.base || [])]);
  git('checkout', '-q', '-b', 'ticket');
  assert.equal(t(p, 'new', 's1', '--size', 'small').code, 0);
  goal(p);
  const head = files.length ? commit(files) : git('rev-parse', 'HEAD');
  return { p, top, git, commit, head };
}

// stage review, then reviewed: the order the script asks for.
function review(p, sha, ...more) {
  const r = t(p, 'stage', 's1', 'review', ...more);
  return r.code === 0 ? t(p, 'reviewed', 's1', sha, ...more) : r;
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
  const r = review(p, head);
  assert.equal(r.code, 0, r.err);
  assert.equal(t(p, 'stage', 's1', 'update').code, 0);
  assert.equal(t(p, 'stage', 's1', 'deliver').code, 0);
});

test('small: four files are refused before review and at reviewed', () => {
  const { p, head } = repo(['a', 'b', 'c', 'd']);
  const atStage = t(p, 'stage', 's1', 'review');
  assert.match(atStage.err, /4 files changed.*size s1 full/);
  // the stage as a lead that passed review on a smaller change would have it
  fs.writeFileSync(ticketFile(p, 'status.json'), JSON.stringify({ ...status(p), stage: 'review' }));
  const atRecord = t(p, 'reviewed', 's1', head);
  assert.equal(atRecord.code, 1);
  assert.match(atRecord.err, /4 files changed/);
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
  assert.equal(review(p, head).code, 0);
  assert.equal(t(p, 'stage', 's1', 'update').code, 0);
  const next = commit(['docs/g.md']);
  assert.match(t(p, 'stage', 's1', 'deliver').err, /reviewed branch is not at reviewedSha/);
  const r = t(p, 'reviewed', 's1', next);
  assert.equal(r.code, 0, r.err);
  assert.equal(t(p, 'stage', 's1', 'deliver').code, 0);
});

test('size <slug> full returns to spec, wants the gates, and a ticket never shrinks', () => {
  const { p, head } = repo(['a']);
  assert.equal(review(p, head).code, 0);
  assert.equal(t(p, 'size', 's1', 'small').code, 2);
  assert.equal(t(p, 'size', 's1', 'full').code, 0);
  const st = status(p);
  assert.deepEqual([st.size, st.stage, st.gates, st.reviewedSha], ['full', 'spec', {}, null]);
  assert.match(t(p, 'stage', 's1', 'implement').err, /gate spec is not recorded/);
  assert.match(t(p, 'size', 's1', 'full').err, /already full/);
});

test('small: Deliver stays refused under unattended.enabled', () => {
  const { p, head } = repo(['a'], { ...ON, isolation: { workerProfile: true, clone: true }, unattended: { enabled: true } });
  assert.equal(review(p, head).code, 0);
  assert.match(t(p, 'stage', 's1', 'deliver').err, /unattended/);
});

test('small in a monorepo: criticalPaths are read from the project root, files outside the project count', () => {
  const crit = repo(['pkg/src/auth/x.js'], ON, { sub: 'pkg' });
  assert.match(t(crit.p, 'stage', 's1', 'review').err, /pkg\/src\/auth\/x\.js is under criticalPaths \(src\/auth\)/);
  const wide = repo(['pkg/a', 'b', 'c', 'd'], ON, { sub: 'pkg' });
  assert.match(t(wide.p, 'stage', 's1', 'review').err, /4 files changed/);
});

test('small in a monorepo: diff.relative does not hide files outside the directory of --repo', () => {
  const { p, top, git } = repo(['src/auth/x.js', 'sub/a'], ON);
  git('config', 'diff.relative', 'true');
  assert.match(t(p, 'stage', 's1', 'review', '--repo', path.join(top, 'sub')).err, /under criticalPaths/);
});

test('small: a rename out of a critical directory is refused', () => {
  const { p, git } = repo([], ON, { base: ['src/auth/k.js'] });
  git('mv', 'src/auth/k.js', 'k.js');
  git('commit', '-q', '-m', 'move');
  assert.match(t(p, 'stage', 's1', 'review').err, /src\/auth\/k\.js is under criticalPaths/);
});

test('small: a critical file committed after the review stage is refused at reviewed', () => {
  const { p, commit } = repo(['a']);
  assert.equal(t(p, 'stage', 's1', 'review').code, 0);
  const r = t(p, 'reviewed', 's1', commit(['src/auth/x.js']));
  assert.match(r.err, /under criticalPaths/);
  assert.equal(status(p).reviewedSha, null);
});

test('small: untracked files count before review, ignored and ghorc files do not', () => {
  const { p } = repo(['a', 'b']);
  fs.writeFileSync(path.join(p, '.gitignore'), 'log\n');
  fs.writeFileSync(path.join(p, 'log'), 'x\n');
  assert.equal(t(p, 'stage', 's1', 'review').code, 0);
  fs.writeFileSync(path.join(p, 'new'), 'x\n');
  assert.match(t(p, 'stage', 's1', 'review').err, /4 files changed/);
  fs.mkdirSync(path.join(p, 'src', 'auth'), { recursive: true });
  fs.writeFileSync(path.join(p, 'src', 'auth', 'u.js'), 'x\n');
  assert.match(t(p, 'stage', 's1', 'review').err, /src\/auth\/u\.js is under criticalPaths/);
});

test('small: Deliver is refused when commits followed the review', () => {
  const { p, commit, head } = repo(['a']);
  assert.equal(review(p, head).code, 0);
  commit(['b', 'c', 'd', 'e', 'src/auth/x.js']);
  assert.match(t(p, 'stage', 's1', 'deliver').err, /reviewed branch is not at reviewedSha/);
});

test('--repo: a worktree of the project repository is accepted, another repository and other commands are refused', () => {
  const { p, git, head } = repo(['a']);
  git('checkout', '-q', 'main');
  const wt = path.join(tmpProject(), 'wt');
  git('worktree', 'add', '-q', wt, 'ticket');
  const other = repo(['z']);
  assert.match(t(p, 'stage', 's1', 'review', '--repo', other.p).err, /same git repository/);
  assert.equal(review(p, head, '--repo', wt).code, 0);
  for (const args of [['reviewed', 's1', other.head], ['stage', 's1', 'deliver']]) {
    assert.match(t(p, ...args, '--repo', other.p).err, /same git repository/, args[0]);
  }
  assert.equal(t(p, 'stage', 's1', 'deliver', '--repo', wt).code, 0);
  const r = t(p, 'status', 's1', '--repo', wt);
  assert.equal(r.code, 2);
  assert.match(r.err, /unknown option --repo/);
});

test('small: reviewed needs goal.md and the review stage', () => {
  const { p, head } = repo(['a']);
  assert.match(t(p, 'reviewed', 's1', head).err, /stage s1 review/);
  fs.rmSync(ticketFile(p, 'goal.md'));
  assert.match(t(p, 'reviewed', 's1', head).err, /goal\.md/);
});

test('small: at the second reviewed a Docs directory frees what is inside it, other files and critical paths stay', () => {
  const { p, commit, head } = repo(['a', 'b', 'c']);
  fs.writeFileSync(path.join(p, '.claude', 'ghorc-profile.md'), '## Docs\n- `docs/`\n- `src/auth/README.md`\n');
  assert.equal(review(p, head).code, 0);
  assert.equal(t(p, 'reviewed', 's1', commit(['docs/x/g.md'])).code, 0);
  assert.match(t(p, 'reviewed', 's1', commit(['src/auth/README.md'])).err, /under criticalPaths/);
  const other = repo(['a', 'b', 'c']);
  fs.writeFileSync(path.join(other.p, '.claude', 'ghorc-profile.md'), '## Docs\n- `docs`\n');
  assert.equal(review(other.p, other.head).code, 0);
  assert.match(t(other.p, 'reviewed', 's1', other.commit(['docsx/g.md'])).err, /4 files changed/);
});

test('small: Deliver wants the reviewed branch at reviewedSha, not any HEAD on that commit', () => {
  const { p, git, commit, head } = repo(['a']);
  assert.equal(review(p, head).code, 0);
  assert.equal(status(p).reviewedBranch, 'ticket');
  const wt = path.join(tmpProject(), 'wt');
  git('worktree', 'add', '-q', '--detach', wt, head);
  commit(['b', 'c', 'd', 'e', 'src/auth/x.js']);
  assert.match(t(p, 'stage', 's1', 'deliver', '--repo', wt).err, /HEAD is detached/);
  git('checkout', '-q', '--detach', head);
  assert.match(t(p, 'stage', 's1', 'deliver').err, /HEAD is detached/);
  assert.match(t(p, 'reviewed', 's1', head).err, /HEAD is detached/);
  git('checkout', '-q', '-b', 'other');
  assert.match(t(p, 'stage', 's1', 'deliver').err, /other is not the reviewed branch ticket/);
  git('checkout', '-q', 'ticket');
  assert.match(t(p, 'stage', 's1', 'deliver').err, /not at reviewedSha/);
});

test('small: a status.json without a reviewed branch wants reviewed again before Deliver', () => {
  const { p, head } = repo(['a']);
  assert.equal(review(p, head).code, 0);
  const st = status(p);
  delete st.reviewedBranch;
  fs.writeFileSync(ticketFile(p, 'status.json'), JSON.stringify(st));
  assert.match(t(p, 'stage', 's1', 'deliver').err, /no reviewed branch is recorded; run "reviewed s1 <sha>" again/);
  assert.equal(t(p, 'reviewed', 's1', head).code, 0);
  assert.equal(t(p, 'stage', 's1', 'deliver').code, 0);
});

test('small: a Docs entry frees documentation files only, never code', () => {
  const six = (dir, ext) => [1, 2, 3, 4, 5, 6].map((n) => `${dir}/${n}.${ext}`);
  for (const [dir, ext, code] of [['src', 'js', 1], ['docs', 'md', 0]]) {
    const { p, commit, head } = repo(['a']);
    fs.writeFileSync(path.join(p, '.claude', 'ghorc-profile.md'), `## Docs\n- ${dir}\n`);
    assert.equal(review(p, head).code, 0);
    const r = t(p, 'reviewed', 's1', commit(six(dir, ext)));
    assert.equal(r.code, code, `${dir}: ${r.err}`);
    if (code) assert.match(r.err, /7 files changed/);
  }
});

test('small: a Docs entry never frees .txt files, build manifests count toward the limit', () => {
  const { p, commit, head } = repo(['a']);
  fs.writeFileSync(path.join(p, '.claude', 'ghorc-profile.md'), '## Docs\n- build\n');
  assert.equal(review(p, head).code, 0);
  const r = t(p, 'reviewed', 's1', commit(['build/CMakeLists.txt', 'build/requirements.txt', 'build/requirements-dev.txt', 'build/notes.txt']));
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /5 files changed/);
});
