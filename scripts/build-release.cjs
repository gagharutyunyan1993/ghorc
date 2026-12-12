#!/usr/bin/env node
'use strict';
// Builds the files of a release into --out: the installer, ghorc.exe, pack/ (pack-plugin.cjs --release) and
// SHA256SUMS.txt (without pack/plugin, which the zip and tree-a repeat). The build remaps the directories of this machine out of the panic locations of the binaries, and
// check-binary-paths.cjs fails the run if any exe still carries one. Needs tauri-cli and 7-Zip.
// Usage: node scripts/build-release.cjs <version> --out <directory>
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { check, machinePaths } = require('./check-binary-paths.cjs');
const { release } = require('./pack-plugin.cjs');

const REPO = path.join(__dirname, '..');
const TARGET = path.join(REPO, 'rust', 'target', 'release');
const SEPARATOR = '\x1f';

/**
 * The environment of the release build. CARGO_ENCODED_RUSTFLAGS is the form of RUSTFLAGS whose flags may hold spaces,
 * as a user directory may; cargo takes it before RUSTFLAGS and the config files, so the flags of those are kept in it.
 * rustc uses the last `--remap-path-prefix` that matches: the longer (inner) directory goes last.
 */
function releaseEnv(env = process.env) {
  const own = env.CARGO_ENCODED_RUSTFLAGS
    ? env.CARGO_ENCODED_RUSTFLAGS.split(SEPARATOR)
    : (env.RUSTFLAGS || '').split(/\s+/);
  const dirs = machinePaths(env);
  const remaps = [[dirs.repository, '/ghorc'], [dirs.CARGO_HOME, '/cargo'], [dirs.RUSTUP_HOME, '/rustup']]
    .sort(([a], [b]) => a.length - b.length)
    .map(([from, to]) => `--remap-path-prefix=${from}=${to}`);
  const out = { ...env, CARGO_ENCODED_RUSTFLAGS: [...own.filter(Boolean), ...remaps].join(SEPARATOR) };
  delete out.RUSTFLAGS;
  delete out.CARGO_TARGET_DIR; // the installer takes the binaries from rust/target/release
  return out;
}

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

async function build({ version, out }) {
  out = path.resolve(out);
  const setupName = `ghorc_${version}_x64-setup.exe`;
  const setup = path.join(TARGET, 'bundle', 'nsis', setupName);
  fs.rmSync(setup, { force: true }); // never ship an installer of an earlier build
  execFileSync('npm run installer', { cwd: REPO, env: releaseEnv(), stdio: 'inherit', shell: true });
  execFileSync(process.execPath, [path.join(__dirname, 'check-installer.cjs'), setup], { stdio: 'inherit' });

  fs.mkdirSync(out, { recursive: true });
  const ghorc = path.join(out, 'ghorc.exe');
  fs.copyFileSync(path.join(TARGET, 'ghorc.exe'), ghorc);
  fs.copyFileSync(setup, path.join(out, setupName));
  const packed = await release({ version, out: path.join(out, 'pack'), bin: ghorc, setup: path.join(out, setupName) });

  const unpacked = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-build-'));
  try {
    const installed = path.join(process.env.ProgramFiles || 'C:\\Program Files', '7-Zip', '7z.exe');
    execFileSync(fs.existsSync(installed) ? installed : '7z', ['x', `-o${unpacked}`, '-y', setup], { stdio: 'ignore' });
    if (sha256(path.join(unpacked, 'ghorc.exe')) !== sha256(ghorc)) throw new Error('ghorc.exe of the installer differs');
    check([out, unpacked]);
  } finally {
    fs.rmSync(unpacked, { recursive: true, force: true });
  }

  const listed = [setupName, 'ghorc.exe'];
  for (const f of fs.readdirSync(path.join(out, 'pack'), { recursive: true })) {
    const name = `pack/${String(f).replace(/\\/g, '/')}`;
    if (name !== 'pack/.ghorc-release' && !name.startsWith('pack/plugin/') && fs.statSync(path.join(out, name)).isFile()) listed.push(name);
  }
  listed.sort((a, b) => (a < b ? -1 : 1));
  fs.writeFileSync(path.join(out, 'SHA256SUMS.txt'), listed.map((f) => `${sha256(path.join(out, f))}  ${f}\n`).join(''));
  return { out, setup: path.join(out, setupName), zip: packed.zip, files: listed.length };
}

module.exports = { releaseEnv };

if (require.main === module) {
  const [version, flag, out] = process.argv.slice(2);
  if (!version || version.startsWith('-') || flag !== '--out' || !out || process.argv.length !== 5) {
    console.error('usage: node scripts/build-release.cjs <version> --out <directory>');
    process.exit(2);
  }
  build({ version, out }).then(
    (r) => console.log(`build-release: ${version} in ${r.out}, ${r.files} files in SHA256SUMS.txt`),
    (e) => {
      console.error(`build-release: ${e.message}`);
      process.exitCode = 1;
    },
  );
}
