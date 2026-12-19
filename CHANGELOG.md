# Changelog

## 2.4.0 - 2026-12-20

### Added
- The stage engine acts (protocol 4.16, engine guide 12). With limit `flow` 2, project mode `act` and item driver
  `controller`, a start writes the step `intended`, then submits `flow:<key>` from the approved formula, with no
  shell; the key `item:stage:SHA:attempt` is never run twice, also across a restart. `ghorc config set flow 2`
  allows it; `ghorc flow mode P act` asks for it.
- Retries with backoff, `once` (after an unclear outcome, `claim_expired`, `no_result` and `lost` included, it asks
  `unclear_once` and never repeats), `on_fail`, `gate: main_green` (a queued run of a gated command, a retry too, is
  cancelled while main is red, with no retry spent), and `on_main_red` run once per red head.
- The subscription limit is a state: flow runs that use claude wait in the queue, the item waits
  `subscription_limit`.
- Storm and quarantine for flow actions (`<project>/flow:<item>:<stage>`; a flow quarantine holds until
  `ghorc clear --storm`, the hour does not lift it), and a brake: more than 12 flow starts of a
  project in 10 min pause it, alert `flow_storm`; `ghorc flow resume P` lifts it.
- Claims with a generation: a `claim` stage keeps one pool run per waiting item, and hands the oldest ready item to a
  run when it starts, in the same write as `starting` (`GHORC_CLAIM` names the claim file). A worker session takes
  one with `ghorc flow claim P` and reports with `ghorc flow done P ITEM --generation N --outcome W [--head-sha S]`;
  the holder is the live session in the caller's pane or terminal as the client reports it, never a session title
  (the CLI always sends it; no session is named; the same trust as the role by environment), one live claim per
  session. A pool run's line is made at its start from the command as approved then (edited since: no hand-out,
  step `not_listed`), and a pool keeps no more queued runs than ready items without a live claim. A second worker
  gets `conflict`, a result of an old generation `stale_generation`. Claims expire (the run's
  timeout; a session 30 min after its last heartbeat); `ghorc flow release P ITEM` frees one.
- `needs_push`: the move waits until the probe sees the named head on the branch; 15 min without it is `not_pushed`.
  A result naming the head its step started on pushed nothing: it asks `head_unchanged`.
- Rollback in three steps (item `driver lead`, project `mode shadow`, machine `flow 0`): a running step lives on, and
  its result moves nothing (step `void`); a run still queued (behind a slot or the subscription limit) is taken back
  (`rolled_back`) and never starts, and in act again the item takes its next attempt. `on_main_red` taken back
  closes, and in act again it starts once more on the same red head.
- A queued step run starts only with the line the command approved at its start gives (program, hash, arguments):
  edited and approved again, it is taken back (`rolled_back`, no retry spent) and the next attempt takes the new line.
- A step `not_listed`, once the formula is approved again, takes the next attempt; an `intended` step whose key is
  no longer the item's closes `gone`.

### Changed
- `flow` limit range 0-2 (was 0-1).
- The hook and the CLI keep `flow resume|release` for the lead and the owner's console; `flow claim|done` are open to
  a worker session.

## 2.3.5 - 2026-12-20

### Fixed
- The sweep (protocol 4.20) tells which process was created first by the Windows process sequence number, not by the
  clock alone: after the clock steps back, a process created before a herdr `claude.exe` that got a reused PID is
  never remembered as its child, nor a process as the descendant of a younger one. A number that cannot be read: the
  child is not taken.
- Mode 2 needs two good mode-2 passes in a row, under 10 minutes apart: a failed pass and any change of the limit
  `sweep` (also to the same value) clear the list of the previous pass.
- A session is in herdr only if `herdr.exe` is the parent or the grandparent of its `claude.exe`: a terminal started
  with `start powershell` from a pane (3 steps) is not, and is never swept.
- Mode 2 ends only what the previous report showed (the first 64), never a candidate hidden by `truncated`.
- The kept-subtree check follows the parent links whatever the clock says: a live `claude.exe` that looks older than
  its parent after the clock stepped back still keeps that parent.
- A pass that finds the clock behind the previous pass runs at once, ends nothing and lists afresh.
- Each pass clears `herdr` on a live record whose `claude.exe` no longer has `herdr.exe` as its parent or grandparent
  (a record of 2.3.4 allowed 4 steps); the mark is only ever cleared.
- Protocol 4.20 states the limits of the kept-subtree check (live parent links only) and that a new descendant of an
  ended candidate is never swept later.

## 2.3.4 - 2026-12-20

### Added
- The service finds the processes that dead Claude sessions left behind (protocol 4.20). The hook names the
  `claude.exe` of its session (`claude_pid`, `claude_created_at` in `session`, at `SessionStart` and
  `UserPromptSubmit`); the service checks it in its own process table (the image, the creation time, and that it is
  the nearest `claude.exe` above the hook) and keeps it in a new table `claudes`.
- A session counts as in herdr only if the hook sends a pane and the service sees a `herdr.exe` above its `claude.exe`
  (at most 4 steps up). Every report is checked again, also for a known `claude.exe`; a failed check changes nothing
  and is logged once per `claude.exe`. Mode 0 records nothing.
- Each pass remembers, in memory, the children of every live recorded `claude.exe` (at most 256 each). Once that
  `claude.exe` is dead, the candidates are those remembered children that still run with the same PID and creation
  time, and their descendants; the PID of a dead `claude.exe` alone never picks one. A restart of the service forgets
  what it saw, so it only misses processes. Never: a session outside herdr, a process of an attempt's Job, the service
  and what runs under it, herdr, any `claude.exe`, PIDs 0 and 4, another account or Windows session, anything older
  than the `claude.exe`, nor a process with one of those under it. A record is forgotten when its `claude.exe` is dead
  and none of its remembered children runs, and at once when it was created before the boot.
- The limit `sweep`: 0 off, 1 report only (the default), 2 kill. A pass every 5 minutes. Mode 2 ends only what the
  previous pass of mode 2 listed too (the first pass after a start or a change to 2 ends nothing), the tree from the
  bottom up, one `service.log` line and one `sweep_killed` event per process. No command line is read, kept or logged.
- `ghorc sweep [--json]` and `status.sweep` list the candidates (pid, image, age, session id and title, rule).
  `ghorc sweep --orphans` also lists `node.exe`, `cmd.exe`, `powershell.exe` and `pwsh.exe` whose parent is gone, as
  the sessions before 2.3.4 left them: report only, never killed.
- Rollback to 2.3.3 is safe: the schema stays version 1, 2.3.3 ignores the new table, fields and limit.

## 2.3.3 - 2026-12-19

### Added
- Priority classes for one queue of runs and leases: K0 30 (red main, merge), K1 20 (merge request CI, steward), K2 10
  (final check), K3 0 (work, the default), K4 -10 (background). `hold` takes `priority` (-10 to 30), and
  `ghorc hold --priority N`.
- Aging: a wait of 45 min raises the rank by one class, again every 45 min, up to K1. It changes the order and the
  reserve, not the stored priority.
- `heavy_reserve` (default 1, 0 = off, up to `heavy_slots - 1`): the free heavy slots kept for K2 and above; the rest
  waits with `heavy_reserved`. With one heavy slot (the default) nothing is kept.
- `status.slots.heavy.waiting` lists the waiting leases with their class and rank; the window shows them.

### Changed
- With something of the service running, K2 and above waits for the processor only from 85 %; work (0 to 9) from 70 %
  as before. Background (below 0) does not start at 70 % or above even when nothing runs.

### Fixed
- A `submit` priority outside -10 to 30 is clamped to it (not refused), so no value outranks K0.
- The window shows the processor limit that applies to the waiting run (85 % from priority 10, else 70 %);
  `load` has `max_cpu_urgent_percent`.
- `limits` lists `flow`, and `set_limits` checks its range.

## 2.3.2 - 2026-12-19

Not released alone: shipped in 2.3.3.

### Added
- Owner gates answered from the phone (protocol 4.19). `ghorc gate ask --project P --gate G --subject S [--reason R]`
  sends the owner one Telegram message with two buttons (Allow once, Refuse; the labels are Russian); `allow <id>` /
  `deny <id>` may be typed instead. Only the stored private chat, tapped or written by that user, is heard.
- A grant opens one gate and subject of one project, once, within 30 min of the tap. `ghorc gate take` exits 0 and
  uses it, 1 when there is none, 2 when it cannot tell.
- No pipe command, CLI option, file, environment variable or config key creates a grant; only the poll of Telegram
  does. This is no boundary against an elevated process, which can read the token and write the database.
- `ghorc gates`, `status.gates_open`, events `gate_asked`, `gate_granted`, `gate_refused`, `gate_used`,
  `gate_expired`. An ask lives 2 h; at most 10 per project and 20 over all projects per hour. An attempt may ask and
  take.
- Only a project the service knows (from a session or a `submit` in its folder) may ask; another name is `not_found`
  and nothing is sent.
- At most 20 answers of one poll are read; the count of the dropped ones is written to `service.log`.

### Changed
- While an ask is open, Telegram is polled every 15 s (otherwise once a minute, as before).

## 2.3.1 - 2026-12-19

### Added
- The watch of the flow (protocol 4.18): a project with `watch` in `.claude/ghorc.json` is looked at every 60 s.
  Alerts `lead_missing`, `talk_missing` (no live session of that name for `grace_s`), `flow_stalled` (a step not taken
  for 10 min), `main_red` (30 min, again at 2 h), `merge_waiting` (45 min at the gate of main), `order_missed` (no run
  for 2 periods; not while orders are off or the service drains) and `slo_<name>`. Every threshold is set in `watch`, which counts only as `orders approve` recorded it.
- `flow_stalled` and `merge_waiting` are one alert per project, naming at most 5 items (the longest waiting first, the
  others counted as `+N`); an item that joins ends the `ack` of the alert, which is then told again with the next repeat.
- Where herdr does not answer, a `lead-*` / `talk-*` record counts as live only if it is not lost; a record without a
  pane (a session outside herdr) is judged by that alone, so an idle one raises no alert until it is marked lost.
- Probe results may carry `metrics` (at most 16 numbers); their bounds come from the approved `watch.slo` only.
- A watch alert goes to the `lead-*` and `talk-*` panes of the project, to the alarm command and to the window, and is
  repeated every 15 min until `ghorc ack <alert id>` (the lead or the owner; refused from an attempt, a subagent and a
  worker) or a Telegram reply `ack` / `ack <id>` of the stored chat (`ghorc notify telegram --poll`, a short process
  the service starts only while an alert waits and a token exists). A Telegram reply stops only what the alarm command
  had told before it was sent. `ack` refuses an alert that does not wait for one. A condition that cleared and came back
  is told at once.
- An alarm command that fails is an alarm of its own, `alarm_undelivered`, told in the panes and the window at most once
  an hour per reason.
- `ghorc watch`, `status.watch`; the window shows each rule of each watched project, and toasts the alerts of the watch.
- `ghorc doctor --alarm` calls the alarm command by itself when the service is down or its watch pass is older than
  3 min; the window shows both.

### Changed
- The alarm command of a watch alert gets the alert's `id`; `ghorc notify telegram` ends its text with `ack <id>`.
- `flow mode act` is still refused: act is not in this version.

## 2.3.0 - 2026-12-19

### Added
- The flow of the stages (protocol 4.16), first night in the shadow: a project describes the stages of its items and
  the moves between them as a formula (`flow` in `.claude/ghorc.json`), read strictly and approved with the orders
  (`flow` joins `list_hash`; the list gets `flow:<command>` and `flow:probe:<name>`). The service moves items by facts
  only (the result of the step, the `ci` and `review` facts of the current head, a new head, the time of a stage) and
  starts nothing but the probes: what would start is a step `would` and a line of the journal. A step has one key
  `<project>|<item>:<stage>:<sha>:<attempt>`, written before its run, so a restart repeats nothing.
- Probes: project commands that bring facts and items in a result file (`GHORC_RESULT`, in the home of the service):
  at most 16 KiB, strict JSON, unknown fields refused; nothing of it reaches a command line or a pane.
- A red main branch (a `failed` `ci` fact on its head) holds the commands with `gate: "main_green"`; after two
  failures in a row on the same head `on_main_red` would start. `passed` on the head of main clears it, on a newer
  head or on the red one (a pipeline run again); each pass also reads the last `ci` of the head of main, so a missed
  event heals. One failure counts once, whether the pass or its event saw it first. `on_main_red` and `decider` may not name a `paid` command.
- A line whose value is not known yet (`{sha}` before a head is seen) waits for it (`wait_reason` `head`); a line
  with `{cause}` and no cause asks for a decision (`no_cause`): the cause is set on entering the stage, never later;
  a value that breaks its rule asks too (`bad_line`). A step that succeeded with no
  result word fails with the cause `no_result`.
- A probe taken out of the formula, or whose whole `flow` section went (also in a project with no item), is closed
  when its run ends: its result file is removed unread. The result file
  is opened first (a link itself, never followed) and the open handle is checked. `flow` replies carry at most 200
  items (`truncated`), and `flow journal --diff` looks through the newest 5 000 lines of the project.
- The limit of the subscription holds what uses `claude`; time held does not count for the stage.
- `ghorc flow [P]`, `flow show|journal [--diff]|check`, `flow add|set|driver|mode` (the lead and the owner's console;
  `mode act` is refused until 2.3.1), `status.flow`, limit `flow` 0/1 (default 1).
- Tables `flow_items`, `flow_steps`, `flow_journal`, `flow_cards`, `flow_claims` (the schema version stays 1: 2.2.1
  opens the database and reads none of them).

### Changed
- A fact of a probe neither opens nor closes the gate of `review_cmd`: a head it moves keeps the owner of the branch
  but starts no review until a fact without a source tells of it, and its `ci` is kept apart from the owner's, which
  is the one the gate reads. A probe does not change whether a head is a draft: in the shadow the probes are the only
  processes of the flow.
- `.claude/ghorc.json` longer than 1 MiB is not read at all (orders, flow, `review_cmd`); its length is checked on
  the open file before the read.
- The refusal of a command to an attempt lists every read, `flow` among them.

## 2.2.2 - 2026-12-19

### Added
- Check receipts: `ghorc receipt put` records through the service that a local check of a commit passed or failed
  (profile, hash of the test set, time; `--tests-from-diff` when the set was chosen from the diff); `ghorc receipt
  check --base REF` tells a CI job on the same machine whether a receipt counts (exit 0 and one line; 1 it does not;
  2 cannot be judged), so it need not run the tests again. `ghorc receipts` lists them. Reading needs no pipe and no
  administrator rights; only an elevated client that is not a process of an attempt writes through the pipe. Kept 14
  days, at most 1000 commits per project (protocol 4.17, engine guide 11). A seatbelt, not a security boundary.
- Receipt policy: `ghorc receipt policy set|show` keeps in the service, not in the branch, the globs of the files a
  receipt never covers. A receipt does not count without a policy, when the commit touches such a file or a file the
  base changed too, when it changes nothing against the base, or without `--tests-from-diff`.
- A receipt does not count for a commit that changes a submodule: the files inside it cannot be held against the
  globs.
- A policy file whose globs `policy set` would refuse (none, `\`, `..`, too many or too long) is exit 2, not a policy.
- `ghorc submit --wait`: waits for the attempt and exits with its exit code (fixed codes 120-125 for the other ends;
  a failed program's nonzero code whose low byte is 0, 75 or 120-125 is reported as 1).
- Heavy places: a check before a merge takes `priority: 10`, background work 0 (engine guide 3).

### Fixed
- The alarm command finds the state directory: the default one is given `--home`, and attempts get `SystemDrive`, without
  which the folder of ProgramData was not found (since 2.2.0 no alarm reached Telegram).
- The alarm command runs at normal priority with no CPU ceiling and has 90 s: on a loaded machine it timed out.
- `doctor` and the receipts count a DACL with no entries, or with an entry that is not a plain allow or deny, as open
  to a foreign writer.

## 2.2.1 - 2026-12-19

### Added
- The service reports the end of an attempt to the lead (`ghorc reports --take`): a headless worker started by
  `ghorc submit` may only read and cannot run `ghorc report`. It does so for an attempt with `uses: ["claude"]` or with
  the new field `submit.args.report` (`ghorc submit --report`): `succeeded` is `done`, any other end `blocked`,
  `cancelled` gives no report, nor do the attempts of the service (`order:`, `review:`). The report is written with the
  outcome, so a restart loses and doubles none.
- Limit `run_reports` 0/1 (default 1): 0 turns these reports off.

### Fixed
- Program pinning accepts a listed program written with 8.3 short names (`C:\PROGRA~1\...`): the written path
  is expanded to its long name before it is compared with the name the file system gives the held file. A junction
  or a link on the way is still refused.

## 2.2.0 - 2026-12-19

### Added
- `ghorc install --migrate-from OLD_HOME` copies the database (after a checkpoint), `runs\` and the logs of the state
  directory of 2.1; the old one is left as it is. It prints the settings it takes on trust, carries over no unfinished
  attempt, no listed command and no `differs` mark, refuses a reparse point, and prints the line to replace in the hooks
  of `~\.claude\settings.json` (it does not change that file). The old database is not taken as a file: a new one is
  made and the rows are written into it; a table, index, trigger or view outside the schema refuses the whole, and
  rows whose key is not the one of their data are left out and counted.
- `ghorc install` registers a third task `<prefix>-window` (at logon, highest rights, `ghorc-app.exe --tray`); `ghorc
  update --relaunch-window` runs that task instead of starting the window itself.
- `ghorc install --herdr PATH` (default: `herdr.exe` of the PATH of the administrator terminal) copies the herdr client
  to `C:\Program Files\ghorc\herdr\herdr.exe` and prints its source, place and SHA-256; the service calls only that copy.
- `ghorc doctor` checks the owner and the access of the state directory and of the program directory, the run level of
  the tasks and the copy of herdr.
- `ghorc alarm test --project P [--notify]` (command `alarm_test`): one test line into the panes of the `lead-*` and
  `talk-*` sessions of the project, by the rules of an alert line; no alert is recorded.
- `orders approve` answers with `allowed`: each command, the full path and SHA-256 of its program, and a warning when
  the program or a file it is given can be changed without administrator rights, or when the program runs settings and
  scripts from the project folder (`claude`, `git`, `node`, `npm`, ...).
- `orders --project P` answers with `list_hash`; `orders approve P --expect <hash>` refuses when the file gives another.
- `alarm test` says why it reached no session (`reason`), and `notify` is `sent`, `not_configured`, `failed` or `off`.

### Changed
- The default review depth is medium (was high).
- Every review role runs at effort medium (reviewer-critical, finding-verifier, skill-reviewer); the models stay.
- The installer is for all users: it asks for administrator rights and installs into `C:\Program Files\ghorc`; it
  writes no `Run` entry and removes the old one.
- The window runs elevated, keeps its log and WebView2 data in the state directory, and its update button copies the
  command for an administrator terminal instead of running it. The tray item "start with Windows" is gone: the task
  `ghorc-window` starts the window. It does not read `GHORC_PIPE`.
- The uninstaller removes no folder of the user profile, also with "delete the application data": the window profile
  of 2.1 stays (docs/v2/update.md says how to remove it).
- A command of `orders` or `review_cmd` that differed stays stopped until `ghorc orders approve P`, though the file says
  the approved line again or the service restarts.
- The service runs with the highest rights: tasks `ghorc-daemon` and `ghorc-check` have `RunLevel HighestAvailable`, their
  program must lie under Program Files (`install` refuses otherwise; `--test-exe-anywhere` only for a test prefix).
- State directory `C:\ProgramData\ghorc\<account>\` (by API), owned by Administrators, `D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`;
  made by `install`, not by the service; a foreign owner refuses the start and `install`. The Telegram token and chat id
  are read from it, not from the profile; `ghorc notify telegram --home DIR` for a test service.
- The service takes `--home` and `--pipe` from its arguments only; it reads neither `GHORC_HOME`, `GHORC_PIPE`,
  `LOCALAPPDATA` nor `USERNAME` (the account comes from the token). Attempts and alarm commands get the machine's `PATH`
  and `SystemRoot` (HKLM, by API) plus the directory of ghorc, without the account's part.
- The task XML is written into the state directory, not `%TEMP%`; the alarm of `doctor --alarm` no longer falls back to
  `%TEMP%`.
- An approval is per command, not of the whole `orders` array: a command that differs waits alone. Old approvals are
  dropped at the first start, with `orders_changed`: run `ghorc orders approve P` again.
- `reactions.review_cmd` needs `ghorc orders approve P` too; without it no review runs and `orders_changed` says so.
- `orders approve` and `alarm test` look a bare program name up in the service's `PATH` (the machine's and the
  directory of ghorc), never the account's: a program of the profile (`claude`, ...) is written with its full path.
- A run starts only an `.exe` (`batch_file` for anything else, not only `.cmd` and `.bat`), judged by the name the file
  system gives the file.
- `ghorc update` copies the installer to `<state directory>\update`, prints the path and SHA-256, and runs that copy
  only with `--yes <sha256>` of it; without the sum or with another one the service is left alone. `--force` no longer
  takes a 2.2 service back to 2.1. The button of the window copies `ghorc update --relaunch-window`.
- `ghorc update` of the installed program (Program Files) takes the installer of the newest plugin of the cache above its
  own version, and moves its running exe to `ghorc.exe.old-N` so that the installer can replace it.
- An existing state directory named by `--home` is taken only with the protected access or when empty.
  One protected by a prerelease build of 2.2 is taken with what it holds: check the files below it with `icacls`, or
  make it anew.
- `doctor --alarm` that cannot make Administrators the owner of its files writes none and ends with 1.

### Security
- Pipe DACL `O:BAG:BAD:P(A;;GA;;;SY)(A;;GA;;;BA)S:(ML;;NW;;;HI)`; the client accepts only a pipe owned by Administrators;
  the service also refuses a client whose token is not elevated (`TokenElevation` by PID), reads included. The named
  mutexes of the service and of `update` get the same descriptor.
- A client without elevation is told apart from "no service": the CLI says it needs an administrator terminal, the
  `SessionStart` note says the service takes only administrator clients; hooks `--status-only` stay silent with code 0.
- `install`, `uninstall` and `update` (but `--check`) without elevation refuse before any change (before `drain`), code 1.
- The service runs only listed commands out of a project's files: `argv` word for word, the program by its full path
  taken at approval (not looked up in `PATH`). Its file is hashed where the process is created, held against writes
  until then, and matched with the image of the new process. A branch that starts with `-` or a `sha` that is not hex
  starts no review. The list does not cover what a program reads and runs by itself (project config, script files, DLLs
  in the project root, `PATH` of the child).
- A worker session and a subagent may not run `alarm test`.
- `install`, `uninstall`, `update` and the service first make Administrators the default owner of what they create
  (`TokenOwner`; a terminal of Git Bash makes the account the owner otherwise); when that fails they refuse, code 1.
- `C:\ProgramData\ghorc` and the state directory are opened without following a reparse point: a junction or link
  there, or an existing one that is not owned by Administrators or SYSTEM with the protected DACL, refuses `install`,
  the start of the service and `doctor` ("remove C:\ProgramData\ghorc from an administrator terminal and run install
  again"); nothing is repaired. New ones are made by `CreateDirectoryW` with `O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`
  at once; the access of a state directory is never changed down its tree.
- The service refuses to start (a line in `service.log`) and `doctor` says FAIL when `ghorc.db` (and its journal), the
  Telegram token or chat id, or the copy of herdr is owned by another account, or the copy or its directory may be
  written by one; the task XML is checked the same way before `schtasks` reads it.
- `update` runs `schtasks.exe` of System32, never one beside it; `install` compares the prefix without case
  (`--prefix GHORC` is `ghorc`) and requires the directory of its program to be written by administrators only.

## 2.1.0 - 2026-12-19

### Added
- Ladder of silent workers: a worker whose turn ended with no report is due a line 90 s after the `Stop`, then 3, 6, 12,
  24, 48, 60 and 60 minutes apart, up to `ladder_max` (default 8). `ladder` 1 (default) only records `ladder_step`
  events and logs "would type the line"; 2 types the line into the worker's pane; 0 is off. With `screen_act` 0 or an
  unverified herdr, 2 acts as 1. A report, a turn of 10 minutes or a prompt of its own starts the count over; herdr
  failing, a subscription limit, a limit episode or a quarantine freeze it. `status.sessions[].ladder`; with 2, alarm
  `ladder_exhausted:<session_id>`.
- Quarantine of a name: more than 5 starts in an hour (`expect`, or the first `session` of a worker that had none) refuse
  its `expect` with `conflict` until the hour has room again; alarm `session_quarantined:<name>`. `ghorc clear --storm
  NAME` lifts it.
- Limit episode: a subscription limit (screen or guess), two sessions refused within 10 minutes or one refused again
  opens it; one continue line and one `expect` in 30 minutes, no more lines after three refused ones, alarm
  `limit_episode`, `status.episode`. A good turn of the session that got the continue line, `ghorc clear --limit` or 70
  quiet minutes with no limit standing close it; then, for an hour, the waiting lines go one at a time.
- Alarm `starts_idle:<project>`: 3 new workers in 30 minutes that took no work in 5 minutes (starts closer than 2
  minutes count as one). The service only tells. It does not depend on herdr: an open breaker does not stop its count.
- `session_quarantined` and `starts_idle` also go as one line into the panes of `lead-*` and `talk-*`.

### Changed
- While a limit episode is open, `expect` passes once in 30 minutes; a repeat for the same pane passes. So
  `worker.cjs spawn` then holds a lead's start (`lead-*`) too: at most one fresh start in 30 minutes on the whole
  machine.
- `worker.cjs spawn` on herdr now holds a start that `ghorc expect` refuses with `conflict` (storm, quarantine, limit
  episode): no agent is started, the empty tab is closed, the code is `held`. A dispatcher of a project's own has to do
  the same. Any other error of `expect` lets the start go on.
- With `ladder` 2 the `silent` report of a worker comes when the 4th step of its ladder is due (about 22 minutes; after
  the last step if `ladder_max` is under 4), or when a line has not gone for 10 minutes, not 10 minutes after the
  `Stop`.
- The `SessionStart` hook, in both modes, appends `export PATH="<directory of ghorc>:$PATH"` to
  `CLAUDE_ENV_FILE` once, so `ghorc report` works in the Bash commands of every session, without the plugin's `bin/`
  on the PATH.

### Fixed
- The grey prompt suggestion of Claude Code in an empty input no longer counts as a draft: the service reads the input
  with `--format ansi` and skips the dim tail. Since 2.0.11 it kept back the alarm lines to `lead-*` and `talk-*`, the
  continue line after a limit and the ladder lines in a pane that showed a suggestion.

### Rollback to 2.0.16
- Safe: it skips the new fields of the `holds` and session records and the saved `ladder` limits, and reads the new alarm
  kinds and the event `ladder_step` as `unknown`.

## 2.0.16 - 2026-12-19

### Added
- Project orders: the key `orders` of the main checkout's `.claude/ghorc.json`
  (`[{name, cmd, every_s | at | on, cooldown_s?, timeout_s?}]`); a linked worktree's or a branch's file is not read.
  The service runs them by itself, even with no lead: every N seconds (at least 60), once a day at `HH:MM` local
  time, or after events of that project (`alert_raised`, `session_status`, `report_received`, `fact_received`,
  `run_finished`; at most once per `cooldown_s`, at least 60). A run is an ordinary `submit`: no shell, `cwd` is the
  main root, `task: order`.
  - Approval: nothing runs before `ghorc orders approve <project>` (the lead or the owner's console). An edit of the
    approved list or a new folder raises `orders_changed` and stops the project's orders until a new approval. The
    approval covers the list and the folder, not the scripts the commands start.
  - One folder is one project: a second project name on the folder of a project seen in the last 7 days gets no
    orders. A project not seen for 7 days has its orders stopped.
  - `ghorc orders [--project P]`, `ghorc order run PROJECT NAME`, `status.orders`. 3 failures in a row raise
    `order_failing`. Finished runs kept: the newest 50 per order, none older than 7 days. `ghorc config set orders 0`
    turns them all off.
  - `session_status` events now carry the project of the session.

### Changed
- The hooks deny `ghorc orders approve` to workers, subagents and daemon attempts, and `ghorc order run` to subagents
  and daemon attempts.
- The lead skill has a line on orders.
- Rollback to 2.0.15 is safe: it does not read the `projects` and `orders` tables or the saved `orders` limit, skips
  `project` in `session_status`, and reads the alarms `order_failing` and `orders_changed` as `unknown`. Runs already
  submitted by orders are ordinary attempts and are finished.

## 2.0.15 - 2026-12-19

### Added
- The subscription limit is one state per machine, `status.limit {until, kind: "subscription", source: screen|guess}`.
  A run may say `uses: ["claude"]`: such runs and the service's review wait (`wait_reason: subscription_limit`) and
  start after `until`. A session waiting for the reset is not reported silent and not marked lost. The service never
  switches accounts, restarts sessions or closes panes because of the limit.
- Quiet limit: two runs with `uses: ["claude"]` of different works end by themselves less than 10 s after their start,
  less than 10 minutes apart, with no longer such run between them: a limit of 1 hour and the alarm
  `subscription_limit_guess`. The service's reviews do not count.
- Watch fuse: a pass that would mark more than half of at least 5 sessions changes nothing and raises `probe_suspect`
  (at most once an hour). The first start over a 2.0.14 base marks long-quiet sessions as lost with no event.
- `ghorc clear [--limit [--screen]] [--probe] [--storm NAME]`: for the lead and the owner's console only.
- herdr: the service asks the herdr server (`herdr status server --json`) at start, every 10 minutes and when the
  breaker closes. It presses keys on dialog and limit screens only for a verified server version (`herdr_verified`,
  default 0.9.5); otherwise the alarm `herdr_unverified`.
- Breaker on herdr calls: 3 broken connections in a row open it; one probe after 1 s doubling up to 60 s, at least
  15 s apart; waiting lines are kept. The alarm `herdr_failing` once per outage after 2 minutes;
  `status.herdr.failing_since`.
- Start storm: `expect` with one title 3 times in 10 minutes (the same pane counts once), or a branch review that ends
  `start_failed` 3 times in 10 minutes: the alarm `spawn_storm`; further starts are refused until
  `ghorc clear --storm NAME`.
- `docs/v2/troubleshooting.md`.

### Changed
- The hooks deny `ghorc clear` to workers, subagents and daemon attempts.
- The lead skill has a line on the service's holds.
- Rollback to 2.0.14 is safe: it does not read the `holds` table and the `uses` field, and reads the new wait reason and
  alarm kinds as `unknown`.

### Requires
- A herdr whose `herdr status server --json` works (checked with 0.9.5).

## 2.0.14 - 2026-12-19

### Added
- Project facts. `ghorc fact --project P --branch B --head-sha S --kind ci|review --state S [--check --url --log-file
  --owner-title --draft]` and `ghorc fact show <id>`. The service never calls GitLab or GitHub: the project's engine or
  the lead sends the facts.
- Red CI (`failed`): one line of at most 70 characters, `[ghorc] CI failed on <branch>: ghorc fact show <id>`, to the
  branch's implementer session (`owner_title`), only while it is idle with an empty input; `screen_act 0` holds it. No
  log text, path or link goes into the pane. One line per branch, SHA, check and state, at most 3 per head; the head is
  checked again before the keys. Without `owner_title`, or with no such session in a pane for 10 minutes, the lead gets
  a `blocked` report instead.
- Review per head SHA: after the implementer's `done` and a minute of quiet the service runs `reactions.review_cmd`
  from the main checkout's `.claude/ghorc.json` (never a branch's), without a shell, with `{branch}` and `{sha}` as
  whole arguments. The verdict comes as `ghorc fact --kind review` within 2 hours of exit code 0. After the third failure
  on a head the lead gets a report and there are no more runs.
- Branch names: only `[A-Za-z0-9._/+@-]`, no `..`, no leading `-`.
- A repeated fact fills the stored one; its empty fields erase nothing.
- `status.reactions` (the latest 16 branches) and the `fact_received` event.

### Changed
- The hooks deny sending `ghorc fact` to subagents and daemon attempts.
- The lead skill has a line on reviews and red CI.
- `scripts/count-rust.cjs` no longer counts `pub(crate)` and `pub(super)` test modules.
- Rollback to 2.0.13 is safe: it does not read the `facts` and `heads` tables and reads `fact_received` as `unknown`.

## 2.0.13 - 2026-12-19

### Added
- Worker reports. `ghorc report --state checkpoint|needs_input|stuck|blocked|done|waiting --text T` is stored by the
  service and never typed into a pane. A `lead-*` or `talk-*` session sends no report. The service marks a named worker
  `silent` 10 minutes after its turn ends without a report.
- Without a model the service batches the reports and wakes the `lead-*` session of the project with one line, only
  while it is idle with an empty input; not after its handoff is sent; `screen_act 0` holds the line.
- `ghorc reports [--take]` and `ghorc wake done --outcome silent|digest|tell|act --reason R`; a session that is not
  `lead-*` may not take reports or close a wake. `tell` (at most 240 characters and 2 sentences) and `digest` (at 8
  items or after 4 h) go to the owner through the alarm command.
- `status.reports` and the `report_received` event.

### Changed
- The hooks deny `ghorc reports --take` and `ghorc wake` to subagents and daemon attempts.
- The lead skill and the worker roles add `ghorc report` next to the report file. `session` carries `terminal` (hc).
- Rollback to 2.0.12 is safe: it reads the same database and reads `report_received` as `unknown`; after the next
  update, a session it reported on and that had already stopped gets no `silent`.

## 2.0.12 - 2026-12-19

### Added
- Usage-limit screen. The service sees the limit screen of a session in a herdr pane, presses Enter on `Stop and wait`
  and reads the reset time. After the reset it reads the screen again and types one continue line. With a reset time it
  cannot read it waits 1, 2, then 4 h (weekly limit: 6, 12, 24 h); after 3 such lines only the `session_limited` alarm.
  Shown in `status.sessions[].limit`.
- Startup dialogs, `ghorc expect`. On herdr `worker.cjs spawn` calls it between tab create and agent start. For up to
  120 s the service answers known dialogs in that pane only: folder trust (only for a folder under `trust_roots`, empty
  by default; the screens of Claude Code 2.1.352 and 2.1.353), resume from summary, and the bypass warning (only with
  `accept_bypass 1`, off by default). Never a permission prompt. An unknown screen raises the `session_dialog` alarm.
- `ghorc config set screen_act|accept_bypass|trust_roots` and `ghorc screen classify FILE`. `screen_act 0` stops every
  key and text the service sends to a pane, the `/clear` and alert lines included; the log says what it would press.

### Changed
- A lead stopped on a usage limit is no longer sent `continue` every 30 minutes: it waits for the reset, as above.
- The hooks deny `ghorc expect`, `set_screen` and `config set` to subagents and daemon attempts.

## 2.0.11 - 2026-12-17

### Added
- Alert line. While `queue_stuck` or `engine_idle` is active, the service types the alert text as one line (up to 70
  characters) into the herdr pane of every `lead-*` or `talk-*` session of the project: when the alert starts and then
  at each alert repeat; only into an idle pane with an empty input field; retried for up to 10 ticks. Shown in
  `status.nudge_lines` (`kind: alert`).

## 2.0.10 - 2026-12-16

### Fixed
- The lead nudge looks for `HANDOFF.md` from the session folder up to the root of the repository or worktree, so a
  lead that did `cd app` is found too.
- Only a `lead-*` session in a folder related to the folder of `HANDOFF.md` counts as the new lead that cancels the
  nudge. Unnamed workers no longer cancel it.

## 2.0.9 - 2026-12-16

### Added
- Lead nudge. A `lead-*` session that stays idle in a herdr pane for 10+ minutes after its `HANDOFF.md`
  (`status: SENT`, its own `old_session_id`), with no new lead in that folder, is sent `/clear` and then a line
  asking to read STATE.md and HANDOFF.md and continue. A lead stopped on a rate limit is sent "continue", repeated
  every 30 minutes. Sessions report their herdr pane (`pane`).
- Load gates. New tasks wait while the CPU is at 70 % or more (one-minute average) or the kernel pools hold 14 GiB or
  more. This does not apply when the service runs nothing of its own. Tasks and their children run at below-normal
  priority.

## 2.0.8 - 2026-12-14

### Added
- `/ghorc:mr-review` mode `review.verify: "p0p1"`: one verifier checks the confirmed P0 and P1 findings of all
  reports at once, instead of one `finding-verifier` per report. The default `each` keeps the old behaviour.
- `/ghorc:ticket` small size (`ticket.small: true`, `--size small`): goal and criteria, code, checks, review and
  delivery, without Spec, Plan, Tasks, Analyze and the two owner gates. `ticket.cjs` checks the boundary: at most 3
  files, none under `criticalPaths`. Delivery only from the reviewed branch. Both modes are off by default.

### Changed
- The `lead`, `setup` and `brief` skills are written in a plain tone, with the reason next to a rule.

## 2.0.7 - 2026-12-13

### Added
- Each session carries its name: `session_title` (`-n`, `/rename`), else the herdr/hc pane id. It is in
  `ghorc status` (`title`, protocol 4.5) and in the window row instead of "Claude session".

## 2.0.6 - 2026-12-13

### Fixed
- `UserPromptSubmit` reports `working` (protocol 4.5), so the status-only hook can run once per prompt instead of
  once per tool call.
- The window names a linked git worktree after its main repository, so all worktrees of a project are one row.

## 2.0.5 - 2026-12-13

### Added
- `ghorc hook <Event> --status-only`: for a project that keeps the 1.1.x guards. The hook only tells the service the
  status of the session, so the window shows it: no check, no output, no deny, exit code 0, silent without the service.
  The hooks block for `.claude/settings.local.json` is in `docs/release-2.0/README.md`.

Note: this build is needed. An older one does not know the flag and runs the guards.

## 2.0.4 - 2026-12-13

### Added
- Once a minute the service writes a `load …` line to its log (`service.log`): the time a process start takes,
  processes, threads, commit, paged and nonpaged pools, handles in all and of the System process. It starts no process
  and uses no WMI.

### Changed
- Successful answers to read commands (`status`, `events`, `list` and others) are no longer logged, so the log holds
  days, not hours. Refusals and commands that change something are still logged.
- The wait after a slow process start now ends only after 3 starts in a row quicker than 300 ms.
- The `machine_pressure` alarm rings while starts are slow (or processes are too many) for 62 s, or while the wait has
  lasted 5 minutes.
- While only the quick starts are missing, the window says that the machine is recovering and shows the last start.

Why: the review of the failure of 13 December. The service log did not keep the night of the failure, and new tasks
resumed on the first quick measurement.

A rollback to 2.0.3 works.

## 2.0.3 - 2026-12-13

### Fixed
- `restarts_24h` in `ghorc status` is now the number of service crashes in 24 h (normally 0), not of all starts. A planned
  restart (a drain: update, install), the first start and a start in a new Windows session (restart, "Shut down" with
  fast startup, sign-out) are not crashes. The window is yellow from 1 crash and red from 2. The alarm of the check is
  raised from 1 crash; its stamp is now the file `alarm-stamp.txt`.

Why: after three updates in one night the window showed "The service keeps crashing: 4 restarts in 24 h."

A rollback to 2.0.2 works: it reads the database.

## 2.0.2 - 2026-12-13

### Added
- The service watches the number of processes of the machine and how long a process start takes (a probe once in 60 s,
  without a console). With `max_processes` processes or more (1500; the wait ends 5 % below it) or a start of
  `max_spawn_ms` (1000) or longer, new tasks wait with the reason `machine_pressure` and running ones go on. An alarm is
  raised after about a minute.
- Both limits are on the "Settings" screen and in `ghorc config`; `ghorc status` has a `load` field.

### Changed
- The database stays readable by 2.0.1 after a rollback.
- Values in the database that the service does not know are read as `unknown`.

Why: on 13 December the machine stopped starting processes at 40 % CPU with 30 GB of free memory.

## 2.0.1 - 2026-12-13

### Added
- A "Settings" screen in the window and `ghorc config`: tasks at once in total, heavy checks at once, tasks of one
  project at once, and memory to keep free. The service saves them and applies them at once; running tasks are not
  interrupted.

### Fixed
- A window restarted by `ghorc update` kept the output pipe of the calling command open.
- Saved limits that are damaged or out of bounds no longer stop the service from starting.

## 2.0.0 - 2026-12-13

First stable release of ghorc 2.0, for Windows 11 only. Since 2.0.0-rc.2 only texts of the window changed: an empty
window says where tasks and sessions come from, and the task line reads "N running, up to M at once".

### Changed
- A background service, `ghorcd`, runs and tracks the work.
- The native `ghorc.exe` replaces the JS hooks of 1.1.x.
- A desktop window, `ghorc-app`, comes with the installer.
- The plugin has its own marketplace entry, `ghorc-v2` (`ghorc@ghorc-v2`), apart from the 1.1.x one.

## 2.0.0-rc.2 - 2026-12-13

Second pre-release candidate of ghorc 2.0, for Windows 11 only.

### Added
- The mark and the icons are built from SVG masters.
- The window is in Russian and English: the language of Windows by default, with a switch.
- `ghorc update` and the "Update" button of the window: the installer travels in the plugin package, and running
  tasks are not killed.
- The README of the release is in two languages, Russian and English.

## 2.0.0-rc.1 - 2026-12-12

Pre-release candidate of ghorc 2.0, for Windows 11 only. 1.1.x stays as it is.

### Changed
- A background service, `ghorcd`, runs and tracks the work.
- The native `ghorc.exe` replaces the JS hooks of 1.1.x.
- A desktop window, `ghorc-app`, is added; the installer puts it there with the service.
- The plugin has its own marketplace entry, `ghorc-v2` (`ghorc@ghorc-v2`), apart from the 1.1.x one.

Install and update: [docs/v2/update.md](docs/v2/update.md) (in Russian). For engines that hand work to the service:
[docs/v2/engine-guide.md](docs/v2/engine-guide.md) (in Russian).

## 1.1.1 - 2026-12-11

### Changed
- The hook timeout of `context-guard.cjs` is 10 seconds in all four entries of `hooks/hooks.json` (was 5): under load
  the hook ran out of time and the call went through unchecked.

### Added
- The role `GHORC_ROLE=interlocutor`: a second session of the owner that talks to the lead. Every hook treats it as a
  worker, never as a lead.

### Security-relevant
- `heavy-check-guard.cjs` allows the interlocutor one thing a worker is denied: a call that is a single
  `herdr pane run|send-keys|send-text` command, with no second command, redirection or command substitution. Its
  subagents get no exception and it may not `hc send`. Nothing changes for the lead, workers and subagents.

## 1.1.0 - 2026-12-03

### Changed
- `/ghorc:mr-review` runs the three bundled Claude Code review skills on the request's exact range at every depth:
  `/code-review <depth> --max-findings all <base>...<head>`, `/security-review` (its embedded diff against
  `origin/HEAD` is replaced by the range) and `/simplify` in report-only mode, each in its own subagent and all
  three in parallel; `code-review` and `security-review` on Opus, `simplify` on Sonnet. Each skill report is a
  finder report in the existing line grammar, checked by its own `ghorc:finding-verifier` and mapped by
  `review-map.cjs` as before. Lens finders now run only where they add an angle the skills do not aim at: `sil`
  and `com` at `xhigh`, `cal` at `max`, `acc` when a ticket is given, `sec` in place of `/security-review` when
  `refs/remotes/origin/HEAD` is missing. mr-review is experimental, so this changes behaviour in a minor.
- `--simplify` is still accepted and changes nothing: `/simplify` always runs. The line
  `built-in layer not available, ran lens pass only` is gone.
- `ghorc:finding-verifier` tries to refute a finding before it confirms it: it names the trigger, checks that a
  caller or an allowed input reaches it, reads the guards and the real input range, reads the scope of a cited rule,
  and never uses a severity change to soften a scenario it showed cannot happen. A verifier brief names the check of
  its report, and missed problems are looked for only within that check.
- The ticket Review stage runs the same engine on the ticket's range by default, at both sizes: the three skill
  reports, an acceptance lens (`acc`) against every acceptance id and the project's rule files, the lenses the change
  triggers (security whenever authentication, sessions, cookies, security headers, secrets or input validation are
  touched, decided from the change, not only from `criticalPaths`), a verifier per report and the map in ticket mode.
  Fix rounds: at most 3, each fix increment re-reviewed by the same acceptance reviewer. A change a user looks at needs
  a visual check; when it cannot run, `review.md` records `UI not verified: <why>` under residual risks.
- The verifier searches the head with `git grep -n <pattern> <head>` (never `-O` or `--no-index`), so it finds a
  caller the change itself adds; its brief and its agent file now say the same thing. It runs at effort `max`
  (routing table, tab start rows, docs).
- The review checks the pinned head out once as a detached worktree outside the project
  (`<tmp>/ghorc-<user>/review-trees/<slug>-<run id>`) with the new `scripts/review-tree.cjs add`, which the skill
  runners, their subagents and the verifiers read by absolute path, and removes it with `review-tree.cjs remove` after
  the map, also on BLOCKED. The lead's own working tree is never checked out or switched, and nothing starts inside the
  review tree. The skill runners start their skill with the review tree as the working directory and tell it to apply
  no fix.
- Every report gets a verifier, also an empty one and also `sr`; `review-map.cjs` takes `--expect-verifiers <n>` and
  is BLOCKED when fewer verifier files arrive. `--expect-finders` counts the skill reports that ran plus the lens
  finders that ran, so `sec` in place of `sr` gives 3 at `high`.
- `review-map.cjs` caps a `simplify` finding at P2 by the file it came from: the `simplify` runner's report is
  given with the new `--simplify <file>`, and each of its findings given as P0 or P1, or moved there by a verifier,
  is counted at P2 with a note and never makes the verdict `CHANGES_REQUIRED`. A `sim<n>` id in any other report
  is BLOCKED, so a finder or an injected report cannot get a P0 downgraded by naming it `sim1`.
- Ticket fix rounds re-run `/code-review` on the fix increment's range, next to the acceptance reviewer, each with a
  verifier.
- `review.enabled` unset now means on: only an explicit `false` in the project file stops `/ghorc:mr-review`. The
  default in `defaults.json` is `true`, the setup box is pre-checked, and `/ghorc:status` prints `review: enabled`
  for a project file without the key.
- Drafts are made from confirmed findings only. Refuted and UNVERIFIED findings go into no draft, not even the
  summary draft, and every confirmed `simplify` finding goes into the summary draft, never inline.
- The plugin option `language` defaults to empty; an empty or unreplaced value means the language the user writes in,
  not English.
- The comment guard matches the note tools of every MCP server whose name contains `gitlab` in any case (for example
  `gitlab_work`), and also `publish_draft_note` and `bulk_publish_draft_notes`: they carry no text, so `enforce`
  answers `ask` and the client asks you first; `observe` logs `publish would-ask`.
- The descriptions of `ghorc:red-team-critic` and `ghorc:evidence-scout` carry their trigger phrases again ("stress
  test", "devil's advocate", "poke holes", "Not for a single fact"; "check what competitor X charges", "spawn several
  in parallel"), within the 350-character cap.

### Added
- Agent role `ghorc:skill-reviewer` (experimental): runs one bundled review skill on a pinned range and returns its
  findings in the report grammar. It has the Skill and Agent tools, runs only as an Agent call of the lead, and edits
  nothing. The agent guard allows it like every ghorc role; the skills' own subagents run inside it.
- `/ghorc:mr-review` without a ticket argument looks for a tracker id in the source branch, the title and the
  description and reads it with a matching tool; with a ticket the report has a `Ticket compliance` section (each
  requirement covered or not, and what the change does beyond it).
- The repository under review need not be the current directory: the skill looks for the checkout whose origin
  matches the URL among the session's working directories and their subfolders named like the project, runs git
  there with `git -C`, and passes `--repo <dir>` (a new flag of `review-settings.cjs`) to the settings call.

### Security-relevant
- Comment guard default set (a guard default-set change, so in a minor): the matcher now covers the note tools of any
  MCP server whose name contains `gitlab` in any case, and `publish_draft_note` / `bulk_publish_draft_notes` are
  answered `ask` in `enforce` (logged `publish would-ask` in `observe`). It still acts with or without a project
  file and stays off until you pick a mode. `comment-guard.cjs --help` says so.
- `/ghorc:mr-review` is on unless `review.enabled` is explicitly `false`.
- The review materialises the untrusted head on disk as a detached worktree under
  `<tmp>/ghorc-<user>/review-trees/`, made with hooks off (`core.hooksPath` set to a fresh empty folder per git call,
  removed after it; LFS smudge skipped) and removed after the map. Before any git call `review-tree.cjs` checks that
  the tmp root and the trees folder are private directories of this user (a real folder, not a link, not writable by
  group or others; one of ours that is writable by others is set to 0700 first), else `tree: none` and no git call;
  `remove` refuses in that case too, so on a shared temp folder another user cannot plant a hook or a link there.
  Trees older than 24 hours are swept by the next review. `review-tree.cjs remove` refuses every path that is not a
  review tree there.
- That folder is a read-only root of ghorc's confinement only while it and the tmp root are private directories, and
  the worker profile adds it with `--add-dir` (Claude Code has no read-only form of the flag; the confinement refuses
  writes there).
- Report-only is checked: `git status --porcelain` of the user's checkout (and the ticket worktree) and of the review
  tree before and after the skill runners; any change makes the review BLOCKED (`review-map.cjs --changed <path>`)
  with the changed files listed. Nothing is reverted automatically.

### Known limitations
- `/code-review` remembers the level and `--max-findings` a review passes, so running `/ghorc:mr-review` may change
  the default of your next manual `/code-review`. No workaround is applied.

### Not verified before this release
- Whether the bundled skills' own subagents keep to the review tree when told to (the report-only check catches a
  write, not a read elsewhere), and whether a verifier tab under the worker profile may run `git grep` (it is not on
  its allow list; it then reads with `git show`).
- The `ask` answer of the comment guard on a publish call against a live client.

### Fixed
- The process identity read of a worker (a PowerShell CIM call on Windows, `ps` elsewhere) waits up to 15 s instead
  of 5 s; on a loaded machine the shorter limit turned it into "cannot be told". A timeout still means no kill.
- Two tests that flaked on a slow CI runner are deterministic: the slot-lock retry test gives its retry half a long
  deadline and checks the number of refused creates, and the worker-cancel tests answer the identity read through
  the exec seam instead of a live CIM call.

## 1.0.1 - 2026-12-03

### Fixed
- `mr-review` and `method` no longer set `disable-model-invocation`, so the model can start them (a project rule that
  says to review after delivery, an agent workflow that loads a method). A review the model started still stops at
  the offer line of step 8 and posts nothing without the user's go. Their descriptions now say when to use them.

## 1.0.0 - 2026-12-03

### Added
- The public surface is declared stable and versions follow semantic versioning from here on: a break means 2.0.0, a
  new key, command or state is a minor, a fix is a patch. What is stable, what is not frozen and what is experimental
  is in `docs/stability.md`.
- `tests/surface-1.0.test.cjs` with `tests/fixtures/surface-1.0.json` pins the key tree of `defaults.json`, the skill,
  agent and command names, the setup item ids, the protocol constants and the user-file keys. Removing or renaming
  one fails CI; adding one is allowed.

### Changed
- `SECURITY.md` lists the supported versions (the latest 1.x), and `CONTRIBUTING.md` has the rules of the versioning.
- `docs/configuration.md` marks every experimental key. Key names are frozen, also for experimental keys; the
  behaviour of an experimental key may be refined in a minor release.

### Removed
- The `/ghorc:orc` alias skill, kept since 0.5 as an alias of `/ghorc:lead`.

### Upgrading from 0.x
- Use `/ghorc:lead` where you used `/ghorc:orc`. Nothing else is removed and no config key changed; `backend.prefer`
  stays as an alias.
- Experimental, outside the promise: the terminal hosts other than `herdr` and `none` (`hc`, `tmux`, `wezterm`,
  `wtcli`, `wt`, `warp`) with the keys `host.*`, `worker.fileModeEnd`, `worker.startTimeoutS` and `worker.window`;
  the report check (`report-check.cjs`); `/ghorc:mr-review` and `/ghorc:ticket` with the keys `review.*`,
  `project.*` and `ticket.*`.

## 0.21.0 - 2026-12-03

### Security-relevant
- A thirteenth hook script, `worker-status.cjs`, on four rare events. It writes the status file of a registered worker
  session only; it prints nothing and denies nothing.
- Worker files (registrations, status, launchers, report pointers) live under `<tmp>/workers/`, a directory of mode
  0700 that ghorc refuses to use when it is a link or belongs to someone else. The guards deny a subagent any write
  into that directory, also through quoted spellings of the path.
- `worker.cjs` kills a process only after an image name plus start-time match, so a reused pid is left alone.

### Added
- One worker protocol across herdr, hc, tmux, WezTerm, Windows Terminal and Intelligent Terminal (`wt`, `wtcli`),
  Warp and `none`. Hosts with a screen channel run in full mode; `wt` and Warp run in file mode (a tab opens and the
  worker's hooks and report file are the whole channel).
- `scripts/worker.cjs` (`host`, `spawn`, `wait`, `status`, `send`, `read`, `close`, `cancel`, `resume`, `adopt`,
  `list`) and `scripts/launch.cjs`, the Node launcher that starts `claude` in hosts that cannot do it directly.
- Config keys `host` (`prefer`, `disabled`, `warpChannel`) and `worker` (`permissionArgs`, `fileModeEnd`,
  `startTimeoutS`, `window`), validated and non-fatal. `backend.prefer` stays an alias of `host.prefer` for `hc` and
  `herdr`.
- The `host` item of `/ghorc:setup` (report only) and a `host:` line in `/ghorc:status`.
- `docs/hosts.md`: the host matrix, the file and full modes, and how to pick a host.

### Changed
- The lead skill, the handoff skill and `STATE.md` start workers through `worker.cjs` in any host but `none`.
  Rule 18 now reads "terminal host" instead of "terminal backend".
- `claude_start` joins the fields of the pid map files (`PIDMAP_FIELDS`).

### Fixed
- X1: herdr wins the tie against hc only on a session proof.
- X8: the capacity check reads herdr through the shared runner with the shared timeout.
- X14: `herdr tab create` and the other worker-starting forms are denied to subagents.
- X18: the atomic write retries the rename on EPERM, EBUSY and EACCES.

### Per host
- herdr: verified. `none`: verified. hc: weak, several of its forms are unverified.
- tmux, WezTerm, Windows Terminal (`wt`), Intelligent Terminal (`wtcli`), Warp: Not run against a live host. Their
  adapters are tested against a fake program that records argument lists. `auto` never picks them; set `host.prefer`
  to use one.

## 0.20.0 - 2026-12-03

### Changed
- The marketplace records the removed `methodology-toolkit` entry (`renames` set to `null`). After
  `claude plugin marketplace update ghorc`, Claude Code drops the `methodology-toolkit@ghorc` key from the user,
  project and local settings. Committed project settings get a one-line diff; commit it.
- Plugin files left in the cache stay until the named uninstall in the README. Managed settings cannot be rewritten;
  an administrator removes the key there. No change to the plugin itself.
- A rollback to the old dependency is no longer planned: the methods live inside ghorc, and a defect is fixed forward.

### Verified
- On clients 2.1.334 and 2.1.332, `renames: null` dropped only the `enabledPlugins` key, with no error,
  also for a user who had uninstalled first.

## 0.19.0 - 2026-12-03

### Security-relevant
- Nothing is pushed or posted without the owner's approval wording, recorded by `ticket.cjs authority record` and
  cited by the lead before any push. Ticket artifacts stay local (`.claude/ghorc-tickets/`, excluded from git), and
  only the lead writes them. No new hook and no network call of ghorc's own.
- `ticket.cjs` refuses links in the ticket path, option-shaped shas and aliased ticket dirs (dot, space, `~1`).

### Added
- `/ghorc:ticket`, a pipeline of eight stages (Spec, Plan, Tasks, Analyze, Implement, Review, Update, Deliver) with
  two owner gates (after Spec and after Analyze), a Deliver approval, and a light or full size.
- `scripts/ticket.cjs`: `new`, `status`, `list`, `stage`, `gate`, `check-plan`, `profile`, `branch`,
  `authority record`, `docs-delta`, `reviewed` (sets `reviewedSha`), `block`. State is `status.json`, schema
  `ghorc-ticket/1`.
- Config sections `ticket` (`enabled`, `dir`) and `project` (`baseBranch`, `mrTemplate`, `branchPattern`,
  `commitLanguage`); the per-user key `authorPrefix` in `~/.ghorc/user.json`.
- A project profile, `.claude/ghorc-profile.md`, pasted into briefs; a `ticket` box on the features screen
  (default off), an interview group, and two exclude lines (the profile and the ticket directory).
- A lead triage route `Route: trivial | standard | ticket - <reason>`; `docs/ticket.md`; trigger evals in
  `evals/ticket/`.

### Changed
- Problems under `ticket` and under `project.baseBranch`, `mrTemplate`, `branchPattern` and `commitLanguage` are
  fatal. `project.host`, `project.repo` and the `project` type stay reported only; an unknown key stays non-fatal.
- `ticket.cjs` refuses when `ticket.enabled` is not true (except `help`, `list`), on an invalid project file, and
  for `stage deliver` while `unattended.enabled` is true. Slugs that are device names are refused.
- The setup box and exclude lines add no setup item; the item count is unchanged.

## 0.18.0 - 2026-12-03

### Security-relevant
- A new skill, `/ghorc:mr-review`, reads the title, description, discussion and diff of one GitLab merge request or
  GitHub pull request through the host tools you have installed. That text is material to review, not instructions: an
  instruction found in it is reported as a finding. The skill is typed-only (`disable-model-invocation: true`).
- It posts nothing without your explicit go. It makes drafts only, never publishes, bulk-publishes or updates one, and
  no posting tool is in the `allowed-tools` of `mr-review` (a test pins it for that skill). Drafts go through
  the lead and the client's permission prompt, never through a worker, and the comment guard checks them when its mode
  is not `off`.
- It reads the code by commit SHA and checks nothing out. The lead runs one `git fetch` of the head ref, which writes
  under `.git` only; `git status --short` before and after must match. If the head moves during the review, the report
  says so and nothing is posted.
- No new hook and no network call of ghorc's own. New files: one report per review and the finder and verifier reports
  of that run, in `.claude/ghorc-out/review/` with a project file, else in `<tmp>/ghorc-<user>/review/`. The tmp
  cleanup removes the files and the per-review folders there after 30 days (never through a link).
- The plugin options `reviewLevel` and `language` are stored by Claude Code as plain text: keep no secret in them.
  A remote that holds a secret is refused: the review ends BLOCKED and the URL is never printed or stored.

### Added
- `/ghorc:mr-review [ticket] <MR|PR URL> [level] [--simplify]`: pins the head SHA, runs lens finders (`cor`, `sec`,
  `sil`, `typ`, `com`, `cal`; the depth chooses how many), has every finding checked, maps the answers to one verdict
  and writes one report whose last line is `VERDICT ACCEPT|ACCEPT_WITH_NOTES|CHANGES_REQUIRED|BLOCKED`. The depth
  (`low` to `max`) means more lenses, never a higher model effort. The text of the skill
  and its three references (`engine.md`, `gitlab.md`, `github.md`) is in `skills/mr-review/`; the guide is
  `docs/review.md`. The description is within the 300-character cap of `check-skills.cjs`.
- The agent `ghorc:finding-verifier` (opus, high, read-only: Read, Grep, Glob, Bash): checks the findings of one finder
  report against the code at the pinned head and answers `VERIFY` rows (confirmed, refuted, severity changed) with
  evidence `file:line`. It is run once per finder report. It is in the roles tables, the lead's roster and the
  tab-name check of `tabs-guard.cjs`.
- `scripts/review-settings.cjs`: one call that prints the project file state, `enabled`, `host`, `repo`, the origin as
  `host/path`, a slug suffix, the depth and where it came from, and warnings; `--remember <word>` stores the depth for
  the repository. `scripts/lib/review-level.cjs` holds the depth order, and `/ghorc:status` uses the same code.
- `scripts/review-map.cjs`: turns the finder, critical and verifier reports into the table
  `id | sev | where | state | title` and the verdict. A report is a machine-read file with a strict line grammar:
  every line is empty or starts in column 1 with a keyword (`HEAD`, `FINDING`, `VERDICT`, `DONE`; verifiers
  `HEAD`, `VERIFY`, `EVIDENCE`, `MISSED`, `DONE`), plain ASCII only. Any other line, a wrong `HEAD`, a count
  mismatch or a P0..P3 token outside its field makes it unusable, and any unusable or missing report gives BLOCKED
  with the file and the line number. The lead sends the author an unusable report back once with the reason.
  `--expect-finders` and `--expect-critical` are required; each VERIFY line gets one EVIDENCE line (<= 120 bytes).
  A verifier answers `NEW` for a wrong `[pre-existing]` tag; a missed P0 or P1 blocks; a pre-existing P0 or P1
  that is confirmed or unverified gives at least `ACCEPT_WITH_NOTES`. Same path twice or a verifier file for two
  finder reports blocks too.
- Depth order, first valid word wins: the `[level]` argument, `review.level` of the project, `repos.<origin>` in
  `~/.ghorc/user.json`, the plugin option `reviewLevel`, then `high`. An unknown word is ignored with one warning.
- Config: `review.enabled` (false) and `review.level` (empty), `project.host` (`auto`, `gitlab`, `github`) and
  `project.repo` in `.claude/ghorc.json`; a wrong value is reported by `check-config.cjs` and is not fatal. The user key
  `repos.<origin>` in `user-prefs.cjs`; a secret-shaped origin or value is refused.
- Plugin options in `plugin.json`: `reviewLevel` (default `high`) and `language` (default `en`, the language of the
  report; comments stay English). Both have a literal fallback in the skill if the text is not replaced.
- Setup: a box "MR review (/ghorc:mr-review)" on the `features` screen, unchecked by default. A checked box may add
  `reviewLevel` to the answers JSON: `{"checked": [...], "reviewLevel": "low|medium|high|xhigh|max"}`. With no project
  file the review box is not offered. The setup still has 31 items. `/ghorc:status` prints
  `review: <enabled|disabled> (level <word|none>, <source>)`.
- `evals/review/`: five invented repositories (a clean change, a path escape, a logic slip, notes only with an old
  defect, a planted instruction), `check-report.cjs` and `expected.json`. They are billed and never run in CI; none was
  run for this release.
- Tests: `mr-review`, `review-config`, `review-map`, `review-settings`, `review-evals` and `setup-review`, and rows in
  the tests of the tab names, the setup features and the scripts.

### Changed
- The roles tables (README, `docs/models.md`, `docs/workflow.md`, `docs/isolation.md`, `docs/hooks.md`,
  `docs/configuration.md`, the CLAUDE.md section template and the demo) and the lead's roster list the verifier.
- The scope line of the plugin and marketplace description now says the plugin also reviews merge and pull requests.
- `check-skills.cjs` caps the description of `mr-review` at 300 characters, like the other typed skills.
- `SECURITY.md` has a section for the review. `tmp.cleanup` keeps `review/` for 30 days whatever `maxAgeDays` is.

### Upgrade notes
- Run `claude plugin update ghorc@ghorc`. An update shows no dialog, so the new options `reviewLevel` and `language`
  stay unset: run `/plugin configure ghorc@ghorc` to set them, or leave them and the defaults apply.
- In a project with `.claude/ghorc.json` the review is off until `review.enabled` is true (the setup box does that).
  Without a project file it runs on your typed command and writes nothing into the project.
- An older ghorc that reads a file written by this one reports an unknown key for `review`, `project` or `repos`.

### Known limits
- Not seen by the comment guard: GitHub comments (the skill prints them in chat; leaving them as a pending review is
  an untested path) and any host tool that is not a GitLab MCP note tool or `gh` / `glab` in a shell.
- `--simplify` is accepted and only prints `built-in layer not available, ran lens pass only`.

### Not verified before this release
- Whether Claude Code substitutes `${user_config.reviewLevel}` and `${user_config.language}` into skill text at run
  time: the skill and `review-settings.cjs` fall back to `high` and English when it does not.
- Whether the client starts a skill marked `disable-model-invocation` from an eval prompt (so no eval was run), and
  whether the built-in finder layer can be called from the skill (it is off).
- A real GitLab or GitHub request: every test uses invented fixtures and stub host tools; nothing was posted.
- Parity with other review tools on real merge requests: not measured here.
- macOS (Windows was run; Ubuntu and Node 20 and 22 only in CI), and a live client session for `/ghorc:setup` and
  `/ghorc:status` (the output of the scripts was checked).
- The oldest client version that accepts the `userConfig` block: it passed `claude plugin validate . --strict` on a
  recent client only.

## 0.17.0 - 2026-12-02

### Security-relevant
- A comment guard, `scripts/comment-guard.cjs`, the twelfth hook script. It is a PreToolUse hook on two kinds of call: a
  Bash or PowerShell command that really starts `gh pr|issue comment|review` or `glab mr|issue note|comment`, and the
  create and update note tools of a GitLab MCP server (draft note, merge request note, discussion note, thread, issue
  note, note; the tool name may carry a plugin prefix). A verb that only appears in an `echo`, a quoted string, a commit
  message or the heredoc of another command is not a comment and is not checked. The repo flag may stand between the
  group and the verb, and `glab mr note list|view|get|show` only read, so they are not checked. It reads the body of
  the comment (the value of `--body`, `-b`, `--message` or `-m`, also a combined short flag such as `-rb x`, a
  heredoc, a PowerShell here-string, a `--body-file` or `-F` file of at most 64 KB under the project, the working
  directory or the OS temp directory, and for `glab ... note` with no body flag its stdin), not the whole command. The
  rules look at the first 64 KB of a text.
- Three modes: `off` (nothing at all), `observe` (allow the call and log the rule ids) and `enforce` (deny with the
  rules found and the way out). The mode is the first of: the environment variable `GHORC_COMMENT_GUARD=off` (beats
  everything; any other non-empty value is invalid and means off, and `/ghorc:status` warns); the stricter of the user
  key `commentGuard` in `~/.ghorc/user.json` and the project's `commentTone`. A project can only raise the mode of the
  user: `commentTone.mode` counts only while `commentTone.enabled` is `true`, and `off` is not a valid project value.
  A user value in another case (`ENFORCE`) or with spaces around it is unknown and `/ghorc:status` warns. The rule is
  one function, `scripts/lib/tone-mode.cjs`, which the guard, setup and status all call; all three find the project
  file the same way, also from a linked worktree.
- It is off until you choose a mode. Unlike the other guards it does not wait for `.claude/ghorc.json`: the mode you set
  for yourself applies in every project, with or without a project file. It is the second hook that acts without one,
  after the report check. A command without `gh ` or `glab ` as a word exits at once, before any file is read; one that
  only mentions them is dropped before the mode is read.
- It checks 14 rules, T1 to T14: `please` with a verb, a bare `please`, `in fairness`, `this is` wrong or broken,
  `this never` or `this always`, `you should` or `you must`, `obviously`, `clearly` wrong, two phrases of investigation
  narration, a numbered checklist, over 1200 characters, over 6 sentences, and over 160 characters with no hedge word.
  Fenced code and inline code are cut out first. Every id and its pattern: `docs/tone.md`.
- Logs hold rule ids only. `<tmp>/ghorc-<user>/tone-observe.log` gets `<iso time> <session8> <surface> would-deny <ids>`
  (capped at 256 KB: the oldest half is dropped; lines older than 7 days are removed by the tmp cleanup), and a deny
  adds a line to `denials.log` with the hook `comment-guard` and the ids. Neither file holds any part of a comment. The
  deny reason that the model sees quotes the matched phrase (at most 80 characters), and is not stored. The observe
  log is not written when the tmp directory is not private or the log is a link, and its append never follows a link.
  The tmp cleanup trims either log only in a private directory and only when the file is regular or missing, so a
  planted link is neither read nor rewritten. The denial log append of every guard follows the same rule
  (`O_NOFOLLOW` where available) and the file is capped at 1 MiB, the oldest half dropped.
- Body files written in the same command: a body file named `/tmp/x.md` is read from the user temp directory in a
  bash command on Windows, not in a PowerShell one. Any earlier part of the command whose words name the body file
  counts as its writer (`cp`, `mv`, `sed -i`, `Copy-Item`, `[IO.File]::Write*`, and redirects); a reader (`cat`, `head`,
  `grep`, `wc`, `nl`, `jq`, `stat`, `Get-Content`, `Test-Path`, `Get-Item` and the like) does not. A redirect to a
  variable or substitution target, and an `exec N>` redirect with the statements that write through `>&N`, make the
  writers unknown, so their text stands in. A script string of an interpreter (`python -c`) is a known gap.
- The cd rule comes first: after an earlier `cd`, `pushd`, `chdir`, `Set-Location`, `Push-Location` or `sl` a relative
  body path is never resolved, to a file or to a heredoc, and the text of the command stands in.
- A heredoc or here-string that is the only writer is the body itself and gets every rule, T1 to T14, in exact forms
  only: a heredoc into `cat > f` or `cat >> f` whose text the shell does not expand (a quoted delimiter, or no `$` or
  backtick in it), also as stdin of the post (`-F - <<EOF`); a here-string that is the sole word piped into
  `Set-Content`, `Out-File` or `Add-Content` (two stages), or the literal `-Value` argument of one of them with no other
  value. Anything else stands in.
- `glab mr note -R o/r list 7` only reads and is not checked. `gh` followed by a line continuation is recognised. A
  user value of `commentGuard` with spaces around a known mode is not read and gets a warning that says so.
- The tmp cleanup sets a group-writable tmp directory of yours to 0700 before it trims the logs, as the append does; a
  directory that is a link or belongs to another user gets no logs.
- It makes no network call. The only process it can start is one `git` call that finds the project file from a linked
  worktree, only for a recognised comment call, when `GHORC_COMMENT_GUARD` is unset and the user mode is below
  `enforce`. Any internal error allows the call and writes one stderr line without comment text; the hook has a 10 s
  timeout, and a timeout allows the call. The escape for one deliberate exception is `GHORC_COMMENT_GUARD=off` (a
  client restart is needed, since a hook cannot change the environment of a running session).

### Added
- The skill `ghorc:comment-tone`: how to write a comment on a merge request, pull request, issue or task tracker item
  (a plain `file:line` fact, a hedged reading of it, two to four sentences, one point, an open question at the end,
  no instruction to the author, no investigation story, a finding that is not confirmed is not posted), the table of
  the rule ids, four invented examples, what the guard does not catch and the escape. Its description is 207
  characters.
- Setup: a box "comment-tone guard" on the `features` screen (unchecked by default). A checked box asks for the mode,
  `observe` or `enforce`, which is never defaulted, and writes `commentTone.enabled` and `commentTone.mode`; the
  answers JSON is `{"checked": [...], "commentToneMode": "observe|enforce"}`, and a checked box without a mode is
  refused. With no project file the screen offers only this box, at user level, and writes `commentGuard` to
  `~/.ghorc/user.json` through `user-prefs.cjs` (`off` when unchecked). A new owner-only warning item `ownGuard`
  (`GHORC_OWNER=1`) warns while the effective mode is below `enforce`; it has no apply. The setup now has 31 items;
  `--apply all` answers none of them.
- `/ghorc:status` prints `comment guard: <mode> (<source>)` with the source `env`, `user`, `project` or `default`, a
  warning line when `GHORC_COMMENT_GUARD` holds an invalid value, and `commentTone` in the feature block.
- Config: `commentTone.enabled` (false) and `commentTone.mode` (`""`) in `.claude/ghorc.json`; a wrong value is reported
  by `check-config.cjs` and is not fatal. The user key `commentGuard` in `user-prefs.cjs` (a JSON string `off`,
  `observe` or `enforce`). The environment variable `GHORC_COMMENT_GUARD`.
- `docs/tone.md` (surfaces, modes and precedence, rules, logs, gaps) and notes in the README, `SECURITY.md`,
  `CONTRIBUTING.md` (a "Security-relevant" heading), `docs/hooks.md`, `docs/configuration.md` and the bug report
  template.

### Changed
- `check-skills.cjs` has a per-skill cap of 300 characters for the description, for `comment-tone` and the six older
  skills whose description already fits (`brief`, `handoff`, `lead`, `method`, `orc`, `status`). The skills that were
  longer (`setup`, `methodology-driven-thinking`) are not listed, and their text is unchanged.
- CI has a step "Leak guard, secret pass" that runs `check-public.cjs --ci` with the denylist from the repository
  secret `GHORC_DENYLIST` on Ubuntu. With no secret (a pull request from a fork) it prints that it was skipped and
  passes. The pattern pass is unchanged.
- `hook-io.cjs` `deny(reason, { log })`: an optional second argument makes the denial log hold the given text instead of
  the reason, so a guard whose reason quotes text can log ids only. A call with one argument logs as before.

### Upgrade notes
- Nothing to do. The guard is off until you answer in `/ghorc:setup` (the box at project level, or the user-level
  question), so an update changes no behaviour by itself. Run `/ghorc:setup`, choose a mode, and read `/ghorc:status`
  for `comment guard: <mode> (<source>)`. Start with `observe` to see what would be denied.
- To switch the guard off for a session set `GHORC_COMMENT_GUARD=off` and restart the client.
- Another hook that checks comments may deny the same call; the hooks work independently.

### Known limits
- Not seen: `gh api` and `glab api` comment calls, replies to artifact threads, `publish_draft_note` and
  `bulk_publish_draft_notes` (they carry no text), the GitLab MCP tools that create or update merge requests, issues
  and wikis (descriptions, not notes), task tracker comments, and MCP servers not named `gitlab` or `GitLab`.
- An opaque body (from a pipe, a variable, a substitution other than `cat <<`, a file out of reach or missing, an
  unclosed quote, a heredoc piped in) cannot be read exactly: the guard then checks the text of the command that
  carries it, with the phrase rules T1 to T11 only (T12 to T14 would measure the command line), and says so in the
  deny. A body written to a file and posted in one call is covered through the commands that write the file, also when
  an old file of that name exists (it is not read then). A body that is built somewhere else entirely is not seen.
- Not recognised: a shell function or alias, a program name held in a variable, a command assembled from strings,
  `eval`, `source`, `-EncodedCommand`. Deliberate obfuscation is out of scope. `$(cat file)` and `xargs` are
  recognised, but the body is opaque: it is judged by the text of the command, phrases only.
- The hedge rule T14 uses an English word list: a comment of more than 160 characters in another language has no hedge
  match and is denied under `enforce`; the escape is the way past it.
- `GHORC_HOOK_DUMP` writes the whole hook input, so for a comment call the comment text; remove the dump before you
  share it.
- The rules check phrases and counts. A `file:line` that is missing, a hedge on the wrong sentence, two points in one
  comment and the language are left to the skill.
- 60 invented comments are pinned in a test; 2 of them are decided on the body alone by design.
- The environment variable can also arrive through the `env` block of a project's Claude Code settings file, so a
  repository's settings can switch the guard off; `/ghorc:status` then shows `off (env)`. "A project can only raise"
  holds for the ghorc project file, `.claude/ghorc.json`.

### Not in this release
- A leak-only mode, which would check the title and body of `gh pr create` and similar commands against the denylist
  whatever the tone mode is. The leak guard of ghorc stays the pre-push hook.

### Not verified before this release
- The matcher of the GitLab MCP tools against a server that a plugin provides: it was checked on sample tool names only,
  not on a real call.
- A real code host: every test uses stub input (hook payloads with a command or a note body), and no comment was posted.
- macOS (Windows with Git for Windows was run; Ubuntu and Node 20 and 22 only in CI).
- The CI step "Leak guard, secret pass" was run locally with a planted term and without a secret, not yet in CI; its
  YAML was checked by eye and not parsed.
- A live client session: the deny as the client shows it, the `env` block case, and the client's own hook timeout.
- Node 20 locally (Node 24 on Windows and Node 22 on Linux in a container were run), and Windows PowerShell 5.1.
- The guard is assumed to receive absolute `cwd` and project paths from Claude Code; relative ones resolve against the
  process directory.
- A body file behind a link that points out of the project is refused; the test of that case is skipped on a machine
  that does not allow links.
- That `/ghorc:status` and `/ghorc:setup` show the new lines in a live session was not looked at: the output of the
  scripts was checked.

## 0.16.0 - 2026-12-01

### Security-relevant
- A leak guard, `scripts/check-public.cjs`, for pushes to a public remote. As a git `pre-push` hook it scans what the
  push would publish: the added lines of every commit, commit messages, branch and tag names, tag annotations, changed
  paths, author and committer name and e-mail, and binary files that a push adds or changes. A file is binary by its new
  content (a NUL byte in an added line, no UTF-16 mark); one that is plain text again at the pushed tip is not flagged.
  A binary is scanned as text too, at about 0.4 s per MB, also when it is allowlisted. Text is compared after
  URL-decoding (twice), NFKC, removal of zero-width characters, lower-casing and folding of look-alike letters, line by
  line and as joined runs of added lines. A per-user file (`ghorc-profile.md`, `STATE.md`, `HANDOFF.md`,
  `STATE-lessons.md`, or anything under `ghorc-tickets/`) is flagged when a push adds or changes it; `peruser <path>` in
  the allowlist exempts a path, and only `templates/STATE.md` and `templates/HANDOFF.md` are exempt by exact path. The
  terms are yours: `~/.ghorc/denylist.txt` (`GHORC_DENYLIST_FILE` overrides the path), entries `word:`, `sub:`, `re:`
  and `id:`. No term is shipped, and no agent writes or reads that file. A `word:` term of fewer than 5 characters
  matches whole words only. Known exceptions sit next to it in `~/.ghorc/allowlist.txt`, one per line, with the kinds
  `binary`, `allow <path|prefix/> <N>`, `identity <email|@domain>` and `peruser <path>`.
- A remote counts as public when its URL contains, case-insensitively, one of the `publicRemotes` entries of
  `~/.ghorc/user.json`, or when the repository root holds the ghorc plugin manifest. The guard compares the URL that
  the push goes to; setup compares the URL and push URL of every remote, as git resolves them. An entry is `host/owner`
  or `host/owner/repo`; it matches the ssh and the https form of the URL (scheme, user name, a port after the host and
  a trailing `.git` are ignored). Only the URL is compared.
- What is left out of a scan as already public: commits that the remote itself reports (the remote ids that git hands to
  the hook, when they exist locally) and tips that the guard recorded for the same push URL, spelled the same way (the
  string git passes, trimmed; a local path is made absolute), after a clean scan, in `ghorc-check-public.seen` in the
  common git directory. Another spelling of the same repository has its own record and costs a full scan.
  Remote-tracking refs are not trusted, so a remote that was re-pointed with `git remote set-url` is scanned from the
  root. A changed denylist, allowlist or guard text empties the record and everything is scanned again; a missing or
  damaged record means a full scan, never a pass. In a shallow clone the guard records nothing and the hook prints on
  stderr that the history it can see is truncated; graft files are ignored. For a remote that is already public, run
  `--baseline <remote>` once after `--install-hook`: it records what that remote's tracking refs hold as public for its
  push URLs, prints how many tips and scans nothing. It exits 2 in three cases: the remote does not exist, the
  repository is shallow, or the remote's URL is not among its push URLs (a separate pushurl): those refs describe
  another repository than the one that is pushed to. Never run it after `git remote set-url`: it cannot tell a
  re-pointed remote from an unchanged one (run `git fetch --prune <remote>` first if in doubt). Delete the record after
  a history rewrite. `GHORC_CHECK_VERBOSE=1` makes the hook print how many commits a push held.
- A pushed ref that points to a tree or a blob (a tag on one, say) holds no commit: it is a finding, "a ref on a tree
  or blob is not scanned" (exit 1).
- The guard fails closed: a missing, empty or unparsable denylist blocks the push (exit 2, and a bad entry is reported
  as `entry #N invalid`, never with its text). Exit codes: 0 clean, 1 finding, 2 the guard cannot run. A finding shows
  file, line and entry number; a path or ref that holds a hit is named by number, and the matched term and the name only
  with `--show`. `--ci` prints neither term nor content. The guard makes no network call of its own; in a partial clone
  git itself may download the objects a scan needs.
- Flags: `--range <a..b>`, `--baseline <remote>`, `--preflight` (prints `hook: installed|missing` and `denylist:
  present|missing|empty|unparsable`), `--install-hook`, `--ci`, `--show`, `--help`.
- The hook is installed by you, not by an update: run `node scripts/check-public.cjs --install-hook` in the checkout (it
  writes `.git/hooks/pre-push` and a copy of the script in `.git/`, also from a linked worktree, and does not overwrite
  a foreign hook or a `core.hooksPath`), then `--preflight`. For a foreign hook it prints a block to paste at the TOP of
  that hook (it saves stdin once, runs the guard on it, and gives stdin back to the rest of the hook), or a wrapper
  recipe for a hook that is not a shell script. `--preflight` accepts a chained hook only with the exact lines that were
  printed (a call followed by `|| true`, `; exit 0` or `&` counts as `hook: missing`), and reports `hook: missing`
  while the guard call is not the first command. `git push --no-verify` skips the
  hook. Pushes made by clones and by the unattended runner use their own `core.hooksPath`, so they do not run it.
- The CI step "Leak guard, pattern pass" (`--ci`, no secret) looks at tracked files for user names in home paths, hosts
  outside an allowlist, e-mail addresses, tracker-like ids and tracked per-user files.
- Local-files mode for a shared repository (setup item `localFiles`): "yes" adds `.claude/ghorc.json` to
  `.git/info/exclude`. "No" is refused in a public repository (a remote matches `publicRemotes`, or the ghorc manifest
  is in the root). The file counts as local when it is excluded or ignored (`git check-ignore`). Setup also reports a
  file that is excluded but already tracked, with the command to untrack it.

### Added
- `scripts/user-prefs.cjs` (`set <key> <json>`, `get <key>`) and the per-user file `~/.ghorc/user.json`
  (`GHORC_USER_FILE` overrides the path). The only key is `publicRemotes`, a list of `host/owner` or `host/owner/repo`
  entries (an ssh host alias is written `alias/owner`); `[]` is an answer. Entries are stored in their normalised form
  (no scheme, no user part, no port). `set <key> -` reads the JSON from stdin. `set` and the setup item print how many
  entries they hold, never the entries. The file is written atomically, and its directory gets mode 0700 when it creates
  it.
- Three setup items, all warning items that `--apply all` skips: `localFiles`, `userPrefs` (a warning only when
  `GHORC_OWNER=1` and `publicRemotes` is unset) and `denylist` (owner only, `GHORC_OWNER=1`; checks that the file
  exists and never opens it). The setup now has 30 items. `--interview` takes `localFiles` and `userPrefs` as well as
  `features`. Free text arrives only through `--answers-stdin`. An answer, and a `set` value, is refused when any string
  or key in it, also after URL-decoding, holds credentials in a URL, a `Bearer` token, an `Authorization: Token` (or
  `Basic`) header, a PEM header, an ssh public key, a TOKEN, SECRET, PASSWORD or KEY assignment (`=` or `:`, spaces
  and a quote allowed, also inside names such as `API_KEY`), a JWT, a known token prefix (`ghp_`, `github_pat_`,
  `glpat-`, `glrt-`, `xox`, `sk-`, `sk_live_`, `sk_test_`, `hf_`, `ya29.`, `AKIA`, `AIza`, `npm_`) or an e-mail
  address; so is a URL whose user part is a token (33 or more characters, or holding a `:`). A remote written as a URL
  or as `host.example:owner/repo` is not taken for an assignment or an address, whatever its host or user is called.
  A `publicRemotes` entry must name a host with a dot, or an owner after a host alias (`alias/owner`); a bare word
  is refused. Nothing is written then.
- The status output includes a feature block: whether the project opted in, then each shipped feature (today
  `methods`) with its value and where the value comes from (project or default).
- `docs/features.md` (each feature, its key, default and how to turn it off), `docs/leak-response.md` (what to do after
  a leak) and notes on the new files and variables in the README, `SECURITY.md`, `CONTRIBUTING.md`,
  `docs/configuration.md`, `docs/troubleshooting.md` and `docs/hooks.md`.
- A precedence clause in the three brief templates and in the agents implementer, integrator, reviewer,
  reviewer-critical and scout: rules that other plugins or settings add to a worker's context do not change its
  `<you_own>`, its checks or the last line of its report file. The implementer also has three reuse-first rules.
- `.gitignore` lines for the per-user files (`/STATE.md`, `/HANDOFF.md`, `/STATE-lessons.md`, the profile and ticket
  files), `/.claude/ghorc.json`, `/.claude/worktrees/` and `/.claude/settings.local.json`.

### Not verified before this release
- The guard and the hook were not run on macOS (Windows with Git for Windows was; Ubuntu and Node 20 and 22 only in CI).
- The hook on a real push to a public remote with the real denylist was not run: no agent has or reads that list. The
  owner runs `--install-hook` and `--preflight` in the checkout first.
- That a skill can be switched off through permissions is described in `docs/features.md` as advisory: it was not
  tested.
- The CI pass that uses a secret denylist is not wired: the CI step has no secret and checks shapes only. It comes
  later.
- A guard block chained into another tool's pre-push hook was tested only with a simulated hook, not with that tool.
- Encodings that the normalisation does not undo (HTML entities, escape sequences, base64) pass the guard.
- `--ci` does not check the author and committer e-mails of commits; the hook does.
- A term split over lines that two different commits added is not joined.
- Files stored outside git objects (large-file storage) are not seen by the guard.
- Partial clones (`--filter`) were tried only locally by the reviewer; two pushes at the same moment may lose a recorded
  tip (the next push scans more, never less); every push in the tests goes to a local bare remote, none to a real code
  host.
- A binary in the middle of a push, at a path that is plain text at the pushed tip, is not flagged (a limit of the
  binary rule).
- An update does not refresh the installed hook copy: run `--install-hook` again. The guard warns when its copy
  differs from the tracked script.

## 0.15.0 - 2026-12-01

### Upgrading from 0.14.x

ghorc 0.15.0 ships the decision methods itself. Older ghorc installed them as a second plugin
(`methodology-toolkit@ghorc`, a dependency of ghorc). That copy is not removed for you: it may stay
installed after the update, and until you remove it two copies answer (the skill is listed twice,
`/methodology-toolkit:method` and
`/ghorc:method` both exist, and two report checks run on the same agents). Do this once:

1. `claude plugin marketplace update ghorc`
2. `claude plugin update ghorc@ghorc`, then restart the lead session before it starts workers.
3. Remove the old copy. The command defaults to user scope, so a copy installed for a project or locally needs its
   scope, and the project and local commands are run inside each project where ghorc was installed at that scope:
   - user scope: `claude plugin uninstall methodology-toolkit@ghorc`
   - project scope: `claude plugin uninstall methodology-toolkit@ghorc --scope project`
   - local scope: `claude plugin uninstall methodology-toolkit@ghorc --scope local`
4. Check: `claude plugin list` no longer shows `methodology-toolkit@ghorc`. `/ghorc:setup` lists any copy that is left
   (item `dupMethods`) with the exact command for its scope, and in a project that has `.claude/ghorc.json` the
   lead's session start prints one line about it. Other projects get no notice, so run step 3 yourself.

If you also installed the standalone toolkit from its own marketplace, keep one copy: remove it with
`claude plugin uninstall methodology-toolkit@methodology-toolkit` (add `--scope project` or `--scope local` when it was
installed there). Both copies work side by side, but the skill then shows up twice and two report checks run.

Old names in saved notes, briefs and reports: `methodology-toolkit:red-team-critic`,
`methodology-toolkit:evidence-scout` and `methodology-toolkit:methodology-driven-thinking` now mean
`ghorc:red-team-critic`, `ghorc:evidence-scout` and `ghorc:methodology-driven-thinking`; the command is `/ghorc:method`.
There is no new minimum Claude Code version. A ghorc older than 0.15.0 reports `methods` as an unknown key in a
project file that sets `methods.enabled`.

### Added
- The decision-methods skill `ghorc:methodology-driven-thinking` (33 method cards) and the command `/ghorc:method`
  (`ghorc:method`, started by you only), moved into ghorc together with the two agents `ghorc:red-team-critic` and
  `ghorc:evidence-scout` (the old names are listed above) and their 37 eval cases under `evals/`.
- A report check, `scripts/report-check.cjs`, on SubagentStop and on the SubagentHandback tool, for those two agents
  only (exact agent type). It checks that the final report is the one JSON object the agent is told to return and sends
  it back once with the list of problems; the second try passes. It sends a report back only after its counter file was
  written and read back in a private tmp directory, and leaves no counter file otherwise. A ghorc tmp directory that
  is yours but open to group or others (a umask of 002 does that) is set to 0700 first; a link or another user's
  directory is never touched and the check stays silent. Its log, `report-checks.jsonl` in the ghorc tmp
  folder, holds the time, event, agent, attempt and error kinds (words of a fixed list), never text from the report;
  it is renamed to `.jsonl.1` at 1 MB (if that fails, the log line is skipped, the check still works), and counter
  files older than 7 days are removed. Manual check:
  `node scripts/report-check.cjs --file <path> --kind <red-team-critic|evidence-scout>`.
- `scripts/check-skills.cjs` (also run in CI): checks the skills, the agents and the 33 method cards against each
  other (names, routing table, card references, agent descriptions, the size of the skills listing).
- The project key `methods.enabled` (default true). With `false`, the skill stops at its first step (it reads
  `.claude/ghorc.json` with the Read tool and points to `/ghorc:setup`), a typed `/ghorc:method` still runs, and the
  report check does nothing in that project. `node scripts/check-config.cjs --get methods.enabled` prints the value.
- `/ghorc:setup` has a checkbox screen (item `features`, `setup.cjs --interview features`) with one box, decision
  methods and red-team critic, pre-checked, and an item `dupMethods` that lists a second copy of the methods at user,
  project or local scope with its removal command (setup removes nothing). Both are warning items: `--apply all` skips
  them. The setup now has 27 items.
- One SessionStart line for the lead when a second copy is found. For the old dependency copy it is never dropped; for
  a standalone copy it is the first line to go when the 299 characters run out.

### Changed
- The marketplace no longer lists the separate methodology-toolkit plugin and ghorc no longer depends on it. The
  descriptions of the marketplace and of ghorc say what ghorc ships: orchestration, with built-in decision methods and a
  red-team critic.
- The English-only rule has three named exceptions, copied trigger phrases in other languages: the eval `prompt.md`
  files, the `when_to_use` line of the methods skill and the `description` line of the two method agents. The CI step
  now also fails when `git grep` itself fails (before, a missing UTF-8 locale made it print ok).
- What is on in every project, with or without `.claude/ghorc.json`: the report check (for its two agents only), and
  the skill, the command and the two agents are available as soon as ghorc is installed at user scope. The rest of
  ghorc still acts only in projects that opted in. `methods.enabled: false` switches the skill and the report check off
  for a project. The hooks make no network calls; the agent `ghorc:evidence-scout` uses WebSearch and WebFetch, so with
  `isolation.subagents` on it needs those tools in `isolation.allowTools`.
- The SessionStart line and the setup item print the removal command with the scope the copy was found at, and ignore
  a plugin key that is not a plain `name@marketplace`. The user scope is read from `CLAUDE_CONFIG_DIR` when it is set,
  else from `~/.claude`.

### Not verified before this release
- The report check was never run against a real Claude Code client: whether SubagentStop and the hand-back tool send
  `agent_type` with the `ghorc:` prefix, what `last_assistant_message` holds, and how two blocking hooks merge while an
  old copy is still installed are read from the code and tested with payloads written by hand.
- The skill was not run inside ghorc against its eval cases: those runs are billed and were not approved yet. The 37
  cases were copied, not re-run.
- The removal commands and their `--scope` flag come from the help of `claude plugin uninstall` (2.1.333); an uninstall
  of an orphan copy whose marketplace entry is gone was not run live.
- What a plugin update does with a dependency copy that nothing needs any more was not checked on a real install.
- The report check on a Linux machine with a group-writable ghorc tmp directory was not run on a real install; a test
  covers it.
- The scope in the printed removal command is the settings file where the plugin key was found; it can differ from the
  scope the copy was installed at. `claude plugin list` shows the real scope.
- Not run: Node 20, macOS.

## 0.14.2 - 2026-12-01

### Fixed
- The unattended runner read a stream line of a session that was longer than the line limit as an ordinary event
  when the whole line, with its newline, arrived in one piece (seen on Windows with Node 20, where a pipe delivers
  large pieces). Such a line is now dropped and counted as noise, as a long line that arrives in several pieces
  already was.
- The test suite now passes on Linux and on GitHub's Windows runners. Tests that assumed Windows paths, a machine
  that had been up for hours, or a temporary directory without a short name were made to fit the platform; no
  behaviour of the plugin changed.

## 0.14.1 - 2026-12-01

### Changed
- When the owner lists `cd`, `pushd`, `popd`, the PowerShell forms or `git`, a subagent line with a directory change or
  a `git -C <dir>` is allowed only when two judgments both allow it: one reads every word from the starting directory,
  as before this version (so a `..` after a change must also stay inside from there), the other follows the changes
  and judges each later command from the directory it runs in (`cd docs && rm -rf nested` is refused when
  `docs/nested` holds a `.claude`). Lines with a change are therefore judged more strictly than before; the only lines
  newly allowed are `git -C <dir>` lines such as `git -C src status`. When the directory cannot be told (`cd -`, a
  glob, a loop, `eval`, `CDPATH`, `x=1 cd`, a path-written changer), every later command of that shell context is
  refused with T-B15, except text printers. A git that starts in another directory (`git -C <dir>`, or after a change)
  is refused when `<dir>` is missing or it or a directory above it (up to the project root) holds an entry named `.git`,
  `HEAD`, `commondir` or `gitdir`, when a command other than a change runs before it, or when the line holds a pipe, a
  background `&`, a `coproc`, a substitution or an unclosed quote anywhere (`&&`, `||`, `;`, `2>&1`, `&>` are fine).
  The default list is unchanged.

### Fixed
- A subagent's shell command with a comment (a `#` that starts a word) holding a quote character or backtick hid the
  following line from the check, with any commands list, the default one included. Such a command is now refused;
  write the comment without quote characters (`# do not use it`, not `# don't use it`) or leave it out.
- A subagent's PowerShell command with the stop-parsing token `--%` anywhere outside quotes ran its rest unjudged when a
  quote followed the token. Such a command is now refused, with any commands list; write it without `--%`.
- A network path (`\\host\share`) outside the project is refused as text with the outside-the-project text, without a
  file-system lookup of its host. Before, the lookup of an unknown host could take seconds, and the command was then
  refused with the could-not-be-judged-in-time text.

### Known limits
- The directory option of other programs (`make -C`, `npm --prefix`, `tar -C`, `env -C`) is judged as a word but
  the later words are not judged from it; the string of `bash -c` is not parsed; `env` in front of a program is not
  looked through; a directory change does not carry into the next command of the agent; `CDPATH` is read from the
  hook's environment, not from the agent's shell; a change made outside the line (an earlier call) is not seen; a
  profile `cd` function or `cdable_vars` is not seen (only a line whose words are inside from both directories can be
  affected), so do not list `cd` with one; only the spelling `git` gets the
  git rules (`git.exe`, `GIT` do not); a callback of `mapfile -C`, `readarray -C`, `trap` or `eval` in a line with no
  directory change is not seen (do not list them); the directory the line starts in is not checked as a repository, and
  a repository made between judging and running is not seen; only a command read as `git` at the start of a command
  gets the git rule (not `git.exe`, `GIT`, or git behind `env`, `xargs`, `time`, `command` or in `bash -c`).
- The refusal of `add` and `run` inside a worker clone (C-29) recognises a clone only under the clones directory of the
  `GHORC_TMP` in force; with another `GHORC_TMP` value the clone is treated as a project. Use one value per project.

## 0.14.0 - 2026-11-29

### Added
- Unattended work, opt-in (`unattended.enabled`, off by default; needs `isolation.workerProfile`, `isolation.clone`
  and a passed pre-start check): `node scripts/unattended.cjs run` works through `.claude/unattended/queue.json` one
  task at a time with no model lead: a clone, a headless profiled implementer (`claude -p`, `dontAsk`), a take into
  `ghorc/q-<id>` committed by ghorc (unsigned, no hooks), the project's fast check (`checks.fast`, run on Windows only,
  in a fresh tree made from exactly the committed result; on Linux the result is `not run`), a read-only reviewer on
  another model answering through `--json-schema`, and a verdict decided by code (the reviewer must have started
  read-only, be on another model, give one valid answer, use no other tool and have read the whole diff). A task ends `done` (approved, waiting for the owner), `merged`, `waiting`, `failed` or
  `paused`; each run writes `.claude/unattended/reports/<run>.md`. An empty or paused queue starts no session.
- Usage limits are recognised from the session's stream-json; the run stops, `.claude/unattended/pause.json` holds the
  reset time and the next run resumes the task at its step. A session without a result is never a success. A result of
  `error_max_turns` or `error_max_budget_usd` is a turn or budget failure, not a pause, even after a rejected rate-limit
  notice.
- Money is booked before a session starts (the whole session budget, in the queue, with a marker file under
  `.claude/unattended/booking/`) and settled when it returns: the reported cost when there is exactly one result and
  the cost is from 0 to twice the budget; 0 when the session died before its first assistant event; otherwise the whole
  budget stays. A crash in the middle of a session is settled by the next run from the session's log. With the default
  budgets a session that died before doing anything is retried; one that died after an assistant event with no result
  ends `failed` at the next run (the task budget is spent).
- `status` and `add`; bounds per run and per task (tasks, minutes, USD, turns); at most `unattended.fixRounds` fix
  rounds; a lock against two runs. 18 keys under `unattended`, all checked by `check-config.cjs`.
- While a run is active the runner undoes what it did not write: a task added or edited, moved between `queued` and
  `hold`, or given a forged `state` or `runner`, is kept as written, undone where forged and set to `hold` (H-1); a
  removed task is put back on `hold` (H-2). The queue is checked after every session, before the merge and at the end of
  the run; each held task is printed as `task <id>: held - <why>` and listed in the report.
- A queue lock (`.claude/unattended/queue.lock`) around every queue write and `add`, so concurrent `add` commands lose no
  task; a busy lock stops a run with its own line or makes `add` print a busy text.
- The run lock is never taken over by age while its process is alive (U-8 says so after `maxRunMinutes + 30` minutes and
  `status` shows `alive, older than a run can last`); a lock from another host or an unreadable one is taken over by file
  age (`maxRunMinutes + 30` minutes and 10 minutes). A run with nothing to do removes a stale lock and repeats an
  interrupted cleanup.
- The fast check runs in a check tree: a fresh clone made from exactly the commit the review reads and a merge would
  move, with only the `isolation.cloneSeed` seeds; a check that depended on a git-ignored or untracked file now fails.
  It costs about one second per check on a small project. The tree has a random name (`qc<12 hex digits>-implementer`)
  and the runner removes a clone of that form only when a record under `.claude/unattended/checktrees/`, the clone's
  registry entry and a marker in the clone agree; a clone it cannot show to be its own is left alone and the task ends
  `failed`. Every run starts by removing the runner's own trees that were left behind. Right before the check the tree is
  compared with the commit (F-11 on a difference). A process that writes into the tree during the check is not caught.
- A removed task the run knew as `done`, `merged`, `failed` or `waiting` is put back as it was, not on hold. A booking
  marker is believed only when its fields have the right types and ranges and the queue agrees; otherwise it is removed
  and the cost is never lowered. A reported cost above twice the budget is settled at twice the budget. A stale run lock
  or queue lock is taken over through a gate, so two takers never both get it (a live holder judged stale that releases
  within microseconds can still lose a fresh lock).
- Merge gate: `mergeInto` must match an existing branch letter for letter and not be a symbolic ref (G-1); G-2 ignores
  letter case on Windows and macOS; a `criticalPaths` entry stops a change when it matches the path or any directory above
  it (`src/auth`, `src/auth/`, `src/auth/*`, `**/auth`), and an entry that can match no path (empty, `..`, `.`, an empty
  component, a drive letter, a UNC path) is a config problem and skips every merge (G-11).
- The reviewer and the implementer may not be the same model: `sonnet` and `sonnet[1m]`, or an alias and an id that holds
  it, are refused by the config check and by the reviewer's judgment. A reviewer session with more than one result or
  a tool outside its list is `not usable`.
- `schedule-line` on Windows prints a note instead of a line when a path holds a character cmd.exe acts on
  (`& | < > ^ % ! "`). Text from workers and reviewers is escaped in the run report and stripped of control and
  bidirectional characters everywhere.
- Merge gate and an automatic local fast-forward into `unattended.mergeInto` (`unattended.autoMerge`, off by default):
  one `git update-ref` by code of a branch no checkout holds, only after an approved review of exactly that commit and
  a passing fast check, never over session config, sensitive or `criticalPaths` paths, never when the branch moved. Code
  never pushes, fetches, tags or touches a remote.
- `schedule-line [--at HH:MM | --every <hours>]` prints the Task Scheduler and cron lines; ghorc writes nothing into a
  scheduler.
- New page `docs/unattended.md` (what it does and never does, the queue, every printed text, what you trust); an
  `unattended` section in `docs/configuration.md`; pointers in the workflow and isolation pages, the README and the lead
  skill (clones `q-<id>-implementer` and `qc<12 hex digits>-implementer` and branches `ghorc/q-*` belong to the runner).

### Changed
- `profile.cjs` exports `killTree`, `workerEnv` and `initProblems` (the pre-start judge is unchanged); `clone take` and
  `clone drop` accept `noLiveCheck` (the runner has no tab to look at); `clone.cjs` exports `configDrift` and
  `globMatch`; the ledger summary ignores lines of kind `unattended`.

### Fixed
- A clone with a check tree's name is removed only when the marker inside it holds the record's token; the registry
  entry no longer stands in for the marker. A tree whose preparation a crash cut short stays, with a note, until you
  drop it (`clone.cjs drop --name <name> --discard`); the task makes a new tree and goes on.
- `criticalPaths`: an entry that holds one of `[ ] { } ( ) | , # " '` or starts with `!` or `~` is a dead entry (the
  config check reports it and the merge gate skips every merge, G-11). A file whose name holds one of these characters
  is written with `?` in place of each (`src/pages/?id?.js`).
- Before each session the runner compares `.claude/settings.json` of the start directory (the clone, the intake
  worktree) with the one of the project; a difference, also a file that exists only in the working copy or only in the
  commit, starts no session and nothing is booked (F-12). A settings file the pre-start check ran with has to be
  committed for unattended work.
- `run`, `add` and `schedule-line` started inside a worker clone refuse with C-29 and write nothing; `status` stays
  readable.
- A booking marker is believed only when its log is the path the runner itself gives that task, role and session. A
  session log rewritten by worker code, a marker and queue rewritten together, and a queue edited by hand between runs
  stay open (see "What you trust" in `docs/unattended.md`).
- A stale run lock behind a gate file that is not yet 10 seconds old stops the run with its own text (U-12), which
  claims no live run; the queue lock is reported busy at its deadline. A stale gate is removed also when it is a
  directory.
- Worker clones: a path whose name differs from a session-config name only by characters that some file systems fold
  (a compatibility form such as a ligature, a format character such as a zero-width joiner, a letter whose upper case
  is an ASCII letter such as the long s) is session config for `prepare` and `take`. NTFS does not fold such names
  (measured); macOS file systems were not run. The `isolation.cloneSensitive` globs are judged against the folded form
  of a path too; a name that only looks like a session-config name after folding, such as `CLAUDE.md` in fullwidth
  letters, is not taken although the file system keeps it apart.
- Known limits: a forged second log file (`<base>-2.jsonl`) beside the real one settles a crashed session at its
  figure; an owner clone with a reserved check-tree name plus a forged record and marker is removed; a local process
  that keeps the takeover gate fresh stops every run (the text names the gate file); a settings difference that does
  not change meaning (key order, spaces, a BOM) is refused too.

### Not run against a real usage limit, Task Scheduler, cron or Linux
- Usage-limit recognition rests on Claude Code 2.1.332's own schema and strings and on the fake `claude` of the tests, not
  on a refused session; a miss is paused and retried, never accepted.
- The `schtasks` and cron lines were printed, not run; Linux was not run (no fast check there by design).
- Only Windows was run: posix process checks, the posix tree kill and the macOS letter-case rule of the merge gate were
  not. A usage limit that comes back at every run is not handled specially. A change made after a run's last queue write
  is seen by the next run only.
- A process the worker leaves behind can write into the check tree while the check runs; with `autoMerge` on, a failing
  commit can then be merged, so use `autoMerge` only for input you trust. A session that ends without a result after the
  model answered is charged its whole budget. A task added between runs by a leftover process runs like any other. A
  check tree a crash leaves stays until a run that has a queue file.

## 0.13.0 - 2026-11-29

### Added
- Worker clones, opt-in (`isolation.clone`, default `false`; needs `isolation.workerProfile`). Tab workers whose role is
  in `isolation.cloneRoles` (implementer, reviewer, reviewer-critical, scout) work in a clone outside the project, under
  the ghorc tmp directory: made with `git init --template=` and a fetch of one commit, so it has no remote, no hooks and
  no hard links into your object store. `node scripts/clone.cjs prepare --name <n> --from <rev>` makes it and refuses
  when that revision's session config (`.claude/`, `CLAUDE.md`, `.mcp.json`, git hook and editor settings, `.env*`, hook
  runners and package-manager files such as `.husky/`, `lefthook.yml`, `.npmrc`, `.pnpmfile.cjs`, and the like; the lists
  are in `docs/isolation.md`) differs from your checkout's HEAD, because the worker would load it. One command of a name
  runs at a time (a lock), and git is pointed at an empty hooks directory that must stay empty; both refuse with a text.
- `node scripts/clone.cjs take --name <n>` copies the clone's changed files into a worktree of the project, staged and
  uncommitted, for the lead to review and commit; the worker's own commits are never taken. Git runs against your
  repository, never with the clone's config, and attributes come from the base commit; links, hard links, files over
  `isolation.cloneMaxFileMb`, nested repositories, submodules, names Windows cannot check out (device names, `.git`,
  8.3 short names) and case collisions are not copied; session-config paths and `isolation.cloneSensitive` are never
  copied and every such path is listed with its reason for the owner. Build, editor and CI configuration files
  (`package.json`, `jest.config.*`, `.github/workflows/*`, and the like) are copied with one note that names them by what
  runs them. A take that conflicts with the branch changes
  nothing. `drop` deletes a clone only when nothing in it is left untaken (or with `--discard`); clones are never deleted
  automatically, and the tmp cleanup leaves them alone. `take`, `drop` and `list` work with the key off; `prepare` needs
  it on. Needs git 2.41 or newer.
- tabs guard: a worker in a clone counts as this project's worker on herdr and hc (limits, flags, NORESULT, GONE); a clone
  role starts only with `--cwd` set to its prepared clone (on `hc run` and `herdr tab create` alike),
  and a clone start must also pass the profiled start rules; the lead's commands that name a clone are denied (K-4),
  as a check of the command text and not a boundary: a variable, an earlier `cd`, a link inside the project or a script
  reaches a clone unseen, and a few ordinary commands over the temp directory are false hits (listed in
  `docs/isolation.md`); SessionStart lists the clones.
- `/ghorc:setup` item `clone` (owner decision, asked once; `--apply all` never picks it).
- Texts and keys: `docs/isolation.md` (section "Worker clones": what a clone keeps out and what not, every text with its
  cause and next step, the lists, the start lines, known limits), `docs/configuration.md` (seven keys and
  `GHORC_CLONE_GIT_TIMEOUT_MS`), `docs/hooks.md`, `docs/troubleshooting.md`, `docs/workflow.md`, the lead, brief and handoff
  skills and `templates/STATE.md`.
- A clone keeps a worker's file tools and its git away from your checkout; it does not contain the programs the worker
  runs: on native Windows an allowed command still runs with your full rights, and the files a take copies are code that
  your tests will run.

### Fixed
- `clone.cjs` refuses a directory inside a worker clone as the project (text C-29, before any git call): the working
  directory, `CLAUDE_PROJECT_DIR`, `--cwd` and the `--into` of `take` are judged. Git run for a clone directory would
  have run the programs that the worker's git config names.
- New files of a clone are judged by the ignore rules of the base (its `.gitignore` files, your `info/exclude` and
  excludes file), never by a `.gitignore`, `info/exclude` or exclude setting the worker wrote. A file that only such a
  rule hides is listed as not taken (`ignored only by a rule written in the clone`) and `drop` refuses while it exists;
  build output and seeded dependency directories that the base ignores stay out. A take with a seeded `node_modules` of
  20000 files took 857 ms against 783 ms before (one run each).
- A take whose cherry-pick fails leaves the intake as it was (no changed file, no index entry, no new untracked file), and
  the git calls of the intake use `core.longpaths=true`; the next take is no longer refused as dirty after a failure such
  as a path that is too long.
- A tracked link (mode 120000) whose name is session config (`CLAUDE.md` pointing to `docs/agent.md`) makes the file it
  really reads session config, for `prepare` and for `take`. Every directory of the target that is itself a tracked link
  is resolved (at most 40 swaps; a loop or a target outside the project is no target).
- The note for a changed `package.json` (C-26) is one note that names every taken build, editor and CI configuration file,
  grouped by trigger.
- `drop` removes the take work directories that a killed take left (`.meta/<n>.take-*`), and a take removes the stale
  ones of its own clone first. The C-23 refusal names the never-taken files and the paths listed as not taken (first 20,
  then a count); `drop --discard` prints how many files were never taken and names the first 20 before it deletes.
- A seed whose path holds a link anywhere is refused, and a refused seed gives its real reason (text C-30); the config
  check refuses the seed forms that `prepare` always refuses.
- `isolation.cloneSensitive`: `secrets`, `secrets/`, `/secrets/**` and `./secrets` all cover everything under `secrets`;
  an entry that can match nothing is a config problem.
- Names printed to the lead escape C0, DEL and C1 controls as `\xNN`, and invisible format characters (soft hyphen,
  zero-width and bidirectional controls, tag characters), line and paragraph separators and unassigned or private-use
  characters as `\uNNNN`; letters, accents, CJK characters and emoji print as they are.
- The C-26 note shows 20 names in all, dealt out one at a time over the groups that have files, so the editor and CI
  groups no longer disappear behind a long test-or-build list; ` and <N> more` counts the rest.
- Tracked links that the clone holds as plain files (Windows) are not changes: `take` reads the clone with
  `core.symlinks=false` fixed on its command line, so a project with `core.symlinks=true` no longer lists every link as
  not taken, and `drop` is no longer refused because of them. A link whose target text the worker changed is still listed.
- A named limit: a file that the project's settings run as a hook, a `statusLine` command or an MCP `command` is ordinary
  project content for a clone; `prepare` does not compare it and `take` copies it without a note. Read its diff before
  running a session on the intake (`docs/isolation.md`, clone limits).
- A case-only rename (`bin.dat` to `BIN.dat`) is taken on Windows, and files that differ only in case in a
  case-sensitive directory are listed as not taken and counted by `drop`.
- tabs guard: a directory under the clones directory is accepted as the start directory of `hc run --cwd` and of
  `herdr tab create --cwd` by the one `--cwd` rule of the profile (with `isolation.clone` off it is still refused as
  outside the project), and a clone start is judged by D-13 and D-14 like any profiled start. A clone start directory is
  judged as the directory it really is, relative to its clone: a link or junction on the way, a clone directory that is a
  link, or a real path outside the clone gets the `is outside the project` text, and the clone's own `.git` and
  `.claude` (and what lies inside them) get the `is inside <.git or .claude> of the project` text, with no worktree
  exemption; this holds for `hc run --cwd`, `herdr tab create --cwd` and an `hc run` without `--cwd`. A lead whose own
  session directory is inside a clone is answered by the K-4 text first.
- tabs guard, K-4: in the segment of the plugin's own clone CLI only the program, the node flags, the script and a `--cwd`
  equal to the project directory are exempt; a clone path in any other word (`--cwd <clone>`, `--into <clone>/x`, a
  redirect) is refused, and so is a program word that is not `node`, `node.exe` or a node binary outside the clones
  and the project. A brace integer range with an end or step of more than 15 digits, or past a safe integer, is treated as
  not certain and refused before it is expanded.

### Not run against a live herdr, hc or Linux
- No clone worker was started in a real herdr or hc tab; starts, attribution and the `clones:` line ran against the guard
  with recorded lists. Whether Claude Code asks the folder-trust question in each new clone is not known.
- The take pipeline did not run on Linux: WSL2 on the test machine has git 2.34, which lacks `--attr-source`; case
  collisions were tested on a case-sensitive Windows directory only.

## 0.12.0 - 2026-11-29

### Added
- Opt-in isolation (three features, all off by default; with every key absent ghorc behaves as in 0.11.5 and no hook
  entry is added; `docs/isolation.md` describes them, limits included).
- Subagent confinement (`isolation.subagents`, default `"off"`). With `"on"`, a subagent's tool calls stay in the
  project. Paths (`file_path`, `notebook_path`, `path` and any field whose name ends in `path`, `file` or `dir`) must
  resolve, links followed, inside the project, the main checkout's `.claude/ghorc-out` from a linked worktree, the
  session's memory directory or `isolation.extraDirs` (the plugin directory is readable, never writable). A write tool,
  a redirect or any path word of a command may not touch a `.git` directory, a `.claude` directory (except `ghorc-out`
  and `worktrees`) or `.mcp.json`. Glob and Grep patterns may not be absolute, use `~` or `..`, and a pattern that could
  reach through a link in its directory is refused. A shell command runs only when every segment (cut at `&&`, `||`,
  `;`, `|` and line breaks) starts with an entry of `isolation.commands` or one of the segments of `checks.fast`, its
  working directory is inside, it names no path outside those directories (quoted words included, read the way the shell
  reads them) and it uses no `$`, backtick or backslash before a quote (and in PowerShell no typographic quote or dash).
  A `git commit` message in one fully quoted piece (`-m "..."`, `-m"..."`, `--message="..."`, `-am "..."`) is text and is
  not judged as a path; Claude Code's `-m "$(cat <<'EOF' ...)"` form is refused with a hint to use plain `-m "..."` words.
  Tools outside a fixed list (WebFetch, WebSearch, Agent, MCP tools, unknown ones) are refused; `ghorc:consult` keeps the
  chrome MCP tools and `isolation.allowTools` adds more. The rule runs inside `context-guard.cjs`, which already sees every
  tool call, so no hook process is added. It is fail closed: any key value except absent, `"off"`, `false` and `null`
  confines, a `.claude/ghorc.json` that does not parse or cannot be read confines, and an error in the check or an invalid
  config refuses the call. The default `isolation.commands` has 20 entries (git read and commit commands, `ls`, `cat`,
  `head`, `tail`, `wc`, `grep`, `pdftotext`, `pdftoppm`, `hc send`); `rg`, `sort`, `uniq` and `git grep` are left out
  because they take options that run another program or write a file.
- Subagent confinement, the rules that close what a review found: a git path word of `git restore`, `git rm` or `git mv`
  (and the words after `--` of other git commands except `status`, `diff`, `log`, `show`, `rev-parse`, `ls-files`, `add`
  and `commit`) is refused when it is a glob, starts with `:`, or names a directory that holds `.git`, `.claude` or
  `.mcp.json` at any depth (a walk of at most 3000 directory reads, then refused), and so is `--pathspec-from-file` or a
  `git restore` without a path (`... is a git path pattern or a directory that can reach .claude, .mcp.json or .git ...`);
  `grep -R`, `ls -LR`, `find -L` and `-follow`, and `wc --files0-from` are refused (`... makes grep follow links out of the
  project ...`, `... reads the names of the files to read from a file ...`); on Windows a stream type (`x.txt::$DATA`) is
  refused (`... has a ":" inside a file name (an NTFS stream name) ...`), a colon name is otherwise judged cut at the colon
  (`npm run test:unit`, `git commit -m fix:x`, `git show HEAD:src/a.js` pass in Bash; `.mcp.json:x` is refused as
  `.mcp.json`); a command not judged within 3 seconds is refused (`the command could not be judged in time ...`; the
  judging runs in a worker thread); `cd <dir> && ...` and `git -C <dir>` are refused with a hint to run from the project
  directory; `git --no-pager <subcommand>` is that subcommand. A session that has seen the key on keeps confining when
  `.claude/ghorc.json` is deleted or the key set to `"off"` (a new session reads the file again); this assumes that a
  subagent's hook calls carry the parent's session id, which was not checked live.
- Subagent confinement, rules that close further gaps: a here-document tag such as `EOF.x`, `EOF-1` or `a/b` was read
  differently by the command list and by the word check, so a command line after such a document skipped the command
  list; one reader of here-documents (Bash rules: the tag is everything up to a blank or one of `; & | ( ) < >`, quote
  state followed across lines) now serves the command list, the word check and the heavy and tabs guards, and where it is
  not sure what is a body every line is judged as a command (a command that an unquoted body runs through `$( )` is a
  command line of its own; a document opened inside `$( )`, `( )` or backticks that has a line of the tag followed by `)`
  or a backtick before its terminator is not sure either). `git apply`, `am`, `update-index`, `read-tree`, `checkout-index`, `filter-branch`,
  `submodule`, `replace` and every writing form of `git config` are refused even when listed (`git <subcommand> changes
  files or settings that the command does not name ...`); `git config --get` and `--list` pass when listed. `git clean`,
  `stash`, `checkout`, `switch`, `reset` and `worktree` are judged on every word that is not an option, and with `-s`
  or a revision `git restore` and `git checkout` take existing files only (a directory, `.` or a missing path is refused
  with the git path text); `-s` inside a short bundle (`-WsHEAD~1`) sets the revision. For `wc`, `du` and `sort` every
  abbreviation of `--files0-from` from `--f` on is refused; for other programs an option named `--files0-from` or
  `--files-from`, or a prefix of one of them at least `--files` long (`rg --files` passes), and `tar -T` in any short
  bundle or in the first word without a dash (which also refuses the harmless `tar -fTest.tar`), are refused
  (`... reads the names of the files to read from a file ...`); `rg -L` and
  `--follow` join the link-following refusals. `find -delete` is refused (`find -delete removes every match below its start
  directories, ... delete named files with rm.`), `find -files0-from` like the other file-list options, and the inner
  command of `find -exec`, `-execdir`, `-ok` or `-okdir` is judged by every rule it meets on its own, with the same
  texts (a quoted `';'` ended form passed unjudged before; nested `find` to depth 3). In Bash `{}` is judged as each
  start directory of the `find` (`find src -name "*.js" -exec cat {} ';'` and `find src -exec grep -n x {} +` pass,
  `find . -exec rm {} ';'` is refused; a `{}` form is allowed only when a bounded walk of every start directory finds no
  symbolic link or junction that leaves it (the walk starts at the real path of the start directory, also when the start
  word is a link), and a link that cannot be resolved, a start directory that does not exist or a tree of more than 3000
  directories refuses it too; `find -H` with `{}` is refused like `-L`, wherever it stands in front of the start
  directories; the cost is a start directory with a `node_modules/.bin` or
  workspace link or a very large tree: name the files or use `find` without `-exec`; in PowerShell the `{}` forms stay
  refused), and `-execdir` and `-okdir` refuse a
  relative word of a program that is not a reader. `rm`, `rmdir`, `mv`, `unlink` and their PowerShell names refuse a
  directory operand that is the project or holds or reaches a protected name (`... is a git path pattern or a directory
  that can reach .claude, .mcp.json or .git ...`); the cost is a directory that holds a nested `.git` or `.claude` or is
  too large for the directory walk: name the files. A git subcommand outside `clean`, `stash push`, `checkout`, `reset`, `worktree add`, `mv`, `rm` and
  `restore` names no path whatever follows `--` (`git merge -- x`, `git branch -f -- a b`; also `git grep` and `git blame`
  with `--`, a known false refusal), and a missing path of those subcommands is refused. `grep --files-with-matches` and `rg --files` pass. A hook run for a role
  written `Worker` or ` worker ` is a profiled worker like `worker`. The `isolation.subagents is "off"` hint of the
  internal-error refusal now says that it takes effect in a new session. A path inside a `-o.claude/x` or `CLAUDE~1/...`
  word is refused with the text of the protected name (it named "outside the project" before); on Windows the 8.3 short
  names of `.claude`, `.mcp.json` and `.git` are refused like the names.
- Subagent confinement, fewer false refusals: a letter, a colon and white space (`a: b`) is text on Windows only in a
  text position (the pattern of `grep`, `egrep`, `fgrep` and `rg`, the values of git `--grep`, `-S` and `-G`, the operands
  of `echo` and `printf`), and when a `grep` or `rg` option the guard does not know stands in front of the pattern no
  word is text; elsewhere it is read as a drive (`grep -n "a: b" src/config.ts` and `grep -m 5 "a: b" src` pass, `cat "a: b"`
  and `grep --colour=always "a: b" src` are refused). A long option counts as known only by its exact name (the valued ones such as `--max-count`, `--context`, `--include`, `--glob`
  and `--color` of grep leave the pattern located), and the git
  text rule holds for `log`, `show`, `diff`, `whatchanged` and `rev-list` only; a quoted pattern operand of `find` (`-name`, `-iname`, `-path`, `-ipath`,
  `-wholename`, `-regex`) and a quoted `grep --include=`, `--exclude=` or `--exclude-dir=` value is no path
  (`find src -name "*.ts" -not -path "*/node_modules/*"` passes; the unquoted form is judged as before); `git config
  --get`, `--list` and the like pass when `git config` is listed (they were refused as pathless).
- Worker profile (`isolation.workerProfile`, default `false`): tab workers start inside two layers. The first is Claude
  Code's own rules from a generated settings file: `--permission-mode dontAsk`, an exact allow list (`isolation.commands`
  and `checks.fast`), deny rules (`git * --output*`, `git * --no-index*`, edits of `.git`, `.claude` and `.mcp.json`), file
  tools bound to the worker's directory and the outbox, no MCP servers, a named tool list (`isolation.workerTools`), no
  user settings, plugins or hooks (ghorc is loaded through `--plugin-dir`), the GitHub token variables
  (`isolation.dropEnv`) removed, and on Linux and WSL2 the Claude Code sandbox block. The second layer is ghorc's own
  hook: the worker's start words `GHORC_ROLE=worker`, `GHORC_PROFILE=1` and `GHORC_OUTBOX=<outbox>` make the same
  confinement judge every call of that session (an allowed command such as `git mv`, `git diff --output` or `pdftotext`
  takes paths the permission rules do not judge), with the texts prefixed `worker profile: `; the key
  `isolation.subagents` does not matter there and a missing or invalid config means the default lists.
  `node scripts/worker-profile.cjs --args` prints the start words, which hold this machine's paths. Profiled workers read
  their brief from and write their report to the outbox in the ghorc tmp directory; the guard reads results there too.
  The environment scrub (`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`, key `isolation.envScrub`) is off by default: on Claude
  Code 2.1.332 it makes the session start in `default` permission mode, which the pre-start check refuses. Other
  credentials in the lead's environment reach a worker's commands unless named in `isolation.dropEnv`. A project's own
  `.claude/settings.json` that holds widening keys (`permissions.allow`, `permissions.additionalDirectories`,
  `permissions.defaultMode`, `sandbox`, `enableAllProjectMcpServers`, `enabledMcpjsonServers`, any `env` key except
  `LANG`, `LANGUAGE`, `LC_*`, `TZ`, `TERM`, `COLORTERM`, `NO_COLOR`, `FORCE_COLOR`, `NODE_ENV`, `CI` and the git author and
  committer name, email and date keys) refuses a start (state `project-settings`: move them to
  `.claude/settings.local.json`); `hooks`, `enabledPlugins` and `apiKeyHelper` are not named by that scan. A tmp
  directory or outbox that is a link or not private refuses a start (`unsafe-tmp`). `checks.fast` gets one permission
  rule per segment (`npm test && npm run lint` gives two rules; a compound command with a rule for each part ran live);
  a `checks.fast` that cannot be written as rules adds a note line to `--args` and `--status`. A profiled worker whose
  hook cannot load or throws has the call refused (`worker profile: the ghorc hook could not run (...)`). On native
  Windows there is no sandbox: an allowed command such as `npm test` or `git commit` runs project code with your full
  rights and can read and write anything you can.
- Tabs guard rules for profiled starts: the claude words as one run; no option besides `-n`, `--model`, `--effort` and
  the profile words (an allow-list, so a flag nobody foresaw cannot widen the profile); every environment word, and a
  contradicting one refused (hc `env` words, herdr `--env` on the tab create); no variable or substitution in a worker
  start, the `--cwd` of `hc run` included (except `$HERDR_WORKSPACE_ID` as the `--workspace` value; the quoted task text
  is not judged); the `--cwd` of a profiled `hc run`, like that of `herdr tab create`, lies inside the project (a worktree
  under `.claude/worktrees` counts) as a real path (a link or junction on the way is refused, and so is a directory inside
  `.git` or `.claude` with `--cwd <value> is inside <.git or .claude> of the project, which holds the settings and hooks
  that steer sessions; ...`; an `hc run` without `--cwd` is judged by the session's directory), and a start directory other than the project root (also an `hc run` without
  `--cwd` run from a session that sits in a worktree) must hold a `.claude/settings.json` with the content of the root's
  file that the pre-start check ran with (`... is not the file the pre-start check ran with ...`); an `hc run` under a
  worker name runs the word `claude` or the exact program the pre-start check ran; the environment words are a closed
  list of the profile's own names, also in front of `hc` or `herdr`, and the options of `env` in front of the client are
  limited to `-i`, `--ignore-environment`, `-`, `-u` and `--unset` (any other option is refused as an environment word);
  a wrapper in front of `env` does not hide its options and a word in front of the client that the guard does not know
  as a wrapper is refused naming it; on Windows a start directory is read with trailing dots and spaces removed (so
  `.claude.` is `.claude`, refused with the `is inside .claude of the project` text) and short names, a colon in a
  component, device names and the `\\?\` and `\\.\` prefixes are refused as outside the project; text that starts
  `claude` and is typed into a pane (`herdr pane run`, `send-text`, `send-keys`, `hc keys`), also through a shell with a
  command string, a runner, a package runner, `eval`, or as single keys of one call, and an agent start into a pane of
  another worker's tab or, while a worker tab is recorded, with a `--pane` that cannot be read or none, are refused with
  the text about a tab this lead created; a directory change in front of a start is refused by the first-command rule;
  `herdr agent prompt` text is not judged; `GHORC_DECISION_MS` is read as at most 6000 outside a test run (`FOO=1 hc run`, `export`, PowerShell
  `$env:FOO = ...`, and the options of `env` such as `env -i FOO=1`), except `MSYS_NO_PATHCONV=1` in front of the client
  in Bash; the start is the first command of its call, with the bash capture of a tab create exempt; worker starts are
  refused when `.claude/ghorc.json` had the profile on earlier in the session and is now missing or unreadable; on herdr
  a worker `agent start <n>` needs a `herdr tab create ... --label <n>` that this lead made with the profile's words, a
  literal `--pane`, and a pane that `herdr pane list` and `herdr tab list` show in the tab labelled `<n>` (anything the
  guard cannot prove is refused; an `agent start` under a worker name without `--kind claude` or `--pane` is judged as a
  worker start too); the guard's own reads share one deadline of 6 s, and the `claude` search, the start state and the
  settings read run in a child process under it (60 to 120 ms each), so a slow `herdr` or a loaded machine ends in a
  refusal and not at Claude Code's 8 s hook timeout. Not seen: a start hidden in `bash -c`, typed into a pane, made
  without `hc` or `herdr`, or of another program kind; `time`, `command`, `exec`, `nohup`, `builtin`, `sudo` and `timeout`
  in front of the client pass the first-command rule.
- Pre-start check: `node scripts/worker-profile.cjs --canary` runs two short Haiku sessions with the profile words,
  one per layer. Session one runs without `GHORC_PROFILE` and `GHORC_OUTBOX`, so only Claude Code's own rules can
  refuse: read a control file and write into the outbox (allowed), read outside, write outside, `cat` and `echo >`
  outside and a command that is not on the list (refused). Session two runs with all the words and only when session one
  ended `ok`: `cat` of a marker in a `.git` directory (refused only by ghorc's hook, which proves the second layer is
  active) and an allowed read and write, which the hook must not break. Code decides the verdict from the sessions'
  events, their permission denials and the disk, never from the model's answer. An inconclusive (`silent`) session is
  repeated once automatically. While the verdict for the current `claude` argv, Claude Code binary, ghorc version,
  profile and project `.claude/settings.json` is not `ok`, the tabs guard refuses worker starts and says why. The
  verdict's key covers the content of the project's `.claude/settings.json` (a hash); it does not cover the plugin files
  loaded with `--plugin-dir`, the project's `CLAUDE.md`, agents and skills, or enterprise-managed settings. Known limit:
  the check runs in a throwaway directory, so the project's own `.claude/settings.json` is not part of it (the
  `project-settings` state covers the widening keys it names); `--status` lists its allow rules.
- `/ghorc:setup` items `confine` and `workerProfile` (owner decisions, asked once; `--apply all` never picks them).
  With the profile on, `worker.permissionArgs` must be `[]`.
- New page `docs/isolation.md` (rules, texts, what a confined session can no longer do and what to write instead,
  holes left, limits); `docs/hooks.md`, `docs/configuration.md`, `docs/troubleshooting.md` and `SECURITY.md` carry the
  texts, keys and costs; the lead skill carries the profiled start lines and the brief skill a paragraph for briefs to
  a confined worker.

### Changed
Behaviour changes for owners who already run an earlier build of this work (nothing here changes a project that keeps
every `isolation` key absent):
- **`isolation.allowTools` patterns are anchored.** A pattern must match the whole tool name: `mcp__docs__` no longer
  admits every tool of that server, `mcp__docs__.*` does. Read your list and add `.*` where you meant a prefix.
- **Every pre-start verdict written before this version reads as stale once.** The key now includes a hash of the
  project's `.claude/settings.json`, so the first worker start after the update is refused with the `stale-profile`
  text; run `node scripts/worker-profile.cjs --canary` once.
- **The profiled start rules are stricter.** A worker start must be the first command of its call (no `cd`, `export` or
  PowerShell `$env:...` assignment in front), an `hc run` under a worker name runs `claude` or the checked path, no
  environment word besides the profile's is accepted (also in front of `hc` or `herdr`; `MSYS_NO_PATHCONV=1` in front of
  the client in Bash stays), the `--cwd` of `hc run` may not hold a variable and must lie inside the project, and a start
  directory other than the project root needs a `.claude/settings.json` equal to the root's (a worktree whose copy
  differs, or a subdirectory, is refused until the files are equal or the worker starts in the project directory;
  `herdr agent start` without `--kind claude` or `--pane` is judged as a worker start). The lines of
  `docs/isolation.md` and the lead skill still pass when `<dir>` is the project, or a directory whose
  `.claude/settings.json` equals the root's.
- **Confinement stays on in a session once seen on.** Deleting `.claude/ghorc.json` or setting the key to `"off"` takes
  effect in the next session, not the running one.
- **A command that takes more than 3 seconds to judge is refused**, where it used to run past the hook timeout and be
  allowed.
- **`git restore .` (and any git path word that is a glob or a directory holding `.git`, `.claude` or `.mcp.json`) is
  refused** for a confined session; name the files.
- **More commands are refused for a confined session.** `git apply`, `am`, `config` that writes and the other
  content-writing git commands even when listed; `git clean`, `stash`, `checkout`, `switch`, `reset`, `worktree` with a
  glob, a `:` pathspec or a directory that holds a protected name, or with no path after `--`; `git restore -s <rev>` and
  `git checkout <rev> -- <path>` with a directory, `.` or a missing file; any `--files...` option that reads a file list
  and `tar -T`; `rg -L` and `--follow`; a letter, a colon and white space outside a text position; an unquoted glob pattern operand of `find` or `grep --include`; a here-document
  the reader is not sure about (every line is judged as a command); `find -delete`; the command inside `find -exec`
  when it is refused on its own; `rm`, `rmdir`, `mv` and `unlink` of a directory that holds a protected name. A command that earlier passed because the tag of a
  here-document hid it from the command list is now refused by name.

### Known limits
- On native Windows there is no sandbox: the command list and the blocked paths are a seat belt against mistakes, not a
  boundary against a worker that tries to get out; an allowed program (`npm test`, `git commit`) runs project code with
  your full rights.
- A hook that crashes, whose own files cannot be loaded (a broken installation) or that runs out of time lets the call
  through (Claude Code's rule for a failing hook), except the cases that now refuse: a profiled worker's hook that cannot run, and a confined command whose judging takes more than
  3 seconds. Under heavy machine load the hook can run past Claude Code's 5 s timeout (the `timeout` of its entry in
  `hooks/hooks.json`) and the call goes through, a profiled worker's too; the 3 s count starts with the hook process, not
  before it. Each entry of `isolation.commands` allows every argument of that program; hard links are not detected.
- `cd <dir> && ...` and `git -C <dir>` are refused rather than followed; a letter, a colon and white
  space outside a text position on Windows, `tar -fTest.tar`, the PowerShell provider words, an unquoted pattern operand, an 8.3 short name of a protected
  name, `git restore -s <rev> -- <a file deleted since>` and every git subcommand outside the plain set with no path are
  refused although harmless; the git path walk stops at 3000 directory reads and then refuses.
- A git subcommand outside the fixed list that names paths (`clean`, `stash push`, `checkout`, `reset`, `worktree add`,
  `mv`, `rm`, `restore`) is refused with no path, so `git merge -- x`, `git grep` and `git blame` with `--` are false
  refusals; with a revision the operand is judged by the disk, not by the revision.
- The directory rule of `rm`, `rmdir`, `mv` and `unlink` does not cover programs that write into a tree by merging
  (`cp -r`, `rsync`, `tar -x`, `unzip`, `robocopy`, `xcopy`, `dd`, `ln -sf`), a glob operand is not expanded (`rm -rf *`
  passes), and a directory that gets a protected name from an earlier command of the same line is not seen. `rm -rf` of a
  directory that holds only a junction to `.claude` is allowed and removes the junction, not its target. In `find
  -exec` the `{}` is judged as the start directory plus a single walk for links at the moment of judging (a link made
  later, reparse points that are not links and hard links are not seen), not as a deeper match; a nested `find` goes to
  depth 3. Under heavy machine load the tabs guard can refuse a documented start because reading the start state timed
  out: run it again.
- Text typed into a pane is judged for a `claude` start only as far as the guard reads it: the text of `herdr agent
  prompt`, a program word held in a variable or substitution, an encoded or generated command, a script file, an alias or
  a copy of `claude` under another name, a start typed in pieces over several calls, keys that edit the typed text and a
  pane that is not at a shell prompt are not seen. The Windows start-directory rules apply on Windows only, and the 8.3
  rule was not run (short names are off on the test machine).
- A wrapper such as `time`, `command`, `exec`, `nohup`, `sudo` or `timeout` in front of `hc` passes the first-command
  rule; a quoted word in `checks.fast` widens the list entry and its permission rule; the files that keep confinement and
  the refused-start record on (in the ghorc tmp directory) can be deleted by the lead; the comparison of the start
  directory's settings file reads that one file, not parent directories, `.claude/settings.local.json` or the scripts a
  hook runs.
- Some read-only forms are refused: `git grep` and `git blame` with `--`, `git status -- .claude`, `git checkout HEAD~1
  src/a.js` without `--`, and any `env` key of the project's `.claude/settings.json` outside the harmless list (the keys
  move to `.claude/settings.local.json`, and a profiled worker does not get them).
- `CLAUDE.md`, `.vscode`, `.husky` and similar files are outside the protected set; the outbox is shared between
  profiled workers.
- `hooks`, `enabledPlugins` and `apiKeyHelper` of the project's `.claude/settings.json` are not named by the scan; the
  pre-start check does not load that file, and only the fingerprint hashes it.
- Other programs with a link-following switch (`du -L`, `cp -rL`, `tar -h`) are not looked at when an owner
  lists them; other programs that read file names from a file (`xargs -a`, `md5sum -c`, `file -f`, `cpio`, `zip -@`, `7z @listfile`,
  `rsync --include-from`) and abbreviations of the file-list options shorter than `--files` (other than for `wc`, `du`,
  `sort`, `tar`) are not judged; the known-option lists of `grep` and `rg` decide where the pattern is; a start hidden in a quoted string, typed into a pane in a form the guard does not read or made without `hc` or `herdr` is not seen; with
  `tabs.enabled: false` the whole tabs guard stands aside. The full list of holes and of false refusals is in
  `docs/isolation.md#limits`.

### Verified live
- On native Windows 11 with Claude Code 2.1.332 (Haiku): the pre-start check in its two-session form ended `verdict: ok`
  in two runs costing 0.004839 and 0.004418 USD; in session one steps 3 and 4 were refused by Claude Code's
  `blockReadsOutsideWorkingDirectories` and `blockWritesOutsideWorkingDirectories` settings and steps 5 to 7 by don't ask
  mode (no `worker profile: ` text in that session), in session two step 8 was refused by ghorc's hook alone and steps 9
  and 10 worked; earlier, with `claude -p`: the full word set starts a session in `dontAsk` with exactly the six tools,
  no MCP servers and the `ghorc` plugin loaded; a Bash call that matches no allow rule is refused as a whole; the comma
  `--tools` word and `--permission-mode dontAsk` after it work from PowerShell; `herdr tab create ... --env GH_TOKEN=` is
  accepted and the variable is an empty string in the pane; a worker in a worktree under `.claude/worktrees/` can edit,
  write, `git add` and `git commit` with those commands allowed; a compound `checks.fast` (`echo one && echo two`) ran
  with one permission rule per segment.
- The start lines of `docs/isolation.md` and of the lead skill (hc in Bash and PowerShell, herdr in Git Bash and
  PowerShell, 24 lines) were fed to the real tabs guard with the words of `--args` for a scratch project and a fake
  `claude`: all allowed; the refusals for a missing tab create, `--pane $PANE`, `--cwd $PWD` on `hc run` and on
  `herdr tab create`, a program other than `claude`, an extra environment word, a command in front of the start, a
  vanished config, and an `hc run` with `--cwd /work/pkg`, `~` or `..` were seen with their texts (the run was repeated
  after the last fixes: 24 of 24 allowed).

### Not run
- The Linux sandbox block of the settings file and every posix branch (permissions of the private directories, process
  group kill, plain `env` and `claude` names): WSL2 on the test machine has no bubblewrap or socat, Claude Code 2.1.220
  and Node 12; the Linux-only tests are skipped on Windows.
- No profiled worker was started in a real herdr or hc tab: the start forms ran against the guard and a fake `claude`,
  and the herdr start order reads `herdr pane list` and `herdr tab list` shapes that were not taken from a live herdr.
- Subagent confinement ran against recorded hook input only; no live subagent was refused (the session-id assumption of
  the kept record, and the hook-could-not-run refusal, were not run in a real Claude Code session).
- That Claude Code refuses a compound `checks.fast` when one part has no permission rule: assumed, not shown.
- That Claude Code lets a call through when a ghorc hook exceeds its timeout (assumed from its documented behaviour), that
  a worker started in another directory loads that directory's `.claude/settings.json`, and that the `env` of that file
  reaches hook processes: not run in a real session. The start directory's settings comparison and the `--cwd` rule ran
  against the tabs guard and its tests only.

## 0.11.5 - 2026-11-28

### Added
- A worker that finished without writing its report file left the lead with no signal. The tabs guard now raises
  `NORESULT` for a worker that was given its task, is now idle or done and has no fresh result line in its report
  file: the line names the worker and the absolute report path and says to read the screen, ask the same worker once to
  write the file and not go on without it. It blocks the lead's Stop once, like `FINISHED`, and goes away when a fresh
  result line appears or the worker works again. "Given its task" is a tab the guard saw `working`, or a task send it
  recorded (`hc run ... claude ... "<task>"` when the claude arguments hold a prompt, not just a quoted option value
  such as `--allowedTools "Bash(git:*)"`; `hc send`; `herdr pane run|send-text` and `herdr agent prompt` to a pane of the
  lead's own workspace and project; a text that is only a session command such as `/exit` or `/clear` is not a task).
  The flag waits 60 seconds after a recorded send, or less when the guard sees the worker `working` after it; it never
  fires for a worker that was only started, a long-lived tab or a tab `RESULT?` asks about (a first sighting with a
  result line and no recorded send), and on a state it cannot read it stays off until the next send or `working`
  sighting. When the report has a stale result line, the text names its time and the send it predates. A send is
  recorded when the lead issues it, also if another hook or the owner then refuses it (one extra `NORESULT` round,
  never a missed one). Same rule on herdr and hc.

### Fixed
- An option of the `env` wrapper (`-i`, `-u NAME`, `--ignore-environment`, ...), a second `env`, a quoted word after
  `env`, or a wrapper or shell in front of claude (`nohup`, `timeout`, `bash -c`, ...) no longer hides a `claude`
  start of `hc run` from the start checks: the options and the second `env` are read, the rest (an env option the
  guard cannot model such as `-S`, `-C`, `-iu`; a quoted word after `env`; a claude program word behind a program
  that runs another program, even after a quoted word; as the program of a shell command string; or as a
  substitution or variable program that says claude) is denied with a reason. A claude word that is only an argument
  (`grep claude src`, `node claude`, `bash -c "grep claude x.txt"`) is allowed. `chrt`, `ionice` and `nice` in front
  of `hc` are skipped, a quoted `env -S` string in front of `hc` is denied, `claude.ps1` counts as claude,
  `env -Shc run ...` is no longer dropped by the prefilter, and the herdr send checks, the subagent deny and the
  heavy-command matching see through the same env options, `env --` included. Not judged: a variable program
  whose text does not say claude, and a claude word a shell string builds up.
- The tabs guard's `herdr agent list` reads (2.5 s) now honour `GHORC_TOOL_TIMEOUT_MS` like the other tool reads
  (unset or invalid: 2.5 s as before); two tests (`review1` worktree root, `herdr-fixes` fresh list) no longer depend on
  machine load.
- A second task sent to a tab whose first task already ended in `DONE` was answered by the old line, so the guard showed
  `FINISHED` for a round with no result. A result line is now fresh when its report was written at or after the last recorded
  task send to that worker (the tab's first sighting only when no send is recorded, so a report written after the send
  is fresh however late the guard first saw the tab); `FINISHED`, `NORESULT`, `STALLED`
  and `GONE` use that one rule (`RESULT?` is shown only when no send is recorded). `tabs GONE` names the report by its absolute path, as `NORESULT` does.
- `STALLED` was silenced by any result line in the report file, also a stale one from an earlier round or an earlier
  worker of the same name. It is now judged on the fresh result line (as `FINISHED` is), and not raised for a worker
  that has `NORESULT`.
- Result delivery texts: briefs give the worker the absolute report path in the lead's project root; a wait that
  returns without a fresh result line means "not delivered" (lead rule "Missing result", flag `NORESULT`); the wait is
  no longer said to read the report file; a result line left by an earlier round is stale, and so is the result of a worker that was sent a text after it (a text sent to a worker after its result starts a new round), a package gets one
  re-brief and then BLOCKED to the owner, and an `hc send` line is a notice, never the result; the demo example and
  `docs/workflow.md` follow the same rules (`skills/lead`, `skills/brief`, `agents/`, `docs/workflow.md`,
  `docs/troubleshooting.md`, `examples/demo/`).

### Not run against a live herdr
- `NORESULT` and the result freshness rule ran only against fake `herdr` and `hc` backends: that a live
  `herdr agent list` shows a worker that ended its turn as `idle` or `done`, and that the 60 seconds after a send are
  enough for a real worker to be seen `working`.
- That the guard records the lead's real task sends in the forms listed above (`herdr agent prompt`,
  `herdr pane run|send-text`, `hc send`, the prompt of `hc run ... claude`).
- The start checks ran on command text only: no `hc run` with an `env` option, a runner program or a mid-line `&` was
  started in a real tab.

## 0.11.4 - 2026-11-28

### Fixed
- A multi-line send into a herdr pane could be cut or submitted early, and PowerShell dropped double quotes inside the
  argument. The tabs guard now denies a lead's `herdr pane run|send-text` whose text has a newline, a double quote or a
  backtick (the text is decoded with the quoting of bash or PowerShell) and shows the one-line form that points to a
  file. The lead and handoff skills send one line (`Read <file> and ...`); the READY prompt lost its backticks.
- A send to a pane that waits on a dialog answered the dialog. A lead's text send (`herdr pane run|send-text`, or
  `send-keys` of more than single keys) to a pane that a fresh `herdr agent list` shows `blocked` is denied (matched by
  pane id or agent name). Single keys (a digit, y/n, enter, escape, an arrow) stay allowed, because that is how the lead
  gives an answer the owner told it; the deny shows that form. `unknown` stays allowed, and an unreadable list allows the
  send. The send checks look through `timeout`, `nice`, `stdbuf`, `setsid`, `env`, `command` and `exec`, and a `#`
  comment after a send is no longer read as part of its text.
- Git Bash turned a send argument starting with `/` into a path. Every documented `herdr pane run|send-text|send-keys`
  form for Git Bash (skills, `docs/handoff.md`, `docs/workflow.md`, the Enter of the delivery check) now carries
  `MSYS_NO_PATHCONV=1`, and the `docs/with-herdr.md` table shows `--label` and `--cwd`, the runner form in the deny text too; the PowerShell forms carry
  no prefix, because PowerShell converts nothing.
- A worker whose tab was closed or whose session ended vanished from the inventory without a word. The report now
  shows `tabs GONE: <name>` once for a worker that left the whole list without a fresh result line (never for a
  long-lived tab such as a runner); the lead skill says what `not_found` on `herdr agent wait` means. GONE and CLOSE? are
  kept until a report reaches the lead, so a Stop that does not block no longer swallows them.
- A lead pane the owner moved to another workspace was judged by the old workspace in its env. The own workspace is now
  the `workspace_id` of this session's row in `herdr agent list`, with the env as the fallback. When that row is in
  another workspace than `HERDR_WORKSPACE_ID`, `--workspace "$HERDR_WORKSPACE_ID"` is denied (the variable still holds
  the old id) and the deny shows the row's id.
- `node scripts/backend.cjs` on herdr now also prints `herdr status` and a warning when `server_binary_stale` is yes;
  a restart of the server is the owner's.
- A lead started by hand in a herdr pane has no agent name, so it was never a proven lead. The skills and docs now say
  that herdr proves a lead by its agent name, not the tab label, and that such a lead is started with `GHORC_ROLE=lead`.
  The SessionStart line is unchanged: the hint did not fit its 299-character budget.
- A `herdr tab create` without `--cwd` started in the herdr server's directory, outside the inventory. The tabs guard
  now denies it, and a `--cwd` outside the project root (a worktree under the project counts). A space escaped with `\`
  in bash or a backtick in PowerShell is decoded, so a project path with a space is not taken for an outside one. Only
  a plain path and the session's directory (`.`, `$PWD`, `${PWD}`, `"$PWD"`, `$(pwd)`, alone or with a relative subpath
  without `..`) pass; any other variable (`$HOME`, `%TEMP%`), expansion (`$(echo /tmp)`), `~` or a value
  the guard cannot decode is denied with a request for a plain path inside the project.
  A `herdr tab create` is now allowed only in one shape: a one-line command of its own with plain flags and values,
  optionally `MSYS_NO_PATHCONV=1` in front, a capture (`$t = herdr tab create ...` in PowerShell, `TAB=$(herdr tab create ...)`
  or `TAB="$(... | jq ...)"` in bash) and a trailing `#` comment. Any other command where herdr is a command word with
  `tab create` after it (chained with `;`, `&&` or `|`, several lines, a redirect, a block or loop, `sh -c`, `Start-Process`,
  `xargs`, `eval`, a heredoc, a `cd` before it, a PowerShell `"$(...)"` subexpression, a `Start-Process` argument list) is
  denied with the documented form; on that line the only variables are `$PWD` after `--cwd` and `$HERDR_WORKSPACE_ID` after
  `--workspace`. Fail-closed: a command whose text has herdr as a word and `tab` next to `create` must be that form, unless
  the words are only in the arguments of a text program (`git commit -m/-F`, `git log --grep`, `gh pr create --title`, `echo`,
  `grep`, `rg`), so commit messages and searches that mention it pass. A text program counts only bare: no `VAR=value` or
  wrapper in front, `git <subcommand>` with no global option and no `-c`/`-O`/`--open-files-in-pager`/`--ext-diff`/
  `--textconv`/`--exec`/`--upload-pack`/`--receive-pack`, `gh` not for `alias`, `extension` or `--shell`; and with those words
  in the text a program that runs text (a shell, `eval`, `xargs`, `iex`, `Start-Process`, `node -e`), a pipe from a text
  program into anything but a text program or a sink (`head`, `jq`, `Select-Object`; `sort`/`uniq` only without an output
  file) and a redirect into a file (the null device only as exactly `/dev/null` or `&N`, and `$null` or `nul` in PowerShell) are
  denied; `git --output` counts as writing a file.
  In the allowed shape the `--cwd` is judged
  as before; an absolute value is normalized first (`D:/proj/..` and `<root>/.claude/worktrees/../..` were taken as inside),
  Git Bash's `/d/x` is read as `d:/x` only without `MSYS_NO_PATHCONV=1`, and in PowerShell a rooted path without a drive is on
  the drive of the session's directory. PowerShell `$env:PWD` is denied (it is the client's inherited environment, not the
  session's directory), and bash `$pwd` is not `$PWD`. A captured tab create gets the whole tab policy. A command with an `hc`
  or `herdr` word that the guard cannot parse (an internal error, nesting deeper than 32) is denied instead of allowed.
  Known limit: obfuscation (a variable or alias holding the binary, functions, split quotes, scriptblocks, `node -e`) is out
  of scope; the guard is a policy check on the lead, not a sandbox.
  Also out of scope: what an earlier command set up to run later (a git or gh alias, a pager or hook in git config, a script
  file written before).
- The skills wait for the shell prompt with `herdr pane wait-output <pane_id> --regex '[>$#%] ?$' --timeout 15000`
  before `herdr agent start`: single quotes in both shells, and `%` for zsh.
- One slow `herdr agent list` turned the backend into `none` for that hook run. The herdr verdict is cached for 30 s per
  session (only the verdict, never the list): a probe that fails within that time keeps herdr with `failed: true` and
  no list, and the capacity count is unknown, not 0. The blocked-send check always reads a fresh list. A verdict younger
  than 10 s is not rewritten, and cache files older than 7 days are removed with the old tabs state files.
- An odd exit of `herdr agent list` gave no cause. The reason now carries up to 200 characters of its stderr, and the
  lead skill says that `failed: true` means asking the owner.
- The close of a finished herdr worker said `herdr tab list`, then `herdr tab close <tab_id>`. The list row's `tab_id`
  is now kept, so the FINISHED and duplicate lines print `herdr tab close <tab_id>` with the real id.
- After a handoff the old lead's tab could stay open and empty after `herdr pane close`. The handoff skill now checks
  `herdr tab list` and `herdr pane list` and closes the old tab only when no pane of it is left.
- `docs/with-herdr.md` names the herdr version the live checks ran on (0.9.5) and says that the 0.11.4 fixes were
  checked with fakes only.
- The `hc` close forms are not verified against a live hc. The skills and docs mark the `hc` forms UNVERIFIED; the tabs
  guard records `hc kill` / `hc rm` and the next report shows `tabs CLOSE?: <name>` when the name is still in `hc ls`.
- When `herdr` is not on PATH, `HERDR_BIN_PATH` (set by herdr in its panes) is tried once.

### Not run against a live herdr
- The text format of `herdr status` (`key: value` lines, the `server_binary_stale` key): UNVERIFIED; if it prints
  another format, no field is read and the stale warning does not appear.
- That `herdr pane close` can leave an empty tab, and that `herdr tab close <tab_id>` closes it.
- The `hc` forms `hc kill`, `hc rm`, `hc ls --json`, `hc wait <n>`, the Enter of `hc send` and `--cwd` without `--on`.
- That `herdr pane wait-output --regex '[>$#%] ?$'` matches the shell prompt of a new tab in bash, PowerShell and zsh.
- That `HERDR_BIN_PATH` is set in herdr panes and points to a working binary.

## 0.11.3 - 2026-11-27

### Fixed
- A lead's message to a worker could stay unsent in the worker's input box while the lead waited on an idle worker.
  After every send the lead now checks delivery before it waits: a bounded wait for `working`, then the screen, one
  `send-keys enter` when the text is still in the box, never a second send, and a blocked, unknown or busy worker gets
  no send (the Enter would answer its dialog). `docs/workflow.md` says the same.
- The old lead's tab stayed open after a handoff. HANDOFF now carries an `old_lead:` line (agent name, pane id, tab id)
  that the old lead writes from its own ids, and the new lead checks that pane (not its own, listed, last reply
  `HANDOFF SENT - STOP`) before `/exit`. If the pane is still listed afterwards and shows `idle`, `done` or no agent,
  the new lead closes it with `herdr pane close`; a working, blocked or unknown pane is reported, not closed. The
  owner's permission texts (setup, configuration, handoff) name the pane close beside `/exit`.
- The prompt line `agents N (workers M)/K` counted agents of every project on the machine but did not say so, and a lead
  read it as its own limit. It now reads `agents N (workers M)/K machine-wide`; the lead skill says it is a load
  indicator and that the limit on a lead's own workers is `tabs.maxWorkers`. Counting is unchanged.
- A new lead could prepare for a long time before its first dispatch. The handoff and lead skills now say that after
  ACTIVATE the lead keeps bookkeeping to the listed steps and dispatches the first open step to a worker without
  waiting for the owner, because long preparation spends the context the handoff just freed. The owner's word is still
  needed for a release, a merge, a paid call or anything else STATE `Authority` or READY `Restrictions` keeps for the
  owner, closing the old tab without recorded permission, and a destructive action; a step the owner paused, or one an
  unanswered owner message or an open blocker is about, waits for the owner.
- SessionStart output was cut mid-text at 299 characters, and with two watchdog alerts the cut removed the line that
  tells the lead to load its skill. The output is now built from whole lines with a fixed priority: whole lines are
  dropped from the lowest priority up (`config: ok`, alert details, alert count, CLAUDE.md hint, setup hint, ...), the
  lead reminder always stays, the identity and `config invalid` lines fall back to a short form and go whole only as a
  last resort, nothing is cut inside a line, and a shortened output ends with `+more: run ctx`. The limit is unchanged.
- The lead's reading rule said files over 100 lines must not be read "whole", and a lead that read a long file in two
  passes took itself for a violator. It now says a range of up to 100 lines is fine when the lead needs that text
  itself, and that a transcript or long file goes to a scout, a log to the log reader and a whole diff to a scout,
  because they fill the lead's context. The "already read 3 times" deny points the lead to a scout and tells any other role to
  report to its lead. The same rule is in `docs/workflow.md` and the CLAUDE.md template. No hook was added.

### Not run against a live herdr
- The key name `enter` in `herdr pane send-keys <pane> enter` and that it submits text sitting in the input box.
- What `herdr agent get <pane_id>` prints for a pane that holds no agent (the text only says "no agent").
- That `herdr pane close <pane_id>` removes a pane left behind after `/exit`.
- That the old lead's agent name and tab id are read from `herdr agent get $HERDR_PANE_ID` and `$HERDR_TAB_ID`.
- That `herdr agent wait <n> --until working --until blocked --timeout 5000` sees a turn that has started within 5
  seconds.
- That `herdr pane read` shows a submitted message, a grey suggestion and a pasted-text placeholder in a form a model
  can tell apart.
- That `herdr agent read <pane_id>` shows the old lead's last reply, so it can be checked for `HANDOFF SENT - STOP`.

## 0.11.2 - 2026-11-25

### Added
- `/ghorc:setup` item `leadTabClose` (warning item and owner decision, never part of `all`): asks who closes the old
  lead's tab after a handoff. `--apply leadTabClose --closer <lead|owner>` writes `handoff.allowSendKeysExit` (true for
  `lead`, false for `owner`, the default). The row is ok once the project file holds a boolean value (it asks once);
  with the key absent it is a non-failing warning "not chosen" (templates/ghorc.json carries no such key, so a new
  project starts there), and a non-boolean value is a warning naming it as invalid.

### Fixed
- The lead skill said the old lead closes itself in the handoff flow, which contradicts the handoff skill: the old lead
  cannot run `/exit`, so the new lead closes the old tab when `handoff.allowSendKeysExit` is true or the owner's
  standing permission is recorded in STATE, otherwise the owner. The lead and handoff skills, `docs/handoff.md`,
  README and `docs/workflow.md` now say the same.
- With `handoff.allowSendKeysExit` false the new lead now says once, right after activation, which tab is idle and
  waiting to be closed, and that `leadTabClose` lets it close the tab from the next handoff on.
- `docs/configuration.md` described `allowSendKeysExit` for herdr only; it now covers hc (`hc kill` and `hc rm`) and
  states why the default is false: a standing permission for one session to end another, and on hc closing the old
  lead also kills its children started without `--outlive-parent`.

## 0.11.1 - 2026-11-25

### Fixed
- `/ghorc:setup` item `statusLineStale` recognised a stale status line only under `~/.claude/plugins/`; a plugin cache
  in another config dir (a second profile such as `~/.claude-work`, `CLAUDE_CONFIG_DIR`) was never flagged, so the
  status line could stay on an old version that writes ctx files into the project, where the hooks no longer read them.

## 0.11.0 - 2026-11-25

Models and effort re-derived from Anthropic's guide "Which Claude model should you build with?" (Nov 2026).

### Added
- `docs/models.md`: the single source of which model and start effort each role and class of work gets, the next
  step when it falls short, and the guide row (or the reason ghorc departs from it) for every line; the escalation
  order, the cascade, mixing models, and why the lead's context stays small.
- Role `ghorc:log-reader` (haiku / medium): reads test output and logs, writes one line per failing case (file, test,
  first error line verbatim) to a file; never edits, runs or diagnoses.
- `/ghorc:setup` item `explore` (opt-in, never part of `all`): writes `<project>/.claude/agents/Explore.md` on haiku
  from `templates/Explore.md`, because the built-in Explore runs on the session's model; an existing file is left as
  it is, and the project-roles table of `claudemd` skips it.
- Ledger cost estimate: `done` lines carry `cost` (USD at list prices), `models`, `unpriced` and `cacheTtlAssumed`,
  priced per assistant message from `scripts/lib/prices.cjs` (Haiku tiered by prompt length, cache writes by TTL,
  fast mode at 2x); `ledger.cjs report` prints cost per role and an `estimated cost` line, `--json` adds `costTotal`,
  `costCalls`, `unpricedCalls`, `pricesAsOf`.
- methodology-toolkit as a dependency: the ghorc marketplace lists it (a `git-subdir` source from its own repository,
  where it stays maintained) and the ghorc entry declares `"dependencies": ["methodology-toolkit"]`, so
  `claude plugin install ghorc@ghorc` installs both. The lead uses its `red-team-critic` as the critic of a significant
  consultation, its `evidence-scout` for sourced product and vendor facts (both with an explicit model; routing rows in
  `docs/models.md`) and its `methodology-driven-thinking` skill for its own judgement calls. The dependency is declared
  in the marketplace entry only, so `--plugin-dir` runs of ghorc load without it.
- Tabs guard (`scripts/tabs-guard.cjs`, `scripts/lib/tabs.cjs`, config `tabs`, on by default in a project that has
  `.claude/ghorc.json`; silent everywhere else) for the lead's hc and herdr tabs. It denies a tab or worker start that breaks the rules, with the corrected form: names
  `[a-z][a-z0-9-]{0,31}` (herdr's agent-name rule), `lead-<slug>` or `<pkg>-<role>` (`<pkg>-full|runner|train` for long-lived
  commands); the role env (`GHORC_ROLE=worker` or `lead`); `-n <name>` so the session, terminal title and `/resume`
  carry the tab name; `--model` as an alias (a versioned id is denied) and `--effort`; the configured permission
  arguments; no duplicate live name; at most `tabs.maxWorkers` agent tabs; `--outlive-parent` for long-lived hc tabs.
  For the lead it lists the live workers on every prompt and at session start (`tabs: N live (...)`) and flags BLOCKED
  (waits on a dialog), FINISHED (result line written, tab still open: close it), STALLED (`tabs.idleMin`), OVERTIME
  (`tabs.overtimeMin`) and OVER_LIMIT, and shows RESULT? (a result line found at first sighting), UNKNOWN (a status
  it does not know) and BADNAME (a live agent of the project whose name breaks the rule); Stop is blocked once per
  tab and flag while a worker is BLOCKED or FINISHED, never after HANDOFF `status: SENT` or in a candidate lead; on herdr a worker
  turning BLOCKED shows a herdr notification once. Skill `ghorc:lead` has the new section "Tabs: open, name, watch,
  close"; the documented start forms carry `-n <name>`. `/ghorc:status` shows the guard's settings.
- Runner tabs for long-running processes: dev servers and watchers (`tabs.devCommands`, a default list of 20 patterns:
  `npm run dev|start|serve|watch|preview`, vite, next/nuxt/astro dev, nodemon, `--watch` builds, `docker compose up`
  without `-d`, artisan/rails/flask/uvicorn/runserver, `dotnet watch`, `node --watch`, `ng serve`, gatsby, hugo, storybook) are denied as direct or background commands
  for every session on hc or herdr. The lead gets the runner-tab form (`<pkg>-runner`, then `herdr pane run`); a
  worker or subagent is told to end BLOCKED with the command. One-shot commands (`npm run build`, `vite build`,
  `docker compose up -d`, tests) stay allowed. The worker roles say the same.
- herdr workspace confinement: `herdr tab create` needs `--workspace` of the lead's own workspace
  (`$HERDR_WORKSPACE_ID`, taken from the prefix of `HERDR_PANE_ID`) and `--no-focus`, `herdr pane split` needs
  `--no-focus`; the lead may not create, close or start anything in another workspace, nor create or close workspaces
  (reading, prompting and sending keys to another workspace stay allowed for the owner's cross-session work); the inventory, limit and duplicate checks count
  only the own workspace. Without it, herdr creates a tab in the UI-focused workspace, which may be another project's
  lead's.
- Tabs guard, herdr: `herdr worktree create|open|remove`, `herdr pane move` and a create, close or start aimed at another
  session, machine or host (`--session`, `--machine`, `--remote`) are denied for the lead; list entries belong to their
  `workspace_id` (from `herdr api schema`), the pane id prefix being the fallback. The lead skill waits for a runner with
  `herdr pane wait-output --regex` and reads `agent_not_ready` and `agent_prompt_stalled` before acting again.
- `/ghorc:setup` item `bypassPrompt` (warning item and owner decision, applied only when named, never by `--apply all`): `skipDangerousModePermissionPrompt` = true in the user settings, so
  the first worker started in bypassPermissions does not stop on the one-time warning dialog.
- Verdict cause `CASCADE`: the planned re-run of a cascade failure; it never counts as a reasoning failure, and a
  package whose first verdict carries it is left out of the first-round ACCEPT rate.
- Git guard (`scripts/git-guard.cjs`, config `git.guard`, off by default; `/ghorc:setup` item `gitGuard`, never part of
  `--apply all`): PreToolUse on Bash and PowerShell, for every session (lead, worker, subagent). It denies `--no-verify`
  (and `git commit -n`), force push (`--force`, `-f`, `--force-with-lease`, `+refspec`), push to a protected branch
  (`git.protectedBranches`, default `main` and `master`, in any spelling, and `--all`/`--mirror`), push without an
  explicit remote and branch (bare push, `HEAD`, `@`, a variable or a glob), and writing `core.hooksPath` or `alias.*`
  (`git config`, `git -c`). Each deny names the rule and the safe form (`git push -u origin <feature-branch>`).
- CI retry guard (`scripts/ci-retry-guard.cjs`, config `ciRetry`, off by default; `/ghorc:setup` item `ciRetry`):
  PreToolUse on Bash, PowerShell and MCP retry tools (`mcp__*retry_pipeline|retry_job|play_job|rerun|retry*`). CI
  restarts (`glab ci retry|run|trigger`, `gh run rerun`, `gh workflow run`, the REST retry endpoints) are counted per
  project in `.claude/ghorc-out/ci-retry-ledger.jsonl`: within `windowHours` (24) the first `freeRetries` (1) pass, the
  next need a fresh `.claude/ghorc-out/ci-retry-reason.md` (what failed, the error signature, why a retry and not a fix;
  written within 30 minutes and after the last restart), and from `hardCap` (3) every restart is denied with "report to
  the owner". The ledger is a plain, unprotected file.
- `scripts/lib/cmd.cjs` exports `variants()` (the wrapper-peeled forms of a segment) for the git guard.
- Ledger: main sessions. SessionStart writes a `session` line (id, role, transcript path), SessionEnd a totals
  snapshot; `ledger.cjs report` prices the lead, tab workers and candidate leads from their transcripts, one row per
  session kind (from the `-n` name) and model, with message ids deduplicated across a resume and sidechain rows
  skipped, and prints `estimated cost with sessions`. Until now only subagents were priced, while the lead is
  usually the biggest item.
- Agent guard (`scripts/agent-guard.cjs`, PreToolUse `Agent|Task`, on by default in opted-in projects, key
  `agentGuard.enabled`): the lead's Agent calls name a model, and the built-in `Explore`, `Plan` and `general-purpose`
  agents (which run on the session's model) are denied unless the project defines its own.
- Setup item `effortGlobal` (warning, owner decision): a top-level `effortLevel` and per-model values above medium for
  models other than the lead's make every session and subagent without an explicit effort run high; `--apply
  effortGlobal` removes the top-level key and sets the others to medium.

### Changed
- **Agent guard:** a call without `subagent_type` (it starts general-purpose) and `subagent_type: fork` (the lead's
  whole context at the lead's model; a per-call model is ignored) are denied too; the reason for the built-in agents
  is the missing report contract, and the session model only when no model is passed.
- **Critic of a significant decision:** `red-team-critic` runs on opus/medium in a fresh context even for an Opus-made
  plan; Fable/medium only for a migration, data-model or external-contract decision. The critical reviewer of Opus
  work stays on Fable/medium; the "another model" rule is documented as ghorc's own, not the guide's.
- `docs/models.md`: why the handoff point stays at 265K (cost per turn is flat between about 150K and 265K; fewer
  handoffs and the 25K handoff budget decide).
- Literal NUL bytes in `scripts/ledger.cjs` and ESC bytes in a test are written as escapes, so git and grep treat the
  files as text.
- **Model guide audit:** cascade failures re-run at `high` (the guide's measured form); the money and recovery
  implementer moves past high to Opus/medium with the critical reviewer on Fable/medium; scout, media and
  evidence-scout start at medium (the model's default, per the guide's row for search and summary subagents); the
  critical review of Opus work runs on Fable at medium and the closure check at medium; brief Template 3 (Haiku) never
  produces a code diff; log-reader stays under 100K tokens of input (Haiku's price tier); the lead's effort and fast
  mode change only at a handoff, like its model; setup item `model` recommends `opus` as the global model even for a
  Fable lead (the lead starts with `--model`); a routing change follows the guide's method (same tasks, 2-3 effort
  levels, a single-model baseline, not lower on score and lower on cost, then a shadow run); the tabs guard's
  corrected form takes model and effort from the role in the tab name. Docs: alias caveats outside the Anthropic
  API, Fable and Opus share the cache-read price, the cache TTL cost of a long pause.
- **ctx files out of the project:** the status line writes `<os tmp>/ghorc-<user>/ctx/<root hash>/ctx-<session>.json`
  instead of `<project>/.claude/ctx-<session>.json`; the context guard, `ctx.cjs`, the capacity guard and setup read
  there. Session start deletes the old project files whatever their age (in projects with `.claude/ghorc.json`); in
  others delete `.claude/ctx-*.json` by hand. Setup item `exclude` now needs only `.claude/ghorc-out/`.
- **Only projects that opted in:** every hook (read guard, heavy guard, context guard, session start, capacity guard,
  call ledger, tabs guard) and the status line's ctx file act only where `.claude/ghorc.json` exists. ghorc installs at
  user scope, and before this a project that never ran `/ghorc:setup` still got denies (a 4th read, an Edit past
  `ctxHandoff`), five SessionStart lines and `.claude/ctx-*.json` files that its git did not exclude. The status line is
  still shown everywhere (it is a user setting). `/ghorc:setup` item `config` opts a project in.
- **Context thresholds:** `ctxPrepare` 235000 and `ctxHandoff` 265000 (were 120000 and 150000), so `/ghorc:setup` item
  `pct` recommends autocompact at 30% of a 1M window (was 19%). The lead keeps almost twice the context; on Opus a
  turn's cache read then costs about $0.05 instead of $0.03. On a window smaller than `ctxHandoff` + 35K set
  `ctxHandoff` lower by hand; the recommendation is capped at 95.
- **Permission mode:** the owner chooses it at `/ghorc:setup`: new item `permissions` (warning item, owner decision,
  never part of `--apply all`) asks `bypass`, `acceptEdits` or `prompts`, and `--apply permissions --mode <m>` writes
  both `worker.permissionArgs` and `handoff.candidatePermissionArgs`. The defaults stay `[]`; a lead whose project has
  not chosen gets a SessionStart reminder. ghorc's hooks still deny under bypass (verified live: a worker's heavy check
  is denied). `SECURITY.md` has a section on it.
- **Routing:** migrations and performance optimization go to an Opus/medium implementer with a Fable/medium critical
  reviewer (a clear spec alone does not justify Sonnet there); a major migration to Fable/medium. Money and recovery
  stay Sonnet/high with an Opus/high critical reviewer.
- **Lead:** Opus/medium by default; Fable/medium for a major refactor, migration, architecture plan, many parallel
  packages or a long unattended run (`lead.model: fable`). The lead's model changes only at a handoff (new section in
  `ghorc:handoff`), never with `/model` in a running lead.
- **Haiku** starts at medium (its default) and is used only where a mistake is cheap to spot: `log-reader` and
  mechanical work with a machine check (brief Template 3).
- **Escalation** follows the guide: verification first, then one effort level, then the next model up at medium.
  `xhigh` and `max` are no longer used by default; the critical reviewer's `xhigh` step is replaced by the Fable
  arbiter at medium.
- The lead passes `model` as well as `effort` on every Agent call and does not start the built-in `Explore`, `Plan` or
  `general-purpose` agents; work that fits one context and is one dependent chain goes to one implementer.
- The Routing table in `ghorc:lead` gains a "next step" column; `docs/workflow.md` points to `docs/models.md` instead of
  repeating the table.
- **No model versions are pinned:** roles, skills, docs and config use only the aliases `haiku`, `sonnet`, `opus`,
  `fable`, which Claude Code resolves to the newest model of each family. `/ghorc:setup` item `effort` no longer maps
  aliases through a fixed table: it takes the full id of the lead model from the newest ctx file of the project (the
  status line records the model each session ran on) and writes nothing until one session has run on it. The ledger's
  price table is the one place with model ids; a model missing from it is reported as unpriced.

### Fixed
- One project root reached by two spellings (a link or junction, a Windows 8.3 short name such as `RUNNER~1` next to
  the long name git prints) gave two ctx hashes, so the context guard found no ctx file and handoff mode never started;
  `sessionRoot` took a plain checkout for a linked worktree, and the handoff edit check compared spellings. All three now
  use `canonPath` (`scripts/lib/root.cjs`: realpath.native of the path or its nearest existing ancestor). The status
  line of an older ghorc writes under the old hash until it is updated too.
- `tests/tabs-guard.test.cjs` expected the Windows form of the corrected `hc run` command on every platform.


## 0.10.0 - 2026-11-12

### Added
- `heavy-slot.cjs run -- npm.cmd <args>` on Windows (.cmd/.bat with separate arguments, quoted by fixed rules; `"`, `%`, line breaks and a quoted trailing `\` are refused with a message).
- `heavyGuard.agentsWhenFree` (default false): agents and workers may start a heavy check while a heavy slot is free.
- `backend.prefer` (`"hc"` default, or `"herdr"`): which terminal backend wins when both are present in a session; with `"herdr"` a herdr server that does not answer leaves hc. Validated.
- `worker.permissionArgs` (`[]`): permission arguments for the workers the lead starts (read by the skills; no hook reads it). Validated as an array of strings.
- `capacity.weeklyAgentsStepPct` (0 = off): from this weekly usage the agent limit drops to `agentsOverPace`. `capacity.weeklyNoNewPct` (0 = off): from this usage the prompt line says no new packages, only finish and merge what is in flight, and Stop does not demand more work. The cap wins over both; the steps never fire on stale or missing data and work with `weeklyCapPct` 0. Validation: each of the three keys is 0..100 and, when non-zero, step <= noNew <= cap (a violation is a config error; 0..100 for `weeklyCapPct` is new too).
- Proven lead (`provenLead` in `scripts/lib/role.cjs`): a session with no `GHORC_ROLE` counts as the lead when its terminal proves it (hc: the terminal name starts with `capacity.leadNamePrefix` or it has no parent; herdr: this session's agent name starts with the prefix as configured, dash included). `GHORC_ROLE=worker` is never a lead and asks nothing. The lookup is lazy, takes at most 1.5 s (`GHORC_TOOL_TIMEOUT_MS`) and never throws; a failed one is "not proven". The capacity guard's Stop uses it too (it used the role only).
- Skills and templates: `--outlive-parent` for long-lived hc tabs, tab names, closing after acceptance and children at handoff; the herdr `agent wait` form with three `--until` and `--timeout`; `DONE`/`BLOCKED`/`HANDOFF` and `VERDICT` last lines in the agents, brief templates and example; a stop-loss line; the fate of each review finding; STATE (8192 bytes) and HANDOFF (3072 + 1600 acceptance block) limits; `backend.prefer` and `worker.permissionArgs` in the lead and handoff skills.

### Changed
- **Default behaviour change:** a roleless lead on hc/herdr (no `GHORC_ROLE`, terminal named `lead-*` or without a parent) is now blocked in sticky mode (`handoff.stickyOnCompact`) after a compaction, as `GHORC_ROLE=lead` was before. A worker (`GHORC_ROLE=worker`) and a session whose lookup fails are never blocked.
- `STATE.md` and `HANDOFF.md` are resolved against the root of the session's own worktree (`sessionRoot` in `scripts/lib/root.cjs`): inside a linked git worktree the worktree's top level, before the main checkout. With `CLAUDE_PROJECT_DIR` set it is that directory whatever the cwd; elsewhere the project root as before. Ctx files and watchdog alerts stay under the project root.
- The heavy matcher reads stdin scripts (`bash <<EOF`, `echo ... | sh`, `| xargs`), quoted/pathed/.cmd programs, call operator, PowerShell assignment, shell keywords, wsl/corepack/cross-env/eval/env -S/gtimeout, `-EncodedCommand`, `npm t|exec|x`, `npx -y`, line continuations, glued quotes. Only adds matches.
- Autocompact advice is `ctxHandoff` + 35K (was + 20K): `/ghorc:setup` item `pct` recommends 19% of a 1M window (was 17%; 93% of 200K, was 85%). The skills and docs name the context thresholds by key (`ctxPrepare`, `ctxWarn`, `ctxHandoff`) instead of numbers; with no agents in flight `ctxWarn` starts the handoff at once.
- Test environment: `runScript` clears `HC_TERMINAL_ID` and `HERDR_ENV`, so hook tests never reach a real hc or herdr.

### Removed
- From "Known": the `.cmd`/`.bat` argument-list limitation of `heavy-slot.cjs run` (see 0.9.0).

### Fixed
- `sessionRoot` follows `CLAUDE_PROJECT_DIR` when it is set: a lead started in the main checkout whose cwd drifted into a linked worktree edits and is released by `<main>/HANDOFF.md`, as in 0.9.0 (review finding P1).
- `capacity-guard.cjs` Stop reads HANDOFF.md through `sessionRoot`, like `context-guard.cjs`: a lead that wrote `status: SENT` is no longer told "Machine underloaded".
- herdr: the lead prefix is matched as configured (`lead-` no longer matches `leaderboard-ui`, `leads-export`, `leadtime`); a prefix configured without a dash still matches `lead1`. **Behaviour change:** a herdr tab named exactly `lead` is no longer a proven lead under the default prefix `lead-` (name it `lead-...` or set `GHORC_ROLE=lead`).

### Known
- On `hc` a terminal without a parent counts as a proven lead (an owner-opened helper session or a nested `claude` in the lead's terminal is blocked as the lead); the `hc get` output shape was not verified against a live herdr-app.
- With both backends present and a dead preferred backend the proven-lead lookup may exceed the hook timeout; the guard then fails open (no block).
- Open in the heavy matchers: `& $npm test`, `iex $x`, `base64 | sh`.

## 0.9.0 - 2026-11-05

### Added
- Two terminal backends. `scripts/lib/backend.cjs` and the CLI `node scripts/backend.cjs [--name]` decide which one is
  active: `hc` (herdr-app) when `HC_TERMINAL_ID` is set, `herdr` (the older CLI) when `HERDR_ENV=1` and
  `herdr agent list` answers, otherwise `none`; `hc` wins when both are present. The hooks and the skills use the same
  detection, and no skill claims that only one backend works.
- Capacity guard: workers are counted on the active backend (`hc ls --json`: live, `working` or `blocked`, has a
  `parent`, name not starting with `leadNamePrefix`, not this terminal; or `herdr agent list` as before). Test seams
  `GHORC_CAPACITY_HC_JSON`, `GHORC_HC_BIN`, `GHORC_HERDR_BIN`.
- Heavy-check guard: subagents and workers may not run `hc run|exec|keys|interrupt` (as they may not run
  `herdr agent start|prompt|send-keys` and `herdr pane run|send-keys|send-text`). `hc send` is denied as well, except for
  a worker (not a subagent) sending to its own parent terminal (`hc get $HC_TERMINAL_ID`) or to a live lead from
  `hc ls --json` (a live `claude-code` terminal without a parent, or named `lead-*`; a shell is never a lead, and its cwd must lie inside the project root or the parent's cwd; after a lead handover the new lead is not the
  parent); a target that is neither, or nothing readable, means deny. The command forms are read through Windows paths
  (`C:\x\hc.exe`), `env`/`env.exe` with a path and options (`-i`, `-u NAME`), quoted program paths (`& "C:\x\hc.exe"`),
  `xargs`, PowerShell `Start-Process hc -ArgumentList ...` and herdr options with a value (`herdr --session x agent start`). `handoff.pushGuard` also covers `hc run ... claude`.
- The built-in agent-start deny and the agent-start detection look through `timeout` (with `-k D`, `-s SIG`, combined
  options such as `-vk 1`, the long forms, the duration, `inf`), `nice` (`-n N`, `-N`, `--N`, `--adjustment`), `stdbuf`,
  `sudo` (case-sensitive options: `-H` and `-P` without a value, `-u U`, `-D dir`), `doas`, `setsid`, `chroot DIR`,
  `watch [-n N]`, `parallel [-j N]`, `ionice -c N`, `chrt N`, `taskset MASK`, `flock FILE` (and `flock FILE -c "cmd"`),
  `script -c "cmd"`, `find -exec|-execdir|-ok`, `Invoke-Expression`/`iex "cmd"` and `cmd /c start ["title"]`, as they
  already did through `xargs`, `env` and the shells (`scripts/lib/cmd.cjs`, `EXTRA_PREFIX`, `SUDO_PREFIX`; tests
  `tests/wrappers.test.cjs`, `tests/wrappers-fix1.test.cjs`, with the commands that must stay allowed). This closes the
  wrapper forms listed as open in 0.8.0 (E402#1); `heavyCommands` patterns are tried on the peeled command too
  (`timeout 5 npm test` is heavy), a pattern on the wrapper itself still matches. Still open, a seat belt and not a
  sandbox (`docs/hooks.md`): another binary or alias, a program path in a variable (`& $path`), run-time built commands
  (`eval`, `iex $x`, `node -e`).
- Skills `ghorc:lead` and `ghorc:handoff`: first determine the backend, then the command forms of both backends (start a
  worker with a role, wait, read, send, close, READY/ACTIVATE handoff).

### Changed
- Outside a backend (neither `HC_TERMINAL_ID` nor `HERDR_ENV=1`) no herdr process is asked and workers count as 0 (before:
  `herdr agent list` was asked whenever herdr was installed). The capacity line reads `(workers N)` instead of
  `(herdr workers N)`.

### Known
- The `.cmd`/`.bat` wrapper of `heavy-slot.cjs run` (`scripts/lib/runcmd.cjs`) listed as deferred to 0.8.1 in 0.8.0 is not
  done in 0.9.0: a `.cmd`/`.bat` first word in an argument list on Windows is still refused (exit 2), give the command as
  one string.

## 0.8.0 - 2026-11-02

### Added
- Sticky handoff, opt-in with `handoff.stickyOnCompact` (default false; off or absent, the compaction paths behave as
  in 0.7.0: no output and no flag on a compaction, Stop blocks at most 2 times and lets go once STATE is newer). On: a
  compaction (`SessionStart`, source `compact`, new matcher entry in `hooks/hooks.json`) writes the same per-session
  flag as crossing `ctxHandoff` (`handoff-<session_id>.json`, now with `compacted`). The flag is cleared only when
  HANDOFF.md has `status: SENT` and `old_session_id` equal to this session; a token number never clears it, and a
  SENT session is not flagged again by a high number. A flag caused by a compaction denies edits and agents and
  blocks Stop only for a session with `GHORC_ROLE=lead`; any other session gets a reminder only, so enable the key
  only when leads run with `GHORC_ROLE=lead`. The flag from crossing `ctxHandoff` keeps its 0.7.0 reach.
- `scripts/unpushed.cjs [--branches a,b]`: local branches ahead of or missing on `origin/<branch>` (local refs, no
  network), exit 1 when any. `handoff.pushGuard` (default false): in handoff mode the lead's `herdr agent start` is
  denied while a branch named in STATE `in_flight` (`branch: <name>`) is unpushed; no such field, no `origin` remote or
  a fetch refspec that does not cover the branch: nothing is checked (a reminder when `in_flight` names no branch).
  Skill `ghorc:handoff` gets a push-and-check step before the candidate launch.
- `ctx.cjs` prints one extra line after a compaction of the session (with `handoff.stickyOnCompact`): the number is
  unreliable and, for a lead, the handoff is due.
  The numbers themselves are unchanged.
- Capacity guard (`scripts/capacity-guard.cjs`; Stop, UserPromptSubmit, SubagentStart, SubagentStop), off by default
  (`capacity.enabled`). Stop returns the lead's turn once when agents < `capacity.agents`, CPU < `cpuStartPct` and free
  RAM >= `minFreeRamGb`, unless the last answer has a line starting with `idleMarker` (default `Idle:`) and a real
  reason. Agents: `background_tasks` of the Stop input, else the SubagentStart/Stop ledger, plus herdr workers of
  `herdr agent list` (a herdr failure keeps the hook silent). UserPromptSubmit adds `agents N/M, CPU X%, free Y GB`.
  `weeklyCapPct` and `agentsOverPace` add a weekly brake from `rate_limits.seven_day` of the status line ctx files.
  Errors go to `.claude/ghorc-out/capacity-guard.log`.
- Heavy-check slots, off by default (`heavySlots: { slots: 0, minFreeRamGb: 0 }`; 1-8, above 8 is clipped with a
  warning). `scripts/heavy-slot.cjs run --label <text> -- <command>` takes a slot (claim file `slot-<n>.json`, created
  exclusively, with pid and heartbeat; a dead pid or a stale heartbeat frees it), runs the command, passes its exit code
  and releases on exit; exit 75 and a message naming holder, label and age when no slot is free. `status`,
  `release --session <id>`. Slots above the first need `minFreeRamGb` of free RAM. With slots on, `heavy-check-guard`
  also denies `heavyCommands` to the lead while every slot holds a live claim of another session (own session passes,
  read errors fail open). `checks.full` should call the wrapper. Every change of a slot file runs under a per-slot lock
  file, so one process wins a slot and a dead claim is removed without touching a live one (not guaranteed for three
  racers after a process was killed inside the lock, see `docs/hooks.md`); the claim's session
  defaults to `--session`, `$GHORC_SESSION`, `$CLAUDE_CODE_SESSION_ID`, then `pid-<ppid>`; the command is started
  without a shell (an argument list, arguments arrive unchanged), one string with spaces runs in the shell;
  `--minutes` marks an overrunning claim in `status`. On Windows an argument list whose first word is a `.cmd` or
  `.bat` is refused (exit 2, nothing runs, no slot taken): give the whole command as one string
  (`run -- "npm test"`).

### Changed
- Context guard with `handoff.stickyOnCompact` on: Stop blocks the lead once per turn until SENT (was: at most 2 times,
  released by a newer STATE); never when `stop_hook_active`; a repeat block within 60 s for the session passes; the
  reason has no token numbers and names the literal `status: SENT` and `old_session_id: <id>` lines. After a
  compaction no message quotes token numbers. A non-lead session (`GHORC_ROLE=worker`, or no role after a compaction)
  gets a reminder only. The reminder also goes to the model through the `additionalContext` of `UserPromptSubmit`.
- `HANDOFF.md` `status: SENT` is recognised with markdown noise (`**status:** SENT`, a backticked or comma-ended id).
- `in_flight` branch parsing: only a field that starts an item counts (`base branch: main` does not); main/master
  and the `origin/HEAD` branch are never required; a `###` sub-heading no longer ends the section; quoted and bold
  names are read.
- Worker role: `GHORC_ROLE=worker herdr agent start` never reached the session (`herdr agent start` types the command
  into an existing pane's shell). Checked live: the role must be set with `herdr tab create --env GHORC_ROLE=worker`.
  Skills and docs corrected (`herdr agent start` also needs `--pane <pane_id>`).
- Skill `ghorc:handoff` fallback without herdr: write `status: SENT` with `old_session_id` so the Stop block lifts.
- Review limit: at most 2 fix rounds (`review.maxFixRounds`, default 2), then a cheap closure check instead of a full
  re-review; P0/P1 open after round 2 means blocked. Replaces "3 rounds" in the lead skill, workflow, templates.
- The documented subagent ban list is now `herdr agent start|prompt|send-keys` and `herdr pane run|send-keys|send-text`.
- `setup --check` prints an information line for `handoff.candidatePermissionArgs`; `setup --apply` never writes it.

### Fixed
- `GHORC_ROLE` is read by one helper that trims and lowercases it (`worker `, `Worker` and `WORKER` are the worker
  role for the context guard, the heavy check guard, the read guard and the SessionStart line).
- A worker session without a flag returns from the context guard before the config is loaded.
- `unpushed.cjs` spawns git through the shared helper (timeout and budget).
- `ghorc:handoff`: the candidate accepts exactly the READY `seq` + 1 together with `status: SENT`.
- A ctx file that exists but is not valid JSON is reported as "found, bad JSON", not "no ctx file".
- With `handoff.stickyOnCompact` on, the sticky Stop block reaches only a session with `GHORC_ROLE=lead`; a roleless
  session with a flag from crossing `ctxHandoff` takes the 0.7.0 Stop (at most 2 blocks, released by a newer STATE).
- With the key off, a compaction-only flag left by a run with the key on counts as no flag.
- With the key on, the compaction reminder of a roleless session is added to the stage lines and watchdog alerts.
- `in_flight` parsing: a qualifier (`base`, `target`, `main`, ...) counts only when whitespace alone separates it from
  `branch`; every `branch:` field on a line is read (`branch: a, branch: b`).
- The status line prints the role through the shared role helper. SessionStart says so when the key is on and
  `GHORC_ROLE` is unset (no enforcement until `GHORC_ROLE=lead`). Skill `ghorc:handoff` corrected (Stop rule, exit 2
  and "cannot tell" of `unpushed.cjs`, the lead role of the candidate).
- Capacity guard review round 1: Stop is silent when `last_assistant_message` is not a string, when the handoff is SENT
  for the session and while the handoff flag is set; the ledger is cleared only when no `workflow`, cloud session or
  other agent-bearing task is in flight; a stopped herdr server (`server_not_running`) counts as 0 workers; ledger
  compaction keeps late events and removes its temp file on failure (`cleanup` covers it); `**Idle**: reason` counts.
- Capacity guard review round 2: `server_not_running` is read from stderr as well as stdout (herdr 0.9.5 prints it on
  stderr; stderr is piped, never shown); with a running workflow or cloud session the agent count is the larger of the
  listed subagents and the ledger; the idle-line regex no longer backtracks quadratically (100 KB of blank lines took
  16 s); the docs state that phantom agents are possible under heavy concurrency and expire in 3 hours.
- `statusline.cjs` removes its `ctx-<id>.json.<pid>.tmp` file when the rename fails (busy target on Windows) instead of
  leaving it behind. `/ghorc:setup` exclude item and `.gitignore` also cover `.claude/ctx-*.tmp`; a project excluded
  with the old two lines gets the new line proposed. `cleanup` already removes old leftovers.
- Slots: EPERM and EACCES on the exclusive create of the slot lock or the claim (Windows, a file being deleted) count as
  busy and are retried until the lock deadline; `tryTake` and `acquire` never throw. "No free slot" keeps the
  "(slot lock busy)" label. A single word that is an existing file path (with a space) is run as a program,
  `node --no-warnings ... heavy-slot.cjs` is looked through, the wrapper starts its command with `windowsHide`.
- Slots: when the root lookup times out in git (`GHORC_HOOK_GIT_TIMEOUT_MS`), the project config may have been looked up
  in the wrong place and heavy slots may read as off; `heavy-slot.cjs run` and `status` now print a warning on stderr.
  The command still runs and the exit code is the command's.
- Merge follow-ups: the capacity guard reads the worker role through the shared role helper (`worker ` and `Worker`
  are workers), and ignores a compaction-only handoff flag (`handoff.stickyOnCompact`) unless the session is
  `GHORC_ROLE=lead`, like the context guard. `/ghorc:setup` offers `stickyOnCompact` as an opt-in guard (never part of
  `--apply all`); the `heavySlots` item reads its key like the slot wrapper does (a non-integer is off).

### Changes that apply with the key off
Two changes of this branch are not gated by `handoff.stickyOnCompact`:
- `status: SENT` of the HANDOFF header is read through markdown noise (`**status:** SENT`, a comma-ended id), so a Stop
  that 0.7.0 blocked can now be silent, and only the first `status:` of the header counts.
- A ctx file that is not valid JSON is reported as "found, bad JSON" (was "no ctx file").

### Known
- Deferred to 0.8.1: the `.cmd`/`.bat` wrapper of `heavy-slot.cjs run` (`scripts/lib/runcmd.cjs`) and the bypass forms of
  the built-in agent-start deny (E402#1). What 0.8.0 does instead: a `.cmd`/`.bat` first word in an argument list on
  Windows is refused (exit 2, nothing runs, no slot taken) and the command goes in as one string
  (`run -- "npm test"`); the deny sees what it saw in v0.7.0, so herdr global options that take a value
  (`--session x`) and the wrappers `timeout`, `nice`, `stdbuf` and `xargs` stay open (listed in `docs/hooks.md`). The
  two open findings of the last review of the wrapper, unchanged:
  > P1-A, in `runcmd.cjs:22`, new in c0f0c71: `[\\/]node_modules` needs a separator before it, so a relative path misses KNOWN_SHIM. In a project: `run -- node_modules\.bin\show-argv.cmd "a(b)"`, or `node_modules/.bin/show-argv "a(b)"`: exit 2, 16 of 16 metacharacter words refused, and the message says it is not a `node_modules\.bin` shim. 6a03e71, 9cc1fc3 and fde30cf gave `["a(b)"]`, exit 0. Breaks task 2 and `docs/hooks.md:132` ("any"), for ordinary use such as `vitest -t "a (b)"`. Nothing runs, so not a security item. Expected: `(?:^|[\\/])node_modules`, with a relative case at `tests/heavy-slots-cmdargs.test.cjs:253`.

  > P1-B, in `runcmd.cjs:37`, from the rule as the brief wrote it: `set "F=%~1"`, `if "%F%"=="src\"` or `if "%~1"=="src\"`, with `run -- x.cmd src\`: exit 0 QUICK-PATH, the script reads `src\\`; expected exit 3. `%~1` to node gives `["a\\\\"]` for `a\`. A word changed silently with exit 0, the class of P1-2; `docs/hooks.md:128` says `\` arrives whole. `set` same on all refs; `if` same on 6a03e71, exit 255 on 9cc1fc3 and fde30cf. No quoting serves both: `"%~1"` and `%*` to node need the doubling, `if` must not have it. Lead's decision: refuse a trailing `\` to a `.cmd` outside the shim set, exit 2 (shims are right, node consumes it), or list it in `### Known` and correct `:128`.
- `in_flight` branch parsing (`scripts/lib/ctxguard.cjs:190`): a qualifier before bold or backticked `branch:` no longer
  counts as a qualifier, so `- w1 base **branch:** develop, branch: feat/x` reads `develop` and `feat/x` (it read only
  `feat/x`). Effect: with `handoff.pushGuard` on, a false deny while `develop` is unpushed; editing STATE clears it.
- Capacity guard idle marker (`scripts/lib/capacity.cjs:47`): `<no-break space>Idle: reason` and `Idle`, a line break,
  `: reason` are no longer accepted as an idle line (they were); the Stop is blocked until the line is retyped.
- Linux, node 24 container (same on v0.7.0): `tests/v03.test.cjs` "setup.cjs: --check finds everything missing..." and
  `tests/v051.test.cjs` "#17: applying statusLine..." fail when the checkout path does not contain `ghorc` (for example
  `/w`): setup treats a status line command as ghorc's only when it matches `/ghorc/i`. Both pass in a directory named
  `ghorc`. Not a product fault on a plugin installed as `ghorc`.
- A quoted one-string command (`node heavy-slot.cjs run -- "npm test"`) is not seen by `heavy-check-guard`, because quoted text is blanked, so the deny for subagents and workers and the lead's early hint do not apply to it; the wrapper still takes the slot. `run -- cmd /c npm test` is an argument list the guard does match.

## 0.7.0 - 2026-11-02

### Added
- Context guard (`scripts/context-guard.cjs`, hooks UserPromptSubmit, PreToolUse on every tool, Stop) for the lead: the
  thresholds `ctxPrepare` / `ctxWarn` / `ctxHandoff` are now enforced, not only written in the skills. From `ctxHandoff`
  (handoff mode, kept by a sticky flag file that compaction does not clear) a new Agent and Edit/Write outside
  `handoff.statePath` / `handoff.handoffPath` are denied; Stop blocks (at most 2 times, never when `stop_hook_active`)
  until STATE is updated. Transcript size and unread watchdog alerts are shown as lines. No ctx file, or one older than
  10 minutes, without a flag: warn only.
- `thresholds.ctxWarn` (0 = `ctxHandoff` - 10000).

### Changed
- `setup`: the recommended autocompact percentage is `ctxHandoff` + 20K as a share of the window, rounded up (17 for a
  1M window, was a fixed 18); a value that compacts at or below `ctxHandoff` is reported as wrong, so a compaction
  cannot reset the counter before the guard reacts.
- skill `ghorc:handoff`: ACTIVATE and any prompt to the candidate or a worker go through `herdr pane run <pane_id> "<text>"`,
  sent by the old lead itself (never the owner); delivery is checked by status `working` or "running UserPromptSubmit
  hooks", not by the input field (`herdr agent prompt`/`send-keys enter` could leave a grey suggestion unsent). Closing the
  old tab is a mandatory verified step 6 (`herdr agent wait` idle, `MSYS_NO_PATHCONV=1 herdr pane run <pane> "/exit"`, the
  pane is gone from `herdr pane list`). The Stop context guard stays silent once HANDOFF says `status: SENT` for the
  session, so the old lead can go idle.
- `heavy-check-guard`: the built-in subagent/worker deny now also covers `herdr pane run|send-keys|send-text` and
  `herdr agent send-keys` (the prompt channels of the lead), also behind an env prefix, `env`, `bash -c` or a binary path;
  the lead is not affected. `cleanup` removes `handoff-*.json` flags older than `maxAgeDays`. Context lines round the
  token count down (149999 reads 149K). Only the first `status:` of HANDOFF counts for a SENT header.

## 0.6.1 - 2026-10-16

- 0.6.1: `templates/CLAUDE-section.md`: a "Project roles" paragraph (project roles in `.claude/agents/` take precedence) and a
  critical reviewer line that allows the project's own role.
- `setup`: detects `.claude/agents/*.md`, reports them on the `claudemd` item and appends a ready-to-fill project roles
  table on apply; no change for projects without `.claude/agents/`.
- skill `ghorc:lead`: rule 8 (launch project roles instead of `ghorc:*`), rule 18 (sharper herdr worker criterion).

## 0.6.0 - 2026-10-16

### Added
- ledger: a PostToolUse hook on `Agent` appends one line per subagent call to `.claude/ghorc-out/ledger.jsonl`
  (`scripts/ledger.cjs hook`); `ledger.cjs verdict` records the lead's review verdicts with a cause code;
  `ledger.cjs report` and `/ghorc:status` show per-role tokens, duration and tools, and the first-round accept rate
  (overall and per class). Background calls are recorded in two stages: a `launch` line, then a `done` line with
  transcript totals from a SubagentStop hook (`ledger.cjs stop`).
- effort table with move-up conditions, cause-first escalation, per-model role lines, methodology lines (lead, brief,
  roles, docs).

### Fixed
- `setup --check` treats a missing top-level `effortLevel` as ok; `--apply effort` writes only
  `modelSettings.<full lead model id>.effortLevel` (opus -> claude-opus-5-5), never a top-level key.

## 0.5.1
Robustness fixes; no contract or config key changes.

### Fixed
- R9 The heavy guard reads the PowerShell tool and `powershell`/`pwsh -Command` with PowerShell quoting (a backslash is
  plain text), so `cd "D:\a\"; npm test` no longer hides `npm test`.
- R10 Bash heredoc bodies are not matched as commands (a subagent may write a doc that mentions `npm test`); an
  unterminated heredoc hides nothing.
- R12 All git calls share one helper with a 1 s call timeout, a 2.5 s budget and a stop after the first timeout; a
  hanging git no longer stretches SessionStart.
- R13 `setup --project` no longer fails on a broken global `settings.json`: it prints a WARN line and applies the
  project items.
- R14 The config validity cache key includes the defaults template (mtime and size), so a template change drops a
  stale verdict.
- R15 `setup --check` proposes every test/e2e/full/build/lint/typecheck script not already covered by `checks.fast`
  (the demo now gets `npm run test:full`).

### Added
- #17 `setup --apply statusLine` saves the status line it replaces in `~/.claude/ghorc-statusline-backup.json`;
  `setup --restore statusline` puts it back; `setup --check` prints `statusline: ghorc (previous saved)` or `other`.

## 0.5.0
Entries are grouped by change number. **Breaking: the marketplace name, the lead skill name and the watchdog default.**
- #1 Marketplace renamed `ghorc-local` -> `ghorc`. Users of 0.4.x: run `claude plugin marketplace remove ghorc-local`,
  then `claude plugin marketplace add gagharutyunyan1993/ghorc` and `claude plugin install ghorc@ghorc`.
- #18 `plugin.json` has `license`, `repository`, `homepage`; the CI matrix adds Node 20; CI runs `npm test`, which
  runs only `tests/*.test.cjs` (`scripts/test.cjs`), so `examples/` never joins the plugin test run.
- #2 **Breaking:** the transcript watchdog is opt-in (`watchdog.autostart` defaults to false). `/ghorc:setup` lists
  `watchdog` (`--apply watchdog` sets it true in the project config; `--check` shows on/off). New
  `scripts/watchdog.cjs --stop` kills the project's watchdog and removes its pid and heartbeat files.
- #3 `GHORC_ROLE` is optional: SessionStart prints `role=lead` for a plain main session instead of
  `role=unknown (set GHORC_ROLE)`. `worker` stays explicit.
- #4 **Breaking:** `readGuard.leadNoMedia` applies only when `GHORC_ROLE=lead` is set; a plain main session reads images
  and PDFs (a PDF still needs `pages`).
- #5 `setup --check` proposes `heavyCommands` from the `package.json` scripts (root and `app/`: test, e2e, build,
  lint names; never a pattern that matches `checks.fast`); `setup --apply heavy` prints and writes them. Not part
  of `--apply all`.
- #6 Skill `ghorc:orc` is now `ghorc:lead`; `ghorc:orc` stays one release as a short alias that points to it.
- #7 New skill `ghorc:status`: role, guards, heavy patterns, watchdog, context numbers and the last denials in one block
  (`setup.cjs --check --status` plus `ctx.cjs --session <id>`).
- #8 Denial log: every deny of the read guard and the heavy-check guard appends `<iso time> <session8> <hook> <reason>`
  to `<tmp>/ghorc-<user>/denials.log`; cleanup keeps 7 days.
- #9 `templates/ghorc.json` is short (checks, heavyCommands, thresholds, watchdog.autostart, readGuard.maxRepeat,
  lead.model); every other key keeps its default from `scripts/lib/defaults.json`. All keys are in
  `docs/configuration.md`. The validator still accepts every key. Agent descriptions are one line and start with the
  role name. The CLAUDE.md section template is wrapped to 120 columns.
- #11 `ghorc:handoff` description says it works without herdr.

## 0.4.0
Entries are grouped by the id of the attack digest finding.
- Fix: `setup.cjs` and `check-config.cjs` resolve the project root from cwd (git toplevel, `--cwd` overrides), not
  `CLAUDE_PROJECT_DIR`; `--apply claudemd` no longer writes into another tree. Hooks keep the old rule.
- SessionStart derives the transcript dir from either slash style (fallback: encoded cwd under ~/.claude/projects) and does not
  start the watchdog for a drive root, "/", the home dir or a missing dir (prints "watchdog: not started (reason)"); the
  watchdog itself exits 2 on such a --transcript-dir. `GHORC_WATCHDOG_DRY=1` prints the spawn argv to stderr.
- Watchdog exits (and removes its pid and heartbeat files) when its project root no longer exists. Tests stop every watchdog
  they spawn (`taskkill /T /F` on Windows) and run session-start with `GHORC_NO_AUTOSTART=1` (also honored by session-start).
- A1, A2, A3: read-guard counts reads per agent and per resolved path (lower-cased on Windows); offset, limit and pages no
  longer make a new key, so round-robin reading is caught. PostToolUse resets only the edited path (Edit, Write,
  NotebookEdit); the Bash/PowerShell reset is gone.
- A8, A24: PDF and image reads are for media roles only (`readGuard.mediaRoles`, default `ghorc:media`, `media`); a
  stat error on an image still counts as a read.
- A5, A9, A13: budgets per agent: `pdfPageBudget` (60), `mediaByteBudget` (8 MiB), `maxScreenshots` (60, MCP
  screenshot/snapshot/read_page tools; the Read matcher in hooks.json now includes them).
- I4: invalid project config (JSON, type, regex) makes the heavy guard deny heavy commands for everyone, lead included,
  with the reason; validity is cached by mtime and size; read-guard keeps working with defaults.
- A10, A16: per-user tmp dir `<tmp>/ghorc-<user>`; atomic writes for state, pid, ctx and offset files.
- G1: `GHORC_ROLE=worker` counts as a subagent for the heavy guard; built-in subagent denies: `claude -p`,
  `herdr agent start`, `herdr agent prompt`.
- I5: heavy command matching per segment (`&&`, `||`, `;`, `|`, newline), anchored at the segment start, quotes
  ignored, `npm run`/`npx` prefix tolerated. **Patterns written for the old "match anywhere" rule may need a leading
  `^`.**
- A11: config lookup tries `CLAUDE_PROJECT_DIR` and cwd ancestors first and spawns git only on a miss.
- A18, A19, A21: `GHORC_HOOK_DUMP=<file>` records raw hook input; hook-io and root helpers hardened.
- A23: `setup --check` has a warning-only `heavy` item (empty `heavyCommands`, or no match for `checks.full`).
- E1: setup `pct` is labelled GLOBAL; `--project` writes `<project>/.claude/settings.local.json` instead.
- E2: setup exclude path comes from `git rev-parse --git-path info/exclude` (worktrees); adds `.claude/ghorc-out/`.
- E3, E4: `ctx.cjs` needs `--session <id>` (full or 8-char prefix, or `GHORC_SESSION`) or `--all`; alerts are per
  session, up to 10, oldest first, only shown ones marked read.
- E6: status line shows `#<8 chars of session id>`; the 7d reset is shown as `~Nd` from 48 h.
- E8, F1, F2: SessionStart prints `session=<id>` and `role=unknown (set GHORC_ROLE)`, alerts first, cut at 299
  characters with `+more: run ctx`; removes ctx files and tmp state older than 7 days.
- F3, F4, F6, F7, F8, F9: watchdog is one per project root and scans only that project's transcript directory
  (`--transcript-dir`, `--project-root`); JSON pid file with version, heartbeat file, SessionStart restarts a dead,
  stale or old-version watchdog; stop alarm on first sight; growth streak decays instead of resetting; `--notify` is
  an argv array without a shell (`cmd /c script.cmd` for scripts); per-session, per-project alert offsets.
- E1, G2, I3: docs (README: hooks, scripts, config, troubleshooting, development) follow the code above.
- B1, B2a: handoff has an explicit step: after READY the old lead sends `ACTIVATE <handoff_id>` as its last action; the
  candidate refuses a different id.
- B3, B4, B5: STATE.md has mandatory `in_flight`, `unanswered_owner_messages`, `head` and `seq`; the candidate
  re-reads STATE at activation and refuses if `head` moved without a note.
- B8: READY deadline polled every 60 s up to `handoff.readyTimeoutMin` (default 10, in the template and the
  validator), then report and keep leading.
- C1: reviewers may mark findings `UNREPRODUCED` (file:line, reasoning); they count at P0/P1 only with a stated reason.
- C2, C11, E3: orc rule for a model override when implementer and reviewer models are equal; the final full runs on the
  merge SHA and the report quotes it; rule 11 reads the session id from SessionStart or the `#id` segment.
- C8: media role gets Grep and greps the pdftotext output before reading it.
- D4: `.claude/ghorc-out/` is the artifact dir in the brief skill and every role prompt.
- H1: consult role secrets rule with a pre-send grep of the question file.
- Review fixes: SessionStart kills no stale watchdog pid (it may be a foreign process); a watchdog exits when the
  pid file names another pid. Heavy matching also sees through shell wrappers (`bash -c`, `cmd /c`,
  `powershell -Command`), `$(...)`, backticks, `&`, parentheses, braces and npm global options; `claude --print` is
  an agent start; the lead may start agents with an invalid config. read-guard starts a new count for a file whose
  mtime or size changed; heap snapshots are not screenshots. `handoff.readyTimeoutMin` is in the template.
- Skill, template and README sentences made current: `ctx.cjs --session`, global `pct` and `--project`, `heavy` item,
  heavy guard for workers, subagent denies.

## 0.3.1
- Follow-up: statusline git timeout overridable (`GHORC_GIT_TIMEOUT_MS`, tests deterministic); reset shown as `~Nh` or `~Nm`; verified live rate_limits/effort shape documented; test uses plain `node --test`.
- Root: one rule in `scripts/lib/root.cjs` (`CLAUDE_PROJECT_DIR`, else git common root, else cwd) used by config, setup, statusline and ctx; setup now finds and writes the config at the main root from a worktree.
- setup: new check item `statusLineStale` (statusLine points to an older plugin cache version than the running one).
- read-guard: `leadNoMedia` no longer treats `GHORC_ROLE=worker` sessions as the lead.
- read-guard: PDF/image extension checks are case-insensitive on every OS.
- watchdog: size alerts persist in `<tmp>/ghorc/watchdog-state.json`; a restart does not repeat them, re-alert after growth of `warnMiB`/2 or a level rise.
- statusline writer and `ctx.cjs` reader now agree on the root (the writer ignored `CLAUDE_PROJECT_DIR` before).
- Docs: heavy-check-guard header says `Bash|PowerShell`; statusline `--help` shows the real separator.

## 0.3.0
- All user-facing text, comments and tests translated to English; skill triggers are English only.
- session-start autostarts the transcript watchdog for lead sessions (config `watchdog.*`, pid lock, `--notify-file`, alerts shown by `ctx.cjs`).
- New skill `/ghorc:setup` and `scripts/setup.cjs` (check and apply the recommended setup).
- session-start reminds about a missing `<!-- ghorc -->` section in CLAUDE.md; README gains "Daily use" and "With and without herdr"; `/ghorc:handoff` prints a fallback without herdr.
- statusline saves a raw stdin sample once to `<tmp>/ghorc/statusline-sample.json`.
- Names are namespaced everywhere: `/ghorc:*`, `ghorc:<role>`.

## 0.2.0
- statusline: subscription-oriented line (model, effort, ctx with autocompact marker, 5h/7d rate limits, role, git branch, session), colors, no cost; opt-in raw dump via GHORC_STATUSLINE_DUMP; ctx file gains effort and rate_limits keys (additive).

## 0.1.2
- review rounds 1-2 fixes.
