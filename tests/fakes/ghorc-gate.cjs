'use strict';
// A stand-in for `ghorc gate take`, run by ghorc-preload.cjs: records the argument list it received and answers as
// GHORC_FAKE_GATE says: yes (exit 0), no (1, the default), once (0 the first time, then 1), down (2), hang.
const fs = require('node:fs');

const log = process.env.GHORC_FAKE_GATE_LOG;
const mode = process.env.GHORC_FAKE_GATE || 'no';
const before = log && fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter((l) => l.includes('"argv"')).length : 0;
if (log) fs.appendFileSync(log, JSON.stringify({ argv: process.argv.slice(2) }) + '\n');

if (mode === 'hang') setTimeout(() => {}, 30000);
else if (mode === 'down') {
  process.stderr.write('error not_running: the service is not running\n');
  process.exitCode = 2;
} else if (mode === 'yes' || (mode === 'once' && before === 0)) {
  process.stdout.write('taken: the grant of ask abc is used now\n');
} else {
  process.stdout.write('no: no ask and no grant of this gate and subject\n');
  process.exitCode = 1;
}
