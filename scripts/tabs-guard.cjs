'use strict';
// Tabs guard for the lead (config tabs): PreToolUse(Bash|PowerShell) denies badly named or badly started worker tabs;
// UserPromptSubmit, SessionStart and Stop report the worker tabs that are open (blocked, finished but not closed, stalled, overtime).
// Modes (lib/guard.cjs): the naming, placement, argument and dev-command rules and the Stop block are soft (guards.tabs.mode
// and the escape; tabs.isSoft). The role, worker-profile, clone, blocked-dialog, raw-spawn and unreadable-command rules are
// hard: no mode and no escape lets them through.
const path = require('node:path');
const { deny, run } = require('./lib/hook-io.cjs');
const { load, found } = require('./lib/config.cjs');
const { isWorker } = require('./lib/role.cjs');
const { projectRoot, sessionRoot } = require('./lib/root.cjs');
const { handoffSentBy } = require('./lib/ctxguard.cjs');
const tabs = require('./lib/tabs.cjs');
const backend = require('./lib/backend.cjs');
const { matches, AGENT_START } = require('./lib/cmd.cjs');
const { refuse, refuseStop } = require('./lib/guard.cjs');

if (process.argv.includes('--help')) {
  console.log(
    'tabs-guard.cjs: hook for PreToolUse(Bash|PowerShell), UserPromptSubmit, SessionStart (startup, resume) and Stop; the lead only ' +
      '(no agent_id, not GHORC_ROLE=worker) and only with tabs.enabled (default true). ' +
      'PreToolUse denies `herdr tab create`, `herdr agent start` and `hc run` that break the tab policy: name <pkg>-<kind> (worker) or ' +
      'capacity.leadNamePrefix + name (lead), capacity.interlocutorNamePrefix (default talk-) + name with GHORC_ROLE=interlocutor on herdr tab create (an interlocutor: not counted, never flagged), a letter first then [a-z0-9-], 32 characters at most; herdr tab create needs --workspace (the own one), --no-focus and --cwd inside the project; the lead may not create, close or start in another workspace (the own workspace is read from this session\'s row in herdr agent list, else HERDR_PANE_ID / HERDR_WORKSPACE_ID);  GHORC_ROLE on the tab; --model, --effort, ' +
      '`herdr pane run|send-text` text with a newline, a double quote or a backtick (judged on the decoded argument); a text send (pane run|send-text, send-keys of more than single keys) to a pane whose row in a fresh herdr agent list is blocked (single keys and unknown are allowed); ' +
      'worker.permissionArgs / handoff.candidatePermissionArgs; no live name twice; at most tabs.maxWorkers agent workers; ' +
      '--outlive-parent for full/runner/train. `worker.cjs spawn` is checked the same way (--model, --effort, --name), and a raw start of a worker by tmux, wezterm cli, wtcli, wt or a warp:// URI is denied with the worker.cjs form. The workers started through worker.cjs are judged from their registration and status files on every host (BLOCKED, FINISHED, NORESULT, STALLED, OVERTIME, GONE) and count in tabs.maxWorkers. The reason shows the corrected form. Internal errors and unreadable lists allow the command. ' +
      'tabs.devCommands (regexes; every session, backend hc or herdr): dev servers and watchers are denied outside a <pkg>-runner tab. '+
      'With isolation.workerProfile true a worker start (hc run, herdr agent start, herdr tab create of a worker tab) must also carry the profile words and environment words of scripts/worker-profile.cjs --args and a passed pre-start check, and reports are read from the outbox too; the program of an hc worker start is the word claude or the path the check ran, the environment words are the profile\'s own only, and a config that goes missing after the profile was seen on refuses worker starts. '+
      'With isolation.clone true (it needs the profile) a worker whose role is in isolation.cloneRoles starts only in its prepared clone (--cwd <clones dir>/<name>, made by scripts/clone.cjs prepare), a worker in a clone counts as the project\'s worker, the lead\'s commands that name a clone are denied unless they run scripts/clone.cjs or start a tab, and SessionStart lists the clones. '+
      'The other events list the project\'s worker tabs (`tabs: N live (name status minutes, ...)`) with a flag line for BLOCKED, FINISHED ' +
      '(report file has a result line, tab still open), NORESULT (a tasked worker is idle or done with no fresh result line; blocks Stop once), STALLED (idle >= tabs.idleMin, no fresh result), OVERTIME (>= tabs.overtimeMin), OVER_LIMIT and RESULT? (a result line at the first sighting, never blocks Stop), ' +
      'GONE (a worker seen before left the whole list without a fresh result line; not for long-lived tabs; kept until a report reaches the lead) and CLOSE? (a name still in hc ls after the lead ran hc kill / hc rm). ' +
      'Stop blocks once per (tab, flag) occurrence (never on stop_hook_active) when a tab turns BLOCKED, FINISHED or NORESULT and tabs.stopBlock is true; it stays silent once HANDOFF.md says SENT for this session and for a candidate lead before ACTIVATE. On herdr a worker turning blocked ' +
      'raises one `herdr notification show` (tabs.notify). Test seams: GHORC_CAPACITY_HC_JSON, GHORC_CAPACITY_HERDR_JSON, GHORC_TABS_NOTIFY_LOG, ' +
      'GHORC_HC_BIN, GHORC_HERDR_BIN; HERDR_PANE_ID (prefix) / HERDR_WORKSPACE_ID is the own workspace; only a project with .claude/ghorc.json is judged. ' +
      'guards.tabs.mode (off, observe, enforce; default enforce) and the escape (the third identical try passes after two denials in a session) apply to the naming, ' +
      'placement, argument and dev-command denies and to the Stop block; the role, worker-profile, clone, blocked-dialog, raw-spawn and unreadable-command denies ignore both.',
  );
  process.exit(0);
}

const TAB_WORD = /(?:hc|herdr)(?:\.exe)?\b/i; // no \b in front: env -Shc run ... holds hc inside a word (tabs.cjs HC_HERDR_WORD)
const out = (obj) => process.stdout.write(JSON.stringify(obj));

run((input) => {
  const event = input.hook_event_name;
  if (!['PreToolUse', 'UserPromptSubmit', 'SessionStart', 'Stop'].includes(event)) return;
  // workers and subagents get the dev-command rule only: heavy-check-guard already denies them every agent start
  const sub = Boolean(input.agent_id) || isWorker();
  if (sub && event !== 'PreToolUse') return;
  const cwd = input.cwd || process.cwd();
  // ghorc is installed at user scope: a project that has no .claude/ghorc.json never opted in, so nothing is denied or reported there
  // a worker start while the profile was seen on in this session (D-12): refused, the config being gone says nothing about the owner's choice
  const seenOn = () => {
    if (sub || event !== 'PreToolUse' || (input.tool_name !== 'Bash' && input.tool_name !== 'PowerShell')) return false;
    const cmd = input.tool_input && input.tool_input.command;
    return typeof cmd === 'string' && matches(cmd, AGENT_START, { powershell: input.tool_name === 'PowerShell' }) && tabs.profileWasSeen(String(input.session_id || 'unknown'));
  };
  if (!found(cwd)) {
    if (seenOn()) deny(`tabs-guard: ${tabs.D12}`);
    return;
  }
  const cfg = load(cwd);
  if (cfg.invalid) {
    // fail open, except that with isolation.workerProfile on a start of claude is refused (D-7): the profile cannot be judged
    if (event === 'PreToolUse' && (input.tool_name === 'Bash' || input.tool_name === 'PowerShell') && tabs.settings(cfg).profile) {
      const cmd = input.tool_input && input.tool_input.command;
      if (typeof cmd === 'string' && matches(cmd, AGENT_START, { powershell: input.tool_name === 'PowerShell' })) {
        deny(`tabs-guard: .claude/ghorc.json is invalid (${cfg.invalid}) and isolation.workerProfile is on, so worker starts are refused until it is fixed (node scripts/check-config.cjs).`);
        return;
      }
    }
    // an invalid config that no longer shows the key on, after the profile was seen on in this session: the same refusal (D-12)
    if (seenOn()) deny(`tabs-guard: ${tabs.D12}`);
    return;
  }
  const s = tabs.settings(cfg);
  if (!s.enabled) return;
  const root = projectRoot(cwd);
  if (s.profile && !sub) {
    // one deadline for every read of this run: the decision is printed within 6 s of the process start, never at the 8 s hook timeout
    tabs.setDeadline();
    // the profile is on: remembered for this session, so a config that goes missing later still refuses worker starts (D-12)
    tabs.markProfileSeen(String(input.session_id || 'unknown'));
    // the profile words, the environment words, the outbox (created here) and the lazy start state; a worker or subagent judges no start
    Object.assign(s, require('./lib/profile.cjs').forGuard(root, cfg));
    // the start state stats claude on PATH: it runs in a child under the deadline, so a path that does not answer refuses in time (a throw is
    // the refusal "the start state could not be read")
    s.state = () => tabs.boundedStartState(root, cfg);
  }
  // worker clones (isolation.clone): the keys of the clones directory; a worker session never judges a clone (it works in one)
  const clones = s.clone && !isWorker() ? tabs.clonesKey(root, s) : [];

  if (event === 'PreToolUse') {
    if (input.tool_name !== 'Bash' && input.tool_name !== 'PowerShell') return;
    const command = input.tool_input && input.tool_input.command;
    if (typeof command !== 'string') return;
    const ps = input.tool_name === 'PowerShell';
    // true = refused (the decision is printed). A soft refusal that passes (off, observe, escape) goes on to the next check
    const stop = (rule, reason, hard) => refuse(input, { guard: 'tabs', rule, cfg, reason, hard });
    // a long-running process (dev server, watcher) runs only in a runner tab: every session, backend hc or herdr
    if (s.devCommands.length) {
      const seg = tabs.devMatch(command, s.devCommands, ps);
      if (seg) {
        const kind = tabs.backendKind(process.env, cwd, String(input.session_id || ''));
        if (kind === 'hc' || kind === 'herdr') {
          if (stop('dev-command', tabs.devReason(seg, command, { kind, lead: !sub, background: Boolean(input.tool_input && input.tool_input.run_in_background === true), powershell: ps }))) return;
        }
      }
    }
    // K-4: the lead's command (also a subagent's) that names a clone; one substring test per command, the segments are split on a hit
    if (clones.length) {
      // starts: the start checks run for this session (the lead), so a start is exempt for its --cwd, --label and --name values
      const touched = tabs.cloneTouch(command, { clones, powershell: ps, starts: !sub, cwd, root });
      if (touched) {
        deny(touched);
        return;
      }
    }
    if (sub) return;
    // worker.cjs spawn arguments, and the raw spawn forms of the other hosts (tmux, wezterm, wt, warp): the lead starts a worker through worker.cjs
    const wreason = tabs.checkWorkerCommand(command, { powershell: ps, s });
    if (wreason && stop('worker-spawn', wreason, !tabs.isSoft(wreason))) return;
    if (!TAB_WORD.test(command)) return;
    backend.dropProbes(String(input.session_id || ''));
    // one list call per run: the backend of the first tab command (backend.detect decides when both are present); the rules of
    // another backend's commands are skipped, never read a second time. The list is always fresh (only the backend verdict is cached).
    let live;
    const session = String(input.session_id || '');
    const list = (kind) => {
      if (live === undefined) live = tabs.readLive(process.env, cwd, kind, session);
      return live && live.kind === kind ? live.entries : null;
    };
    const reason = tabs.checkCommand(command, {
      powershell: ps,
      s,
      // the row of this session in the live list first (a moved pane keeps stale ids in its env), else the env
      workspace: () => tabs.ownWorkspace(process.env, list('herdr'), session),
      // what $HERDR_WORKSPACE_ID stands for: after a move it differs from the row, and the variable form is then denied
      envWorkspace: String(process.env.HERDR_WORKSPACE_ID || '').trim(),
      root,
      cwd,
      self: String(process.env.HC_TERMINAL_ID || '').trim(),
      session,
      list,
      clones,
      // the registered workers hold names and slots like tabs do (B-13)
      registered: tabs.readRegistered({ root, session, env: process.env, leadPrefix: s.leadPrefix, talkPrefix: s.talkPrefix }),
    });
    if (reason && stop('tab-command', reason, !tabs.isSoft(reason))) return;
    // with the profile on, a worker tab that this command created (its environment words passed) is recorded for the D-9 check of agent start
    if (s.profile) tabs.recordProfileTabs(session || 'unknown', tabs.profileTabNames(command, ps, s));
    // an hc close is checked at the next report: these hc forms are unverified, so a name still listed is reported
    tabs.recordClose(session || 'unknown', tabs.hcCloseNames(command, ps));
    // a task handed to a worker (hc run with a prompt, hc send, herdr pane run|send-text, herdr agent prompt) is recorded for the
    // NORESULT flag; a herdr send counts only for a pane of this lead's own workspace and project
    tabs.recordTasks(
      session || 'unknown',
      tabs.taskNames(command, ps, list, {
        root,
        self: String(process.env.HC_TERMINAL_ID || '').trim(),
        leadPrefix: s.leadPrefix,
        talkPrefix: s.talkPrefix,
        workspace: () => tabs.ownWorkspace(process.env, list('herdr'), session),
        clones,
      }),
    );
    return;
  }

  const session = String(input.session_id || 'unknown');
  // SessionStart with isolation.clone: the project's clones (one readdir of the registry and one read per entry)
  const clonesText = event === 'SessionStart' && clones.length ? tabs.clonesLine(root) : '';
  // the report runs on every prompt and turn: its list is at most 30 s old (no program per call)
  const live = tabs.readLive(process.env, cwd, undefined, session, backend.cachedExec(session, tabs.bounded()));
  // the registered workers are judged from their files on every host, file mode included (G-d): no host list is no reason to stay silent
  const now = Date.now();
  const regs = tabs.readRegistered({ root, session, env: process.env, now, leadPrefix: s.leadPrefix, talkPrefix: s.talkPrefix });
  if (!live && !regs.length) {
    if (clonesText) out({ hookSpecificOutput: { hookEventName: event, additionalContext: clonesText } });
    return;
  }
  const prev = tabs.readTabState(session);
  const r = tabs.evaluate(live, prev, now, { root, s, workspace: tabs.ownWorkspace(process.env, live ? live.entries : [], session), session, clones, regs });
  // workers are working but the lead ends its turn with no background wait: nothing will wake it when they finish
  let noWait = null;
  if (event === 'Stop' && r.working.length) {
    if (tabs.noLiveWait(input.background_tasks)) {
      const last = typeof prev.nowaitAt === 'number' ? prev.nowaitAt : 0;
      if (now - last >= tabs.NOWAIT_REPEAT_MS) noWait = `tabs NOWAIT: ${r.working.join(', ')} ${r.working.length > 1 ? 'are' : 'is'} working and no background wait is running, so nothing wakes you when ${r.working.length > 1 ? 'they finish' : 'it finishes'}. Start the wait in the background now (${!live ? 'worker.cjs wait <name>' : live.kind === 'hc' ? 'hc wait <name>' : 'herdr agent wait <name> --until idle --until done --until blocked --timeout <ms>'}, run_in_background), then end the turn.`;
      r.state.nowaitAt = noWait ? now : last;
    }
  } else if (typeof prev.nowaitAt === 'number') r.state.nowaitAt = prev.nowaitAt;
  // a lead that has sent its handoff must go idle (its Stop stays silent, like context-guard), and a candidate that is not activated
  // yet owns none of the old lead's workers: neither blocks Stop nor notifies
  const hand = cfg.handoff || {};
  const own = sessionRoot(cwd);
  const handoffPath = path.resolve(own, hand.handoffPath || 'HANDOFF.md');
  const statePath = path.resolve(own, hand.statePath || 'STATE.md');
  const quiet = handoffSentBy(handoffPath, session) || tabs.candidateBeforeActivation(handoffPath, statePath, session, now);
  if (quiet && event === 'Stop') return;
  if (quiet) for (const name of r.toNotify) ((r.state.workers[name.toLowerCase()] || (r.state.reg && r.state.reg[name.toLowerCase()])) || {}).notified = false; // not told: the next run that may tell, does
  else if (s.notify && live && live.kind === 'herdr') for (const name of r.toNotify) tabs.notify(name);
  if (!r.lines.length && !noWait && !clonesText) {
    tabs.writeTabState(session, r.state);
    return;
  }

  const text = [...r.lines, ...(noWait ? [noWait] : []), ...(clonesText ? [clonesText] : [])].join('\n');
  if (event === 'Stop') {
    if (input.stop_hook_active || !s.stopBlock || (!r.stopNew.length && !noWait)) {
      if (noWait) delete r.state.nowaitAt; // not shown now: the next real Stop may block
      tabs.writeTabState(session, r.state);
      return;
    }
    tabs.markStopped(r.state, r.stopNew);
    tabs.markShown(r.state);
    tabs.writeTabState(session, r.state);
    // the same stop: the same tabs with the same new flags
    refuseStop(input, { guard: 'tabs', rule: 'stop-flags', key: JSON.stringify([r.stopNew, Boolean(noWait)]), cfg, reason: `tabs-guard: ${text}` });
    return;
  }
  tabs.markShown(r.state);
  tabs.writeTabState(session, r.state);
  out({ hookSpecificOutput: { hookEventName: event, additionalContext: text } });
}, 'tabs-guard');
