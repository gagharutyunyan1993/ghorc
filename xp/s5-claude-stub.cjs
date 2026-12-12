'use strict';
// Stage 5 stand: plays claude in a dry run (S5_STUB), without a network. It reads the prompt, does in the project what
// the step would leave behind (the state through the plugin's own ticket.cjs) and prints a stream-json output.
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { appendFileSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');

const argv = process.argv.slice(2);
const plugin = argv[argv.indexOf('--plugin-dir') + 1];
const prompt = readFileSync(0, 'utf8');
const run = (file, ...args) => execFileSync(file, args, { encoding: 'utf8', windowsHide: true });
const ticket = (...args) => run(process.execPath, `${plugin}/scripts/ticket.cjs`, ...args);
const git = (...args) => run('git', ...args).trim();
const say = (e) => process.stdout.write(`${JSON.stringify(e)}\n`);
const put = (file, text) => {
  mkdirSync(file.replace(/[^/]*$/, '') || '.', { recursive: true });
  writeFileSync(file, text);
};
const SLUG = 'add-clamp';
const DIR = `.claude/ghorc-tickets/${SLUG}`;

say({ type: 'system', subtype: 'init', apiKeySource: 'none', mcp_servers: [], tools: ['Task', 'Bash'],
  session_id: 'stub', plugins: [{ name: 'ghorc', path: plugin }] });
let role = 'ghorc:scout';
if (prompt.startsWith('/ghorc:ticket "')) {
  ticket('new', SLUG, '--size', 'light');
  put(`${DIR}/spec.md`, 'A1: clamp\n');
  put(`.claude/ghorc-out/ticket/${SLUG}/facts.md`, 'facts\n');
} else if (prompt.includes('gate `spec`')) {
  ticket('gate', SLUG, 'spec');
  for (const stage of ['plan', 'tasks']) ticket('stage', SLUG, stage);
  put(`${DIR}/plan.md`, 'plan\n');
  put(`${DIR}/tasks.md`, '## T1\nFiles: src/range.js, test/range.test.js\nDo: add clamp\nAcceptance: A1\nDepends on: none\n\n## Waves\nWave 1: T1\n');
  ticket('stage', SLUG, 'analyze');
  put(`${DIR}/analysis.md`, 'Verdict: pass\n');
} else if (prompt.includes('gate `analyze`')) {
  role = 'ghorc:implementer';
  ticket('gate', SLUG, 'analyze');
  ticket('stage', SLUG, 'implement');
  git('switch', '-c', 's5/t01-add-clamp');
  appendFileSync('src/range.js', 'module.exports.clamp = (x, min, max) => Math.min(max, Math.max(min, x));\n');
  git('commit', '-qam', 'feat: add clamp');
  ticket('stage', SLUG, 'review');
  put(`.claude/ghorc-out/review/${SLUG}/acc.md`, 'DONE 0\n');
  put(`${DIR}/review.md`, 'VERDICT ACCEPT\n');
  ticket('reviewed', SLUG, git('rev-parse', 'HEAD'));
} else {
  role = 'ghorc:reviewer';
  const lines = readFileSync('.s5/reports.txt', 'utf8').split('\n').filter(Boolean)
    .map((f) => `- ${f} ${createHash('sha256').update(readFileSync(f)).digest('hex')}`);
  put('.s5/review.md', `# review\n\n## Received\n${lines.join('\n')}\n\nVERDICT ACCEPT\n`);
}
say({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'Task', input: { subagent_type: role, model: 'sonnet' } }] } });
say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a' }] } });
setTimeout(() => say({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: 'stub' }), 1500);
