'use strict';
// ghorc 2, stage 6: a release binary carries no paths of the build machine (scripts/check-binary-paths.cjs).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findPaths, check } = require('../scripts/check-binary-paths.cjs');
const { releaseEnv } = require('../scripts/build-release.cjs');

// Made-up machine paths, put together here so that this file holds no user path itself.
const profile = ['E:', 'Users', 'someone', '.cargo'].join('\\');
const machine = { CARGO_HOME: 'F:\\tools\\cargo home', RUSTUP_HOME: 'F:\\tools\\rustup', repository: 'G:\\src\\ghorc' };
const binary = (text, encoding = 'latin1') => Buffer.concat([Buffer.from([0x4d, 0x5a, 0, 0xff]), Buffer.from(text, encoding), Buffer.alloc(4)]);

test('paths: a user profile is found in ASCII and in UTF-16LE at any offset', () => {
  assert.match(findPaths(binary(`${profile}\\registry\\src\\x.rs`), machine).join(), /ASCII: user profile E:\\Users\\someone/);
  const wide = binary(`${profile}\\x`, 'utf16le');
  assert.match(findPaths(wide, machine).join(), /UTF-16LE: user profile/);
  assert.match(findPaths(Buffer.concat([Buffer.alloc(1), wide]), machine).join(), /UTF-16LE: user profile/);
});

test('paths: CARGO_HOME, RUSTUP_HOME and the repository are found with either separator and any case', () => {
  for (const [name, dir] of Object.entries(machine)) {
    for (const encoding of ['latin1', 'utf16le']) {
      const found = findPaths(binary(`${dir.toUpperCase().replace(/\\/g, '/')}/a.rs`, encoding), machine);
      assert.equal(found.length, 1, `${name} ${encoding}`);
      assert.ok(found[0].includes(name), found[0]);
    }
  }
});

test('paths: a clean file passes; a directory check names the dirty exe', () => {
  const clean = binary('/cargo/registry/src/x.rs /rustc/abc/library https://api.example.invalid/users/name \\Users\\');
  assert.deepEqual(findPaths(clean, machine), []);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-paths-'));
  try {
    assert.throws(() => check([dir], () => {}), /no exe/);
    fs.writeFileSync(path.join(dir, 'clean.exe'), clean);
    assert.equal(check([dir], () => {}).length, 1);
    fs.writeFileSync(path.join(dir, 'dirty.exe'), binary(profile));
    assert.throws(() => check([dir], () => {}), /in dirty\.exe$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('build: the remaps are added to the flags of the caller, the inner directory last, spaces kept', () => {
  const env = releaseEnv({ RUSTFLAGS: '-C target-feature=+crt-static', CARGO_HOME: machine.CARGO_HOME, RUSTUP_HOME: machine.RUSTUP_HOME });
  const flags = env.CARGO_ENCODED_RUSTFLAGS.split('\x1f');
  assert.deepEqual(flags.slice(0, 2), ['-C', 'target-feature=+crt-static']);
  assert.ok(flags.includes(`--remap-path-prefix=${path.resolve(machine.CARGO_HOME)}=/cargo`));
  const remaps = flags.slice(2).map((f) => f.split('=')[1].length);
  assert.deepEqual(remaps, [...remaps].sort((a, b) => a - b));
  assert.equal(remaps.length, 3);
  assert.equal(env.RUSTFLAGS, undefined);
});
