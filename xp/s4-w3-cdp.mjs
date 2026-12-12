// Evaluate an expression (or a file with @path) in the page of the W3 check instance (port 9333).
import { readFileSync } from 'node:fs';
let expr = process.argv[2];
if (expr.startsWith('@')) expr = readFileSync(expr.slice(1), 'utf8');
const pages = await (await fetch('http://127.0.0.1:9333/json/list')).json();
const ws = new WebSocket(pages.find((p) => p.type === 'page').webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
ws.addEventListener('message', (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id !== 1) return;
  console.log(JSON.stringify(msg.result?.result?.value ?? msg.result ?? msg.error, null, 1).slice(0, 4000));
  ws.close();
});
ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, awaitPromise: true, returnByValue: true } }));
