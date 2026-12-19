'use strict';
// PreToolUse(Bash|PowerShell and MCP retry tools): a CI job is not restarted blindly. Opt-in: ciRetry.enabled (default false).
// Every allowed restart is one line in <project root>/.claude/ghorc-out/ci-retry-ledger.jsonl. Within ciRetry.windowHours the
// first ciRetry.freeRetries restarts pass; after that a restart needs a fresh reason file (written within 30 minutes and
// after the last restart); from ciRetry.hardCap restarts every restart is denied. A restart of a failed runner or other
// CI infrastructure (an `infra:` line in the reason file, see infraTarget/infraSignature) is not counted, once per id and at
// most ciRetry.infraMax per window.
// At the hard cap only the owner's one-time permission lets a restart through: `ghorc gate take` of the ghorc service
// (protocol 4.19), which only the owner's answer in Telegram can grant. Anything but exit 0 of that call denies.
// Modes (lib/guard.cjs): the hard cap is hard (paid CI minutes); the needs-a-reason refusal is soft and follows
// guards.ciRetry.mode with the escape. A restart that is let through that way is recorded in the ledger like any other.
// The ledger is a plain file: nothing protects it from being edited or deleted (docs/hooks.md).
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process'); // called as cp.execFileSync so tests can stub it
const { deny, run } = require('./lib/hook-io.cjs');
const { load, optedIn } = require('./lib/config.cjs');
const { matches } = require('./lib/cmd.cjs');
const { projectRoot, gitCommonRoot } = require('./lib/root.cjs');
const { refuse } = require('./lib/guard.cjs');

const LEDGER_REL = path.join('.claude', 'ghorc-out', 'ci-retry-ledger.jsonl');
const REASON_REL = path.join('.claude', 'ghorc-out', 'ci-retry-reason.md');
const REASON_FRESH_MS = 30 * 60 * 1000;
const INFRA_CEILING = 6; // ciRetry.infraMax may lower it, never raise it
const HARD_CAP_CEILING = 3; // ciRetry.hardCap may lower it, never raise it
const GATE = 'ci-retry';
const GATE_TIMEOUT_MS = 8000; // below the hook timeout in hooks.json: a hook killed by its timeout denies nothing
// the label of the service's Telegram button, escaped: tracked files carry no Cyrillic
const ALLOW_BUTTON = '\u00ab\u0420\u0430\u0437\u0440\u0435\u0448\u0438\u0442\u044c \u043e\u0434\u0438\u043d \u0440\u0430\u0437\u00bb';
const DEFAULTS = { freeRetries: 1, hardCap: HARD_CAP_CEILING, windowHours: 24, infraMax: INFRA_CEILING };
// GitLab failure_reason words of an infrastructure failure; script_failure is a code failure and never one of them.
const INFRA_REASONS = new Set([
  'runner_system_failure',
  'scheduler_failure',
  'stuck_or_timeout_failure',
  'api_failure',
  'data_integrity_failure',
  'runner_unsupported',
]);
// job log lines of a broken runner: a quoted line counts when it holds every part of one entry
const INFRA_LOG = [
  ['cannot connect to the docker daemon'],
  ['error during connect'],
  ['docker_engine: the system cannot find the file specified'],
  ['failed to remove', 'invalid argument'],
];

if (process.argv.includes('--help')) {
  console.log(
    'ci-retry-guard.cjs: PreToolUse hook on Bash|PowerShell and on MCP tools named mcp__*retry_pipeline|retry_job|play_job|play_pipeline_job|rerun|retry* ' +
      'or ending in trigger_pipeline|create_pipeline|play_pipeline_schedule, ' +
      'opt-in (ciRetry.enabled, default false; silent in a project without .claude/ghorc.json). Commands that restart CI: ' +
      'glab ci|pipe|pipeline retry|run|trigger, gh run rerun, gh workflow run, and glab api / gh api calls to a ' +
      '.../pipelines|jobs|runs/<id>/retry|play|rerun|rerun-failed-jobs endpoint (--help or -h right after the verb passes). Every allowed restart is appended to ' +
      '<project root>/.claude/ghorc-out/ci-retry-ledger.jsonl ({ts, command, session, tool}). Within ciRetry.windowHours (24): ' +
      'the first ciRetry.freeRetries (1) restarts are allowed; after that a restart is allowed only when ' +
      '<project root>/.claude/ghorc-out/ci-retry-reason.md was written within the last 30 minutes and after the last restart ' +
      '(what failed, the error signature, why a retry and not a fix); from ciRetry.hardCap (3, never more) restarts every restart is denied ' +
      '(report to the owner) unless `ghorc gate take --project <main checkout folder> --gate ci-retry --subject <job|pipeline|run ' +
      'id, or any>` exits 0: the owner\'s one-time permission from Telegram, asked with `ghorc gate ask`, for one restart ' +
      'that is the only command on the line, with no leading cd. A call that names a project (-R/--repo, an api endpoint path, ' +
      'an MCP project_id or owner/repo) ' +
      'adds `in <project>` to the subject. On Windows the program is %ProgramW6432% (else %ProgramFiles%)\\ghorc\\ghorc.exe ' +
      'and PATH is not searched; elsewhere the first ghorc on PATH. ' +
      'A restart of an infrastructure failure is not counted: the fresh reason file has a line `infra: <signature> job <id>` or ' +
      '`infra: <signature> pipeline <id>` with the id the command restarts, where the signature is a GitLab failure_reason (' +
      [...INFRA_REASONS].join(', ') +
      ') or a quoted log line with ' +
      INFRA_LOG.map((parts) => `"${parts.join('" and "')}"`).join(', or ') +
      '; once per id, at most ciRetry.infraMax (6, never more) per window, and the restart must be the only command on the line. ' +
      'The needs-a-reason deny follows guards.ciRetry.mode (off, observe, enforce; default enforce) and ' +
      'passes on the third identical try after two denials in a session; the hard cap ignores both. ' +
      'The ledger is not protected from edits. Every deny is appended to <tmp>/ghorc-<user>/denials.log. ' +
      'Any internal error allows the call.',
  );
  process.exit(0);
}

// help only right after the verb (`glab ci retry --help`): a --help further on can be an option value or a file name
const HELP_NEXT = String.raw`(?!\s+(?:--help|-h)(?:\s|$))`;
// options before the subcommand, with or without a value: glab -R group/project ci retry
const OPTS = String.raw`(?:\s+--?[\w-]+(?:=\S+|\s+[^\s-]\S*)?)*`;
const RESTART = [
  new RegExp(String.raw`^glab${OPTS}\s+(?:ci|pipe|pipeline)${OPTS}\s+(?:retry|run|trigger)(?=\s|$)${HELP_NEXT}`, 'i'),
  new RegExp(String.raw`^gh${OPTS}\s+(?:run${OPTS}\s+rerun|workflow${OPTS}\s+run)(?=\s|$)${HELP_NEXT}`, 'i'),
  // the REST endpoints behind them: GitLab pipelines/:id/retry, jobs/:id/retry|play; GitHub actions runs/:id/rerun(-failed-jobs)
  new RegExp(String.raw`^(?:glab|gh)${OPTS}\s+api\s.*?\/(?:pipelines|jobs|runs)\/\S+?\/(?:retry|play|rerun|rerun-failed-jobs)(?=[\s?]|$)`, 'i'),
];
// MCP tools that start new CI, as `glab ci run` does. Anchored at the end: create_pipeline_schedule and _trigger start nothing.
const MCP_STARTS = /(?:trigger_pipeline|create_pipeline|play_pipeline_schedule)$/i;
const MCP_RESTART = /^mcp__.*(?:retry_pipeline|retry_job|play_job|play_pipeline_job|rerun|retry)/i;

function isRestart(input) {
  const name = String(input.tool_name || '');
  if (name === 'Bash' || name === 'PowerShell') {
    const command = input.tool_input && input.tool_input.command;
    return typeof command === 'string' && matches(command, RESTART, { powershell: name === 'PowerShell' });
  }
  return /^mcp__/.test(name) && (MCP_RESTART.test(name) || MCP_STARTS.test(name));
}

const whole = (v, d, min) => (typeof v === 'number' && Number.isInteger(v) && v >= min ? v : d);

function limits(cfg) {
  const c = cfg.ciRetry && typeof cfg.ciRetry === 'object' ? cfg.ciRetry : {};
  const hours = typeof c.windowHours === 'number' && Number.isFinite(c.windowHours) && c.windowHours > 0 ? c.windowHours : DEFAULTS.windowHours;
  return {
    enabled: c.enabled === true,
    freeRetries: whole(c.freeRetries, DEFAULTS.freeRetries, 0),
    hardCap: Math.min(whole(c.hardCap, DEFAULTS.hardCap, 1), HARD_CAP_CEILING),
    windowHours: hours,
    infraMax: Math.min(whole(c.infraMax, DEFAULTS.infraMax, 0), INFRA_CEILING),
  };
}

// The ledger lines inside the window, oldest first: {t (ms), infra, id}. An unreadable ledger or line counts as none.
function recent(file, since) {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line);
      const t = Date.parse(o.ts);
      if (Number.isFinite(t) && t > since) out.push({ t, infra: o.infra === true, id: o.id === undefined ? null : String(o.id) });
    } catch {
      /* a broken line is skipped */
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

const digits = (v) => (/^\d+$/.test(String(v)) ? String(v) : null);

// The words of a command line that is nothing but one restart, or null. A leading `cd <dir> &&`, a trailing 2>&1 and a
// pipe into head/tail/cat are dropped; any other chain, pipe, redirection or substitution means "not one restart".
function soleWords(command) {
  const s = String(command)
    .trim()
    .replace(/^cd\s+(?:"[^"$`]*"|'[^']*'|[^\s;&|<>()$`"']+)\s*(?:&&|;)\s*/, '')
    .replace(/\s*\|\s*(?:head|tail|cat)(?:\s+-[\w]+|\s+\d+)*$/, '')
    .replace(/\s+2>&1$/, '');
  if (/[;&|<>(){}$`\r\n#]/.test(s)) return null;
  return s.split(/\s+/).map((w) => w.replace(/^(["'])(.*)\1$/, '$2'));
}

// The words after the verb as {ids, job}: ids are the positional words, job is the value of -j/--job. null when a word
// is not understood.
function verbArgs(words) {
  const ids = [];
  let job = null;
  for (let i = 0; i < words.length; i++) {
    const [flag, inline] = words[i].split(/=(.*)/s);
    if (/^(?:-R|--repo|-b|--branch)$/.test(flag)) {
      if (inline === undefined) i++;
    } else if (/^(?:-j|--job)$/.test(flag)) {
      job = inline === undefined ? words[++i] : inline;
    } else if (/^(?:-d|--debug|--failed)$/.test(flag)) {
      continue;
    } else if (flag.startsWith('-')) {
      return null;
    } else {
      ids.push(words[i]);
    }
  }
  return { ids, job };
}

// The job ids of an MCP batch call (play_pipeline_jobs takes job_ids), or null for a call that is not one. In a batch call
// job_ids alone says what runs: a job_id put next to it names nothing.
const batch = (name, args) => (/play_pipeline_jobs/i.test(name) || args.job_ids !== undefined ? [].concat(args.job_ids ?? []) : null);

// {target: 'job'|'pipeline', id} of the one thing a call restarts, or null (no id, or more than one restart): a null call
// is never an infrastructure restart. A GitHub run counts as a pipeline.
function infraTarget(input) {
  const of = (target, v) => (digits(v) === null ? null : { target, id: digits(v) });
  const name = String(input.tool_name || '');
  const args = input.tool_input || {};
  if (name !== 'Bash' && name !== 'PowerShell') {
    if (MCP_STARTS.test(name)) return null; // a new pipeline restarts no id
    const ids = batch(name, args);
    if (ids) return ids.length === 1 ? of('job', ids[0]) : null;
    return /job/i.test(name) ? of('job', args.job_id) : of('pipeline', args.pipeline_id);
  }
  const words = soleWords(args.command);
  if (!words) return null;
  const program = /^(?:\S*[\\/])?(glab|gh)(?:\.exe)?$/i.exec(words[0]);
  if (!program) return null;
  const rest = words.slice(1);
  if (rest.includes('api')) {
    const hits = rest.map((w) => /(?:^|\/)(pipelines|jobs|runs)\/(\d+)\/(?:retry|play|rerun|rerun-failed-jobs)(?:\?\S*)?$/i.exec(w)).filter(Boolean);
    return hits.length === 1 ? of(hits[0][1].toLowerCase() === 'jobs' ? 'job' : 'pipeline', hits[0][2]) : null;
  }
  const gh = program[1].toLowerCase() === 'gh';
  const verb = rest.findIndex((w) => w === (gh ? 'rerun' : 'retry'));
  if (verb < 1 || !(gh ? /^run$/ : /^(?:ci|pipe|pipeline)$/).test(rest.slice(0, verb).filter((w) => /^(?:run|ci|pipe|pipeline)$/.test(w)).join())) return null;
  const a = verbArgs(rest.slice(verb + 1));
  if (!a || a.ids.length > 1) return null;
  if (a.job !== null) return gh ? of('job', a.job) : null;
  return a.ids.length ? of(gh ? 'pipeline' : 'job', a.ids[0]) : null;
}

// The accepted signature of the reason file's `infra:` line for this target, or null.
function infraSignature(text, target) {
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*infra:\s*(.+?)\s+(job|pipeline)\s+#?(\d+)\s*$/i.exec(line);
    if (!m || m[2].toLowerCase() !== target.target || m[3] !== target.id) continue;
    const signature = m[1].replace(/^(["'`])(.*)\1$/, '$2').trim();
    const low = signature.toLowerCase();
    if (low.includes('script_failure')) continue;
    if (INFRA_REASONS.has(low) || INFRA_LOG.some((parts) => parts.every((p) => low.includes(p)))) return signature;
  }
  return null;
}

// The ledger fields of an infrastructure restart that is not counted, or null when the call is judged as any other.
function infraExempt(input, entries, reasonFile, now, infraMax) {
  const used = entries.filter((e) => e.infra);
  if (used.length >= infraMax) return null;
  const m = mtime(reasonFile);
  // one note may name several ids: only a counted restart makes it stale, an infra line does not
  const counted = entries.filter((e) => !e.infra);
  const last = counted.length ? counted[counted.length - 1].t : 0;
  if (m === null || m < now - REASON_FRESH_MS || m <= last) return null;
  const target = infraTarget(input);
  if (!target || used.some((e) => e.id === target.id)) return null;
  let signature = null;
  try {
    signature = infraSignature(fs.readFileSync(reasonFile, 'utf8'), target);
  } catch {
    return null; // an unreadable note proves nothing
  }
  return signature === null ? null : { infra: true, kind: 'infra', signature: signature.slice(0, 200), target: target.target, id: target.id };
}

// The words of a shell call that is one glab or gh command alone, or null. One permission of the owner covers one restart,
// so a chain, a loop or a wrapper never takes it, nor an MCP batch call unless it holds one job id. Neither does a leading
// `cd`: the permission is asked for the project of the session.
function soleRestart(input) {
  const name = String(input.tool_name);
  if (!/^(?:Bash|PowerShell)$/.test(name)) {
    const ids = batch(name, input.tool_input || {});
    return ids && ids.length !== 1 ? null : [];
  }
  const command = String((input.tool_input || {}).command);
  if (/^\s*cd\s/.test(command)) return null;
  const words = soleWords(command);
  return words && /^(?:\S*[\\/])?(?:glab|gh)(?:\.exe)?$/i.test(words[0]) ? words : null;
}

// The project in the path of a REST endpoint: GitLab projects/<id|group%2Fname>/..., GitHub repos/<owner>/<repo>/...
const API_PROJECT = /(?:^|\/)(?:projects\/([^/?]+)\/(?:pipelines|jobs)|repos\/([^/?]+\/[^/?]+)\/actions)\//i;
const decoded = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

// The projects a call names itself, or null: -R/--repo of glab and gh (the last one wins), the endpoint of `glab api` /
// `gh api`, project_id or owner and repo of an MCP call. A `:id` placeholder of glab is the current project and names none.
// All different names are kept, so a second path in an option value cannot hide the first.
function namedProject(input, words) {
  const names = [];
  if (/^mcp__/.test(String(input.tool_name))) {
    const a = input.tool_input || {};
    names.push(a.project_id ?? (a.owner && a.repo ? `${a.owner}/${a.repo}` : null));
  }
  const api = words.includes('api');
  let flag = null;
  for (let i = 1; i < words.length; i++) {
    const m = /^(?:-R=?|--repo(?:=|$))(.*)$/.exec(words[i]);
    const path = api && !m ? API_PROJECT.exec(words[i]) : null;
    if (m) flag = m[1] || words[++i];
    else if (path && !(path[1] || path[2]).startsWith(':')) names.push(decoded(path[1] || path[2]));
  }
  names.push(flag);
  const clean = names.map((v) => String(v ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean);
  return clean.length ? [...new Set(clean)].join(', ') : null;
}

// The subject of the owner gate: the one thing the call restarts (`job <id>`, `pipeline <id>`, `run <id>` of GitHub), else
// `any`, plus ` in <project>` when the call names one. The same text goes to `gate take` and into the `gate ask` command of
// the refusal.
function gateSubject(input, words) {
  const t = infraTarget(input);
  let what = 'any';
  if (t) what = `${t.target === 'pipeline' && /gh(?:\.exe)?$/i.test(words[0] || '') ? 'run' : t.target} ${t.id}`;
  else if (/^mcp__/.test(String(input.tool_name)) && !MCP_STARTS.test(input.tool_name)) {
    const run = digits((input.tool_input || {}).run_id);
    if (run !== null) what = `run ${run}`;
  }
  const project = namedProject(input, words);
  return project === null ? what : `${what} in ${project}`;
}

// The ghorc program. Windows: only the installed one in the admin-only folder, never PATH (a user can write into PATH
// folders). Elsewhere the first one on PATH; relative entries are skipped, so a file planted in the current directory is
// never run. No project key changes it.
function gateProgram() {
  const isFile = (f) => fs.existsSync(f) && fs.statSync(f).isFile();
  if (process.platform === 'win32') {
    // ProgramW6432: the 64-bit folder also for a 32-bit node, whose ProgramFiles is "Program Files (x86)"
    const files = process.env.ProgramW6432 || process.env.ProgramFiles;
    const installed = files ? path.join(files, 'ghorc', 'ghorc.exe') : '';
    return path.isAbsolute(installed) && isFile(installed) ? installed : null;
  }
  const dirs = String(process.env.PATH || '')
    .split(path.delimiter)
    .map((d) => d.replace(/^"(.*)"$/, '$1'))
    .filter((d) => path.isAbsolute(d));
  return dirs.map((d) => path.join(d, 'ghorc')).find(isFile) || null;
}

// Uses the owner's permission. ok only on exit 0; answered: the service said no (exit 1); else it could not be judged.
function gateTake(project, subject) {
  const short = (v) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  try {
    const program = gateProgram();
    if (!program) return { ok: false, answered: false, line: 'no ghorc program found' };
    const args = ['gate', 'take', '--project', project, '--gate', GATE, '--subject', subject];
    cp.execFileSync(program, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: GATE_TIMEOUT_MS, windowsHide: true });
    return { ok: true };
  } catch (e) {
    const answered = e.status === 1;
    return { ok: false, answered, line: short(answered ? e.stdout : e.stderr || e.stdout || e.code || e.message) };
  }
}

// One argument of the printed command, literal in the shell of the call.
const quoted = (s, powershell) => (/^[\w.-]+$/.test(s) ? s : `'${s.replace(/'/g, powershell ? "''" : "'\\''")}'`);

function record(file, input, reason, extra) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const command = input.tool_input && typeof input.tool_input.command === 'string' ? input.tool_input.command : input.tool_name;
    const line = { ts: new Date().toISOString(), command: String(command).replace(/\s+/g, ' ').slice(0, 300), session: input.session_id || null, tool: input.tool_name };
    if (reason) line.reason = true;
    fs.appendFileSync(file, JSON.stringify({ ...line, ...(extra || {}) }) + '\n');
  } catch {
    /* fail open: the restart is allowed even when it cannot be recorded */
  }
}

function mtime(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

if (require.main === module) {
  run((input) => {
    if (!isRestart(input)) return;
    const cwd = input.cwd || process.cwd();
    if (!optedIn(cwd)) return; // a project without .claude/ghorc.json never opted in
    const cfg = load(cwd);
    const lim = limits(cfg);
    if (!lim.enabled) return;

    const root = projectRoot(cwd);
    const ledger = path.join(root, LEDGER_REL);
    const reasonFile = path.join(root, REASON_REL);
    const now = Date.now();
    const windowMs = lim.windowHours * 3600 * 1000;
    const entries = recent(ledger, now - windowMs);
    const infra = infraExempt(input, entries, reasonFile, now, lim.infraMax);
    if (infra) return record(ledger, input, true, infra);

    const times = entries.filter((e) => !e.infra).map((e) => e.t);
    const n = times.length;
    const head = `ci-retry-guard: ${n} CI restart(s) in the last ${lim.windowHours} h (free ${lim.freeRetries}, hard cap ${lim.hardCap}).`;
    const exception =
      `Exception, not counted: a failed runner or other CI infrastructure. In a fresh ${reasonFile} (at most 30 minutes old, ` +
      `written after the last counted restart) put one line "infra: <signature> job <id>" (or "pipeline <id>") per restart, ` +
      `then restart each id alone, as the only command; each id once, at most ${lim.infraMax} per window. The signature is a ` +
      `failure_reason (${[...INFRA_REASONS].join(', ')}) or the quoted log line of a broken runner, never script_failure.`;

    if (n >= lim.hardCap) {
      const frees = new Date(times[n - lim.hardCap] + windowMs).toISOString();
      const capped =
        `${head} The hard cap is reached: do not restart again without the owner's permission. Report to the owner what failed ` +
        `and the error signature, and fix the cause instead. The window frees a restart at ${frees}. ${exception}`;
      const words = soleRestart(input);
      if (!words) {
        return deny(
          `${capped} A permission of the owner covers one restart and is used only when the restart is the only command on ` +
            'the line, starting with glab or gh (no leading cd, chain, loop, variable or wrapper), or an MCP call for one job: run it that ' +
            'way to see how to ask.',
        );
      }
      const project = path.basename(gitCommonRoot(root) || root); // the service's name of a project, also from a worktree
      const subject = gateSubject(input, words);
      const take = gateTake(project, subject);
      if (take.ok) return record(ledger, input, false, { gate: GATE, subject });
      const ps = input.tool_name === 'PowerShell';
      const ask = `ghorc gate ask --project ${quoted(project, ps)} --gate ${GATE} --subject ${quoted(subject, ps)} --reason "<what failed, error signature>"`;
      const why = take.answered
        ? `Not allowed now: ${take.line}`
        : `The service could not answer (it needs the ghorc service and an elevated terminal): ${take.line}`;
      return deny(
        `${capped} The owner can allow one restart from the phone: run \`${ask}\`; the owner taps ${ALLOW_BUTTON} in ` +
          `Telegram; then run the same restart again; one restart, 30 minutes; you cannot grant it yourself. ${why}`,
      );
    }
    if (n < lim.freeRetries) return record(ledger, input, false);

    const m = mtime(reasonFile);
    const last = entries.length ? entries[entries.length - 1].t : 0;
    if (m !== null && m >= now - REASON_FRESH_MS && m > last) return record(ledger, input, true);
    const reason =
      `${head} Another restart needs a reason first: write ${reasonFile} with what failed, the error signature (the failing ` +
      'log line, quoted) and why a retry and not a fix, then run the command again. The file counts for 30 minutes and only ' +
      'when written after the last restart.';
    if (refuse(input, { guard: 'ciRetry', rule: 'reason', cfg, reason })) return;
    record(ledger, input, false); // observed, off or escaped: the restart runs, so it counts
  }, 'ci-retry-guard');
}

module.exports = { isRestart, limits, recent, infraTarget, infraSignature, gateProgram };
