'use strict';
// Preload (node -r) for tests/hook-spawns.test.cjs: every child_process launch is recorded to GHORC_SPAWN_LOG and answered
// with a canned reply, so nothing is started.
const cp = require('node:child_process');
const fs = require('node:fs');
const { EventEmitter } = require('node:events');

function reply(file, args) {
  const all = [file, ...args].join(' ');
  if (/powershell/i.test(file)) return /ParentProcessId/.test(all) ? '1|claude.exe|claude' : '1|C:\\claude.exe|claude.exe';
  if (/\bagent list\b/.test(all)) return '{"result":{"agents":[]}}';
  if (/\bls\b/.test(all)) return '{"terminals":[]}';
  if (/\bget\b/.test(all)) return JSON.stringify({ address: process.env.HC_TERMINAL_ID, parent: 'p' });
  return '';
}

function record(file, args) {
  const a = Array.isArray(args) ? args.map(String) : [];
  const name = String(file).split(/[\\/]/).pop().replace(/\.exe$/i, '');
  // the program and its first two arguments are enough to tell the launches apart (a script body is not kept)
  fs.appendFileSync(process.env.GHORC_SPAWN_LOG, `${[name, ...a.slice(0, 2)].join(' ')}\n`);
  return reply(String(file), a);
}

const child = () => Object.assign(new EventEmitter(), { pid: 0, unref() {}, kill() {}, stdout: null, stderr: null });

cp.execFileSync = (file, args) => record(file, args);
cp.execSync = (command) => record(command, []);
cp.spawnSync = (file, args) => ({ status: 1, stdout: record(file, args), stderr: '', pid: 0, signal: null });
cp.spawn = (file, args) => (record(file, args), child());
cp.exec = (command) => (record(command, []), child());
cp.execFile = (file, args) => (record(file, args), child());
