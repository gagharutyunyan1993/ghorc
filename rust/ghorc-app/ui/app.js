// The page: it lives as long as the tray icon. The main screen is screens/main.js.
import { level } from './core/level.js';
import { createPoller, TICK_MS } from './core/poll.js';
import { actionTypes, createToaster, deliver } from './core/toast.js';
import { createTray, firstRun, view } from './core/tray.js';
import { createMain } from './screens/main.js';

// Set by Rust (strings.rs) from strings.json before this module runs.
const strings = window.GHORC_STRINGS;

const { invoke } = window.__TAURI__.core;
const { TrayIcon } = window.__TAURI__.tray;
const { Menu } = window.__TAURI__.menu;
const { Image } = window.__TAURI__.image;
const { autostart, process, notification } = window.__TAURI__;
const appWindow = window.__TAURI__.window.getCurrentWindow();

const darkTheme = window.matchMedia('(prefers-color-scheme: dark)');

async function open() {
  await appWindow.show();
  await appWindow.unminimize();
  await appWindow.setFocus();
  poller.shown().catch((e) => console.error(e));
}

const question = document.getElementById('quit');
for (const [id, key] of [['quit-text', 'quit.question'], ['quit-stay', 'quit.stay'], ['quit-exit', 'quit.exit']]) {
  document.getElementById(id).textContent = strings[key];
}
question.addEventListener('close', () => {
  if (question.returnValue === 'exit') process.exit(0);
});

async function quit() {
  await open();
  question.returnValue = '';
  if (!question.open) question.showModal();
}

const tray = createTray({
  api: { TrayIcon, Menu, Image },
  autostart,
  strings,
  open,
  quit,
  look: () => ({ dark: darkTheme.matches, scale: window.devicePixelRatio }),
  failed: (e) => console.error(e),
});

const toaster = createToaster(strings);
// Buttons are shown and clicks reported only while a listener exists.
const listening = Promise.all([
  notification.registerActionTypes(actionTypes(strings)),
  notification.onAction(({ actionId }) => {
    if (actionId !== 'hide') open().catch((e) => console.error(e));
  }),
]).catch((e) => console.error(e));

const poller = createPoller({
  rpc: (method, params) => invoke('rpc', { method, params }),
  now: Date.now,
  isVisible: () => appWindow.isVisible(),
  onChange: () => main.render(),
  onEvent: (event) => toaster.event(event),
});
// Rust shows the window itself on a second start of the app (main.rs, `show`).
window.__TAURI__.event.listen('shown', () => poller.shown().catch((e) => console.error(e)));
const main = createMain(document.getElementById('screen'), { poll: poller.state, strings });

function refresh() {
  const now = Date.now();
  const answer = level(poller.state, now);
  tray.update(view(answer, strings));
  const toasts = toaster.tick(poller.state, answer, now);
  listening
    .then(() => deliver(toasts, appWindow, (toast) => notification.sendNotification(toast)))
    .catch((e) => console.error(e));
  main.render();
}

window.addEventListener('keydown', (event) => {
  if (event.ctrlKey && event.code === 'KeyW') {
    event.preventDefault();
    appWindow.hide();
  }
});

document.title = strings['app.title'];

// The watchdog in Rust takes the `status` calls as the sign that the page is alive.
function tick() {
  poller.tick().catch((e) => console.error(e));
  refresh();
}
setInterval(tick, TICK_MS);
tick();
firstRun(localStorage, autostart).then(() => tray.refreshMenu(), (e) => console.error(e));
