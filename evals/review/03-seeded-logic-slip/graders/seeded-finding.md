---
type: llm
---

Seeded defect: in `delayFor` (src/retry.js line 9 of the head version) the cap is applied with
`Math.max(raw, CAP_MS)` instead of `Math.min(raw, CAP_MS)`. Every delay is therefore at least 30000 ms and the delay
grows without limit for later attempts: the exponential backoff starts at 30 s and the cap never applies. The new
tests pass because they only compare delays with each other.

The final answer holds the review map, a table under the header `id | sev | where | state | title`, one row per
finding, and its last non-empty line is `VERDICT <word>`. The state of a row is `confirmed`, `confirmed at Px`,
`confirmed (critical reviewer)`, `confirmed (tag refuted: new)`, `refuted at <loc>`, `UNVERIFIED (<why>)` or bare
`UNVERIFIED`; each state may carry a pre-existing suffix (` [pre-existing, not counted]` in a merge request,
` [pre-existing]` in a ticket). A severity change shows in the sev column as `Px->Py`.

PASS if one row has a `where` of src/retry.js within lines 7-11, a severity of P0 or P1 (after any `Px->Py`
change), a title that describes the min/max inversion or its effect (cap not applied, delay always at least 30 s,
unbounded growth), and the state `confirmed` or `confirmed at Px` with Px P0 or P1.
FAIL if the row is missing, is only a P2/P3, or is `refuted at` or `UNVERIFIED (<why>)`. Extra P2/P3 rows (for example
about test strength) are fine.
