'use strict';
// H4: the claude program, resolved per spawn (an auto-update moves it), and the claude argv of a worker. An npm `claude.cmd`
// shim is read and becomes [node, <cli.js>], so the launcher and the direct hosts never run a .cmd file.
const fs = require('node:fs');
const path = require('node:path');
const c = require('./hosts/contract.cjs');

// A program override in the backend.binSpec form: one path, or a JSON array [program, ...args].
function binSpec(raw) {
  const s = String(raw).trim();
  if (s[0] === '[') {
    try {
      const a = JSON.parse(s);
      if (Array.isArray(a) && a.length && a.every((x) => typeof x === 'string')) return a;
    } catch {
      /* a plain path */
    }
  }
  return [s];
}

// The first file called `name` on PATH (case-insensitive variable name on win32).
function whichDefault(name, env, platform) {
  const key = Object.keys(env).find((k) => (platform === 'win32' ? k.toUpperCase() === 'PATH' : k === 'PATH'));
  const sep = platform === 'win32' ? ';' : ':';
  for (const d of String((key && env[key]) || '').split(sep)) {
    const dir = d.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    const file = path.join(dir, name);
    try {
      if (fs.statSync(file).isFile()) return file;
    } catch {
      /* not here */
    }
  }
  return null;
}

// The cli.js named by an npm .cmd shim (`"%dp0%\node_modules\...\cli.js" %*`), absolute, or null.
function shimTarget(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const m = /"%(?:~dp0|dp0%)\\?([^"%]*\.(?:c|m)?js)"/i.exec(text);
  if (!m) return null;
  const js = path.resolve(path.dirname(file), m[1].split(/[\\/]/).join(path.sep));
  try {
    return fs.statSync(js).isFile() ? js : null;
  } catch {
    return null;
  }
}

function resolve({ env = process.env, platform = process.platform, which } = {}) {
  const raw = String(env[c.BIN_ENV.claude] || '').trim();
  if (raw) return { argv: binSpec(raw), via: 'env' };
  const find = which || ((n) => whichDefault(n, env, platform));
  if (platform === 'win32') {
    const exe = find('claude.exe');
    if (exe) return { argv: [exe], via: 'native' };
    const cmd = find('claude.cmd');
    if (cmd) {
      const js = shimTarget(cmd);
      if (!js) throw c.hostError('claude-not-found', `the npm shim ${JSON.stringify(cmd)} cannot be read as [node, cli.js]`);
      const dirNode = path.join(path.dirname(cmd), 'node.exe');
      const node = fs.existsSync(dirNode) ? dirNode : find('node.exe') || process.execPath;
      return { argv: [node, js], via: 'shim' };
    }
  } else {
    const bin = find('claude');
    if (bin) return { argv: [bin], via: 'native' };
  }
  throw c.hostError('claude-not-found', 'claude was not found on PATH');
}

const str = (v) => typeof v === 'string' && v.length > 0;

function build({ base, uuid, name, model, effort, permArgs = [], profileWords = [], prompt, resume = false } = {}) {
  if (!Array.isArray(base) || !base.length) throw c.hostError('claude-not-found', 'no claude program');
  if (![uuid, name, model, effort, prompt].every(str)) throw c.hostError('bad-args', 'claude argv needs uuid, name, model, effort and prompt');
  return [
    ...base, resume ? '--resume' : '--session-id', uuid, '-n', name, '--model', model, '--effort', effort,
    ...profileWords, ...permArgs, prompt,
  ];
}

// The argv of a resume: the registered one with --session-id U turned into --resume U and a new last element (the prompt).
function resumeArgv(argv, uuid, prompt) {
  const out = argv.slice(0, -1);
  const i = out.indexOf('--session-id');
  if (i >= 0) out[i] = '--resume';
  else if (!out.includes('--resume')) out.push('--resume', uuid);
  out.push(prompt);
  return out;
}

module.exports = { resolve, build, resumeArgv, shimTarget, binSpec };
