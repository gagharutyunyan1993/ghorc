# Leak response

What to do when text that should not be public has been pushed to a public remote. The leak guard
(`scripts/check-public.cjs`) tries to stop this before the push; this page is for the day it did not. Everything here is
ordered: do the steps in turn, and write down the time of each one.

The guard is a git `pre-push` hook plus a CI pattern pass. `git push --no-verify` skips the hook, a clone or an
unattended run that uses another `core.hooksPath` never runs it, and the CI pattern pass looks for shapes, not for the
private terms. So a leak can still get through, and the steps below assume that it did.

## The steps

1. **Stop pushes.** Pause every push, release and merge to the affected repository, and tell whoever else can push. Do
   not delete the branch yet: you need the commit ids in step 2.
2. **Find out what is public.** List the commits, branches, tags and releases that hold the text. Check whether a
   release or a published package contains it (a release asset and a plugin cache keep their own copy). Check the open
   pull requests, because their refs hold the text too. Record the first and the last commit that carry it.
3. **Rewrite the history.** The owner of the repository removes the text from the branch history and force-pushes the
   result. Force push is the owner's step, not an agent's. Replace or drop only what is needed, so that the rest of the
   history keeps its commit ids as far as possible. Delete the tags and the releases that point at the old commits.
   Then, in every clone: run `git fetch --prune` (a stale remote-tracking ref keeps the old commits reachable), and
   delete the guard's state file `$(git rev-parse --git-common-dir)/ghorc-check-public.seen`, which lists commits
   it scanned clean (in a linked worktree `.git` is a file, so the path is not `.git/...`). Run
   `node scripts/check-public.cjs --baseline <remote>` again only when the remote holds nothing but the cleaned history.
4. **Ask the host to drop its cached copies.** A force push does not remove old commits that pull-request refs or
   cached views still reach. Ask the support of the code host to run its garbage collection and to remove the cached
   pull-request refs, and give them the commit ids from step 2.
5. **Ship a patch release.** A plugin cache and every clone keep the old text until a new version replaces it, so
   publish a patch release from the cleaned history and tell the users to update.
6. **Treat the term as burned.** Whatever was exposed stays exposed: copies, forks and mirrors may exist. If it is a
   credential, rotate it now. If it is text that belongs to an organisation, tell that organisation's security contact
   in the way its policy asks, and do it the same day. Do not keep using the exposed name, host or path in new text.
7. **Teach the guard.** Add the shape of the leak to `tests/check-public.test.cjs` as a synthetic fixture (a made-up
   word of the same shape, never the real text) and, if the pattern pass could have caught it, widen that pass. Add the
   real term to your private denylist. Then run `node scripts/check-public.cjs --preflight` and the full tests before
   the next push.

## A false positive, and what the guard cannot do

When the guard blocks a push for a line that is not a leak, do not skip the hook. Add a rule to `allowlist.txt`,
which sits next to your denylist (`GHORC_DENYLIST_FILE` moves both). One rule per line, `#` starts a comment:

- `allow <path|prefix/> <N>`: denylist entry N is a false positive in that file or directory.
- `binary <path|prefix/>`: a binary file at that path may be pushed.
- `identity <email|@domain>`: when any is given, every author and committer e-mail has to match one.
- `peruser <path>`: this exact path may be a per-user file such as `STATE.md`.

`node scripts/check-public.cjs --help` lists the same kinds. A `re:` entry in the denylist is run as written, so a
pattern with nested repetition can hang a push; keep those patterns simple. The guard prints a path or a branch name
that holds a term as `changed path #N` or `ref #N`; `--show` prints it, on your own machine only.

## Keep out of the record

The runbook, the issue, the pull request, the commit message and the changelog say what kind of text leaked and when,
never the text itself. Do not paste the denylist, a matched line or a real term into any of them, and do not write the
leaked text into a test.
