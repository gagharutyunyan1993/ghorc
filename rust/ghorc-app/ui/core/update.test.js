import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CHECK_MS, createUpdater } from './update.js';

const strings = JSON.parse(readFileSync(new URL('../strings.ru.json', import.meta.url)));
const command = '"C:\\Program Files\\ghorc\\ghorc.exe" update --relaunch-window';

function setup(version) {
  const calls = [];
  const world = { offered: version && { version, command }, time: 1_000 };
  const updater = createUpdater({
    strings,
    now: () => world.time,
    invoke: async (name, args) => {
      calls.push([name, args]);
      return name === 'update' ? world.offered : undefined;
    },
  });
  return { updater, calls, world };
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
  assert.deepEqual(calls.at(-1), ['update', { service: '2.0.1' }]);
  assert.equal(calls.length, 3);
  assert.equal(updater.model(), null);
});

test('the button copies the command and starts nothing', async () => {
  const { updater, calls } = setup('2.1.0');
  await updater.check('2.0.0');
  assert.match(updater.model().text, /2\.1\.0/);
  assert.ok(updater.model().text.includes(command));
  assert.equal(updater.model().button, strings['update.button']);
  await updater.copy();
  assert.deepEqual(calls.at(-1), ['copy_plain', { text: command }]);
  assert.equal(calls.filter(([name]) => name === 'update').length, 1);
  assert.ok(updater.model().text.includes(command));
  assert.equal(updater.model().button, strings['update.button']);
});

test('the banner speaks English from the English table', async () => {
  const en = JSON.parse(readFileSync(new URL('../strings.en.json', import.meta.url)));
  const offered = { version: '2.1.0', command };
  const updater = createUpdater({ strings: en, now: () => 0, invoke: async () => offered });
  await updater.check('2.0.0');
  assert.deepEqual(updater.model(), {
    text: `Version 2.1.0 is available. Run in a terminal with administrator rights: ${command}`,
    button: 'Copy the command',
  });
});
