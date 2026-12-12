import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { pick } from './lang.js';
import { plural } from './screen.js';
import { generate, FILE } from '../../nsis-strings.mjs';

const table = (lang) => JSON.parse(readFileSync(new URL(`../strings.${lang}.json`, import.meta.url), 'utf8'));
const ru = table('ru');
const en = table('en');
const cyrillic = /\p{Script=Cyrillic}/u;

test('both tables have the same keys and no empty value', () => {
  assert.deepEqual(Object.keys(en), Object.keys(ru));
  // Narrow layout: two labels are dropped on purpose.
  const bare = ['machine.heavyShort', 'machine.cpuShort'];
  for (const [lang, t] of [['ru', ru], ['en', en]]) {
    for (const [key, value] of Object.entries(t)) {
      assert.equal(typeof value, 'string', `${lang} ${key}`);
      assert.equal(value === '', bare.includes(key), `${lang} ${key}`);
    }
    assert.equal(t['lang.code'], lang);
  }
});

test('Cyrillic is in the Russian table only', () => {
  const ui = new URL('../', import.meta.url);
  for (const name of readdirSync(ui, { recursive: true })) {
    if (!/\.\w+$/.test(name) || name === 'strings.ru.json') continue;
    assert.ok(!cyrillic.test(readFileSync(new URL(name.replaceAll('\\', '/'), ui), 'utf8')), name);
  }
});

test('the language: the saved choice, else Russian for ru* and English for the rest', () => {
  for (const [system, lang] of [['ru-RU', 'ru'], ['ru', 'ru'], ['en-US', 'en'], ['de-DE', 'en'], ['', 'en'], [undefined, 'en']]) {
    assert.equal(pick(null, system), lang, `${system}`);
    assert.equal(pick('system', system), lang);
  }
  assert.equal(pick('en', 'ru-RU'), 'en');
  assert.equal(pick('ru', 'en-US'), 'ru');
});

test('English plurals: one, and the rest', () => {
  for (const [count, form] of [[1, 'one'], [2, 'many'], [5, 'many'], [21, 'many'], [0, 'many']]) {
    assert.equal(plural(en, 'verdict.waiting', count), en[`verdict.waiting.${form}`].replace('{count}', count));
  }
});

test('installer-strings.nsh is what the tables give', () => {
  assert.equal(readFileSync(FILE, 'utf8').replaceAll('\r\n', '\n'), generate(), 'run: node rust/ghorc-app/nsis-strings.mjs');
  assert.ok(!cyrillic.test(generate()));
});
