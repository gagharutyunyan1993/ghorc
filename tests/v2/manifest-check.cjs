#!/usr/bin/env node
'use strict';
// Re-runs the selection of docs/v2/hooks-cases.md over tests/*.test.cjs at a git ref and compares it with the manifest.
//   node tests/v2/manifest-check.cjs [--ref <rev>]   (default: the merge base with v2-rust, else HEAD)
// Selection (the manifest's own words): every test( whose body holds the name of a guard script, the name of a top-level
// declaration that (through a chain of top-level declarations) holds one, or a name bound by require of lib/cmd.cjs or
// lib/confine.cjs. The ref is read with git show, so the line numbers are those of the ref, not of the working tree.
// Exit 0 when the total, every file count and every listed line agree.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const GUARDS = ['agent-guard', 'context-guard', 'git-guard', 'heavy-check-guard', 'read-guard'];
// names are matched in code only: string literals are blanked first ("cmd /c" in a string is not the cmd module)
const code = (t) => t.replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g, (m) => (LIBS.test(m) ? m : "''"));
const LIBS = /require\(['"][^'"]*lib\/(?:cmd|confine)\.cjs['"]\)/;

const git = (...a) => spawnSync('git', a, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20 });
const refArg = process.argv.indexOf('--ref');
let ref = refArg > 0 ? process.argv[refArg + 1] : '';
if (!ref) {
  const mb = git('merge-base', 'HEAD', 'v2-rust');
  ref = mb.status === 0 ? mb.stdout.trim() : 'HEAD';
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const word = (n) => new RegExp(`(?<![\\w$])${esc(n)}(?![\\w$])`);

function select(text) {
  const lines = text.split(/\r?\n/);
  // top-level declarations: from a column-0 keyword line to the next column-0 identifier line
  const decls = [];
  let cur = null;
  lines.forEach((l, i) => {
    if (/^[A-Za-z_$]/.test(l)) {
      cur = null;
      const m = /^(?:const|let|var|(?:async\s+)?function\*?)\s+(?:\{([^}]*)\}|\[([^\]]*)\]|([\w$]+))/.exec(l);
      if (m) {
        const names = (m[1] || m[2] || m[3]).split(',').map((s) => s.split(':').pop().split('=')[0].trim()).filter((s) => /^[\w$]+$/.test(s));
        cur = { names, text: '', start: i };
        decls.push(cur);
      }
    }
    if (cur) cur.text += l + '\n';
  });
  const tainted = new Set();
  for (const d of decls) if (LIBS.test(d.text)) d.names.forEach((n) => tainted.add(n));
  let grew = true;
  while (grew) {
    grew = false;
    for (const d of decls) {
      if (d.names.every((n) => tainted.has(n))) continue;
      const hit = GUARDS.some((g) => d.text.includes(g)) || [...tainted].some((n) => !d.names.includes(n) && word(n).test(code(d.text)));
      if (hit) {
        d.names.forEach((n) => tainted.add(n));
        grew = true;
      }
    }
  }
  // test( blocks: to the next test( at the same or a smaller indent, or the next column-0 identifier line
  const tests = [];
  lines.forEach((l, i) => {
    const m = /^(\s*)test\(/.exec(l);
    if (!m) return;
    let body = '';
    for (let j = i; j < lines.length; j++) {
      const n = /^(\s*)test\(/.exec(lines[j]);
      if (j > i && ((n && n[1].length <= m[1].length) || /^[A-Za-z_$]/.test(lines[j]))) break;
      body += lines[j] + '\n';
    }
    const why = GUARDS.find((g) => body.includes(g)) || (LIBS.test(body) && 'lib') || [...tainted].find((n) => word(n).test(code(body)));
    tests.push({ line: i + 1, hit: !!why, why });
  });
  return tests;
}

// manifest: per file the count and the explicitly listed lines
function manifest() {
  const text = fs.readFileSync(path.join(ROOT, 'docs', 'v2', 'hooks-cases.md'), 'utf8');
  const out = {};
  let file = null;
  for (const l of text.split(/\r?\n/)) {
    const cells = l.split('|').map((c) => c.trim());
    if (cells.length < 6 || !/^\d|^\u0432\u0441\u0435|^\d+ \u0441\u043b\u0443\u0447\u0430\u0435\u0432/.test(cells[2] || '')) continue;
    const head = /^([\w.-]+) \((\d+)\)$/.exec(cells[1]);
    if (head) file = out[head[1]] = { n: Number(head[2]), lines: new Set() };
    if (!file) continue;
    if (/^\d/.test(cells[2]) && !/\u0441\u043b\u0443\u0447\u0430\u0435\u0432/.test(cells[2])) for (const x of cells[2].split(/,\s*/)) file.lines.add(Number(x));
  }
  return out;
}

const BY_HAND = { 'backend.test.cjs': [185, 194, 204, 252] };
const files = git('ls-tree', '--name-only', `${ref}:tests`).stdout.split(/\r?\n/).filter((f) => f.endsWith('.test.cjs'));
const want = manifest();
let total = 0;
let all = 0;
let bad = 0;
for (const f of files) {
  const tests = select(git('show', `${ref}:tests/${f}`).stdout);
  all += tests.length;
  // taken by hand in the manifest: they call lib/backend, the rule cannot see a guard in them
  for (const t of tests) if ((BY_HAND[f] || []).includes(t.line) && !t.hit) Object.assign(t, { hit: true, why: 'by hand' });
  const hits = tests.filter((t) => t.hit).map((t) => t.line);
  total += hits.length;
  const key = f.replace(/\.test\.cjs$/, '');
  const w = want[key];
  if (!hits.length && !w) continue;
  const problems = [];
  if (!w) problems.push('not in the manifest');
  else {
    if (w.n !== hits.length) problems.push(`count ${hits.length}, manifest ${w.n}`);
    const missing = [...w.lines].filter((x) => !hits.includes(x));
    if (missing.length) problems.push(`listed but not selected: ${missing.join(', ')}`);
  }
  if (problems.length) bad++;
  if (problems.length && process.argv.includes('--verbose')) console.log(tests.filter((t) => t.hit).map((t) => `${t.line}:${t.why}`).join(' '));
  console.log(`${problems.length ? 'DIFF' : 'ok  '} ${key} (${hits.length})${problems.length ? ': ' + problems.join('; ') : ''}`);
}
for (const k of Object.keys(want)) if (!files.includes(`${k}.test.cjs`)) (bad++, console.log(`DIFF ${k}: in the manifest, no such file`));
console.log(`ref ${ref}: ${total} cases in ${Object.keys(want).length} manifest files; ${all} test( in ${files.length} files; ${bad} files differ`);
process.exit(bad === 0 && total === 366 ? 0 : 1);
