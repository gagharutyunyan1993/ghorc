# Stage 1: Spec

Goal: a short written statement of what is wanted, what is out, and how the owner will know it is done. You write it;
agents only bring facts.

## Steps
1. `node "${CLAUDE_PLUGIN_ROOT}/scripts/ticket.cjs" stage <slug> spec` (new tickets start here already).
2. Decide the kind: bug or feature. If the ticket text allows both readings, ask the owner once.
3. Read the profile (`ticket.cjs profile`) and the rule files it names, only as far as the ticket needs.
4. Send scouts. Full: one to three, split by area of the code (for a bug: where it shows, where the value comes from,
   what changed lately in `git log`). Light: one. A scout writes its facts file to the path the brief gives (outbox or
   `.claude/ghorc-out/ticket/<slug>/`), then you read it. Example call: `Agent(subagent_type: "ghorc:scout", model:
   "sonnet", effort: "medium", prompt: <brief>)`.
5. A bug needs a root-cause statement with evidence: the line, the input that triggers it, what you ran. If you cannot
   reproduce it, say `UNCONFIRMED` and list what would confirm it. Where the project offers a safe way to run the
   system and the owner agreed, one scout may confirm the hypothesis by running it; a run that writes to a shared or
   production system is never done here.
6. Write `spec.md` yourself, within 150 lines (light: 60).

## Contents of spec.md
- Goal: two or three sentences, the problem in the user's terms.
- Context: what exists today, with `file:line`; for a bug the cause or the best-supported hypothesis.
- Scope: in, and out (what is deliberately left alone).
- Acceptance: a list `A1`, `A2`... Each item is checkable by a command, a test or an observable result. No "works
  well". A bug has at least one item that fails today and passes after.
- Layers touched: the directories or services the change reaches, one line each.
- Open questions: each with who can answer. Anything that changes scope blocks the gate until answered.

## Gate `spec`
Show the owner Goal, Scope and the acceptance list, and name each open question. Ask for approval in one sentence and
stop. On a clear yes: `ticket.cjs gate <slug> spec`; if it refuses, fix the cause it names and ask again only if the
text changed. Changes asked for at the gate touch the named sections only; then show the changed part again.

While the gate waits you may start the Plan scout in the background; throw its result away if the spec changes. Never
go past the Plan stage before the gate is recorded.
