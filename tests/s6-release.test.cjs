'use strict';
// ghorc 2, stage 6, work S6-3 (docs/v2/stage6-plan.md, section 1): the release packer.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { release, readme, missingCommands } = require('../scripts/pack-plugin.cjs');

const VERSION = '2.0.0-rc.1';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-s6-test-'));
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');
const tree = (dir) => Object.fromEntries(
  fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath || e.path, e.name))
    .map((f) => [path.relative(dir, f).replace(/\\/g, '/'), sha(fs.readFileSync(f))])
    .sort(([a], [b]) => (a < b ? -1 : 1)),
);
function fakeBin() {
  const bin = path.join(tmp(), 'ghorc.exe');
  fs.writeFileSync(bin, 'not a real binary\n');
  return bin;
}
const reported = async () => VERSION;
function fakeSetup(name = `ghorc_${VERSION}_x64-setup.exe`) {
  const setup = path.join(tmp(), name);
  fs.writeFileSync(setup, 'not a real installer\n');
  return setup;
}
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/** The entries of a zip, read through its central directory. */
function unzip(buffer) {
  const end = buffer.length - 22;
  let at = buffer.readUInt32LE(end + 16);
  const entries = {};
  for (let i = 0; i < buffer.readUInt16LE(end + 10); i++) {
    const [method, crc, size, length] = [buffer.readUInt16LE(at + 10), buffer.readUInt32LE(at + 16), buffer.readUInt32LE(at + 20), buffer.readUInt16LE(at + 28)];
    const name = buffer.toString('utf8', at + 46, at + 46 + length);
    const local = buffer.readUInt32LE(at + 42);
    const data = buffer.subarray(local + 30 + length, local + 30 + length + size);
    const out = method === 8 ? zlib.inflateRawSync(data) : data;
    assert.equal(zlib.crc32(out), crc, name);
    entries[name] = sha(out);
    at += 46 + length;
  }
  return entries;
}

test('release: two runs with one binary give the same bytes; zip, digest and both trees agree', async () => {
  const bin = fakeBin();
  const [a, b] = [path.join(tmp(), 'r'), path.join(tmp(), 'r')];
  const first = await release({ version: VERSION, out: a, bin, setup: fakeSetup(), reported });
  await release({ version: VERSION, out: b, bin, setup: fakeSetup(), reported });
  assert.deepEqual(tree(a), tree(b));
  await release({ version: VERSION, out: a, bin, setup: fakeSetup(), reported }); // over its own output
  assert.deepEqual(tree(a), tree(b));

  const plugin = tree(first.plugin);
  const archive = fs.readFileSync(first.zip);
  assert.equal(first.sha256, sha(archive));
  assert.ok(fs.readFileSync(`${first.zip}.sha256`, 'utf8').startsWith(`${first.sha256} `));
  assert.deepEqual(unzip(archive), plugin);

  const treeA = tree(path.join(a, 'tree-a'));
  delete treeA['.claude-plugin/marketplace.json'];
  assert.deepEqual(treeA, plugin);
  const entry = (name) => readJson(path.join(a, name, '.claude-plugin', 'marketplace.json'));
  assert.equal(entry('tree-a').name, 'ghorc-v2');
  assert.equal(entry('tree-a').plugins[0].source, './');
  assert.equal(entry('tree-a').plugins[0].version, undefined);
  assert.deepEqual(entry('tree-g').plugins[0].source, { source: 'archive', url: first.url, sha256: first.sha256 });
  assert.equal(readJson(path.join(first.plugin, '.claude-plugin', 'plugin.json')).version, VERSION);
});

test('release: every hook command is a file of the directory; only what 2.0 needs; every require resolves', async () => {
  const { plugin } = await release({ version: VERSION, out: path.join(tmp(), 'r'), bin: fakeBin(), setup: fakeSetup(), reported });
  assert.deepEqual(missingCommands(plugin), []);
  const names = Object.keys(tree(plugin));
  for (const f of ['bin/ghorc.exe', 'bin/ghorc-setup.exe', 'hooks/hooks.json', 'skills/ticket/SKILL.md', 'agents/reviewer.md', 'templates/ghorc.json', 'scripts/setup.cjs']) {
    assert.ok(names.includes(f), f);
  }
  assert.ok(!names.some((f) => /^(tests|rust|xp|docs|clients)\//.test(f)));
  for (const f of ['scripts/context-guard.cjs', 'scripts/session-start.cjs', 'scripts/pack-plugin.cjs']) assert.ok(!names.includes(f), f);
  for (const f of names.filter((n) => n.endsWith('.cjs'))) {
    for (const [, target] of fs.readFileSync(path.join(plugin, f), 'utf8').matchAll(/require\(['"](\.[^'"]+)['"]\)/g)) {
      assert.ok(fs.existsSync(path.join(plugin, path.dirname(f), target)), `${f} requires ${target}`);
    }
  }
});

test('release: another binary version, a bad version, a plain http URL and a foreign directory are refused', async () => {
  const bin = fakeBin();
  const out = path.join(tmp(), 'r');
  await assert.rejects(release({ version: '2.0.0-rc.2', out, bin, setup: fakeSetup(), reported }), /is version 2\.0\.0-rc\.1, not 2\.0\.0-rc\.2/);
  assert.ok(!fs.existsSync(out));
  await assert.rejects(release({ version: '2.0', out, bin, setup: fakeSetup(), reported }), /not a release version/);
  // The installer of another build, or none, is not packed: `ghorc update` would run it.
  await assert.rejects(release({ version: VERSION, out, bin, setup: fakeSetup('ghorc_2.0.0_x64-setup.exe'), reported }), /the installer of 2\.0\.0-rc\.1 is/);
  await assert.rejects(release({ version: VERSION, out, bin, setup: path.join(tmp(), `ghorc_${VERSION}_x64-setup.exe`), reported }), /no installer/);
  await assert.rejects(release({ version: VERSION, out, bin, url: 'http://example.invalid/a.zip', setup: fakeSetup(), reported }), /must be https/);
  const foreign = tmp();
  fs.writeFileSync(path.join(foreign, 'keep.txt'), 'x');
  await assert.rejects(release({ version: VERSION, out: foreign, bin, setup: fakeSetup(), reported }), /not removed/);
  assert.ok(fs.existsSync(path.join(foreign, 'keep.txt')));
});

test('release: the README is the file of the repository, filled in, in both languages, in the plugin and tree-g', async () => {
  const out = path.join(tmp(), 'r');
  const { plugin } = await release({ version: VERSION, out, bin: fakeBin(), setup: fakeSetup(), reported });
  const source = fs.readFileSync(path.join(__dirname, '..', 'docs', 'release-2.0', 'README.md'), 'utf8');
  const expected = source.replace(/\r\n/g, '\n').replaceAll('{{version}}', VERSION)
    .replaceAll('{{marketplace}}', 'ghorc-v2').replaceAll('{{branch}}', 'release/2.0');
  const text = fs.readFileSync(path.join(plugin, 'README.md'), 'utf8');
  assert.equal(text, expected);
  assert.equal(fs.readFileSync(path.join(out, 'tree-g', 'README.md'), 'utf8'), text);
  assert.ok(!text.includes('{{'));
  assert.match(text, /^## \u0420\u0443\u0441\u0441\u043a\u0438\u0439$/m);
  assert.match(text, /^## English$/m);

  assert.throws(() => readme(VERSION, path.join(tmp(), 'none.md')), /no README of the release/);
  const bad = path.join(tmp(), 'README.md');
  fs.writeFileSync(bad, '{{version}} {{other}}\n');
  assert.throws(() => readme(VERSION, bad), /nothing fills: \{\{other\}\}/);
});
