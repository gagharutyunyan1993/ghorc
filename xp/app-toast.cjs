'use strict';
// The toasts of the installed window that Windows took after a moment: `node app-toast.cjs <ISO time>` prints
// "<arrival> <first text>" per toast, oldest first. Reads only the records of dev.ghorc.desktop.
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const file = path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Windows', 'Notifications', 'wpndatabase.db');
const db = new DatabaseSync(file, { readOnly: true });
const since = Date.parse(process.argv[2]);
const rows = db.prepare(`SELECT n.ArrivalTime AS at, CAST(n.Payload AS TEXT) AS xml FROM Notification n
  JOIN NotificationHandler h ON h.RecordId = n.HandlerId WHERE h.PrimaryId = 'dev.ghorc.desktop' ORDER BY n.ArrivalTime`);
rows.setReadBigInts(true);
for (const row of rows.all()) {
  // FILETIME: 100 ns since 1601.
  const at = Number(row.at / 10000n) - 11644473600000;
  if (at >= since) console.log(`${new Date(at).toISOString()} ${/<text[^>]*>([^<]*)<\/text>/.exec(row.xml)?.[1] ?? ''}`);
}
