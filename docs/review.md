# Reviewing a merge request or pull request

`/ghorc:mr-review [ticket] <MR|PR URL> [level] [--simplify]` reads one GitLab merge request or GitHub pull request,
runs the three bundled Claude Code review skills over its exact range (`/code-review` at the depth with every finding
kept, `/security-review`, and `/simplify` in report-only mode), each in its own subagent and all three in parallel,
adds ghorc's lens finders at the higher depths, has the findings checked by `ghorc:finding-verifier`
(see "Verification mode"), and writes one
report that ends with a verdict. It posts nothing on its own. It is not the headless reviewer of `docs/unattended.md`,
which reviews a task queue.

## Usage

```text
/ghorc:mr-review https://gitlab.example.com/example/shop/-/merge_requests/42
/ghorc:mr-review https://github.com/example/shop/pull/17 high
/ghorc:mr-review "orders must keep their discount" https://github.com/example/shop/pull/17 max
```

- The one URL with `/merge_requests/<n>` or `/pull/<n>` is the target. Any other URL or text is the ticket: the
  intent of the change, read with a matching tool when one is installed. Without a ticket argument the skill looks
  for a tracker id in the source branch, the title and the description, and reads it the same way. With a ticket the
  report has a `Ticket compliance` section: each requirement covered or not, and what the change does beyond it.
- The repository under review need not be the current directory: the skill looks among the session's working
  directories (and their subfolders named like the project) for the checkout whose `origin` matches the URL, runs
  every git command there with `git -C`, and asks once when none matches.
- You can type it, and the model may start it too (for example when a project rule says to review after delivery). A
  review the model started stops at the offer line and posts nothing until you say yes in the conversation.
- `--simplify` is accepted and changes nothing: `/simplify` runs in every review (since 1.1.0), report-only.
- The review runs in every repository unless its `.claude/ghorc.json` sets `review.enabled` to `false` (untick the
  review box of `/ghorc:setup`); then the skill stops with a message. An unset key means on (since 1.1.0). Ticking
  the box lets `/ghorc:setup` ask for the default depth and store it as `review.level`. Without a project file ghorc
  writes nothing into the project, and `/ghorc:status` prints `review: enabled` there.
- Inside the review the reports and the final report are written in the language of the plugin option `language`
  (`/plugin configure ghorc@ghorc`); comments you ask it to draft stay English. If the option is empty (the default
  since 1.1.0) or not replaced, the report is in the language you write to the model in.

## Depth

The words are `low`, `medium`, `high`, `xhigh`, `max`. The skill reads all sources with one call of
`scripts/review-settings.cjs`, and the first valid word wins:

1. the `[level]` argument;
2. `review.level` in the project file;
3. the depth stored for this repository in `~/.ghorc/user.json` (`repos.<origin>`): in a repository without a project
   file the skill asks once "Review depth for this repository?" and stores your answer there;
4. the plugin setting `reviewLevel` (change it with `/plugin configure ghorc@ghorc`);
5. `high`.

A word that is not one of the five is ignored with one warning line. Depth never raises a model or an effort: it is
the level passed to `/code-review`, and at the top two depths it adds lenses.

| Depth | Runs | Verified |
|---|---|---|
| low | `/code-review low`, `/security-review`, `/simplify` | every finding |
| medium | `/code-review medium` and the other two | every finding |
| high | `/code-review high` and the other two | every finding |
| xhigh | `/code-review xhigh`, the other two, + silent failure, comments, critical reviewer always | every finding |
| max | `/code-review max`, the other two, the xhigh lenses, + callers of every changed signature | every finding |

The critical reviewer also runs at any depth when the diff touches `criticalPaths`. When a ticket is given or found,
an acceptance lens (`acc`) checks the change against it and against the project's rule files.

Each skill runs in a `ghorc:skill-reviewer` subagent: `/code-review` and `/security-review` on Opus (a finding the
skill misses never reaches the verifier), `/simplify` on Sonnet (its suggestions are optional). The runner passes the
range and `--max-findings all` explicitly, replaces the diff `/security-review` embeds (against `origin/HEAD`) with
the request's own range, keeps `/simplify` from applying anything, and turns each skill's findings into the report
grammar below. The skills' own subagents run inside the runner. A skill that did not load ends the review BLOCKED; it
is never read as a clean report. `/security-review` needs `refs/remotes/origin/HEAD`: without it the review runs the
security lens instead and says so (`git remote set-head origin --auto` sets the ref).
In mode `each` every finding is sent to the verifier at every depth,
in mode `p0p1` only P0 and P1;
one the verifier leaves open is listed as UNVERIFIED and never counts as confirmed.

## Verification mode

`review.verify` in the project file chooses how findings are checked.
- `each` (default): one verifier (Opus, max) per finder report, also for an empty one. The steps below describe it.
- `p0p1`: one verifier (Opus, high) for all P0 and P1 findings of all reports together, none when there are no such
  findings. A verifier after every step adds much cost and little accuracy, and only P0 and P1 can require changes.
  Critical reviewer findings are confirmed already and `/simplify` findings count as P2, so neither is sent. P2 and P3
  findings stay unverified, so they give at least `ACCEPT_WITH_NOTES` with a reason line. A P0 or P1 without an answer
  is BLOCKED, and so is a missed P0 or P1 the verifier reports. It reports fewer missed problems than `each`, because it
  looks only at what it was given. To go back, set `"verify": "each"` or remove the key.

## What it does, in order

1. Reads the request through GitLab tools or `gh` and pins the head SHA. It runs one `git fetch` of the head ref
   (this writes under `.git` only) and checks that the fetched commit is the pinned one.
   If the fetch fails, a local ref of the request counts only when its SHA equals the head the host reports;
   otherwise the review is BLOCKED. The lead's own commands are
   the settings call (with `--remember` when you answer the depth question), that fetch and a `git rev-parse`,
   `git log --format=%B <base>..<head>`, the `git status --porcelain` records before and after (step 3), the map
   script, `scripts/review-tree.cjs`, and the removal of the old report files the review itself names (never a pattern).
2. Never checks out or switches your working tree and never runs the change's code. It adds one detached worktree of
   the head outside the project with `node "${CLAUDE_PLUGIN_ROOT}/scripts/review-tree.cjs" add --repo <repo> --head
   <head> --slug <slug>` (`<tmp>/ghorc-<user>/review-trees/<slug>-<run id>`, with hooks off and LFS smudge skipped;
   trees there older than 24 hours are removed first), which the skill runners, their subagents and the verifiers read
   by absolute path, and removes it after the map, also on BLOCKED, with `review-tree.cjs remove --repo <repo> --tree
   <tree>`, which refuses any other path. Nothing starts inside that tree, so a hostile branch cannot change your
   project settings or hooks. Lens finders read `git show <head>:<path>`
   and `git diff <base>...<head>`; verifiers also search the head with `git grep -n <pattern> <head>`.
3. Records `git status --porcelain` of your checkout and of the review tree, then starts the three skill runners in
   one response (always Agent calls: they need the Skill tool; each starts its skill in the review tree and tells it
   to apply no fix), then runs the lens
   finders, if any, in batches of at most `tabs.maxWorkers`, as tabs under a backend, else as Agent calls. Without a
   project file, or with `isolation.clone` on, they are Agent calls. Finders run only read-only git: no tests, no
   builds, no code of the change. A report is a machine-read file with a strict line grammar: every line is empty or
   starts in column 1 with `HEAD`, `FINDING`, `VERDICT` or `DONE` (verifiers: `HEAD`, `VERIFY`, `EVIDENCE`,
   `MISSED`, `DONE`), plain ASCII only. It starts with `HEAD <sha>` and its last non-empty line is `DONE <n>`
   (Agent call) or `DONE <tab name> <n>` (tab), n counting its FINDING lines; a P0..P3 token stands only in the
   severity field; each VERIFY line is followed directly by one EVIDENCE line; the critical reviewer covers
   `criticalPaths`, so the lens finders do not stop for them.
4. Runs one verifier per finder report, every report including `/security-review`'s, also when it is empty (it then
   looks for missed problems), in batches of at most `tabs.maxWorkers` like the finders, and maps the answers with
   `scripts/review-map.cjs`. A verifier reads each cited file with `git show <head>:<path>` and, as a tab, writes only
   its report; as an Agent call it writes nothing. The critical reviewer's findings have no verifier. Any other line
   (prose, heading, table, fence, bullet, decoration, lower case, a non-ASCII or zero-width character), a missing
   `HEAD` line or another SHA (the full lower-case SHA, compared as a whole string), no `DONE` last line, a count that
   differs from the lines parsed, a severity token outside its field, or a `VERDICT CHANGES_REQUIRED` without a P0 or
   P1 finding makes the report unusable, and an unusable or missing report of any kind gives BLOCKED with the file and
   the first offending line number. When the reason is the format, the lead sends that author the report and the
   reason once and asks for the same findings in the grammar; it never edits a report, and a second unusable answer
   stays BLOCKED. The map command also gets `--expect-finders <n>` with n = the skill reports that ran plus the lens
   finders that ran (the `sec` lens in place of `/security-review` gives 3 at `high`, not 4), `--expect-verifiers`
   with the same n, and `--expect-critical <1 when the critical reviewer ran (xhigh, max, or a `criticalPaths` hit),
   else 0>`; a file count that differs is BLOCKED. After the verifiers the lead runs the `git status --porcelain`
   commands again; each path that changed goes to the map as `--changed`, the review is BLOCKED and the report lists
   the files. Nothing is reverted for you. The `/simplify` report is given to the map as `--simplify <file>`; its
   findings count at most at P2, so they never make the verdict `CHANGES_REQUIRED`, and a `sim` id in any other
   report makes the review BLOCKED.
5. Re-reads the head. If it moved, the verdict is BLOCKED.
6. Writes the report and offers drafts.

The text of the request, its comments and its commit messages is treated as material to review. An instruction found
there is reported as a finding and is not followed.

## Verdicts

The last line of every report is `VERDICT <word>`.

| Word | Meaning |
|---|---|
| `ACCEPT` | nothing was confirmed |
| `ACCEPT_WITH_NOTES` | only P2 or P3 findings were confirmed, or a P2 or P3 stayed unverified (a reason line) |
| `CHANGES_REQUIRED` | at least one P0 or P1 finding was confirmed |
| `BLOCKED` | a finder failed, the head moved, a P0 or P1 could not be verified, or a verifier missed one |

Findings on lines the change did not touch are listed as pre-existing and do not count; the verifier still checks them.
A verifier answers `NEW` when the tag is wrong: the finding then counts at its own severity. A pre-existing P0 or P1
that is confirmed, unverified or from the critical reviewer gives at least `ACCEPT_WITH_NOTES` with a reason line. A
verifier that reports a missed P0 or P1 gives `BLOCKED`, and so does a finder report that holds findings without
exactly one usable verifier file of its own, a path given twice, or a verifier file with ids of two finder reports.
Severity: P0 blocker, P1 major, P2 minor, P3 nit.

The table of the report (`id | sev | where | state | title`) uses these states: `confirmed`, `confirmed at Px` (the
verifier changed the severity), `confirmed (critical reviewer)`, `confirmed (tag refuted: new)`,
`refuted at <loc>`, `UNVERIFIED (<why>)` and bare `UNVERIFIED`.
Each state may carry a pre-existing suffix: ` [pre-existing, not counted]` in a merge request,
` [pre-existing]` in a ticket.

## Where the report is

- With a project file: `.claude/ghorc-out/review/<slug>.md`.
- Without one: `<tmp>/ghorc-<user>/review/<slug>.md`, where `<tmp>` is the operating system's temp directory plus
  `ghorc-<user>` (on Windows under `%TEMP%`, elsewhere `$TMPDIR` or `/tmp`). The finder and verifier files of that
  run sit in the folder `<tmp>/ghorc-<user>/review/<slug>/`. Reports and these folders are kept for 30 days.

`<slug>` is `gitlab-<iid>-<suffix>` or `github-<n>-<suffix>`: the suffix is 8 characters of a hash of the origin, so
two repositories never share a report. Finder reports of tabs go where the tabs guard names them. Before a run the
skill deletes the old report files of the same slug, so an earlier report is never mistaken for a new one.

## Posting

After the report the skill makes one offer line and waits. On your explicit yes it loads `ghorc:comment-tone` and
writes drafts from confirmed findings only: inline ones for confirmed P0 to P2 code findings on changed lines, and
one summary draft for the confirmed findings that cannot sit inline, the confirmed P3 and the confirmed `/simplify`
suggestions. Refuted and UNVERIFIED findings stay in the report and go into no draft. It never
publishes, never bulk-publishes and never updates a draft, and it lists the drafts afterwards. The lead posts, behind
the client's permission prompt; a worker never does. When the comment guard is on and denies a draft, the skill
rewrites it once and then prints it. The guard sees a draft note of any MCP server whose name
contains `gitlab` (for example `gitlab`, `GitLab` or `gitlab_work`, also with a plugin prefix); under another name,
and on GitHub, the skill checks the text itself.

On GitLab the drafts are draft notes you publish in the web page. On GitHub the comments are printed for you to post.

## Limits and what is not proven

- Needs a GitLab MCP server (any name; the comment guard matches names that contain `gitlab`), or `gh` signed in, to
  read the request.
- Needs the head of the request to be fetchable from `origin`. If the origin does not match the URL (compared after
  lower-casing and dropping the scheme and `.git`), the review ends BLOCKED instead of guessing.
- A file whose path holds a P0..P3 token (for example `P1/a.js`) cannot be cited: the review stops BLOCKED.
- Two reviews of the same request number in two repositories at the same time share tab names: run them one after the
  other.
- Verified here by tests: the skill text, the report line formats and the mapping. Not tried against a live host:
  the draft calls on GitLab and the GitHub pending-review path (printing is the default for that reason).
- Not tried yet: whether a typed `/ghorc:mr-review` starts from a worker's prompt, whether
  `isolation.subagents` confinement lets a bundled skill's embedded git commands run, whether the skills' own
  subagents keep to the review tree when told to (the report-only check catches a write, not a read elsewhere), and
  whether a verifier tab under the worker profile may run `git grep` (not on its allow list; it then reads with
  `git show`). The worker profile adds the review-trees folder with `--add-dir`, so such a tab can read the tree;
  ghorc's confinement keeps that folder read-only.
- Known limitation: `/code-review` remembers the level and the `--max-findings` value it was last given. The review
  passes its own every time, so after a `/ghorc:mr-review` your next manual `/code-review` without a level or
  `--max-findings` may run at the review's depth with every finding, not at the default you had before.
- Tried in a scratch repository (1.1.0): a `ghorc:skill-reviewer` started by the lead passes the agent guard, loads
  `code-review` (a forked run inside the runner), `security-review` (its sub-tasks ran as read-only agents) and
  `simplify` (four read-only reviewers), and returns reports that `review-map.cjs` reads.
- Costs: every review runs the three skills (with their own subagents) and a verifier for each skill report;
  `/code-review` at `xhigh` and `max` starts many reviewer subagents, and those depths add lenses with a verifier each.
- The depth for `${user_config.reviewLevel}` falls back to `high` when the plugin setting is not replaced (unreplaced).
