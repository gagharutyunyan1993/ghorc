'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runScript, tmpProject } = require('./helpers.cjs');
const { checkFile } = require('../scripts/lib/validate.cjs');

const DEFAULTS = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'lib', 'defaults.json'), 'utf8'));
const PLUGIN = path.join(__dirname, '..').replace(/\\/g, '/');
const ABS = path.resolve(os.tmpdir());

// Fatal problems of a project config object.
function fatal(cfg) {
  const proj = tmpProject(cfg);
  return checkFile(path.join(proj, '.claude', 'ghorc.json')).fatal;
}
const iso = (o) => fatal({ isolation: o });

function setup(proj, args) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-iso-'));
  try {
    return runScript('setup.cjs', '', { args: [...args, '--cwd', proj], env: { GHORC_HOME: home, CLAUDE_PROJECT_DIR: '' } });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}
const parse = (o) => JSON.parse(o.trim().split('\n').pop());
const row = (proj, id) => parse(setup(proj, ['--check']).out).items.find((i) => i.id === id);
const cfgOf = (proj) => JSON.parse(fs.readFileSync(path.join(proj, '.claude', 'ghorc.json'), 'utf8'));

test('defaults: isolation keys and values', () => {
  const d = DEFAULTS.isolation;
  assert.deepEqual(Object.keys(d).sort(), [
    'allowTools', 'allowedDomains', 'clone', 'cloneMaxFileMb', 'cloneMaxFiles', 'cloneMaxTotalMb', 'cloneRoles', 'cloneSeed', 'cloneSensitive',
    'commands', 'denyRead', 'dropEnv', 'envScrub', 'extraDirs', 'sandbox', 'subagents', 'workerProfile', 'workerTools',
  ]);
  assert.equal(d.subagents, 'off');
  assert.deepEqual(d.extraDirs, []);
  assert.deepEqual(d.allowTools, []);
  assert.deepEqual(d.commands, [
    'git status', 'git diff', 'git log', 'git show', 'git add', 'git commit', 'git restore', 'git mv', 'git rm', 'git rev-parse', 'git ls-files',
    'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'pdftotext', 'pdftoppm', 'hc send',
  ]);
  assert.equal(d.workerProfile, false);
  assert.deepEqual(d.workerTools, ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash']);
  assert.equal(d.envScrub, false); // AM-3: the scrub variable resets dontAsk on Claude Code 2.1.332
  assert.deepEqual(d.dropEnv, ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']);
  assert.equal(d.sandbox, 'auto');
  assert.deepEqual(d.allowedDomains, []);
  assert.deepEqual(d.denyRead, ['~/.ssh', '~/.aws', '~/.config/gh', '~/.claude', '~/.git-credentials', '~/.netrc', '~/.docker']);
});

test('defaults: the seven clone keys', () => {
  const d = DEFAULTS.isolation;
  assert.equal(d.clone, false);
  assert.deepEqual(d.cloneRoles, ['implementer', 'reviewer', 'reviewer-critical', 'scout']);
  assert.deepEqual(d.cloneSeed, []);
  assert.deepEqual(d.cloneSensitive, []);
  assert.equal(d.cloneMaxFileMb, 10);
  assert.equal(d.cloneMaxTotalMb, 200);
  assert.equal(d.cloneMaxFiles, 2000);
});

test('validate: a config without isolation, or with valid values, has no fatal problem', () => {
  assert.deepEqual(fatal({}), []);
  assert.deepEqual(iso({}), []);
  assert.deepEqual(
    iso({
      subagents: 'on', extraDirs: [ABS], allowTools: ['^WebFetch$'], commands: ['git status', 'npm test'], workerProfile: true,
      workerTools: ['Read', 'Bash'], envScrub: false, dropEnv: ['NPM_TOKEN'], sandbox: 'off', allowedDomains: ['registry.npmjs.org', '*.example.com'],
      denyRead: ['~/.ssh'],
    }),
    [],
  );
});

test('validate: isolation.subagents', () => {
  assert.deepEqual(iso({ subagents: 'maybe' }), ['isolation.subagents: expected "off" or "on", got "maybe"']);
  assert.deepEqual(iso({ subagents: 5 }), ['isolation.subagents: expected string, got number']);
});

test('validate: isolation.extraDirs', () => {
  assert.deepEqual(iso({ extraDirs: [ABS, 'rel/dir', 7] }), ['isolation.extraDirs[1]: not an absolute path', 'isolation.extraDirs[2]: not an absolute path']);
});

test('validate: isolation.allowTools', () => {
  let msg = '';
  try {
    new RegExp('(');
  } catch (e) {
    msg = e.message;
  }
  assert.deepEqual(iso({ allowTools: ['^ok$', '('] }), [`isolation.allowTools[1]: ${msg}`]);
});

test('validate: isolation.commands', () => {
  const text = 'must be a non-empty command without ( ) or a line break';
  assert.deepEqual(iso({ commands: ['git status', '', '  ', 'a (b)', 'a\nb', 'ok cmd'] }), [1, 2, 3, 4].map((i) => `isolation.commands[${i}]: ${text}`));
});

test('validate: isolation.workerProfile type and workerTools', () => {
  assert.deepEqual(iso({ workerProfile: 'yes' }), ['isolation.workerProfile: expected boolean, got string']);
  assert.deepEqual(iso({ workerTools: [] }), ['isolation.workerTools: must name at least one tool']);
  assert.deepEqual(iso({ workerTools: ['Read', 'mcp__x', 'Bash(git)'] }), ['isolation.workerTools[1]: not a tool name (letters only)', 'isolation.workerTools[2]: not a tool name (letters only)']);
});

test('validate: isolation.dropEnv, sandbox, allowedDomains, denyRead', () => {
  assert.deepEqual(iso({ dropEnv: ['GH_TOKEN', '1BAD', 'A-B'] }), ['isolation.dropEnv[1]: not an environment variable name', 'isolation.dropEnv[2]: not an environment variable name']);
  assert.deepEqual(iso({ sandbox: 'always' }), ['isolation.sandbox: expected "auto" or "off", got "always"']);
  assert.deepEqual(iso({ allowedDomains: ['example.com', 'http://x.com', 'a b.com', ''] }), [
    'isolation.allowedDomains[1]: not a domain name',
    'isolation.allowedDomains[2]: not a domain name',
    'isolation.allowedDomains[3]: not a domain name',
  ]);
  assert.deepEqual(iso({ denyRead: ['~/.ssh', '', '   '] }), ['isolation.denyRead[1]: must be a non-empty path', 'isolation.denyRead[2]: must be a non-empty path']);
});

test('validate: valid clone keys have no fatal problem', () => {
  assert.deepEqual(
    iso({
      workerProfile: true, clone: true, cloneRoles: ['implementer', 'consult', 'media', 'log-reader'], cloneSeed: ['node_modules', 'a/b'],
      cloneSensitive: ['secrets/**', '*.pem'], cloneMaxFileMb: 1.5, cloneMaxTotalMb: 10240, cloneMaxFiles: 100000,
    }),
    [],
  );
  assert.deepEqual(iso({ cloneRoles: [] }), []);
});

test('validate: isolation.cloneRoles', () => {
  const allowed = 'implementer, reviewer, reviewer-critical, scout, consult, media, log-reader';
  assert.deepEqual(iso({ cloneRoles: ['implementer', 'integrator', 'release', 7] }), [
    `isolation.cloneRoles[1]: integrator cannot work in a clone (allowed: ${allowed})`,
    `isolation.cloneRoles[2]: release cannot work in a clone (allowed: ${allowed})`,
    `isolation.cloneRoles[3]: 7 cannot work in a clone (allowed: ${allowed})`,
  ]);
  assert.deepEqual(iso({ cloneRoles: 'implementer' }), ['isolation.cloneRoles: expected array, got string']);
});

test('validate: isolation.cloneSeed', () => {
  const text = 'must be a relative path inside the project without ".." or ".git"';
  const bad = ['', '  ', '/abs', 'C:/x', 'C:\\x', '\\x', '../x', 'a/../b', 'a\\..\\b', '.git', 'a/.GIT/b', 7];
  assert.deepEqual(iso({ cloneSeed: ['node_modules', ...bad] }), bad.map((_, i) => `isolation.cloneSeed[${i + 1}]: ${text}`));
  assert.deepEqual(iso({ cloneSeed: ['.gitignore', 'a..b', '.github/x'] }), []);
  // the forms prepare always refuses (the review's cfgprobe list) are config problems with the real reason
  const never = {
    '.git./config': 'it names .git',
    '.git /config': 'it names .git',
    'GIT~1/config': 'the name GIT~1 cannot be checked out on every platform (a reserved or short name, a trailing dot or space, or a character Windows refuses)',
    '.': 'it has the component .',
    '...': 'the name ... cannot be checked out on every platform (a reserved or short name, a trailing dot or space, or a character Windows refuses)',
    'node_modules:x': 'the name node_modules:x cannot be checked out on every platform (a reserved or short name, a trailing dot or space, or a character Windows refuses)',
  };
  const seeds = Object.keys(never);
  assert.deepEqual(iso({ cloneSeed: seeds }), seeds.map((s, i) => `isolation.cloneSeed[${i}]: prepare would refuse this seed: ${never[s]}`));
});

test('validate: isolation.cloneSensitive', () => {
  const text = 'must be a non-empty relative glob without ".."';
  const bad = ['', '  ', 'C:/x', '../x', 'a/../b', 'a\\..\\b', 7];
  assert.deepEqual(iso({ cloneSensitive: ['secrets/**', '*.pem', '.env*', ...bad] }), bad.map((_, i) => `isolation.cloneSensitive[${i + 3}]: ${text}`));
  // a leading "/" or "./" and a trailing "/" are dropped before matching, so these name a directory and are accepted
  assert.deepEqual(iso({ cloneSensitive: ['secrets', 'secrets/', '/secrets/**', './secrets', '/abs'] }), []);
  // an entry that cannot match anything is a config problem, not a silent no-match
  assert.deepEqual(iso({ cloneSensitive: ['/', './', '/./'] }), [
    'isolation.cloneSensitive[0]: matches nothing: it is empty once a leading "/" or "./" and a trailing "/" are dropped',
    'isolation.cloneSensitive[1]: matches nothing: it is empty once a leading "/" or "./" and a trailing "/" are dropped',
    'isolation.cloneSensitive[2]: matches nothing: it is empty once a leading "/" or "./" and a trailing "/" are dropped',
  ]);
});

test('validate: isolation.cloneMaxFileMb, cloneMaxTotalMb, cloneMaxFiles', () => {
  assert.deepEqual(iso({ cloneMaxFileMb: 0 }), ['isolation.cloneMaxFileMb: expected a number from 1 to 1024, got 0']);
  assert.deepEqual(iso({ cloneMaxFileMb: 1025 }), ['isolation.cloneMaxFileMb: expected a number from 1 to 1024, got 1025']);
  assert.deepEqual(iso({ cloneMaxFileMb: 0.5 }), ['isolation.cloneMaxFileMb: expected a number from 1 to 1024, got 0.5']);
  assert.deepEqual(iso({ cloneMaxTotalMb: 0 }), ['isolation.cloneMaxTotalMb: expected a number from 1 to 10240, got 0']);
  assert.deepEqual(iso({ cloneMaxTotalMb: 10241 }), ['isolation.cloneMaxTotalMb: expected a number from 1 to 10240, got 10241']);
  assert.deepEqual(iso({ cloneMaxFiles: 0 }), ['isolation.cloneMaxFiles: expected a whole number from 1 to 100000, got 0']);
  assert.deepEqual(iso({ cloneMaxFiles: 100001 }), ['isolation.cloneMaxFiles: expected a whole number from 1 to 100000, got 100001']);
  assert.deepEqual(iso({ cloneMaxFiles: 2.5 }), ['isolation.cloneMaxFiles: expected a whole number from 1 to 100000, got 2.5']);
  assert.deepEqual(iso({ cloneMaxFiles: '5' }), ['isolation.cloneMaxFiles: expected number, got string']);
});

test('validate: isolation.clone type', () => {
  assert.deepEqual(iso({ clone: 'yes', workerProfile: true }), ['isolation.clone: expected boolean, got string']);
});

test('validate: an unknown isolation key is reported but not fatal', () => {
  const proj = tmpProject({ isolation: { nope: 1 } });
  const r = checkFile(path.join(proj, '.claude', 'ghorc.json'));
  assert.deepEqual(r.problems, ['unknown key: isolation.nope']);
  assert.deepEqual(r.fatal, []);
});

test('cross-key: permissionArgs with the profile on is fatal', () => {
  const text = 'isolation.workerProfile: worker.permissionArgs must be [] while the worker profile is on (the profile sets the permission mode)';
  assert.deepEqual(fatal({ isolation: { workerProfile: true }, worker: { permissionArgs: ['--permission-mode', 'bypassPermissions'] } }), [text]);
  assert.deepEqual(fatal({ isolation: { workerProfile: true }, worker: { permissionArgs: [] } }), []);
  assert.deepEqual(fatal({ isolation: { workerProfile: true } }), []);
  assert.deepEqual(fatal({ isolation: { workerProfile: false }, worker: { permissionArgs: ['--permission-mode', 'bypassPermissions'] } }), []);
});

test('cross-key: clone without the profile is fatal', () => {
  const text = 'isolation.clone: needs isolation.workerProfile true (without the profile a worker in a clone can still read and write the real checkout)';
  assert.deepEqual(fatal({ isolation: { clone: true } }), [text]);
  assert.deepEqual(fatal({ isolation: { clone: true, workerProfile: false } }), [text]);
  assert.deepEqual(fatal({ isolation: { clone: true, workerProfile: true } }), []);
  assert.deepEqual(fatal({ isolation: { clone: false } }), []);
  assert.deepEqual(fatal({ isolation: { clone: false, workerProfile: false } }), []);
});

test('check-config: a bad isolation value exits non-zero', () => {
  const bad = tmpProject({ isolation: { subagents: 'maybe' } });
  const r = runScript('check-config.cjs', '', { args: ['--cwd', bad] });
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.out, /ERROR: isolation\.subagents: expected "off" or "on", got "maybe"/);
  const good = tmpProject({ isolation: { subagents: 'on' } });
  const g = runScript('check-config.cjs', '', { args: ['--cwd', good] });
  assert.equal(g.code, 0, g.out + g.err);
});

test('setup: confine and workerProfile are WARN owner items, --apply all skips them', () => {
  const proj = tmpProject({});
  for (const id of ['confine', 'workerProfile']) {
    const r = row(proj, id);
    assert.equal(r.ok, false, id);
    assert.equal(r.warn, true, id);
    assert.equal(r.owner, true, id);
    assert.match(r.what, /isolation\.(subagents|workerProfile)$/);
  }
  assert.match(row(proj, 'confine').why, /^keeps a subagent's file tools and commands inside the project, fail-closed while on; off is the 0.11.5 behaviour$/);
  assert.match(row(proj, 'workerProfile').why, /^starts tab workers without prompts: exact command list, file tools inside their directory, no MCP, scrubbed environment, sandbox on Linux; needs one pre-start check per Claude Code version$/);
  fs.mkdirSync(path.join(proj, '.git', 'info'), { recursive: true });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-iso-'));
  const env = { GHORC_HOME: home, CLAUDE_PROJECT_DIR: '' };
  let c;
  try {
    const ap = runScript('setup.cjs', '', { args: ['--apply', 'all', '--cwd', proj], env });
    assert.equal(ap.code, 0, ap.out + ap.err);
    assert.equal(cfgOf(proj).isolation, undefined);
    c = parse(runScript('setup.cjs', '', { args: ['--check', '--cwd', proj], env }).out);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
  assert.equal(c.items.find((i) => i.id === 'confine').ok, false);
  assert.equal(c.items.find((i) => i.id === 'workerProfile').ok, false);
  assert.equal(c.clean, true);
});

test('setup: a chosen value makes the row ok', () => {
  assert.equal(row(tmpProject({ isolation: { subagents: 'off' } }), 'confine').ok, true);
  assert.equal(row(tmpProject({ isolation: { subagents: 'on' } }), 'confine').ok, true);
  assert.equal(row(tmpProject({ isolation: { workerProfile: false } }), 'workerProfile').ok, true);
  assert.equal(row(tmpProject({ isolation: { workerProfile: true } }), 'workerProfile').ok, true);
});

test('setup: --apply confine --confine on', () => {
  const proj = tmpProject({ heavyCommands: ['x'] });
  const a = setup(proj, ['--apply', 'confine', '--confine', 'on']);
  assert.equal(a.code, 0, a.out + a.err);
  assert.match(a.out, /\+ .*ghorc\.json: isolation\.subagents = "on"/);
  assert.equal(cfgOf(proj).isolation.subagents, 'on');
  assert.deepEqual(cfgOf(proj).heavyCommands, ['x']);
  const b = setup(proj, ['--apply', 'confine', '--confine', 'off']);
  assert.match(b.out, /isolation\.subagents = "off"/);
  assert.equal(cfgOf(proj).isolation.subagents, 'off');
  assert.equal(row(proj, 'confine').ok, true);
});

test('setup: --apply workerProfile --profile on writes [] and prints next', () => {
  const proj = tmpProject({ worker: { permissionArgs: ['--permission-mode', 'bypassPermissions'] }, isolation: { commands: ['git status'] } });
  const a = setup(proj, ['--apply', 'workerProfile', '--profile', 'on']);
  assert.equal(a.code, 0, a.out + a.err);
  assert.match(a.out, /\+ .*ghorc\.json: isolation\.workerProfile = true/);
  assert.match(a.out, /\+ .*ghorc\.json: worker\.permissionArgs = \[\] \(the profile sets the permission mode\)/);
  assert.ok(a.out.includes(`next: node "${PLUGIN}/scripts/worker-profile.cjs" --canary`), a.out);
  const c = cfgOf(proj);
  assert.equal(c.isolation.workerProfile, true);
  assert.deepEqual(c.worker.permissionArgs, []);
  assert.deepEqual(c.isolation.commands, ['git status']);
  assert.equal(checkFile(path.join(proj, '.claude', 'ghorc.json')).fatal.length, 0);
  const off = setup(proj, ['--apply', 'workerProfile', '--profile', 'off']);
  assert.match(off.out, /isolation\.workerProfile = false/);
  assert.doesNotMatch(off.out, /next:|worker\.permissionArgs = \[\]/);
  assert.equal(cfgOf(proj).isolation.workerProfile, false);
});

test('setup: missing --confine/--profile is an error', () => {
  const proj = tmpProject({});
  const before = fs.readFileSync(path.join(proj, '.claude', 'ghorc.json'), 'utf8');
  for (const [args, text] of [
    [['--apply', 'confine'], /confine needs --confine <on\|off> \(the owner's choice\)/],
    [['--apply', 'confine', '--confine', 'maybe'], /confine needs --confine <on\|off>/],
    [['--apply', 'workerProfile'], /workerProfile needs --profile <on\|off> \(the owner's choice\)/],
    [['--apply', 'workerProfile', '--profile', 'yes'], /workerProfile needs --profile <on\|off>/],
  ]) {
    const r = setup(proj, args);
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.out + r.err, text);
  }
  assert.equal(fs.readFileSync(path.join(proj, '.claude', 'ghorc.json'), 'utf8'), before);
});

test('setup: clone is a WARN owner item, --apply all skips it', () => {
  const proj = tmpProject({});
  const r = row(proj, 'clone');
  assert.equal(r.ok, false);
  assert.equal(r.warn, true);
  assert.equal(r.owner, true);
  assert.match(r.what, /ghorc\.json: isolation\.clone$/);
  assert.equal(r.why, 'tab workers of isolation.cloneRoles work in a clone outside the project and code copies their changed files into a worktree for review; needs the worker profile');
  fs.mkdirSync(path.join(proj, '.git', 'info'), { recursive: true });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-iso-'));
  const env = { GHORC_HOME: home, CLAUDE_PROJECT_DIR: '' };
  let c;
  try {
    const ap = runScript('setup.cjs', '', { args: ['--apply', 'all', '--cwd', proj], env });
    assert.equal(ap.code, 0, ap.out + ap.err);
    assert.equal(cfgOf(proj).isolation, undefined);
    c = parse(runScript('setup.cjs', '', { args: ['--check', '--cwd', proj], env }).out);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
  assert.equal(c.items.find((i) => i.id === 'clone').ok, false);
  assert.equal(c.clean, true);
  assert.equal(row(tmpProject({ isolation: { clone: false } }), 'clone').ok, true);
  assert.equal(row(tmpProject({ isolation: { workerProfile: true, clone: true } }), 'clone').ok, true);
});

test('setup: --apply clone --clone on needs the profile', () => {
  const off = tmpProject({ heavyCommands: ['x'] });
  const before = fs.readFileSync(path.join(off, '.claude', 'ghorc.json'), 'utf8');
  const e = setup(off, ['--apply', 'clone', '--clone', 'on']);
  assert.equal(e.code, 1, e.out + e.err);
  assert.match(e.out + e.err, /clone needs the worker profile: switch on item workerProfile first/);
  assert.equal(fs.readFileSync(path.join(off, '.claude', 'ghorc.json'), 'utf8'), before);
  // profile already on in the file
  const on = tmpProject({ isolation: { workerProfile: true, commands: ['git status'] }, worker: { permissionArgs: [] } });
  const a = setup(on, ['--apply', 'clone', '--clone', 'on']);
  assert.equal(a.code, 0, a.out + a.err);
  assert.match(a.out, /\+ .*ghorc\.json: isolation\.clone = true/);
  assert.equal(cfgOf(on).isolation.clone, true);
  assert.equal(cfgOf(on).isolation.workerProfile, true);
  assert.deepEqual(cfgOf(on).isolation.commands, ['git status']);
  assert.equal(checkFile(path.join(on, '.claude', 'ghorc.json')).fatal.length, 0);
  const b = setup(on, ['--apply', 'clone', '--clone', 'off']);
  assert.match(b.out, /isolation\.clone = false/);
  assert.equal(cfgOf(on).isolation.clone, false);
  assert.equal(row(on, 'clone').ok, true);
  // switched on by the same apply
  const same = tmpProject({});
  const c = setup(same, ['--apply', 'workerProfile,clone', '--profile', 'on', '--clone', 'on']);
  assert.equal(c.code, 0, c.out + c.err);
  assert.equal(cfgOf(same).isolation.clone, true);
  assert.equal(checkFile(path.join(same, '.claude', 'ghorc.json')).fatal.length, 0);
  // off needs no profile
  const o = tmpProject({});
  const d = setup(o, ['--apply', 'clone', '--clone', 'off']);
  assert.equal(d.code, 0, d.out + d.err);
  assert.equal(cfgOf(o).isolation.clone, false);
});

test('setup: missing --clone is an error', () => {
  const proj = tmpProject({ isolation: { workerProfile: true } });
  const before = fs.readFileSync(path.join(proj, '.claude', 'ghorc.json'), 'utf8');
  for (const args of [['--apply', 'clone'], ['--apply', 'clone', '--clone', 'yes']]) {
    const r = setup(proj, args);
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.out + r.err, /clone needs --clone <on\|off> \(the owner's choice\)/);
  }
  assert.equal(fs.readFileSync(path.join(proj, '.claude', 'ghorc.json'), 'utf8'), before);
});

test('setup: --check lists clone after workerProfile', () => {
  const r = setup(tmpProject({}), ['--check']);
  const ids = parse(r.out).items.map((i) => i.id);
  assert.equal(ids.indexOf('clone'), ids.indexOf('workerProfile') + 1);
  assert.match(r.out, /^WARN    clone \[project\]: "not chosen \(false\)" -> "ask the owner: --apply clone --clone <on\|off>"  \[tab workers of isolation\.cloneRoles /m);
});

test('setup: permissions with the profile on', () => {
  // profile already on in the file: worker.permissionArgs stays [], the candidate lead still gets the mode
  const proj = tmpProject({ isolation: { workerProfile: true }, worker: { permissionArgs: [] } });
  const a = setup(proj, ['--apply', 'permissions', '--mode', 'bypass']);
  assert.equal(a.code, 0, a.out + a.err);
  assert.match(a.out, /handoff\.candidatePermissionArgs = \["--permission-mode","bypassPermissions"\]/);
  assert.match(a.out, /worker\.permissionArgs stays \[\] \(isolation\.workerProfile is on\)/);
  const c = cfgOf(proj);
  assert.deepEqual(c.worker.permissionArgs, []);
  assert.deepEqual(c.handoff.candidatePermissionArgs, ['--permission-mode', 'bypassPermissions']);
  assert.equal(checkFile(path.join(proj, '.claude', 'ghorc.json')).fatal.length, 0);
  // switched on by the same apply
  const p2 = tmpProject({});
  const b = setup(p2, ['--apply', 'permissions,workerProfile', '--mode', 'acceptEdits', '--profile', 'on']);
  assert.equal(b.code, 0, b.out + b.err);
  assert.match(b.out, /worker\.permissionArgs stays \[\]/);
  assert.deepEqual(cfgOf(p2).worker.permissionArgs, []);
  assert.deepEqual(cfgOf(p2).handoff.candidatePermissionArgs, ['--permission-mode', 'acceptEdits']);
  // profile off: both keys, as before
  const p3 = tmpProject({ isolation: { workerProfile: false } });
  const d = setup(p3, ['--apply', 'permissions', '--mode', 'bypass']);
  assert.match(d.out, /worker\.permissionArgs and handoff\.candidatePermissionArgs = /);
  assert.deepEqual(cfgOf(p3).worker.permissionArgs, ['--permission-mode', 'bypassPermissions']);
});

test('setup: help lists both items and options', () => {
  const r = runScript('setup.cjs', '', { args: ['--help'] });
  assert.equal(r.code, 0);
  assert.match(r.out, /\(heavy, watchdog, explore, permissions, leadTabClose, confine, workerProfile, clone,/);
  assert.match(r.out, /leadTabClose,confine,workerProfile,clone,bypassPrompt/);
  assert.match(r.out, /\[--confine <on\|off>\] \[--profile <on\|off>\] \[--clone <on\|off>\]/);
  assert.match(r.out, /clone needs --clone \(on: tab workers of isolation\.cloneRoles work in a clone/);
});
