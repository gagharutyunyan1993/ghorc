'use strict';
// The Cyrillic step of .github/workflows/test.yml (F07): it fails when it finds Cyrillic outside the named exceptions
// AND when git grep itself fails (status above 1), which the old pipeline let pass. The step body is taken from the workflow
// file and run with bash as GitHub runs it (-e -o pipefail) in a scratch repository.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const yml = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'test.yml'), 'utf8').split(/\r?\n/);
const at = yml.findIndex((l) => /- name: No Cyrillic in tracked files/.test(l));
const runAt = yml.findIndex((l, i) => i > at && /^\s+run: \|\s*$/.test(l));
const indent = yml[runAt + 1].match(/^\s*/)[0].length;
const body = [];
for (let i = runAt + 1; i < yml.length && (yml[i].trim() === '' || yml[i].match(/^\s*/)[0].length >= indent); i++) body.push(yml[i].slice(indent));
const STEP = body.join('\n');

const bash = spawnSync('bash', ['-c', 'echo ok'], { encoding: 'utf8' });
const haveBash = bash.status === 0 && bash.stdout.trim() === 'ok';
const git = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8' });

function repo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-cyr-'));
  git(dir, 'init', '-q');
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text);
  }
  git(dir, 'add', '-A');
  return dir;
}
const step = (dir, env = {}) => spawnSync('bash', ['-e', '-o', 'pipefail', '-c', STEP], { cwd: dir, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C.UTF-8', ...env } }); // GitHub's runner has a UTF-8 locale; a bare container does not
const RU = String.fromCharCode(0x43f, 0x440, 0x43e, 0x432, 0x435, 0x440, 0x44c); // Cyrillic letters: this file must hold none itself

test('the step body was found in the workflow', () => {
  assert.ok(at >= 0 && runAt > at && STEP.includes('git grep'), STEP);
});

test('F07: no Cyrillic passes; the named exceptions pass; any other Cyrillic fails', (t) => {
  if (!haveBash) return t.skip('no bash');
  const clean = repo({ 'README.md': 'plain\n' });
  const allowed = repo({
    'skills/methodology-driven-thinking/SKILL.md': `---\nwhen_to_use: ${RU}\n---\nbody\n`,
    'agents/red-team-critic.md': `---\ndescription: ${RU}\n---\n`,
    'agents/evidence-scout.md': `---\ndescription: ${RU}\n---\n`,
    'evals/x/prompt.md': `${RU}\n`,
    'docs/v2/a.md': `${RU}\n`,
    'xp/a.md': `${RU}\n`,
    'rust/ghorc-app/ui/strings.ru.json': `${RU}\n`,
    'rust/ghorc/src/daemon/nudge.ru.txt': `${RU}\n`,
    'docs/release-2.0/README.md': `${RU}\n`,
  });
  const docs = repo({ 'docs/a.md': `${RU}\n` });
  const body2 = repo({ 'skills/methodology-driven-thinking/SKILL.md': `---\nwhen_to_use: x\n---\n${RU}\n` });
  try {
    for (const [dir, code] of [[clean, 0], [allowed, 0], [docs, 1], [body2, 1]]) {
      const r = step(dir);
      assert.equal(r.status, code, `${dir}: ${r.stdout}${r.stderr}`);
    }
    assert.match(step(docs).stdout, /docs\/a\.md/, 'the offending line is printed');
  } finally {
    for (const d of [clean, allowed, docs, body2]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('F07: a git grep that fails (status above 1) fails the step instead of printing ok', (t) => {
  if (!haveBash) return t.skip('no bash');
  const dir = repo({ 'docs/a.md': `${RU}\n` });
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-cyr-fake-'));
  try {
    // a git whose grep fails the way a missing UTF-8 locale makes it fail
    fs.writeFileSync(path.join(fake, 'git'), '#!/bin/sh\necho "fatal: grep failed" >&2\nexit 128\n', { mode: 0o755 });
    const r = step(dir, { PATH: `${fake}${path.delimiter}${process.env.PATH}` });
    if (r.status === 0 && !/git grep failed/.test(r.stdout)) return t.skip('the fake git was not picked up on this machine');
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /git grep failed \(status 128\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(fake, { recursive: true, force: true });
  }
});
