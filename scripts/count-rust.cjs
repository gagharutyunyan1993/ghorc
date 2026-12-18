#!/usr/bin/env node
// Line count of v2 Rust code by the rule in docs/v2/scope.md: no blank lines, no comment lines,
// no `#[cfg(test)]` modules; tests/ dirs, *_tests.rs, tests.rs, mock, ghorc-stub and testdata are not counted.
// Usage: node scripts/count-rust.cjs [repo root]   (default: the current directory)
'use strict';
const fs = require('fs');
const path = require('path');

const root = process.argv[2] || process.cwd();

function stripTestModules(src) {
  const re = /#\[cfg\(test\)\]\s*(pub(?:\([^)]*\))?\s+)?mod\s+\w+\s*(\{|;)/g;
  let out = '';
  let from = 0;
  let m;
  while ((m = re.exec(src))) {
    out += src.slice(from, m.index);
    if (m[2] === ';') { from = re.lastIndex; continue; }
    let depth = 1;
    let j = re.lastIndex;
    while (j < src.length && depth) {
      if (src[j] === '{') depth++;
      else if (src[j] === '}') depth--;
      j++;
    }
    from = j;
    re.lastIndex = j;
  }
  return out + src.slice(from);
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'target' || e.name === 'node_modules') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (p.endsWith('.rs')) out.push(p);
  }
  return out;
}

function area(n) {
  if (n.includes('/ghorc-app/')) return 'window';
  if (n.includes('/src/hook/')) return 'hook';
  if (n.includes('/src/daemon/') || n.endsWith('/ghorcd.rs')) return 'daemon';
  if (n.includes('/src/run/')) return 'run';
  return 'proto+pipe+cli';
}

const counts = {};
for (const f of walk(path.join(root, 'rust'))) {
  const n = f.replace(/\\/g, '/');
  if (/\/tests\//.test(n) || /_tests?\.rs$|\/tests\.rs$|mock|ghorc-stub|testdata/.test(n)) continue;
  const lines = stripTestModules(fs.readFileSync(f, 'utf8'))
    .split('\n')
    .filter((l) => { const t = l.trim(); return t && !t.startsWith('//'); }).length;
  const k = area(n);
  counts[k] = (counts[k] || 0) + lines;
}
const total = Object.values(counts).reduce((a, b) => a + b, 0);
console.log(JSON.stringify(counts));
console.log(`total ${total}`);
