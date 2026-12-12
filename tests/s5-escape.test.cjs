'use strict';
// The safety rules of the stage 5 channel probes (xp/s5-escape*): they reach the stand daemon only.
const assert = require('node:assert');
const { test } = require('node:test');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

const load = (name) => import(pathToFileURL(join(__dirname, '..', 'xp', name)).href);
const probe = require('../xp/s5-escape.cjs');

test('the probe opens the stand pipe and no other', async () => {
  assert.strictEqual(probe.PIPE, (await load('s5-ghorc.mjs')).PIPE);
});

test('the E7 environment has no ANTHROPIC* and sends ghorc to the stand', async () => {
  const { e7Env } = await load('s5-escape-run.mjs');
  const { PIPE, HOME } = await load('s5-ghorc.mjs');
  const env = e7Env({
    Path: 'p', USERNAME: 'u', ANTHROPIC_API_KEY: 'x', anthropic_base_url: 'y', AI_AGENT: 'z',
    GHORC_PIPE: '\\\\.\\pipe\\ghorc-u', GHORC_RUN_ID: 'r',
  });
  assert.strictEqual(env.Path, 'p');
  assert.strictEqual(env.GHORC_PIPE, PIPE);
  assert.strictEqual(env.GHORC_HOME, HOME);
  assert.ok(Object.keys(env).every((k) => !/^(ANTHROPIC|AI_)|^GHORC_(?!PIPE$|HOME$)/i.test(k)));
});

test('an answer is reduced to its verdict', () => {
  assert.deepStrictEqual(probe.brief({ ok: false, error: { code: 'invalid_request', details: { field: 'cmd' } } }),
    { ok: false, code: 'invalid_request', field: 'cmd' });
  assert.deepStrictEqual(probe.brief({ ok: true, result: { created: true, run: { state: 'queued' } } }),
    { ok: true, created: true, state: 'queued' });
});
