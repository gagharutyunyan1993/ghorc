#!/usr/bin/env node
// The files of a built ghorc installer (NSIS): exactly ghorc.exe, ghorcd.exe, ghorc-app.exe and
// uninstall.exe; a stand binary (ghorc-mockd.exe, ghorc-stub.exe) or any other file fails. Needs 7-Zip.
// Usage: node scripts/check-installer.cjs <setup.exe>
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const WANT = ['ghorc-app.exe', 'ghorc.exe', 'ghorcd.exe', 'uninstall.exe'];

function fail(message) {
  console.error(`check-installer: ${message}`);
  process.exit(1);
}

const setup = process.argv[2];
if (!setup || !fs.existsSync(setup)) fail('usage: node scripts/check-installer.cjs <setup.exe>');
const installed = path.join(process.env.ProgramFiles || 'C:\\Program Files', '7-Zip', '7z.exe');
let listed;
try {
  const sevenZip = fs.existsSync(installed) ? installed : '7z';
  listed = execFileSync(sevenZip, ['l', '-slt', '-ba', setup], { encoding: 'utf8', windowsHide: true });
} catch (e) {
  fail(`7-Zip cannot list ${setup}: ${e.message}`);
}
// `$PLUGINSDIR` holds the NSIS plugins: unpacked to the temp directory, never installed.
const files = [...listed.matchAll(/^Path = (.*?)\r?$/gm)]
  .map((m) => m[1])
  .filter((f) => !f.startsWith('$PLUGINSDIR'))
  .sort();
const extra = files.filter((f) => !WANT.includes(f));
const missing = WANT.filter((f) => !files.includes(f));
if (extra.length || missing.length) {
  fail(`extra: ${extra.join(', ') || 'none'}; missing: ${missing.join(', ') || 'none'}`);
}
console.log(`check-installer: ok (${files.join(', ')})`);
