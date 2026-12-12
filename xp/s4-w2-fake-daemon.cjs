// Stand-in service on a pipe of its own for the live checks of W2: node s4-w2-fake-daemon.cjs <pipe> <dir>.
// Writes "<ms> <cmd>" per request to <dir>/requests.txt; answers unless <dir>/silent exists.
// Ends by itself after 30 min.
const net = require('net');
const fs = require('fs');
const path = require('path');
const [pipe, dir] = process.argv.slice(2);
const held = new Set();
net
  .createServer((socket) => {
    let text = '';
    held.add(socket);
    socket.on('close', () => held.delete(socket));
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      text += chunk;
      if (!text.includes('\n')) return;
      const request = JSON.parse(text.split('\n')[0]);
      fs.appendFileSync(path.join(dir, 'requests.txt'), `${Date.now()} ${request.cmd}\n`);
      if (fs.existsSync(path.join(dir, 'silent'))) return;
      socket.end(JSON.stringify({ proto: 1, id: request.id, ok: true, result: {} }) + '\n');
    });
  })
  .listen(pipe);
setTimeout(() => process.exit(0), 30 * 60 * 1000);
