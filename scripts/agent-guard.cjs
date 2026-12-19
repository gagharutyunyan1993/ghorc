'use strict';
// PreToolUse(Agent|Task): the lead's Agent calls name a model, and do not fork. A role without a model in its frontmatter runs
// on the session's model; a fork inherits the lead's whole context and always runs on the lead's model (a per-call model is
// ignored). Both refusals are soft: guards.agent.mode (off, observe, enforce) and the escape apply (lib/guard.cjs).
// 1.1.8 removed the two rules about which agent to use (no subagent_type; the built-in Explore, Plan and general-purpose).
const { run } = require('./lib/hook-io.cjs');
const { load, optedIn } = require('./lib/config.cjs');
const { isWorker } = require('./lib/role.cjs');
const { refuse } = require('./lib/guard.cjs');

if (process.argv.includes('--help')) {
  console.log(
    'agent-guard.cjs: PreToolUse(Agent|Task) hook for the lead (no agent_id, GHORC_ROLE not worker) in a project with ' +
      '.claude/ghorc.json and agentGuard.enabled (default true). Denies (1) subagent_type fork (the lead context at the lead ' +
      'model; a model override is ignored); (2) a call without `model`, because a role without a model in its frontmatter then ' +
      'runs on the lead model. guards.agent.mode (off, observe, enforce; default enforce) applies, and the third identical try ' +
      'passes after two denials in a session. Every deny is appended to <tmp>/ghorc-<user>/denials.log. Any internal error ' +
      'allows the call.',
  );
  process.exit(0);
}

run((input) => {
  if (input.tool_name !== 'Agent' && input.tool_name !== 'Task') return;
  if (input.agent_id || isWorker()) return; // the lead only
  const cwd = input.cwd || process.cwd();
  if (!optedIn(cwd)) return;
  const cfg = load(cwd);
  const g = cfg.agentGuard && typeof cfg.agentGuard === 'object' ? cfg.agentGuard : {};
  if (g.enabled === false) return;
  const ti = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const type = typeof ti.subagent_type === 'string' ? ti.subagent_type.trim() : '';
  const roles = 'Use a ghorc role (ghorc:scout for facts about code and git, ghorc:log-reader for logs, ghorc:implementer, ...) with model and effort from the Routing table (skill ghorc:lead)';
  if (type.toLowerCase() === 'fork') {
    refuse(input, {
      guard: 'agent',
      rule: 'fork',
      cfg,
      reason: `a fork inherits the lead's whole context and always runs on the lead's model (a model override is ignored), so every turn costs the lead's rates. ${roles}, with a brief instead of the context.`,
    });
    return; // a model override means nothing on a fork: no second rule
  }
  if (typeof ti.model !== 'string' || !ti.model.trim()) {
    refuse(input, {
      guard: 'agent',
      rule: 'no-model',
      cfg,
      reason:
        `pass model (and effort) on every Agent call from the Routing table of skill ghorc:lead${type ? ` (${type})` : ''}: ` +
        'the call outranks the frontmatter, and a role without a model in its frontmatter runs on the lead model.',
    });
  }
}, 'agent-guard');
