'use strict';
// Unattended work: the `unattended` config block (defaults.json and checkUnattended in validate.cjs).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runScript, tmpProject } = require('./helpers.cjs');
const { checkFile } = require('../scripts/lib/validate.cjs');
const config = require('../scripts/lib/config.cjs');

const DEFAULTS = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'lib', 'defaults.json'), 'utf8'));

function result(cfg) {
  return checkFile(path.join(tmpProject(cfg), '.claude', 'ghorc.json'));
}
const fatal = (cfg) => result(cfg).fatal;
const un = (o, extra = {}) => fatal({ unattended: o, ...extra });
// the isolation block an enabled unattended run needs
const READY = { isolation: { workerProfile: true, clone: true } };
const ENABLED = 'unattended.enabled: needs isolation.workerProfile and isolation.clone true and implementer in isolation.cloneRoles (an unattended worker runs only with the worker profile and in a clone)';
const MODEL = (k, v) => `unattended.${k}: expected a model name (letters, digits, ".", "-", "[", "]"), got ${JSON.stringify(v)}`;
const SAME = 'unattended.reviewerModel: must differ from unattended.implementerModel (the reviewer runs on another model)';
const BASE = (v) => `unattended.base: expected a revision name without spaces, not starting with "-", got ${JSON.stringify(v)}`;

test('defaults: the unattended block equals the table', () => {
  const table = {
    enabled: false,
    base: 'HEAD',
    implementerModel: 'sonnet',
    reviewerModel: 'opus',
    maxTasksPerRun: 5,
    maxRunMinutes: 240,
    sessionMinutes: 45,
    reviewMinutes: 15,
    checkMinutes: 15,
    maxTurns: 80,
    reviewMaxTurns: 40,
    taskBudgetUsd: 10,
    runBudgetUsd: 30,
    fixRounds: 1,
    reviewMaxDiffLines: 4000,
    pauseMinutes: 60,
  };
  // autoMerge and mergeInto belong to the merge package and are not asked about here
  const own = Object.fromEntries(Object.entries(DEFAULTS.unattended).filter(([k]) => k !== 'autoMerge' && k !== 'mergeInto'));
  assert.deepEqual(own, table);
  assert.deepEqual(Object.keys(own), Object.keys(table)); // the order of the table
});

test('config absent: the merged config holds the defaults and there is no problem', () => {
  const proj = tmpProject({});
  const cfg = config.load(proj);
  assert.equal(cfg.invalid, undefined);
  assert.equal(cfg.unattended.enabled, false);
  assert.deepEqual(cfg.unattended, DEFAULTS.unattended);
  const r = result({});
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.fatal, []);
  assert.deepEqual(result(DEFAULTS).problems, []); // the defaults are a valid project config
});

test('config: a partial block merges over the defaults', () => {
  const cfg = config.load(tmpProject({ unattended: { maxTurns: 100, reviewerModel: 'haiku' } }));
  assert.equal(cfg.unattended.maxTurns, 100);
  assert.equal(cfg.unattended.reviewerModel, 'haiku');
  assert.equal(cfg.unattended.implementerModel, 'sonnet');
  assert.equal(cfg.unattended.base, 'HEAD');
});

test('validate: valid values have no problem', () => {
  assert.deepEqual(result({ unattended: {} }).problems, []);
  assert.deepEqual(
    result({
      ...READY,
      unattended: {
        enabled: true, base: 'origin/main', implementerModel: 'claude-sonnet-4.5', reviewerModel: 'opus[1m]', maxTasksPerRun: 50, maxRunMinutes: 1440,
        sessionMinutes: 5, reviewMinutes: 120, checkMinutes: 1, maxTurns: 500, reviewMaxTurns: 3, taskBudgetUsd: 0.1, runBudgetUsd: 10000, fixRounds: 0,
        reviewMaxDiffLines: 100, pauseMinutes: 1440,
      },
    }).problems,
    [],
  );
  assert.deepEqual(un({ taskBudgetUsd: 1000, runBudgetUsd: 0.1, fixRounds: 2, reviewMaxDiffLines: 50000, maxTasksPerRun: 1, maxRunMinutes: 10 }), []);
});

test('cross-key: enabled needs the worker profile, clone and implementer in cloneRoles', () => {
  assert.deepEqual(un({ enabled: true }), [ENABLED]);
  assert.deepEqual(un({ enabled: true }, { isolation: { workerProfile: true } }), [ENABLED]);
  assert.deepEqual(un({ enabled: true }, { isolation: { clone: true } }).includes(ENABLED), true); // also isolation.clone's own problem
  assert.deepEqual(un({ enabled: true }, { isolation: { workerProfile: false, clone: true } }).includes(ENABLED), true);
  assert.deepEqual(un({ enabled: true }, { isolation: { workerProfile: true, clone: false } }), [ENABLED]);
  assert.deepEqual(un({ enabled: true }, { isolation: { workerProfile: true, clone: true, cloneRoles: ['reviewer', 'scout'] } }), [ENABLED]);
  assert.deepEqual(un({ enabled: true }, { isolation: { workerProfile: true, clone: true, cloneRoles: [] } }), [ENABLED]);
  assert.deepEqual(un({ enabled: true }, READY), []); // cloneRoles default holds implementer
  assert.deepEqual(un({ enabled: true }, { isolation: { workerProfile: true, clone: true, cloneRoles: ['implementer'] } }), []);
  assert.deepEqual(un({ enabled: true }, { isolation: { workerProfile: true, clone: true, cloneRoles: ['implementer', 'consult'] } }), []);
  // off: nothing is asked of isolation
  assert.deepEqual(un({ enabled: false }), []);
  assert.deepEqual(un({}), []);
  assert.deepEqual(fatal({ unattended: { enabled: false }, isolation: { clone: false } }), []);
});

test('cross-key: the two models differ (trimmed, case-insensitive, defaults count)', () => {
  assert.deepEqual(un({ implementerModel: 'Sonnet', reviewerModel: 'sonnet' }), [SAME]);
  assert.deepEqual(un({ implementerModel: 'opus', reviewerModel: 'OPUS' }), [SAME]);
  assert.deepEqual(un({ implementerModel: 'opus' }), [SAME]); // the default reviewer is opus
  assert.deepEqual(un({ reviewerModel: 'sonnet' }), [SAME]); // the default implementer is sonnet
  assert.deepEqual(un({ implementerModel: 'haiku', reviewerModel: 'sonnet' }), []);
  assert.deepEqual(un({ implementerModel: 'opus', reviewerModel: 'sonnet' }), []);
  assert.deepEqual(un({ implementerModel: 'sonnet', reviewerModel: 'sonnet[1m]' }), [SAME]); // the context suffix is not another model
  assert.deepEqual(un({ implementerModel: 'claude-sonnet-4-5', reviewerModel: 'claude-opus-4-5' }), []);
});

test('p09: the same model in another spelling, or an alias next to an id that holds it, is a config problem', () => {
  for (const [a, b] of [
    ['claude-sonnet-5-5', 'claude-sonnet-5-5-20261001'],
    ['claude-sonnet-5-5', 'claude-sonnet-5-5[1m]'],
    ['claude-sonnet-5-5', 'anthropic.claude-sonnet-5-5'],
    ['claude-sonnet-5.5', 'claude-sonnet-5-5'],
    ['sonnet', 'claude-sonnet-5-5'],
    ['claude-opus-5-5', 'opus'],
  ]) {
    assert.deepEqual(un({ implementerModel: a, reviewerModel: b }), [SAME], `${a} / ${b}`);
    assert.deepEqual(un({ implementerModel: b, reviewerModel: a }), [SAME], `${b} / ${a}`);
  }
  assert.deepEqual(un({ implementerModel: 'claude-sonnet-5-5', reviewerModel: 'claude-opus-5-5' }), []);
  assert.deepEqual(un({ implementerModel: 'sonnet', reviewerModel: 'claude-opus-5-5' }), []);
  assert.deepEqual(un({ implementerModel: 'claude-sonnet-5-5', reviewerModel: 'claude-sonnet-4-5' }), []);
});

test('criticalPaths: an entry that can never match is a config problem with a text', () => {
  const dead = (i, e) => `criticalPaths[${i}]: ${JSON.stringify(e)} can match no path (it is empty after cleaning, holds "..", "." or an empty path component, is an absolute path or has a drive letter, holds one of the characters [ ] { } ( ) | , # " ', or starts with "!" or "~"); write a path or a glob below the project`;
  assert.deepEqual(un({}, { criticalPaths: ['src/auth', '../x', '', './', 'a/../b', '/src/auth/**'] }), [dead(1, '../x'), dead(2, ''), dead(3, './'), dead(4, 'a/../b')]);
  assert.deepEqual(un({}, { criticalPaths: ['C:/proj', 'C:\\proj\\x', '//server/share', 'src//auth', 'src/./auth', '.', '././'] }), [
    dead(0, 'C:/proj'), dead(1, 'C:\\proj\\x'), dead(2, '//server/share'), dead(3, 'src//auth'), dead(4, 'src/./auth'), dead(5, '.'), dead(6, '././'),
  ]);
  // patterns of another tool: globRe reads them literally, so they match no real path
  const other = ['src/[a]uth', 'src/{auth,billing}', '!src/auth', '~/src/auth'];
  assert.deepEqual(un({}, { criticalPaths: other }), other.map((e, i) => dead(i, e)));
  // r6 F2: an alternation, a list, a comment, quotes and the extglob forms of other tools
  const more = ['(src|lib)/auth', 'src/auth,lib/auth', 'src/auth # billing', '"src/auth"', 'src/auth/@(sub)', 'src/+(auth)', "'src/auth'", 'src/a|b', 'src/(a)'];
  assert.deepEqual(un({}, { criticalPaths: more }), more.map((e, i) => dead(i, e)));
  assert.deepEqual(un({}, { criticalPaths: ['src/auth', 'src/auth/', '/src/auth/**', './src/auth', 'src/au?h/**', 'src/**/*.js', 'dir/', 'src/pages/?id?.js'] }), []);
});

test('validate: unattended.base', () => {
  for (const ok of ['HEAD', 'main', 'origin/main', 'HEAD~2', 'v1.0', 'a1b2c3d']) assert.deepEqual(un({ base: ok }), [], ok);
  for (const bad of ['', 'a b', ' main', 'main ', 'a\tb', 'a\nb', '-x', '--help']) assert.deepEqual(un({ base: bad }), [BASE(bad)], JSON.stringify(bad));
  assert.deepEqual(un({ base: 5 }), ['unattended.base: expected string, got number']);
});

test('validate: unattended.implementerModel and reviewerModel', () => {
  for (const ok of ['sonnet', 'claude-sonnet-4.5', 'opus[1m]', 'Haiku', 'a.b-c']) {
    assert.deepEqual(un({ implementerModel: ok, reviewerModel: 'zzz' }), [], ok);
    assert.deepEqual(un({ reviewerModel: ok, implementerModel: 'zzz' }), [], ok);
  }
  for (const bad of ['', 'son net', 'a/b', 'sonnet:1', 'a,b', '-x', '$(x)', 'a\nb']) {
    assert.deepEqual(un({ implementerModel: bad, reviewerModel: 'zzz' }), [MODEL('implementerModel', bad)], JSON.stringify(bad));
    assert.deepEqual(un({ reviewerModel: bad, implementerModel: 'zzz' }), [MODEL('reviewerModel', bad)], JSON.stringify(bad));
  }
  assert.deepEqual(un({ implementerModel: 5 }), ['unattended.implementerModel: expected string, got number']);
});

const WHOLE = {
  maxTasksPerRun: [1, 50],
  maxRunMinutes: [10, 1440],
  sessionMinutes: [5, 240],
  reviewMinutes: [2, 120],
  checkMinutes: [1, 120],
  maxTurns: [5, 500],
  reviewMaxTurns: [3, 200],
  fixRounds: [0, 2],
  reviewMaxDiffLines: [100, 50000],
  pauseMinutes: [5, 1440],
};
for (const [key, [lo, hi]] of Object.entries(WHOLE)) {
  test(`validate: unattended.${key} is a whole number from ${lo} to ${hi}`, () => {
    const text = (v) => `unattended.${key}: expected a whole number from ${lo} to ${hi}, got ${v}`;
    assert.deepEqual(un({ [key]: lo }), []);
    assert.deepEqual(un({ [key]: hi }), []);
    assert.deepEqual(un({ [key]: lo - 1 }), [text(lo - 1)]);
    assert.deepEqual(un({ [key]: hi + 1 }), [text(hi + 1)]);
    assert.deepEqual(un({ [key]: lo + 0.5 }), [text(lo + 0.5)]);
    assert.deepEqual(un({ [key]: -1 }), [text(-1)]);
    assert.deepEqual(un({ [key]: '5' }), [`unattended.${key}: expected number, got string`]);
  });
}

test('validate: unattended.taskBudgetUsd and runBudgetUsd are numbers in range', () => {
  const task = (v) => `unattended.taskBudgetUsd: expected a number from 0.1 to 1000, got ${v}`;
  const run = (v) => `unattended.runBudgetUsd: expected a number from 0.1 to 10000, got ${v}`;
  assert.deepEqual(un({ taskBudgetUsd: 0.1 }), []);
  assert.deepEqual(un({ taskBudgetUsd: 2.5 }), []);
  assert.deepEqual(un({ taskBudgetUsd: 1000 }), []);
  assert.deepEqual(un({ taskBudgetUsd: 0.05 }), [task(0.05)]);
  assert.deepEqual(un({ taskBudgetUsd: 0 }), [task(0)]);
  assert.deepEqual(un({ taskBudgetUsd: -3 }), [task(-3)]);
  assert.deepEqual(un({ taskBudgetUsd: 1000.5 }), [task(1000.5)]);
  assert.deepEqual(un({ runBudgetUsd: 10000 }), []);
  assert.deepEqual(un({ runBudgetUsd: 0.09 }), [run(0.09)]);
  assert.deepEqual(un({ runBudgetUsd: 10001 }), [run(10001)]);
  assert.deepEqual(un({ runBudgetUsd: '30' }), ['unattended.runBudgetUsd: expected number, got string']);
});

test('validate: wrong types get the template\'s type problem', () => {
  assert.deepEqual(un({ enabled: 'yes' }), ['unattended.enabled: expected boolean, got string']);
  assert.deepEqual(un({ enabled: 1 }), ['unattended.enabled: expected boolean, got number']);
  assert.deepEqual(fatal({ unattended: [] }), ['unattended: expected object, got array']);
  assert.deepEqual(fatal({ unattended: 'on' }), ['unattended: expected object, got string']);
});

test('validate: every problem is fatal; an unknown key is reported but not fatal', () => {
  const r = result({ unattended: { enabled: true, base: '-x', implementerModel: 'sonnet', reviewerModel: 'Sonnet', maxTurns: 1, taskBudgetUsd: 0 } });
  assert.equal(r.problems.length, 5);
  assert.deepEqual(r.fatal, r.problems);
  const u = result({ unattended: { nope: 1 } });
  assert.deepEqual(u.problems, ['unknown key: unattended.nope']);
  assert.deepEqual(u.fatal, []);
});

test('config: an invalid unattended block makes config.load report it', () => {
  const cfg = config.load(tmpProject({ unattended: { maxTurns: 2 } }));
  assert.equal(cfg.invalid, 'unattended.maxTurns: expected a whole number from 5 to 500, got 2');
});

test('check-config: a bad unattended value exits non-zero, a good one exits zero', () => {
  const bad = tmpProject({ unattended: { fixRounds: 3 } });
  const r = runScript('check-config.cjs', '', { args: ['--cwd', bad] });
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.out, /ERROR: unattended\.fixRounds: expected a whole number from 0 to 2, got 3/);
  const good = tmpProject({ ...READY, unattended: { enabled: true } });
  const g = runScript('check-config.cjs', '', { args: ['--cwd', good] });
  assert.equal(g.code, 0, g.out + g.err);
});

// ----- package M: autoMerge and mergeInto
const NEEDS_INTO = 'unattended.autoMerge: needs unattended.mergeInto (the local branch to merge into)';
const INTO = (v) => `unattended.mergeInto: expected a local branch name (no spaces, not starting with "-", not HEAD, no ".."), got ${JSON.stringify(v)}`;

test('merge keys: the defaults are autoMerge false and mergeInto ""', () => {
  assert.equal(DEFAULTS.unattended.autoMerge, false);
  assert.equal(DEFAULTS.unattended.mergeInto, '');
  assert.deepEqual(Object.keys(DEFAULTS.unattended).slice(-2), ['autoMerge', 'mergeInto']);
  const cfg = config.load(tmpProject({}));
  assert.equal(cfg.unattended.autoMerge, false);
  assert.equal(cfg.unattended.mergeInto, '');
});

test('merge keys: absent or off change no problem and no other key', () => {
  assert.deepEqual(un({}), []);
  assert.deepEqual(un({ autoMerge: false }), []);
  assert.deepEqual(un({ autoMerge: false, mergeInto: '' }), []);
  assert.deepEqual(un({ mergeInto: 'unatt' }), []);
  const cfg = config.load(tmpProject({ unattended: { autoMerge: true, mergeInto: 'unatt' } }));
  assert.equal(cfg.invalid, undefined);
  assert.equal(cfg.unattended.maxTurns, 80);
  assert.equal(cfg.unattended.enabled, false);
});

test('merge keys: autoMerge true needs mergeInto (cross-key text)', () => {
  assert.deepEqual(un({ autoMerge: true }), [NEEDS_INTO]);
  assert.deepEqual(un({ autoMerge: true, mergeInto: '' }), [NEEDS_INTO]);
  assert.deepEqual(un({ autoMerge: true, mergeInto: 'unatt' }), []);
  assert.deepEqual(un({ autoMerge: true, mergeInto: 'feature/unatt-1' }), []);
  assert.deepEqual(un({ autoMerge: true, mergeInto: 5 }), ['unattended.mergeInto: expected string, got number', NEEDS_INTO]);
  assert.deepEqual(un({ autoMerge: 'yes' }), ['unattended.autoMerge: expected boolean, got string']);
});

test('merge keys: mergeInto is a local branch name', () => {
  for (const ok of ['unatt', 'main', 'feature/x', 'a-b_c.d', 'v1.0']) assert.deepEqual(un({ mergeInto: ok }), [], ok);
  const bad = ['a b', ' main', 'main ', '-x', '--help', 'HEAD', 'a..b', 'a\tb', 'a\nb', 'a~1', 'a^', 'a:b', 'a?b', 'a*b', 'a[b', 'a\\b', 'a@{1}', '/a', 'a/', 'a//b', 'a.', 'a.lock', '.hidden', 'a/.b', '@'];
  for (const b of bad) assert.deepEqual(un({ mergeInto: b }), [INTO(b)], JSON.stringify(b));
  // a bad name with autoMerge on is one problem (the name), not two
  assert.deepEqual(un({ autoMerge: true, mergeInto: 'a b' }), [INTO('a b')]);
});
