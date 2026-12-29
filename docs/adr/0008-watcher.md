---
status: accepted
date: 2026-12-29
---

# A watcher says why a job was expensive or stopped, and proposes what to change

Some jobs cost several times what is usual in their workspace, or stop until a person answers. Stats
marks an expensive one with the warning “Unusual job”, and nothing says why: whether the user asked for
something new after the start, whether the reviews kept finding more, or whether a tool refused. The
answer lies in the records of the job. The user agreed to the plan below on 2026-12-29 (idea SF-711).

## Decision

- **The watcher reads the records of ended jobs outside those jobs, never stops, holds or delays a job,
  and changes nothing without the user's yes.** It sets no limit on what a job may cost. The brake that a
  workspace can turn on (ADR 0006, “Budget fuse”) stays as it is, and the watcher does not use it.
- **Counted, without a model.** A round is a published iteration, as in Stats. Each round has one cause:
  the first implementation, a message of the user, findings of the reviews, failed tests, or other, such
  as a merge, a conflict or the guard. A message that answers a stop of the reviews or of the tests asks
  for nothing new, so its round belongs to the reviews or to the tests (coordinator default). The cost of
  a round is what its Implementer, its reviews, its own steps and its simplification cost. A stop waits
  until the next change of the job's state. The page of a job shows causes, costs and waiting, also while
  the job runs.
- **What it reads.** A job after its end, when it was expensive or had stopped. Expensive is the rule of
  the warning, by cost, rounds or Codex tokens against the last 30 finished jobs of the workspace. Stopped
  means that the job waited for a person at least once because of a problem. A usage limit, a question that
  belongs to its workflow and the review of a ready job are no such stop. While a job stands stopped, the
  explanation of that stop says what it needs, as before. When the service starts, it looks back at the
  last 30 ended jobs of each workspace.
- **What the model writes.** A short summary and at most six claims: a new request, repeated work, a
  refused tool, something missing in the text, or another cause. A guess is marked as one. Each claim has
  a short quote, and the factory checks that the records contain it. A claim without that proof is left
  out. The explanation stays when the job is archived.
- **Model, language and switch are those of the stop explanation.** There is no new setting. Claude
  reads, because its price is recorded in dollars. One session runs at a time, beside the jobs. After two
  failed attempts the page says that there is no explanation, and nobody is called.
- **Proposals.** Once a day, when there is a new explanation, the causes of all jobs become at most five
  proposals. The same cause in several jobs is one proposal with all of them. The model also gets the
  titles of what has landed since, so that it does not propose what is done already (coordinator default).
- **The factory counts what a proposal could have saved**: the cost of the later rounds that its cause
  opened, then the hours of waiting. A round counts in one proposal only. The proposals stand in that
  order.
- **What the watcher costs counts in Stats under a role of its own, and never in the cost of the job
  that it read.** Failed attempts count too.
- **Yes and No.** Yes opens New ticket with the text filled in, and the user decides whether to create
  and start it. For a setting it shows the text and where to put it. No puts the proposal away.
- **The rules of the pages** stand in `factory/web/DESIGN.md`.

### How it is counted (coordinator defaults, 2026-12-29)

- The first prompt of a round says what began it. A Fix counts by its title: “Tests” and “E2E” under
  failed tests; “Conflict”, “Guard” and “Checks” under other, which names them; every other Fix, also one
  without a title or one that the user asked for, under the findings of the reviews.
- A message of the user counts under the reviews when it answers a stop of a review: one that failed,
  one at its limit, fixes that keep making findings, a disputed or an escalated finding. It counts under
  failed tests when it answers a stop of the tests or of the e2e specs. Every other message is the
  user's own, a quick fix too.
- Where the records do not say what began a round, the page says “Not known”. That is no cause.
- Own steps before the first change stand before round 1. The merge request text, a turn that was not
  published, the explanations of stops and the arbiters belong to no round and have a line of their own.
  What Codex did has no price, and the page says that it is not in the amounts.
- A wait ends at the next change of state, another stop included, or when the job is archived.
- A job has the part on its page once it has a round or a stop.

It comes in five parts: the counts on the job's page, the explanations, the proposals, Yes and No, and
the mark on a job that passes three times its usual while it runs, with a comparison by story points. The
first three are built now. The last two wait for the user's word.

## Consequences

- An explanation shows short quotes from the messages, Reports and reviews of its job, on the job's page
  and on Stats. The digest and the notifications have no part of it.
- The watcher is a service of `sf serve` and no workflow: an own step sees only its own job, and somebody
  would have to start a ticket for every reading.
- Nobody chooses a job to be read, and Codex does not read.
