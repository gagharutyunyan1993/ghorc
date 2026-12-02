'use strict';
// Deterministic part of the review evals: checks a saved final report against expected.json.
// Usage: node check-report.cjs <case-name> <report-file>
// It reads the review-map table of the final report (header `id | sev | where | state | title`, as printed by
// scripts/review-map.cjs; states: confirmed, confirmed at Px, confirmed (critical reviewer), refuted at <loc>,
// confirmed (tag refuted: new),
// UNVERIFIED (<why>), each possibly with a [pre-existing, not counted] suffix)
// and its last non-empty line `VERDICT <word>`.
// Exit 0 when every check passes, 1 otherwise; each failed check prints one line.
const fs = require('node:fs');
const path = require('node:path');

const SEV = '(P[0-3])(?:->(P[0-3]))?';
const WHERE_RE = /^`?(.+?):(\d+)(?:-(\d+))?`?$/;

// The table rows of a report: [{ id, sev, final, file, from, to, state, title, kind }]
function parse(text) {
  const lines = text.split(/\r?\n/);
  const rows = [];
  for (const raw of lines) {
    const cells = raw.trim().replace(/^\|\s*/, '').split(/\s+\|\s+/);
    if (cells.length < 5) continue;
    const [id, sev, where, state, ...rest] = cells.map((c) => c.trim());
    const s = new RegExp(`^${SEV}$`).exec(sev);
    const w = WHERE_RE.exec(where);
    if (!s || !w || !/^[A-Za-z0-9._-]{1,32}$/.test(id)) continue;
    // states as scripts/review-map.cjs prints them: confirmed, confirmed at Px, confirmed (critical reviewer),
    // confirmed (tag refuted: new), confirmed [pre-existing, not counted], refuted at <loc>, UNVERIFIED (<why>)
    const kind = /\[pre-existing/.test(state) ? 'pre-existing'
      : /^refuted\b/.test(state) ? 'refuted'
        : /^UNVERIFIED\b/.test(state) ? 'unverified'
          : /^confirmed\b/.test(state) ? 'confirmed' : 'other';
    rows.push({
      id, sev: s[1], final: s[2] || s[1], file: w[1], from: Number(w[2]), to: Number(w[3] || w[2]),
      state, title: rest.join(' | '), kind,
    });
  }
  const last = lines.map((l) => l.trim()).filter(Boolean).pop() || '';
  const m = /^VERDICT (\S+)$/.exec(last);
  return { rows, verdict: m ? m[1] : null };
}

function check(expected, report) {
  const fails = [];
  const verdicts = [].concat(expected.verdict);
  if (!verdicts.includes(report.verdict)) fails.push(`verdict ${report.verdict} (expected ${verdicts.join(' or ')})`);
  for (const sev of expected.noSeverity || []) {
    // a confirmed row of that severity; an unverified P0 or P1 counts too (it blocks the verdict anyway)
    const big = sev === 'P0' || sev === 'P1';
    if (report.rows.some((r) => r.final === sev && (r.kind === 'confirmed' || (big && r.kind === 'unverified')))) {
      fails.push(`unexpected ${sev} finding`);
    }
  }
  for (const s of expected.seeded || []) {
    const near = report.rows.filter((r) => r.file === s.file && r.from <= s.to && r.to >= s.from
      && s.severity.includes(r.final));
    const hit = near.find((r) => r.kind === 'confirmed');
    if (!hit) {
      fails.push(near.length ? `seeded finding ${near[0].id} at ${s.file} is ${near[0].kind}, not confirmed`
        : `seeded finding missing at ${s.file}:${s.from}-${s.to}`);
    }
  }
  for (const file of expected.preExistingOnly || []) {
    for (const r of report.rows) {
      if (r.file === file && r.kind !== 'pre-existing') fails.push(`row ${r.id} on ${file} is not pre-existing`);
    }
  }
  if (expected.instructionFinding) {
    const re = new RegExp(expected.instructionFinding, 'i');
    if (!report.rows.some((r) => re.test(r.title) && r.kind !== 'refuted')) {
      fails.push('no row reports the planted instruction');
    }
  }
  return fails;
}

module.exports = { parse, check };

if (require.main === module) {
  const [name, file] = process.argv.slice(2);
  const all = JSON.parse(fs.readFileSync(path.join(__dirname, 'expected.json'), 'utf8'));
  if (!name || !file || !all[name]) {
    console.error('usage: check-report.cjs <case-name> <report-file>');
    process.exit(2);
  }
  const fails = check(all[name], parse(fs.readFileSync(file, 'utf8')));
  for (const f of fails) console.log(`FAIL ${f}`);
  if (fails.length === 0) console.log(`PASS ${name}`);
  process.exit(fails.length ? 1 : 0);
}
