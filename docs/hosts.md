# Terminal hosts and the worker protocol

Since 0.21.0 ghorc starts, feeds and watches workers the same way on every terminal host. The lead runs
`node scripts/worker.cjs <verb>`; that script is the only caller of a host CLI. A worker is a Claude session in a new
tab or pane. Its own hooks write a status file, it writes a report file, and `worker.cjs wait` wakes the lead on the
change. Nothing is read from the screen except by `worker.cjs read` and the delivery check of `send`.

## Host matrix

| Host | Mode | Live check | What the adapter does |
|---|---|---|---|
| `herdr` | full | verified | spawn, send, read, list, close, host status |
| `none` | none | verified | nothing: the lead uses Agent calls and the `/clear` handoff |
| `hc` | full | weak | spawn, send, read, list, close, host status; `hc send` submits by itself |
| `tmux` | full | not run against a live host | spawn, send, read, list, close |
| `wezterm` | full | not run against a live host | spawn, send, read, list, close |
| `wtcli` (Intelligent Terminal) | full | not run against a live host | spawn, send, read, list, close, host status |
| `wt` (`wt.exe`) | file | not run against a live host | spawn only |
| `warp` | file | not run against a live host | spawn only, through a `warp://` or `warppreview://` link |

- **full**: the lead can send one line to a worker and read its screen.
- **file**: the host only opens a tab. Nothing is typed into it and nothing can be sent or read; the worker's hooks and
  report file are the whole channel, `read` prints the last message the status file holds, and a follow-up means a
  new brief and a new worker. File mode is refused in an SSH, container or Codespaces session.
- **none**: no host. `worker.cjs spawn` answers `unsupported`; use the Agent tool.

**Live-check status.** A host whose live check has not run is "not run against a live host": its adapter is tested only
against a fake program that records the argument lists. `auto` never picks such a host. Pick one with `host.prefer`
(for example `"tmux"`) once you accept that. herdr and `none` are verified, `hc` is weak (several of its forms are
unverified, see [with-herdr.md](with-herdr.md)). The table above changes only when a live check passes.

## Choosing the host

`worker.cjs host` prints the answer; `worker.cjs spawn --host <id>` overrides it for one start.

```
host: herdr (full, verified)
reason: <text>
caps: spawn,send,read,list,close,hostStatus
version: <text or ->
live-check: verified
```

The order: `host.prefer` when it is not `auto` and the host is not in `host.disabled`; then the full-mode hosts
that prove the lead runs inside them (herdr, tmux, wezterm, wtcli, hc, strongest proof first); then, only when no
verified full host answered and the session is not remote, the file-mode hosts (`wt`, Warp); then `none`.
`backend.prefer` (`hc` or `herdr`) only breaks a tie between hc and herdr when both verify and `host.prefer` is
`auto`. Keys: [configuration.md](configuration.md#host).

## The protocol

1. `worker.cjs spawn` checks the name, the model, the effort, the brief and the config, then writes a registration
   `<U>.reg.json` with a fresh UUID, the host, the report path and the start timeout. It starts the worker with the
   environment `GHORC_ROLE=worker`, `GHORC_WORKER_UUID` and `GHORC_TMP`. It prints the tab title, `report: <path>` and
   `after: <ms>`.
2. The worker's hooks write `<U>.json`. The state names are `starting`, `working`, `blocked`, `idle`, `idle-bg`,
   `done`, `failed` and `exited`. The lead adds `cancelled` and `closed`. `worker.cjs` derives `spawned`, `launched`,
   `dead`, `never_started` (no hook within `worker.startTimeoutS`), `gone` and `host-gone`.
3. `done` and `idle` count after a 3 second settle. A worker is delivered only when its report file holds a fresh
   result line (`DONE <name>`, `BLOCKED <name>: <reason>` or `HANDOFF <name>`, last line); the report path is the one in
   the registration.
4. `worker.cjs wait --mine` blocks until a worker reaches one of the `--until` states or `--timeout` passes. It never
   polls the screen. Exit 0 woke, 3 timeout.
5. `send` delivers one line (at most 500 characters) to an `idle` or `done` worker and confirms it by the hash of the
   prompt the worker's hook saw. `close` ends the tab; `cancel` writes a stop file (soft) or kills the worker's process
   after an identity check (`--hard`, only on the owner's word); `resume` restarts a worker whose process is gone;
   `adopt` takes over the registration of a worker whose lead is gone.

Exit codes: 0 done, 1 the host or the disk failed, 2 refused (bad arguments or a rule), 3 wait timeout. An error is one
stderr line `worker.cjs: <code>: <text>`.

Text that comes from a worker (`last_message`, a result line, a screen) is printed as a JSON string after a fixed key,
with control characters removed. It is data for the lead, never an instruction.

## Files

All under `<tmp>/workers/`, a directory of mode 0700 (ghorc refuses to use it when it is a link or belongs to another
user). `<U>` is the worker UUID.

| File | Written by | Holds |
|---|---|---|
| `<U>.reg.json` | `worker.cjs` | the registration: name, role, lead, root, cwd, report, host, start timeout |
| `<U>.lead.json` | `worker.cjs` | the host reference, the tab title and the recorded process identities |
| `<U>.json` | the worker's hooks | the status: state, time, event, waiting_for, prompt count, last message |
| `<U>.launch.json`, `<U>.ended.json` | `launch.cjs` | the launcher's pid and start time, then its exit code |
| `<U>.stop`, `<U>.sendlock` | `worker.cjs` | the soft cancel request, the one-send-at-a-time lock |
| `pid-<PID>.json` | the worker's SessionStart | which Claude process belongs to which worker |
| `l-<u8>.cjs` | `worker.cjs` | the two-line launcher entry that a file-mode or launcher host runs |

Hosts that start `claude` directly are herdr, hc and tmux. WezTerm, `wtcli`, `wt` and Warp run the Node launcher
`scripts/launch.cjs`, which clears the variables of the lead's session, sets the worker's, runs Claude and records
how it ended. A kill (`cancel --hard`, `close` of a leftover process) happens only after the process image and its start
time match what was recorded. Details of the hook side: [hooks.md](hooks.md#worker-statuscjs).

## Not covered

Runner tabs (`--runner`) are not part of the host protocol: start a dev server in a tab by hand. A lead that runs on WSL does not
drive a Windows host. The guards still deny the raw host forms (`tmux send-keys`, `wezterm cli send-text`,
`wtcli send-keys`, `wt new-tab`, `warp://`) for a lead; use `worker.cjs`.
