'use strict';
// review-tree.cjs: the review tree of /ghorc:mr-review and the ticket Review stage, a detached worktree of the head under review
// outside every project, under <tmp>/ghorc-<user>/review-trees/<slug>-<run id>. The run id (time plus random hex) keeps two
// reviews of the same request apart, so one never removes the other's tree.
//   add --head <sha> --slug <slug> [--repo <dir>] [--max-age-h <n>]
//       First removes trees there older than --max-age-h hours (default 24), then runs git worktree add --detach with hooks off
//       (core.hooksPath set to an empty folder, so no hook of the repository or of the head runs) and LFS smudge skipped, and
//       checks that HEAD of the new tree is <sha>. Prints `tree: <path>` and `run: <id>`, or `tree: none` and `reason: <text>`.
//   remove --tree <path> [--repo <dir>]
//       Refuses any path that is not a direct child of the review-trees folder with the name shape <slug>-<run id> (exit 2).
//       Runs git worktree remove --force, deletes what is left, and git worktree prune. Prints `removed: <path>`.
// Exit 0 for a done step and for `tree: none`; exit 2 for bad arguments or a refused path. Never touches the repository's own
// working tree: only `git worktree` and `git rev-parse` run, always with -C <repo> or -C <tree>.
const cp = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir } = require('./lib/tmp.cjs');

const SLUG = /^[A-Za-z0-9._-]{1,80}$/;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const TREE_NAME = /^[A-Za-z0-9._-]{1,80}-[0-9]{14}-[0-9a-f]{6}$/;
const HOUR_MS = 3600 * 1000;

const treesDir = () => path.join(tmpDir(), 'review-trees');
const noHooksDir = () => path.join(treesDir(), '.no-hooks');
const clean = (s) => String(s === undefined ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);

function git(args, cwd) {
  const r = cp.spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 300000,
    windowsHide: true,
    env: { ...process.env, GIT_LFS_SKIP_SMUDGE: '1', GIT_TERMINAL_PROMPT: '0' },
  });
  return { ok: r.status === 0, out: String(r.stdout || '').trim(), err: clean(r.stderr || (r.error && r.error.message)) };
}
// git with hooks off: core.hooksPath points at an empty folder of ours, so neither the repository's hooks nor a hooks path
// that resolves inside the new tree (a relative core.hooksPath) can run
const gitNoHooks = (args, cwd) => git(['-c', `core.hooksPath=${noHooksDir()}`, ...args], cwd);

function runId(now = new Date()) {
  const stamp = now.toISOString().replace(/[^0-9]/g, '').slice(0, 14); // YYYYMMDDHHMMSS, UTC
  return `${stamp}-${crypto.randomBytes(3).toString('hex')}`;
}

function realOrResolved(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}
const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

// A tree path the script may remove: a direct child of the review-trees folder, named <slug>-<run id>, not a link.
// -> null when it may, else the reason.
function refusal(tree) {
  if (typeof tree !== 'string' || !tree.trim()) return 'no tree path given';
  const abs = path.resolve(tree);
  const name = path.basename(abs);
  if (!TREE_NAME.test(name)) return 'the name is not a review tree name (<slug>-<run id>)';
  if (!same(realOrResolved(path.dirname(abs)), realOrResolved(treesDir()))) return `it is not inside ${treesDir()}`;
  try {
    if (fs.lstatSync(abs).isSymbolicLink()) return 'it is a link';
  } catch {
    /* a missing tree: git worktree prune still runs */
  }
  return null;
}

function removeTree(tree, repo) {
  const abs = path.resolve(tree);
  git(['-C', repo, 'worktree', 'remove', '--force', abs], repo);
  try {
    fs.rmSync(abs, { recursive: true, force: true });
  } catch {
    /* reported by the caller through the exists check */
  }
  git(['-C', repo, 'worktree', 'prune'], repo);
  return !fs.existsSync(abs);
}

// Trees older than maxAgeH hours: leftovers of a crashed review. A younger tree may belong to a review that is still running.
function sweep(repo, maxAgeH, now = Date.now()) {
  const removed = [];
  let names = [];
  try {
    names = fs.readdirSync(treesDir(), { withFileTypes: true });
  } catch {
    return removed;
  }
  for (const d of names) {
    if (!d.isDirectory() || d.isSymbolicLink() || !TREE_NAME.test(d.name)) continue;
    const p = path.join(treesDir(), d.name);
    let age;
    try {
      age = now - fs.lstatSync(p).mtimeMs;
    } catch {
      continue;
    }
    if (age > maxAgeH * HOUR_MS && removeTree(p, repo)) removed.push(p);
  }
  return removed;
}

function add({ repo, head, slug, maxAgeH = 24 }) {
  fs.mkdirSync(noHooksDir(), { recursive: true, mode: 0o700 });
  const swept = sweep(repo, maxAgeH);
  const id = runId();
  const tree = path.join(treesDir(), `${slug}-${id}`);
  const a = gitNoHooks(['-C', repo, 'worktree', 'add', '--detach', tree, head], repo);
  if (!a.ok) {
    removeTree(tree, repo);
    return { tree: null, reason: `git worktree add failed: ${a.err}`, swept };
  }
  const h = git(['-C', tree, 'rev-parse', 'HEAD'], tree);
  if (!h.ok || h.out !== head) {
    removeTree(tree, repo);
    return { tree: null, reason: `the new tree is at ${h.out || 'no commit'}, not ${head}`, swept };
  }
  return { tree, id, swept };
}

const HELP =
  'review-tree.cjs add --head <sha> --slug <slug> [--repo <dir>] [--max-age-h <n>] | remove --tree <path> [--repo <dir>]: the ' +
  'review tree of /ghorc:mr-review, a detached worktree of the head under review in <tmp>/ghorc-<user>/review-trees/<slug>-<run id>. ' +
  'add first removes trees there older than --max-age-h hours (default 24), then adds the tree with hooks off and LFS smudge ' +
  'skipped and checks its HEAD; it prints tree: <path> and run: <id>, or tree: none and reason: <text>. remove refuses a path that ' +
  'is not a review tree there (exit 2), else removes the worktree and prunes; it prints removed: <path>. --repo defaults to the ' +
  'current directory. Exit 2 for bad arguments.';

function parseArgs(argv) {
  const o = { cmd: argv[0] };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '--repo') o.repo = val();
    else if (a === '--head') o.head = val();
    else if (a === '--slug') o.slug = val();
    else if (a === '--tree') o.tree = val();
    else if (a === '--max-age-h') o.maxAgeH = val();
    else throw new Error(`unknown argument ${clean(a).slice(0, 40)}`);
  }
  if (o.cmd !== 'add' && o.cmd !== 'remove') throw new Error('the first word is add or remove');
  o.repo = path.resolve(o.repo || process.cwd());
  if (o.cmd === 'add') {
    if (!SHA.test(String(o.head || ''))) throw new Error('--head must be a full lower-case SHA');
    if (!SLUG.test(String(o.slug || ''))) throw new Error('--slug must be 1 to 80 of A-Z a-z 0-9 . _ -');
    if (o.maxAgeH !== undefined) {
      if (!/^[0-9]{1,4}$/.test(o.maxAgeH)) throw new Error('--max-age-h must be a whole number');
      o.maxAgeH = Number(o.maxAgeH);
    }
  } else if (!o.tree) throw new Error('remove needs --tree <path>');
  return o;
}

module.exports = { add, refusal, removeTree, sweep, treesDir, runId, TREE_NAME };

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(HELP);
    process.exit(0);
  }
  let o;
  try {
    o = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`review-tree: ${clean(e.message)}\n`);
    process.exit(2);
  }
  if (o.cmd === 'add') {
    const r = add(o);
    const lines = r.tree ? [`tree: ${r.tree}`, `run: ${r.id}`] : ['tree: none', `reason: ${r.reason}`];
    for (const s of r.swept) lines.push(`removed old: ${s}`);
    console.log(lines.join('\n'));
    process.exit(0);
  }
  const why = refusal(o.tree);
  if (why) {
    process.stderr.write(`review-tree: refused: ${why}\n`);
    process.exit(2);
  }
  const ok = removeTree(o.tree, o.repo);
  console.log(ok ? `removed: ${path.resolve(o.tree)}` : `warning: ${path.resolve(o.tree)} could not be removed completely`);
  process.exit(0);
}
