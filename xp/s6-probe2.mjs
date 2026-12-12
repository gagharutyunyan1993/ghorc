#!/usr/bin/env node
// Stage 6, the probe after gate B1 (docs/v2/stage6-probe.md): way A from a temporary orphan branch `probe/s6` on GitHub,
// way G from a local marketplace.json that points at the published zip of rc.1, then of rc.2 (tree-g of each pack).
// It PUSHES: `probe/s6` is force-pushed with tree-a of rc.1, then of rc.2, deleted once and pushed again. No other ref.
// Only `claude plugin ...` commands, no model session. Everything lives in one new temporary directory: its own
// CLAUDE_CONFIG_DIR and TEMP, a GHORC_PIPE nobody serves.
// Usage: node xp/s6-probe2.mjs --rc1 PACKDIR --rc2 PACKDIR   (two outputs of `pack-plugin.cjs --release`)
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SLUG = 'gagharutyunyan1993/ghorc';
const BRANCH = 'probe/s6'; // the only ref this script writes
const V2 = 'ghorc@ghorc-v2';
const OLD = 'ghorc@ghorc';
const RC1 = '2.0.0-rc.1';
const RC2 = '2.0.0-rc.2';

const args = Object.fromEntries(process.argv.slice(2).join('\n').split('--').filter(Boolean).map((a) => a.trim().split('\n')));
if (!args.rc1 || !args.rc2) {
  console.error('usage: node xp/s6-probe2.mjs --rc1 PACKDIR --rc2 PACKDIR');
  process.exit(2);
}
const packs = { [RC1]: path.resolve(args.rc1), [RC2]: path.resolve(args.rc2) };

const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-s6b-')));
const at = (...p) => path.join(ROOT, ...p);
const dir = (...p) => (fs.mkdirSync(at(...p), { recursive: true }), at(...p));
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC|GHORC)/i.test(k)));
Object.assign(base, {
  TEMP: dir('temp'), TMP: dir('temp'), GHORC_HOME: dir('home'),
  GHORC_PIPE: `\\\\.\\pipe\\ghorc-s6-probe-none-${process.pid}`, GIT_TERMINAL_PROMPT: '0',
});
// Every way out goes to a closed local port: git over https and ssh, and the downloads of Claude Code.
const OFFLINE = {
  HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9',
  GIT_SSH_COMMAND: 'false',
};

const short = (s) => String(s || '').trim().split(ROOT).join('<tmp>').split(os.homedir()).join('~').slice(-900);
const say = (step, what) => console.log(`[${step}] ${typeof what === 'string' ? what : JSON.stringify(what)}`);
const run = (exe, argv, options = {}) => spawnSync(exe, argv, { env: base, encoding: 'utf8', timeout: 180000, ...options });
function git(cwd, ...argv) {
  const r = run('git', ['-c', 'core.autocrlf=false', ...argv], { cwd, env: process.env });
  if (r.status !== 0) throw new Error(`git ${argv.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const neutral = dir('neutral');
git(neutral, 'init', '-q');

/** One account of the probe: its own CLAUDE_CONFIG_DIR. */
function account(name) {
  const config = dir(name);
  const claude = (argv, cwd, extra) => run('claude', ['plugin', ...argv], { cwd, env: { ...base, CLAUDE_CONFIG_DIR: config, ...extra }, input: '' });
  const me = {
    config,
    plugin(step, argv, { cwd = neutral, env } = {}) {
      const r = claude(argv, cwd, env);
      say(step, `claude plugin ${short(argv.join(' '))} -> exit ${r.status}: ${short(`${r.stdout}\n${r.stderr}${r.error ? r.error.message : ''}`)}`);
      return r;
    },
    list(step, cwd = neutral, env) {
      const r = claude(['list', '--json'], cwd, env);
      const rows = r.status === 0 ? JSON.parse(r.stdout) : [];
      say(step, rows.map((p) => ({ id: p.id, version: p.version, scope: p.scope, enabled: p.enabled, path: p.installPath && short(p.installPath), errors: p.errors })));
      return rows;
    },
    cache: (version) => path.join(config, 'plugins', 'cache', 'ghorc-v2', 'ghorc', version),
    exe: (version) => path.join(me.cache(version), 'bin', 'ghorc.exe'),
    copy(step, version) {
      const exe = me.exe(version);
      const have = fs.existsSync(exe);
      say(step, { copy: short(me.cache(version)), exe: have, sha256: have && sha(exe), sameAsBuilt: have && sha(exe) === sha(path.join(packs[version], 'tree-a', 'bin', 'ghorc.exe')) });
      const setup = path.join(packs[version], 'tree-a', 'bin', 'ghorc-setup.exe');
      const cached = path.join(me.cache(version), 'bin', 'ghorc-setup.exe');
      if (fs.existsSync(setup)) say(step, { setupSameAsBuilt: fs.existsSync(cached) && sha(cached) === sha(setup) });
    },
    /** The first and the second run of the cached binary as the SessionStart hook. */
    hook(step, version) {
      const exe = me.exe(version);
      if (!fs.existsSync(exe)) return say(step, 'no cached ghorc.exe');
      const zone = fs.existsSync(`${exe}:Zone.Identifier`);
      const project = dir(`hook-${path.basename(config)}-${step.replace(/\W+/g, '-')}`);
      git(project, 'init', '-q');
      fs.mkdirSync(path.join(project, '.claude'));
      fs.copyFileSync(path.join(REPO, 'templates', 'ghorc.json'), path.join(project, '.claude', 'ghorc.json'));
      const hooks = JSON.parse(fs.readFileSync(path.join(me.cache(version), 'hooks', 'hooks.json'), 'utf8'));
      const input = JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'probe', cwd: project, source: 'startup' });
      const runs = [1, 2].map(() => {
        const start = process.hrtime.bigint();
        const r = run(exe, ['hook', 'SessionStart'], { cwd: project, input, env: { ...base, CLAUDE_CONFIG_DIR: config, CLAUDE_PROJECT_DIR: project } });
        return { ms: Math.round(Number(process.hrtime.bigint() - start) / 1e6), exit: r.status, out: short(r.stdout + r.stderr).slice(-300) };
      });
      say(step, { runs, timeoutSeconds: hooks.hooks.SessionStart[0].hooks[0].timeout, zoneIdentifier: zone });
    },
    source(step) {
      const file = path.join(config, 'plugins', 'known_marketplaces.json');
      const clone = path.join(config, 'plugins', 'marketplaces', 'ghorc-v2');
      const isClone = fs.existsSync(path.join(clone, '.git'));
      say(step, {
        source: fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8'))['ghorc-v2']?.source,
        clone: isClone ? { head: git(clone, 'log', '-1', '--format=%h %s'), origin: git(clone, 'remote', 'get-url', 'origin') } : fs.existsSync(clone),
      });
    },
  };
  return me;
}

function worktree(name) {
  const main = dir(name);
  git(main, 'init', '-q');
  git(main, '-c', 'user.name=probe', '-c', 'user.email=probe@localhost', 'commit', '-q', '--allow-empty', '-m', 'probe');
  git(main, 'worktree', 'add', '-q', at(`${name}-wt`), '-b', 'wt');
  return at(`${name}-wt`);
}
function newWorktree(a, step, name) {
  const wt = worktree(name);
  a.plugin(step, ['install', V2, '--scope', 'project'], { cwd: wt });
  a.list(step, wt);
  a.plugin(step, ['uninstall', V2, '--scope', 'project'], { cwd: wt });
}

/** P3: the 1.1.x marketplace from the default branch of the repository, both switches, then the vids case. */
function rollback(a, way) {
  a.plugin(`${way} P3`, ['marketplace', 'add', SLUG]);
  a.plugin(`${way} P3`, ['install', OLD]);
  a.plugin(`${way} P3`, ['disable', V2, '--scope', 'user']);
  a.list(`${way} P3 on 1.1.x`);
  a.plugin(`${way} P3`, ['enable', V2, '--scope', 'user']);
  a.plugin(`${way} P3`, ['disable', OLD, '--scope', 'user']);
  a.list(`${way} P3 back on 2.0`);
  const vids = dir(`vids-${way}`);
  git(vids, 'init', '-q');
  const settings = path.join(vids, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(settings));
  for (const [step, enabledPlugins] of [
    ['project true', { [OLD]: true }],
    ['project false', { [OLD]: false, [V2]: true }],
  ]) {
    fs.writeFileSync(settings, JSON.stringify({ enabledPlugins }, null, 2));
    say(`${way} P3 ${step}`, enabledPlugins);
    a.list(`${way} P3 ${step}`, vids);
  }
}

// --- the orphan branch ---------------------------------------------------------------------------------------------------
const remote = git(REPO, 'remote', 'get-url', 'origin');
if (!remote.includes(SLUG)) throw new Error(`origin is not ${SLUG}`);
// The public branch gets the no-reply identity of the repository's own commits, never a configured mail address.
const [author, mail] = git(REPO, 'log', '-1', '--format=%an%n%ae').split('\n');
if (!mail.endsWith('@users.noreply.github.com')) throw new Error('the last commit has no no-reply address');
const work = dir('branch');
git(work, 'init', '-q', '-b', BRANCH);
function commit(version) {
  for (const f of git(work, 'ls-files').split('\n').filter(Boolean)) fs.rmSync(path.join(work, f));
  fs.cpSync(path.join(packs[version], 'tree-a'), work, { recursive: true });
  git(work, 'add', '-A');
  git(work, '-c', `user.name=${author}`, '-c', `user.email=${mail}`, 'commit', '-q', '-m', `probe: ${version} (temporary branch)`);
}
function push() {
  git(work, 'push', '-q', '--force', remote, `HEAD:refs/heads/${BRANCH}`);
  say('push', `${BRANCH} = ${git(work, 'rev-parse', 'HEAD')} (${git(work, 'log', '-1', '--format=%s')})`);
}

say('claude', short(run('claude', ['--version']).stdout));
const sac = run('powershell', ['-NoProfile', '-Command', '(Get-MpComputerStatus).SmartAppControlState'], { env: process.env });
say('P6', { smartAppControl: short(sac.stdout + sac.stderr) });

// === way A: GitHub, branch probe/s6 ======================================================================================
commit(RC1);
push();
const a = account('config-a');
a.plugin('A P1', ['marketplace', 'add', `${SLUG}#${BRANCH}`]);
a.source('A P1');
a.plugin('A P1', ['install', V2]);
a.list('A P1');
a.copy('A P1', RC1);
a.hook('A P6 rc.1', RC1);

commit(RC2);
push();
newWorktree(a, 'A P5 before update', 'p5-before');
a.source('A P5 before update');
a.list('A P2 before');
a.plugin('A P2', ['marketplace', 'update', 'ghorc-v2']);
a.source('A P2');
a.plugin('A P2', ['update', V2]);
a.list('A P2 after');
a.copy('A P2', RC2);
say('A P2', { oldCopy: fs.existsSync(a.cache(RC1)) ? fs.readdirSync(a.cache(RC1)).filter((f) => f.startsWith('.')) : 'removed' });
a.hook('A P6 rc.2', RC2);
newWorktree(a, 'A P5 after P2', 'p5-after');
rollback(a, 'A');

// P4: first no way out, then the branch itself is gone.
for (const [step, env] of [['A P4 offline', OFFLINE], ['A P4 branch deleted', undefined]]) {
  if (!env) git(work, 'push', '-q', remote, `:refs/heads/${BRANCH}`);
  a.plugin(step, ['marketplace', 'update', 'ghorc-v2'], { env });
  a.plugin(step, ['update', V2], { env });
  a.list(step, neutral, env);
  a.source(step);
  a.hook(step, RC2);
}
const noBranch = account('config-a-p4');
noBranch.plugin('A P4 add, no branch', ['marketplace', 'add', `${SLUG}#${BRANCH}`]);
noBranch.plugin('A P4 add, no branch', ['install', V2]);
push(); // the branch is back

// === way G: a local marketplace.json, the published zip of rc.1 ==========================================================
const published = JSON.parse(fs.readFileSync(path.join(packs[RC1], 'tree-g', '.claude-plugin', 'marketplace.json'), 'utf8'));
say('G', published.plugins[0].source);
function marketplace(name, change = {}) {
  const m = structuredClone(published);
  Object.assign(m.plugins[0].source, change);
  const file = path.join(dir(name, '.claude-plugin'), 'marketplace.json');
  fs.writeFileSync(file, JSON.stringify(m, null, 2));
  return at(name);
}
const g = account('config-g');
const mp = marketplace('mp-g');
g.plugin('G P1', ['marketplace', 'add', mp]);
g.plugin('G P1', ['install', V2]);
g.list('G P1');
g.copy('G P1', RC1);
g.hook('G P6 rc.1', RC1);
newWorktree(g, 'G P5', 'p5-g');
rollback(g, 'G');

// G P2 and P5: the entry of an installed account is replaced by the published entry of rc.2. Its own account and
// marketplace, so that the P4 steps below still run on an installed rc.1.
const g2 = account('config-g2');
const mp2 = marketplace('mp-g2');
g2.plugin('G P2', ['marketplace', 'add', mp2]);
g2.plugin('G P2', ['install', V2]);
g2.list('G P2 before');
fs.copyFileSync(path.join(packs[RC2], 'tree-g', '.claude-plugin', 'marketplace.json'), path.join(mp2, '.claude-plugin', 'marketplace.json'));
newWorktree(g2, 'G P5 before update', 'p5-g-before');
g2.list('G P2 entry replaced, not updated');
g2.plugin('G P2', ['marketplace', 'update', 'ghorc-v2']);
g2.plugin('G P2', ['update', V2]);
g2.list('G P2 after');
g2.copy('G P2', RC2);
say('G P2', { oldCopy: fs.existsSync(g2.cache(RC1)) ? fs.readdirSync(g2.cache(RC1)).filter((f) => f.startsWith('.')) : 'removed' });
g2.hook('G P6 rc.2', RC2);
newWorktree(g2, 'G P5 after P2', 'p5-g-after');

const missing = { url: published.plugins[0].source.url.replaceAll(RC1, '2.0.0-rc.999') };
for (const [step, change] of [['missing release', { ...missing, sha256: '0'.repeat(64) }], ['wrong sha256', { sha256: '0'.repeat(64) }]]) {
  const slug = step.replace(/\W+/g, '-');
  const fresh = account(`config-g-${slug}`);
  fresh.plugin(`G P4 fresh, ${step}`, ['marketplace', 'add', marketplace(`mp-${slug}`, change)]);
  fresh.plugin(`G P4 fresh, ${step}`, ['install', V2]);
  fresh.list(`G P4 fresh, ${step}`);
}
marketplace('mp-g', { ...missing, sha256: '0'.repeat(64) }); // the installed account now sees a broken "next release"
g.plugin('G P4 installed, missing release', ['marketplace', 'update', 'ghorc-v2']);
g.plugin('G P4 installed, missing release', ['update', V2]);
g.list('G P4 installed, missing release');
g.hook('G P4 installed, missing release', RC1);
marketplace('mp-g');
g.plugin('G P4 installed, offline', ['marketplace', 'update', 'ghorc-v2'], { env: OFFLINE });
g.plugin('G P4 installed, offline', ['update', V2], { env: OFFLINE });
g.list('G P4 installed, offline', neutral, OFFLINE);
const cold = account('config-g-offline');
cold.plugin('G P4 fresh, offline', ['marketplace', 'add', mp], { env: OFFLINE });
cold.plugin('G P4 fresh, offline', ['install', V2], { env: OFFLINE });

say('end', `temporary directory: ${ROOT}`);
