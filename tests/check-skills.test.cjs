'use strict';
// scripts/check-skills.cjs: each cap fails when exceeded, the package checks fail on a broken package.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { checkSkills, frontmatter, CAPS, CAPPED_SKILLS } = require('../scripts/check-skills.cjs');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'check-skills.cjs');
const SKILL = 'methodology-driven-thinking';

function put(root, file, text) {
  const p = path.join(root, file);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
}

const fm = (o) => `---\n${Object.entries(o).map(([k, v]) => `${k}: ${v}`).join('\n')}\n---\n`;

// A minimal clean repository: the methodology skill with two cards, the method skill, two agents, one more skill.
function fixture(over = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-cs-'));
  const base = `skills/${SKILL}`;
  put(root, `${base}/SKILL.md`, over.skill ||
    `${fm({ name: SKILL, description: 'Evidence-checked analysis.', when_to_use: 'verdicts' })}\n` +
    '| Task type | Default candidates (slug) |\n|---|---|\n| cause | `five-whys`, `pdca` |\n\n' +
    'Cards: references/five-whys.md and references/pdca.md.\n');
  put(root, `${base}/references/methods.json`, over.registry || JSON.stringify({
    schema_version: 1,
    methods: [
      { slug: 'five-whys', name: '5 Whys', file: 'references/five-whys.md', aliases: ['5-whys'] },
      { slug: 'pdca', name: 'PDCA', file: 'references/pdca.md', aliases: ['pdca'] },
    ],
  }));
  put(root, `${base}/references/five-whys.md`, '# 5 Whys\n');
  put(root, `${base}/references/pdca.md`, '# PDCA\n');
  put(root, 'skills/method/SKILL.md', over.method ||
    `${fm({ name: 'method', description: 'Force a method', 'disable-model-invocation': 'true' })}\n` +
    `Read \`\${CLAUDE_PLUGIN_ROOT}/skills/${SKILL}/SKILL.md\` first.\n`);
  put(root, 'skills/lead/SKILL.md', `${fm({ name: 'lead', description: 'Lead skill.' })}\n# Lead\n`);
  for (const a of ['red-team-critic', 'evidence-scout']) {
    put(root, `agents/${a}.md`, `${fm({ name: a, description: `${a} - does its work.` })}\nBody\n`);
  }
  return root;
}

function run(root) {
  return spawnSync(process.execPath, [SCRIPT, root], { encoding: 'utf8' });
}

function withFixture(over, fn) {
  const root = fixture(over);
  try {
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('a clean package passes, exit 0', () => {
  withFixture({}, (root) => {
    const r = run(root);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^ok: 3 skills, 2 agents, 2 methods, 2 routed/);
  });
});

test('the caps are the agreed numbers', () => {
  assert.deepEqual(CAPS, { listingEntry: 1536, agentDescription: 350, skillLines: 500, skillsTotal: 4000 });
});

test('per-skill cap: a capped skill at 300 passes, at 301 fails; an uncapped long one passes', () => {
  assert.equal(CAPPED_SKILLS[0], 'comment-tone');
  const put1 = (root, name, n) => put(root, `skills/${name}/SKILL.md`, `${fm({ name, description: 'x'.repeat(n) })}
B
`);
  withFixture({}, (root) => {
    put1(root, 'comment-tone', 300);
    assert.deepEqual(checkSkills(root).errors, []);
  });
  withFixture({}, (root) => {
    put1(root, 'comment-tone', 301);
    const r = run(root);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /comment-tone.* 301 chars \(> 300\)/);
  });
  withFixture({}, (root) => {
    put1(root, 'long-uncapped', 900);
    assert.deepEqual(checkSkills(root).errors, []);
  });
});

test('cap: a listing entry over 1,536 characters fails, 1,536 passes', () => {
  const skill = (n) => `${fm({ name: SKILL, description: 'x'.repeat(n), when_to_use: '' })}\n| Task type |\n| `
    + '`five-whys` `pdca` |\n';
  withFixture({ skill: skill(1536) }, (root) => assert.deepEqual(checkSkills(root).errors, []));
  withFixture({ skill: skill(1537) }, (root) => {
    const r = run(root);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /SKILL\.md: description \+ when_to_use = 1537 chars \(> 1536/);
  });
});

test('cap: description and when_to_use are added up', () => {
  const skill = `${fm({ name: SKILL, description: 'x'.repeat(1000), when_to_use: 'y'.repeat(537) })}\n| Task type |\n| `
    + '`five-whys` `pdca` |\n';
  withFixture({ skill }, (root) => assert.match(checkSkills(root).errors.join('\n'), /= 1537 chars/));
});

test('cap: an agent description over 350 characters fails, 350 passes', () => {
  withFixture({}, (root) => {
    put(root, 'agents/red-team-critic.md', `${fm({ name: 'x', description: 'a'.repeat(350) })}\nB\n`);
    assert.deepEqual(checkSkills(root).errors, []);
    put(root, 'agents/red-team-critic.md', `${fm({ name: 'x', description: 'a'.repeat(351) })}\nB\n`);
    const r = run(root);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /agents\/red-team-critic\.md: description is 351 chars \(> 350\)/);
  });
});

test('cap: a SKILL.md over 500 lines fails, 500 passes', () => {
  const body = (n) => `${fm({ name: 'lead', description: 'Lead.' })}${'line\n'.repeat(n - 4)}`;
  withFixture({}, (root) => {
    put(root, 'skills/lead/SKILL.md', body(500));
    assert.deepEqual(checkSkills(root).errors, []);
    put(root, 'skills/lead/SKILL.md', body(501));
    const r = run(root);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /skills\/lead\/SKILL\.md: 501 lines \(> 500\)/);
  });
});

test('cap: the skills total over 4,000 fails; a skill the model cannot invoke is not counted', () => {
  withFixture({}, (root) => {
    put(root, 'skills/a/SKILL.md', `${fm({ name: 'a', description: 'x'.repeat(1500) })}\nB\n`);
    put(root, 'skills/b/SKILL.md', `${fm({ name: 'b', description: 'x'.repeat(1500) })}\nB\n`);
    put(root, 'skills/c/SKILL.md', `${fm({ name: 'c', description: 'x'.repeat(1500) })}\nB\n`);
    const r = run(root);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /skills: listing text totals \d+ chars \(> 4000\)/);
    put(root, 'skills/c/SKILL.md',
      `${fm({ name: 'c', description: 'x'.repeat(1500), 'disable-model-invocation': 'true' })}\nB\n`);
    assert.deepEqual(checkSkills(root).errors, []);
  });
});

test('registry: a card missing from methods.json, a missing file and a duplicate alias fail', () => {
  withFixture({}, (root) => {
    put(root, `skills/${SKILL}/references/extra.md`, '# Extra\n');
    assert.match(checkSkills(root).errors.join('\n'), /references\/extra\.md: card not listed in methods\.json/);
  });
  const reg = (methods) => JSON.stringify({ schema_version: 1, methods });
  withFixture({ registry: reg([
    { slug: 'five-whys', name: 'A', file: 'references/five-whys.md', aliases: ['x'] },
    { slug: 'pdca', name: 'B', file: 'references/gone.md', aliases: ['x'] },
  ]) }, (root) => {
    const e = checkSkills(root).errors.join('\n');
    assert.match(e, /"pdca" points to missing references\/gone\.md/);
    assert.match(e, /alias "x" used by both "five-whys" and "pdca"/);
  });
});

test('selection map: an unknown slug and a method with no route fail', () => {
  const skill = `${fm({ name: SKILL, description: 'd' })}\n| Task type | Default candidates (slug) |\n|---|---|\n`
    + '| cause | `five-whys`, `nope` |\n\nEnd.\n';
  withFixture({ skill }, (root) => {
    const e = checkSkills(root).errors.join('\n');
    assert.match(e, /unknown slug "nope"/);
    assert.match(e, /methods with no route: pdca/);
  });
});

test('runtime files: a dead card reference, methodology.md and a model-version note fail', () => {
  withFixture({}, (root) => {
    put(root, 'agents/evidence-scout.md', `${fm({ name: 'evidence-scout', description: 'evidence-scout - x.' })}\n`
      + 'See references/ghost.md and docs/methodology.md, tuned for Opus 4.\n');
    const e = checkSkills(root).errors.join('\n');
    assert.match(e, /agents\/evidence-scout\.md: references\/ghost\.md does not exist/);
    assert.match(e, /agents\/evidence-scout\.md: runtime file mentions methodology\.md/);
    assert.match(e, /agents\/evidence-scout\.md: model-version note "Opus 4"/);
  });
});

test('a ${CLAUDE_PLUGIN_ROOT} path to a missing file fails', () => {
  withFixture({ method: `${fm({ name: 'method', description: 'm' })}\nRead \`\${CLAUDE_PLUGIN_ROOT}/skills/${SKILL}/GONE.md\`.\n` },
    (root) => assert.match(checkSkills(root).errors.join('\n'), /skills\/method\/SKILL\.md: path skills\/.*GONE\.md does not exist/));
});

test('a checkout without the methodology package only gets the size caps', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-cs-'));
  try {
    put(root, 'skills/lead/SKILL.md', `${fm({ name: 'lead', description: 'Lead.' })}\nB\n`);
    assert.deepEqual(checkSkills(root).errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('frontmatter reads one-line keys and strips quotes', () => {
  assert.deepEqual(frontmatter('---\nname: a\ndescription: "b: c"\n---\nbody'), { name: 'a', description: 'b: c' });
  assert.deepEqual(frontmatter('no frontmatter'), {});
});

test('the repository itself passes (the methodology package is checked once it is there)', (t) => {
  const root = path.join(__dirname, '..');
  if (!fs.existsSync(path.join(root, 'skills', SKILL, 'SKILL.md'))) return t.skip('methodology skill not copied yet');
  const r = run(root);
  assert.equal(r.status, 0, r.stderr);
});

test('1.1.0: the method agents keep their trigger phrases within the 350-character cap', () => {
  const desc = (f) => fs.readFileSync(path.join(__dirname, '..', 'agents', f), 'utf8').match(/^description: (.*)$/m)[1];
  const critic = desc('red-team-critic.md');
  for (const p of ['second opinion', 'what could go wrong', 'stress test', "devil's advocate", 'poke holes',
    'money, auth, data or contracts', 'Not for a single fact']) assert.ok(critic.includes(p), p);
  const scout = desc('evidence-scout.md');
  for (const p of ['check what competitor X charges', 'spawn several in parallel', 'find sources', 'collect the facts']) {
    assert.ok(scout.includes(p), p);
  }
  for (const d of [critic, scout]) assert.ok(d.length <= 350, String(d.length));
});
