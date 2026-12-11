'use strict';
// Command matching for the heavy-check guard.
// A command is cut into segments on && || ; | & newline ( ) { } $( and backticks (quoted strings are blanked first, but
// the quoted argument of a shell wrapper such as bash -c / cmd /c / powershell -Command is inlined, and $(...) or
// backtick substitutions inside double quotes are kept). A pattern must match at the start of a segment, after optional
// env assignments (FOO=bar), shell wrappers (cmd /c, bash -c, powershell -Command, call, &) and an optional
// `npm run` / `npx` prefix; npm global options (--prefix x, -C x, -w x, --silent) are dropped and run-script reads as run.
// Bash heredoc bodies (<<EOF ... EOF) are not commands and are removed first (an unterminated one is kept). For the
// PowerShell tool and powershell/pwsh wrappers the command is also read with PowerShell quoting (backtick escapes, a
// backslash is plain text, the -Command argument runs to the last quote); a segment found either way counts.
// extraTexts() adds more readings of the same command (line continuations, quotes and escapes dropped, a quoted program in
// command position, scripts sent to a shell on stdin, -EncodedCommand); their segments are only added to the plain ones.
const { LEAD_ONLY_VERBS, WORKERS_DIR } = require('./hosts/contract.cjs');

// Subagent-only denies, built in (not from config).
// herdr: starting an agent, and every way to put text or keys into another pane (the lead's prompt channel).
// An option word is written -[\w-]+ everywhere below (not --?[\w-]+, which reads a leading -- two ways and backtracks
// exponentially over a run of options).
const HERDR = String.raw`^\s*(?:\S*[\\/])?herdr(?:\.exe)?(?:\s+-[\w-]+(?:=\S+)?)*\s+`;
// hc (herdr-app): run and exec start programs and agents, keys and interrupt drive another terminal. `hc send` is not in
// the list: it is the report channel of a worker to its parent, so heavy-check-guard.cjs judges it by its target
// (hcSendTargets below).
const HC = String.raw`^\s*(?:\S*[\\/])?hc(?:\.exe)?(?:\s+-[\w-]+(?:=\S+)?)*\s+`;
// 0.21.0: the same for the other terminal hosts (tmux, WezTerm, Windows Terminal, Warp) and for worker.cjs, whose lead-only verbs
// (contract LEAD_ONLY_VERBS) a subagent or worker never runs. Written as words after the program name; canonical() moves the verb
// up front when a global option sits in between (tmux -L sock send-keys, wezterm cli --prefer-mux spawn, wt -w 0 nt).
const prog = (name) => String.raw`^\s*(?:\S*[\\/])?${name}(?:\.exe)?(?:\s+-[\w-]+(?:=\S+)?)*\s+`;
const TMUX = prog('tmux');
const WEZTERM = prog('wezterm');
const WTCLI = prog('wtcli');
const WT = prog('wt');
const WORKER_VERBS = LEAD_ONLY_VERBS.join('|');
// where the lead's worker files live: <tmp>/workers/ (the contract's WORKERS_DIR). The default tmp dir is ghorc-<user>, so that
// name is recognised in any spelling; an explicit GHORC_TMP is matched literally, with either slash.
const sepRe = (p) => String(p).replace(/[.*+?^${}()|[\]\\\/]/g, (ch) => (ch === '\\' || ch === '/' ? String.raw`[\\/]` : `\\${ch}`));
function workersPathSource() {
  const parts = [String.raw`ghorc-[\w.-]+[\\/]${WORKERS_DIR}[\\/]`, String.raw`\$\{?GHORC_TMP\}?["']?[\\/]${WORKERS_DIR}[\\/]`];
  try {
    const t = require('./tmp.cjs').tmpDir();
    if (t) parts.push(`${sepRe(String(t).replace(/[\\/]+$/, ''))}[\\\\/]${WORKERS_DIR}[\\\\/]`);
  } catch {
    /* the default spelling above stands */
  }
  return parts.join('|');
}
const WORKERS_PATH = new RegExp(workersPathSource(), 'i');
const BUILTIN_SUBAGENT_DENY = [
  /^\s*claude\b.*\s(?:-p|--print)\b/i,
  // herdr tab create (X14): a worker has no business opening tabs
  new RegExp(`${HERDR}(?:agent\\s+(?:start|prompt|send-keys)|pane\\s+(?:run|send-keys|send-text)|tab\\s+create)\\b`, 'i'),
  new RegExp(`${HC}(?:run|exec|keys|interrupt)\\b`, 'i'),
  new RegExp(`${TMUX}(?:send-keys|send|paste-buffer|pasteb|new-window|neww|split-window|splitw|new-session|new|kill-pane|killp)\\b`, 'i'),
  new RegExp(`${WEZTERM}cli\\s+(?:send-text|spawn|split-pane|kill-pane)\\b`, 'i'),
  new RegExp(`${WTCLI}(?:new-tab|send-keys|kill-pane)\\b`, 'i'),
  new RegExp(`${WT}(?:new-tab|nt|split-pane|sp)\\b`, 'i'),
  // a Warp URI (warp:// or warppreview://) anywhere in the segment; a quoted one is unquoted first (see segments)
  /^.*\bwarp(?:preview)?:\/\//i,
  // node .../worker.cjs <lead-only verb>; a quoted path to worker.cjs is unquoted first (see segments)
  new RegExp(String.raw`^(?:node(?:\.exe)?\s+(?:-[\w-]+(?:=\S+)?\s+)*)?(?:\S*[\\/])?worker\.cjs(?:\s+--(?:session|root)(?:=|\s+)\S+)*\s+(?:${WORKER_VERBS})(?=\s|$)`, 'i'),
  // a write into <tmp>/workers/ by redirection or a file command (B-18); Write and Edit are judged by inWorkersDir()
  new RegExp(String.raw`^.*(?:\d*>>?\s*|\btee\b(?:\s+-\w+)*\s+)["']?\S*?(?:${workersPathSource()})`, 'i'),
  new RegExp(String.raw`^(?:cp|mv|rm|touch|ln|install|Set-Content|Add-Content|Out-File|Clear-Content|Remove-Item|Copy-Item|Move-Item|New-Item)\b.*(?:${workersPathSource()})`, 'i'),
];
// F6: the quoted spellings (Out-File "$env:GHORC_TMP\workers\x", > "${GHORC_TMP}/workers/x") are blanked or split by segments(), so
// the raw command text is read once more with one pattern: a write verb or redirection, then a path into <tmp>/workers/.
const RAW_WORKERS_WRITE = new RegExp(
  String.raw`(?:\d*>>?\s*|\btee\b(?:\s+-\w+)*\s+|\b(?:cp|mv|rm|touch|ln|install|Set-Content|Add-Content|Out-File|Clear-Content|Remove-Item|Copy-Item|Move-Item|New-Item)\b[^|;&\n]*?)["']?[^\s"'|;&]*?(?:${workersPathSource()}|\$\{?env:GHORC_TMP\}?["']?[\\/]${WORKERS_DIR}[\\/])`,
  'i',
);
// hc and herdr have global options that take a value (--on <machine>, --via ..., --session x), so a regex cannot tell where
// the subcommand starts. canonical() therefore reads the segment as words: the first dangerous verb (hc) or verb pair
// (herdr agent start, ...) anywhere after the program name - else, for hc, the first send - is moved right behind the
// program name, and the patterns above and below are tried against that form too.
const HC_PROGRAM = /^(?:\S*[\\/])?hc(?:\.exe)?$/i;
const HERDR_PROGRAM = /^(?:\S*[\\/])?herdr(?:\.exe)?$/i;
const HC_DANGEROUS = new Set(['run', 'exec', 'keys', 'interrupt']);
const HERDR_DANGEROUS = { agent: new Set(['start', 'prompt', 'send-keys']), pane: new Set(['run', 'send-keys', 'send-text']), tab: new Set(['create']) };
// tmux, wezterm cli, wtcli and wt(.exe): the first dangerous verb anywhere after the program name (wezterm: after `cli`).
const TMUX_PROGRAM = /^(?:\S*[\\/])?tmux(?:\.exe)?$/i;
const WEZTERM_PROGRAM = /^(?:\S*[\\/])?wezterm(?:\.exe)?$/i;
const WTCLI_PROGRAM = /^(?:\S*[\\/])?wtcli(?:\.exe)?$/i;
const WT_PROGRAM = /^(?:\S*[\\/])?wt(?:\.exe)?$/i;
const TMUX_DANGEROUS = new Set(['send-keys', 'send', 'paste-buffer', 'pasteb', 'new-window', 'neww', 'split-window', 'splitw', 'new-session', 'new', 'kill-pane', 'killp']);
const WEZTERM_DANGEROUS = new Set(['send-text', 'spawn', 'split-pane', 'kill-pane']);
const WTCLI_DANGEROUS = new Set(['new-tab', 'send-keys', 'kill-pane']);
const WT_DANGEROUS = new Set(['new-tab', 'nt', 'split-pane', 'sp']);
function canonical(v) {
  const words = v.trim().split(/\s+/);
  const low = words.slice(1).map((w) => w.toLowerCase());
  let i = -1;
  if (HC_PROGRAM.test(words[0])) {
    i = low.findIndex((w) => HC_DANGEROUS.has(w));
    if (i < 0) i = low.indexOf('send');
  } else if (HERDR_PROGRAM.test(words[0])) {
    i = low.findIndex((w, k) => HERDR_DANGEROUS[w] instanceof Set && HERDR_DANGEROUS[w].has(low[k + 1]));
  } else if (TMUX_PROGRAM.test(words[0])) {
    i = low.findIndex((w) => TMUX_DANGEROUS.has(w));
  } else if (WTCLI_PROGRAM.test(words[0])) {
    i = low.findIndex((w) => WTCLI_DANGEROUS.has(w));
  } else if (WT_PROGRAM.test(words[0])) {
    i = low.findIndex((w) => WT_DANGEROUS.has(w));
  } else if (WEZTERM_PROGRAM.test(words[0])) {
    const c = low.indexOf('cli');
    const j = c < 0 ? -1 : low.findIndex((w, k) => k > c && WEZTERM_DANGEROUS.has(w));
    return j < 0 ? null : [words[0], 'cli', ...words.slice(1 + j)].join(' ');
  } else return null;
  return i < 0 ? null : [words[0], ...words.slice(1 + i)].join(' ');
}
const HC_SEND = new RegExp(`${HC}send\\b`, 'i');
// `hc send [--force|--json|--wait|--if S|--timeout N] <target> <text>`: the target is the first word that is not an option.
const HC_SEND_TARGET = new RegExp(`${HC}send((?:\\s+(?:--(?:if|timeout)\\s+\\S+|--[\\w-]+))*)\\s+(\\S+)`, 'i');

// The one command form the interlocutor role may use (heavy-check-guard.cjs): a single herdr pane run|send-keys|send-text call.
// Strict on purpose and read with the quoting of its own shell: anything that could run a second command or write a file answers
// false. Outside quotes: ; & | < > ( ) { } # backtick, a line break, bash $'...', a PowerShell here-string or --%. Inside double
// quotes: $( and, in bash, a backtick or a function substitution. An unfinished quote is false too.
const PANE_SEND_HEAD = /^[ \t]*herdr[ \t]+pane[ \t]+(?:run|send-keys|send-text)[ \t]/;
function isPaneSend(command, { powershell = false } = {}) {
  const text = String(command).trim();
  if (!PANE_SEND_HEAD.test(text) || (powershell && text.includes('--%'))) return false;
  // PowerShell reads the typographic quotes as quotes too
  const single = powershell ? /['\u2018-\u201b]/ : /'/;
  const double = powershell ? /["\u201c-\u201e]/ : /"/;
  const escape = powershell ? '`' : '\\';
  let open = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1] || '';
    if (open === single) {
      if (single.test(c)) open = null;
    } else if (open === double) {
      if (c === escape) i++;
      else if (c === '$' && next === '(') return false;
      else if (!powershell && (c === '`' || /^\$\{[\s|]/.test(text.slice(i, i + 3)))) return false;
      else if (double.test(c)) open = null;
    } else if (!powershell && c === '\\') {
      i++;
    } else if (/[;&|<>(){}#`\r\n]/.test(c)) {
      return false;
    } else if (powershell ? c === '@' && (single.test(next) || double.test(next)) : c === '$' && next === "'") {
      return false;
    } else if (single.test(c)) {
      open = single;
    } else if (double.test(c)) {
      open = double;
    }
  }
  return open === null;
}

// `herdr agent start` alone: launching a candidate lead or a worker (handoff.pushGuard).
const HERDR_AGENT_START = new RegExp(`${HERDR}agent\\s+start\\b`, 'i');
// The hc form: `hc run` of claude (a quoted prompt is blanked before matching, so only the program name counts).
const HC_AGENT_START = new RegExp(`${HC}run\\b.*\\bclaude(?:\\.exe)?\\b`, 'i');

// Used only while the project config is invalid (the owner's heavyCommands cannot be trusted or read).
const DEFAULT_HEAVY = [
  /^npm\s+(?:run\s+)?test\b/i,
  /^npm\s+run\s+(?:test:\S+|wf:check|e2e)\b/i,
  /^npx\s+(?:playwright|vitest|jest)\b/i,
  /^(?:pytest|py\.test)\b/i,
  /^cargo\s+test\b/i,
  /^go\s+test\b/i,
  /^dotnet\s+test\b/i,
  /^make\s+(?:full|test|check)\b/i,
  /^(?:gradlew?|mvn)\s+(?:test|verify)\b/i,
];

const ENV_PREFIX = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/;
const RUNNER_PREFIX = /^(?:npm\s+run|npx)\s+/i;
// Shell wrappers that run their argument as a command line.
const SHELLS = String.raw`(?:\S*[\\/])?(?:bash|sh|zsh|dash|ksh|cmd|powershell|pwsh)(?:\.exe)?`;
// env with a path (/usr/bin/env, C:\Git\usr\bin\env.exe) and its options: -i, a lone -, --ignore-environment, -u NAME (also in a
// cluster of flags: -iu NAME), --unset NAME, --unset=NAME, -C DIR, --chdir DIR, NAME=value (peel drops those too). A value takes
// the next word only after the letter u, C or a at the END of the word, with no-value flags (i, v, 0) in front of it: an attached
// value (-uDATA, -ua, -Ca) is one word. The regex runs with the i flag, so the letters stay a list of flags, not [A-Za-z0-9]*.
// A lone -- (env -- claude -p hi) ends the options and is peeled too.
// -S with the string attached (env -Shc run ..., env -Snpm test) ends the options: the program starts inside that word.
const ENV_WRAPPER = String.raw`(?:\S*[\\/])?env(?:\.exe)?\s+(?:(?:-[iv0]*[uCa]\s+\S+|-(?![iv0]*S\S)\w*|--(?:unset|chdir|argv0)\s+\S+|--(?=\s)|--[\w-]+(?:=\S*)?|[A-Za-z_][A-Za-z0-9_]*=\S*)\s+)*(?:-[iv0]*S(?=\S))?`;
// xargs and its options; the ones that take a separate value are listed (-I x, -n 1, -P 4, -s n, -E x, -d x, -a f, -L n).
const XARGS_WRAPPER = String.raw`(?:\S*[\\/])?xargs(?:\.exe)?\s+(?:(?:-[InPsEdaLJ]\s*\S+|--[\w-]+(?:=\S+)?|-\w+)\s+)*`;
const WRAPPER_PREFIX = new RegExp(
  String.raw`^(?:${SHELLS}(?:\s+(?:[-/][\w:-]+|\w+))*?\s+(?:-[A-Za-z]*c|/[ckr]|-command)\s+|call\s+|time\s+|exec\s+|${ENV_WRAPPER}|command\s+|nohup\s+)`,
  'i',
);
// The slot wrapper runs its command after `--`. A quoted path to heavy-slot.cjs is unquoted first (see segments); a quoted
// label is blanked to "". Options: --label x, --label=x, --label "x y", --label (no value).
// xargs and the wrappers below are peeled only in an extra form: a pattern on xargs itself (^xargs) keeps matching the unpeeled segment.
// The same for the other wrappers that only run their argument (E408, closes the open forms of E402#1). Each takes its own
// options, the ones with a separate value listed: timeout [-k D] [-s SIG] DURATION, nice [-n N], stdbuf -oL, sudo [-u U],
// setsid [-w], cmd /c start ["title"] [/b]. `timeout -k 1 5 herdr pane run ...` is peeled down to the herdr command.
const WRAPPER_PATH = String.raw`(?:\S*[\\/])?`;
// timeout, chroot, flock and script (and the slot wrapper's options) are not regular expressions: see "Heads read word by word".
const NICE_WRAPPER = String.raw`${WRAPPER_PATH}nice(?:\.exe)?\s+(?:(?:-n\s*\S+|--adjustment(?:=|\s+)\S+|--?\d+|--?[A-Za-z][\w-]*)\s+)*`;
const STDBUF_WRAPPER = String.raw`${WRAPPER_PATH}stdbuf(?:\.exe)?\s+(?:(?:-[ioe]\s*\S+|--(?:input|output|error)(?:=|\s+)\S+)\s+)+`;
// sudo's options are case-sensitive (-H and -P take no value, -h and -p do), so it is peeled by its own regex without the i flag.
const SUDO_PREFIX = new RegExp(
  String.raw`^${WRAPPER_PATH}[Ss][Uu][Dd][Oo](?:\.[Ee][Xx][Ee])?\s+(?:(?:-[A-Za-z]*[ughpCDRrTU]\s+\S+|--(?:user|group|host|prompt|chdir|role|type|other-user|close-from)(?:=|\s+)\S+|--?[A-Za-z][\w-]*)\s+)*`,
);
const DOAS_WRAPPER = String.raw`${WRAPPER_PATH}doas(?:\.exe)?\s+(?:(?:-[uC]\s*\S+|-\w+)\s+)*`;
const WATCH_WRAPPER = String.raw`${WRAPPER_PATH}watch(?:\.exe)?\s+(?:(?:-[ni]\s*\S+|--interval(?:=|\s+)\S+|--?[A-Za-z][\w-]*)\s+)*`;
const PARALLEL_WRAPPER = String.raw`${WRAPPER_PATH}parallel(?:\.exe)?\s+(?:(?:-[jnNSalLsmXC]\s+\S+|--(?:jobs|max-args|max-procs|sshlogin|arg-file|delimiter)(?:=|\s+)\S+|--?[A-Za-z][\w-]*(?:=\S+)?)\s+)*`;
const IONICE_WRAPPER = String.raw`${WRAPPER_PATH}ionice(?:\.exe)?\s+(?:(?:-[cn]\s*\S+|--(?:class|classdata)(?:=|\s+)\S+|--?[A-Za-z][\w-]*)\s+)*`;
const CHRT_WRAPPER = String.raw`${WRAPPER_PATH}chrt(?:\.exe)?\s+(?:--?[A-Za-z][\w-]*\s+)*\d+\s+`;
const TASKSET_WRAPPER = String.raw`${WRAPPER_PATH}taskset(?:\.exe)?\s+(?:-[A-Za-z]+\s+)*(?:(?:-c|--cpu-list)\s+\S+|0x[0-9a-f]+|\d[0-9a-f]*)\s+`;
// find ... -exec cmd {} \;  (the braces and ; cut the segment after cmd's arguments)
const FIND_WRAPPER = String.raw`${WRAPPER_PATH}find(?:\.exe)?\s+(?:\S+\s+)*?-(?:exec|execdir|ok|okdir)\s+`;
// PowerShell Invoke-Expression "cmd" / iex "cmd" (the quoted command is inlined, see WRAP_HEAD).
const IEX_HEAD = String.raw`(?:Invoke-Expression|iex|eval)\s+(?:-Command\s+)?`;
const SETSID_WRAPPER = String.raw`${WRAPPER_PATH}setsid(?:\.exe)?\s+(?:(?:-[wcf]+|--(?:wait|ctty|fork))\s+)*`;
const START_WRAPPER = String.raw`start\s+(?:""\s+|"[^"]*"\s+)?(?:\/[A-Za-z]+\s+)*`;
const EXTRA_PREFIX = new RegExp(
  `^(?:${XARGS_WRAPPER}|${NICE_WRAPPER}|${STDBUF_WRAPPER}|${SETSID_WRAPPER}|${START_WRAPPER}|${DOAS_WRAPPER}|${WATCH_WRAPPER}|${PARALLEL_WRAPPER}|${IONICE_WRAPPER}|${CHRT_WRAPPER}|${TASKSET_WRAPPER}|${FIND_WRAPPER}|${IEX_HEAD})`,
  'i',
);
// The head up to `run`; the options of the slot wrapper after it are read word by word (slotEnd).
const SLOT_START = new RegExp(String.raw`^node(?:\.exe)?\s+(?:-[\w-]+(?:=\S+)?\s+)*\S*heavy-slot\.cjs\s+run\s+`, 'i');
// Forms from a real project's classifier (E-gh-heavy): shell flow keywords, a PowerShell assignment target, a redirection or `@` in
// front of the command, wsl, corepack, cross-env, builtin, coproc and a bare powershell/pwsh (`powershell "npm test"` has no
// -Command in Windows PowerShell 5.1). Peeled only in the last form of variants(), so the older forms are unchanged.
const PS_VAR = String.raw`\$(?:\{[^}]*\}|[A-Za-z_][\w:.]*)`;
const EXTRA2_PREFIXES = [
  /^(?:!|if|then|else|elif|while|until|do)\s+/i,
  new RegExp(String.raw`^${PS_VAR}(?:\s*,\s*${PS_VAR})*\s*[-+*/%]?=\s*`),
  /^(?:\d*>>?\s*[^\s&|<>]+\s+|\d*<\s*[^\s&|<>]+\s+)+/,
  /^@+(?=\S)/,
  new RegExp(String.raw`^${WRAPPER_PATH}wsl(?:\.exe)?\s+(?:(?:(?:-[duDU]|--(?:distribution|user|cd))\s+\S+|--?[A-Za-z][\w-]*)\s+)*(?:--\s+)?`, 'i'),
  new RegExp(String.raw`^${WRAPPER_PATH}corepack(?:\.exe)?\s+`, 'i'),
  new RegExp(String.raw`^${WRAPPER_PATH}cross-env(?:\.exe)?\s+(?:--?[\w-]+\s+)*`, 'i'),
  /^(?:builtin|coproc)\s+/i,
  new RegExp(String.raw`^${WRAPPER_PATH}(?:powershell|pwsh)(?:\.exe)?\s+(?:(?:-(?:ExecutionPolicy|ep|WindowStyle|w|InputFormat|OutputFormat|WorkingDirectory|Version|ConfigurationName)\s+\S+|-[A-Za-z]+)\s+)*`, 'i'),
];
// npx [options] runner and npm exec|x [options] [--] runner: the options before the runner are dropped.
const NPX_PREFIX = /^(?:npx|npm\s+(?:exec|x))\s+(?:(?:(?:-p|--package|--prefix|-w|--workspace)(?:=|\s+)\S+|--?[A-Za-z][\w-]*(?:=\S+)?|--(?=\s))\s+)*/i;
// node .../node_modules/vitest/vitest.mjs (or dist/cli.js, .bin/vitest, playwright's cli.js) is the runner itself.
const NODE_RUNNER = /^node(?:\.exe)?\s+(?:-[\w-]+(?:=\S+)?\s+)*(?:\S*[\\/])?node_modules[\\/](?:\.bin[\\/](vitest|playwright)(?:\.cmd)?|(vitest)[\\/](?:dist[\\/])?(?:vitest|cli)\.m?js|(?:@playwright[\\/]test|(playwright))[\\/]cli\.js)(?=\s|$)/i;
// The program word of a segment without its directory and .cmd/.exe/.bat/.ps1/.com: C:\x\npm.cmd test -> npm test.
const HEAD_PATH = /^(?:\S*[\\/])?([\w.@+-]+?)(?:\.(?:cmd|bat|exe|ps1|com))?(?=\s|$)/i;
const QUOTED_SLOT_PATH =/(["'])(?:[^"']*[\\/])?heavy-slot\.cjs\1/g;
// the same for a quoted path to worker.cjs ("${CLAUDE_PLUGIN_ROOT}/scripts/worker.cjs" would be blanked), and for a quoted Warp URI,
// whose query holds characters that cut a segment (& ;): only the scheme is kept
const QUOTED_WORKER_PATH = /(["'])(?:[^"']*[\\/])?worker\.cjs\1/g;
const QUOTED_WARP_URI = /(["'])(warp(?:preview)?:\/\/)[^"'\n]*\1/gi;
const BASH_DQ = String.raw`"(?:[^"\\]|\\.)*"`;
const PS_DQ = String.raw`"(?:[^"\x60]|\x60[\s\S])*"`;
const SQ = "'[^']*'";
// `start` is not a flag word of cmd: in `cmd /c start "title" hc run claude` the quoted title is blanked, not inlined.
// Only for cmd: for bash/powershell the word `start` stays an ordinary flag word, so their quoted argument is still inlined.
const SHELLS_OTHER = String.raw`(?:\S*[\\/])?(?:bash|sh|zsh|dash|ksh|powershell|pwsh)(?:\.exe)?`;
const SHELL_CMD = String.raw`(?:\S*[\\/])?cmd(?:\.exe)?`;
// env -S 'cmd' and npx|npm exec -c 'cmd': the quoted value is a command line.
const ENV_S_HEAD = String.raw`(?:\S*[\\/])?env(?:\.exe)?\s+(?:-\w+\s+)*?-S\s+`;
const NPX_C_HEAD = String.raw`(?:npx|npm\s+(?:exec|x))\s+(?:-\S+\s+)*?(?:-c|--call)\s+`;
const WRAP_HEAD = String.raw`(^|[\s;&|(\x60{])(${SHELLS_OTHER}(?:\s+(?:[-/][\w:-]+|\w+))*?\s+|${SHELL_CMD}(?:\s+(?:[-/][\w:-]+|(?!start\b)\w+))*?\s+|${IEX_HEAD}|${ENV_S_HEAD}|${NPX_C_HEAD})`;
// The heads of script and flock in front of a quoted command are read word by word (HEADS, inlineHeads below), next to this expression.
// A shell wrapper followed (after its flags) by a quoted argument: the quotes are dropped so the argument is matched too.
const WRAPPED_QUOTE = new RegExp(`${WRAP_HEAD}(${BASH_DQ}|${SQ})`, 'gi');
const WRAPPED_QUOTE_PS = new RegExp(`${WRAP_HEAD}(${PS_DQ}|${SQ})`, 'gi');
const PS_WRAPPER = /(^|[\s;&|(\x60{])(?:\S*[\\/])?(?:powershell|pwsh)(?:\.exe)?\s/i;
// powershell -Command "..." at the end of the command: everything between the first and the last quote is the script.
const PS_GREEDY = /(^|[\s;&|(\x60{])((?:\S*[\\/])?(?:powershell|pwsh)(?:\.exe)?(?:\s+(?:[-/][\w:-]+|\w+))*?\s+)"([\s\S]*)"\s*$/i;
// npm global options before the subcommand; the listed ones take a value.
const NPM_OPTS = /^npm((?:\s+(?:(?:--prefix|-C|--workspace|-w)(?:=|\s+)\S+|-[\w-]+(?:=\S+)?))+)(?=\s)/i;

// Heads read word by word. timeout, chroot, flock and script take options in two spellings that read the same text two ways
// (`-o` is a flag or a flag with a value), so as one regular expression under a repeat they backtrack exponentially when the
// rest of the head fails. Here a head is a search over word positions: every position is tried once (a visited set), the
// alternatives in the order the regular expressions tried them, so the first head found is the one they found.
// words(text, from): the words after `from`, read lazily; w.at(i) = { t, s, e, n, blank }: the text, the start and the end of
// the word, the start of the next word (or the end of the text), and whether whitespace follows it (the \s+ after an option).
function words(text, from) {
  const re = /\S+/g;
  re.lastIndex = from;
  const list = [];
  let done = false;
  return {
    at(i) {
      while (!done && list.length <= i + 1) {
        const m = re.exec(text);
        if (!m) done = true;
        else list.push({ t: m[0], s: m.index, e: m.index + m[0].length });
      }
      const w = list[i];
      if (!w) return null;
      return { t: w.t, s: w.s, e: w.e, n: list[i + 1] ? list[i + 1].s : text.length, blank: w.e < text.length };
    },
  };
}

// kids(i): the positions an option at word i can lead to, in priority order; end(i): the offset where the head ends at word i, or -1.
function headSearch(kids, end, lazy) {
  const seen = new Set([0]);
  const frame = (i) => ({ i, ks: null, k: 0, ended: false });
  const stack = [frame(0)];
  while (stack.length) {
    const f = stack[stack.length - 1];
    if (lazy && !f.ended) {
      f.ended = true;
      const r = end(f.i);
      if (r >= 0) return r;
    }
    if (!f.ks) f.ks = kids(f.i);
    if (f.k < f.ks.length) {
      const j = f.ks[f.k++];
      if (!seen.has(j)) {
        seen.add(j);
        stack.push(frame(j));
      }
      continue;
    }
    if (!lazy) {
      const r = end(f.i);
      if (r >= 0) return r;
    }
    stack.pop();
  }
  return -1;
}

// An option of one word (to i + 1) or of a flag and its value word (to i + 2, the value being blank too); every option ends in whitespace.
function valueKid(w, i, kids) {
  const v = w.at(i + 1);
  if (v && v.blank) kids.push(i + 2);
}

// Each head function: (text, from, accept) -> the offset after the head and the whitespace behind it, or -1. `accept` tells
// whether the text at an offset is acceptable (the quote after a wrapper head); a head that ends where it is not is not a head.
const HEADS = {
  // script [-q] -c "cmd" [file]: (?:-[IOTEmo]\s+\S+|-[A-Za-z]+|--[\w-]+(?:=\S+)?)\s+)*? then -[A-Za-z]*c\s+
  script(text, from, accept) {
    const w = words(text, from);
    const kids = (i) => {
      const x = w.at(i);
      const out = [];
      if (!x || !x.blank) return out;
      if (/^-[iotem]$/i.test(x.t)) valueKid(w, i, out);
      if (/^-[a-z]+$/i.test(x.t) || /^--[\w-]+(?:=\S+)?$/.test(x.t)) out.push(i + 1);
      return out;
    };
    const end = (i) => {
      const x = w.at(i);
      return x && x.blank && /^-[a-z]*c$/i.test(x.t) && accept(x.n) ? x.n : -1;
    };
    return headSearch(kids, end, true);
  },
  // flock [-n] [-w S] FILE cmd (a trailing -c is part of the head) and, wrapped, flock FILE -c "cmd"
  flock(text, from, accept, wrap) {
    const w = words(text, from);
    const kids = (i) => {
      const x = w.at(i);
      const out = [];
      if (!x || !x.blank) return out;
      if (/^-[we]/i.test(x.t)) {
        if (x.t.length > 2) out.push(i + 1);
        else valueKid(w, i, out);
      }
      const m = /^--(?:timeout|wait|conflict-exit-code)(?:(=)(.+)|$)/i.exec(x.t);
      if (m) {
        if (m[1]) out.push(i + 1);
        else valueKid(w, i, out);
      }
      if (/^--?[a-z][\w-]*$/i.test(x.t)) out.push(i + 1);
      return out;
    };
    const end = (i) => {
      const x = w.at(i);
      if (!x || !x.blank) return -1;
      const c = w.at(i + 1);
      const dashC = c && c.blank && /^-c$/i.test(c.t);
      if (wrap && !dashC) return -1;
      const r = dashC ? c.n : x.n;
      return accept(r) ? r : -1;
    };
    return headSearch(kids, end, false);
  },
  // timeout [-k D] [-s SIG] DURATION
  timeout(text, from, accept) {
    const w = words(text, from);
    const kids = (i) => {
      const x = w.at(i);
      const out = [];
      if (!x || !x.blank) return out;
      let m = /^-([a-z]*)/i.exec(x.t);
      if (m && x.t[0] === '-') {
        // -[A-Za-z]*[ks]\s*\S+: the flag letter is the last k or s of the letters; the text after it is the value, or the next word
        for (let q = m[1].length - 1; q >= 0; q--) {
          if (/[ks]/i.test(m[1][q])) {
            if (q + 2 === x.t.length) valueKid(w, i, out);
            else out.push(i + 1);
          }
        }
      }
      m = /^--(?:kill-after|signal)(?:(=)(.+)|$)/i.exec(x.t);
      if (m) {
        if (m[1]) out.push(i + 1);
        else valueKid(w, i, out);
      }
      if (/^--[\w-]+$/.test(x.t) || /^-\w+$/.test(x.t)) out.push(i + 1);
      return out;
    };
    const end = (i) => {
      const x = w.at(i);
      return x && x.blank && /^(?:inf(?:inity)?|[\d.]+[smhd]?)$/i.test(x.t) && accept(x.n) ? x.n : -1;
    };
    return headSearch(kids, end, false);
  },
  // chroot [--userspec U] [--groups G] DIR
  chroot(text, from, accept) {
    const w = words(text, from);
    const kids = (i) => {
      const x = w.at(i);
      const out = [];
      if (!x || !x.blank) return out;
      const m = /^--(?:userspec|groups)(?:(=)(.+)|$)/i.exec(x.t);
      if (m) {
        if (m[1]) out.push(i + 1);
        else valueKid(w, i, out);
      }
      if (/^--[\w-]+$/.test(x.t)) out.push(i + 1);
      return out;
    };
    const end = (i) => {
      const x = w.at(i);
      return x && x.blank && accept(x.n) ? x.n : -1;
    };
    return headSearch(kids, end, false);
  },
  // heavy-slot.cjs run [--label x] [--opt=v] -- cmd: the options after `run`
  slot(text, from, accept) {
    const w = words(text, from);
    const kids = (i) => {
      const x = w.at(i);
      const out = [];
      if (!x || !x.blank) return out;
      if (/^--[a-z][\w-]*=/i.test(x.t)) out.push(i + 1);
      else if (/^--[a-z][\w-]*$/i.test(x.t)) {
        const v = w.at(i + 1);
        if (v && v.blank && v.t !== '--') out.push(i + 2);
        out.push(i + 1);
      }
      return out;
    };
    const end = (i) => {
      const x = w.at(i);
      return x && x.blank && x.t === '--' && accept(x.n) ? x.n : -1;
    };
    return headSearch(kids, end, false);
  },
};
const ANY = () => true;
const WORD_HEAD = /^(?:\S*[\\/])?(g?timeout|chroot|flock|script)(?:\.exe)?\s+/i;

// replace(EXTRA_PREFIX, '') with the four word-read heads: they are told apart by the name of the first word (the others
// cannot match the same text: each needs its own name there).
function peelExtra(s) {
  const m = WORD_HEAD.exec(s);
  if (!m) return s.replace(EXTRA_PREFIX, '');
  const r = HEADS[m[1].toLowerCase().replace(/^g/, '')](s, m[0].length, ANY, false);
  return r < 0 ? s : s.slice(r);
}

// The slot wrapper (node heavy-slot.cjs run [options] -- cmd) peeled: the head up to `run` by regular expression, its options by word.
function peelSlot(s) {
  const m = SLOT_START.exec(s);
  if (!m) return s;
  const r = HEADS.slot(s, m[0].length, ANY, false);
  return r < 0 ? s : s.slice(r);
}

// script and flock in front of a quoted command (script -c "cmd", flock FILE -c "cmd"): the other wrappers are in WRAP_HEAD.
const HEAD_NAME = /(script|flock)(?:\.exe)?(?=\s)/gi;
const QUOTE_AT = new RegExp(`${BASH_DQ}|${SQ}`, 'y');
const QUOTE_AT_PS = new RegExp(`${PS_DQ}|${SQ}`, 'y');
function inlineHeads(s, ps) {
  if (!/script|flock/i.test(s)) return s;
  const quote = ps ? QUOTE_AT_PS : QUOTE_AT;
  let out = '';
  let last = 0;
  for (const m of s.matchAll(HEAD_NAME)) {
    if (m.index < last) continue;
    // the head starts at a boundary, or after a path (a slash)
    if (m.index > 0 && !/[\s;&|(\x60{\\/]/.test(s[m.index - 1])) continue;
    const ws = /\s+/y;
    ws.lastIndex = m.index + m[0].length;
    ws.exec(s);
    const from = ws.lastIndex;
    let q = null;
    const accept = (off) => {
      quote.lastIndex = off;
      q = quote.exec(s);
      return !!q;
    };
    const name = m[1].toLowerCase();
    const off = HEADS[name](s, from, accept, name === 'flock');
    if (off < 0) continue;
    quote.lastIndex = off;
    q = quote.exec(s);
    if (!q) continue;
    out += s.slice(last, off) + q[0].slice(1, -1);
    last = off + q[0].length;
  }
  return out + s.slice(last);
}

function inlineWrapped(command, ps) {
  let s = String(command);
  const re = ps ? WRAPPED_QUOTE_PS : WRAPPED_QUOTE;
  for (let i = 0; i < 4; i++) {
    const next = inlineHeads(s.replace(re, (_m, pre, head, q) => `${pre}${head}${q.slice(1, -1)}`), ps);
    if (next === s) break;
    s = next;
  }
  return s;
}

// Quoted text is blanked; inside double quotes $(...) and backtick substitutions run, so they are kept as segments.
function stripQuotes(command, ps = false) {
  const quoted = new RegExp(`${ps ? PS_DQ : BASH_DQ}|${SQ}`, 'g');
  return inlineWrapped(command, ps).replace(quoted, (q) => {
    if (q[0] !== '"') return '""';
    const subs = [];
    q.replace(/\$\(([^)]*)\)|`([^`]*)`/g, (_m, a, b) => subs.push(a !== undefined ? a : b));
    return subs.length ? `"";${subs.join(';')};` : '""';
  });
}

// ---- here-documents: ONE reader, bash's rules (b8) ------------------------------------------------------------------------
// Every guard that drops the body of a here-document from the command lines (segments, stripHeredocs) and the confinement word
// builder (confine.cjs heredocs()) read them here, so the two can never disagree about which lines are body. The rules:
//  - the operator is << or <<- (<<< is a here-string, \<< is no operator), seen only outside quotes and comments, in a command
//    context: the top level, inside $( ), ( ) and backticks, also when those sit inside double quotes;
//  - the tag is every character up to a blank or one of ; & | ( ) < >, with the quotes removed ('EOF', "EOF", \EOF, E"O"F are EOF);
//    a quoted part makes the body literal (no expansion); a tag that holds $ or a backtick (a substitution, $'..') is not sure;
//  - the quote state (' " $' backslash, $( ) ${ } and backticks) is carried across lines, so a << inside a string that runs over
//    a line break opens nothing; a backslash at the end of a line continues the line;
//  - the body starts after the line end that follows the operator, one body after the other when a line opens several, and ends
//    at the first line that is exactly the tag (<<-: after leading tabs; a CR at the end of the line is ignored);
//  - NOT SURE -> nothing is dropped, every line stays a command line: no closing line, a quote or a $( ) left open, a newline inside a
//    quote while a document is pending, $(( and ((, an unmatched ), a backslash-CR, an empty tag, a document opened inside $( ), ( ) or
//    backticks with a line that is the tag followed by ) or a backtick before the exact tag line (bash 5.3 ends the document there).
// Returns { all, quoted, docs }: the sets of dropped line numbers (all: every body and terminator line, quoted: those of
// documents with a quoted tag) and docs [{ from, to, quoted }] (body lines from..to-1, terminator to).
const NO_DOCS = () => ({ all: new Set(), quoted: new Set(), docs: [] });

// The tag word of a here-document that starts at s[from]: { tag, quoted, end } or null (empty or not sure).
function heredocTag(s, from) {
  let tag = '';
  let quoted = false;
  let j = from;
  for (; j < s.length && !/[ \t\r;&|()<>]/.test(s[j]); j++) {
    const d = s[j];
    if (d === "'") {
      const k = s.indexOf("'", j + 1);
      if (k < 0) return null;
      tag += s.slice(j + 1, k);
      quoted = true;
      j = k;
    } else if (d === '"') {
      let k = j + 1;
      let part = '';
      while (k < s.length && s[k] !== '"') {
        if (s[k] === '$' || s[k] === '`') return null;
        if (s[k] === '\\' && k + 1 < s.length && '"\\'.includes(s[k + 1])) k++;
        part += s[k];
        k++;
      }
      if (k >= s.length) return null;
      tag += part;
      quoted = true;
      j = k;
    } else if (d === '\\') {
      if (j + 1 >= s.length) return null;
      tag += s[++j];
      quoted = true;
    } else if (d === '$' || d === '`') return null;
    else tag += d;
  }
  return tag ? { tag, quoted, end: j } : null;
}

function readHeredocs(text) {
  if (!text.includes('<<')) return NO_DOCS();
  const lines = text.split('\n');
  const all = new Set();
  const quoted = new Set();
  const docs = [];
  const stack = []; // 'sq', 'ansi' ($'..'), 'dq', 'paren', 'bt', 'brace'
  let pending = [];
  for (let l = 0; l < lines.length; l++) {
    const s = lines[l];
    let cont = false;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      const top = stack.length ? stack[stack.length - 1] : '';
      if (top === 'sq') {
        if (c === "'") stack.pop();
        continue;
      }
      if (top === 'ansi') {
        if (c === '\\') i++;
        else if (c === "'") stack.pop();
        continue;
      }
      if (c === '\\') {
        if (i === s.length - 1) cont = true;
        else if (s[i + 1] === '\r' && i + 2 === s.length) return NO_DOCS();
        else if (top === 'bt' && s[i + 1] === '`') return NO_DOCS();
        else i++;
        continue;
      }
      if (top === 'dq') {
        if (c === '"') stack.pop();
        else if (c === '$' && s[i + 1] === '(') {
          if (s[i + 2] === '(') return NO_DOCS();
          stack.push('paren');
          i++;
        } else if (c === '$' && s[i + 1] === '{') {
          stack.push('brace');
          i++;
        } else if (c === '`') stack.push('bt');
        continue;
      }
      // a command context: the top level, $( ), ( ), backticks, and ${ } (where only quotes and substitutions count)
      if (c === "'") stack.push('sq');
      else if (c === '"') stack.push('dq');
      else if (c === '$' && s[i + 1] === "'") {
        stack.push('ansi');
        i++;
      } else if (c === '$' && s[i + 1] === '"') {
        stack.push('dq');
        i++;
      } else if (c === '$' && s[i + 1] === '(') {
        if (s[i + 2] === '(') return NO_DOCS();
        stack.push('paren');
        i++;
      } else if (c === '$' && s[i + 1] === '{') {
        stack.push('brace');
        i++;
      } else if (c === '`') {
        if (top === 'bt') stack.pop();
        else stack.push('bt');
      } else if (top === 'brace') {
        if (c === '}') stack.pop();
      } else if (c === '(') {
        if (s[i + 1] === '(') return NO_DOCS();
        stack.push('paren');
      } else if (c === ')') {
        if (top !== 'paren') return NO_DOCS();
        stack.pop();
      } else if (c === '#' && (i === 0 || /[\s;&|()<>]/.test(s[i - 1]))) {
        break; // a comment to the end of the line
      } else if (c === '<' && s[i + 1] === '<') {
        if (s[i + 2] === '<') {
          i += 2; // a here-string
          continue;
        }
        let j = i + 2;
        const dash = s[j] === '-';
        if (dash) j++;
        while (s[j] === ' ' || s[j] === '\t') j++;
        const t = heredocTag(s, j);
        if (!t) return NO_DOCS();
        pending.push({ tag: t.tag, dash, quoted: t.quoted });
        i = t.end - 1;
      }
    }
    if (cont || l === lines.length - 1 || !pending.length) continue; // a continued line has no line end yet
    const top = stack.length ? stack[stack.length - 1] : '';
    if (top && top !== 'paren' && top !== 'bt') return NO_DOCS(); // the line end is inside a quote or ${ }
    let next = l + 1;
    const inSub = stack.some((x) => x === 'paren' || x === 'bt'); // a document opened inside $( ), ( ) or backticks
    for (const d of pending) {
      let at = -1;
      for (let k = next; k < lines.length; k++) {
        let t = lines[k].replace(/\r$/, '');
        if (d.dash) t = t.replace(/^\t+/, '');
        if (t === d.tag) {
          at = k;
          break;
        }
        // bash 5.3 ends such a document at a line that is the tag directly followed by ) or a backtick (EOF) closes the $( ) too), and
        // what follows is a command line: not sure where it ends, so nothing is dropped
        if (inSub && (t.startsWith(`${d.tag})`) || t.startsWith(`${d.tag}\``))) return NO_DOCS();
      }
      if (at < 0) return NO_DOCS();
      for (let k = next; k <= at; k++) {
        all.add(k);
        if (d.quoted) quoted.add(k);
      }
      docs.push({ from: next, to: at, quoted: d.quoted });
      next = at + 1;
    }
    pending = [];
    l = next - 1;
  }
  if (pending.length || stack.length) return NO_DOCS();
  return { all, quoted, docs };
}

// The commands an unquoted-tag document runs (bash expands $( ) and backticks in its body): the text inside each substitution, or
// null when that cannot be read with certainty (a quote, a backslash or a nested ( ) or backtick inside one).
function bodySubstitutions(body) {
  const out = [];
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '\\') {
      if (body[i + 1] === '$' || body[i + 1] === '`') return null; // an escaped $ or backtick: say nothing, keep the lines
      continue;
    }
    if (c === '$' && body[i + 1] === '(') {
      const j = body.indexOf(')', i + 2);
      if (j < 0) return null;
      out.push(body.slice(i + 2, j));
      i = j;
    } else if (c === '`') {
      const j = body.indexOf('`', i + 1);
      if (j < 0) return null;
      out.push(body.slice(i + 1, j));
      i = j;
    }
  }
  return out.every((t) => !/["'\\()`$]/.test(t)) ? out : null;
}

// Drops here-document bodies and their terminator lines; the command line that opens a document stays. The commands an unquoted-
// tag body runs ($(..), backticks) stay as lines of their own; a body whose substitutions cannot be read keeps all its lines.
function stripHeredocs(text) {
  const { all, docs } = readHeredocs(text);
  if (!all.size) return text;
  const lines = text.split('\n');
  const keep = new Set();
  const extra = new Map(); // first body line -> the lines that stand for the substitutions of its document
  for (const d of docs) {
    if (d.quoted) continue;
    const subs = bodySubstitutions(lines.slice(d.from, d.to).join('\n'));
    if (subs === null) for (let k = d.from; k <= d.to; k++) keep.add(k);
    else if (subs.length) extra.set(d.from, subs);
  }
  const out = [];
  for (let k = 0; k < lines.length; k++) {
    if (extra.has(k)) out.push(...extra.get(k));
    if (!all.has(k) || keep.has(k)) out.push(lines[k]);
  }
  return out.join('\n');
}

// Per line, for stdinScripts: the heredoc operators of one line, outside quotes and comments: [{ tag, dash }]. The tag is read
// by the rule above; an operator whose tag is not sure is left out.
function heredocTags(line) {
  const masked = line.replace(new RegExp(`${BASH_DQ}|${SQ}`, 'g'), (q) => ' '.repeat(q.length)).replace(/(^|\s)#.*$/, (m) => ' '.repeat(m.length));
  const out = [];
  const re = /<<(-?)[ \t]*/g;
  let m;
  while ((m = re.exec(line))) {
    if (masked.slice(m.index, m.index + 2) !== '<<' || line[m.index - 1] === '<' || line[m.index - 1] === '\\') continue;
    if (line[m.index + 2] === '<') continue;
    const t = heredocTag(line, m.index + m[0].length);
    if (t) out.push({ tag: t.tag, dash: m[1] === '-', at: m.index });
  }
  return out;
}

const cut = (text, ps) =>
  stripQuotes(text, ps)
    .split(/&&|\|\||\$\(|[;|&\n()`{}]/)
    .map((s) => s.trim())
    .filter(Boolean);

// A quoted path to a program the guard knows ("C:\Program Files\Git\usr\bin\env.exe" hc run, & "C:\x\hc.exe" run claude):
// the quoted path is replaced by the program name, otherwise the quotes are blanked and the program is not seen.
const QUOTED_PROGRAM = /(["'])(?:[^"'\n;|&]*[\\/])?((?:hc|herdr|env|xargs|bash|sh|zsh|dash|cmd|powershell|pwsh|claude)(?:\.exe)?)\1/gi;
// PowerShell Start-Process <program> -ArgumentList "a b" / 'a','b' / a,b: the program and its arguments are also written out
// as one command (the original stays). Options of Start-Process before the program are skipped (switches such as
// -NoNewWindow, and options with a value such as -WindowStyle Hidden).
const SP_VALUE_OPT = /^-(?:windowstyle|workingdirectory|redirectstandard(?:output|error|input)|credential|verb|argumentlist|args)$/i;
const START_PROCESS = /(^|[\s;&|(\x60{"'])(?:Start-Process|saps)\b([^;|&\n]*)/gi;
const unq = (t) => String(t).replace(/^(["'])([\s\S]*)\1$/, '$2');
function startProcess(text) {
  return text.replace(START_PROCESS, (m, pre, rest) => {
    // the program: -FilePath's value, else the first word that is not an option or an option's value
    let file = null;
    let at = -1;
    const toks = rest.match(/"[^"]*"|'[^']*'|[^\s"',]+/g) || [];
    for (let i = 0; i < toks.length && !file; i++) {
      const t = toks[i];
      if (/^-filepath$/i.test(t)) {
        file = toks[i + 1] ? [null, toks[i + 1]] : null;
        at = i + 1;
      } else if (SP_VALUE_OPT.test(t)) i++;
      else if (!t.startsWith('-')) {
        file = [null, t];
        at = i;
      }
    }
    if (!file) return m;
    const al = /-(?:ArgumentList|Args)\s+(.*)$/i.exec(rest);
    // without -ArgumentList the words after the program are its arguments (the positional form: saps npm test)
    const args = al ? al[1].replace(/["',]/g, ' ') : toks.slice(at + 1).filter((t) => !t.startsWith('-')).map(unq).join(' ');
    // a quoted path ("C:\Program Files\nodejs\npm.cmd") is written out as its file name
    return `${pre}${unq(file[1]).replace(/^.*[\\/]/, '')} ${args};${m}`;
  });
}

// A quoted subcommand right after hc / herdr and their options (hc "run" claude, herdr "agent" "start"): quotes dropped, as
// they are blanked otherwise. Only the words that can start the subcommand are touched, so `hc send t5 "run"` is left alone.
const CLI_OPTS = String.raw`(?:\s+-[\w-]+(?:=\S+)?(?:\s+[^\s"'-]\S*)?)*`;
const WORD = String.raw`(?:"[\w-]+"|'[\w-]+'|[\w-]+)`;
const QUOTED_HC_VERB = new RegExp(String.raw`((?:^|[\s;&|(\x60{])(?:\S*[\\/])?hc(?:\.exe)?${CLI_OPTS}\s+)(${WORD})`, 'gi');
const QUOTED_HERDR_VERB = new RegExp(String.raw`((?:^|[\s;&|(\x60{])(?:\S*[\\/])?herdr(?:\.exe)?${CLI_OPTS}\s+)(${WORD}(?:\s+${WORD})?)`, 'gi');
const unquoteVerb = (_m, head, words) => `${head}${words.replace(/["']/g, '')}`;

// Command forms the plain cut misses (E-gh-heavy, from a real project's classifier). Each gives EXTRA TEXTS that are cut like the
// command itself and added to its segments, so an older decision never changes, only more is found. Never throws.
const SAFE_QUOTED = /"([\w.:/\\@%+=,-]*)"|'([\w.:/\\@%+=,-]*)'/g;
// a quoted program in command position ("C:\Program Files\nodejs\npm.cmd" test, & "npm" test): the file name alone
const QUOTED_CMD_POS = /(^|[\n;&|({\x60])([ \t]*)(["'])((?:[^"'\n;|&]*[\\/])?[\w.@+-]+)\3(?=[ \t]|$|[;|&)])/g;
const SHELL_PROG = /^(?:\S*[\\/])?(?:bash|sh|zsh|dash|ksh|powershell|pwsh|cmd)(?:\.exe)?$/i;
const ENCODED = /(?:^|[\s;&|(\x60{])(?:\S*[\\/])?(?:powershell|pwsh)(?:\.exe)?\b[^\n;|&]*?\s-(?:e|ec|enc|encodedcommand)\s+([A-Za-z0-9+/=]{8,})/gi;

// A stage of a pipeline (quotes masked) that reads the commands it runs from stdin: bash, `bash -s`, `sh -`, powershell -.
function readsShellStdin(stage) {
  const t = stage.replace(/<<-?[ \t]*\S*/g, ' ').replace(/\d*>>?&?\S*/g, ' ');
  if (/<\s*\S/.test(t)) return false; // a file is the input
  const w = t.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < w.length && (ENV_PREFIX.test(`${w[i]} `) || /^(?:sudo|env|exec|time|nohup|command)$/i.test(w[i]))) i++;
  if (!w[i] || !SHELL_PROG.test(w[i])) return false;
  const name = w[i].replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
  const rest = w.slice(i + 1);
  if (name === 'cmd') return !rest.some((a) => /^\/[ckr]$/i.test(a));
  if (name === 'powershell' || name === 'pwsh') {
    if (rest.some((a) => /^-(?:c|co|com|comm|comma|comman|command|f|fi|fil|file|e|ec|enc|encodedcommand)$/i.test(a))) return rest.includes('-');
    return rest.every((a) => a.startsWith('-'));
  }
  if (rest.some((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a))) return false;
  if (rest.includes('-') || rest.some((a) => /^-[A-Za-z]*s[A-Za-z]*$/.test(a))) return true;
  return rest.every((a) => a.startsWith('-'));
}

// The words of an echo / printf stage as the text it writes: quotes dropped, `\n` a line break.
function echoText(stage, joiner) {
  const body = stage.replace(/^\s*(?:builtin\s+)?(?:echo|printf)\s+/i, '').replace(/^(?:-[neE]+\s+)+/, '');
  const parts = (body.match(/"[^"]*"|'[^']*'|[^\s"']+/g) || []).map(unq);
  return parts.join(joiner).replace(/\\n/g, '\n');
}

// Text that goes to a shell on stdin is a script: `bash <<EOF ... EOF`, `cat <<EOF | bash`, `echo 'npm test' | sh`,
// printf '...' | sh, and `echo test | xargs npm` (the piped words are the arguments).
function stdinScripts(text) {
  const out = [];
  if (!/\|\s*\S*(?:bash|sh|zsh|dash|ksh|powershell|pwsh|cmd)|(?:bash|sh|zsh|dash|ksh|powershell|pwsh|cmd)(?:\.exe)?\b[^\n]*<<|\|\s*(?:\S*[\\/])?xargs/i.test(text)) return out;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '');
    const masked = line.replace(new RegExp(`${BASH_DQ}|${SQ}`, 'g'), (q) => ' '.repeat(q.length));
    const ops = heredocTags(line).map((h, k) => ({ ...h, k })); // each operator carries its position in the line
    // units (cut at && || ; & ( ) { } and backticks) and their pipe stages
    const noRedir = masked.replace(/\d*>&\d*|&>>?|>\|/g, (m) => ' '.repeat(m.length));
    const stages = [];
    let unit = [];
    let start = 0;
    const re = /\|\||&&|;|\(|\)|\{|\}|\x60|\||&/g;
    let m;
    const close = (end) => unit.push({ s: start, e: end });
    while ((m = re.exec(noRedir))) {
      close(m.index);
      if (m[0] !== '|') {
        stages.push(unit);
        unit = [];
      }
      start = m.index + m[0].length;
    }
    close(noRedir.length);
    stages.push(unit);
    let ptr = i + 1;
    let consumedTo = i;
    for (const u of stages) {
      const reads = u.map((st) => readsShellStdin(masked.slice(st.s, st.e)));
      const shellAfter = (j) => reads.slice(j).some(Boolean);
      u.forEach((st, j) => {
        const mine = ops.filter((o) => o.at >= st.s && o.at < st.e);
        for (const o of mine) {
          let end = -1;
          for (let q = ptr; q < lines.length; q++) {
            let l = lines[q].replace(/\r$/, '');
            if (o.dash) l = l.replace(/^\t+/, '');
            if (l === o.tag) {
              end = q;
              break;
            }
          }
          const bodyEnd = end < 0 ? lines.length : end;
          if (shellAfter(j)) out.push(lines.slice(ptr, bodyEnd).join('\n'));
          ptr = end < 0 ? lines.length : end + 1;
          consumedTo = ptr - 1;
        }
        const raw = line.slice(st.s, st.e);
        if (j + 1 < u.length && /^\s*(?:builtin\s+)?(?:echo|printf)\b/i.test(raw)) {
          if (shellAfter(j + 1)) out.push(echoText(raw, /printf/i.test(raw.slice(0, 20)) ? '\n' : ' '));
          const nx = /^\s*(?:\S*[\\/])?xargs(?:\.exe)?\b(.*)$/i.exec(line.slice(u[j + 1].s, u[j + 1].e));
          if (nx) {
            const w = nx[1].trim().split(/\s+/).filter(Boolean);
            let k = 0;
            while (k < w.length && w[k].startsWith('-') && w[k] !== '--') k += /^-[InPdaLsE]$/.test(w[k]) ? 2 : 1;
            if (w[k] === '--') k++;
            out.push(`${w.slice(k).join(' ')} ${echoText(raw, ' ').replace(/\n/g, ' ')}`);
          }
        }
      });
    }
    i = Math.max(i, consumedTo);
  }
  return out;
}

function encodedScripts(text) {
  const out = [];
  let m;
  ENCODED.lastIndex = 0;
  while ((m = ENCODED.exec(text))) {
    try {
      const d = Buffer.from(m[1], 'base64').toString('utf16le');
      if (d && /^[\x09\x0a\x0d\x20-\x7e\u00a0-\uffff]+$/.test(d)) out.push(d);
    } catch {
      /* not base64 */
    }
  }
  return out;
}

function extraTexts(raw) {
  const joined = raw.replace(/(?:\\|\x60)[ \t]*\r?\n[ \t]*/g, ' ');
  const unquoted = joined.replace(SAFE_QUOTED, (_m, a, b) => (a !== undefined ? a : b));
  const unbs = (t) => t.replace(/\\([A-Za-z])/g, '$1');
  const qprog = (t) => t.replace(QUOTED_CMD_POS, (_m, pre, ws, _q, p) => `${pre}${ws}${p.replace(/^.*[\\/]/, '')}`);
  // `plain`: texts made by dropping quotes or escapes. Their segments of hc and herdr are not taken (a quoted word after hc
  // is blanked on purpose: hc send t5 "run" is a send, not a run); scripts read from stdin and encoded commands are whole commands.
  const list = [
    ...[joined, unquoted, unbs(unquoted), qprog(joined), qprog(unquoted)].map((t) => ({ t, plain: true })),
    ...[...stdinScripts(joined), ...encodedScripts(joined)].map((t) => ({ t, plain: false })),
  ];
  return list.filter((x, i) => x.t && x.t !== raw && list.findIndex((y) => y.t === x.t) === i);
}

const CLI_PROGRAM = /^(?:\S*[\\/])?(?:hc|herdr)(?:\.exe)?$/i;
const isCliSegment = (seg) => variants(seg).some((v) => CLI_PROGRAM.test(v.split(/\s+/)[0]));

function cutRaw(raw, opts) {
  const out = cut(stripHeredocs(raw), false);
  if (opts.powershell || PS_WRAPPER.test(raw)) {
    const ps = raw.replace(PS_GREEDY, (_m, pre, head, body) => `${pre}${head}${body}`);
    for (const s of cut(ps, true)) if (!out.includes(s)) out.push(s);
  }
  return out;
}

// opts.powershell: the command comes from the PowerShell tool.
function segments(command, opts = {}) {
  const raw = startProcess(String(command))
    .replace(QUOTED_HC_VERB, unquoteVerb)
    .replace(QUOTED_HERDR_VERB, unquoteVerb)
    .replace(QUOTED_SLOT_PATH, 'heavy-slot.cjs')
    .replace(QUOTED_WORKER_PATH, 'worker.cjs')
    .replace(QUOTED_WARP_URI, '$2')
    .replace(QUOTED_PROGRAM, '$2');
  const out = cutRaw(raw, opts);
  try {
    for (const { t, plain } of extraTexts(raw)) {
      for (const s of cutRaw(t, opts)) if (!out.includes(s) && !(plain && isCliSegment(s))) out.push(s);
    }
  } catch {
    /* the plain segments stand: a parse problem never denies more and never throws */
  }
  return out;
}

// The segment with env assignments and the given wrappers peeled off, until nothing changes.
function peel(segment, wrappers, rounds) {
  let a = segment.replace(ENV_PREFIX, '');
  for (let i = 0; i < rounds; i++) {
    let b = a;
    for (const re of wrappers) b = typeof re === 'function' ? re(b) : b.replace(re, '');
    b = b.replace(ENV_PREFIX, '');
    if (b === a) break;
    a = b;
  }
  return a;
}

// The forms of one segment a pattern is tried against: with the shell wrappers peeled off (v0.7.0), and with the slot
// wrapper peeled off as well; each also without the npm run / npx runner.
function variants(segment) {
  const all = [WRAPPER_PREFIX, peelSlot, peelExtra, SUDO_PREFIX];
  const forms = [
    ...new Set([peel(segment, [WRAPPER_PREFIX], 4), peel(segment, [WRAPPER_PREFIX, peelSlot], 8), peel(segment, all, 8), peel(segment, [...all, ...EXTRA2_PREFIXES], 8)]),
  ];
  const out = [];
  for (const f0 of forms) {
    for (const f of new Set([f0, f0.replace(HEAD_PATH, '$1')])) {
      const a = f
        .replace(NPM_OPTS, 'npm')
        .replace(/^npm\s+run-script\b/i, 'npm run')
        .replace(/^npm\s+(?:t|tst)(?=\s|$)/i, 'npm test');
      const runner = a.replace(NODE_RUNNER, (_m, x, y, z) => x || y || z);
      for (const v of [a, a.replace(RUNNER_PREFIX, ''), a.replace(NPX_PREFIX, ''), runner]) {
        if (!out.includes(v)) out.push(v);
        const c = canonical(v);
        if (c && !out.includes(c)) out.push(c);
      }
    }
  }
  return out;
}

// regexes: RegExp[]. True when any matches at the start of any segment.
function matches(command, regexes, opts = {}) {
  if (regexes === BUILTIN_SUBAGENT_DENY && RAW_WORKERS_WRITE.test(String(command))) return true;
  for (const seg of segments(command, opts)) {
    for (const v of variants(seg)) {
      for (const re of regexes) {
        const m = re.exec(v);
        if (m && m.index === 0) return true;
      }
    }
  }
  return false;
}

// Config strings -> compiled regexes; bad ones are dropped (validation reports them separately).
function compile(patterns) {
  const out = [];
  for (const p of patterns || []) {
    if (typeof p !== 'string' || p === '') continue;
    try {
      out.push(new RegExp(p, 'i'));
    } catch {
      /* skipped */
    }
  }
  return out;
}

// Targets of every `hc send` in a command: an array of strings, null for a send whose target could not be read.
function hcSendTargets(command, opts = {}) {
  const out = [];
  for (const seg of segments(command, opts)) {
    let found = false;
    for (const v of variants(seg)) {
      const m = HC_SEND_TARGET.exec(v);
      if (m && m.index === 0) {
        out.push(m[2]);
        found = true;
        break;
      }
    }
    if (!found && variants(seg).some((v) => HC_SEND.test(v))) out.push(null);
  }
  return out;
}

// Is this file inside <tmp>/workers/? For the Write and Edit tools (B-18): a worker never writes the lead's status or registration
// files. The ghorc-<user>/workers shape in any spelling, or a path under the actual tmp dir; either slash, any case.
function inWorkersDir(file) {
  const p = String(file == null ? '' : file).replace(/\\/g, '/');
  return Boolean(p) && (WORKERS_PATH.test(p) || /(?:^|\/)ghorc-[\w.-]+\/workers\//i.test(p));
}

module.exports = {
  inWorkersDir,
  WORKERS_PATH,
  inlineWrapped,
  stripHeredocs,
  readHeredocs,
  stdinScripts,
  encodedScripts,
  BUILTIN_SUBAGENT_DENY,
  isPaneSend,
  HERDR_AGENT_START,
  HC_AGENT_START,
  AGENT_START: [HERDR_AGENT_START, HC_AGENT_START],
  DEFAULT_HEAVY,
  segments,
  variants,
  stripQuotes,
  matches,
  compile,
  hcSendTargets,
};
