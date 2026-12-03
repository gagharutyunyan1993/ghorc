'use strict';
// A fake `herdr` for the host adapter tests (contract.FAKE). Run through GHORC_HERDR_BIN = JSON.stringify([process.execPath, <this file>]).
// GHORC_FAKE_SCENARIO: a JSON file { rules: [ { match: [words], stdout, stderr, status, delayMs } ], default }. The first rule whose
// match words equal the first words of argv answers; else default (default default: status 0, no output). stdout may be a string or
// any JSON value (printed as JSON). delayMs sleeps first. GHORC_FAKE_LOG: a JSONL file, one { bin, argv, stdin, cwd } line per call.
const fs = require('node:fs');

const argv = process.argv.slice(2);
let stdin = '';
if (!process.stdin.isTTY) {
  try {
    stdin = fs.readFileSync(0, 'utf8');
  } catch {
    stdin = '';
  }
}
if (process.env.GHORC_FAKE_LOG) {
  fs.appendFileSync(process.env.GHORC_FAKE_LOG, `${JSON.stringify({ bin: 'herdr', argv, stdin, cwd: process.cwd() })}\n`);
}
let scenario = {};
try {
  if (process.env.GHORC_FAKE_SCENARIO) scenario = JSON.parse(fs.readFileSync(process.env.GHORC_FAKE_SCENARIO, 'utf8'));
} catch {
  scenario = {};
}
const rule = (scenario.rules || []).find((r) => Array.isArray(r.match) && r.match.every((w, i) => argv[i] === w)) || scenario.default || {};
if (rule.delayMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, rule.delayMs);
const out = rule.stdout === undefined ? '' : typeof rule.stdout === 'string' ? rule.stdout : JSON.stringify(rule.stdout);
if (out) process.stdout.write(out);
if (rule.stderr) process.stderr.write(String(rule.stderr));
process.exitCode = Number.isInteger(rule.status) ? rule.status : 0;
