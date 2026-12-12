// Diagnostics: evaluate an expression and print console errors of the page of a running ghorc-app
// started with WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9333.
const expr = process.argv[2] || 'document.body.innerText';
const pages = await (await fetch('http://127.0.0.1:9333/json/list')).json();
const page = pages.find((p) => p.type === 'page');
console.log('page', page.url);
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
let id = 0;
const wait = new Map();
ws.addEventListener('message', (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id) wait.get(msg.id)?.(msg.result);
  else if (msg.method === 'Runtime.exceptionThrown') console.log('exception', JSON.stringify(msg.params.exceptionDetails).slice(0, 600));
  else if (msg.method === 'Log.entryAdded') console.log('log', msg.params.entry.level, msg.params.entry.text.slice(0, 400));
  else if (msg.method === 'Runtime.consoleAPICalled') console.log('console', msg.params.type, JSON.stringify(msg.params.args).slice(0, 400));
});
const send = (method, params = {}) => new Promise((r) => { wait.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
await send('Runtime.enable');
await send('Log.enable');
const res = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
console.log('result', JSON.stringify(res.result?.value ?? res.exceptionDetails?.exception?.description ?? res.result).slice(0, 800));
ws.close();
