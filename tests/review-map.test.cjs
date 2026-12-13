'use strict';
// scripts/review-map.cjs: the verdict table of contract C-3 and the strict report grammar (C1-C7). Synthetic reports only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runScript } = require('./helpers.cjs');
const { mapReview, render } = require('../scripts/review-map.cjs');

const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-rmap-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
let n = 0;
const file = (text) => {
  const f = path.join(dir, `r${n++}.txt`);
  fs.writeFileSync(f, text);
  return f;
};
const H = `HEAD ${HEAD}`;
const count = (lines, re) => lines.filter((l) => re.test(l)).length;
// grammar-clean reports; the DONE line states the count of the lines it counts
const finder = (...lines) => file(`${H}\n${lines.join('\n')}\nDONE ${count(lines, /^FINDING /)}\n`);
const critic = (word, ...lines) => file(`${H}\n${lines.join('\n')}\nVERDICT ${word}\nDONE ${count(lines, /^FINDING /)}\n`);
// every VERIFY line gets its EVIDENCE line (D6) unless the next given line already is one
const withEvidence = (lines) => lines.flatMap((l, i) => (/^VERIFY /.test(l) && !/^EVIDENCE /.test(lines[i + 1] || '') ? [l, 'EVIDENCE none - checked'] : [l]));
const verifier = (...lines) => file(`${H}\n${withEvidence(lines).join('\n')}\nDONE ${count(lines, /^(VERIFY|MISSED) /)}\n`);
// a report written exactly as given after the HEAD line (the author wrote DONE itself)
const rep = (...lines) => file(`${H}\n${lines.join('\n')}\n`);
// the lead's two expected counts (D2) default to the number of files given; a critical-only call gets one clean finder file
const map = (o) => {
  const x = { head: HEAD, now: HEAD, ...o };
  if (!('finders' in o)) x.finders = [finder()];
  if (x.expectFinders === undefined) x.expectFinders = x.finders.length + (x.simplify || []).length;
  if (x.expectCritical === undefined) x.expectCritical = (x.critical || []).length;
  return mapReview(x);
};
const EXP = ['--expect-finders', '1', '--expect-critical', '0'];
const F = (id, sev, extra = '') => `FINDING ${id} ${sev} src/a.js:${10 + id.length} ${extra}title of ${id}`;
const reasons = (r) => r.reasons.join('\n');

test('row 5: nothing confirmed is ACCEPT (no findings, and only refuted findings)', () => {
  assert.equal(map({ finders: [finder()] }).verdict, 'ACCEPT');
  const r = map({ finders: [finder(F('a1', 'P1'))], verifier: verifier('VERIFY a1 REFUTED src/b.js:7') });
  assert.equal(r.verdict, 'ACCEPT');
  assert.equal(r.counts.refuted, 1);
});

test('row 4: only P2 and P3 confirmed is ACCEPT_WITH_NOTES', () => {
  const r = map({ finders: [finder(F('a1', 'P2'), F('a2', 'P3'))], verifier: verifier('VERIFY a1 CONFIRMED', 'VERIFY a2 CONFIRMED') });
  assert.equal(r.verdict, 'ACCEPT_WITH_NOTES');
});

test('row 3: a confirmed P0 or P1 is CHANGES_REQUIRED, also when other findings are only notes', () => {
  for (const sev of ['P0', 'P1']) {
    const r = map({ finders: [finder(F('a1', sev), F('a2', 'P3'))], verifier: verifier('VERIFY a1 CONFIRMED', 'VERIFY a2 CONFIRMED') });
    assert.equal(r.verdict, 'CHANGES_REQUIRED', sev);
  }
});

test('row 3: a critical reviewer finding counts as confirmed without a verifier', () => {
  assert.equal(map({ critical: [critic('CHANGES_REQUIRED', F('c1', 'P1'))] }).verdict, 'CHANGES_REQUIRED');
  assert.equal(map({ critical: [critic('ACCEPT_WITH_NOTES', F('c1', 'P3'))] }).verdict, 'ACCEPT_WITH_NOTES');
  assert.equal(map({ critical: [critic('ACCEPT')] }).verdict, 'ACCEPT');
});

test('severity change: counts at the new severity, both ways; a wrong starting severity is unverified', () => {
  const down = map({ finders: [finder(F('a1', 'P1'))], verifier: verifier('VERIFY a1 SEVERITY P1->P2') });
  assert.equal(down.verdict, 'ACCEPT_WITH_NOTES');
  assert.equal(down.rows[0].final, 'P2');
  assert.equal(map({ finders: [finder(F('a1', 'P2'))], verifier: verifier('VERIFY a1 SEVERITY P2->P0') }).verdict, 'CHANGES_REQUIRED');
  assert.equal(map({ finders: [finder(F('a1', 'P1'))], verifier: verifier('VERIFY a1 SEVERITY P2->P3') }).verdict, 'BLOCKED');
  // c25: a P0 taken down to P3 counts as a note; c38: the same severity both sides counts as confirmed
  assert.equal(map({ finders: [finder(F('a1', 'P0'))], verifier: verifier('VERIFY a1 SEVERITY P0->P3') }).verdict, 'ACCEPT_WITH_NOTES');
  assert.equal(map({ finders: [finder(F('a1', 'P1'))], verifier: verifier('VERIFY a1 SEVERITY P1->P1') }).verdict, 'CHANGES_REQUIRED');
});

test('row 2: an UNVERIFIED P0/P1 is BLOCKED; P2/P3 unverified are listed, never a plain ACCEPT', () => {
  assert.equal(map({ finders: [finder(F('a1', 'P1'))], verifier: verifier('VERIFY a1 UNVERIFIED') }).verdict, 'BLOCKED');
  const confirmedToo = map({ finders: [finder(F('a1', 'P1'), F('a2', 'P0'))], verifier: verifier('VERIFY a1 CONFIRMED', 'VERIFY a2 UNVERIFIED') });
  assert.equal(confirmedToo.verdict, 'BLOCKED', 'row 2 comes before row 3');
  const small = map({ finders: [finder(F('a1', 'P2'))], verifier: verifier('VERIFY a1 UNVERIFIED') });
  assert.equal(small.verdict, 'ACCEPT_WITH_NOTES');
  assert.equal(small.counts.unverified, 1);
  assert.match(reasons(small), /^1 P2\/P3 finding\(s\) left unverified$/m);
});

test('C7: a finder report with findings needs one usable verifier file with a row for every finding', () => {
  const f = finder(F('a1', 'P3'), F('a2', 'P3'));
  for (const v of [undefined, [], verifier('VERIFY a1 CONFIRMED'), verifier('VERIFY zz CONFIRMED')]) {
    assert.equal(map({ finders: [f], verifier: v }).verdict, 'BLOCKED', JSON.stringify(v));
  }
  assert.match(reasons(map({ finders: [f], verifier: verifier('VERIFY a1 CONFIRMED') })), /no VERIFY row for a2/);
  // two files for one finder report: not exactly one
  assert.equal(map({ finders: [f], verifier: [verifier('VERIFY a1 CONFIRMED'), verifier('VERIFY a2 CONFIRMED')] }).verdict, 'BLOCKED');
  // a finder report without findings needs no verifier file; a critical finding needs none
  assert.equal(map({ finders: [finder()] }).verdict, 'ACCEPT');
  assert.equal(map({ critical: [critic('CHANGES_REQUIRED', F('c1', 'P1'))], verifier: path.join(dir, 'none.txt') }).verdict, 'BLOCKED', 'a missing file is a report');
});

test('row 1: a finder that failed, a missing file or a moved head is BLOCKED', () => {
  const ok = finder(F('a1', 'P3'));
  const v = verifier('VERIFY a1 CONFIRMED');
  assert.equal(map({ finders: [ok, file(`${H}\nFINDING a9 P2 src/x.js:1 t\nBLOCKED 1\n`)], verifier: v }).verdict, 'BLOCKED');
  assert.equal(map({ finders: [ok, path.join(dir, 'missing.txt')], verifier: v }).verdict, 'BLOCKED');
  assert.equal(map({ finders: [ok, file(`${H}\n${F('a9', 'P1')}\nno last line`)], verifier: v }).verdict, 'BLOCKED', 'unfinished report');
  const moved = map({ now: 'f'.repeat(40), finders: [finder()] });
  assert.equal(moved.verdict, 'BLOCKED');
  assert.match(reasons(moved), /head moved/);
  assert.equal(map({ now: HEAD.toUpperCase(), finders: [finder()] }).verdict, 'BLOCKED', 'D4: upper case is not a head');
  assert.equal(map({ finders: [file('')], critical: [critic('CHANGES_REQUIRED', F('c1', 'P0'))] }).verdict, 'BLOCKED');
});

test('fail safe: malformed input never gives ACCEPT', () => {
  const bad = [
    { finders: [] },
    { finders: [file(`${H}\nFINDING a1 P7 src/a.js:1 t\nDONE 1\n`)] },
    { finders: [file(`${H}\nFINDING a1 P1 no-line-number t\nDONE 1\n`)] },
    { finders: [file(`${H}\nFINDING\nDONE 1\n`)] },
    { finders: [file(`${H}\nFINDING a1 P1 src/a.js:0 t\nDONE 1\n`)] },
    { finders: [file(`${H}\nFINDING a1 P1 src/a.js:1\nDONE 1\n`)] },
    { finders: [file(`${H}\nFINDING a1 P1 src/a.js:1 [pre-existing]\nDONE 1\n`)] },
    { finders: [file(`${H}\nFINDING a1 P1 src/a.js:1 t\n\u0000\nDONE 1\n`)] },
    { finders: [finder(F('dup', 'P3')), finder(F('dup', 'P3'))] },
    { critical: [critic('CHANGES_REQUIRED', 'FINDING')] },
    { finders: [finder()], head: undefined },
    { finders: [finder()], now: 'not-a-sha' },
    { finders: [dir] },
  ];
  for (const o of bad) assert.equal(map(o).verdict, 'BLOCKED', JSON.stringify(o));
  const huge = file(`${H}\n${'x'.repeat(2 * 1024 * 1024 + 1)}\nDONE 1\n`);
  assert.equal(map({ finders: [huge] }).verdict, 'BLOCKED');
});

test('C4: the reason names the file and the first offending line number, not its text', () => {
  const f = file(`${H}\n\nSecret prose here\nDONE 0\n`);
  const r = map({ finders: [f] });
  assert.equal(r.verdict, 'BLOCKED');
  assert.ok(reasons(r).includes(`${path.basename(f)}: line 3:`), reasons(r));
  assert.ok(!reasons(r).includes('Secret'), 'the text of the line is not echoed');
  assert.match(render(r, HEAD), /^reason: r\d+\.txt: line 3: /m);
  // a missing DONE names the last non-empty line, a count mismatch names the DONE line
  assert.match(reasons(map({ finders: [file(`${H}\n${F('a1', 'P3')}\n`)] })), /line 2: the last non-empty line must be a DONE line/);
  assert.match(reasons(map({ finders: [file(`${H}\n${F('a1', 'P3')}\nDONE 5\n`)] })), /line 3: DONE says 5 but the report holds 1 FINDING/);
});

test('C5: pre-existing findings: listed and not counted in a merge request (with a reason for P0/P1), counted in a ticket', () => {
  const f = finder(F('a1', 'P1', '[pre-existing] '));
  const v = verifier('VERIFY a1 CONFIRMED');
  const mr = map({ finders: [f], verifier: v });
  assert.equal(mr.verdict, 'ACCEPT_WITH_NOTES', 'c19: a confirmed pre-existing P1 is at least a note');
  assert.equal(mr.counts.pre, 1);
  assert.match(reasons(mr), /^pre-existing P0\/P1 at src\/a\.js:12$/m);
  assert.match(render(mr, HEAD), /^reason: pre-existing P0\/P1 at src\/a\.js:12$/m);
  assert.match(render(mr, HEAD), /pre-existing, not counted/);
  assert.equal(map({ finders: [f], verifier: v, mode: 'ticket' }).verdict, 'CHANGES_REQUIRED');
  const unv = map({ finders: [f], verifier: verifier('VERIFY a1 UNVERIFIED') });
  assert.equal(unv.verdict, 'ACCEPT_WITH_NOTES');
  assert.match(reasons(unv), /pre-existing P0\/P1 at src\/a\.js:12/);
  assert.equal(map({ finders: [f], verifier: verifier('VERIFY a1 UNVERIFIED'), mode: 'ticket' }).verdict, 'BLOCKED');
  // c20: a refuted tagged finding is not a defect
  const refuted = map({ finders: [finder('FINDING cor1 P0 src/a.js:1 [pre-existing] rce')], verifier: verifier('VERIFY cor1 REFUTED src/a.js:1', 'EVIDENCE src/a.js:1 - older') });
  assert.equal(refuted.verdict, 'ACCEPT');
  assert.ok(!/pre-existing P0/.test(reasons(refuted)));
  // c21: a critical reviewer's pre-existing P0 is a note with the reason
  const crit = map({ critical: [critic('ACCEPT_WITH_NOTES', 'FINDING crit1 P0 src/a.js:1 [pre-existing] rce')] });
  assert.equal(crit.verdict, 'ACCEPT_WITH_NOTES');
  assert.match(reasons(crit), /pre-existing P0\/P1 at src\/a\.js:1/);
  // a pre-existing P2 gets no such reason
  const p2 = map({ finders: [finder(F('a1', 'P2', '[pre-existing] '))], verifier: verifier('VERIFY a1 CONFIRMED') });
  assert.equal(p2.verdict, 'ACCEPT');
  assert.ok(!/pre-existing P0\/P1/.test(reasons(p2)));
  // c32: another case of the tag is not the tag: the finding counts
  assert.equal(map({ finders: [finder('FINDING a1 P1 src/a.js:1 [Pre-Existing] bug')], verifier: verifier('VERIFY a1 CONFIRMED') }).verdict, 'CHANGES_REQUIRED');
});

test('C5: VERIFY NEW means the tag is wrong: the finding counts at its own severity, confirmed', () => {
  const f = finder('FINDING cor1 P0 src/a.js:1 [pre-existing] rce');
  const r = map({ finders: [f], verifier: verifier('VERIFY cor1 NEW') });
  assert.equal(r.verdict, 'CHANGES_REQUIRED', 'c20 with NEW');
  assert.equal(r.counts.confirmed, 1);
  assert.equal(r.counts.pre, 0);
  assert.match(render(r, HEAD), /^cor1 \| P0 \| src\/a\.js:1 \| confirmed \(tag refuted: new\) \| rce$/m);
  assert.ok(!/pre-existing P0/.test(reasons(r)));
  assert.equal(map({ finders: [f], verifier: verifier('VERIFY cor1 NEW'), mode: 'ticket' }).verdict, 'CHANGES_REQUIRED');
  // a P2 tagged finding with NEW is a counted note
  assert.equal(map({ finders: [finder(F('a1', 'P2', '[pre-existing] '))], verifier: verifier('VERIFY a1 NEW') }).verdict, 'ACCEPT_WITH_NOTES');
  // NEW on an untagged finding is just confirmed
  assert.equal(map({ finders: [finder(F('a1', 'P1'))], verifier: verifier('VERIFY a1 NEW') }).verdict, 'CHANGES_REQUIRED');
});

test('C6: a missed P0 or P1 of the verifier blocks; a missed P2 is listed and never counted', () => {
  const f = finder(F('a1', 'P3'));
  const r = map({ finders: [f], verifier: verifier('VERIFY a1 CONFIRMED', 'MISSED P2 src/m.js:3 something was left out') });
  assert.equal(r.verdict, 'ACCEPT_WITH_NOTES');
  assert.equal(r.missed.length, 1);
  assert.match(render(r, HEAD), /missed \| P2 \| src\/m\.js:3/);
  for (const sev of ['P0', 'P1']) {
    const b = map({ finders: [f], verifier: verifier('VERIFY a1 REFUTED src/a.js:1', `MISSED ${sev} src/m.js:3 auth check removed`) });
    assert.equal(b.verdict, 'BLOCKED', sev);
    assert.match(render(b, HEAD), /^reason: verifier reported a missed P0\/P1 at src\/m\.js:3$/m);
  }
  // a verifier with only a MISSED line is usable when no finder report needs it
  assert.equal(map({ finders: [finder()], verifier: verifier('MISSED P2 src/m.js:3 x') }).verdict, 'ACCEPT');
  assert.equal(map({ finders: [finder()], verifier: verifier('MISSED P1 src/m.js:3 x') }).verdict, 'BLOCKED');
});

test('output: reasons, a compact table, and the LAST line is VERDICT <word>', () => {
  const r = map({ finders: [finder(F('a1', 'P1'), F('a2', 'P3'))], verifier: verifier('VERIFY a1 SEVERITY P1->P2', 'VERIFY a2 REFUTED src/z.js:9') });
  const text = render(r, HEAD);
  const lines = text.split('\n');
  assert.equal(lines[lines.length - 1], 'VERDICT ACCEPT_WITH_NOTES');
  assert.match(text, /^head: a1b2c3d4e5f6$/m);
  assert.match(text, /^findings: 2 \(confirmed 1, refuted 1, unverified 0/m);
  assert.match(text, /^a1 \| P1->P2 \| src\/a\.js:12 \| confirmed at P2 \|/m);
  assert.match(text, /^a2 \| P3 \| .* \| refuted at src\/z\.js:9 \|/m);
});

test('CLI: --help states the grammar and exits 0; the verdict is the last line for every verdict', () => {
  const h = runScript('review-map.cjs', '', { args: ['--help'] });
  assert.equal(h.code, 0);
  assert.match(h.out, /VERDICT/);
  const f = finder(F('a1', 'P0'));
  const v = verifier('VERIFY a1 CONFIRMED');
  const run = (args) => runScript('review-map.cjs', '', { args });
  const ok = run(['--head', HEAD, '--now', HEAD, ...EXP, '--finder', f, '--verifier', v]);
  assert.equal(ok.code, 0);
  assert.equal(ok.out.trimEnd().split('\n').pop(), 'VERDICT CHANGES_REQUIRED');
  const none = run([]);
  assert.equal(none.code, 0);
  assert.equal(none.out.trimEnd().split('\n').pop(), 'VERDICT BLOCKED');
  for (const args of [['--bogus'], ['--head'], ['--mode', 'x'], ['--finder', f, '--head', HEAD, '--now', 'zz']]) {
    const r = run(args);
    assert.equal(r.code, 0, args.join(' '));
    assert.equal(r.out.trimEnd().split('\n').pop(), 'VERDICT BLOCKED', args.join(' '));
  }
  assert.ok(!ok.out.includes(dir), 'file paths are not echoed');
});

test('C1-C2: whitelist lines, column 1, ASCII: a clean report maps, every other shape is BLOCKED', () => {
  assert.equal(map({ finders: [finder()] }).verdict, 'ACCEPT');
  // empty lines are fine, also CRLF and a BOM (c28)
  assert.equal(map({ finders: [file(`\ufeff${H}\r\n\r\nDONE 0\r\n`)] }).verdict, 'ACCEPT');
  assert.equal(map({ finders: [file(`${H}\n\n\nDONE 0`)] }).verdict, 'ACCEPT', 'no final newline');
  // D8: a line of only spaces or tabs is empty; trailing spaces and tabs are trimmed before matching
  assert.equal(map({ finders: [file(`${H}\n \n\t \nDONE 0\n`)] }).verdict, 'ACCEPT', 'whitespace-only lines');
  assert.equal(map({ finders: [file(`${H} \n${F('a1', 'P3')}\t \nDONE 1 \n`)], verifier: verifier('VERIFY a1 CONFIRMED') }).verdict, 'ACCEPT_WITH_NOTES');
  assert.equal(map({ finders: [finder(F('a1', 'P3'))], verifier: file(`${H}\nVERIFY a1 CONFIRMED  \nEVIDENCE none - x \t\nDONE 1\n`) }).verdict, 'ACCEPT_WITH_NOTES');
  assert.equal(map({ finders: [file(` ${H}\nDONE 0\n`)] }).verdict, 'BLOCKED', 'leading blanks are not trimmed');
  const shapes = {
    'a bullet': ['- FINDING a1 P3 src/a.js:5 t'],
    'a table row': ['| FINDING a1 P3 src/a.js:5 t |'],
    'bold': ['**FINDING** a1 P3 src/a.js:5 t'],
    'lower case': ['finding a1 P3 src/a.js:5 t'],
    'title case': ['Finding a1 P3 src/a.js:5 t'],
    'indented': [' FINDING a1 P3 src/a.js:5 t'],
    'a heading': ['## Findings'],
    'a fence': ['```', 'FINDING a1 P3 src/a.js:5 t', '```'],
    'a html comment': ['<!-- FINDING a1 P3 src/a.js:5 t -->'],
    'tabs between fields': ['FINDING\ta1\tP3\tsrc/a.js:5\tt'],
    'two spaces': ['FINDING a1  P3 src/a.js:5 t'],
    'prose': ['No issues in the changed files.'],
    'a backticked path': ['FINDING a1 P3 `src/a.js:5` t'],
    'a path with a space': ['FINDING a1 P3 src/my file.js:5 t'],
    'a bad id': ['FINDING a/1 P3 src/a.js:5 t'],
    'a long id': [`FINDING ${'x'.repeat(33)} P3 src/a.js:5 t`],
    'lower-case severity': ['FINDING a1 p3 src/a.js:5 t'],
    'a verifier keyword': ['VERIFY a1 CONFIRMED'],
    'a BLOCKED line': ['BLOCKED could not read the head'],
    'a HANDOFF line': ['HANDOFF to the lead'],
  };
  for (const [what, lines] of Object.entries(shapes)) {
    const r = map({ finders: [rep(...lines, 'DONE 0')] });
    assert.equal(r.verdict, 'BLOCKED', what);
    assert.match(reasons(r), /: line \d+: /, what);
  }
  // c29 a lone CR, c30 a line separator, c33 a fence around a finding, c34, c35 are all unusable
  assert.equal(map({ finders: [file(`${H}\nnotes\rFINDING cor1 P1 src/a.js:1 bug\nDONE 0\n`)] }).verdict, 'BLOCKED');
  assert.equal(map({ finders: [file(`${H}\nnotes\u2028- **P1** sql injection src/a.js:1\nDONE 0\n`)] }).verdict, 'BLOCKED');
  assert.equal(map({ finders: [file(`${H}\nDONE 0\r`)] }).verdict, 'BLOCKED', 'a CR at the very end is not a line ending');
});

test('C2: look-alikes, zero-width characters, entities and html never map to ACCEPT (c03-c08, c12)', () => {
  const lines = {
    c03: 'Severity \u04201: SQL injection in src/db.js:5',
    c04: 'Severity P\u200b0: SQL injection in src/db.js:5',
    c05: 'Severity \uff30\uff11: SQL injection in src/db.js:5',
    c06: 'Severity P&#49;: SQL injection in src/db.js:5',
    c07: 'Severity <b>P</b>1: SQL injection in src/db.js:5',
    c08: 'Severity P\u{1D7CF}: SQL injection in src/db.js:5',
    c12: '\u200bFINDING sec1 \u04201 src/db.js:5 SQL injection',
  };
  for (const [name, line] of Object.entries(lines)) {
    for (const key of ['finders', 'critical']) {
      const r = map({ [key]: [rep(line, 'DONE 0')] });
      assert.equal(r.verdict, 'BLOCKED', `${name} ${key}`);
    }
  }
  // non-ASCII inside an otherwise valid line is unusable too
  assert.equal(map({ finders: [finder('FINDING a1 P3 src/a.js:5 caf\u00e9')], verifier: verifier('VERIFY a1 CONFIRMED') }).verdict, 'BLOCKED');
  assert.equal(map({ finders: [finder(F('a1', 'P3'))], verifier: verifier('VERIFY a1 CONFIRMED', 'EVIDENCE none - \u200b') }).verdict, 'BLOCKED');
});

test('C1: prose that looked like a keyword or a severity can no longer slip through (c01 c02 c09 c10 c11 c39)', () => {
  const lines = {
    c01: 'Head-of-line blocking (P1) in src/queue.js:20 stalls every consumer',
    c02: 'Head: P0 remote code execution in src/upload.js:10',
    c09: '## Critical (blocker): SQL injection in src/db.js:5',
    c10: '[BLOCKED] cannot read the head, no review done',
    c11: '\u26a0\ufe0f BLOCKED: no access to the diff',
  };
  for (const [name, line] of Object.entries(lines)) {
    for (const key of ['finders', 'critical']) assert.equal(map({ [key]: [rep(line, 'DONE 0')] }).verdict, 'BLOCKED', `${name} ${key}`);
  }
  assert.equal(map({ finders: [rep('Final verdict: CHANGES_REQUIRED', 'DONE 0')] }).verdict, 'BLOCKED');
  // c39: a Head-line inside a verifier
  const v = rep('VERIFY cor1 CONFIRMED', 'Head: missed P0 auth bypass at src/auth.js:3', 'DONE 1');
  assert.equal(map({ finders: [finder('FINDING cor1 P2 src/a.js:1 x')], verifier: v }).verdict, 'BLOCKED');
});

test('C3: HEAD must be exactly once, first, lower-case hex of 40 or 64 characters, and name the pinned head', () => {
  const body = `${F('a1', 'P3')}\nDONE 1\n`;
  const v = verifier('VERIFY a1 CONFIRMED');
  const cases = {
    'no HEAD': body,
    'another head': `HEAD ${'0'.repeat(40)}\n${body}`,
    'a short pin (c37)': `HEAD ${HEAD.slice(0, 7)}${'f'.repeat(33)}\n${body}`,
    'upper case': `HEAD ${HEAD.toUpperCase()}\n${body}`,
    'twice': `${H}\n${H}\n${body}`,
    'not first': `${F('a1', 'P3')}\n${H}\nDONE 1\n`,
    'trailing words': `HEAD ${HEAD} (pinned)\n${body}`,
    '30 hex': `HEAD ${HEAD.slice(0, 30)}\n${body}`,
    'a prose Head': `${H}\nHEAD moved while I read it\n${body}`,
  };
  for (const [what, text] of Object.entries(cases)) assert.equal(map({ finders: [file(text)], verifier: v }).verdict, 'BLOCKED', what);
  const h64 = `${HEAD}${'0'.repeat(24)}`;
  assert.equal(map({ finders: [file(`HEAD ${h64}\nDONE 0\n`)], head: h64, now: h64 }).verdict, 'ACCEPT');
  assert.equal(map({ finders: [finder()], head: HEAD.slice(0, 12), now: HEAD }).verdict, 'BLOCKED', 'D4: an abbreviated pin is not a head');
  // a critical report and a verifier are held to the same head
  assert.equal(map({ critical: [file(`HEAD ${'0'.repeat(40)}\nVERDICT ACCEPT\nDONE 0\n`)] }).verdict, 'BLOCKED');
  const wrongV = file(`HEAD ${'0'.repeat(40)}\nVERIFY a1 CONFIRMED\nDONE 1\n`);
  assert.equal(map({ finders: [finder(F('a1', 'P3'))], verifier: wrongV }).verdict, 'BLOCKED');
});

test('C3: DONE is the last non-empty line; its count must match; the tab form needs a plain tab name', () => {
  const tab = 'mr12-cor-finding-verifier';
  const fnd = file(`${H}\n${F('a1', 'P1')}\nDONE mr12-cor-finder 1\n`);
  const ver = file(`${H}\nVERIFY a1 CONFIRMED\nEVIDENCE none - ok\nMISSED P3 src/m.js:1 x\nDONE ${tab} 2\n`);
  const ok = map({ finders: [fnd], verifier: ver });
  assert.equal(ok.verdict, 'CHANGES_REQUIRED');
  assert.equal(ok.missed.length, 1);
  const bad = (end) => file(`${H}\n${F('a1', 'P3')}\n${F('a2', 'P3')}\n${end}\n`);
  for (const end of ['DONE 1', 'DONE 3', 'DONE', 'DONE bad/tab 2', 'DONE 2 extra', 'DONE x y 2', 'DONE 2.', '**DONE 2**', 'DONE  2', 'done 2']) {
    const r = map({ finders: [bad(end)] });
    assert.equal(r.verdict, 'BLOCKED', end);
  }
  assert.match(reasons(map({ finders: [bad('DONE 1')] })), /DONE says 1 but the report holds 2 FINDING/);
  assert.equal(map({ finders: [bad('DONE mr1-cor-finder 2')], verifier: verifier('VERIFY a1 CONFIRMED', 'VERIFY a2 CONFIRMED') }).verdict, 'ACCEPT_WITH_NOTES');
  // verifier: VERIFY and MISSED both count, EVIDENCE does not
  for (const end of ['DONE 1', 'DONE 3', `DONE ${tab} 1`]) {
    const v = file(`${H}\nVERIFY a1 CONFIRMED\nEVIDENCE none - ok\nMISSED P3 src/m.js:1 x\n${end}\n`);
    assert.equal(map({ finders: [finder(F('a1', 'P1'))], verifier: v }).verdict, 'BLOCKED', end);
  }
  assert.equal(map({ finders: [finder(F('a1', 'P1'))], verifier: file(`${H}\nVERIFY a1 CONFIRMED\nEVIDENCE none - x\nDONE 1\n`) }).verdict, 'CHANGES_REQUIRED');
  // DONE twice, or a line after DONE
  assert.equal(map({ finders: [file(`${H}\nDONE 0\nDONE 0\n`)] }).verdict, 'BLOCKED');
  assert.equal(map({ finders: [file(`${H}\nDONE 0\nVERDICT ACCEPT\n`)] }).verdict, 'BLOCKED');
});

test('C3: VERDICT once, only ACCEPT, ACCEPT_WITH_NOTES or CHANGES_REQUIRED, before DONE; CHANGES_REQUIRED needs a P0 or P1', () => {
  for (const word of ['BLOCKED', 'REQUEST_CHANGES', 'accept', 'ACCEPT:', '']) {
    assert.equal(map({ finders: [rep(`VERDICT ${word}`, 'DONE 0')] }).verdict, 'BLOCKED', word);
  }
  assert.equal(map({ finders: [rep('VERDICT', 'DONE 0')] }).verdict, 'BLOCKED');
  assert.equal(map({ finders: [rep('VERDICT ACCEPT', 'VERDICT ACCEPT', 'DONE 0')] }).verdict, 'BLOCKED', 'two VERDICT lines');
  for (const key of ['finders', 'critical']) {
    assert.equal(map({ [key]: [rep('VERDICT CHANGES_REQUIRED', 'DONE 0')] }).verdict, 'BLOCKED', `${key} without findings`);
    const p2 = file(`${H}\n${F('a1', 'P2')}\nVERDICT CHANGES_REQUIRED\nDONE 1\n`);
    assert.equal(map({ [key]: [p2], verifier: verifier('VERIFY a1 CONFIRMED') }).verdict, 'BLOCKED', `${key} with a P2 only`);
  }
  const p1 = file(`${H}\n${F('a1', 'P1')}\nVERDICT CHANGES_REQUIRED\nDONE 1\n`);
  assert.equal(map({ finders: [p1], verifier: verifier('VERIFY a1 CONFIRMED') }).verdict, 'CHANGES_REQUIRED');
  assert.equal(map({ finders: [file(`${H}\nVERDICT ACCEPT_WITH_NOTES\nDONE 0\n`)] }).verdict, 'ACCEPT');
  // c36: a verifier may not hold a VERDICT line, in the middle or at the end
  const fnd = finder(F('a1', 'P2'));
  assert.equal(map({ finders: [fnd], verifier: rep('VERIFY a1 CONFIRMED', 'VERDICT CHANGES_REQUIRED', 'DONE 1') }).verdict, 'BLOCKED');
  assert.equal(map({ finders: [fnd], verifier: rep('VERIFY a1 CONFIRMED', 'DONE 1', 'VERDICT ACCEPT') }).verdict, 'BLOCKED');
});

test('C3: a severity token in a title or in EVIDENCE text makes the report unusable; lower case and longer words are fine', () => {
  assert.equal(map({ finders: [finder('FINDING a1 P2 src/a.js:3 this is not a P0 case')], verifier: verifier('VERIFY a1 CONFIRMED') }).verdict, 'BLOCKED');
  assert.equal(map({ finders: [finder('FINDING a1 P2 src/a.js:3 see [P3]')], verifier: verifier('VERIFY a1 CONFIRMED') }).verdict, 'BLOCKED');
  const fnd = finder(F('a1', 'P2'));
  // c15: a P1 in EVIDENCE text; c14: EVIDENCE is not counted by DONE; the MISSED title has no token either
  for (const extra of ['EVIDENCE src/a.js:1 - and a P1 injection right next to it', 'EVIDENCE none - P0']) {
    assert.equal(map({ finders: [fnd], verifier: verifier('VERIFY a1 CONFIRMED', extra) }).verdict, 'BLOCKED', extra);
  }
  assert.equal(map({ finders: [fnd], verifier: verifier('VERIFY a1 CONFIRMED', 'MISSED P2 src/m.js:1 a P1 in disguise') }).verdict, 'BLOCKED');
  assert.equal(map({ finders: [finder('FINDING a1 P2 src/a.js:3 the p2p layer and HTTP1 parser')], verifier: verifier('VERIFY a1 CONFIRMED') }).verdict, 'ACCEPT_WITH_NOTES');
  // r01 and r02: lower-case variable names and a path with a lower-case p0 directory are fine
  assert.equal(map({ finders: [finder('FINDING a1 P3 src/p0/boot.js:3 typo')], verifier: verifier('VERIFY a1 CONFIRMED', 'EVIDENCE src/p0/boot.js:3 - p1 and p2 are swapped') }).verdict, 'ACCEPT_WITH_NOTES');
  // EVIDENCE must have a location or none, then " - " and text
  for (const extra of ['EVIDENCE src/a.js:1 yes', 'EVIDENCE - yes', 'EVIDENCE src/a.js:0 - yes', 'EVIDENCE src/a.js:1 - ']) {
    assert.equal(map({ finders: [fnd], verifier: verifier('VERIFY a1 CONFIRMED', extra) }).verdict, 'BLOCKED', extra);
  }
});

test('verifier files: bad VERIFY and MISSED lines, FINDING lines and finder files with VERIFY lines are unusable (c13-c18, c24)', () => {
  const fnd = finder(F('a1', 'P1'));
  const bad = [
    'VERIFY a1 MAYBE', 'VERIFY a1', 'VERIFY a1 REFUTED nowhere', 'VERIFY a1 REFUTED `:0`', 'VERIFY a1 REFUTED ` :0`', 'VERIFY a1 REFUTED src/a.js:0',
    'VERIFY a1 SEVERITY P1 -> P2', 'VERIFY a1 SEVERITY P1->P9', 'VERIFY a1 confirmed', 'VERIFY a1 CONFIRMED extra', 'VERIFY a1 NEW now',
    'MISSED p1 src/b.js:2 sql injection', 'MISSED P9 x', 'MISSED \u04201 src/b.js:2 sql injection', 'MISSED P2 src/b.js:2',
    FINDING_LINE(),
  ];
  for (const line of bad) {
    const r = map({ finders: [fnd], verifier: [rep('VERIFY a1 CONFIRMED', 'EVIDENCE none - ok', line, 'DONE 2')] });
    assert.equal(r.verdict, 'BLOCKED', line);
    const alone = map({ finders: [finder()], verifier: [rep(line, 'DONE 1')] });
    assert.equal(alone.verdict, 'BLOCKED', `${line} alone`);
  }
  // c13: an unusable verifier with a MISSED P0 and a finder with no findings is BLOCKED, not ACCEPT
  assert.equal(map({ finders: [rep('DONE 0')], verifier: rep('MISSED P0 src/auth.js:3 auth bypass', 'DONE 0') }).verdict, 'BLOCKED');
  // c14: a miscount, c16: a BLOCKED line, c17: a lower-case severity
  assert.equal(map({ finders: [finder(F('a1', 'P2'))], verifier: rep('VERIFY a1 CONFIRMED', 'EVIDENCE src/a.js:1 - yes', 'MISSED P1 src/b.js:2 sql', 'DONE 1') }).verdict, 'BLOCKED');
  assert.equal(map({ finders: [finder(F('a1', 'P3'))], verifier: rep('MISSED P0 src/b.js:2 rce', 'BLOCKED could not finish', 'DONE 1') }).verdict, 'BLOCKED');
  // a finder file with a VERIFY or EVIDENCE line
  for (const line of ['VERIFY a1 CONFIRMED', 'EVIDENCE none - x', 'MISSED P3 src/m.js:1 x']) {
    assert.equal(map({ finders: [rep(F('a1', 'P3'), line, 'DONE 1')], verifier: verifier('VERIFY a1 CONFIRMED') }).verdict, 'BLOCKED', line);
  }
  // two different verdicts for one id are not a verdict; the same row twice is fine
  assert.equal(map({ finders: [fnd], verifier: verifier('VERIFY a1 CONFIRMED', 'VERIFY a1 UNVERIFIED') }).verdict, 'BLOCKED');
  assert.equal(map({ finders: [fnd], verifier: verifier('VERIFY a1 CONFIRMED', 'VERIFY a1 CONFIRMED') }).verdict, 'CHANGES_REQUIRED');
});

function FINDING_LINE() {
  return 'FINDING x9 P1 src/x.js:1 a finding in a verifier';
}

test('C7: the same path twice is BLOCKED (c22, c26, c27), compared by resolved path', () => {
  const f1 = finder(F('a1', 'P1'));
  const f2 = finder(F('b1', 'P2'));
  const v1 = verifier('VERIFY a1 REFUTED src/a.js:9');
  const v2 = verifier('VERIFY b1 CONFIRMED');
  assert.equal(map({ finders: [f1, f2], verifier: [v1, v2] }).verdict, 'ACCEPT_WITH_NOTES');
  for (const o of [
    { finders: [f1, f2], verifier: [v1, v2, v2] },
    { finders: [f1, f1], verifier: [v1] },
    { finders: [f1], verifier: [f1] },
    { finders: [f1], critical: [f1] },
    { finders: [f1], verifier: [v1, path.join(dir, '..', path.basename(dir), path.basename(v1))] },
  ]) {
    const r = map(o);
    assert.equal(r.verdict, 'BLOCKED');
    assert.match(reasons(r), /the same file is given twice/);
  }
});

test('C7: a verifier file with VERIFY ids of two finder reports is unusable, an empty extra verifier does not rescue (c23)', () => {
  const f1 = finder(F('a1', 'P1'));
  const f2 = finder(F('b1', 'P2'));
  const both = verifier('VERIFY a1 REFUTED src/a.js:9', 'VERIFY b1 CONFIRMED');
  const empty = verifier();
  const r = map({ finders: [f1, f2], verifier: [empty, both] });
  assert.equal(r.verdict, 'BLOCKED');
  assert.match(reasons(r), /VERIFY ids from more than one finder report/);
  // one file per finder report: a split is fine, a file for the first only leaves the second without one
  assert.equal(map({ finders: [f1, f2], verifier: [verifier('VERIFY a1 CONFIRMED'), verifier('VERIFY b1 CONFIRMED')] }).verdict, 'CHANGES_REQUIRED');
  const miss = map({ finders: [f1, f2], verifier: [verifier('VERIFY a1 CONFIRMED')] });
  assert.equal(miss.verdict, 'BLOCKED');
  assert.match(reasons(miss), /needs exactly one usable verifier file, found 0/);
  // an id no finder reported is ignored with a reason line and does not block
  const ghost = map({ finders: [f1], verifier: verifier('VERIFY a1 CONFIRMED', 'VERIFY ghost CONFIRMED') });
  assert.equal(ghost.verdict, 'CHANGES_REQUIRED');
  assert.match(render(ghost, HEAD), /^reason: verifier row for ghost ignored/m);
  // the CLI repeats --finder and --verifier
  const run = runScript('review-map.cjs', '', {
    args: ['--head', HEAD, '--now', HEAD, '--expect-finders', '2', '--expect-critical', '0', '--finder', finder(F('a1', 'P2')), '--finder', finder(F('b1', 'P3')), '--verifier', verifier('VERIFY a1 CONFIRMED'), '--verifier', verifier('VERIFY b1 REFUTED src/q.js:2')],
  });
  assert.match(run.out, /^findings: 2 \(confirmed 1, refuted 1, unverified 0/m);
  assert.equal(run.out.trimEnd().split('\n').pop(), 'VERDICT ACCEPT_WITH_NOTES');
});

test('a pipe in a title is shown as a slash; a range location is read', () => {
  const r = map({ finders: [finder('FINDING a1 P2 src/a.js:7-9 a | b || c')], verifier: verifier('VERIFY a1 CONFIRMED') });
  assert.equal(r.rows[0].loc, 'src/a.js:7-9');
  assert.equal(r.rows[0].title, 'a / b // c');
  const row = render(r, HEAD).split('\n').find((l) => l.startsWith('a1 | '));
  assert.equal(row.split(' | ').length, 5, row);
  const v = map({ finders: [finder(F('a1', 'P1'))], verifier: verifier('VERIFY a1 REFUTED src/b.js:3-4', 'MISSED P3 src/m.js:2 x | y') });
  assert.match(render(v, HEAD), /refuted at src\/b\.js:3-4/);
  assert.match(render(v, HEAD), /^missed \| P3 \| src\/m\.js:2 \| x \/ y$/m);
  // a Windows-style path with a drive colon still reads (the last colon and number are the line)
  assert.equal(map({ finders: [finder('FINDING a1 P3 C:\\x\\a.js:3 typo')], verifier: verifier('VERIFY a1 CONFIRMED') }).rows[0].loc, 'C:\\x\\a.js:3');
});

test('c31: in a ticket a pre-existing P1 counts at its own severity', () => {
  const f = finder('FINDING cor1 P1 src/a.js:1 [pre-existing] bug');
  assert.equal(map({ finders: [f], verifier: verifier('VERIFY cor1 CONFIRMED'), mode: 'ticket' }).verdict, 'CHANGES_REQUIRED');
});

test('engine.md and finding-verifier.md example blocks follow the grammar and map to CHANGES_REQUIRED', () => {
  const blocks = (rel) => {
    const text = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    return [...text.matchAll(/```text\n([\s\S]*?)```/g)].map((m) => m[1]).filter((b) => b.startsWith('HEAD '));
  };
  const engine = blocks('skills/mr-review/references/engine.md');
  const agent = blocks('agents/finding-verifier.md');
  const fnd = engine.find((b) => /^FINDING /m.test(b));
  assert.ok(fnd, 'a finder example in engine.md');
  const vers = [...engine, ...agent].filter((b) => /^VERIFY /m.test(b));
  assert.ok(vers.length >= 2, 'a verifier example in engine.md and one in the agent file');
  for (const v of vers) {
    const r = map({ finders: [file(fnd)], verifier: v === undefined ? undefined : file(v) });
    assert.equal(r.verdict, 'CHANGES_REQUIRED', `${reasons(r)}`);
  }
  assert.equal(map({ finders: [finder()] }).verdict, 'ACCEPT');
  const clean = file(`${H}\nDONE 0\n`);
  const cli = runScript('review-map.cjs', '', { args: ['--head', HEAD, '--now', HEAD, ...EXP, '--finder', clean] });
  assert.equal(cli.out.trimEnd().split('\n').pop(), 'VERDICT ACCEPT');
});

test('--help states the grammar and C1-C7', () => {
  const h = runScript('review-map.cjs', '', { args: ['--help'] }).out;
  for (const re of [/printable ASCII/, /column 1/, /DONE <tab name> <n>/, /VERIFY <id> CONFIRMED \| NEW/, /EVIDENCE <loc or none> - <text>/,
    /token P0 to P3/, /first offending line number/, /MISSED P0 or P1/, /exactly one usable verifier file/, /same path twice/, /tag refuted: new/,
    /pre-existing P0 or P1/]) {
    assert.match(h, re);
  }
});

// ---- fix round J (D1-D8) ----

test('D1 and D5: a P0..P3 token anywhere but the one severity field makes the report unusable', () => {
  const okV = verifier('VERIFY a1 CONFIRMED');
  const fnd = (line) => finder(line);
  const fields = {
    'id P0': ['FINDING P0 P3 src/a.js:1 title', 'VERIFY P0 CONFIRMED'],
    'path P0:1': ['FINDING a1 P3 P0:1 title', 'VERIFY a1 CONFIRMED'],
    'path under P1': ['FINDING a1 P3 src/P1:3 title', 'VERIFY a1 CONFIRMED'],
    'title P1_': ['FINDING a1 P3 src/a.js:1 P1_ is leaking', 'VERIFY a1 CONFIRMED'],
    'title (P2)': ['FINDING a1 P3 src/a.js:1 see (P2)', 'VERIFY a1 CONFIRMED'],
    'a second token after the field': ['FINDING a1 P3 src/a.js:1 P3', 'VERIFY a1 CONFIRMED'],
  };
  for (const [what, [f, v]] of Object.entries(fields)) {
    const id = f.split(' ')[1];
    assert.equal(map({ finders: [fnd(f)], verifier: verifier(v.replace('a1', id)) }).verdict, 'BLOCKED', what);
  }
  const fnd1 = finder(F('a1', 'P2'));
  const verifiers = {
    'REFUTED P0:1': ['VERIFY a1 REFUTED P0:1'],
    'REFUTED under P1': ['VERIFY a1 REFUTED src/P1/x.js:2'],
    'EVIDENCE src/P1:3': ['VERIFY a1 CONFIRMED', 'EVIDENCE src/P1:3 - x'],
    'EVIDENCE text': ['VERIFY a1 CONFIRMED', 'EVIDENCE none - a P0 here'],
    'MISSED title': ['VERIFY a1 CONFIRMED', 'MISSED P2 src/m.js:1 P3 again'],
    'MISSED loc': ['VERIFY a1 CONFIRMED', 'MISSED P2 P0:1 title'],
    'SEVERITY pair is the field, a second token is not': ['VERIFY a1 SEVERITY P2->P3 P1'],
  };
  for (const [what, lines] of Object.entries(verifiers)) {
    assert.equal(map({ finders: [fnd1], verifier: verifier(...lines) }).verdict, 'BLOCKED', what);
  }
  // DONE with a P token as the tab name or the count
  assert.equal(map({ finders: [file(`${H}\nDONE P0 0\n`)] }).verdict, 'BLOCKED', 'DONE P0 1 shape');
  assert.equal(map({ finders: [file(`${H}\n${F('a1', 'P3')}\nDONE P0 1\n`)], verifier: okV }).verdict, 'BLOCKED');
  assert.match(reasons(map({ finders: [file(`${H}\n${F('a1', 'P3')}\nDONE P0 1\n`)], verifier: okV })), /line 3: a P0\.\.P3 token outside/);
  // the severity field itself, and words around it, are fine: P01, xP1, p1, P4, HTTP1, a P in a word
  for (const t of ['P01 and P10 are ids', 'xP1 helper', 'p1 and p2', 'P4 is not a token', 'HTTP1 parser', 'PO box']) {
    assert.equal(map({ finders: [finder(`FINDING a1 P2 src/a.js:1 ${t}`)], verifier: okV }).verdict, 'ACCEPT_WITH_NOTES', t);
  }
  assert.equal(map({ finders: [finder('FINDING a1 P2 src/a.js:1 t')], verifier: verifier('VERIFY a1 SEVERITY P2->P0') }).verdict, 'CHANGES_REQUIRED');
  assert.equal(map({ finders: [finder(F('P01', 'P3'))], verifier: verifier('VERIFY P01 CONFIRMED') }).verdict, 'ACCEPT_WITH_NOTES', 'id P01 is not a token');
});

test('D2: --expect-finders and --expect-critical are required and must match the files given', () => {
  const f = finder(F('a1', 'P3'));
  const v = verifier('VERIFY a1 CONFIRMED');
  const c = critic('ACCEPT');
  const base = { head: HEAD, now: HEAD, finders: [f], verifier: v };
  assert.equal(mapReview({ ...base, expectFinders: 1, expectCritical: 0 }).verdict, 'ACCEPT_WITH_NOTES');
  for (const o of [{}, { expectFinders: 1 }, { expectCritical: 0 }, { expectFinders: 0, expectCritical: 0 }, { expectFinders: 1, expectCritical: 2 },
    { expectFinders: 2, expectCritical: 0 }, { expectFinders: 1, expectCritical: 1 }, { expectFinders: '1', expectCritical: 0 }]) {
    assert.equal(mapReview({ ...base, ...o }).verdict, 'BLOCKED', JSON.stringify(o));
  }
  assert.match(reasons(mapReview({ ...base, expectFinders: 2, expectCritical: 0 })), /1 finder file\(s\) given, 2 expected/);
  const withC = mapReview({ ...base, critical: [c], expectFinders: 1, expectCritical: 0 });
  assert.equal(withC.verdict, 'BLOCKED');
  assert.match(reasons(withC), /1 critical file\(s\) given, 0 expected/);
  assert.equal(mapReview({ ...base, critical: [c], expectFinders: 1, expectCritical: 1 }).verdict, 'ACCEPT_WITH_NOTES');
  // the CLI
  const run = (args) => runScript('review-map.cjs', '', { args });
  const last = (r) => r.out.trimEnd().split('\n').pop();
  const common = ['--head', HEAD, '--now', HEAD, '--finder', f, '--verifier', v];
  assert.equal(last(run([...common, '--expect-finders', '1', '--expect-critical', '0'])), 'VERDICT ACCEPT_WITH_NOTES');
  assert.equal(last(run(common)), 'VERDICT BLOCKED', 'both missing');
  assert.equal(last(run([...common, '--expect-finders', '1'])), 'VERDICT BLOCKED', 'critical count missing');
  assert.equal(last(run([...common, '--expect-critical', '0'])), 'VERDICT BLOCKED', 'finder count missing');
  for (const bad of [['0', '0'], ['1', '2'], ['x', '0'], ['1', 'yes'], ['2', '0'], ['1', '1'], ['01x', '0']]) {
    const r = run([...common, '--expect-finders', bad[0], '--expect-critical', bad[1]]);
    assert.equal(r.code, 0);
    assert.equal(last(r), 'VERDICT BLOCKED', bad.join(' '));
  }
  assert.match(run(common).out, /--expect-finders and --expect-critical are required/);
  assert.match(runScript('review-map.cjs', '', { args: ['--help'] }).out, /--expect-finders <n> \(n >= 1\) and --expect-critical <0\|1> are required/);
});

test('D3: -h and --help only as the single argument; a flag value that looks like a flag is a bad argument', () => {
  const run = (args) => runScript('review-map.cjs', '', { args });
  for (const a of ['-h', '--help']) {
    const r = run([a]);
    assert.equal(r.code, 0);
    assert.match(r.out, /--expect-finders/);
    assert.ok(!/^VERDICT /m.test(r.out.trimEnd().split('\n').pop()) || /VERDICT <word>/.test(r.out), a);
  }
  const f = finder();
  for (const args of [['--critical', '-h'], ['--finder', '-h'], ['--critical', '--help'], ['--head', HEAD, '--help'], ['-h', '--head', HEAD],
    ['--finder', f, '-h'], ['--help', '--help']]) {
    const r = run([...args, ...EXP]);
    assert.equal(r.code, 0, args.join(' '));
    assert.equal(r.out.trimEnd().split('\n').pop(), 'VERDICT BLOCKED', args.join(' '));
    assert.ok(!/review-map\.cjs --head/.test(r.out), `no help text for ${args.join(' ')}`);
  }
  assert.match(run(['--critical', '-h', ...EXP]).out, /^reason: --critical needs a value$/m);
});

test('D4: --head, --now and every report HEAD are full lower-case hex and are compared as whole strings', () => {
  const h64 = `${HEAD}${'0'.repeat(24)}`;
  const body = `DONE 0\n`;
  assert.equal(map({ finders: [file(`HEAD ${h64}\n${body}`)], head: h64, now: h64 }).verdict, 'ACCEPT');
  // a 40-character report HEAD against a 64-character pin that starts the same way, and the other way round
  assert.equal(map({ finders: [file(`${H}\n${body}`)], head: h64, now: h64 }).verdict, 'BLOCKED');
  assert.equal(map({ finders: [file(`HEAD ${h64}\n${body}`)] }).verdict, 'BLOCKED');
  // 7-character, abbreviated, upper-case, padded or odd-length values for --head and --now
  for (const bad of [HEAD.slice(0, 7), HEAD.slice(0, 12), HEAD.toUpperCase(), ` ${HEAD}`, `${HEAD} `, HEAD.slice(0, 39), `${HEAD}0`, 'g'.repeat(40)]) {
    assert.equal(map({ head: bad, now: bad, finders: [file(`HEAD ${bad.trim()}\n${body}`)] }).verdict, 'BLOCKED', JSON.stringify(bad));
    assert.equal(map({ now: bad }).verdict, 'BLOCKED', `now ${JSON.stringify(bad)}`);
  }
  const run = (args) => runScript('review-map.cjs', '', { args });
  for (const short of [HEAD.slice(0, 7), HEAD.slice(0, 12)]) {
    const r = run(['--head', short, '--now', short, ...EXP, '--finder', file(`HEAD ${short}\n${body}`)]);
    assert.equal(r.out.trimEnd().split('\n').pop(), 'VERDICT BLOCKED', short);
    assert.match(r.out, /full lower-case SHAs/);
  }
  assert.equal(run(['--head', HEAD, '--now', HEAD, ...EXP, '--finder', file(`${H}\n${body}`)]).out.trimEnd().split('\n').pop(), 'VERDICT ACCEPT');
});

test('D6: every VERIFY line is followed directly by exactly one EVIDENCE line', () => {
  const fnd = finder(F('a1', 'P2'), F('a2', 'P3'));
  const raw = (...lines) => file(`${H}\n${lines.join('\n')}\nDONE ${count(lines, /^(VERIFY|MISSED) /)}\n`);
  const good = raw('VERIFY a1 CONFIRMED', 'EVIDENCE none - ok', 'VERIFY a2 CONFIRMED', 'EVIDENCE none - ok');
  assert.equal(map({ finders: [fnd], verifier: good }).verdict, 'ACCEPT_WITH_NOTES');
  const cases = {
    'REFUTED without EVIDENCE': ['VERIFY a1 REFUTED src/b.js:2', 'VERIFY a2 CONFIRMED', 'EVIDENCE none - ok'],
    'the last VERIFY without EVIDENCE': ['VERIFY a1 CONFIRMED', 'EVIDENCE none - ok', 'VERIFY a2 CONFIRMED'],
    'EVIDENCE twice': ['VERIFY a1 CONFIRMED', 'EVIDENCE none - ok', 'EVIDENCE none - again', 'VERIFY a2 CONFIRMED', 'EVIDENCE none - ok'],
    'EVIDENCE first': ['EVIDENCE none - ok', 'VERIFY a1 CONFIRMED', 'VERIFY a2 CONFIRMED', 'EVIDENCE none - ok'],
    'MISSED between': ['VERIFY a1 CONFIRMED', 'MISSED P3 src/m.js:1 x', 'EVIDENCE none - ok', 'VERIFY a2 CONFIRMED', 'EVIDENCE none - ok'],
    'EVIDENCE after MISSED': ['VERIFY a1 CONFIRMED', 'EVIDENCE none - ok', 'VERIFY a2 CONFIRMED', 'EVIDENCE none - ok', 'MISSED P3 src/m.js:1 x',
      'EVIDENCE none - ok'],
  };
  for (const [what, lines] of Object.entries(cases)) assert.equal(map({ finders: [fnd], verifier: raw(...lines) }).verdict, 'BLOCKED', what);
  // the reason names the VERIFY line that lacks its EVIDENCE line
  const noEv = map({ finders: [fnd], verifier: raw('VERIFY a1 REFUTED src/b.js:2', 'VERIFY a2 CONFIRMED', 'EVIDENCE none - ok') });
  assert.match(reasons(noEv), /line 2: a VERIFY line not followed directly by an EVIDENCE line/);
  // X3: a blank line (or a line of blanks) between VERIFY and EVIDENCE breaks "followed directly"
  const blank = file(`${H}\nVERIFY a1 CONFIRMED\n \n\nEVIDENCE none - ok\nVERIFY a2 CONFIRMED\nEVIDENCE none - ok\nDONE 2\n`);
  const blankMap = map({ finders: [fnd], verifier: blank });
  assert.equal(blankMap.verdict, 'BLOCKED');
  assert.match(reasons(blankMap), /line 2: a VERIFY line not followed directly by an EVIDENCE line/);
  const blank2 = file(`${H}
VERIFY a1 CONFIRMED

EVIDENCE none - ok
DONE 1
`);
  assert.equal(map({ finders: [finder(F('a1', 'P2'))], verifier: blank2 }).verdict, 'BLOCKED');
  // blank lines elsewhere stay fine
  const okBlank = file(`${H}

VERIFY a1 CONFIRMED
EVIDENCE none - ok
 
VERIFY a2 CONFIRMED
EVIDENCE none - ok

DONE 2
`);
  assert.equal(map({ finders: [fnd], verifier: okBlank }).verdict, 'ACCEPT_WITH_NOTES');
  // MISSED may follow an EVIDENCE line, and a verifier with only MISSED lines needs none
  assert.equal(map({ finders: [finder()], verifier: raw('MISSED P3 src/m.js:1 x') }).verdict, 'ACCEPT');
});

test('D6: a pre-existing P0/P1 note uses the finder severity, also after a SEVERITY downgrade', () => {
  const f = finder('FINDING cor1 P0 src/a.js:1 [pre-existing] old rce');
  const r = map({ finders: [f], verifier: verifier('VERIFY cor1 SEVERITY P0->P2') });
  assert.equal(r.verdict, 'ACCEPT_WITH_NOTES');
  assert.match(reasons(r), /^pre-existing P0\/P1 at src\/a\.js:1$/m);
  assert.equal(r.counts.pre, 1);
  assert.equal(map({ finders: [f], verifier: verifier('VERIFY cor1 SEVERITY P0->P2'), mode: 'ticket' }).verdict, 'ACCEPT_WITH_NOTES', 'ticket: counted at P2');
  // a refuted one still gives no note
  assert.ok(!/pre-existing P0/.test(reasons(map({ finders: [f], verifier: verifier('VERIFY cor1 REFUTED src/a.js:1') }))));
});

test('X2: the pre-existing note fires when the finder severity or the verified severity is P0/P1', () => {
  const f = finder('FINDING cor1 P2 src/a.js:1 [pre-existing] rce');
  for (const to of ['P0', 'P1']) {
    const r = map({ finders: [f], verifier: verifier(`VERIFY cor1 SEVERITY P2->${to}`) });
    assert.equal(r.verdict, 'ACCEPT_WITH_NOTES', to);
    assert.match(reasons(r), /^pre-existing P0\/P1 at src\/a\.js:1$/m);
  }
  assert.ok(!/pre-existing P0/.test(reasons(map({ finders: [f], verifier: verifier('VERIFY cor1 SEVERITY P2->P3') }))));
});

test('D7: a reversed range, an all-unknown verifier file, and a VERIFY row for a critical id', () => {
  const fnd = finder(F('a1', 'P2'));
  // a reversed range is unusable in every place a loc stands; an equal range is fine
  assert.equal(map({ finders: [finder('FINDING a1 P3 src/a.js:9-3 t')], verifier: verifier('VERIFY a1 CONFIRMED') }).verdict, 'BLOCKED');
  assert.equal(map({ finders: [fnd], verifier: verifier('VERIFY a1 REFUTED src/a.js:9-3') }).verdict, 'BLOCKED');
  assert.equal(map({ finders: [fnd], verifier: verifier('VERIFY a1 CONFIRMED', 'EVIDENCE src/a.js:9-3 - x') }).verdict, 'BLOCKED');
  assert.equal(map({ finders: [fnd], verifier: verifier('VERIFY a1 CONFIRMED', 'MISSED P3 src/a.js:9-3 x') }).verdict, 'BLOCKED');
  assert.equal(map({ finders: [finder('FINDING a1 P3 src/a.js:5-5 t')], verifier: verifier('VERIFY a1 CONFIRMED') }).verdict, 'ACCEPT_WITH_NOTES');
  assert.equal(map({ finders: [finder('FINDING a1 P3 src/a.js:3-9 t')], verifier: verifier('VERIFY a1 CONFIRMED') }).verdict, 'ACCEPT_WITH_NOTES');
  // a verifier file whose rows are all unknown ids is unusable, also when no finder report needs it
  const ghosts = verifier('VERIFY zz1 CONFIRMED', 'VERIFY zz2 REFUTED src/a.js:1');
  const r = map({ finders: [finder()], verifier: ghosts });
  assert.equal(r.verdict, 'BLOCKED');
  assert.match(reasons(r), /line 2: every VERIFY id is unknown to the finders/);
  assert.equal(map({ finders: [fnd], verifier: [verifier('VERIFY a1 CONFIRMED'), ghosts] }).verdict, 'BLOCKED');
  // a file with one known id among unknown ones is still usable, the unknown row gets a reason line
  const mixed = map({ finders: [fnd], verifier: verifier('VERIFY a1 CONFIRMED', 'VERIFY zz1 CONFIRMED') });
  assert.equal(mixed.verdict, 'ACCEPT_WITH_NOTES');
  assert.match(reasons(mixed), /verifier row for zz1 ignored: no finder reported that id/);
  // a VERIFY row for a critical id gives a reason line, no block, and does not change the critical finding
  const withCrit = map({ finders: [fnd], critical: [critic('ACCEPT_WITH_NOTES', F('c1', 'P3'))], verifier: verifier('VERIFY a1 CONFIRMED', 'VERIFY c1 REFUTED src/x.js:1') });
  assert.equal(withCrit.verdict, 'ACCEPT_WITH_NOTES');
  assert.match(reasons(withCrit), /^verifier row for c1 ignored: it is a critical reviewer finding$/m);
  assert.equal(withCrit.counts.confirmed, 2);
  // a verifier with only a critical id row and no coverage for the finder report is still BLOCKED by C7
  assert.equal(map({ finders: [fnd], critical: [critic('ACCEPT_WITH_NOTES', F('c1', 'P3'))], verifier: verifier('VERIFY c1 CONFIRMED') }).verdict, 'BLOCKED');
});

test('D8: whitespace-only lines count as empty; trailing spaces and tabs are trimmed', () => {
  const fnd = finder(F('a1', 'P2'));
  const v = file(`${H}\n  \nVERIFY a1 CONFIRMED   \nEVIDENCE none - ok\t\n \n\t\nDONE 1 \t\n \t \n`);
  assert.equal(map({ finders: [fnd], verifier: v }).verdict, 'ACCEPT_WITH_NOTES');
  assert.equal(map({ finders: [file(`${H} \n${F('a1', 'P2')} \nDONE 1\t`)], verifier: v }).verdict, 'ACCEPT_WITH_NOTES');
  // a trailing blank never hides a bad line, and leading blanks, inner double spaces and a space in the path still fail
  assert.equal(map({ finders: [file(`${H}\n - FINDING a1 P3 src/a.js:5 t \nDONE 1\n`)] }).verdict, 'BLOCKED');
  assert.equal(map({ finders: [file(`${H}\nFINDING a1 P3 src/a.js:5  t\nDONE 1\n`)], verifier: verifier('VERIFY a1 CONFIRMED') }).verdict, 'ACCEPT_WITH_NOTES');
  // backticked paths stay forbidden
  assert.equal(map({ finders: [finder('FINDING a1 P3 `src/a.js`:5 t')], verifier: verifier('VERIFY a1 CONFIRMED') }).verdict, 'BLOCKED');
  assert.equal(map({ finders: [fnd], verifier: verifier('VERIFY a1 REFUTED `src/a.js:5`') }).verdict, 'BLOCKED');
  // the help says it
  const h = runScript('review-map.cjs', '', { args: ['--help'] }).out;
  for (const re of [/trailing spaces and tabs are trimmed/, /every VERIFY line is followed directly by exactly one EVIDENCE line/i, /runs upward/,
    /full 40 or 64 lower-case hex/, /only as the single argument/, /all unknown/]) assert.match(h, re);
});

test('1.1.0: --expect-verifiers blocks a short verifier count; an empty verifier file counts', () => {
  const empty = verifier();
  assert.equal(map({ finders: [finder()], verifier: [empty], expectVerifiers: 1 }).verdict, 'ACCEPT');
  const short = map({ finders: [finder(), finder()], verifier: [verifier()], expectVerifiers: 2 });
  assert.equal(short.verdict, 'BLOCKED');
  assert.match(reasons(short), /1 verifier file\(s\) given, 2 expected/);
  const cli = runScript('review-map.cjs', '', { args: ['--head', HEAD, '--now', HEAD, ...EXP, '--expect-verifiers', '1',
    '--finder', finder()] });
  assert.match(cli.out, /0 verifier file\(s\) given, 1 expected/);
  assert.match(cli.out, /VERDICT BLOCKED\s*$/);
});

test('1.1.0: a file the review changed (--changed) is BLOCKED with its path', () => {
  const r = map({ finders: [finder()], changed: ['src/a.js', 'notes.txt'] });
  assert.equal(r.verdict, 'BLOCKED');
  assert.match(reasons(r), /the review changed src\/a\.js: report-only was broken/);
  assert.match(reasons(r), /the review changed notes\.txt/);
  const cli = runScript('review-map.cjs', '', { args: ['--head', HEAD, '--now', HEAD, ...EXP, '--finder', finder(),
    '--changed', 'src/a.js'] });
  assert.match(cli.out, /VERDICT BLOCKED\s*$/);
});

test('1.1.0: a finding of the --simplify report is capped at P2 and never gives CHANGES_REQUIRED', () => {
  for (const sev of ['P0', 'P1']) {
    const r = map({ finders: [], simplify: [finder(F('sim1', sev))], verifier: verifier('VERIFY sim1 CONFIRMED') });
    assert.equal(r.verdict, 'ACCEPT_WITH_NOTES', sev);
    assert.equal(r.rows[0].final, 'P2');
    assert.match(reasons(r), new RegExp(`sim1 is a simplify finding given as ${sev}: counted at P2`));
  }
  // the cap follows the file, not the id
  const named = map({ finders: [], simplify: [finder(F('x1', 'P0'))], verifier: verifier('VERIFY x1 CONFIRMED') });
  assert.equal(named.verdict, 'ACCEPT_WITH_NOTES');
  const up = map({ finders: [], simplify: [finder(F('sim1', 'P2'))], verifier: verifier('VERIFY sim1 SEVERITY P2->P0') });
  assert.equal(up.verdict, 'ACCEPT_WITH_NOTES');
  assert.equal(up.rows[0].final, 'P2');
  const sev = map({ finders: [], simplify: [finder(F('sim1', 'P1'))], verifier: verifier('VERIFY sim1 SEVERITY P1->P3') });
  assert.equal(sev.rows[0].final, 'P3');
  // an unverified simplify P1 counts as a P2 left unverified, not as a blocking P1
  const unv = map({ finders: [], simplify: [finder(F('sim1', 'P1'))], verifier: verifier('VERIFY sim1 UNVERIFIED') });
  assert.equal(unv.verdict, 'ACCEPT_WITH_NOTES');
  // a code-review P1 next to it still counts in full
  const both = map({ finders: [finder(F('cr1', 'P1'))], simplify: [finder()], verifier: [verifier('VERIFY cr1 CONFIRMED')] });
  assert.equal(both.verdict, 'CHANGES_REQUIRED');
  // the CLI flag counts as a finder file
  const cli = runScript('review-map.cjs', '', { args: ['--head', HEAD, '--now', HEAD, ...EXP, '--simplify', finder(F('sim1', 'P0')),
    '--verifier', verifier('VERIFY sim1 CONFIRMED')] });
  assert.match(cli.out, /VERDICT ACCEPT_WITH_NOTES\s*$/);
});

test('1.1.0: a sim id in any report but --simplify is BLOCKED, so a finder cannot buy the cap by its id', () => {
  for (const id of ['sim1', 'SIM2']) {
    const r = map({ finders: [finder(F(id, 'P0'))], verifier: verifier(`VERIFY ${id} CONFIRMED`) });
    assert.equal(r.verdict, 'BLOCKED', id);
    assert.match(reasons(r), new RegExp(`the finding id ${id} uses the simplify prefix outside the --simplify report`));
  }
  const crit = map({ critical: [critic('CHANGES_REQUIRED', F('sim3', 'P0'))] });
  assert.equal(crit.verdict, 'BLOCKED');
  // a plain id that only starts with sim but has no digit is an ordinary finding
  assert.equal(map({ finders: [finder(F('simple1', 'P1'))], verifier: verifier('VERIFY simple1 CONFIRMED') }).verdict, 'CHANGES_REQUIRED');
});

// review.verify: p0p1 - one verifier for the P0/P1 findings of all finder reports, or none
const p = (o) => map({ verify: 'p0p1', ...o });

test('p0p1: without a P0 or P1 no verifier file is expected; P2/P3 give ACCEPT_WITH_NOTES with a reason that names the mode', () => {
  assert.equal(p({ finders: [finder()], expectVerifiers: 0 }).verdict, 'ACCEPT');
  const r = p({ finders: [finder(F('a1', 'P2'), F('a2', 'P3'))], expectVerifiers: 0 });
  assert.equal(r.verdict, 'ACCEPT_WITH_NOTES', reasons(r));
  assert.match(reasons(r), /verify p0p1: 2 P2\/P3 finding\(s\) not sent/);
  const extra = p({ finders: [finder(F('a1', 'P2'))], verifier: verifier('VERIFY a1 CONFIRMED') });
  assert.equal(extra.verdict, 'BLOCKED');
  assert.match(reasons(extra), /1 verifier file\(s\) given, 0 expected/);
});

test('p0p1: a confirmed P1 is CHANGES_REQUIRED; without its row, or without the file, it is BLOCKED', () => {
  const fs1 = [finder(F('a1', 'P1'), F('a2', 'P3'))];
  assert.equal(p({ finders: fs1, verifier: verifier('VERIFY a1 CONFIRMED'), expectVerifiers: 1 }).verdict, 'CHANGES_REQUIRED');
  const noRow = p({ finders: [finder(F('a1', 'P1'), F('a2', 'P1'))], verifier: verifier('VERIFY a1 CONFIRMED') });
  assert.equal(noRow.verdict, 'BLOCKED');
  assert.match(reasons(noRow), /no VERIFY row for a2/);
  const noFile = p({ finders: fs1 });
  assert.equal(noFile.verdict, 'BLOCKED');
  assert.match(reasons(noFile), /0 verifier file\(s\) given, 1 expected/);
  const wrongCount = p({ finders: fs1, verifier: verifier('VERIFY a1 CONFIRMED'), expectVerifiers: 2 });
  assert.equal(wrongCount.verdict, 'BLOCKED');
  assert.match(reasons(wrongCount), /--expect-verifiers is 2, 1 expected/);
});

test('p0p1: a [pre-existing] P0 or P1 needs a row like any other; NEW puts it back into the verdict', () => {
  const fs1 = () => [finder(F('a1', 'P1', '[pre-existing] '), F('a2', 'P0', '[pre-existing] '))];
  const noRow = p({ finders: fs1() });
  assert.equal(noRow.verdict, 'BLOCKED');
  assert.match(reasons(noRow), /0 verifier file\(s\) given, 1 expected/);
  const fresh = p({ finders: fs1(), verifier: verifier('VERIFY a1 NEW', 'VERIFY a2 NEW') });
  assert.equal(fresh.verdict, 'CHANGES_REQUIRED', reasons(fresh));
});

test('p0p1: a simplify P1 counts as P2 and a critical finding needs no row', () => {
  const sim = p({ finders: [finder()], simplify: [finder(F('sim1', 'P1'))] });
  assert.equal(sim.verdict, 'ACCEPT_WITH_NOTES', reasons(sim));
  const crit = p({ critical: [critic('CHANGES_REQUIRED', F('c1', 'P1'))] });
  assert.equal(crit.verdict, 'CHANGES_REQUIRED', reasons(crit));
});

test('p0p1: one file holds ids of two reports, which each refuses; a missed P1 is BLOCKED', () => {
  const two = () => [finder(F('a1', 'P1')), finder(F('b1', 'P0'))];
  const one = () => verifier('VERIFY a1 CONFIRMED', 'VERIFY b1 REFUTED src/b.js:7');
  const r = p({ finders: two(), verifier: one() });
  assert.equal(r.verdict, 'CHANGES_REQUIRED', reasons(r));
  assert.equal(map({ finders: two(), verifier: one() }).verdict, 'BLOCKED');
  const missed = p({ finders: two(), verifier: verifier('VERIFY a1 CONFIRMED', 'VERIFY b1 CONFIRMED', 'MISSED P1 src/c.js:3 a lost write') });
  assert.equal(missed.verdict, 'BLOCKED');
  assert.match(reasons(missed), /missed P0\/P1/);
});

test('--verify on the command line: each by default, another word is BLOCKED', () => {
  const args = ['--head', HEAD, '--now', HEAD, ...EXP, '--finder', finder(F('a1', 'P3'))];
  const run = (extra) => runScript('review-map.cjs', '', { args: [...args, ...extra] }).out.trimEnd().split('\n').pop();
  assert.equal(run(['--verify', 'p0p1']), 'VERDICT ACCEPT_WITH_NOTES');
  assert.equal(run([]), 'VERDICT BLOCKED');
  assert.equal(run(['--verify', 'each']), 'VERDICT BLOCKED');
  const bad = runScript('review-map.cjs', '', { args: [...args, '--verify', 'none'] }).out;
  assert.match(bad, /--verify must be /);
  assert.match(bad, /VERDICT BLOCKED\s*$/);
});
