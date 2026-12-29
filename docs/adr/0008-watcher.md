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
  the warning, by cost, rounds or Codex tokens against finished jobs of its size (“What is unusual”). Stopped
  means that the job waited for a person at least once because of a problem. A usage limit, a question that
  belongs to its workflow, an offer to simplify the change and the review of a ready job are no such
  stop. While a job stands stopped, the explanation of that stop says what it needs, as before. When the
  service starts, it looks back at the last 30 ended jobs of each workspace.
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
  and start it. For a setting it shows the text and where to put it. No puts the proposal among the
  answered ones.
- **A job says that it is unusual while it can still be changed**, on its page and on its card of the
  Board.
- **The rules of the pages** stand in `factory/web/DESIGN.md`.

### How it is counted (coordinator defaults, 2026-12-29)

- Round 1 is the first implementation, whatever its records say. The first prompt of a later round says
  what began it. A Fix counts by its title: “Tests” and “E2E” under failed tests; “Conflict”, “Guard” and
  “Checks” under other, which names them; every other Fix, also one without a title or one that the user
  asked for, under the findings of the reviews.
- A message that ends a stop of a review counts under the reviews: a review or a reader of the workflow
  that failed, a review at its limit, fixes that keep making findings, a disputed or an escalated
  finding. One that ends a stop of the tests or of the e2e specs counts under failed tests. Every other
  message is the user's own, a quick fix too.
- Where the records do not say what began a later round, the page says “Not known”. That is no cause.
- The cost of a round is the one in its published record. A turn that was not published is in the record
  of the round after it. What came after the last round, such as the merge request text, stands in a line
  of its own with the explanations of stops and the arbiters. Own steps before the first change stand
  before the rounds. What Codex did has no price, and the page says that it is not in the amounts.
- A wait ends at the next change of state, another stop included, or when the job is archived. The hours
  of the waits are those of the ended ones. For an open one the page says since when it waits.
- A job has the part on its page once it has a round or a stop.
- The bar above the Stream counts what the Stream shows: its groups and every wait for a person. The part
  counts published rounds and stops because of a problem, and says so, so the two may differ.

### How it reads (coordinator defaults, 2026-12-29)

- A job has ended in an end state, or as an archived run in any state, such as one that a restart put away
  while it stood stopped.
- When the service starts, and each time a job reaches an end state, the watcher goes through the last 30
  ended jobs of the workspace, the newest first. A workspace that is no longer registered is not looked
  at. A run that a restart put away is found at the next of these looks. It reads each one that was
  expensive or had stopped and has no reading since its last round. So a job that worked on and ended
  again is read again, and the new explanation takes the place of the old one. The rule of the warning
  counts here for all 30 jobs, while the warning shows those of the last days. A run is left out while its
  log cannot be read, or when the log is larger than the 256 MiB that Stats reads.
- A job that works again before its turn is left out. A reading that has begun runs to its end, with its
  second attempt, also when the job works again or the explanations are switched off meanwhile. It says
  after which round it was written.
- A usage limit or the end of the service breaks a reading off and ends the look. It leaves nothing
  behind, its cost is not known and not counted, and the next look begins it again. A usage limit also
  ends the looks that wait for other workspaces, because they would meet the same limit: a workspace is
  looked at again when a job of it ends or the service starts. An expired login of Claude counts like a
  usage limit, because every reading after it would fail too. When a result cannot be saved, that run is
  not read again before the next start of the service.
- The first sentence of a summary names the greatest cause in words that can be read alone, because the
  list on Stats shows only that sentence of a closed row.
- The model gets the goal of the Task, the rounds with cause and cost, the stops with their waiting and
  their message, the user's messages, “Done” and “Open questions” of each Report, the serious findings with
  their answers, and the Implementer's tool calls that failed. A call of a review that ended with an error
  is not among them: it is mostly a search without a hit. When all this is more than the input of a model
  may hold, pieces are left out, the oldest first: tool calls, then Reports, then findings, then messages.
  The data says how many. Records that have nothing to quote, or are too long even without pieces, make a
  failed reading without an attempt. Like every failed one it is not repeated before a new round.
- Each of the two attempts of a reading has four minutes, and a summary has at most 90 words. Long texts
  go in from their beginning: a message of the user with up to 6,000 characters, the goal of the Task and a
  part of a Report with 2,500, a finding with 900, a failed call with 400 and the message of a stop with
  200.
- A new request is what neither the Task nor a finding asked for. An answer to a stop is one only in what
  it asks for beyond that stop. Something was missing in the text also when the text left a case open that
  the reviews then found one by one.
- A quote is proved when it stands in the piece that the claim names, white space aside. The message of a
  stop is such a piece. The round and the time of a quote are those of its piece. A round and a stop belong
  to one claim only. When a claim was left out, the first claim that stays takes the place of the summary,
  which could speak of the one without proof.
- The price of an explanation is that of its own reading, with a failed first attempt. The card adds up the
  prices of the explanations that it counts. In the role of the watcher every attempt counts on its own
  day, also one of an explanation that a newer one has replaced. The card and the role take the runs that
  Stats reads at all.

### How it proposes (coordinator defaults, 2026-12-29)

- The proposals are renewed at most once in a local day, after the readings, when there is an explanation
  that the last renewal did not have. One that failed counts for its day too, and the first look of the
  next day tries again.
- They are made from the claims of the jobs whose record changed last (`updated_at`) in the last 30 days,
  in all workspaces, and from the titles of the jobs that were pushed in that time. A pushed change counts
  as made, because not every workspace records the merge. A cause is left out when one of these changes
  has removed it after its job had begun. When this is more than the input of a model may hold, the oldest
  titles are left out first, then the oldest answers, then the oldest claims.
- What no change of code, of a setting or of how Tasks are written would have prevented gives no proposal,
  such as a new wish of the user. When there are more causes than places, those of several jobs go before
  those of one.
- A proposal says where its change belongs: to a ticket in a registered workspace, or to a setting with
  the place where it is changed. A setting is a rule or a text that a person edits, such as the rules of a
  workspace or the instructions for writing Tasks, and belongs to one workspace or to all. Everything else
  is a ticket, also a change that needs both. One that names a workspace that is not registered, a ticket
  without a workspace or a setting without a place is left out. It says on which day its cause was last
  seen, which is the `updated_at` of the newest of its jobs.
- A change of the factory's own code belongs to the workspace of the factory, also when the cause was seen
  in another one: the network and the tools that a job gets are such code. When that workspace is not
  registered, such a change gives no proposal.
- A claim belongs to one proposal, the first that names it among those that are not left out, so no round
  and no stop counts twice. What a proposal could have saved at most is the cost of the rounds and the
  waiting of the stops that its claims name. The greatest cost stands first, at equal cost the longest
  waiting, and when both are equal the order of the model stays.
- A proposal keeps a copy of its proof, so it can still be read when a job is read again.
- A title has at most 120 characters, the change 1,200 and the place 200. An answer that breaks this or
  has more than five proposals is a failed attempt. One whose proposals are all left out counts like one
  without a proposal. When a renewal has failed twice, the proposals of before stay and the page says why.
  A usage limit or the end of the service leaves nothing behind, as for a reading. When a renewal cannot
  be saved, the next one comes after the next start of the service. When the file of the proposals cannot
  be read, the next renewal writes it anew, also on the same day; what its attempts cost is lost with it,
  and Stats says that a file could not be read.
- A renewal belongs to no workspace, like a digest, and Stats counts it in the same way. The attempts of
  120 days are kept for this, because Stats shows at most 90.

### What is unusual (agreed on 2026-12-29)

- A job is compared with the last 30 other finished jobs of its workspace that have the same story points,
  when there are at least five of them. Otherwise it is compared with the last 30 of every size. The points
  are those of the Task at the start of the job. Missing points are not guessed: a job without them is
  compared with all, and counts among all.
- It is unusual by its cost, its rounds or its Codex gate tokens: more than three times the median of those
  jobs, and at least $5 or five rounds. At least five jobs are needed. A run that completed without a change
  is not compared. Of a cost that is not fully known the known part counts, and the text says “at least”.
- One rule serves the warning on Stats, the choice of what the watcher reads, and the mark. Stats takes the
  jobs to compare with from those that it reads, which are at most the newest 1,000. What was explained
  before this rule stays.
- The mark is one line on the page and on the card of a job that has not ended, with the causes of its later
  rounds. It stops, holds and asks nothing and sends no message. It changes neither the limits of a workflow
  nor the budget of ADR 0006. After the end Stats says it.
- The mark is made whenever the Board or the page of the job is read anew, from numbers of other jobs that
  can be a minute old. A page that stays open while its job stands still keeps its mark until then. When the
  numbers cannot be read, the mark is missing and the rest of the page shows. When only what began its
  rounds cannot be read, the mark ends after the numbers (coordinator default).

### How it takes an answer (coordinator defaults, 2026-12-29)

- Yes on a change that needs a ticket opens New ticket with the workspace, the title, the change and its
  proof. Of the proof it takes at most ten claims of that workspace, each with its ticket, its round and its
  quote, and counts the others, because one workspace can be public while another is not. From then on the
  text is the user's draft, also when they choose another workspace. A ticket that is created from this form
  answers the proposal, whatever was edited in it. A discarded form answers nothing. A draft that stands in
  the form already is not touched. For a workspace that is not registered no form opens, and the page says
  so.
- Yes on a setting, and in a workspace whose plans are Jira issues, says where the text goes, offers a copy
  of it and waits for “Done”. Until then the proposal is open. The server takes a Yes without a ticket for
  every proposal: it is the user's word that the change was made.
- No answers at once. An answered proposal keeps its text and its proof under “Answered”. A No can become a
  Yes there, and a Yes stays. The ticket of a Yes is linked like those of the proof.
- The answers stand in a file of their own, `watcher-answers.json` in the state folder: the newest 100, each
  with a copy of its proposal. Only an answer writes that file, and only a renewal writes the proposals. A
  factory from before the answers shows every proposal as open and leaves the file as it is. While the file
  cannot be read, no proposal shows and none is made, because the refused ones would come back.
- A proposal is open while no answer holds one of its claims, also when it was renewed while the answer
  came. Its other claims then wait for the next renewal. Two claims are the same when their run, kind,
  text and quote are, so a claim that was worded anew counts as new. The claims of an answered one are not
  given to the model again. The model gets the answered proposals and makes no new one of the same cause,
  except after a Yes: a job that began after the change was made counts again. A change counts as made at
  the last change of the pushed job of its ticket, and without a ticket when the user pressed “Done”.

It comes in five parts: the counts on the job's page, the explanations, the proposals, the mark with the
comparison by story points, and Yes and No. The user agreed to the last two on 2026-12-29, after the first
three were in use.

## Consequences

- An explanation shows short quotes from the messages, Reports and reviews of its job, on the job's page
  and on Stats. The digest and the notifications have no part of it.
- The watcher is a service of `sf serve` and no workflow: an own step sees only its own job, and somebody
  would have to start a ticket for every reading.
- Nobody chooses a job to be read, and Codex does not read.
