import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CHECK_MS, createUpdater } from './update.js';

const strings = JSON.parse(readFileSync(new URL('../strings.ru.json', import.meta.url)));

function setup(offered) {
  const calls = [];
  const kept = new Map();
  const world = { offered, time: 1_000 };
  const updater = createUpdater({
    strings,
    now: () => world.time,
    storage: { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v), removeItem: (k) => kept.delete(k) },
    invoke: async (name, args) => {
      calls.push([name, args.service, args.start]);
      return world.offered;
    },
  });
  return { updater, calls, world, kept };
}

test('the cache is asked at the first answer, then every ten minutes and after another version', async () => {
  const { updater, calls, world } = setup(null);
  await updater.check(undefined);
  assert.equal(calls.length, 0);
  await updater.check('2.0.0');
  await updater.check('2.0.0');
  assert.equal(calls.length, 1);
  world.time += CHECK_MS;
  await updater.check('2.0.0');
  await updater.check('2.0.1');
  assert.deepEqual(calls.at(-1), ['update', '2.0.1', false]);
  assert.equal(calls.length, 3);
  assert.equal(updater.model(), null);
});

test('the banner offers the version, then says whom the update waits for', async () => {
  const { updater, calls } = setup('2.1.0');
  await updater.check('2.0.0');
  assert.match(updater.model().text, /2\.1\.0/);
  assert.equal(updater.model().button, strings['update.button']);
  await updater.start();
  assert.deepEqual(calls.at(-1), ['update', '2.0.0', true]);
  assert.equal(updater.isRunning(), true);
  assert.deepEqual(updater.model(), { text: strings['update.starting'], button: null });
  updater.heard('waiting for the attempts: demo/build, app/test');
  assert.match(updater.model().text, /demo\/build, app\/test/);
  updater.heard('installing ghorc 2.1.0');
  assert.equal(updater.model().text, strings['update.installing']);
});

test('a page loaded anew learns from the next line that the update still runs', async () => {
  const { updater, calls, kept } = setup('2.1.0');
  kept.set('update.tried', '2.1.0');
  updater.heard('waiting for the attempts: demo/build');
  assert.equal(updater.isRunning(), true);
  assert.match(updater.model().text, /demo\/build/);
  assert.equal(updater.model().button, null);
  await updater.start();
  assert.equal(calls.length, 0);
});

test('a run that ends with the window still there leaves the reason and the button', async () => {
  const { updater, kept } = setup('2.1.0');
  await updater.check('2.0.0');
  await updater.start();
  updater.heard('not updated: no answer');
  updater.ended();
  assert.equal(updater.isRunning(), false);
  assert.match(updater.model().text, /not updated: no answer$/);
  assert.equal(updater.model().button, strings['update.button']);
  assert.equal(kept.get('update.tried'), '2.1.0');
});

test('the window started again after a failed update says so; after a done one nothing is left', async () => {
  const again = setup('2.1.0');
  again.kept.set('update.tried', '2.1.0');
  await again.updater.check('2.0.0');
  assert.equal(again.updater.model().text, strings['update.failed'].replace('{version}', '2.1.0'));
  const done = setup(null);
  done.kept.set('update.tried', '2.1.0');
  await done.updater.check('2.1.0');
  assert.equal(done.kept.size, 0);
  assert.equal(done.updater.model(), null);
});

test('the banner speaks English from the English table', async () => {
  const en = JSON.parse(readFileSync(new URL('../strings.en.json', import.meta.url)));
  const updater = createUpdater({ strings: en, now: () => 0, storage: { getItem: () => null, removeItem: () => {} }, invoke: async () => '2.1.0' });
  await updater.check('2.0.0');
  assert.deepEqual(updater.model(), { text: 'Version 2.1.0 is available.', button: 'Update' });
});
