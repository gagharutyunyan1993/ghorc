'use strict';
// scripts/ticket.cjs: status.json lifecycle, gates, check-plan, branch pattern, profile, authority, docs-delta. Synthetic ids only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { runScript, tmpProject } = require('./helpers.cjs');
const { checkPlan, renderBranch, dirProblem, profileDocs } = require('../scripts/ticket.cjs');

const ON = { ticket: { enabled: true } };
const SPEC = '# Spec\n\nA1: the list shows the new field.\nA2: the migration is reversible.\n';
const TASKS = [
  '# Tasks',
  '',
  '## T1 Schema',
  'Files: db/migrate.sql, src/model.js',
  'Acceptance: A2',
  'Depends on: none',
  '',
  '## T2 View',
  'Files: src/view.js',
  'Acceptance: A1',
  'Depends on: T1',
  '',
  '## Waves',
  'Wave 1: T1',
  'Wave 2: T2',
  '',
].join('\n');

function t(project, args, env = {}) {
  return runScript('ticket.cjs', '', { cwd: project, args, env });
}
function put(project, slug, name, text) {
  const dir = path.join(project, '.claude', 'ghorc-tickets', slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), text);
}
function status(project, slug) {
  return JSON.parse(fs.readFileSync(path.join(project, '.claude', 'ghorc-tickets', slug, 'status.json'), 'utf8'));
}
function ready(project, slug = 'add-field') {
  assert.equal(t(project, ['new', slug]).code, 0);
  put(project, slug, 'spec.md', SPEC);
  put(project, slug, 'tasks.md', TASKS);
  put(project, slug, 'analysis.md', 'No gaps found.\n');
}

test('new creates status.json with the schema and refuses an existing slug', () => {
  const p = tmpProject(ON);
  const r = t(p, ['new', 'add-field', '--size', 'light']);
  assert.equal(r.code, 0, r.err);
  const st = status(p, 'add-field');
  assert.equal(st.schema, 'ghorc-ticket/1');
  assert.equal(st.stage, 'spec');
  assert.equal(st.size, 'light');
  assert.deepEqual(st.gates, {});
  assert.deepEqual(st.tasks, []);
  assert.equal(st.reviewedSha, null);
  assert.ok(!Number.isNaN(Date.parse(st.createdAt)));
  const again = t(p, ['new', 'add-field']);
  assert.equal(again.code, 1);
  assert.match(again.err, /already exists/);
});

test('new defaults to size full, rejects a bad size and a bad slug', () => {
  const p = tmpProject(ON);
  assert.equal(t(p, ['new', 'x1']).code, 0);
  assert.equal(status(p, 'x1').size, 'full');
  assert.equal(t(p, ['new', 'x2', '--size', 'huge']).code, 2);
  assert.equal(t(p, ['new', '../escape']).code, 1);
  assert.equal(t(p, ['new', 'Upper']).code, 1);
  assert.equal(t(p, ['new']).code, 2);
  assert.equal(t(p, ['bogus']).code, 2);
  assert.equal(t(p, []).code, 2);
});

test('ticket.dir "../x" is refused, also absolute and under ghorc-out', () => {
  assert.ok(dirProblem('../x'));
  assert.ok(dirProblem('a/../x'));
  assert.ok(dirProblem('/abs/dir'));
  assert.ok(dirProblem('C:/abs'));
  assert.ok(dirProblem('.claude/ghorc-out'));
  assert.ok(dirProblem('.claude/ghorc-out/tickets'));
  assert.equal(dirProblem('.claude/ghorc-tickets'), null);
  assert.equal(dirProblem('docs/tickets'), null);
  const p = tmpProject({ ticket: { enabled: true, dir: '../x' } });
  const r = t(p, ['new', 'a1']);
  assert.equal(r.code, 1);
  assert.match(r.err, /ticket\.dir/);
  assert.ok(!fs.existsSync(path.join(p, '..', 'x', 'a1')));
  const q = tmpProject({ ticket: { enabled: true, dir: 'work/tix' } });
  assert.equal(t(q, ['new', 'a1']).code, 0);
  assert.ok(fs.existsSync(path.join(q, 'work', 'tix', 'a1', 'status.json')));
});

test('status prints one ticket, list prints all, --json is parseable', () => {
  const p = tmpProject(ON);
  assert.equal(t(p, ['list']).out.trim(), 'no tickets');
  t(p, ['new', 'one']);
  t(p, ['new', 'two', '--size', 'light']);
  const s = t(p, ['status', 'one']);
  assert.equal(s.code, 0);
  assert.match(s.out, /^one stage=spec size=full gates spec=no analyze=no/);
  const all = JSON.parse(t(p, ['status', '--json']).out);
  assert.deepEqual(all.map((x) => x.slug), ['one', 'two']);
  assert.equal(t(p, ['status', 'nope']).code, 1);
});

test('gate spec is refused without spec.md, without acceptance ids; recorded otherwise', () => {
  const p = tmpProject(ON);
  t(p, ['new', 'g1']);
  let r = t(p, ['gate', 'g1', 'spec']);
  assert.equal(r.code, 1);
  assert.match(r.err, /spec\.md/);
  put(p, 'g1', 'spec.md', '# Spec\nno ids here\n');
  assert.equal(t(p, ['gate', 'g1', 'spec']).code, 1);
  put(p, 'g1', 'spec.md', SPEC);
  r = t(p, ['gate', 'g1', 'spec', '--by', 'alice']);
  assert.equal(r.code, 0, r.err);
  const g = status(p, 'g1').gates.spec;
  assert.equal(g.by, 'alice');
  assert.ok(!Number.isNaN(Date.parse(g.at)));
  assert.equal(t(p, ['gate', 'g1', 'deliver']).code, 2);
});

test('gate analyze needs gate spec, analysis.md and a passing check-plan; seeds the task list', () => {
  const p = tmpProject(ON);
  ready(p);
  assert.equal(t(p, ['gate', 'add-field', 'analyze']).code, 1); // no spec gate yet
  assert.equal(t(p, ['gate', 'add-field', 'spec']).code, 0);
  fs.rmSync(path.join(p, '.claude', 'ghorc-tickets', 'add-field', 'analysis.md'));
  assert.equal(t(p, ['gate', 'add-field', 'analyze']).code, 1);
  put(p, 'add-field', 'analysis.md', 'ok\n');
  put(p, 'add-field', 'tasks.md', TASKS.replace('Acceptance: A1\n', ''));
  const bad = t(p, ['gate', 'add-field', 'analyze']);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /check-plan fails/);
  put(p, 'add-field', 'tasks.md', TASKS);
  assert.equal(t(p, ['gate', 'add-field', 'analyze']).code, 0);
  const st = status(p, 'add-field');
  assert.ok(st.gates.analyze);
  assert.deepEqual(st.tasks.map((x) => x.id), ['T1', 'T2']);
  assert.match(t(p, ['status', 'add-field']).out, /tasks todo:2/);
});

test('stage refuses to skip a gate and allows moving back', () => {
  const p = tmpProject(ON);
  ready(p);
  assert.equal(t(p, ['stage', 'add-field', 'spec']).code, 0);
  let r = t(p, ['stage', 'add-field', 'plan']);
  assert.equal(r.code, 1);
  assert.match(r.err, /gate spec/);
  t(p, ['gate', 'add-field', 'spec']);
  assert.equal(t(p, ['stage', 'add-field', 'plan']).code, 0);
  assert.equal(t(p, ['stage', 'add-field', 'analyze']).code, 0);
  r = t(p, ['stage', 'add-field', 'implement']);
  assert.equal(r.code, 1);
  assert.match(r.err, /gate analyze/);
  t(p, ['gate', 'add-field', 'analyze']);
  assert.equal(t(p, ['stage', 'add-field', 'deliver']).code, 0);
  assert.equal(t(p, ['stage', 'add-field', 'tasks']).code, 0);
  assert.equal(status(p, 'add-field').stage, 'tasks');
  assert.equal(t(p, ['stage', 'add-field', 'nonsense']).code, 2);
});

test('check-plan passes a good plan', () => {
  const r = checkPlan(SPEC, TASKS);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.tasks.map((x) => x.id), ['T1', 'T2']);
  const p = tmpProject(ON);
  ready(p);
  const out = t(p, ['check-plan', 'add-field']);
  assert.equal(out.code, 0, out.err);
  assert.match(out.out, /plan ok, 2 tasks/);
});

test('check-plan refuses a task without Acceptance:', () => {
  const r = checkPlan(SPEC, TASKS.replace('Acceptance: A2\n', ''));
  assert.ok(r.problems.some((x) => /T1 has no Acceptance: line/.test(x)), r.problems.join('|'));
  const p = tmpProject(ON);
  ready(p);
  put(p, 'add-field', 'tasks.md', TASKS.replace('Acceptance: A2\n', ''));
  const out = t(p, ['check-plan', 'add-field']);
  assert.equal(out.code, 1);
  assert.match(out.err, /Acceptance/);
});

test('check-plan refuses a missing Files:, Depends on:, Waves, and a bad citation', () => {
  assert.ok(checkPlan(SPEC, TASKS.replace('Files: src/view.js\n', '')).problems.some((x) => /T2 has no Files/.test(x)));
  assert.ok(checkPlan(SPEC, TASKS.replace('Depends on: T1\n', '')).problems.some((x) => /T2 has no Depends on/.test(x)));
  assert.ok(checkPlan(SPEC, TASKS.replace(/## Waves[\s\S]*$/, '')).problems.some((x) => /Waves/.test(x)));
  assert.ok(checkPlan(SPEC, TASKS.replace('Acceptance: A1', 'Acceptance: A9')).problems.some((x) => /cites A9/.test(x)));
  assert.ok(checkPlan(SPEC, TASKS.replace('Acceptance: A1', 'Acceptance: shows up')).problems.some((x) => /T2 cites no acceptance id/.test(x)));
  assert.ok(checkPlan('# Spec\nnothing\n', TASKS).problems.some((x) => /acceptance ids/.test(x)));
  assert.ok(checkPlan(null, TASKS).problems.some((x) => /spec\.md is missing/.test(x)));
  assert.ok(checkPlan(SPEC, null).problems.some((x) => /tasks\.md is missing/.test(x)));
  assert.ok(checkPlan(SPEC, TASKS.replace('Wave 2: T2', '')).problems.some((x) => /T2 is in no wave/.test(x)));
});

test('check-plan refuses two tasks sharing a file in one wave', () => {
  const tasks = TASKS.replace('Files: src/view.js', 'Files: src/model.js').replace('Wave 1: T1\nWave 2: T2', 'Wave 1: T1, T2').replace('Depends on: T1', 'Depends on: none');
  const r = checkPlan(SPEC, tasks);
  assert.ok(r.problems.some((x) => /wave 1: src\/model\.js is in T1 and T2/.test(x)), r.problems.join('|'));
  // the same file in two different waves is fine
  const ok = TASKS.replace('Files: src/view.js', 'Files: src/model.js');
  assert.deepEqual(checkPlan(SPEC, ok).problems, []);
  const p = tmpProject(ON);
  ready(p);
  put(p, 'add-field', 'tasks.md', tasks);
  assert.equal(t(p, ['check-plan', 'add-field']).code, 1);
});

test('check-plan refuses a dependency that is not in an earlier wave', () => {
  const r = checkPlan(SPEC, TASKS.replace('Wave 1: T1\nWave 2: T2', 'Wave 1: T1, T2'));
  assert.ok(r.problems.some((x) => /T2 depends on T1, which is not in an earlier wave/.test(x)));
});

test('branch: default pattern, empty author drops its separator, empty id too', () => {
  assert.equal(renderBranch('{author}/{id}-{slug}', { author: 'alice', id: 't123', slug: 'add-field' }), 'alice/t123-add-field');
  assert.equal(renderBranch('{author}/{id}-{slug}', { author: '', id: 't123', slug: 'add-field' }), 't123-add-field');
  assert.equal(renderBranch('{author}/{id}-{slug}', { author: 'alice', id: '', slug: 'add-field' }), 'alice/add-field');
  assert.equal(renderBranch('{author}/{id}-{slug}', { author: '', id: '', slug: 'add-field' }), 'add-field');
  assert.equal(renderBranch('{slug}', { author: '', id: '', slug: 's' }), 's');
  assert.equal(renderBranch('feat/{slug}-{id}', { author: '', id: '', slug: 's' }), 'feat/s');
  const p = tmpProject(ON);
  t(p, ['new', 'add-field']);
  const empty = t(p, ['branch', 'add-field'], { GHORC_USER_FILE: path.join(p, 'none.json') });
  assert.equal(empty.code, 0, empty.err);
  assert.equal(empty.out.trim(), 'add-field');
  const withId = t(p, ['branch', 'add-field', '--id', 'PROJ-9', '--author', 'alice']);
  assert.equal(withId.out.trim(), 'alice/PROJ-9-add-field');
  assert.deepEqual(JSON.parse(t(p, ['branch', 'add-field', '--id', '7', '--json']).out).branch, '7-add-field');
});

test('branch: authorPrefix comes from the per-user file, the project pattern is honoured', () => {
  const p = tmpProject({ ...ON, project: { branchPattern: 'users/{author}/{slug}' } });
  t(p, ['new', 'add-field']);
  const uf = path.join(p, 'user.json');
  fs.writeFileSync(uf, JSON.stringify({ authorPrefix: 'alice' }));
  assert.equal(t(p, ['branch', 'add-field'], { GHORC_USER_FILE: uf }).out.trim(), 'users/alice/add-field');
  assert.equal(t(p, ['branch', 'add-field'], { GHORC_USER_FILE: path.join(p, 'none.json') }).out.trim(), 'users/add-field');
});

test('branch: a name git rejects is refused', () => {
  const p = tmpProject(ON);
  t(p, ['new', 'add-field']);
  const r = t(p, ['branch', 'add-field', '--id', 'a b', '--author', 'x..y']);
  assert.equal(r.code, 1);
  assert.match(r.err, /not a valid branch name/);
});

test('profile: prints the file; absent is exit 1 only for a full ticket', () => {
  const p = tmpProject(ON);
  t(p, ['new', 'full-one']);
  t(p, ['new', 'light-one', '--size', 'light']);
  const absent = t(p, ['profile', 'full-one']);
  assert.equal(absent.code, 1);
  assert.match(absent.err, /ghorc-profile\.md/);
  const light = t(p, ['profile', 'light-one']);
  assert.equal(light.code, 0);
  assert.equal(light.out, '');
  assert.equal(t(p, ['profile']).code, 0);
  fs.writeFileSync(path.join(p, '.claude', 'ghorc-profile.md'), '## Invariants\n- keep it small\n');
  const r = t(p, ['profile', 'full-one']);
  assert.equal(r.code, 0);
  assert.equal(r.out, '## Invariants\n- keep it small\n');
  assert.equal(JSON.parse(t(p, ['profile', '--json']).out).present, true);
});

test('authority record appends wording to status.json', () => {
  const p = tmpProject(ON);
  t(p, ['new', 'a1']);
  assert.equal(t(p, ['authority', 'record', 'a1', 'ok', 'to', 'push', 'and', 'open', 'it']).code, 0);
  assert.equal(t(p, ['authority', 'record', 'a1', 'second approval']).code, 0);
  const st = status(p, 'a1');
  assert.equal(st.authority.length, 2);
  assert.equal(st.authority[0].text, 'ok to push and open it');
  assert.ok(!Number.isNaN(Date.parse(st.authority[0].at)));
  assert.equal(t(p, ['authority', 'record', 'a1']).code, 2);
  assert.equal(t(p, ['authority', 'forget', 'a1', 'x']).code, 2);
  assert.equal(t(p, ['authority', 'record', 'missing', 'x']).code, 1);
  assert.equal(t(p, ['authority', 'record', 'a1', 'x'.repeat(2001)]).code, 1);
});

test('block marks a ticket, status shows it, a stage move clears it', () => {
  const p = tmpProject(ON);
  t(p, ['new', 'b1']);
  assert.equal(t(p, ['block', 'b1', 'waiting', 'for', 'an', 'answer']).code, 0);
  assert.match(t(p, ['status', 'b1']).out, /BLOCKED: waiting for an answer/);
  assert.equal(t(p, ['block', 'b1']).code, 2);
  t(p, ['stage', 'b1', 'spec']);
  assert.ok(!('blocked' in status(p, 'b1')));
});

test('profileDocs reads the Docs section only', () => {
  const md = '## Invariants\n- `not/a/doc.md`\n## Docs\n- `docs/guide.md` - the guide\n- README.md: top level\n- `../escape.md`\n## Tracker\n- `x.md`\n';
  assert.deepEqual(profileDocs(md), ['docs/guide.md', 'README.md']);
});

test('docs-delta lists doc commits after reviewedSha', () => {
  const p = tmpProject(ON);
  const git = (...a) => cp.execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: p, encoding: 'utf8' });
  git('init', '-q');
  fs.mkdirSync(path.join(p, 'docs'));
  fs.writeFileSync(path.join(p, 'docs', 'guide.md'), 'one\n');
  fs.writeFileSync(path.join(p, 'code.js'), '1\n');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  const base = git('rev-parse', 'HEAD').trim();
  t(p, ['new', 'd1']);
  fs.writeFileSync(path.join(p, '.claude', 'ghorc-profile.md'), '## Docs\n- `docs/guide.md`\n');
  assert.equal(t(p, ['docs-delta', 'd1']).code, 1); // no reviewedSha yet
  assert.equal(t(p, ['reviewed', 'd1', 'abc']).code, 1);
  assert.equal(t(p, ['reviewed', 'd1', base]).code, 0);
  assert.match(t(p, ['docs-delta', 'd1']).out, /no doc changes/);
  fs.writeFileSync(path.join(p, 'code.js'), '2\n');
  git('commit', '-qam', 'code only');
  assert.match(t(p, ['docs-delta', 'd1']).out, /no doc changes/);
  fs.writeFileSync(path.join(p, 'docs', 'guide.md'), 'two\n');
  git('commit', '-qam', 'docs');
  const r = t(p, ['docs-delta', 'd1']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^[0-9a-f]{12} docs\/guide\.md$/m);
  assert.equal(JSON.parse(t(p, ['docs-delta', 'd1', '--json']).out).commits.length, 1);
});

test('a corrupt status.json is refused, not overwritten', () => {
  const p = tmpProject(ON);
  t(p, ['new', 'c1']);
  const f = path.join(p, '.claude', 'ghorc-tickets', 'c1', 'status.json');
  fs.writeFileSync(f, '{not json');
  assert.equal(t(p, ['stage', 'c1', 'spec']).code, 1);
  assert.equal(fs.readFileSync(f, 'utf8'), '{not json');
  fs.writeFileSync(f, JSON.stringify({ schema: 'other/1' }));
  assert.equal(t(p, ['status', 'c1']).code, 1);
});

test('writes leave no temp files behind', () => {
  const p = tmpProject(ON);
  t(p, ['new', 'w1']);
  t(p, ['block', 'w1', 'x']);
  const names = fs.readdirSync(path.join(p, '.claude', 'ghorc-tickets', 'w1'));
  assert.deepEqual(names, ['status.json']);
});

test('authority record and block keep words that start with -- as text', () => {
  const p = tmpProject(ON);
  t(p, ['new', 'tx']);
  let r = t(p, ['authority', 'record', 'tx', 'yes, push it --force --json please']);
  assert.equal(r.code, 0, r.err);
  assert.equal(t(p, ['authority', 'record', 'tx', 'ok', '--by', 'me']).code, 0);
  assert.deepEqual(status(p, 'tx').authority.map((a) => a.text), ['yes, push it --force --json please', 'ok --by me']);
  r = t(p, ['block', 'tx', 'waiting --size', 'of', '--cwd', 'x']);
  assert.equal(r.code, 0, r.err);
  assert.equal(status(p, 'tx').blocked.reason, 'waiting --size of --cwd x');
});

test('the CLI refuses when ticket.enabled is not true, except help and list', () => {
  const off = tmpProject({});
  const r = t(off, ['new', 'a1']);
  assert.equal(r.code, 1);
  assert.match(r.err, /ticket\.enabled/);
  assert.ok(!fs.existsSync(path.join(off, '.claude', 'ghorc-tickets')));
  assert.equal(t(off, ['status']).code, 1);
  assert.equal(t(off, ['list']).code, 0);
  assert.equal(t(off, ['help']).code, 0);
  const no = tmpProject({ ticket: { enabled: false } });
  assert.equal(t(no, ['new', 'a1']).code, 1);
});

test('--help and -h print the usage and exit 0', () => {
  const p = tmpProject({});
  for (const a of [['--help'], ['-h'], ['help'], ['new', '--help']]) {
    const r = t(p, a);
    assert.equal(r.code, 0, a.join(' '));
    assert.match(r.out, /^ticket\.cjs </);
  }
});

test('stage deliver is refused while unattended.enabled is true', () => {
  const p = tmpProject({ ...ON, isolation: { workerProfile: true, clone: true }, unattended: { enabled: true } });
  ready(p);
  assert.equal(t(p, ['gate', 'add-field', 'spec']).code, 0);
  assert.equal(t(p, ['gate', 'add-field', 'analyze']).code, 0);
  const r = t(p, ['stage', 'add-field', 'deliver']);
  assert.equal(r.code, 1);
  assert.match(r.err, /unattended/);
  assert.equal(status(p, 'add-field').stage, 'spec');
  assert.equal(t(p, ['stage', 'add-field', 'review']).code, 0);
});

test('an invalid project file is refused before anything is read or written', () => {
  const p = tmpProject({ ticket: { enabled: true, dir: '../x' } });
  const r = t(p, ['list']);
  assert.equal(r.code, 1);
  assert.match(r.err, /invalid/);
  const q = tmpProject({ ticket: { enabled: true }, project: { branchPattern: 'nope' } });
  assert.equal(t(q, ['new', 'a1']).code, 1);
  assert.ok(!fs.existsSync(path.join(q, '.claude', 'ghorc-tickets')));
});

test('ticket.dir under .git and slugs that are device names or end in a dot are refused', () => {
  assert.ok(dirProblem('.git'));
  assert.ok(dirProblem('.git/tickets'));
  assert.ok(dirProblem('./.GIT/x'));
  assert.equal(dirProblem('.github/tickets'), null);
  const p = tmpProject(ON);
  for (const s of ['con', 'prn', 'aux', 'nul', 'com1', 'com9', 'lpt1', 'lpt9', 'nul.txt', 'a.', 'ab..']) {
    assert.equal(t(p, ['new', s]).code, 1, s);
  }
  for (const s of ['console', 'com10', 'lpt0', 'a.b']) assert.equal(t(p, ['new', s]).code, 0, s);
});

test('docs-delta refuses a reviewedSha in status.json that is option-shaped or not a full commit id', () => {
  const p = tmpProject(ON);
  assert.equal(t(p, ['new', 'o1']).code, 0);
  fs.writeFileSync(path.join(p, '.claude', 'ghorc-profile.md'), '## Docs\n- `docs/guide.md`\n');
  const file = path.join(p, '.claude', 'ghorc-tickets', 'o1', 'status.json');
  for (const bad of ['--output=pwned.txt', '--all', 'HEAD', 'abc', 'A'.repeat(40), 5]) {
    const st = status(p, 'o1');
    st.reviewedSha = bad;
    fs.writeFileSync(file, JSON.stringify(st));
    const r = t(p, ['docs-delta', 'o1']);
    assert.equal(r.code, 1, String(bad));
    assert.match(r.err, /reviewedSha/);
  }
  assert.ok(!fs.existsSync(path.join(p, 'pwned.txt')));
});

// Link creation may be refused by the OS (Windows without privilege): the test is skipped with a reason then.
function tryLink(target, link) {
  try {
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch {
    return false;
  }
}

test('a tickets root or ticket dir that is a link is refused for new and for reads', (ctx) => {
  const p = tmpProject(ON);
  const outside = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'ghorc-out-'));
  const claude = path.join(p, '.claude');
  fs.mkdirSync(claude, { recursive: true });
  if (!tryLink(outside, path.join(claude, 'ghorc-tickets'))) return ctx.skip('the OS refused to create a directory link');
  const r = t(p, ['new', 'l1']);
  assert.equal(r.code, 1);
  assert.match(r.err, /symlink|junction/);
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.rmSync(path.join(claude, 'ghorc-tickets'), { recursive: true, force: true });
  assert.equal(t(p, ['new', 'l2']).code, 0);
  const real = path.join(claude, 'ghorc-tickets', 'l2');
  fs.rmSync(real, { recursive: true, force: true });
  assert.ok(tryLink(outside, real));
  fs.writeFileSync(path.join(outside, 'status.json'), JSON.stringify({ schema: 'ghorc-ticket/1', slug: 'l2', stage: 'spec', size: 'full', gates: {}, tasks: [] }));
  const s = t(p, ['status', 'l2']);
  assert.equal(s.code, 1);
  assert.match(s.err, /symlink|junction/);
  assert.equal(t(p, ['reviewed', 'l2', 'a'.repeat(40)]).code, 1);
  fs.rmSync(outside, { recursive: true, force: true });
});

test('a ticket dir under a linked parent is refused (components checked from the project root down)', (ctx) => {
  const p = tmpProject({ ticket: { enabled: true, dir: 'work/tickets' } });
  const outside = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'ghorc-out-'));
  if (!tryLink(outside, path.join(p, 'work'))) return ctx.skip('the OS refused to create a directory link');
  const r = t(p, ['new', 'l3']);
  assert.equal(r.code, 1);
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.rmSync(outside, { recursive: true, force: true });
});

test('a status.json or an artifact that is a symlink is refused', (ctx) => {
  const p = tmpProject(ON);
  assert.equal(t(p, ['new', 'f1']).code, 0);
  const dir = path.join(p, '.claude', 'ghorc-tickets', 'f1');
  const secret = path.join(p, 'secret.txt');
  fs.writeFileSync(secret, 'x\n');
  fs.rmSync(path.join(dir, 'status.json'));
  try {
    fs.symlinkSync(secret, path.join(dir, 'status.json'), 'file');
  } catch {
    return ctx.skip('the OS refused to create a file symlink');
  }
  const r = t(p, ['status', 'f1']);
  assert.equal(r.code, 1);
  assert.match(r.err, /regular file/);
  assert.equal(fs.readFileSync(secret, 'utf8'), 'x\n');
});

test('ticket.dir segments ending in a dot or space or holding ~digit are refused', () => {
  for (const d of ['a.', 'a /t', 'tick~1', 'x/PROGRA~1/t', '...', '.claude/ghorc-out./t', 'a\b ']) assert.ok(dirProblem(d), d);
  assert.equal(dirProblem('a.b/t~x'), null);
  const p = tmpProject({ ticket: { enabled: true, dir: 'tick~1' } });
  assert.equal(t(p, ['new', 'z1']).code, 1);
});
