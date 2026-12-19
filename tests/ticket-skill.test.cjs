'use strict';
// Static checks of skills/ticket and evals/ticket: listing size, stage docs, contract strings, line width, ASCII,
// agent calls that name their type and model, no pinned model versions, the eval layout.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { frontmatter } = require('../scripts/check-skills.cjs');

const ROOT = path.join(__dirname, '..');
const SKILL = path.join(ROOT, 'skills', 'ticket');
const EVALS = path.join(ROOT, 'evals', 'ticket');
const STAGES = ['01-spec', '02-plan', '03-tasks', '04-analyze', '05-implement', '06-review', '07-update', '08-deliver'];
const read = (p) => fs.readFileSync(p, 'utf8');

function allFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory()
    ? allFiles(path.join(dir, d.name)) : [path.join(dir, d.name)]));
}
const skillFiles = () => allFiles(SKILL);

test('SKILL.md: frontmatter, description cap, model-invocable, line cap', () => {
  const text = read(path.join(SKILL, 'SKILL.md'));
  const fm = frontmatter(text);
  assert.equal(fm.name, 'ticket');
  assert.ok(fm.description.length > 0 && fm.description.length <= 300, `description is ${fm.description.length}`);
  assert.notEqual(fm['disable-model-invocation'], 'true');
  assert.ok(fm['argument-hint'].includes('--resume <slug>'));
  assert.ok(text.replace(/\n$/, '').split('\n').length <= 300);
});

test('the eight stage docs and two references exist, and SKILL.md points at them', () => {
  const skill = read(path.join(SKILL, 'SKILL.md'));
  for (const s of STAGES) assert.ok(fs.existsSync(path.join(SKILL, 'stages', `${s}.md`)), s);
  for (const r of ['state', 'profile-template']) assert.ok(fs.existsSync(path.join(SKILL, 'references', `${r}.md`)), r);
  assert.match(skill, /stages\/01-spec\.md/);
  assert.match(skill, /stages\/08-deliver\.md/);
  assert.match(skill, /references\/state\.md/);
  assert.match(skill, /references\/profile-template\.md/);
  assert.equal(skillFiles().filter((f) => f.includes(`${path.sep}stages${path.sep}`)).length, 8);
});

test('shared contract strings are in the skill', () => {
  const all = skillFiles().map(read).join('\n');
  for (const s of ['ghorc-ticket/1', 'spec plan tasks analyze implement review update deliver', '.claude/ghorc-profile.md',
    '.claude/ghorc-tickets', 'ticket.enabled', 'project.baseBranch', 'project.mrTemplate', 'project.branchPattern',
    'project.commitLanguage', 'review.maxFixRounds', 'spec.md plan.md tasks.md analysis.md review.md status.json',
    'node "${CLAUDE_PLUGIN_ROOT}/scripts/ticket.cjs"']) {
    assert.ok(all.includes(s), s);
  }
  for (const sub of ['new', 'stage', 'gate', 'check-plan', 'profile', 'branch', 'authority record', 'docs-delta', 'block']) {
    assert.ok(all.includes(`ticket.cjs ${sub}`) || all.includes(`ticket.cjs\` ${sub}`) ||
      all.includes(`"\${CLAUDE_PLUGIN_ROOT}/scripts/ticket.cjs" ${sub}`) || all.includes(`\`${sub} `), sub);
  }
});

test('rule text: two owner gates, approval before push, only the lead writes state, no clone commits', () => {
  const skill = read(path.join(SKILL, 'SKILL.md'));
  assert.match(skill, /gate <slug> spec\|analyze/);
  assert.match(skill, /Silence[^.]*is not approval/);
  assert.match(skill, /authority record/);
  assert.match(skill, /Only you write there/);
  assert.match(skill, /never by editing `status\.json`/);
  assert.match(skill, /ghorc:comment-tone/);
  assert.match(read(path.join(SKILL, 'stages', '05-implement.md')), /not to commit/);
  assert.match(read(path.join(SKILL, 'stages', '08-deliver.md')), /unattended\.enabled/);
  assert.match(read(path.join(SKILL, 'stages', '08-deliver.md')), /not `ghorc:release`/);
  assert.match(read(path.join(SKILL, 'stages', '06-review.md')), /review\.maxFixRounds/);
  // 1.1.0: the Review stage has its own cap of 3 code-changing fix rounds (the owner's order); elsewhere no "3 rounds"
  const review = read(path.join(SKILL, 'stages', '06-review.md')).replace(/\s+/g, ' ');
  assert.match(review, /At most 3 rounds that change product code; `review\.maxFixRounds` governs lead packages/);
  const others = skillFiles().filter((f) => !f.endsWith('06-review.md'));
  assert.doesNotMatch(others.map(read).join('\n'), /\b3 (fix )?rounds\b/);
});

test('1.1.0: Review runs the review engine by default, with acceptance and triggered lenses and a UI check', () => {
  const review = read(path.join(SKILL, 'stages', '06-review.md')).replace(/\s+/g, ' ');
  assert.match(review, /runs the review engine of `\/ghorc:mr-review`/);
  assert.match(review, /by default, at every size/);
  assert.match(review, /the three skill runners \(`ghorc:skill-reviewer`/);
  assert.match(review, /the acceptance lens `acc` \(`ghorc:reviewer`, sonnet, medium\), always/);
  assert.match(review, /`sec` whenever the change touches authentication, sessions, cookies, security headers,/);
  assert.match(review, /secrets or input validation \(never skipped/);
  assert.match(review, /never from reading the diff/);
  assert.match(review, /one `ghorc:finding-verifier` per report/);
  assert.match(review, /--mode ticket/);
  assert.match(review, /to the same `acc` reviewer/);
  assert.match(review, /a visual check is required/);
  assert.match(review, /`UI not verified: <why>` under `Residual risks`/);
  assert.match(review, /ticket\.cjs" reviewed <slug>/);
  assert.doesNotMatch(review, /may instead use the merge request engine/);
  assert.match(review, /Make the review tree of engine\.md/);
  assert.match(review, /Remove each review tree with/);
  assert.match(review, /scripts\/review-tree\.cjs" remove --repo <repo> --tree <tree>`/);
  assert.match(review, /scripts\/review-tree\.cjs" add --repo <repo> --head <head> --slug <slug>`/);
  assert.doesNotMatch(review, /git worktree (add|remove)/);
  const fr = review.replace(/\s+/g, ' ');
  assert.match(fr, /`git status --porcelain` of the ticket worktree, of the user's own checkout/);
  assert.match(fr, /re-run `\/code-review` \(a skill runner, code `cr`\) on the fix increment's range `<last reviewed sha>\.\.\.HEAD`/);
  assert.match(fr, /one verifier per report \(`acc` and `cr`, also when empty\)/);
  assert.match(fr, /also for an empty one and for `sr`/);
  assert.match(review, /one `ghorc:finding-verifier` per report \(opus, medium\)/);
  const skill = read(path.join(SKILL, 'SKILL.md'));
  assert.match(skill, /Review is the same at both sizes: the full review engine/);
  assert.doesNotMatch(skill, /one reviewer in Review/);
});

test('every Agent example names subagent_type and model', () => {
  for (const f of skillFiles()) {
    for (const m of read(f).replace(/\s+/g, ' ').matchAll(/Agent\(([^)]*)\)/g)) {
      assert.match(m[1], /subagent_type: "ghorc:[a-z-]+"/, `${path.basename(f)}: ${m[0]}`);
      assert.match(m[1], /model: "(sonnet|opus|haiku|fable)"/, `${path.basename(f)}: ${m[0]}`);
    }
  }
});

test('every file is ASCII, LF, no control characters, no pinned model version, lines up to 120', () => {
  const files = [...skillFiles(), ...allFiles(EVALS), __filename];
  for (const f of files) {
    const text = read(f);
    const rel = path.relative(ROOT, f);
    assert.ok(!/[^\x09\x0a\x20-\x7e]/.test(text), `${rel}: non-ASCII or control character`);
    assert.ok(!text.includes('\r'), `${rel}: CR`);
    assert.doesNotMatch(text, /claude-(opus|sonnet|haiku|fable)-\d|\b(Opus|Sonnet|Haiku|Fable) \d/, rel);
    if (f.endsWith('.md') && f.startsWith(SKILL)) {
      for (const [i, line] of text.split('\n').entries()) {
        if (/^description:/.test(line)) continue;
        assert.ok(line.length <= 120, `${rel}:${i + 1} is ${line.length} chars`);
      }
    }
  }
});

test('evals/ticket: harness layout, one trigger, two no-trigger, one sizing case', () => {
  const cases = fs.readdirSync(EVALS, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  assert.ok(cases.length >= 3 && cases.length <= 5, String(cases.length));
  for (const c of cases) {
    const dir = path.join(EVALS, c);
    const yaml = read(path.join(dir, 'case.yaml'));
    assert.ok(yaml.includes('schema_version: "1.1"'), c);
    assert.ok(yaml.includes(`name: ${c}`), c);
    assert.ok(yaml.includes('scaffold_script: scaffold.sh'), c);
    assert.ok(fs.existsSync(path.join(dir, 'prompt.md')), c);
    assert.match(read(path.join(dir, 'scaffold.sh')), /^#!\/usr\/bin\/env bash\nset -euo pipefail\n/, c);
    const graders = fs.readdirSync(path.join(dir, 'graders'));
    assert.ok(graders.length >= 1, c);
    for (const g of graders) assert.match(read(path.join(dir, 'graders', g)), /^---\ntype: (llm|tool_used|file_exists)\n/, `${c}/${g}`);
  }
  const fired = (c) => read(path.join(EVALS, c, 'graders', fs.readdirSync(path.join(EVALS, c, 'graders'))[0]));
  assert.ok(cases.some((c) => /^\d+-trigger-/.test(c) && !/max: 0/.test(fired(c))));
  assert.equal(cases.filter((c) => /^\d+-no-trigger-/.test(c) && /max: 0/.test(fired(c))).length, 2);
  assert.ok(cases.some((c) => /sizing/.test(c)));
});
