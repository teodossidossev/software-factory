# When a job stops

This page lists every reason a job can stop and wait for you, in plain words, with what to do for
each: the button on the dashboard and the `sf` command.

## Reading a stop

A job that stops for you is in `needs_human` with a **code**; a job that could not even start is
`failed` with a code. You see the stop:

- on the board, on a card with the reason in plain words and one button. The card does not show the
  code. A **decision** (the factory needs your choice; nothing failed) is never red, an **error** is.
  Where the card stands says who acts:
  - **Needs you, Answer**: a job in `needs_human` whose workflow step or Implementer asks you
    something. **Answer** opens the job at the question;
  - **Needs you, Decide**: every other job in `needs_human` that waits for you. **Decide** opens the
    job where you decide, or the Merge request screen after a failed or refused push. Only here,
    tickets of one workspace that stopped with the same code and the same message share one card, with
    a row for each that opens its job;
  - **Working, With the coordinator**: a stop that your connected coordinator answers, in a workspace
    that lands by itself. A stop that only you may decide stays in Answer or Decide;
  - **Needs you, Stopped, restart or archive** (folded): a `failed` job. **Restart or archive** opens
    the job, where these actions are;
- on the job's page: the state in the head, which says **Answer: a question for you** when a step of
  the workflow, a used-up limit of an edge or the Implementer asks you something (`workflow_question`,
  `workflow_edge_question`, `implementer_question`, `escalated`), and **Decide:** with the reason at
  every other stop ("Decide: Codex round limit reached"); and the **decision card** at the end of the
  Stream, where the Stream opens. You read and answer the stop there;
- in the terminal: `sf status` (the `ERROR` column) and `sf status my-app APP-12` (the message below
  the table); you also get a desktop or ntfy notification.

The decision card says what happened, what you have to do first on the factory's machine where that is
needed ("1. Fix it on this machine.", then "2. Go on"), and what each choice does. Where a stop takes
words, their field stands with the choices. *Restart…* and *Abort…* are in **Job ▾**. A stop of the past
stays in the Stream with its words and what became of it, and has no buttons.

When the card offers findings with ticks, you read and tick them there. The verdict above it keeps its
summary, its count and the findings that the card does not offer, and says "Its 2 findings stand in the
decision below." To read the whole verdict in one place, turn on **Show everything** above the Stream.

**The factory's message** at the end of the card is closed at first. It holds the recorded message and the
code. Read it when the card does not say enough: it names the findings, the files, the limit or Git's own
words.

In the tables below, "Card says" gives the reason and the button of the card in Needs you. The buttons
under "What to do" are in the decision card or in Job ▾, or on the Merge request screen after a failed or
refused push. Once the Implementer has begun, the card calls a Retry *Try again*, and *Run the tests* when
the workspace had no test command. The *Retry review* of the Claude review is *Try again* there too.

One table in the factory decides each stop: its kind (decision or error), the codes that share it
(for example `mr_rebase_failed` is shown as `mr_failed`), and the actions it offers, each shown only
while it applies. Accept can go ahead without a Claude review, and at the Fix round limit it
takes any verdict. The board, the job's page, the stop's plain explanation and the
factory's own checks all read it, so a button you see is one the command takes; the factory still
checks every action again when you press it.
A code the table does not know shows as "Stopped" with Send and Abort.

While the plain explanation is written, the card says "Explaining…" under its sentence. When it is there,
it stands in that place, and what you act on stays in sight under it: the findings with their ticks or
with *Accept risk* / *Must fix*, one field for a note or a message, or the simplification's suggestions.
The explanation names those buttons the same way ("the Must fix button next to R5"). The sentence and
the findings stay also when the explanation failed or is turned off.

## The actions

| Action | Button | Command | What it does |
| --- | --- | --- | --- |
| Send a message | Send; *Tell it to go on* (sends "Go on." when the box is empty) | `sf say my-app APP-12 "<message>"` | A new Implementer turn in the same session; its iteration is reviewed as usual. Available where the stop and workflow offer it. |
| Accept | Accept and prepare MR…; Skip (for the simplification pass) | `sf accept my-app APP-12` | Go on to MR preparation over a stopped gate, a ledger stop or a stop of the workspace's tests or e2e specs (`tests_failed` or `e2e_failed`: without passing them; the job records it, and so does the MR text where it lists the checks) when the last Claude review of the iteration is clean, or when the job has no Claude review (the Codex gate alone reviews it, `SF_CLAUDE_REVIEW`); at the Fix round limit whatever the last verdict. The items not applied are recorded and listed on the Merge request screen (under "Accepted over a stop", with "No reviewer passed iteration N." when only the gate reviewed and it failed or ran out of budget), and the nits and the ledger's findings not fixed are listed on the Merge request screen too, never in the MR text. |
| Settle a finding | *Accept risk* / *Must fix* on the finding | `sf settle my-app APP-12 R7 accept\|fix [note…]` | Accept an escalated or contested finding as a risk, or decide that it must be fixed, at an `escalated`, `review_disputed` or `review_churn` stop. After the last one at `escalated` or `review_disputed` the job goes on by itself; at `review_churn` the decision is only recorded and the job waits for you. |
| Retry the review | Retry review | `sf review my-app APP-12` | Runs the failed Claude review again on the same iteration. |
| Retry MR preparation | Retry | `sf retry my-app APP-12` | MR preparation again, without a new review. |
| Simplify | none: the command only | `sf simplify my-app APP-12` | One Fix section "Simplify" from the simplification pass's suggestions. The dashboard offers Skip alone. |
| Push again | Push again | `sf approve my-app APP-12 --commit <full OID>` | The push again, after a failed push. |
| Restart | Restart… | `sf restart my-app APP-12 [--keep-files]` | A new job from the current Task file on a fresh worktree and branch. |
| Abort | Abort… | `sf abort my-app APP-12 [--discard]` | Ends the job; the branch and the worktree stay (`--discard` removes both, unless the job had not made them yet). A workflow that ends while Abort stops it is completed, and Abort is refused. |
| Raise a limit | Restart… | edit the workflow limits, then `sf restart my-app APP-12 --keep-files` | Restart to pick up new limits. At a review or gate limit, *Tell it to go on* can start the count again without changing a setting. See [The limits of the reviews](#the-limits-of-the-reviews). |

<a id="technical-failures-the-factory-tries-once-by-itself"></a>

## When the factory tries again

At a technical stop listed below, the factory tries again five minutes after the stop if it
can read the workflow and the phase has attempts left. The card and Stream show the time.
The stop notification waits while an attempt is pending. Act first to cancel the retry.

| What the factory does | At these stops |
| --- | --- |
| Sends "Go on." | `session_failed`, `turn_failed`, `workflow_auth_refresh_required` (a sign-in failed) |
| Retry | `own_step_failed`, a sign-in that failed at a workflow step before the first change, `tests_unavailable` (but none in a workspace without a test command, where only that setting helps), `e2e_unavailable`, `fetch_failed`, `last_review_failed`, `dashboard_screenshots_missing` (the dashboard's screenshots are not complete), and `workflow_floor_unmet` (a required check is missing) when its message offers `sf retry` |
| Retry review | `review_failed` |

Every other stop waits for you at once, and so does one of these when the message is a usage limit
or when the Claude login could not be renewed.

The workflow steps before the first change, the Implementer's turn, the review round and the MR
preparation each have their own attempt. A phase gets a new one after it ended well, or after you
moved the job on from a stop yourself.

To change the number, set `technical_failure_retries` in the workspace's workflow file
(`~/.config/software-factory/workflows/<workspace>.yaml`), or for all workspaces at once in the
shared file ([Settings all workspaces share](planning.md#settings-all-workspaces-share)): a whole
number from 0 to 3. `0` turns the attempts off; without the setting it is 1.

```yaml
schema_version: 1
extends: classic
limits:
  technical_failure_retries: 0
```

The number counts for jobs started afterwards; a running job keeps the one it started with. To see
it, open the workspace's default workflow from **Settings** › **Workflows**, a page called "Classic in
garden-app" for example, and choose **YAML**: it stands under **The whole workflow in force**.

## Decisions: the factory needs your choice

| Code | Card says | What it means | What to do |
| --- | --- | --- | --- |
| `escalated` | Question for you · Decide | The Implementer answered a finding as `escalated`: it turns on something only you know. The questions are in the message and on each finding. | Settle each one: *Accept risk* (`sf settle … R7 accept`) or *Must fix* (`sf settle … R7 fix "use the UTC date"`). When nothing is left to settle the job goes on by itself (a Fix section for the "must fix" ones, else the review again). Your *Must fix* runs even at the Fix round limit: the limit applies again at the next review. Or answer with Send. |
| `implementer_question` | The Implementer waits for your answer. · Answer | The Implementer changed nothing and asks something: its Report's "Open questions" are in the message (at most 400 characters; the whole Report is on the job's page). The factory stops at MR preparation instead of looking for an MR text. | Read the question, answer with Send a message (`sf say`): the Implementer goes on with a new iteration. Or Abort. |
| `unreviewed_change` | Changed after review · Decide | The worktree changed again after the review of iteration 2, in README.md: something rewrites these files at every MR preparation (the workspace's test command, or the MR text turn). | Send how to leave them as reviewed (for example, a test command that writes nothing the change holds), or Abort. |
| `review_disputed` | A reviewer disputes a contest · Decide | The Implementer contested a finding with evidence, and a reviewer raised it again. | Settle each disputed finding (*Accept risk* / *Must fix*); the job goes on by itself, a *Must fix* even at the Fix round limit. With a clean Claude review you may instead Accept and prepare MR. |
| `review_churn` | Fixes keep making findings · Decide | The loop no longer converges: a fixed finding was reopened a second time, or every blocker and major of a round was caused by earlier fixes. | One question, three answers: Accept and prepare MR (`sf accept`, if Claude is clean or did not review), continue (`sf say` with the one thing worth fixing; a settlement here is only recorded), or back to planning (`sf abort`, rewrite the Task file, `sf restart`). |
| `gate_rounds` | Codex round limit reached · Decide | After its first fix, Codex asked for fixes in `SF_GATE_MAX_ROUNDS` (default 5; the job's own [`stalled_gate_rounds`](#the-limits-of-the-reviews)) review rounds that made no progress (no fewer open blocker and major findings than the fewest before, or a fixed or left one reopened); the last fix was not applied. Rounds that lower the findings do not count. | *Tell it to go on* (the count starts again), send the one item worth fixing, or Accept and prepare MR (with a clean Claude review, or on a job without the Claude review). No setting needs changing. |
| `gate_budget` | Codex token budget used up · Decide | The gate's tokens for this job reached its budget: `SF_GATE_MAX_TOKENS` (default 5,000,000) for every started 2,000 changed lines of the change. Both numbers are the job's own [`gate_token_budget`](#the-limits-of-the-reviews). | *Tell it to go on* (a new budget from the tokens used so far), Accept and prepare MR (with a clean Claude review, or if Claude did not review), or Send a direction. |
| `iteration_limit` | Fix round limit reached · Decide | `SF_MAX_ITERATIONS` (default 3; the job's own [`stalled_review_rounds`](#the-limits-of-the-reviews)) review rounds made no progress: each asked for a Fix while no fewer blocker and major findings were open than after any earlier one, or reopened a fixed or left one. Rounds that lower the findings do not count; the Fix of your own *Must fix* never stops here. The refused findings stay open in the ledger; the stop lists the open blocker and major ones, and its message says how many the last review raised and how many were carried from earlier rounds. Two more limits can stop a job here, where its workflow sets them: a number of its own on the way from the reviews back to the Fix, which limits the Fix rounds the reviews may send in all ("The reviews sent this job 3 Fix rounds, the most it gets."), and the rounds of the whole job ("This job reached its limit of 3 rounds."). | *Tell it to go on*: the Implementer gets the held-back findings and the count starts again. Only where the workflow sets that number of its own, the job gets one more round at that limit, and the next review with findings stops the job again. Or Accept and prepare MR (the iteration as it is, whatever the last verdict: the open findings go unapplied and are listed on the Merge request screen), send a direction, or Restart… with a better Task file. |
| `max_turns` | Turn limit reached · Decide | A turn used all `SF_MAX_TURNS` steps (default 150) without changing files, while repeating a call, or twice in a row. A turn that was making progress goes on by itself `SF_TURN_LIMIT_CONTINUES` times first. | *Tell it to go on* (`sf say … "Go on."`), or with a hint. For big tickets raise `SF_MAX_TURNS` (for example 300). |
| `tests_failed` | Tests keep failing · Decide | The workspace's `test_command` still failed after two Tests Fix rounds (the Implementer got the command and the end of its output each time). The message names the command and the exit code (or the timeout, or the parts that failed on GitHub). | Accept and prepare MR (`sf accept`, with a clean Claude review, or on a job without the Claude review): the MR goes on without passing tests, and where its text lists the checks it says "Tests: failed." Or tell the Implementer what to do (Send): its iteration is reviewed and the tests run again. A Tests Fix does not count toward `SF_MAX_ITERATIONS`. |
| `e2e_failed` | E2E specs keep failing · Decide | The workspace's `e2e_command` still failed after two E2E Fix rounds (the Implementer got the command, the failing tests it named and the end of its output each time). The message names the command and the exit code (or the timeout). | Accept and prepare MR (`sf accept`, with a clean Claude review, or on a job without the Claude review): the MR goes on without passing e2e specs, and where its text lists the checks it says "End-to-end tests: failed." Or tell the Implementer what to do (Send): its iteration is reviewed and the tests and e2e specs run again. An E2E Fix does not count toward `SF_MAX_ITERATIONS`. |
| `simplify_offered` | Simplification offered · Decide | After a job with fix rounds was found clean, the simplification pass names what the fixes added that the Task does not need. The pass runs only with `SF_SIMPLIFY=on` or where a settings file has the line `simplify: {enabled: true}` under `steps:`; `enabled: false` there keeps it off. | Skip (the dashboard's button, or `sf accept`: MR preparation, the suggestions listed on the Merge request screen), or run `sf simplify` (one Fix section "Simplify", reviewed as usual). |

### The limits of the reviews

Set the review limits to freeze at Start in the workspace's workflow file
(`~/.config/software-factory/workflows/<workspace>.yaml`), or for all workspaces at once in the
shared file ([Settings all workspaces share](planning.md#settings-all-workspaces-share)):

```yaml
schema_version: 1
extends: classic
limits:
  stalled_review_rounds: 4
  stalled_gate_rounds: 3
  gate_token_budget: {tokens_per_block: 8000000, changed_lines_per_block: 2000}
```

Each can stand alone, but the token budget always needs both its numbers. A workspace's file that
says `extends: shared` keeps the shared file's other values. Where neither file sets a limit,
an explicit environment setting wins over the template and factory default. A job keeps the
limits it started with. Restart the job to take new limits.

## Errors of the Implementer's turn

| Code | Card says | What it means | What to do |
| --- | --- | --- | --- |
| `session_failed` | Implementer session failed (Usage limit reached when the message is a usage limit) · Decide | The Claude Code session errored or ended without a result. A usage limit normally parks the job instead (`waiting_limit`), also while the MR text is written. | Read the message; *Tell it to go on* (`sf say`), or Restart…. After a usage limit, wait for the reset and then tell it to go on. Check that `claude` is still logged in. |
| `turn_failed` | Implementer session failed · Decide | The turn ended with an error result other than the turn limit. | As `session_failed`. |
| `permission_mode_mismatch` | Implementer session failed · Decide | The session did not report permission mode `auto` (your Claude Code settings or version forbid it). | Check your Claude Code settings (`~/.claude/settings.json`, managed settings) and version, then *Tell it to go on* or Restart…. |
| `sandbox_unavailable` | Sandbox unavailable · Decide | Claude Code's sandbox could not start (on Linux it needs bubblewrap). | Install or fix the sandbox (see [Install](install.md#prerequisites)), then *Tell it to go on*. |
| `publish_failed` | Iteration not published · Decide | The factory could not write the iteration's Report and Patch (a disk or Git error). | Fix the cause in the message (disk space, permissions), then *Tell it to go on*. |
| `tool_stalled` | Command hung · Decide | A Bash command of the Implementer hung twice in one chain: open longer than `SF_TOOL_STALL_MIN` (default 10 minutes) with no process of it running, or longer than 65 minutes. After the first hang the factory ended the turn and sent its instruction again, with a note naming the command; the message names the command that hung again. | Tell it how to run that command so it cannot hang (Send), or *Tell it to go on*, or Abort. |
| `serve_restarted` | Interrupted by a restart · Decide | `sf serve` started while the job was `working` and its runner was gone (the machine rebooted, the runner was killed). The session is kept. | *Tell it to go on*, or Restart…. |
| `branch_in_checkout` | Stopped · Decide | A turn was refused because your checkout has the job's branch checked out (or the worktree could not be put back on it). | Switch your checkout to another branch, then Send. |

## Errors of a workflow step before the first change

A workflow can consist of the workspace's own steps alone. It has no Implementer to tell anything: a
message is refused. When the factory knows which step an error stopped at, the card names it in place of
the reason below, for example "Count letters failed".

| Code | Card says | What it means | What to do |
| --- | --- | --- | --- |
| `own_step_failed` | Workflow step failed · Decide | The step gave no answer that fits, ended with an error or reached its time limit, or its answer could not be saved, and its workflow names no step to go on with. Or the step asks for changes (`findings: fail`) and the workflow names no step that makes them; the headline then says how many, and the comments are in **Reviews** above the Stream. | Read the message, then Retry (`sf retry`) or Abort…. |
| `own_command_failed` | Workflow command failed · Decide | The step's command ended with an exit code other than 0, or did not leave the files that the step names, and the workflow names no step to go on with. Or it did not start, because a file that an earlier step left is missing or was changed; the message names it. | Read the message and the lines of the step on the job's page, then Retry (`sf retry`) or Abort…. |
| `own_command_unknown` | Workflow command has no result · Decide | The command was killed, reached its time limit or was cut off, by a pause or a restart of the machine for example. Nobody knows what it did. | Check first what it did. Retry (`sf retry`) runs it again from the start. **It passed** and **It failed** (`sf answer <workspace> <ticket> yes` or `no`) go on without running it. Or Abort…. |
| `workflow_question` | The first sentence of the question · Answer | A step of the workflow asks you something. | **Yes** or **No**, with words if you like, on the job's page or with `sf answer`. Yes goes on. No goes where the workflow says, or the step asks again. With drafts to tick there are [three answers](#a-question-that-offers-drafts). Or Abort…. |
| `workflow_edge_question` | The whole question · Answer | A step sent the work back as often as the workflow allows, and its last result is still a failure. The workflow asks whether that result is good enough. | **Yes** or **No**, with words if you like, on the job's page or with `sf answer`. Yes goes on as after a pass. No sends the work back once more. Or Restart… or Abort…. |
| `workflow_auth_refresh_required` | Agent sign-in required · Decide | The agent's sign-in ran out. | Sign in to the agent on this machine, then Retry. |
| `sandbox_unavailable` | Workflow agent sandbox could not start · Decide | The step's agent or command could not start in bubblewrap. The message names the cause. | Fix the cause, then Retry. |
| any other code | Workflow stopped · Decide | The workflow used up a limit, its saved records cannot be read, or a skill or a setting that the job saved cannot be used. | Restart… or Abort…. |

The buttons are on the job's page. Retry, and Resume of a paused job, first follow an answer that was
saved and not followed yet; otherwise the step runs again. Retry gives it the job's own copy of the
Task file, Resume the Task file as it is then.

### A question that offers drafts

A question can offer the drafts of an earlier step ([how a workflow asks for
it](planning.md#a-workflow-of-your-own)). Its card has a tick at each draft, with the name, the title, the
points, the reason and the file. The question stands above them up to its question mark; when it goes on
after that, its whole text opens under **The whole question**. There are three answers, each with words of
your own if you like:

- **Yes, these 2: 4 points** goes on with the ticked drafts. The button counts them and adds up their
  points; when one of them has none, it leaves the points out. Before the first tick it is off.
- **Yes, but none of them** goes on without a draft.
- **No, write them again** runs the step that wrote them again, with your words. The line beside it says
  how often the workflow does that by itself. When this number is used up, the button says **No**, and the
  job then asks you a question of its own (`workflow_edge_question`). It says **No** too where the workflow
  does not go back to that step.

The names of the ticked drafts, or `none`, stand before your words in the answer. In the terminal you write
them yourself: `sf answer <workspace> <ticket> yes "D1, D3"`.

While the question stands, the row of steps has the number of drafts at the step that wrote them ("6
drafts"). In the Stream that step keeps its summary and its files and says "Its 6 drafts stand in the
question below." With **Show everything** the comments stand there too. A step that left no files shows its
comments in the Stream as always.

When the step has not run, its result cannot be read or it proposes nothing, the card is that of any other
question: the whole text, **Yes**, **No** and the field for your words.

## Errors of the reviewers

| Code | Card says | What it means | What to do |
| --- | --- | --- | --- |
| `review_failed` | Claude review could not run · Decide. At your own step after Implement: *Step* could not run, The answer of *Step* is saved, or 2 changes were not sent · Decide | The Claude review errored, ran out of its steps, or gave no valid verdict, and there was no Fix of the Codex gate to go on with: when the gate asked for one, the job goes on with it, and both review again in the next round. The job also stops here when the gate's Fix came over its token budget or at its round limit, or would itself have stopped the job (`review_churn`, `review_disputed`). Or [your own step after Implement](planning.md#a-step-of-your-own) errored, ran out of its steps, gave no valid answer or reached its time limit, or its Fix could not start (your checkout has the job's branch checked out, for example); the message then names the step. | Retry review (`sf review`). Refused with `review_off` when `SF_REVIEW=off`. If it keeps failing, raise `SF_REVIEW_MAX_TURNS` and restart `sf serve`. When your own step failed, Retry review runs the step again and then the reviews; a message (`sf say`) begins a Fix instead, and the reviews follow without the step. When only its Fix could not start, or its answer could not be saved in the job's progress, Retry review and a message both go on from that answer: they send its changes, without a second run of the step. |
| `gate_failed` | Codex gate gave no verdict · Decide | The Codex CLI exited with an error, timed out (`SF_GATE_TIMEOUT_MS`), or wrote no valid verdict. | Check `codex login` and the message; then *Tell it to go on* (the iteration is reviewed again), or Accept and prepare MR if Claude is clean or did not review. |
| `sandbox_unavailable` (agent) | Sandbox unavailable · Decide | A job agent could not start in bubblewrap. The message names the cause. | Fix the cause, then choose *Tell it to go on* or Abort. If a decision is pending, answer it with `sf decision resolve`. |
| `workflow_route_unsupported`, `workflow_setting_unsupported` | Workflow cannot go on · Decide | The workflow cannot go on. The job's workflow asks for a step or a setting that the engine cannot run. | Correct the workflow file, then choose Restart…, with *Keep the files* when what was written should stay, or Abort…. |

## Errors of MR preparation

| Code | Card says | What it means | What to do |
| --- | --- | --- | --- |
| `mr_text_missing` | MR text missing or invalid · Decide | The Implementer wrote no `.software-factory/<ticket>.mr.md`, or an empty one. | Send ("Write the MR text."). |
| `mr_text_invalid` | MR text missing or invalid · Decide | The MR text breaks the rules: over 64 KiB, a title that is not `<type>(<ticket>): <summary>` (at most 72 characters, no trailing period), a missing required heading, a manual check claimed as run in `## Testing`, a heading of the factory's notes, or an id of a decision or a finding (`D-1`, `R7`); the message names the lines. | Send with the rule from the message. |
| `mr_empty` | Nothing to commit · Decide | The reviewed change has nothing to commit against the base. | Send what is missing, or Abort. |
| `mr_conflict` | Rebase conflict · Decide | A conflict at the commit goes to the Implementer as the Fix `Conflict`. The job stops when the worktree may not move onto the target: the message names the files and the reason, nothing was committed, and the worktree is on its base again. It also stops when the Fix left conflict markers in the files that the message names: nothing was published, and the worktree stays as it is. The third cause: a rebase was left in progress in the worktree when a turn ended; nothing was published, and the rebase stays as it is. | When the worktree may not move: take the reason away and send "Go on.", or start again with the files (`sf restart <workspace> <ticket> --keep-files`). When the Fix left markers: send how to resolve it; the next turn goes on in the same worktree. Finish or abort an open rebase in the worktree, then tell the Implementer to go on. Never retryable. |
| `mr_commit_failed` | MR preparation failed · Decide | `git commit` failed, for example without a Git identity (`user.name`, `user.email`) or with a signing problem. | Fix your Git configuration, then Retry (`sf retry`). |
| `mr_rebase_failed` | MR preparation failed · Decide | `git rebase` failed without conflicts; it was aborted. | Retry. |
| `mr_failed` | MR preparation failed · Decide | The factory failed during MR preparation. | Retry, or *Tell it to go on* (the iteration is reviewed again). |
| `last_review_failed` | MR preparation failed · Decide | The last review did not pass or its result could not be verified. Nothing was committed. | Retry runs the step again. If it reaches the step but no review starts, the job stops with `mr_failed`. To go on without the review, turn the step off in the workflow file (`last_review: {enabled: false}` beside its skills), or remove `last_review_skill` if that is the only setting for the step, then Restart… with *Keep the files*. |
| `mr_serve_restarted` | MR preparation interrupted · Decide | The runner ended during MR preparation and the factory could not replay the interrupted step. | Retry. |
| `mr_interrupted` | MR preparation interrupted · Decide | You paused the job just as MR preparation began. | Retry. |
| `fetch_failed` | Fetch failed · Decide | `git fetch origin <base>` failed or took over 60 s (at Clean). | Check the network and your Git credentials, then Retry. |
| `guard_hit`, `guard_terms_invalid`, `guard_failed` | Guard stopped the MR · Decide | The guard found text that must not be published, or could not read its terms or a settings file ([Configuration: the guard](configuration.md#the-guard)). | Tell the Implementer how to word it (Send), or fix the file and Retry (`sf retry`). |
| `tests_unavailable` | Tests could not run · Decide | A required command is missing or the tests could not run. | Follow the reason in the Stream, then Retry when offered. |
| `e2e_unavailable` | E2E specs could not run · Decide | Preflight failed or a comparison with the target was inconclusive. The first line tells you why. | Fix the cause, then Retry or Send if offered. |
| `sandbox_unavailable` | Workflow sandbox unavailable · Decide | The command sandbox could not start, for example because `bwrap` is missing. | Install or fix the sandbox, then Retry. Or Abort. |
| `decision_requested` | Waiting for a decision · Decide | The factory can ask for a decision when the command sandbox cannot start. | Use `sf decision resolve` in the terminal to choose Retry after fixing the sandbox, or Stop. |
| `command_unavailable` | A command could not run · Decide | A command of the workspace started in its sandbox but could not run. The test command, the e2e command or the command of the paired screenshots exited with 126 or 127 (not executable, not found, or the command says it cannot run), or a port of `e2e_ports` stopped answering during an e2e run that failed. The reason is the message's first line; at the test and e2e commands the second line names the command. | Fix it on this machine (install the dependencies, start the backend, correct the command in `workspaces.json`), then Retry (`sf retry`): the step runs again. Or Abort. There is no Accept here. |
| `builds_on_not_ready` | The part it builds on is being changed · Decide | This ticket builds on another (`builds_on:`), and that ticket's job has no prepared commit now (you asked it for changes), so MR preparation has nothing to rebase onto. | Once that ticket is ready for review, handed over or pushed again, Retry (`sf retry`). |

After MR preparation published a change that no reviewer saw, use *Tell it to go on* to have it
reviewed again. Retry is refused. Another stop's code with a failed MR text turn (`session_failed`,
`max_turns`, …) is handled as in the turn table above.

## Push errors

| Code | Card says | What it means | What to do |
| --- | --- | --- | --- |
| `mr_push_failed` | Push failed · Decide | `git push origin <branch>` failed or took over 120 s (credentials, network, a rejected push). Or nothing was sent, because `origin` pushes to another project than the one it fetches from ("origin's push address is …"). The MR text stays editable. | Fix the cause, then Push again (`sf approve --commit <full OID>`). If a `continues` branch advanced, Restart with *Keep the files* first. For the push address: `git remote get-url --push --all origin` in the checkout shows it; make it the same project as `git remote get-url origin`. |
| `mr_push_protected` | Push refused · Decide | The branch is named `main`, `master` or like the job's base: the factory never pushes there. | On the Merge request screen rename the branch (or change the base), then Approve. |

A failed push of a **handed-over** job does not stop it: the job stays `handed_over` with the error
shown; Approve again, push from your IDE, or Take it back.

## Hand-over interruptions

| Code | Card says | What it means | What to do |
| --- | --- | --- | --- |
| `handover_interrupted` | Stopped · Decide | A hand-over was cut off (a crash, a restart) and could not be undone safely; the message says where the branch, the saved ref `refs/factory/<ticket>` and the worktree are. | Look at your checkout as the message says; restarting `sf serve` repairs what it safely can. Then Send or Abort. |
| `ask_interrupted` | Stopped · Decide | Ask for changes was cut off (`sf serve` restarted) or could not be finished; the message says which. Your edits are in the job's worktree, or saved as `refs/factory/<ticket>-ask`. | Follow the message to find your edits and fix any checkout problem. Direct repair keeps the message without sending it. A recoverable workflow continuation can finish Ask for changes and send it. |

## After a usage limit

A job whose session hits your plan's usage limit is not stopped but **parked** (`waiting_limit`,
"Waiting for limits · resets at 03:00"), and the queue resumes it at the reset by its rule
([Configuration: queue settings](configuration.md#queue-settings)). Two stops can follow:

| Code | What it means | What to do |
| --- | --- | --- |
| `worktree_missing` (or another code in the message) | The automatic resume at the reset failed, for example because the worktree is gone. A job that was preparing its MR also stops here when its worktree is not on the job's branch or your checkout has that branch checked out (`branch_in_checkout`), when a rebase is in progress in the worktree (`rebase_in_progress`), or when it has unmerged files (`mr_conflict`). | Restart… or Abort…. For the last three, first put the worktree right: switch it back to the job's branch (or your checkout to another one), finish or abort the rebase, resolve or reset the files. Then Send a message (`sf say`); the iteration is reviewed again. |
| `resume_failed` | The automatic resume failed for another reason (in the message). | Restart… or Abort…. |

Under the rule `wait`, a parked job shows "Limit reset: resume?" with *Resume*; nothing is stopped.

## Jobs that could not start (`failed`)

These codes end the job in `failed` while it was `starting`. The card stands folded under **Stopped,
restart or archive** in Needs you, and its button **Restart or archive** opens the job's page, which has
Restart… and Archive (which asks first). Fix the cause, then Restart… (`sf restart`) or Start again.

| Code | What it means | What to do |
| --- | --- | --- |
| `base_not_found` | The Task file's `base` branch does not exist locally or on `origin`. | Fix `base:` in the Task file, then Start. |
| `fetch_failed` | `git fetch origin <base>` failed or took over 60 s. | Check the network and credentials, then Start. |
| `branch_exists` | The branch `<ticket>-<slug>` already exists in your checkout. | Delete or rename that branch (`git branch -D`), or change the title, then Start. |
| `worktree_exists` | A worktree directory or registration stands where the job's would, from an earlier attempt or your own, or a completed workflow of the ticket left something. | Archive a completed job first (`sf reset my-app APP-12`). Then look at the files and take the worktree away (`git worktree remove <path>` in your checkout, with `--force` when you do not need its changes; a folder that Git does not list, by hand), and a branch that stayed (`git branch -D <branch>`), then Start. Reset and Archive leave both, and Restart is refused while they are there. |
| `invalid_ticket` | The branch name made from the ticket is not valid. | Change the ticket key. |
| `start_failed` | `git worktree add` or `git submodule update` failed. Or the job could not be prepared after its worktree was made: the Task file could not be read, say, or the disk is full. The message then says what failed, with the system's code for it when there is one, such as `ENOENT`; the whole error is in the log of `sf serve`. | For Git, read its message; often a stale `.git/config.lock` or a submodule that cannot be fetched ([Troubleshooting](operations.md#troubleshooting)). Otherwise fix what the message names, then Restart…, with *Keep the files* when it names a folder with the files kept from the previous job. |
| `rules_failed` | The coding rules could not be collected or stored (an unreadable rules file). | Fix the file (`sf rules my-app` shows the problem), then Restart…. |
| `rules_over_budget` | The workspace's rule files need more bytes than its budget allows; the message names the files over the budget, the bytes needed and the place where the budget is set. | Raise the budget at the place the message names to at least that number (after a change of `SF_RULES_MAX_BYTES` restart `sf serve`; a workflow file needs no restart), or list a repository file in the workspace's `rules_skip` ([Coding rules](configuration.md#coding-rules)); then Restart…. |
| `serve_restarted` | `sf serve` restarted while the job was starting. | Restart…. |

An aborted job may carry `discard_failed`: `sf abort --discard` could not remove the worktree or
the branch. Remove them by hand (`git worktree remove`, `git branch -D`) or Archive the job (on its
page), which removes the worktree and leaves the branch.

## When the hand-over did not happen

These are not stops: the job is `ready_for_human_review` and the reason shows next to *Hand over
to my checkout* (`handoff_skipped`). Fix the cause and press it (`sf handover my-app APP-12`), or
push from the dashboard instead.

| Code | What it means | What to do |
| --- | --- | --- |
| `handoff_sensitive` | The change touches files your IDE or tools may run by themselves (a Gradle or Maven build file, the Gradle or Maven wrapper, `.vscode/tasks.json`, `.claude/` settings, Git hooks such as `.husky/`; every path the [sensitive-path list](../../factory/README.md#marked-paths) and `SF_SENSITIVE_PATHS` name). The message names up to five of them. "could not list the change's files" means the factory could not tell, so it did not hand over either. | Read those files in the job's diff on the dashboard, then hand it over yourself (*Hand over to my checkout*, `sf handover`), or push from the Merge request screen. |
| `handoff_off` | Hand-over is off for the workspace (`handoff: "off"`), by `SF_HANDOFF=off`, or in the job's workflow (the step `handover` with `enabled: false`). | Nothing; push from the Merge request screen, or hand it over by hand. |
| `checkout_dirty` | Your checkout has changes to tracked files. | Commit or stash your own work, then hand over. |
| `checkout_busy` | A rebase, merge, cherry-pick or revert is in progress in your checkout. | Finish or abort it. |
| `handover_refused` | A file in your checkout is in the way (also an ignored one), Git refused the switch, or the checkout is already on the job's branch. | Move the named files, then hand over. |
| `handover_mismatch` | After the hand-over the checkout did not hold the job's commit; everything was put back. | Hand over again; report it if it repeats. |
| `handover_failed` | A Git command failed, for example a `.git/config.lock` that is not the sandbox's leftover. | See Git's message; remove a stale lock by hand when no Git command runs. |
| `config_locked` | The sandbox's leftover `.git/config.lock` is there while another job of the workspace runs. | Nothing: the hand-over runs by itself when that job ends. |
| `handover_interrupted` | A cut-off hand-over was undone at `sf serve`'s start. | Hand over again. |

## Refusals of the merge request actions

Creating, merging or reading a merge request does not change the job's state when it fails: the
job stays `pushed` (or where it was) and the answer says why.

| Code | What it means | What to do |
| --- | --- | --- |
| `mr_token_missing` | No token for the workspace's host. | Set `SF_GITHUB_TOKEN` or `SF_GITLAB_TOKEN` in `secrets.env`, restart `sf serve`. |
| `mr_host_unsupported` | `origin` names no GitHub or GitLab repository; or it is on a host other than `github.com` and `gitlab.com` while `SF_GITLAB_URL` is not set ("<host> is not GitHub or gitlab.com; if it is a GitLab, set SF_GITLAB_URL to its API (https://<host>/api/v4)"); or on a host other than `SF_GITLAB_URL`'s. No token is sent to that host. | For a self-hosted GitLab, set `SF_GITLAB_URL` to its API in `machine.env` and restart `sf serve`; otherwise open the merge request yourself, or fix `SF_GITLAB_URL`. |
| `mr_auth_failed` | The host refused the token (401). | Renew the token and its permissions. |
| `mr_host_error` | The host refused the request (its status and words), or redirected. | Read the host's words. |
| `mr_host_unreachable` | The host did not answer within 30 s. | Try again later. |
| `mr_not_mergeable` | The host cannot merge it: a draft, conflicts, failing required checks, missing approvals. Or its target was changed on the host: it goes into another branch than the job's base, for which it was checked. | Fix it on the host (for a changed target: set it back to the job's base), then Merge again. |
| `mr_not_open` | The merge request is already merged or closed. | Refresh MR status. |
| `mr_host_changed` | `origin` now points at another host than the job's merge request. | Restore `origin`, or work on the host directly. |
| `mr_text_invalid` | The saved MR text breaks the rules, or is not the prepared commit's message. | Fix it on the Merge request screen, or Reset to factory text. |
| `branch_changed` | The branch tip is not the commit the factory prepared (edited by hand). | Approve with "as it is" (`sf approve --as-is --commit <the tip's full OID>`), or reset the branch. |
| `push_approval_required` | The job's push carries no approval of its run and of the exact commit it sends, or the job or its commit changed since. | Approve that commit: `sf approve --commit <full OID>` (the message names it), or Approve again from the refreshed page. |

## Why a queued ticket does not start

The queue never stops a job, but a queued ticket may wait. Its card says why:

| The card or `sf queue list` says | What to do |
| --- | --- |
| plan not ready: N blocker, M major | Fix the Task file (it is checked again after the save), or start it anyway (*Start now…* or `sf queue force`). It is also checked again by itself when the base changes a file in its scope. |
| plan needs you: [severity] where: what is missing | The plan revision left a finding that only a person can decide ([how a returned plan is revised](planning.md#the-task-check)). Change the Task file, or start it anyway (*Start now…* or `sf queue force`). An answer to the question alone does not move it. |
| plan check failed | It is tried again by itself up to 3 times, 15 minutes apart; after that (the notification), read the error and press Check again. |
| plan being checked | Wait. |
| plan not checked | It is checked by itself once nothing else holds it (the tickets it waits for are done). To check it now, press Check (`sf check-task`), or force it. With `SF_TASK_CHECK_AUTO=off` every ticket says this until checked. |
| Waits for `APP-11` (pushed, running, planned, missing) | Merge the tickets it waits for; the queue looks again every 5 minutes. Start by hand does not wait. |
| Waits for `APP-11` (completed without a change) | The ticket stands in `builds_on`, and its run changed nothing, so there is no commit to build on. Take it out of `builds_on`, or run it again with a workflow that makes a change. A `lands_after` ticket that completed holds nothing. |
| Queue held: `<reason>` | `sf queue release`, or the board. |
| Queue held: usage limit, resets at 03:00 | Wait, or resume or abort the parked jobs; `sf queue release` does not end this hold. |
| Queue held: usage limit reset, resume the parked jobs | Resume them (*Resume*), then release the queue. |
| N of N running · next: `APP-12` (inside Waiting's *Queue* on the Board) | Every slot is taken. Wait, or raise the limit there or with `sf queue limit <N>`. |
| start failed (fetch_failed); next try HH:MM | Nothing: the queue's start could not fetch the base, and the ticket keeps its place; the queue tries again 5 minutes later, then 10, then every 15. `sf queue remove` stops it. |
| Start failed: `<message>` | The queue's start was refused (`task_draft`, `branch_exists`, `base_not_found`, …); the ticket left the queue. Fix the cause and add it again. |

## Refusals you may meet

| Code | Meaning |
| --- | --- |
| `invalid_state` | The command does not apply to the job's state now (the message names the state and code). |
| `runner_active` | The job's runner is still busy (a message or fix waits); try again in a moment. |
| `turn_running` | A turn is running; wait for it. |
| `job_active` | The Task file or the images cannot change while a job of the ticket runs (pause it first, or wait). |
| `job_exists` | A live job of the ticket exists; a new one cannot start. |
| `task_draft` | The Task is still a draft. Finish the plan, or add any missing screenshots and links for a Task without an Implementer. Remove the draft's `## Status:` line when you save the complete Task. |
| `worktree_missing` | The job's worktree is gone; Restart…. |
| `handed_over` | The job is in your checkout: Take it back first. |
| `checkout_moved` | Ask for changes: your checkout is not on the job's branch any more; switch back, or Take it back. |
| `takeback_changed` | Take it back: your checkout changed since the hand-over; use Ask for changes, or undo your edits. |
| `not_pushed` | I opened the MR myself: `origin` does not have the branch with your changes; push first. If you merged it another way, use Merged — archive (`sf handed-done --merged`). |
| `push_check_failed` | I opened the MR myself: `origin` did not answer. |
| `restart_refused` | Restart: the old branch has commits or was pushed; push or delete it by hand first. With *Keep the files*: a file of the old worktree could not be saved; repair what the message names, or restart without keeping the files. |
| `runner_timeout`, `runner_failed` | `sf serve` did not get an answer from the job's runner; see [Troubleshooting](operations.md#troubleshooting). |

Any other code shows as "Stopped" with *Decide*; its message says what happened, and Send or
Abort applies. The reference has every code with its exact rule:
[Jobs](../../factory/README.md#jobs), [MR preparation](../../factory/README.md#mr-preparation),
[Hand-over](../../factory/README.md#hand-over-to-your-checkout),
[the stop table](../../factory/README.md#dashboard).

Next: [Operations](operations.md).
