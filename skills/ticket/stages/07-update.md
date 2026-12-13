# Stage 7: Update

Goal: the documents, rule files and comments next to the change say what the code now does. Docs only.

## Steps
1. `ticket.cjs stage <slug> update`.
2. List the documents to check: the `Docs` and `Rule files` sections of the profile, plus any file the diff names in a
   comment or an example. `node "${CLAUDE_PLUGIN_ROOT}/scripts/ticket.cjs" docs-delta <slug>` shows commits since
   `reviewedSha` that touched those documents; read it before editing.
3. One `ghorc:scout` (sonnet, medium) compares the diff with each document and returns a table: document, line, what
   the diff changes, stale or ok, evidence. It does not edit. Light: skip when the diff touches nothing the documents
   mention, and say so in one line.
4. You judge each row. Accept a change when the diff altered a documented behaviour, command, option or default.
   Reject a change when the behaviour is untouched or the text is about something else. Sections that list known gaps
   are in scope: remove an entry the diff closed, add one the diff leaves open.
5. Apply the accepted edits yourself (small, and docs are not product code). Keep a list inside
   `review.md`: file, what changed, why. Product files are not touched here; if the scout shows a code comment that is
   now wrong, make it a fix task and send it back through Review.
6. Commits that change only documents do not move `reviewedSha`. Anything else does and needs Review again.
   Small ticket: Deliver requires HEAD to be `reviewedSha`, so after committing the documents run
   `ticket.cjs reviewed <slug> <new HEAD>` (add `--repo <dir>` when the ticket branch is in another worktree).

Do not write a new document unless the profile asks for one. Do not describe the pipeline in the project's docs.
