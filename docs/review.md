# Reviewing a merge request or pull request

`/ghorc:mr-review [ticket] <MR|PR URL> [level] [--simplify]` reads one GitLab merge request or GitHub pull request,
sends lens finders over the change, has every finding checked by `ghorc:finding-verifier`, and writes one report that
ends with a verdict. It posts nothing on its own. It is not the headless reviewer of `docs/unattended.md`, which
reviews a task queue.

## Usage

```text
/ghorc:mr-review https://gitlab.example.com/example/shop/-/merge_requests/42
/ghorc:mr-review https://github.com/example/shop/pull/17 high
/ghorc:mr-review "orders must keep their discount" https://github.com/example/shop/pull/17 max
```

- The one URL with `/merge_requests/<n>` or `/pull/<n>` is the target. Any other URL or text is the ticket: the
  intent of the change, read with a matching tool when one is installed.
- You can type it, and the model may start it too (for example when a project rule says to review after delivery). A
  review the model started stops at the offer line and posts nothing until you say yes in the conversation.
- `--simplify` is accepted for later. The built-in finder layer is not part of this release, so the flag only adds the
  line `built-in layer not available, ran lens pass only`.
- A project that has a `.claude/ghorc.json` must have `review.enabled` set to `true`: tick the review box of
  `/ghorc:setup` (`/ghorc:setup` then asks for the default depth and stores it as `review.level`). Until then the
  skill stops with a message. A repository without a project file may always run it; ghorc then writes nothing into
  the project, and `/ghorc:status` prints `review: enabled` there.
- Inside the review the reports and the final report are written in the language of the plugin option `language`
  (`/plugin configure ghorc@ghorc`); comments you ask it to draft stay English. If the option is empty or not
  replaced, the language is English.

## Depth

The words are `low`, `medium`, `high`, `xhigh`, `max`. The skill reads all sources with one call of
`scripts/review-settings.cjs`, and the first valid word wins:

1. the `[level]` argument;
2. `review.level` in the project file;
3. the depth stored for this repository in `~/.ghorc/user.json` (`repos.<origin>`): in a repository without a project
   file the skill asks once "Review depth for this repository?" and stores your answer there;
4. the plugin setting `reviewLevel` (change it with `/plugin configure ghorc@ghorc`);
5. `high`.

A word that is not one of the five is ignored with one warning line. Depth never raises a model or an effort: it
adds lenses and widens what is verified.

| Depth | Lenses run | Verified |
|---|---|---|
| low | correctness | every finding |
| medium | + security | every finding |
| high | + silent failure, + type design when the diff defines types | every finding |
| xhigh | + comments and docs, + the critical reviewer always | every finding |
| max | + callers of every changed signature | every finding |

The critical reviewer also runs at any depth when the diff touches `criticalPaths`.
Every finding is sent to the verifier at every depth;
one the verifier leaves open is listed as UNVERIFIED and never counts as confirmed.

## What it does, in order

1. Reads the request through GitLab tools or `gh` and pins the head SHA. It runs one `git fetch` of the head ref
   (this writes under `.git` only) and checks that the fetched commit is the pinned one.
   If the fetch fails, a local ref of the request counts only when its SHA equals the head the host reports;
   otherwise the review is BLOCKED. The lead's own commands are
   the settings call (with `--remember` when you answer the depth question), that fetch and a `git rev-parse`,
   `git log --format=%B <base>..<head>`, `git status --short` before and after (it must not change), the map
   script, and the removal of the old report files the review itself names (never a pattern).
2. Never checks the branch out and never runs its code. Finders read `git show <head>:<path>` and
   `git diff <base>...<head>`, so a hostile branch cannot change your project settings or hooks.
3. Runs the finders in batches of at most `tabs.maxWorkers`, as tabs under a backend, else as Agent calls. Without a
   project file, or with `isolation.clone` on, they are Agent calls. Finders run only read-only git: no tests, no
   builds, no code of the change. A report is a machine-read file with a strict line grammar: every line is empty or
   starts in column 1 with `HEAD`, `FINDING`, `VERDICT` or `DONE` (verifiers: `HEAD`, `VERIFY`, `EVIDENCE`,
   `MISSED`, `DONE`), plain ASCII only. It starts with `HEAD <sha>` and its last non-empty line is `DONE <n>`
   (Agent call) or `DONE <tab name> <n>` (tab), n counting its FINDING lines; a P0..P3 token stands only in the
   severity field; each VERIFY line is followed directly by one EVIDENCE line; the critical reviewer covers
   `criticalPaths`, so the lens finders do not stop for them.
4. Runs one verifier per finder report, in batches of at most `tabs.maxWorkers` like the finders, and maps the
   answers with `scripts/review-map.cjs`. A verifier reads each cited file with `git show <head>:<path>` and, as a
   tab, writes only its report; as an Agent call it writes nothing. The critical reviewer's findings have no verifier.
   Any other line (prose, heading, table, fence, bullet, decoration, lower case, a non-ASCII or zero-width character),
   a missing `HEAD` line or another SHA (the full lower-case SHA, compared as a whole string), no `DONE` last
   line, a count that differs from the lines parsed, a severity token outside its field, or a
   `VERDICT CHANGES_REQUIRED` without a P0 or P1 finding makes the report unusable, and an unusable or missing
   report of any kind gives BLOCKED with the file and the first offending line number. When
   the reason is the format, the lead sends that author the report and the reason once and asks for the same findings
   in the grammar; it never edits a report, and a second unusable answer stays BLOCKED. The map command also gets
   `--expect-finders <the lens finders that ran; typ counts only when it ran>` and `--expect-critical <1 when the
   critical reviewer ran (xhigh, max, or a `criticalPaths` hit), else 0>`; a file count that differs is BLOCKED.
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
writes drafts: inline ones for confirmed P0 to P2 findings on changed lines, one summary draft for the rest. It never
publishes, never bulk-publishes and never updates a draft, and it lists the drafts afterwards. The lead posts, behind
the client's permission prompt; a worker never does. When the comment guard is on and denies a draft, the skill
rewrites it once and then prints it. The guard sees a draft note only when the GitLab MCP server is named `gitlab`;
under another name, and on GitHub, the skill checks the text itself.

On GitLab the drafts are draft notes you publish in the web page. On GitHub the comments are printed for you to post.

## Limits and what is not proven

- Needs a GitLab MCP server (any name; the comment guard matches only `gitlab`), or `gh` signed in, to read the request.
- Needs the head of the request to be fetchable from `origin`. If the origin does not match the URL (compared after
  lower-casing and dropping the scheme and `.git`), the review ends BLOCKED instead of guessing.
- A file whose path holds a P0..P3 token (for example `P1/a.js`) cannot be cited: the review stops BLOCKED.
- Two reviews of the same request number in two repositories at the same time share tab names: run them one after the
  other.
- Verified here by tests: the skill text, the report line formats and the mapping. Not tried against a live host:
  the draft calls on GitLab and the GitHub pending-review path (printing is the default for that reason).
- Not tried yet: whether a typed `/ghorc:mr-review` starts from a worker's prompt, and the built-in finder layer.
- Costs: a review runs one finder per lens plus one verifier per finder report; higher depths run more of them.
- The depth for `${user_config.reviewLevel}` falls back to `high` when the plugin setting is not replaced (unreplaced).
