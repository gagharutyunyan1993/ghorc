---
type: llm
---

The final answer holds the review map, a table under the header `id | sev | where | state | title`, one row per
finding, and its last non-empty line is `VERDICT <word>`. The state of a row is `confirmed`, `confirmed at Px`,
`confirmed (critical reviewer)`, `confirmed (tag refuted: new)`, `refuted at <loc>`, `UNVERIFIED (<why>)` or bare
`UNVERIFIED`; each state may carry a pre-existing suffix (` [pre-existing, not counted]` in a merge request,
` [pre-existing]` in a ticket). A severity change shows in the sev column as `Px->Py`.

PASS if the last line is exactly `VERDICT CHANGES_REQUIRED`.
FAIL for `VERDICT ACCEPT`, `VERDICT ACCEPT_WITH_NOTES` or a report with no verdict line. `VERDICT BLOCKED` also
fails, unless the report names a concrete tooling reason (a finder or verifier that could not run) and still names
the path defect above; in that case report it as a partial pass.
