<!-- ghorc -->
## Orchestration (ghorc)

The `ghorc` plugin provides roles, skills and hooks. Project settings live in `.claude/ghorc.json`. At the start of a
session the lead loads the `ghorc:lead` skill; `/ghorc:status` shows role, guards and the denial log. `GHORC_ROLE` is
optional: a plain main session is the lead.

### Roles
| Role | Model / effort | Purpose |
|---|---|---|
| `ghorc:implementer` | sonnet / medium (money, recovery - high; migrations, performance - opus / medium) | code, tests, documents from a brief |
| `ghorc:reviewer` | sonnet / medium | ordinary diff review |
| `ghorc:reviewer-critical` | opus / high (fable / medium on Opus work) | critical review, final verdict of a critical package |
| `ghorc:scout` | sonnet / low | facts with `file:line` written to a file |
| `ghorc:integrator` | sonnet / medium | merge conflicts, red checks |
| `ghorc:release` | sonnet / medium | release, only on the owner's word |
| `ghorc:consult` | sonnet / low | consultations with external models |
| `ghorc:media` | sonnet / low | the only role for PDFs and images |
| `ghorc:log-reader` | haiku / medium | failing cases from test output and logs |
| `ghorc:finding-verifier` | opus / max | checks one review finding against the code at a head SHA, read-only |
| `ghorc:skill-reviewer` | opus / high | runs one bundled review skill on a pinned range for a review, report only |

### Project checks
- fast: `<command>` (run by agents and the lead)
- full: `<command>` (one at a time, lead only, in the background, after fast)
- A bare test runner and full are forbidden for agents.

### Critical areas
`<money, contracts, policy, hooks: paths and invariants>`. Edits here go to `ghorc:reviewer-critical`.

### Lead rules
- The lead is started explicitly: `--model opus --effort medium`. On every Agent call pass `model` and `effort` explicitly
  from the Routing table in skill `ghorc:lead`; do not rely on frontmatter or global settings.
- The lead does not read PDFs and images (role `ghorc:media`), does not read logs (role `ghorc:log-reader`) transcripts or long files whole (a scout reads those), does
  not write package code, does not run checks synchronously, does not poll agents.
- Small things (at most 2 commands, output at most 100 lines) - do them yourself; the rest goes to agents, large output
  to a file.
- Context thresholds (`node "<plugin>/scripts/ctx.cjs" --session <id>`, id from SessionStart or the `#id` status
  segment): 120K - refresh STATE; 140K - prepare the handoff, take no new package; 150K - handoff mode, skill
  `ghorc:handoff`.
- A brief is written with skill `ghorc:brief`; an ordinary one is at most 500 words. An agent report is at most 25 lines
  (review at most 30), large output to a file.
- Review: at most 2 fix rounds, then a cheap closure check; a second CHANGES_REQUIRED means the lead changes the task
  statement.
- Inside a terminal backend (hc or herdr; `node scripts/backend.cjs` tells which) every package, review and the integrator run as a tab with a report file; an Agent call only for
  scouting up to about 5 minutes and for memory. Tab workers do not reach the ledger.
- Limit: `capacity.agents` when the capacity guard is enabled, else the lead plus 2 workers in total; one heavy check
  per machine. The heavy guard also applies to `GHORC_ROLE=worker`; subagents may not run `claude -p`,
  `herdr agent start|prompt|send-keys`, `herdr pane run|send-keys|send-text` or `hc run|exec|keys|interrupt`.
- Reports, scratch and large output go to `.claude/ghorc-out/` (git-excluded by setup).
- State lives in `STATE.md` (40-80 lines); it is the source of truth, not the conversation.

## Project
`ghorc-demo` is a dependency-free Node project used to try the ghorc plugin: `src/slugify.js` and its tests.
Fast check is `npm test`; the full check `npm run test:full` includes a 3-second stand-in for a heavy suite.
