'use strict';
// scripts/lib/hosts/none.cjs: no terminal host. Every verb is unsupported, detection always gets a yes, nothing is run.
// Also: the three adapters of this package agree with HOST_CAPS (a verb outside the caps throws unsupported).
const test = require('node:test');
const assert = require('node:assert/strict');
const c = require('../scripts/lib/hosts/contract.cjs');
const none = require('../scripts/lib/hosts/none.cjs').adapters.none;

const ctx = { env: {}, exec: () => assert.fail('no host program may be run for none') };

test('shape: id, mode, no send flag, no markers', () => {
  assert.equal(none.id, 'none');
  assert.equal(none.mode, 'none');
  assert.equal(none.sendSubmits, false);
  assert.equal(none.markers({ HERDR_ENV: '1', HC_TERMINAL_ID: 'x', TMUX: 'y' }), null);
  assert.equal(none.version(ctx), null);
  assert.deepEqual(c.HOST_CAPS.none, []);
});

test('verify: always ok, nothing is run', () => {
  const v = none.verify(ctx);
  assert.equal(v.ok, true);
  assert.equal(v.strength, 'proof');
  assert.equal(typeof v.reason, 'string');
  assert.ok(v.reason.length <= c.LIMITS.reasonChars);
});

test('every verb throws unsupported, without touching the exec seam', () => {
  const calls = [
    () => none.spawn(ctx, { name: 'a-b' }),
    () => none.sendText(ctx, 'r', 'x'),
    () => none.sendEnter(ctx, 'r'),
    () => none.read(ctx, 'r'),
    () => none.list(ctx),
    () => none.close(ctx, 'r'),
  ];
  for (const f of calls) {
    assert.throws(f, (e) => e.code === 'unsupported' && c.isHostError(e));
  }
  assert.equal(none.hostStatus, undefined);
});

test('the three adapters of host package A: a verb outside HOST_CAPS throws unsupported, the capped ones exist', () => {
  const verbOf = { spawn: 'spawn', send: ['sendText', 'sendEnter'], read: 'read', list: 'list', close: 'close', hostStatus: 'hostStatus' };
  for (const id of ['herdr', 'hc', 'none']) {
    const a = require(`../scripts/lib/hosts/${c.ADAPTER_MODULE[id]}`).adapters[id];
    assert.equal(a.id, id);
    assert.equal(a.mode, c.HOST_MODE[id]);
    assert.equal(a.sendSubmits, c.SEND_SUBMITS.includes(id), id);
    for (const [cap, fns] of Object.entries(verbOf)) {
      for (const fn of [].concat(fns)) {
        if (c.HOST_CAPS[id].includes(cap)) {
          if (!(id === 'hc' && fn === 'sendEnter')) assert.equal(typeof a[fn], 'function', `${id}.${fn}`);
        } else if (typeof a[fn] === 'function') {
          assert.throws(() => a[fn]({ env: {}, exec: () => assert.fail('run') }, 'r', 'x'), (e) => e.code === 'unsupported', `${id}.${fn}`);
        }
      }
    }
  }
});
