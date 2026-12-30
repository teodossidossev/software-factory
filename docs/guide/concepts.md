# Concepts

This page explains, in plain words, how a ticket travels from an idea to a merged change, the words
the factory uses for each part, and every state a job can be in.

The exact definitions are in [CONTEXT.md](../../CONTEXT.md); this page uses the same words and
says where the dashboard shows a different label.

## From idea to merged change

1. **You have an idea or a ticket** (for example `APP-12` in Jira) for a repository you registered
   as a **workspace** (`my-app`, the checkout at `~/work/my-app`).
2. **You plan it into a Task file**: `.software-factory/APP-12.md` in that checkout, ignored by Git.
   It says what to build, which files change, what is out of scope and what the reviewers must check
   (the `## Review brief`). You can plan with ChatGPT, with Claude Code, by hand, or start from the
   dashboard's New ticket ([Planning](planning.md)). If you choose a workflow without an
   Implementer in **New ticket**, your goal and outcome are the plan. **Create and start** saves
   it and adds the ticket to the queue so its workflow can run.
3. **The Task check reads the plan** before anything is built: a fresh read-only Claude session sees
   only the Task file, the Tasks it builds on and the repository, says in its own words what the
   Task asks, and lists what is missing, contradictory or left undecided. It only advises.
4. **You start the job**, or put the ticket in the **queue**, which starts it when a slot is free,
   its plan check is `ready` (or the Task needs none) and what it waits for is done: its
   `lands_after` tickets merged or completed without a change, its `builds_on` ticket prepared or
   merged.
5. **The Implementer works**: Claude Code, headless, in a Git worktree of its own on a new branch
   `APP-12-<slug>`, never in your checkout. Its first turn runs `/implement .software-factory/APP-12.md`.
   When it stops, the factory publishes an **iteration**: its Report and the Patch (the uncommitted
   difference to the base).
6. **The reviewers review the iteration**: by default the **Codex gate** alone (the Codex CLI on
   your ChatGPT plan). A ticket whose Task file says `review: claude` (with
   `SF_CLAUDE_REVIEW=always`, every ticket but those that say `review: codex`) also gets a fresh
   read-only Claude session (the **Claude review**): when the gate level runs the gate, both
   review it in the same round, at the same time (the **joint round**); otherwise the Claude
   review reviews alone. With the gate off, the Claude review reviews every ticket alone. A verdict
   with a blocker or major finding makes one `## Fix N` section appended to the Task file (in a
   joint round with the findings of both, each naming who raised it), and the next iteration
   starts by itself. Every finding gets an id in the **ledger** (`R1`, `R2`, …) so it is never
   argued twice.
7. **Clean**: when the round's reviews (in a joint round, both) have no blocker or major finding,
   the factory may offer you a
   **simplification pass** (only after fix rounds), then runs **MR preparation**: the Implementer
   writes the **MR text** (title and description), and the factory commits the change as one commit
   with that text as the message and rebases it onto the base branch.
8. **The result comes to you**: by default the factory **hands it over** to your checkout: the
   job's branch checked out, its changes as uncommitted Local Changes, the commit message prefilled.
   Or it waits in `ready_for_human_review`, and you push and open the merge request from the
   dashboard.
9. **You review and finish**: commit and push from the IDE, or Approve (the factory pushes), or ask
   the Implementer for changes; optionally the factory opens and merges the merge request on GitHub
   or GitLab. The job ends `pushed`.

At any point the job may **stop for you** (`needs_human`) with a code saying why: a question, a
limit, a failure. [When a job stops](when-a-job-stops.md) lists them all.

```
plan ─► Task file ─► Task check ─► Start / queue ─► iteration ─► Codex gate (+ Claude review) ─► Clean
                                                       ▲                      │                      │
                                                       └─────── Fix N ◄───────┘                      ▼
                                                                    MR preparation ─► hand-over or push ─► merge
```

## Vocabulary

| Term (code, `CONTEXT.md`) | Dashboard label | What it is |
| --- | --- | --- |
| **Workspace** | Workspaces | A registered repository: a name and the path of your local checkout (the one open in your IDE). Task files live in it; every job's worktree is created from it. |
| **Task file** | plan | `.software-factory/<ticket>.md` in the workspace's checkout: front matter, the task, the `## Review brief`, and the `## Fix N` sections the factory appends. The complete instruction for the Implementer and the brief for the reviewers. |
| **Important ticket** | | A ticket whose Task file says `important: true`: none of the three loop limits (`SF_MAX_ITERATIONS`, `SF_GATE_MAX_ROUNDS`, the gate's token budget) stops its job; churn, disputes, escalations, the turn limit, failed tests, failures, usage limits and you still do. |
| **Ticket draft** | `draft` | A Task file with a draft status line. New ticket writes one for a planner to fill in or while it is attaching screenshots to a Task without an Implementer. A draft cannot be started or queued. |
| **Context owner** | planner, Plan with (ChatGPT or Claude Code) | The model you plan with. It only plans: reads the repository, writes the Task file. It never starts, reviews or approves. |
| **Task check** (`sf check-task`) | Check, Check again, Plan check | A fresh read-only Claude session that reads the Task file, the Tasks it builds on and the repository before Start and gives `ready`, `not_ready` or `failed`, with findings. Only advises; the queue waits for `ready`. |
| **Queue** (`sf queue`) | the Queue column, "Run up to N jobs at once" | One ordered list of planned tickets over all workspaces and the limit `max_running`; `sf serve` starts the next one by itself when a slot is free. |
| **Job** | a ticket's card in Working, Needs you or Landed today | One ticket being implemented on one branch. Its state is one of the states below. |
| **Runner** (`sf run`) | | The process of one job, detached from `sf serve`, so restarting `sf serve` leaves the job running. |
| **Worktree** | | The job's own Git worktree under the factory's state directory, where the Implementer works. |
| **Implementer** | Implementer | The Claude Code session (Agent SDK, headless, sandboxed) that executes the Task file. |
| **Iteration** | Round N | One run of one section of the Task file: the task first, then each Fix section. It produces a Report and a Patch. |
| **Report** | Report | The Implementer's account of an iteration: what was done, the checks run, open questions, an answer per Fix item. |
| **Claude review** | Claude's review | A fresh read-only Claude session that reviews each iteration against the Task file, the rules and the ledger. |
| **Codex gate** | Codex check | The review by the Codex CLI: in the same round as the Claude review, at the same time, or alone on a job without it. On a job with the Claude review, its **gate level** (`full`, `light`, `none`) decides how much of it an iteration gets; alone, it reviews every iteration. |
| **Joint round** | | The review of an iteration by the Claude review and the Codex gate at the same time; their findings make one Fix section, and the iteration is clean only when both verdicts are. |
| **Fix section** | Fix N | `## Fix N`, appended by the factory from a verdict with a blocker or major item; it starts the next iteration. |
| **Round without progress** | | A review round that asks for a Fix while no fewer blocker and major findings are open than after any earlier round that asked for one, or that brings a fixed or left one back. The first round with a Fix sets the low and does not count. The round limits count only these; your message at the stop starts the count again. |
| **Severity** | blocker, major, nit | The weight of a finding. Only blockers and majors make a fix; nits never block and are shown on the Merge request screen. |
| **Ledger** | findings, R7 | `ledger.json`: every finding that went into a Fix section, with an id and its status (open, fixed, contested, escalated, left, accepted risk, must fix). |
| **Clean** | "Reviews are clean" | The round's verdict that no further fix is needed (in a joint round, both reviews'). It starts MR preparation. |
| **Simplification pass** | Simplification offered, Simplify or skip | After a job with fix rounds: one read-only session that names what the fixes added that the Task does not need. You choose Simplify or Skip. |
| **MR preparation** | Now: MR writer | The Implementer writes the MR text; the factory commits (one commit) and rebases. |
| **MR text** | Merge request | `.software-factory/<ticket>.mr.md`, then `mr.md` of the job: the title (also the commit header) and the description by the MR template. Editable on the Merge request screen before the push. |
| **Hand-over** | Hand over to my checkout, In your checkout on `<branch>` | The job's branch checked out in your checkout, its changes uncommitted, the commit message prefilled. |
| **Approve** (`sf approve`) | Approve, Push branch only | The push of the branch prepared at Clean. |
| **Rules** (coding rules) | | `AGENTS.md` (and the Markdown files it links to) in the repository plus your own `rules/<workspace>.md` and `rules/global.md`, handed to the Implementer, the reviewers and the Task check; a targeted plan revision gets your own two and reads the repository's itself ([Configuration](configuration.md#coding-rules)). |
| **Handbook** | | [factory/HANDBOOK.md](../../factory/HANDBOOK.md): what the Context owner is told, including the Task file format, the review rules and the Git rules. |

## The job states

A job's allowed state changes are the table `JOB_TRANSITIONS` in `factory/src/jobs.ts`; the
reference prints it in full ([Job states](../../factory/README.md#job-states)), and a test keeps the
two the same. The diagram below draws every state change of that table once, labelled with the
steps that make it.

```mermaid
stateDiagram-v2
    [*] --> starting: create
    starting --> working: launch
    starting --> running_step: launch
    starting --> failed: launch, recover
    starting --> aborted: abort

    working --> awaiting_review: publish
    working --> needs_human: publish, mr_turn_end, recover, repair_handover
    working --> paused: pause
    working --> waiting_limit: park
    working --> aborted: abort

    running_step --> completed: complete
    running_step --> needs_human: stop_step, recover, repair_handover
    running_step --> paused: pause
    running_step --> waiting_limit: park
    running_step --> aborted: abort

    awaiting_review --> working: fix, say
    awaiting_review --> needs_human: verdict, fix, repair_handover
    awaiting_review --> preparing_mr: prepare_mr
    awaiting_review --> paused: pause
    awaiting_review --> waiting_limit: park
    awaiting_review --> aborted: abort

    needs_human --> working: fix, say
    needs_human --> awaiting_review: review_retry, go_on, retry_step, answer_step
    needs_human --> preparing_mr: prepare_mr
    needs_human --> needs_human: mr_retry, push, fix, repair_handover
    needs_human --> ready_for_human_review: repair_handover
    needs_human --> pushed: push
    needs_human --> running_step: retry_step, answer_step
    needs_human --> aborted: abort

    paused --> working: resume
    paused --> running_step: resume
    paused --> awaiting_review: resume
    paused --> needs_human: repair_handover
    paused --> preparing_mr: resume
    paused --> aborted: abort

    waiting_limit --> working: resume
    waiting_limit --> running_step: resume
    waiting_limit --> awaiting_review: resume
    waiting_limit --> needs_human: limit_reset, repair_handover
    waiting_limit --> aborted: abort

    preparing_mr --> working: tests
    preparing_mr --> awaiting_review: mr_turn_end
    preparing_mr --> needs_human: mr_turn_end, tests, ready, pause, recover, repair_handover
    preparing_mr --> paused: pause
    preparing_mr --> ready_for_human_review: ready, repair_handover
    preparing_mr --> handed_over: ready
    preparing_mr --> aborted: abort

    ready_for_human_review --> working: fix, say
    ready_for_human_review --> handed_over: hand_over
    ready_for_human_review --> needs_human: hand_over, push, fix, repair_handover
    ready_for_human_review --> ready_for_human_review: repair_handover
    ready_for_human_review --> preparing_mr: move
    ready_for_human_review --> pushed: push
    ready_for_human_review --> aborted: abort

    handed_over --> working: say
    handed_over --> ready_for_human_review: take_back
    handed_over --> needs_human: ask_for_changes, repair_handover
    handed_over --> preparing_mr: move
    handed_over --> pushed: push, pushed_by_user, marked_done
    handed_over --> aborted: abort

    aborted --> needs_human: repair_handover
    aborted --> ready_for_human_review: repair_handover

    pushed --> [*]
    completed --> [*]
    aborted --> [*]
    failed --> [*]
```

`repair_handover` is the repair of a hand-over that was cut off (by a crash or a restart of
`sf serve`); `recover` is what `sf serve` does at its start with a job whose runner is gone. You
never trigger either directly. `move` is the factory moving a part onto its base once the ticket it
builds on is merged: MR preparation runs again and stops as it always does.

`failed`, `aborted`, `pushed` and `completed` are terminal: a new job of the ticket may start after
them, after `completed` only when its end left nothing: otherwise archive that job first and take away
what stayed. The **running** states, which count against the queue's limit, are `starting`, `working`, `running_step`, `awaiting_review`,
`preparing_mr` and `waiting_limit` (`RUNNING_STATES`). A paused job and a job that waits for you do
not count.

| State | What it means | Who acts next | Buttons (job page) and commands |
| --- | --- | --- | --- |
| `starting` | The job record exists; the factory fetches the base, creates the worktree and the branch and queues the first turn. | The factory | Abort… (`sf abort`) |
| `working` | The Implementer runs the task, a Fix or your message. | The Implementer | Send (`sf say`, taken by the current turn if it can, otherwise the next), Pause (`sf pause`), Stop… (`sf abort`). |
| `running_step` | A step of the workspace's own runs before the first published change. There is no Implementer to message. | The step | In Job ▾, Pause (`sf pause`) or Stop… (`sf abort`). |
| `awaiting_review` | An iteration is published; the Claude review, the Codex gate or the simplification pass runs on it (or nothing runs, with `SF_REVIEW=off`). | The reviewers | Pause (`sf pause`), Abort…. |
| `preparing_mr` | The Implementer writes the MR text, then the factory commits and rebases. A conflict goes to a reviewed `Conflict` Fix if the worktree can move to the target. Otherwise the job stops with `mr_conflict`. | The Implementer, then the factory | In Job ▾, Pause (`sf pause`, when preparation can resume) or Stop… (`sf abort`). |
| `needs_human` | Stopped for you, with a code (a decision or an error). | You | Depends on the code: Send, Accept and prepare MR (`sf accept`), Accept risk / Must fix (`sf settle`), Retry review (`sf review`), Retry (`sf retry`), Simplify (`sf simplify`), Push again (`sf approve`), Restart… (`sf restart`), Abort…. See [When a job stops](when-a-job-stops.md). |
| `paused` | You paused it; nothing runs; worktree, branch and session stay. | You | Resume (`sf resume [message]`), Restart… (`sf restart`), Abort… |
| `waiting_limit` | A session hit the plan's usage limit; parked until the reset, holding its queue slot. Board label "Waiting for limits". | The queue at the reset, or you | Resume now (`sf resume`), Restart… (`sf restart`), Abort…; `sf say` and `sf pause` are refused |
| `ready_for_human_review` | Clean, MR text written, one commit on the branch; not handed over (hand-over off or refused). Board: "Review". | You | In the row at the lower edge: Review the merge request (opens the Merge request screen), Ask for a change (the message box: Send is `sf say`, a further fix), Hand over to my checkout (`sf handover`; the primary button when the workspace's hand-over is on and can be used, else the review is). On the Merge request screen: Open merge request (`sf mr create --commit <full OID>`), or Push branch only (`sf approve [--as-is] --commit <full OID>`) while the factory cannot open one, Hand over to my checkout, Archive as merged… (`sf handed-done --merged`). In Job ▾: Stop… (`sf abort`), Discuss the result ↗ |
| `handed_over` | The branch is checked out in your checkout with the changes uncommitted. Board: "In your checkout", with **Review** (the Merge request screen). | You | Approve… (`sf approve --commit <full OID>`), Ask for changes (`sf say`), I opened the MR myself (`sf handed-done`), Merged — archive (`sf handed-done --merged`), Take it back (`sf takeback`), Open merge request (`sf mr create --commit <full OID>`), Abort… (`sf abort`, without `--discard`) |
| `pushed` | Done: the branch is on `origin` (pushed by the factory or by you), or you pressed Merged — archive on a handed-over job and its Archive step failed (press it again). Terminal. | You (the merge request) | On the Merge request screen: Open merge request (`sf mr create`), Merge… (`sf mr merge`), Refresh MR status (`sf mr status`), Archive as merged… (`sf handed-done --merged`: you merged it; the job is archived without the factory asking `origin`) or, once its merge is recorded, Archive (`sf reset`). In Job ▾: Archive…. `sf serve` archives it by itself when its merge request is merged on the host or its commit is found on the base. |
| `completed` | The workflow ended after the workspace's own steps, without a change to deliver. The factory removed the worktree and the branch, or the job's note says what stays and why. Terminal. | You | In Job ▾, Archive… (it puts the Task file away too), or `sf reset` (the Task file stays). What its steps said and left stays in Stats, under Tickets: View results |
| `aborted` | Ended by you; the branch (and, without `--discard`, the worktree) stays. Terminal. | You | Restart… (`sf restart`), Archive (`sf reset`) |
| `failed` | The job could not start (for example `rules_failed`, a failed worktree creation). Terminal. | You | Restart… (`sf restart`), Archive (`sf reset`) |

Every command takes `<workspace> <ticket>`, for example `sf say my-app APP-12 "Use the existing
date helper"`. The board's columns group the states: **Waiting** (planned tickets, and tickets whose
last job failed or was aborted), **Working** (`starting`, `working`, `running_step`,
`awaiting_review`, `preparing_mr`, `waiting_limit` and, folded, `paused`; the card says which it is,
for example "Working", "In review" or "Writing the MR"), **Needs you** (`needs_human` under Answer or
Decide, `ready_for_human_review` under Review, `handed_over` under In your checkout, a recent `aborted`
under Decide and, folded, `failed` and older `aborted`, `completed` and `pushed` before its merge) and
**Landed today** (`pushed` and merged).

## What the factory never does

It never pushes or commits outside the MR preparation of a Clean, never opens or merges a merge
request without your command, never pushes to `main` or `master`, never reads or exposes your
credentials, and touches your checkout only through its Git refs, worktree registrations and the
hand-over (which never loses a file of yours). The full list is the last section of the
[Handbook](../../factory/HANDBOOK.md#what-the-factory-never-does).

Next: [Install](install.md).
