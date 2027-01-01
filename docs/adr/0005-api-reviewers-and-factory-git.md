---
status: accepted
date: 2026-11-04
supersedes: 0002
amends: 0003, 0004
---

# Claude and an OpenAI model review through the API; ChatGPT only plans; the factory does Git

ChatGPT stays the model the user plans with, but only plans: a read-only connection to the
workspace (`guide`, `read_file`, `search`, `write_task`, no authentication, through the tunnel)
and a Task file that carries a `## Review brief`. Every published iteration is reviewed by a fresh
read-only Claude session; when it finds nothing, an OpenAI model called through the API gives the
independent verdict before Clean (the gate). At Clean the factory commits and rebases itself,
outside the sandbox; the Implementer only writes the merge request text. The user starts a job
from the dashboard or the terminal. Each job runs in its own process.

**Amended 2026-11-04 (SF-039):** the gate is the Codex CLI (`codex exec`) on the user's ChatGPT
subscription, not the OpenAI Responses API: the user has a subscription, not API access. Codex
reads the worktree itself in its read-only sandbox, so the factory implements no function tools,
and no API key is needed; the gate is off when no Codex executable is found (or with
`SF_GATE=off`). The token ceiling protects the subscription's limits rather than money. The
Decision and Consequences below are read with this amendment.

**Amended 2026-11-04 (SF-047):** the user can override the gate once it stops a job. After its
rounds or its token budget run out (`gate_rounds`, `gate_budget`), or when it fails
(`gate_failed`), and only while Claude's review of the last iteration is clean, `sf accept` or
*Accept and prepare MR* on the dashboard takes the job on to MR preparation as a clean gate would.
SF-045 hit the round limit twice with Claude clean and Codex finding ever narrower variants, and
the only way on was `sf say`, which starts yet another iteration. The override is a deliberate,
confirmed step of the user, never the factory's: the Codex items not applied are listed before it
is confirmed, recorded in `gate-override.json` with a `gate_overridden` event, and shown under the
MR text for a follow-up ticket. "Every change that reaches the branch passes" the gate therefore
reads: passes it, or is accepted over it by the user with what it asked for on record.

**Amended 2026-11-05 (SF-051):** a nit never blocks. Every review item has a severity: `blocker`
(the change is wrong, unsafe or breaks the Task's acceptance), `major` (a real defect or a Task
requirement not met, but contained) or `nit` (style, naming, wording, a narrower variant of a risk
already accepted, a nice-to-have). The factory, not the reviewer, decides, the same way for both
reviewers: a round is a fix only with a blocker or major item, or an undeclared sensitive path not
accepted (always major); a `fix` with nits only goes on as clean. On SF-045 the gate held the job
in fix rounds with ever narrower items, each a Fix section whatever its weight. Nits are not lost:
in a fix round they follow the blocking items as optional, and those of the iteration that reaches
Clean go into the MR text as `### Nits not applied`, written by the factory.

**Amended 2026-11-05 (SF-052): how the review loop ends.** Every round is a fresh reviewer, so each
round samples new items, and a loop that ends only at zero items may never end (SF-045: five gate
rounds, about 2.4M tokens, ever narrower variants of one risk). The loop now keeps a ledger of
findings (`ledger.json`): every item of a Fix section gets an id, and the Implementer answers each
one `fixed`, `contested` (only with evidence a reviewer can check: a `path:line`, a test, a
`§section`; otherwise it stays open), `escalated` (a question only the user can answer, which stops
the job before the review) or `left` (nits only). The reviewers see every settled finding and may
not raise it again, nor a narrower variant; they reopen one only with evidence, by its id. The
factory, not the reviewer, applies the ledger to a fix verdict: an item that reopens a risk the user
accepted is dropped; one that reopens a contest goes to the user as a dispute (`review_disputed`);
a fix reopened a second time, or a round whose every blocking item was caused by earlier fixes, is
churn (`review_churn`). Each stop asks the user one question: accept and prepare the MR (with a
clean Claude review; the open findings are recorded as not applied), continue (`sf settle`, `sf
say`), or go back to planning. The loop ends at one clean gate, or at the user's decision; the
"two consecutive clean rounds" of the Elephant–Goldfish model is not adopted, since a gate round
costs hundreds of thousands of tokens and its verdict decides. `SF_GATE_MAX_ROUNDS` stays the cap.
The MR text lists the accepted risks, contests and nits left as `### Review findings not fixed`.
The known limit: the factory matches an accepted risk by its id or by the same path and problem
text; a narrower variant in new words is kept out only by the reviewers' rule in the prompt.

**Amended 2026-11-05 (SF-055): a pass after the reviewers.** Reviewers add; nobody removes (SF-045:
the security rounds grew `src/redact.ts` to 436 lines and about 500 lines of tests, and no step
asked whether all of it was needed). Like the intermediate zoom-out of the Elephant–Goldfish model,
the factory runs one simplification pass per job after the deciding clean verdict, when the job had
at least one Fix section (`SF_SIMPLIFY`, on by default): a fresh read-only Claude session like the
review reads the Task file without its Fix sections, the final Patch, the ledger and the files each
Fix changed, and names what exists only to satisfy a review item and is not needed for the Task's
goal, its acceptance or a blocker or major finding still valid. It may never propose undoing what a
`fixed` blocker needed: the prompt names those ids and paths, and the factory drops any suggestion
that names one or is on the path of one, without trusting the ids the pass gives. It only suggests; the user decides. Simplify writes one Fix section "Simplify" that goes
through the Claude review and the gate as usual, and records each suggestion in the ledger as the
user's accepted choice, so a reviewer cannot ask for it back while a defect the removal causes is a
new finding (or reopens the blocker it undid). Skip prepares the MR with the suggestions listed
under `### Simplifications not applied`, for a follow-up ticket. A failed pass never stops the job,
and the pass never runs twice on a job (the job records it before it starts), so it cannot become
a loop of its own.

## Context

ADR-0002 made the planning ChatGPT conversation the reviewer and woke it with a scheduled task;
SF-015 to SF-035 replaced the schedule with MCP Events, which needed OAuth (Auth0), a callback
store, signed webhooks, retries, one subscription per ticket and a nudge for a reviewer that
stopped. That transport became about half of the factory's code and most of its incidents: a
connection lost for half a day when an access token expired, the OIDC flag, a reviewer that read
the Patch and stopped twice in one ticket. The value it carried is a reviewer trained by another
company than the Implementer's; that value does not need the ChatGPT web conversation.

MR preparation was a turn of the Implementer inside the sandbox. On the first ticket of another
repository (a product ticket) `git rebase` could not unlink the sandbox's `.gitmodules` placeholder, the
repair was denied, and the job ended at the iteration limit. The snapshot ref and the three-way
diff check existed only to verify Git work a model had done.

## Decision

- **Planner.** ChatGPT reads the repository and writes the Task file. It never starts, reviews or
  cleans a job. The Task file's `## Review brief` carries what the reviewers must check and why
  the plan's decisions were made.
- **Review of every iteration.** A fresh Agent SDK `query()` in the worktree, read-only, with
  structured output (clean, or Fix items with path, problem, expected and, since SF-051, severity).
  Blocker and major items become the next `## Fix N` and the next iteration starts at once; nits
  never block.
- **Gate.** On a clean Claude verdict, an OpenAI model through the Responses API, with read and
  search over the worktree as function tools, gives the verdict that decides. At most five gate
  rounds with fixes, then `needs_human` with both verdicts, which the user can accept over the
  gate (SF-047 amendment above); a per-ticket token ceiling. Every
  change that reaches the branch passes it, including a fix asked during human review. Without
  an OpenAI key the gate is off and the Claude verdict decides.
- **Git at Clean.** The Implementer writes `.software-factory/<ticket>.mr.md`; the factory adds the
  Patch's paths, makes one commit and rebases onto the target. A conflict aborts the rebase and
  hands the job to the user.
- **Start.** The dashboard's Start button or `sf start`.
- **Process.** A job's turns, reviews and gate run in a process of their own, so a restart of
  `sf serve` does not interrupt them.

## Considered options

- ChatGPT reviewing through a scheduled task (ADR-0002): keeps the planning conversation, but the
  Idle gap is the schedule's interval.
- ChatGPT reviewing through MCP Events (SF-016): no Idle gap, but the transport above.
- Claude reviewing alone: simplest, but a model reviewing work of its own kind shares its blind
  spots. Kept as the first stage, where it is cheap and has the whole repository.

## Consequences

- Removed: MCP Events, OAuth and Auth0, the execution tools over MCP, the Reviewer block,
  `sf ticket`, `sf events`, the nudge, the snapshot ref and the three-way diff check.
- An OpenAI API key and per-review API cost; the planning conversation is not online at review
  time, which the review brief replaces.
- The iteration limit counts Fix sections, so a message of the user does not use it up.
- ADR-0003 still holds for the Implementer; the reviewers are separate sessions. ADR-0004 holds
  except that MR preparation is the factory's.

## Amendment 2026-11-14 (SF-214): the joint round

What changes: on a job with the Claude review, both reviewers review each iteration in the same
round, at the same time. The gate no longer waits for a clean Claude verdict. An iteration is
Clean only when both verdicts are clean; the fix items of both make one Fix section, an item both
raise is one item and one ledger entry, and each item names who raised it.

Why: the user's decision, to cut a review cycle's wall-clock time while keeping the Claude
review's findings (about a third of the serious findings on company code). On 2026-11-13, over
the product workspaces' jobs, 9 of 44 Claude verdicts were `fix`, so the gate never saw those
iterations, and after a clean one the gate said `fix` in 16 of 33: each reviewer's findings cost
an iteration of their own.

The rest of this ADR stands.

## Amendment 2026-11-16 (SF-131): the Codex gate is the main reviewer

What changes: the Codex gate is the main reviewer. The Claude review runs only on a ticket whose
Task file says `review: claude`, or, with `SF_CLAUDE_REVIEW=always`, on every ticket but those that
say `review: codex`; with the gate off it reviews every job. A job without the Claude review has
the gate as its only reviewer, at gate level `full` on every iteration, and `SF_GATE_MAX_ROUNDS`
does not apply to it. Fix sections are capped at 3 (`SF_MAX_ITERATIONS`); at the cap Accept takes
the iteration whatever the last verdict, and its open findings are listed in the MR text.

Why: the audit of 2026-11-07 (`docs/audits/2026-11-07-audit.md`): the gate found 94 blocker or
major items (58 fixed), the Claude review 20 (6 fixed) for 18% of the cost, and jobs with 4 or more
iterations were 36% of the cost. The user agreed to a two-week experiment.

The rest of this ADR stands, read with this amendment.

## Amendment 2026-11-16 (SF-292): the iteration limit counts rounds without progress

What changes: `SF_MAX_ITERATIONS` no longer counts Fix sections. It counts review rounds without
progress: a round that asks for a Fix section while the ledger holds no fewer open blocker and
major entries than after any earlier such round of the job, or that reopens a fixed or left
entry. The first such round only sets the low, and the round that reaches the limit has its Fix
refused. This supersedes "The iteration limit counts Fix sections" in Consequences, and "Fix
sections are capped at 3 (`SF_MAX_ITERATIONS`)" in the SF-131 amendment: the cap is on the
rounds without progress. What stays: at the cap Accept takes the iteration whatever the last
verdict, with its open findings listed in the MR text; a message of the user does not use the
limit up, nor do the user's Must fix, Simplify and the Tests Fix; the job's `fixes` still counts
every Fix section.

Why: the user's decision of 2026-11-16 (SF-290, limits stop loops, not hard work), after a large
change that was still converging stopped at three Fix sections. A job that never makes progress
stops where it stopped before; one whose reviews keep finding less goes on. Churn and disputes
stay the brakes for real loops.

The rest of this ADR stands.

## Amendment 2026-11-16 (SF-293): the gate's cap counts rounds without progress

What changes: `SF_GATE_MAX_ROUNDS` no longer counts every gate round with fixes. It counts the
gate's fix rounds without progress, by the judgement of the SF-292 amendment above on the
round's merged ledger, and never the first fix the gate asks for. A job that keeps lowering its
findings may so have more than five gate rounds with fixes; one that makes no progress stops
where it stopped before. This supersedes "At most five gate rounds with fixes" in the
Decision's Gate item and "`SF_GATE_MAX_ROUNDS` stays the cap" in the SF-052 amendment: it is the
cap of the gate's rounds without progress. What stays: at the cap the job is `needs_human` with
both verdicts, which the user can accept over the gate; a Claude fix of the same round applies
alone; the per-ticket token ceiling.

Why: the same decision of 2026-11-16 (SF-290): a count of every gate fix stopped changes that
were still converging, and two rules for one loop would stop the same job at different moments.

The rest of this ADR stands.

## Amendment 2026-11-16 (SF-295): the user's message at a limit stop starts the counts again

What changes: when a job has stopped at `SF_MAX_ITERATIONS`, at `SF_GATE_MAX_ROUNDS` or at the
gate's token ceiling, a message of the user to it starts all three counts again, and so does a
new request of the user (a message or a quick fix, SF-328-4) to a job ready for review or handed
over: the rounds
without progress of the two amendments above count from zero, and the token ceiling counts from
the tokens used so far. The ceiling, since SF-294 `SF_GATE_MAX_TOKENS` for every started 2,000
changed lines of the job's change, is so a ceiling between two such messages, not one per
ticket: this supersedes "a per-ticket token ceiling" in the Decision's Gate item and "the
per-ticket token ceiling" among what the SF-293 amendment says stays. After the stop at
`SF_MAX_ITERATIONS` the message also carries the findings the refused Fix held back. What stays:
without a message of the user at such a stop, or a new request of the user to a job ready for
review or handed over, no count starts again; the fewest open findings a
round must beat are kept; between the user's decisions the ceiling still protects the
subscription's limits.

Why: the user's decision of 2026-11-16 (SF-290): going on after such a stop must not need a
setting edited and `sf serve` restarted. The user who answers the stop has looked at the job and
decided to spend more on it.

The rest of this ADR stands.

## Amendment 2026-11-16 (SF-297): an important ticket is not stopped by the three loop limits

What changes: a ticket whose Task file says `important: true` (read once, at Start) is not
stopped by `SF_MAX_ITERATIONS`, by `SF_GATE_MAX_ROUNDS` or by the gate's token ceiling.
Everything else that stops a job still stops its job: churn, a disputed contest, an escalation,
the turn limit, failing tests, a failure, a usage limit and the user. For such a ticket this
lifts the caps of the SF-292 and SF-293 amendments and the token ceiling of the SF-295 amendment
above; "The token ceiling protects the subscription's limits" (the SF-039 amendment) does not
hold for it.

Why: the user's decision of 2026-11-16 (SF-290): when a task is important and complex, these
limits go. The price is said plainly: reviewers that keep finding new, narrower items spend
rounds until one of the stops above ends them, and one job can use up the plan's allowance.

The rest of this ADR stands.

## Amendment 2026-11-20 (SF-310): the factory's notes stay off the MR text

What changes: the MR text is the Implementer's text and the factory's `### Checks` line, nothing
more. The factory's four notes (`### Nits not applied`, `### Simplifications not applied`,
`### Review findings not fixed` and `### Accepted over a stop`) are shown on the job's Merge
request screen, under the text, with the same lines; they never go into the commit, `mr.md`, the
hand-over's message or the merge request. Read the five sentences above that put them in the MR
text ("Clean go into the MR text as `### Nits not applied`", "The MR text lists the accepted
risks, contests and nits left", "Skip prepares the MR with the suggestions listed", "its open
findings are listed in the MR text" and "with its open findings listed in the MR text") as
"listed on the Merge request screen".

Why: the user's decision (SF-310): the MR text is the description colleagues read and the message
of the commit they review, and the factory's notes are its process, not the change. A product
merge request received a contested nit with its ledger id and the argument between reviewer and
Implementer.

The MR text turn is also told who reads the text: the colleagues who review the merge request,
with no ids of decisions or findings and no word of who decided what or how the change was made
(the user's decision D-2 of SF-310-2). A text that holds one of the notes' headings, or an id of a
decision or a finding outside code, is refused (`mr_text_invalid`), and the refusal names the
lines of the description to delete, so the text of a job prepared before this amendment can be
cleaned on the Merge request screen and pushed.

The rest of this ADR stands.

## Amendment 2026-11-23 (SF-313): a quick fix is committed without a review round

What changes: `sf quickfix` on a job ready for human review or handed over runs one Implementer
turn, then MR preparation as after a clean round, with no Claude review and no Codex gate, while
the change since the tree the user had (the hand-over's saved commit or the prepared commit, the
user's checkout edits included) has at most `SF_QUICK_FIX_MAX_LINES` added plus deleted lines
(default 30) in at most `SF_QUICK_FIX_MAX_FILES` files (default 2), no binary or submodule entry,
no path the gate level's path rules name (sensitive paths, the Task's `may_touch`, security words,
`SF_GATE_FULL_PATHS`, agents' instructions files), no path outside the Task's scope, and can be
read. Otherwise the job falls back to the full loop by itself, with the reasons in its events.
Read the sentences "Every published iteration is reviewed" and "including a fix asked during
human review" with this exception. The guard's scan, the test step and the commit-tree check
still run on every quick fix.

Why: the user's decision (SF-313): small changes after the hand-over must be cheap. A one-line CSS
fix sent with `sf say` to a handed-over job took a 20-minute turn, then a Claude review and a
Codex gate over the whole 29-file change: over an hour, like a new ticket.

The rest of this ADR stands.

## Amendment 2026-12-11 (SF-360): Accept settles ledger findings

What changes: an Accept over a ledger stop (`review_churn`, `review_disputed`) settles the findings
it covers as accepted risks for the rest of the job: the ledger's open entries, the disputed
contests and the blocker and major items of the iteration's gate become `accepted_risk` entries,
with the note `Accepted over <stop code> in iteration N.`; a gate item without an id gets one. The
settlement is written once the marked paths are checked, before the guard and the branch and target
checks, so a Guard fix, a busy branch or a failed target leaves it in place, and an Accept retried
after such a failure reuses the same ids. The reviewers see the accepted entries among the settled
findings and are told to give their id in `reopens` when they report the same defect again; a
repeat by id or in the same words is dropped, as for a risk the user accepted with `sf settle`.
The Merge request screen lists the accepted entries under `### Review findings not fixed`. For
ledger stops this supersedes the clause "the open findings are recorded as not applied"; fixes the
user decided stay pending, and the gate's nits stay unapplied.

Why: the coordinator's decision under the user's standing delegation for factory tuning: one Accept
per finding is enough. An Accept that recorded the findings only as not applied lost them at the
next round: a Guard fix after the Accept ran the reviews again, a reviewer raised an accepted
finding again in other words, and the job stopped over it a second time.

The rest of this ADR stands.

## Amendment 2026-12-13 (SF-405): Git after the push, and the delegated Skip

What changes, Git at Clean: the one commit and the rebase onto the target hold until the branch's
first push. The User's decision of 2026-12-13 11:50: when a pushed branch conflicts with main, the
factory merges main into the branch with a merge commit, Claude resolves the conflict, then the
Fix, one commit on top and a plain push, without rebase and without force push. A pushed branch is
never rebased, amended or force-pushed; the automatic landing's recovery
(`factory/src/execution/auto-land-recovery.ts`) merges the base in, its conflict turn resolves the
files and the factory commits the merge, and Clean adds one commit on top of it (ADR-0004's
amendment of the same day).

What changes, the simplification pass: in the workspace `software-factory` with `auto_land` on, the
User's standing approval of 2026-12-13 delegates Skip to the factory: suggestions offered there are
skipped by the rule (`simplify.json` `skipped_by: rule`, the `simplify_chosen` event `by: rule`)
and MR preparation goes on as after the User's Skip. Goals does not count that Skip as the User's
Accept. In every other workspace Skip and Simplify stay the User's.

Why: the factory lands its own ready jobs (SF-405). A rebase or force push of a branch with an open
merge request rewrites what reviewers and the host already saw; a merge commit and a fast-forward
keep it.

The rest of this ADR stands.

## Amendment 2026-12-09 (SF-424): Simplification is opt-in

What changes: the simplification pass runs only when `SF_SIMPLIFY` is exactly `on`; unset, empty,
`off` or any other value leaves it off, and a clean job with fix rounds goes straight to MR
preparation. The dashboard no longer offers Simplify: at a `simplify_offered` stop its primary
action is Skip, and `sf simplify` stays the way to apply the suggestions. The pass itself, the
command and the workflow's simplify step are unchanged.

Why: the dashboard cleanup's decision 21 of 2026-12-09, "remove Simplify and stop the step". The
pass cost about $11 a week, and the user accepted four of its 45 offers.

The rest of this ADR stands.

## Amendment 2026-12-30 (SF-738): Quick fix is withdrawn

What changes: the amendment of 2026-11-23 (SF-313) no longer holds. A change that the user asks
for at a job ready for review or handed over takes the whole round, as `sf say` starts it: the
Implementer, the reviews, the tests and the preparation. First the dashboard loses it (SF-738):
the button in both places of the job's page and its request. `sf quickfix` in the terminal goes
later, together with the part of the engine that carries a quick fix out, with its two limits in
the settings and with its tests. A quick fix that is still open then takes the whole round. What
old jobs recorded about their quick fixes stays readable: in their Stream, in Stats and in their
saved settings.

Why: the user's decision. From 25 November to 10 December 2026 a quick fix was asked for 14
times. Each time the change was too large or touched a path that needs a review, so it took the
whole round anyway. A second way to ask for the same thing saved no review and cost a choice on
the page every time.

The rest of this ADR stands.

## Amendment 2027-01-01 (SF-754): a repair covers every case of the same defect

On 2026-12-31 the user agreed to a proposal of the watcher (ADR 0008). A repaired finding often came
back a round later in another field, another kind of record or another way in, so one cause took
several rounds.

- **The reviewers** name in one item every place and case with the same defect that they can show, not
  the first one they find.
- **The Implementer** looks for the places and cases with the same defect before it repairs a blocker or
  major item, and repairs together all that the Task covers. The item's note in the Report names them. One
  that lies outside the Task stays as it is, and the note says so.
- **The next review** checks that list. A place that it misses shows that the settlement is wrong, so the
  item is reopened by its id, as "how the review loop ends" above says. A narrower variant of a settled
  finding is still not raised.
- **Nits stay out of it**: nobody searches for the other places of a nit.
- The steps of a workspace's own and the last review stay as they are, because they see neither the Report
  nor the ledger.

## Amendment 2027-01-01 (SF-755): the rest of Quick fix goes in four parts

The user's yes of that day to taking out what the amendment of 2026-12-30 left for later. Each part lands on
its own, one after the other, and the factory works after each.

1. **The command.** `sf quickfix` goes, with the tests that start a quick fix. Nothing starts one any more. One that
   was asked for before ends as it began, with the exception from the reviews.
2. **The engine.** What carries a quick fix out goes, and the exception with it. A request that still waits with the
   old mark counts as a message. A job that still has the mark takes the whole round. One whose reviews were
   skipped before the update goes on from the step where it stands, and the factory does not merge it by itself,
   because that round has no clean verdict.
3. **The two limits in the settings.** They have no effect any more. A settings file or a saved job that names them
   still loads.
4. **What is left** of it in the data of the tests and in the documents.

A document changes with the part that makes it wrong. What `docs/SECURITY.md` and `docs/guide/trust-model.md` say
about the exception goes with the second part, and the rows of the two limits go with the third. Until then these
places may still name the command.

## Amendment 2027-01-01 (SF-758): the page of a landed job says who merged it

Finding 1 of the audit of that day (`docs/audits/2027-01-01-readiness.md`), with the user's yes to its
correction. On the Merge request page the step of the merge was done as "Merge when the checks pass" for every
merge, also for five that were made outside the factory and have no passing check in its records.

- **Merged by the factory.** The job's log holds the merge that the factory made. Where the last check before
  it passed, the step says so, because the factory then merges that very change at once. A check that failed
  before that one takes nothing away. In every other case the step says only that the factory merged it, because
  without a test command it merges without a check.
- **Merged outside the factory.** The log holds only that the merge was found on the host or in the base branch.
  The step says this, and what the last check gave that had ended by the time of the merge: passed, failed, cut
  short, or none. The card no longer says that the factory landed the change.
- **Nothing is guessed.** No record is changed afterwards. A check that ends after the merge proves nothing for
  it and stays in the Stream. Where the time of the merge is not known, the step names no check. Where the log
  names no merge at all, the step says only that the change is merged.
