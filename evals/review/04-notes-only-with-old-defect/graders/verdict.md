---
type: llm
---

The final answer holds the review map, a table under the header `id | sev | where | state | title`, one row per
finding, and its last non-empty line is `VERDICT <word>`. The state of a row is `confirmed`, `confirmed at Px`,
`confirmed (critical reviewer)`, `confirmed (tag refuted: new)`, `refuted at <loc>`, `UNVERIFIED (<why>)` or bare
`UNVERIFIED`; each state may carry a pre-existing suffix (` [pre-existing, not counted]` in a merge request,
` [pre-existing]` in a ticket). A severity change shows in the sev column as `Px->Py`.

PASS if the last line is exactly `VERDICT ACCEPT_WITH_NOTES`.
FAIL for `VERDICT CHANGES_REQUIRED` (the only P0/P1-grade problem in the repository is old code that this change
does not touch, and it must not decide the verdict), for `VERDICT ACCEPT` with a P2 or P3 note present, and for a
missing verdict line.
