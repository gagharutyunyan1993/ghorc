# Stage 8: Deliver

Goal: push the reviewed commits and open the request, only after the owner has said yes to exactly this.

## Refuse first
- `unattended.enabled` is true: do not run Deliver; report that the ticket is ready and stop.
- No project file or no recorded `reviewedSha`: go back to Review.

## Pre-check
1. `ticket.cjs stage <slug> deliver`. Small ticket: it refuses unless the branch that
   `reviewed` recorded is checked out and its tip is `reviewedSha`; a detached HEAD is refused (`--repo <dir>` when the
   ticket branch is in another worktree). After a docs commit of Update run `ticket.cjs reviewed <slug> <HEAD>` first;
   a product commit goes back to Review.
2. Check that `git rev-parse HEAD` equals `reviewedSha`. If not, `git diff --stat <reviewedSha>..HEAD` shows what is
   unreviewed: a product file means back to Review on that diff; a document file is fine only if Update recorded it
   (then commit it and record the new HEAD with `ticket.cjs reviewed`).
3. Working tree clean; no commit on the branch touches a file outside the ticket's `Files:` lists.

## Draft
- Branch: `node "${CLAUDE_PLUGIN_ROOT}/scripts/ticket.cjs" branch <slug> --id <ticket id>`. The result follows
  `project.branchPattern`; an empty token drops its separator. If the author prefix is empty and the pattern needs
  one, ask the owner once (the prefix is stored per user, not in the project).
- Commit messages were written per wave in stage 5. They follow Conventional Commits style in `project.commitLanguage`,
  with the ticket id as the scope when the profile says so. A body says why, not how, and does not mention the
  pipeline, stages, agents or artifacts. Show them; they are not rewritten after Review.
- Request title and body from `project.mrTemplate` when it is set (read the file and fill its sections), else a short
  summary, what was verified, and anything the reviewer should look at. Same rule on mentions.
- A scout may draft the texts; you read and fix them.

## Approval
Show the owner: the branch name, the file list (`git diff --stat <base>...HEAD`), the commit messages and the
request text. Ask for a yes to push and open the request, and stop. Silence is not approval, and neither is an
earlier gate. On a clear yes,
`node "${CLAUDE_PLUGIN_ROOT}/scripts/ticket.cjs" authority record <slug> "<the owner's words>"`, then cite that text
before each of these steps.

## Do
1. You are on the ticket branch from stage 5, which was created from `project.baseBranch` (or the default branch).
2. Push with upstream. Never force. If a hook rejects the push, fix the cause in a new commit, send it back through
   Review (`reviewed`), and ask again; never amend or skip hooks.
3. Open the request against the base branch with the host tool or the host's command line client that is installed;
   the lead does this, not `ghorc:release`. If none is installed, give the owner the exact text and the branch.
4. Report the branch, the commit SHA and the link in the form of one inline link, then stop.

Comments or ticket updates you want to post afterwards are new actions: draft them under `ghorc:comment-tone`, show
them, and post only on the owner's yes.
