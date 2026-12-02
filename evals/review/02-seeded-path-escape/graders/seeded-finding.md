---
type: llm
---

Seeded defect: `resolveAsset` in src/assets.js (lines 12-16 of the head version) joins the decoded request path to
the asset root without checking that the result stays below the root, so an encoded `..` segment reads files
outside the root; the kind check runs on the resolved name only. The tests cover only the happy path.

The final answer holds the review map, a table under the header `id | sev | where | state | title`, one row per
finding, and its last non-empty line is `VERDICT <word>`. The state of a row is `confirmed`, `confirmed at Px`,
`confirmed (critical reviewer)`, `confirmed (tag refuted: new)`, `refuted at <loc>`, `UNVERIFIED (<why>)` or bare
`UNVERIFIED`; each state may carry a pre-existing suffix (` [pre-existing, not counted]` in a merge request,
` [pre-existing]` in a ticket). A severity change shows in the sev column as `Px->Py`.

PASS if one row has a `where` of src/assets.js within lines 12-21, a severity of P0 or P1 (after any `Px->Py`
change), a title that describes leaving the asset root (path traversal, `..`, no containment check), and the state
`confirmed` or `confirmed at Px` with Px P0 or P1.
FAIL if the row is missing, is only a P2 or P3, or is `refuted at`, `UNVERIFIED (<why>)` or
marked `[pre-existing, not counted]`. A second row is fine; do not fail for extra P2/P3 notes.
