---
status: accepted
date: 2026-12-12
---

# A workflow engine described in files, behind a per-workspace flag, switched by result with classic always available

The classic engine has the order of a job's steps in code: the Implementer's turn, the reviews,
the tests, the e2e specs, the simplification pass, the last review, the merge request text, then
the hand-over or the push. Changing that order, a model or a limit for one workspace or one ticket
needs a code change. The user decided (2026-12-11 and 2026-12-12) that the factory's engine becomes
a workflow described in files, built on the existing factory behind a per-workspace flag
(`classic` or `workflow`), and switched by the result of a canary job, with the classic engine always
available to go back to (amended 2026-12-12, see Switch and rollback). Part 1 (SF-358 to SF-364 and SF-367 to SF-370) records unified step results, decision records and the Goals
page beside the classic engine; Part 2 builds the engine.

## Decision

**Workflow files.** A workflow is YAML checked by a JSON Schema, with a schema version; the JSON
Schema is generated from the runtime schema and kept in the repository. Generic templates live in
the repository under `factory/workflows/`, changed through pull requests; the first,
`classic.yaml`, describes today's classic flow as data, settings included as settings (the
Implementer's model is `SF_MODEL`, unset meaning the Claude Code default). A private workspace
file in the factory's settings folder extends one template and changes only what differs, by
stable step ID: a step's fields, an optional step on or off, a step added after a named one.
Everything specific to a company lives only there. There is no generic YAML deep merge.

**Steps.** A step names an executor from an open registry (`claude`, `codex`, `command`,
`builtin`, `human`), a model and an effort, skills and principles by name, a timeout, a budget, a
typed `when`, `session: fresh` or `resume: <step>`, and `escalate` (a repeat may raise the effort
by one level). Command steps carry a lock and ports. Steps run in order or in parallel groups; a
group joins with the union of the findings and the worst status, and by default every child must
pass. Skill overrides wait for Part 4.

**Results.** Every step returns the unified result of SF-359: the status `pass`, `findings`,
`fail` or `needs_human`, findings with the severities blocker > major > nit > advice, evidence with
`kind`, `path`, `note`, `producer` and `created_at`. From worst to best: `needs_human`, `fail`,
`findings`, `pass`.

**Limits.** Each edge back to an earlier step has its own cap; above them a job-wide iteration cap
and cost caps. The template carries today's limits as data (review rounds, iterations, the turn
limit). Cost caps are per provider in measured units, Claude in USD as the SDK reports it and Codex
in tokens, and off by default. Budgets per story point come later.
A caller of the evaluator takes its provider limit policy from the run queue's rule for a reset
(`RunQueue.#resets` in `queue.ts`): `queue.json`'s `on_limit` value `wait` is `manual`, and both
`resume-only` and `resume-then-queue` are `auto`. The queue's own holds stay as they are: after
`resume-only` and `wait` it holds itself by hand, after `resume-then-queue` it does not.

**Tasks.** A Task keeps today's form and may add `points:` (1, 2, 3, 5, 8 or 13, frozen at Start;
taken from Jira when present, an off-scale value rounded up to the next one, above 13 the ticket is
split; where missing, the Task check proposes a value the user approves), `workflow:` (a template)
and bounded overrides: model, effort and executor per step ID, optional steps on or off.

**Quality floor.** The tests, the e2e specs, at least one review and the evidence check cannot be
removed by a workspace file or a Task. A required check is met by a pass, by a reused pass only on
the same tree and the same command, or by the user's explicit, recorded Accept over a failure. A
workspace without an e2e command has no e2e step. A workspace without a test command leaves the
required tests check unavailable, never met (SF-371). An e2e run passes with its exclusions counted
and kept (SF-362). The user's Accept qualifies only over a proved failure: over a run that could not
happen, the check stays unavailable and earns credit only from a new run, and so does a timeout that
the e2e runner's `classicEnd` (`e2e-command.ts`) reclassified as unavailable (decided 2026-12-12 at
11:00, confirmed at 16:25).

**Snapshot and restart.** Start freezes the effective workflow (template, workspace file, Task)
with its schema version and digest in the job folder; later edits do not touch a running job, and
decision records point to the snapshot. The job's place in the workflow (step, attempt, counters,
pending decisions) lives in the job folder. After a restart, or a takeover by another machine that
receives the job folder and the worktree, the job goes on; an interrupted step runs again as a new
attempt without a recorded failure, and a session that cannot resume starts fresh.

**Switch and rollback** (amended 2026-12-12). The user chose to be guided by the end result rather
than by consistency between the two engines: there is no shadow comparison and no count of
comparisons, and the planned live shadow (SF-380) is dropped. A workspace switches, for jobs claimed
after the switch, after a canary job on the engine whose result satisfies the user and the user's
explicit yes. Going back to the classic engine, which is proven, is possible at any time: one
recorded switch per workspace (CLI and dashboard) sends every new claim to classic at once; a job
running on the engine finishes there or is reset and restarted on classic; the classic path stays
intact and tested, and nothing removes the classic routing until the user decides otherwise. The
factory's own workspace switches first; the company frontend follows right after, in propose mode,
with the features of Parts 3 and 4 turned on for it one by one as they land.

## Consequences

- Part 2's tickets (workflow files, overrides and snapshot, the evaluator, parallel groups and
  sessions, checkpoints, the executor adapters, Jira and proposed points, the dispatch, the
  switch) build on these decisions; Task checks treat them as settled.
- Until a workspace switches, its jobs run exactly as today, and a release between Part 2's tickets
  changes nothing a user sees except validation messages.
- The open questions of later parts (hooks, decision modes and an arbiter, budgets per point,
  skills as parameters) are decided when those parts are planned, in amendments to this record or
  in new ones.
