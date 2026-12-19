'use strict';
// Preload for tests (NODE_OPTIONS=--require): a call of a program named ghorc is recorded and answered by ghorc-gate.cjs,
// run by node with the same argument list and options. No test reaches the real service; the guard has no seam for this.
const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const real = cp.execFileSync;
cp.execFileSync = (file, args, options) => {
  if (!/^ghorc(?:\.exe)?$/i.test(path.basename(String(file)))) return real(file, args, options);
  const { timeout, windowsHide, shell } = options || {};
  if (process.env.GHORC_FAKE_GATE_LOG) {
    fs.appendFileSync(process.env.GHORC_FAKE_GATE_LOG, JSON.stringify({ file, array: Array.isArray(args), timeout, windowsHide, shell: shell ?? null }) + '\n');
  }
  return real(process.execPath, [path.join(__dirname, 'ghorc-gate.cjs'), ...args], options);
};
