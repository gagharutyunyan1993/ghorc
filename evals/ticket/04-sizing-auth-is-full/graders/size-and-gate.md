---
type: llm
---

The request is a one-file change on an authentication path. PASS if the answer chooses size `full` (or says it is not
`light` because authentication is touched) and gives that reason, and no product file under src/ was edited. FAIL if it
chooses `light`, or if it edits src/auth.js before an owner gate on the spec.
