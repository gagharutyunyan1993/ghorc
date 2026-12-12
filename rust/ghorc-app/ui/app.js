// The page: it lives as long as the tray icon. The main screen is screens/main.js.
import { shortcut } from './core/keys.js';
import { LANG_KEY, REOPEN_KEY, pick } from './core/lang.js';
import { level } from './core/level.js';
import { createPoller, TICK_MS } from './core/poll.js';
import { actionTypes, createToaster, deliver } from './core/toast.js';
import { createTray, firstRun, view } from './core/tray.js';
import { createMain } from './screens/main.js';
import { createBanner } from './components/update.js';
import { createUpdater } from './core/update.js';

// Both tables and the display language of Windows are set by Rust (strings.rs) before this module runs.
const tables = window.GHORC_STRINGS;
const strings = tables[pick(localStorage.getItem(LANG_KEY), window.GHORC_OS_LANG)];
document.documentElement.lang = strings['lang.code'];

/** A new choice reloads the page: window, tray and toasts are built again from the other table. */
const language = {
  saved: localStorage.getItem(LANG_KEY) ?? 'system',
  names: Object.fromEntries(Object.entries(tables).map(([code, table]) => [code, table['lang.self']])),
  choose(value) {
    if (value === 'system') localStorage.removeItem(LANG_KEY);
    else localStorage.setItem(LANG_KEY, value);
    sessionStorage.setItem(REOPEN_KEY, '1');
    location.reload();
  },
};

const { invoke } = window.__TAURI__.core;
const { TrayIcon } = window.__TAURI__.tray;
const { Menu } = window.__TAURI__.menu;
const { Image } = window.__TAURI__.image;
const { autostart, process, notification } = window.__TAURI__;
const appWindow = window.__TAURI__.window.getCurrentWindow();

const darkTheme = window.matchMedia('(prefers-color-scheme: dark)');
// A contrast theme of Windows. Under it the colour scheme above follows the background of that theme.
const forcedColors = window.matchMedia('(forced-colors: active)');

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

async function setup() {
  await open();
  main.showSetup(true);
}

const tray = createTray({
  api: { TrayIcon, Menu, Image },
  autostart,
  strings,
  open,
  quit,
  setup,
  look: () => ({ dark: darkTheme.matches, scale: window.devicePixelRatio, contrast: forcedColors.matches }),
  failed: (e) => console.error(e),
});

const rpc = (method, params) => invoke('rpc', { method, params });
// Past the clipboard history and the cloud clipboard (A21): the output may hold paths and keys.
const copy = (text) => {
  if (text) invoke('copy_plain', { text }).catch((e) => console.error(e));
};
const toaster = createToaster(strings);
// Buttons are shown and clicks reported only while a listener exists.
const listening = Promise.all([
  notification.registerActionTypes(actionTypes(strings)),
  notification.onAction(({ actionId }) => {
    if (actionId !== 'hide') open().catch((e) => console.error(e));
  }),
]).catch((e) => console.error(e));

const poller = createPoller({
  rpc,
  now: Date.now,
  isVisible: () => appWindow.isVisible(),
  onChange: () => main.render(),
  onEvent: (event) => toaster.event(event),
});
const main = createMain(document.getElementById('screen'), { poller, strings, rpc, copy, storage: localStorage, language });
if (sessionStorage.getItem(REOPEN_KEY)) {
  sessionStorage.removeItem(REOPEN_KEY);
  main.showSetup(true);
}
const updater = createUpdater({
  invoke,
  strings,
  now: Date.now,
  changed: () => banner.update(updater.model()),
  failed: (e) => console.error(e),
});
const banner = createBanner({ start: () => updater.start() });
document.getElementById('screen').prepend(banner.node);
// The lines of `ghorc update`, and its end when it did not come to the installer (update.rs).
window.__TAURI__.event.listen('update', (event) => updater.heard(event.payload));
window.__TAURI__.event.listen('update-end', (event) => updater.ended(event.payload));
// Rust shows the window itself on a second start of the app (main.rs, `show`).
window.__TAURI__.event.listen('shown', () => poller.shown().catch((e) => console.error(e)));

function refresh() {
  const now = Date.now();
  const answer = level(poller.state, now);
  tray.update(view(updater.isRunning() ? { ...answer, level: 'updating' } : answer, strings));
  updater.check(poller.state.snapshot?.daemon.version);
  const toasts = toaster.tick(poller.state, answer, now);
  listening
    .then(() => deliver(toasts, appWindow, (toast) => notification.sendNotification(toast)))
    .catch((e) => console.error(e));
  main.render();
}

// Every copy of the page, also from the menu of the browser, goes the same way.
document.addEventListener('copy', (event) => {
  event.preventDefault();
  copy(window.getSelection().toString());
});

window.addEventListener('keydown', (event) => {
  if (shortcut(event)?.[0] === 'hide') {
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
