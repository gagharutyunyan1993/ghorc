'use strict';
// 1.0.0 surface snapshot. tests/fixtures/surface-1.0.json lists the public surface that docs/stability.md promises
// (stable) and the surface outside that promise (experimental). The test derives the same lists from the code and
// compares. Removing or renaming a stable entry fails; adding one is allowed. An experimental entry may change freely.
// To print the current surface (for a deliberate fixture update): GHORC_SURFACE_PRINT=1 node tests/surface-1.0.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const FIXTURE = path.join(__dirname, 'fixtures', 'surface-1.0.json');
const rd = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const rdJson = (...p) => JSON.parse(rd(...p));

// The orc alias skill is removed before 1.0.0 and never part of the surface (even if its directory is still there).
const REMOVED_SKILLS = ['orc'];

const HOW_TO_FIX =
  'The public surface of 1.0.0 changed (see docs/stability.md). Removing or renaming a stable entry needs a major ' +
  'version. Adding an entry is a minor release: update tests/fixtures/surface-1.0.json (print the current ' +
  'surface with GHORC_SURFACE_PRINT=1 node tests/surface-1.0.test.cjs) and add a CHANGELOG entry.';

// ---- derivation of the surface from the code ----------------------------------------------------------------------

function frontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const out = {};
  if (!m) return out;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (kv) out[kv[1]] = kv[2].trim();
  }
  return out;
}

function skills() {
  const out = [];
  for (const d of fs.readdirSync(path.join(ROOT, 'skills'), { withFileTypes: true })) {
    if (!d.isDirectory() || REMOVED_SKILLS.includes(d.name)) continue;
    const f = path.join(ROOT, 'skills', d.name, 'SKILL.md');
    if (!fs.existsSync(f)) continue;
    const fm = frontmatter(fs.readFileSync(f, 'utf8'));
    out.push({ name: fm.name || d.name, invocable: fm['user-invocable'] !== 'false' });
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : 1));
}

function agents() {
  return fs
    .readdirSync(path.join(ROOT, 'agents'))
    .filter((f) => f.endsWith('.md'))
    .map((f) => frontmatter(rd('agents', f)).name || f.slice(0, -3))
    .sort();
}

// leaf path -> kind; an array or an empty object is a leaf (its content is a default, not a key tree)
function leaves(obj, prefix = '', out = {}) {
  for (const [k, v] of Object.entries(obj)) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length) leaves(v, p, out);
    else out[p] = Array.isArray(v) ? 'array' : typeof v;
  }
  return out;
}

const matchAll = (text, re, group = 1) => [...text.matchAll(re)].map((m) => m[group]);
const uniq = (a) => [...new Set(a)];

function setupItems() {
  return uniq(matchAll(rd('scripts', 'setup.cjs'), /^ {2,6}id: '(\w+)'/gm));
}

function interviews() {
  const out = {};
  const re = /--interview (\w+) --answers-stdin: `answers` is \{([^}]*)\}/g;
  for (const m of rd('scripts', 'setup.cjs').matchAll(re)) {
    out[m[1]] = matchAll(m[2], /(\w+)\??:/g);
  }
  return out;
}

function reportLines() {
  const { resultLine } = require('../scripts/lib/tabs.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-surface-'));
  const found = [];
  try {
    const out = path.join(dir, '.claude', 'ghorc-out');
    fs.mkdirSync(out, { recursive: true });
    const forms = ['DONE w1', 'BLOCKED w1: reason', 'HANDOFF w1', 'VERDICT ACCEPT', 'VERDICT ACCEPT_WITH_NOTES',
      'VERDICT CHANGES_REQUIRED', 'VERDICT BLOCKED'];
    for (const form of forms) {
      fs.writeFileSync(path.join(out, 'w1.md'), `report text\n\n${form}\n`);
      if (resultLine(dir, 'w1')) found.push(form);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return found;
}

function workerVerbs() {
  const src = rd('scripts', 'worker.cjs');
  const block = /const SPECS = \{([\s\S]*?)\n\};/.exec(src)[1];
  const out = {};
  for (const m of block.matchAll(/^ {2}(\w+): \{ val: \[([^\]]*)\], bool: \[([^\]]*)\]/gm)) {
    const words = (s) => matchAll(s, /'([^']+)'/g);
    out[m[1]] = { val: words(m[2]), bool: words(m[3]) };
  }
  return out;
}

function objectKeysOfConst(src, name) {
  const m = new RegExp(`const ${name} = \\{([\\s\\S]*?)\\n\\};`).exec(src);
  const out = {};
  if (!m) return out;
  for (const e of m[1].matchAll(/^ {2}(?:'([\w-]+)'|(\w+)): (?:\{ allowed: )?\[([^\]]*)\]/gm)) {
    out[e[1] || e[2]] = matchAll(e[3], /'([^']+)'/g);
  }
  return out;
}

function collect() {
  const c = require('../scripts/lib/hosts/contract.cjs');
  const tone = require('../scripts/lib/tone-rules.cjs');
  const toneMode = require('../scripts/lib/tone-mode.cjs');
  const prefs = require('../scripts/user-prefs.cjs');
  const ticket = require('../scripts/ticket.cjs');
  const plugin = rdJson('.claude-plugin', 'plugin.json');
  const sk = skills();
  const unattendedSrc = rd('scripts', 'unattended.cjs');
  const unattendedBlock = /const COMMANDS = \{([\s\S]*?)\n\};/.exec(unattendedSrc)[1];
  return {
    skills: sk.map((s) => s.name),
    commands: sk.filter((s) => s.invocable).map((s) => `/ghorc:${s.name}`),
    agents: agents().map((n) => `ghorc:${n}`),
    userConfig: Object.keys(plugin.userConfig || {}).sort(),
    config: leaves(rdJson('scripts', 'lib', 'defaults.json')),
    userFile: { keys: [...prefs.KEYS, 'authorPrefix'].sort(), prefixes: ['repos.'], depths: prefs.DEPTHS },
    setupItems: setupItems(),
    interviews: interviews(),
    reportLastLine: reportLines(),
    worker: {
      v: c.V,
      states: [...c.STATES],
      hookStates: [...c.HOOK_STATES],
      leadStates: [...c.LEAD_STATES],
      derivedStates: [...c.DERIVED_STATES],
      roles: [...c.ROLES],
      nameRule: c.NAME_RE.source,
      regFields: [...c.REG_FIELDS],
      statusFields: [...c.STATUS_FIELDS],
      files: { ...c.FILES },
      exit: { ...c.EXIT },
      launchExit: { ...c.LAUNCH_EXIT },
      errorCodes: [...c.ERROR_CODES],
      verbs: [...c.VERBS],
      leadOnlyVerbs: [...c.LEAD_ONLY_VERBS],
      cli: workerVerbs(),
      env: { ...c.ENV },
    },
    hosts: {
      ids: [...c.HOST_IDS],
      modes: { ...c.HOST_MODE },
      caps: [...c.CAPS],
      verified: c.HOST_IDS.filter((h) => c.HOST_LIVE_CHECK[h] === 'verified').sort(),
    },
    ticket: {
      schema: ticket.SCHEMA,
      stages: [...ticket.STAGES],
      gates: [...ticket.GATES],
      subcommands: /ticket\.cjs <([a-z|-]+)>/.exec(rd('scripts', 'ticket.cjs'))[1].split('|'),
    },
    clone: objectKeysOfConst(rd('scripts', 'clone.cjs'), 'ALLOWED'),
    unattended: Object.fromEntries(
      [...unattendedBlock.matchAll(/^ {2}(?:'([\w-]+)'|(\w+)): \{\s*(?:\n\s*)?allowed: \[([^\]]*)\]/gm)].map((m) => [
        m[1] || m[2],
        matchAll(m[3], /'([^']+)'/g),
      ]),
    ),
    checkPublic: matchAll(
      /const KNOWN_FLAGS = new Set\(\[([^\]]*)\]/.exec(rd('scripts', 'check-public.cjs'))[1],
      /'([^']+)'/g,
    ),
    checkConfig: ['--cwd', '--get', '--sample'].filter((f) => rd('scripts', 'check-config.cjs').includes(`'${f}'`)),
    commentGuard: { rules: tone.RULES.map((r) => r.id), modes: [...toneMode.MODES] },
    envDocumented: DOCUMENTED_ENV.filter((n) => rd('docs', 'configuration.md').includes(n) && grepScripts(n)),
  };
}

// Environment variables docs/configuration.md describes for users (seams for tests and host programs are not listed).
const DOCUMENTED_ENV = [
  'GHORC_ROLE', 'GHORC_WORKER_UUID', 'GHORC_TMP', 'GHORC_HOME', 'GHORC_USER_FILE', 'GHORC_COMMENT_GUARD',
  'GHORC_OUTBOX', 'GHORC_PROFILE', 'GHORC_NO_AUTOSTART', 'GHORC_OWNER', 'GHORC_DENYLIST_FILE', 'GHORC_SESSION',
  'GHORC_CLAUDE_BIN', 'GHORC_HERDR_BIN', 'GHORC_HC_BIN', 'GHORC_TMUX_BIN', 'GHORC_WEZTERM_BIN', 'GHORC_WTCLI_BIN',
  'GHORC_WT_BIN', 'GHORC_WARP_OPEN_BIN', 'GHORC_TOOL_TIMEOUT_MS',
];
function grepScripts(name) {
  const walk = (d) =>
    fs.readdirSync(d, { withFileTypes: true }).some((e) => {
      const p = path.join(d, e.name);
      return e.isDirectory() ? walk(p) : e.name.endsWith('.cjs') && fs.readFileSync(p, 'utf8').includes(name);
    });
  return walk(path.join(ROOT, 'scripts'));
}

if (process.env.GHORC_SURFACE_PRINT === '1') {
  process.stdout.write(`${JSON.stringify(collect(), null, 2)}\n`);
  process.exit(0);
}

// ---- comparison -----------------------------------------------------------------------------------------------------

const fixture = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
const cur = collect();

// Every stable name must still exist (the code may have more).
function assertSuperset(label, have, want) {
  const missing = want.filter((x) => !have.includes(x));
  assert.deepEqual(missing, [], `${label}: missing ${JSON.stringify(missing)}. ${HOW_TO_FIX}`);
}
function assertSameValues(label, have, want) {
  for (const [k, v] of Object.entries(want)) {
    assert.deepEqual(have[k], v, `${label}: "${k}" changed or is gone. ${HOW_TO_FIX}`);
  }
}

test('fixture: stable and experimental never list the same entry, nothing in it is orc', () => {
  const both = (group, s, e) =>
    assert.deepEqual(s.filter((x) => e.includes(x)), [], `${group}: both stable and experimental`);
  for (const [group, v] of Object.entries(fixture.surface)) {
    if (Array.isArray(v.stable) && Array.isArray(v.experimental)) both(group, v.stable, v.experimental);
  }
  const f = fixture.surface;
  both('config', Object.keys(f.config.stable), Object.keys(f.config.experimental));
  both('hosts', f.hosts.stable.ids, f.hosts.experimental.ids);
  assert.doesNotMatch(JSON.stringify(fixture.surface), /\borc\b/, 'orc is removed before 1.0.0');
  assert.equal(fixture.schema, 'ghorc-surface/1');
});

test('the orc alias skill is removed before 1.0.0 (decision V-D1)', () => {
  assert.ok(!fs.existsSync(path.join(ROOT, 'skills', 'orc')), 'skills/orc still exists; remove it for 1.0.0');
});

test('skills: every stable skill still exists; commands are /ghorc:<skill>', () => {
  assertSuperset('skills', cur.skills, fixture.surface.skills.stable);
  assertSuperset('commands', cur.commands, fixture.surface.commands.stable);
  for (const name of cur.skills) assert.ok(cur.commands.includes(`/ghorc:${name}`) || name === 'comment-tone', name);
});

test('agents: every stable ghorc:* agent name still exists', () => {
  assertSuperset('agents', cur.agents, fixture.surface.agents.stable);
});

test('plugin userConfig keys and the user file keys', () => {
  assertSuperset('userConfig', cur.userConfig, fixture.surface.userConfig.stable);
  const u = fixture.surface.userFile.stable;
  assertSuperset('user file keys', cur.userFile.keys, u.keys);
  assertSuperset('user file prefixes', cur.userFile.prefixes, u.prefixes);
  assertSuperset('review depths', cur.userFile.depths, u.depths);
});

test('config: every stable key of defaults.json exists with the same kind of value', () => {
  const f = fixture.surface.config;
  assertSameValues('config key', cur.config, f.stable);
  // an experimental key is outside the promise: only its listing in the fixture is checked for stale duplicates
  for (const k of Object.keys(f.experimental)) assert.ok(!(k in f.stable), k);
  // backend.prefer stays as an alias (decision V-D2)
  assert.equal(cur.config['backend.prefer'], 'string');
});

test('setup: item ids and the --interview answer shapes', () => {
  assertSuperset('setup items', cur.setupItems, fixture.surface.setupItems.stable);
  for (const [name, keys] of Object.entries(fixture.surface.interviews.stable)) {
    assertSuperset(`interview ${name}`, cur.interviews[name] || [], keys);
  }
});

test('report last-line protocol: DONE, BLOCKED, HANDOFF and VERDICT lines are still read', () => {
  assertSuperset('report last line', cur.reportLastLine, fixture.surface.reportLastLine.stable);
});

test('worker protocol: v, states, fields, verbs, exit codes', () => {
  const w = fixture.surface.worker.stable;
  assert.equal(cur.worker.v, w.v, `registration and status v changed. ${HOW_TO_FIX}`);
  for (const k of ['states', 'hookStates', 'leadStates', 'derivedStates', 'roles', 'regFields', 'statusFields',
    'errorCodes', 'verbs', 'leadOnlyVerbs']) {
    assertSuperset(`worker.${k}`, cur.worker[k], w[k]);
  }
  assert.equal(cur.worker.nameRule, w.nameRule, `worker name rule changed. ${HOW_TO_FIX}`);
  for (const k of ['files', 'exit', 'launchExit', 'env']) assertSameValues(`worker.${k}`, cur.worker[k], w[k]);
  for (const [verb, spec] of Object.entries(w.cli)) {
    assert.ok(cur.worker.cli[verb], `worker.cjs verb "${verb}" is gone. ${HOW_TO_FIX}`);
    assertSuperset(`worker.cjs ${verb} value options`, cur.worker.cli[verb].val, spec.val);
    assertSuperset(`worker.cjs ${verb} flags`, cur.worker.cli[verb].bool, spec.bool);
  }
});

test('hosts: ids, modes and capabilities; a stable host is still verified', () => {
  const h = fixture.surface.hosts;
  assertSuperset('host ids', cur.hosts.ids, h.stable.ids);
  assertSameValues('host mode', cur.hosts.modes, h.stable.modes);
  assertSuperset('host caps', cur.hosts.caps, h.stable.caps);
  // M-D3: only a host verified on a live machine is inside the promise; an unverified one cannot silently be frozen
  assertSuperset('verified hosts', cur.hosts.verified, h.stable.verified);
});

test('CLIs: documented subcommands, options and exit codes', () => {
  const f = fixture.surface.cli.stable;
  assertSuperset('check-config options', cur.checkConfig, f.checkConfig);
  assertSuperset('check-public options', cur.checkPublic, f.checkPublic);
  for (const [cmd, opts] of Object.entries(f.clone)) {
    assert.ok(cur.clone[cmd], `clone.cjs command "${cmd}" is gone. ${HOW_TO_FIX}`);
    assertSuperset(`clone.cjs ${cmd}`, cur.clone[cmd], opts);
  }
  for (const [cmd, opts] of Object.entries(f.unattended)) {
    assert.ok(cur.unattended[cmd], `unattended.cjs command "${cmd}" is gone. ${HOW_TO_FIX}`);
    assertSuperset(`unattended.cjs ${cmd}`, cur.unattended[cmd], opts);
  }
});

test('ticket is experimental: recorded in the fixture, not enforced', () => {
  // mr-review and ticket stay outside the promise until their live gates have run; their entries are informative only
  assert.equal(typeof cur.ticket.schema, 'string');
  assert.ok(fixture.surface.ticket.experimental && !fixture.surface.ticket.stable);
  assert.ok(fixture.surface.skills.experimental.includes('ticket'));
});

test('comment guard: rule ids and mode values', () => {
  const g = fixture.surface.commentGuard.stable;
  assertSuperset('comment guard rules', cur.commentGuard.rules, g.rules);
  assertSuperset('comment guard modes', cur.commentGuard.modes, g.modes);
});

test('documented environment variables are still documented and still read', () => {
  assertSuperset('documented env', cur.envDocumented, fixture.surface.env.stable);
});

test('version-independent: the fixture covers every group the spec lists', () => {
  for (const k of ['skills', 'commands', 'agents', 'userConfig', 'config', 'userFile', 'setupItems', 'interviews',
    'reportLastLine', 'worker', 'hosts', 'cli', 'ticket', 'commentGuard', 'env']) {
    assert.ok(fixture.surface[k], `fixture group ${k} missing`);
  }
});
