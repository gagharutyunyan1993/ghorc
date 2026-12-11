#!/usr/bin/env node
'use strict';
// JS parity of the heavyCommands matching (docs/v2/hooks-plan.md, section 3): every pattern of the vids config and of the heavy
// tests (heavyCommands arrays and /…/i literals of tests/heavy-*.test.cjs) against every string literal of those tests, with
// new RegExp(p, 'i') as the truth (test, and exec at index 0 as P4 uses it). Writes the table for the Rust example heavy_parity:
//   node tests/v2/heavy-parity.cjs <vids ghorc.json> <out.json>
//   cargo run --release --example heavy_parity -- <out.json>
const fs = require('node:fs');
const path = require('node:path');

const dir = path.join(__dirname, '..');
const files = fs.readdirSync(dir).filter((f) => /^heavy-.*\.test\.cjs$/.test(f));
const pats = new Set(JSON.parse(fs.readFileSync(process.argv[2], 'utf8')).heavyCommands);
const texts = new Set();
const lit = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\$]|\\.)*`/g;
const value = (l) => Function(`"use strict"; return (${l});`)(); // a matched literal token only
for (const f of files) {
  const src = fs.readFileSync(path.join(dir, f), 'utf8');
  for (const m of src.matchAll(/heavyCommands\s*:\s*\[([^\]]*)\]/g)) for (const l of m[1].match(lit) || []) pats.add(value(l));
  for (const m of src.matchAll(/(?<![\w)\]])\/((?:[^/\\\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+)\/i\b/g)) pats.add(m[1]);
  for (const l of src.match(lit) || []) {
    const v = value(l);
    if (typeof v === 'string' && v.length > 0 && v.length <= 400 && v.isWellFormed()) texts.add(v); // a lone surrogate has no Rust &str
  }
}
const P = [...pats].filter((p) => {
  try {
    new RegExp(p, 'i');
    return p !== '';
  } catch {
    return false;
  }
});
const T = [...texts];
const expect = P.map((p) => {
  const re = new RegExp(p, 'i');
  return T.map((t) => (re.test(t) ? 1 : 0)).join('');
});
// P4 asks whether the first match starts at 0 (cmd.cjs:1021-1022)
const at0 = P.map((p) => {
  const re = new RegExp(p, 'i');
  return T.map((t) => {
    const m = re.exec(t);
    return m && m.index === 0 ? 1 : 0;
  }).join('');
});
fs.writeFileSync(process.argv[3], JSON.stringify({ patterns: P, texts: T, expect, at0 }));
console.log(`${P.length} patterns x ${T.length} texts from ${files.length} files`);
