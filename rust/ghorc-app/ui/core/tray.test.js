import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { inflateSync } from 'node:zlib';
import { pixels, SIZES, STATES } from './draw.js';
import { createTray, view, iconSize } from './tray.js';

const generator = createRequire(import.meta.url)('../../../../scripts/make-app-icons.cjs');
const strings = JSON.parse(readFileSync(new URL('../strings.ru.json', import.meta.url)));

function fakes() {
  const log = [];
  // A test may replace a step of the tray to make it slow or fail.
  const hooks = { built: 0 };
  let menu;
  const handle = {
    setIcon: async () => { await hooks.setIcon?.(); log.push('setIcon'); },
    setTooltip: async (text) => { await hooks.setTooltip?.(); log.push(`tooltip ${text}`); },
    setMenu: async () => log.push('setMenu'),
  };
  const api = {
    TrayIcon: {
      removeById: async () => log.push('remove'),
      new: async () => { await hooks.new?.(); log.push('tray'); return handle; },
    },
    Menu: { new: async ({ items }) => { menu = items; hooks.built++; return { close: async () => log.push('close') }; } },
    Image: { new: async (rgba, w) => ({ w }) },
  };
  const tray = createTray({
    api, strings, open: () => {}, quit: () => log.push('quit'), look: () => ({ dark: true, scale: 1 }),
  });
  const item = (id) => menu.find((i) => i.id?.startsWith(`${id}-`));
  return { log, hooks, tray, item };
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
  const first = ['open', 'setup', 'quit'].map((id) => item(id).id);
  await tray.update({ ...picture, now: 'm' });
  assert.ok(['open', 'setup', 'quit'].every((id, i) => item(id).id !== first[i]));
});

test('a menu that could not be put on the tray is closed', async () => {
  const { tray, hooks, log } = fakes();
  const fail = () => Promise.reject(new Error('no tray'));
  const closed = () => log.filter((line) => line === 'close').length;
  hooks.new = fail;
  await tray.update(picture);
  await tray.update(picture);
  assert.deepEqual([hooks.built, closed()], [2, 2]);
  delete hooks.new;
  await tray.update(picture);
  hooks.setIcon = fail;
  await tray.update({ ...picture, icon: 'stall', now: 'm' });
  assert.deepEqual([hooks.built, closed()], [4, 3]);
});

test('icons: every state at every size, distinct, also in high contrast', () => {
  assert.deepEqual(SIZES, [16, 20, 24, 32]);
  assert.deepEqual([1, 1.25, 1.5, 2, 3].map(iconSize), [16, 20, 24, 32, 32]);
  for (const contrast of [false, true]) {
    for (const size of SIZES) {
      // In high contrast `ok` and the sign differ by their shapes, there is no colour to tell them by.
      const states = contrast ? STATES : STATES.filter((s) => s !== 'app');
      const all = new Set(states.map((s) => Buffer.from(pixels(s, size, { contrast })).toString('base64')));
      assert.equal(all.size, states.length);
      assert.notDeepEqual(pixels('ok', size, { contrast, dots: true }), pixels('ok', size, { contrast }));
    }
  }
  // High contrast is black and white only, and the light theme is the negative of the dark one.
  for (const state of STATES) {
    const dark = pixels(state, 16, { contrast: true, dots: true });
    const light = pixels(state, 16, { contrast: true, dots: true, dark: false });
    for (let i = 0; i < dark.length; i += 4) {
      if (dark[i + 3] !== 255) continue;
      assert.equal(dark[i], dark[i + 1]);
      assert.equal(dark[i + 1], dark[i + 2]);
      assert.equal(light[i + 3], 255);
    }
  }
});

test('icons: the generated files are what the masters make', async () => {
  const at = (name) => new URL(`../../../../${name}`, import.meta.url);
  const shapes = readFileSync(at(generator.SHAPES_FILE), 'utf8');
  assert.equal(shapes, generator.shapesModule(), 'shapes.js is stale: run npm run icons');
  // zlib may pack the PNG differently from one Node to another: its pixels are compared.
  const unpacked = (png) => inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
  for (const [name, bytes] of await generator.files()) {
    const file = readFileSync(at(name));
    const same = name.endsWith('.png') ? unpacked(file).equals(unpacked(bytes)) : file.equals(bytes);
    assert.ok(same, `${name} is stale: run npm run icons`);
  }
});

test('icons: the masters are plain flat shapes with few colours', () => {
  const src = new URL('../../icons/src/', import.meta.url);
  const names = readdirSync(src, { recursive: true }).map(String).filter((n) => n.endsWith('.svg'));
  assert.equal(names.length, 17);
  for (const name of names) {
    const text = readFileSync(new URL(name.replaceAll('\\', '/'), src), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
    const tags = new Set([...text.matchAll(/<([A-Za-z]+)/g)].map((m) => m[1]));
    for (const tag of tags) assert.ok(['svg', 'rect', 'circle', 'polygon'].includes(tag), `${name}: <${tag}>`);
    assert.doesNotMatch(text, /href|url\(|filter|mask|style|font|data:/, name);
    const colours = new Set(text.match(/#[0-9A-Fa-f]{6}/g));
    // Four colours and the colour of the state.
    assert.ok(colours.size <= 5, `${name}: ${[...colours]}`);
    if (name.startsWith('contrast')) for (const c of colours) assert.ok(['#000000', '#FFFFFF'].includes(c), name);
  }
});

test('a long code with a stale picture drops the note, not the name of the project', () => {
  const notified = { count: 1, last_at: '2026-01-10T12:00:00Z', last_exit_code: -1073741819 };
  const first = { kind: 'engine_idle', project: 'marketplace', minutes: 600, red: true, notified };
  const seen = { level: 'stall', counts: {}, waiting: [], closing: {}, problems: [first] };
  const out = view({ level: 'stall', dots: true, age: 42_000, okAt: 0, seen }, strings);
  assert.ok(out.tooltip.includes('(marketplace, 600'), out.tooltip);
  assert.ok(out.tooltip.includes('-1073741819'), out.tooltip);
  assert.ok(out.tooltip.length <= 127, out.tooltip);
  assert.equal(out.dots, true);
});
