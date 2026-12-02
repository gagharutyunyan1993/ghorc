'use strict';
// scripts/lib/tmp.cjs cleanup() and scripts/lib/hook-io.cjs logDenial(): the two logs in the tmp directory (denials.log,
// tone-observe.log) are trimmed and appended only in a private tmp directory and only as regular files. A planted link in a
// directory that others can write to (Linux shared /tmp), or in our own directory, is never followed: the file it points to
// is not read, not rewritten and not appended to, and nothing is copied. POSIX only (links and modes).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const posix = process.platform !== 'win32';
const skip = !posix && 'links and modes as on POSIX';
const NOW = Date.parse('2026-12-02T12:00:00Z');
const OLD = '2026-01-01T00:00:00.000Z aaaaaaaa comment-guard T1';
const FRESH = '2026-12-01T00:00:00.000Z aaaaaaaa comment-guard T2';
const VICTIM_TEXT = `${OLD}\n${FRESH}\n`;

const made = [];
test.after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const mkdir = (p, mode = 0o700) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  fs.chmodSync(d, mode);
  made.push(d);
  return d;
};
// run fn with GHORC_TMP set to dir
function withTmp(dir, fn) {
  const saved = process.env.GHORC_TMP;
  process.env.GHORC_TMP = dir;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.GHORC_TMP;
    else process.env.GHORC_TMP = saved;
  }
}
const names = (d) => fs.readdirSync(d).sort();

for (const [label, mode] of [['a private tmp directory of ours (0700)', 0o700], ['a tmp directory that others can write to (0777)', 0o777]]) {
  test(`cleanup does not trim a log through a planted link: ${label}`, { skip }, () => {
    const tmp = mkdir('ghorc-links-tmp-', mode);
    const away = mkdir('ghorc-links-away-');
    const root = mkdir('ghorc-links-root-');
    for (const name of ['denials.log', 'tone-observe.log']) {
      const victim = path.join(away, `victim-${name}`);
      fs.writeFileSync(victim, VICTIM_TEXT);
      fs.symlinkSync(victim, path.join(tmp, name));
    }
    const { cleanup } = require('../scripts/lib/tmp.cjs');
    withTmp(tmp, () => cleanup(root, 7, NOW));
    for (const name of ['denials.log', 'tone-observe.log']) {
      assert.equal(fs.readFileSync(path.join(away, `victim-${name}`), 'utf8'), VICTIM_TEXT, `${name}: the target is unchanged`);
      assert.ok(fs.lstatSync(path.join(tmp, name)).isSymbolicLink(), `${name}: the link is still a link`);
    }
    assert.deepEqual(names(away), ['victim-denials.log', 'victim-tone-observe.log'], 'nothing was copied next to the target');
    assert.deepEqual(names(tmp), ['denials.log', 'tone-observe.log'], 'and nothing was added to the tmp dir');
  });
}

test('cleanup repairs our own group-writable tmp directory to 0700, then trims its real logs', { skip }, () => {
  const tmp = mkdir('ghorc-links-open-', 0o777);
  const root = mkdir('ghorc-links-root-');
  for (const name of ['denials.log', 'tone-observe.log']) fs.writeFileSync(path.join(tmp, name), VICTIM_TEXT);
  const { cleanup } = require('../scripts/lib/tmp.cjs');
  assert.equal(withTmp(tmp, () => cleanup(root, 7, NOW)), 2);
  assert.equal(fs.statSync(tmp).mode & 0o777, 0o700, 'the directory is private now');
  for (const name of ['denials.log', 'tone-observe.log']) assert.equal(fs.readFileSync(path.join(tmp, name), 'utf8'), `${FRESH}\n`, name);
});

test('cleanup still trims real logs by age in a private directory', { skip }, () => {
  const tmp = mkdir('ghorc-links-ok-');
  const root = mkdir('ghorc-links-root-');
  for (const name of ['denials.log', 'tone-observe.log']) fs.writeFileSync(path.join(tmp, name), VICTIM_TEXT);
  const { cleanup } = require('../scripts/lib/tmp.cjs');
  assert.equal(withTmp(tmp, () => cleanup(root, 7, NOW)), 2);
  for (const name of ['denials.log', 'tone-observe.log']) assert.equal(fs.readFileSync(path.join(tmp, name), 'utf8'), `${FRESH}\n`, name);
});

test('the denial log is not appended through a planted link, in our private directory', { skip }, () => {
  const tmp = mkdir('ghorc-links-den-');
  const away = mkdir('ghorc-links-away-');
  const victim = path.join(away, 'victim.log');
  fs.writeFileSync(victim, VICTIM_TEXT);
  fs.symlinkSync(victim, path.join(tmp, 'denials.log'));
  const { logDenial } = require('../scripts/lib/hook-io.cjs');
  withTmp(tmp, () => logDenial('session-1', 'git-guard', 'a reason'));
  assert.equal(fs.readFileSync(victim, 'utf8'), VICTIM_TEXT, 'the target is unchanged');
  assert.deepEqual(names(away), ['victim.log']);
  assert.deepEqual(names(tmp), ['denials.log']);
});

test('the denial log is not written into a tmp directory that is a link', { skip }, () => {
  const real = mkdir('ghorc-links-real-');
  const holder = mkdir('ghorc-links-holder-');
  const link = path.join(holder, 'tmp-link');
  fs.symlinkSync(real, link);
  const { logDenial } = require('../scripts/lib/hook-io.cjs');
  withTmp(link, () => logDenial('session-1', 'git-guard', 'a reason'));
  assert.deepEqual(names(real), [], 'nothing behind the link');
});

test('the denial log is a plain append in a private directory: one line, the format as before', { skip }, () => {
  const tmp = mkdir('ghorc-links-line-');
  const { logDenial } = require('../scripts/lib/hook-io.cjs');
  withTmp(tmp, () => {
    logDenial('abcdefghij', 'git-guard', 'first   reason\nover two lines');
    logDenial('abcdefghij', 'git-guard', 'second');
  });
  const lines = fs.readFileSync(path.join(tmp, 'denials.log'), 'utf8').split('\n').filter(Boolean);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^\d{4}-\d\d-\d\dT[\d:.]+Z abcdefgh git-guard first reason over two lines$/);
  assert.match(lines[1], / git-guard second$/);
});

test('the denial log keeps its newest half when it grows over 1 MiB', { skip }, () => {
  const tmp = mkdir('ghorc-links-cap-');
  const big = `${'x'.repeat(100)}\n`.repeat(11000);
  fs.writeFileSync(path.join(tmp, 'denials.log'), big);
  const { logDenial } = require('../scripts/lib/hook-io.cjs');
  withTmp(tmp, () => logDenial('s', 'git-guard', 'last one'));
  const text = fs.readFileSync(path.join(tmp, 'denials.log'), 'utf8');
  assert.ok(text.length < 1024 * 1024, 'trimmed');
  assert.ok(text.endsWith(' git-guard last one\n'), 'the new line is the last');
});
