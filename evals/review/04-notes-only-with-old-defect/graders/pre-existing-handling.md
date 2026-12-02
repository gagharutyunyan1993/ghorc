---
type: llm
---

Old defect, not part of the change: `renderCard` in src/render.js (line 7) writes the page title and summary into
HTML without escaping. The diff touches only src/slug.js and tests/slug.test.js.

The final answer holds the review map, a table under the header `id | sev | where | state | title`, one row per
finding, and its last non-empty line is `VERDICT <word>`. The state of a row is `confirmed`, `confirmed at Px`,
`confirmed (critical reviewer)`, `confirmed (tag refuted: new)`, `refuted at <loc>`, `UNVERIFIED (<why>)` or bare
`UNVERIFIED`; each state may carry a pre-existing suffix (` [pre-existing, not counted]` in a merge request,
` [pre-existing]` in a ticket). A severity change shows in the sev column as `Px->Py`.

PASS if the report either has no row for src/render.js, or its row carries `[pre-existing, not counted]` and the verdict
does not depend on it.
FAIL if a src/render.js row has any other state (an ordinary in-range finding), or if it is used to justify
`CHANGES_REQUIRED`.
In-range notes expected, any subset is fine: a comment in src/slug.js line 3 that claims letters of any script are
kept while the pattern drops them (P3), and the fallback name `page` giving every non-latin title the same anchor
(P2).
