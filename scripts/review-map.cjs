'use strict';
// review-map.cjs: the deterministic verdict of a review (contract C-3). It reads the finder, critical and verifier reports as files,
// applies the verdict table, prints the verdict, a compact table and, as the LAST line, `VERDICT <word>`. Exit code 0 whatever the
// verdict; anything unreadable or off-grammar ends in BLOCKED with a reason, never in a guess.
//
// A report is a machine-read file with a fixed line grammar (decisions C1-C7). After a BOM and the line ending (LF or CRLF) are
// removed, every line is empty or starts in column 1 with one of these upper-case keywords and one space:
//   finder and critical reports: HEAD, FINDING, VERDICT, DONE        verifier reports: HEAD, VERIFY, EVIDENCE, MISSED, DONE
// Any other line (prose, heading, table, fence, bullet, decoration, lower case) makes the report unusable. Every character of every line
// is printable ASCII (0x20-0x7E) or a tab; a non-ASCII, zero-width or control character, or a lone CR, makes the report unusable.
//   HEAD <40 or 64 lower-case hex>                      exactly once, the first non-empty line; must equal the pinned head
//   FINDING <id> <P0|P1|P2|P3> <loc> [[pre-existing]] <title>
//   VERDICT <ACCEPT|ACCEPT_WITH_NOTES|CHANGES_REQUIRED>  at most once; CHANGES_REQUIRED needs a P0 or P1 FINDING line
//   VERIFY <id> CONFIRMED | NEW | UNVERIFIED | REFUTED <loc> | SEVERITY Px->Py
//   EVIDENCE <loc or none> - <text>
//   MISSED <P0|P1|P2|P3> <loc> <title>
//   DONE <n> or DONE <tab name> <n>                     the last non-empty line; n = FINDING lines, or VERIFY plus MISSED lines
// <loc> is <path>:<line> or <path>:<line>-<line> (path non-empty, no space, no backtick; line >= 1, a range runs upward). An id is
// [A-Za-z0-9._-], 1-32. After the one severity field of a line is removed (FINDING, MISSED, the SEVERITY pair), a P0..P3 token
// ((^|[^A-Za-z0-9])P[0-3](?![0-9])) anywhere else on the line (id, path, tab name, REFUTED or EVIDENCE loc or text, title) makes the
// report unusable. A line of only spaces or tabs is an empty line; trailing spaces and tabs are trimmed before matching.
// Every VERIFY line is followed directly by exactly one EVIDENCE line.
// Rules: C4 any unusable or missing report of any kind is BLOCKED, with a reason naming the file and the first offending line number.
//   C5 VERIFY NEW means the [pre-existing] tag is wrong: the finding counts at its own severity, confirmed. In mr mode a pre-existing
//      P0/P1 that is confirmed, unverified or from the critical reviewer gives at least ACCEPT_WITH_NOTES (reason: pre-existing P0/P1 at <loc>).
//   C6 a verifier MISSED P0 or P1 is BLOCKED.
//   C7 the same path (resolved) given twice is BLOCKED; a verifier file whose VERIFY ids come from more than one finder report, or
//      whose VERIFY ids are all unknown, is unusable; every finder report that holds findings needs exactly one usable verifier file
//      covering all of its findings. A VERIFY row for a critical finding id is ignored with a reason line.
// Usage: review-map.cjs --head <sha> --now <sha> --expect-finders <n> --expect-critical <0|1> [--mode mr|ticket]
//        --finder <file>... [--critical <file>] [--verifier <file>]...   (the file counts must equal the two expect values)
//        [--expect-verifiers <n>] [--changed <path>]... [--simplify <file>]   (1.1.0: a short verifier count, or a file the
//        review changed, is BLOCKED; a finding of the --simplify report counts at P2 at most, and a sim<n> id in any other
//        report is BLOCKED)
//        [--verify each|p0p1]  each (default): one verifier file per finder report, as C7 says. p0p1: one verifier checks only the
//        P0/P1 findings of all finder reports (critical and simplify ones excluded), so the map expects 1 file when there is such a
//        finding and 0 when there is none; a P0/P1 without a row is BLOCKED, a P2/P3 without a row is a note.
const fs = require('node:fs');
const path = require('node:path');

const MAX_BYTES = 2 * 1024 * 1024;
const SEVERITIES = ['P0', 'P1', 'P2', 'P3'];
const VERDICTS = ['ACCEPT', 'ACCEPT_WITH_NOTES', 'CHANGES_REQUIRED', 'BLOCKED'];
const ID = '[A-Za-z0-9._-]{1,32}';
const LOC = '([^\\s\x60]+):(\\d{1,9})(?:-(\\d{1,9}))?';
const FINDING_RE = new RegExp(`^FINDING (${ID}) (P[0-3]) ${LOC} (.+)$`);
const MISSED_RE = new RegExp(`^MISSED (P[0-3]) ${LOC} (.+)$`);
const EVIDENCE_RE = new RegExp(`^EVIDENCE (?:none|${LOC}) - (.+)$`);
const VERIFY_RE = new RegExp(`^VERIFY (${ID}) (CONFIRMED|NEW|UNVERIFIED|REFUTED ${LOC}|SEVERITY (P[0-3])->(P[0-3]))$`);
const HEAD_RE = /^HEAD ([0-9a-f]{40}|[0-9a-f]{64})$/;
const DONE_RE = /^DONE(?: ([A-Za-z0-9._-]+))? (\d{1,6})$/;
const VERDICT_RE = /^VERDICT (ACCEPT|ACCEPT_WITH_NOTES|CHANGES_REQUIRED)$/;
const PRE_TAG = '[pre-existing]';
const SEV_TOKEN = /(^|[^A-Za-z0-9])P[0-3](?![0-9])/;
const FULL_SHA = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
const ALLOWED = {
  finder: new Set(['HEAD', 'FINDING', 'VERDICT', 'DONE']),
  verifier: new Set(['HEAD', 'VERIFY', 'EVIDENCE', 'MISSED', 'DONE']),
};

const clean = (t) => String(t === undefined ? '' : t).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
const clip = (t, n) => (t.length > n ? `${t.slice(0, n - 3)}...` : t);
// A head is a full SHA: 40 or 64 lower-case hex characters, compared as a whole string (no abbreviation, no case folding)
const isSha = (s) => typeof s === 'string' && FULL_SHA.test(s);
const locOf = (p, a, b) => (b ? `${p}:${a}-${b}` : `${p}:${a}`);
const locOk = (a, b) => Number(a) >= 1 && (b === undefined || Number(b) >= Number(a));
// the line without its one severity field (FINDING, MISSED, the SEVERITY pair of a VERIFY); a P0..P3 token left in it is a violation
const outsideField = (kw, line) => {
  if (kw === 'FINDING') return line.replace(/^(FINDING \S+ )P[0-3]/, '$1');
  if (kw === 'MISSED') return line.replace(/^(MISSED )P[0-3]/, '$1');
  if (kw === 'VERIFY') return line.replace(/ SEVERITY P[0-3]->P[0-3]$/, ' SEVERITY');
  return line;
};

// { ok, lines, reason }: the text of one file as lines (BOM and line endings removed), or the reason it cannot be used
function readLines(file) {
  const name = path.basename(String(file));
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return { ok: false, reason: `cannot read ${name}` };
  }
  if (!st.isFile()) return { ok: false, reason: `${name} is not a file` };
  if (st.size > MAX_BYTES) return { ok: false, reason: `${name} is larger than ${MAX_BYTES} bytes` };
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { ok: false, reason: `cannot read ${name}` };
  }
  const parts = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).split('\n');
  // a CR is part of a line ending only right before an LF; any other CR stays in the line and fails the character check
  const lines = parts.map((l, i) => (i < parts.length - 1 && l.endsWith('\r') ? l.slice(0, -1) : l));
  return { ok: true, lines };
}

// One report of any kind -> { name, ok, reason, head, findings | rows + missed }.
// kind is 'finder' (also the critical reviewer) or 'verifier'. The reason names the file and the first offending line number.
function parseReport(file, kind, pinned, critical) {
  const name = path.basename(String(file));
  const verifier = kind === 'verifier';
  const out = { name, ok: false, reason: '', findings: [], rows: [], missed: [] };
  const r = readLines(file);
  if (!r.ok) {
    out.reason = r.reason;
    return out;
  }
  const fail = (n, why) => {
    out.reason = `${name}: line ${n}: ${why}`;
    return out;
  };
  const allowed = ALLOWED[kind];
  let heads = 0;
  let first = true;
  let lastNonEmpty = 0;
  let doneLine = 0;
  let done = null;
  let verdict = null;
  let pending = 0; // the line number of a VERIFY line still waiting for its EVIDENCE line
  let found = 0;
  const seenRows = new Map();
  for (let i = 0; i < r.lines.length; i++) {
    const raw = r.lines[i];
    const n = i + 1;
    if (/[^\t\x20-\x7e]/.test(raw)) return fail(n, 'a character that is not printable ASCII or a tab');
    const line = raw.replace(/[ \t]+$/, ''); // trailing spaces and tabs are trimmed; a line of only blanks is empty
    if (line === '') {
      if (pending) return fail(pending, 'a VERIFY line not followed directly by an EVIDENCE line');
      continue;
    }
    lastNonEmpty = n;
    if (done) return fail(n, 'a line after the DONE line');
    const sp = line.indexOf(' ');
    const kw = sp > 0 ? line.slice(0, sp) : '';
    if (!allowed.has(kw)) return fail(n, `not a ${[...allowed].join(', ')} line`);
    if (first && kw !== 'HEAD') return fail(n, 'the first non-empty line must be the HEAD line');
    first = false;
    if (SEV_TOKEN.test(outsideField(kw, line))) return fail(n, 'a P0..P3 token outside its severity field');
    if (pending && kw !== 'EVIDENCE') return fail(pending, 'a VERIFY line not followed directly by an EVIDENCE line');
    if (kw === 'HEAD') {
      const m = HEAD_RE.exec(line);
      if (!m) return fail(n, 'a HEAD line must be HEAD and 40 or 64 lower-case hex characters');
      if (++heads > 1) return fail(n, 'a second HEAD line');
      if (isSha(pinned) && m[1] !== pinned) return fail(n, 'the HEAD line names another head than the pinned one');
    } else if (kw === 'FINDING') {
      const m = FINDING_RE.exec(line);
      if (!m || !locOk(m[4], m[5])) return fail(n, 'a FINDING line that does not parse');
      let title = m[6];
      const pre = title.startsWith(`${PRE_TAG} `);
      if (pre) title = title.slice(PRE_TAG.length + 1);
      if (title === PRE_TAG || !title.trim()) return fail(n, 'a FINDING line with no title');
      out.findings.push({ id: m[1], sev: m[2], loc: locOf(m[3], m[4], m[5]), title: title.replace(/\|/g, '/'), pre, critical, line: n });
      found++;
    } else if (kw === 'VERDICT') {
      const m = VERDICT_RE.exec(line);
      if (!m) return fail(n, 'a VERDICT line that does not parse');
      if (verdict) return fail(n, 'a second VERDICT line');
      verdict = { word: m[1], line: n };
    } else if (kw === 'VERIFY') {
      const m = VERIFY_RE.exec(line);
      if (!m) return fail(n, 'a VERIFY line that does not parse');
      let row;
      if (m[3]) {
        if (!locOk(m[4], m[5])) return fail(n, 'a VERIFY line that does not parse');
        row = { v: 'REFUTED', where: locOf(m[3], m[4], m[5]) };
      } else if (m[6]) row = { v: 'SEVERITY', from: m[6], to: m[7] };
      else row = { v: m[2] };
      const prev = seenRows.get(m[1]);
      if (prev && JSON.stringify(prev) !== JSON.stringify(row)) return fail(n, 'two different verdicts for one id');
      seenRows.set(m[1], row);
      out.rows.push({ id: m[1], row, line: n });
      pending = n;
      found++;
    } else if (kw === 'EVIDENCE') {
      const m = EVIDENCE_RE.exec(line);
      if (!m || (m[1] !== undefined && !locOk(m[2], m[3]))) return fail(n, 'an EVIDENCE line that does not parse');
      if (!pending) return fail(n, 'an EVIDENCE line that does not directly follow a VERIFY line');
      pending = 0;
    } else if (kw === 'MISSED') {
      const m = MISSED_RE.exec(line);
      if (!m || !locOk(m[3], m[4])) return fail(n, 'a MISSED line that does not parse');
      out.missed.push({ sev: m[1], loc: locOf(m[2], m[3], m[4]), title: clean(m[5]).replace(/\|/g, '/'), line: n });
      found++;
    } else {
      const m = DONE_RE.exec(line);
      if (!m) return fail(n, 'a DONE line must be DONE <n> or DONE <tab name> <n>');
      done = m;
      doneLine = n;
    }
  }
  if (!lastNonEmpty) return fail(1, 'the report is empty');
  if (!heads) return fail(1, 'no HEAD line');
  if (!done) return fail(lastNonEmpty, 'the last non-empty line must be a DONE line');
  if (Number(done[2]) !== found) return fail(doneLine, `DONE says ${Number(done[2])} but the report holds ${found} ${verifier ? 'VERIFY and MISSED' : 'FINDING'} line(s)`);
  if (verdict && verdict.word === 'CHANGES_REQUIRED' && !out.findings.some((f) => f.sev === 'P0' || f.sev === 'P1')) {
    return fail(verdict.line, 'VERDICT CHANGES_REQUIRED without a P0 or P1 FINDING line');
  }
  out.ok = true;
  return out;
}

// The real path of a file given on the command line, for the "same file twice" check (the resolved path when it cannot be resolved)
function realOf(file) {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return path.resolve(String(file));
  }
}

// opts: { head, now, mode, verify, finders: [file], simplify: [file], critical: [file], verifier: file or [file] }
// -> { verdict, reasons: [string], rows: [{ id, sev, final, loc, state, title }], missed, counts }
function mapReview(opts = {}) {
  const mode = opts.mode === 'ticket' ? 'ticket' : 'mr';
  const p0p1 = opts.verify === 'p0p1';
  // 1.1.0: the report of the simplify runner is a finder report given with --simplify; its findings are capped at P2
  const simplifyFiles = opts.simplify || [];
  const finderFiles = [...(opts.finders || []), ...simplifyFiles];
  const fromSimplify = (i) => i >= finderFiles.length - simplifyFiles.length;
  const criticalFiles = opts.critical || [];
  const verifierFiles = opts.verifier === undefined ? [] : Array.isArray(opts.verifier) ? opts.verifier : [opts.verifier];
  const counts = { confirmed: 0, refuted: 0, unverified: 0, pre: 0 };
  const blocked = (reasons) => ({ verdict: 'BLOCKED', reasons, rows: [], missed: [], counts });
  const reasons = [];

  // C7: the same path twice (resolved), across every kind of report
  const reals = new Map();
  for (const f of [...finderFiles, ...criticalFiles, ...verifierFiles]) {
    const key = realOf(f);
    if (reals.has(key)) reasons.push(`the same file is given twice: ${path.basename(String(f))}`);
    reals.set(key, true);
  }
  // D2: the two counts the lead expects must be given and must match the files given
  const eF = opts.expectFinders;
  const eC = opts.expectCritical;
  if (!Number.isInteger(eF) || eF < 1 || (eC !== 0 && eC !== 1)) reasons.push('--expect-finders (>= 1) and --expect-critical (0 or 1) are required');
  else {
    if (finderFiles.length !== eF) reasons.push(`${finderFiles.length} finder file(s) given, ${eF} expected`);
    if (criticalFiles.length !== eC) reasons.push(`${criticalFiles.length} critical file(s) given, ${eC} expected`);
  }
  // 1.1.0: every finder report gets a verifier file, also an empty one; when the lead names the count, a short count is BLOCKED
  const eV = opts.expectVerifiers;
  if (!p0p1 && eV !== undefined && verifierFiles.length !== eV) reasons.push(`${verifierFiles.length} verifier file(s) given, ${eV} expected`);
  // 1.1.0: report-only is checked, not trusted: a file the review changed (git status before and after) is BLOCKED
  for (const c of opts.changed || []) reasons.push(`the review changed ${clip(clean(c), 120)}: report-only was broken`);
  const finders = finderFiles.map((f) => parseReport(f, 'finder', opts.head, false));
  const critics = criticalFiles.map((f) => parseReport(f, 'finder', opts.head, true));
  const verifiers = verifierFiles.map((f) => parseReport(f, 'verifier', opts.head, false));
  const all = [...finders, ...critics];
  if (!all.length) reasons.push('no finder report was given');
  for (const x of [...all, ...verifiers]) if (!x.ok) reasons.push(x.reason);
  if (!isSha(opts.head) || !isSha(opts.now)) reasons.push('the pinned head and the current head must both be given as full lower-case SHAs');
  else if (opts.head !== opts.now) reasons.push('the head moved since the review was pinned');
  const owner = new Map(); // finding id -> index of its finder report (critical findings: -1)
  const seen = new Set();
  all.forEach((rep, i) => {
    const simRep = i < finders.length && fromSimplify(i);
    for (const f of rep.findings) {
      // the cap follows the file a finding came from, never its id: a sim id in any other report is BLOCKED
      if (simRep) f.simplify = true;
      else if (/^sim[0-9]/i.test(f.id)) reasons.push(`${rep.name}: the finding id ${f.id} uses the simplify prefix outside the --simplify report`);
      if (seen.has(f.id)) reasons.push(`the finding id ${f.id} is used twice`);
      seen.add(f.id);
      owner.set(f.id, i < finders.length ? i : -1);
    }
  });
  // C7: a verifier file whose ids come from more than one finder report is unusable; every finder report with findings needs exactly
  // one usable verifier file that has a row for each of its findings
  const covers = finders.map(() => []);
  for (const v of verifiers) {
    if (!v.ok) continue;
    if (v.rows.length && v.rows.every((x) => !owner.has(x.id))) {
      v.ok = false;
      reasons.push(`${v.name}: line ${v.rows[0].line}: every VERIFY id is unknown to the finders`);
      continue;
    }
    const reps = new Set();
    for (const { id, line } of v.rows) {
      const o = owner.get(id);
      if (o === undefined || o < 0) continue;
      if (!p0p1 && !reps.has(o) && reps.size) {
        v.ok = false;
        reasons.push(`${v.name}: line ${line}: VERIFY ids from more than one finder report`);
        break;
      }
      reps.add(o);
    }
    if (v.ok) for (const o of reps) covers[o].push(v);
  }
  if (p0p1) {
    // the findings the lead had to send: P0/P1 of a finder report; a simplify finding is P2 at most, a critical one is confirmed
    const due = finders.flatMap((rep, i) => (fromSimplify(i) ? [] : rep.findings.filter((f) => f.sev === 'P0' || f.sev === 'P1')));
    const want = due.length ? 1 : 0;
    if (finders.every((rep) => rep.ok)) {
      if (verifierFiles.length !== want) reasons.push(`${verifierFiles.length} verifier file(s) given, ${want} expected (verify p0p1)`);
      if (eV !== undefined && eV !== want) reasons.push(`--expect-verifiers is ${eV}, ${want} expected (verify p0p1)`);
    }
    if (verifiers.length === 1 && verifiers[0].ok) {
      const have = new Set(verifiers[0].rows.map((x) => x.id));
      for (const f of due) if (!have.has(f.id)) reasons.push(`${verifiers[0].name} has no VERIFY row for ${f.id}`);
    }
  } else finders.forEach((rep, i) => {
    if (!rep.ok || !rep.findings.length) return;
    if (covers[i].length !== 1) {
      reasons.push(`${rep.name} holds findings and needs exactly one usable verifier file, found ${covers[i].length}`);
      return;
    }
    const have = new Set(covers[i][0].rows.map((x) => x.id));
    for (const f of rep.findings) if (!have.has(f.id)) reasons.push(`${covers[i][0].name} has no VERIFY row for ${f.id}`);
  });
  if (reasons.length) return blocked(reasons);

  const vrows = new Map();
  for (const v of verifiers) for (const { id, row } of v.rows) if (!vrows.has(id)) vrows.set(id, row);
  const missed = verifiers.flatMap((v) => v.missed);
  for (const id of vrows.keys()) {
    if (!owner.has(id)) reasons.push(`verifier row for ${id} ignored: no finder reported that id`);
    else if (owner.get(id) < 0) reasons.push(`verifier row for ${id} ignored: it is a critical reviewer finding`);
  }

  const rows = [];
  let unverifiedBig = false;
  let unverifiedSmall = 0;
  let notSent = 0; // verify p0p1: counted P2/P3 findings without a row
  let confirmedBig = false;
  let confirmedAny = false;
  let preNote = false;
  // 1.1.0: a finding of the --simplify report is a suggestion: it counts at P2 at most, never as P0 or P1
  const capSim = (f, s) => (f.simplify && (s === 'P0' || s === 'P1') ? 'P2' : s);
  for (const f0 of all.flatMap((x) => x.findings)) {
    const f = capSim(f0, f0.sev) !== f0.sev ? { ...f0, sev: 'P2', given: f0.sev } : f0;
    if (f.given) reasons.push(`${f.id} is a simplify finding given as ${f.given}: counted at P2`);
    const row = { id: f.id, sev: f.sev, final: f.sev, loc: f.loc, state: '', title: f.title };
    let asPre = f.pre;
    if (f.critical) row.state = 'confirmed (critical reviewer)';
    else {
      const v = vrows.get(f.id);
      if (!v) row.state = 'UNVERIFIED (not sent: verify p0p1)'; // only p0p1 gets here without a row
      else if (v.v === 'CONFIRMED') row.state = 'confirmed';
      else if (v.v === 'NEW') {
        row.state = f.pre ? 'confirmed (tag refuted: new)' : 'confirmed';
        asPre = false;
      } else if (v.v === 'REFUTED') row.state = `refuted at ${v.where}`;
      else if (v.v === 'SEVERITY') {
        if (v.from !== (f.given || f.sev)) row.state = `UNVERIFIED (verifier names ${v.from}, finder said ${f.given || f.sev})`;
        else {
          row.final = capSim(f, v.to);
          row.state = `confirmed at ${row.final}`;
        }
      } else row.state = 'UNVERIFIED';
    }
    const counted = !(asPre && mode === 'mr');
    if (asPre) row.state += mode === 'mr' ? ' [pre-existing, not counted]' : ' [pre-existing]';
    const isConfirmed = row.state.startsWith('confirmed');
    const isRefuted = row.state.startsWith('refuted');
    if (!counted) counts.pre++;
    else if (isConfirmed) counts.confirmed++;
    else if (isRefuted) counts.refuted++;
    else counts.unverified++;
    const big = (s) => s === 'P0' || s === 'P1';
    // C5: a pre-existing P0/P1 of a merge request is not counted, but it is not silent unless it was refuted
    if (!counted && !isRefuted && (big(f.sev) || big(row.final))) {
      reasons.push(`pre-existing P0/P1 at ${f.loc}`);
      preNote = true;
    }
    if (counted) {
      if (!isConfirmed && !isRefuted) {
        if (big(f.sev)) unverifiedBig = true; // judged by the severity the finder gave
        else if (!vrows.has(f.id)) notSent++;
        else unverifiedSmall++;
      }
      if (isConfirmed) {
        confirmedAny = true;
        if (big(row.final)) confirmedBig = true;
      }
    }
    rows.push(row);
  }
  let isBlocked = false;
  if (unverifiedBig) {
    isBlocked = true;
    reasons.push('a P0 or P1 finding is unverified: verification is incomplete');
  }
  // C6: a P0 or P1 the verifier says the finders missed
  for (const m of missed) {
    if (m.sev !== 'P0' && m.sev !== 'P1') continue;
    isBlocked = true;
    reasons.push(`verifier reported a missed P0/P1 at ${m.loc}`);
  }
  let verdict;
  if (isBlocked) verdict = 'BLOCKED';
  else if (confirmedBig) verdict = 'CHANGES_REQUIRED';
  else if (confirmedAny) verdict = 'ACCEPT_WITH_NOTES';
  else verdict = 'ACCEPT';
  if (unverifiedSmall) {
    reasons.push(`${unverifiedSmall} P2/P3 finding(s) left unverified`);
    if (verdict === 'ACCEPT') verdict = 'ACCEPT_WITH_NOTES';
  }
  if (notSent) {
    reasons.push(`verify p0p1: ${notSent} P2/P3 finding(s) not sent to the verifier`);
    if (verdict === 'ACCEPT') verdict = 'ACCEPT_WITH_NOTES';
  }
  if (preNote && verdict === 'ACCEPT') verdict = 'ACCEPT_WITH_NOTES';
  return { verdict, reasons, rows, missed, counts };
}

// kept for callers that read one report: the finder (or critical) and verifier parsers
const parseFinder = (file, critical, head) => parseReport(file, 'finder', head, Boolean(critical));
const parseVerifier = (file, head) => parseReport(file, 'verifier', head, false);

function render(res, head) {
  const out = [];
  const c = res.counts;
  out.push(`head: ${isSha(head) ? head.trim().toLowerCase().slice(0, 12) : 'unknown'}`);
  out.push(`findings: ${res.rows.length} (confirmed ${c.confirmed}, refuted ${c.refuted}, unverified ${c.unverified}, pre-existing not counted ${c.pre})`);
  for (const r of res.reasons) out.push(`reason: ${clip(clean(r), 200)}`);
  if (res.rows.length) {
    out.push('id | sev | where | state | title');
    for (const r of res.rows) out.push(`${r.id} | ${r.final === r.sev ? r.sev : `${r.sev}->${r.final}`} | ${r.loc.replace(/\|/g, '/')} | ${r.state} | ${clip(r.title, 80)}`);
  }
  if (res.missed.length) {
    out.push(`missed by the finders, listed by the verifier, not counted: ${res.missed.length}`);
    for (const m of res.missed) out.push(`missed | ${m.sev} | ${m.loc.replace(/\|/g, '/')} | ${clip(m.title, 80)}`);
  }
  out.push(`VERDICT ${res.verdict}`);
  return out.join('\n');
}

const HELP =
  'review-map.cjs --head <sha> --now <sha> --expect-finders <n> --expect-critical <0|1> [--mode mr|ticket] --finder <file>... ' +
  '[--simplify <file>] [--critical <file>] [--verifier <file>]... [--verify each|p0p1]: ' +
  'maps finder, critical and verifier report files to the review verdict (ACCEPT, ACCEPT_WITH_NOTES, CHANGES_REQUIRED, BLOCKED) and prints ' +
  'the verdict, a compact table and, as the last line, VERDICT <word>. Exit 0 always; an unusable or missing report gives BLOCKED with a ' +
  'reason that names the file and the first offending line number. --head is the pinned head SHA, --now the head SHA read again just before ' +
  'mapping; both are full 40 or 64 lower-case hex characters and are compared as whole strings (different or short = BLOCKED). ' +
  '--expect-finders <n> (n >= 1) and --expect-critical <0|1> are required: the number of --finder files must equal n and of --critical ' +
  'files the given 0 or 1, else BLOCKED. --finder, --critical and --verifier may repeat; the same path twice = BLOCKED. ' +
  '--expect-verifiers <n>: the number of --verifier files must equal n, else BLOCKED. --changed <path> (repeatable): a file the review ' +
  'changed, from git status before and after; any one = BLOCKED. --simplify <file>: the report of the simplify runner, a finder ' +
  'report counted in --expect-finders; its findings count at P2 at most, with a reason line, so they never give CHANGES_REQUIRED. ' +
  'An id that starts with sim and a digit in any other report = BLOCKED. ' +
  '-h and --help are accepted only as the single argument. ' +
  '--verify each (default): the verifier rules below. --verify p0p1: one verifier file checks only the P0 and P1 findings of all finder reports ' +
  '(not the critical or simplify ones): 1 file is expected when there is such a finding and 0 when there is none, else BLOCKED; its ids may come ' +
  'from several reports; a P0 or P1 without a VERIFY row is BLOCKED; a P2 or P3 without one is left unverified (ACCEPT_WITH_NOTES, reason line). ' +
  'A report is a machine-read file with a strict line grammar. After a BOM and the line ending (LF or CRLF), every line is empty or starts in ' +
  'column 1 with an upper-case keyword and one space (a line of only spaces or tabs is empty; trailing spaces and tabs are trimmed): finder and critical reports use HEAD, FINDING, VERDICT, DONE; verifier reports use HEAD, ' +
  'VERIFY, EVIDENCE, MISSED, DONE. Any other line (prose, heading, table, fence, bullet, decoration, lower case) makes the report unusable, ' +
  'and so does any character that is not printable ASCII (0x20-0x7E) or a tab, or a lone CR. Lines: ' +
  'HEAD <40 or 64 lower-case hex> (once, the first non-empty line, must equal --head); ' +
  'FINDING <id> <P0|P1|P2|P3> <loc> [[pre-existing]] <title>; VERDICT <ACCEPT|ACCEPT_WITH_NOTES|CHANGES_REQUIRED> (at most once, before DONE; ' +
  'CHANGES_REQUIRED needs a P0 or P1 FINDING line); VERIFY <id> CONFIRMED | NEW | UNVERIFIED | REFUTED <loc> | SEVERITY Px->Py; ' +
  'EVIDENCE <loc or none> - <text>; MISSED <P0|P1|P2|P3> <loc> <title>; DONE <n> or DONE <tab name> <n> as the last non-empty line ' +
  '(n = FINDING lines, or VERIFY plus MISSED lines). <loc> is <path>:<line> or <path>:<line>-<line> (path without space or backtick, line >= 1); ' +
  'a range runs upward; an id is [A-Za-z0-9._-], 1 to 32 characters. After the one severity field of a line (FINDING, MISSED, the SEVERITY ' +
  'pair) is removed, a token P0 to P3 anywhere else on the line (id, path, tab name, REFUTED or EVIDENCE loc or text, title) makes the ' +
  'report unusable. Every VERIFY line is followed directly by exactly one EVIDENCE line. VERIFY NEW says the pre-existing tag is wrong: the finding counts at its own severity, confirmed (state: confirmed (tag ' +
  'refuted: new)). Critical-reviewer findings count as confirmed; every other finding needs a row of a verifier. Every finder report that holds ' +
  'findings needs exactly one usable verifier file with a row for each of its findings; a verifier file whose VERIFY ids come from more than ' +
  'one finder report, or are all unknown, is unusable; a VERIFY row for a critical finding id is ignored with a reason line; a verifier row for an id no finder reported is ignored with a reason line. ' +
  'Order: any unusable or missing report, a moved head, a missing verifier file = BLOCKED; a P0 or P1 unverified = BLOCKED; a verifier MISSED P0 or ' +
  'P1 = BLOCKED; confirmed P0 or P1 = CHANGES_REQUIRED; only P2 or P3 confirmed = ACCEPT_WITH_NOTES; nothing confirmed = ACCEPT, but P2 or P3 ' +
  'findings left unverified, or a pre-existing P0 or P1 (any verdict but refuted, judged by the finder severity) in mr mode, make it ' +
  'ACCEPT_WITH_NOTES with a reason line. --mode mr (default): pre-existing findings are listed and not counted; --mode ticket: they count.';

// -> { opts } or { error }
function parseArgs(argv) {
  const opts = { finders: [], critical: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('-')) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--head') opts.head = val();
    else if (a === '--now') opts.now = val();
    else if (a === '--mode') opts.mode = val();
    else if (a === '--verify') opts.verify = val();
    else if (a === '--expect-finders') {
      const v = val();
      if (!/^[0-9]{1,6}$/.test(v) || Number(v) < 1) throw new Error('--expect-finders must be a whole number of at least 1');
      opts.expectFinders = Number(v);
    } else if (a === '--expect-verifiers') {
      const v = val();
      if (!/^[0-9]{1,6}$/.test(v)) throw new Error('--expect-verifiers must be a whole number');
      opts.expectVerifiers = Number(v);
    } else if (a === '--changed') (opts.changed = opts.changed || []).push(val());
    else if (a === '--expect-critical') {
      const v = val();
      if (v !== '0' && v !== '1') throw new Error('--expect-critical must be 0 or 1');
      opts.expectCritical = Number(v);
    }
    else if (a === '--finder') opts.finders.push(val());
    else if (a === '--simplify') (opts.simplify = opts.simplify || []).push(val());
    else if (a === '--critical') opts.critical.push(val());
    else if (a === '--verifier') (opts.verifier = opts.verifier || []).push(val());
    else throw new Error(`unknown argument ${clip(clean(a), 40)}`);
  }
  if (opts.mode !== undefined && !['mr', 'ticket'].includes(opts.mode)) throw new Error('--mode must be mr or ticket');
  if (opts.verify !== undefined && !['each', 'p0p1'].includes(opts.verify)) throw new Error('--verify must be each or p0p1');
  if (opts.expectFinders === undefined || opts.expectCritical === undefined) throw new Error('--expect-finders and --expect-critical are required');
  return { opts };
}

module.exports = { mapReview, parseFinder, parseVerifier, render, parseArgs, VERDICTS, SEVERITIES };

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    console.log(HELP);
    process.exit(0);
  }
  let text;
  try {
    const { opts } = parseArgs(argv);
    text = render(mapReview(opts), opts.head);
  } catch (e) {
    text = render({ verdict: 'BLOCKED', reasons: [clean(e.message)], rows: [], missed: [], counts: { confirmed: 0, refuted: 0, unverified: 0, pre: 0 } });
  }
  console.log(text);
  process.exit(0);
}
