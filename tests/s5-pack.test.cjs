'use strict';
// ghorc 2, stage 5, work S5-1 (docs/v2/stage5-plan.md, section 1): the stand wrapper of `ghorc` and the plugin packer.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { pack, VERSION } = require('../scripts/pack-plugin.cjs');

const REPO = path.join(__dirname, '..');
const WRAPPER = path.join(REPO, 'xp', 's5-ghorc.mjs');
const REAL = path.join(REPO, 'rust', 'target', 'release', 'ghorc.exe');
const wrapper = () => import(pathToFileURL(WRAPPER).href);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-s5-'));
const hashes = (dir) => Object.fromEntries(
  fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath || e.path, e.name))
    .map((f) => [path.relative(dir, f).replace(/\\/g, '/'), crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')])
    .sort(([a], [b]) => (a < b ? -1 : 1)),
);
function fakeBin() {
  const bin = path.join(tmp(), 'ghorc.exe');
  fs.writeFileSync(bin, 'not a real binary\n');
  return bin;
}
const noProbe = async () => {};

test('wrapper: an environment without GHORC_PIPE or GHORC_HOME is refused and nothing starts', async () => {
  const { runGhorc, PIPE, HOME } = await wrapper();
  // `exe` is node itself: had it started, the status would not carry `refused`.
  for (const env of [{}, { GHORC_PIPE: PIPE }, { GHORC_HOME: HOME }, { GHORC_PIPE: '', GHORC_HOME: HOME }]) {
    const r = runGhorc(['status'], { env, exe: process.execPath });
    assert.match(r.refused, /is not set/, JSON.stringify(env));
    assert.equal(r.status, 2);
  }
});

test('wrapper: unset variables are set; other values and foreign flags are refused', async () => {
  const { s5Env, refusal, PIPE, HOME } = await wrapper();
  const env = s5Env({});
  assert.deepEqual(env, { GHORC_PIPE: PIPE, GHORC_HOME: HOME });
  assert.equal(refusal(env, ['list', '--pipe', PIPE, `--home=${HOME}`]), null);
  assert.equal(refusal({ ...env, GHORC_HOME: HOME.replace(/\//g, '\\') }, []), null);
  const owner = '\\\\.\\pipe\\ghorc-somebody';
  assert.match(refusal(s5Env({ GHORC_PIPE: owner }), []), /GHORC_PIPE is not/);
  assert.match(refusal(s5Env({ ghorc_home: 'C:/elsewhere' }), []), /GHORC_HOME is not/);
  assert.match(refusal({ ...env, Ghorc_Pipe: owner }, []), /GHORC_PIPE is not/);
  for (const args of [['drain', '--pipe', owner], ['drain', `--pipe=${owner}`], ['daemon', '--home', 'C:/x'], ['drain', '--pipe']]) {
    assert.match(refusal(env, args), /--(pipe|home) is not/, args.join(' '));
  }
});

test('wrapper CLI: a foreign variable ends with status 2 before any start', () => {
  const r = spawnSync(process.execPath, [WRAPPER, 'status'], { encoding: 'utf8', env: { ...process.env, GHORC_PIPE: 'other', GHORC_HOME: '' } });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /refused: GHORC_PIPE/);
});

test('pack: from scratch, the parts of the tree, the binary, the version only in the copy; a second run is the same', async () => {
  const out = path.join(tmp(), 'plugin');
  const bin = fakeBin();
  await pack({ out, bin, probe: noProbe });
  const first = hashes(out);
  for (const f of ['.claude-plugin/plugin.json', 'hooks/hooks.json', 'bin/ghorc.exe', 'scripts/ticket.cjs', 'scripts/check-config.cjs', 'skills/ticket/SKILL.md', 'agents/reviewer.md']) {
    assert.ok(first[f], f);
  }
  assert.ok(!Object.keys(first).some((f) => /^(tests|rust|xp|docs)\//.test(f) || f === '.claude-plugin/marketplace.json'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, '.claude-plugin', 'plugin.json'), 'utf8')).version, VERSION);
  assert.notEqual(JSON.parse(fs.readFileSync(path.join(REPO, '.claude-plugin', 'plugin.json'), 'utf8')).version, VERSION);
  fs.writeFileSync(path.join(out, 'stale.txt'), 'left over');
  await pack({ out, bin, probe: noProbe });
  assert.deepEqual(hashes(out), first);
});

test('pack: a foreign directory is not removed; a missing binary and a failed probe are errors', async () => {
  const foreign = tmp();
  fs.writeFileSync(path.join(foreign, 'keep.txt'), 'x');
  await assert.rejects(pack({ out: foreign, bin: fakeBin(), probe: noProbe }), /not removed/);
  assert.ok(fs.existsSync(path.join(foreign, 'keep.txt')));
  const out = path.join(tmp(), 'plugin');
  await assert.rejects(pack({ out, bin: path.join(foreign, 'none.exe'), probe: noProbe }), /no binary/);
  await assert.rejects(pack({ out, bin: fakeBin(), probe: async () => { throw new Error('probe'); } }), /probe/);
});

test('pack CLI with the release binary: the self-check passes twice with the same files', (t) => {
  if (process.platform !== 'win32' || !fs.existsSync(REAL)) return t.skip('no release ghorc.exe');
  const out = path.join(tmp(), 'plugin');
  const env = { ...process.env };
  delete env.GHORC_PIPE;
  delete env.GHORC_HOME;
  const run = () => spawnSync(process.execPath, [path.join(REPO, 'scripts', 'pack-plugin.cjs'), '--out', out], { encoding: 'utf8', env });
  const a = run();
  assert.equal(a.status, 0, a.stderr);
  const first = hashes(out);
  const b = run();
  assert.equal(b.status, 0, b.stderr);
  assert.deepEqual(hashes(out), first);
});
