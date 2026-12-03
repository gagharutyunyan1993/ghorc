# Stability

ghorc 1.0.0 declares its public surface. From here on the versions follow semantic versioning for that surface:
a break means 2.0.0, a new key, command or state is a minor, a fix is a patch. The rules for contributors are in
[CONTRIBUTING.md](../CONTRIBUTING.md#versioning-of-the-public-surface).

## Stable: the public surface

- **Config.** Every key of the project config `.claude/ghorc.json` as listed in `scripts/lib/defaults.json` and
  [configuration.md](configuration.md); the keys of the per-user file `~/.ghorc/user.json`; the plugin options
  `reviewLevel` and `language`.
- **Names.** The `/ghorc:*` commands and skill names (`setup`, `lead`, `status`, `brief`, `handoff`, `method`,
  `methodology-driven-thinking`, `comment-tone`, `mr-review`, `ticket`) and the `ghorc:*` agent names.
- **Environment.** The `GHORC_*` variables `GHORC_ROLE`, `GHORC_WORKER_UUID`, `GHORC_TMP`, `GHORC_HOME`,
  `GHORC_USER_FILE`, `GHORC_COMMENT_GUARD`, `GHORC_OUTBOX`, `GHORC_PROFILE`, `GHORC_NO_AUTOSTART`, `GHORC_OWNER`,
  `GHORC_DENYLIST_FILE`, `GHORC_SESSION`, `GHORC_TOOL_TIMEOUT_MS` and the `GHORC_*_BIN` program seams (`CLAUDE`,
  `HERDR`, `HC`, `TMUX`, `WEZTERM`, `WTCLI`, `WT`, `WARP_OPEN`), documented in [configuration.md](configuration.md#environment-variables).
- **Setup.** The setup item ids and the JSON shapes of `setup.cjs --interview ... --answers-stdin`.
- **Report protocol.** The last line of a report: `DONE`, `BLOCKED`, `HANDOFF` or `VERDICT ...`.
- **Worker protocol.** Registration and status files (`v:1`), the state names, the `worker.cjs` verbs and exit codes
  ([hosts.md](hosts.md)); the ticket state format `ghorc-ticket/1`.
- **Script command lines and exit codes.** `check-config.cjs --get`, `ticket.cjs`, `check-public.cjs`, `worker.cjs`,
  `clone.cjs` and `unattended.cjs`, as documented.
- **Comment guard.** The rule ids T1 to T14 and the mode values (`off`, `observe`, `enforce`).

`tests/surface-1.0.test.cjs` pins the key tree, the names and the protocol constants: removing or renaming one fails
CI, adding one is allowed.

## Not frozen

These may change in any release; they are not part of the promise:

- the wording of denials and of the SessionStart line, log formats and the denial log;
- internal modules under `scripts/lib/`;
- the text of the method cards;
- default numbers (thresholds, budgets, timeouts, limits).

A guard's default deny set and whether it fails open or closed change only in a minor, with a line in the
`CHANGELOG.md` and in `SECURITY.md`.

## Experimental

A surface is experimental when its live check had not run at 1.0.0. It ships, it is documented, and its key names stay
(they are frozen), but its behaviour may change or be refined in a minor release. Each change is named in the `CHANGELOG.md`.

- **Terminal hosts other than `herdr` and `none`.** `hc` is weak (several forms are unverified); `tmux`, `wezterm`,
  `wtcli`, `wt` and `warp` are not run against a live host. `auto` never picks them; `host.prefer` does. See
  [hosts.md](hosts.md). A host leaves this list when its live check passes.
- **Their keys:** every key of `host` (`prefer`, `disabled`, `warpChannel`) and the keys `worker.fileModeEnd`,
  `worker.startTimeoutS` and `worker.window`. `worker.permissionArgs` and `backend.prefer` are stable.
- **The report check** (`report-check.cjs`): parsing of the live hook payloads was never run against a live client.
- **`/ghorc:mr-review` and `/ghorc:ticket`**, with their keys (every key of `review`, `project` and `ticket`), until each has
  run against a real code host. The agent `ghorc:skill-reviewer` (1.1.0), which runs the bundled review skills for
  them, is experimental with them.

[configuration.md](configuration.md) marks each experimental key.

## Deprecation

A deprecated name is announced in a minor release and keeps working at least until the next major. `backend.prefer`
is kept for good as an alias: it only breaks a tie between `hc` and `herdr` when both verify and `host.prefer` is
`auto`.

## Protocol changes

A protocol grows only in a backward compatible way: new optional fields, unknown states tolerated, `v` unchanged.
