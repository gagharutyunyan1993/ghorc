#!/usr/bin/env node
// Stage 6, work S6-3 (docs/v2/stage6-plan.md, section 1): the marketplace probe of way A on a LOCAL repository.
// Only `claude plugin ...` commands, no model session. Everything lives in one new temporary directory: its own
// CLAUDE_CONFIG_DIR and TEMP, a GHORC_PIPE nobody serves. Nothing is pushed or published.
// Usage: node xp/s6-probe.mjs --rc1 ghorc.exe --rc2 ghorc.exe [--main REF]   (binaries of 2.0.0-rc.1 and 2.0.0-rc.2)
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const { release } = createRequire(import.meta.url)('../scripts/pack-plugin.cjs');
const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BRANCH = 'release/2.0';
const V2 = 'ghorc@ghorc-v2';
const OLD = 'ghorc@ghorc';

const args = Object.fromEntries(process.argv.slice(2).join('\n').split('--').filter(Boolean).map((a) => a.trim().split('\n')));
if (!args.rc1 || !args.rc2) {
  console.error('usage: node xp/s6-probe.mjs --rc1 ghorc.exe --rc2 ghorc.exe [--main REF]');
  process.exit(2);
}

const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-s6-')));
const at = (...p) => path.join(ROOT, ...p);
const dir = (...p) => (fs.mkdirSync(at(...p), { recursive: true }), at(...p));
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC|GHORC)/i.test(k)));
Object.assign(env, {
  CLAUDE_CONFIG_DIR: dir('config'), TEMP: dir('temp'), TMP: dir('temp'),
  GHORC_HOME: dir('home'), GHORC_PIPE: `\\\\.\\pipe\\ghorc-s6-probe-none-${process.pid}`,
});

const short = (s) => String(s || '').trim().split(ROOT).join('<tmp>').slice(-900);
const say = (step, what) => console.log(`[${step}] ${typeof what === 'string' ? what : JSON.stringify(what)}`);
function run(exe, argv, options = {}) {
  return spawnSync(exe, argv, { env, encoding: 'utf8', timeout: 180000, ...options });
}
function git(cwd, ...argv) {
  const r = run('git', ['-c', 'user.name=probe', '-c', 'user.email=probe@localhost', '-c', 'core.autocrlf=false', ...argv], { cwd });
  if (r.status !== 0) throw new Error(`git ${argv.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
const neutral = dir('neutral');
git(neutral, 'init', '-q');
function plugin(step, argv, { cwd = neutral, config } = {}) {
  const r = run('claude', ['plugin', ...argv], { cwd, env: config ? { ...env, CLAUDE_CONFIG_DIR: config } : env, input: '' });
  say(step, `claude plugin ${short(argv.join(' '))} -> exit ${r.status}: ${short(`${r.stdout}\n${r.stderr}${r.error ? r.error.message : ''}`)}`);
  return r;
}
function list(step, cwd = neutral) {
  const r = run('claude', ['plugin', 'list', '--json'], { cwd, input: '' });
  const rows = r.status === 0 ? JSON.parse(r.stdout) : [];
  say(step, rows.map((p) => ({ id: p.id, version: p.version, scope: p.scope, enabled: p.enabled, path: p.installPath && short(p.installPath), errors: p.errors })));
  return rows;
}
const cached = (version) => at('config', 'plugins', 'cache', 'ghorc-v2', 'ghorc', version);
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// --- the local marketplace: a work tree with branch release/2.0 and a bare copy of it -----------------------------------
const built = {};
for (const n of [1, 2]) built[n] = await release({ version: `2.0.0-rc.${n}`, out: at(`release-${n}`), bin: path.resolve(args[`rc${n}`]) });
const work = dir('mp');
git(work, 'init', '-q', '-b', BRANCH);
function publish(n) {
  for (const f of git(work, 'ls-files').split('\n').filter(Boolean)) fs.rmSync(path.join(work, f));
  fs.cpSync(at(`release-${n}`, 'tree-a'), work, { recursive: true });
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', `2.0.0-rc.${n}`);
}
publish(1);
const bare = at('mp.git');
git(ROOT, 'clone', '-q', '--bare', work, bare);
const update = () => git(bare, 'fetch', '-q', work, `+${BRANCH}:${BRANCH}`);

// --- the question of the report: does `marketplace add` take a local git repository with a branch? ----------------------
const url = `${pathToFileURL(bare).href}#${BRANCH}`;
let added = plugin('file-ref', ['marketplace', 'add', url]).status === 0;
const byClone = added;
say('file-ref', byClone ? 'a local git URL with a branch is accepted: the steps below use a git clone' : 'a local git URL with a branch is refused: the steps below use a directory source');
if (!added) added = plugin('file-ref', ['marketplace', 'add', work]).status === 0;
const known = at('config', 'plugins', 'known_marketplaces.json');
if (fs.existsSync(known)) say('file-ref', { source: short(JSON.stringify(JSON.parse(fs.readFileSync(known, 'utf8'))['ghorc-v2']?.source)) });
if (!added) throw new Error('the local marketplace was not added');

// --- P1: install rc.1 ----------------------------------------------------------------------------------------------------
plugin('P1', ['install', V2]);
list('P1');
const exe = path.join(cached('2.0.0-rc.1'), 'bin', 'ghorc.exe');
say('P1', { copy: short(cached('2.0.0-rc.1')), exe: fs.existsSync(exe), sha256: fs.existsSync(exe) && sha(exe), sameAsBuilt: fs.existsSync(exe) && sha(exe) === sha(path.resolve(args.rc1)) });

// --- P6: the first run from the cache, straight after the install --------------------------------------------------------
if (fs.existsSync(exe)) {
  const project = dir('p6');
  git(project, 'init', '-q');
  fs.mkdirSync(path.join(project, '.claude'));
  fs.copyFileSync(path.join(REPO, 'templates', 'ghorc.json'), path.join(project, '.claude', 'ghorc.json'));
  const hooks = JSON.parse(fs.readFileSync(path.join(cached('2.0.0-rc.1'), 'hooks', 'hooks.json'), 'utf8'));
  const limit = hooks.hooks.SessionStart[0].hooks[0].timeout;
  const input = JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'probe', cwd: project, source: 'startup' });
  const runs = [1, 2].map(() => {
    const start = process.hrtime.bigint();
    const r = run(exe, ['hook', 'SessionStart'], { cwd: project, input, env: { ...env, CLAUDE_PROJECT_DIR: project } });
    return { ms: Math.round(Number(process.hrtime.bigint() - start) / 1e6), exit: r.status, out: short(r.stdout + r.stderr).slice(-300) };
  });
  const sac = run('powershell', ['-NoProfile', '-Command', '(Get-MpComputerStatus).SmartAppControlState'], { env: process.env });
  say('P6', { runs, timeoutSeconds: limit, zoneIdentifier: fs.existsSync(`${exe}:Zone.Identifier`), smartAppControl: short(sac.stdout + sac.stderr) });
}

// --- P2 and the H1 half of P5: rc.2 is in the repository -----------------------------------------------------------------
publish(2);
update();
function worktree(name) {
  const main = dir(name);
  git(main, 'init', '-q');
  git(main, 'commit', '-q', '--allow-empty', '-m', 'probe');
  git(main, 'worktree', 'add', '-q', at(`${name}-wt`), '-b', 'wt');
  return at(`${name}-wt`);
}
const before = worktree('p5a');
plugin('P5 before update', ['install', V2, '--scope', 'project'], { cwd: before });
list('P5 before update', before);
plugin('P5 before update', ['uninstall', V2, '--scope', 'project'], { cwd: before });

list('P2 before');
plugin('P2', ['marketplace', 'update', 'ghorc-v2']);
plugin('P2', ['update', V2]);
list('P2 after');
say('P2', {
  newExeSame: fs.existsSync(path.join(cached('2.0.0-rc.2'), 'bin', 'ghorc.exe')) && sha(path.join(cached('2.0.0-rc.2'), 'bin', 'ghorc.exe')) === sha(path.resolve(args.rc2)),
  oldCopy: fs.existsSync(cached('2.0.0-rc.1')) ? fs.readdirSync(cached('2.0.0-rc.1')).filter((f) => f.startsWith('.')) : 'removed',
});

const after = worktree('p5b');
plugin('P5 after P2', ['install', V2, '--scope', 'project'], { cwd: after });
list('P5 after P2', after);
plugin('P5 after P2', ['uninstall', V2, '--scope', 'project'], { cwd: after });

// --- P3: back to 1.1.x and forth ----------------------------------------------------------------------------------------
const ref = git(REPO, 'rev-parse', args.main || 'origin/main');
const old = at('main');
git(ROOT, 'clone', '-q', '--no-checkout', git(REPO, 'rev-parse', '--path-format=absolute', '--git-common-dir'), old);
git(old, 'checkout', '-q', '--detach', ref);
say('P3', `main = ${ref}`);
plugin('P3', ['marketplace', 'add', old]);
plugin('P3', ['install', OLD]);
plugin('P3', ['disable', V2, '--scope', 'user']);
list('P3 on 1.1.x');
plugin('P3', ['enable', V2, '--scope', 'user']);
plugin('P3', ['disable', OLD, '--scope', 'user']);
list('P3 back on 2.0');

const vids = dir('vids');
git(vids, 'init', '-q');
const settings = path.join(vids, '.claude', 'settings.json');
fs.mkdirSync(path.dirname(settings));
for (const [step, enabledPlugins] of [
  ['P3 project true', { [OLD]: true }],
  ['P3 project false', { [OLD]: false, [V2]: true }],
  ['P3 project true again', { [OLD]: true }],
]) {
  fs.writeFileSync(settings, JSON.stringify({ enabledPlugins }, null, 2));
  say(step, enabledPlugins);
  list(step, vids);
}

// --- P4: the source is gone, or the branch does not exist ----------------------------------------------------------------
const source = byClone ? bare : work;
fs.renameSync(source, `${source}-gone`);
plugin('P4 source gone', ['marketplace', 'update', 'ghorc-v2']);
plugin('P4 source gone', ['update', V2]);
list('P4 source gone');
say('P4 source gone', { installedExe: fs.existsSync(path.join(cached('2.0.0-rc.2'), 'bin', 'ghorc.exe')) });
fs.renameSync(`${source}-gone`, source);
const fresh = dir('config-p4');
plugin('P4 no branch', ['marketplace', 'add', `${pathToFileURL(bare).href}#no-such-branch`], { config: fresh });
plugin('P4 no branch', ['install', V2], { config: fresh });

say('end', `temporary directory: ${ROOT}; built zip sha256 rc.1 ${built[1].sha256}, rc.2 ${built[2].sha256}`);
