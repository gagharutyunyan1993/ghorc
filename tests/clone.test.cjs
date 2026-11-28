'use strict';
// Worker clones: lib/clone.cjs and scripts/clone.cjs, with real git in temp directories and a private GHORC_TMP per test.
// The whole file skips when git is older than 2.41 (the take pipeline needs git --attr-source).
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runScript, TEST_TMP } = require('./helpers.cjs');

delete process.env.CLAUDE_PROJECT_DIR;
delete process.env.GHORC_ROLE;
for (const k of Object.keys(process.env)) if (/^GIT_/i.test(k) && !/^GIT_EXEC_PATH$/i.test(k)) delete process.env[k];
const clone = require('../scripts/lib/clone.cjs');
const config = require('../scripts/lib/config.cjs');
const { projectRoot, canonPath } = require('../scripts/lib/root.cjs');
const profile = require('../scripts/lib/profile.cjs');

const WIN = process.platform === 'win32';
const fwd = (p) => String(p).replace(/\\/g, '/');
const GIT_VERSION = (() => {
  const r = cp.spawnSync('git', ['--version'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : '';
})();
const GIT_OK = clone.gitVersionOk(GIT_VERSION);
const SKIP = `git older than 2.41 (${GIT_VERSION || 'no git'}); worker clones need git --attr-source`;
function T(name, a, b) {
  const opts = typeof a === 'function' ? {} : a;
  const fn = typeof a === 'function' ? a : b;
  test(name, GIT_OK ? opts : { skip: SKIP }, fn);
}

const made = [];
process.on('exit', () => {
  for (const d of made) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* a file may still be open for a moment */
    }
  }
});

let seq = 0;
const NO_TABS = '{"terminals":[]}';
// A private GHORC_TMP for the test (also for this process) and no tab list of a real herdr or hc.
function freshTmp() {
  const d = path.join(TEST_TMP, `c${++seq}`);
  fs.mkdirSync(d, { recursive: true });
  process.env.GHORC_TMP = d;
  process.env.GHORC_CAPACITY_HC_JSON = NO_TABS;
  delete process.env.GHORC_CAPACITY_HERDR_JSON;
  return d;
}
function scratch(label = 'x') {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `ghorc-clone-${label}-`)));
  made.push(d);
  return d;
}

function git(dir, args, o = {}) {
  const r = cp.spawnSync('git', args, { cwd: dir, encoding: o.buffer ? 'buffer' : 'utf8', input: o.input, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  if (o.raw) return r;
  if (r.status !== 0 && !o.allowFail) throw new Error(`git ${args.join(' ')} -> ${r.status}: ${r.stderr}`);
  return o.buffer ? r.stdout : String(r.stdout).trim();
}
const commit = (dir, msg) => git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-q', '-m', msg]);

const CFG = (extra = {}) => ({ isolation: { workerProfile: true, clone: true, ...extra } });
// A git project with one commit: a.txt (3 lines), b.txt, c.txt, bin.dat and .claude/ghorc.json. core.autocrlf false so bytes stay put.
function project({ iso = {}, files = {}, cfgObj, commitConfig = true, autocrlf = 'false' } = {}) {
  const dir = scratch('p');
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', autocrlf]);
  git(dir, ['config', 'user.name', 't']);
  git(dir, ['config', 'user.email', 't@x']);
  fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), '.claude/ghorc-out/\n.claude/worktrees/\n');
  const all = {
    'a.txt': 'one\ntwo\nthree\n',
    'b.txt': 'bee\n',
    'c.txt': 'sea\n',
    ...files,
  };
  for (const [f, v] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), v);
  }
  fs.writeFileSync(path.join(dir, 'bin.dat'), Buffer.from([0, 1, 2, 3, 13, 10, 255, 254, 0, 10]));
  fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.claude', 'ghorc.json'), JSON.stringify(cfgObj || CFG(iso)));
  git(dir, commitConfig ? ['add', '-A'] : ['add', '--', '.', ':!.claude']);
  commit(dir, 'base');
  const cfg = config.load(dir);
  assert.equal(cfg.invalid, undefined, `test config is valid: ${cfg.invalid}`);
  return { dir, root: projectRoot(dir), cfg, B: git(dir, ['rev-parse', 'HEAD']) };
}
// Re-reads the config after the test changed .claude/ghorc.json
const reload = (p) => {
  p.cfg = config.load(p.dir);
  return p.cfg;
};
function cli(p, args, env = {}) {
  const r = runScript('clone.cjs', '', { args: [...args, '--cwd', p.dir], env: { GHORC_TMP: process.env.GHORC_TMP, GHORC_CAPACITY_HC_JSON: NO_TABS, ...env } });
  return { ...r, lines: r.out.split(/\r?\n/).filter(Boolean) };
}
function prep(p, name = 'a-implementer', from = 'HEAD') {
  const r = clone.prepare(p.root, p.cfg, { name, from });
  assert.equal(r.code, 0, r.lines.join('\n'));
  return { ...r, C: clone.cloneDir(p.root, name) };
}
const take = (p, name, o = {}) => clone.take(p.root, p.cfg, { name, ...o });
const drop = (p, name, o = {}) => clone.drop(p.root, p.cfg, { name, ...o });
const wr = (C, f, v) => {
  fs.mkdirSync(path.dirname(path.join(C, f)), { recursive: true });
  fs.writeFileSync(path.join(C, f), v);
};
const intakeOf = (p, b) => path.join(p.dir, '.claude', 'worktrees', b);
const entry = (p, name = 'a-implementer') => clone.readEntry(p.root, name);
const link = (target, at) => fs.symlinkSync(target, at, WIN ? 'junction' : 'dir');
const canLinkFile = (() => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-clone-lnk-'));
  made.push(d);
  try {
    fs.writeFileSync(path.join(d, 't'), 'x');
    fs.symlinkSync(path.join(d, 't'), path.join(d, 'l'));
    return true;
  } catch {
    return false;
  }
})();
const sorted = (s) => s.split(/\r?\n/).filter(Boolean).sort();
const has = (lines, text) => lines.some((l) => l.includes(text));

// ---------------------------------------------------------------------------------------------------------------------
// prepare

T('prepare: no remote, no hooks, own objects, config copied', () => {
  freshTmp();
  const p = project();
  const r = cli(p, ['prepare', '--name', 'a-implementer', '--from', 'HEAD']);
  assert.equal(r.code, 0, r.out + r.err);
  const D = fwd(clone.clonesDir(p.root));
  const O = profile.outboxDir(p.root);
  assert.equal(r.lines.length, 5, r.out);
  assert.equal(r.lines[0], `clone: ${D}/a-implementer`);
  assert.equal(r.lines[1], `base: HEAD ${p.B}`);
  assert.equal(r.lines[2], `brief: ${O}/a-implementer-brief.md`);
  assert.equal(r.lines[3], `report: ${O}/a-implementer.md`);
  assert.equal(r.lines[4], `start: --cwd ${D}/a-implementer with the words of node "${fwd(path.resolve(__dirname, '..'))}/scripts/worker-profile.cjs" --args`);
  const C = clone.cloneDir(p.root, 'a-implementer');
  assert.equal(git(C, ['remote']), '');
  assert.equal(fs.existsSync(path.join(C, '.git', 'hooks')), false);
  let files = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else {
        files++;
        assert.equal(fs.lstatSync(f).nlink, 1, `${f} has no other hard link`);
      }
    }
  };
  walk(path.join(C, '.git', 'objects'));
  assert.ok(files > 0);
  assert.equal(fs.readFileSync(path.join(C, '.claude', 'ghorc.json'), 'utf8'), fs.readFileSync(path.join(p.dir, '.claude', 'ghorc.json'), 'utf8'));
  const e = entry(p);
  assert.equal(e.state, 'ready');
  assert.equal(e.base, p.B);
  assert.equal(e.anchor, p.B);
  assert.equal(e.root, canonPath(p.root));
  assert.equal(e.from, 'HEAD');
  assert.equal(git(C, ['rev-parse', 'HEAD']), p.B);
  assert.equal(git(C, ['status', '--porcelain']), '');
});

T('prepare: refusals', () => {
  freshTmp();
  const off = project({ cfgObj: { isolation: { workerProfile: true } } });
  let r = clone.prepare(off.root, off.cfg, { name: 'a-implementer', from: 'HEAD' });
  assert.equal(r.code, 1);
  assert.deepEqual(r.lines, ['clone: isolation.clone is off in .claude/ghorc.json, so worker clones are not used.']);
  const p = project();
  r = clone.prepare(p.root, p.cfg, { name: 'x-integrator', from: 'HEAD' });
  assert.deepEqual(r.lines, ['clone: x-integrator is not a worker name whose role is in isolation.cloneRoles (implementer, reviewer, reviewer-critical, scout).']);
  r = clone.prepare(p.root, p.cfg, { name: 'lead-a', from: 'HEAD' });
  assert.equal(r.code, 1);
  assert.match(r.lines[0], /^clone: lead-a is not a worker name/);
  prep(p);
  r = clone.prepare(p.root, p.cfg, { name: 'a-implementer', from: 'HEAD' });
  assert.equal(r.code, 1);
  const D = fwd(clone.clonesDir(p.root));
  assert.equal(r.lines[0], `clone: a-implementer already has a clone (ready) at ${D}/a-implementer; take its result, or drop it: node "${fwd(path.resolve(__dirname, '..'))}/scripts/clone.cjs" drop --name a-implementer.`);
  fs.mkdirSync(path.join(D, 'b-implementer'));
  r = clone.prepare(p.root, p.cfg, { name: 'b-implementer', from: 'HEAD' });
  assert.equal(r.lines[0], `clone: ${D}/b-implementer exists without a registry entry; remove it by hand, then prepare again.`);
  r = clone.prepare(p.root, p.cfg, { name: 'c-implementer', from: 'nosuch' });
  assert.equal(r.code, 1);
  assert.match(r.lines[0], /^clone: nosuch is not a commit in this repository \(.+\)\.$/);
  r = clone.prepare(p.root, p.cfg, { name: 'c-implementer', from: '--help' });
  assert.match(r.lines[0], /^clone: --help is not a commit/, 'an option-like revision is data');
  assert.equal(fs.existsSync(clone.cloneDir(p.root, 'c-implementer')), false);
  // an invalid config is C-2
  r = clone.prepare(p.root, { ...p.cfg, invalid: 'bad' }, { name: 'c-implementer', from: 'HEAD' });
  assert.equal(r.lines[0], 'clone: .claude/ghorc.json is invalid (bad); fix it first (node scripts/check-config.cjs).');
});

T('prepare: session config differs', () => {
  freshTmp();
  const p = project();
  const rows = ['.claude/settings.json', '.claude/agents/a.md', 'CLAUDE.md', 'sub/CLAUDE.md', '.mcp.json', '.husky/pre-commit', '.env.local', '.Claude/Settings.json'];
  let i = 0;
  for (const f of rows) {
    const b = `s${i++}`;
    git(p.dir, ['checkout', '-q', '-b', b, 'main']);
    wr(p.dir, f, 'x\n');
    git(p.dir, ['add', '-A']);
    commit(p.dir, f);
    git(p.dir, ['checkout', '-q', 'main']);
    const r = clone.prepare(p.root, p.cfg, { name: `s${b}-implementer`, from: b });
    assert.equal(r.code, 1, `${f}: ${r.lines.join('|')}`);
    assert.match(r.lines[0], /^clone: s\d+ and this checkout's HEAD differ in session config paths, which a worker in the clone would load: /, f);
    assert.ok(r.lines[0].toLowerCase().includes(f.toLowerCase()), `${f} is named: ${r.lines[0]}`);
    assert.equal(fs.existsSync(clone.cloneDir(p.root, `s${b}-implementer`)), false);
    git(p.dir, ['clean', '-fdxq', '--', '.claude', 'sub', '.husky', '.mcp.json', 'CLAUDE.md', '.env.local']);
  }
  // more than ten paths: "and <k> more"
  git(p.dir, ['checkout', '-q', '-b', 'many', 'main']);
  for (let k = 0; k < 12; k++) wr(p.dir, `.claude/m${k}.md`, 'x');
  git(p.dir, ['add', '-A']);
  commit(p.dir, 'many');
  git(p.dir, ['checkout', '-q', 'main']);
  let r = clone.prepare(p.root, p.cfg, { name: 'many-implementer', from: 'many' });
  assert.match(r.lines[0], / and 2 more\. Bring this checkout to that config first/);
  // an older config in B is refused too: the lead's HEAD is on the branch with the change, B is main
  git(p.dir, ['checkout', '-q', 's0']);
  r = clone.prepare(p.root, p.cfg, { name: 'old-implementer', from: 'main' });
  assert.equal(r.code, 1, 'both directions count');
  git(p.dir, ['checkout', '-q', 'main']);
  // an ordinary source file and the ghorc.json itself do not count
  git(p.dir, ['checkout', '-q', '-b', 'src', 'main']);
  wr(p.dir, 'src/a.js', 'x\n');
  git(p.dir, ['add', '-A']);
  commit(p.dir, 'src');
  git(p.dir, ['checkout', '-q', 'main']);
  r = clone.prepare(p.root, p.cfg, { name: 'src-implementer', from: 'src' });
  assert.equal(r.code, 0, r.lines.join('\n'));
  git(p.dir, ['checkout', '-q', '-b', 'gj', 'main']);
  wr(p.dir, '.claude/ghorc.json', JSON.stringify({ ...CFG(), checks: { fast: 'true' } }));
  git(p.dir, ['add', '-A']);
  commit(p.dir, 'gj');
  git(p.dir, ['checkout', '-q', 'main']);
  r = clone.prepare(p.root, p.cfg, { name: 'gj-implementer', from: 'gj' });
  assert.equal(r.code, 0, r.lines.join('\n'));
  // cloneSensitive and a relative core.hooksPath are refused like session config
  git(p.dir, ['checkout', '-q', '-b', 'sec', 'main']);
  wr(p.dir, 'secrets/k.txt', 'k');
  git(p.dir, ['add', '-A']);
  commit(p.dir, 'sec');
  git(p.dir, ['checkout', '-q', 'main']);
  const cfgS = { ...p.cfg, isolation: { ...p.cfg.isolation, cloneSensitive: ['secrets/**'] } };
  r = clone.prepare(p.root, cfgS, { name: 'sec-implementer', from: 'sec' });
  assert.equal(r.code, 1);
  assert.match(r.lines[0], /secrets\/k\.txt/);
  git(p.dir, ['checkout', '-q', '-b', 'hk', 'main']);
  wr(p.dir, 'tools/hooks/pre-commit', 'x');
  git(p.dir, ['add', '-A']);
  commit(p.dir, 'hk');
  git(p.dir, ['checkout', '-q', 'main']);
  git(p.dir, ['config', 'core.hooksPath', 'tools/hooks']);
  r = clone.prepare(p.root, p.cfg, { name: 'hk-implementer', from: 'hk' });
  assert.equal(r.code, 1);
  assert.match(r.lines[0], /tools\/hooks\/pre-commit/);
});

T('prepare: untracked ghorc.json is copied and a take is silent about it', () => {
  freshTmp();
  const p = project({ commitConfig: false });
  assert.equal(git(p.dir, ['ls-files', '.claude']), '');
  const { C } = prep(p);
  assert.equal(fs.readFileSync(path.join(C, '.claude', 'ghorc.json'), 'utf8'), fs.readFileSync(path.join(p.dir, '.claude', 'ghorc.json'), 'utf8'));
  wr(C, 'a.txt', 'one\nTWO\nthree\n');
  const r = take(p, 'a-implementer', { branch: 'pkg' });
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.equal(r.lines.length, 2, r.lines.join('\n'));
  assert.equal(git(intakeOf(p, 'pkg'), ['diff', '--cached', '--name-only']), 'a.txt');
  // a tracked ghorc.json changed locally in the lead checkout is copied the same way
  const q = project();
  wr(q.dir, '.claude/ghorc.json', JSON.stringify({ ...CFG(), checks: { fast: 'true' } }));
  const c2 = prep(q).C;
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(c2, '.claude', 'ghorc.json'), 'utf8')).checks, { fast: 'true' });
  const t2 = take(q, 'a-implementer', { branch: 'pkg' });
  assert.equal(t2.lines[0], 'take a-implementer: nothing new since the base ' + q.B.slice(0, 7) + '.', t2.lines.join('\n'));
  assert.equal(t2.lines.length, 1);
  // a worker who changes it is listed
  wr(c2, '.claude/ghorc.json', '{}');
  const t3 = take(q, 'a-implementer', { branch: 'pkg2' });
  assert.ok(has(t3.lines, '- .claude/ghorc.json: session config'), t3.lines.join('\n'));
});

T('prepare: line endings follow the project', () => {
  freshTmp();
  const p = project({ files: { 'lf.txt': 'one\ntwo\n' }, autocrlf: 'false' });
  const { C } = prep(p);
  assert.equal(fs.readFileSync(path.join(C, 'lf.txt'), 'utf8'), 'one\ntwo\n');
  assert.equal(git(C, ['config', '--local', 'core.autocrlf']), 'false');
  const r = take(p, 'a-implementer', { branch: 'pkg' });
  assert.equal(r.code, 0);
  assert.deepEqual(r.lines.filter((l) => !l.startsWith('note:')), [`take a-implementer: nothing new since the base ${p.B.slice(0, 7)}.`]);
  // a project with autocrlf true: the clone follows it, and an untouched checkout still takes nothing
  const q = project({ files: { 'lf.txt': 'one\ntwo\n' }, autocrlf: 'true' });
  const c2 = prep(q).C;
  assert.equal(git(c2, ['config', '--local', 'core.autocrlf']), 'true');
  assert.equal(fs.readFileSync(path.join(c2, 'lf.txt'), 'utf8'), 'one\r\ntwo\r\n');
  const r2 = take(q, 'a-implementer', { branch: 'pkg' });
  assert.deepEqual(r2.lines.filter((l) => !l.startsWith('note:')), [`take a-implementer: nothing new since the base ${q.B.slice(0, 7)}.`]);
});

T('prepare: seeds', () => {
  freshTmp();
  const p = project({ iso: { cloneSeed: ['node_modules'] }, files: { '.gitignore': 'node_modules/\n' } });
  wr(p.dir, 'node_modules/x/index.js', 'module.exports = 1;\n');
  let linked = false;
  if (canLinkFile) {
    fs.symlinkSync(path.join(p.dir, 'a.txt'), path.join(p.dir, 'node_modules', 'x', 'lnk.js'));
    linked = true;
  }
  const r = clone.prepare(p.root, p.cfg, { name: 'a-implementer', from: 'HEAD' });
  assert.equal(r.code, 0, r.lines.join('\n'));
  const C = clone.cloneDir(p.root, 'a-implementer');
  assert.equal(fs.readFileSync(path.join(C, 'node_modules', 'x', 'index.js'), 'utf8'), 'module.exports = 1;\n');
  assert.equal(fs.existsSync(path.join(C, 'node_modules', 'x', 'lnk.js')), false);
  assert.ok(has(r.lines, `note: seeds copied: 1 files, 0.0 MB; ${linked ? 1 : 0} links skipped`), r.lines.join('\n'));
  // seeds are ignored files: never taken, never listed
  const t = take(p, 'a-implementer', { branch: 'pkg' });
  assert.equal(t.lines.length, 1);
  assert.match(t.lines[0], /nothing new/);
  // a seed that is not ignored
  const q = project({ iso: { cloneSeed: ['src'] } });
  wr(q.dir, 'src/a.js', 'x');
  const r2 = clone.prepare(q.root, q.cfg, { name: 'a-implementer', from: 'HEAD' });
  assert.equal(r2.code, 1);
  assert.equal(r2.lines[0], 'clone: seed src is not ignored by git in this checkout; only ignored paths (dependencies, build caches) can be seeded.');
  assert.equal(fs.existsSync(clone.cloneDir(q.root, 'a-implementer')), false);
  // a seed that would leave the project
  // (the config validation now refuses such a seed at load, so the cfg object is built here; prepare must still refuse it)
  const w = project({ iso: { cloneSeed: ['x'] }, files: { '.gitignore': 'x\n' } });
  const wcfg = { ...w.cfg, isolation: { ...w.cfg.isolation, cloneSeed: ['../x'] } };
  const r3 = clone.prepare(w.root, wcfg, { name: 'a-implementer', from: 'HEAD' });
  assert.equal(r3.code, 1);
  assert.match(r3.lines[0], /^clone: seed \.\.\/x is not ignored/);
});

// ---------------------------------------------------------------------------------------------------------------------
// take

T('take: modified, added, deleted, renamed, binary', () => {
  freshTmp();
  const p = project();
  const { C } = prep(p);
  wr(C, 'a.txt', 'one\nTWO\nthree\n');
  wr(C, 'new.txt', 'brand new\n');
  fs.rmSync(path.join(C, 'b.txt'));
  fs.renameSync(path.join(C, 'c.txt'), path.join(C, 'd.txt'));
  const bin = Buffer.from([9, 0, 13, 10, 0, 255, 1, 13, 13, 10]);
  fs.writeFileSync(path.join(C, 'bin.dat'), bin);
  const r = take(p, 'a-implementer', { branch: 'pkg' });
  assert.equal(r.code, 0, r.lines.join('\n'));
  const I = fwd(intakeOf(p, 'pkg'));
  assert.deepEqual(r.lines, [`take a-implementer #1: 4 files written, 2 deleted, staged in ${I} (branch pkg); nothing is committed.`, `review: git -C ${I} diff --cached`]);
  assert.deepEqual(sorted(git(I, ['diff', '--cached', '--name-status'])), ['A\tnew.txt', 'D\tb.txt', 'M\ta.txt', 'M\tbin.dat', 'R100\tc.txt\td.txt'].sort());
  assert.ok(fs.readFileSync(path.join(I, 'bin.dat')).equals(bin), 'the binary file is byte-equal');
  assert.equal(git(I, ['rev-parse', 'HEAD']), p.B, 'nothing is committed');
  assert.equal(git(p.dir, ['rev-parse', 'refs/ghorc/takes/a-implementer^']), p.B);
  assert.equal(git(p.dir, ['rev-parse', 'refs/heads/pkg']), p.B);
  const e = entry(p);
  assert.equal(e.state, 'taken');
  assert.equal(e.takes.length, 1);
  assert.equal(e.takes[0].k, 1);
  assert.equal(e.takes[0].parent, p.B);
  assert.deepEqual(e.intake, { dir: I, branch: 'pkg' });
  assert.equal(git(p.dir, ['log', '-1', '--format=%s', 'refs/ghorc/takes/a-implementer']), 'ghorc take a-implementer #1');
  assert.equal(fs.readdirSync(clone.metaDir(p.root)).filter((f) => /\.take-/.test(f)).length, 0, 'the work directory is gone');
  // the project's own checkout is untouched
  assert.equal(git(p.dir, ['status', '--porcelain']), '');
});

T('take: exec bit (posix only)', { skip: WIN ? 'posix only' : false }, () => {
  freshTmp();
  const p = project({ files: { 'run.sh': '#!/bin/sh\necho hi\n' } });
  const { C } = prep(p);
  fs.writeFileSync(path.join(C, 'run.sh'), '#!/bin/sh\necho ho\n');
  fs.chmodSync(path.join(C, 'run.sh'), 0o755);
  wr(C, 'tool.sh', '#!/bin/sh\n');
  fs.chmodSync(path.join(C, 'tool.sh'), 0o755);
  const r = take(p, 'a-implementer', { branch: 'pkg' });
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.match(git(intakeOf(p, 'pkg'), ['ls-files', '-s', 'run.sh']), /^100755 /);
  assert.match(git(intakeOf(p, 'pkg'), ['ls-files', '-s', 'tool.sh']), /^100755 /);
});

T('take: worker commits are not taken', () => {
  freshTmp();
  const p = project();
  const { C } = prep(p);
  wr(C, 'new.txt', 'committed by the worker\n');
  git(C, ['add', '-A']);
  git(C, ['-c', 'user.name=w', '-c', 'user.email=w@x', 'commit', '-q', '-m', 'worker commit']);
  const wc = git(C, ['rev-parse', 'HEAD']);
  wr(C, 'a.txt', 'one\nTWO\nthree\n');
  const r = take(p, 'a-implementer', { branch: 'pkg' });
  assert.equal(r.code, 0, r.lines.join('\n'));
  const I = intakeOf(p, 'pkg');
  assert.equal(git(I, ['rev-parse', 'HEAD']), p.B);
  assert.deepEqual(sorted(git(I, ['diff', '--cached', '--name-status'])), ['A\tnew.txt', 'M\ta.txt']);
  assert.notEqual(git(p.dir, ['cat-file', '-e', wc], { raw: true }).status, 0, 'the worker commit is not in the project');
});

T('take: not taken', () => {
  freshTmp();
  const p = project({ iso: { cloneSensitive: ['secrets/**'], cloneMaxFileMb: 1 } });
  const { C } = prep(p);
  const outside = scratch('out');
  fs.writeFileSync(path.join(outside, 'outside.txt'), 'outside\n');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret\n');
  wr(C, 'ok.txt', 'ok\n');
  const expect = new Map();
  fs.linkSync(path.join(outside, 'outside.txt'), path.join(C, 'hl.txt'));
  expect.set('hl.txt', 'hard link');
  link(outside, path.join(C, 'jx'));
  if (WIN) {
    expect.set('jx/secret.txt', 'link in path');
    expect.set('jx/outside.txt', 'link in path');
  } else expect.set('jx', 'symlink');
  if (canLinkFile) {
    fs.symlinkSync(path.join(outside, 'outside.txt'), path.join(C, 'sl.txt'));
    expect.set('sl.txt', 'symlink');
  }
  wr(C, '.claude/settings.json', '{}');
  expect.set('.claude/settings.json', 'session config');
  wr(C, '.env', 'K=v\n');
  expect.set('.env', 'session config');
  wr(C, 'secrets/k.txt', 'k\n');
  expect.set('secrets/k.txt', 'sensitive (isolation.cloneSensitive)');
  fs.writeFileSync(path.join(C, 'big.bin'), Buffer.alloc(1.5 * 1048576, 7));
  expect.set('big.bin', 'too large (1.5 MB, isolation.cloneMaxFileMb is 1)');
  fs.mkdirSync(path.join(C, 'nest'));
  git(path.join(C, 'nest'), ['init', '-q']);
  wr(C, 'nest/f.txt', 'f\n');
  expect.set('nest', 'nested repository');
  if (!WIN) {
    wr(C, 'con.txt', 'c\n');
    expect.set('con.txt', 'not a portable path');
    wr(C, 'trail.', 't\n');
    expect.set('trail.', 'not a portable path');
    wr(C, 'A.txt', 'upper\n');
    expect.set('A.txt', 'case collision with a.txt');
  }
  const r = take(p, 'a-implementer', { branch: 'pkg' });
  assert.equal(r.code, 0, r.lines.join('\n'));
  const D = fwd(clone.clonesDir(p.root));
  const I = fwd(intakeOf(p, 'pkg'));
  assert.equal(r.lines[0], `take a-implementer #1: 1 files written, 0 deleted, staged in ${I} (branch pkg); nothing is committed.`);
  assert.equal(r.lines[1], `review: git -C ${I} diff --cached`);
  assert.equal(r.lines[2], `not taken (tell the owner; the files stay in ${D}/a-implementer until drop): ${expect.size}`);
  const printed = new Map(r.lines.slice(3).map((l) => /^- (.*): ([^:]*(?:\(.*\))?[^:]*)$/.exec(l)).filter(Boolean).map((m) => [m[1], m[2]]));
  for (const [f, why] of expect) assert.equal(printed.get(f), why, `${f}: ${r.lines.join('\n')}`);
  assert.equal(r.lines.length, 3 + expect.size);
  const file = fs.readFileSync(clone.notTakenPath(p.root, 'a-implementer'), 'utf8').split('\n');
  assert.match(file[0], /^# a-implementer take #1 \d{4}-\d\d-\d\dT[\d:.]+Z; the files stay in .+\/a-implementer until drop$/);
  for (const [f, why] of expect) assert.ok(file.includes(`${why}\t${f}`), `${f} is in the list file`);
  const staged = git(I, ['ls-files']).split('\n');
  assert.deepEqual(staged.filter((f) => /^(hl|sl)\.txt$|^jx|^\.claude\/settings|^\.env|^secrets|^big|^nest|^con|^trail|^A\.txt/.test(f)), [], 'none reaches the intake');
  assert.ok(staged.includes('ok.txt'));
  assert.equal(fs.existsSync(path.join(outside, 'secret.txt')), true);
});

T('take: a relative core.hooksPath directory is not taken', () => {
  freshTmp();
  const p = project();
  git(p.dir, ['config', 'core.hooksPath', 'tools/hooks']);
  const { C } = prep(p);
  wr(C, 'tools/hooks/pre-commit', '#!/bin/sh\n');
  wr(C, 'tools/other.txt', 'ok\n');
  const r = take(p, 'a-implementer', { branch: 'pkg' });
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.ok(has(r.lines, '- tools/hooks/pre-commit: session config'), r.lines.join('\n'));
  assert.equal(git(intakeOf(p, 'pkg'), ['diff', '--cached', '--name-only']), 'tools/other.txt');
});

T('take: limits', () => {
  freshTmp();
  const p = project({ iso: { cloneMaxFiles: 3 } });
  const { C } = prep(p);
  for (let i = 0; i < 4; i++) wr(C, `n${i}.txt`, 'x');
  let r = take(p, 'a-implementer', { branch: 'pkg' });
  assert.equal(r.code, 1);
  assert.equal(r.lines[0], 'clone: 4 changed files to take, more than isolation.cloneMaxFiles (3); nothing was taken. Generated files that belong in .gitignore are the usual cause; otherwise the owner raises the limit.');
  assert.equal(fs.existsSync(intakeOf(p, 'pkg')), false, 'no intake created');
  assert.equal(git(p.dir, ['branch', '--list', 'pkg']), '');
  assert.equal(entry(p).takes.length, 0);
  const q = project({ iso: { cloneMaxTotalMb: 1 } });
  const c2 = prep(q).C;
  fs.writeFileSync(path.join(c2, 'm1.bin'), Buffer.alloc(0.6 * 1048576, 1));
  fs.writeFileSync(path.join(c2, 'm2.bin'), Buffer.alloc(0.6 * 1048576, 2));
  r = take(q, 'a-implementer', { branch: 'pkg' });
  assert.equal(r.code, 1);
  assert.equal(r.lines[0], 'clone: 1.2 MB of changed files, more than isolation.cloneMaxTotalMb (1); nothing was taken.');
  assert.equal(fs.existsSync(intakeOf(q, 'pkg')), false);
});

T('take: second take applies only the delta', () => {
  freshTmp();
  const p = project();
  const { C } = prep(p);
  wr(C, 'a.txt', 'one\nTWO\nthree\n');
  let r = take(p, 'a-implementer', { branch: 'pkg' });
  assert.equal(r.code, 0, r.lines.join('\n'));
  const I = intakeOf(p, 'pkg');
  commit(I, 'first take');
  wr(C, 'c.txt', 'sea changed\n');
  r = take(p, 'a-implementer');
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.match(r.lines[0], /^take a-implementer #2: 2 files written, 0 deleted, staged in .+ \(branch pkg\); nothing is committed\.$/);
  assert.deepEqual(git(I, ['diff', '--cached', '--name-status']).split('\n'), ['M\tc.txt']);
  const e = entry(p);
  assert.equal(e.takes.length, 2);
  assert.equal(e.takes[1].parent, e.takes[0].commit);
  assert.equal(git(p.dir, ['rev-parse', 'refs/ghorc/takes/a-implementer^']), e.takes[0].commit);
  // --full into a fresh worktree at the base: both edits
  const F = path.join(p.dir, '.claude', 'worktrees', 'full');
  git(p.dir, ['worktree', 'add', '-q', '-b', 'full', F, p.B]);
  r = take(p, 'a-implementer', { into: F, full: true });
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.deepEqual(sorted(git(F, ['diff', '--cached', '--name-status'])), ['M\ta.txt', 'M\tc.txt']);
  assert.equal(entry(p).takes[2].parent, p.B);
  assert.equal(entry(p).intake.dir, fwd(F));
});

T('take: nothing new', () => {
  freshTmp();
  const p = project();
  const { C } = prep(p);
  wr(C, 'a.txt', 'one\nTWO\nthree\n');
  assert.equal(take(p, 'a-implementer', { branch: 'pkg' }).code, 0);
  const r = take(p, 'a-implementer');
  assert.equal(r.code, 0);
  assert.deepEqual(r.lines, ['take a-implementer: nothing new since take #1.']);
  assert.equal(entry(p).takes.length, 1);
  // a not-taken list still prints
  wr(C, '.env', 'K=v\n');
  const r2 = take(p, 'a-implementer');
  assert.equal(r2.code, 0);
  assert.equal(r2.lines[0], 'take a-implementer: nothing new since take #1.');
  assert.ok(has(r2.lines, '- .env: session config'));
});

T('take: conflict leaves the intake as it was', () => {
  freshTmp();
  const p = project();
  const { C } = prep(p);
  wr(C, 'c.txt', 'sea changed\n');
  assert.equal(take(p, 'a-implementer', { branch: 'pkg' }).code, 0);
  const I = intakeOf(p, 'pkg');
  commit(I, 'first take');
  wr(I, 'a.txt', 'one\nTWO-intake\nthree\n');
  git(I, ['add', 'a.txt']);
  commit(I, 'intake edit');
  const head = git(I, ['rev-parse', 'HEAD']);
  wr(C, 'a.txt', 'one\nTWO-clone\nthree\n');
  const r = take(p, 'a-implementer');
  assert.equal(r.code, 1, r.lines.join('\n'));
  assert.equal(r.lines[0], `clone: take #2 of a-implementer conflicts with pkg in a.txt; the intake is back as it was. To apply it by hand: git -C ${fwd(I)} cherry-pick --no-commit refs/ghorc/takes/a-implementer, resolve the conflicts, then commit.`);
  assert.equal(git(I, ['status', '--porcelain', '--untracked-files=all']), '');
  assert.equal(git(I, ['rev-parse', 'HEAD']), head);
  assert.equal(entry(p).takes.length, 1, 'the failed take is not recorded');
  assert.ok(git(p.dir, ['rev-parse', 'refs/ghorc/takes/a-implementer']), 'the ref is there for a by-hand apply');
});

T('take: dirty intake, no intake option, existing branch, not a worktree', () => {
  freshTmp();
  const p = project();
  const { C } = prep(p);
  wr(C, 'a.txt', 'one\nTWO\nthree\n');
  let r = take(p, 'a-implementer');
  assert.equal(r.code, 1);
  assert.equal(r.lines[0], 'clone: the first take of a-implementer needs --branch <new branch> (take makes a worktree at .claude/worktrees/<branch> from the base) or --into <an existing clean worktree>.');
  r = take(p, 'a-implementer', { branch: 'main' });
  assert.equal(r.lines[0], 'clone: branch main already exists; pick another name, or use --into <its worktree>.');
  r = take(p, 'a-implementer', { branch: 'a b' });
  assert.equal(r.lines[0], 'clone: branch a b is not a valid branch name; pick another name, or use --into <its worktree>.');
  r = take(p, 'a-implementer', { branch: '-x' });
  assert.match(r.lines[0], /is not a valid branch name/);
  const plain = scratch('plain');
  r = take(p, 'a-implementer', { into: plain });
  assert.equal(r.lines[0], `clone: ${fwd(plain)} is not a worktree of this repository (git worktree list).`);
  assert.equal(entry(p).takes.length, 0);
  assert.equal(git(p.dir, ['rev-parse', '-q', '--verify', 'refs/ghorc/takes/a-implementer'], { allowFail: true }), '', 'a refused intake leaves no ref');
  r = take(p, 'a-implementer', { branch: 'pkg/one' });
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.ok(fs.existsSync(path.join(p.dir, '.claude', 'worktrees', 'pkg-one')), 'a "/" in the branch becomes "-" in the directory');
  wr(C, 'c.txt', 'sea changed\n');
  r = take(p, 'a-implementer');
  assert.equal(r.code, 1);
  assert.equal(r.lines[0], `clone: the intake ${fwd(path.join(p.dir, '.claude', 'worktrees', 'pkg-one'))} has uncommitted changes; commit or discard the previous take first.`);
  // the clones directory is never an intake, whatever a worktree list says about it
  r = take(p, 'a-implementer', { into: C });
  assert.match(r.lines[0], /is not a worktree of this repository/);
});

T('take: a worker .gitattributes picks no filter', () => {
  freshTmp();
  const p = project();
  const marker = fwd(path.join(scratch('mk'), 'filter-ran'));
  git(p.dir, ['config', 'filter.probe.clean', `touch ${marker}; cat`]);
  git(p.dir, ['config', 'filter.probe.smudge', 'cat']);
  const { C } = prep(p);
  assert.equal(fs.existsSync(marker), false);
  wr(C, '.gitattributes', '* filter=probe\n');
  wr(C, 'a.txt', 'one\nTWO\nthree\n');
  const r = take(p, 'a-implementer', { branch: 'pkg' });
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.equal(fs.existsSync(marker), false, 'the owner filter did not run on worker content');
  assert.ok(has(r.lines, '- .gitattributes: session config'));
  assert.equal(git(intakeOf(p, 'pkg'), ['diff', '--cached', '--name-only']), 'a.txt');
});

T('take: no hooks run', () => {
  freshTmp();
  const p = project();
  const { C } = prep(p);
  const F = path.join(p.dir, '.claude', 'worktrees', 'into');
  git(p.dir, ['worktree', 'add', '-q', '-b', 'into', F, p.B]);
  const marker = fwd(path.join(scratch('hk'), 'hook-ran'));
  const hook = path.join(p.dir, '.git', 'hooks', 'reference-transaction');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
  git(p.dir, ['update-ref', 'refs/heads/probe', p.B]);
  assert.equal(fs.existsSync(marker), true, 'the project hook fires for a plain git command');
  fs.rmSync(marker);
  wr(C, 'a.txt', 'one\nTWO\nthree\n');
  const r = take(p, 'a-implementer', { into: F });
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.equal(fs.existsSync(marker), false, 'take ran no project hook');
  const d = drop(p, 'a-implementer', { discard: true });
  assert.equal(d.code, 0, d.lines.join('\n'));
  assert.equal(fs.existsSync(marker), false, 'drop ran no project hook');
});

T('take: refused while working', () => {
  freshTmp();
  const p = project();
  const { C } = prep(p);
  wr(C, 'a.txt', 'one\nTWO\nthree\n');
  const row = (status) => JSON.stringify({ terminals: [{ name: 'a-implementer', state: 'live', status, cwd: C }] });
  process.env.GHORC_CAPACITY_HC_JSON = row('working');
  let r = take(p, 'a-implementer', { branch: 'pkg' });
  assert.equal(r.code, 1);
  assert.equal(r.lines[0], 'clone: a-implementer is still working; take its result after its report line (DONE or BLOCKED).');
  assert.equal(fs.existsSync(intakeOf(p, 'pkg')), false);
  process.env.GHORC_CAPACITY_HC_JSON = row('idle');
  r = take(p, 'a-implementer', { branch: 'pkg' });
  assert.equal(r.code, 0, r.lines.join('\n'));
  // an unreadable list adds a note and goes on
  fs.rmSync(path.join(p.dir, '.claude', 'worktrees'), { recursive: true, force: true });
  git(p.dir, ['worktree', 'prune']);
  git(p.dir, ['branch', '-D', 'pkg']);
  wr(C, 'c.txt', 'sea changed\n');
  process.env.GHORC_CAPACITY_HC_JSON = 'not json';
  r = take(p, 'a-implementer', { branch: 'pkg2' });
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.equal(r.lines[0], "note: the tab list could not be read; take only after a-implementer's report line.");
});

// ---------------------------------------------------------------------------------------------------------------------
// drop, list

T('drop', () => {
  freshTmp();
  const p = project();
  const { C } = prep(p);
  const outside = scratch('out');
  fs.writeFileSync(path.join(outside, 'target.txt'), 'target\n');
  link(outside, path.join(C, 'jx'));
  wr(C, 'a.txt', 'one\nTWO\nthree\n');
  const D = fwd(clone.clonesDir(p.root));
  let r = drop(p, 'a-implementer');
  assert.equal(r.code, 1);
  assert.match(r.lines[0], /^clone: a-implementer has \d+ changed files that were never taken and \d+ paths listed as not taken; take them, or drop --discard once the owner has seen the list \(.+\/\.meta\/a-implementer\.not-taken\.txt\)\.$/);
  assert.ok(fs.existsSync(C));
  assert.equal(take(p, 'a-implementer', { branch: 'pkg' }).code, 0);
  r = drop(p, 'a-implementer');
  assert.equal(r.code, 1, 'the not-taken list is not empty');
  assert.match(r.lines[0], /has 0 changed files that were never taken and \d+ paths listed as not taken/);
  r = drop(p, 'a-implementer', { discard: true });
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.deepEqual(r.lines, [`dropped a-implementer: ${D}/a-implementer removed, refs/ghorc/takes/a-implementer deleted; the intake and its branch are untouched.`]);
  assert.equal(fs.existsSync(C), false);
  assert.equal(entry(p), null);
  assert.equal(fs.existsSync(clone.notTakenPath(p.root, 'a-implementer')), false);
  assert.equal(git(p.dir, ['rev-parse', '-q', '--verify', 'refs/ghorc/takes/a-implementer'], { allowFail: true }), '');
  assert.equal(fs.existsSync(path.join(outside, 'target.txt')), true, 'the target of a link in the clone is still there');
  assert.ok(fs.existsSync(intakeOf(p, 'pkg')), 'the intake stays');
  assert.equal(git(p.dir, ['branch', '--list', 'pkg']).trim().replace('+ ', ''), 'pkg');

  // after a take with nothing new, no --discard is needed
  const q = project();
  const c2 = prep(q).C;
  wr(c2, 'a.txt', 'one\nTWO\nthree\n');
  assert.equal(take(q, 'a-implementer', { branch: 'pkg' }).code, 0);
  assert.match(take(q, 'a-implementer').lines[0], /nothing new/);
  r = drop(q, 'a-implementer');
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.equal(fs.existsSync(c2), false);
  // a clone nobody touched drops too
  prep(q);
  assert.equal(drop(q, 'a-implementer').code, 0);

  // a live tab
  prep(q);
  process.env.GHORC_CAPACITY_HC_JSON = JSON.stringify({ terminals: [{ name: 'a-implementer', state: 'live', status: 'idle', cwd: 'x' }] });
  r = drop(q, 'a-implementer', { discard: true });
  assert.equal(r.code, 1);
  assert.equal(r.lines[0], 'clone: a-implementer still has a live tab; close it first.');
  process.env.GHORC_CAPACITY_HC_JSON = NO_TABS;

  // a preparing entry drops without a compute, whatever is in the directory
  const c3 = clone.cloneDir(q.root, 'a-implementer');
  wr(c3, 'junk.txt', 'x');
  const e = entry(q);
  fs.writeFileSync(clone.entryPath(q.root, 'a-implementer'), JSON.stringify({ ...e, state: 'preparing' }));
  r = drop(q, 'a-implementer');
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.equal(fs.existsSync(c3), false);
  // no entry
  r = drop(q, 'a-implementer');
  assert.equal(r.lines[0], `clone: no clone named a-implementer (node "${fwd(path.resolve(__dirname, '..'))}/scripts/clone.cjs" list shows them).`);
  r = drop(q, '../x');
  assert.match(r.lines[0], /^clone: no clone named \.\.\/x/);
});

T('list', () => {
  freshTmp();
  const p = project();
  assert.deepEqual(clone.list(p.root).lines, ['no clones']);
  prep(p, 'a-implementer');
  prep(p, 'b-reviewer');
  const D = clone.clonesDir(p.root);
  fs.mkdirSync(path.join(D, 'stray'));
  const r = cli(p, ['list']);
  assert.equal(r.code, 0);
  assert.equal(r.lines.length, 3, r.out);
  assert.equal(r.lines[0], `a-implementer  ready  base ${p.B.slice(0, 7)}  takes 0  0d  ${fwd(D)}/a-implementer`);
  assert.equal(r.lines[1], `b-reviewer  ready  base ${p.B.slice(0, 7)}  takes 0  0d  ${fwd(D)}/b-reviewer`);
  assert.equal(r.lines[2], `orphan: ${fwd(D)}/stray (no registry entry; remove it by hand)`);
  const ents = clone.listEntries(p.root);
  assert.deepEqual(ents.entries.map((e) => e.name), ['a-implementer', 'b-reviewer']);
  assert.equal(ents.orphans.length, 1);
});

// ---------------------------------------------------------------------------------------------------------------------
// hardening: nested repositories, hook runners, the lock, the hooks directory

// A repository in the clone whose config makes git run a program: core.fsmonitor writes the marker file.
function plantRepo(dir, marker) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q']);
  const script = path.join(dir, '.git', 'fsm.sh');
  fs.writeFileSync(script, `#!/bin/sh\ntouch "${fwd(marker)}"\n`, { mode: 0o755 });
  fs.appendFileSync(path.join(dir, '.git', 'config'), `[core]\n\tfsmonitor = "${fwd(script)}"\n`);
}

T('boundary: a nested repository in the clone is never entered (gitlink in the base, untracked directory)', () => {
  freshTmp();
  const p = project();
  git(p.dir, ['update-index', '--add', '--cacheinfo', `160000,${p.B},sub`]);
  commit(p.dir, 'gitlink');
  p.B = git(p.dir, ['rev-parse', 'HEAD']);
  const { C } = prep(p);
  const probe = scratch('nest');
  const marker = path.join(probe, 'ran');
  fs.rmSync(path.join(C, 'sub'), { recursive: true, force: true });
  plantRepo(path.join(C, 'sub'), marker);
  wr(C, 'sub/f.txt', 'f\n');
  plantRepo(path.join(C, 'x'), marker);
  wr(C, 'x/f.txt', 'f\n');
  wr(C, 'a.txt', 'one\nTWO\nthree\n');
  // the planted config does fire for a plain git command in the clone, so the test can tell
  git(C, ['-c', 'core.fsmonitor=false', 'status', '--porcelain'], { allowFail: true });
  git(path.join(C, 'sub'), ['status', '--porcelain'], { allowFail: true });
  assert.equal(fs.existsSync(marker), true, 'a plain git command run inside the nested repository fires the planted config');
  fs.rmSync(marker);
  const r = take(p, 'a-implementer', { branch: 'pkg' });
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.equal(fs.existsSync(marker), false, 'take ran nothing from a nested repository');
  assert.ok(has(r.lines, '- sub: submodule'), r.lines.join('\n'));
  assert.ok(has(r.lines, '- x: nested repository'), r.lines.join('\n'));
  assert.deepEqual(git(intakeOf(p, 'pkg'), ['diff', '--cached', '--name-only']).split('\n'), ['a.txt']);
  let d = drop(p, 'a-implementer');
  assert.equal(d.code, 1, 'the not-taken list is not empty');
  assert.equal(fs.existsSync(marker), false, 'drop ran nothing from a nested repository');
  d = drop(p, 'a-implementer', { discard: true });
  assert.equal(d.code, 0, d.lines.join('\n'));
  assert.equal(fs.existsSync(marker), false, 'drop --discard ran nothing from a nested repository');
  assert.equal(fs.existsSync(C), false);
});

T('configPathReason: hook-runner files', () => {
  const r = (f) => clone.configPathReason(f, {}, null);
  for (const f of ['.lintstagedrc', '.lintstagedrc.json', 'app/.LintStagedRC.yml', 'lint-staged.config.js', 'lint-staged.config.mjs', '.simple-git-hooks', '.simple-git-hooks.json', 'simple-git-hooks.js', 'commitlint.config.js', 'commitlint.config.cjs', '.commitlintrc', '.commitlintrc.json', '.czrc', '.huskyrc', '.huskyrc.json', 'husky.config.js', '.overcommit.yml', 'a/b/.overcommit.yml', '.pnpmfile.cjs', 'pnpmfile.js', 'app/.pnpmfile.cjs', '.pnp.cjs', '.pnp.loader.mjs', 'bunfig.toml', 'Bunfig.TOML', '.npmrc', '.yarnrc', '.yarnrc.yml', '.yarn/releases/yarn-4.0.0.cjs', '.yarn/plugins/x.cjs', 'pkg/.Yarn/cache/x.zip']) {
    assert.equal(r(f), 'session config', f);
  }
  for (const f of ['package.json', 'lint-staged.js', 'commitlint.md', 'overcommit.yml', 'czrc', 'husky.js', 'yarn.lock', 'pnpm-lock.yaml', 'package-lock.json', 'src/npmrc.js', 'src/yarn/x.js', 'pnpmfile.json', 'bunfig.js']) {
    assert.equal(r(f), null, f);
  }
});

T('take: hook-runner files are not taken, package.json is, with a note', () => {
  freshTmp();
  const p = project({ files: { 'package.json': '{"name":"a"}\n', 'old/package.json': '{}\n', 'keep/package.json': '{}\n' } });
  const { C } = prep(p);
  const runners = ['.lintstagedrc.json', 'lint-staged.config.js', '.simple-git-hooks.json', 'simple-git-hooks.js', 'commitlint.config.cjs', '.commitlintrc.json', '.czrc', '.huskyrc', 'husky.config.js', '.overcommit.yml'];
  for (const f of runners) wr(C, `pkg/${f}`, 'x\n');
  wr(C, 'package.json', '{"name":"b"}\n');
  fs.rmSync(path.join(C, 'old', 'package.json'));
  wr(C, 'new/Package.JSON', '{}\n');
  wr(C, '.env', 'K=v\n');
  wr(C, 'a.txt', 'one\nTWO\nthree\n');
  const r = take(p, 'a-implementer', { branch: 'pkg' });
  assert.equal(r.code, 0, r.lines.join('\n'));
  const D = fwd(clone.clonesDir(p.root));
  const I = fwd(intakeOf(p, 'pkg'));
  const note = (f) => `clone: note: ${f} changed in this take; its scripts and hook settings run on this machine at the next npm or commit command, so read that diff before running anything.`;
  assert.equal(r.lines[0], `take a-implementer #1: 3 files written, 1 deleted, staged in ${I} (branch pkg); nothing is committed.`);
  assert.equal(r.lines[1], `review: git -C ${I} diff --cached`);
  assert.deepEqual(r.lines.slice(2, 5), [note('new/Package.JSON'), note('old/package.json'), note('package.json')]);
  assert.equal(r.lines[5], `not taken (tell the owner; the files stay in ${D}/a-implementer until drop): ${runners.length + 1}`);
  for (const f of runners) assert.ok(has(r.lines, `- pkg/${f}: session config`), f);
  assert.deepEqual(sorted(git(intakeOf(p, 'pkg'), ['diff', '--cached', '--no-renames', '--name-only'])), ['a.txt', 'new/Package.JSON', 'old/package.json', 'package.json']);
  assert.equal(r.lines.filter((l) => l.startsWith('clone: note:')).length, 3);
  // a take without a package.json change has no such line
  const q = project({ files: { 'package.json': '{"name":"a"}\n' } });
  wr(prep(q).C, 'c.txt', 'sea2\n');
  const r2 = take(q, 'a-implementer', { branch: 'pkg2' });
  assert.equal(r2.code, 0, r2.lines.join('\n'));
  assert.equal(r2.lines.some((l) => l.startsWith('clone: note:')), false, r2.lines.join('\n'));
});

const lockOf = (p, name = 'a-implementer') => path.join(clone.metaDir(p.root), `${name}.lock`);
const deadPid = () => {
  const r = cp.spawnSync(process.execPath, ['-e', '0']);
  return r.pid;
};

T('lock: a live holder refuses take, drop and prepare and nothing changes; a stale or unreadable lock is replaced', () => {
  freshTmp();
  const p = project();
  const { C } = prep(p);
  wr(C, 'a.txt', 'one\nTWO\nthree\n');
  const D = fwd(clone.clonesDir(p.root));
  const when = '2026-01-02T03:04:05.000Z';
  const held = `${process.pid} ${when}\n`;
  fs.writeFileSync(lockOf(p), held);
  const before = fs.readFileSync(clone.entryPath(p.root, 'a-implementer'), 'utf8');
  const text = (n) => `clone: ${n} is in use by another clone command (pid ${process.pid}, since ${when}); wait for it to end, or remove ${D}/.meta/${n}.lock if that process is gone.`;
  let r = take(p, 'a-implementer', { branch: 'pkg' });
  assert.deepEqual(r, { code: 1, lines: [text('a-implementer')] });
  assert.equal(fs.existsSync(intakeOf(p, 'pkg')), false);
  r = drop(p, 'a-implementer', { discard: true });
  assert.deepEqual(r, { code: 1, lines: [text('a-implementer')] });
  assert.equal(fs.existsSync(C), true);
  fs.writeFileSync(lockOf(p, 'b-implementer'), `${process.pid} ${when}\n`);
  r = clone.prepare(p.root, p.cfg, { name: 'b-implementer', from: 'HEAD' });
  assert.deepEqual(r, { code: 1, lines: [text('b-implementer')] });
  assert.equal(fs.existsSync(clone.cloneDir(p.root, 'b-implementer')), false);
  assert.equal(clone.readEntry(p.root, 'b-implementer'), null);
  fs.rmSync(lockOf(p, 'b-implementer'));
  assert.equal(fs.readFileSync(lockOf(p), 'utf8'), held, 'the lock of the other command is untouched');
  assert.equal(fs.readFileSync(clone.entryPath(p.root, 'a-implementer'), 'utf8'), before);
  // list takes no lock
  assert.equal(clone.list(p.root).code, 0);
  assert.equal(fs.readFileSync(lockOf(p), 'utf8'), held);
  // a lock of a process that is gone
  fs.writeFileSync(lockOf(p), `${deadPid()} ${when}\n`);
  r = take(p, 'a-implementer', { branch: 'pkg' });
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.equal(fs.existsSync(lockOf(p)), false, 'removed at the end of an ok run');
  // a lock whose text cannot be read
  for (const junk of ['garbage', '', '12x 3\n']) {
    fs.writeFileSync(lockOf(p), junk);
    wr(C, 'c.txt', `sea ${junk.length}\n`);
    r = take(p, 'a-implementer', { branch: `pkg${junk.length}` });
    assert.equal(r.code, 0, `${JSON.stringify(junk)}: ${r.lines.join('\n')}`);
    assert.equal(fs.existsSync(lockOf(p)), false);
  }
});

T('lock: removed after a refusal too', () => {
  freshTmp();
  const p = project();
  const { C } = prep(p);
  wr(C, 'a.txt', 'one\nTWO\nthree\n');
  const r = drop(p, 'a-implementer');
  assert.equal(r.code, 1);
  assert.match(r.lines[0], /never taken/);
  assert.equal(fs.existsSync(lockOf(p)), false, 'a refused drop leaves no lock');
  const t = take(p, 'a-implementer', { branch: 'bad name with spaces' });
  assert.equal(t.code, 1, t.lines.join('\n'));
  assert.equal(fs.existsSync(lockOf(p)), false, 'a refused take leaves no lock');
  const q = clone.prepare(p.root, p.cfg, { name: 'a-implementer', from: 'HEAD' });
  assert.equal(q.code, 1);
  assert.equal(fs.existsSync(lockOf(p)), false, 'a refused prepare leaves no lock');
  assert.equal(drop(p, 'a-implementer', { discard: true }).code, 0);
  const p2 = prep(p, 'c-implementer');
  assert.ok(p2.C);
  assert.equal(fs.existsSync(lockOf(p, 'c-implementer')), false, 'an ok prepare leaves no lock');
});

T('nohooks: a file, a link or a missing directory refuses take, drop and prepare', () => {
  freshTmp();
  const p = project();
  const { C } = prep(p);
  wr(C, 'a.txt', 'one\nTWO\nthree\n');
  const D = fwd(clone.clonesDir(p.root));
  const text = `clone: ${D}/.meta/nohooks is not an empty real directory; git is pointed at it for hooks, so it must hold nothing. Empty it and run the command again.`;
  const nh = path.join(clone.metaDir(p.root), 'nohooks');
  const marker = path.join(scratch('nh'), 'ran');
  fs.writeFileSync(path.join(nh, 'pre-commit'), `#!/bin/sh\ntouch "${fwd(marker)}"\n`, { mode: 0o755 });
  const entryBefore = fs.readFileSync(clone.entryPath(p.root, 'a-implementer'), 'utf8');
  let r = take(p, 'a-implementer', { branch: 'pkg' });
  assert.deepEqual(r, { code: 1, lines: [text] });
  assert.equal(fs.existsSync(marker), false, 'the planted hook was not run');
  assert.equal(fs.existsSync(intakeOf(p, 'pkg')), false);
  assert.equal(fs.existsSync(lockOf(p)), false);
  assert.equal(fs.readFileSync(clone.entryPath(p.root, 'a-implementer'), 'utf8'), entryBefore);
  assert.deepEqual(drop(p, 'a-implementer', { discard: true }), { code: 1, lines: [text] });
  assert.equal(fs.existsSync(C), true);
  assert.deepEqual(clone.prepare(p.root, p.cfg, { name: 'b-implementer', from: 'HEAD' }), { code: 1, lines: [text] });
  assert.equal(fs.existsSync(clone.cloneDir(p.root, 'b-implementer')), false);
  assert.equal(fs.existsSync(marker), false);
  // a directory in it counts as an entry
  fs.rmSync(path.join(nh, 'pre-commit'));
  fs.mkdirSync(path.join(nh, 'sub'));
  assert.deepEqual(take(p, 'a-implementer', { branch: 'pkg' }), { code: 1, lines: [text] });
  fs.rmdirSync(path.join(nh, 'sub'));
  // a link in place of the directory
  const other = scratch('nhl');
  fs.rmdirSync(nh);
  link(other, nh);
  assert.deepEqual(take(p, 'a-implementer', { branch: 'pkg' }), { code: 1, lines: [text] });
  fs.rmSync(nh, { recursive: true, force: true });
  assert.equal(fs.existsSync(other), true, 'the link target is not touched');
  // missing
  assert.deepEqual(take(p, 'a-implementer', { branch: 'pkg' }), { code: 1, lines: [text] });
  // empty and real again: the command runs
  fs.mkdirSync(nh);
  r = take(p, 'a-implementer', { branch: 'pkg' });
  assert.equal(r.code, 0, r.lines.join('\n'));
});

T('drop: the note of an unreadable tab list ends with "drop only after <n>\'s tab is closed."', () => {
  freshTmp();
  const p = project();
  prep(p);
  process.env.GHORC_CAPACITY_HC_JSON = 'not json';
  const r = drop(p, 'a-implementer');
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.equal(r.lines[0], "note: the tab list could not be read; drop only after a-implementer's tab is closed.");
});

// ---------------------------------------------------------------------------------------------------------------------
// units

T('portableProblem', () => {
  for (const bad of ['.git/x', '.GIT', 'git~1', '.git.', 'aux.c', 'a:b', 'x\\y', 'con', 'COM1.txt', 'lpt9', 'a/../b', 'a//b', '', 'trail.', 'sp ', 'a<b', 'a?b', 'tab\tname', '.git ', 'nul .txt', 'CLAUDE~1/settings.json', 'PROGRA~1', 'a/B~2.TXT', 'conin$', 'com¹']) {
    assert.equal(clone.portableProblem(bad), true, bad);
  }
  for (const ok of ['ok/name.txt', 'a.txt', 'dir/.gitignore', '.github/x.yml', 'git~x', 'com10.txt', 'auxiliary.c', 'a b/c d.txt', '.gitattributes', 'a~b', 'x~1y', 'tilde~.txt']) {
    assert.equal(clone.portableProblem(ok), false, ok);
  }
});

T('configPathReason', () => {
  const r = (p, cfg = {}, h = null) => clone.configPathReason(p, cfg, h);
  assert.equal(r('.claude/settings.json'), 'session config');
  assert.equal(r('.Claude/Settings.JSON'), 'session config');
  assert.equal(r('pkg/sub/.claude/x.md'), 'session config');
  assert.equal(r('a/.husky/pre-commit'), 'session config');
  assert.equal(r('sub/CLAUDE.md'), 'session config');
  assert.equal(r('claude.local.md'), 'session config');
  assert.equal(r('.env'), 'session config');
  assert.equal(r('.env.example'), 'session config');
  assert.equal(r('app/.env.local'), 'session config');
  assert.equal(r('.gitattributes'), 'session config');
  assert.equal(r('x/.npmrc'), 'session config');
  assert.equal(r('lefthook-local.yaml'), 'session config');
  assert.equal(r('.vscode/settings.json'), 'session config');
  assert.equal(r('.pnpmfile.cjs'), 'session config');
  assert.equal(r('x/.PNP.cjs'), 'session config');
  assert.equal(r('.yarn/releases/yarn.cjs'), 'session config');
  assert.equal(r('a/.Yarn/x'), 'session config');
  assert.equal(r('yarn.lock'), null);
  assert.equal(r('pnpm-lock.yaml'), null);
  assert.equal(r('package-lock.json'), null);
  assert.equal(r('src/npmrc.js'), null);
  assert.equal(r('src/environment.ts'), null);
  assert.equal(r('src/a.js'), null);
  assert.equal(r('envfile'), null);
  assert.equal(r('tools/hooks/pre-commit', {}, 'tools/hooks'), 'session config');
  assert.equal(r('tools/hooks', {}, 'tools/hooks'), 'session config');
  assert.equal(r('tools/hooks2/x', {}, 'tools/hooks'), null);
  assert.equal(r('tools/hooks/x', {}, null), null);
  const cfg = { isolation: { cloneSensitive: ['*.pem', 'secrets/**', 'a/?.txt', '**/keys/*'] } };
  assert.equal(r('certs/Server.PEM', cfg), 'sensitive (isolation.cloneSensitive)');
  assert.equal(r('x.pem', cfg), 'sensitive (isolation.cloneSensitive)');
  assert.equal(r('secrets/k.txt', cfg), 'sensitive (isolation.cloneSensitive)');
  assert.equal(r('secrets/deep/er/k.txt', cfg), 'sensitive (isolation.cloneSensitive)');
  assert.equal(r('Secrets/k.txt', cfg), 'sensitive (isolation.cloneSensitive)');
  assert.equal(r('not-secrets/k.txt', cfg), null);
  assert.equal(r('a/b.txt', cfg), 'sensitive (isolation.cloneSensitive)');
  assert.equal(r('a/bc.txt', cfg), null);
  assert.equal(r('p/keys/k1', cfg), 'sensitive (isolation.cloneSensitive)');
  assert.equal(r('keys/k1', cfg), 'sensitive (isolation.cloneSensitive)');
  assert.equal(r('p/keys/q/k1', cfg), null);
  assert.equal(r('.claude/x', cfg), 'session config', 'session config wins');
  assert.ok(Array.isArray(clone.CONFIG_COMPONENTS) && clone.CONFIG_COMPONENTS.includes('.claude'));
  assert.ok(clone.CONFIG_BASENAMES.includes('claude.md'));
  assert.deepEqual(clone.CLONE_ROLE_CHOICES, ['implementer', 'reviewer', 'reviewer-critical', 'scout', 'consult', 'media', 'log-reader']);
  assert.equal(clone.TAKE_REF_PREFIX, 'refs/ghorc/takes/');
});

T('gitVersionOk, cloneOn, isCloneWorker, gitEnv', () => {
  assert.equal(clone.gitVersionOk('git version 2.34.1'), false);
  assert.equal(clone.gitVersionOk('git version 2.40.9'), false);
  assert.equal(clone.gitVersionOk('git version 2.41.0'), true);
  assert.equal(clone.gitVersionOk('git version 2.56.1.windows.1'), true);
  assert.equal(clone.gitVersionOk('git version 3.0.0'), true);
  assert.equal(clone.gitVersionOk(''), false);
  assert.equal(clone.cloneOn({ isolation: { clone: true } }), true);
  assert.equal(clone.cloneOn({ isolation: { clone: 'yes' } }), false);
  assert.equal(clone.cloneOn({}), false);
  assert.equal(clone.cloneOn(null), false);
  assert.equal(clone.isCloneWorker({}, 'a-implementer'), true, 'the default roles');
  assert.equal(clone.isCloneWorker({}, 'a-integrator'), false);
  assert.equal(clone.isCloneWorker({}, 'lead-a'), false);
  assert.equal(clone.isCloneWorker({}, 'a-full'), false);
  assert.equal(clone.isCloneWorker({ isolation: { cloneRoles: ['scout'] } }, 'a-implementer'), false);
  assert.equal(clone.isCloneWorker({ isolation: { cloneRoles: ['scout'] } }, 'a-scout'), true);
  assert.equal(clone.isCloneWorker({ isolation: { cloneRoles: [] } }, 'a-scout'), false);
  assert.equal(clone.isCloneWorker({ isolation: { cloneRoles: ['integrator'] } }, 'a-integrator'), false, 'integrator is never a clone role');
  const saved = { ...process.env };
  process.env.GIT_DIR = 'x';
  process.env.GIT_WORK_TREE = 'y';
  process.env.GIT_INDEX_FILE = 'z';
  process.env.GIT_EXEC_PATH = process.env.GIT_EXEC_PATH || 'keep';
  const env = clone.gitEnv({ EXTRA: '1' });
  for (const k of Object.keys(env)) assert.ok(!/^GIT_/i.test(k) || ['GIT_EXEC_PATH', 'GIT_TERMINAL_PROMPT', 'GIT_OPTIONAL_LOCKS'].includes(k), k);
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(env.GIT_OPTIONAL_LOCKS, '0');
  assert.equal(env.EXTRA, '1');
  assert.equal(env.GIT_EXEC_PATH, process.env.GIT_EXEC_PATH);
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete process.env[k];
  if (saved.GIT_EXEC_PATH === undefined) delete process.env.GIT_EXEC_PATH;
});

// ---------------------------------------------------------------------------------------------------------------------
// the boundary: tests of this package beyond the spec's list

T('boundary: the clone config is never used by take or drop', () => {
  freshTmp();
  const p = project();
  const { C } = prep(p);
  const mk = scratch('mk');
  const m1 = fwd(path.join(mk, 'fsmonitor-ran'));
  const m2 = fwd(path.join(mk, 'pager-ran'));
  const m3 = fwd(path.join(mk, 'hook-ran'));
  const m4 = fwd(path.join(mk, 'alias-ran'));
  git(C, ['config', 'core.fsmonitor', `touch ${m1}; false`]);
  git(C, ['config', 'core.pager', `touch ${m2}; cat`]);
  git(C, ['config', 'alias.status', `!touch ${m4}`]);
  git(C, ['config', 'status.showUntrackedFiles', 'no']);
  git(C, ['config', 'core.hooksPath', path.join(C, '.git', 'myhooks')]);
  fs.mkdirSync(path.join(C, '.git', 'myhooks'));
  fs.writeFileSync(path.join(C, '.git', 'myhooks', 'reference-transaction'), `#!/bin/sh\ntouch ${m3}\n`, { mode: 0o755 });
  fs.mkdirSync(path.join(C, '.git', 'hooks'));
  fs.writeFileSync(path.join(C, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\ntouch ${m3}\n`, { mode: 0o755 });
  wr(C, 'new.txt', 'n\n');
  wr(C, 'a.txt', 'one\nTWO\nthree\n');
  const r = take(p, 'a-implementer', { branch: 'pkg' });
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.deepEqual(sorted(git(intakeOf(p, 'pkg'), ['diff', '--cached', '--name-status'])), ['A\tnew.txt', 'M\ta.txt'], 'status.showUntrackedFiles=no of the clone is ignored');
  assert.deepEqual(fs.readdirSync(mk), [], 'no program of the clone config ran in take');
  wr(C, 'c.txt', 'sea changed\n');
  const d = drop(p, 'a-implementer');
  assert.equal(d.code, 1);
  const d2 = drop(p, 'a-implementer', { discard: true });
  assert.equal(d2.code, 0, d2.lines.join('\n'));
  assert.deepEqual(fs.readdirSync(mk), [], 'no program of the clone config ran in drop');
});

T('boundary: an edited registry entry cannot redirect a take or a drop', () => {
  freshTmp();
  const p = project();
  const { C } = prep(p);
  const decoy = scratch('decoy');
  fs.writeFileSync(path.join(decoy, 'a.txt'), 'DECOY\n');
  wr(C, 'a.txt', 'one\nTWO\nthree\n');
  const file = clone.entryPath(p.root, 'a-implementer');
  const good = JSON.parse(fs.readFileSync(file, 'utf8'));
  // another project's root
  fs.writeFileSync(file, JSON.stringify({ ...good, root: path.join(os.tmpdir(), 'another-project') }));
  let r = take(p, 'a-implementer', { branch: 'pkg' });
  assert.equal(r.code, 1);
  assert.equal(r.lines[0], `clone: the registry entry of a-implementer belongs to ${path.join(os.tmpdir(), 'another-project')}; nothing was done.`);
  r = drop(p, 'a-implementer', { discard: true });
  assert.match(r.lines[0], /^clone: the registry entry of a-implementer belongs to /);
  assert.equal(fs.existsSync(C), true);
  // path fields added by hand are ignored: the clone is always D/<name>
  fs.writeFileSync(file, JSON.stringify({ ...good, path: decoy, dir: decoy, clone: decoy, cwd: decoy }));
  r = take(p, 'a-implementer', { branch: 'pkg' });
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.equal(fs.readFileSync(path.join(intakeOf(p, 'pkg'), 'a.txt'), 'utf8'), 'one\nTWO\nthree\n');
  fs.writeFileSync(file, JSON.stringify({ ...good, path: decoy, dir: decoy }));
  r = drop(p, 'a-implementer', { discard: true });
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.equal(fs.existsSync(path.join(decoy, 'a.txt')), true, 'nothing was deleted behind a path field');
  assert.equal(fs.existsSync(C), false);
  // an entry with a base that is not an object id is no entry
  const q = project();
  prep(q);
  const f2 = clone.entryPath(q.root, 'a-implementer');
  const g2 = JSON.parse(fs.readFileSync(f2, 'utf8'));
  fs.writeFileSync(f2, JSON.stringify({ ...g2, base: '--output=x' }));
  assert.equal(clone.readEntry(q.root, 'a-implementer'), null);
  assert.match(take(q, 'a-implementer', { branch: 'pkg' }).lines[0], /^clone: no clone named a-implementer/);
  // the intake recorded in an entry is checked against the worktree list too
  fs.writeFileSync(f2, JSON.stringify({ ...g2, state: 'taken', intake: { dir: decoy, branch: 'x' } }));
  wr(clone.cloneDir(q.root, 'a-implementer'), 'a.txt', 'one\nTWO\nthree\n');
  const t = take(q, 'a-implementer');
  assert.equal(t.code, 1);
  assert.equal(t.lines[0], `clone: ${fwd(decoy)} is not a worktree of this repository (git worktree list).`);
});

T('boundary: a clone directory replaced by a link is not read or deleted', () => {
  freshTmp();
  const p = project();
  const { C } = prep(p);
  const decoy = scratch('decoy');
  fs.writeFileSync(path.join(decoy, 'a.txt'), 'DECOY\n');
  fs.writeFileSync(path.join(decoy, 'keep.txt'), 'keep\n');
  fs.renameSync(C, `${C}.real`);
  link(decoy, C);
  const D = fwd(clone.clonesDir(p.root));
  const want = `clone: ${D}/a-implementer is no longer a plain directory; nothing was read.`;
  let r = take(p, 'a-implementer', { branch: 'pkg' });
  assert.deepEqual(r.lines, [want]);
  assert.equal(r.code, 1);
  assert.equal(fs.existsSync(intakeOf(p, 'pkg')), false);
  r = drop(p, 'a-implementer');
  assert.deepEqual(r.lines, [want]);
  assert.deepEqual(fs.readdirSync(decoy).sort(), ['a.txt', 'keep.txt']);
  // --discard removes the link itself and not what it points to
  r = drop(p, 'a-implementer', { discard: true });
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.deepEqual(fs.readdirSync(decoy).sort(), ['a.txt', 'keep.txt']);
  assert.equal(fs.readFileSync(path.join(decoy, 'a.txt'), 'utf8'), 'DECOY\n');
  assert.equal(fs.existsSync(C), false);
});

T('boundary: a file swapped for a link between the listing and the copy is not copied', () => {
  freshTmp();
  const p = project();
  const { C } = prep(p);
  const outside = scratch('out');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'SECRET\n');
  wr(C, 'victim.txt', 'harmless\n');
  wr(C, 'a.txt', 'one\nTWO\nthree\n');
  const victim = path.join(C, 'victim.txt');
  const real = fs.openSync;
  let swapped = 0;
  fs.openSync = function patched(f, ...rest) {
    if (swapped === 0 && String(f).replace(/\\/g, '/').endsWith('/victim.txt') && String(f).replace(/\\/g, '/').includes('/a-implementer/')) {
      swapped++;
      fs.rmSync(victim);
      fs.linkSync(path.join(outside, 'secret.txt'), victim);
    }
    return real.call(fs, f, ...rest);
  };
  let r;
  try {
    r = take(p, 'a-implementer', { branch: 'pkg' });
  } finally {
    fs.openSync = real;
  }
  assert.equal(swapped, 1, 'the seam fired');
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.ok(has(r.lines, '- victim.txt: changed while reading'), r.lines.join('\n'));
  assert.equal(git(intakeOf(p, 'pkg'), ['diff', '--cached', '--name-only']), 'a.txt');
  assert.equal(fs.existsSync(path.join(intakeOf(p, 'pkg'), 'victim.txt')), false);
  assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'SECRET\n');
  // a file that grows while it is read (size changes between lstat and the end of the read) is caught as well
  const q = project();
  const c2 = prep(q).C;
  wr(c2, 'grow.txt', 'x'.repeat(2000));
  const realRead = fs.readSync;
  let grew = 0;
  fs.readSync = function patched(fd, ...rest) {
    if (grew === 0) {
      grew++;
      fs.appendFileSync(path.join(c2, 'grow.txt'), 'more');
    }
    return realRead.call(fs, fd, ...rest);
  };
  let r2;
  try {
    r2 = take(q, 'a-implementer', { branch: 'pkg' });
  } finally {
    fs.readSync = realRead;
  }
  assert.equal(grew, 1);
  assert.ok(has(r2.lines, '- grow.txt: changed while reading'), r2.lines.join('\n'));
});

T('boundary: a failed step after the commit object leaves the intake clean', () => {
  freshTmp();
  const p = project();
  const { C } = prep(p);
  wr(C, 'a.txt', 'one\nTWO\nthree\n');
  wr(C, 'new.txt', 'n\n');
  const real = fs.renameSync;
  fs.renameSync = function patched(a, b) {
    if (String(b).replace(/\\/g, '/').endsWith('/a-implementer.json')) throw new Error('disk full (test)');
    return real.call(fs, a, b);
  };
  let r;
  try {
    r = take(p, 'a-implementer', { branch: 'pkg' });
  } finally {
    fs.renameSync = real;
  }
  assert.equal(r.code, 1);
  assert.equal(r.lines[0], 'clone: recording the take failed: disk full (test); nothing was taken.');
  const I = intakeOf(p, 'pkg');
  assert.equal(git(I, ['status', '--porcelain', '--untracked-files=all']), '', 'the intake is as it was');
  assert.equal(git(I, ['rev-parse', 'HEAD']), p.B);
  assert.equal(entry(p).takes.length, 0);
  assert.equal(entry(p).state, 'ready');
  // the same take again, into that now clean worktree, works
  const again = take(p, 'a-implementer', { into: I });
  assert.equal(again.code, 0, again.lines.join('\n'));
  assert.deepEqual(sorted(git(I, ['diff', '--cached', '--name-status'])), ['A\tnew.txt', 'M\ta.txt']);
});

T('boundary: GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE of the caller change nothing', () => {
  freshTmp();
  const p = project();
  const other = scratch('other');
  git(other, ['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(other, 'o.txt'), 'other\n');
  const idx = path.join(other, 'bogus-index');
  const saved = {};
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_CEILING_DIRECTORIES']) saved[k] = process.env[k];
  process.env.GIT_DIR = path.join(other, '.git');
  process.env.GIT_WORK_TREE = other;
  process.env.GIT_INDEX_FILE = idx;
  process.env.GIT_OBJECT_DIRECTORY = path.join(other, '.git', 'objects');
  try {
    const r = clone.prepare(p.root, p.cfg, { name: 'a-implementer', from: 'HEAD' });
    assert.equal(r.code, 0, r.lines.join('\n'));
    const C = clone.cloneDir(p.root, 'a-implementer');
    wr(C, 'a.txt', 'one\nTWO\nthree\n');
    wr(C, 'new.txt', 'n\n');
    const t = take(p, 'a-implementer', { branch: 'pkg' });
    assert.equal(t.code, 0, t.lines.join('\n'));
    const d = drop(p, 'a-implementer', { discard: true });
    assert.equal(d.code, 0, d.lines.join('\n'));
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  assert.equal(fs.existsSync(idx), false, 'the caller index file was not touched');
  assert.equal(git(other, ['status', '--porcelain']), '?? o.txt');
  assert.deepEqual(sorted(git(intakeOf(p, 'pkg'), ['diff', '--cached', '--name-status'])), ['A\tnew.txt', 'M\ta.txt']);
  assert.equal(git(p.dir, ['rev-parse', 'refs/heads/pkg']), p.B);
});

T('boundary: take and drop work with the key off; CLI exit codes and usage', () => {
  freshTmp();
  const p = project();
  const pr = cli(p, ['prepare', '--name', 'a-implementer', '--from', 'HEAD']);
  assert.equal(pr.code, 0, pr.out + pr.err);
  const C = clone.cloneDir(p.root, 'a-implementer');
  wr(C, 'a.txt', 'one\nTWO\nthree\n');
  fs.writeFileSync(path.join(p.dir, '.claude', 'ghorc.json'), JSON.stringify({ isolation: { workerProfile: true } }));
  const off = cli(p, ['prepare', '--name', 'b-implementer', '--from', 'HEAD']);
  assert.equal(off.code, 1);
  assert.equal(off.lines[0], 'clone: isolation.clone is off in .claude/ghorc.json, so worker clones are not used.');
  const t = cli(p, ['take', '--name', 'a-implementer', '--branch', 'pkg']);
  assert.equal(t.code, 0, t.out + t.err);
  assert.match(t.lines[0], /^take a-implementer #1: 1 files written, 0 deleted, staged in .+ \(branch pkg\); nothing is committed\.$/);
  assert.equal(cli(p, ['list']).lines.length, 1);
  assert.equal(cli(p, ['drop', '--name', 'a-implementer']).code, 0);
  // usage: exit 2, the usage line on stderr
  const USAGE = 'usage: node clone.cjs prepare --name <n> --from <rev> | take --name <n> [--branch <b> | --into <dir>] [--full] | drop --name <n> [--discard] | list   [--cwd <dir>]';
  for (const args of [[], ['nosuch'], ['prepare', '--name', 'a-implementer'], ['prepare', '--from', 'HEAD'], ['take'], ['take', '--name', 'a-implementer', '--branch', 'x', '--into', 'y'], ['drop', '--name', 'a-implementer', '--full'], ['list', '--name', 'x'], ['take', '--name']]) {
    const r = cli(p, args);
    assert.equal(r.code, 2, args.join(' '));
    assert.equal(r.err.split(/\r?\n/)[0], USAGE);
    assert.equal(r.out, '');
  }
  const h = runScript('clone.cjs', '', { args: ['--help'] });
  assert.equal(h.code, 0);
  assert.equal(h.out.split(/\r?\n/)[0], USAGE);
});

// ---------------------------------------------------------------------------------------------------------------------
// the unattended runner's seams: noLiveCheck, configDrift, globMatch

T('noLiveCheck: take and drop skip the tab list, and only then', () => {
  freshTmp();
  const p = project();
  prep(p);
  const C = clone.cloneDir(p.root, 'a-implementer');
  wr(C, 'a.txt', 'one\nTWO\nthree\n');
  process.env.GHORC_CAPACITY_HC_JSON = JSON.stringify({ terminals: [{ name: 'a-implementer', state: 'live', status: 'working', cwd: C }] });
  let r = take(p, 'a-implementer');
  assert.equal(r.code, 1);
  assert.equal(r.lines[0], 'clone: a-implementer is still working; take its result after its report line (DONE or BLOCKED).');
  assert.equal(take(p, 'a-implementer', { noLiveCheck: false }).code, 1, 'only `true` skips the check');
  assert.equal(take(p, 'a-implementer', { noLiveCheck: 'yes' }).code, 1, 'only `true` skips the check');
  r = take(p, 'a-implementer', { noLiveCheck: true, branch: 'pkg' });
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.match(r.lines[0], /^take a-implementer #1: 1 files written/);
  // a live tab (any status) stops a drop; noLiveCheck lets it through, and the rules about untaken work stay
  r = drop(p, 'a-implementer');
  assert.equal(r.code, 1);
  assert.equal(r.lines[0], 'clone: a-implementer still has a live tab; close it first.');
  wr(C, 'b.txt', 'changed after the take\n');
  r = drop(p, 'a-implementer', { noLiveCheck: true });
  assert.equal(r.code, 1, 'untaken changes still refuse a drop without --discard');
  assert.equal(fs.existsSync(C), true);
  assert.equal(take(p, 'a-implementer', { noLiveCheck: true }).code, 1, 'the first take is not committed yet (C-18)');
  commit(intakeOf(p, 'pkg'), 'take 1');
  r = take(p, 'a-implementer', { noLiveCheck: true });
  assert.equal(r.code, 0, r.lines.join('\n'));
  r = drop(p, 'a-implementer', { noLiveCheck: true });
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.equal(fs.existsSync(C), false);
  process.env.GHORC_CAPACITY_HC_JSON = NO_TABS;
});

T('configDrift: lists the session config the clone changed, writes nothing', () => {
  freshTmp();
  const p = project();
  prep(p);
  const C = clone.cloneDir(p.root, 'a-implementer');
  const before = fs.readFileSync(clone.entryPath(p.root, 'a-implementer'), 'utf8');
  const leftovers = () => fs.readdirSync(clone.metaDir(p.root)).filter((f) => f.includes('.take-'));
  assert.deepEqual(clone.configDrift(p.root, p.cfg, 'a-implementer'), { paths: [] });
  wr(C, 'a.txt', 'one\nTWO\nthree\n'); // ordinary work is not session config
  assert.deepEqual(clone.configDrift(p.root, p.cfg, 'a-implementer'), { paths: [] });
  wr(C, '.claude/settings.json', '{"permissions":{"allow":["Bash"]}}\n');
  wr(C, '.mcp.json', '{}\n');
  assert.deepEqual(clone.configDrift(p.root, p.cfg, 'a-implementer'), { paths: ['.claude/settings.json', '.mcp.json'] });
  assert.equal(fs.readFileSync(clone.entryPath(p.root, 'a-implementer'), 'utf8'), before, 'the registry entry is untouched');
  assert.equal(entry(p).takes.length, 0);
  assert.deepEqual(leftovers(), [], 'no work directory is left behind');
  assert.equal(fs.existsSync(intakeOf(p, 'pkg')), false, 'no intake is made');
  // a problem is a text, never a throw and never an empty list
  const none = clone.configDrift(p.root, p.cfg, 'no-such-implementer');
  assert.equal(none.paths, undefined);
  assert.match(none.problem, /^clone: no clone named no-such-implementer/);
  const bad = clone.configDrift(p.root, { ...p.cfg, invalid: 'x is wrong' }, 'a-implementer');
  assert.equal(bad.paths, undefined);
  assert.equal(typeof bad.problem, 'string');
  const e = entry(p);
  fs.writeFileSync(clone.entryPath(p.root, 'a-implementer'), JSON.stringify({ ...e, state: 'preparing' }));
  const prepping = clone.configDrift(p.root, p.cfg, 'a-implementer');
  assert.equal(prepping.paths, undefined);
  assert.equal(typeof prepping.problem, 'string');
});

T('globMatch: the rules of isolation.cloneSensitive for one path', () => {
  const rows = [
    ['a/b/.env', '.env', true], // no "/": any path component
    ['.env.local', '.env*', true],
    ['src/Secrets/key.pem', '*.pem', true],
    ['src/secrets/key.pem', 'SECRETS', true], // case-insensitive
    ['src/secrets/key.pem', 'src/secrets/*', true], // with "/": the whole path
    ['src/secrets/key.pem', 'secrets/*', false],
    ['src/a.txt', 'src', true],
    ['srcx/a.txt', 'src', false],
    ['a.txt', './a.txt', true], // a leading ./ is dropped
    ['a/b.txt', '../a/b.txt', false], // a ".." component matches nothing
    ['a/b.txt', 'a/../b.txt', false],
    ['a.txt', '', false],
    ['a.txt', '   ', false],
    ['dir\\sub\\f.txt', 'dir/sub/*', true], // either separator
  ];
  for (const [rel, glob, want] of rows) assert.equal(clone.globMatch(rel, glob), want, `${rel} ~ ${glob}`);
});
