// The Implementer's turns: the session of each job (its options, hooks, turn limit and turn records
// in implementer-adapter.ts), the end of a turn (#idle: the Report, the Patch and the published
// iteration, each decision row naming the last turn's record), the answers to the Fix items, say (a user
// message; the Send of the last review's comments takes it too), requestFix and the Fix section the
// factory appends, and goOn (the path after a verdict).
import { join, resolve as resolvePath, sep } from 'node:path';
import { type ImageRef, jobAttachment, type ResolvedImage, resolveTaskImages, sameImages } from '../attachments.js';
import { targetBranch } from '../continues.js';
import type { DecisionNote } from '../decision-records.js';
import { FactoryError } from '../errors.js';
import { checkStagedState, type FixStage, hasStagedFix, headingTitle, sameTaskBase, stagedFix, withoutPointerSuffixes } from '../fix-history.js';
import { runGit } from '../git.js';
import { worktreeTree } from '../guard.js';
import { attachWorktree, branchFree, checkBranchFree, isAncestor } from '../handoff.js';
import { batchStale } from '../workflow-decision-records.js';
import { iterationTime } from '../iteration-time.js';
import { jobUserMessages } from '../job-stream.js';
import { claudeReviews, type FileChange, type Handover, type Job, type JobState, now, type PauseStep, statesWith } from '../jobs.js';
import { checkLastReviewSend, dismissShownComments, sendShownComments } from '../last-review-choices.js';
import { answerFix, escalationMessage, headings, heldBackNote, type LedgerEntry, roundProgress, type RoundProgress, userFixItems } from '../ledger.js';
import { rebaseInProgress } from '../mr.js';
import { buildPatch, changedFilesSection, fileChanges, iterationDelta, notificationLine, type Patch, treeChanges } from '../patch.js';
import { factoryPrompt, iterationCost, quickFixNote, roundUsd } from '../prompts.js';
import { quickFixBaseline, quickFixRecord, withoutQuickFix } from '../quick-fix.js';
import { DENIED_TOOLS, type Marks, marksOf } from '../rules.js';
import { configDir, type Workspace } from '../registry.js';
import { checkIteration } from '../rule-checks.js';
import { copyRulesRecord, readJobRules } from '../rules-docs.js';
import { fixContent } from '../review.js';
import { reviewBase } from '../review-base.js';
import { endSession, type IdleOutcome, type ImplementerSession } from '../session.js';
import { mayTouch, parseFrontMatter, readTask, TASK_DIR, taskScope } from '../task-file.js';
import { TicketHistory } from '../ticket-history.js';
import { usageLimit, type UsageLimit } from '../usage-limit.js';
import type { RunnerRequest } from '../runner.js';
import { jobSkills } from '../skills.js';
import { type JobStorePort, type LivePort, type LockPort, lockedJob, type RunnerPort, type SettingsPort, type StopPort } from './ports.js';
import { checkNotInCheckout, cutOffError } from './errors.js';
import { evidenceLines } from './evidence-lines.js';
import { createImplementerSession, LOGIN_EXHAUSTED_CODE, LOGIN_EXHAUSTED_MESSAGE, loginRecovery } from './implementer-adapter.js';
import { changeNote, type FixPack, fixSectionBlock, freshFixPrompt, implementCommand, pendingFixBlock, readJobFindings, resumedFixPrompt } from './prompts.js';
import { exists, type FixOptions, type Live } from './shared.js';
import { pinClassic, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { sessionReleased } from './workflow-pin.js';
import { requestHold } from './workflow-decisions.js';
import { guardedChange, refuseAtHookStop } from './workflow-hook-holds.js';
import { refuseConflictHold } from '../turn-admission.js';
import { appendKeyedFix, sayEvidence } from './continuation-effects.js';
import { goOnChoice, journaledChoice, journaledJobWrite, journaledLaunch, journaledLedger, journaledReset, journalOf, launchKey, planLaunch } from './continuation-journal.js';
import { planSay, recordBatchSettles, recordSay } from '../user-actions.js';
import { applyRecoveryFix, checkRecoveryFix, type LandingRecovery } from './auto-land-recovery.js';
import { atHeldStep, heldPreparation, holdOf, publishHold, rerunHeldRound } from './agent-holds.js';
import { atGuardedStop } from './workflow-guarded-decisions.js';
import { settledBeforeStop } from './workflow-budget.js';

type Success = Extract<IdleOutcome, { ok: true }>;

// The stops of the limits: the user's message at one starts their counts again.
const LIMIT_STOPS: readonly string[] = ['iteration_limit', 'gate_rounds', 'gate_budget'];

// Whether a message's replay (in its continuation's journal) meets the Ask for changes it began: cut off, or finished (handed over, the record gone).
const askBegun = (job: Job): boolean => journalOf(job) !== undefined && (job.handover?.step === 'asking' || (job.state === 'handed_over' && job.handover === undefined));

// The stop at the Fix round limit: stalled the job's review rounds without progress, max
// SF_MAX_ITERATIONS, round the judgement of the refused round (its open blocker and major findings,
// those it raised and reopened), iteration the one an Accept takes.
export function iterationLimitMessage(stalled: number, max: number, round: RoundProgress, iteration: number): string {
  return `${stalled} of the job's review rounds made no progress (SF_MAX_ITERATIONS is ${max}): each left no fewer open blocker and major findings than the fewest before, or reopened a fixed or left one. Open blocker or major findings: ${round.open} (${round.raised} raised by the last review, ${round.reopened} of them reopened; ${round.open - round.raised} carried from earlier rounds). The user decides how to go on: sf accept takes iteration ${iteration} as it is (the open findings go unapplied and are listed on the Merge request screen), sf say goes on: the count starts again, and the held-back findings go with the message.`;
}

// The round again needs the job's worktree on disk (goOn, and its admission).
async function worktreeOnDisk(job: Job): Promise<void> {
  if (job.worktree === null || !(await exists(job.worktree))) {
    throw new FactoryError('worktree_missing', `The worktree of ${job.workspace}/${job.ticket} is missing; sf reset the ticket and start again.`);
  }
}

// What TurnsPart calls of the other parts, by just those methods.
export interface TurnsControl {
  clean(job: Job, iteration: number, cwd: string): Promise<void>;
  park(job: Job, step: PauseStep, limit: UsageLimit, prepared?: { at: string; result?: string }): Promise<void>;
  request(workspaceName: string, ticket: string, request: Exclude<RunnerRequest, { kind: 'turn' }>): Promise<unknown>;
  taskChange(workspace: Workspace, job: Job): Promise<{ diff: string | undefined; sha256: string } | undefined>;
  readonly recovery: Pick<LandingRecovery, 'idleIfMergeConflict'>; // the automatic landing's recovery (auto-land-recovery.ts): its merge conflict turn's end
}

export interface TurnsHandover {
  askForChanges(job: Job, workspace: Workspace): Promise<Job>;
  checkHandedOverJob(job: Job, command: string): Handover;
  worktreePath(workspace: string, ticket: string): string;
}

export interface TurnsMr { conflictIdle(job: Job, live: Live, outcome: IdleOutcome): Promise<void>; mrIdle(job: Job, live: Live, outcome: IdleOutcome): Promise<void>;
  retryMrInRunner?(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number; branch: string }> }

export interface TurnsReviews {
  startReview(job: Job): Promise<void>;
  holdsMr(job: Job, resume: (job: Job) => Promise<void>, startRun: boolean, reached?: string): Promise<boolean>;
  imageRefs(job: Job, task: string): ImageRef[];
}

export interface TurnsStart { syncTask(workspace: Workspace, job: Job): Promise<Job>; storeImages(job: Job, images: ResolvedImage[]): Promise<Job> }

export interface TurnsPeers { readonly control: TurnsControl; readonly handover: TurnsHandover; readonly mr: TurnsMr; readonly reviews: TurnsReviews; readonly start: TurnsStart }

export class TurnsPart {
  readonly #store: JobStorePort;
  readonly #locks: LockPort;
  readonly #sessions: LivePort;
  readonly #runner: RunnerPort;
  readonly #settings: SettingsPort;
  readonly #stop: StopPort;
  // The parts it calls (src/execution.ts wires them).
  readonly #peers: TurnsPeers;
  // The tickets' history: each Fix section the factory appends is recorded as fix_added.
  readonly #history: TicketHistory;

  constructor(store: JobStorePort, locks: LockPort, sessions: LivePort, runner: RunnerPort, settings: SettingsPort, stop: StopPort, peers: TurnsPeers) {
    this.#store = store;
    this.#locks = locks;
    this.#sessions = sessions;
    this.#runner = runner;
    this.#settings = settings;
    this.#stop = stop;
    this.#peers = peers;
    this.#history = new TicketHistory(settings.config.stateDir);
  }

  // The prompt of an Implementer turn, with the change of the Task file since the Implementer was
  // last given it (changed while paused) when there is one. change: taskChange's.
  withChange(prompt: string, ticket: string, change: { diff: string | undefined } | undefined): string {
    return change === undefined ? prompt : `${prompt}\n\n${changeNote(ticket, change.diff)}`;
  }

  // The images line of the job's prompts: their folder in the worktree and their names;
  // undefined without images.
  imagesLine(job: Job): { dir: string; names: string[] } | undefined {
    const attachments = job.attachments ?? [];
    if (attachments.length === 0 || job.worktree === null) {
      return undefined;
    }
    return { dir: join(job.worktree, TASK_DIR, job.ticket), names: attachments.map((image) => image.name) };
  }

  // The job's live session, created on first use with the worktree as cwd. Runner mode only.
  session(job: Job, workspace: Workspace): ImplementerSession {
    this.#runner.runnerJob();
    if (this.#stop.isStopping()) {
      throw new FactoryError('runner_stopping', 'The runner of the job is stopping; no turn starts.');
    }
    const key = `${job.workspace}/${job.ticket}`;
    const live = this.#sessions.live.get(key);
    if (live !== undefined) {
      return live.session;
    }
    if (job.worktree === null) {
      throw new FactoryError('worktree_missing', `The job for ${key} has no worktree; it cannot run a turn.`);
    }
    // Its options and hooks, and each turn's record (src/execution/implementer-adapter.ts).
    const session = createImplementerSession({ store: this.#store, locks: this.#locks, settings: this.#settings }, job, workspace, (outcome) => this.#idle(job.workspace, job.ticket, outcome));
    this.#sessions.live.set(key, { workspace, session, cwd: job.worktree });
    return session;
  }

  // The session's queue is empty: publish the iteration, finish MR preparation, or stop for a person.
  #idle(workspaceName: string, ticket: string, outcome: IdleOutcome): Promise<void> {
    return this.#locks.locked(async () => {
      const live = this.#sessions.live.get(`${workspaceName}/${ticket}`);
      const read = await this.#store.jobs.read(workspaceName, ticket);
      // A prompt sent after the queue drained started another turn; its idle publishes.
      if (live === undefined || read === undefined || live.session.busy) {
        return;
      }
      if (read.state !== 'working' && read.state !== 'preparing_mr') {
        return;
      }
      const job = await this.#recordSessionCost(read, outcome);
      // Before the Patch and before the MR commit, whatever the outcome of the turn.
      await this.#peers.control.clean(job, job.iteration + 1, live.cwd);
      // The turn's sandbox has ended, before the hand-over at the end of MR preparation.
      await this.#sessions.afterSession(job, job.iteration + 1);
      if (job.state === 'preparing_mr') {
        // MR preparation waits here, before its commit, while the iteration's last review runs (one
        // its preparation did not start starts here): its end goes on with this turn's outcome.
        if (await this.#peers.reviews.holdsMr(job, (held) => this.#peers.mr.mrIdle(held, live, outcome), outcome.ok && !job.mr_conflict_turn && !(await rebaseInProgress(live.cwd)))) {
          return;
        }
        await this.#peers.mr.mrIdle(job, live, outcome);
        return;
      }
      // The last turn's record, for the decision rows below; none when it could not be recorded.
      const result = outcome.settled?.ref?.path;
      const note: DecisionNote | undefined = result === undefined ? undefined : { results: [result] };
      // A guarded launch's hold, before any parking (agent-holds.ts): a rebase left in progress ends as its conflict turn.
      const rebasing = holdOf(outcome) !== undefined && job.target_commit !== null && (await rebaseInProgress(live.cwd));
      if (rebasing || (await publishHold(this.#holdPorts(), job, outcome, { action: 'publish', note }))) {
        return rebasing ? this.#peers.mr.conflictIdle(job, live, outcome) : undefined;
      }
      // A turn that hit the plan's usage limit parks the job; its turn runs again on Resume. The
      // settlement's limit (its time and reset, as the record holds them), else read here.
      const prepared = outcome.settled?.limit;
      const limit = prepared?.kind === 'login' ? undefined : prepared ?? (!outcome.ok && (outcome.code === 'session_failed' || outcome.code === 'turn_failed') ? usageLimit(outcome.message, new Date(), 'claude') : undefined);
      if (limit !== undefined) {
        await this.#peers.control.park(job, 'turn', limit, prepared === undefined ? undefined : { at: prepared.at, ...(result === undefined ? {} : { result }) });
        return;
      }
      // An expired Claude login, decided again on the job as it is now at the settlement's time (else
      // now): a park with the login's retries kept and this one added in the same write, or the stop
      // once the budget is spent.
      if (!outcome.ok) {
        const at = outcome.settled?.at ?? now();
        const login = loginRecovery(outcome, job, at);
        if (login?.kind === 'park') {
          await this.#peers.control.park({ ...job, login_retries: login.retries }, 'turn', login.limit, { at, ...(result === undefined ? {} : { result }) });
          return;
        }
        if (login?.kind === 'exhausted') {
          // from: working (#idle: preparing_mr went to mrIdle)
          await this.#store.transition(job, 'needs_human', 'publish', { code: LOGIN_EXHAUSTED_CODE, message: LOGIN_EXHAUSTED_MESSAGE }, undefined, note);
          return;
        }
      }
      // The merge conflict turn of the automatic landing's recovery: the merge committed and the Fix sent, or aborted.
      if (await this.#peers.control.recovery.idleIfMergeConflict(job, live, outcome)) {
        return;
      }
      // A rebase of MR preparation left in progress (a stop, then a message) ends as a conflict turn.
      if (job.target_commit !== null && (await rebaseInProgress(live.cwd))) {
        await this.#peers.mr.conflictIdle(job, live, outcome);
        return;
      }
      if (!outcome.ok) {
        // A workflow run's finished sessions settled first (their warning published); past the cap its budget stop is the stop.
        if (await settledBeforeStop(this.#holdPorts(), job)) {
          return;
        }
        // from: working (#idle: preparing_mr went to mrIdle)
        await this.#store.transition(job, 'needs_human', 'publish', { code: outcome.code, message: outcome.message }, undefined, note);
        return;
      }
      try {
        // Already rebased onto the target: measured against it, and back to review (as conflictIdle).
        const onTarget = job.target_commit !== null && job.target_commit !== job.base_commit && (await isAncestor(live.cwd, job.target_commit, 'HEAD'));
        const rebased = onTarget ? { ...job, base_commit: job.target_commit, mr_conflict_turn: false } : job;
        // After a rebase made outside the job: the newer merge-base with the target on origin (src/review-base.ts).
        const based = { ...rebased, base_commit: await reviewBase(live.cwd, { recorded: rebased.base_commit!, tip: 'HEAD', target: targetBranch(job) }) };
        const { job: published, changes } = await this.publish(based, live, outcome, await buildPatch(live.cwd, based.base_commit!), []);
        // The Report's answers to the last Fix go into the ledger; an escalation stops the job.
        const escalated = await this.#answerFix(published, live.cwd, outcome.text);
        // A workflow job's gate (execution/workflow-dispatch-steps.ts): the turn's step settled and the
        // next decided; false when the workflow stopped the job (its stop, or the escalation's).
        const escalation = escalated.length > 0 ? { code: 'escalated', message: escalationMessage(escalated) } : undefined;
        const stop = { ...(escalation !== undefined ? { classic: escalation } : {}), lines: [notificationLine(changes)], note, expect: ['claude_review', 'codex_gate'] };
        if ((await this.#settings.steps?.gate(published, 'turn', { status: escalation === undefined ? 'pass' : 'needs_human' }, stop))?.go === false) {
          return;
        }
        if (escalation !== undefined) {
          // from: working (#idle: preparing_mr went to mrIdle)
          await this.#store.transition(published, 'needs_human', 'publish', await requestHold(this.#holdPorts(), published, escalation), [notificationLine(changes)], note);
          return;
        }
        // from: working (#idle: preparing_mr went to mrIdle)
        await this.#peers.reviews.startReview(await this.#store.transition(published, 'awaiting_review', 'publish', undefined, [notificationLine(changes)], note));
      } catch (error) {
        console.error(error);
        // from: working (#idle: preparing_mr went to mrIdle)
        await this.#store.transition(job, 'needs_human', 'publish', { code: 'publish_failed', message: 'The Report and Patch could not be published.' }, undefined, note);
      }
    });
  }

  // The ledger after the Report of the job's last iteration: the entries the Fix section it
  // answers listed take the Implementer's answers; returns the entries it escalated. Nothing before
  // the first Fix section. A contest's §section is checked against the Task file the reviewers read
  // (readReviewTask). Only under the lock.
  async #answerFix(job: Job, cwd: string, report: string): Promise<LedgerEntry[]> {
    const ledger = await this.#store.jobs.readLedger(job.workspace, job.ticket);
    const fix = job.iteration - 1;
    if (!ledger.some((entry) => entry.asked === fix)) {
      return [];
    }
    const task = (await this.#store.jobs.readReviewTask(job.workspace, job.ticket)) ?? '';
    const root = resolvePath(cwd);
    const lines = async (path: string): Promise<number | undefined> => {
      const file = resolvePath(root, path);
      if (!file.startsWith(`${root}${sep}`)) {
        return undefined;
      }
      return evidenceLines(file);
    };
    // A test's name counts when a test file of the worktree (tracked or new) holds it.
    const testNamed = async (name: string): Promise<boolean> =>
      (await runGit(cwd, ['grep', '--untracked', '-q', '-F', '-e', name, '--', '*test*', '*spec*'])).code === 0;
    // The user's own messages up to this iteration: a contest may quote one.
    const userMessages = (await jobUserMessages(this.#store.jobs, job.workspace, job.ticket)).filter((m) => m.iteration <= job.iteration).map((m) => m.text);
    // A pointer line of an earlier Fix counts as the heading it points to (src/fix-history.ts).
    const answered = await answerFix(ledger, report, fix, { lines, testNamed, sections: headings(withoutPointerSuffixes(task)), userMessages });
    await this.#store.jobs.writeLedger(job.workspace, job.ticket, answered.ledger);
    return answered.escalated;
  }

  // The marks rule of a job: the Task file's may_touch plus SF_SENSITIVE_PATHS for the
  // sensitivity, and its scope plus may_touch for the scope.
  async #marks(workspace: Workspace, ticket: string): Promise<(path: string) => Marks> {
    let declared: string[] = [];
    let scope: string[] | undefined;
    try {
      const fields = parseFrontMatter(await readTask(workspace, ticket)) ?? new Map<string, string>();
      declared = mayTouch(fields);
      scope = taskScope(fields);
    } catch (error) {
      console.error(error);
    }
    return marksOf(declared, scope, this.#settings.config.sensitivePaths);
  }

  // Writes the next iteration (Report, Patch, the file list and commit_tree, the tree the
  // factory's commit of the worktree would have against the job's base, and after a clean round
  // its delta from that round, src/review-delta.ts) and returns the job with its iteration counted.
  async publish(job: Job, live: Live, outcome: Success, built: Patch, extraSections: string[]): Promise<{ job: Job; changes: FileChange[] }> {
    const { workspace: workspaceName, ticket } = job;
    const number = job.iteration + 1;
    const total = outcome.result.total_cost_usd ?? null;
    const previous = number > 1 ? await this.#store.jobs.readMeta(workspaceName, ticket, number - 1) : undefined;
    const changes = await fileChanges(live.cwd, job.base_commit!, built.files, await this.#marks(live.workspace, ticket));
    const commitTree = await worktreeTree(live.cwd, job.base_commit!);
    // The workspace's rule checks on the iteration's change (src/rule-checks.ts; a cut Patch's added lines counted on the whole change): a section of the Report after the file list, and meta.json's rule_checks.
    const checked = await checkIteration({ workspace: live.workspace, ticket, configDir: configDir(), files: changes, patch: built.patch, truncated: built.truncated, previous, earlier: (n) => this.#store.jobs.readMeta(workspaceName, ticket, n), counts: (paths) => treeChanges(live.cwd, job.base_commit!, commitTree, paths) });
    const clean = job.clean?.iteration;
    // A baseline meta.json that cannot be read skips the delta (iterationDelta says why).
    const baseline = clean === undefined ? undefined : await this.#store.jobs.readMeta(workspaceName, ticket, clean).catch((error: unknown): undefined => {
      console.error(error);
      return undefined;
    });
    const delta = clean === undefined ? {} : { delta: await iterationDelta(live.cwd, clean, baseline, { tree: commitTree, truncated: built.truncated, files: changes, base_commit: job.base_commit! }) };
    const sections = [outcome.text.trim() || '(The Implementer wrote no report text.)', ...extraSections, changedFilesSection(built.files, built.truncated, changes), ...(checked.section === undefined ? [] : [checked.section])];
    if (outcome.denials.length > 0) {
      sections.push(['## Denied actions', '', ...outcome.denials.map((tool) => `- ${tool}`)].join('\n'));
    }
    // The rules the iteration was given, before the Report that marks it complete.
    await copyRulesRecord(this.#store.jobs.dir(workspaceName, ticket), this.#store.jobs.iterationDir(workspaceName, ticket, number));
    // The time of every turn of the iteration (its last result is already in events.jsonl); else the last drain's values.
    const counted = await iterationTime(this.#store.jobs.eventsPath(workspaceName, ticket), number);
    await this.#store.jobs.writeIteration(workspaceName, ticket, {
      report: `${sections.join('\n\n')}\n`,
      patch: built.patch,
      meta: {
        iteration: number,
        started_at: counted?.startedAt ?? outcome.startedAt,
        ended_at: now(),
        denials: outcome.denials,
        changed_files: built.files,
        files: changes,
        patch_truncated: built.truncated,
        submodule_changed: built.submodules,
        cost_usd: iterationCost(total, previous, outcome.sessionId, job.unpublished_cost_usd ?? 0),
        cost_usd_total: total,
        session_id: outcome.sessionId,
        duration_ms: counted?.durationMs ?? outcome.result.duration_ms ?? null,
        base_commit: job.base_commit!,
        commit_tree: commitTree,
        ...delta,
        ...(checked.checks === undefined ? {} : { rule_checks: checked.checks }),
        // The record of the turn whose Report this is.
        ...(outcome.settled?.ref === undefined ? {} : { implementer_result: outcome.settled.ref }),
      },
    });
    // The carried spend is in this iteration's cost now.
    return { job: { ...job, iteration: number, ...(job.unpublished_cost_usd !== undefined ? { unpublished_cost_usd: 0 } : {}) }, changes };
  }

  // The job a ledger stop held goes on: a Fix section when the user decided a fix (with the
  // open blocker and major entries), otherwise the round runs again (startReview): gate.json goes,
  // and review.json too unless both verdicts were stored; only the reviewer without a stored
  // verdict runs. Without the Claude review the gate is the round. A batch's Settle the log misses first. Only under the lock.
  // In a continuation's journal: the branch saved first, each record removed bound to its digest, the review's launch staged before its state change.
  async goOn(job: Job, ledger: LedgerEntry[]): Promise<JobState> {
    const { workspace: workspaceName, ticket, iteration } = job;
    await recordBatchSettles(this.#store.jobs, workspaceName, ticket, iteration, ledger);
    const fix = userFixItems(ledger, iteration);
    const choice = await goOnChoice(this.#store.jobs, job, claudeReviews(job), fix.items.length > 0);
    if (choice === 'fix') {
      // The lead line names the user's decisions only; open entries carried along keep their ids.
      const decided = fix.items.filter((item) => item.userNote !== undefined).map((item) => item.id).join(', ');
      // The user decided this Fix: SF_MAX_ITERATIONS does not stop it, only the next review's.
      await this.fix(job, fixContent(`The user settled the stop (${job.error?.code}): ${decided} to fix.`, fix.items, 'the user'), { ledger: fix.ledger, fromStop: true, byUser: true }, { by: { command: 'settle', actor: 'user' } });
      return 'working';
    }
    await worktreeOnDisk(job);
    await journaledReset(this.#store.jobs, job, 'gate');
    if (choice === 'rerun_review') await journaledReset(this.#store.jobs, job, 'review');
    await planLaunch(job, 'review', iteration, null);
    // from: needs_human (checkSettle)
    await this.#peers.reviews.startReview(await this.#store.transition(job, 'awaiting_review', 'go_on'));
    return (await this.#store.job(workspaceName, ticket)).state;
  }

  // goOn's own checks with no effect, on the ledger it would go on with (a batched Yes's preflight, its
  // projection: src/execution/workflow-batch-admission.ts): the user's Fix as fix() takes it from the
  // stop (a saved Fix's state, the workspace, the user's checkout free of the branch with Git only read,
  // and for a fresh fix round the Task's images), else the round again in the worktree on disk. A
  // refusal is the native one's error; a detached worktree the Fix would switch back to its branch
  // first proves nothing without that switch (decision_batch_stale).
  async admitGoOn(job: Job, ledger: LedgerEntry[]): Promise<void> {
    return userFixItems(ledger, job.iteration).items.length === 0 ? worktreeOnDisk(job) : this.admitFix(job);
  }

  // fix()'s own checks with no effect for a Fix from the stop over the limits (the user's Fix of
  // goOn; a batched Yes's triage selection, src/execution/workflow-batch-admission.ts): admitGoOn's above.
  // step: the Fix step a triage selection routes to, its attempt not begun yet: fresh as its launch will
  // resolve it (WorkflowSteps.freshAt); none: the running Fix attempt's override, as fix() reads it.
  async admitFix(job: Job, step?: string): Promise<void> {
    if ((await stagedFix(this.#store.jobs, job)) !== undefined) {
      checkNotInCheckout(job);
      checkStagedState(job);
    }
    const workspace = await this.#settings.resolve(job.workspace);
    if (!(await this.#locks.gitLocked(job.workspace, () => branchFree(workspace.workCheckout, job.worktree, job.branch, job.ticket)))) {
      throw batchStale();
    }
    const fresh = step === undefined ? (await this.#settings.steps?.override(job, 'fix'))?.fresh : await this.#settings.steps?.freshAt?.(job, step);
    if (fresh ?? job.fix_session === 'fresh') {
      await resolveTaskImages(workspace.workCheckout, job.ticket, await readTask(workspace, job.ticket));
    }
  }

  // After Clean the branch holds the one commit: a further fix or message works on in the worktree,
  // which is kept until the push, or recreates it from the branch when it is gone; the next
  // Clean commits the whole change again as one commit.
  async #reopen(job: Job, workspace: Workspace): Promise<Job> {
    const worktree = job.worktree ?? this.#peers.handover.worktreePath(job.workspace, job.ticket);
    await this.#locks.gitLocked(job.workspace, () => attachWorktree(workspace.workCheckout, worktree, job.branch));
    const next: Job = { ...job, worktree, prepared_commit: null };
    await this.#store.jobs.write(next);
    return next;
  }

  requestFix(workspaceName: string, ticket: string, content: string): Promise<{ iteration: number; check_after_minutes: number }> {
    return this.#peers.control.request(workspaceName, ticket, { kind: 'fix', content }) as Promise<{ iteration: number; check_after_minutes: number }>;
  }

  // A Fix section needs a job awaiting review or in human review.
  checkFix(job: Job): void {
    checkNotInCheckout(job);
    if (job.state !== 'awaiting_review' && job.state !== 'ready_for_human_review') {
      throw new FactoryError('invalid_state', `request_fix needs awaiting_review or ready_for_human_review; the job is ${job.state}.`);
    }
  }

  // The work of request_fix, also run for a fix verdict of the review: appends ## Fix N and starts
  // the next iteration. SF_MAX_ITERATIONS limits the review rounds without progress
  // (roundProgress): the one that reaches it is refused; an sf say turn does not count, and the
  // user's turns of sayInRunner start the limits' counts again. An important job's Fix is never
  // refused at SF_MAX_ITERATIONS.
  // counts: what else the Fix counts for (the gate's gate_fixes and gate_stalled). Only under the lock.
  // ledger: the findings ledger with the section's items, written once the section is.
  // fromStop: the Fix of the user's settlement or Simplify, from needs_human.
  // title: the section's title after its number (## Fix N: Simplify).
  // overLimit: never judged, so never refused (Simplify, once per job).
  // fromTests: the Tests Fix of a failed test run, from preparing_mr.
  // byUser: the Fix of the user's Must fix on a resuming settle, never judged, so never refused.
  // note: the Fix's decision row: who decided (undefined: unknown) and the result files it came from; its refusal is the limit's rule.
  // A Fix saved at the job's iteration and not applied yet (src/fix-history.ts) goes on as saved:
  // its staged inputs (fix-ledger.json) replace this call's content, options and judgement, and the
  // Fix of an iteration already applied is refused (invalid_state) before anything is written.
  async fix(current: Job, content: string, options: FixOptions = {}, note?: DecisionNote): Promise<{ iteration: number; check_after_minutes: number }> {
    let job = current;
    const { workspace: workspaceName, ticket } = job;
    const staged = await stagedFix(this.#store.jobs, job);
    const { counts = {}, ledger, fromStop = false, title, fromLanding = false } = options;
    const fromTests = staged === undefined ? options.fromTests === true : staged.action === 'tests';
    const byUser = staged === undefined ? options.byUser === true : staged.by === 'you';
    const overLimit = options.overLimit === true || fromTests || byUser || fromLanding || staged !== undefined;
    if (fromLanding) {
      checkRecoveryFix(job);
    } else if (staged !== undefined) {
      // A saved Fix goes on from any state that can hold one (STAGED_FIX_STATES).
      checkNotInCheckout(job);
      checkStagedState(job);
    } else if (fromTests) {
      if (job.state !== 'preparing_mr') {
        throw new FactoryError('invalid_state', `A Tests Fix needs preparing_mr; the job is ${job.state}.`);
      }
    } else if (!(fromStop && job.state === 'needs_human')) {
      this.checkFix(job);
    }
    // The judgement of a round that may be refused: the job's new count and low, written with the Fix.
    let judged: Pick<Job, 'stalled_fixes' | 'least_open'> = {};
    if (!overLimit) {
      // Nothing is written before: an unreadable ledger refuses the Fix with nothing written.
      const before = await this.#store.jobs.readLedger(workspaceName, ticket);
      const round = roundProgress(before, ledger ?? before, job.least_open);
      const stalled = (job.stalled_fixes ?? 0) + (round.progress ? 0 : 1);
      const { maxIterations } = this.#settings.config;
      judged = { stalled_fixes: stalled, least_open: round.least };
      if ((await journaledChoice(job, 'fix', () => (!round.progress && stalled >= maxIterations && job.important !== true ? 'refuse' : 'launch'))) === 'refuse') {
        // The refused verdict's items become open ledger entries with ids: the stop lists
        // them, and an Accept leaves them unapplied, listed on the Merge request screen.
        if (ledger !== undefined) await this.#store.jobs.writeLedger(workspaceName, ticket, ledger);
        // from: awaiting_review, ready_for_human_review (checkFix), needs_human (fromStop)
        // The error requestHold publishes for the stop: iteration_limit is deferred, so its native error.
        const limited = { code: 'iteration_limit', message: iterationLimitMessage(stalled, maxIterations, round, job.iteration) };
        await this.#store.transition({ ...job, ...judged }, 'needs_human', 'fix', await requestHold(this.#holdPorts(), { ...job, ...judged }, limited), undefined, { ...note, by: 'rule' });
        throw new FactoryError('iteration_limit', `${stalled} of the job's review rounds made no progress (SF_MAX_ITERATIONS is ${maxIterations}); the job needs the user.`);
      }
    }
    const workspace = await this.#settings.resolve(workspaceName);
    // No turn while the user's checkout holds the branch; nothing is written before.
    const free = job;
    await this.#locks.gitLocked(workspaceName, () => checkBranchFree(workspace.workCheckout, free.worktree, free.branch, ticket));
    // Fresh: the workflow Fix step's session setting (freshAt before a Guard Fix's entry), else fix_session or a released scratch; its images are checked before any write.
    const guard = (staged === undefined ? title : headingTitle(((await this.#store.jobs.readFix(workspaceName, ticket, { kind: 'iteration', n: job.iteration })) ?? '').split('\n')[0]!)) === 'Guard';
    const fresh = (await this.#settings.steps?.override(job, 'fix'))?.fresh ?? (guard ? await this.#settings.steps?.freshAt?.(job) : undefined) ?? (job.fix_session === 'fresh' || (await sessionReleased(this.#store.jobs, job)));
    const images = fresh ? await resolveTaskImages(workspace.workCheckout, ticket, await readTask(workspace, ticket)) : undefined;
    if (job.state === 'ready_for_human_review') {
      job = await this.#reopen(job, workspace);
    }
    const fix = job.iteration;
    // A change made while the job was paused, before the factory's own Fix section; a fresh fix round gives none.
    const changed = job.task_sha256 === undefined || job.worktree === null || fresh ? undefined : await this.#peers.control.taskChange(workspace, job);
    // A saved Fix whose Task text was written before a stop is the factory's own change, not one made
    // while paused: only a change of the Task's base counts then.
    const change = changed !== undefined && staged !== undefined && (await sameTaskBase(this.#store.jobs, job, await readTask(workspace, ticket))) ? undefined : changed;
    // The inputs the transition applies, staged before the Fix's file: the decision note whole, with the workspace settings the decision used (the Guard's), so a resumed Fix
    // records those (the saved note, never a retry's regenerated one); a batch's Settle is recorded once its ledger is written (src/user-actions.ts recordBatchSettles).
    const stage: FixStage = staged ?? { ledger: ledger ?? null, action: fromTests ? 'tests' : 'fix', by: byUser ? 'you' : 'factory', counts: { ...counts, ...judged }, ...(note === undefined ? {} : { note }) };
    const appended = await appendKeyedFix(workspace, this.#store.jobs, this.#history, job, fix, content, title, stage);
    if (headingTitle(appended.fullFix.split('\n')[0]!) === 'Guard') await this.#settings.steps?.enterGuardFix?.(job); // saved: a workflow run enters its Fix step
    const applied = (await this.#store.jobs.readFixLedger(workspaceName, ticket, fix)) ?? stage;
    if (applied.ledger !== null) {
      await journaledLedger(this.#store.jobs, job, 'fix', () => ({ ledger: applied.ledger! }));
      await recordBatchSettles(this.#store.jobs, workspaceName, ticket, job.iteration, applied.ledger);
    }
    job = await this.#peers.start.syncTask(workspace, job);
    // A commit prepared before this turn is never pushed; the Fix is marked applied with the transition.
    const marked = { ...job, ...applied.counts, last_applied_fix: { n: fix, visibility: appended.visibility }, prepared_commit: null };
    // A Tests or E2E Fix counts in no fixes; a saved Fix's transition is the one its state allows.
    const counted = applied.action === 'tests' ? marked : { ...marked, fixes: job.fixes + 1 };
    await planLaunch(job, 'fix', job.iteration, null); // in a continuation's journal, staged before its state change; its prompt keyed (launchKey)
    job = fromLanding ? await applyRecoveryFix(this.#store, counted, applied.note) // the automatic landing's recovery Fix: from pushed, or working on
      : (staged === undefined ? applied.action === 'tests' : job.state === 'preparing_mr')
        // from: preparing_mr (fromTests, or a saved Fix)
        ? await this.#store.transition(counted, 'working', 'tests', undefined, undefined, applied.note)
        // from: awaiting_review, ready_for_human_review (checkFix, or a saved Fix), needs_human (fromStop, or a saved Fix)
        : await this.#store.transition(counted, 'working', 'fix', undefined, undefined, applied.note);
    const command = implementCommand(ticket, (await (await import('../workflow-skills.js')).pinBearing(this.#store.jobs.dir(workspaceName, ticket))) ? [] : (await jobSkills(this.#settings.config.stateDir, this.#store.jobs.eventsPath(workspaceName, ticket))).roles.implementer, fix); // a pin-bearing job's Fix: no recorded skill
    // A Fix the Task file shows cut or not at all goes whole in the prompt, right after the command.
    const fixBlock = appended.visibility === 'full' ? '' : fixSectionBlock(fix, appended.fullFix);
    let first = this.withChange(resumedFixPrompt(command, fixBlock), ticket, change);
    let blocks: ImageRef[] | undefined;
    if (fresh) {
      // A new session reads the Task file as it is now: no change note; its images, as it refers to
      // them now, go as blocks.
      job = await this.#currentImages(await this.#endSessionForFix(job), images ?? []);
      const dir = this.#store.jobs.dir(workspaceName, ticket);
      first = freshFixPrompt(command, await readJobRules(dir), await this.#fixPack(job), job.base_commit, await readJobFindings(dir), fixBlock);
      blocks = this.#peers.reviews.imageRefs(job, (await this.#store.jobs.readTaskCopy(workspaceName, ticket)) ?? '');
    }
    await journaledLaunch(job, 'fix', job.iteration, null, () => this.session(job, workspace).send(factoryPrompt(first, ticket, job.iteration + 1, this.imagesLine(job), job.base_commit, workspace.testCommand !== undefined), DENIED_TOOLS, blocks, 'factory', undefined, undefined, launchKey(job)));
    return { iteration: job.iteration + 1, check_after_minutes: this.#settings.config.checkAfterFixMin };
  }

  // A review round, MR preparation (before its Guard, its gate and its checks) or a user's message
  // that finds a Fix saved and not applied (src/fix-history.ts, hasStagedFix) starts that Fix's turn
  // as saved (fix) before anything else, so nothing goes past it; false without one. Only under the lock.
  async resumeFix(job: Job): Promise<boolean> {
    if (!(await hasStagedFix(this.#store.jobs, job))) {
      return false;
    }
    await this.fix(job, '');
    return true;
  }

  // Before a fix round of a job whose fix rounds run fresh: its live session object ends and
  // session_id is cleared, so session() builds a new one (denials, hooks and temporary folder fresh);
  // what the ended session spent after its last published iteration (session_cost_usd against that
  // iteration's total) is added to unpublished_cost_usd for the next published iteration. Only under the lock.
  async #endSessionForFix(job: Job): Promise<Job> {
    await endSession(this.#sessions.live, `${job.workspace}/${job.ticket}`);
    const { session_cost_usd: spent, ...rest } = job;
    let carried = job.unpublished_cost_usd ?? 0;
    if (spent !== undefined) {
      const last = job.iteration > 0 ? await this.#store.jobs.readMeta(job.workspace, job.ticket, job.iteration).catch(() => undefined) : undefined;
      carried += Math.max(0, iterationCost(spent.usd, last, spent.session_id) ?? 0);
    }
    const next: Job = { ...rest, session_id: null, ...(carried > 0 ? { unpublished_cost_usd: roundUsd(carried) } : {}) };
    await this.#store.jobs.write(next);
    return next;
  }

  // The job with the images the Task file refers to now (resolved by fix): when they differ from
  // the job's, they are copied into the job directory and the worktree and recorded (storeImages).
  // Only under the lock.
  async #currentImages(job: Job, images: ResolvedImage[]): Promise<Job> {
    return sameImages(job.attachments ?? [], images.map(jobAttachment)) ? job : this.#peers.start.storeImages(job, images);
  }

  // The previous iteration a fresh fix round's prompt gives (freshFixPrompt): its Report and its
  // file list (meta.json's files); either one that cannot be read is empty.
  async #fixPack(job: Job): Promise<FixPack> {
    const { workspace, ticket, iteration } = job;
    const report = await this.#store.jobs.readIteration(workspace, ticket, iteration).then((read) => read.report, () => '');
    const files = await this.#store.jobs.readMeta(workspace, ticket, iteration).then((meta) => meta.files ?? [], () => []);
    return { iteration, report, files };
  }

  // A turn's outcome in a job whose fix rounds run fresh: the running total of its session, published
  // or not, in session_cost_usd. Nothing in a job that resumes its session. Only under the lock.
  async #recordSessionCost(job: Job, outcome: IdleOutcome): Promise<Job> {
    const usd = outcome.ok ? outcome.result.total_cost_usd : undefined;
    if (job.fix_session !== 'fresh' || !outcome.ok || typeof usd !== 'number') {
      return job;
    }
    const next: Job = { ...job, session_cost_usd: { session_id: outcome.sessionId, usd } };
    await this.#store.jobs.write(next);
    return next;
  }

  // A user message into the session, queued as its next turn (in the runner's queue first, then,
  // while a turn runs, in the session's).
  say(workspaceName: string, ticket: string, message: string): Promise<{ state: JobState; queued: boolean }> {
    return this.#peers.control.request(workspaceName, ticket, { kind: 'say', message }) as Promise<{ state: JobState; queued: boolean }>;
  }

  // A change sf serve makes to the job's files outside its runner, under the decision lock
  // (workflow-hook-holds.ts's guardedChange).
  #guarded<T>(workspaceName: string, ticket: string, change: (read: () => Promise<Job | undefined>) => Promise<T>): Promise<T> {
    return guardedChange(this.#holdPorts(), { workspace: workspaceName, ticket }, change);
  }

  // Send of the last review's comments on the dashboard: the stored texts of the comments the page
  // chose (ids, at the iteration it showed), as one message through say, the User's own (on a
  // handed_over job, Ask for changes). The check, the say and the record of the ids sent and of the
  // other shown ones (shownIds) dismissed are one step under the job's lock (sendShownComments).
  // Refused without sending when the job shows other comments or none at that iteration
  // (review_changed) and for no ids, an id not shown or given twice, or a message too long (invalid_content).
  sendLastReview(workspaceName: string, ticket: string, iteration: number, ids: string[], shownIds: string[]): Promise<{ state: JobState; queued: boolean }> {
    return sendShownComments(this.#store.jobs, workspaceName, ticket, iteration, { ids, shownIds }, () => this.#store.job(workspaceName, ticket), (message) => this.say(workspaceName, ticket, message));
  }

  // Dismiss of the last review's comments: the chosen ids recorded dismissed, refused as a Send is
  // except for the message's length; how many were recorded. Its check runs under the decision lock
  // first in the section, before the sending marker is removed (#guarded).
  dismissLastReview(workspaceName: string, ticket: string, iteration: number, ids: string[]): Promise<{ dismissed: number }> {
    return this.#guarded(workspaceName, ticket, (read) => dismissShownComments(this.#store.jobs, workspaceName, ticket, iteration, ids, () => this.#store.job(workspaceName, ticket), async () => void (await read())));
  }

  // The ports a stop's decision request is staged with (requestHold).
  #holdPorts(): WorkflowPorts {
    return { store: this.#store, locks: this.#locks, settings: this.#settings };
  }

  // sf say needs a job with a session to go on with and a non-empty text message.
  checkSay(job: Job, message: string): void {
    // A cut-off step of the hand-over is recover()'s to repair first, but an Ask for changes that the message's own replay finishes.
    const asked = askBegun(job);
    if (!asked && job.handover !== undefined && job.handover.step !== null) throw cutOffError(job, job.handover.step);
    // A parked job has no session to queue a message in: Resume carries it.
    if (job.state === 'waiting_limit') {
      throw new FactoryError('invalid_state', `The job waits for the usage limit to reset. Resume the job with sf resume ${job.workspace} ${job.ticket}.`);
    }
    if (!statesWith('sayable').includes(job.state)) {
      throw new FactoryError('invalid_state', `sf say needs working, awaiting_review, needs_human, ready_for_human_review or handed_over; the job is ${job.state}.`);
    }
    refuseAtHookStop(job); // a failed hook takes no message: Restart or Abort
    refuseConflictHold(job); // nor a hold of Commit's conflict turn (turn-admission.ts)
    if (job.state === 'handed_over' && !asked) {
      this.#peers.handover.checkHandedOverJob(job, 'sf say');
    }
    if (message.trim() === '' || message.includes('\0')) {
      throw new FactoryError('invalid_content', 'The message must be non-empty text.');
    }
  }

  // sf quickfix: a user message as one turn, then MR preparation without a review round while the
  // change stays small (src/quick-fix.ts); only on a job ready for human review or handed over.
  quickFix(workspaceName: string, ticket: string, message: string): Promise<{ state: JobState; queued: boolean }> {
    return this.#peers.control.request(workspaceName, ticket, { kind: 'quick_fix', message }) as Promise<{ state: JobState; queued: boolean }>;
  }

  // sf quickfix needs ready_for_human_review or handed_over, the commit the user had (the hand-over's
  // saved commit, or the prepared commit) to measure the fix against, and what sf say needs.
  checkQuickFix(job: Job, message: string): void {
    if (job.state !== 'ready_for_human_review' && job.state !== 'handed_over') {
      throw new FactoryError('invalid_state', `sf quickfix needs ready_for_human_review or handed_over; the job is ${job.state}. Use sf say.`);
    }
    this.checkSay(job, message);
    quickFixBaseline(job);
  }

  // The quick fix in the runner: sayInRunner's steps with the quick fix's record and note.
  quickFixInRunner(workspaceName: string, ticket: string, message: string): Promise<{ state: JobState; queued: boolean }> {
    return this.#userTurn(workspaceName, ticket, message, true);
  }

  // The message in the runner. A message at a limit stop, and a new request (a message or a quick
  // fix) to a job ready for review or handed over, starts the limits' counts again (stalled_fixes
  // and gate_stalled to 0, the gate budget from the tokens used so far; least_open stays), written
  // with the turn's transition; after iteration_limit it carries the findings the
  // refused Fix held back (heldBackNote), which the turn's Report answers as a Fix section's. Go on at a
  // guarded launch's hold of MR preparation prepares the MR again (agent-holds.ts's heldPreparation). A
  // message ends a quick fix: its record goes, and the next iteration gets a review round.
  async sayInRunner(workspaceName: string, ticket: string, message: string): Promise<{ state: JobState; queued: boolean }> {
    const held = await this.#store.jobs.read(workspaceName, ticket);
    refuseConflictHold(held); // checked again as the runner takes it: a queued Go on or Say neither pins the run nor starts work
    const retry = (await heldPreparation(this.#store.jobs, held, message)) ? this.#peers.mr.retryMrInRunner : undefined;
    return retry === undefined ? this.#userTurn(workspaceName, ticket, message, false) : { ...(await retry.call(this.#peers.mr, workspaceName, ticket)), queued: false };
  }

  // The user's turn of sf say or, with quick, of sf quickfix. The quick fix's record is read on the
  // job as the user had it, before Ask for changes and #reopen change it, and written with the turn's
  // transition, before the turn is sent.
  #userTurn(workspaceName: string, ticket: string, message: string, quick: boolean): Promise<{ state: JobState; queued: boolean }> {
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      let job = await this.#store.job(workspaceName, ticket);
      if (quick) {
        this.checkQuickFix(job, message);
      } else {
        this.checkSay(job, message);
        // The last review's comments a Send is sending go only while the job still waits for the User at the iteration the
        // Send checked: a message that came first may have moved it on (working in a continuation's journal: this message did).
        await (job.state === 'working' && journalOf(job) !== undefined ? undefined : checkLastReviewSend(this.#store.jobs, job, message));
        // Go on at a guarded launch's hold of a review round, or at its reviewer's after hook's guarded stop, runs that round again (agent-holds.ts).
        const rerun = atHeldStep(job) || atGuardedStop(job) ? await rerunHeldRound(this.#holdPorts(), (next) => this.#peers.reviews.startReview(next), job, message) : undefined;
        if (rerun !== undefined) return rerun;
      }
      // Read on the job as it stopped, before anything below changes it; an unreadable ledger refuses the message with nothing written.
      // A message at a limit stop, or a new request to a job ready for review or handed over (its Ask for changes stopped and finished here by its replay too).
      const code = job.state === 'needs_human' ? job.error?.code ?? '' : '';
      const restarts = LIMIT_STOPS.includes(code) || job.state === 'ready_for_human_review' || job.state === 'handed_over' || (code === 'ask_interrupted' && journalOf(job) !== undefined);
      const note = job.state === 'needs_human' && job.error?.code === 'iteration_limit' ? heldBackNote(await this.#store.jobs.readLedger(workspaceName, ticket), job.iteration) : '';
      const restart: Pick<Job, 'stalled_fixes' | 'gate_stalled' | 'gate_budget_from'> = restarts ? { stalled_fixes: 0, gate_stalled: 0, gate_budget_from: job.gate_tokens } : {};
      const workspace = this.#sessions.live.get(`${workspaceName}/${ticket}`)?.workspace ?? (await this.#settings.resolve(workspaceName));
      const record = quick ? await quickFixRecord(job, workspace.workCheckout, await this.#store.jobs.readMeta(workspaceName, ticket, job.iteration)) : undefined;
      // A quick fix's run is the classic engine's from its first change on: pinned after the runner
      // guards before it, just before Ask for changes or the worktree attached again.
      const pin = (current: Job): Promise<Job> => (quick ? pinClassic({ store: this.#store, locks: this.#locks, settings: this.#settings }, current, 'quick_fix') : Promise.resolve(current));
      if (job.handover !== undefined && (job.state === 'handed_over' || job.handover.step === 'asking')) {
        // Ask for changes, or the rest of one cut off: the checkout's state back into the job; by hand, so the run queue's limit does not apply.
        job = await this.#peers.handover.askForChanges(await pin(job), workspace);
      }
      // No turn while the user's checkout holds the branch, before anything else is written.
      const free = job;
      await this.#locks.gitLocked(workspaceName, () => checkBranchFree(workspace.workCheckout, free.worktree, free.branch, ticket));
      // A Fix saved and not applied (a stop came between its file and its turn) goes first, as saved
      // (fix): its turn gets the Fix, and the message is queued after it with the limits' restart.
      if (!quick && (await this.resumeFix(job))) {
        job = await this.#store.job(workspaceName, ticket);
        if (restarts) {
          job = { ...job, ...restart };
          await journaledJobWrite(this.#store.jobs, 'restart', job);
        }
      }
      if (job.state === 'ready_for_human_review') {
        job = await this.#reopen(await pin(job), workspace);
      }
      // A commit prepared before this turn is never pushed.
      if (job.prepared_commit !== null) {
        job = { ...job, prepared_commit: null };
        await this.#store.jobs.write(job);
      }
      if (job.worktree === null || !(await exists(job.worktree))) {
        throw new FactoryError('worktree_missing', `The worktree of ${workspaceName}/${ticket} is missing; sf reset the ticket and start again.`);
      }
      const session = this.session(job, workspace);
      const queued = session.busy;
      // A change made while the job was paused and not handed on yet.
      const change = job.task_sha256 === undefined ? undefined : await this.#peers.control.taskChange(workspace, job);
      job = await this.#peers.start.syncTask(workspace, job);
      let text = note === '' ? message : `${message}\n\n${note}`;
      let said: string | undefined;
      if (record !== undefined) {
        await this.#store.jobs.appendEvent(workspaceName, ticket, { ts: now(), iteration: job.iteration, type: 'quick_fix', action: 'asked', from: record.from });
        // from: ready_for_human_review, handed_over (checkQuickFix)
        job = await this.#store.transition({ ...job, ...restart, quick_fix: record }, 'working', 'quick_fix');
        text = `${message}\n\n${quickFixNote(this.#settings.config.quickFixMaxLines, this.#settings.config.quickFixMaxFiles)}`;
      } else if (job.state !== 'working') {
        // A message after the expired login's budget was spent (Go on, Send): the login's retries count again.
        const { login_retries: _retries, ...renewed } = job;
        const stopped = job.state === 'needs_human' && job.error?.code === LOGIN_EXHAUSTED_CODE && job.error.message === LOGIN_EXHAUSTED_MESSAGE ? renewed : job;
        // from: awaiting_review, needs_human, ready_for_human_review, handed_over (checkSay; working changes no state)
        job = await this.#store.transition({ ...withoutQuickFix(stopped), ...restart }, 'working', 'say');
        said = job.updated_at;
      } else if (job.quick_fix !== undefined) {
        job = withoutQuickFix(job);
        await this.#store.jobs.write(job);
      }
      // A new session of a job whose current Fix the Task file shows cut or not at all (a fresh Fix
      // turn stopped before its session started) gets the Fix whole before the message.
      const fixBlock = await pendingFixBlock(this.#store.jobs, job);
      const withFix = fixBlock === undefined ? text : `${fixBlock}\n\n${text}`;
      // The user's own message (a planner note or last review comments they sent too); the held-back note goes in it on their behalf.
      // With the Fix before it, the user's text is recorded as said: the Stream shows it whole and nothing of the frame.
      if (!quick) await planSay(workspaceName, ticket, job.iteration, said, free); // in a continuation's journal, staged before the message goes
      session.send(factoryPrompt(this.withChange(withFix, ticket, change), ticket, job.iteration + 1, this.imagesLine(job), job.base_commit, workspace.testCommand !== undefined), DENIED_TOOLS, undefined, 'user', fixBlock === undefined ? undefined : text, sayEvidence(quick));
      if (!quick) await recordSay(this.#store.jobs, workspaceName, ticket, job.iteration, said, free);
      return { state: job.state, queued };
    });
  }
}
