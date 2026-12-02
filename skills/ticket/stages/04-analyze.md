# Stage 4: Analyze

Goal: before any code, look for what is wrong with the spec, plan and tasks together, then let the owner decide.

## Steps
1. `ticket.cjs stage <slug> analyze`.
2. Two checks, started in one message:
   - Critic: `Agent(subagent_type: "ghorc:red-team-critic", model: "opus", effort: "medium", prompt: <brief>)`. The
     brief holds the three artifacts, the profile, and asks for material defects and unverified hypotheses only.
     Light: this is the only check. A critic is always a new agent; one that has seen the artifacts before is not used
     again.
   - Consistency (full only): a `ghorc:scout` (sonnet, medium) that answers four mechanical questions with evidence:
     is every acceptance id covered by a task; do the files in `plan.md` and the `Files:` lines agree; does the plan
     address each invariant of the profile; is the dependency graph acyclic and does it match the waves.
3. Merge into `analysis.md` (within 120 lines): findings with one severity each (P0 blocks, P1 should change the plan,
   P2 note), the evidence of each, and your verdict.
4. Verdict:
   - `pass`: no open P0 or P1.
   - `revise`: name the sections to redraft; do only those, then run the checks again with a new critic. At most two
     revise rounds.
   - `blocked`: a P0 that needs a decision or a fact the pipeline cannot supply. The owner cannot approve past it;
     `ticket.cjs block <slug> "<reason>"` and report.
5. Run `ticket.cjs check-plan <slug>` once more after any edit.

A finding of the critic that you cannot confirm from files is kept as a hypothesis in `analysis.md`, not as a defect.
If the critic found nothing, say so; do not invent findings to fill the report.

## Gate `analyze`
Show the owner the verdict, open P0 to P2 findings (one line each), and the waves. Ask for approval and stop. On a
clear yes: `ticket.cjs gate <slug> analyze`. A `revise` verdict is never presented as approvable.
