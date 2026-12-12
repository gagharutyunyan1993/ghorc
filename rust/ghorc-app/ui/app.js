// W2: the empty screen, the trial tray icon and the least poll.
// Set by Rust (strings.rs) from strings.json before this module runs.
const strings = window.GHORC_STRINGS;

const { invoke } = window.__TAURI__.core;
const { TrayIcon } = window.__TAURI__.tray;
const { Menu } = window.__TAURI__.menu;
const { Image } = window.__TAURI__.image;
const appWindow = window.__TAURI__.window.getCurrentWindow();

// A constant id: the tray lives in Rust, so a reload of the page must remove the old icon first.
const TRAY_ID = 'ghorc';

async function open() {
  await appWindow.show();
  await appWindow.unminimize();
  await appWindow.setFocus();
}

function trialIcon() {
  const size = 32;
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (Math.hypot(x - 15.5, y - 15.5) <= 14) rgba.set([59, 106, 154, 255], (y * size + x) * 4);
    }
  }
  return Image.new(rgba, size, size);
}

async function tray() {
  await TrayIcon.removeById(TRAY_ID).catch(() => {});
  const menu = await Menu.new({
    items: [
      { id: 'open', text: strings['tray.open'], action: open },
      { id: 'quit', text: strings['tray.quit'], action: () => window.__TAURI__.process.exit(0) },
    ],
  });
  await TrayIcon.new({
    id: TRAY_ID,
    icon: await trialIcon(),
    tooltip: strings['tray.tooltip'],
    menu,
    showMenuOnLeftClick: false,
    action: (event) => {
      if (event.type === 'Click' && event.button === 'Left' && event.buttonState === 'Up') open();
    },
  });
}

window.addEventListener('keydown', (event) => {
  if (event.ctrlKey && event.code === 'KeyW') {
    event.preventDefault();
    appWindow.hide();
  }
});

document.title = strings['app.title'];
document.getElementById('screen').textContent = strings['screen.empty'];
tray();

// The least of core/poll.js (W3): `status` once a second, one call at a time. The watchdog in Rust
// takes the calls as the sign that the page is alive.
let polling = false;
async function poll() {
  if (polling) return;
  polling = true;
  await invoke('rpc', { method: 'status', params: {} }).catch(() => {});
  polling = false;
}
setInterval(poll, 1000);
poll();
