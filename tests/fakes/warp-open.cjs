'use strict';
// Fake warp-open for the tests (contract FAKE): reads the scenario JSON named by GHORC_FAKE_SCENARIO, appends one JSON line
// { bin, argv, stdin, cwd } to GHORC_FAKE_LOG, and answers from the first rule whose `match` words equal the first words of
// argv ({ rules: [ { match, stdout, stderr, status, delayMs } ], default }). stdout may be a string or any JSON value.
// Self-contained on purpose: no helper shared with the other fakes.
const fs = require('node:fs');

const BIN = 'warp-open';
const argv = process.argv.slice(2);

let stdin = '';
try {
  if (!process.stdin.isTTY) stdin = fs.readFileSync(0, 'utf8');
} catch {
  stdin = '';
}

let scenario = {};
try {
  if (process.env.GHORC_FAKE_SCENARIO) scenario = JSON.parse(fs.readFileSync(process.env.GHORC_FAKE_SCENARIO, 'utf8'));
} catch {
  scenario = {};
}

if (process.env.GHORC_FAKE_LOG) {
  fs.appendFileSync(process.env.GHORC_FAKE_LOG, `${JSON.stringify({ bin: BIN, argv, stdin, cwd: process.cwd() })}\n`);
}

const rules = Array.isArray(scenario.rules) ? scenario.rules : [];
const hit = rules.find((r) => Array.isArray(r.match) && r.match.every((w, i) => argv[i] === w));
const answer = hit || scenario.default || {};

if (answer.delayMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(answer.delayMs));
const out = answer.stdout;
if (out !== undefined && out !== null) process.stdout.write(typeof out === 'string' ? out : JSON.stringify(out));
if (answer.stderr) process.stderr.write(String(answer.stderr));
process.exitCode = Number.isInteger(answer.status) ? answer.status : 0;
