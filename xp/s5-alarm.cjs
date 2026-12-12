'use strict';
// Stage 5 alarm command of the debug daemon: appends the alarm to a file, sends nothing anywhere.
const { appendFileSync, readFileSync } = require('node:fs');
appendFileSync('D:/ghorc-s5/out/alarms.log', `${new Date().toISOString()} ${readFileSync(0, 'utf8')}\n`);
