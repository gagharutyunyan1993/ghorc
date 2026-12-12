import assert from 'node:assert/strict';
import { test } from 'node:test';
import { announcement, shortcut } from './keys.js';

const key = (code, more = {}) => shortcut({ code, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...more });

test('the keys of merged.md 7, and Windows keeps its own', () => {
  assert.deepEqual(key('Digit1', { altKey: true }), ['attention']);
  assert.deepEqual(key('KeyF', { ctrlKey: true }), ['search']);
  assert.deepEqual(key('Digit1', { ctrlKey: true }), ['filter', 0]);
  assert.deepEqual(key('Digit6', { ctrlKey: true }), ['filter', 5]);
  assert.deepEqual(key('KeyW', { ctrlKey: true }), ['hide']);
  assert.deepEqual(key('F5'), ['check']);
  assert.deepEqual(key('Escape'), ['escape']);
  for (const [code, more] of [['Digit7', { ctrlKey: true }], ['F4', { altKey: true }], ['KeyC', { ctrlKey: true }],
    ['End', {}], ['Delete', {}], ['F10', { shiftKey: true }], ['KeyA', {}]]) {
    assert.equal(key(code, more), null, code);
  }
});

test('the live region is told of a change, not of a passing minute; a standing work is urgent', () => {
  const card = (level, word, text) => announcement({ level, word, text });
  assert.equal(card('attention', 'A', 'silent 12 min').key, card('attention', 'A', 'silent 13 min').key);
  assert.notEqual(card('attention', 'A', 'x').key, card('attention', 'A', 'y').key);
  assert.equal(card('stall', 'S', 't').urgent, true);
  assert.equal(card('dead', 'S', 't').urgent, true);
  assert.equal(card('unreachable', 'U', 't').urgent, false);
});
