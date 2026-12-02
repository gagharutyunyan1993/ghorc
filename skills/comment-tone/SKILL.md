---
name: comment-tone
description: Tone rules for any comment on a merge request, pull request, issue or task tracker item, also a draft the user will paste elsewhere. Load it before writing or posting one. A guard checks the mechanical part.
user-invocable: false
---
# Comment tone

A review comment is an observation from one reader of the code to another, not a ruling. State what the code shows,
say how sure you are of what it means, and leave the next step open. The language is English unless the user asks
for another.

## Rules
1. **A fact that the code confirms is stated plainly**, with `file:line`, the value or the condition. Do not soften it.
2. **The interpretation is hedged.** Whether the fact is a defect is a reading, so put `I think` or `it looks like`
   in front of that claim. Doubt belongs on the conclusion; the fact next to it stays as plain as in rule 1.
3. **Two to four sentences, one point per comment.** No retelling of the diff. Two points are two comments.
4. **Close with an open question or a condition**, not an order: `If that holds, ...`, `Is this on purpose?`. Leave the
   next step to the author, so no `please`, no `you should` and no numbered steps.
5. **No verdict words** (`wrong`, `broken`, `obviously`, `clearly`, `always`, `never` about the code) and no story of
   how you found it (`I checked all the callers`, `after tracing`).
6. **A finding you could not confirm is not posted.** If the meaning of a library call or of a code path is still a
   guess, drop the finding or ask the question without a claim.
7. **A small remark stays small**: `unused import of path at scripts/run.js:3, I'd drop it` is enough.
8. **When the proposed fix would break existing behaviour, say so**, briefly and plainly. A firmer tone is fine there.

## What the guard checks
The comment guard (`scripts/comment-guard.cjs`, mode set in `/ghorc:setup`) reads the text of the comment on its way out
and looks for the patterns below. A deny names the ids it found; rewrite the comment and post it again.

| Id | What it looks for |
|---|---|
| T1 | `please` followed by verify, check, double-check, make sure, ensure, fix, confirm, update, add, remove or use |
| T2 | a bare `please` (not reported when T1 is) |
| T3 | `in fairness` |
| T4 | `this is` wrong, incorrect, broken, a bug or not right |
| T5 | `this never`, `this always` |
| T6 | `you should`, `you need to`, `you must`, `you have to`, `must be fixed`, `needs to be fixed` |
| T7 | `obviously` |
| T8 | `clearly` wrong, broken, a bug or incorrect |
| T9 | `I verified`, `I double-checked`, `I went through`, `I grepped`, `I searched ...`, `I checked all` and the like |
| T10 | `after checking`, `after tracing`, `after reviewing`, `after going through`, `after grepping` |
| T11 | two or more lines that start with a number and a dot or bracket |
| T12 | more than 1200 characters |
| T13 | more than 6 sentences |
| T14 | more than 160 characters with no hedge word at all |

Fenced code and inline code are cut out before the check, so a quoted phrase in code is not a hit.

## Examples
The same observation, before and after. The names are invented.

- Before: `This is wrong. parseHeader always returns null for an empty list, so you should add a guard.`
  After: `I think parseHeader may return null here: src/http/parse.js:41 reads items[0] before the length check
  on line 44. If that's right, could an empty list reach this path? I may be missing a caller that rules it out.`
- Before: `Please verify that retryQueue is cleared. After checking all callers I found it obviously leaks.`
  After: `It looks like retryQueue is not emptied on the error path (worker/queue.js:88). If I've read that
  correctly, a long outage would keep the entries in memory. Deliberate?`
- Before: `Please fix: 1. rename tmp 2. drop the log 3. add a test.`
  After (three comments, one each): `Small one: tmp is a hard name to search for, something like staging might
  read better. Would that be worth a rename?`
- Before: `This always times out, clearly wrong.`
  After: `Less sure about this one: the timeout at net/client.js:27 seems to be 0, which may mean no limit rather
  than an instant one. Is zero meant as disabled here?`

## What the guard does not catch
It matches phrases and counts. It cannot tell whether `file:line` is given, whether the hedge sits on the right
sentence, whether the comment makes one point, or whether the language is right; those stay with you. T14 is satisfied
by one hedge word anywhere, and the hedge list is English only, so a long comment in another language is denied
under `enforce`. When it cannot read the body (a pipe, a variable) it checks the text of the command instead, with the
phrase rules only, so T12 to T14 do not apply there. It does not see `gh api` or `glab api` comment calls, a command
that hides the verb (a function, an alias, a name built from strings), comments on a task tracker, or replies in
other tools.

## Escape
For one deliberate exception set `GHORC_COMMENT_GUARD=off` in the environment and restart the client; no other value is
accepted. The mode itself (`off`, `observe`, `enforce`) is chosen in `/ghorc:setup`; until then the guard does nothing.
Details: `docs/tone.md`.
