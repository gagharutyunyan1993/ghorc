'use strict';
// ticket.cjs: the CLI of the ticket pipeline (/ghorc:ticket). Not a hook; only the lead calls it. It keeps one status.json per
// ticket under <ticket.dir>/<slug>/ and checks the artifacts the stages produce. Exit 0 ok, 1 refused (one line on stderr),
// 2 usage. Output is one line, or JSON with --json. Config comes from lib/config.cjs (project file over defaults.json); a key the
// defaults do not carry yet falls back to the values below.
//   new <slug> [--size small|light|full]     status [<slug>]     list     stage <slug> <name>     gate <slug> spec|analyze [--by <who>]
//   size <slug> full (a ticket only grows)     stage and reviewed take [--repo <dir>]: a worktree of this repository
//   check-plan <slug>     profile [<slug>]     branch <slug> [--id <x>] [--author <a>]     authority record <slug> <text>
//   docs-delta <slug>     reviewed <slug> <sha>     block <slug> <reason>
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { load, findConfig } = require('./lib/config.cjs');
const { atomicWrite } = require('./lib/tmp.cjs');
const { gitEnv } = require('./lib/clone.cjs');
const { critForm, critMatch } = require('./lib/merge-gate.cjs');
const { originDefaultBranch } = require('./lib/unpushed.cjs');

const SCHEMA = 'ghorc-ticket/1';
const STAGES = ['spec', 'plan', 'tasks', 'analyze', 'implement', 'review', 'update', 'deliver'];
const GATES = ['spec', 'analyze'];
const SIZES = ['small', 'light', 'full'];
// ticket.small: the short path, no spec, plan, tasks, analyze or gates; the script holds its boundary.
const SMALL_STAGES = ['implement', 'review', 'update', 'deliver'];
const SMALL_MAX_FILES = 3;
const DEFAULT_DIR = '.claude/ghorc-tickets';
const DEFAULT_PATTERN = '{author}/{id}-{slug}';
const PROFILE = path.join('.claude', 'ghorc-profile.md');
const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MAX_TEXT = 2000;
const RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/;
// words after this many positionals are free text, also when they start with `--`
const TEXT_AFTER = { block: 2, authority: 3 };
const VALUE_FLAGS = new Set(['--size', '--id', '--author', '--by', '--cwd', '--repo']);
const REPO_COMMANDS = ['stage', 'reviewed'];

class Refused extends Error {}
class Usage extends Error {}
const refuse = (m) => new Refused(m);

const clean = (t) => String(t === undefined ? '' : t).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (pos.length > 0 && pos.length >= (TEXT_AFTER[pos[0]] || Infinity)) {
      pos.push(...argv.slice(i));
      break;
    }
    if (a === '--') {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (a === '--json') flags.json = true;
    else if (a === '--help') flags.help = true;
    else if (VALUE_FLAGS.has(a)) {
      if (i + 1 >= argv.length) throw new Usage(`${a} needs a value`);
      flags[a.slice(2)] = argv[++i];
    } else if (a.startsWith('--')) throw new Usage(`unknown option ${a}`);
    else pos.push(a);
  }
  return { pos, flags };
}

// ---- context: project root, config values -------------------------------------------------------------------------------------

function context(cwd) {
  const file = findConfig(cwd);
  const root = file ? path.dirname(path.dirname(file)) : path.resolve(cwd);
  const cfg = load(cwd);
  if (cfg.invalid) throw refuse(`the project file is invalid (${clean(cfg.invalid).slice(0, 200)}); run check-config.cjs`);
  const t = cfg.ticket && typeof cfg.ticket === 'object' ? cfg.ticket : {};
  const p = cfg.project && typeof cfg.project === 'object' ? cfg.project : {};
  const dir = typeof t.dir === 'string' && t.dir ? t.dir : DEFAULT_DIR;
  const pattern = typeof p.branchPattern === 'string' && p.branchPattern ? p.branchPattern : DEFAULT_PATTERN;
  return {
    root, dir, pattern, enabled: t.enabled === true, small: t.small === true, critical: cfg.criticalPaths,
    base: typeof p.baseBranch === 'string' ? p.baseBranch : '', unattended: Boolean(cfg.unattended && cfg.unattended.enabled),
  };
}

// ticket.dir: relative, no `..` segment, not under .claude/ghorc-out.
function dirProblem(dir) {
  if (path.isAbsolute(dir) || /^[A-Za-z]:/.test(dir) || dir.startsWith('/') || dir.startsWith('\\')) return 'ticket.dir must be relative';
  const parts = dir.split(/[\\/]+/).filter((s) => s && s !== '.');
  if (parts.includes('..')) return 'ticket.dir must not contain ..';
  if (parts.length === 0) return 'ticket.dir must name a directory';
  if (parts.some((s) => /[. ]$/.test(s) || /~\d/.test(s))) return 'ticket.dir segments must not end in a dot or a space or contain ~ and a digit';
  if (parts[0].toLowerCase() === '.git') return 'ticket.dir must not be under .git';
  const norm = parts.join('/').toLowerCase();
  if (norm === '.claude/ghorc-out' || norm.startsWith('.claude/ghorc-out/')) return 'ticket.dir must not be under .claude/ghorc-out';
  return null;
}

// No component below the project root may be a symlink or junction, and the resolved path must stay inside the real project root,
// outside .git and .claude/ghorc-out. Missing components are fine (they are created later, as plain directories).
function guardChain(ctx, rel) {
  let cur = ctx.root;
  let last = ctx.root;
  for (const part of rel) {
    cur = path.join(cur, part);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (e) {
      if (e && e.code === 'ENOENT') break;
      throw refuse(`cannot inspect ${clean(part).slice(0, 40)}`);
    }
    if (st.isSymbolicLink()) throw refuse(`${clean(part).slice(0, 40)} is a symlink or junction; refused`);
    if (!st.isDirectory()) throw refuse(`${clean(part).slice(0, 40)} is not a directory`);
    last = cur;
  }
  let real;
  let realRoot;
  try {
    realRoot = fs.realpathSync(ctx.root);
    real = fs.realpathSync(last);
  } catch {
    throw refuse('cannot resolve the ticket directory');
  }
  const relReal = path.relative(realRoot, real);
  if (relReal.startsWith('..') || path.isAbsolute(relReal)) throw refuse('the ticket directory resolves outside the project');
  const norm = relReal.split(path.sep).join('/').toLowerCase();
  if (norm === '.git' || norm.startsWith('.git/') || norm === '.claude/ghorc-out' || norm.startsWith('.claude/ghorc-out/')) {
    throw refuse('the ticket directory resolves under .git or .claude/ghorc-out');
  }
}

const dirParts = (ctx) => ctx.dir.split(/[\/]+/).filter((s) => s && s !== '.');

function ticketsRoot(ctx) {
  const bad = dirProblem(ctx.dir);
  if (bad) throw refuse(bad);
  guardChain(ctx, dirParts(ctx));
  return path.join(ctx.root, ctx.dir);
}

// A file in a ticket directory: a symlink in its place is never read or written through.
function plainFile(file) {
  let st;
  try {
    st = fs.lstatSync(file);
  } catch (e) {
    if (e && e.code === 'ENOENT') return true;
    return false;
  }
  return st.isFile();
}

const SHA_RE = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

function slugOf(v) {
  if (!v) throw new Usage('a slug is needed');
  if (SLUG_RE.test(v) && (RESERVED.test(v) || v.endsWith('.'))) throw refuse(`bad slug "${clean(v).slice(0, 40)}": a device name or a trailing dot is not allowed`);
  if (!SLUG_RE.test(v)) throw refuse(`bad slug "${clean(v).slice(0, 40)}": use lower-case letters, digits, . _ - (at most 64)`);
  return v;
}

function ticketDir(ctx, slug) {
  const name = slugOf(slug);
  const root = ticketsRoot(ctx);
  guardChain(ctx, [...dirParts(ctx), name]);
  return path.join(root, name);
}

function readStatus(ctx, slug) {
  const file = path.join(ticketDir(ctx, slug), 'status.json');
  if (!plainFile(file)) throw refuse(`status.json of "${slug}" is not a regular file`);
  let st;
  try {
    st = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e && e.code === 'ENOENT') throw refuse(`no ticket "${slug}"`);
    throw refuse(`status.json of "${slug}" is not readable JSON`);
  }
  if (!st || typeof st !== 'object' || st.schema !== SCHEMA) throw refuse(`status.json of "${slug}" is not ${SCHEMA}`);
  return st;
}

function writeStatus(ctx, slug, st) {
  const file = path.join(ticketDir(ctx, slug), 'status.json');
  if (!plainFile(file)) throw refuse(`status.json of "${slug}" is not a regular file`);
  atomicWrite(file, `${JSON.stringify(st, null, 2)}\n`);
}

function readArtifact(ctx, slug, name) {
  try {
    return fs.readFileSync(path.join(ticketDir(ctx, slug), name), 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return null;
  }
}

// ---- check-plan ---------------------------------------------------------------------------------------------------------------

const ITEM = '^\\s*(?:[-*]\\s+)?(?:\\*\\*)?';
const fieldRe = (name) => new RegExp(`${ITEM}${name}:(?:\\*\\*)?\\s*(.*)$`, 'i');

function specIds(spec) {
  const ids = new Set();
  for (const m of spec.matchAll(/(?<![A-Za-z0-9])A(\d+)(?![A-Za-z0-9])/g)) ids.add(`A${m[1]}`);
  return ids;
}

function splitList(v) {
  return v
    .split(',')
    .map((s) => s.replace(/`/g, '').trim())
    .filter(Boolean);
}

// Returns an array of problems (empty: the plan holds). tasks is the parsed task list, for the callers that need it.
function checkPlan(spec, tasksMd) {
  const problems = [];
  const ids = specIds(spec || '');
  if (spec === null) problems.push('spec.md is missing');
  else if (ids.size === 0) problems.push('spec.md has no acceptance ids (A1, A2, ...)');
  if (tasksMd === null) return { problems: [...problems, 'tasks.md is missing'], tasks: [] };

  const lines = tasksMd.split(/\r?\n/);
  const tasks = [];
  let cur = null;
  let inWaves = false;
  const waveLines = [];
  for (const line of lines) {
    const h = /^##\s+(.*)$/.exec(line);
    if (h) {
      const t = /^(T\d+)(?![A-Za-z0-9])/.exec(h[1].trim());
      if (t) {
        cur = { id: t[1], lines: [] };
        tasks.push(cur);
        inWaves = false;
      } else if (/^waves\b/i.test(h[1].trim())) {
        cur = null;
        inWaves = true;
      } else {
        cur = null;
        inWaves = false;
      }
      continue;
    }
    if (cur) cur.lines.push(line);
    else if (inWaves) waveLines.push(line);
  }
  if (tasks.length === 0) problems.push('tasks.md has no "## Tn" blocks');
  const seen = new Set();
  for (const t of tasks) {
    if (seen.has(t.id)) problems.push(`${t.id} appears twice`);
    seen.add(t.id);
    const get = (name) => {
      for (const l of t.lines) {
        const m = fieldRe(name).exec(l);
        if (m) return m[1].trim();
      }
      return null;
    };
    const files = get('Files');
    const acc = get('Acceptance');
    const dep = get('Depends on');
    if (files === null) problems.push(`${t.id} has no Files: line`);
    else if (splitList(files).length === 0) problems.push(`${t.id} has an empty Files: line`);
    if (acc === null) problems.push(`${t.id} has no Acceptance: line`);
    else if (!acc) problems.push(`${t.id} has an empty Acceptance: line`);
    if (dep === null) problems.push(`${t.id} has no Depends on: line`);
    t.files = files ? splitList(files).map((f) => f.replace(/\\/g, '/')) : [];
    t.deps = dep ? (dep.match(/T\d+(?![A-Za-z0-9])/g) || []) : [];
    t.cites = [...specIds(t.lines.join('\n'))];
    if (t.cites.length === 0) problems.push(`${t.id} cites no acceptance id`);
    else if (ids.size) for (const c of t.cites) if (!ids.has(c)) problems.push(`${t.id} cites ${c}, which spec.md does not define`);
  }

  // waves
  const wave = new Map(); // task id -> wave number
  const waves = new Map(); // wave number -> task ids
  let hasWaves = false;
  for (const l of waveLines) {
    const m = /^\s*(?:[-*]\s+)?(?:\*\*)?(?:wave\s+)?(\d+)(?:\*\*)?\s*[:.)-]\s*(.*)$/i.exec(l);
    if (!m) continue;
    hasWaves = true;
    const n = Number(m[1]);
    for (const id of m[2].match(/T\d+(?![A-Za-z0-9])/g) || []) {
      if (!seen.has(id)) problems.push(`Waves names ${id}, which has no block`);
      else if (wave.has(id)) problems.push(`${id} is in two waves`);
      else {
        wave.set(id, n);
        if (!waves.has(n)) waves.set(n, []);
        waves.get(n).push(id);
      }
    }
  }
  if (!hasWaves) problems.push('tasks.md has no ## Waves section with wave lines');
  else for (const t of tasks) if (!wave.has(t.id)) problems.push(`${t.id} is in no wave`);
  for (const t of tasks) {
    for (const d of t.deps) {
      if (!seen.has(d)) problems.push(`${t.id} depends on ${d}, which has no block`);
      else if (wave.has(t.id) && wave.has(d) && wave.get(d) >= wave.get(t.id)) problems.push(`${t.id} depends on ${d}, which is not in an earlier wave`);
    }
  }
  const byId = new Map(tasks.map((t) => [t.id, t]));
  for (const [n, members] of waves) {
    const owner = new Map();
    for (const id of members) {
      for (const f of byId.get(id).files) {
        if (owner.has(f) && owner.get(f) !== id) problems.push(`wave ${n}: ${f} is in ${owner.get(f)} and ${id}`);
        else owner.set(f, id);
      }
    }
  }
  return { problems, tasks };
}

function planProblems(ctx, slug) {
  return checkPlan(readArtifact(ctx, slug, 'spec.md'), readArtifact(ctx, slug, 'tasks.md'));
}

// ---- branch -------------------------------------------------------------------------------------------------------------------

// Tokens {author} {id} {slug}. An empty token drops one separator: the literal after it when another token follows,
// else the literal before it.
function renderBranch(pattern, values) {
  const parts = [];
  const re = /\{(author|id|slug)\}/g;
  let last = 0;
  let m;
  while ((m = re.exec(pattern))) {
    parts.push({ lit: pattern.slice(last, m.index) });
    parts.push({ tok: m[1] });
    last = m.index + m[0].length;
  }
  parts.push({ lit: pattern.slice(last) });
  // parts: lit tok lit tok ... lit
  const out = parts.map((p) => (p.tok ? { tok: values[p.tok] || '', empty: !values[p.tok] } : { lit: p.lit }));
  for (let i = 0; i < out.length; i++) {
    if (!out[i].empty) continue;
    const nextTok = out.slice(i + 1).some((p) => p.tok !== undefined);
    if (nextTok && out[i + 1].lit !== undefined) out[i + 1].lit = '';
    else if (out[i - 1] && out[i - 1].lit !== undefined) out[i - 1].lit = '';
  }
  return out.map((p) => (p.tok !== undefined ? p.tok : p.lit)).join('');
}

function userAuthor() {
  try {
    const { read } = require('./user-prefs.cjs');
    const v = read().data.authorPrefix;
    return typeof v === 'string' ? v.trim() : '';
  } catch {
    return '';
  }
}

function refOk(name, cwd) {
  const r = cp.spawnSync('git', ['check-ref-format', '--branch', name], { cwd, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  return r.status === 0;
}

// ---- profile ------------------------------------------------------------------------------------------------------------------

function profileDocs(text) {
  const docs = [];
  let on = false;
  for (const line of text.split(/\r?\n/)) {
    const h = /^#{1,6}\s+(.*)$/.exec(line);
    if (h) {
      on = /^docs\b/i.test(h[1].trim());
      continue;
    }
    if (!on) continue;
    const m = /^\s*[-*]\s+(.*)$/.exec(line);
    if (!m) continue;
    const tick = /`([^`]+)`/.exec(m[1]);
    const p = (tick ? tick[1] : m[1].split(/\s+-\s+|:\s/)[0]).trim().replace(/\\/g, '/');
    if (p && !p.startsWith('/') && !/^[A-Za-z]:/.test(p) && !p.split('/').includes('..') && !p.startsWith('-')) docs.push(p);
  }
  return docs;
}

// ---- the boundary of a small ticket -------------------------------------------------------------------------------------------

function gitOut(cwd, args) {
  const r = cp.spawnSync('git', args, { cwd, env: gitEnv(), encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 1 << 26 });
  return r.status === 0 ? r.stdout : null;
}

// The commit the ticket branch started from: the merge base of `head` with origin/<base>, else with the local <base>.
function baseOf(ctx, repo, head) {
  const names = ctx.base ? [ctx.base] : [originDefaultBranch(repo), 'main', 'master'].filter(Boolean);
  for (const n of names) {
    for (const ref of [`refs/remotes/origin/${n}`, `refs/heads/${n}`]) {
      const sha = gitOut(repo, ['merge-base', ref, head]);
      if (sha) return sha.trim();
    }
  }
  throw refuse('cannot find the base branch of this ticket; set project.baseBranch');
}

// Where the project sits inside its repository: '' or 'pkg/'. git names files from the repository root, criticalPaths and the
// profile name them from the project root.
function prefixOf(ctx) {
  const out = gitOut(ctx.root, ['rev-parse', '--show-prefix']);
  if (out === null) throw refuse('the project is not in a git repository, so a small ticket cannot be checked');
  return out.replace(/\r?\n$/, '');
}

// The project-relative form of a repository path; null: the file is outside the project (letter case never hides a match).
const inProject = (f, prefix) => (f.toLowerCase().startsWith(prefix.toLowerCase()) ? f.slice(prefix.length) : null);

// Untracked, not ignored files of the project in the worktree `repo`, as repository paths. The files ghorc itself keeps there
// are not part of the change.
function untracked(ctx, repo, prefix) {
  const top = gitOut(repo, ['rev-parse', '--show-toplevel']);
  if (top === null) throw refuse('git rev-parse failed, so the untracked files of this ticket are unknown');
  const dir = path.join(top.replace(/\r?\n$/, ''), prefix);
  if (!fs.existsSync(dir)) return [];
  const out = gitOut(dir, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (out === null) throw refuse('git ls-files failed, so the untracked files of this ticket are unknown');
  const own = [`${dirParts(ctx).join('/')}/`, '.claude/ghorc-out/', '.claude/worktrees/'];
  const ownFiles = ['.claude/ghorc.json', PROFILE.replace(/\\/g, '/')];
  return out
    .split('\0')
    .filter((f) => f && !ownFiles.includes(f) && !own.some((d) => f.startsWith(d)))
    .map((f) => prefix + f);
}

// A Docs entry of the profile frees the file it names, or everything inside the directory it names. Only documentation files
// are freed: the profile is a local file anyone can edit, so an entry like "src" must not take code out of the count.
// No .txt: CMakeLists.txt, requirements.txt and the like are build manifests, they count as code.
const DOC_FILE_RE = /\.(?:md|mdx|rst|adoc)$/i;

function isDoc(rel, docs) {
  return DOC_FILE_RE.test(rel) && docs.some((d) => {
    const e = d.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
    return e !== '' && e !== '.' && (rel === e || rel.startsWith(`${e}/`));
  });
}

// Refuses a small ticket whose change left the boundary. sha null: the worktree (committed or not, untracked too) is measured.
// docs: the profile's entries whose files do not count towards the file limit; criticalPaths holds for them too.
function checkSmall(ctx, slug, repo, sha, docs = []) {
  const grow = `run "size ${slug} full"`;
  const crit = ctx.critical === undefined ? [] : ctx.critical;
  if (!Array.isArray(crit) || !crit.every((x) => typeof x === 'string' && critForm(x))) {
    throw refuse(`criticalPaths holds an entry that can match no path, so a small ticket cannot be checked; fix it or ${grow}`);
  }
  const prefix = prefixOf(ctx);
  const base = baseOf(ctx, repo, sha || 'HEAD');
  // --no-relative: with diff.relative set, git would leave out the files outside the directory it runs in
  const out = gitOut(repo, ['diff', '--name-only', '-z', '--no-renames', '--no-relative', '--end-of-options', base, ...(sha ? [sha] : []), '--']);
  if (out === null) throw refuse('git diff failed, so the files of this ticket are unknown');
  const files = [...new Set([...out.split('\0').filter(Boolean), ...(sha ? [] : untracked(ctx, repo, prefix))])];
  if (!files.length) throw refuse('no changed file against the base branch (is the ticket branch checked out here? else pass --repo <dir>)');
  let counted = 0;
  for (const f of files) {
    const rel = inProject(f, prefix);
    const hit = rel === null ? undefined : crit.find((x) => critMatch(rel, x));
    if (hit !== undefined) throw refuse(`${clean(f).slice(0, 200)} is under criticalPaths (${clean(hit).slice(0, 100)}); ${grow}`);
    if (rel === null || !isDoc(rel, docs)) counted++;
  }
  if (counted > SMALL_MAX_FILES) throw refuse(`${counted} files changed, a small ticket holds at most ${SMALL_MAX_FILES}; ${grow}`);
}

function commonDir(dir) {
  const out = gitOut(dir, ['rev-parse', '--git-common-dir']);
  if (out === null) return null;
  try {
    const real = fs.realpathSync.native(path.resolve(dir, out.replace(/\r?\n$/, '')));
    return process.platform === 'win32' || process.platform === 'darwin' ? real.toLowerCase() : real;
  } catch {
    return null;
  }
}

// --repo names another worktree of the project's repository; any other directory would let a different change pass the checks.
function repoDir(ctx, flags) {
  if (!flags.repo) return ctx.root;
  const dir = path.resolve(flags.repo);
  const own = commonDir(ctx.root);
  if (own === null || commonDir(dir) !== own) throw refuse('--repo must be a directory of the same git repository as the project');
  return dir;
}

// The branch checked out in `repo`; null when HEAD is detached.
function branchOf(repo) {
  const ref = gitOut(repo, ['symbolic-ref', '--quiet', 'HEAD']);
  return ref === null ? null : ref.trim().replace(/^refs\/heads\//, '');
}

// No gate stands behind a small ticket, so what is delivered is exactly what was recorded as reviewed: the recorded branch,
// checked out, with its tip at reviewedSha. A HEAD alone proves nothing, another worktree can sit detached on that commit.
function checkDelivery(st, slug, repo) {
  const again = `run "reviewed ${slug} <sha>" again`;
  const hint = '(ticket branch in another worktree: --repo <dir>)';
  if (typeof st.reviewedBranch !== 'string' || !st.reviewedBranch) throw refuse(`no reviewed branch is recorded; ${again} ${hint}`);
  const branch = branchOf(repo);
  if (branch === null) throw refuse(`HEAD is detached; check out the reviewed branch ${hint}`);
  if (branch !== st.reviewedBranch) {
    throw refuse(`the branch ${clean(branch).slice(0, 80)} is not the reviewed branch ${clean(st.reviewedBranch).slice(0, 80)} ${hint}`);
  }
  const tip = gitOut(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
  if (tip === null || tip.trim() !== st.reviewedSha) {
    throw refuse(`the reviewed branch is not at reviewedSha: review the new commits and ${again}`);
  }
}

function requireGoal(ctx, slug, what) {
  const goal = readArtifact(ctx, slug, 'goal.md');
  if (goal === null || specIds(goal).size === 0) throw refuse(`goal.md with at least one acceptance id (A1, ...) is needed before ${what}`);
}

function docsOfProfile(ctx) {
  try {
    return profileDocs(fs.readFileSync(path.join(ctx.root, PROFILE), 'utf8'));
  } catch {
    return [];
  }
}

// ---- subcommands --------------------------------------------------------------------------------------------------------------

const now = () => new Date().toISOString();

function counts(tasks) {
  const c = {};
  for (const t of Array.isArray(tasks) ? tasks : []) {
    const s = t && typeof t.state === 'string' ? t.state : 'todo';
    c[s] = (c[s] || 0) + 1;
  }
  return c;
}

function summary(st) {
  return { slug: st.slug, stage: st.stage, size: st.size, gates: st.gates, tasks: counts(st.tasks), blocked: st.blocked || null };
}

function line(s) {
  const gates = GATES.map((g) => `${g}=${s.gates && s.gates[g] ? 'yes' : 'no'}`).join(' ');
  const tc = Object.entries(s.tasks).map(([k, v]) => `${k}:${v}`).join(',') || 'none';
  return `${s.slug} stage=${s.stage} size=${s.size} gates ${gates} tasks ${tc}${s.blocked ? ` BLOCKED: ${s.blocked.reason}` : ''}`;
}

function listAll(ctx) {
  const root = ticketsRoot(ctx);
  let names = [];
  try {
    names = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  } catch {
    /* no tickets yet */
  }
  const out = [];
  for (const n of names) {
    try {
      out.push(summary(readStatus(ctx, n)));
    } catch {
      /* not a ticket directory */
    }
  }
  return out;
}

const commands = {
  new(ctx, pos, flags) {
    const slug = slugOf(pos[0]);
    const size = flags.size || 'full';
    if (!SIZES.includes(size)) throw new Usage('--size is small, light or full');
    if (size === 'small' && !ctx.small) {
      throw refuse('--size small needs ticket.small: true in .claude/ghorc.json (the short path for up to 3 non-critical files)');
    }
    const root = ticketsRoot(ctx);
    fs.mkdirSync(root, { recursive: true });
    guardChain(ctx, dirParts(ctx));
    const dir = path.join(root, slug);
    try {
      fs.mkdirSync(dir);
    } catch (e) {
      if (e && e.code === 'EEXIST') throw refuse(`ticket "${slug}" already exists`);
      throw e;
    }
    const st = { schema: SCHEMA, slug, stage: size === 'small' ? 'implement' : 'spec', size, gates: {}, tasks: [], reviewedSha: null, createdAt: now() };
    writeStatus(ctx, slug, st);
    return { data: summary(st), text: `created ${slug} (${size})` };
  },

  status(ctx, pos) {
    if (pos[0]) {
      const s = summary(readStatus(ctx, pos[0]));
      return { data: s, text: line(s) };
    }
    return commands.list(ctx);
  },

  list(ctx) {
    const all = listAll(ctx);
    return { data: all, text: all.length ? all.map(line).join('\n') : 'no tickets' };
  },

  stage(ctx, pos, flags) {
    const slug = pos[0];
    const name = pos[1];
    if (!slug || !name) throw new Usage('stage <slug> <name>');
    if (!STAGES.includes(name)) throw new Usage(`stage is one of ${STAGES.join(' ')}`);
    const st = readStatus(ctx, slug);
    const to = STAGES.indexOf(name);
    if (st.size === 'small') {
      if (!SMALL_STAGES.includes(name)) throw refuse(`a small ticket has no ${name} stage; run "size ${slug} full" for the full path`);
      if (name === 'implement' || name === 'review') {
        requireGoal(ctx, slug, name);
        if (name === 'review') checkSmall(ctx, slug, repoDir(ctx, flags), null);
      } else if (!st.reviewedSha) throw refuse(`reviewedSha is not set, cannot enter ${name}`);
      else if (name === 'deliver') checkDelivery(st, slug, repoDir(ctx, flags));
      st.stage = name;
      delete st.blocked;
      writeStatus(ctx, slug, st);
      return { data: summary(st), text: `${slug} stage ${name}` };
    }
    if (to > STAGES.indexOf('spec') && !st.gates.spec) throw refuse(`gate spec is not recorded, cannot enter ${name}`);
    if (to > STAGES.indexOf('analyze') && !st.gates.analyze) throw refuse(`gate analyze is not recorded, cannot enter ${name}`);
    st.stage = name;
    delete st.blocked;
    writeStatus(ctx, slug, st);
    return { data: summary(st), text: `${slug} stage ${name}` };
  },

  gate(ctx, pos, flags) {
    const slug = pos[0];
    const g = pos[1];
    if (!slug || !GATES.includes(g)) throw new Usage('gate <slug> spec|analyze');
    const st = readStatus(ctx, slug);
    if (st.size === 'small') throw refuse(`a small ticket has no gates; run "size ${slug} full" for the full path`);
    if (g === 'spec') {
      const spec = readArtifact(ctx, slug, 'spec.md');
      if (spec === null || !spec.trim()) throw refuse('spec.md is missing or empty');
      if (specIds(spec).size === 0) throw refuse('spec.md has no acceptance ids (A1, A2, ...)');
    } else {
      if (!st.gates.spec) throw refuse('gate spec is not recorded');
      const an = readArtifact(ctx, slug, 'analysis.md');
      if (an === null || !an.trim()) throw refuse('analysis.md is missing or empty');
      const r = planProblems(ctx, slug);
      if (r.problems.length) throw refuse(`check-plan fails: ${r.problems[0]}`);
      if (!Array.isArray(st.tasks) || st.tasks.length === 0) st.tasks = r.tasks.map((t) => ({ id: t.id, state: 'todo' }));
    }
    st.gates[g] = { at: now(), by: clean(flags.by || '') || 'owner' };
    writeStatus(ctx, slug, st);
    return { data: summary(st), text: `${slug} gate ${g} recorded` };
  },

  size(ctx, pos) {
    const [slug, size] = pos;
    if (!slug || size !== 'full') throw new Usage('size <slug> full');
    const st = readStatus(ctx, slug);
    if (st.size === 'full') throw refuse(`"${slug}" is already full`);
    // the owner has approved nothing for the larger ticket: gates, tasks and the reviewed commit start again
    Object.assign(st, { size: 'full', stage: 'spec', gates: {}, tasks: [], reviewedSha: null });
    delete st.reviewedBranch;
    delete st.blocked;
    writeStatus(ctx, slug, st);
    return { data: summary(st), text: `${slug} is full now, stage spec` };
  },

  'check-plan'(ctx, pos) {
    if (!pos[0]) throw new Usage('check-plan <slug>');
    readStatus(ctx, pos[0]);
    const r = planProblems(ctx, pos[0]);
    if (r.problems.length) throw refuse(`check-plan fails (${r.problems.length}): ${r.problems.slice(0, 5).join('; ')}`);
    return { data: { ok: true, tasks: r.tasks.map((t) => t.id) }, text: `plan ok, ${r.tasks.length} tasks` };
  },

  profile(ctx, pos) {
    let full = false;
    if (pos[0]) full = readStatus(ctx, pos[0]).size === 'full';
    let text = null;
    try {
      text = fs.readFileSync(path.join(ctx.root, PROFILE), 'utf8').replace(/^\uFEFF/, '');
    } catch {
      /* absent */
    }
    if (text === null) {
      if (full) throw refuse(`${PROFILE.replace(/\\/g, '/')} is missing and the ticket is full`);
      return { data: { present: false }, text: '', raw: true };
    }
    return { data: { present: true, text }, text: text.replace(/\s+$/, ''), raw: true };
  },

  branch(ctx, pos, flags) {
    const slug = slugOf(pos[0]);
    const author = clean(flags.author !== undefined ? flags.author : userAuthor());
    const name = renderBranch(ctx.pattern, { author, id: clean(flags.id || ''), slug });
    if (!name || !refOk(name, ctx.root)) throw refuse(`"${clean(name).slice(0, 80)}" is not a valid branch name`);
    return { data: { branch: name }, text: name };
  },

  authority(ctx, pos) {
    if (pos[0] !== 'record') throw new Usage('authority record <slug> <text>');
    const slug = pos[1];
    const text = clean(pos.slice(2).join(' '));
    if (!slug || !text) throw new Usage('authority record <slug> <text>');
    if (text.length > MAX_TEXT) throw refuse(`the wording is longer than ${MAX_TEXT} characters`);
    const st = readStatus(ctx, slug);
    if (!Array.isArray(st.authority)) st.authority = [];
    st.authority.push({ at: now(), text });
    writeStatus(ctx, slug, st);
    return { data: { slug, recorded: st.authority.length }, text: `${slug} authority recorded (${st.authority.length})` };
  },

  'docs-delta'(ctx, pos) {
    if (!pos[0]) throw new Usage('docs-delta <slug>');
    const st = readStatus(ctx, pos[0]);
    if (!st.reviewedSha) throw refuse('reviewedSha is not set');
    if (typeof st.reviewedSha !== 'string' || !SHA_RE.test(st.reviewedSha)) throw refuse('reviewedSha in status.json is not a full lower-case commit id');
    let text = null;
    try {
      text = fs.readFileSync(path.join(ctx.root, PROFILE), 'utf8');
    } catch {
      /* absent */
    }
    if (text === null) throw refuse(`${PROFILE.replace(/\\/g, '/')} is missing`);
    const docs = profileDocs(text);
    if (docs.length === 0) return { data: { docs: [], commits: [] }, text: 'no docs named in the profile', empty: true };
    const r = cp.spawnSync('git', ['log', '--name-only', '--format=@@%H', '--end-of-options', `${st.reviewedSha}..HEAD`, '--', ...docs], {
      cwd: ctx.root,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
    });
    if (r.status !== 0) throw refuse('git log failed (is reviewedSha a commit of this branch?)');
    const commits = [];
    let cur = null;
    for (const l of String(r.stdout).split(/\r?\n/)) {
      if (l.startsWith('@@')) {
        cur = { sha: l.slice(2), files: [] };
        commits.push(cur);
      } else if (l && cur) cur.files.push(l);
    }
    const touched = commits.filter((c) => c.files.length);
    const text2 = touched.length ? touched.map((c) => `${c.sha.slice(0, 12)} ${c.files.join(' ')}`).join('\n') : 'no doc changes since reviewedSha';
    return { data: { docs, commits: touched }, text: text2 };
  },

  reviewed(ctx, pos, flags) {
    const [slug, sha] = pos;
    if (!slug || !sha) throw new Usage('reviewed <slug> <sha>');
    if (!SHA_RE.test(sha)) throw refuse('the sha must be a full lower-case commit id');
    const st = readStatus(ctx, slug);
    if (st.size === 'small') {
      requireGoal(ctx, slug, 'reviewed');
      // the first record follows Review; a second one (the docs commit of Update) may come from the later stages
      const stages = st.reviewedSha ? ['review', 'update', 'deliver'] : ['review'];
      if (!stages.includes(st.stage)) throw refuse(`a small ticket records reviewed from the review stage; run "stage ${slug} review" first`);
      // only that second record leaves the documents the profile names out of the file count
      const repo = repoDir(ctx, flags);
      const branch = branchOf(repo);
      if (branch === null) throw refuse('HEAD is detached; check out the ticket branch before "reviewed" (other worktree: --repo <dir>)');
      checkSmall(ctx, slug, repo, sha, st.reviewedSha ? docsOfProfile(ctx) : []);
      st.reviewedBranch = branch;
    }
    st.reviewedSha = sha;
    writeStatus(ctx, slug, st);
    return { data: summary(st), text: `${slug} reviewedSha set` };
  },

  block(ctx, pos) {
    const slug = pos[0];
    const reason = clean(pos.slice(1).join(' '));
    if (!slug || !reason) throw new Usage('block <slug> <reason>');
    const st = readStatus(ctx, slug);
    st.blocked = { at: now(), reason: reason.slice(0, 500) };
    writeStatus(ctx, slug, st);
    return { data: summary(st), text: `${slug} blocked` };
  },
};

function run(argv, io = {}) {
  const out = io.out || ((s) => process.stdout.write(s));
  const err = io.err || ((s) => process.stderr.write(s));
  try {
    const { pos, flags } = parseArgs(argv);
    const name = pos.shift();
    if (!name || flags.help || name === '-h' || name === 'help') {
      out('ticket.cjs <new|status|list|stage|gate|size|check-plan|profile|branch|authority|docs-delta|reviewed|block> ... [--json] [--cwd <dir>]\n');
      return name || flags.help ? 0 : 2;
    }
    if (!Object.hasOwn(commands, name)) throw new Usage(`unknown subcommand ${clean(name).slice(0, 30)}`);
    if (flags.repo !== undefined && !REPO_COMMANDS.includes(name)) throw new Usage('unknown option --repo');
    const ctx = context(path.resolve(flags.cwd || process.cwd()));
    if (name !== 'list' && !ctx.enabled) throw refuse('ticket.enabled is not true in the project file (the ticket box of /ghorc:setup)');
    if (name === 'stage' && pos[1] === 'deliver' && ctx.unattended) throw refuse('Deliver does not run while unattended.enabled is true');
    const r = commands[name](ctx, pos, flags);
    if (flags.json) out(`${JSON.stringify(r.data)}\n`);
    else if (r.text !== '' || !r.raw) out(`${r.text}\n`);
    return 0;
  } catch (e) {
    if (e instanceof Refused) {
      err(`ticket: ${e.message}\n`);
      return 1;
    }
    if (e instanceof Usage) {
      err(`ticket: ${e.message}\n`);
      return 2;
    }
    err(`ticket: ${clean(e && e.message)}\n`);
    return 1;
  }
}

if (require.main === module) process.exitCode = run(process.argv.slice(2));

module.exports = { run, checkPlan, renderBranch, dirProblem, profileDocs, STAGES, GATES, SCHEMA };
