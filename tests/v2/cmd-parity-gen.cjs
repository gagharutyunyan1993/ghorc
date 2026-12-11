'use strict';
// Writes rust/ghorc/src/hook/testdata/cmd-parity.json: segments() and variants() of lib/cmd.cjs (1.1.x) for every string
// literal of the H2 test files plus odd and long inputs. cmd_tests.rs checks the Rust port against it (plan, section 6: U).
// Left out: quoted worker.cjs paths (O13) and `ghorc run` (the v2 slot wrapper), where the port differs on purpose.
// Each case also carries the 1.1.x answers of P3 and of the built-in heavy list: p3 is the built-in subagent deny or a
// `hc send` (O5: always denied now); null for the <tmp>/workers/ forms (O13). dh is matches(DEFAULT_HEAVY), git the rule of git-guard decide() with main and master protected.
// Run: node tests/v2/cmd-parity-gen.cjs
const fs = require('node:fs');
const path = require('node:path');
const cmd = require('../../scripts/lib/cmd.cjs');
const { decide } = require('../../scripts/git-guard.cjs');

const FILES = ['heavy-forms', 'review040', 'v051', 'wrappers', 'wrappers-fix1', 'env-wrapper-start', 'backend', 'tabs-guard', 'heavy-guard', 'v040', 'heavy-slots-fix1', 'git-guard', 'herdr-fixes'];
const LIT = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|String\.raw`[^`$]*`|`[^`$\\]*`/g;
const corpus = new Set();
for (const f of FILES) {
  const text = fs.readFileSync(path.join(__dirname, '..', `${f}.test.cjs`), 'utf8');
  for (const m of text.match(LIT) || []) {
    let v;
    try {
      // eval of a string literal of our own test files (no template substitutions): the literal's value
      v = m.startsWith('String.raw') ? m.slice(11, -1) : eval(m);
    } catch {
      continue;
    }
    if (typeof v === 'string' && v.length >= 2 && v.length <= 400 && /[\s"'|&;<>$`(){}\\]/.test(v)) corpus.add(v);
  }
}
const ODD = [
  '', ' ', '"', "'", '`', '$(', '<<', 'cat <<', 'bash <<EOF', 'bash <<EOF\nnpm test', '<<<<<<<<', '\\', '\\\n', '`\n',
  'powershell -ec', 'powershell -ec !!!!!!!!!!!!', 'powershell -ec AAAA AAAA', 'echo | xargs', '| | |', '& & &', '(((((((((((', '{{{{{{{{',
  '$x =', 'saps', 'Start-Process', 'Start-Process -FilePath', '"unterminated npm test', "'unterminated npm test", 'wsl', 'eval', 'env -S',
  'npx -c', '\u0000\u0001', 'npm test'.repeat(50), 'echo "x"; '.repeat(40), 'a #x <<EOF\nb\nEOF', 'echo "é" && npm test',
  'cmd /c start "t" hc run claude', 'cmd /c START "t" npm test', 'cmd /c startx "npm test"', 'env -s x npm test', 'env -isx npm test',
  'env -S npm test', 'env -0v npm test', 'node node_modules/@playwright/test/cli.js test', 'npm --silent', 'npm -C app',
  'cat <<EOF\n$(npm test)\nEOF', 'cat <<EOF\n`npm test`\nEOF', 'cat <<EOF\n$("npm test")\nEOF', 'x $(cat <<EOF\nnpm test\nEOF\n)',
  'script -qc "npm test" /dev/null', 'flock -w 5 /l -c "npm test"', "flock /l -c 'npm test'", 'timeout -s TERM 5 npm test',
  'timeout --signal=TERM 5s npm test', 'chroot --userspec=u /r npm test', '@@@npm test', '@@@', 'npm.cmd.exe test', '.cmd test',
  'powershell -ec bgBwAG0AIAB0AGUAcwB0AA== ; pwsh -enc AAAA=AAAAAAAA', 'echo "a $(npm test) b `npm run x`"',
];
for (const c of ODD) corpus.add(c);
const cases = [];
for (const c of corpus) {
  if (/worker\.cjs/i.test(c) || /ghorc(?:\.exe)?\s+run\b/i.test(c)) continue;
  for (const ps of [false, true]) {
    const segs = cmd.segments(c, { powershell: ps });
    const o = { powershell: ps };
    const p3 = /workers/i.test(c) ? null : cmd.matches(c, cmd.BUILTIN_SUBAGENT_DENY, o) || cmd.hcSendTargets(c, o).length > 0;
    cases.push({ c, ps, segs, vars: segs.map((s) => cmd.variants(s)), p3, dh: cmd.matches(c, cmd.DEFAULT_HEAVY, o), git: (decide(c, o) || {}).rule || null });
  }
}
const out = path.join(__dirname, '..', '..', 'rust', 'ghorc', 'src', 'hook', 'testdata', 'cmd-parity.json');
fs.mkdirSync(path.dirname(out), { recursive: true });
// the form families of heavy-forms.test.cjs as written there: [deny forms, allow forms], a form a string or { ps }
const hf = fs.readFileSync(path.join(__dirname, '..', 'heavy-forms.test.cjs'), 'utf8');
const src = hf.slice(hf.indexOf('const FAMILIES = {') + 'const FAMILIES = '.length, hf.indexOf('\n};\n', hf.indexOf('const FAMILIES')) + 2);
const families = eval(`(${src})`); // our own test file's object literal
const heavy = eval(/const HEAVY = (\[.*\]);/.exec(hf)[1]);
// non-ASCII as \u escapes: no Cyrillic in tracked files (CI)
fs.writeFileSync(out, JSON.stringify({ cases, families, heavy }).replace(/[\u0080-\uffff]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`));
console.log(`${cases.length} cases, ${fs.statSync(out).size} bytes`);
