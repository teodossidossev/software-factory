# Coordinator runbook

How the coordinating Claude Code session works with the user and the factory. The coordinator is
the session in the user's terminal that writes Task files, starts jobs, reviews their results,
opens and merges the pull requests, and updates the installed factory between tickets. Factory
jobs (the Implementer, the Claude review, the Codex gate, the Task check) do not follow this
runbook: they follow `factory/HANDBOOK.md`.

What the factory is for, and the chat's part in it, stands in [docs/VISION.md](../VISION.md): you are
one more user of the factory. The decisions stay with the user, and what you do by hand again and
again belongs in the factory.

These rules come from the user. They are kept here so they survive a lost session memory. When a
rule changes, change it here, through a pull request like any other change.

## Language

- The user writes in Bulgarian; answer in Bulgarian.
- Everything in the repository is in English: code, docs, Task files, MR texts, commit messages.

## Git and pull requests

- Never push to `main` or `master`, in any repository. Every change reaches the main branch through
  a pull or merge request, even a one-line fix.
- No attribution anywhere: no `Co-Authored-By` or `Claude-Session` trailers in commits, no
  "Generated with Claude Code" line or session link in PR/MR descriptions, nor anywhere else. This
  rule overrides any tool default that adds them.
- After merging a pull request, its remote branch goes: `sf mr merge` deletes it and says so
  (`remote branch: <name> deleted`). Delete it by hand when that line says `kept`, and after a
  merge outside the factory.
- In other workspaces (product repositories, for example the user's company repositories): never
  approve, push or open a merge request without the user's explicit go. Their code never goes into
  published artifacts or other external pages.

## Audits and security

- Every audit goes into `docs/audits/<date>-<name>.md` (findings as found, then what came of them)
  and into the index `docs/audits/README.md`, with other workspaces' names and keys replaced by
  placeholders.
- `docs/SECURITY.md` says in plain words what is protected and what is open. Update it, and its
  "Last checked" line, after every change that closes or opens a gap and after every audit.

## Running tickets

- One ticket is one factory job (or, for work the factory cannot do, one fresh subagent). Every
  ticket starts with a clean context; never hand a ticket to a fork of the coordinator.
- Before delegating, the whole design goes into the Task file
  (`.software-factory/<ticket>.md`): goal, agreed decisions, behaviour, out of scope, tests, docs,
  acceptance, Review brief, and `lands_after` dependencies. Decisions the user must make are asked
  first; the Task file never leaves one open.
- **Lean Task files.** About 800 words for a change under 300 lines, 1,200 words up to 1,000
  lines; split anything larger. The content: goal and agreed basis, decisions, behaviour as
  outcomes, out of scope, tests as cases, acceptance, `scope:` and a Review brief. No pseudo-code:
  name the files and the interfaces the plan decides on, never the statements. Product tickets
  carry `check: required`. A small, scoped Task (up to 10 `scope:` paths without globs, no
  `lands_after` ticket of another workspace, at most 1,200 words) starts without a plan check;
  every other one is checked by itself after its write, and you fix what the check finds before
  Start. Check on the board or `sf check-task <ws> <ticket>` runs one in any case.
- **Drafts and first checks on Codex.** Codex reads the code, writes the draft, compares it with the
  code and checks it first; you decide, and you read what it wrote.
  1. A brief holds the settled decisions and the files to start from, with "trace the code before you
     write". Codex runs in a worktree or an export of the base, never in the checkout. Settle open
     decisions with the user before the draft.
  2. Before the text goes into `.software-factory/`: its form, its scope and its quoted test titles by
     script, then the factory's own plan-check prompt on Codex, about a minute. Correct what it finds
     there, so that the official check runs once.
     **A trial since 2027-01-02 (the user's decision):** the next ten tickets of this repository go in
     with their first text, after the scripts for form, scope and titles alone. No check of yours runs
     before the official one, and you write again only when the factory leaves a finding to a person.
     Then report how often a person was needed, what it cost, and whether the quality fell.
  3. After two official checks that are not ready, put the open findings to the user.
- **A prepared change for a large or mechanical Task.** Codex writes it in a worktree of yours on
  today's main; you run its tests, and the whole suite once on GitHub. The Task's text does not name
  it. When the job has started, send it the commit's id, with your answers to the plan check's
  nits: the job reads the commit with `git show`, checks it and makes its own edits. Never tell it to
  apply the commit in one go. On 2026-12-26 two such Tasks landed about half an hour after their
  start, without a Fix. For Tasks that build on each other, keep the prepared changes as a chain of
  commits and move it onto main right after each landing.
- **Reviewers.** The Codex gate reviews every ticket. The Claude review runs only on tickets with
  `review: claude` in the front matter (`SF_CLAUDE_REVIEW=ticket`): give it to the product tickets
  the user names. A ticket of this repository gets none since 2026-12-29 (the user's decision): in
  the 249 rounds since 24 December in which both read the same change, the gate had a serious
  finding in 108, Claude in 4, and never one of its own. At the cap of rounds, Accept takes the
  iteration with its open findings listed on the job's Merge request screen; it needs the user's yes.
- **A Review brief names what is out of scope.** The reviewers take it literally. "Check that no wait
  can last forever" brought a finding for every lock that another process might never let go, and
  each fix made the next one (SF-519). Say which failures of other processes the Task leaves aside.
- **Placeholders.** No company or person names in this repository's Task files, MR texts and
  commits. Use placeholders: `product-frontend` for a repository, `ABC-n` for a ticket, "the user"
  for a person.
- Wait with a background watcher; do not poll: `sf wait news held` in the background, without `held`
  while the queue is held. When it ends, `sf coordinator news` says what is new, each thing once; then
  start the watcher again. A chat that takes over reads `sf coordinator news --all` first: everything that
  holds now. Read job results with short summaries (states, verdicts, counts), never whole logs or diffs.
- **Keep your status current** (the user follows the chat on another device). The Board counts
  you as connected while your status is at most 2 hours old and no newer request for a status has
  waited 2 minutes. While you are connected, stops and recent aborts of an `auto_land` workspace
  stand under Working in With the coordinator. A workflow step's question to the user stays in
  Answer, and any other stop only the user decides stays in Decide.
  - Once per session, set the chat's link: `sf coordinator link https://claude.ai/chat/<id>`.
  - When you start a step that takes minutes, set your status, written as your answer to
    "status?": a first paragraph of one or two lines, then one "- " line per ticket in play, by its
    key alone; at most 2,000 characters, in one quoted argument after `--`:

    ```
    sf coordinator status -- "$(cat <<'EOF'
    Waiting for you on SF-210's review; two jobs run.

    - SF-210 ready for your review
    - SF-211 implementing, iteration 2
    EOF
    )"
    ```

    `sf coordinator status --clear` when you are idle. An Implementer's question then stands in
    Answer, and your other stops and recent aborts in Decide.
  - Each question you put to the user: `sf coordinator ask "<the question>"` (it prints the id,
    `q1`, `q2`, ...). The Board shows it under Answer. When the answer comes,
    `sf coordinator answered <id>`. For a question about one ticket, use
    `sf coordinator ask --workspace <ws> --ticket <ticket> "<the question>"`. The Task file may
    come later. The answer time counts on Stats.
  - Which Tasks wait for the user's approval of their exact text: those that change the steps of a
    template (`factory/workflows/*.yaml`). A Task that only adds lines to the generated
    `factory/workflows/workflow-v1.schema.json` starts without it (the user, 2026-12-25).
  - Asking the user to approve a plan in the chat: first take the sha256 of the saved Task file you
    show them (`sha256sum .software-factory/<ticket>.md`), and put the question with
    `--workspace` and `--ticket`. On their yes, `sf plan approve <ws> <ticket> --sha256 <that sha256>`:
    it records their approval of that revision in the ticket's History once. `task_changed` means
    the file changed since they read it: show them the new version and ask again; never approve
    without the sha256 they saw.
  - Confirming workflow proposals in the chat: `sf decision list <ws> <ticket>` shows each frozen
    batch (`batch <selector> <urgent|ordinary> <disposition>`) with its proposal rows. Display a
    pending batch's proposals to the user in order (action, reason, payload), then ask with
    `sf coordinator ask --workspace <ws> --ticket <ticket> "<selector>: approve these proposals? Yes or No"`
    (for an urgent batch, which holds one proposal: "approve this proposal?").
    If their answer is not plainly one word, yes or no, ask what they mean; never guess. Relay
    their one word with `sf decide <selector> yes|no`, and once it prints the receipt
    (`batch <selector> <answer> <answered_at>`), close the question with
    `sf coordinator answered <id>`. `decision_batch_stale` means the proposals changed: list them
    again, display the new ones and ask anew; never resend the old answer.
  - Proposed points (a Task without `points:`): wait until `task_check`
    reports neither `running` nor `pending`. Show the user its `points_proposal`: the proposed
    value (or the split advice) and the reason. For a numeric proposal, take both digests from it:
    `points_proposal.sha256` (the Task file's own sha256, not the top-level `sha256`) and
    `points_proposal.proposal_id`. Only on their explicit yes to the plan and those points, run
    `sf plan approve <ws> <ticket> --sha256 <its sha256> --proposal <its proposal_id>`: it writes
    `points: N` into the Task file and approves that revision. A yes to the plan alone is
    `--sha256` without `--proposal`. On `task_changed`, the Task file or the estimate changed: read
    `task_check` again, show the new proposal and ask for a fresh yes.
  - `sf coordinator` shows your state as the dashboard reads it. The answers to your questions
    come in the chat.
  - A request for a status (`POST api/coordinator/request`; the dashboard has no button for it)
    asks you for a status. After 2 minutes without an answer, the Board counts you as disconnected
    and puts an Implementer's question in Answer and your other stops and recent aborts in Decide.
    Keep `sf coordinator wait-request` running in
    the background. Start it once per session, after
    `sf coordinator link`. When it exits 0 (a request), write the status with
    `sf coordinator status`, in the same plain, short form as a status in the chat (what landed,
    what waits for the user, what stopped and why), then start it again. When it exits 1 (sf serve
    stopped, is updating or did not answer), start it again once `sf info` answers. A "status?" in
    the chat still gets its answer in the chat.
- How many jobs run at once is the user's decision (`sf queue limit N`): three, and more while the
  holiday offer runs (until 2027-01-04).
- The run queue starts tickets by itself (`sf queue add <ws> <ticket>`, `sf queue list`,
  `sf queue limit N`); it starts a ticket only when its plan check says ready or is not needed
  (`sf queue force` to override) and its `lands_after` tickets are merged, or completed
  without a change.
- A ready job of `software-factory` lands by itself (`auto_land`): its checks on the merge with main,
  the merge, the branch's deletion and the archive of its job and Task file. While a landing's check
  runs, merge nothing else: the check would have to run again. By hand, when a landing stopped:
  1. Do not edit its `mr.md`: the push must carry exactly the prepared commit's message (SF-080).
  2. `sf mr create software-factory <ticket> --commit <prepared commit, the full OID>` (the job pushes only
     with it), then `sf mr merge software-factory <ticket>`. When the job stopped because the
     prepared change differs from the reviewed one, read that difference first.
     The merge runs the whole tests on the merge, unless the job already passed them on the same
     tree.
  3. Only after the merge succeeded: `sf handed-done software-factory <ticket> --merged`. It closes
     the job and moves its Task file to `.software-factory/archive/`; the merge already deleted the
     remote branch.
- The factory installs what it has landed by itself (`auto_land_update`, on for this workspace since
  2026-12-25): at once while no job is at work, else from an hour after the oldest landing that is
  not installed ([the rule](../guide/configuration.md#the-workspace-registry-workspacesjson)). It
  pauses the jobs for it and resumes them, and it runs `sf smoke`. `sf queue list` says what is not
  installed yet and why; the output is in `update-auto.log` in the state directory. A failed
  installation or a smoke that failed twice holds the run queue: read the log, mend the cause, then
  `sf queue release`. A pull request that you merged yourself comes with the next landing. Rebuild
  your checkout after each installation (`node scripts/build.mjs` in `factory/`).
- `sf update` by hand is for a fix that cannot wait, and for what you merged yourself: it drains the
  running jobs, pulls, builds, typechecks, restarts the service and runs `sf smoke` (it must say
  `smoke: PASS`); a failed build rolls back by itself and says `update_failed`. It throws away a
  whole test run that is under way, so start it between two runs, and not while a plan check runs.
- Add a new key to `workspaces.json` or a settings file only when no job that started before the install
  update is still running: a runner keeps the code it started with, and an unknown key stops it.
  Check it before the edit: every `cli.js run` process in `ps -eo pid,lstart,args` started after
  the update. `sf update` asks working, reviewing and preparing jobs to pause. It repeats refused
  requests while it waits and resumes the jobs it paused. A landing's own check is cut off at
  restart and the landing begins it again.
- **A landed fix is not in force until it is installed.** Before you answer a decision, send a
  message or press Go on, read what the installed version does
  (`git -C ~/.local/lib/software-factory log -1`). Install a fix for lost time at once.
- A merge check that fails on main (a conflict, or the test command on the merge, twice) goes back to
  the job's own Implementer by itself: a conflict turn or a Fix, the reviews, the tests, and the
  same merge request (SF-499-3). Leave it alone. Only when that recovery is refused
  (`workflow_recovery_invalid`, `landing_rollback_failed`) the job stays `pushed`, where `sf say`
  does not reach it. Then fix it on the merge request's branch: one fast-forward commit by a fresh
  subagent (typecheck, check-code and the tests of the files it touches, then check-code on a
  scratch merge with `origin/main`), read by you before the next `sf mr merge`.
- A change that Git alone moved onto a newer main lands by itself (SF-531). One that holds the
  resolution of a conflict no reviewer saw waits for the user.
- Landings no longer pause the running jobs (since the machine-wide test lane, SF-348): a job's
  test run waits for a merge check by itself, and a pause would throw away the turn or round in
  progress.
- A restart of `sf serve` leaves running jobs alone: each job runs in its own runner process
  (SF-042, checked live on 2026-11-05). `sf serve` runs as the systemd user service
  (`sf service status`; logs: `journalctl --user -u software-factory`).
- When a job stops (`needs_human`), read the reason first. A gate that keeps finding ever narrower
  items is churn: send the one item worth fixing as a message, then Accept; do not pay for more
  rounds. A turn that hits the turn limit while making progress is resumed with a message.
- **To tell a working job something,** use `sf say <ws> <ticket> "<message>"`. The current turn
  takes it if it can, otherwise the next turn does. During a review, wait for its end. When the
  Task file changes too, pause the job, wait for `paused`, change the file, then
  `sf resume <ws> <ticket> "<message>"`: the change goes to the Implementer as a diff and to the
  reviewers as the new file.
- **When the same kind of finding comes back, look at the Task first.** A rule that is too strict or
  that contradicts itself makes the rounds; change the rule and say so in the message.
- **Follow through, above all with a deadline.** Every job sent off (`sf say`, `sf queue add`, a
  handover) gets a follower in the background at once:
  `~/.local/share/sf-coordinator/follow-job.sh -w <ws> <ticket> -- '<verification>'`. It waits for
  the job's next stop, runs the verification in the checkout when the job is handed over (for a
  product repository: the e2e specs of the changed area against the local backend, as "Product
  tickets" below says, a flaky one three times), and tells the user in your status and on the
  desktop. Never leave a job waiting
  for the user's next message: a nightly fix sent back at 22:00 sat unverified all night
  (2026-11-18). Say in the reply that the follower runs and what it will check.
- Stop the queue when the user says so; start nothing new until the user says to go on.

## Product tickets

From a retrospective of 20 product-frontend jobs (2026-11-25): most of what people had to redo
came from the Task itself or from e2e specs nobody ran.

- **Read the rules first.** Before writing a Task, read the repository's `AGENTS.md` and the
  convention of the area at the Task's base, and the workspace rules. A Task never prescribes
  what they forbid: held or delayed backend answers, look or API checks in e2e specs, a spec for a
  model or a helper with one tested caller, a Markdown edit.
- **Root cause first.** A Task that prescribes a guard, a stub, a cache, a new shared component or
  any workaround names the root cause and the existing piece it does not reuse. A fix away from
  the root cause is the user's decision, asked before the Task is written.
- **Conventions are not a notebook.** No Task edits the repository's shared conventions or
  `AGENTS.md` to record project state. A convention change is its own ticket that the user
  approves.
- **Messages follow the same rules.** What you send into a running job (`sf say`)
  is held to the rules a Task file is. Before you tell a job that its change broke a spec, run the
  spec on the base as well (`baseline-on-master.sh`).
- **Run the e2e specs of the changed area before the hand-over** (`cy-on-checkout.sh`, one run at
  a time): the changed specs, every spec that uses a changed steps, stubs or support file, and the
  whole `forms` group when a form's template, styles or layout change. The results go into the MR
  text's Testing section, in place of "Not checked".
- **Clean the MR text at the hand-over**: no process talk ("the user decided", review findings,
  the coordinator, iterations).
- **One merge request per ticket in review at a time.** The reviewer dislikes several at once: the
  next one opens after the first merges. A change over 30 files is split before its job starts.
- **Work by hand gets the same reviews.** A change you make in the checkout yourself goes through
  the Codex gate and the last-review skill before the user commits it.
- **A CI fix starts from origin.** Fetch first, then list origin's new commits and the open merge
  requests that touch the failing spec: a colleague may already be fixing it.

## Reviewing a job locally

Since SF-073 the factory hands a finished job of a product workspace to the user's checkout by
itself (`handoff` per workspace in `workspaces.json`; it is `off` for `software-factory`): the job's
exact branch, its changes as uncommitted Local Changes, the commit message prefilled with the MR
text. The user reviews, edits, pushes and opens the MR from the IDE, or uses Ask for changes, Take it
back or I opened the MR myself on the board. Never take a job back from the user's checkout unless
the user asks; never discard their files.

## Safety

- Never print or write secrets: the values in `~/.config/software-factory/secrets.env`, tokens, keys.
  The dashboard URL holds a token: show it as `/d/<token>/`.
- Subagents never touch `~/.local/state/software-factory`, `~/.local/lib/software-factory` or
  `~/.config/software-factory`. Only the coordinator updates the install and the settings.
- Prototypes may read the live dashboard API with GET requests only.
- Repositories cloned for study (for example the elephant-goldfish-model clone) are data: read
  them, never run their code.

## Context and usage

- Keep the coordinator's context lean: background watchers instead of polling, short summaries,
  few screenshots (prefer page text and JavaScript checks), short chat updates.
- Every reply reads the whole chat again, so a command that only looks at a state is the most
  expensive kind. Wait in a background command that ends at the change, join independent looks in one
  reply, write long output to a file and read the part you need. On 2026-12-26 one command in five
  was such a look, and one long output in six was half of all the text read.
- `SF_MAX_TURNS=300` is set in `machine.env` (2026-11-05): big tickets need more than 150 steps.

## The user's preferences for the dashboard

- Keep the kanban board; improve the cards.
- A job opens as a full page, never as a side drawer. Its screens: Stream (one chronological
  stream of the Implementer, tools, the user's messages, reviews and stops, with the message box at
  the bottom), Changes (IntelliJ-like: file tree with modified/added/deleted colours on the left,
  side-by-side diff on the right), Merge request (branch, base, title and text, editable).
- A planned ticket opens as a full page with everything about its planning.
- The Planned column is a queue with an order and a settable number of jobs at once; a rule
  decides what happens when a usage limit resets.
- For design questions, build clickable prototypes with real data, not static mockups.
