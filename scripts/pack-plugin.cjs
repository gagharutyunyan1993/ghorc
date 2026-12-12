#!/usr/bin/env node
'use strict';
// Packs the ghorc 2.0 plugin of the stage 5 trial into a directory for `claude --plugin-dir` (docs/v2/stage5-plan.md,
// section 1). Nothing is installed. The binary is built before: cargo build --release -p ghorc.
// Usage: node scripts/pack-plugin.cjs [--out DIR] [--bin ghorc.exe]
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const REPO = path.join(__dirname, '..');
const VERSION = '2.0.0-s5'; // only in the copy: the manifest of the branch changes at the release
const OUT = 'D:/ghorc-s5/plugin';
const BIN = path.join(REPO, 'rust', 'target', 'release', 'ghorc.exe');
// What the plugin takes from the tree, as git tracks it.
const PARTS = ['.claude-plugin/plugin.json', 'hooks/hooks.json', 'skills', 'agents', 'scripts'];
const ROOT = '${CLAUDE_PLUGIN_ROOT}';

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

// "From scratch" removes the old directory, so it must be one that this script made.
function clear(out) {
  if (!fs.existsSync(out) || fs.readdirSync(out).length === 0) return;
  let version;
  try { version = readJson(path.join(out, '.claude-plugin', 'plugin.json')).version; } catch { /* not ours */ }
  if (version !== VERSION) throw new Error(`${out} is not empty and is not a packed plugin: not removed`);
  fs.rmSync(out, { recursive: true });
}

/** Every command of hooks.json, and every argument under the plugin root, must be a file of the packed directory. */
function missingCommands(out) {
  const hooks = readJson(path.join(out, 'hooks', 'hooks.json')).hooks;
  const missing = [];
  for (const [event, entries] of Object.entries(hooks)) {
    for (const h of entries.flatMap((e) => e.hooks)) {
      const files = [h.command, ...(h.args || []).filter((a) => a.includes(ROOT))];
      for (const f of files) {
        const file = String(f).split(ROOT).join(out);
        if (!String(f).startsWith(ROOT) || !fs.existsSync(file) || !fs.statSync(file).isFile()) missing.push(`${event}: ${f}`);
      }
    }
  }
  return missing;
}

// The binary answers one hook call, started through the stand wrapper so that it can reach only the stage 5 pipe.
async function answers(exe, cwd) {
  const { runGhorc } = await import(pathToFileURL(path.join(REPO, 'xp', 's5-ghorc.mjs')).href);
  const r = runGhorc(['hook', 'SessionStart'], { exe, cwd, input: '{}', stdio: 'pipe', encoding: 'utf8', timeout: 10000 });
  if (r.status !== 0) throw new Error(`ghorc hook SessionStart: ${r.refused || (r.error && r.error.message) || `exit ${r.status} ${r.stderr}`}`);
}

async function pack({ out = OUT, bin = BIN, probe = answers } = {}) {
  out = path.resolve(out);
  if (!fs.existsSync(bin)) throw new Error(`no binary ${bin}: build it with cargo build --release -p ghorc`);
  const git = spawnSync('git', ['ls-files', '-z', '--', ...PARTS], { cwd: REPO, encoding: 'utf8', maxBuffer: 1 << 26 });
  if (git.status !== 0) throw new Error(`git ls-files failed: ${git.stderr || git.error}`);
  const files = git.stdout.split('\0').filter(Boolean);
  clear(out);
  // The manifest first: a run that stops half way leaves a directory the next run may remove.
  const manifest = { ...readJson(path.join(REPO, PARTS[0])), version: VERSION };
  fs.mkdirSync(path.join(out, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(out, PARTS[0]), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const f of files.filter((f) => f !== PARTS[0])) {
    fs.mkdirSync(path.dirname(path.join(out, f)), { recursive: true });
    fs.copyFileSync(path.join(REPO, f), path.join(out, f));
  }
  const exe = path.join(out, 'bin', 'ghorc.exe');
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.copyFileSync(bin, exe);
  const missing = missingCommands(out);
  if (missing.length) throw new Error(`hooks.json names files that are not in the plugin: ${missing.join('; ')}`);
  await probe(exe, out);
  return { out, files: files.length + 1 };
}

module.exports = { pack, missingCommands, VERSION };

if (require.main === module) {
  const args = process.argv.slice(2);
  const options = {};
  for (let i = 0; i < args.length; i += 2) {
    const key = { '--out': 'out', '--bin': 'bin' }[args[i]];
    if (!key || !args[i + 1]) {
      console.error('usage: node scripts/pack-plugin.cjs [--out DIR] [--bin ghorc.exe]');
      process.exit(2);
    }
    options[key] = args[i + 1];
  }
  pack(options).then(
    (r) => console.log(`packed ${r.files} files into ${r.out}; self-check passed`),
    (e) => {
      console.error(`pack-plugin: ${e.message}`);
      process.exitCode = 1;
    },
  );
}
