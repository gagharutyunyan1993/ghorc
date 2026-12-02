#!/usr/bin/env node
'use strict';
// Integrity and size checks for the skills and agents that ship with ghorc, with the methodology package in particular.
// Pure Node, no dependencies. Run: node scripts/check-skills.cjs [repo-root]
// Exit 0 when clean, 1 with one line per problem.
const fs = require('node:fs');
const path = require('node:path');

// Caps on what is listed to the model on every session (checked against `claude plugin details ghorc`).
const CAPS = {
  listingEntry: 1536, // description + when_to_use of one skill
  agentDescription: 350,
  skillLines: 500,
  skillsTotal: 4000, // listing text of all skills that the model may invoke
};
// Skills whose description stays short (<= DESCRIPTION_CAP chars): each one costs context in every session. The skills
// that were longer when the cap came in are not listed, so their text is unchanged.
const DESCRIPTION_CAP = 300;
const CAPPED_SKILLS = ['comment-tone', 'brief', 'handoff', 'lead', 'method', 'mr-review', 'orc', 'status', 'ticket'];
const METHOD_SKILL = 'methodology-driven-thinking';
const METHOD_AGENTS = ['red-team-critic', 'evidence-scout'];

const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const exists = (p) => fs.existsSync(p);
const rel = (root, p) => path.relative(root, p).split(path.sep).join('/');

// First frontmatter block, `key: value` lines only (the files keep every key on one line).
function frontmatter(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  const out = {};
  if (!m) return out;
  for (const line of m[1].split('\n')) {
    const k = line.match(/^([A-Za-z][\w-]*):\s?(.*)$/);
    if (k) out[k[1]] = k[2].replace(/^(["'])(.*)\1$/, '$2');
  }
  return out;
}

function checkSkills(root) {
  const errors = [];
  const skillsDir = path.join(root, 'skills');
  const agentsDir = path.join(root, 'agents');
  const skillDir = path.join(skillsDir, METHOD_SKILL);
  const refDir = path.join(skillDir, 'references');
  const r = (p) => rel(root, p);
  const stats = { methods: 0, routed: 0, skills: 0, agents: 0, listing: 0 };

  // 1. Every skill: line cap, listing entry cap, running total.
  let total = 0;
  if (exists(skillsDir)) {
    for (const d of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      const file = path.join(skillsDir, d.name, 'SKILL.md');
      if (!d.isDirectory() || !exists(file)) continue;
      const text = read(file);
      const fm = frontmatter(text);
      stats.skills++;
      const lines = text.replace(/\n$/, '').split('\n').length;
      if (lines > CAPS.skillLines) errors.push(`${r(file)}: ${lines} lines (> ${CAPS.skillLines})`);
      const entry = (fm.description || '').length + (fm.when_to_use || '').length;
      if (entry > CAPS.listingEntry) {
        errors.push(`${r(file)}: description + when_to_use = ${entry} chars (> ${CAPS.listingEntry}, truncated in the listing)`);
      }
      const descLen = (fm.description || '').length;
      if (CAPPED_SKILLS.includes(d.name) && descLen > DESCRIPTION_CAP) {
        errors.push(`${r(file)}: skill "${d.name}" description is ${descLen} chars (> ${DESCRIPTION_CAP})`);
      }
      // a skill the model cannot invoke is not in the listing
      if (fm['disable-model-invocation'] !== 'true') total += entry;
    }
  }
  stats.listing = total;
  if (total > CAPS.skillsTotal) errors.push(`skills: listing text totals ${total} chars (> ${CAPS.skillsTotal})`);

  // 2. Agent descriptions.
  const agentFiles = exists(agentsDir) ? fs.readdirSync(agentsDir).filter((f) => f.endsWith('.md')).sort() : [];
  for (const f of agentFiles) {
    const fm = frontmatter(read(path.join(agentsDir, f)));
    stats.agents++;
    const n = (fm.description || '').length;
    if (n > CAPS.agentDescription) errors.push(`agents/${f}: description is ${n} chars (> ${CAPS.agentDescription})`);
  }

  // The rest concerns the methodology package; a checkout without it has nothing more to check.
  if (!exists(skillDir)) return { errors, stats };

  // 3. Registry <-> card files.
  const skillFile = path.join(skillDir, 'SKILL.md');
  let methods = [];
  try {
    methods = JSON.parse(read(path.join(refDir, 'methods.json'))).methods || [];
  } catch (e) {
    errors.push(`${r(path.join(refDir, 'methods.json'))}: cannot be read (${e.message})`);
  }
  stats.methods = methods.length;
  const slugs = new Set();
  const aliasOwner = new Map();
  for (const m of methods) {
    if (!m.slug || !m.name || !m.file) errors.push(`methods.json: entry missing slug/name/file: ${JSON.stringify(m)}`);
    if (slugs.has(m.slug)) errors.push(`methods.json: duplicate slug "${m.slug}"`);
    slugs.add(m.slug);
    if (m.file && !exists(path.join(skillDir, m.file))) errors.push(`methods.json: "${m.slug}" points to missing ${m.file}`);
    for (const a of new Set([m.slug, ...(m.aliases || [])])) {
      const key = String(a).toLowerCase().replace(/[\s_]+/g, '-');
      if (aliasOwner.has(key) && aliasOwner.get(key) !== m.slug) {
        errors.push(`methods.json: alias "${a}" used by both "${aliasOwner.get(key)}" and "${m.slug}"`);
      }
      aliasOwner.set(key, m.slug);
    }
  }
  if (exists(refDir)) {
    for (const f of fs.readdirSync(refDir).filter((x) => x.endsWith('.md'))) {
      if (!slugs.has(f.replace(/\.md$/, ''))) errors.push(`references/${f}: card not listed in methods.json`);
    }
  }

  // 4. Selection map in SKILL.md: only registered slugs, and every method except the dispatcher is routed.
  const skill = exists(skillFile) ? read(skillFile) : '';
  const mapStart = skill.indexOf('| Task type');
  if (mapStart < 0) {
    errors.push('SKILL.md: selection map ("| Task type" table) not found');
  } else {
    let mapEnd = skill.indexOf('\n\n', mapStart);
    if (mapEnd < 0) mapEnd = skill.length;
    const mapSlugs = new Set([...skill.slice(mapStart, mapEnd).matchAll(/`([a-z0-9-]+)`/g)].map((x) => x[1]));
    stats.routed = mapSlugs.size;
    for (const s of mapSlugs) if (!slugs.has(s)) errors.push(`SKILL.md selection map: unknown slug "${s}"`);
    const notRouted = [...slugs].filter((s) => !mapSlugs.has(s) && s !== 'cynefin');
    if (notRouted.length) errors.push(`SKILL.md selection map: methods with no route: ${notRouted.join(', ')}`);
  }

  // 5. Runtime files of the package: card references resolve, no mention of the retired methodology.md.
  const runtime = [skillFile];
  const methodSkill = path.join(skillsDir, 'method', 'SKILL.md');
  if (exists(methodSkill)) runtime.push(methodSkill);
  for (const a of METHOD_AGENTS) {
    const f = path.join(agentsDir, `${a}.md`);
    if (exists(f)) runtime.push(f);
  }
  for (const f of runtime.filter(exists)) {
    const text = read(f);
    for (const m of text.matchAll(/references\/([a-z0-9-]+)\.md/g)) {
      if (!slugs.has(m[1])) errors.push(`${r(f)}: references/${m[1]}.md does not exist`);
    }
    if (/methodology\.md/.test(text)) errors.push(`${r(f)}: runtime file mentions methodology.md (docs only)`);
  }

  // 6. A runtime path written with ${CLAUDE_PLUGIN_ROOT} must exist.
  for (const f of runtime.filter(exists)) {
    for (const m of read(f).matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([\w./-]+?)(?=[`"'\s)]|$)/g)) {
      const p = m[1].replace(/[.,;:]+$/, '');
      if (/\.\w+$/.test(p) && !exists(path.join(root, p))) errors.push(`${r(f)}: path ${p} does not exist`);
    }
  }

  // 7. No model-version note in runtime text (it goes stale with the model).
  const versionRe = /\b(Opus|Sonnet|Haiku|Fable)\s*\d/;
  const cards = exists(refDir) ? fs.readdirSync(refDir).filter((x) => x.endsWith('.md')).map((x) => path.join(refDir, x)) : [];
  for (const f of [...runtime, ...cards]) {
    const m = read(f).match(versionRe);
    if (m) errors.push(`${r(f)}: model-version note "${m[0]}" in runtime text`);
  }

  return { errors, stats };
}

module.exports = { checkSkills, frontmatter, CAPS, CAPPED_SKILLS, DESCRIPTION_CAP };

if (require.main === module) {
  const root = path.resolve(process.argv[2] || path.join(__dirname, '..'));
  const { errors, stats } = checkSkills(root);
  if (errors.length) {
    console.error(errors.map((e) => `x ${e}`).join('\n'));
    process.exit(1);
  }
  console.log(`ok: ${stats.skills} skills, ${stats.agents} agents, ${stats.methods} methods, ` +
    `${stats.routed} routed, skills listing ${stats.listing} chars`);
}
