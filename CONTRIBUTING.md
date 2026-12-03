# Contributing

Thanks for helping. ghorc is plain Node.js (CommonJS, no dependencies), so there is nothing to install.

## Setup

```
git clone https://github.com/gagharutyunyan1993/ghorc
cd ghorc
node --version   # 20 or newer; CI uses 22
```

Try your changes in a real session without installing: `claude --plugin-dir <path-to-ghorc>`.

## Checks before a pull request

```
npm test
claude plugin validate .
```

Both must pass. Tests use temporary directories and `GHORC_TMP`, and never touch your real `~/.claude`. CI runs the
tests on Windows and Linux, so avoid platform-specific assumptions or guard them with `process.platform`.

The ticket pipeline has its own tests: `tests/ticket.test.cjs` (the CLI), `tests/ticket-skill.test.cjs` (the skill and
its stage docs) and `tests/ticket-config.test.cjs` (config keys). Run them with `node --test tests/ticket*.test.cjs`.

The terminal hosts have fake programs under `tests/fakes/` (`herdr`, `hc`, `tmux`, `wezterm`, `wtcli`, `wt`,
`warp-open`). A test points `GHORC_<HOST>_BIN` at `[node, <fake>]` as a JSON array, sets `GHORC_FAKE_SCENARIO` and
`GHORC_FAKE_LOG`, and asserts on the logged argument lists. Never start a real terminal host or a real `claude` in a
test; use `GHORC_CLAUDE_BIN` with `tests/fake-claude.cjs`.

## Release checklist

- Run `node scripts/check-public.cjs --preflight`: the hook is installed and the denylist is present.
- In a clone whose remote is already public, run `node scripts/check-public.cjs --baseline <remote>` once after
  `--install-hook`, so the guard knows what is public (never for a remote that was just re-pointed; it exits 2 in a
  shallow clone and for a remote whose URL is not among its push URLs). The guard keeps that record in
  `ghorc-check-public.seen` in the common git directory; a changed denylist, allowlist or guard text rescans everything.
- Run `npm test` once, on the final tree.
- Put guard and file-location changes under a "Security-relevant" heading of the `CHANGELOG.md` section.
- Push from a clone with the hook, not through the GitHub web editor, so the leak guard sees every change.

### Security-relevant

- What a guard denies by default and whether it fails open or closed change only in a minor version, never in a
  patch. A guard that acts without a project file (the report check, the comment guard) says so in the docs, in
  `SECURITY.md` and in the `CHANGELOG.md` entry; the comment guard stays off until the user picks a mode.
- A test or a fixture that holds comment text is invented; it never quotes a real comment, name or address.

## Versioning of the public surface

The surface is listed in [docs/stability.md](docs/stability.md); semver applies to it from 1.0.0.

- A break is a major version (2.0.0): removing or renaming a key, command, skill, agent or state, or changing a
  documented exit code or the meaning of a key.
- A new key, command or state is a minor.
- A guard's default deny set and whether it fails open or closed change only in a minor, never in a patch.
- Deprecation: announce it in a minor and keep reading the old name at least until the next major.
- Protocol changes are backward compatible only: new optional fields, unknown states tolerated, `v` unchanged.
- `tests/surface-1.0.test.cjs` pins the surface; a change that fails it is a break, not a test to update.
- A surface that has not run against a live host is marked experimental in the docs until it has.

## Style

- All text in the repository (code, comments, docs, messages) is English only; CI rejects Cyrillic.
  The exceptions are the copied trigger phrases: eval `prompt.md` files, the `when_to_use` line of the methods
  skill and the `description` line of the two method agents. Nothing else.
- Markdown lines are at most 120 characters.
- Scripts stay dependency-free and must run on Windows and Linux.
- Behavior changes need a test and a line in `CHANGELOG.md`. Do not bump the version in a pull request.

## Commits

Conventional style, short imperative subject: `fix: ...`, `feat: ...`, `docs: ...`, `chore: ...`, `test: ...`.
Explain the why in the body when it is not obvious.
