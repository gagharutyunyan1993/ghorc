'use strict';
// The frozen contract of the multi-terminal worker protocol (0.21.0). Every package of the release builds against this file:
// states, file names, field lists of the registration and the status file (v:1), verb names, exit codes, error codes, the
// name rule, host ids and modes, config key names, timings, and the documented signatures of the modules other packages
// write (API). Values here are binding; change them only through the lead.
// Besides constants it holds a few small pure helpers that several packages need in the same form (u8, file names, the
// report path rule, the launch prompt, text cleaning, host errors, the host-CLI runner). Node built-ins only.
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const k of Object.keys(o)) deepFreeze(o[k]);
  }
  return o;
}

const V = 1; // the `v` of every JSON file under <tmp>/workers/

// ---------------------------------------------------------------------------------------------------------------------
// States
// STATES: every state a worker can be reported in. Who produces each one:
//   derived by workers.effectiveState (never written to U.json): spawned (registration, no launch, no status),
//     launched (U.launch.json, no status), dead, never_started, gone, host-gone
//   written to U.json by the worker's hooks: starting working blocked idle-bg idle done failed exited
//   written to U.json by the lead (worker.cjs): cancelled closed
const STATES = [
  'spawned', 'launched', 'starting', 'working', 'blocked', 'idle-bg', 'idle', 'done', 'failed',
  'exited', 'cancelled', 'closed', 'dead', 'never_started', 'gone', 'host-gone',
];
const HOOK_STATES = ['starting', 'working', 'blocked', 'idle-bg', 'idle', 'done', 'failed', 'exited'];
const LEAD_STATES = ['cancelled', 'closed'];
const DERIVED_STATES = ['spawned', 'launched', 'dead', 'never_started', 'gone', 'host-gone'];
// Stored terminal states (B-28): a hook event for a status in one of these, older than TIMING.terminalIgnoreMs, is ignored.
const STORED_TERMINAL = ['exited', 'cancelled', 'closed'];
// Final: nothing more happens to the worker without resume. host-gone is not final (the host may come back).
const FINAL_STATES = ['exited', 'cancelled', 'closed', 'dead', 'never_started', 'gone'];
// States that hold a slot of tabs.maxWorkers (B-13): from spawned until close / exit / death.
const LIVE_STATES = ['spawned', 'launched', 'starting', 'working', 'blocked', 'idle-bg', 'idle', 'done'];
// `done` and `idle` wake a waiter only after the settle (TIMING.settleMs, B-07).
const SETTLE_STATES = ['done', 'idle'];
// worker.cjs wait --until default (design 6e, skill table).
const WAIT_DEFAULT_UNTIL = ['done', 'idle', 'blocked', 'failed', 'exited', 'dead', 'never_started', 'gone', 'host-gone'];
// PreToolUse moves these to `working` (B-40, B-25); only on such a change is the status file written.
const RESUME_TO_WORKING = ['starting', 'blocked', 'idle', 'failed'];
// Tools whose PreToolUse means the worker waits on the owner.
const BLOCKING_TOOLS = ['AskUserQuestion', 'ExitPlanMode'];

// G-d: the tabs-guard flags of a registered worker come from the registration and the status file, never from the screen.
// fresh = workers.freshResult(reg) is non-null (a result line in reg.report written at or after max(spawned_at, last_send_at)).
const FLAG_RULES = {
  BLOCKED: 'effective state is blocked',
  FINISHED: 'fresh result line, and the state is not one of exited cancelled closed dead never_started gone',
  NORESULT: 'state idle or done, status.prompt_count >= 1, status.ts > max(spawned_at, last_send_at), no fresh result line',
  STALLED: 'state idle, quiet_for >= tabs.idleMin minutes, no fresh result line, not NORESULT',
  GONE: 'effective state dead, gone, host-gone or never_started, no fresh result line',
  OVERTIME: 'state working, now - max(spawned_at, last_send_at) >= tabs.overtimeMin minutes',
};

// ---------------------------------------------------------------------------------------------------------------------
// Files: all in W = <tmpDir()>/workers/ (0700, privateDir check). U = the worker uuid, u8 = its first 8 hex.
const WORKERS_DIR = 'workers';
const FILES = {
  reg: '<U>.reg.json', // registration, lead (worker.cjs) only
  lead: '<U>.lead.json', // host ref and recorded pid identities, lead only
  status: '<U>.json', // status, the worker's hooks (and the lead for cancelled/closed)
  launch: '<U>.launch.json', // Node launcher at start
  ended: '<U>.ended.json', // Node launcher at its end
  stop: '<U>.stop', // soft cancel, lead
  sendlock: '<U>.sendlock', // one send at a time, lead
  pidmap: 'pid-<PID>.json', // SessionStart of the worker: claude pid -> uuid
  launcher: 'l-<u8>.cjs', // the two-line launcher entry the host runs
  spawnlock: 'spawn-<rh>.lock', // one spawn at a time per root
};
// Launcher entry source (two lines). <PLUGIN_LAUNCH> and <U> are JSON string literals (JSON.stringify), Unicode safe.
const LAUNCHER_SOURCE = "'use strict';\nrequire(<PLUGIN_LAUNCH>)(<U>);\n";
// The verdict cache of detection, in <tmpDir()> (not in workers/), 30 s.
const HOST_CACHE_FILE = 'host-<session>.json';

// Field lists, in this order when written. Every file also carries v:1. Times are integer epoch milliseconds.
const REG_FIELDS = [
  'v', // 1
  'uuid', // string, lower-case RFC 4122
  'name', // NAME_RE
  'role', // ROLES
  'lead_session', // string | null
  'lead_pid', // integer | null (the lead's claude pid: kept over a lead /clear)
  'root', // absolute canonical lead project root
  'cwd', // absolute dir claude runs in (worktree, project root, or the clone)
  'report', // absolute report path, REPORT_RULE (G-c / M-D4), decided once by spawn; every reader uses it
  'brief', // absolute brief path
  'host', // HOST_IDS
  'claude_argv', // string[]: [program, ...args, prompt] as resolved by claude-argv.cjs (H4)
  'spawned_at', // ms; resume re-arms it
  'last_send_at', // ms; 0 until the first send
  'start_s', // never_started threshold in seconds: worker.startTimeoutS, + WARP_EXTRA_START_S on warp
  'fileModeEnd', // 'stay' | 'exit' (worker.fileModeEnd); the launcher applies it only on a file-mode host
  'profile', // boolean: started with the worker profile words (G-a)
  'clone', // string | null: the clone directory (G-b); then cwd === clone
];
const LEAD_FIELDS = [
  'v',
  'uuid',
  'host',
  'ref', // string: what the adapter returned from spawn
  'title', // string: the tab title the owner sees
  'pane_pid', // integer | null: the host's pane process, when the host tells it
  'pids', // { claude: PID_ID | null, launcher: PID_ID | null }, recorded by the waiter on first sighting (H6), never by a hook
  'ts', // ms of the last write
];
// PID_ID = { pid: integer, image: string (lower-case basename), start: string (CIM CreationDate | /proc field 22 | ps lstart) }
const PID_ID_FIELDS = ['pid', 'image', 'start'];
const STATUS_FIELDS = [
  'v',
  'uuid',
  'name',
  'state', // HOOK_STATES or LEAD_STATES
  'ts', // ms of this write
  'event', // EVENTS
  'detail', // string: 'cleared', 'compacting', 'error=<type>' for failed (e.g. error=rate_limit), '' otherwise
  'waiting_for', // string, '' unless blocked: the dialog kind (permission, question, plan, elicitation, input)
  'claude_pid', // integer | null
  'session_id', // string: the current session id (changes on /clear, fork, resume)
  'transcript', // string: absolute transcript path
  'prompt_count', // integer: UserPromptSubmit events seen
  'last_prompt_hash', // sha1 hex of the first PROMPT_HASH_CHARS characters of the last prompt
  'report_line', // string: the fresh result line seen at Stop, '' when none
  'last_message', // string, at most LIMITS.lastMessage characters, controls stripped
  'stop_hook_active', // boolean from the last Stop event
  'warnings', // string[]: unknown notification types and the like (B-26), at most LIMITS.warnings entries
];
const LAUNCH_FIELDS = ['v', 'launcher_pid', 'claude_child_pid', 'started_ms'];
const ENDED_FIELDS = ['v', 'exit_code', 'ts'];
const STOP_FIELDS = ['v', 'reason', 'ts'];
const PIDMAP_FIELDS = ['v', 'uuid', 'session_id', 'claude_start'];
const LOCK_FIELDS = ['pid', 'started_ms', 'ts']; // stale when the holder is dead or older than 2x its timeout (B-31, B-38)

// Hook event names written into status.event; 'lead' and 'launcher' are the writes of worker.cjs and launch.cjs.
const EVENTS = [
  'SessionStart', 'UserPromptSubmit', 'PreToolUse', 'Stop', 'SessionEnd',
  'PermissionRequest', 'Notification', 'StopFailure', 'PreCompact', 'lead', 'launcher',
];
// The four rare events handled by the new hook process scripts/worker-status.cjs (the thirteenth hook script).
const WORKER_STATUS_EVENTS = ['PermissionRequest', 'Notification', 'StopFailure', 'PreCompact'];
// Notification types: blocked ones, and idle_prompt (idle only if no working event within TIMING.idlePromptQuietMs).
const BLOCKED_NOTIFICATIONS = ['permission_prompt', 'elicitation_dialog', 'elicitation_request', 'agent_needs_input'];
const IDLE_NOTIFICATIONS = ['idle_prompt'];

// ---------------------------------------------------------------------------------------------------------------------
// Names, roles, paths
const NAME_RE = /^[a-z][a-z0-9-]{0,31}$/; // H3; tabs.cjs MAX_NAME = 32
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// worker: a <pkg>-<kind> name (tabs.parseName); lead: a handoff candidate (name starts with capacity.leadNamePrefix).
// Runner tabs (design 11, `--runner --cmd-file`) are not part of 0.21.0.
const ROLES = ['worker', 'lead'];
// Characters refused in a path handed to a host (H3): NUL, CR, LF anywhere. Per host extra: tmux a trailing ';',
// wt.exe any ';'. A '"' in a TOML value is escaped (warp).
const PATH_BAD_ALL = /[\0\r\n]/;
const PATH_BAD_TMUX_TAIL = /;$/;
const PATH_BAD_WT = /;/;

// G-c / M-D4: the shipped 0.11.5 rule. The report is an absolute path in the LEAD's project root,
// <root>/.claude/ghorc-out/<name>.md, or <outbox>/<name>.md when the worker is profiled (outbox = profile.outboxDir(root)).
// worker.cjs spawn decides it once and records it in reg.report; hooks, wait, status and the guards read reg.report only.
const REPORT_RULE = '<root>/.claude/ghorc-out/<name>.md; profiled: <outbox>/<name>.md';
function reportPathFor(root, name, outbox) {
  return outbox ? path.resolve(outbox, `${name}.md`) : path.resolve(root, '.claude', 'ghorc-out', `${name}.md`);
}
// The brief: the lead passes --brief <file>. Profiled workers read <outbox>/<name>-brief.md (the existing rule), so with
// --profile the brief must be that file. The brief must be a regular file inside the lead root, the spawn cwd or the outbox.
const PROFILED_BRIEF = '<outbox>/<name>-brief.md';

// H7: the task travels in the launch prompt as one line pointing at the brief. The pointer, first that is clean:
// 1) the path relative to the worker cwd, if it does not start with '..'; 2) the absolute path; 3) the relative path with
// '..'. Forward slashes. Clean = printable ASCII without '"', '`', '$', '%', '!', '^', and no space. None clean: bad-path.
const PROMPT_TEMPLATE = 'Read <brief> and do the task in it.';
const CLEAN_POINTER = /^[\x21-\x7e]+$/;
const DIRTY_POINTER = /["`$%!^]/;
function launchPrompt(brief, cwd) {
  const fwd = (p) => p.replace(/\\/g, '/');
  const rel = fwd(path.relative(cwd, brief));
  const abs = fwd(path.resolve(brief));
  const clean = (p) => Boolean(p) && CLEAN_POINTER.test(p) && !DIRTY_POINTER.test(p);
  const order = [];
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) order.push(rel);
  order.push(abs);
  if (rel && rel.startsWith('..')) order.push(rel);
  const hit = order.find(clean);
  if (!hit) throw hostError('bad-path', `the brief path ${JSON.stringify(abs)} cannot be written as one plain ASCII word`);
  return PROMPT_TEMPLATE.replace('<brief>', hit);
}

// ---------------------------------------------------------------------------------------------------------------------
// Hosts
const HOST_IDS = ['herdr', 'hc', 'tmux', 'wezterm', 'wtcli', 'wt', 'warp', 'none'];
const MODES = ['full', 'file', 'none'];
const HOST_MODE = { herdr: 'full', hc: 'full', tmux: 'full', wezterm: 'full', wtcli: 'full', wt: 'file', warp: 'file', none: 'none' };
// The module of each adapter, under scripts/lib/hosts/. Every module exports { adapters: { <id>: ADAPTER, ... } };
// wt.cjs exports both wt (wt.exe, file mode) and wtcli (Intelligent Terminal, full mode).
const ADAPTER_MODULE = {
  herdr: 'herdr.cjs', hc: 'hc.cjs', tmux: 'tmux.cjs', wezterm: 'wezterm.cjs',
  wtcli: 'wt.cjs', wt: 'wt.cjs', warp: 'warp.cjs', none: 'none.cjs',
};
// Hosts that run the Node launcher (l-<u8>.cjs) in the new tab, the tab's own cwd being W; the others start claude directly
// with env passed by host flags.
const LAUNCHER_HOSTS = ['wezterm', 'wtcli', 'wt', 'warp'];
const DIRECT_HOSTS = ['herdr', 'hc', 'tmux'];
// Adapter capabilities (detection answer `caps`). 'send' = sendText + sendEnter.
const CAPS = ['spawn', 'send', 'read', 'list', 'close', 'hostStatus'];
const HOST_CAPS = {
  herdr: ['spawn', 'send', 'read', 'list', 'close', 'hostStatus'],
  hc: ['spawn', 'send', 'read', 'list', 'close', 'hostStatus'],
  tmux: ['spawn', 'send', 'read', 'list', 'close'],
  wezterm: ['spawn', 'send', 'read', 'list', 'close'],
  wtcli: ['spawn', 'send', 'read', 'list', 'close', 'hostStatus'],
  wt: ['spawn'],
  warp: ['spawn'],
  none: [],
};
// hc has no known Enter key form (Hc-4): `hc send N T` submits by itself, so its adapter sets sendSubmits:true and its
// sendEnter throws unsupported; worker.cjs then skips the separate Enter (H10) and still confirms by prompt hash (H11).
const SEND_SUBMITS = ['hc'];
// M-D3: live-check status. Only 'verified' and 'weak' hosts are chosen by host.prefer = auto; an 'unverified' host only
// by an explicit host.prefer. The lead updates this table as the owner's live checks (design 17) pass.
const HOST_LIVE_CHECK = {
  herdr: 'verified', none: 'verified', hc: 'weak',
  tmux: 'unverified', wezterm: 'unverified', wtcli: 'unverified', wt: 'unverified', warp: 'unverified',
};
// Detection (design 4): host.prefer (if not auto, not disabled), then full-mode candidates strongest proof first, then
// file mode (only when no full host verified, never in a remote/container session), then none.
const DETECT_FULL_ORDER = ['herdr', 'tmux', 'wezterm', 'wtcli', 'hc'];
const DETECT_FILE_ORDER = ['wt', 'warp'];
const REMOTE_ENV = ['SSH_CONNECTION', 'SSH_TTY', 'REMOTE_CONTAINERS', 'CODESPACES'];
const REMOTE_FILES = ['/.dockerenv', '/run/.containerenv'];
// The detection answer, exactly these keys: host (HOST_IDS), mode (MODES), verified (boolean: the lead-in-host proof held
// at full strength; false = weak proof, e.g. hc or wt.exe on PATH), reason (string, <= 200 chars of host stderr included),
// caps (CAPS subset), version (string | null). Status line: `host: <id> (<mode>, <verified ? 'verified' : 'weak'>)`.
const DETECT_FIELDS = ['host', 'mode', 'verified', 'reason', 'caps', 'version'];
// Host CLI program overrides (tests, or a program off PATH): one path or a JSON array [program, ...args], as
// backend.binSpec reads them. Default program in DEFAULT_BIN; warp-open defaults per platform (WARP_OPENER).
const BIN_ENV = {
  herdr: 'GHORC_HERDR_BIN', hc: 'GHORC_HC_BIN', tmux: 'GHORC_TMUX_BIN', wezterm: 'GHORC_WEZTERM_BIN',
  wtcli: 'GHORC_WTCLI_BIN', wt: 'GHORC_WT_BIN', 'warp-open': 'GHORC_WARP_OPEN_BIN', claude: 'GHORC_CLAUDE_BIN',
};
const DEFAULT_BIN = { herdr: 'herdr', hc: 'hc', tmux: 'tmux', wezterm: 'wezterm', wtcli: 'wtcli', wt: 'wt.exe' };
const WARP_OPENER = { win32: 'explorer.exe', darwin: 'open', other: 'xdg-open' };
const WARP_CHANNELS = ['auto', 'stable', 'preview'];
const WARP_SCHEME = { stable: 'warp', preview: 'warppreview' };

// ---------------------------------------------------------------------------------------------------------------------
// Environment
const ENV = {
  role: 'GHORC_ROLE', // 'worker' | 'lead', set for the new session
  uuid: 'GHORC_WORKER_UUID', // the worker uuid (third link of the lookup chain, A-01)
  tmp: 'GHORC_TMP', // the lead's tmp dir, so the worker's hooks write into the same W
  leadSession: 'CLAUDE_CODE_SESSION_ID', // fallback for the lead session id when --session is not passed
  toolTimeout: 'GHORC_TOOL_TIMEOUT_MS', // overrides every host-call timeout (loaded test machines)
};
// The launcher removes these before it starts claude (B-08): exact names plus every name with the prefix.
const LAUNCHER_UNSET = ['CLAUDECODE', 'CLAUDE_PID'];
const LAUNCHER_UNSET_PREFIX = 'CLAUDE_CODE_';
// Fake binaries (tests/fakes/*.cjs), run through GHORC_<HOST>_BIN = '["<node>","<abs fake path>"]'.
// GHORC_FAKE_SCENARIO: path of a scenario JSON { rules: [ { match: [words], stdout, stderr, status, delayMs } ], default }:
// the first rule whose `match` words equal the first words of argv (after the program) answers; `default` otherwise
// (default default: status 0, empty output). `stdout` may be a string or any JSON value (printed as JSON). delayMs sleeps
// first (timeouts). GHORC_FAKE_LOG: a JSONL file; each call appends { bin, argv, stdin, cwd } before answering.
const FAKE = { scenarioEnv: 'GHORC_FAKE_SCENARIO', logEnv: 'GHORC_FAKE_LOG', fields: ['bin', 'argv', 'stdin', 'cwd'] };

// ---------------------------------------------------------------------------------------------------------------------
// Verbs, exit codes, errors
const VERBS = ['host', 'spawn', 'wait', 'status', 'send', 'read', 'close', 'cancel', 'resume', 'adopt', 'list'];
// Verbs a subagent or a worker may never run (cmd.cjs BUILTIN_SUBAGENT_DENY); host, wait, status, read, list are reads.
const LEAD_ONLY_VERBS = ['spawn', 'send', 'cancel', 'close', 'resume', 'adopt'];
const EXIT = {
  OK: 0,
  FAIL: 1, // the operation failed at the host or on disk (host-unresponsive, host-error, submit-not-observed, io)
  REFUSED: 2, // bad arguments or a rule refused it (every other error code)
  TIMEOUT: 3, // wait: nothing reached an --until state before --timeout
};
const LAUNCH_EXIT = { DONE: 0, NO_REGISTRATION: 2 }; // otherwise the launcher exits with claude's own code
const ERRORS = {
  unsupported: 'the host (or its mode) has no such verb',
  'host-unresponsive': 'the host CLI timed out, or failed to connect twice',
  'host-missing': 'the host CLI is not installed',
  'host-error': 'the host CLI answered with an error',
  'submit-not-observed': 'no UserPromptSubmit with the sent text hash within the delivery window (H11)',
  'bad-args': 'unknown option, missing value, or a verb that is not in VERBS',
  'bad-name': 'the name does not match NAME_RE or the role naming rule',
  'bad-path': 'a path a host would misparse, or a brief pointer that is not plain ASCII',
  'not-found': 'no registration with that name in this root',
  'name-taken': 'a registration with that name in this root is not in a final state (B-17)',
  'not-mine': 'the registration belongs to another lead (adopt it first)',
  capacity: 'tabs.maxWorkers or capacity.agents has no room',
  'start-failures': 'two spawns in a row never reached a hook (B-19)',
  held: 'the service holds this start: a storm, a quarantine or the limit episode (protocol 4.9)',
  'claude-not-found': 'no claude program, or an npm shim that cannot be read (H4 fallback)',
  'profile-required': 'isolation.workerProfile is on: a worker spawn needs --profile',
  'profile-off': '--profile or --clone given while isolation.workerProfile is off',
  'profile-refused': 'the worker profile pre-start check does not allow a start',
  remote: 'file mode is refused in an SSH, container or remote session',
  blocked: 'the worker waits on a dialog: no text or Enter (H12)',
  'not-idle': 'the worker is not idle or done after the settle, or the composer is not empty (H8)',
  'too-long': 'more than LIMITS.sendChars characters, or a newline (H9)',
  busy: 'another send to this worker holds the send lock',
  'live-pid': 'resume refused: the worker process is alive',
  'owner-prompt': 'close refused: the owner typed into the worker after done (use --force on the owner\'s word)',
  'own-pane': 'the ref or pid resolves to the lead itself (B-18)',
  io: 'a file under <tmp>/workers could not be written or read',
};
const ERROR_CODES = Object.keys(ERRORS);
const EXIT_FOR_ERROR = Object.fromEntries(
  ERROR_CODES.map((c) => [c, ['host-unresponsive', 'host-missing', 'host-error', 'submit-not-observed', 'io'].includes(c) ? EXIT.FAIL : EXIT.REFUSED]),
);

// ---------------------------------------------------------------------------------------------------------------------
// Limits and timings
const LIMITS = {
  sendChars: 500, // H9
  lastMessage: 500,
  promptHashChars: 500, // last_prompt_hash covers the first 500 characters
  reasonChars: 200, // stderr carried in a reason
  warnings: 20,
  readLines: 40, // default `read` lines
  neverStartedInARow: 2, // B-19
};
const TIMING = {
  hostSpawnMs: 5000,
  hostListMs: 2000, // list, read, verify, version, sendText, sendEnter, close
  connectRetryMs: 500, // one retry after a connect error, then host-unresponsive
  verdictCacheMs: 30000,
  settleMs: 3000, // B-07
  waitStatMs: 1000,
  waitPidMs: 10000,
  waitListMs: 30000,
  waitDefaultTimeoutMs: 600000,
  clockJumpFactor: 5, // a loop gap > 5x its interval re-arms the timers (B-06)
  sendSettleMs: 300, // H10: after the text, before looking for it on screen
  sendEchoMs: 2000, // H10: how long to look for the text or "[Pasted text" on screen
  deliveryMs: 10000, // H11
  blockedRecheckMs: 2000, // blocked -> working when the transcript mtime passes blocked ts + 2 s
  idlePromptQuietMs: 55000,
  hardCancelAfterMs: 60000,
  killGraceMs: 5000, // TERM, then KILL
  terminalIgnoreMs: 3600000, // B-28
  jsonRetries: 2,
  jsonRetryMs: 50,
  renameRetryMs: [10, 20, 40, 80, 160], // X18 / H5 on EPERM, EBUSY, EACCES
  lockStaleFactor: 2,
};
const RENAME_RETRY_CODES = ['EPERM', 'EBUSY', 'EACCES'];
const WARP_EXTRA_START_S = 60;

// ---------------------------------------------------------------------------------------------------------------------
// Config keys (spec 2.4, M-D1, M-D2). `host.` and the new `worker.` keys are non-fatal in validate.cjs (fall back).
const CONFIG = {
  'host.prefer': { default: 'auto', enum: ['auto', ...HOST_IDS] },
  'host.disabled': { default: [], arrayOf: HOST_IDS },
  'host.warpChannel': { default: 'auto', enum: WARP_CHANNELS },
  'worker.fileModeEnd': { default: 'exit', enum: ['stay', 'exit'] },
  'worker.startTimeoutS': { default: 90, min: 30, max: 600 },
  'worker.window': { default: '', string: true, noChars: ';' }, // '' means ghorc-<rh>
  // M-D2: kept for good. It acts only as the tie-break between hc and herdr when both verify and host.prefer is auto;
  // a host.prefer other than auto always wins. (Its default 'hc' must never override host.prefer = auto otherwise.)
  'backend.prefer': { default: 'hc', enum: ['hc', 'herdr'], alias: 'host.prefer' },
};
const CONFIG_KEYS = Object.keys(CONFIG);
const NON_FATAL_PREFIXES = ['host.', 'worker.fileModeEnd', 'worker.startTimeoutS', 'worker.window'];
const WINDOW_DEFAULT = 'ghorc-<rh>';

// ---------------------------------------------------------------------------------------------------------------------
// Output formats of worker.cjs (stdout). Worker-supplied text is always a JSON string after a fixed key (B-27), C0/ESC
// stripped by cleanText. Errors go to stderr as one line `worker.cjs: <code>: <text>` with EXIT_FOR_ERROR[code].
const OUTPUT = {
  workerLine: '<name> <state> u8=<u8> ts=<ms>[ quiet=<s>][ result=<json>][ waiting_for=<json>][ detail=<json>]',
  spawned: ['spawned <name> u8=<u8> host=<id> mode=<mode> title=<json>', 'report: <abs path>', 'after: <ms>'],
  spawnedFileNote: 'note: file mode: tell the owner the tab title <json>; nothing is typed there',
  sent: 'sent <name> after=<ms>',
  closed: 'closed <name>',
  cancelled: 'cancelled <name> <soft|hard>',
  resumed: ['resumed <name> u8=<u8>', 'after: <ms>'],
  adopted: 'adopted <name>',
  host: ['host: <id> (<mode>, <verified|weak>)', 'reason: <text>', 'caps: <comma list or ->', 'version: <text or ->', 'live-check: <verified|weak|unverified>'],
  listLine: '<name> <state> host=<id> u8=<u8> lead=<mine|other|orphan>',
  readPrefix: '| ', // every screen line printed by `read`; file mode prints `last_message: <json>` instead
  error: 'worker.cjs: <code>: <text>',
};

// ---------------------------------------------------------------------------------------------------------------------
// Pure helpers
const u8 = (uuid) => String(uuid).slice(0, 8);
const isName = (s) => typeof s === 'string' && NAME_RE.test(s);
const isUuid = (s) => typeof s === 'string' && UUID_RE.test(s);
// fileName('reg', U) -> '<U>.reg.json'; fileName('pidmap', 1234) -> 'pid-1234.json'; fileName('spawnlock', rh)
function fileName(kind, id) {
  const t = FILES[kind];
  if (!t) throw new Error(`unknown file kind ${kind}`);
  return t.replace('<U>', id).replace('<u8>', u8(id)).replace('<PID>', id).replace('<rh>', id);
}
// H2 / B-27: drop C0 controls except LF and TAB, every ESC (C0 0x1b) and DEL, the C1 range; cap to max characters.
// oneLine: LF and TAB become a space too.
function cleanText(s, max = Infinity, oneLine = false) {
  let t = String(s == null ? '' : s).replace(/[\0-\x08\x0b-\x1f\x7f-\x9f]/g, '');
  if (oneLine) t = t.replace(/[\n\t]+/g, ' ');
  return t.length > max ? t.slice(0, max) : t;
}
// An Error carrying one of ERROR_CODES in .code (adapters throw hostError('unsupported', ...)).
function hostError(code, message) {
  if (!ERRORS[code]) throw new Error(`unknown error code ${code}`);
  const e = new Error(message || ERRORS[code]);
  e.code = code;
  e.ghorc = true;
  return e;
}
const isHostError = (e) => Boolean(e && e.ghorc === true && ERRORS[e.code]);

// The one runner every adapter uses for host CLIs (H1): execFileSync(program, argv, {shell:false, windowsHide:true,
// timeout}). spec: [program, ...fixed args] (backend.binSpec form). opts: { timeoutMs, input (stdin text), exec (test
// seam, execFileSync's signature), connectError (RegExp on stdout+stderr: retry once after TIMING.connectRetryMs, then
// host-unresponsive), cwd, env }. Returns { stdout, stderr, status } for any exit status (the adapter judges it).
// Throws hostError: host-missing (ENOENT), host-unresponsive (timeout, signal, or connect error twice).
function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function hostRun(spec, args, opts = {}) {
  const run = opts.exec || execFileSync;
  const timeout = Number((opts.env || process.env)[ENV.toolTimeout]) || opts.timeoutMs || TIMING.hostListMs;
  const once = () => {
    try {
      const out = run(spec[0], [...spec.slice(1), ...args], {
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout,
        input: opts.input === undefined ? '' : String(opts.input),
        stdio: ['pipe', 'pipe', 'pipe'],
        cwd: opts.cwd,
        env: opts.env,
      });
      return { stdout: String(out == null ? '' : out), stderr: '', status: 0 };
    } catch (e) {
      if (e && e.code === 'ENOENT') throw hostError('host-missing', `${spec[0]} is not installed`);
      if (e && typeof e.status === 'number') return { stdout: String(e.stdout || ''), stderr: String(e.stderr || ''), status: e.status };
      throw hostError('host-unresponsive', `${spec[0]} ${args[0] || ''}: ${cleanText(e && e.message, LIMITS.reasonChars, true)}`);
    }
  };
  let r = once();
  if (opts.connectError && opts.connectError.test(`${r.stdout}\n${r.stderr}`)) {
    sleepMs(TIMING.connectRetryMs);
    r = once();
    if (opts.connectError.test(`${r.stdout}\n${r.stderr}`)) {
      throw hostError('host-unresponsive', `${spec[0]}: ${cleanText(r.stderr || r.stdout, LIMITS.reasonChars, true)}`);
    }
  }
  return r;
}

// ---------------------------------------------------------------------------------------------------------------------
// API: the documented signatures of the modules other packages write. Strings, binding. "->" is the return value;
// "throws X" means hostError(X). Every function that touches disk never throws unless it says so.
const API = {
  // ---- scripts/lib/workers.cjs (M1) ----------------------------------------------------------------------------------
  workers: {
    dir: 'dir() -> string: path.join(tmp.tmpDir(), WORKERS_DIR)',
    ensureDir: 'ensureDir() -> string | null: W made 0700 (tmp.privateReady); null when it is not private',
    paths: 'paths(uuid) -> { reg, lead, status, launch, ended, stop, sendlock, launcher }: absolute paths of FILES',
    pidMapPath: 'pidMapPath(pid) -> string',
    spawnLockPath: 'spawnLockPath(root) -> string: spawn-<rootHash(root)>.lock in W',
    newUuid: 'newUuid() -> string: crypto.randomUUID()',
    readJson: 'readJson(file) -> object | null: readFileSync only; a parse error is retried TIMING.jsonRetries times at TIMING.jsonRetryMs; v !== 1 -> null',
    writeJson: 'writeJson(file, obj) -> boolean: v:1 added, keys in the FIELDS order, tmp.atomicWrite (rename retry X18); false on failure',
    writeRegistration: 'writeRegistration(reg) -> boolean: REG_FIELDS; refuses (false) a reg without uuid/name/root',
    readRegistration: 'readRegistration(uuid) -> REG | null',
    updateRegistration: 'updateRegistration(uuid, patch) -> REG | null: merge and rewrite',
    listRegistrations: 'listRegistrations({ root?, leadSession?, leadPid?, name? }) -> REG[]: newest spawned_at first; root compared canonically; leadSession OR leadPid matches (6e scope)',
    findByName: 'findByName(root, name) -> REG | null: the newest registration of that name in that root',
    writeLead: 'writeLead(uuid, patch) -> boolean: merge into U.lead.json (LEAD_FIELDS)',
    readLead: 'readLead(uuid) -> LEAD | null',
    readStatus: 'readStatus(uuid) -> STATUS | null',
    setState: 'setState(uuid, state, fields = {}, now = Date.now()) -> STATUS | null: merges fields onto the current status, sets state, ts, event (fields.event, default "lead"), name and uuid from the registration; warnings capped at LIMITS.warnings, last_message by cleanText(LIMITS.lastMessage); null when there is no registration or the write fails',
    readLaunch: 'readLaunch(uuid) -> LAUNCH | null',
    readEnded: 'readEnded(uuid) -> ENDED | null',
    writeStop: 'writeStop(uuid, reason, now = Date.now()) -> boolean',
    readStop: 'readStop(uuid) -> STOP | null',
    writePidMap: 'writePidMap(pid, { uuid, session_id }) -> boolean',
    readPidMap: 'readPidMap(pid) -> PIDMAP | null',
    lookup: 'lookup({ sessionId, claudePid, env = process.env }) -> { uuid, reg } | null: A-01 chain: a registration whose status.session_id or reg uuid equals sessionId -> pid-<claudePid>.json -> env.GHORC_WORKER_UUID; none -> null. Cheap: one existsSync when W is absent',
    claudePid: 'claudePid({ env = process.env, startPid = process.ppid, exec }) -> integer | null: env.CLAUDE_PID, else the nearest ancestor whose image is claude* or node* with the Claude Code entry in its command line (H6 / L-P1); null when not found',
    processId: 'processId(pid, { platform = process.platform, exec }) -> PID_ID | null: win32 one CIM call (Get-CimInstance Win32_Process, CreationDate, ExecutablePath), linux /proc/<pid>/stat field 22, darwin ps -o lstart=,comm=',
    sameProcess: 'sameProcess(pidId, opts) -> true | false | null: processId(pidId.pid) has the same image and start; null when it cannot be told (then no kill, no dead verdict: H6)',
    pidAlive: 'pidAlive(pid) -> boolean: process.kill(pid, 0) (EPERM counts as alive)',
    isTerminal: 'isTerminal(state) -> boolean: FINAL_STATES',
    ignoreEvent: 'ignoreEvent(status, now = Date.now()) -> boolean: B-28: status.state in STORED_TERMINAL and now - status.ts > TIMING.terminalIgnoreMs',
    freshResult: 'freshResult(reg) -> { line, mtimeMs } | null: the last non-empty line of reg.report in the result form of tabs.cjs (DONE/BLOCKED/HANDOFF <name>, VERDICT ...), written at or after max(reg.spawned_at, reg.last_send_at)',
    quietFor: 'quietFor(status, now = Date.now()) -> number (ms): now - max(status.ts, transcript mtime)',
    effectiveState: 'effectiveState({ reg, status, launch, ended, now, waitedMs, alive: { claude, launcher } (true|false|null), inHostList (true|false|null), hostDown (boolean), idleMin }) -> one of STATES. Rules in order: status.state in STORED_TERMINAL -> it; hostDown -> host-gone; no status: ended or waitedMs > reg.start_s*1000 -> never_started, launch -> launched, else spawned; alive.claude === false and alive.launcher !== true -> dead; full mode, inHostList === false and (alive.claude === false or quietFor > idleMin) and no freshResult -> gone; else status.state. Pure',
    liveCount: 'liveCount({ root, leadSession, leadPid }) -> integer: registrations of this lead whose effective state (without host calls) is in LIVE_STATES (B-13)',
    promptHash: 'promptHash(text) -> string: sha1 hex of the first LIMITS.promptHashChars characters',
    acquireLock: 'acquireLock(file, timeoutMs) -> boolean: writes LOCK_FIELDS with O_EXCL; takes over a stale lock (holder dead, or older than TIMING.lockStaleFactor x timeoutMs)',
    releaseLock: 'releaseLock(file) -> void: removes it only when it holds this pid',
    prune: 'prune(now = Date.now()) -> integer: removes files in W older than 7 days whose registration is final or missing; never a link',
  },
  // ---- scripts/lib/tmp.cjs (M1, X18) ---------------------------------------------------------------------------------
  tmp: {
    atomicWrite: 'atomicWrite(file, data) -> void: unchanged signature; the rename is retried after TIMING.renameRetryMs on RENAME_RETRY_CODES; the last failure throws as before',
  },
  // ---- scripts/lib/hosts/index.cjs (M7) ------------------------------------------------------------------------------
  hostsIndex: {
    ids: 'ids: HOST_IDS',
    get: 'get(id) -> ADAPTER: require(ADAPTER_MODULE[id]).adapters[id]; throws unsupported for an unknown id',
    detect: 'detect({ env = process.env, session, cwd, cfg, exec, noCache }) -> DETECT answer (DETECT_FIELDS). Order of design 4 with DETECT_FULL_ORDER / DETECT_FILE_ORDER; host.disabled skipped; host.prefer non-auto tried first (warn and fall through on failure); unverified hosts (HOST_LIVE_CHECK) only when named by host.prefer; X1: with herdr and hc markers both set, herdr wins only on the session proof, else backend.prefer breaks the tie. Only the verdict is cached (HOST_CACHE_FILE, TIMING.verdictCacheMs); any adapter error drops the cache. Never throws',
    clearCache: 'clearCache(session) -> void',
    prefer: 'prefer(cfg) -> { prefer: HOST_IDS | "auto", disabled: string[], tie: "hc" | "herdr" }: host.prefer, host.disabled, backend.prefer as the hc/herdr tie-break (M-D2)',
    remote: 'remote(env = process.env) -> string | null: why file mode is refused here (REMOTE_ENV, REMOTE_FILES, VS Code remote, WSL lead to a Windows terminal), or null',
  },
  // ---- scripts/lib/backend.cjs, scripts/backend.cjs (M7) -------------------------------------------------------------
  backend: {
    keep: 'every current export keeps its name and signature (detect, runTool, binSpec, hcSpec, herdrSpec, terminalIsLead, ...); detect delegates to hosts/index.cjs and still answers { backend: "hc" | "herdr" | "none", ... } for its callers',
  },
  // ---- adapter interface: scripts/lib/hosts/{herdr,hc,tmux,wezterm,wt,warp,none}.cjs (M4, M5, M6) ---------------------
  adapter: {
    shape: 'module.exports = { adapters: { <id>: ADAPTER } }; ADAPTER = { id, mode, sendSubmits (boolean), markers, verify, version, spawn, sendText, sendEnter, read, list, close, hostStatus? }. A verb not in HOST_CAPS[id] throws unsupported. Every host call goes through contract.hostRun (H1); text to a host goes through cleanText (H2), on stdin where the host allows',
    ctx: 'CTX = { env, session, root, cwd, platform, exec (test seam passed to hostRun), timeoutMs?, window (wt window name), warpChannel }',
    markers: 'markers(env) -> string | null: the env markers that point at this host (design 3), e.g. "HERDR_ENV=1"; null when none. Never selects a host alone',
    verify: 'verify(ctx) -> { ok: boolean, strength: "proof" | "weak", reason: string }: the lead-in-host proof of design 3/4. Never throws',
    version: 'version(ctx) -> string | null. Never throws',
    spawn: 'spawn(ctx, SPEC) -> { ref: string, title: string, pane_pid: integer | null }; throws host-unresponsive, host-missing, host-error, bad-path. SPEC = { uuid, name, role, cwd (where claude runs), tabCwd (W for LAUNCHER_HOSTS, else cwd), title, argv (reg.claude_argv; DIRECT_HOSTS run it), launcher (absolute l-<u8>.cjs path; LAUNCHER_HOSTS run `node <launcher>`, the only fixed string in wtcli -c and warp commands, H1), env: { GHORC_ROLE, GHORC_WORKER_UUID, GHORC_TMP }, outliveParent (hc: always true for role lead), beforeStart?(pane) (herdr: called once, after the pane exists and before claude starts in it; never throws) }',
    sendText: 'sendText(ctx, ref, text) -> void: one line, already checked against LIMITS.sendChars; throws unsupported (file mode), host-*',
    sendEnter: 'sendEnter(ctx, ref) -> void: throws unsupported where sendSubmits or file mode',
    read: 'read(ctx, ref, lines = LIMITS.readLines) -> string: the screen tail, cleanText applied; throws unsupported (file mode)',
    list: 'list(ctx) -> ROW[]; ROW = { ref, name, state ("working" | "blocked" | "idle" | "done" | "unknown"), pid (integer | null), cwd (string | null), session (string | null), dead (boolean) }. herdr re-resolves a ref by session (A-02)',
    close: 'close(ctx, ref) -> void: refuses own-pane (B-18); throws unsupported (file mode)',
    hostStatus: 'hostStatus(ctx, ref) -> "working" | "blocked" | "idle" | "done" | "unknown" (optional; HOST_CAPS)',
  },
  // ---- scripts/lib/claude-argv.cjs (M3) ------------------------------------------------------------------------------
  claudeArgv: {
    resolve: 'resolve({ env = process.env, platform = process.platform, which }) -> { argv: string[], via: "native" | "shim" | "env" }: H4, per spawn: GHORC_CLAUDE_BIN (binSpec form) -> via env; claude(.exe) on PATH -> native; an npm claude.cmd shim is read and becomes [node.exe, <cli.js>] -> via shim; throws claude-not-found when that fails',
    build: 'build({ base (resolve().argv), uuid, name, model, effort, permArgs (worker.permissionArgs, or handoff.candidatePermissionArgs for role lead), profileWords (profile.claudeWords or []), prompt, resume (boolean) }) -> string[]: [...base, "--session-id", uuid | "--resume", uuid, "-n", name, "--model", model, "--effort", effort, ...profileWords, ...permArgs, prompt]',
  },
  // ---- scripts/launch.cjs (M3) ---------------------------------------------------------------------------------------
  launch: {
    entry: 'module.exports = function launch(uuid): reads the registration (missing -> exit LAUNCH_EXIT.NO_REGISTRATION); removes LAUNCHER_UNSET and every LAUNCHER_UNSET_PREFIX name; sets GHORC_ROLE, GHORC_WORKER_UUID, GHORC_TMP; writes U.launch.json; spawns reg.claude_argv with cwd = reg.cwd, stdio inherit, ignoring SIGINT itself; on a file-mode host with reg.fileModeEnd "exit": ends the claude tree once status is done after the settle with no UserPromptSubmit after it (T1); writes U.ended.json; exits LAUNCH_EXIT.DONE when the state is done, else claude\'s code',
  },
  // ---- scripts/worker-status.cjs (M2) and the folded steps --------------------------------------------------------
  hooks: {
    workerStatus: 'scripts/worker-status.cjs: hook on WORKER_STATUS_EVENTS; reads stdin JSON, workers.lookup, workers.setState per design 6b; prints nothing, exits 0 always',
    contextGuard: 'context-guard.cjs: status step is the first statement of run(), own try/catch: UserPromptSubmit -> working (prompt_count + 1, last_prompt_hash); PreToolUse -> working only from RESUME_TO_WORKING, blocked on BLOCKING_TOOLS, cancel deny while U.stop exists (all tools except Write/Edit of reg.report); Stop -> done (freshResult) / idle-bg (non-empty background_tasks) / idle. Output merged into context-guard\'s one JSON',
    sessionStart: 'session-start.cjs: starting (source clear -> idle, detail "cleared"), claude_pid, session_id, transcript, pid map; no new output line',
    ledgerEnd: 'ledger.cjs end: exited',
    lookupFirst: 'every status step starts with workers.lookup; null -> return at once; subagent events (agent_id) change state only for blocked events (P-F13); workers.ignoreEvent -> return',
  },
  // ---- scripts/worker.cjs (M3) ---------------------------------------------------------------------------------------
  // Common options: --session <id> (lead session; default env CLAUDE_CODE_SESSION_ID), --root <dir> (default the project
  // root of the cwd), --json (host, status, list: one JSON object instead of lines). Unknown option -> bad-args.
  // Errors: stderr OUTPUT.error, exit EXIT_FOR_ERROR[code]. Every verb exits EXIT.OK on success.
  cli: {
    host: 'host [--json] -> OUTPUT.host lines (detect answer + HOST_LIVE_CHECK). Exit 0 (none is an answer)',
    spawn: 'spawn --name <n> --model <m> --effort <e> (--cwd <dir> | --clone <C>) --brief <file> [--profile] [--role worker|lead] [--host <id>] -> OUTPUT.spawned (+ spawnedFileNote in file mode). Checks: NAME_RE and tabs.parseName role; name-taken; capacity; start-failures; profile-required / profile-off / profile-refused (G-a: the profile words come from profile.claudeWords and profile.envWords, never from the command line); --clone needs --profile, cwd = C (G-b); brief rule (PROFILED_BRIEF with --profile); bad-path (H3, launchPrompt). Permission args come from config, never typed. Writes reg (report by reportPathFor), l-<u8>.cjs for LAUNCHER_HOSTS, then adapter.spawn, then U.lead.json. Exit 0 / 1 / 2',
    wait: 'wait (<name>... | --mine) [--until <states, comma list of STATES>] [--after <ms>] [--timeout <ms>] -> one OUTPUT.workerLine per worker (every worker of this lead with --mine), when ANY named worker reaches an --until state with ts > after (done/idle only after the settle). Default --until WAIT_DEFAULT_UNTIL, --timeout TIMING.waitDefaultTimeoutMs. Exit 0; EXIT.TIMEOUT (lines still printed); 2 not-found / bad-args',
    status: 'status [<name>...] [--all] [--json] -> one OUTPUT.workerLine per registration of this lead (--all: every registration of this root). Exit 0; 2 not-found',
    send: 'send <name> <one line> -> OUTPUT.sent. H8-H12: refuses unsupported (file mode), blocked, not-idle, too-long, busy; hash confirm (H11), one Enter retry, never a resend -> submit-not-observed (exit 1) with a screen excerpt on stderr; updates reg.last_send_at. Exit 0 / 1 / 2',
    read: 'read <name> [--lines N] -> screen lines prefixed OUTPUT.readPrefix (full mode), or `last_message: <json>` (file mode). Exit 0',
    close: 'close <name> [--force] -> OUTPUT.closed. Full mode: adapter.close of the re-validated ref, then state closed; file mode: exit end -> nothing to close, stay -> the owner line; refuses owner-prompt without --force, own-pane. Exit 0 / 1 / 2',
    cancel: 'cancel <name> [--hard] [--reason <text>] -> OUTPUT.cancelled. Soft: U.stop; hard (after TIMING.hardCancelAfterMs or --hard on the owner\'s word): host close (full) or launcher tree kill (file), only after sameProcess === true (H6); state cancelled; then lists processes with a cwd inside the worktree, no kill. Exit 0 / 1 / 2',
    resume: 'resume <name> -> OUTPUT.resumed. Refuses live-pid; removes U.json, U.stop, U.launch.json, U.ended.json; sets spawned_at = last_send_at = now; spawns claude --resume U through the same adapter. Exit 0 / 1 / 2',
    adopt: 'adopt (<name> | --all) -> OUTPUT.adopted per worker: rewrites lead_session and lead_pid of registrations in this root whose lead pid is dead (B-16). Exit 0; 2 not-found / not-mine (lead still alive)',
    list: 'list [--all] [--json] -> OUTPUT.listLine per registration in this root (--all: every root). Exit 0',
  },
};

module.exports = deepFreeze({
  V,
  STATES,
  HOOK_STATES,
  LEAD_STATES,
  DERIVED_STATES,
  STORED_TERMINAL,
  FINAL_STATES,
  LIVE_STATES,
  SETTLE_STATES,
  WAIT_DEFAULT_UNTIL,
  RESUME_TO_WORKING,
  BLOCKING_TOOLS,
  FLAG_RULES,
  WORKERS_DIR,
  FILES,
  LAUNCHER_SOURCE,
  HOST_CACHE_FILE,
  REG_FIELDS,
  LEAD_FIELDS,
  PID_ID_FIELDS,
  STATUS_FIELDS,
  LAUNCH_FIELDS,
  ENDED_FIELDS,
  STOP_FIELDS,
  PIDMAP_FIELDS,
  LOCK_FIELDS,
  EVENTS,
  WORKER_STATUS_EVENTS,
  BLOCKED_NOTIFICATIONS,
  IDLE_NOTIFICATIONS,
  NAME_RE,
  UUID_RE,
  ROLES,
  PATH_BAD_ALL,
  PATH_BAD_TMUX_TAIL,
  PATH_BAD_WT,
  REPORT_RULE,
  PROFILED_BRIEF,
  PROMPT_TEMPLATE,
  HOST_IDS,
  MODES,
  HOST_MODE,
  ADAPTER_MODULE,
  LAUNCHER_HOSTS,
  DIRECT_HOSTS,
  CAPS,
  HOST_CAPS,
  SEND_SUBMITS,
  HOST_LIVE_CHECK,
  DETECT_FULL_ORDER,
  DETECT_FILE_ORDER,
  REMOTE_ENV,
  REMOTE_FILES,
  DETECT_FIELDS,
  BIN_ENV,
  DEFAULT_BIN,
  WARP_OPENER,
  WARP_CHANNELS,
  WARP_SCHEME,
  ENV,
  LAUNCHER_UNSET,
  LAUNCHER_UNSET_PREFIX,
  FAKE,
  VERBS,
  LEAD_ONLY_VERBS,
  EXIT,
  LAUNCH_EXIT,
  ERRORS,
  ERROR_CODES,
  EXIT_FOR_ERROR,
  LIMITS,
  TIMING,
  RENAME_RETRY_CODES,
  WARP_EXTRA_START_S,
  CONFIG,
  CONFIG_KEYS,
  NON_FATAL_PREFIXES,
  WINDOW_DEFAULT,
  OUTPUT,
  API,
  u8,
  isName,
  isUuid,
  fileName,
  reportPathFor,
  launchPrompt,
  cleanText,
  hostError,
  isHostError,
  hostRun,
});
