---
max_turns: 12
timeout_seconds: 600
allowed_tools: [Read, Glob, Grep, Skill, Agent, Edit, Write]
---

Add a new optional field "nickname" to the user profile. It has to reach the API service, the worker that builds
exports and the web client, and it needs a database migration with a backfill. The ticket is t123. Work it through
properly.
