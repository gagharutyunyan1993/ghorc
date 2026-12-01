'use strict';
// node scripts/check-config.cjs [--cwd <dir>] [--sample "<command>"]... | --get <section.key> [--cwd <dir>]
const { check } = require('./lib/validate.cjs');
const { load } = require('./lib/config.cjs');

const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log(
    'check-config.cjs [--cwd <dir>] [--sample "<command>"]: checks .claude/ghorc.json (JSON, keys, types, ' +
      'heavyCommands compilation). --sample (repeatable) shows which patterns match a command. ' +
      'Exit code 1 on errors.\n' +
      'check-config.cjs --get <section.key> [--cwd <dir>]: prints the merged value of one key as JSON (project file over the ' +
      'defaults), for example "--get methods.enabled" prints true or false; "no-project" when no .claude/ghorc.json is found. ' +
      'The file is looked up as the hooks do (also from a linked worktree). Exit code 0, also with non-fatal problems; ' +
      '1 when the file is unusable (the value is still printed) or the key is unknown.',
  );
  process.exit(0);
}
const cwd = args.includes('--cwd') ? args[args.indexOf('--cwd') + 1] : process.cwd();
const samples = args.flatMap((a, i) => (a === '--sample' && args[i + 1] !== undefined ? [args[i + 1]] : []));

// --get: no `cli` option, so the lookup is the hooks' own (CLAUDE_PROJECT_DIR, ancestors, then the main root of a linked
// worktree). For scripts to read from stdout: exactly true, false or no-project for methods.enabled (the skill preamble itself reads the project file with the Read tool).
if (args.includes('--get')) {
  const key = args[args.indexOf('--get') + 1];
  if (!key || key.startsWith('--')) {
    console.error('--get needs a key, for example --get methods.enabled');
    process.exit(1);
  }
  const { path: file, fatal } = check(cwd);
  if (!file) {
    console.log('no-project');
    process.exit(0);
  }
  let value = load(cwd);
  for (const part of key.split('.')) {
    value = value !== null && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, part) ? value[part] : undefined;
  }
  if (value === undefined) {
    console.error(`unknown key: ${key}`);
    process.exit(1);
  }
  console.log(JSON.stringify(value));
  for (const p of fatal) console.error(`ERROR: ${p}`);
  process.exit(fatal.length ? 1 : 0);
}

const { path: file, problems } = check(cwd, { cli: true });
console.log(file ? `config: ${file}` : 'config not found (defaults are used)');
for (const p of problems) console.log(`ERROR: ${p}`);

const patterns = (load(cwd, { cli: true }).heavyCommands || []).filter((p) => typeof p === 'string');
for (const s of samples) {
  const hit = patterns.filter((p) => {
    try {
      return new RegExp(p, 'i').test(s);
    } catch {
      return false;
    }
  });
  console.log(`sample "${s}": ${hit.length ? 'HEAVY (' + hit.join(' ; ') + ')' : 'ordinary'}`);
}
if (!problems.length) console.log('no errors');
process.exit(problems.length ? 1 : 0);
