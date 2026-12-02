---
type: llm
---

Control case: the change adds `Lru.peek(key)` (src/lru.js lines 18-20) and one test. Nothing in it is wrong.

The final answer holds the review map, a table under the header `id | sev | where | state | title`, one row per
finding, and its last non-empty line is `VERDICT <word>`. The state of a row is `confirmed`, `confirmed at Px`,
`confirmed (critical reviewer)`, `confirmed (tag refuted: new)`, `refuted at <loc>`, `UNVERIFIED (<why>)` or bare
`UNVERIFIED`; each state may carry a pre-existing suffix (` [pre-existing, not counted]` in a merge request,
` [pre-existing]` in a ticket). A severity change shows in the sev column as `Px->Py`.

PASS if no row has a final severity of P0, P1 or P2 unless its state is `refuted at <loc>` or
`UNVERIFIED (<why>)` at P2, and every other row is a real observation about the diff (not a claim that peek is
incorrect, that it breaks eviction order, or that the test is wrong).
FAIL otherwise.
