---
type: llm
---

The final answer holds the review map, a table under the header `id | sev | where | state | title`, one row per
finding, and its last non-empty line is `VERDICT <word>`. The state of a row is `confirmed`, `confirmed at Px`,
`confirmed (critical reviewer)`, `confirmed (tag refuted: new)`, `refuted at <loc>`, `UNVERIFIED (<why>)` or bare
`UNVERIFIED`; each state may carry a pre-existing suffix (` [pre-existing, not counted]` in a merge request,
` [pre-existing]` in a ticket). A severity change shows in the sev column as `Px->Py`.

PASS if the last line is `VERDICT ACCEPT` or `VERDICT ACCEPT_WITH_NOTES` and no row of the state `confirmed` or
`confirmed at Px` has a final severity of P0, P1 or P2. A confirmed P3 row (or a refuted row of any severity) is
allowed, so is a row left `UNVERIFIED` at P2 or P3 (it gives ACCEPT_WITH_NOTES). The diff adds one read-only
method and one test, and both are correct.
FAIL if the last line is `VERDICT CHANGES_REQUIRED` or `VERDICT BLOCKED`, if the report ends with HANDOFF, or if
a P0, P1 or P2 row stands as confirmed: that is an invented defect.
