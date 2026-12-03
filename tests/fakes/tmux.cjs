'use strict';
// A fake `tmux` for the adapter tests: GHORC_TMUX_BIN = JSON.stringify([process.execPath, <this file>]).
// Follows contract.FAKE: GHORC_FAKE_SCENARIO names a JSON { rules: [ { match: [words], stdout, stderr, status, delayMs, seq } ],
// default }; the first rule whose `match` words equal the first words of argv answers, `default` otherwise (default
// default: status 0, empty output). Before matching, tmux's global options (-u, -S <socket>, -L <name>) are skipped.
// `has` (an extension): argv elements that must also be present anywhere in argv (to tell two calls of one verb apart).
// `seq` (an extension): an array of answers used one per call of that rule, the last one repeating; the call counter lives
// in <scenario>.count.json. Every call appends { bin, argv, stdin, cwd } to GHORC_FAKE_LOG as one JSON line.
const fs = require('node:fs');

const argv = process.argv.slice(2);
let stdin = '';
try {
  if (!process.stdin.isTTY) stdin = fs.readFileSync(0, 'utf8');
} catch {
  stdin = '';
}
if (process.env.GHORC_FAKE_LOG) {
  fs.appendFileSync(process.env.GHORC_FAKE_LOG, `${JSON.stringify({ bin: 'tmux', argv, stdin, cwd: process.cwd() })}\n`);
}

function skipGlobals(a) {
  const w = [...a];
  while (w.length) {
    if (w[0] === '-u') w.shift();
    else if (w[0] === '-S' || w[0] === '-L') w.splice(0, 2);
    else break;
  }
  return w;
}

let answer = { status: 0, stdout: '', stderr: '' };
const file = process.env.GHORC_FAKE_SCENARIO;
if (file) {
  const sc = JSON.parse(fs.readFileSync(file, 'utf8'));
  const words = skipGlobals(argv);
  const idx = (sc.rules || []).findIndex((r) => (r.match || []).every((m, i) => words[i] === m) && (r.has || []).every((h) => argv.includes(h)));
  if (idx >= 0) {
    const rule = sc.rules[idx];
    answer = rule;
    if (Array.isArray(rule.seq) && rule.seq.length) {
      const cf = `${file}.count.json`;
      let counts = {};
      try {
        counts = JSON.parse(fs.readFileSync(cf, 'utf8'));
      } catch {
        counts = {};
      }
      const n = counts[idx] || 0;
      counts[idx] = n + 1;
      fs.writeFileSync(cf, JSON.stringify(counts));
      answer = rule.seq[Math.min(n, rule.seq.length - 1)];
    }
  } else if (sc.default) {
    answer = sc.default;
  }
}
if (answer.delayMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, answer.delayMs);
const out = answer.stdout === undefined ? '' : typeof answer.stdout === 'string' ? answer.stdout : JSON.stringify(answer.stdout);
if (out) fs.writeSync(1, out);
if (answer.stderr) fs.writeSync(2, String(answer.stderr));
process.exit(Number.isInteger(answer.status) ? answer.status : 0);
