// Evaluate an expression in the page of the check instance (remote debugging on 9333).
// node s4-w2-cdp.mjs "<expr>"  |  --navigate <url>  |  --crash
const pages = await (await fetch('http://127.0.0.1:9333/json/list')).json();
const page = pages.find((p) => p.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
let id = 0;
const wait = new Map();
ws.addEventListener('message', (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id) wait.get(msg.id)?.(msg);
});
const send = (method, params = {}) => new Promise((r) => { wait.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
if (process.argv[2] === '--crash') {
  // The renderer of this page dies, as a crash of its own; a crashed page sends no answer.
  send('Page.crash');
  await new Promise((r) => setTimeout(r, 500));
  process.exit(0);
}
const res = process.argv[2] === '--navigate'
  ? await send('Page.navigate', { url: process.argv[3] })
  : await send('Runtime.evaluate', { expression: process.argv[2], awaitPromise: true, returnByValue: true });
console.log(page.url, JSON.stringify(res.result?.result?.value ?? res.result ?? res.error).slice(0, 900));
ws.close();
