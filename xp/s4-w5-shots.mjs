// Screenshots of the page with made-up data and of the artboards, same size, in a headless Edge.
// usage: node xp/s4-w5-shots.mjs <canvas project dir> <temp profile dir>
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [canvas, profile] = process.argv.slice(2);
const ui = resolve('rust/ghorc-app/ui');
const out = resolve('xp/s4-w5-shots');
const SIZE = { width: 1278, height: 766 };
const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json' };

// Runs in the page before app.js.
function mock(scenario, strings) {
  const [h, m] = { main: [14, 32], stall: [15, 20], empty: [19, 0] }[scenario];
  const base = new Date(2026, 11, 11, h, m, 0).getTime();
  Date.now = () => base + Math.floor(performance.now() % 1000);
  const at = (hh, mm) => new Date(2026, 11, 11, hh, mm).toISOString();
  const ago = (s) => new Date(base - s * 1000).toISOString();
  const ahead = (s) => new Date(base + s * 1000).toISOString();
  const run = (project, run_id, task, state, more) => ({
    project, run_id, task, state, silent: false, submitted_at: ago(900), limits: { memory_mib: 12288 }, ...more,
  });
  const live = (project, id, task, ran, left, cpu, mib, more) => run(project, id, task, 'running', {
    started_at: ago(ran), deadline_at: ahead(left), cpu_percent: cpu, memory_mib: mib, ...more,
  });
  const done = (id, ended, kind = 'succeeded') => run('vids', id, `task ${id}`, 'finished', {
    started_at: new Date(Date.parse(ended) - 540000).toISOString(), finished_at: ended, outcome: { kind }, peak_memory_mib: 900,
  });
  const session = (id, project, status, updated, seen) => ({ session_id: id, cwd: `D:/work/${project}`, project, status, updated_at: ago(updated), last_seen: ago(seen) });
  const engine = (project, seen, ready, running, state = 'alive') => ({ project, state, interval_s: 30, last_heartbeat_at: state === 'alive' ? ago(seen) : at(18, 30), ready, running });
  const titles = JSON.parse(TASKS);
  const task = (id) => titles[id];

  const data = {
    main: {
      runs: [
        live('vids', 'a-1045', task('a-1045'), 1560, 2040, 1, 410, { silent: true, silent_since: ago(720) }),
        live('vids', 'a-1042', task('a-1042'), 4320, 2880, 30, 3277),
        live('docs', 'd-0388', task('d-0388'), 360, 3240, 18, 922),
        run('notes', 'n-0120', task('n-0120'), 'starting', { submitted_at: ago(3) }),
        run('vids', 'a-1046', task('a-1046'), 'queued', { submitted_at: ago(660), wait_reason: 'heavy_slot' }),
        run('docs', 'd-0389', task('d-0389'), 'queued', { submitted_at: ago(180), wait_reason: 'project_limit' }),
        run('notes', 'n-0121', task('n-0121'), 'queued', { submitted_at: ago(60), wait_reason: 'machine_slots' }),
        done('a-1040', at(13, 27), 'killed'), done('a-1041', at(13, 52), 'failed'), done('a-1043', at(14, 1)),
      ],
      sessions: [session('s-07', 'notes', 'waiting_permission', 240, 240), session('s-08', 'vids', 'working', 7500, 60)],
      alerts: [{ kind: 'run_silent', project: 'vids', run_id: 'a-1045', since: ago(720) }],
      engines: [engine('vids', 60, 2, 2), engine('docs', 20, 1, 1), engine('notes', 40, 1, 1)],
      slots: { total: 4, used: 4, heavy: { total: 1, holders: [{ project: 'vids', run_id: 'a-1042' }] } },
      machine: { cpu_percent: 52, memory_used_mib: 11264, memory_total_mib: 32768 }, started: at(8, 2), restarts: 0,
    },
    stall: {
      runs: [
        live('docs', 'd-0389', task('d-0389'), 2280, 1320, 24, 1126),
        live('notes', 'n-0121', task('n-0121'), 1200, 2400, 9, 512),
        ...Array.from({ length: 8 }, (_, i) => done(`a-10${30 + i}`, at(14, i))),
      ],
      sessions: [session('s-08', 'vids', 'idle', 10380, 360), session('s-07', 'notes', 'idle', 5340, 720)],
      alerts: [{ kind: 'engine_idle', project: 'vids', since: at(15, 10), notified: { count: 1, last_at: at(15, 20) } }],
      engines: [engine('vids', 20, 2, 0), engine('docs', 30, 0, 1), engine('notes', 10, 1, 1)],
      slots: { total: 4, used: 2, heavy: { total: 1, holders: [] } },
      machine: { cpu_percent: 21, memory_used_mib: 6144, memory_total_mib: 32768 }, started: at(8, 2), restarts: 0,
    },
    empty: {
      runs: [...Array.from({ length: 14 }, (_, i) => done(`a-10${20 + i}`, at(17, i))), done('a-1048', at(18, 41))],
      sessions: [], alerts: [],
      engines: [engine('vids', 30, 0, 0), engine('docs', 10, 0, 0), engine('notes', 0, 0, 0, 'stopping')],
      slots: { total: 4, used: 0, heavy: { total: 1, holders: [] } },
      machine: { cpu_percent: 3, memory_used_mib: 3072, memory_total_mib: 32768 }, started: at(17, 50), restarts: 1,
    },
  }[scenario];

  const count = (state) => data.runs.filter((r) => r.state === state).length;
  const status = {
    daemon: { state: 'running', restarts_24h: data.restarts, started_at: data.started },
    machine: data.machine, slots: data.slots, engines: data.engines, alerts: data.alerts, sessions: data.sessions,
    runs: { running: count('running'), starting: count('starting'), queued: count('queued'), silent: 0 },
    latest_seq: 1, epoch: 'shot',
  };
  const answers = { status, events: { events: [], epoch: 'shot' } };
  const list = (states) => ({ runs: data.runs.filter((r) => !states || states.includes(r.state)) });
  window.GHORC_STRINGS = strings;
  const nothing = async () => {};
  const made = { setIcon: nothing, setTooltip: nothing, setMenu: nothing, close: nothing };
  window.__TAURI__ = {
    core: { invoke: async (_, { method, params }) => ({ ok: true, result: method === 'list' ? list(params.states) : answers[method] }) },
    tray: { TrayIcon: { removeById: nothing, new: async () => made } },
    menu: { Menu: { new: async () => made } },
    image: { Image: { new: async () => ({}) } },
    autostart: { enable: nothing, disable: nothing, isEnabled: async () => false },
    process: { exit: nothing },
    window: { getCurrentWindow: () => ({ show: nothing, hide: nothing, unminimize: nothing, setFocus: nothing, isVisible: async () => true }) },
  };
}

const strings = readFileSync(join(ui, 'strings.json'), 'utf8');
// Task names of the artboards, taken from their markup: this file holds no text of its own.
const tasks = {};
for (const name of ['Main', 'Stall']) {
  const html = readFileSync(join(canvas, `${name}.dc.html`), 'utf8');
  for (const [, title, id] of html.matchAll(/<td>([^<]*?)(?:<br>[^]*?)?<\/td><td>([adn]-\d+)<\/td>/g)) tasks[id] = title;
}

const { csp } = JSON.parse(readFileSync(join(ui, '../tauri.conf.json'), 'utf8')).app.security;
const server = createServer((request, response) => {
  const url = new URL(request.url, 'http://x');
  const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  if (file === 'mock.js') {
    response.writeHead(200, { 'content-type': types['.js'] });
    response.end(`const TASKS = ${JSON.stringify(JSON.stringify(tasks))};\n(${mock})('${url.searchParams.get('s')}', ${strings});`);
    return;
  }
  if (file === 'favicon.ico') return void response.writeHead(404).end();
  let body = readFileSync(join(ui, file));
  if (file === 'index.html') body = body.toString().replace('</head>', `<script src="mock.js?s=${url.searchParams.get('s')}"></script></head>`);
  // The page runs under the CSP of the window, so a blocked style or script shows up in `errors`.
  response.writeHead(200, { 'content-type': `${types[extname(file)]}; charset=utf-8`, 'content-security-policy': csp });
  response.end(body);
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const port = server.address().port;

const edge = spawn('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', [
  '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', 'about:blank',
]);
const endpoint = await new Promise((done) => edge.stderr.on('data', (d) => {
  const match = String(d).match(/DevTools listening on (ws:\S+)/);
  if (match) done(match[1]);
}));
const socket = new WebSocket(endpoint);
await new Promise((done) => socket.addEventListener('open', done));
let next = 0;
const waiting = new Map();
const errors = [];
socket.addEventListener('message', ({ data }) => {
  const message = JSON.parse(data);
  if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.exception?.description);
  if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') errors.push(message.params.args.map((a) => a.description ?? a.value).join(' '));
  if (message.method === 'Log.entryAdded' && message.params.entry.source === 'security') errors.push(message.params.entry.text);
  waiting.get(message.id)?.(message);
});
const send = (method, params = {}, sessionId) => new Promise((done, fail) => {
  const id = ++next;
  waiting.set(id, (m) => (m.error ? fail(new Error(`${method}: ${m.error.message}`)) : done(m.result)));
  socket.send(JSON.stringify({ id, method, params, sessionId }));
});

const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
const page = (method, params) => send(method, params, sessionId);
await page('Runtime.enable');
await page('Log.enable');
await page('Page.enable');
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const evaluate = async (expression) => (await page('Runtime.evaluate', { expression, returnByValue: true })).result.value;

async function shot(name, url, theme, size, clipOf) {
  await page('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
  await page('Emulation.setDeviceMetricsOverride', { ...size, deviceScaleFactor: 1, mobile: false });
  await page('Page.navigate', { url });
  await pause(1600);
  const clip = clipOf
    ? await evaluate(`(({x, y, width, height}) => ({x, y, width, height}))(document.querySelector('${clipOf}').getBoundingClientRect())`)
    : { x: 0, y: 0, ...size };
  const { data } = await page('Page.captureScreenshot', { clip: { ...clip, scale: 1 } });
  writeFileSync(join(out, `${name}.png`), Buffer.from(data, 'base64'));
  console.log(name, `${clip.width}x${clip.height}`);
}

mkdirSync(out, { recursive: true });
for (const [scenario, board] of [['main', 'Main'], ['stall', 'Stall'], ['empty', 'Empty']]) {
  for (const theme of ['dark', 'light']) {
    if (scenario === 'empty' && theme === 'dark') continue;
    const file = scenario === 'empty' ? board : theme === 'dark' ? board : `${board}-light`;
    await shot(`${scenario}-${theme}-window`, `http://127.0.0.1:${port}/?s=${scenario}`, theme, SIZE);
    if (scenario === 'main' && theme === 'dark') {
      console.log('rows', await evaluate("document.querySelectorAll('[role=row]').length"),
        'overflow-x', await evaluate("(h => h.scrollWidth - h.clientWidth)(document.querySelector('.table-host'))"));
    }
    await shot(`${scenario}-${theme}-artboard`, pathToFileURL(join(canvas, `${file}.dc.html`)).href, theme, { width: 1328, height: 940 }, '.wb');
  }
}
// The controls of the screen, by clicks and keys.
const probe = (body) => evaluate(`(() => { const q = (s) => document.querySelector(s); const all = (s) => [...document.querySelectorAll(s)];
  const rows = () => all('tbody tr[aria-level="2"]').length; const key = (k) => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
  ${body} })()`);
await page('Page.navigate', { url: `http://127.0.0.1:${port}/?s=main` });
await pause(1600);
console.log('filters', await probe(`const out = [rows()]; for (const b of all('.filter').slice(1)) { b.click(); out.push(rows()); } all('.filter')[0].click(); return out.join(' ');`));
console.log('search', await probe(`const f = q('.search input'); f.value = 'd-038'; f.dispatchEvent(new Event('input')); const n = rows(); q('.search .clear').click(); return [n, rows(), document.activeElement === f].join(' ');`));
console.log('keys', await probe(`q('.verdict button').click(); const a = document.activeElement.dataset.key; key('ArrowDown'); const b = document.activeElement.dataset.key;
  key('Home'); key('ArrowLeft'); const folded = rows(); key('ArrowRight'); return [a, b, folded, rows()].join(' | ');`));
await pause(2500);
console.log('open under another filter', await probe(`all('.filter')[4].click(); q('.verdict button').click();
  return [all('.filter')[0].getAttribute('aria-pressed'), document.activeElement.dataset.key].join(' | ');`));
await pause(100);
console.log('focus kept over ticks', await probe(`return document.activeElement.dataset.key;`));
await page('Page.navigate', { url: `http://127.0.0.1:${port}/?s=stall` });
await pause(1600);
console.log('help', await probe(`q('.verdict button').click(); return all('.verdict-line').length;`));
console.log('errors', errors);
await send('Browser.close').catch(() => {});
socket.close();
server.close();
console.log('edge pid', edge.pid);
