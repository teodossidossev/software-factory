# Code and project readiness, 1 January 2027

**Keep the factory in daily use with one person in charge. Close two gaps before giving
it more autonomy.** A plan revision can qualify a decision the person made. The archive can
also give the same assurance for a checked merge and for one whose check failed. Both affect
the two moments the [vision](../VISION.md) reserves for the person, planning and accepting the result.

I would finish this phase with those corrections and a verification run. The workflow engine
has earned its place. The evidence gives little reason for another broad rewrite.

| Assessment | Score | Basis |
| --- | ---: | --- |
| Progress since [27 December](2026-12-27-workflow.md) | **9/10** | All five changes selected by the 28 December code audit landed. Ten standalone runs finished. Far fewer code jobs stopped for help. Evidence at merge weakened. |
| Code quality | **7/10** | Strong recovery tests and reusable checks on the Git tree. Two reproducible errors at the boundary between records and what they promise. Changes often span many modules. |
| Project for the intended single operator | **8/10**, previously 7 | A person can run several jobs, ask questions, reopen results and inspect cost. Independent verification of decisions and exceptional merges still takes work. |

These are judgments about readiness. A score of 8 does not mean 80% of a backlog is complete.
The scope is the factory's own workspace at `e3cc8747` (#1005), the installed revision at the
start of the audit. The checkout advanced to `3f0f5e4d` during the review. That change was an
ADR only. No product workspace is in the sample.

## Findings in priority order

### 1. Defect: an archived merge can look verified when its check failed

**Cause.** In `factory/src/dashboard-delivery.ts:249–258,276–295`, a merge or archive marks
“Merge when the checks pass” done. The latest check only changes the retry text. The archive
uses this same calculation at lines 364–375. `factory/web/job-delivery.ts:389–420` renders
the result and attributes the landing to the factory. The automatic landing code can also
discover a merge that already happened (`factory/src/execution/auto-land.ts:450–472`).

**Observed cost.** Calling `archivedMrView` for the five exceptions below and a verified
control, SF-751, returned automatic mode and the same completed merge step with no detail
in all six cases. SF-654 and SF-739 also showed a passing preparation test. That pass
covered a different tree. All five have an MR update reporting the merge. The records do
not identify who performed it or establish whether a separate check ran elsewhere.

| Task | Merge | Factory evidence for the final tree |
| --- | --- | --- |
| SF-642 | #765 · `5680e99f` | No merge check event. Preparation passed on another tree. |
| SF-654 | #757 · `ae59b443` | The failed check covered another tree. No matching pass. |
| SF-659 | #760 · `18c69e1c` | No merge check event. Preparation passed on another tree. |
| SF-661 | #773 · `85e19b24` | No merge check event. Preparation passed on another tree. |
| SF-739 | #982 · `78ed2244` | The host merged at 08:51:43 UTC on 30 December. The check of that tree failed at 09:05:06 UTC. |

**Added by the coordinator on 1 January.** The five were merged by hand, from outside the
factory, after the whole suite had passed on GitHub. For SF-642 and SF-739 the tested tree is
the merged one. SF-659 differs from it only in the words of six documents. SF-654 was tested
with SF-659 on top, and SF-661 with two small fixes merged in the same minute. The factory has
no record of these runs.

**Change and acceptance.** Keep the archive and the real merge time. Show how the merge
was observed separately from whether the final tree passed before merging. Preserve
failed, missing, late and different-tree results. Replaying these six histories should show
one verified merge and five exceptions. A later pass after a failed attempt on a different
tree should still qualify when it proves the final tree in time.

### 2. Defect: a targeted revision can contradict a protected user decision

**Cause.** For a planner's text, `factory/src/plan-protection.ts:618–655` checks that all
original lines survive together. A fresh continuation with no previous owner can join
the same item. `factory/src/plan-revision-targeted.ts:264–283,426–445` records corrections
when original lines change or disappear. An addition alone can escape that accounting.

**Reproduction.** I called `runRevision` with a simulated model, `targeted: true`, the planner
as last writer, one finding on phone layout and `decision: null`. The item under
`## Decisions` originally contained only the first line.

```markdown
- The user chose a compact layout on every screen.
  On phones use the wide layout instead.
```

The two-line answer passed as fixed with zero entries in “Decisions taken without asking”.
Directly replacing “compact” with “wide” failed. A separate new item under the required
heading passed. This proves an error in validation. I did not establish that a real job
acted on such a change.

**Change and acceptance.** Compare all text belonging to a fixed item before and after the
edit. Refuse an added qualification inside that item and leave the question for the person.
Keep separate clarifications possible. Cover lists, paragraphs and nested continuations.
The existing test at `factory/test/plan-revision-targeted.test.ts:590` allows an addition
to a planner decision. Preserve that distinction for unprotected text. See
[ADR 0006, 30 December](../adr/0006-workflow-engine.md#decision), lines 586–593.

### 3. Follow-up: the browser test can read the card before its drafts arrive

The first run saw zero draft rows where six were expected. The same assertion passed
five times in isolation. `factory/test/browser/job-page.test.ts:760,1018–1040,1344–1348`
waits for the stream to open and then counts the rows immediately. Wait for the first
draft row before counting all six. Preserve the keyboard, selection and redraw assertions.
The timing explanation is plausible. This run did not demonstrate lost user input.

## What the factory delivered

I grouped attempts by UTC creation time. The earlier cohort starts on 24 December at
06:45 and ends at the previous cutoff, 27 December at 12:28:40. The new cohort starts
there and ends at 1 January 00:00 UTC. SF-645 and SF-651 stay outside both cohorts,
as at the earlier cutoff. SF-651 subsequently merged. I counted jobs that produce code
separately from standalone completions. Documentation merges outside these jobs do not
enter the denominators.

| Measure | 24–27 Dec | 27 Dec–1 Jan |
| --- | ---: | ---: |
| Code attempts / tickets / merges | 129 / 124 / 123 | 92 / 92 / 92 |
| Attempts entering `needs_human` | 20 (15.5%) | 3 (3.3%) |
| Tickets with a `user_action` or `gate_overridden` event | 84 of 124 | 36 of 92 |
| Tickets with such an event in the first two minutes | 59 | 23 |
| Median minutes from first start to merge | 62 | 62 |
| Same measure for three-point tickets, 46 in each group | 71 | 62 |
| Successful attempt, median / 90th percentile in minutes | 58 / 203 | 62 / 153 |
| Median minutes for a full test run, all outcomes | 7.5 | 9.0 |
| Automatically archived after merge | 122 | 92 |
| Passing check on the merged tree | 123 of 123 | 87 of 92 |
| Checks reusing a test pass | 117 | 86 |

**The main gain is fewer interruptions and shorter long waits.** Typical elapsed time
held steady. Three automatic recoveries ended in merges. The slowest job took 250 minutes.
I used the first recorded merge time, including waits, and the nearest rank for the 90th
percentile in both cohorts. This gives 203 minutes for the earlier period, one minute
below the published estimate. An action can come from the coordinator. Preparation before
the job starts and conversations outside the job remain outside this clock.

For all 92 merges I checked ancestry in Git and compared the last `merge_checked` outcome,
time and tree to `merged_on_target.commit^{tree}` and the host's merge time. Of the 87
passes, one was fresh. For all 86 reuses the saved source iteration passed on the same
tree with the same command. Its start time matched the reuse reference. All 92 jobs had passing tests and browser
checks during preparation. Four of 111 test runs reported an unavailable result mentioning
a moving base. The previous audit's last 44 runs without this problem were a short sample.

### What the reviews and the costs say

- Codex reviewed all 92 jobs and returned 100 Fix verdicts in 233 rounds. Of 85 rounds
  with both reviewers, Codex asked for a fix in 38 and Claude in zero. This supports
  selective second reviews here. SF-643 had a final Claude-only round under the documented
  [light gate rule](../guide/running-jobs.md). A review per job does not guarantee that
  Codex read every final version.
- Summing `job.gate_tokens` across attempts and dividing by the points of merged tickets
  gives **469,339 → 777,084 tokens per point** (368 → 251 points). The recorded Claude
  job cost from `jobCosts` rose from **$2.51 to $2.76 per delivered point** at list prices.
  Amounts were incomplete or absent for 30 of 129 and 8 of 92 attempts. Both dollar
  amounts are lower bounds. They exclude planning and coordination. Neither measure
  establishes what the person paid or how much time they saved.
- The [linked bug window](../../factory/src/goals-delivery.ts) is 720 hours. No new
  delivery has reached it and I found no bug-link files for this workspace. Compare
  mature cohorts with known reporting coverage before relaxing review further.

### What changed beyond software delivery

Ten standalone runs recorded 56 step results and finished in a median of 41 minutes.
Five took a recorded answer. The factory can ask a question, carry earlier results into
later steps, use Codex on a skill step, judge a result, limit returns and reopen files.
Tests cover interruption and recovery, including a command whose outcome is unknown.
I did not observe all these conditions in one live run.

The [28 December audit](../code-audit.md) is a concrete example. SF-693 finished without
a merge. The five selected changes landed in #903–906 and #908, covering stop actions,
screenshot confirmation, Retry and Accept wording, obsolete screenshot mappings and failed
starts. The nine rejected suggestions retain their recorded rationale. SF-715 remains a
planned extension. At `factory/src/stats.ts:1058` the comparison includes reviews and plan
readers. Job steps, the last review, tests and end-to-end checks still lack their own rows
there. This limits cost comparisons across the workflow.

## Engineering assessment

The strongest design choice is that a job leaves evidence that can be inspected later.
It made it possible to distinguish a command that should wait for a person, a check that
can be reused, and a merge whose history needs explanation. The two defects show where
the interpretation of that evidence needs work.

| Physical TypeScript lines, including declarations | `aba490c6` | `e3cc8747` | Change |
| --- | ---: | ---: | ---: |
| Server and CLI | 120,889 | 133,360 | +10% |
| Dashboard | 24,838 | 34,093 | +37% |
| Combined | 145,727 | 167,453 | +15% |
| Tests and support | 224,127 | 270,536 | +21% |

I counted lines in Git archives of `factory/src`, `factory/web` and `factory/test`.
The size checker passed with 91 warnings among 506 modules. Those warnings alone warrant
no repair. The more useful measure is how much a change touches. Against the first
parent of each of the 92 merges, the median was ten TypeScript files in src and web.
Seven changes touched at least 20. Dashboard fixtures changed in 48 merges, page types
in 45 and both in 33. Keep the server-to-page type checks. When the next feature changes
one screen, measure whether its example data can live beside that screen without edits
to the shared fixtures. These counts include feature work and cannot by themselves
measure avoidable edits.

The factory supports configurable workflows within a defined set of actions.
`workflow-own.ts` expands workspace steps using existing bindings. The software workflow
still has a specific review and delivery model. This is a useful boundary for the intended
operator. The most valuable next proof of generality is one complete standalone run
that survives a restart after an answer, takes a bounded failure route and leaves a file
readable from the archive. Keep the existing stop when a command's outcome is unknown.

## Verification and disposition

I read the full implementations of the delivery comparison for linked bugs
(`goals-delivery.ts`), completed-run statistics, unusual-job selection, draft selection
and proposal answers. I traced selected paths through planning, workflow recovery, merge
checking, automatic landing, archived delivery, review metrics and cost accounting.
I used local Git objects and job records. I did not review every module, run the entire
unit suite, change a live job, deploy, or repeat the sandbox experiments.

| Check on Node 24.24.0 | Result |
| --- | --- |
| `npm run check-code`, `npm run typecheck`, `npm run build` in `factory/` | All passed |
| 21 selected files for workflows, plan changes, dashboard, Stats and watcher | 816 passed, 0 skipped |
| Merge checks and the three files implicated in the failed checks for SF-654 and SF-739 | 252 passed, 0 skipped on this revision |
| All 11 browser files | 196/197 first run, 5/5 isolated repeats of the failure, 197/197 second full run |

The SF-739 logs name `task-check-auto` and `workflow-agent-launch`. SF-753 subsequently
isolated those tests from the running factory's directories. SF-654's failed check named
`task-check-codex`. Today's passes cannot certify either historical tree.

<details>
<summary>Reproduce the local selection from factory/ after building</summary>

Use Bash with loopback listeners and the configured browser available. The commands use
Node's test runner directly so failures remain visible on the first attempt.

```bash
node --test --test-reporter=tap --test-concurrency=4 \
  dist/test/{skill-workflow-answers,skill-workflow-commands,skill-workflow-files,skill-workflow-judges,skill-workflow-codex}.test.js \
  dist/test/{workflow-answer-pause,workflow-command-guards,workflow-command-settings,workflow-file-edit,plan-revision-targeted,plan-revision-scope}.test.js \
  dist/test/{watcher,watcher-proposals,watcher-answers,stats,stats-checks,stats-plan-checks,dashboard-stats-client,dashboard-watcher-client,dashboard-own-workflow-editor,own-step-result}.test.js
node --test --test-reporter=tap --test-concurrency=4 \
  dist/test/{task-check-codex,task-check-auto,workflow-agent-launch,merge-check}.test.js
node --test --test-reporter=tap --test-concurrency=2 dist/test/browser/*.test.js
```

</details>

**Decision for this phase.** Findings 1 and 2 remain open. I would close them with the
archive replay and the targeted-revision cases above, then run the full suite on the
candidate revision. Stabilize the browser assertion alongside that work. Cost accounting,
the remaining Stats rows and mature defect counts can follow during supervised use.
This audit updated the [security record](../SECURITY.md) and [audit index](README.md).
It changed no runtime code.
