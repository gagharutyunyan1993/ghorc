# Features

What each shipped feature does, which key controls it, what the default is and how to turn it off. The keys live in
`.claude/ghorc.json` of the project ([configuration.md](configuration.md)); `/ghorc:setup` writes them when you answer
its questions, and `/ghorc:status` shows each shipped feature with its effective value and where the value came from
(project or default; no feature has a user key yet).

## Features screen

The setup item `features` is one checkbox screen with one box per shipped feature. Today there is one box.

| Feature | Key | Default | What it does | Turn it off |
|---|---|---|---|---|
| Decision methods and red-team critic | `methods.enabled` | `true` (on) | The skill `ghorc:methodology-driven-thinking`, `/ghorc:method`, the agents `ghorc:red-team-critic` and `ghorc:evidence-scout`, and the report check of the two agents. | `node scripts/setup.cjs --interview features`, or set `methods.enabled` to `false` in the project file. |

More detail on the `methods` key: [configuration.md](configuration.md#methods). `--apply all` never answers this item.

## Opt-in guards

Each one is a setup item that changes exactly one key, and each is off until you turn it on. `--apply all` skips them.

| Item | Key | Default | What it does | Turn it off |
|---|---|---|---|---|
| `capacity` | `capacity.enabled` | `false` | Asks for an idle reason when the machine has spare capacity; watches the weekly cap. | Set the key to `false`. |
| `heavySlots` | `heavySlots.slots` | `0` (off) | Limits heavy checks per machine. | Set the key to `0`. |
| `pushGuard` | `handoff.pushGuard` | `false` | No candidate lead while in-flight branches are unpushed. | Set the key to `false`. |
| `stickyOnCompact` | `handoff.stickyOnCompact` | `false` | After a compaction the lead hands over at once; binds a session with `GHORC_ROLE=lead` and a roleless session whose terminal proves it is the lead. | Set the key to `false`. |
| `gitGuard` | `git.guard` | `false` | Denies `--no-verify`, force push, a push to a protected branch and `hooksPath` or alias config. | Set the key to `false`. |
| `ciRetry` | `ciRetry.enabled` | `false` | A CI restart beyond the free one needs a written reason; a hard cap stops blind retries. | Set the key to `false`. |

## Governance (0.16.0)

These items do not add a key to `.claude/ghorc.json`. They keep per-user choices in `~/.ghorc/` and in the git
metadata of one clone. Each is a warning item: `--apply all` skips it.

| Item | Where the choice lives | Default | What it does | Turn it off |
|---|---|---|---|---|
| `localFiles` | `.git/info/exclude` of the clone | not set | Asks "Is this a shared repository whose files you do not own?". "yes" adds `.claude/ghorc.json` to `.git/info/exclude`, so the file stays local. "no" is refused in a public repository (the url or pushurl of any remote matches `publicRemotes`, or the root holds the ghorc manifest). A file that git already ignores counts as local. | Delete the line from `.git/info/exclude`. |
| `userPrefs` | `~/.ghorc/user.json`, key `publicRemotes` | not set | The remotes that count as public, each written `host/owner` or `host/owner/repo` (an ssh host alias is written `alias/owner`); an entry matches the https and the ssh form of a remote url, upper or lower case (`[]` is an answer too). The guard and `localFiles` read it. | `echo '[]' \| node scripts/user-prefs.cjs set publicRemotes -`. |
| `denylist` | `~/.ghorc/denylist.txt` | none | Owner-only item (`GHORC_OWNER=1`). It checks that the file exists; it never reads it. | Not a switch: without the file the guard blocks a push to a public remote. |

`node scripts/user-prefs.cjs get publicRemotes` prints the stored answer; `set` takes the JSON on stdin
(`echo '["example.test/org"]' | node scripts/user-prefs.cjs set publicRemotes -`) and prints only how many entries it
stored, never the entries. Free text goes into setup only through `--answers-stdin`; answers that look like a secret
(a URL with credentials, a token, a JWT, `PASSWORD=` and the like, an e-mail address) are refused. The environment variables are listed in
[configuration.md](configuration.md#environment-variables).

### Leak guard

`node scripts/check-public.cjs` checks what a push would publish against your denylist and refuses the push when
something matches. It makes no network call of its own and reads local refs only; in a partial clone git itself may
download the objects a scan needs.

- `--range <a..b>` checks one range; `--baseline <remote>` records what the tracking refs of that remote hold as
  already public (see below); `--preflight` prints `hook: installed|missing` and
  `denylist: present|missing|empty|unparsable`; `--install-hook` writes `.git/hooks/pre-push`; `--ci` prints neither a
  term nor content; `--show` prints the matched term and the name of a path or ref; `--help` lists the flags.
  Without `--show` a path or a branch or tag name that holds a hit is named by number (`changed path #N`,
  `ref #N`), never printed. `GHORC_CHECK_VERBOSE=1` makes the hook print how many commits a push held.
- A foreign pre-push hook or a `core.hooksPath`: `--install-hook` writes the copy only and prints a block to paste at
  the TOP of that hook. The block saves stdin once, runs the guard on it, and gives stdin back, so the rest of the
  hook reads it unchanged; for a hook that is not a shell script it prints a wrapper recipe (`pre-push.local`).
  `--preflight` reports `hook: missing` while the guard call is not the first command of the hook.
- What a scan covers: the added lines of every pushed commit, commit messages, branch and tag names, tag annotations,
  changed paths, author and committer name and e-mail, and binary files that the push adds or changes. A file is binary
  by its new content (a NUL byte in an added line, no UTF-16 mark); one that is plain text again at the pushed tip is
  not flagged. A binary is scanned as text too, at about 0.4 s per MB, also when allowlisted. A per-user file
  (`ghorc-profile.md`, `STATE.md`, `HANDOFF.md`, `STATE-lessons.md`, or anything under `ghorc-tickets/`) is flagged when
  the push adds or changes it. `peruser <path>` in the allowlist exempts a path; `templates/STATE.md` and
  `templates/HANDOFF.md` are exempt by exact path. A `word:` term of fewer than 5 characters matches whole words only.
- Which URL: the hook compares the URL that the push goes to with `publicRemotes`; the setup items compare the url and
  the pushurl of every remote, as git resolves them. An entry such as `host/owner` matches the https and the ssh form,
  with or without a port after the host.
- What a scan leaves out as already public: commits that the remote itself reports (the remote ids git hands to the
  hook, when they exist locally) and the tips the guard recorded for the same push URL, spelled the same way, after
  an earlier clean scan (the string git passes, trimmed; a local path is made absolute; another spelling of the same
  repository costs a full scan). The record is the file `ghorc-check-public.seen` in the common git directory of the
  clone. Remote-tracking refs are not trusted: after `git remote set-url` to another host, the whole history is
  scanned. A changed denylist, allowlist or guard text empties the record, so everything is scanned again; a missing
  or damaged record means a full scan, never a pass. Delete the record after a history rewrite. In a shallow clone the
  guard records nothing and the hook prints on stderr that the history it can see is truncated; graft files are
  ignored.
- For a clone whose remote is already public, run `node scripts/check-public.cjs --baseline <remote>` once, after
  `--install-hook`. It records the tips the tracking refs of that remote hold for its push URLs, prints how many, and
  scans nothing. It exits 2 when the remote does not exist, when the repository is shallow, and when the remote's URL
  is not among its push URLs (a separate pushurl): those refs describe another repository than the one that is pushed
  to. Never run it after `git remote set-url`: it cannot tell a re-pointed remote from an unchanged one (run
  `git fetch --prune <remote>` first if in doubt).
- A pushed ref that points to a tree or a blob (a tag on one, say) holds no commit: it is a finding, "a ref on a tree
  or blob is not scanned" (exit 1).
- Limit of the binary rule: a binary in the middle of a push, at a path that is plain text at the pushed tip, is not
  flagged.
- Exit code `0`: clean. `1`: a finding. `2`: the guard cannot run, which blocks a push to a public remote.
- A bad denylist entry is reported as `entry #N invalid`, never as its text. An inline `#` comment after whitespace
  is stripped from an entry. A `re:` entry is run as written: a pattern with nested repetition can hang a push.
- The hook runs in the clone where you installed it. It does not cover a push made by a worker clone or by the
  unattended runner ([SECURITY.md](../SECURITY.md)).
- The way past a false positive is a local file `allowlist.txt` next to the denylist (`GHORC_DENYLIST_FILE` moves
  both). One line per rule: `binary <path|prefix/>` (a binary file that may be added or changed; it is still scanned
  as text), `allow <path|prefix/> <N>` (entry N is a false positive in that path), `identity <email|@domain>` (an allowed author
  or committer; once one exists, every identity must match one) and `peruser <path>` (one tracked file that would
  otherwise count as a per-user file). Do not use `git push --no-verify` for this.
- The hook copy in `.git/` is not refreshed by an update: run `--install-hook` again. The guard warns when its copy
  differs from the tracked script; `--preflight` shows `copy: current|stale`.
- What to do after a finding that already reached a remote: [leak-response.md](leak-response.md).

To turn the guard off in a clone, remove the hook file `.git/hooks/pre-push`.

## Turning a skill off with permissions

A Claude Code permission rule of the form `Skill(ghorc:<skill>)` in `permissions.deny` can ask the model not to use a
skill. Whether it blocks a skill that a plugin ships has not been verified, with the full or the short skill name, so
treat it as advisory: it is a request that may not be enforced. The hard switches are the keys above and disabling
the plugin.
