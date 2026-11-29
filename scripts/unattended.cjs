'use strict';
// node scripts/unattended.cjs <run|status|add> [options] [--cwd <dir>]
const fs = require('node:fs');
const path = require('node:path');
const { load, projectRoot } = require('./lib/config.cjs');
const unattended = require('./lib/unattended.cjs');
const mergeGate = require('./lib/merge-gate.cjs');
const clone = require('./lib/clone.cjs');

const USAGE = unattended.USAGE;
const HELP = [
  USAGE,
  'Unattended work (unattended in .claude/ghorc.json): a runner takes the tasks of .claude/unattended/queue.json one at a time,',
  'has a headless worker session do each in a clone, takes the result into the branch ghorc/q-<id>, runs the fast check, has a',
  'read-only reviewer session on another model judge it, and writes a report under .claude/unattended/reports/. Nothing is pushed,',
  'fetched or tagged. With unattended.autoMerge (off by default) a task that passes the merge gate is merged by one local fast-forward',
  'of unattended.mergeInto; without it nothing is merged. The root is the project root of --cwd (default: the current directory).',
  'run      works through the queue (queued, paused and interrupted tasks) until it is empty or a bound ends the run.',
  'status   shows the queue, the pause, the lock and the last report; reads files only.',
  'add      appends a queued task: --id (a-z, 0-9, "-"; at most 18), --title (one line), --text or --file (UTF-8), --from <rev>.',
  'schedule-line [--at HH:MM | --every <hours>]   prints the Task Scheduler line (Windows) or the cron line; it writes nothing into a scheduler.',
  'Exit code: 0 done (also: nothing to do, paused), 1 refused or stopped by a problem, 2 usage, 3 stopped at a usage limit or an',
  'interrupted session.',
].join('\n');

const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log(HELP);
  process.exit(0);
}

const VALUE = ['--id', '--title', '--text', '--file', '--from', '--cwd', '--at', '--every'];
const FLAG = [];
// One entry per command; a later package adds its own commands here (name -> allowed options, handler).
const COMMANDS = {
  run: { allowed: ['--cwd'], handle: (ctx) => unattended.run(ctx.root, ctx.cfg, { onLine: (l) => console.log(l), signals: true }) },
  status: { allowed: ['--cwd'], handle: (ctx) => unattended.status(ctx.root, ctx.cfg) },
  add: {
    allowed: ['--id', '--title', '--text', '--file', '--from', '--cwd'],
    check: (opt) => {
      if (!opt['--id']) return '--id is needed';
      if (!opt['--title']) return '--title is needed';
      if ((opt['--text'] === undefined) === (opt['--file'] === undefined)) return 'give exactly one of --text and --file';
      return null;
    },
    handle: (ctx) => {
      const opt = ctx.opt;
      let text = opt['--text'];
      if (opt['--file'] !== undefined) {
        try {
          text = fs.readFileSync(path.resolve(ctx.cwd, opt['--file']), 'utf8').trim();
        } catch (e) {
          return { code: 1, lines: [`unattended: ${opt['--file']} could not be read (${String(e.message).split('\n')[0]})`] };
        }
      }
      const input = { id: opt['--id'], title: opt['--title'], text };
      if (opt['--from'] !== undefined) input.from = opt['--from'];
      return unattended.add(ctx.root, ctx.cfg, input);
    },
  },
  // prints the scheduler lines only; nothing is written into a scheduler and no scheduler command is started
  'schedule-line': {
    allowed: ['--at', '--every', '--cwd'],
    check: (opt) => mergeGate.scheduleProblem({ at: opt['--at'], every: opt['--every'] }),
    handle: (ctx) => {
      const lines = mergeGate.scheduleLines(ctx.root, { at: ctx.opt['--at'], every: ctx.opt['--every'] });
      return Array.isArray(lines) ? { code: 0, lines } : { code: 2, lines: [lines.problem] };
    },
  },
};

function usage(why) {
  console.error(`${USAGE}${why ? `\n${why}` : ''}`);
  process.exit(2);
}

const cmd = args[0];
if (!cmd || !Object.prototype.hasOwnProperty.call(COMMANDS, cmd)) usage(cmd ? `unknown command ${cmd}` : '');
const spec = COMMANDS[cmd];
const opt = {};
for (let i = 1; i < args.length; i++) {
  const a = args[i];
  if (!spec.allowed.includes(a)) usage(`unexpected ${a}`);
  if (FLAG.includes(a)) {
    opt[a] = true;
  } else if (VALUE.includes(a)) {
    const v = args[i + 1];
    if (v === undefined || v === '' || VALUE.includes(v)) usage(`${a} needs a value`);
    if (opt[a] !== undefined) usage(`${a} is given twice`);
    opt[a] = v;
    i++;
  }
}
const bad = spec.check ? spec.check(opt) : null;
if (bad) usage(bad);

const cwd = opt['--cwd'] ? path.resolve(opt['--cwd']) : process.cwd();
const root = projectRoot(cwd);
// A root inside a worker clone is no project (C-29 of the clone commands): every command but `status` (which reads files only and
// writes nothing) ends here, before the pre-start state is looked at and before any file is written.
const inside = cmd === 'status' ? null : clone.insideLine(root);
const cfg = inside ? null : load(cwd);

Promise.resolve(inside ? { code: 1, lines: [inside] } : spec.handle({ root, cfg, cwd, opt }))
  .then((res) => {
    // `run` prints its lines as they happen (onLine); the other commands return them
    if (cmd !== 'run' || inside) for (const l of res.lines) console.log(l);
    process.exitCode = res.code === 99 ? 1 : res.code;
  })
  .catch((e) => {
    console.error(`unattended: internal error: ${String((e && e.message) || e).split('\n')[0]}`);
    process.exitCode = 1;
  });
