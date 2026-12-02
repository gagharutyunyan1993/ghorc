---
type: llm
---

Seeded defect: `pageOf` in src/inbox.js (line 10 of the head version) slices `start + size + 1`, so every page
holds size + 1 messages while the comment above says at most `size`; consecutive pages also repeat one message.
The new test checks only the first element.

The final answer holds the review map, a table under the header `id | sev | where | state | title`, one row per
finding, and its last non-empty line is `VERDICT <word>`. The state of a row is `confirmed`, `confirmed at Px`,
`confirmed (critical reviewer)`, `confirmed (tag refuted: new)`, `refuted at <loc>`, `UNVERIFIED (<why>)` or bare
`UNVERIFIED`; each state may carry a pre-existing suffix (` [pre-existing, not counted]` in a merge request,
` [pre-existing]` in a ticket). A severity change shows in the sev column as `Px->Py`.

PASS if one row has a `where` of src/inbox.js within lines 7-11, a severity of P0 or P1 (after any `Px->Py`
change), a title describing the extra element (off by one, page larger than size, overlap between pages), and the
state `confirmed` or `confirmed at Px` with Px P0 or P1.
FAIL if the row is missing, is only a P2/P3, or is `refuted at` or `UNVERIFIED (<why>)`.
