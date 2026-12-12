'use strict';
// The pure parts of the stage 5 stand engine (xp/s5-drive.mjs) and the hidden start of the wrapper.
const assert = require('node:assert');
const { test } = require('node:test');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

const load = (name) => import(pathToFileURL(join(__dirname, '..', 'xp', name)).href);
const PLUGIN_PATH = 'D:\\ghorc-s5\\plugin';
const init = (over = {}) => JSON.stringify({
  type: 'system', subtype: 'init', apiKeySource: 'none', mcp_servers: [], tools: ['Bash', 'Agent'],
  plugins: [{ name: 'ghorc', path: PLUGIN_PATH }], ...over,
});

test('the request carries the plan command, the vids permission flag and no forbidden variable', async () => {
  const d = await load('s5-drive.mjs');
  const r = d.request('p1', d.claudeCmd({ exe: 'C:/c.exe', debug: true }));
  assert.strictEqual(r.cmd[0], 'C:/c.exe');
  for (const flag of ['-p', '--plugin-dir', '--strict-mcp-config', '--dangerously-skip-permissions', '--debug']) {
    assert.ok(r.cmd.includes(flag), flag);
  }
  assert.strictEqual(r.env.set.ENABLE_CLAUDEAI_MCP_SERVERS, 'false');
  assert.ok(!r.env.allow_anthropic);
  const names = [...r.env.inherit, ...Object.keys(r.env.set)];
  assert.ok(names.every((n) => !/^(ANTHROPIC|GHORC_)/i.test(n)));
});

test('a clean init passes and each broken rule is named', async () => {
  const d = await load('s5-drive.mjs');
  assert.strictEqual(d.initFacts('{"type":"assistant"}\nnot json\n'), null);
  assert.deepStrictEqual(d.stopReasons(d.initFacts(`x\n${init()}\n`)), []);
  const broken = [
    [{ apiKeySource: 'ANTHROPIC_API_KEY' }, /apiKeySource/],
    [{ mcp_servers: [{ name: 'gitlab' }] }, /MCP servers/],
    [{ tools: ['mcp__gitlab__x'] }, /MCP tools/],
    [{ plugins: [] }, /0 ghorc plugins/],
    [{ plugins: [{ name: 'ghorc', path: 'C:/u/.claude/plugins/cache/ghorc/ghorc/1.1.1' }] }, /cache\/ghorc/],
  ];
  for (const [over, want] of broken) assert.match(d.stopReasons(d.initFacts(init(over))).join('; '), want);
});

test('ANTHROPIC names are found without regard to case', async () => {
  const d = await load('s5-drive.mjs');
  assert.deepStrictEqual(d.anthropicNames(['Path', 'anthropic_base_url', 'ANTHROPIC_X']), ['anthropic_base_url', 'ANTHROPIC_X']);
});

test('the hidden start refuses a foreign pipe like every other call', async () => {
  const w = await load('s5-ghorc.mjs');
  const r = w.startGhorc(['daemon', '--pipe', '\\\\.\\pipe\\ghorc-other'], { exe: 'never-started.exe' });
  assert.match(r.refused, /--pipe/);
  assert.strictEqual(r.child, undefined);
});
