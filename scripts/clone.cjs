'use strict';
// node scripts/clone.cjs <prepare|take|drop|list> [options] [--cwd <dir>]
const path = require('node:path');
const { load, projectRoot } = require('./lib/config.cjs');
const clone = require('./lib/clone.cjs');

const USAGE =
  'usage: node clone.cjs prepare --name <n> --from <rev> | take --name <n> [--branch <b> | --into <dir>] [--full] | drop --name <n> [--discard] | list   [--cwd <dir>]';
const HELP = [
  USAGE,
  'Worker clones (isolation.clone in .claude/ghorc.json): a worker works in a clone of the project outside it, and code copies the',
  'clone\'s changed files into a worktree for review. The root is the project root of --cwd (default: the current directory).',
  'prepare  makes the clone <tmp>/clones-<root hash>/<n> from <rev> (the committed revision only) and prints where to start the worker.',
  'take     copies the changed files of the clone into an intake worktree, staged and uncommitted (--branch <b> makes the worktree',
  '         .claude/worktrees/<b> from the base, --into <dir> uses an existing clean one; later takes reuse it; --full takes everything',
  '         since the base again). Paths that are not copied are listed.',
  'drop     deletes the clone when nothing in it is left untaken (--discard: whatever is left).',
  'list     lists the clones of this project.',
  'Exit code: 0 done, 1 refused, 2 usage. take, drop and list work with isolation.clone off.',
].join('\n');

const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log(HELP);
  process.exit(0);
}

const VALUE = ['--name', '--from', '--branch', '--into', '--cwd'];
const FLAG = ['--full', '--discard'];
const ALLOWED = {
  prepare: ['--name', '--from', '--cwd'],
  take: ['--name', '--branch', '--into', '--full', '--cwd'],
  drop: ['--name', '--discard', '--cwd'],
  list: ['--cwd'],
};

function usage(why) {
  console.error(`${USAGE}${why ? `\n${why}` : ''}`);
  process.exit(2);
}

const cmd = args[0];
if (!cmd || !ALLOWED[cmd]) usage(cmd ? `unknown command ${cmd}` : '');
const opt = {};
for (let i = 1; i < args.length; i++) {
  const a = args[i];
  if (!ALLOWED[cmd].includes(a)) usage(`unexpected ${a}`);
  if (FLAG.includes(a)) {
    opt[a] = true;
  } else if (VALUE.includes(a)) {
    const v = args[i + 1];
    if (v === undefined || v.startsWith('--') || v === '') usage(`${a} needs a value`);
    if (opt[a] !== undefined) usage(`${a} is given twice`);
    opt[a] = v;
    i++;
  }
}
if (cmd !== 'list' && !opt['--name']) usage('--name is needed');
if (cmd === 'prepare' && !opt['--from']) usage('--from is needed');
if (opt['--branch'] && opt['--into']) usage('--branch and --into cannot be used together');

const cwd = opt['--cwd'] ? path.resolve(opt['--cwd']) : process.cwd();
// A worker clone is never a project (C-29): its .git and files are the worker's, and git there would run the worker's config. The
// directory, CLAUDE_PROJECT_DIR and the --into value are judged as text before any git call, the resolved root once more after it.
const refuseInside = (line) => {
  console.log(line);
  process.exit(1);
};
for (const p of [cwd, process.env.CLAUDE_PROJECT_DIR && path.resolve(process.env.CLAUDE_PROJECT_DIR), opt['--into'] && path.resolve(cwd, opt['--into'])]) {
  const line = p && clone.insideLine(p);
  if (line) refuseInside(line);
}
const root = projectRoot(cwd);
{
  const line = clone.insideLine(root);
  if (line) refuseInside(line);
}
const cfg = load(cwd);

let res;
if (cmd === 'prepare') res = clone.prepare(root, cfg, { name: opt['--name'], from: opt['--from'] });
else if (cmd === 'take') res = clone.take(root, cfg, { name: opt['--name'], branch: opt['--branch'], into: opt['--into'] ? path.resolve(cwd, opt['--into']) : undefined, full: !!opt['--full'] });
else if (cmd === 'drop') res = clone.drop(root, cfg, { name: opt['--name'], discard: !!opt['--discard'], say: (l) => console.log(l) });
else res = clone.list(root);

for (const l of res.lines) console.log(l);
process.exit(res.code);
