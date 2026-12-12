import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ico, pixels, SIZES, STATES } from './draw.js';
import { createTray, firstRun, iconSize } from './tray.js';

const strings = JSON.parse(readFileSync(new URL('../strings.json', import.meta.url)));

function fakes() {
  const log = [];
  let on = false;
  let menu;
  const autostart = {
    enable: async () => { on = true; log.push('enable'); },
    disable: async () => { on = false; log.push('disable'); },
    isEnabled: async () => on,
  };
  const handle = {
    setIcon: async () => log.push('setIcon'),
    setTooltip: async (text) => log.push(`tooltip ${text}`),
    setMenu: async () => log.push('setMenu'),
  };
  const api = {
    TrayIcon: {
      removeById: async () => log.push('remove'),
      new: async () => { log.push('tray'); return handle; },
    },
    Menu: { new: async ({ items }) => { menu = items; return { close: async () => log.push('close') }; } },
    Image: { new: async (rgba, w) => ({ w }) },
  };
  const tray = createTray({
    api, autostart, strings, open: () => {}, quit: () => log.push('quit'), look: () => ({ dark: true, scale: 1 }),
  });
  const item = (id) => menu.find((i) => i.id?.startsWith(`${id}-`));
  return { log, tray, autostart, item };
}

const picture = { icon: 'ok', dots: false, tooltip: 'a', now: 'n', was: null, items: [] };

test('one tray with the old icon removed first; only changes reach the plugins', async () => {
  const { log, tray } = fakes();
  await tray.update(picture);
  await tray.update(picture);
  assert.deepEqual(log, ['remove', 'tray']);
  await tray.update({ ...picture, tooltip: 'b' });
  assert.deepEqual(log.slice(2), ['tooltip b']);
  await tray.update({ ...picture, tooltip: 'b', icon: 'stall' });
  assert.deepEqual(log.slice(3), ['setIcon']);
  await tray.update({ ...picture, tooltip: 'b', icon: 'stall', now: 'm' });
  assert.deepEqual(log.slice(4), ['setMenu', 'close']);
});

test('a rebuilt menu has no id of the old one', async () => {
  const { tray, item } = fakes();
  await tray.update(picture);
  const first = ['open', 'autostart', 'quit'].map((id) => item(id).id);
  await tray.update({ ...picture, now: 'm' });
  assert.ok(['open', 'autostart', 'quit'].every((id, i) => item(id).id !== first[i]));
});

test('the autostart item switches the entry and the mark', async () => {
  const { tray, autostart, item } = fakes();
  await tray.update(picture);
  assert.equal(item('autostart').checked, false);
  item('autostart').action();
  await new Promise((done) => setImmediate(done));
  assert.equal(await autostart.isEnabled(), true);
  assert.equal(item('autostart').checked, true);
});

test('autostart is set at the first start only', async () => {
  const { autostart, log } = fakes();
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  await firstRun(storage, autostart);
  await autostart.disable();
  await firstRun(storage, autostart);
  assert.deepEqual(log, ['enable', 'disable']);
});

test('icons: every state at every size, distinct, and the ICO files are what draw.js makes', () => {
  const all = new Set(STATES.map((state) => Buffer.from(pixels(state, 16)).toString('base64')));
  assert.equal(all.size, STATES.length);
  assert.notDeepEqual(pixels('ok', 16, { dots: true }), pixels('ok', 16));
  assert.notDeepEqual(pixels('ok', 16, { dark: false }), pixels('ok', 16));
  assert.deepEqual(SIZES, [16, 20, 24, 32]);
  assert.deepEqual([1, 1.25, 1.5, 2, 3].map(iconSize), [16, 20, 24, 32, 32]);
  for (const state of STATES) {
    const name = state === 'app' ? 'icon' : state;
    const file = readFileSync(new URL(`../../icons/${name}.ico`, import.meta.url));
    assert.ok(file.equals(Buffer.from(ico(state))), `${name}.ico is stale: run scripts/make-app-icons.cjs`);
  }
});
