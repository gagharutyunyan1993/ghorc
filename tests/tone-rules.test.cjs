'use strict';
// scripts/lib/tone-rules.cjs: the fourteen mechanical rules of the comment tone (T1..T14). Each id fires on a minimal text and
// stays quiet on its nearest clean neighbour; the corpus pins the decision on 60 invented comments.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { check, RULES } = require('../scripts/lib/tone-rules.cjs');

const ids = (text) => check(text).map((h) => h.id);
const sentences = (n) => Array.from({ length: n }, (_x, i) => `Part ${i} is fine.`).join(' ');

// [id, a text that fires it (and only it), the nearest text that does not]
const PAIRS = [
  ['T1', 'Please check src/a.js:1.', 'I will check src/a.js:1.'],
  ['T2', 'Drop it, please.', 'It is a pleasing layout.'],
  ['T3', 'In fairness, it works.', 'It is a fairness test.'],
  ['T4', 'This is wrong.', 'This is the third caller.'],
  ['T5', 'This never runs.', 'It never runs, I think.'],
  ['T6', 'You should rename it.', 'You might rename it.'],
  ['T7', 'Obviously fine.', 'Fine, I think.'],
  ['T8', 'It is clearly wrong.', 'It is clearly documented.'],
  ['T9', 'I verified the offset.', 'I looked at the offset.'],
  ['T10', 'After checking the code it is fine.', 'After the loop it is fine.'],
  ['T11', '1. first\n2. second', '1. first\nsecond'],
  ['T12', `I think ${'a'.repeat(1193)}`, `I think ${'a'.repeat(1192)}`],
  ['T13', `I think ${sentences(7)}`, `I think ${sentences(5)}`],
  ['T14', 'x'.repeat(161), 'x'.repeat(160)],
];

test('RULES lists T1..T14 once each, with a label', () => {
  assert.deepEqual(RULES.map((r) => r.id), Array.from({ length: 14 }, (_x, i) => `T${i + 1}`));
  for (const r of RULES) assert.ok(typeof r.label === 'string' && r.label.length > 3, r.id);
  assert.ok(/^[\x20-\x7e]*$/.test(JSON.stringify(RULES)), 'labels are ASCII');
});

for (const [id, fires, clean] of PAIRS) {
  test(`${id} fires on a minimal text and not on its nearest clean neighbour`, () => {
    assert.deepEqual(ids(fires), [id], `fires: ${JSON.stringify(fires.slice(0, 40))}`);
    assert.deepEqual(ids(clean), [], `clean: ${JSON.stringify(clean.slice(0, 40))}`);
  });
}

test('a hit carries the id, the label of the rule and a quote of what matched', () => {
  const [hit] = check('src/a.js:3 is obviously off.');
  assert.deepEqual(Object.keys(hit).sort(), ['id', 'label', 'quote']);
  assert.equal(hit.id, 'T7');
  assert.equal(hit.label, RULES.find((r) => r.id === 'T7').label);
  assert.equal(hit.quote, 'obviously');
  assert.equal(check('1. a\n2. b')[0].quote, '1. a', 'the first numbered line');
  assert.equal(check('x'.repeat(161))[0].quote, '161 characters, no hedge');
});

test('T2 is not reported when T1 fired, as one "please" is one finding', () => {
  assert.deepEqual(ids('Please verify this. And please wait.'), ['T1']);
  assert.deepEqual(ids('Wait, please.'), ['T2']);
});

test('the phrase rules ignore case and fenced or inline code', () => {
  assert.deepEqual(ids('OBVIOUSLY off'), ['T7']);
  assert.deepEqual(ids('Clearly Broken.'), ['T8']);
  assert.deepEqual(ids('The text `this is wrong` is a quote.'), []);
  assert.deepEqual(ids('Output:\n```\nplease verify\nthis is a bug\n```\nDone.'), []);
  assert.deepEqual(ids('Output:\n~~~\nobviously\n~~~\nDone.'), []);
  assert.deepEqual(ids('Output: `a` and this is wrong'), ['T4'], 'text outside the code still counts');
});

test('every listed narration and instruction form fires its rule', () => {
  for (const t of ['I double-checked it', 'I went through the diff', 'I searched for it', 'I searched through it', 'I checked 3 callers', 'I checked every call']) {
    assert.deepEqual(ids(t), ['T9'], t);
  }
  for (const t of ['After tracing it', 'After reviewing it', 'After going through it', 'After grepping it']) assert.deepEqual(ids(t), ['T10'], t);
  for (const t of ['You need to do it', 'You must do it', 'You have to do it', 'This must be fixed', 'This needs to be fixed', 'These need to be fixed']) {
    assert.deepEqual(ids(t), ['T6'], t);
  }
  for (const t of ['This is incorrect', 'This is broken', 'This is a bug', 'This is not right']) assert.deepEqual(ids(t), ['T4'], t);
  for (const t of ['Please make sure of it', 'Please double-check it', 'Please update it', 'Please use it']) assert.deepEqual(ids(t), ['T1'], t);
});

test('a hedge of any listed kind lifts T14; none of them, and the text over 160 characters, fires it', () => {
  const pad = 'x'.repeat(170);
  for (const h of ['I think', 'It looks like', 'Seems', 'I may be missing', 'Less sure', 'If that is right? Deliberate?', "I'd", 'perhaps', 'by my count', 'could this']) {
    assert.deepEqual(ids(`${h} ${pad}`), [], h);
  }
  assert.deepEqual(ids(pad), ['T14']);
});

test('the length rules count collapsed whitespace and ignore fragments of two characters or fewer', () => {
  assert.deepEqual(ids(`I think ${'a\n\n  '.repeat(300)}`), [], 'blanks collapse: far under 1200');
  assert.deepEqual(ids(`I think ${sentences(6)}`), [], 'six sentences');
  assert.deepEqual(ids(`I think ${sentences(6)} Okay. A. B.`), ['T13'], 'one more sentence of more than two characters');
  assert.deepEqual(ids(`I think ${sentences(6)} A. B.`), [], 'fragments of two characters or fewer are not sentences');
  assert.deepEqual(ids('I think file.js:3 and a.b.c are ok'), [], 'a dot inside a name does not end a sentence');
});

test('empty and non-string input give no findings and never throw', () => {
  for (const v of ['', null, undefined, 0, 42, true, {}, [], ['please'], () => 'please']) assert.deepEqual(check(v), [], String(typeof v));
});

test('a very long text is checked in bounded time', () => {
  const t0 = Date.now();
  check(`please ${'word '.repeat(200000)}`);
  assert.ok(Date.now() - t0 < 2000, 'a megabyte of text takes well under two seconds');
});

test('phrasesOnly applies T1..T11 and never the length and hedge rules T12..T14', () => {
  const long = `Obviously ${'x'.repeat(1300)}`;
  assert.deepEqual(ids(long), ['T7', 'T12', 'T14']);
  assert.deepEqual(check(long, { phrasesOnly: true }).map((h) => h.id), ['T7']);
  assert.deepEqual(check('x'.repeat(300), { phrasesOnly: true }), [], 'no hedge, but a stand-in is not judged on it');
  assert.deepEqual(check(`I think ${sentences(9)}`, { phrasesOnly: true }), []);
  assert.deepEqual(check('1. a\n2. b', { phrasesOnly: true }).map((h) => h.id), ['T11']);
  assert.deepEqual(check('x'.repeat(300), {}).map((h) => h.id), ['T14']);
  assert.deepEqual(check('x'.repeat(300), undefined).map((h) => h.id), ['T14']);
});

test('the bare word "id" is not a hedge; the pronoun forms still are', () => {
  const pad = 'x'.repeat(170);
  for (const t of [`the user id is reset ${pad}`, `Id ${pad}`, `valid ${pad}`]) assert.deepEqual(ids(t), ['T14'], t);
  for (const t of [`I'd ${pad}`, `I would ${pad}`, `i'd ${pad}`]) assert.deepEqual(ids(t), [], t);
});

test('T13 counts a long run of dots in linear time, and only the first 64 KB of a text is looked at', () => {
  const t0 = Date.now();
  const hits = check(`${'.'.repeat(256 * 1024)}a`);
  assert.ok(Date.now() - t0 < 1000, 'well under a second for 256 KB of dots and a letter');
  assert.ok(hits.some((h) => h.id === 'T12'), 'T12 fires');
  const late = `I think it is fine.${' '.repeat(70 * 1024)}obviously`;
  assert.deepEqual(check(late), [], 'a phrase after the first 64 KB is not looked at');
  assert.deepEqual(check(`obviously${' '.repeat(70 * 1024)}`).map((h) => h.id), ['T7'], 'one inside it is');
  const mixed = check(`${'!?.'.repeat(30000)} Obviously.`);
  assert.ok(mixed.length >= 1);
});

// ---- the corpus: 60 invented comments with their pinned decision -----------------------------------------------------------

const corpus = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'comment-guard', 'corpus.json'), 'utf8'));

test('corpus: 60 entries, 30 pinned as deny and 30 as allow, ASCII only, every rule covered', () => {
  assert.equal(corpus.length, 60);
  assert.equal(corpus.filter((e) => e.expect === 'deny').length, 30);
  assert.equal(corpus.filter((e) => e.expect === 'allow').length, 30);
  assert.equal(new Set(corpus.map((e) => e.id)).size, 60, 'ids are unique');
  assert.equal(new Set(corpus.map((e) => e.text)).size, 60, 'texts are unique');
  for (const e of corpus) {
    assert.ok(/^[\x20-\x7e\n]+$/.test(e.text), `${e.id}: ASCII only`);
    assert.ok(Array.isArray(e.rules) && ['deny', 'allow'].includes(e.expect), e.id);
  }
  const covered = new Set(corpus.flatMap((e) => e.rules));
  for (const r of RULES) assert.ok(covered.has(r.id), `${r.id} is covered`);
});

test('corpus: check() reports the pinned rule ids for every entry', () => {
  for (const e of corpus) assert.deepEqual(ids(e.text), e.rules, e.id);
});

test('corpus: the decision equals the pinned decision, except the listed body-only entries', () => {
  const only = corpus.filter((e) => e.bodyOnly);
  assert.ok(only.length >= 1 && only.length <= 4, 'a few body-only cases, each with a reason');
  for (const e of only) assert.ok(typeof e.why === 'string' && e.why.length > 20, `${e.id} has a reason`);
  for (const e of corpus) {
    const mine = check(e.text).length ? 'deny' : 'allow';
    if (e.bodyOnly) assert.notEqual(mine, e.expect, `${e.id}: a body-only entry differs by design`);
    else assert.equal(mine, e.expect, e.id);
  }
});
