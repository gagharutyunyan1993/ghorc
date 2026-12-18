# With and without a terminal backend (hc, herdr)

Since 0.21.0 the lead starts, feeds, watches and closes workers with `node scripts/worker.cjs` on every host, herdr and
`hc` included ([hosts.md](hosts.md)). This page holds the raw `herdr` and `hc` forms: they stay allowed and guarded
(the tabs guard checks them as before), for a form typed by hand, a lead started by hand, a long-lived tab on `hc`
and the handoff forms. The `hc`-or-`herdr` question is answered by `worker.cjs host`, which `backend.prefer` still
decides when both verify.

ghorc supports two of these terminal backends, either or both installed separately, and works without both:
`hc` (herdr-app, `HC_TERMINAL_ID` set in its terminals) and the older `herdr` CLI (`HERDR_ENV=1`). Before any tab or agent
command run `node scripts/backend.cjs`: it prints `hc`, `herdr` or `none` (with both set, `backend.prefer` decides, `hc` by default; `herdr` counts only
while `herdr agent list` answers). The hooks and the skills use the same detection. The rest of this page describes the
`herdr` forms; the `hc` forms are in the table below and in skills/handoff/SKILL.md.

Tested versions: the live checks quoted on this page ran on herdr 0.9.5. The fixes of ghorc 0.11.4 were checked with fake
`herdr` and `hc` programs in the tests only, not against a live herdr or hc. The `hc` forms (`hc kill`, `hc rm`,
`hc ls --json`, `hc wait <n>`, the Enter of `hc send`, `--cwd` without `--on`) are UNVERIFIED against a live hc: after a
close the lead checks that the name is gone from `hc ls`, and the tabs guard reports a name still listed as `CLOSE?`.
`node scripts/backend.cjs` on herdr also prints `herdr status` (client and server versions) and a warning when
`server_binary_stale` is yes; a restart of the herdr server is the owner's.

| | `hc` | `herdr` |
|---|---|---|
| worker with a role | `hc run --bg --name n --cwd d "<path>\env.exe" GHORC_ROLE=worker claude.exe -n n --model <alias> --effort <e> <permissionArgs> "<task>"` | `herdr tab create --workspace "$HERDR_WORKSPACE_ID" --no-focus --label n --cwd d --env GHORC_ROLE=worker` + `herdr agent start` |
| list / state | `hc ls`, `hc get n` | `herdr agent list`, `herdr agent get n` |
| wait / read / send / close | `hc wait n` / `hc read n` / `hc send n "..."` / `hc kill n; hc rm n` | `herdr agent wait --until idle --until done --until blocked --timeout <ms>` / `read` / `herdr pane run`, then the delivery check / close tab |
| close | `hc kill n; hc rm n`, check `hc ls` | `herdr tab close <tab_id>` (from `herdr agent list`) |

**Without herdr** everything except the handoff tab works through the Agent tool: roles, hooks, status line,
watchdog, `/ghorc:lead`, `/ghorc:brief`, `/ghorc:status`, `/ghorc:setup`. `/ghorc:handoff` writes STATE.md and prints
the `/clear` fallback ([handoff.md](handoff.md#without-herdr)).

**With herdr** you also get `/ghorc:handoff` into a new tab and worker sessions with their own process and effort.
Inside herdr (`HERDR_ENV=1`) every package, every review and the integrator run as a separate herdr tab (a worker)
with a report file; an Agent call is only for scouting up to about 5 minutes and for writing memory, because
background agents inside the lead are invisible to the owner. Tab workers do not reach the ledger. Append `worker.permissionArgs` (the owner's choice at `/ghorc:setup`; `[]` until then) to every worker start, as the candidate gets `handoff.candidatePermissionArgs`. Start
workers with `GHORC_ROLE=worker`, so they get no lead reminder, start no watchdog, never get the lead's handoff block,
and are treated as subagents by the heavy guard (heavy commands and agent starts denied). The variable must be set
when the tab is created:

```
herdr tab create --workspace "$HERDR_WORKSPACE_ID" --no-focus --label <name> --cwd <dir> --env GHORC_ROLE=worker    # note result.root_pane.pane_id
herdr pane wait-output <pane_id> --regex '[>$#%] ?$' --timeout 15000    # the shell prompt (single quotes in bash and PowerShell); on a timeout go on
herdr agent start <name> --kind claude --pane <pane_id> -- -n <name> --model sonnet --effort medium <worker.permissionArgs>
```

After `agent start` returns without `agent_not_ready`, read the screen once with `herdr pane read <pane_id> --source
recent --lines 40`: a dialog goes to the owner, a ready, empty input prompt gets the task.

With the 2.0 service, `worker.cjs spawn` also tells it which pane, folder and session are starting (`ghorc expect`),
and the service answers a known startup dialog there by itself: the folder-trust question (only for a folder under
`ghorc config set trust_roots`), the bypass warning (only with `accept_bypass 1`) and the resume question. For a tab
started by hand, run `ghorc expect --pane <pane_id> --cwd <dir> --title <name>` right after `agent start`. The service
never answers a permission request; what it leaves raises the alert `session_dialog`, and `ghorc status` shows the pane
under `expects` (protocol 4.9, `docs/v2/protocol.md`). `ghorc config set screen_act 0` stops every key and text the
service sends to any pane.

The tabs guard (`docs/hooks.md`) denies a start that misses the name rule, `-n <name>`, the model alias, the effort or
the permission arguments, and a `herdr tab create` without `--cwd` inside the project, and shows the corrected form.
The task goes in as one line that points to a file: `MSYS_NO_PATHCONV=1 herdr pane run <pane_id> "Read <brief file> and do
the task in it."` (from PowerShell without the prefix). The guard denies a `herdr pane run|send-text` whose text has a
newline, a double quote or a backtick, and any text send to a pane that `herdr agent list` shows `blocked` (single keys
such as `send-keys <pane_id> 2 enter` stay allowed, for an answer the owner gives).

`herdr agent start` types the `claude` command into an existing pane's shell, so `GHORC_ROLE=worker herdr agent start`
(or `$env:GHORC_ROLE='worker'; herdr agent start`) sets the variable on the herdr CLI only and the session never sees
it. Checked live on herdr 0.9.5: in a tab created with `--env GHORC_ROLE=worker` the pane shell had the variable; with
the variable set only before `herdr agent start` the session's `GHORC_ROLE` was empty. Check the first worker's
SessionStart line: it must print `role=worker`. Do not tell a worker from the lead by the tab name.

A lead is proven on herdr by its agent name (the `<name>` of `herdr agent start <name>`) starting with
`capacity.leadNamePrefix`, not by the tab label. A lead the owner starts by hand in a herdr pane has no agent name, so
start it with `GHORC_ROLE=lead` (for example `herdr tab create ... --env GHORC_ROLE=lead`, or the variable set in the
shell before `claude`) when `handoff.stickyOnCompact` should apply to it.

The tab of an interlocutor (a second session of the owner that the lead talks to) is opened by the lead too, with the form
the tabs guard allows: the label starts with `capacity.interlocutorNamePrefix` (default `talk-`) and the role goes into the tab,
`herdr tab create --workspace "$HERDR_WORKSPACE_ID" --no-focus --label talk-<x> --cwd <dir> --env GHORC_ROLE=interlocutor`
(PowerShell: `--workspace $env:HERDR_WORKSPACE_ID`), then `herdr agent start talk-<x> --kind claude --pane <pane> -- --model opus
--effort medium -n talk-<x> <worker.permissionArgs>`. With `hc` it is `hc run --bg --name talk-<x> --cwd <dir> env GHORC_ROLE=interlocutor claude ...`.
The guard refuses the tab without the role or with another one, and refuses `GHORC_ROLE=interlocutor` on any other name. The tab
is not a worker: it takes no slot of `tabs.maxWorkers`, shows no flag in the `tabs:` line and is left alone by a clean-up.

The read guard does not apply the media rule to a worker session (it has no `agent_id`), so a worker may read images
and PDFs within the budgets. The limit (`capacity.agents` when the capacity guard is enabled, otherwise bounded by machine load)
counts agents and workers together.

Subagents and workers may not run `herdr agent start|prompt|send-keys` or `herdr pane run|send-keys|send-text`: only
the lead starts sessions and sends prompts.
