# When a job stops

This page lists every reason a job can stop and wait for you, in plain words, with what to do for
each: the button on the dashboard and the `sf` command.

## Reading a stop

A job that stops for you is in `needs_human` with a **code**; a job that could not even start is
`failed` with a code. You see the code:

- on the board: the card moves to **Your turn** with the reason in plain words, the code as a small
  tag and one button; a **decision** (the factory needs your choice; nothing failed) is never red,
  an **error** is;
- on the job's page: the stop block in the Stream ("Your decision" or "Stopped"), the sentence in
  the header, and the actions in the composer, the first one primary;
- in the terminal: `sf status` (the `ERROR` column) and `sf status my-app APP-12` (the message below
  the table); you also get a desktop or ntfy notification.

Always read the message first: it names the findings, the files, the limit or Git's own words.

One table in the factory decides each stop: its kind (decision or error), the codes that share it
(for example `mr_rebase_failed` is shown as `mr_failed`), and the actions it offers, each shown only
while it applies (Accept with a clean Claude review, Retry never after a conflict turn). The board,
the job's page, the stop's plain explanation and the factory's own checks all read it, so a button
you see is one the command takes; the factory still checks every action again when you press it.
A code the table does not know shows as "Stopped" with Send and Abort.

When the plain explanation is written, it sits at the top of the stop block, and what you act on
stays right under it: each finding to settle in one line (its id, severity, file and problem) with
a note box and *Accept risk* / *Must fix*, the other findings of the stop (a churn's open ones, a
round or Fix limit's) in one line each with their file, or the simplification's suggestions. The explanation names those
buttons the same way ("the Must fix button next to R5"). *Details* holds only the technical text:
the sentence, the full finding texts and the factory's raw message.

## The actions

| Action | Button | Command | What it does |
| --- | --- | --- | --- |
| Send a message | Send; *Tell it to go on* (sends "Go on." when the box is empty) | `sf say my-app APP-12 "<message>"` | A new Implementer turn in the same session; its iteration is reviewed as usual. Works on any `needs_human` stop. |
| Accept | Accept and prepare MR…; Skip (for the simplification pass) | `sf accept my-app APP-12` | Go on to MR preparation over a stopped gate, a ledger stop or a stop of the workspace's tests or e2e specs (`tests_failed`, `tests_unavailable`, `e2e_failed`, `e2e_unavailable`: without passing them; the job records it, and so does the MR text where it lists the checks) when the last Claude review of the iteration is clean, or when the job has no Claude review (the Codex gate alone reviews it, `SF_CLAUDE_REVIEW`); at the Fix round limit whatever the last verdict. The items not applied are recorded and listed on the Merge request screen (under "Accepted over a stop", with "No reviewer passed iteration N." when only the gate reviewed and it failed or ran out of budget), and the nits and the ledger's findings not fixed are listed on the Merge request screen too, never in the MR text. |
| Settle a finding | *Accept risk* / *Must fix* on the finding | `sf settle my-app APP-12 R7 accept\|fix [note…]` | Accept an escalated or contested finding as a risk, or decide that it must be fixed, at an `escalated`, `review_disputed` or `review_churn` stop. After the last one at `escalated` or `review_disputed` the job goes on by itself; at `review_churn` the decision is only recorded and the job waits for you. |
| Retry the review | Retry review | `sf review my-app APP-12` | Runs the failed Claude review again on the same iteration. |
| Retry MR preparation | Retry | `sf retry my-app APP-12` | MR preparation again, without a new review. |
| Simplify | none: the command only | `sf simplify my-app APP-12` | One Fix section "Simplify" from the simplification pass's suggestions. The dashboard offers Skip alone. |
| Push again | Push again | `sf approve my-app APP-12` | The push again, after a failed push. |
| Restart | Restart… | `sf restart my-app APP-12 [--keep-files]` | A new job from the current Task file on a fresh worktree and branch. |
| Abort | Abort… | `sf abort my-app APP-12 [--discard]` | Ends the job; the branch and the worktree stay (`--discard` removes both). |
| Raise a limit | | edit `~/.config/software-factory/auth.env`, restart `sf serve`, then act | Rarely needed: at `iteration_limit`, `gate_rounds` and `gate_budget`, *Tell it to go on* (or any message) starts the count again without a setting. To change a limit for every job: a stopped job's next runner starts with `sf serve`'s settings, so restart `sf serve` before you answer the job. On the workflow engine write the number under `limits:` in the workspace's workflow file or in the shared one ([The limits of the reviews](#the-limits-of-the-reviews)); it reaches the jobs started afterwards, and a job keeps the one it started with. |

## Technical failures: the factory tries once by itself

A job on the workflow engine that stops on a technical failure waits five minutes, then the factory
gives the stop's own command once by itself. You are notified only when that did not help. Until
then the card and the Stream say when it comes ("The factory tries again by itself at 14:05."), and
every button works as usual: act first, and the factory's attempt is dropped.

| What the factory does | At these stops |
| --- | --- |
| Sends "Go on." | `session_failed`, `turn_failed`, `workflow_auth_refresh_required` (a sign-in failed) |
| Retry | `tests_unavailable` (but none in a workspace without a test command, where only that setting helps), `e2e_unavailable`, `fetch_failed`, `last_review_failed`, `dashboard_screenshots_missing` (the dashboard's screenshots are not complete), and `workflow_floor_unmet` (a required check is missing) when its message offers `sf retry` |
| Retry review | `review_failed` |

Every other stop waits for you at once, and so does one of these when the message is a usage limit
or when the Claude login could not be renewed.

The Implementer's turn, the review round and the MR preparation each have their own attempt. A phase
gets a new one after it ended well, or after you moved the job on from a stop yourself.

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

The number counts for jobs started afterwards; a running job keeps the one it started with. The
Workflow page shows it in its **YAML** view, under **The whole workflow in force**.

## Decisions: the factory needs your choice

| Code | Card says | What it means | What to do |
| --- | --- | --- | --- |
| `escalated` | Question for you · Answer N questions | The Implementer answered a finding as `escalated`: it turns on something only you know. The questions are in the message and on each finding. | Settle each one: *Accept risk* (`sf settle … R7 accept`) or *Must fix* (`sf settle … R7 fix "use the UTC date"`). When nothing is left to settle the job goes on by itself (a Fix section for the "must fix" ones, else the review again). Your *Must fix* runs even at the Fix round limit: the limit applies again at the next review. Or answer with Send. |
| `implementer_question` | Question for you before any change · Answer | The Implementer changed nothing and asks something: its Report's "Open questions" are in the message (at most 400 characters; the whole Report is on the job's page). The factory stops at MR preparation instead of looking for an MR text. | Read the question, answer with Send a message (`sf say`): the Implementer goes on with a new iteration. Or Abort. |
| `unreviewed_change` | Changed after review · Tell it how | The worktree changed again after the review of iteration 2, in README.md: something rewrites these files at every MR preparation (the workspace's test command, or the MR text turn). | Send how to leave them as reviewed (for example, a test command that writes nothing the change holds), or Abort. |
| `review_disputed` | A reviewer disputes a contest · Settle N findings | The Implementer contested a finding with evidence, and a reviewer raised it again. | Settle each disputed finding (*Accept risk* / *Must fix*); the job goes on by itself, a *Must fix* even at the Fix round limit. With a clean Claude review you may instead Accept and prepare MR. |
| `review_churn` | Fixes keep making findings · Decide N findings | The loop no longer converges: a fixed finding was reopened a second time, or every blocker and major of a round was caused by earlier fixes. | One question, three answers: Accept and prepare MR (`sf accept`, with a clean Claude review), continue (`sf say` with the one thing worth fixing; a settlement here is only recorded), or back to planning (`sf abort`, rewrite the Task file, `sf restart`). |
| `gate_rounds` | Codex round limit reached · Decide N findings | After its first fix, Codex asked for fixes in `SF_GATE_MAX_ROUNDS` (default 5; on the workflow engine the job's own [`stalled_gate_rounds`](#the-limits-of-the-reviews)) review rounds that made no progress (no fewer open blocker and major findings than the fewest before, or a fixed or left one reopened); the last fix was not applied. Rounds that lower the findings do not count. | *Tell it to go on* (the count starts again), send the one item worth fixing, or Accept and prepare MR (with a clean Claude review, or on a job without the Claude review). No setting needs changing. |
| `gate_budget` | Codex token budget used up · Decide | The gate's tokens for this job reached its budget: `SF_GATE_MAX_TOKENS` (default 5,000,000) for every started 2,000 changed lines of the change. On the workflow engine both numbers are the job's own [`gate_token_budget`](#the-limits-of-the-reviews). | *Tell it to go on* (a new budget from the tokens used so far), Accept and prepare MR (with a clean Claude review), or Send a direction. |
| `iteration_limit` | Fix round limit reached · Give a direction | `SF_MAX_ITERATIONS` (default 3; on the workflow engine the job's own [`stalled_review_rounds`](#the-limits-of-the-reviews)) review rounds made no progress: each asked for a Fix while no fewer blocker and major findings were open than after any earlier one, or reopened a fixed or left one. Rounds that lower the findings do not count; the Fix of your own *Must fix* never stops here. The refused findings stay open in the ledger; the stop lists the open blocker and major ones, and its message says how many the last review raised and how many were carried from earlier rounds. On the workflow engine the same rounds count and the message says the same, with the job's own limit. Two more limits can stop a job here, where its workflow sets them: a number of its own on the way from the reviews back to the Fix, which limits the Fix rounds the reviews may send in all ("The reviews sent this job 3 Fix rounds, the most it gets."), and the rounds of the whole job ("This job reached its limit of 3 rounds."). | *Tell it to go on*: the Implementer gets the held-back findings and the count starts again. Only where the workflow sets that number of its own, the job gets one more round at that limit, and the next review with findings stops the job again. Or Accept and prepare MR (the iteration as it is, whatever the last verdict: the open findings go unapplied and are listed on the Merge request screen), send a direction, or Restart… with a better Task file. |
| `max_turns` | Turn limit reached · Tell it to go on | A turn used all `SF_MAX_TURNS` steps (default 150) without changing files, while repeating a call, or twice in a row. A turn that was making progress goes on by itself `SF_TURN_LIMIT_CONTINUES` times first. | *Tell it to go on* (`sf say … "Go on."`), or with a hint. For big tickets raise `SF_MAX_TURNS` (for example 300). |
| `tests_failed` | Tests keep failing · Decide | The workspace's `test_command` still failed after two Tests Fix rounds (the Implementer got the command and the end of its output each time). The message names the command and the exit code (or the timeout, or the parts that failed on GitHub). | Accept and prepare MR (`sf accept`, with a clean Claude review, or on a job without the Claude review): the MR goes on without passing tests, and where its text lists the checks it says "Tests: failed." Or tell the Implementer what to do (Send): its iteration is reviewed and the tests run again. A Tests Fix does not count toward `SF_MAX_ITERATIONS`. |
| `e2e_failed` | E2E specs keep failing · Decide | The workspace's `e2e_command` still failed after two E2E Fix rounds (the Implementer got the command, the failing tests it named and the end of its output each time). The message names the command and the exit code (or the timeout). | Accept and prepare MR (`sf accept`, with a clean Claude review, or on a job without the Claude review): the MR goes on without passing e2e specs, and where its text lists the checks it says "End-to-end tests: failed." Or tell the Implementer what to do (Send): its iteration is reviewed and the tests and e2e specs run again. An E2E Fix does not count toward `SF_MAX_ITERATIONS`. |
| `simplify_offered` | Simplification offered · Skip here, or run sf simplify | After a job with fix rounds was found clean, the simplification pass names what the fixes added that the Task does not need. The pass runs only with `SF_SIMPLIFY=on` or, on the workflow engine, where a settings file has the line `simplify: {enabled: true}` under `steps:`; `enabled: false` there keeps it off. | Skip (the dashboard's button, or `sf accept`: MR preparation, the suggestions listed on the Merge request screen), or run `sf simplify` (one Fix section "Simplify", reviewed as usual). |

### The limits of the reviews

On the workflow engine a job takes the limits of `iteration_limit`, `gate_rounds` and `gate_budget`
when it starts. Set them in the workspace's workflow file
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
says `extends: shared` instead keeps the shared file's other values. A limit that neither file sets
comes from its setting when `auth.env` has it (`SF_MAX_ITERATIONS`, `SF_GATE_MAX_ROUNDS`,
`SF_GATE_MAX_TOKENS`), else from the workflow template. A change reaches the jobs started
afterwards; a job keeps the limits it started with. A job that started without limits of its own,
and every job on the classic engine, goes by the settings.

## Errors of the Implementer's turn

| Code | Card says | What it means | What to do |
| --- | --- | --- | --- |
| `session_failed` | Implementer session failed (Usage limit reached when the message is a usage limit) | The Claude Code session errored or ended without a result. A usage limit normally parks the job instead (`waiting_limit`), also while the MR text is written. | Read the message; *Tell it to go on* (`sf say`), or Restart…. After a usage limit, wait for the reset and then tell it to go on. Check that `claude` is still logged in. |
| `turn_failed` | Implementer session failed | The turn ended with an error result other than the turn limit. | As `session_failed`. |
| `permission_mode_mismatch` | Implementer session failed | The session did not report permission mode `auto` (your Claude Code settings or version forbid it). | Check your Claude Code settings (`~/.claude/settings.json`, managed settings) and version, then *Tell it to go on* or Restart…. |
| `sandbox_unavailable` | Sandbox unavailable | Claude Code's sandbox could not start (on Linux it needs bubblewrap). | Install or fix the sandbox (see [Install](install.md#prerequisites)), then *Tell it to go on*. |
| `publish_failed` | Iteration not published | The factory could not write the iteration's Report and Patch (a disk or Git error). | Fix the cause in the message (disk space, permissions), then *Tell it to go on*. |
| `tool_stalled` | Command hung · Tell it how | A Bash command of the Implementer hung twice in one chain: open longer than `SF_TOOL_STALL_MIN` (default 10 minutes) with no process of it running, or longer than 65 minutes. After the first hang the factory ended the turn and sent its instruction again, with a note naming the command; the message names the command that hung again. | Tell it how to run that command so it cannot hang (Send), or *Tell it to go on*, or Abort. |
| `serve_restarted` | Interrupted by a restart | `sf serve` started while the job was `working` and its runner was gone (the machine rebooted, the runner was killed). The session is kept. | *Tell it to go on*, or Restart…. |
| `branch_in_checkout` | Stopped | A turn was refused because your checkout has the job's branch checked out (or the worktree could not be put back on it). | Switch your checkout to another branch, then Send. |

## Errors of the reviewers

| Code | Card says | What it means | What to do |
| --- | --- | --- | --- |
| `review_failed` | Claude review could not run · Retry review | The Claude review errored, ran out of its steps, or gave no valid verdict, and there was no Fix of the Codex gate to go on with: when the gate asked for one, the job goes on with it, and both review again in the next round. The job also stops here when the gate's Fix came over its token budget or at its round limit, or would itself have stopped the job (`review_churn`, `review_disputed`). Or [your own step after Implement](planning.md#a-step-of-your-own) errored, ran out of its steps, gave no valid answer or reached its time limit, or its Fix could not start (your checkout has the job's branch checked out, for example); the message then names the step. | Retry review (`sf review`). Refused with `review_off` when `SF_REVIEW=off`. If it keeps failing, raise `SF_REVIEW_MAX_TURNS` and restart `sf serve`. When your own step failed, Retry review runs the step again and then the reviews; a message (`sf say`) begins a Fix instead, and the reviews follow without the step. When only its Fix could not start, or its answer could not be saved in the job's progress, Retry review and a message both go on from that answer: they send its changes, without a second run of the step. |
| `gate_failed` | Codex gate gave no verdict · Decide | The Codex CLI exited with an error, timed out (`SF_GATE_TIMEOUT_MS`), or wrote no valid verdict. | Check `codex login` and the message; then *Tell it to go on* (the iteration is reviewed again), or Accept and prepare MR when Claude is clean. |
| `gate_sandbox_unavailable` | Stopped | The Codex gate did not start: with the sandbox on it runs only inside bubblewrap (`bwrap` on `PATH`), on Linux, on x64 or arm64; the message names what is missing. | Install bubblewrap (or, where the message says so, run with `SF_SANDBOX=off`), then Send "Go on." (`sf say my-app APP-12 "Go on."`): a new turn, and its iteration is reviewed as usual. Or Abort. |
| `workflow_route_unsupported`, `workflow_setting_unsupported` | Workflow cannot go on · Restart or abort | The workflow cannot go on. The job's workflow asks for a step or a setting that the engine cannot run. | Correct the workflow file, then choose Restart…, with *Keep the files* when what was written should stay, or Abort…. |

## Errors of MR preparation

| Code | Card says | What it means | What to do |
| --- | --- | --- | --- |
| `mr_text_missing` | MR text missing or invalid · Tell it to fix it | The Implementer wrote no `.software-factory/<ticket>.mr.md`, or an empty one. | Send ("Write the MR text."). |
| `mr_text_invalid` | MR text missing or invalid · Tell it to fix it | The MR text breaks the rules: over 64 KiB, a title that is not `<type>(<ticket>): <summary>` (at most 72 characters, no trailing period), a missing required heading, a manual check claimed as run in `## Testing`, a heading of the factory's notes, or an id of a decision or a finding (`D-1`, `R7`); the message names the lines. | Send with the rule from the message. |
| `mr_empty` | Nothing to commit · Tell it what is missing | The reviewed change has nothing to commit against the base. | Send what is missing, or Abort. |
| `mr_conflict` | Rebase conflict · Tell it how | On the workflow engine a conflict at the commit goes to the Implementer as the Fix `Conflict`. The job stops when the worktree may not move onto the target: the message names the files and the reason, nothing was committed, and the worktree is on its base again. It also stops when the Fix left conflict markers in the files that the message names: nothing was published, and the worktree stays as it is. On the classic engine: the rebase onto the base conflicted and the Implementer's conflict turn failed, left markers, or the rebase would not continue. When the continue failed, the resolution is saved as `iterations/NNN/conflict-resolution.diff` (named in the message). | When the worktree may not move: take the reason away and send "Go on.", or start again with the files (`sf restart <workspace> <ticket> --keep-files`). Else send how to resolve it; after a `Conflict` Fix the next turn goes on in the same worktree. Or apply the saved patch by hand. Never retryable. |
| `mr_commit_failed` | MR preparation failed · Retry | `git commit` failed, for example without a Git identity (`user.name`, `user.email`) or with a signing problem. | Fix your Git configuration, then Retry (`sf retry`). |
| `mr_rebase_failed` | MR preparation failed · Retry | `git rebase` failed without conflicts; it was aborted. | Retry. |
| `mr_failed` | MR preparation failed · Retry | The factory failed during MR preparation. | Retry, or *Tell it to go on* (the iteration is reviewed again). |
| `last_review_failed` | MR preparation failed · Retry | The last review failed, ran once more and failed again, or did not run; nothing was committed. | Retry (it runs the last review again with the MR preparation). To go on without it: when the job follows a list of the workflow file, turn the step off there (`last_review: {enabled: false}` beside its skills), then Restart… with *Keep the files*; when it follows `last_review_skill`, remove that key from the workspace, then Retry. |
| `mr_serve_restarted` | MR preparation interrupted · Retry | `sf serve` started while the job was `preparing_mr` and its runner was gone. | Retry. |
| `mr_interrupted` | MR preparation interrupted · Retry | You paused the job just as MR preparation began. | Retry. |
| `fetch_failed` | Fetch failed · Retry | `git fetch origin <base>` failed or took over 60 s (at Clean). | Check the network and your Git credentials, then Retry. |
| `guard_hit`, `guard_terms_invalid`, `guard_failed` | Guard stopped the MR · Retry | The guard found text that must not be published, or could not read its terms or `auth.env` ([Configuration: the guard](configuration.md#the-guard)). | Tell the Implementer how to word it (Send), or fix the file and Retry (`sf retry`). |
| `tests_unavailable` | Tests could not run · Retry | The workspace's `test_command` could not run: `bwrap` (bubblewrap) is missing or its sandbox did not start, or the command exited with 126 or 127 (not executable, not found). The reason is the message's first line. A workspace without a `test_command` stops here on the workflow engine; the job's Stream says so at the start. | Fix it on this machine (install bubblewrap, install the dependencies in the worktree, correct `test_command` in `workspaces.json`), then Retry (`sf retry`): the tests run again. Or Accept and prepare MR without tests (on the classic engine only), or Send. Add the command in `workspaces.json`, then run `sf retry`. |
| `e2e_unavailable` | E2E specs could not run · Retry | The workspace's `e2e_command` could not run: a port of `e2e_ports` did not answer before the run, or stopped answering during a run that failed; the e2e lock or the sandbox failed; or the command exited with 126 or 127 (not executable, not found, or the command says it cannot run). The reason is the message's first line. | Start the backend, or fix the command or the tools it needs (`e2e_command` in `workspaces.json`, a tool folder of your home directory in `SF_SANDBOX_ALLOW_READ`), then Retry (`sf retry`): the e2e specs run again. Or Accept and prepare MR without e2e specs (on the classic engine only), or Send. |
| `command_unavailable` | A command could not run · Retry | On the workflow engine: a command of the workspace started in its sandbox but could not run. The test command, the e2e command or the command of the paired screenshots exited with 126 or 127 (not executable, not found, or the command says it cannot run), or a port of `e2e_ports` stopped answering during an e2e run that failed. The reason is the message's first line; at the test and e2e commands the second line names the command. | Fix it on this machine (install the dependencies, start the backend, correct the command in `workspaces.json`), then Retry (`sf retry`): the step runs again. Or Abort. There is no Accept here. |
| `builds_on_not_ready` | The part it builds on is being changed · Retry | This ticket builds on another (`builds_on:`), and that ticket's job has no prepared commit now (you asked it for changes), so MR preparation has nothing to rebase onto. | Once that ticket is ready for review, handed over or pushed again, Retry (`sf retry`). |

After a conflict turn there is no Retry (the resolution was not reviewed yet): use *Tell it to go
on*. Another stop's code with a failed MR text turn (`session_failed`, `max_turns`, …) is handled as
in the turn table above.

## Push errors

| Code | Card says | What it means | What to do |
| --- | --- | --- | --- |
| `mr_push_failed` | Push failed · Push again | `git push origin <branch>` failed or took over 120 s (credentials, network, a rejected push). Or nothing was sent, because `origin` pushes to another project than the one it fetches from ("origin's push address is …"). The MR text stays editable. | Fix the cause in the message, then Push again (`sf approve`, or `sf retry`). For the push address: `git remote get-url --push --all origin` in the checkout shows it; make it the same project as `git remote get-url origin`. |
| `mr_push_protected` | Push refused · Open the job | The branch is named `main`, `master` or like the job's base: the factory never pushes there. | On the Merge request screen rename the branch (or change the base), then Approve. |

A failed push of a **handed-over** job does not stop it: the job stays `handed_over` with the error
shown; Approve again, push from your IDE, or Take it back.

## Hand-over interruptions

| Code | Card says | What it means | What to do |
| --- | --- | --- | --- |
| `handover_interrupted` | Stopped | A hand-over was cut off (a crash, a restart) and could not be undone safely; the message says where the branch, the saved ref `refs/factory/<ticket>` and the worktree are. | Look at your checkout as the message says; restarting `sf serve` repairs what it safely can. Then Send or Abort. |
| `ask_interrupted` | Stopped | Ask for changes was cut off (`sf serve` restarted) or could not be finished; the message says which. Your edits are in the job's worktree, or saved as `refs/factory/<ticket>-ask`. On the workflow engine the job stops here only when it cannot be finished, for example because Git's `index.lock` is left in your checkout, or because it would remove a change that is saved nowhere; your message is kept and not sent yet. | Send (`sf say`) to go on. If the message names a problem in your checkout or in the job's worktree, solve it first. On the workflow engine your next message, or the next start of `sf serve`, then finishes Ask for changes and sends the kept message first; on the classic engine restart `sf serve`, then Send. |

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

These codes end the job in `failed` while it was `starting`. The card goes back to the Queue
column with "last job failed"; its page has Restart… and Archive (which asks first). Fix the cause, then Restart…
(`sf restart`) or Start again.

| Code | What it means | What to do |
| --- | --- | --- |
| `base_not_found` | The Task file's `base` branch does not exist locally or on `origin`. | Fix `base:` in the Task file, then Start. |
| `fetch_failed` | `git fetch origin <base>` failed or took over 60 s. | Check the network and credentials, then Start. |
| `branch_exists` | The branch `<ticket>-<slug>` already exists in your checkout. | Delete or rename that branch (`git branch -D`), or change the title, then Start. |
| `worktree_exists` | A worktree directory or registration of the ticket is left over. | `sf reset my-app APP-12` removes it, then Start. |
| `invalid_ticket` | The branch name made from the ticket is not valid. | Change the ticket key. |
| `start_failed` | `git worktree add` or `git submodule update` failed. | Read Git's message; often a stale `.git/config.lock` or a submodule that cannot be fetched ([Troubleshooting](operations.md#troubleshooting)). |
| `rules_failed` | The coding rules could not be collected or stored (an unreadable rules file). | Fix the file (`sf rules my-app` shows the problem), then Restart…. |
| `rules_over_budget` | The workspace's rule files need more bytes than its budget allows; the message names the files over the budget, the bytes needed and the place where the budget is set. | Raise the budget at the place the message names to at least that number (after a change of `SF_RULES_MAX_BYTES` restart `sf serve`; a workflow file needs no restart), or list a repository file in the workspace's `rules_skip` ([Coding rules](configuration.md#coding-rules)); then Restart…. |
| `serve_restarted` | `sf serve` restarted while the job was starting. | Restart…. |

An aborted job may carry `discard_failed`: `sf abort --discard` could not remove the worktree or
the branch. Remove them by hand (`git worktree remove`, `git branch -D`) or Archive the job (on its
Done card or its page), which removes the worktree and leaves the branch.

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
| `mr_token_missing` | No token for the workspace's host. | Set `SF_GITHUB_TOKEN` or `SF_GITLAB_TOKEN` in `auth.env`, restart `sf serve`. |
| `mr_host_unsupported` | `origin` names no GitHub or GitLab repository; or it is on a host other than `github.com` and `gitlab.com` while `SF_GITLAB_URL` is not set ("<host> is not GitHub or gitlab.com; if it is a GitLab, set SF_GITLAB_URL to its API (https://<host>/api/v4)"); or on a host other than `SF_GITLAB_URL`'s. No token is sent to that host. | For a self-hosted GitLab, set `SF_GITLAB_URL` to its API in `auth.env` and restart `sf serve`; otherwise open the merge request yourself, or fix `SF_GITLAB_URL`. |
| `mr_auth_failed` | The host refused the token (401). | Renew the token and its permissions. |
| `mr_host_error` | The host refused the request (its status and words), or redirected. | Read the host's words. |
| `mr_host_unreachable` | The host did not answer within 30 s. | Try again later. |
| `mr_not_mergeable` | The host cannot merge it: a draft, conflicts, failing required checks, missing approvals. Or its target was changed on the host: it goes into another branch than the job's base, for which it was checked. | Fix it on the host (for a changed target: set it back to the job's base), then Merge again. |
| `mr_not_open` | The merge request is already merged or closed. | Refresh MR status. |
| `mr_host_changed` | `origin` now points at another host than the job's merge request. | Restore `origin`, or work on the host directly. |
| `mr_text_invalid` | The saved MR text breaks the rules, or is not the prepared commit's message. | Fix it on the Merge request screen, or Reset to factory text. |
| `branch_changed` | The branch tip is not the commit the factory prepared (edited by hand). | Approve with "as it is" (`sf approve --as-is`; on a workflow job with `--commit <the tip's full OID>` too), or reset the branch. |
| `push_approval_required` | A workflow job's push carries no approval of its run and of the exact commit it sends, or the job or its commit changed since. | Approve that commit: `sf approve --commit <full OID>` (the message names it), or Approve again from the refreshed page. |

## Why a queued ticket does not start

The queue never stops a job, but a queued ticket may wait. Its card says why:

| The card or `sf queue list` says | What to do |
| --- | --- |
| plan not ready: N blocker, M major | Fix the Task file (it is checked again after the save), or *Start anyway* (`sf queue force`). It is also checked again by itself when the base changes a file in its scope. |
| plan check failed | It is tried again by itself up to 3 times, 15 minutes apart; after that (the notification), read the error and press Check again. |
| plan being checked | Wait. |
| plan not checked | It is checked by itself once nothing else holds it (the tickets it waits for are done). To check it now, press Check (`sf check-task`), or force it. With `SF_TASK_CHECK_AUTO=off` every ticket says this until checked. |
| Waits for `APP-11` (pushed, running, planned, missing) | Merge the tickets it waits for; the queue looks again every 5 minutes. Start by hand does not wait. |
| Queue held: `<reason>` | `sf queue release`, or the board. |
| Queue held: usage limit, resets at 03:00 | Wait, or resume or abort the parked jobs; `sf queue release` does not end this hold. |
| Queue held: usage limit reset, resume the parked jobs | Resume them (*Resume*), then release the queue. |
| N running · 0 slots free | Wait, or `sf queue limit <N>`. |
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
| `task_draft` | The Task file is still a skeleton: plan it first. |
| `worktree_missing` | The job's worktree is gone; Restart…. |
| `handed_over` | The job is in your checkout: Take it back first. |
| `checkout_moved` | Ask for changes: your checkout is not on the job's branch any more; switch back, or Take it back. |
| `takeback_changed` | Take it back: your checkout changed since the hand-over; use Ask for changes, or undo your edits. |
| `not_pushed` | I opened the MR myself: `origin` does not have the branch with your changes; push first. If you merged it another way, use Merged — archive (`sf handed-done --merged`). |
| `push_check_failed` | I opened the MR myself: `origin` did not answer. |
| `restart_refused` | Restart: the old branch has commits or was pushed; push or delete it by hand first. With *Keep the files*: a file of the old worktree could not be saved; repair what the message names, or restart without keeping the files. |
| `runner_timeout`, `runner_failed` | `sf serve` did not get an answer from the job's runner; see [Troubleshooting](operations.md#troubleshooting). |

Any other code shows as "Stopped" with *Open the job*; its message says what happened, and Send or
Abort applies. The reference has every code with its exact rule:
[Jobs](../../factory/README.md#jobs), [MR preparation](../../factory/README.md#mr-preparation),
[Hand-over](../../factory/README.md#hand-over-to-your-checkout),
[the stop table](../../factory/README.md#dashboard).

Next: [Operations](operations.md).
