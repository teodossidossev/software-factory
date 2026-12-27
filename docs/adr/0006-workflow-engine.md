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
pass. A step's skills are an ordered list of installed skills, given only to a Claude or Codex agent
step whose launch uses them (Part 4B).

**Results.** Every step returns the unified result of SF-359: the status `pass`, `findings`,
`fail` or `needs_human`, findings with the severities blocker > major > nit > advice, evidence with
`kind`, `path`, `note`, `producer` and `created_at`. From worst to best: `needs_human`, `fail`,
`findings`, `pass`.

**Limits.** Each edge back to an earlier step has its own cap; above them a job-wide iteration cap
and cost caps. The template carries today's limits as data (review rounds, iterations, the turn
limit). The cap `SF_MAX_ITERATIONS` of the review's edge counts the review rounds without progress,
not the uses of the edge; a cap that is a number counts every use. Cost caps are per provider in
measured units, Claude in USD as the SDK reports it and Codex in tokens, and off by default.
Budgets per story point are decided for Part 3 (see Budgets per point below).
A caller of the evaluator takes its provider limit policy from the run queue's rule for a reset
(`RunQueue.#resets` in `queue.ts`): `queue.json`'s `on_limit` value `wait` is `manual`, and both
`resume-only` and `resume-then-queue` are `auto`. The queue's own holds stay as they are: after
`resume-only` and `wait` it holds itself by hand, after `resume-then-queue` it does not.
A workspace file may set these limits and no other: `calibrated_budget` (the budget fuse's switch),
`stalled_review_rounds`, `stalled_gate_rounds`, `gate_token_budget` (always both numbers,
`tokens_per_block` and `changed_lines_per_block`), `implementer_max_turns`,
`implementer_turn_limit_continues` (at most 10), `review_max_turns`, `quick_fix_max_lines` and
`quick_fix_max_files` (1 to 100,000 each: what a quick fix may change and still go on without a
review), `tool_stall_minutes` (0 to 60: how long a command of the Implementer may stay open with no
process of it running; 0 watches none) and `technical_failure_retries` (0 to 3: how often the
factory itself goes on after a technical failure, per phase of the job). The shared file may set
them too, except `calibrated_budget`. A workflow claim chooses each of the nine limits other than
`calibrated_budget` and `technical_failure_retries` on its own, in this order: the workspace file's
value, the shared file's value, the environment setting when it is set explicitly
(`SF_MAX_ITERATIONS`, `SF_GATE_MAX_ROUNDS`, `SF_GATE_MAX_TOKENS` for every started 2,000 changed
lines, `SF_MAX_TURNS`, `SF_TURN_LIMIT_CONTINUES`, `SF_REVIEW_MAX_TURNS`, `SF_QUICK_FIX_MAX_LINES`,
`SF_QUICK_FIX_MAX_FILES`, `SF_TOOL_STALL_MIN`), the template's value, the factory's default. The
job's snapshot freezes the chosen values and names them in `resolved_limits`; a limit it does not
name, a classic claim and a run pinned to classic use the factory's settings. This extends the
amendment of 2026-11-23 (SF-313) of ADR 0005 for jobs on the workflow engine: a settings file may
set both bounds of a quick fix.
`technical_failure_retries` has no environment setting and is not in `resolved_limits`: the snapshot
holds the workspace file's number, else the template's, and one without it means 1.

**Tasks.** A Task keeps today's form and may add `points:` (1, 2, 3, 5, 8 or 13, frozen at Start;
taken from Jira when present, an off-scale value rounded up to the next one, above 13 the ticket is
split; where missing, the Task check proposes a value the user approves), `workflow:` (a template)
and bounded overrides: model, effort, executor and skills per step ID, optional steps on or off
(at most 32 entries in 4,096 UTF-8 bytes after `overrides:`). A Task's skills replace or clear a
step's list (`implement:skills=implement+tdd`, `implement:skills=[]`).

**Quality floor.** The tests, the e2e specs, at least one review and the evidence check cannot be
removed by a workspace file or a Task. A required check is met by a pass, by a reused pass only on
the same tree and the same command, or by the user's explicit, recorded Accept over a failure. A
pass on the merge into the job's pinned target counts on the merge's tree while that target commit
and the job's base are still the ones it merged; an Accept counts only on the iteration's tree
(SF-449). A later MR preparation of the same iteration that pins a newer target runs each required
check whose pass is on an older merge again, once, before the floor decides (SF-449). A
workspace without an e2e command has no e2e step. A workspace without a test command leaves the
required tests check unavailable, never met (SF-371). An e2e run passes with its exclusions counted
and kept (SF-362). The user's Accept qualifies only over a proved failure: over a run that could not
happen, the check stays unavailable and earns credit only from a new run, and so does a timeout that
the e2e runner's `classicEnd` (`e2e-command.ts`) reclassified as unavailable (decided 2026-12-12 at
11:00, confirmed at 16:25). Beside the floor, on the workflow engine with the reviews on, a claim whose
review round has no reviewer is refused, also when a last review is configured, and a gate that the
workflow turns off makes Claude review the job, as a gate that a setting turns off does (2026-12-25,
SF-553).

**Snapshot and restart.** Start freezes the effective workflow (template, workspace file, Task)
with its schema version and digest in the job folder; later edits do not touch a running job, and
decision records point to the snapshot. The job's place in the workflow (step, attempt, counters,
pending decisions) lives in the job folder. After a restart, or a takeover by another machine that
receives the job folder and the worktree, the job goes on; an interrupted step runs again as a new
attempt without a recorded failure, and a session that cannot resume starts fresh. Delivery
steps (commit, hand-over, push) are the exception for now (amended 2026-12-12, coordinator default):
on both engines they use classic's delivery and its recovery, so a restart never gives an interrupted
delivery step a new attempt. An interrupted commit stops the job, and an interrupted hand-over is
undone or stops the job, as on classic, and the run stays on the workflow (SF-499-2). The user
approved on 2026-12-21, in the split of SF-472 into SF-472-1 and SF-472-2, that a proved rebase
conflict at Commit on a workflow run with the stock conflict Say routes resolves on the workflow
engine and returns to review on success. Since the decision of 2026-12-23 it resolves there whatever
Say routes the workflow has (SF-499-2). Pickup in SF-472-1 stops at `workflow_recovery_invalid` when
it finds `commit-conflict.json` and leaves the worktree and record in place. In this part, a sandbox
or sign-in hold of that conflict turn offers Restart and Abort without a Retry decision request. A
Guard Fix from MR preparation enters the frozen workflow's Fix step, or its Implement step when the
Fix step cannot take it. Where neither can, MR preparation fails with `workflow_recovery_invalid`
before a Fix is written, as it did before. The user decided on 2026-12-22 that a workflow job whose automatic landing's merge
check fails or times out on its scheduled retry stays on the workflow engine: the take-back of the
branch, the Fix, its reviews and tests, and the Commit, push and landing of the recovered revision on
the same open merge request. The recovery stays there after a merge conflict too, which is resolved in
a turn of the same Fix step, when the Fix starts a session of its own, and after a restart: a turn
that was cut off runs again, and a push or landing that was cut off goes on from where it stood
(SF-499-3). A run that cannot go back to its Fix step is refused with `workflow_recovery_invalid` and
stays pushed, its branch as it was. A budget refusal before the take-back leaves the job pushed. A
recovery cut off between the take-back and the Fix step's start is refused with
`workflow_recovery_invalid`, never taken up again.

**Switch and rollback** (amended 2026-12-12 and 2026-12-25). The user chose to be guided by the end result rather
than by consistency between the two engines: there is no shadow comparison and no count of
comparisons, and the planned live shadow (SF-380) is dropped. A workspace switches, for jobs claimed
after the switch, after a canary job on the engine whose result satisfies the user and the user's
explicit yes. Going back to the classic engine, which is proven, is possible at any time: one
recorded switch per workspace (CLI and dashboard) sends every new claim to classic at once; a job
running on the engine finishes there or is reset and restarted on classic; the classic path stays
intact and tested, and nothing removes the classic routing until the user decides otherwise (decided
on 2026-12-25, see the amendment "The classic engine is removed"). The
factory's own workspace switches first; the company frontend follows right after, in propose mode,
with the features of Parts 3 and 4 turned on for it one by one as they land.

**Part 4A: pinned skill sources** (amended 2026-12-12). Skill sources form an open, schema-checked,
revisioned settings registry (`skill-sources.json` in the settings folder, its JSON Schema
generated from the runtime schema like the workflow file's). An external source is pinned by its
HTTPS origin, a full commit and the content digest of its skills, and is read offline from a local
bare Git mirror; fetching the mirror is not the factory's. A bump of a pin requires a planned ticket
and the user's approval bound to both exact commits and the complete bytes of the patch between
them; the registry changes only when that approval is applied. A materialized bundle is sealed
read-only. Sandbox mounts give every executor read-only access to its skills, with the delivery and
the Task's selection by registered skill ID only following in SF-393. The repository ships neither
a seed registry nor a global skill installation: after landing, the coordinator provisions the
mirrors, registers and materializes pstack and the skills installed from `~/.agents/.skill-lock.json`,
links each bump's private plan package from its planned Task, and applies the user-approved digest locally.
The approved pstack pin is `https://github.com/cursor/plugins` at commit
`c6a1d764ee9eb0308ee099e17c04e566c76128b9`, skills under `harness/pstack/claude-code/skills`.

**Part 4B: skill selection** (amended 2026-12-14, SF-393; 2026-12-24, SF-523, SF-547, SF-546; 2026-12-25, SF-566).

- **One source** (user decision, 2026-12-24). Skills are chosen in the workflow's YAML, by step, by the
  names of the installed skills. The pinned registry of Part 4A, which no workspace used, goes. The
  factory's own lists stand in the template, and there is no choice by role (amended 2026-12-25, SF-566): in
  every template a place without a list has no skill, and no code fills one in. An earlier factory's choice
  by role (`skill-roles.json`) is not carried over; `sf serve` warns where it differs from the factory's own.
- **Who wrote a list decides** (amended 2026-12-25, SF-566). Not every installation has every skill of the
  template, so a skill of the template's list that is not installed is passed over and stays in the list, and
  the template's list at a step whose launch takes no skills is passed over whole: the claim leaves it out of
  the frozen workflow. The same faults in a list of a settings file or a Task are refused, also when the list
  repeats the template's. The file a value comes from tells who wrote it; no field of its own does.
- **Selection.** The steps whose launch uses skills (`implement`, `fix`, `mr_text`, `claude_review`,
  `codex_gate`, `simplify`, `last_review`, and a workspace's own step, whose action has the handler `skill`) name an ordered list
  of installed skills, each once. The template's list, the shared
  settings file's, a workspace overlay's (`steps.<id>.skills`) and a Task's override
  (`<step>:skills=<name>+<name>`) each replace it whole, and `[]` gives the step none. A list decides for
  its own step alone, on both engines: a step without one has no skill (amended 2026-12-25, SF-566). The
  template has no list at `simplify` and `last_review`: the simplification pass then follows no skill, and
  the workspace's `last_review_skill` decides whether there is a last review and what it follows, until that
  key goes. A list at `last_review` decides both, whatever the key: an empty one, and one whose step has
  `enabled: false`, is no last review. A message's and a merge
  conflict's turn go on with the step that wrote last, as the routes for a message do: `implement` until
  the first Fix is applied, then `fix`. A claim, `sf workflow validate` and the Workflow page (its read,
  Preview and Save) check the names of the settings files and the Task against the installed skills, at each layer before the next
  replaces it; a diagnostic names the file and field, or the Task's one-based entry, and the reason, never
  a name. A skill at an agent step whose launch uses none (the Design review)
  is refused at the same places. Skills overrides are allowed on workflow claims and never change the routing,
  with one exception, `last_review`: only the workflow files decide whether the last review runs. A Task
  that overrides its skills is refused on both engines, and on a classic claim so is one whose `enabled`
  for it differs from the files' beside a list (coordinator default). Children of a parallel group bound to one action handler
  carry one list. The job's `skills` event records the lists of its steps and no role's (amended 2026-12-25,
  SF-566; an event of an earlier factory that has the roles' is read as before), and the job keeps them
  across settings edits, Retry, Resume and takeover; Restart claims with the ones of then.
  The work before a job takes lists too, at four places of `planning` in a settings file: each checker of the
  plan check (`task_check.claude`, `task_check.codex`), `plan_revision` and `planner_session` (amended 2026-12-24,
  SF-546). They merge and are checked as a step's. A template's planning stages take a list at the same places
  and at no other (amended 2026-12-25, SF-566); `classic` has one for the planner, and without a list an
  agent has no skill. A list's skills are read from
  the installed ones at each run, not from the snapshot, which holds only the skills of
  the jobs. ChatGPT's endpoint knows no workspace, so ChatGPT takes the planner's list of the shared settings
  file, then `SF_PLAN_SKILL`, then the template's list; a fault in the file is a warning and never stops it. A
  skill of a settings file's list that is no longer installed when a check or a revision starts is a failed
  check or revision, before
  any session; its message names the skill, because the user has to install it or take it out. One of the
  template's list is passed over, and the run's record names it.
- **Pins.** No claim writes `skill_pins` any more (amended 2026-12-24, SF-523). A workflow job an earlier
  factory claimed with them keeps them until it ends; its Restart claims without them. The pins hold each
  source that serves a selected skill, by source ID, with its commit, content digest and registered skills
  map; its sealed bundles are verified offline without Git. What follows is about such a job.
- **Invocation.** Each agent launch of a pin-bearing job loads exactly its step's selection: the
  step dispatch began (a parallel child its own), the originating MR text step's for MR rewrites and
  conflict turns, the last review's own step (eligible as dispatch decides it). The skills are copied per launch into a private folder, each `SKILL.md` set to
  `disable-model-invocation: true`, mounted read-only outside every discovery folder, and the agent
  is told first to read and follow them in order. The host's installed skills are hidden and the
  discovery folders of the worktree and the scratch masked. A pin-bearing job gets no recorded role
  skills, no `/implement` command, no `SF_REVIEW_SKILL` and no last-review skill copy; the last
  review then reviews by its pinned skills, or without any against the Task and the repository's
  rules (coordinator default).
- **Recovery.** An absent bundle is rebuilt from the mirror's exact local Git objects. A pinned skill
  that is missing or corrupt stops the job before its provider starts, with no credit and no Fix,
  at the native `skill_unavailable` stop ("Pinned skill unavailable"): an ungrouped error that offers
  only Restart, with the lists as they are then, and Abort (coordinator default). Replay after a restart
  or a rollback launches through the same path.

## Decisions for Parts 3 and 4 (amended 2026-12-12)

On 2026-12-12, the user approved the Part 3 and Parts 4–5 splits and their recommended decisions. Rules marked “coordinator default” are conservative defaults the coordinator settled during planning and the user may change.

### Guards and protected paths

- Dispatch requires read-only workflow files, skills and settings, hidden secrets and state, and private writable scratch.
- Provider credentials are read-only to agents and refreshed on the host.
- Exact Task approval grants writes to eligible workflow or skill files explicitly listed under Files in the job’s worktree (coordinator default).
- Command credentials require scoped grants, and builtins get only their registered capabilities.
- Hooks get read-only worktrees, and watched-path changes stop for the user without a Fix (coordinator default).
- Files grants: a workflow claim of the exact approved Task text freezes `workflow_write_grant` (that text's sha256 and the Create and Modify paths of its single top-level `## Files` section). Only the writing roles (implementation, MR text, rebase) get it, and only for existing single-link regular workflow or selected skill files inside the worktree. The folder that directly holds a granted file opens for writing, so the file can be replaced by a rename; every other entry the folder has at the launch, subfolders whole, stays read-only. A granted file inside `.git`, the agent configuration or a write denial stays read-only and opens nothing. A folder that holds a symbolic link does not open: its granted file is writable in place only. A new file in an opened folder is part of the change and left to the review; the next launch binds it read-only. Classic and unapproved claims get none; Restart recomputes it.
- Proved prelaunch refusals: a workflow agent whose guarded launch refuses before its provider starts (sandbox off, unsupported host, no bwrap, no socket filter, unsafe scratch or mount, no startup acknowledgement) records a refusal tied to its run, snapshot, attempt or prelaunch position and frozen executor. The record's SHA-256 proves an `infrastructure_error` request (`sandbox_unavailable`, Retry or Stop) whose stop message starts “The workflow agent sandbox could not start”. Without a binding or a proof the native stop holds; a stale refusal is dropped. Admission and settlement check the record itself against the request. Retry (the request's classic route, under its resolution ID) and Go on run the held step again in a fresh guarded attempt: a review round or Simplify runs its round again, MR text or the last review runs MR preparation again, an Implementer or conflict turn goes on as the Implementer's turn.
- Host-refresh holds: a failed provider login (Claude `authentication_failed`, Codex 401 or refresh failure) stops at the native `workflow_auth_refresh_required`, with no decision request, before any login parking. The user signs in on the host; Go on runs the held step again.
- Command mounts: a workflow claim's test and e2e commands and its hooks run in the classic command sandbox with the protected path policy built for the folder they actually run in (the job's worktree, or the detached worktree of a run on the merge). The run keeps the classic private `/tmp`; after the worktree and e2e binds, a private scratch folder is bound writable at its own path, the settings, the state and the provider homes are hidden wherever a writable bind would show them, and the worktree's workflow templates, selected skills and watched paths (`.git`, `.claude`, `.mcp.json`, `.codex`) are bound read-only; the overlay, the snapshot and the settings stay in the hidden settings and state folders. A command writes its worktree and the e2e artifact folder; a hook gets the worktree read-only, `/bin/sh` with its verified script and stdin, and the test environment only. A credential mapping (until scoped grants exist), a named lock, a port declaration other than exactly the runner's `e2e_ports` on the e2e binding, a host without Linux or bwrap, a watched path that is a link, an unsafe scratch, mount or overlap, and a sandbox that fails or runs out of time before its handshake refuse before anything starts, whatever `SF_SANDBOX` says (`sandbox_unavailable`, message "The workflow command sandbox could not start."). After the handshake, exit 126 or 127 and a lost e2e port are `command_unavailable`; a protected path that changed by the run's end or its cancellation is `sandbox_integrity_changed`. Each is an unavailable record that earns no failure or floor credit and takes no Fix or Accept; only a proved prelaunch refusal becomes an `infrastructure_error` request (Retry, Stop), and a guarded Retry runs the held check again on the workflow, fresh.
- Builtin authority: a builtin step's action resolves, through the frozen bindings, to a registered handler (Clean, evidence, commit, hand-over, push), each with the capabilities it declares and schema-checked inputs, bound to one delivery function and given no file system, shell or process of its own. An unregistered alias, invalid inputs or a missing capability refuse before any intent or invocation (`builtin_unavailable`, "The workflow builtin lacks the required capability."); a stale or cancelled attempt publishes nothing; a push needs the user's explicit approval of the run and of the exact commit it sends. The approval is carried by the request: the dashboard's Approve and Create MR send the run and the full commit the page shows, and `sf approve` and `sf mr create` take `--commit <full OID>` for the job's current run. Under the lock, before anything is sent, a workflow claim's push without an approval, or whose run or commit is not the job's run and the exact commit it would send, is refused (`push_approval_required`). This covers a tip pushed as it is and a handed-over branch's commit. The automatic landing's Create MR is approved by the user's standing delegation (SF-405, decided by rule): it carries the run and the prepared commit the landing verified. A classic claim keeps its behaviour.

### Hooks

- Hooks are registered deterministic scripts with pinned digests, JSON input and output, and a 60-second timeout ceiling.
- Hooks run before a step, at confirmed startup or after completion, adding findings or citing evidence from that attempt.
- Hook failure or changed script bytes stop the workflow for Restart or Abort.
- Registration (amended 2026-12-15, SF-384): `bindings.hooks` registers each hook by ID with its script name, the lowercase SHA-256 of the script's bytes and a limit of 1 to 60,000 ms; an overlay merges the registrations by ID and replaces a step's hook lists whole. A step lists its hooks in `hooks.before`, `hooks.during.started` and `hooks.after`, each hook once per list. A human step and the builtin commit, hand-over and push take none, whatever action alias names them.
- Scripts and claims (amended 2026-12-15, SF-384): a script is `hooks/<script>.sh` in the settings folder, a regular file of one link in a hooks folder of the settings' own, opened without following a link; the bytes hashed are the bytes run, in the command sandbox with a read-only worktree. A workflow Start and Restart check every hook the exact snapshot names before anything is archived or retired (`invalid_content`); a classic claim reads no script.
- Protocol (amended 2026-12-15, SF-384): one UTF-8 JSON object each way, `schema_version` 1. Input and stdout are bounded to 64 KiB and stderr to 16 KiB. A hook adds findings (its ID as their source) and, after completion, cites the evidence of the attempt's own bound result. A blocker or major finding turns a pass into findings. A hook's streams are never kept.
- Failure (amended 2026-12-15, SF-384): the first failure stops the run for good: its receipt (attempt, trigger, event, hook, times and fixed reason) is the proof. Where the workflow binds `infrastructure_error`, a `hook_failed` request bound to that receipt offers Stop alone, which the arbiter never takes. The job stops at `hook_failed`: Restart (a new run) or Abort (the user's Stop), no message, Go on, Retry or Accept. A hook whose sandbox refuses to start it, or during which a protected path changes, is instead the step's guarded hold, as a command's would be; an after hook's hold (amended 2026-12-15, SF-384-1) is recoverable at a review round (Go on or Retry), a check (tests, e2e) and the MR text (Retry); at any other step Retry and every message are refused, which leaves Restart or Abort.

### Decision modes, batches and the arbiter

- Each category uses `human` for user decisions, `propose` for recommendations the user confirms, or `arbiter` for automatic decisions with user notification.
- A fresh arbiter follows written rules, records reasons and handles only allowlisted actions backed by verified evidence from a single other vendor, otherwise deferring to the user.
- Only the user can accept risk (except the arbiter's delegated software-factory Accept below) or a proved quality-floor failure, approve pushes, raise hard caps or supersede decisions.
- Each run can freeze one immutable ordinary batch for dashboard, chat or CLI confirmation, with Yes approving all and No returning all for manual resolution.
- Urgent cap and infrastructure proposals go individually before batching.
- Incompatible proposals go to manual resolution together (coordinator default).
- Arbitration allows two attempts including interruptions and refusals, with unknown usage barring another (coordinator default).
- Factory Part 3 arbitrates blocker-or-major versus nit disputes and safe infrastructure retries, with cap decisions in `human` (coordinator default) except the arbiter's delegated cap Accept below.
- Standing delegation (user, 2026-12-13, SF-405): in the workspace `software-factory` with `auto_land` on, the user's approval covers the push, the merge request's creation and merge, and the simplification Skip; the factory takes them by rule (`decided_by: rule`, note `auto_land: <action>`) on both engines, reading `auto_land` from the registry live. Accepting risk (except the arbiter's delegated software-factory Accept), a proved quality-floor failure without the user's recorded Accept, and every other workspace stay the user's.
- Standing delegation (user, 2026-12-13 06:29, coordinator's decision log, SF-387): in the workspace `software-factory` only, never in a product workspace, the arbiter may apply the user's standing yes. It may Accept at the four eligible caps (`review_churn`, `iteration_limit`, `gate_rounds`, `gate_budget`) when only nits or narrowing findings remain, and Accept at `simplify_offered` through Skip's `skip` handler. A failed build or test vetoes it: the latest tests or configured e2e run failed, or was accepted failing over a failed run. Each waived finding gets its own risk record (`accepted_risk` settled by the arbiter, with its reason and resolution), the user is notified, and `sf settle <workspace> <ticket> <id> fix` reopens it. The user keeps the quality floor, pushes subject to SF-405, cap raises, supersession, the last review's dismissal and the acceptance of screenshots.

### Budgets per point (Part 3 budget calibration)

- Typical cost is median measured usage by workspace, provider and exact frozen story-point size.
- Calibration uses at least five measured runs per cohort in an inclusive rolling 90-day landing window, visible in Goals and `sf budget` (coordinator default).
- Opted-in jobs freeze thresholds at claim, warn at 2× and block new dispatch at 3× (Claude only, see Budget fuse), or sooner at a lower absolute cap.
- Sparse cohorts and failed or missing calibration fall back to absolute caps and allow the claim, with one Stream warning for failed or missing calibration (coordinator default).
- At 2×, Stream warns once per run with a best-effort notice under workspace settings (coordinator default).

### Budget fuse (Part 3 budget fuse)

- Opted-in jobs freeze thresholds at claim, warn at 2× and block new dispatch at 3×, or sooner at a lower absolute cap (coordinator default, 2026-12-15).
- Calibrated Codex usage warns at 2× and never stops a job; Claude keeps the 3× stop; snapshots frozen before keep their thresholds (user, 2026-12-22, SF-485).
- A cap compares the measured total; an unknown reading stays recorded and never stops a run (user, 2026-12-23, SF-494).
- Per provider, the absolute cap wins a tie with the calibrated stop (coordinator default, 2026-12-15).
- Sparse or unusable cohorts and unpointed claims fall back to absolute caps silently (coordinator default, 2026-12-15).
- Failed or absent calibration permits the claim under absolute caps, with one Stream note (coordinator default, 2026-12-15).
- The 2× warning comes once per run, with a best-effort notification under the workspace's notification settings: title "Budget warning", priority `default`, the workspace and ticket on the first line of the body and the note on the next (coordinator default, 2026-12-15).
- Only the user may raise hard caps, through a later ticket. The fuse keeps the quality floor and the user's recorded Accept over a proved failure as they are.
- SF-381 owns the switches: a workspace turns the fuse on only after satisfactory workspace canaries and the user's explicit approval. A recorded rollback routes new claims to classic at once; active workflow jobs can finish there, or be reset and restarted on classic. The product frontend follows the factory in `propose`, enabling features individually.

### Skills and pinned sources

- The schema-checked registry starts with installed skills and pstack from `https://github.com/cursor/plugins`, commit `c6a1d764ee9eb0308ee099e17c04e566c76128b9`, directory `harness/pstack/claude-code/skills`, with no global install.
- Sources pin full commits and content digests, and bumps require a planned ticket and user approval of the exact old and new commits and their diff.
- Tasks replace or clear ordered per-step lists of installed skills; no claim pins a bundle (amended 2026-12-24, SF-523).
- A step without a list has no skill; the factory's own lists stand in the template (amended 2026-12-25, SF-566). The workflow's YAML is the one source for skills (Part 4B, One source), and the registry above goes with it.

### Principles and proof

- Flags `ui`, `redesign` and `nontrivial` require applicable design proof before delivery, with fresh review for judgments.
- The user can waive a named principle with a recorded reason by approving the exact Task before its check (coordinator default).
- `test_behaviour` applies to `ui` or `nontrivial` and requires selected tests to fail on the base and pass on the change.
- The `prove_it_works` plan flag, normally on for product Tasks and off for factory Tasks, requires fresh e2e or, where e2e is absent, `live_check` to exercise the running change.
- **Design claims (SF-394-1; the SF-394 design approved with this plan, its split on 2026-12-21).** A Task claims design work with three front-matter keys, one line each: `plan_flags`, a bracketed list where `ui` selects `experience_first`, `redesign` selects `redesign_from_first_principles` and `nontrivial` selects `build_the_lever`; `prototype`, a planner prototype's file name, `@` and its SHA-256; and `principle_exceptions`, a JSON object waiving flagged principles, each with its reason, which needs the user's approval of the exact Task in every workspace. A design claim on the classic engine is refused with `design_needs_workflow`: "The design principles need the workflow engine." An unwaived `ui` claim requires a prototype, pinned for the Implementer. No reviewer judges it, so the design proof below does not hold its delivery; its required proof is the test proof SF-395-2 adds. A queue entry held for an unapproved waiver shows `plan approval required`.
- **Review principles.** For `redesign_from_first_principles` and `build_the_lever`, the proof is a fresh reviewer's passing judgment with cited paths. `redesign_from_first_principles`: the design follows from the problem rather than patching the old shape; new or changed concepts are reflected where they are defined (types and interfaces), where the Task says they are explained, and in the tests or examples that use them, and old structure kept only for compatibility has a stated reason. `build_the_lever`: repeated or manual work that the change touches becomes a reusable artifact (a script, check, codemod, skill or factory feature) instead of being done by hand, or the Report says why the work is one-off and the reviewer finds that sufficient.
- **How the design proof holds delivery (SF-394-3).** Start and Restart refuse (`invalid_content`) an unwaived review principle unless every delivery route of the frozen workflow passes an enabled, correctly bound `design_review` with a fresh session that covers it, and then the commit: "<principle> needs an enabled design review on every delivery route." The stock workflow keeps the step disabled, so a workspace overlay enables it. The review counts only where MR preparation can start it: after the MR text and before the commit, with nothing between the MR text and it but the last review, the paired screenshots, the evidence check and a triage whose comments are not the user's to answer. A flow with a review that may run anywhere else (after Clean, or between the dashboard's screenshots and the MR text), or that cannot be launched (one that resumes a session, runs on another executor or sits in a parallel group), is refused even beside one that counts, since its run would stop there. The tree to judge is kept on the review's attempt before the reviewer runs, and only that tree can be proved. The review's completion writes its proof in the checkpoint: the run, the snapshot, the iteration, the attempt, the tree, the published result and the outcome (a pass, findings, or unavailable). Only the publication the reviewer's session made is bound to it; one replaced since, one of another attempt or iteration or one the attempt names a reused source for (no hook reads it), one that is not a judgment this review writes (its principles, its reviewer, its cited paths), or an iteration whose metadata cannot be read is unavailable proof. A publication the runner did not bind before it died is never credited: the change is judged again. The commit is made only on the job's own branch, at its base or at a commit known as the factory's by its exact OID: the checkpoint's, or one listed in the job folder's `own-commits`, where each commit the factory makes for such a run is recorded before the branch moves onto it, so one a crash left is known again and one amended since is not; on any other branch or commit nothing is committed or reset and the delivery is held. The factory names that branch, never the one the worktree is on, and moves it only from the commit it verified there, which is also the new commit's parent, so a branch switched or a commit made by hand meanwhile is left as it is. A rebase of such a run that stops or fails is aborted without writing the branch: the worktree goes back onto it at the commit it holds by then, and again when the branch moved before the worktree was back on it; an abort whose branch keeps moving fails with the rebase still in progress, for the next abort. Such a rebase never stashes, whatever `rebase.autoStash` says: it does not begin over an uncommitted change of a tracked file. It moves no other local branch either, whatever `rebase.updateRefs` says. The commit is made only from the tree a completed pass judged, and only when it still holds that tree after its rebase, so a rebase that brings in the target's changes holds the delivery, its commit left on the branch as the factory's own for a Restart. A commit that cannot be recorded beside its result is taken back by moving the branch alone, never the index or the files. Only the exact OID the commit, the rebase or the move made is bound, kept or taken back (a rebase's is read from the reflog entry the rebase itself wrote with it, not from what HEAD holds after), so a branch that holds another commit by then, one of the same tree included, holds the delivery and is left as it is, as is a worktree changed since; a resolved conflict is a new iteration with its own review. The checkpoint keeps the commit's OID beside its result, and the hand-over and every push, `--as-is` included, deliver only that commit, by its OID, once the run's own Commit attempt completed with a pass; the hand-over reads it off the branch before it changes anything, checks it out by that OID, and moves the branch to the base, or back when it is undone, only from the commit it left there, so a commit made on the branch meanwhile stays. A move onto the base starts only from that commit, and the proof follows only to the commit the move makes of it, of the same tree; a move that changes the tree holds the delivery. A Save or a Reset of the MR text makes a new commit with the new message and replaces the prepared commit on the job's branch only while the branch holds it; the proof follows only to that new commit's OID, recorded first. It starts only from the bound commit, and fails when the proof does not follow. The job folder's `mr-change.json` names such a change while it runs: the run, the branch's old and new name, the old and the new OID. A change that cannot be finished is taken back, its new branch name too, only while the branch still holds it. A change is finished only when the branch, under its new name too, holds exactly the new OID at the end: a commit made by hand that the rename took along goes back under the old name with it, stays there, and refuses the Save. One a crash cut off is taken back the same way at the next Save, before the names are checked, and only when that record names it; while the renamed branch holds another commit, the record stays and every Save is refused, naming the commit to put back. A job whose prepared commit is any other than the bound one is refused. The checkpoint also keeps the OID of a commit the factory left on the branch undelivered (`branch_tip`: a stopped rebase, a resolved conflict, a rebase or a move that changed the tree). A Restart at the hold goes over a branch only at that commit or the bound one and refuses any other, the job's own prepared commit included when the checkpoint does not name it, so it never retires the user's commits. The classic fallback is held to the same proof. Only the run's own snapshot and checkpoint together say that no proof is needed; a run whose records are missing, foreign or unreadable is held. Findings, unavailable proof and a commit without its proof stop the job at `design_proof_required`, which takes only Restart and Abort; an approval or a move of another commit is refused and leaves the job as it is. A run without an unwaived review principle keeps its route and gains no field.
- Opted-in e2e: Rerun the exact failed specs at the frozen target SHA. Skip Fix for reproduced failures and route inconclusive comparisons to infrastructure. Accept meets the floor only over a proved primary failure. An E2E command that could not run requires an infrastructure rerun. Comparison evidence earns no floor credit.

### Last-review triage, screenshots and hand-over

- Only the user may dismiss last-review comments or select questions and follow-ups.
- The arbiter selects only verified, clear, in-scope change requests, with at most one triage Fix per job followed by fresh last review (coordinator default).
- **Paired screenshots (4F, SF-397; amended 2026-12-15 by the user's decision).** Capture the pinned target and reviewed change under matching conditions. Publish pairs, diffs and capture failures under Paired screenshots on Stream. A complete capture with differences does not stop the job: the user confirms the differences on the job page, and automatic landing does not land the job until they have. The user judges them against the Task's `[visual]` criteria. Codex may show an advisory verdict per difference, and it never stops, holds or gates anything. A later capture needs its own confirmation. An incomplete capture reports `needs_human`. Capture produces empty findings, earns zero quality-floor credit and stays out of merge request text.
- Only `[visual]` criteria from the exact approved Task define expected differences (coordinator default).
- IDE hand-over includes approved criteria verbatim and evidence, with an optional managed preview on `127.0.0.1`.
- Readiness requires readable evidence for each required check, and checklist marks stay page-local (coordinator default).
- Managed preview opts in through the private workspace overlay and listens only on `127.0.0.1`. It is advisory to delivery, checklist, quality floor and approval. Allow one attempt per hand-over per service lifetime. Remote viewers see status without the URL or port. Omit the card when unconfigured.

### Product rollout

- The factory switches first and drills rollback, then the product frontend follows immediately in `propose`, enabling Parts 3 and 4 features individually as they land.
- Each workspace switches after the user reviews two or three varied workflow canaries and explicitly approves, with advisory coverage of review fixes and a failed spec where e2e exists.
- Turning Part 3 on for the factory follows the same rule: a successful canary and the user's yes (coordinator default).
- Last-review triage and ready-to-test hand-over precede design-principle work.
- Recorded CLI or dashboard rollback immediately routes new workspace claims to classic, while active jobs can finish on workflow or reset and restart on classic.
- `sf smoke` exercises both engines after each installation of the factory, by hand or by the factory itself. A health warning flags 24 hours without a passing classic job or smoke.
- Goals shows each Task’s engine and weekly measures by engine for weekly coordinator review.

> Amendment 2026-12-13 (SF-411): Planning is part of the workflow. Workflow definitions describe the stages before `implement`, and the Workflow page draws them above it. The first release describes existing behaviour and its settings. Later releases let workspaces configure the planning stages (SF-412 to SF-414) and choose a planner session or a Jira issue as the plan source (SF-415).

> Amendment 2026-12-13 (SF-414): A workspace can require plan approval before Start.
>
> - **Overlay.** A workspace overlay sets `planning.approval.mode` to `advisory` or `required`. It is merged onto the template's `approval` stage by stage ID. An overlay for a template without that stage is refused at `planning.approval`. An omitted mode is advisory, also in a workflow without an approval stage. The factory's own workspace (`software-factory`) keeps approval advisory: `required` is refused there at `planning.approval.mode`, in a saved overlay and in one supplied by the dashboard's editor. A template's own stages declare no mode, and a Task's overrides cannot set it.
> - **Exact revision.** In required mode, a new claim needs the user's approval, recorded in the ticket's History, of the exact text of the saved Task file, by its sha256. A missing or stale approval refuses the claim with `plan_approval_required`. The refusal names the command that approves that revision: `sf plan approve <workspace> <ticket> --sha256 <sha256>`. A History that cannot be read refuses the claim with the same code.
> - **Launch rules.** Both engines enforce the approval on every new claim: manual Start, the queue's Start, a canary and Restart, with or without `--keep-files`. The check runs before anything is archived or claimed. On Restart, it also runs before the runner stops and before the kept files, the branch or the worktree are touched. The job's first copies of the Task (the worktree's file, `task.md`, `review-task.md` and `job.task_sha256`) use the approved text the claim read, even if the file was edited since. Resume continues an existing claim and needs no approval.
> - **Force and the queue.** Force (Start anyway) skips only the plan check, never a required approval. It is refused without the approval of the saved Task file, and a forced entry whose Task is edited waits again for a new approval. Queue admission stays open: a ticket joins the queue without an approval, so its checks and revisions go on. Only its start waits, and the queue shows why (`plan approval required`). An approval wakes the queue.

> Amendment 2026-12-14 (SF-415): A Jira issue can be the plan.
>
> - **Source.** A workspace overlay sets `planning.request.planning_source` to `planner` (the default, also when omitted) or `jira`. It is merged onto the template's `request` stage by stage ID; an overlay for a template without that stage is refused at `planning.request`. Templates stay strict, a Task's overrides cannot set it, and job snapshots leave planning out. The source is read with the registry's cap check on both engines. A workflow that does not load counts as `planner`, and its diagnostics are shown on the workspace; there a planner Create still works, while an explicit Jira Create and every Refresh are refused with those diagnostics (`invalid_content`). A Create whose intent differs from a valid source is refused the same way.
> - **Create.** In a Jira workspace, New ticket validates the workspace name, the issue key (`issue_key_invalid`) and the ticket name, reads the issue afresh outside every lock (the estimate on either engine), then under the Execution's lock checks the source, the checkout and the `issue_import` settings the read used (prefixes, site, hook, points field: `issue_import_refused` when any changed) again and writes the Task only where none exists (`ticket_exists`). The form's title, request and estimate are not used; the owner is kept; no request file and no planner start.
> - **Protection.** The Task holds the issue key, the title, the base, `jira_source`, a UUIDv4 `jira_revision` and `jira_snapshot_sha256`, then the estimate lines, and the issue's request between two delimiter lines; above 13 points the factory's split advice follows outside the hash. The hash covers the source, the revision, the title line, the delimited block, the estimate line and the points the estimate gives. Every write (Save, `write_task`, the plan revision, a points approval) is refused with `jira_plan_conflict` when it adds, drops, repeats or alters managed data, or when the saved file's own managed data is no longer intact; a planner Task cannot gain any. Local notes, other front matter, local points without an estimate and images stay the user's.
> - **Refresh.** Refresh (the ticket page, `sf plan refresh`) uses the Task's saved source whatever the workspace's source is now; without one it is `jira_plan_missing`. It reads the issue outside every lock, on the saved site (`issue_import_refused` when the configured site differs, `issue_import_off` without the issue read), then, with those `issue_import` settings checked again, commits under the run queue's lock of the ticket, the Execution's lock and the Task write lock, over the sha256 it started from, refused while a job runs (paused aside) even when nothing changed. Equal data keeps the bytes and the History; a change rotates the revision, keeps every local byte and is recorded as edited.
> - **Staleness and engines.** A changed Refresh is a new revision, A to B to A included, so approvals, checks and proposals bound to the old sha256 go stale. The plan check, the queued-only revision and the plan approval apply to Jira plans on both engines, manual Start and Force included; Force skips only the check. The factory's own workspace keeps approval advisory.

> Amendment 2026-12-12 (SF-396) — Last-review triage
>
> - **Where.** A frozen binding of the `last_review_comments` category enables a triage step between delivery and commit. Without that binding the step is skipped and the job commits as before. An empty review advances to the commit.
> - **Who.** Only the user may dismiss last-review comments or select questions and follow-ups. In human mode the job waits for the user. In propose mode the user confirms an independent recommendation. In arbiter mode the arbiter may resolve allowlisted selections, with recorded reasons and a notice to the user. Missing independent provenance leaves the request held for the user, and the user can supersede an answer.
> - **What the arbiter selects.** The arbiter selects only verified, clear, in-scope change requests, with at most one triage Fix per job followed by fresh last review (coordinator default). The job-wide limits still apply.

> Amendment 2026-12-15 (SF-388) — Batched confirmation
>
> - **One batch per run.** A run freezes at most one immutable ordinary batch of the arbiter's proposals, for the user's confirmation on the dashboard, in the chat or with `sf decide`.
> - **Urgent first.** Urgent requests (`cap_reached`, `infrastructure_error`) are offered singly, in request-ID order. While any of them is unresolved, declined or stale ones included, no ordinary batch is frozen or shown.
> - **Separate decisions.** A quality-floor Accept, a push, a hard cap's increase and a ledger `accept_risk` never join a batch: each stays a single request for the user's own decision.
> - **Yes and No.** Yes approves every member atomically. No returns them all to manual resolution.
> - **Late proposals and overrides.** A proposal made after the batch froze stays a manual request. An override is a superseding decision.

> Amendment 2026-12-23: A run on the workflow engine stays on it.
>
> - **Decision.** The user decided on 2026-12-23 that a run of the workflow engine no longer moves to the classic engine. The defects of the workflow engine are fixed one by one instead. This is the decision that "Switch and rollback" above waits for, for runs that are already on the workflow engine. A workspace can still send its new claims to classic.
> - **Commands and answers.** A command of the user, or an answer to a decision request, takes a route on the job's frozen workflow. Without a route it is refused before anything changes, and the refusal says what the user can do instead. It never goes to the classic engine.
> - **Holds of an agent.** After a failed sign-in or an agent's sandbox refusal, Go on and Retry run the held step again on the workflow. Results that are already stored stay. This replaces the classic route of that Retry in "Guards and protected paths" above.
> - **Delivery.** The delivery exception in "Snapshot and restart" above ends. A commit that failed or was interrupted waits for the user, whose Retry commits again. After a hand-over that was refused, failed or was interrupted, the job is ready or waits for the user, and a change the user asks for goes on from there (SF-499-2). A landing's recovery, with its merge conflict, its push and its own landing, stays on the workflow (SF-499-3). A Guard Fix runs on the workflow.
> - **Quick fix.** It gets a route of its own on the workflow.
> - **A message to a working job** (2026-12-24, SF-535). It needs no route. It goes into the turn that runs, and the job stays in `working`: no transition, no workflow edge, no continuation and no step attempt of its own.
> - **Order.** Each part lands on its own, and until then its path works as it does today: first the missing routes (SF-496, SF-497, SF-509, and SF-502 for settling a stop and asking for a new review), then the refusal of commands (SF-498) and answers (SF-505) without a route, delivery (SF-499) and quick fix (SF-501). Runs that were pinned to classic earlier stay readable. Since 2026-12-26 (SF-609) a decision answer left open on one is no longer carried out, and while it is open only Abort and Reset change the job; its other commands stay as they are until SF-616.

> Amendment 2026-12-25: The classic engine is removed.
>
> - **Decision.** The user decided on 2026-12-25 that the classic engine goes now, not at some later date. This is the decision that "Switch and rollback" above waits for. What it says about the classic path (that it stays intact and tested, and that a workspace can go back to it) holds only until the steps below end it. So does what "Product rollout" says about canaries, the rollback, `sf smoke` on both engines and the health warning.
> - **Order.** First the workflow engine learns what only the classic engine does today: the move of a part onto its base after the other ticket is merged (SF-578), and four smaller gaps (SF-583 to SF-586). The test files move to the workflow engine in groups, side by side (SF-582, SF-594 to SF-598, SF-603, SF-604). Then new jobs no longer start on the classic engine, in any workspace: this one step takes the place of a switch of each workspace, and it asks for no canaries. After it the classic engine's code, its switch and its settings go. Two things may go before this step. One is the dashboard's part of the switch, the Engine column and its panel in Settings: until then `sf workflow engine` alone switches a workspace and takes it back. The other is what only asks which engine a workspace has: the Workflow page and its check of a settings file, the import of an issue, a new or saved Task and the plan check. They then answer as for the workflow engine in every workspace, also where a job would still start on the classic one. The factory works after each step.
> - **Tests.** A test file that moves to the workflow engine no longer covers the classic path, on purpose. The classic path gets no second set of tests. A file stays on the classic engine as long as it stands on the list that SF-582 makes, and the list ends empty.
> - **Jobs.** A job that runs on the classic engine finishes there. Once new jobs no longer start on it, a job that stopped there can be opened, aborted or started again, not continued. Its records stay readable.
> - **No way back.** Right before new jobs stop starting on the classic engine, a Git tag and a copy of the state folder are made. They are the only way back: the old version cannot read a newer state.
> - **No engine argument (2026-12-26, SF-615).** The checks of a claim take no engine any more. This removes `design_needs_workflow`, which this document names above, and the classic-only rule on `last_review:enabled`. The routing rule and the refusal of `last_review:skills` stay.
> - **Conflict and Move (2026-12-26, SF-617).** Commit sends the Fix Conflict or stops the job. Move returns to Clean on the frozen workflow, from the proved commit where proof applies. A rebase left open when a turn ends stops the job; the person finishes or aborts it, then tells the Implementer to go on. This ends what “What stays” says about the classic engine and the runs pinned to it in the amendments of SF-538 and SF-472-2, and the classic test of a Move.
> - **MR preparation (2026-12-26, SF-618).** The park and replay of a classic MR preparation are gone. A saved park stays readable; its run is refused at Resume and starts again with `sf abort`, then `sf restart --keep-files`.
> - **Old runs (2026-12-26, SF-616).** A run whose `job.json` has no `engine`, has `engine: classic` or has `workflow_superseded` takes only these commands: Pause (its Resume is refused), Abort, Restart with and without `--keep-files`, Reset, Archive, Take it back, `sf handed-done` and Merged — archive. Its pages, its MR text and the records of a confirmed screenshot or a dismissed comment stay open too. Every other command gets one refusal, which names `sf abort` and `sf restart --keep-files`, and no Guard Fix that such a run still owes is sent. The automatic landing excludes it, and a base that has moved does not move it. A restart of `sf serve` stops one found at work in `needs_human`, and so does the reset of a limit that one waits for. This replaces "A job that runs on the classic engine finishes there." above, the end of SF-609's sentence in "A run on the workflow engine stays on it" ("while it is open only Abort and Reset change the job; its other commands stay as they are until SF-616") and, in the amendment on the move of a part below, "The move of a run on the classic engine and of a run pinned to it."
> - **Pins (2026-12-26, from SF-627 on).** Nothing makes a pin any more. An old run is told by its `job.json` alone. A pin that stands only in a checkpoint does not count: the run goes on as a run of the workflow engine, its requests and batches are answered as in any other run, and nothing copies the pin. Only a crash between the two writes of a pin could have left one, and no saved run has one, nor an open journal effect of that kind. The confirmation view follows the same pin: a receipt and a batch by hand come first, as before, and an automatic batch without an answer reads `stale` on an old run, because such a run takes no answer.
> - **What the pages offer (2026-12-26, from SF-620 on).** The offers go by the job's state and its stop alone, and they are the ones that a run on the workflow engine has: no Accept over a check that could not run, no message while the reviewers work, no Go on while the agent works, and Pause during MR preparation. The page does not ask whether a run is old. A command that an old run does not take is offered there as on any other page and answers with its refusal. Save and Reset of the text on the Merge request screen are such commands.
> - **Words (2026-12-26, SF-610).** A text for a person that still speaks of the classic engine says what happens now (the owner's rule). The labels of old runs, and the groups Classic and Workflow in Numbers, stay.

> Amendment 2026-12-23: One shared settings file for all workspaces.
>
> - **Files.** `workflows/_shared.yaml` in the settings folder holds the settings that all workspaces share (SF-504). It extends a repository template. A workspace inherits it as written, changes single fields in its own file, or extends a template directly. A complete workflow of a workspace's own follows later.
> - **Order of the limits.** The workspace file's value comes first, then the shared file's value, the environment setting when it is set explicitly, the template's value and the factory's default. This replaces the order in "Limits" above. The job's snapshot freezes the chosen values, those of the shared file included.
> - **What each workspace turns on itself.** The shared file cannot set the budget fuse (`limits.calibrated_budget`) or the managed preview (`steps.<id>.preview`), because each of them needs the approval of its own workspace (coordinator default).
> - **The environment file.** The settings move from `auth.env` into these files. The old variables work for one more month with a warning, and then they go. A secret never goes into a workflow file.
> - **Who edits.** Everyone may edit the settings of their workspace, in a form or as YAML. On the remote dashboard this holds for the logins in `SF_DASHBOARD_REMOTE_LOGINS` (SF-508). On 2026-12-25 the owner decided that the same people may edit the shared file on the Workflow page too, and with it the settings of all workspaces at once (SF-560). Every workspace that reads the file is checked before the Save.

> Amendment 2026-12-23: Technical failures and Fix rounds.
>
> - **One automatic attempt.** When a job stops for a technical failure, the factory tries once to go on before the job waits for the user (SF-506). The number of attempts is in the workflow file, 1 by default. There is none where the user has a choice to make, and none at an interrupted commit, hand-over or push.
> - **A new session for every Fix.** Each Fix round starts a new Implementer session, in every workspace.

> Amendment 2026-12-23: Pause and Resume in MR preparation (SF-520, coordinator default).
>
> - **Pause.** A job of the workflow engine can be paused in MR preparation, except while its commit is made or it is handed over. The step under way ends without a result. A test run is given up, and so is a wait for the test lane.
> - **Resume.** The preparation goes on from the first step without a result. It takes no message. Checks, screenshots and an MR text that passed are not made again. A rewrite of the MR text that the guard asked for starts anew, with its count at zero.
> - **A changed Task file.** The preparation goes on with the copy of the Task file that it began with. Resume reports the change.
> - **What it is for.** `sf update` pauses such a job instead of waiting for it. It still waits for a commit and for a job of the classic engine in MR preparation. A landing's own check is cut off by the restart and begins again.

> Amendment 2026-12-24: A workspace's own step after Implement (SF-529).
>
> - **What it is.** A settings file may insert a step with the action `skill`: Claude reads the version that Implement ended with, by the skills the step names, and changes nothing. It runs only on the workflow engine.
> - **Where it may stand.** In the job's own sequence, right after a step whose action has the handler `implement`, and only one of them: one step may name several skills. It names at least one. Another place, a parallel group, a second such step, and `session`, `hooks`, `principles`, `escalate`, `budget` or `floor` on it are refused at their field, in words that say what to write instead. `when` holds for it, and an optional one can be switched off.
> - **Where its findings lead.** Its field `findings` is `fix`, which an absent field means too, or `comments`; no other step takes it. For `fix` the loader adds one transition after the template's: `<id>-fix`, from the step's status `findings` to the step `fix`, forward and without a cap. The snapshot freezes it with the workflow. No other step may resume the step's session. For `comments` it adds none, because such a step never ends with findings, and its comments stay on the job's page.
> - **What the step `fix` must allow.** For both values the step `fix` must be able to take a Fix there: the findings go to it, and so does a message when the step failed. So a `when` on it that asks for more than the fact `fix_due`, or an action whose handler is not `fix`, is refused at that field. A `when` on it that could hold after the step passed is refused there too: the reviews follow a pass, not a Fix without a change to make.
> - **No review for the quality floor.** The step counts as no review: a workflow without the reviews the floor asks for is refused as before.

> Amendment 2026-12-24: The whole test on GitHub's machines (SF-541).
>
> - **What the line does.** `run_on: github` in the settings of the action with the handler `tests` sends the test run of MR preparation to GitHub: the factory pushes the change to a temporary branch `sf-tests/<ticket>-<12 digits of the commit>`, waits for the run of `.github/workflows/whole-test.yml`, takes its result and deletes the branch. `here`, or no line, keeps the run on this machine, in the command sandbox. A job's snapshot freezes the line with the workflow.
> - **What it approves.** The line is the standing approval for the temporary branches of this workspace and for nothing else. The job's own push keeps its approval. The change is published before that approval, so the guard reads it first.
> - **Who gives it.** Whoever may edit the workspace's settings gives it, as for the budget fuse and the preview. The shared file therefore cannot hold it.
> - **Which run counts.** The newest run of that workflow file that this try's push of the commit started, or, for a branch that a killed runner left, the newest run of its commit. A pass needs `success` from the run and from every job. A failure needs a job that failed at a step of the workflow's own. Everything else is no result.
> - **A change of `.github`.** It is tested on this machine, because it could change what the run on GitHub does and may do.
> - **GitHub never stops a job.** Without a result, the tests run on this machine as they do without the line, and an event says why.
> - **What stays on this machine.** The merge check, the e2e command, a Move's test, a run on the classic engine, and a test step with hooks.
> - **One at a time.** A run takes all the machines that GitHub gives an account at once. So the runs of one factory take turns, with a lane of their own beside the one of this machine. In a workspace that lands its jobs by itself and tests on the merge, the next job then tests on a main with the change of the one before it.

> Amendment 2026-12-25: The factory installs what it has landed (SF-557, coordinator default).
>
> - **A landing ends with its archive.** The installation is no step of the landing any more. The next landing waits for an installation only while one really runs.
> - **When it installs.** At once when no job is at work, else from an hour after the oldest landing that is not installed. Then it waits until no job prepares its merge request, or, within five minutes after a landing, until every such job still has its whole test before it, because a landing makes the other runs stale. It never starts while the run queue is held, while other work of `sf serve` runs that a restart would cut off, or less than ten minutes after a planner's last activity. The planner's minutes have no upper limit.
> - **One update at a time.** `sf update` holds a lock from its first look to the end of its smoke, by hand too. Its fetch and its pull end after five minutes each.
> - **What it does differently from `sf update` by hand.** It runs only while `sf serve` is the active service. It pauses no job in MR preparation whose whole test is on record or that runs on the classic engine or in another workspace, because its commit may be next. A failed smoke runs once more. A failure holds the run queue and notifies the user, and the released queue is the way to go on.

> Amendment 2026-12-25: A conflict or a failed test on the merge is mended on the target (SF-538).
>
> - **A conflict is the run's result.** When the tests step of a workspace with `test_merged` merges the change into the target and the two conflict, no test runs, here or on GitHub's machines: a pass on the old base would be of files that never land. The step asks the Implementer for a Fix, `## Fix N: Conflict`.
> - **The worktree goes onto the target first.** Before the Fix of a conflict or of a failed run on the merge, the factory puts the job's worktree onto the target's commit with the files of the merge, uncommitted, and the job's base becomes that commit. The move is saved with the Fix, so a killed runner or a Retry finishes it. A worktree that holds something no reviewer saw, or that the target would change in its submodules or its ignore rules, stays where it is: then the tests run on it after a conflict, and Commit's conflict turn takes the conflict.
> - **How it counts.** A conflict's Fix enters the workflow's Fix step without an edge, as the Guard's does, and counts nowhere: in no limit of Fix rounds and not as a failed test run. A Fix of a failed run keeps its edge and its count.
> - **What the reviewers see.** The round after a conflict is reviewed whole. The round after a failed run on the merge is reviewed by its delta from the merge's tree.
> - **What still holds.** Nothing is committed, pushed or handed over whose iteration has neither passed its tests nor the user's Accept. A turn that leaves conflict markers stops the job before a review.
> - **What stays.** The classic engine and the runs pinned to it, the end-to-end step, and a merge that could not be built.

> Amendment 2026-12-25: A settings file says who reviews (SF-569-2, SF-569-3).
>
> - **What it extends.** ADR 0005's amendment SF-131 gives the choice of the Claude review to the Task and to `SF_CLAUDE_REVIEW`, one setting for the whole factory. On the workflow engine a settings file now has a word between the two, for one workspace or for all of them. The classic engine goes by the Task and the setting alone.
> - **What the section holds.** `reviews:` stands in a workspace's own file or in the shared one, never in a template, and is merged field by field. `claude_review` says which Tasks get the Claude review: `ticket`, only one that says `review: claude`, or `always`, every one but those that say `review: codex`. With SF-569-3 the section also says when the gate runs in full, which paths make it full and which paths are sensitive.
> - **Who decides about the Claude review.** The first of these that says something: a gate that is off, by `SF_GATE`, by a missing Codex or by the workflow, so that Claude reviews every job; the Task's `review:`; the workspace's file, then the shared file; `SF_CLAUDE_REVIEW`. A Claude review that the workflow turns off stays off.
> - **What a job keeps.** A job keeps what the files said at its start. The variable counts for what no file says. It gives no warning until the month of warning begins for all the old variables together.
> - **Sensitive paths.** The factory's own sensitive paths always count, whatever a file says.
> - **What has no place there.** `SF_REVIEW=off`, because the quality floor asks for a review.

> Amendment 2026-12-25: A settings file turns Simplify on too (SF-569-1).
>
> - **What it extends.** ADR 0005's amendment SF-424 runs the simplification pass only with `SF_SIMPLIFY=on`. On the workflow engine the job's frozen workflow comes first: `enabled` of the step in the workspace's file, in the shared file or in the Task's `overrides:`. `true` runs the pass, `false` at every Simplify step leaves it out, and without a word the setting decides. The classic engine goes by the setting alone.
> - **What stays.** The pass is off where nobody says anything. It runs at most once in a job, after a clean round of a job that had a Fix.

> Amendment 2026-12-25: A conflict met at the commit is a Fix on the target too (SF-472-2).
>
> - **One way for a conflict.** When the rebase at Commit conflicts on the workflow engine, the factory aborts it, puts the reviewed change back on its base and gives the conflict to the Implementer as the Fix `Conflict`, in a worktree that stands on the target. This holds with `test_merged` and without, and for a part that is built on another ticket. It replaces the turn inside the rebase, in the delivery exception of "Snapshot and restart" above and where SF-538's amendment leaves a conflict to Commit's conflict turn.
> - **A design proof.** A run that needs one goes the same way. Its commit is taken back only when its exact OID stands in the job's `own-commits`; any other commit stays on the branch and stops the job. The next iteration gets a design review of its own.
> - **A worktree that may not move.** The job stops with the files and the reason, nothing committed, the change on its base again. The turn inside the rebase took such a conflict too; this is narrower.
> - **A cut.** A runner that ends on the way leaves a Retry at worst, never a Restart: Commit begins again, or the saved Fix goes on. A message works as well, except while the Fix's entry into the workflow is staged and not applied.
> - **What stays.** The classic engine and the runs pinned to it, a part's move onto its base, and the recovery of an automatic landing. A job that is inside the old turn when the version changes still ends in it; no new job enters it, and its code goes next.
> - **The old turn is gone (SF-472-3).** With its code, the pickup on `commit-conflict.json` and the holds with only Restart and Abort have ended. On the workflow engine no commit takes a conflict in a turn of its own any more, although SF-538's amendment above still says so. A job still inside the old turn no longer ends in it: the pickup stops it at `mr_serve_restarted`, like every other MR preparation that was cut off.

> Amendment 2026-12-25: The stages after the job, and a workspace's message after the merge (SF-573).
>
> - **What `landing` is.** The template describes the three stages that follow a job, merge check, merge and archive, in the shape of `planning`: in words, with the code that reads each setting and writes each record. No settings file sets it, and a job's snapshot leaves it out.
> - **The engine runs neither side.** The planning before the start and the stages after the job stay services of `sf serve`. The engine runs a job from its start to its delivery and knows nothing of either.
> - **What may stand after the merge.** A message alone: a step with the action `message`, inserted with `after: merge`. It has a name for its address and a text, and nothing else. It stands beside the stages and not among the job's steps, so no Task can change it. Another action there, another stage as its place, and a message inside the job are refused at their field.
> - **Who gives it.** A message sends something outside, so whoever may edit the workspace's own file gives it, as for the tests on GitHub's machines. The shared file cannot hold one. The file has only the name of the address; `auth.env` has the address.
> - **When it goes out.** The archive of a merged run stores the finished text in the job's folder before the folder moves, on both engines and however the merge became known. A sender of `sf serve` reads the archive and sends it, at most three times.
> - **It holds nothing.** The archive does not wait for a message and does not fail because of one. A message that is not sent after the third try is told to the user, once.

> Amendment 2026-12-25: A workspace says the form of its merge requests (SF-587).
>
> - **A field of the step.** The step whose action has the handler `mr_text` takes `title`, one line with the words `{type}`, `{ticket}` and `{summary}`, and `template`, the Markdown of the text with its `## ` headings. Every other step refuses both. The snapshot freezes them with the step, so a later change of a file changes no job that has started.
> - **Who wins.** For each field on its own: the workspace's file, then the shared one, then the template, then the factory's form. A template is taken whole.
> - **One form for all.** The Implementer is asked for that form, and its draft, the page's editor, Save, Approve and the push check against it. A text that follows a template has exactly its headings, in their order. The limit of 72 characters and no period at the end hold for every title.
> - **What stays.** The factory's form for a workspace that states none, for the classic engine and the runs pinned to it. The commit's message is the text of the merge request. The commits that a person adds to a handed-over branch go out as they are.
> - **Where the results stand (SF-588).** A template marks the place of the factory's `### Checks` with `{checks}`: once, on a line of its own under a `## ` heading; every other use is refused. The part stands at the end of that section, and a text by a template without the line has none, also under a heading `## Testing`. Without a template it stands at the end of `## Testing`. Its lines name each check in words with its result, never the command or a reason, because colleagues read them in the commit; the job's page has both. The Implementer is told which checks ran and that the factory records them. A text that writes about them all the same is not refused.

> Amendment 2026-12-25: A workspace's own step reads the plan before the start (SF-574).
>
> - **Where it stands.** With the plan check alone: a step with the action `skill`, inserted with `after: task_check`. It stands in `planning` beside the stages and not among the job's steps, so no Task can change it, a job's snapshot leaves it out, and it is no review for the quality floor. The shared file may hold it, and several may stand there. The one place and the one step of SF-529's amendment are the rule for the job.
> - **When it runs.** Whenever the plan check does, on both engines: in a read-only Claude session of its own beside the check's sessions, in the same checkout and under the same denials. The check ends when the last of them has.
> - **Where its findings lead.** With `fix` they join the plan check's own, the step's name in front, and the verdict is taken from all of them. So they hold the start, and the plan revision answers them, as any other. With `comments` they are kept in the record and shown, and hold nothing. A follow-up check goes by the check's own findings alone.
> - **What a failure does.** A step with `fix` that failed makes a check that is ready otherwise a failed one, and the start waits. A plan that is not ready stays so. A step with `comments` that failed holds nothing.
> - **A plan without a check is not read.** The step has no trigger of its own: a plan that needs no plan check starts without it, and the ticket's page says so for each step.

> Amendment 2026-12-25: A part moves onto its base on its own workflow (SF-578-2, coordinator default).
>
> - **What the move is.** Once the ticket that a part builds on is merged, the move goes back to the workflow's step that runs Clean, and the ordinary MR preparation runs once more with `origin/<base>` as its target. It is staged and applied as a command of the user is, before anything changes, and it counts as no iteration, no edge and no round. No run is pinned to the classic engine for a move any more; a pin of that kind from before still reads.
> - **What runs again.** The MR text, the last review and the design review where the workspace or the workflow has them, and the tests, because their pass was measured on the old base. A pass on exactly the same files is taken over. The end-to-end command's pass and the user's Accept over failed tests stay.
> - **A part on a newer commit of the other ticket.** Its reviewed tree was made on an older base, so its tests run on its worktree. Commit then finds a tree that no review has seen, and that becomes the next iteration with a review of its own. The quality floor takes a check's pass there on the tree that the check itself saw.
> - **A part in the user's checkout.** The factory takes it back first, without a notification, and hands it over again at the end. When the move is refused in between, the part waits in its own worktree for the next pass.
> - **A cut.** The move is over only when the job has left the other ticket's commit. Until then the pickup or the next pass goes on with the same move.
> - **What it replaces.** "A part's move onto its base" under "What stays" in SF-472-2's amendment above: a conflict of a move is the Fix `Conflict` too. In "How the design proof holds delivery", the sentence that the proof follows a move holds for the classic engine alone: here the move starts only from the proved commit, and its preparation has a design review of its own. "A Move's test" under "What stays on this machine" in SF-541's amendment means the classic engine's.
> - **What stays.** The move of a run on the classic engine and of a run pinned to it.

> Amendment 2026-12-26: `auth.env` becomes two files (SF-630, the user's decision; the user also approved the order of the files, that the secret check covers all of them, that no agent reads them, and the refusal at the end of this paragraph). `secrets.env` holds the secrets and the addresses of messages, `machine.env` the other `SF_*` settings of one machine. An address counts from the first file that has its name, whichever file that is and also when the value cannot be used; a missing file is skipped, but a file before it that is there and cannot be read, is no regular file or has a line that is not `KEY=VALUE` stops the search, and no message goes. The factory reads the environment first, then the two, then `auth.env`, until SF-632 ends its reading. What comes before and after the environment's settings does not change. The variables stay, as the machine's defaults: "The settings move from `auth.env` into these files." holds for the settings that a workflow file can hold, and every other one stays in `machine.env` or in the environment. This replaces "The old variables work for one more month with a warning, and then they go." and "It gives no warning until the month of warning begins for all the old variables together.", and completes "`auth.env` has the address." The secret check covers the secret values of every file, also one that an earlier file hides; which values count as secret in a file does not change. A planner's session may read none of the three files, also when `SF_ENV_FILE` names another file or none. `sf info` shows a row for each file, and a failure names the file and never a line's text. No command moves the lines. There is no other installation to keep compatible with (the user, 2026-12-26), so a line that says where the files are (`SF_ENV_FILE`, `SF_CONFIG_DIR`, `XDG_CONFIG_HOME`, `HOME`) is refused in every file.

> Amendment 2026-12-26: the reading of `auth.env` ends with SF-631 (the user's decision: no command moves its lines, there is no month of warnings, and a file that is left is named with where its lines go; SF-632 is not made). From then on the settings files are `secrets.env` and `machine.env`, and the secret check and the search for the address of a message cover these two; "then `auth.env`, until SF-632 ends its reading" above no longer holds. An `auth.env` that is still in the settings folder stops every command that reads the settings, `sf serve` too, before anything is read or set, because a token or a limit that is quietly no longer read would show much later. The message says where the lines go. The factory does not open the file, shows nothing of it, and never moves, changes or deletes it. With `SF_ENV_FILE` set nobody looks for it, and a file of that name that `SF_ENV_FILE` gives is read like any other. A planner's session may still not read it, as the amendment above says: it may hold secrets.

> Amendment 2026-12-26: A workspace can write its own workflow.
>
> The user decided on 2026-12-26 that everyone makes whatever workflow they want: also one of only their own steps, with no Implementer, review, test or commit, and also by hand, in one YAML file. The rules below hold for the whole stage; each of its Tasks opens a part of them.
>
> - **One loop.** Start, the end of an own step, an answer and the pickup after a restart enter the same loop. It asks the evaluator for the next step, runs it when it is the workspace's own, and hands it to its launcher of today when it is one of the factory's. With no next step after an own one the workflow has ended. No mark on a job says that its workflow has only own steps.
> - **Where own steps may stand in this stage.** Anywhere in a flow that has none of the factory's steps; before `implement`; between `implement` or `fix` and the review round. Elsewhere the loader refuses the step at its line. A later stage opens the rest. An own step may not have the ID of one of the factory's agent steps, because the reviews, the costs and the pages know those by it.
> - **Two job states.** `running_step` says that an own step runs before the first published change. It is active work and can be paused as `working` can. `completed` says that the workflow ended without a delivery. It is terminal, idle, notified with low priority, and frees the ticket. The notice carries the job's note as any notice carries its details: on the desktop, and through ntfy only in the mode `full`. It is never a merge or a landing: merge dependencies, the automatic landing and the digest's landings stay tied to a delivery, and the statistics of finished jobs and the goals leave such a run out until a Task says how they count it. A flow with a delivery step ends as before. The step after `implement` keeps `awaiting_review` until the other mixed places are opened.
> - **Results.** Every session of an own step leaves one result in the iteration that it read, `iterations/000/` before the first change. The visit of the step binds the one that it uses and keeps the others. A launch is marked before it starts. The checkpoint is there before the first launch and is never removed. So a job at a running step without one has not entered its workflow yet and enters it, unless its record names a saved decision: then the records are lost, and it stops with `workflow_recovery_invalid`. The mark goes when the sandbox refused the launch, because no session ran then; a session that fails to start for a reason of its own leaves a failed result. After a restart a saved answer is followed once; a reader that was killed without one runs again. A usage limit or an expired sign-in whose stop was not saved before the runner was killed is met again by the next session. A visit that was open before the marks came has none: its step runs again, and nobody looks for its answer in the event log. A session whose end is unknown is charged with unknown usage, and a result that arrives later changes the job's cost and not the run's budget. A Task that adds a record raises the state format and leaves older runs as they are.
> - **Before the first published change there is no Implementer.** A job whose own step runs, is paused or has stopped there takes Pause, Resume, Retry and Abort. A message, Go on, Fix, a quick fix, Retry review, Settle, Accept, Simplify, Move and Clean are refused in words. The `review:` of a Task says who reviews a change, so a workflow of own steps alone takes the line and starts no review. A step fails when it gives no answer that fits or when its answer cannot be saved, and its failure follows the edge written for it. A step that ends without an answer that the workflow can follow, or whose failure no edge leads on, stops with `own_step_failed`, and Retry runs it again. Where a result is saved that the workflow has not followed yet, an answer or a failure, Retry follows that one first, as a restart of the runner does, and counts as the attempt that it is. An edge that waits for a command is not asked there. The factory's own attempts after a technical failure (SF-506) work there too, for this stop and for an expired sign-in, and are counted for this phase alone. An expired sign-in and a sandbox that did not start offer Retry there instead of Go on. Resume takes no message, and the step reads the Task file as it is then, unlike a preparation of the MR. What the sandbox leaves in a worktree is known by its form alone, an empty read-only dotfile, and is cleared there as in every job, whoever made it. An edge whose cap is used up keeps the stop `workflow_edge_cap`, whatever its name. An edge on `pass` leads only forward, in every workflow: one that leads back, or to its own step, is passed over, and a workspace's own file with such an edge is refused at its line. At a used-up cap, and at every other stop before the first change, the job can only be restarted from the beginning or aborted. No such stop asks for a decision, also when the workflow binds one to a reached cap: what such a question offers needs a change or an Implementer. A decision that is pending all the same keeps its own answers. At the stops that offer Retry the command `sf restart` works as it does at any stop, also with `--keep-files`: the steps read the files that it carried over, and a worktree where such a file is a change stays at the end. The pages do not offer it there. An answer with change comments is a pass before the first change, also with `findings: fix`, because nothing there could take a Fix. When its saved workflow cannot be read, a stop keeps the choices that it has after `implement`; `own_step_failed` always offers Retry and Abort. The pages call it a workflow step and not an iteration. They show no strip of the factory's stages for it or for a completed workflow, and name the Stream as the place of its results. The running step stands among the running jobs, and the one who works is the Factory, not the Implementer. The head of the page and its card on Home name no round for it; the card keeps its cost. On the board and on Home the button of its stop says “Open the job”, because only the job's page has all its choices. A stop that asks a person something keeps the button that such a stop has everywhere, “Open the decision”. A stop in the Stream that the job has left keeps the reason of the stop table, as every earlier stop does. The exact words and the smaller choices of a page are settled by the Task that brings them, and the user sees them in its pictures. In the Stream the entries from before the first Implementer prompt stand in a group of their own, “Workflow steps”, which is no round: the line above counts only its stops, and the rounds after it begin at Round 1. The path of a comment there is plain text, because there is no Changes view to open. Who reads there is called “Workflow step”, in the colour that Claude has as a reviewer. The short view shows each step's result, its interruptions, and where a step begins to run and the workflow ends; the other changes of state stand there as in every group. What a session itself said and did stands under Show everything, as a reviewer's does. A step after `implement` keeps its stops and its messages.
> - **A completed job.** The factory removes its worktree and its branch only when Git reports nothing changed, added, ignored or under way in them. Files that Git was told to overlook, and submodules, keep the worktree too, because that report says nothing of them. No more is looked for: what the Git settings of the repository or the user hide from the report beyond that, and a setting of this worktree alone, goes with it. Otherwise worktree and branch stay, and a note on the job names them and says why. Archive (`sf reset`) puts the record away and leaves what stayed. The ticket can start again after a clean end. Otherwise it can after Archive and once the user has taken away what stayed: an existing branch or worktree refuses a start there as everywhere. A start that was refused so made neither of them: Archive of its failed job, and `sf abort --discard` while it starts, leave both, and its Restart is refused until they are gone. The same holds for every start that ended before its job saved the base commit, cut by a restart of `sf serve` or by an abort: what stands there may be somebody's, and the answer says that the job had made nothing. So that the record can be trusted, a start makes its worktree and its branch and saves the base commit in one step, for which an abort, an Archive and another start wait; submodules come after it. What a start leaves behind that fails or is cut within this step is nobody's as well. A place that could not be looked at never counts as free. Restart of a completed job is refused, as for a pushed job. Until its Archive, its only action, the job waits on the board in a folded group of its own under Needs you, and its card opens the results. The group stands after the stopped jobs and before the pushed ones, and has its number in its head; the column's number and the page's title leave it out, as they leave out the stopped jobs. The card shows the note, when there is one. As for a stopped job, the card goes while its ticket stands in the queue again. `sf wait completed` waits for this end of the ticket's current run; an archived run does not end the wait.
> - **Commands.** A step with the handler `run` runs a shell text in the guard that the tests use: no network, a read-only tree, a scratch folder, and no lock, ports or keys. It stands only in a workflow of own steps alone, so before any change. The own workflow file has the text, in the step as `shell` or in the list `bindings.commands`, where a text of a step gets the step's name. A settings file may replace a listed text, change a step's time limit, name another listed command in a step, or insert a step that names one. The plan check gets the text of the file, redacted and then cut at 200 characters. A command has the step's `timeout_ms`, 10 minutes without one, and leaves its last 40 lines, redacted and at most 2,000 characters. Exit 0 is a pass; any other exit is a fail and follows the edge written for it; without one the job stops with `own_command_failed`. The outcome is unknown when the command ended without an exit code (killed, timed out, its runner gone) or a file changed meanwhile that the sandbox protects, and then it is saved without an exit code; a code from 129 to 192 counts as none, because a shell and the sandbox report the signal that ended a command so. It is unknown too when its result could not be saved. The job then stops with `own_command_unknown`, whatever edges the step has. The factory never repeats a command by itself; an edge that leads back to its step is the workflow's own order to run it again. At either stop a person runs it again with Retry or aborts the job; after an unknown outcome a person can also say how it ended. What a command leaves names no model and costs nothing. A sandbox that did not start is the stop of today, because the command never ran.
> - **Questions.** A step with the handler `ask` and a `text` of at most 500 characters stops the job with the code `workflow_question`. An answer, with `sf answer` or on the page, belongs to that question. Yes is a pass. No is a fail and follows the edge written for it; without one the step asks again. The words of the answer are the step's result, at most 2,000 characters as after a command; a longer text is refused before anything is saved. An answer that cannot be saved follows no edge, and the job asks again.
> - **What later steps see.** A step gets the latest result of each step before it as one JSON list, oldest first, redacted and at most 64 KB. A skill gets it in its prompt, a command in the variable `SF_STEP_RESULTS`. An entry has `step`, `status` (`pass` or `fail`), `summary` and `comments`, each with `path`, `line` and `text`; and, where the saved result has them, `exit_code` after a command, `answer` (`yes` or `no`) after a person's answer and `error` after a failure. The newest steps take the room first: all of them for their entries, then each for its error, its summary and its comments in their order. An error without room is left out, a summary without room is null, `comments_left_out` counts the comments that are missing, and an entry without room ends the list, so it is the oldest steps that go. A step whose result was not saved, or whose file cannot be read any more, keeps its name and status there. Conditions go on reading a step's status alone.
> - **Steps that write.** Without `files` a step only reads. With `files` it writes those files and no others. Still open: where the files of a flow without a commit go, and whether a commit of files that are not code needs tests.
> - **A workspace's own files.** Each stands in the settings folder as `workflows/<workspace>/<id>.yaml` and is a complete definition, so its limits have a template's bounds and not the narrower ones of a settings file. A Task chooses one with `workflow: <id>`; the workspace's settings file makes one its default with `extends`. The names `classic` and `shared` are reserved; over any other template of the same name the file wins. The claim freezes the definition that was read. A limit that the file writes holds over one from the environment, as one of the workspace's settings file does. When settings extend the file, its bindings hold for their plan steps and messages too, because a workflow has one set of bindings. The settings files change the workflow that they extend and no other: a Task that names another one gets it as it stands. Planning, the approval of a plan and the landing messages come from the workspace's settings, whichever workflow a Task chooses, so these settings must load for every Task. What only a claim checks (the reviewers and their order, the quality floor, the hooks) is asked of the workflow that the Task runs and of no other. What a run of such a file could never follow is refused at its line instead of being passed over: `findings: fix`, a status that an own step never ends with, a severity in a condition, the result of a later step or of a group, an edge that leaves a group, and any fact, because the facts of today speak of the factory's own steps and of a person's commands. A step or a group may not have the name of a planning or landing stage, by which the settings files place their steps. That holds with the changes of the settings files too; the templates keep today's rules. The page's editor, the schema and `sf workflow validate` work on it. With an ID the command checks one file as the claim of a Task that names it would, and prints the workflow that this job would get, with the changes of settings that extend it, but without planning and landing. Without an ID it checks and prints the settings and then each of the workspace's files once; files whose name does not end in `.yaml` are not looked at. It prints only when everything passes, one YAML document for each workflow. While the settings do not load, it tells only their faults and wrong file names, because no Task can start then; otherwise it checks every file to the end. A step that is on and that no failure edge leaves gets a warning from the command, no error; an edge counts whatever its condition is. The warning about a missing `test_command` is given only for a workflow that runs the tests. A file may leave out what the factory knows by itself: facts, limits, the bindings of the built-in executors and actions, a step's executor when its action has one, `lock` and `ports`, and `findings` where no Fix exists. A binding that it writes replaces the built-in one whole. The bindings that it leaves out, and the planning and landing stages under settings that extend it, are those of the template `classic` in the factory that is installed when the file is read; a job keeps the ones that its claim froze. A step that a settings file inserts gets no such help: it says `findings: comments` itself. A command may stand in the step, as `shell`. The templates stay explicit.
> - **A Task without code** needs its header, a goal and the outcome. `## Files` may be empty, and the plan check asks how one sees the outcome instead of asking for a test. It sees the names of the steps' skills and not their texts, so what a step looks at or gives is a gap only when neither the goal nor the outcome tells it. A workflow that cannot be loaded fails the plan check of every Task, with code or without, because its start is refused for the same fault. A skill that is not installed fails it where a step of a Task without code names it; in a workflow with an Implementer the start refuses it, as before.
> - **What stays.** The quality floor looks at the routes to `commit`, `handover` and `push`, as before. The sandbox, the hidden paths and the ban on a push to main stand outside the file.
> - **What it replaces.** “A private workspace file in the factory's settings folder extends one template” (the file may also be a complete definition), “`workflow:` (a template)” in “A Task keeps today's form” (or a file of the workspace), “Command steps carry a lock and ports” (they may), the one place and the one step in “Where it may stand” of SF-529's amendment, and in “The engine runs a job from its start to its delivery” the delivery as the only end. The rest of these paragraphs holds.

## Consequences

- Part 2's tickets (workflow files, overrides and snapshot, the evaluator, parallel groups and
  sessions, checkpoints, the executor adapters, Jira and proposed points, the dispatch, the
  switch) build on these decisions; Task checks treat them as settled.
- Until a workspace switches, its jobs run exactly as today, and a release between Part 2's tickets
  changes nothing a user sees except validation messages.
- Parts 3 and 4 (hooks, decision modes and an arbiter, budgets per point, skills as parameters)
  are decided in "Decisions for Parts 3 and 4" above; Part 5's open points are decided when it is
  planned, in amendments to this record or in new ones.
