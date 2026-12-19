'use strict';
// PreToolUse(Bash|PowerShell): heavy commands from heavyCommands are denied to subagents and workers.
// Modes (lib/guard.cjs): hard are the built-in agent-start and hc send refusals (they start paid sessions or drive another
// one) and a heavy command of a subagent or worker (also under an invalid config). The slot and lead-env refusals are soft
// and follow guards.heavyCheck.mode with the escape; the lead's invalid-config refusal is soft too, but an invalid config's
// mode is not trusted: it is always enforce with the escape.
const { deny, run } = require('./lib/hook-io.cjs');
const { load, optedIn } = require('./lib/config.cjs');
const { isWorker, isInterlocutor, isLead } = require('./lib/role.cjs');
const slots = require('./lib/slots.cjs');
const { refuse } = require('./lib/guard.cjs');
const { BUILTIN_SUBAGENT_DENY, DEFAULT_HEAVY, matches, compile, hcSendTargets, isPaneSend } = require('./lib/cmd.cjs');
const backend = require('./lib/backend.cjs');
const { projectRoot } = require('./lib/root.cjs');

if (process.argv.includes('--help')) {
  console.log(
    'heavy-check-guard.cjs: PreToolUse(Bash|PowerShell) hook. Denies commands matching a regex from heavyCommands ' +
      'when a subagent (agent_id) or a worker (GHORC_ROLE=worker) calls them. Matching is per command segment ' +
      '(split on && || ; | & newline ( ) { } $( and backticks; quoted text ignored except a shell wrapper argument such as ' +
      'bash -c "..." / cmd /c / powershell -Command and substitutions in double quotes), anchored at the segment start after ' +
      'env assignments, shell wrappers, npm global options and npm run/npx. ' +
      'Built in for subagents and workers: claude -p/--print, herdr agent start/prompt/send-keys, herdr pane run/send-keys/send-text, hc run/exec/keys/interrupt (also with an invalid config; the lead may use them). ' +
      '`hc send` is denied too, except for a worker (GHORC_ROLE=worker, not a subagent) sending to its own parent terminal (`hc get $HC_TERMINAL_ID` -> parent) or to a live claude-code lead of the same project from `hc ls` (no parent, or named lead-*, cwd inside the project root or the parent\'s cwd); nothing readable means deny. ' +
      'GHORC_ROLE=interlocutor is a worker with one exception: a call that is a single `herdr pane run|send-keys|send-text` command (no ; & | redirection, parentheses, braces, command substitution or unquoted line break) is allowed; its subagents get no exception and it may not hc send. ' +
      'heavyGuard.requireLeadEnv=true: also denies without GHORC_ROLE=lead. ' +
      'heavySlots.slots > 0: the lead is also denied a heavy command while every slot holds a live claim of another session (the holder is named; scripts/heavy-slot.cjs is the real lock; read errors fail open). ' +
      'heavyGuard.agentsWhenFree=true with heavySlots.slots > 0: a subagent or worker may start a heavy command while a slot is free and is denied only when all slots are taken. ' +
      'The slot and lead-env denies follow guards.heavyCheck.mode (off, observe, enforce; default enforce) and pass ' +
      'on the third identical try after two denials in a session. The invalid-config deny of the lead passes the same way, but ' +
      'ignores the mode (an invalid config cannot turn it off). The agent-start and hc send denies, and the deny of a heavy ' +
      'command of a subagent or worker (also under an invalid config), ignore both. ' +
      'Every deny is appended to <tmp>/ghorc-<user>/denials.log. An invalid project config makes it deny the built-in default heavy commands, with the reason. No project config: nothing is denied.',
  );
  process.exit(0);
}

run((input) => {
  if (input.tool_name !== 'Bash' && input.tool_name !== 'PowerShell') return;
  const command = input.tool_input && input.tool_input.command;
  if (typeof command !== 'string') return;
  if (!optedIn(input.cwd || process.cwd())) return; // a project without .claude/ghorc.json never opted in

  const cfg = load(input.cwd);
  const configured = compile(Array.isArray(cfg.heavyCommands) ? cfg.heavyCommands : []);

  // the built-in agent-start denies apply to subagents and workers only, also while the config is invalid
  const ps = { powershell: input.tool_name === 'PowerShell' };
  const sub = Boolean(input.agent_id) || isWorker();
  const agentsMsg =
    'subagents and workers may not start other agents (claude -p, herdr agent start/prompt/send-keys, herdr pane run/send-keys/send-text, hc run/exec/keys/interrupt/send): ask the lead.';
  // the interlocutor's one way to talk to the lead; its subagents (agent_id) get no exception
  const interlocutor = !input.agent_id && isInterlocutor({ sessionId: input.session_id });
  const paneSend = interlocutor && isPaneSend(command, ps);
  if (sub && !paneSend && matches(command, BUILTIN_SUBAGENT_DENY, ps)) return deny(agentsMsg);
  if (sub) {
    // hc send is a worker's way to report to its parent or, after a lead handover, to the new lead; so it is judged by its
    // target. A subagent has no terminal of its own.
    const targets = hcSendTargets(command, ps);
    if (targets.length) {
      const allowed = input.agent_id || interlocutor ? [] : backend.hcSendTargets(process.env, undefined, [projectRoot(input.cwd)]);
      if (!allowed.length || !targets.every((t) => allowed.includes(t))) {
        return deny(`${agentsMsg} A worker may hc send only to its own parent terminal or a live lead${allowed.length ? ` (${allowed.join(', ')})` : ' (none readable here)'}.`);
      }
    }
  }

  const soft = (rule, reason) => refuse(input, { guard: 'heavyCheck', rule, cfg, reason });

  if (cfg.invalid) {
    if (matches(command, [...configured, ...DEFAULT_HEAVY], ps)) {
      const reason = `config invalid: ${cfg.invalid}. Heavy-command rules cannot be trusted: fix .claude/ghorc.json (node scripts/check-config.cjs).`;
      if (sub) return deny(`${reason} Only the lead runs heavy checks.`); // hard: no mode, no escape
      // the mode of an invalid file is not trusted either: cfg null is enforce with the escape
      refuse(input, { guard: 'heavyCheck', rule: 'invalid-config', cfg: null, reason });
    }
    return;
  }
  if (!matches(command, configured, ps)) return;

  if (sub) {
    // heavyGuard.agentsWhenFree (default false = only the lead): with slots on, an agent may start a heavy check while a slot is
    // free and is denied only when all are taken. A claim of the parent session is not "its own" for an agent. Any read problem
    // lets the command through, like the lead's hint (heavy-slot.cjs still holds the lock).
    if (cfg.heavyGuard && cfg.heavyGuard.agentsWhenFree === true) {
      let sc = null;
      try {
        sc = slots.slotConfig(cfg);
      } catch {
        /* falls to the plain deny below */
      }
      if (sc && sc.slots > 0) {
        try {
          const p = slots.plan(sc, '\0agent');
          if (!p.ok) soft('slots', `heavy-check slots are full (heavyGuard.agentsWhenFree): ${p.message}. Wait for a slot (node scripts/heavy-slot.cjs status).${sc.warning ? ` Note: ${sc.warning}.` : ''}`);
        } catch {
          /* fail open */
        }
        return;
      }
    }
    return deny('only the lead runs heavy checks.'); // hard: no mode, no escape
  }
  if (cfg.heavyGuard && cfg.heavyGuard.requireLeadEnv && !isLead()) {
    if (soft('lead-env', 'only the lead runs heavy checks (GHORC_ROLE=lead is not set).')) return;
  }

  // slots: an early hint only (heavy-slot.cjs holds the lock); any read problem lets the command through
  try {
    const sc = slots.slotConfig(cfg);
    if (sc.slots) {
      const p = slots.plan(sc, input.session_id);
      if (!p.ok) soft('slots', `${p.message}. Wait for a slot (node scripts/heavy-slot.cjs status).${sc.warning ? ` Note: ${sc.warning}.` : ''}`);
    }
  } catch {
    /* fail open */
  }
}, 'heavy-check-guard');
