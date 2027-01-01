# Running jobs

This page covers starting a job, what happens in each iteration, the job's page, talking to a
running job, pause, resume, restart, abort and reset, running several jobs at once, and usage limits.

## Starting a job

A job needs a complete Task file and a running `sf serve`. There are three ways to start one.

**Start on the board.** On the ticket's Queue card press **Start** (or **Start now…** on its page).
A confirmation names the workspace, the ticket and the base branch, and adds the Task check's note
when it is not ready ("Task check: not checked", "stale", "check failed", "not ready: N blocker,
M major") and the tickets it waits for that are not merged yet. Once confirmed, the job's card
appears under Working.

**The queue.** Press **Add to queue** on the card (or `sf queue add my-app APP-12 [--at N]`, or ask
the Context owner to `queue_add` it). For a workflow without an Implementer, **Create and start**
in **New ticket** saves the Task and adds it to the queue. `sf serve` starts the first queued
ticket by itself when:

- fewer than `max_running` jobs run (all workspaces together; the board's "Run up to [− N +] jobs
  at once", `sf queue limit N`, default `SF_MAX_JOBS` = 3),
- its Task check is `ready`, or the Task needs none and has none
  ([Planning](planning.md#the-task-check)), or you forced it (`sf queue force`),
- every ticket of its `lands_after` is merged, or completed without a change, and the ticket of its
  `builds_on` has a prepared commit or is merged,
- the queue is not held (by you, or by a job parked on a usage limit).

It never starts a ticket twice. A start the queue could not make leaves the ticket out of the queue
with "Start failed: <message>" on its card, except one that could not fetch the base
(`fetch_failed`): the ticket keeps its place, and the queue tries again 5 minutes later, then 10,
then every 15 ("start failed (fetch_failed); next try HH:MM"). Reorder by dragging a queued card
(or Alt+↑/↓ while it is focused, `sf queue move my-app APP-12 1`); `sf queue list` shows the queue
with what each entry waits for.

**The command line.**

```sh
sf start my-app APP-12
```

A start by hand (Start, Start now, `sf start`) always goes, whatever the limit, the check or the
dependencies say, and its job counts as running. It is refused when the Task file is a draft
(`task_draft`) or a live job of the ticket exists (`job_exists`); the job ends `failed` at once
when the branch exists already (`branch_exists`), a worktree of the ticket is left over
(`worktree_exists`: you take it away, `git worktree remove`) or the base cannot be fetched
([When a job stops](when-a-job-stops.md#jobs-that-could-not-start-failed)). A previous job of the ticket that ended (`failed`, `aborted`, `pushed`, `completed`) is archived first, except a completed workflow whose end left something, which its note names: that start is refused (`worktree_exists`) and makes no job. Put its record away with `sf reset my-app APP-12`, which leaves the Task file in its place, then take away the worktree and the branch that stayed.

## What happens in a job

1. **Start** (`starting`): the factory fetches `origin <base>`, creates the branch
   `APP-12-<slug of the title>` and its worktree under
   `~/.local/state/software-factory/worktrees/my-app/APP-12` (with submodules when the repository
   has them), copies the Task file and its images in, collects the coding rules once, and starts the
   job's **runner** (`sf run`), a process of its own: stopping or restarting `sf serve` leaves it
   running.
2. **The first turn** (`working`): the Implementer runs `/implement .software-factory/APP-12.md` in
   the worktree, inside Claude Code's sandbox, with the factory's rules (no Git commands, no edits to
   the Task file, the Report template) and the coding rules. When a Task check still counts at Start,
   the first message holds its open findings too, so you need not copy them into a
   message. A turn may use up to `SF_MAX_TURNS`
   steps; a turn that hits the limit while still changing files goes on by itself
   (`SF_TURN_LIMIT_CONTINUES`).
3. **Publish**: when the session is idle, the factory publishes the iteration: the Report (with the
   changed files, sensitive and out-of-scope paths first), the Patch (the uncommitted difference to
   the base, new files included), and the file list. State `awaiting_review`.
4. **Gate level**: as the round starts, before either review, the gate level is decided. A job
   without the Claude review gets `full` on every iteration: the gate is its only reviewer. On a
   job with the Claude review it comes from the job's whole change: `full` (sensitive or
   `may_touch` paths, security-relevant names, agents' instruction files, more than 400 changed
   lines or 12 files), `light` (the gate runs while it has asked for no fix yet), or `none`
   (documentation only). After a clean round, the level of a later round comes from its delta
   since that round, and a `light` delta runs the gate until the gate asks for a fix after it.
5. **The review round**: by default (`SF_CLAUDE_REVIEW=ticket`) the Codex CLI in a read-only
   sandbox (the gate) reviews the iteration alone. On a ticket whose Task file says
   `review: claude` (with `SF_CLAUDE_REVIEW=always`, every ticket but those that say
   `review: codex`) the round is joint: a fresh read-only Claude session (the Claude review)
   and, when the level says so, the gate review it at the same time. With the gate off
   (`SF_GATE=off`, or no Codex found) the Claude review reviews alone. Each reviewer reads the
   Task file, the Review brief, the rules and the ledger and returns `fix` or `clean` with items,
   each `blocker`, `major` or `nit`; in a joint round the iteration is clean only when both are.
   The Task check's open findings that the Implementer got with its first message are in each
   reviewer's prompt too, as advice.
   Once a round was clean, a later round (after your message, a Tests or E2E Fix, a fix round) is a
   delta round: the reviewers judge the delta since that clean round, the rest of the change counts
   as accepted, and an item on a file the delta leaves alone is dropped unless the delta breaks that
   code or a message of yours after the clean round asks for it.
6. **Fix**: a verdict of either with a blocker or major item makes one `## Fix N` in the Task
   file: a lead line per reviewer, then each item with its ledger id, `1. [R7, major] …`, and who
   raised it (an item both raised is one item), the nits last, as optional. The next turn runs
   `/implement .software-factory/APP-12.md Fix N` in the same session. Before it repairs a
   blocker or major item, the Implementer looks for the same defect elsewhere in what the Task
   covers, and repairs all of it in the same round. It answers each item in its Report as `fixed`,
   `contested` (with evidence), `escalated` (a question for you) or `left` (nits only). Back to
   step 3.
7. **Clean**: no blocker or major left. For a job that had fix rounds, the simplification pass may
   offer to remove what the fixes added that the Task does not need (`needs_human`,
   `simplify_offered`: Simplify or Skip).
   **The last review**: where the workflow file [names a skill for it](configuration.md#the-agents-skills)
   or, without a list there, the workspace has a `last_review_skill`, before MR preparation commits, a
   read-only Claude session reviews the clean change the way your skill says and leaves comments,
   each on a file and line. If preparation reaches this step, it waits for the review to pass.
   A second ordinary failure stops the job (`last_review_failed`). Its comments appear at the top
   of the Stream ([Review and merge](review-and-merge.md#the-last-reviews-comments)).
8. **MR preparation** (`preparing_mr`): the Implementer writes the MR text; the factory checks it,
   commits the change with it as the message and rebases onto the base. A rebase conflict goes
   to a reviewed `Conflict` Fix if the worktree can move to the target. Otherwise the job stops with `mr_conflict`.
9. **Ready**: the factory hands the job over to your checkout (`handed_over`), or leaves it in
   `ready_for_human_review`; you are notified. The notification names the last review's comments
   ("last review: 3 comments", or "last review failed"). See [Review and merge](review-and-merge.md).

**How far a running job is.** At the start of every turn the Implementer writes its steps as a
checklist in `.software-factory/APP-12.steps.md` of the worktree (in a Fix turn, the fixes) and
ticks each one when it is done; the file never reaches the commit, the Patch or a review. A running
card (Working or In review) shows, instead of a Now line: a ring with the steps done (`5/7`;
hover it for the tool calls so far), **Now** (or **Fix round N · now**, or the reviewer's name) with
the current step (the first not ticked) in words, the four phases as chips (Code, Claude, Codex, MR
text: done, now, ahead; Claude struck through on a job without the Claude review), **Ready around
15:04–15:28**, and **Show the N steps**, which opens the list in the card (done struck through, the
current one bold; it stays open until you reload the page). The range comes from the factory's own
history: the quartiles of a working turn and the medians of the reviews and the MR text of the
workspace's finished jobs (every workspace's while it has fewer than 10), with one more fix round on
the top while the job has had none; before the factory has any history of its own, it starts from
typical durations (a working turn 10 to 32 min, a review 2 min, the MR text 1 min). Without a steps
file the card still shows the phase and the range. The job's page shows the same block in its
header, the steps always open.

The limits stop a loop, not hard work: `SF_MAX_ITERATIONS` (3) and `SF_GATE_MAX_ROUNDS` (5, only
on a job with the Claude review) count only the review rounds that made no progress (the open
blocker and major findings did not fall below their lowest, or a fixed or left one came back; the
first round with a Fix sets the low and does not count), and the gate's tokens stop at
`SF_GATE_MAX_TOKENS` (5,000,000) for every started 2,000 changed lines. The ledger's own stops
(escalations, disputes, churn) catch the loops. At a limit stop, Tell it to go on starts the counts
again; a ticket with `important: true` is never stopped by these three limits. See
[When a job stops](when-a-job-stops.md).

## The job's page

A click on a job's card opens its page (the URL becomes `#my-app/APP-12`). The head has three rows
and stays in sight:

1. *Board › APP-12*, the title, the state and **Job ▾**. The state says **Answer: a question for
   you** when a step of the workflow, a used-up limit of an edge or the Implementer asks you
   something, and **Decide:** with the reason at every other stop ("Decide: Codex round limit
   reached"). A job that is ready says "Review", one that was handed over "In
   your checkout", and a completed workflow without code "Results". Every other state has its own
   short name: "Working", "In review" and "Writing the MR" as on the card. While the tests run after the
   reviews, that stands there instead ("Running the tests").
2. The steps, each with how it stands. A step that is switched off has no cell. While the browser
   tests run, their cell says how far they are ("34 of 81, about 34 min left"); hover it for the
   whole sentence.
3. The tabs of the three screens, which a workflow without code does not have, and beside them the facts: the round, the estimated cost of Claude
   ("$1.23 so far": an estimate of the API price, not a charge), the times and the workspace. A job at
   work says how long it has run since the start. One that waits for you says how long it waits
   ("Round 2 · waits 3 days"), one that was completed, aborted or failed how long ago it ended ("ended
   3 days ago"), and both how long they took ("took 1 h").

The code of a stop stands in the card of the stop, not in the head.

- **Stream** (`s`): the record of the job in one chronological list, round by round. At first it shows
  the work, the decisions and the outcomes: "The Implementer got the plan", with **Open the plan** for
  the text of the ticket, the Implementer's words, your messages, each Fix section, the end of each round
  with its files, **Open these changes** and its **Report**, the verdicts of Claude's review and the
  Codex check with their findings (ledger id, severity, path, problem, what is expected), the results of
  tests and of workflow steps, waits, stops and what became of them, and every warning or failure.
  **Show everything** above the Stream adds what the factory notes for itself: the tool calls with their
  output (Enter or a click shows both), the prompts as they were sent, plain changes of state, sessions
  and their tokens, lists of skills and what the reviewers said to themselves. The browser remembers this
  switch.
  The Stream opens at its end while the job works or waits for a usage limit, at the card of the stop when the
  job waits for your answer or decision, and at the top otherwise. New entries come in live: at the
  end you follow them, and further up you keep your place and the button **New entries** at the
  lower edge leads to them. A line that only Show everything shows does not bring that button while the
  switch is off. Changes and Merge request and back keeps your place too.
  While the job waits on a stop, the **decision card** at the end of the Stream says why and holds every
  way to answer: the choices with what each does, the findings with their ticks and buttons, and the field
  for words ([When a job stops](when-a-job-stops.md#reading-a-stop)). While no part of the card is in
  sight, **Go to it ↓** at the lower edge leads back to it.
  While the job waits for you after a last review, the **last review's panel** is at the top of the
  Stream with its comments, Send and Dismiss; in the list the last review is one line ("Last
  review: 3 comments") that brings the panel into view, and the job's card says "Review: 3
  comments".
- **Changes** (`c`): the changed files as a tree on the left, the diff of the selected file on the
  right, for *All changes* or for one round (*Round 1*, *Round 2 (fixes)*); modified blue, added green, deleted grey. Every path in the
  Stream links here, and a last review comment's `file:line` links to its line.
- **Merge request** (`m`): the branch, the base, the MR title and description, editable before the
  push; available once Clean wrote the MR text ([Review and merge](review-and-merge.md#editing-the-mr-text)).

**A workflow of your own without code** ([A workflow of your own](planning.md#a-workflow-of-your-own))
has its steps in a row above the Stream: what became of each and how many times it ran. A step that is
still to come says when it runs only under a condition, and where a pass or a fail leads. The name of a step brings its latest entry
in the Stream into view. A long row is folded around the step in place, and **Show all** opens it. The
card on the Board says which step it is ("Usability is running", "step 1 of 2"). In the row, a failed
command shows its exit code when it is known. Such a job makes no change and no merge request, so its page
has no tabs, and `c` and `m` do nothing there.

When the workflow completes, its card stands under **Results to read** with the last line of the result,
and its page opens at the **Result**: the name of the last step that said something, with how many
comments it left, what it cost and how long it took, then its words, its comments and its files. A comment
has the tag Change, Question or Follow-up when the step gave it one. Below stands a line for each other step
with comments, such as "Usability: 3 comments", which leads to them, and then any note about what stayed
behind. All the steps are folded under **Workflow steps**; open it for the whole history. The row at the
bottom says how much there is to read and has **Archive…**, which asks first and takes the job off the
Board. Its results stay in **Stats**, under Tickets.

Above the Stream stands one row with two closed parts and the switches **Close all rounds** (or **Open all
rounds**) and **Show everything**. In a narrow window the row takes several lines.

- **Reviews (4)** holds the results of the reviews and checks, each with its findings, its log and what it
  cost. The number counts the results. While screenshots wait for your confirmation it says so and opens
  by itself. When a workflow without code has completed, Reviews stands inside its opened **Workflow
  steps**.
- **Rounds (2), 1 stop** is there once the job has a round or a stop. Beside its name stand what began the
  later rounds (review findings, failed tests, your message or something else) and how long the job waited
  for you. Open, it shows the cause and the cost of each round and the list of the stops. What Codex did
  has no price and is not in the amounts.

There are two counts. Rounds counts the published rounds and the stops because of a problem. The words
beside it, such as "3 rounds · 2 stops · 1 message to the ticket", count the rounds that the Stream shows and every
wait for you, so the two may differ.

When a job is far above the usual before its end, its card on the Board and its page say so, with what
began its later rounds: "Out of the usual for its size: $64.10 so far (usual $19.00) · 4 your message, 2
review findings". Its size is its story points, and the usual comes from the last 30 finished jobs of the
workspace with the same points. It is only a sign for you: nothing stops and nothing is asked.

At the bottom, the **composer**: the message box and the actions that apply now (the first one is
the primary action; one that is off says why when you hover it). While the Implementer works, the box
is one line beside **Send** and opens when you click into it. While the job waits on a stop, the box and
the choices are in the decision card and not here, and *Restart…* and *Abort…* are in **Job ▾**. A
workflow of your own without code has these two below the Stream as well. A job that is ready has one row
here: **Review**, **Review the merge request**, **Ask for a change** and, at the right, **Hand over
to my checkout**, with the reason beside it while the job is not in your checkout because of one. *Ask for
a change* opens the message box above the row, where **Send** starts the next turn; press it again to
close the box, which keeps your text. All that stands between the head
and the composer scrolls together, also the question before an action, which opens at the end. On a phone the
steps and the facts scroll away with the Stream, and the first row of the head and the tabs stay.

**Keys.**

| Where | Keys |
| --- | --- |
| Board | `j` / `k` move between cards, Enter opens; Alt+↑ / Alt+↓ move a focused queued card |
| Job page | `s` Stream, `c` Changes, `m` Merge request, where the page has these tabs; Escape goes back (Changes or Merge request → Stream → board) |
| Stream | `j` / `k` select an entry, `G` the last one, Enter opens or closes it |
| Changes | `/` filters the tree, `n` / `p` (or F7 / Shift+F7) the next or previous file, arrows and Enter in the tree |
| Message box | Enter adds a line, Ctrl+Enter sends |
| Merge request, Task file editor | Ctrl+S saves |

In a terminal, `sf watch my-app APP-12` shows the same session live (Ctrl+C stops watching, not
the job); `--once` prints what is there and exits.

## Talking to a running job

Type in the composer, or in the decision card of a stopped job, and press **Send** (Ctrl+Enter), or:

```sh
sf say my-app APP-12 "Use the date helper in src/util/date.ts instead of a new one."
```

- In `working`, Send queues the message without stopping the agent. The current turn takes it
  if it can. Otherwise the next working turn takes it. To stop the turn, use Pause (`sf pause my-app APP-12`).
- In `awaiting_review`, the page has no Send. When reviews are on, wait for them to end.
- In `needs_human` or `ready_for_human_review`, it starts a new turn right away
  (from `ready_for_human_review` the worktree is opened again from the branch, and the prepared
  commit is dropped: the change goes through review and Clean again). Its iteration is reviewed like
  any other, but it is not a Fix section and does not count toward `SF_MAX_ITERATIONS`; at a limit
  stop, and from `ready_for_human_review` or `handed_over` (as a quick fix too), it starts the
  limits' counts again; the fewest open findings a round must beat stay.
- In `handed_over` it is **Ask for changes**: your edits in the checkout go back into the job first
  ([Review and merge](review-and-merge.md#ask-for-changes)).
- In `preparing_mr` no message is taken; in `waiting_limit` it is refused (use Resume with a
  message); a paused job takes a message with Resume.
- *Tell it to go on* (on stops) sends the box's text, or "Go on." when it is empty.
- Your messages (Send, Ask for changes, a Resume's message) are your decisions for the reviewers:
  both see every message up to the iteration they review. Where one differs from the Task file it
  wins, so a reviewer does not flag what you asked for. When a reviewer still raises it, the
  Implementer contests the item by quoting your message instead of asking you again.

## Pause, resume, restart, abort, reset

| Action | Button | Command | Takes | What it does |
| --- | --- | --- | --- | --- |
| Pause | Pause | `sf pause my-app APP-12` | `working`, `running_step`, `awaiting_review`, `preparing_mr` | Stops the turn, review, gate or workflow step at once (an interrupted review round is thrown away, never a verdict). Worktree, branch, session, iterations and ledger stay. A paused job does not count as running. In `preparing_mr`, use Job ▾. Pause works only where preparation can resume. |
| Resume | Resume | `sf resume my-app APP-12 [message…]` | `paused`, `waiting_limit` | Goes on where it stopped: the same session continues the turn (with your message, or "Continue where you stopped."), or the interrupted review round runs again (a message is refused then). A Task file you changed while paused goes to the Implementer as its diff and to the reviewers as the new file. MR preparation goes on at the step that was cut off, without a message and with the Task file it had. A workflow step before the first change takes no message either: an answer that was saved is followed, otherwise the step runs again with the Task file as it is then. |
| Restart | Restart… (with *Keep the files*) | `sf restart my-app APP-12 [--keep-files]` | `paused`, `waiting_limit`, `aborted`, `failed`, `needs_human` | A new job from the current Task file on a fresh worktree and branch; the old job is archived. Its branch is deleted only when it has no commits and was never pushed, else the restart is refused (`restart_refused`). `--keep-files` copies the old worktree's changed files into the new one first. |
| Abort | Abort… (with *Also discard*) | `sf abort my-app APP-12 [--discard]` | every state that has not ended | Ends the job (`aborted`). The branch and the worktree stay (its path is printed); `--discard` removes both. On a handed-over job only without `--discard`: your checkout stays as it is. |
| Reset | Archive on a Done card or a finished job's page (asks first; with an active Task file, it archives the Task file too) | `sf reset my-app APP-12` | every state but `handed_over` (Archive: `pushed`, `completed`, `aborted`, `failed`) | Ends the session, removes the worktree and archives the job directory; the branch and its commits are not touched. A worktree that a completed workflow left stays, and so does one that stood there before a refused start (`worktree_exists`). The results of a completed workflow stay readable in Stats, under Tickets: View results. |

Pause, Resume, Restart and Ask for changes are your own actions: the queue's limit never holds
them. Notifications tell you when a job pauses, parks, stops, is ready or pushed.

## Several jobs at once

Each job has its own worktree, branch, session and runner, so several tickets run at the same time,
in one workspace or several. The queue's limit `max_running` (1 to 20) counts the running jobs of
every workspace together; it bounds only the queue's own starts. The workspace's Git operations
(fetch, worktree add and remove, the commit and rebase, the push) are serialized by a lock per
workspace; everything else runs in parallel. Your Claude and Codex plans' usage limits are shared by
all jobs: more parallel jobs reach them sooner.

## Usage limits and Waiting for limits

When a Claude session (the Implementer, the review, the simplification pass) or the Codex gate hits
your plan's usage limit ("You've hit your 5-hour limit · resets 3am"), the job does not fail: it is
**parked** in `waiting_limit` (board: "Waiting for limits", "The Claude usage limit resets at 03:00; the
ticket holds its slot."). The interrupted turn or review round is thrown away and runs again later.

- A parked job keeps its slot in `max_running`, and while any job is parked **the queue starts
  nothing** (the board says "Queue held: usage limit, resets at 03:00"). Jobs already running go on.
- The reset time is read from the message; without one the queue tries again 30 minutes later.
- At the reset the queue's rule applies: `resume-then-queue` (default), `resume-only` or `wait`
  ([Configuration: queue settings](configuration.md#queue-settings)); set it with
  `sf queue on-limit <rule>` or the board's *Rules ▾*.
- You may resume a parked job at any time: *Resume now*, `sf resume my-app APP-12 [message]`
  (a message only when it was parked in a turn). Abort, reset and restart work as for a paused job;
  `sf say` and `sf pause` are refused.
- MR preparation is parked too when the limit cuts the turn that writes the MR text: that turn runs
  again on the same iteration, and an Accept you gave stays. While the job's worktree is on another
  branch, or has a rebase in progress or unmerged files, the job does not go on; the message says
  what to put right.
- The Task check is not parked: it ends as a failed check.

The details: [Jobs](../../factory/README.md#jobs),
[Pause, Resume and Restart](../../factory/README.md#pause-resume-and-restart),
[Usage limit](../../factory/README.md#usage-limit-waiting_limit),
[Run queue](../../factory/README.md#run-queue), [Dashboard](../../factory/README.md#dashboard).

Next: [Review and merge](review-and-merge.md).
