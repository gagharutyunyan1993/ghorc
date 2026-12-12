// One-off: writes the placeholder icon rust/ghorc-app/icons/icon.ico (32x32 BGRA). W3 brings the real set.
const fs = require('fs');
const N = 32;
const head = Buffer.alloc(22);
head.writeUInt16LE(1, 2); head.writeUInt16LE(1, 4);
head[6] = N; head[7] = N; head.writeUInt16LE(1, 10); head.writeUInt16LE(32, 12);
const dib = Buffer.alloc(40);
dib.writeUInt32LE(40, 0); dib.writeInt32LE(N, 4); dib.writeInt32LE(N * 2, 8);
dib.writeUInt16LE(1, 12); dib.writeUInt16LE(32, 14);
const px = Buffer.alloc(N * N * 4);
for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
  if (Math.hypot(x - 15.5, y - 15.5) <= 14) px.set([0x9a, 0x6a, 0x3b, 0xff], (y * N + x) * 4);
}
const body = Buffer.concat([dib, px, Buffer.alloc(N * 4)]);
head.writeUInt32LE(body.length, 14); head.writeUInt32LE(22, 18);
fs.writeFileSync('rust/ghorc-app/icons/icon.ico', Buffer.concat([head, body]));
