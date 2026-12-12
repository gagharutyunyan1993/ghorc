#!/usr/bin/env node
// Stage 5 control "the installed 1.1.x is untouched" (docs/v2/stage5-plan.md, section 1). Reads only.
// Usage: node xp/s5-snap.mjs <out.json>
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';

const claude = join(homedir(), '.claude');
const json = (...p) => JSON.parse(readFileSync(join(claude, ...p), 'utf8'));
const cache = join(claude, 'plugins', 'cache', 'ghorc', 'ghorc', '1.1.1');
// `.in_use` holds one mark per running session: it changes with the sessions, not with the plugin.
const files = readdirSync(cache, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile())
  .map((e) => join(e.parentPath, e.name))
  .map((f) => [relative(cache, f).replace(/\\/g, '/'), f])
  .filter(([name]) => !name.startsWith('.in_use/'))
  .sort(([a], [b]) => (a < b ? -1 : 1));

const snap = {
  installed: json('plugins', 'installed_plugins.json').plugins['ghorc@ghorc'],
  marketplace: json('plugins', 'known_marketplaces.json').ghorc,
  enabledPlugins: json('settings.json').enabledPlugins,
  cache: Object.fromEntries(files.map(([name, f]) => [name, createHash('sha256').update(readFileSync(f)).digest('hex')])),
};
const out = process.argv[2];
if (!out) throw new Error('usage: node xp/s5-snap.mjs <out.json>');
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${JSON.stringify(snap, null, 2)}\n`);
console.log(`${files.length} cache files, ${snap.installed.length} install entries -> ${out}`);
