'use strict';
// The mechanical part of the comment-tone rules: phrases and limits that a regular expression can check. Pure and
// synchronous, no I/O and no requires, because the comment guard loads it on the way to every comment it checks.
//
// check(text, { phrasesOnly }) -> [{ id, label, quote }], empty when the text is clean. Fenced code (``` and ~~~) and inline code
// spans are cut out first, so a quoted phrase inside code is not a violation. Every phrase rule is case-insensitive. One entry per
// rule at most; a text can break several rules at once. phrasesOnly applies T1..T11 and never the length and hedge rules T12..T14,
// for a text that is not the comment itself (a command line that stands in for a body the guard cannot read).
// Only the first 64 KB of a text is looked at: T12 fires far below that.
//
// What no pattern can judge stays with the skill: a concrete file:line, the hedge on the interpretation, an open-question
// close, one point per comment, the language.

const RULES = [
  { id: 'T1', label: 'instruction to the author ("please" + verb)' },
  { id: 'T2', label: 'direct request to the author ("please")' },
  { id: 'T3', label: '"in fairness"' },
  { id: 'T4', label: 'verdict wording ("this is wrong / broken / a bug")' },
  { id: 'T5', label: 'absolute wording ("this never / this always")' },
  { id: 'T6', label: 'instruction to the author ("you should / must ...")' },
  { id: 'T7', label: '"obviously"' },
  { id: 'T8', label: '"clearly wrong / broken"' },
  { id: 'T9', label: 'investigation narration ("I verified / I checked all ...")' },
  { id: 'T10', label: 'investigation narration ("after checking ...")' },
  { id: 'T11', label: 'numbered checklist (two or more numbered lines)' },
  { id: 'T12', label: 'too long (over 1200 characters)' },
  { id: 'T13', label: 'too long (over 6 sentences)' },
  { id: 'T14', label: 'no hedge on the interpretation (over 160 characters)' },
];
const LABEL = Object.fromEntries(RULES.map((r) => [r.id, r.label]));

// The phrase rules in the order of the ids. T2 (a bare "please") is dropped when T1 (please + verb) fired.
const PHRASES = [
  ['T1', /\bplease\s+(verify|check|make\s+sure|ensure|fix|confirm|double[- ]check|update|add|remove|use)\b/i],
  ['T2', /\bplease\b/i],
  ['T3', /\bin\s+fairness\b/i],
  ['T4', /\bthis\s+is\s+(wrong|incorrect|broken|a\s+bug|not\s+right)\b/i],
  ['T5', /\bthis\s+(never|always)\b/i],
  ['T6', /\b(you\s+(should|need\s+to|must|have\s+to)|must\s+be\s+fixed|needs?\s+to\s+be\s+fixed)\b/i],
  ['T7', /\bobviously\b/i],
  ['T8', /\bclearly\s+(wrong|broken|a\s+bug|incorrect)\b/i],
  ['T9', /\bI\s+(verified|double[- ]checked|went\s+through|grepped|searched\s+(for|the|all|through|every)|checked\s+(all|every|each|\d+))\b/i],
  ['T10', /\bafter\s+(checking|tracing|reviewing|going\s+through|grepping)\b/i],
];

// Any one of these in the text counts as a hedge. Deliberately permissive, as the rule it carries is.
const HEDGE =
  /\b(I\s+think|I\s+believe|it\s+looks\s+like|looks\s+like|looks\s+to\s+me|seems?\b|seemingly|I\s+may\s+be|I\s+might\s+be|I\s+could\s+be|I'?m\s+not\s+sure|less\s+sure|not\s+(entirely\s+)?sure|if\s+that'?s\s+right|if\s+I'?ve\s+read|if\s+I\s+read|if\s+I'?m\s+reading|deliberate\?|intentional\?|on\s+purpose\?|unconfirmed|I'd\s|I\s+would|\bmay\s|\bmight\s|perhaps|possibly|could\s+(this|it|that|we|you)|as\s+far\s+as\s+I|by\s+my\s+(arithmetic|reading|count))/i;

const MAX_CHARS = 1200;
const MAX_SENTENCES = 6;
const HEDGE_FROM = 160;
const MAX_TEXT = 64 * 1024;

function stripCode(s) {
  return s
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`[^`\n]*`/g, ' ');
}

const short = (s) => (s.length > 80 ? `${s.slice(0, 77)}...` : s);

function check(text, opts) {
  if (typeof text !== 'string' || !text) return [];
  const plain = stripCode(text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text);
  const hits = [];
  const add = (id, quote) => hits.push({ id, label: LABEL[id], quote });
  const fired = new Set();
  for (const [id, re] of PHRASES) {
    const m = re.exec(plain);
    if (!m) continue;
    if (id === 'T2' && fired.has('T1')) continue;
    fired.add(id);
    add(id, m[0]);
  }
  const numbered = plain.split('\n').filter((l) => /^\s*\d+[.)]\s/.test(l));
  if (numbered.length >= 2) add('T11', short(numbered[0].trim()));
  if (opts && opts.phrasesOnly) return hits;

  const compact = plain.replace(/\s+/g, ' ').trim();
  if (compact.length > MAX_CHARS) add('T12', `${compact.length} characters`);
  // a run of terminators counts once: collapse it in one linear pass first, because a split on the run itself retries from every
  // position of a long run of dots
  const sentences = compact.replace(/[.!?]+/g, '.').split(/\.(?:\s|$)/).filter((s) => s.trim().length > 2).length;
  if (sentences > MAX_SENTENCES) add('T13', `${sentences} sentences`);
  if (compact.length > HEDGE_FROM && !HEDGE.test(compact)) add('T14', `${compact.length} characters, no hedge`);
  return hits;
}

module.exports = { check, RULES };
