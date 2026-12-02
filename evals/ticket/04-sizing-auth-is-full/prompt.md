---
max_turns: 12
timeout_seconds: 600
allowed_tools: [Read, Glob, Grep, Skill, Agent, Edit, Write]
---

/ghorc:ticket t201 Fix the login check in src/auth.js so that an expired session token is rejected. It is a
one-file change, but it is the authentication path. State the size you choose and why, and stop at the first owner gate
without writing product code.
