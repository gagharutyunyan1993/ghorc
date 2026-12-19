'use strict';
// PreToolUse(Bash|PowerShell, and the GitLab MCP note tools): checks the text of a merge request, pull request or issue comment
// before it is posted, against the mechanical tone rules (lib/tone-rules.cjs, ids T1..T14). What it does depends on the effective
// mode (lib/tone-mode.cjs): off = nothing at all, observe = allow and log the rule ids, enforce = deny with the rules and a way out.
//
// Where it acts: a shell command that really starts gh pr|issue comment|review or glab mr|issue note|comment (lib/body.cjs finds
// the command position, so a verb inside an echo, a string, a commit message or the heredoc of another command is not judged),
// the create/update note tools of a GitLab MCP server (any server whose name contains gitlab), and its two publish tools
// (publish_draft_note, bulk_publish_draft_notes: in enforce mode the user is asked, since the call carries no text). Unlike the other guards it does not wait for .claude/ghorc.json: the
// user's own mode (the per-user file) applies everywhere; a project file can only raise it.
// It reads the comment being posted and stores rule ids only: the observe log and the denial log never hold comment text.
// No network call and no child process (the project file of a linked worktree is found from the git files, lib/config.cjs).
// Not covered (docs/tone.md): gh api / glab api, a body the scan cannot read, task-tracker comments.
// Any internal error allows the call, like every other guard of ghorc (hook-io run(): fail open), with one stderr line.
// Weight on the hot path: a shell command without `gh ` or `glab ` as a word exits before any library but hook-io is loaded; one
// that only mentions them is not a comment call and exits before the mode is read.
const { run } = require('./lib/hook-io.cjs');

if (process.argv.includes('--help')) {
  console.log(
    'comment-guard.cjs: PreToolUse hook for Bash|PowerShell and the note tools of any MCP server whose name contains gitlab ' +
      '(any case). Checks the text of a comment on its way ' +
      'to a merge request, pull request or issue (gh pr|issue comment|review, glab mr|issue note|comment, the create/update note ' +
      'tools of such a server) against 14 mechanical tone rules (T1..T14, docs/tone.md). Mode: GHORC_COMMENT_GUARD=off ' +
      'switches it off; else the stricter of the user file (~/.ghorc/user.json, commentGuard) and the project file ' +
      '(commentTone.enabled true + commentTone.mode); off = nothing, observe = allow and append the rule ids to ' +
      '<tmp>/ghorc-<user>/tone-observe.log, enforce = deny with the rules found. The draft publish tools publish_draft_note ' +
      'and bulk_publish_draft_notes carry no text: enforce answers ask (the client asks the user first), observe logs ' +
      'publish would-ask, off allows. guards.comment.mode of .claude/ghorc.json (off, observe) lowers only what the project ' +
      'file asks for, never the user file. A refusal is soft: after two denials of the same call in a session the third passes ' +
      'with an escape line in the denial log. Works without .claude/ghorc.json. Reads the ' +
      'comment, stores rule ids only, no network, starts no process. Any internal error allows the call.',
  );
  process.exit(0);
}

// 1.1.0: any MCP server whose name contains gitlab (any case, also with a plugin prefix): gitlab, GitLab, gitlab_work, my-gitlab.
// The server part never holds a double underscore, which separates it from the tool name.
const SERVER = '(?:[A-Za-z0-9-]|_(?!_))*[Gg][Ii][Tt][Ll][Aa][Bb](?:[A-Za-z0-9-]|_(?!_))*';
const MCP_NOTE_TOOLS = new RegExp(`^mcp__${SERVER}__(create|update)_(draft_note|merge_request_note|merge_request_discussion_note|merge_request_thread|issue_note|note)$`);
// A publish call carries no text: the drafts were checked when they were written, but a draft written elsewhere was not.
const MCP_PUBLISH_TOOLS = new RegExp(`^mcp__${SERVER}__(publish_draft_note|bulk_publish_draft_notes)$`);
const TEXT_KEYS = ['body', 'note', 'text', 'comment', 'comment_text', 'commentText', 'message'];
// `gh ` or `glab ` as a word of the command (also gh.exe, and a quoted program path): the cheap test before anything else is loaded.
// The word boundary keeps "through " and "high " out. A line continuation after the name (gh\ + newline) counts as the space.
const MENTION = /(?:^|[^\w-])(?:gh|glab)(?:\.exe)?["']?(?:[ \t]|\\\r?\n)/i;
const MAX_QUOTE = 80;

function surfaceOf(input) {
  const tool = String(input.tool_name || '');
  const ti = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  if (MCP_PUBLISH_TOOLS.test(tool)) return { kind: 'publish' };
  if (MCP_NOTE_TOOLS.test(tool)) {
    const texts = TEXT_KEYS.filter((k) => typeof ti[k] === 'string' && ti[k].trim()).map((k) => ti[k]);
    return texts.length ? { kind: 'mcp', texts, opaque: false } : null;
  }
  if ((tool === 'Bash' || tool === 'PowerShell') && typeof ti.command === 'string' && MENTION.test(ti.command)) {
    return { kind: tool === 'PowerShell' ? 'powershell' : 'bash', command: ti.command };
  }
  return null;
}

// The effective mode for this call: env, the user file, the project file (looked up only when it could still raise the mode, and
// through the one lookup the status line uses too). Called only once a comment call is recognised.
function modeFor(cwd) {
  const { effectiveMode, projectTone } = require('./lib/tone-mode.cjs');
  const env = process.env.GHORC_COMMENT_GUARD;
  let user;
  try {
    const r = require('./user-prefs.cjs').read();
    if (r.state === 'ok') user = r.data.commentGuard;
  } catch {
    /* an unreadable user file counts as unset */
  }
  const first = effectiveMode({ env, user });
  if (first.source === 'env' || first.mode === 'enforce') return first;
  return effectiveMode({ env, user, project: projectTone(cwd) });
}

const quoteOf = (h) => (Number(h.id.slice(1)) >= 12 ? h.quote : `"${h.quote.length > MAX_QUOTE ? `${h.quote.slice(0, MAX_QUOTE - 3)}...` : h.quote}"`);

const PUBLISH_REASON =
  'Comment guard: this call publishes GitLab draft notes, and their text is not part of the call, so the guard cannot check it. ' +
  'Drafts written through the guard were checked; others were not. Confirm only after reading the drafts in the merge request.';
// The ask decision of a PreToolUse hook: the client shows its permission prompt with the reason.
function askUser(reason) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: reason } }));
}

function reasonFor(hits, opaque) {
  const found = hits.map((h) => `(${h.id}) ${h.label}: ${quoteOf(h)}`).join('; ');
  return (
    `Comment guard blocked this comment. Rules found: ${found}. ` +
    'Rewrite it per the comment-tone skill: state the file:line fact plainly, hedge the interpretation, keep it to 2-4 sentences, ' +
    'close with an open question, no instruction to the author. Then retry the same call. ' +
    (opaque ? 'The body could not be read exactly (it comes from a pipe, a variable, a substitution or a file out of reach), so the text of the command that carries it was checked. ' : '') +
    'For a deliberate exception set GHORC_COMMENT_GUARD=off (needs a client restart).' // and the escape, lib/guard.cjs
  );
}

function guard(input) {
  const surface = surfaceOf(input);
  if (!surface) return;
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  let { texts, opaque } = surface;
  let standIns = [];
  let mode;
  if (surface.kind === 'publish') {
    // enforce: the user confirms the publish in the client (the guard cannot read the drafts); observe: one log line
    mode = modeFor(cwd).mode;
    if (mode === 'enforce') askUser(PUBLISH_REASON);
    else if (mode === 'observe') {
      const { appendCapped, OBSERVE_LOG } = require('./lib/tmp.cjs');
      const sid8 = require('./lib/hook-io.cjs').safeId(input.session_id).slice(0, 8);
      appendCapped(OBSERVE_LOG, `${new Date().toISOString()} ${sid8} publish would-ask`);
    }
    return;
  }
  if (surface.kind === 'mcp') mode = modeFor(cwd).mode;
  else {
    // recognise first: the mode (the user file, the project file, at most one `git` call) is read only for a real comment call
    const body = require('./lib/body.cjs');
    const ps = surface.kind === 'powershell';
    if (!body.recognises(surface.command, ps)) return;
    mode = modeFor(cwd).mode;
    if (mode !== 'observe' && mode !== 'enforce') return;
    const r = body.extract(surface.command, { powershell: ps, cwd, root: process.env.CLAUDE_PROJECT_DIR || cwd, recognised: true });
    if (!r.recognised) return;
    ({ texts, opaque, standIns } = r);
  }
  if (mode !== 'observe' && mode !== 'enforce') return;
  const { check } = require('./lib/tone-rules.cjs');
  const hits = [];
  // a stand-in (the command text instead of an unreadable body) is judged by its phrases only: its length and hedging say nothing
  for (const t of texts) for (const h of check(t, { phrasesOnly: standIns.includes(t) })) if (!hits.some((x) => x.id === h.id)) hits.push(h);
  if (!hits.length) return;
  hits.sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
  const ids = hits.map((h) => h.id).join(',');

  if (mode === 'observe') {
    const { appendCapped, OBSERVE_LOG } = require('./lib/tmp.cjs');
    const sid8 = require('./lib/hook-io.cjs').safeId(input.session_id).slice(0, 8);
    appendCapped(OBSERVE_LOG, `${new Date().toISOString()} ${sid8} ${surface.kind} would-deny ${ids}`);
    // guards.comment.mode observe: the would-deny also goes to the denial log, like that of every other guard
    const config = require('./lib/config.cjs');
    const file = config.findConfig(cwd);
    const cfg = file ? config.readJson(file) : null;
    const { modeOf, judge } = require('./lib/guard.cjs');
    if (modeOf(cfg, 'comment') === 'observe') judge(input, { guard: 'comment', cfg, rule: ids.replaceAll(',', '+'), reason: ids, log: ids });
    return;
  }
  // no cfg here: the mode is already decided above (the user's enforce must not be lowered by the project file)
  require('./lib/guard.cjs').refuse(input, { guard: 'comment', rule: ids.replaceAll(',', '+'), reason: reasonFor(hits, opaque), log: ids });
}

// run() already allows on any failure; the wrapper adds the one stderr line.
run((input) => {
  try {
    guard(input);
  } catch (e) {
    process.stderr.write(`comment-guard: internal error (${(e && (e.code || e.name)) || 'unknown'}), the call is allowed\n`);
  }
}, 'comment-guard');
