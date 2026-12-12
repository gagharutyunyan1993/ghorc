#!/usr/bin/env node
'use strict';
// Packs the ghorc 2.0 plugin of the stage 5 trial into a directory for `claude --plugin-dir` (docs/v2/stage5-plan.md,
// section 1). Nothing is installed. The binary is built before: cargo build --release -p ghorc.
// Usage: node scripts/pack-plugin.cjs [--out DIR] [--bin ghorc.exe]
//
// With --release VERSION it builds the release instead (docs/v2/stage6-plan.md, section 1), into --out:
//   plugin/                    the plugin directory
//   ghorc-VERSION.zip (.sha256) the same files, zipped with fixed dates, so that equal input gives equal bytes
//   tree-a/                    branch `release/2.0` of way A: the plugin and a marketplace with "source": "./"
//   tree-g/                    the same branch of way G: a marketplace with the zip URL (--url) and its sha256
// The binary must report VERSION: cargo builds it with that version in rust/Cargo.toml.
// The installer of the same build goes beside it as bin/ghorc-setup.exe, for `ghorc update` (docs/v2/update.md):
// its file name carries the version, ghorc_VERSION_x64-setup.exe.
// Usage: node scripts/pack-plugin.cjs --release VERSION [--out DIR] [--bin ghorc.exe] [--setup FILE] [--url ZIP-URL]
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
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

// --- the release -----------------------------------------------------------------------------------------------------

const RELEASE_PARTS = [...PARTS, 'templates'];
// Not part of 2.0: the hook scripts of 1.1.x that only hooks.json of 1.1.x starts, and the tools of this repository.
const RELEASE_SKIP = new Set([
  'agent-guard', 'capacity-guard', 'ci-retry-guard', 'comment-guard', 'context-guard', 'git-guard', 'heavy-check-guard',
  'read-guard', 'report-check', 'session-start', 'tabs-guard',
  'build-release', 'check-binary-paths', 'check-skills', 'count-rust', 'make-app-icons', 'pack-plugin',
].map((name) => `scripts/${name}.cjs`));
const MARKETPLACE = 'ghorc-v2';
const BRANCH = 'release/2.0';
const MARK = '.ghorc-release'; // marks --out as made here, so that a second run may remove it

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}

/** What `ghorc --version` answers. It gets a pipe nobody serves and its own directories, never the account's service. */
function binaryVersion(exe) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-pack-'));
  try {
    const env = { ...process.env, TEMP: tmp, TMP: tmp, GHORC_HOME: tmp, GHORC_PIPE: `\\\\.\\pipe\\ghorc-pack-none-${process.pid}` };
    const r = spawnSync(exe, ['--version'], { env, cwd: tmp, encoding: 'utf8', timeout: 30000 });
    const found = /^ghorc (\S+)/.exec(r.stdout || '');
    if (r.status !== 0 || !found) throw new Error(`${exe} --version failed: ${(r.error && r.error.message) || r.stderr || r.stdout}`);
    return found[1];
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** A zip of [name, data] pairs in the given order, every entry dated 1980-01-01. */
function zip(entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const packed = zlib.deflateRawSync(data, { level: 9 });
    const file = Buffer.from(name, 'utf8');
    const common = Buffer.alloc(26); // version, flags, method, time, date, crc, sizes, name length, extra length
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(0x0800, 2);
    common.writeUInt16LE(8, 4);
    common.writeUInt16LE(0x21, 8);
    common.writeUInt32LE(zlib.crc32(data), 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(file.length, 22);
    const local = Buffer.alloc(4);
    local.writeUInt32LE(0x04034b50);
    locals.push(local, common, file, packed);
    const head = Buffer.alloc(6);
    head.writeUInt32LE(0x02014b50);
    head.writeUInt16LE(20, 4);
    const tail = Buffer.alloc(14); // comment length, disk, attributes, offset of the local header
    tail.writeUInt32LE(offset, 10);
    central.push(head, common, tail, file);
    offset += 30 + file.length + packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const README = path.join(REPO, 'docs', 'release-2.0', 'README.md');

/** The README of the release: the file of the repository with its {{names}} filled in. */
function readme(version, file = README) {
  if (!fs.existsSync(file)) throw new Error(`no README of the release: ${file}`);
  const values = { version, marketplace: MARKETPLACE, branch: BRANCH };
  const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n') // the same bytes from a CRLF checkout
    .replace(/\{\{(\w+)\}\}/g, (all, name) => (Object.hasOwn(values, name) ? values[name] : all));
  const left = /\{\{.*?\}\}/.exec(text);
  if (left) throw new Error(`${file} has a placeholder nothing fills: ${left[0]}`);
  return text;
}

async function release({ version, out, bin = BIN, setup, url, reported = binaryVersion } = {}) {
  if (!/^\d+\.\d+\.\d+(-rc\.\d+)?$/.test(version || '')) throw new Error(`not a release version (X.Y.Z or X.Y.Z-rc.N): ${version}`);
  out = path.resolve(out || path.join(REPO, 'dist', version));
  if (!fs.existsSync(bin)) throw new Error(`no binary ${bin}: build it with cargo build --release -p ghorc`);
  const found = await reported(path.resolve(bin));
  if (found !== version) throw new Error(`${bin} is version ${found}, not ${version}: set the version in rust/Cargo.toml and build again`);
  const setupName = `ghorc_${version}_x64-setup.exe`;
  setup = setup || path.join(REPO, 'rust', 'target', 'release', 'bundle', 'nsis', setupName);
  if (path.basename(setup) !== setupName) throw new Error(`the installer of ${version} is ${setupName}, not ${path.basename(setup)}`);
  if (!fs.existsSync(setup)) throw new Error(`no installer ${setup}: build it with npm run installer`);
  const git = spawnSync('git', ['ls-files', '-z', '--', ...RELEASE_PARTS], { cwd: REPO, encoding: 'utf8', maxBuffer: 1 << 26 });
  if (git.status !== 0) throw new Error(`git ls-files failed: ${git.stderr || git.error}`);
  const manifest = { ...readJson(path.join(REPO, PARTS[0])), version };
  url = url || `${manifest.repository}/releases/download/v${version}/ghorc-${version}.zip`;
  if (!url.startsWith('https://')) throw new Error(`the archive URL must be https: ${url}`);
  const { owner } = readJson(path.join(REPO, '.claude-plugin', 'marketplace.json'));

  const notes = readme(version); // before --out is touched

  const files = new Map();
  for (const f of git.stdout.split('\0').filter((f) => f && !RELEASE_SKIP.has(f))) files.set(f, fs.readFileSync(path.join(REPO, f)));
  files.set(PARTS[0], Buffer.from(json(manifest)));
  files.set('bin/ghorc.exe', fs.readFileSync(bin));
  files.set('bin/ghorc-setup.exe', fs.readFileSync(setup));
  files.set('README.md', Buffer.from(notes));
  const sorted = [...files].sort(([a], [b]) => (a < b ? -1 : 1));

  if (fs.existsSync(out) && fs.readdirSync(out).length) {
    if (!fs.existsSync(path.join(out, MARK))) throw new Error(`${out} is not empty and is not a release made here: not removed`);
    fs.rmSync(out, { recursive: true });
  }
  write(path.join(out, MARK), '');
  const plugin = path.join(out, 'plugin');
  for (const [name, data] of sorted) {
    write(path.join(plugin, name), data);
    write(path.join(out, 'tree-a', name), data);
  }
  const missing = missingCommands(plugin);
  if (missing.length) throw new Error(`hooks.json names files that are not in the plugin: ${missing.join('; ')}`);
  const archive = zip(sorted);
  const digest = sha256(archive);
  const zipName = `ghorc-${version}.zip`;
  write(path.join(out, zipName), archive);
  write(path.join(out, `${zipName}.sha256`), `${digest}  ${zipName}\n`);
  const marketplace = (source) => json({
    name: MARKETPLACE,
    description: 'ghorc 2.0 (Windows 11), kept apart from the 1.1.x marketplace.',
    owner,
    plugins: [{ name: manifest.name, source, description: manifest.description }],
  });
  write(path.join(out, 'tree-a', '.claude-plugin', 'marketplace.json'), marketplace('./'));
  write(path.join(out, 'tree-g', '.claude-plugin', 'marketplace.json'), marketplace({ source: 'archive', url, sha256: digest }));
  write(path.join(out, 'tree-g', 'README.md'), notes);
  return { out, plugin, zip: path.join(out, zipName), sha256: digest, url, files: sorted.length };
}

module.exports = { pack, release, readme, missingCommands, VERSION };

if (require.main === module) {
  const args = process.argv.slice(2);
  const options = {};
  const keys = { '--out': 'out', '--bin': 'bin', '--setup': 'setup', '--release': 'version', '--url': 'url' };
  let usage = false;
  for (let i = 0; i < args.length; i += 2) {
    if (!keys[args[i]] || !args[i + 1]) usage = true;
    else options[keys[args[i]]] = args[i + 1];
  }
  if (usage || ((options.url || options.setup) && !options.version)) {
    console.error('usage: node scripts/pack-plugin.cjs [--release VERSION [--setup FILE] [--url ZIP-URL]] [--out DIR] [--bin ghorc.exe]');
    process.exit(2);
  }
  const done = options.version
    ? release(options).then((r) => `release ${options.version}: ${r.files} files in ${r.out}\nzip ${r.zip}\nsha256 ${r.sha256}\nurl ${r.url}`)
    : pack(options).then((r) => `packed ${r.files} files into ${r.out}; self-check passed`);
  done.then(
    (text) => console.log(text),
    (e) => {
      console.error(`pack-plugin: ${e.message}`);
      process.exitCode = 1;
    },
  );
}
