#!/usr/bin/env node
'use strict';
// A released binary must not carry paths of the machine that built it: a user profile under any drive (`\Users\<name>`),
// this machine's CARGO_HOME or RUSTUP_HOME, or the root of this repository. Both ASCII/UTF-8 and UTF-16LE are searched.
// Usage: node scripts/check-binary-paths.cjs <file|directory>...   (a directory: every *.exe under it)
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.join(__dirname, '..');
// A drive or a bare backslash, `Users`, then a name. A remapped or a URL-like `/users/` has no drive and does not count.
const PROFILE = /(?:[A-Za-z]:[\\/]|\\)Users[\\/][^\\/\0"'<>|:*?\r\n]{1,64}/gi;

/** The directories of this machine that must not appear in a binary. */
function machinePaths(env = process.env) {
  return {
    CARGO_HOME: path.resolve(env.CARGO_HOME || path.join(os.homedir(), '.cargo')),
    RUSTUP_HOME: path.resolve(env.RUSTUP_HOME || path.join(os.homedir(), '.rustup')),
    repository: path.resolve(REPO),
  };
}

/** What is wrong with the bytes: a list of `encoding: what` lines, empty for a clean file. */
function findPaths(data, forbidden = machinePaths()) {
  const found = new Set();
  // UTF-16 text may start at an even or an odd offset of the file.
  const views = [
    ['ASCII', data.toString('latin1')],
    ['UTF-16LE', data.toString('utf16le')],
    ['UTF-16LE', data.subarray(1).toString('utf16le')],
  ];
  // Paths may be written with either separator, and Windows ignores their case.
  const plain = (s) => s.replace(/\\/g, '/').toLowerCase();
  for (const [encoding, text] of views) {
    for (const [hit] of text.matchAll(PROFILE)) found.add(`${encoding}: user profile ${hit}`);
    const flat = plain(text);
    for (const [name, dir] of Object.entries(forbidden)) {
      // latin1 shows the UTF-8 bytes of a non-ASCII directory one by one.
      const needle = encoding === 'ASCII' ? Buffer.from(dir, 'utf8').toString('latin1') : dir;
      if (flat.includes(plain(needle))) found.add(`${encoding}: ${name} of this machine`);
    }
  }
  return [...found];
}

function exes(target) {
  if (!fs.statSync(target).isDirectory()) return [target];
  return fs.readdirSync(target, { recursive: true })
    .map((f) => path.join(target, String(f)))
    .filter((f) => /\.exe$/i.test(f) && fs.statSync(f).isFile())
    .sort();
}

/** Prints one line a file; throws when a file has a path or when there is nothing to check. */
function check(targets, log = console.log) {
  const files = targets.flatMap(exes);
  if (!files.length) throw new Error(`no exe to check in ${targets.join(', ')}`);
  const bad = [];
  for (const file of files) {
    const found = findPaths(fs.readFileSync(file));
    log(`check-binary-paths: ${found.length ? 'FOUND' : 'clean'} ${file}`);
    for (const line of found.slice(0, 10)) log(`  ${line}`);
    if (found.length) bad.push(path.basename(file));
  }
  if (bad.length) throw new Error(`paths of the build machine in ${bad.join(', ')}`);
  return files;
}

module.exports = { findPaths, machinePaths, check };

if (require.main === module) {
  const targets = process.argv.slice(2);
  if (!targets.length) {
    console.error('usage: node scripts/check-binary-paths.cjs <file|directory>...');
    process.exit(2);
  }
  try {
    check(targets);
  } catch (e) {
    console.error(`check-binary-paths: ${e.message}`);
    process.exit(1);
  }
}
