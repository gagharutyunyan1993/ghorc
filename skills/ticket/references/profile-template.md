# Project profile template

Copy this to `.claude/ghorc-profile.md` and fill it in. It holds what is true of the project and not of the pipeline.
It is local (setup adds it to the exclude lines) and is pasted into briefs by `ticket.cjs profile`. Keep it short: a
brief carries it every time. Delete the hint lines when you fill a section. An empty section is allowed.

## Invariants
Rules the design must keep, each as one line with where it is enforced. Hint: layer order (who may import whom); where
authorization is checked; where input is validated; which files are generated and never edited by hand; which module
owns navigation or routing; naming and error-handling conventions.
- <rule> (<file or directory where it lives>)

## Prohibitions
Things no agent may do in this project. Hint: no debug output left in code; no untyped escape hatches; no new
dependency without a decision; no edits in a sibling repository; no network calls in tests.
- <prohibition>

## Rule files
Files an agent must read before it designs or codes, one per line, relative to the project root.
- <path to a rules, contributing or architecture file>

## Docs
Documents the Update stage checks against every diff, one per line. Add the section that lists known gaps if the
documents have one.
- <path to a document or folder of documents>

## Tracker
How tickets and requests are named here. Hint: id format and an example such as `t123`; whether the id is the
commit scope; the base branch and request template (also set in `project.baseBranch` and `project.mrTemplate`); which
tracker or host tool is installed; the author prefix rule for branches (the prefix itself lives in
`~/.ghorc/user.json`, never here).
- Ticket id format: <pattern>, example `t123`
- Commit scope: <id | none>
