// MR preparation and the push: Clean (markClean, the commit and rebase, the conflict turn and the
// MR text turn), the Retry of a transient failure, approve (the push), the merge request on the Git
// host and the Merge request screen (the MR text, the branch and the base the user edits); its test
// and e2e steps are TestStep (src/execution/test-step.ts) and E2eStep (src/execution/e2e-step.ts).
import { createReadStream } from 'node:fs';
import { type FileHandle, realpath } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { resolve as resolvePath } from 'node:path';
import { buildsOnPoint, buildsOnTarget, MOVE_STATES, notMerged, notMoved, notReadyAtPreparation, sitsOnPart } from '../builds-on.js';
import { envFilePath } from '../config.js';
import { FactoryError } from '../errors.js';
import { appliedFixHeadings } from '../fix-history.js';
import { type Forge, type ForgeKind, forgeFor } from '../forge.js';
import { runGit } from '../git.js';
import { checkTerms, commitsToCheck, GUARD_MAX_FIXES, guardFixContent, guardFixCount, guardMessage, type GuardHit, type GuardTerm, maskedMrTextProblem, maskTerms, MAX_GUARD_MESSAGE, scanBranch, scanChange, scanCommits, scanMrText, withheldHit, worktreeTree } from '../guard.js';
import { checkBranchFree, isAncestor, savedRef, settleAfterPush, subjectOf } from '../handoff.js';
import { claudeReviews, type Job, type JobMr, type JobState, now } from '../jobs.js';
import { checkContinuesOpen, pushedBranch, targetBranch } from '../continues.js';
import { abortRebase, branchesOnOrigin, commitMessage, continueRebase, gitFailure, MAX_UNREVIEWED_PATHS, mergeRequestLink, messageText, mrMessage, mrProblems, mrTextProblem, originUrl, parseOrigin, PROTECTED_BRANCHES, pushBranch, rebaseOnto, refuseGuardedLfs, rebaseInProgress, resolveTarget, rewriteMessage, sameMessage, unmergedPaths, unreviewedAgainMessage, unreviewedNote, validBranchName, worktreesOn } from '../mr.js';
import { type MergeCheckObservation, MergeChecks } from '../merge-check.js';
import { mrNotes } from '../mr-notes.js';
import { buildPatch, notificationLine } from '../patch.js';
import { conflictPrompt } from '../prompts.js';
import { COMMIT_TYPES, DENIED_TOOLS, MANUAL_CLAIM, MAX_HEADER_CHARS, MR_REQUIRED_HEADINGS } from '../rules.js';
import { configDir, type Workspace } from '../registry.js';
import { ticketMerged } from '../setup.js';
import { actedVerdict } from '../review.js';
import { endSession, type IdleOutcome } from '../session.js';
import { withoutDropped } from '../stops.js';
import { implementerQuestion, recordQuestion } from '../question-stop.js';
import { readTask } from '../task-file.js';
import { TEST_CODES } from '../test-command.js';
import { E2E_CODES } from '../e2e-command.js';
import { removeWorktree } from '../worktree.js';
import { type JobStorePort, type LivePort, type LockPort, lockedJob, type NoticePort, type RunnerPort, type SettingsPort, type StopPort } from './ports.js';
import type { MrContent, MrInput, MrOutcome, MrSaved, MrStatusOutcome, MrView } from './dto.js';
import { MrHostReads } from './mr-host.js';
import type { MrControl, MrHandover, MrReviews, MrStart, MrStatus, MrTurns } from './mr-peers.js';
import { landMergeRequest, type MrAction, writeMrEvent } from './mr-landing.js';
import { cutOffError, MR_RETRY_CODES, mrFailure } from './errors.js';
import { lastReviewStop, removeLastReview } from './last-review-step.js';
import { markedGroups } from './prompts.js';
import { exists, type Live } from './shared.js';
import { journaledChoice, journaledGuard, journaledLaunch, planLaunch, savedChoice } from './continuation-journal.js';
import { hasStagedFix } from '../fix-history.js';
import { TestStep } from './test-step.js';
import { E2eStep } from './e2e-step.js';
import { DashboardScreenshotsStep } from './dashboard-screenshots-step.js';
import { capturedSince, DASHBOARD_SCREENSHOTS_MISSING, missingMessage, screenshotsReady } from '../dashboard-screenshots.js';
import { continueCommandChecks, FLOOR_UNMET } from './workflow-command-adapters.js';
import { commitEffect, type DeliveryAttempt, openAttempt, type PushDelivery, pushOutcome, recordedContinue, recoveryCommitEffect, settleDelivery } from './delivery-effects.js';
import { checkLandingFence, landingStore } from './auto-land.js';
import { checkLandingHead, checkRecoveryPush } from './auto-land-hooks.js';
import { editedText, HUMAN_STOP, MrTextStep, type MrTurn } from './mr-text-step.js';
import { atHeldStep, GO_ON_MESSAGE, heldError, heldPreparation } from './agent-holds.js';
import { pinClassic } from './workflow-dispatch-recovery.js';
import { checkPushOids, readyStep } from './workflow-dispatch-adapters.js';

// The Merge request screen: the needs_human codes of a push that failed or was refused,
// in which the MR text stays editable (the prepared commit and its worktree are kept until the push).
const MR_PUSH_CODES: readonly string[] = ['mr_push_failed', 'mr_push_protected'];

const MR_READONLY = {
  pushed: 'The MR text is read-only now.',
  handed_over: 'The branch is in your checkout. Take it back to edit the MR text.',
  other: 'The MR text can be edited when the job waits for your review.',
} as const;

// Why the branch and the base are fixed: from the job only (pushed, handed over, a merge request).
const FIELD_FIXED = {
  pushed: 'Fixed after the first push.',
  handed_over: 'The branch is in your checkout.',
} as const;

// The guard's own errors: a guard-terms.txt that cannot be used, a scan that failed.
const GUARD_ERRORS: readonly string[] = ['guard_terms_invalid', 'guard_failed'];

// Whether an error is one of the guard's own, which stop the job with its code.
function isGuardError(error: unknown): error is FactoryError {
  return error instanceof FactoryError && GUARD_ERRORS.includes(error.code);
}

// "10:05" of a timestamp, in the local time of sf serve.
function hhmm(ts: string): string {
  const date = new Date(ts);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

// Whether two paths name the same directory (a worktree Git lists, the job's), symlinks resolved.
async function samePath(a: string, b: string | null): Promise<boolean> {
  if (b === null) {
    return false;
  }
  const real = (path: string): Promise<string> => realpath(path).catch(() => resolvePath(path));
  return (await real(a)) === (await real(b));
}

// What became of the pushed branch on the host after sf mr merge: reason only with kept.
export interface RemoteBranch { name: string; outcome: 'deleted' | 'gone' | 'kept'; reason?: string }

// What MrPart calls of the other parts; each one's methods are in mr-peers.ts.
export interface MrPeers {
  readonly control: MrControl;
  readonly handover: MrHandover;
  readonly reviews: MrReviews;
  readonly start: MrStart;
  readonly status: MrStatus;
  readonly turns: MrTurns;
}

export class MrPart {
  readonly #store: JobStorePort;
  readonly #locks: LockPort;
  readonly #sessions: LivePort;
  readonly #runner: RunnerPort;
  readonly #notice: NoticePort;
  readonly #settings: SettingsPort;
  // The parts it calls (src/execution.ts wires them).
  readonly #peers: MrPeers;
  readonly #mergeChecks: MergeChecks;
  readonly #hostReads: MrHostReads;
  // MR preparation's test step (src/execution/test-step.ts) and e2e step (src/execution/e2e-step.ts).
  readonly #tests: TestStep;
  readonly #e2e: E2eStep;
  // MR preparation's dashboard screenshots step, after the checks (src/execution/dashboard-screenshots-step.ts).
  readonly #screens: DashboardScreenshotsStep;
  // MR preparation's MR text step (src/execution/mr-text-step.ts): its turn, its draft, its attempts.
  readonly #mrText: MrTextStep;

  constructor(store: JobStorePort, locks: LockPort, sessions: LivePort, runner: RunnerPort, notice: NoticePort, settings: SettingsPort, stop: StopPort, peers: MrPeers) {
    this.#store = store;
    this.#locks = locks;
    this.#sessions = sessions;
    this.#runner = runner;
    this.#notice = notice;
    this.#settings = settings;
    this.#peers = peers;
    this.#mergeChecks = new MergeChecks({ store, locks, sessions, settings, stop });
    this.#hostReads = new MrHostReads({ store, locks, settings, forge: (job) => this.#forge(job), event: (job, action) => this.#mrEvent(job, action) });
    this.#tests = new TestStep({ store, locks, sessions, runner, settings, stop, fix: (current, content, options, note) => this.#peers.turns.fix(current, content, options, note) });
    this.#e2e = new E2eStep({ store, locks, sessions, runner, settings, stop, fix: (current, content, options, note) => this.#peers.turns.fix(current, content, options, note) });
    this.#mrText = new MrTextStep({ store, sessions, settings, session: (job, workspace) => this.#peers.turns.session(job, workspace) });
    this.#screens = new DashboardScreenshotsStep({ store, locks, sessions, runner, settings, stop });
  }

  // The end of a turn of MR preparation (mark_clean). After the MR text turn: validate the text,
  // then the factory commits and rebases in the worktree. A rebase that stops on conflicts stays
  // in progress for one conflict turn, whose end comes back here (conflictIdle). Ready: record
  // the branch tip, remove the worktree and hand the job to the user. A worktree that no longer
  // matches the reviewed iteration's commit_tree is not committed and goes back to review, or,
  // the second time in a row, stops the job for the user.
  async mrIdle(job: Job, live: Live, outcome: IdleOutcome): Promise<void> {
    const cwd = live.cwd;
    // The job as last written: with mr_conflict_turn once the conflict turn is under way; used: the session's workspace with what the checks below read from the registry now, for a stop's decision row.
    let current = job, used: Workspace = { ...live.workspace };
    const needsHuman = async (code: string, message: string): Promise<Job> => {
      // from: preparing_mr (#idle calls mrIdle only then)
      return this.#store.transition(current, 'needs_human', 'mr_turn_end', { code, message }, undefined, { workspace: used });
    };
    try {
      if (await rebaseInProgress(cwd)) {
        await this.conflictIdle(job, live, outcome);
        return;
      }
      // Each stop before the draft's validation settles its send first. A guarded launch's hold settles as a human stop (no failure counted) with its own pair; a stale one publishes nothing.
      if (!outcome.ok) {
        const held = outcome.hold === undefined ? undefined : await heldError({ store: this.#store, locks: this.#locks, settings: this.#settings }, job, outcome.hold);
        await this.#mrText.settle(job, outcome.hold === undefined ? { status: 'fail', reason: 'provider failed' } : HUMAN_STOP);
        await (outcome.hold !== undefined && held === undefined ? undefined : needsHuman(held?.code ?? outcome.code, held?.message ?? outcome.message));
        return;
      }
      const question = await implementerQuestion(this.#store.jobs, job, cwd);
      if (question !== undefined) {
        await this.#mrText.settle(job, HUMAN_STOP);
        await recordQuestion(this.#store.jobs, await needsHuman(question.code, question.message));
        return;
      }
      // No last review's check, MR text gate or commit without a complete, readable capture of a dashboard change.
      const shots = await screenshotsReady(this.#store.jobs, job, await this.#settings.resolve(job.workspace).catch(() => live.workspace));
      if (shots.eligible && shots.capture === undefined) {
        await this.#mrText.settle(job, HUMAN_STOP);
        await needsHuman(DASHBOARD_SCREENSHOTS_MISSING, missingMessage(job.iteration, 'no complete, readable set of them is published.'));
        return;
      }
      // No commit without a successful last review where the workspace (as #ready reads it) has one, but after a move's conflict turn.
      const unreviewed = await lastReviewStop(this.#store.jobs, job, (used.lastReviewSkill = (await this.#settings.resolve(job.workspace).catch(() => live.workspace)).lastReviewSkill), this.#settings.engine);
      if (unreviewed !== undefined) {
        await this.#mrText.settle(job, HUMAN_STOP);
        await needsHuman('last_review_failed', unreviewed);
        return;
      }
      // The guard's terms, before anything quotes the MR text: an invalid title is masked.
      let terms: GuardTerm[];
      try {
        ({ terms, guarded: used.guard } = await this.#guardTerms(live.workspace));
      } catch (error) {
        if (isGuardError(error)) {
          await this.#mrText.settle(job, { status: 'needs_human', reason: 'guard refused' });
          await needsHuman(error.code, error.message);
          return;
        }
        throw error;
      }
      const product = (used.product = (await this.#settings.resolve(job.workspace).catch(() => live.workspace)).product) === true; // as the registry holds it now
      // The draft, settled: invalid, sent back to the turn for new text, refused by the guard, or the text to commit.
      const draft = await this.#mrText.validate(job, live, terms, product);
      if (draft.kind === 'rewrite') {
        return;
      }
      if (draft.kind !== 'valid') {
        await needsHuman(draft.kind === 'invalid' ? draft.code : 'guard_hit', draft.message);
        return;
      }
      const { factoryText, userText, saved, usersOwn } = draft;
      const mrText = { text: draft.text };
      const targetCommit = job.target_commit!;
      const reviewedTree = (await this.#store.jobs.readMeta(job.workspace, job.ticket, job.iteration)).commit_tree;
      // A workflow job's gate: the MR text settled, the last review and the quality floor checked, the commit's attempt begun. At an eligible last review not run yet (wait) the review starts and MR preparation waits for its end (mrIdle again); one that cannot start is a stop.
      const gated = await this.#settings.steps?.gate(job, 'mr_text', { status: 'pass' }, { expect: ['commit'] });
      if (gated?.go === false) {
        await (gated.wait !== 'last_review' ? this.#mrText.settle(job, HUMAN_STOP) : (await this.#peers.reviews.holdsMr?.(gated.job, (held) => this.mrIdle(held, live, outcome), true, gated.attempt?.startedAt ?? '')) ? undefined : needsHuman('mr_failed', `The last review of iteration ${job.iteration} could not start (a job without pinned skills needs last_review_skill in workspaces.json). Retry prepares the MR again.`));
        return;
      }
      // The first push's commit and rebase; a recovered pushed branch's one Clean commit on top of its merge.
      const prepared = job.landing_recovery !== undefined
        ? await recoveryCommitEffect(this.#store.jobs, this.#locks, job, cwd, { parent: job.landing_recovery.fix_parent_sha ?? '', mrText: mrText.text, reviewedTree }, gated?.attempt)
        : await commitEffect(this.#store.jobs, this.#locks, job, cwd, { baseCommit: job.base_commit!, targetCommit, mrText: mrText.text, onlyOwn: job.builds_on !== null, reviewedTree }, gated?.attempt);
      if (prepared.kind !== 'ready') {
        // A commit that did not succeed goes the classic way (the gate pins the run).
        await this.#settings.steps?.gate(job, 'commit', { status: prepared.kind === 'failed' ? 'fail' : 'needs_human' });
      }
      if (prepared.kind === 'failed') {
        await needsHuman(prepared.failure.code, prepared.failure.message);
        return;
      }
      if (prepared.kind === 'unreviewed') {
        await this.#unreviewed(job, live, outcome, prepared.paths, prepared.repeated);
        return;
      }
      if (userText !== undefined) {
        await this.#store.jobs.writeMrFactoryText(job.workspace, job.ticket, factoryText);
        // The user's text as committed, with its ### Checks.
        if (usersOwn && userText !== saved) {
          await this.#store.jobs.writeMrText(job.workspace, job.ticket, userText);
        }
        await this.#store.jobs.appendEvent(job.workspace, job.ticket, { ts: now(), iteration: job.iteration, type: 'mr_edited', action: 'factory_new' });
      } else {
        await this.#store.jobs.writeMrText(job.workspace, job.ticket, factoryText);
        await this.#store.jobs.removeMrFactoryText(job.workspace, job.ticket);
      }
      if (prepared.kind === 'conflict') {
        // The job stays preparing_mr while the Implementer resolves the conflicts.
        const targetRef = live.mr?.targetRef ?? job.base;
        live.mr = { targetRef, conflicts: prepared.files };
        // From here a stop may leave a resolution no reviewer saw: no Retry.
        current = { ...job, mr_conflict_turn: true };
        await this.#store.jobs.write(current);
        live.session.send(conflictPrompt({ ticket: job.ticket, targetRef, targetCommit, files: prepared.files }), DENIED_TOOLS);
        return;
      }
      await this.#ready(job, live.cwd, live.workspace, mrText.text);
    } catch (error) {
      console.error(error);
      // A send not settled yet stops for the user with the job.
      await this.#mrText.settle(job, HUMAN_STOP).catch((settleError: unknown) => console.error(settleError));
      await needsHuman('mr_failed', `MR preparation failed inside the factory: ${(error as Error).message}`.slice(0, 1000));
    }
  }

  // The job's MR text send not settled yet ends as a human stop (the session retires: abort, pause, reset, the runner's stop). Only under the operation lock.
  cancelMrText(workspaceName: string, ticket: string): Promise<void> {
    return this.#mrText.cancel(workspaceName, ticket);
  }

  // The end of the conflict turn: a failed turn, a file still holding a conflict marker or a failing continue aborts the rebase (mr_conflict); a failing continue
  // first saves the resolved worktree as conflict-resolution.diff of the last published iteration. After a continue the change is no longer the reviewed one: it
  // goes back to review against the target, same worktree (the continue recorded: recordedContinue). Also the end of a working turn (from #idle) after a stop left the rebase in progress.
  async conflictIdle(job: Job, live: Live, outcome: IdleOutcome): Promise<void> {
    const cwd = live.cwd;
    const files = live.mr?.conflicts ?? (await unmergedPaths(cwd));
    const targetRef = live.mr?.targetRef ?? job.base;
    const targetCommit = job.target_commit!;
    live.mr = { targetRef };
    if (!outcome.ok) {
      await this.#locks.gitLocked(job.workspace, () => abortRebase(cwd));
      const message = `The rebase had conflicts in ${files.join(', ')}; the conflict turn failed (${outcome.code}: ${outcome.message}). The rebase was aborted.`;
      // A guarded launch's hold keeps its own pair once the rebase is aborted, its changes gone, so its Go on or Retry prepares the MR (rebase and conflict turn) again (agent-holds.ts); a stale one publishes nothing.
      const held = outcome.hold === undefined ? { code: 'mr_conflict', message: message.slice(0, 1000) } : await heldError({ store: this.#store, locks: this.#locks, settings: this.#settings }, job, outcome.hold);
      // from: preparing_mr (mrIdle, from #idle), working (#idle)
      await (held === undefined ? undefined : this.#store.transition(outcome.hold === undefined ? job : { ...job, mr_conflict_turn: false }, 'needs_human', 'mr_turn_end', held));
      return;
    }
    // A continue that fails keeps the resolution next to the iteration being rebased.
    const save = (write: (handle: FileHandle) => Promise<void>): Promise<string> => this.#store.jobs.writeConflictResolution(job.workspace, job.ticket, job.iteration, write);
    const failure = await recordedContinue(this.#store.jobs, job, files, await this.#locks.gitLocked(job.workspace, () => continueRebase(cwd, { files, targetCommit, save })));
    if (failure !== undefined) {
      // from: preparing_mr (mrIdle, from #idle), working (#idle)
      await this.#store.transition(job, 'needs_human', 'mr_turn_end', failure);
      return;
    }
    // The resolution goes back to review with this transition: the conflict turn's window ends,
    // so a later stop of MR preparation after a clean verdict on it may be retried.
    const rebased: Job = { ...job, base_commit: targetCommit, target_commit: targetCommit, mr_conflict_turn: false };
    const note = `## MR preparation\n\nThe rebase onto ${targetRef} (${targetCommit}) had conflicts in ${files.join(', ')}, resolved by the Implementer. The Patch is now against the target.`;
    const { job: published, changes } = await this.#peers.turns.publish(rebased, live, outcome, await buildPatch(cwd, targetCommit), [note]);
    // from: preparing_mr (mrIdle, from #idle), working (#idle)
    await this.#peers.reviews.startReview(await this.#store.transition(published, 'awaiting_review', 'mr_turn_end', undefined, [notificationLine(changes)]));
  }

  // MR preparation committed nothing: the worktree no longer matches the reviewed iteration. The
  // worktree as it is goes back to review as the next iteration, against the same base, as after
  // a conflict turn; base_commit, target_commit and mr_attempts stay. When the reviewed iteration
  // was itself published here, the job stops for the user instead (unreviewed_change), with no
  // event and no new iteration (repeated, as commitEffect read the iteration's Report).
  async #unreviewed(job: Job, live: Live, outcome: Extract<IdleOutcome, { ok: true }>, paths: string[] | null, repeated: boolean): Promise<void> {
    if (repeated) {
      // from: preparing_mr (mrIdle)
      await this.#store.transition(job, 'needs_human', 'mr_turn_end', { code: 'unreviewed_change', message: unreviewedAgainMessage(job.iteration, paths).slice(0, 1000) });
      return;
    }
    const named = paths?.slice(0, MAX_UNREVIEWED_PATHS) ?? null;
    const more = paths === null ? 0 : Math.max(0, paths.length - MAX_UNREVIEWED_PATHS);
    await this.#store.jobs.appendEvent(job.workspace, job.ticket, { ts: now(), iteration: job.iteration, type: 'unreviewed_change', paths: named, more });
    const { job: published, changes } = await this.#peers.turns.publish(job, live, outcome, await buildPatch(live.cwd, job.base_commit!), [unreviewedNote(job.iteration, paths)]);
    // from: preparing_mr (mrIdle)
    await this.#peers.reviews.startReview(await this.#store.transition(published, 'awaiting_review', 'mr_turn_end', undefined, [notificationLine(changes)]));
  }

  // The branch ready for the user's review (execution/workflow-dispatch-adapters.ts's readyStep).
  #ready(job: Job, cwd: string, workspace: Workspace, mrText: string): Promise<void> {
    return readyStep({
      store: this.#store, sessions: this.#sessions, settings: this.#settings,
      lastFiles: (current) => this.#peers.status.lastFiles(current), handOver: (ready, at, content, attempt) => this.#peers.handover.handOver(ready, at, content, attempt),
      ...(this.#settings.steps !== undefined ? { steps: this.#settings.steps } : {}),
    }, job, cwd, workspace, mrText);
  }

  // Clean (the deciding clean verdict): every undeclared sensitive path and every path outside the
  // Task's scope of the reviewed iteration must be acknowledged; then the target is resolved and
  // the MR text turn runs in the worktree. When it ends the factory commits and rebases (mrIdle),
  // and the job ends in ready_for_human_review with the branch in the checkout. Also the retry
  // after a failed preparation (needs_human with mr_attempts > 0).
  markClean(workspaceName: string, ticket: string, sensitive: string[] = []): Promise<{ state: JobState; iteration: number; branch: string }> {
    return this.#peers.control.request(workspaceName, ticket, { kind: 'clean', sensitive }) as Promise<{ state: JobState; iteration: number; branch: string }>;
  }

  // Whether MR preparation may start: awaiting_review, the retry after a failed preparation, or the
  // user's Accept (acceptGate, which checked the state); returns whether it is the retry.
  checkPrepareMr(job: Job, accepted = false): boolean {
    // A prepared commit means the preparation ended (a failed push): not a retry.
    const retry = !accepted && job.state === 'needs_human' && job.mr_attempts > 0 && job.worktree !== null && job.prepared_commit === null;
    if (!(job.state === 'awaiting_review' || retry || accepted)) {
      throw new FactoryError('invalid_state', `mark_clean needs awaiting_review (or needs_human after an MR preparation); the job is ${job.state}.`);
    }
    return retry;
  }

  // The user's Retry (sf retry, the dashboard's Retry): a job that a transient failure
  // stopped in MR preparation after the deciding clean verdict prepares the MR again, with no fix
  // turn, no review, no gate and no simplification pass. On mr_push_failed it is approve without
  // --as-is: the push again, in sf serve.
  async retryMr(workspaceName: string, ticket: string): Promise<MrOutcome | { state: JobState; iteration: number; branch: string }> {
    const job = await this.#store.job(workspaceName, ticket);
    if (job.state === 'needs_human' && job.error?.code === 'mr_push_failed') {
      return this.approve(workspaceName, ticket, false);
    }
    return this.#peers.control.request(workspaceName, ticket, { kind: 'retry' }) as Promise<{ state: JobState; iteration: number; branch: string }>;
  }

  // sf retry needs needs_human with one of MR_RETRY_CODES (or a guarded launch's hold, or the workflow's quality floor, whose Retry its route checks: WorkflowRecovery.command), the worktree, no prepared commit and no conflict turn since MR preparation began. No turn ran since: any turn leaves needs_human.
  checkRetryMr(job: Job): void {
    if (job.handover !== undefined && job.handover.step !== null) {
      throw cutOffError(job, job.handover.step);
    }
    const code = job.error?.code;
    const what = `the job is ${job.state}${code !== undefined ? ` (${code})` : ''}`; // A guarded launch's hold (agent-holds.ts's atHeldStep) takes a Retry too: its held step runs again (retryMrInRunner).
    if (!atHeldStep(job) && (job.state !== 'needs_human' || code === undefined || !(MR_RETRY_CODES.includes(code) || code === FLOOR_UNMET))) {
      throw new FactoryError('invalid_state', `sf retry needs needs_human after a transient MR preparation failure (${MR_RETRY_CODES.join(', ')}) or a failed push (mr_push_failed) or the workflow's quality floor (${FLOOR_UNMET}); ${what}.`);
    }
    if (job.mr_conflict_turn) {
      throw new FactoryError('invalid_state', 'The MR preparation ran a conflict turn whose changes no reviewer saw; tell the Implementer to go on (the iteration is reviewed again).');
    }
    if (job.worktree === null || job.prepared_commit !== null) {
      throw new FactoryError('invalid_state', `sf retry needs the job's worktree and no prepared commit; ${what}${job.worktree === null ? ', without a worktree' : ', with a prepared commit'}.`);
    }
  }

  // The Retry in the runner: MR preparation with the paths the clean path accepted. Those of the last iteration's Claude review, and of its gate when the gate's
  // verdict was clean (as #pickUp builds them); after a gate override, the review's alone (as acceptGate passes them), whatever its verdict. Without the Claude review
  // the last gate.json's: a clean one, or any after an override. On last_review_failed the iteration's last-review.json goes first: it runs again. At a guarded
  // launch's hold: one of MR preparation is prepared again here, any other goes on as Go on.
  async retryMrInRunner(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number; branch: string }> {
    const held = await this.#store.jobs.read(workspaceName, ticket);
    if (held !== undefined && atHeldStep(held) && this.#peers.turns.sayInRunner !== undefined && !(await heldPreparation(this.#store.jobs, held, GO_ON_MESSAGE))) return { ...(await this.#peers.turns.sayInRunner(workspaceName, ticket, GO_ON_MESSAGE)), iteration: held.iteration, branch: held.branch };
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      const job = await this.#store.job(workspaceName, ticket);
      this.checkRetryMr(job);
      if (!(await exists(job.worktree!))) {
        throw new FactoryError('invalid_state', `sf retry needs the job's worktree; the job is ${job.state} (${job.error!.code}) and its worktree ${job.worktree} is missing.`);
      }
      const gate = job.iteration > 0 ? await this.#store.jobs.readGate(workspaceName, ticket, job.iteration) : undefined;
      const overridden = (await this.#store.jobs.readGateOverride(workspaceName, ticket, job.iteration)) !== undefined;
      const gateClean = gate !== undefined && 'verdict' in gate && actedVerdict(withoutDropped(gate)) === 'clean';
      let accepted: string[];
      if (claudeReviews(job)) {
        const review = job.iteration > 0 ? await this.#store.jobs.readReview(workspaceName, ticket, job.iteration) : undefined;
        if (review === undefined || !('verdict' in review) || (!overridden && actedVerdict(withoutDropped(review)) !== 'clean')) {
          throw new FactoryError('invalid_state', `sf retry needs a clean Claude review of the last iteration (${job.iteration}); tell the Implementer to go on.`);
        }
        accepted = [...new Set([...review.accepted_sensitive, ...(!overridden && gateClean ? gate.accepted_sensitive : [])])];
      } else {
        if (!overridden && !gateClean) {
          throw new FactoryError('invalid_state', `sf retry needs a clean gate verdict of the last iteration (${job.iteration}); tell the Implementer to go on.`);
        }
        accepted = gate !== undefined && 'verdict' in gate ? gate.accepted_sensitive : [];
      }
      if (job.error!.code === 'last_review_failed') {
        await removeLastReview(this.#store.jobs, job);
      }
      try {
        return await this.prepareMr(job, accepted, { retry: true });
      } catch (error) {
        // A transient failure again (the fetch) stops the job again with its code, so it can be
        // retried once more; any other refusal leaves the job as it was.
        if (error instanceof FactoryError && MR_RETRY_CODES.includes(error.code)) {
          // from: needs_human (checkRetryMr)
          await this.#store.transition(job, 'needs_human', 'mr_retry', { code: error.code, message: error.message });
        }
        throw error;
      }
    });
  }

  // The state check of the move of a part onto its base (sf serve and the runner): a part waiting
  // for the user's review, in its worktree or in the user's checkout (MOVE_STATES), whose change
  // sits on the ticket it builds on (sitsOnPart), with no step of the hand-over cut off.
  checkMove(job: Job): void {
    if (job.handover !== undefined && job.handover.step !== null) {
      throw cutOffError(job, job.handover.step);
    }
    if (!MOVE_STATES.includes(job.state) || !sitsOnPart(job)) {
      throw new FactoryError('invalid_state', `The move onto the base needs ready_for_human_review or handed_over and a change on the part ${job.ticket} builds on; ${job.workspace}/${job.ticket} is ${job.state}${sitsOnPart(job) ? '' : ', on its base'}.`);
    }
  }

  // The move in the runner, once the ticket the part builds on is merged: its one prepared commit
  // replayed onto origin/<base> (`git rebase -q --onto <target> <base commit>`), without a new MR
  // text turn and without a new review. The checks, the fetch and, for a part in ready_for_human_review,
  // the branch in the user's checkout come first and change nothing; a part in handed_over is then
  // taken back from the checkout as Take it back does (HandoverPart.takenBack), only while the
  // checkout is as the factory left it. Then the job is preparing_mr (move) without its prepared
  // commit; a clean rebase runs the workspace's test command on the moved worktree (the test step),
  // then #ready gives the part back; a conflict takes the conflict turn (its resolution goes back to
  // review through mrIdle and conflictIdle); any failure stops the job (needs_human, move).
  moveInRunner(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number; branch: string }> {
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      let job = await this.#store.job(workspaceName, ticket);
      this.checkMove(job);
      const workspace = await this.#settings.resolve(workspaceName);
      const buildsOn = job.builds_on!;
      if (!(await ticketMerged(this.#store.jobs, { workspace: workspaceName, ticket: buildsOn }, workspace.workCheckout))) {
        throw notMerged(job.ticket, buildsOn);
      }
      // stored: the job before the take back; the checkout holds a handed-over part's branch until then.
      const stored = job;
      const handedOver = stored.state === 'handed_over';
      if (!handedOver && (stored.worktree === null || !(await exists(stored.worktree)))) {
        throw new FactoryError('worktree_missing', `The worktree of ${workspaceName}/${ticket} is missing; sf reset the ticket and start again.`);
      }
      const target = await this.#locks.gitLocked(workspaceName, async () => {
        if (!handedOver) {
          // No move while the user's checkout holds the branch.
          await checkBranchFree(workspace.workCheckout, stored.worktree!, stored.branch, ticket);
        }
        return resolveTarget(workspace.workCheckout, targetBranch(stored));
      });
      // The move's runner guards are behind it: its run is the classic engine's from here, before its
      // first change (the take back from the user's checkout, or its state change).
      job = await pinClassic({ store: this.#store, locks: this.#locks, settings: this.#settings }, stored, 'move');
      job = handedOver ? await this.#peers.handover.takenBack(job, workspace, 'The move onto the base') : job;
      const cwd = job.worktree!;
      // from: ready_for_human_review, handed_over (checkMove)
      let current = await this.#store.transition({ ...job, prepared_commit: null, target_commit: target.commit, builds_on_commit: null, mr_conflict_turn: false }, 'preparing_mr', 'move');
      try {
        const moved = await this.#locks.gitLocked(workspaceName, () => rebaseOnto(cwd, target.commit, job.base_commit!));
        if (moved.kind === 'failed') {
          // from: preparing_mr (the move)
          current = await this.#store.transition(current, 'needs_human', 'move', moved.failure);
        } else if (moved.kind === 'conflict') {
          // From here a stop may leave a resolution no reviewer saw: no Retry.
          current = { ...current, mr_conflict_turn: true };
          await this.#store.jobs.write(current);
          const session = this.#peers.turns.session(current, workspace);
          this.#sessions.live.get(`${workspaceName}/${ticket}`)!.mr = { targetRef: target.ref, conflicts: moved.files };
          session.send(conflictPrompt({ ticket, targetRef: target.ref, targetCommit: target.commit, files: moved.files }), DENIED_TOOLS);
        } else {
          current = { ...current, base_commit: target.commit };
          await this.#store.jobs.write(current);
          // The MR text the prepared commit carries, as the job store keeps it.
          const mrText = (await this.#store.jobs.readMrText(workspaceName, ticket)) ?? '';
          const command = workspace.testCommand;
          if (await this.#stagedChecksFix(current)) {
            current = await this.#store.job(workspaceName, ticket);
          } else if (command !== undefined) {
            this.#tests.start(current, workspace, command, { attempts: current.mr_attempts, passed: (next, at) => this.#ready(next, cwd, at, mrText) });
          } else {
            await this.#ready(current, cwd, workspace, mrText);
            current = await this.#store.job(workspaceName, ticket);
          }
        }
      } catch (error) {
        let failure: { code: string; message: string };
        if (error instanceof FactoryError) {
          failure = { code: error.code, message: error.message };
        } else {
          console.error(error);
          failure = { code: 'mr_failed', message: `Moving ${ticket} onto ${job.base} failed inside the factory: ${(error as Error).message}`.slice(0, 1000) };
        }
        const latest = await this.#store.jobs.read(workspaceName, ticket);
        if (latest === undefined || latest.state !== 'preparing_mr' || latest.created_at !== job.created_at) {
          throw error;
        }
        // No conflict turn ran (sending it is the last step): a rebase left in progress is aborted,
        // so the branch holds the part's commit as it was, and Retry runs MR preparation again.
        await this.#locks.gitLocked(workspaceName, () => abortRebase(cwd)).catch((abortError: unknown) => console.error(abortError));
        // from: preparing_mr (the move)
        current = await this.#store.transition({ ...latest, mr_conflict_turn: false }, 'needs_human', 'move', failure);
      }
      return { state: current.state, iteration: current.iteration, branch: current.branch };
    });
  }

  // The work of mark_clean, also run for a clean verdict of the review. Only under the lock. With beforeGuard (an Accept over a
  // ledger stop), what the Accept settles is written once the marked paths, the worktree and the turn are checked, just before the
  // guard, and stays whatever follows. With onAccepted (acceptGate, which checked the state), the user's Accept is recorded by it once
  // every check has passed, before the job moves on: the gate override, or the Skip.
  // With retry (sf retry, which passes the clean path's accepted paths), the state is checkRetryMr's; the Implementer is told the previous error only when an MR text turn ran.
  async prepareMr(job: Job, sensitive: string[], options: { beforeGuard?: () => Promise<void>; onAccepted?: () => Promise<void>; retry?: boolean; note?: import('../decision-records.js').DecisionNote } = {}): Promise<{ state: JobState; iteration: number; branch: string }> {
    const { workspace: workspaceName, ticket } = job;
    const { onAccepted } = options;
    // Whether the MR text turn is told the previous error: an earlier MR text turn ran.
    let afterTextTurn: boolean;
    if (options.retry === true) {
      this.checkRetryMr(job);
      afterTextTurn = job.mr_attempts > 0;
    } else {
      afterTextTurn = this.checkPrepareMr(job, onAccepted !== undefined);
    }
    const unacknowledged = markedGroups(await this.#peers.reviews.unaccepted(job, sensitive));
    if (unacknowledged.length > 0) {
      const lines = unacknowledged.map((group) => `${group.label.charAt(0).toUpperCase()}${group.label.slice(1)} in the reviewed iteration: ${group.paths.join(', ')}.`);
      throw new FactoryError('sensitive_unacknowledged', `${lines.join(' ')} Each must be named in the accepted sensitive paths with the reason it is needed; otherwise it is a fix item.`);
    }
    if (job.worktree === null || !(await exists(job.worktree))) {
      throw new FactoryError('worktree_missing', `The worktree of ${workspaceName}/${ticket} is missing; sf reset the ticket and start again.`);
    }
    const key = `${workspaceName}/${ticket}`;
    const live = this.#sessions.live.get(key);
    if (live?.session.busy === true) {
      throw new FactoryError('turn_running', 'A turn of the Implementer is running; wait for it to end.');
    }
    // A Fix of this iteration saved and not applied goes first, before the guard, the gate and any check: the guard reads its next iteration.
    if (await this.#stagedChecksFix(job, true)) {
      const fixing = await this.#store.job(workspaceName, ticket);
      return { state: fixing.state, iteration: fixing.iteration, branch: fixing.branch };
    }
    const workspace = live?.workspace ?? (await this.#settings.resolve(workspaceName));
    const cwd = job.worktree;
    // A rebase left in progress when sf serve restarted during a conflict turn: aborted before the guard reads the worktree, so it sees the change and not the target's files.
    await this.#locks.gitLocked(workspaceName, () => abortRebase(cwd));
    await options.beforeGuard?.();
    const guarded = await this.#guardChange(job, workspace, cwd);
    if (guarded !== undefined) {
      return guarded;
    }
    const target = await this.#locks.gitLocked(workspaceName, async () => {
      // A rebase left in progress when sf serve restarted during a conflict turn.
      await abortRebase(cwd);
      // No turn while the user's checkout holds the branch.
      await checkBranchFree(workspace.workCheckout, cwd, job.branch, ticket);
      return this.#target(job, workspace.workCheckout);
    });
    await onAccepted?.();
    const attempts = job.mr_attempts;
    const attempt = attempts + 1;
    // A part records the prepared commit its change now sits on, null once it is on its base.
    const onPart = job.builds_on !== null ? { builds_on_commit: target.onPart ? target.commit : null } : {};
    // from: awaiting_review, or needs_human: the retry and Accept or Skip (checkPrepareMr, checkAcceptGate), the Retry (checkRetryMr)
    // A workflow job's gate (workflow-dispatch-steps.ts): Clean settled, MR preparation's children begun.
    const gated = await this.#settings.steps?.gate(job, 'prepare', { status: 'pass' }, { expect: ['tests', 'e2e', 'mr_text'] });
    if (gated?.go === false) {
      const stopped = await this.#store.job(workspaceName, ticket);
      return { state: stopped.state, iteration: stopped.iteration, branch: stopped.branch };
    }
    await planLaunch(job, 'mr_prep', attempt, gated?.fresh ?? null); // in a continuation's journal, staged before its state change
    const next = await this.#peers.start.syncTask(workspace, await this.#store.transition({ ...job, target_commit: target.commit, mr_attempts: attempt, mr_conflict_turn: false, ...onPart }, 'preparing_mr', 'prepare_mr', undefined, undefined, { ...options.note, by: options.retry === true ? { command: 'retry', actor: 'unknown' } : onAccepted !== undefined ? { command: 'accept', actor: 'user' } : options.note?.by ?? 'rule' }));
    // A stop of the test, e2e or capture step ran no MR text turn, and the last review's did not fault the text: the next turn is not told its error.
    const previousError = afterTextTurn && ![...TEST_CODES, ...E2E_CODES, 'last_review_failed', DASHBOARD_SCREENSHOTS_MISSING, FLOOR_UNMET].includes(job.error?.code ?? '') ? job.error?.message : undefined;
    const turn: MrTurn = { targetRef: target.ref, targetCommit: target.commit, attempt, previousError };
    // The workspace's test and e2e commands as the registry holds them now (when it cannot be read, as in hand): their runs come
    // first, outside the lock, the test command's then the e2e command's, each unless this iteration passed or was accepted;
    // then a fresh capture of a dashboard change, then the MR text turn.
    const commands = await this.#settings.resolve(workspaceName).catch(() => workspace);
    // A workflow Retry's check runs again, fresh (the gate's fresh: its record not taken as settled, no earlier pass taken over).
    // In a continuation's journal the launch mr_prep, bound to its destination or this attempt and a Retry's check.
    await journaledLaunch(next, 'mr_prep', attempt, gated?.fresh ?? null, () => continueCommandChecks(this.#tests, this.#e2e, next, workspace, commands, {
      attempts, passed: (job, at) => this.#screens.continue(job, at, false, (shown, from) => this.#mrText.launch(shown, from, turn)), ...(gated?.fresh !== undefined ? { retried: gated.fresh } : {}),
    }));
    return { state: next.state, iteration: next.iteration, branch: next.branch };
  }

  // A Fix saved at the job's iteration and not applied (a stop came between its file and its turn),
  // a Tests or E2E Fix above all, starts its turn as saved before MR preparation's guard and checks
  // run, so no later pass goes past it (TurnsPart.resumeFix); whether it did. Only under the lock.
  // In a continuation's journal (prepareMr) the branch staged_fix is saved first; a replay that saved another skips it.
  async #stagedChecksFix(job: Job, journal = false): Promise<boolean> {
    if (journal && ![undefined, 'staged_fix'].includes(await savedChoice(job, 'prepare'))) return false;
    if (journal && (await hasStagedFix(this.#store.jobs, job))) await journaledChoice(job, 'prepare', () => 'staged_fix');
    return (await this.#peers.turns.resumeFix?.(job)) === true;
  }

  // The replay of MR preparation whose runner ended during a check, the dashboard capture or the MR
  // text turn (a workflow job's pickup, workflow-dispatch-recovery.ts): its steps from the first not
  // settled, as prepareMr runs them, on the target it resolved; the iteration's complete published
  // capture used as it is, but one older than captureSince (the start of the cut-off preparation's or
  // capture's attempt): the capture then runs afresh; retried: a workflow Retry's check whose new
  // result is not bound yet (retriedCheck), run again, fresh. Only under the lock, in the runner.
  async replayPreparation(job: Job, captureSince?: string, retried?: 'tests' | 'e2e'): Promise<void> {
    const workspace = await this.#settings.resolve(job.workspace);
    const turn: MrTurn = { targetRef: targetBranch(job), targetCommit: job.target_commit!, attempt: job.mr_attempts, previousError: undefined };
    if (await this.#stagedChecksFix(job)) {
      return;
    }
    const reuse = captureSince === undefined || (await capturedSince(this.#store.jobs, job, workspace, captureSince));
    await continueCommandChecks(this.#tests, this.#e2e, job, workspace, workspace, {
      attempts: job.mr_attempts, passed: (current, at) => this.#screens.continue(current, at, reuse, (shown, from) => this.#mrText.launch(shown, from, turn)), ...(retried !== undefined ? { retried } : {}),
    });
  }

  // The target of MR preparation, under the workspace's Git lock: for a job that builds on a ticket
  // not merged yet, that ticket's current prepared commit (builds_on_not_ready when it has none: it
  // is being changed); otherwise targetBranch on origin. onPart: the target is that ticket's
  // prepared commit.
  async #target(job: Job, checkout: string): Promise<{ ref: string; commit: string; onPart: boolean }> {
    // A recovered pushed branch is prepared against the base it merged, never a newer one: its Clean commit goes on that merge, not rebased.
    if (job.landing_recovery !== undefined) {
      return { ref: targetBranch(job), commit: job.landing_recovery.base_sha, onPart: false };
    }
    const buildsOn = job.builds_on;
    if (buildsOn !== null) {
      const point = await buildsOnPoint(this.#store.jobs, job.workspace, checkout, buildsOn);
      if (point === undefined) {
        throw notReadyAtPreparation(job.ticket, buildsOn);
      }
      if (point !== 'merged') {
        return { ...(await buildsOnTarget(checkout, point)), onPart: true };
      }
    }
    return { ...(await resolveTarget(checkout, targetBranch(job))), onPart: false };
  }

  // The terms of a check of the guard: the secrets, and the names of the user's other
  // workspaces when the workspace is guarded as the registry holds it now (when it cannot be read,
  // as in hand), and that guarded.
  async #guardTerms(workspace: Workspace): Promise<{ terms: GuardTerm[]; guarded: boolean }> {
    const guarded = (await this.#settings.resolve(workspace.name).catch(() => workspace)).guard === true;
    return { terms: (await checkTerms({ workspace, guarded, configDir: configDir(), stateDir: this.#settings.config.stateDir, envFile: envFilePath() })).terms, guarded };
  }

  // The guard's check of the change at Clean: the worktree's change as the factory would
  // commit it. Hits are a Guard fix (the usual iteration and its reviews) until GUARD_MAX_FIXES were
  // written, then a stop; undefined when nothing was found. Before the Accept is recorded.
  // In a continuation's journal the branch is saved before its writes with the scan it was chosen on (journaledGuard);
  // a replay applies the saved branch and scan and scans nothing again.
  async #guardChange(job: Job, workspace: Workspace, cwd: string): Promise<{ state: JobState; iteration: number; branch: string } | undefined> {
    const { choice: branch, inputs } = await journaledGuard(job, async () => {
      let terms: GuardTerm[] = [], guarded: boolean | null = null, hits: GuardHit[] = [], failed: { code: string; message: string } | null = null;
      try {
        ({ terms, guarded } = await this.#guardTerms(workspace));
        hits = (await scanChange(cwd, job.base_commit!, await worktreeTree(cwd, job.base_commit!), terms)).map((hit) => withheldHit(hit, terms));
      } catch (error) {
        if (!isGuardError(error)) throw error;
        failed = { code: error.code, message: error.message };
      }
      // Counted on the original headings of the job's applied Fixes, pointers the Task dropped included (src/fix-history.ts).
      const fixes = failed === null && hits.length > 0 ? guardFixCount(await appliedFixHeadings(this.#store.jobs, job, await readTask(workspace, job.ticket))) : 0;
      return { choice: failed !== null ? 'guard_stop' : hits.length === 0 ? 'prepare' : fixes < GUARD_MAX_FIXES ? 'guard_fix' : 'guard_stop', inputs: { hits, failed, fixes, guarded } };
    });
    if (inputs === undefined || branch === 'prepare') return undefined; // a replay of a staged Fix's branch has no guard step
    const { hits, failed, fixes, guarded } = inputs;
    const stop = async (code: string, message: string): Promise<{ state: JobState; iteration: number; branch: string }> => {
      // from: awaiting_review, needs_human (checkPrepareMr, checkRetryMr)
      const next = await this.#store.transition(job, 'needs_human', 'fix', { code, message }, undefined, { by: 'rule', ...(guarded === null ? {} : { workspace: { ...workspace, guard: guarded } }) });
      return { state: next.state, iteration: next.iteration, branch: next.branch };
    };
    if (failed !== null) return stop(failed.code, failed.message);
    if (branch === 'guard_fix') {
      const { iteration } = await this.#peers.turns.fix(job, guardFixContent(hits, []), { title: 'Guard', fromStop: job.state === 'needs_human' }, { by: 'rule', workspace: { ...workspace, guard: guarded === true } });
      return { state: 'working', iteration, branch: job.branch };
    }
    const message = `The guard found text that must not be published in this repository, after ${fixes} Guard fixes: ${guardMessage(hits, [])}. Remove it (sf say, or by hand and sf say), or drop a false positive with a "!" line in guard-terms.txt and sf retry. See the matches with: sf guard ${job.workspace} --worktree ${job.ticket}`;
    return stop('guard_hit', message.slice(0, MAX_GUARD_MESSAGE));
  }

  // The terms of the push check: the workspace as approve resolved it, just before.
  async #pushTerms(workspace: Workspace): Promise<GuardTerm[]> {
    return (await checkTerms({ workspace, guarded: workspace.guard === true, configDir: configDir(), stateDir: this.#settings.config.stateDir, envFile: envFilePath() })).terms;
  }

  // The guard's check before a push or a merge request the factory makes: with commit, the commits the push
  // of it to origin publishes, and in a guarded workspace no LFS file (guard_failed); always the branch name
  // and the job's MR text. A hit refuses with guard_hit, naming the places only; nothing is pushed and the job is not changed.
  async #checkGuard(job: Job, workspace: Workspace, commit: string | undefined): Promise<void> {
    const checkout = workspace.workCheckout;
    const terms = await this.#pushTerms(workspace);
    const hits: GuardHit[] = [];
    if (commit !== undefined) {
      await (workspace.guard === true ? refuseGuardedLfs(checkout, job.base, commit) : undefined);
      hits.push(...(await scanCommits(checkout, await commitsToCheck(checkout, { rev: commit, remote: 'origin', history: false }), terms)));
    }
    hits.push(...scanBranch(job.branch, terms));
    const text = await this.#store.jobs.readMrText(job.workspace, job.ticket);
    if (text !== undefined) {
      hits.push(...scanMrText(text, terms));
    }
    if (hits.length === 0) {
      return;
    }
    const key = `${job.workspace}/${job.ticket}`;
    const message = commit !== undefined
      ? `The guard refused the push of ${key}: ${guardMessage(hits, terms)}. See the matches with: sf guard ${job.workspace} ${commit.slice(0, 12)} --mr ${job.ticket}`
      : `The guard refused the merge request of ${key}: ${guardMessage(hits, terms)}. See the matches with: sf guard ${job.workspace} --mr ${job.ticket}`;
    throw new FactoryError('guard_hit', message.slice(0, MAX_GUARD_MESSAGE));
  }

  // The user's approve: the branch the factory prepared at Clean is pushed. Nothing is committed
  // or rebased here; a tip that moved since is refused unless asIs. With delivery (pushEffect), the
  // push is its attempt, and a job that is no longer the one it began on is refused (#checkOrigin).
  approve(workspaceName: string, ticket: string, asIs = false, delivery?: PushDelivery): Promise<MrOutcome> {
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      // Refused at once in a state approve does not take; checked again once the runner has ended.
      this.#checkApprovable(await this.#store.job(workspaceName, ticket), 'approve');
      await checkLandingFence(this.#settings.config.stateDir, workspaceName, ticket);
      await this.settled(workspaceName, ticket);
      const job = await this.#store.job(workspaceName, ticket);
      this.#checkOrigin(job, delivery);
      this.#checkApprovable(job, 'approve');
      return this.#approve(job, await this.#settings.resolve(workspaceName), asIs, undefined, delivery?.attempt);
    });
  }

  // A push of a delivery's attempt only on the job and the iteration it began on (invalid_state).
  #checkOrigin(job: Job, delivery: PushDelivery | undefined): void {
    if (delivery !== undefined && (job.created_at !== delivery.job.created_at || job.iteration !== delivery.job.iteration)) {
      throw new FactoryError('invalid_state', `The push of ${job.workspace}/${job.ticket} was asked for iteration ${delivery.job.iteration} of the job created at ${delivery.job.created_at}; the job is now iteration ${job.iteration} of ${job.created_at}.`);
    }
  }

  // The push writes a job no runner may write at the same time: the job's runner has ended (it
  // exits once the job waits for the user) and no request (sf say, a fix) waits for one;
  // runner_active otherwise. Only under the lock, under which every request is queued.
  async settled(workspaceName: string, ticket: string): Promise<void> {
    if (!(await this.#runner.serveRunners().settled(workspaceName, ticket))) {
      throw new FactoryError('runner_active', `The runner of ${workspaceName}/${ticket} is running a request (sf say or a fix); wait for the job to wait for you again.`);
    }
  }

  // The job's prepared branch can be pushed: ready_for_human_review, handed_over, or
  // needs_human after a push that failed (the worktree is kept until the push).
  #approvable(job: Job): boolean {
    return job.state === 'ready_for_human_review' || job.state === 'handed_over' || (job.state === 'needs_human' && job.prepared_commit !== null);
  }

  #checkApprovable(job: Job, command: string): void {
    // A cut-off step of the hand-over is repaired first.
    if (job.handover !== undefined && job.handover.step !== null) {
      throw cutOffError(job, job.handover.step);
    }
    if (!this.#approvable(job)) {
      throw new FactoryError('invalid_state', `${command} needs ready_for_human_review (the branch prepared at Clean); the job is ${job.state}.`);
    }
  }

  // Refuses the push of a job that builds on a ticket not merged yet (builds_on_not_merged), or whose change still
  // sits on that ticket's prepared commit once it is merged (builds_on_not_moved: the move onto the base comes first).
  async #checkBuildsOnMerged(job: Job, checkout: string): Promise<void> {
    const buildsOn = job.builds_on;
    const refusal = buildsOn === null ? undefined : !(await ticketMerged(this.#store.jobs, { workspace: job.workspace, ticket: buildsOn }, checkout)) ? notMerged(job.ticket, buildsOn) : sitsOnPart(job) ? notMoved(job.ticket, buildsOn, job.base) : undefined;
    if (refusal !== undefined) {
      throw refusal;
    }
  }

  // The push of approve. With open (sf mr create from ready_for_human_review), the merge request
  // is opened after the push and before the job moves to pushed, so the one notification carries
  // its link; a merge request that fails to open leaves the job pushed, with the failure in the
  // outcome. A job that builds on a ticket not merged yet is refused (builds_on_not_merged): nothing
  // of it is pushed before that ticket is merged, nor before the job is moved onto the base (builds_on_not_moved);
  // a continuing job, only while its merge request is open (continues_no_open_mr). The send is one
  // push attempt: supplied (pushEffect), else opened just before it. Only under the lock.
  async #approve(job: Job, workspace: Workspace, asIs: boolean, open?: { forge: Forge; content: MrContent }, supplied?: DeliveryAttempt, landingId?: string): Promise<MrOutcome> {
    const { workspace: workspaceName, ticket } = job;
    const checkout = workspace.workCheckout;
    await this.#checkBuildsOnMerged(job, checkout);
    const tipResult = await runGit(checkout, ['rev-parse', '--verify', '--quiet', `refs/heads/${job.branch}`]);
    const tip = tipResult.stdout.toString('utf8').trim();
    if (tipResult.code !== 0 || tip === '') {
      throw new FactoryError('branch_missing', `The branch ${job.branch} no longer exists in the checkout.`);
    }
    const plan = job.state === 'handed_over' ? await this.#handedOverPush(job, checkout, tip) : { commit: tip, source: undefined, message: undefined };
    // Full object IDs only, on every explicit Approve and Create MR, before anything is sent.
    checkPushOids(job, plan.commit);
    if (job.state !== 'handed_over' && tip !== job.prepared_commit && !asIs) {
      throw new FactoryError('branch_changed', `The tip of ${job.branch} is ${tip.slice(0, 12)}, not the prepared ${(job.prepared_commit ?? '').slice(0, 12)}: it was edited by hand. Approve with --as-is to push it as it is.`);
    }
    // The MR text the push and the merge request carry; a handed-over branch the user
    // pushes with their own commits carries theirs.
    if (!(job.state === 'handed_over' && plan.source === undefined)) {
      await this.#checkMrText(job, workspace, checkout, job.state === 'handed_over' ? job.handover!.saved : job.prepared_commit);
    }
    // The guard on every push the factory makes, --as-is included.
    await this.#checkGuard(job, workspace, plan.commit);
    await checkContinuesOpen(job, async () => open?.forge ?? this.#forge(job, workspace));
    // A recovered pushed branch: its one Clean commit, the same open merge request and origin's branch checked before the plain push.
    await checkRecoveryPush({ forge: async () => open?.forge ?? this.#forge(job, workspace), gitLocked: (work) => this.#locks.gitLocked(workspaceName, work) }, job, checkout, plan.commit);
    // The commit the guard checked is what is pushed, so a branch that moved on since is not
    // published unchecked; a handed-over job's saved commit is pushed through its saved ref. Every
    // refusal above records nothing: the push attempt (one opened just before the send, unless the
    // caller supplied its own) is recorded only once the send began, its observed outcome before
    // anything else (the merge request on the host included).
    let attempt = supplied;
    let sending = false;
    let pushFailure: Awaited<ReturnType<typeof pushBranch>>;
    try {
      pushFailure = await this.#locks.gitLocked(workspaceName, () => {
        attempt ??= openAttempt();
        sending = true;
        return pushBranch(checkout, pushedBranch(job), job.base, plan.source ?? plan.commit);
      });
    } catch (error) {
      if (sending && attempt !== undefined) {
        await settleDelivery(this.#store.jobs, job, 'push', attempt, { status: 'fail', reason: 'push failed' });
      }
      throw error;
    }
    await settleDelivery(this.#store.jobs, job, 'push', attempt!, pushOutcome(pushFailure));
    if (pushFailure !== undefined) {
      if (job.state === 'handed_over') {
        // The checkout, the record, the saved ref and the config stay; Approve can be retried.
        const kept: Job = { ...job, error: pushFailure };
        await this.#store.jobs.write(kept);
        this.#notice.announce(kept, []);
        return { state: kept.state, branch: kept.branch, error: pushFailure };
      }
      // from: ready_for_human_review, needs_human (#approvable; handed_over keeps its state above)
      const next = await this.#store.transition(job, 'needs_human', 'push', pushFailure);
      return { state: next.state, branch: next.branch, error: pushFailure };
    }
    let message = plan.message;
    let after: Job = job;
    if (job.state === 'handed_over') {
      const handover = job.handover!;
      if (plan.source !== undefined) {
        const changed = await this.#locks.gitLocked(workspaceName, () => settleAfterPush(checkout, handover));
        message = `Pushed the factory's commit ${handover.saved.slice(0, 12)}.${changed !== undefined && changed > 0 ? ` Your uncommitted changes (${changed} files) were not pushed.` : ''}`;
      }
      after = await this.#peers.handover.leaveCheckout(job, workspace, true);
    } else if (job.worktree !== null) {
      // The worktree stays until the push; a failure keeps its path for the next action.
      const worktree = job.worktree;
      const failure = await this.#locks.gitLocked(workspaceName, () => removeWorktree(checkout, worktree));
      if (failure === undefined) {
        after = { ...job, worktree: null };
      } else {
        await this.#peers.handover.handoverNote(job, `The worktree could not be removed after the push: ${failure}`);
      }
    }
    const mrText = (await this.#store.jobs.readMrText(workspaceName, ticket)) ?? '';
    const { title } = mrMessage(mrText);
    const url = await originUrl(checkout);
    const link = url === undefined ? undefined : mergeRequestLink(url, job.base, pushedBranch(job));
    let opened: (JobMr & { reused: boolean }) | undefined;
    let failure: { code: string; message: string } | undefined;
    if (open !== undefined) {
      try {
        opened = await this.#openMr(job, open.forge, open.content);
      } catch (error) {
        failure = mrFailure(error);
      }
    }
    const mr = opened === undefined ? job.mr : { host: opened.host, number: opened.number, url: opened.url, state: opened.state };
    const lines = [title, ...(opened !== undefined ? [`Merge request #${opened.number}: ${opened.url}`] : link !== undefined ? [link] : [])];
    // from: ready_for_human_review, handed_over, needs_human (#approvable)
    const { landing_recovery: _recovered, ...settled } = after; // a recovery's record goes with its push
    const pushed = await this.#store.transition({ ...settled, prepared_commit: plan.commit, mr }, 'pushed', 'push', undefined, lines, landingId === undefined ? undefined : { by: 'rule', note: 'auto_land: push' }); // the landing's push: by rule
    if (opened !== undefined) {
      await this.#mrEvent(pushed, opened.reused ? 'reused' : 'created', landingId);
    }
    await endSession(this.#sessions.live, `${workspaceName}/${ticket}`);
    console.log(`${job.workspace}/${job.ticket}: pushed ${pushedBranch(job)}\n  ${title}${link !== undefined ? `\n  ${link}` : ''}`);
    return {
      state: pushed.state, branch: pushed.branch, ...(title !== '' ? { title } : {}), ...(link !== undefined ? { link } : {}),
      ...(opened !== undefined ? { mr: opened } : {}), ...(failure !== undefined ? { error: failure } : {}), ...(message !== undefined ? { message } : {}),
    };
  }

  // What Approve pushes of a handed-over job, from the branch's tip T in the checkout: the
  // saved commit when the user did not commit (T is B), the user's commits when they descend from
  // B, else branch_changed.
  async #handedOverPush(job: Job, checkout: string, tip: string): Promise<{ commit: string; source: string | undefined; message: string | undefined }> {
    const handover = this.#peers.handover.checkHandedOverJob(job, 'approve');
    if (tip === handover.base) {
      return { commit: handover.saved, source: savedRef(job.ticket), message: undefined };
    }
    if (await isAncestor(checkout, handover.base, tip)) {
      return { commit: tip, source: undefined, message: `Pushed your commit ${tip.slice(0, 12)} (${await subjectOf(checkout, tip)}).` };
    }
    throw new FactoryError('branch_changed', `The tip of ${job.branch} does not descend from the job's base ${handover.base.slice(0, 12)}; push it yourself or take it back.`);
  }

  // The MR text as the merge request's title and body: the same message as the job's commit (mrMessage).
  async mrContent(job: Job): Promise<MrContent> {
    const text = await this.#store.jobs.readMrText(job.workspace, job.ticket);
    if (text === undefined || text.trim() === '') {
      throw new FactoryError('mr_text_missing', `The job ${job.workspace}/${job.ticket} has no MR text to open a merge request with.`);
    }
    return mrMessage(text);
  }

  // The Forge of the job's workspace (its checkout's origin); refused when the job's merge request
  // is on another host than the origin now is.
  async #forge(job: Job, workspace?: Workspace): Promise<Forge> {
    const checkout = (workspace ?? (await this.#settings.resolve(job.workspace))).workCheckout;
    const forge = forgeFor(await originUrl(checkout), this.#settings.config.forge);
    if (job.mr !== null && job.mr.host !== forge.kind) {
      throw new FactoryError('mr_host_changed', `The merge request #${job.mr.number} is on ${job.mr.host}, but the checkout's origin is now on ${forge.kind}.`);
    }
    return forge;
  }

  async #openMr(job: Job, forge: Forge, content: MrContent): Promise<JobMr & { reused: boolean }> {
    const opened = await forge.open({ branch: pushedBranch(job), base: job.base, title: content.title, body: content.body });
    return { host: forge.kind, number: opened.number, url: opened.url, state: opened.state, reused: opened.reused };
  }

  #mrEvent(job: Job, action: MrAction, landingId?: string): Promise<void> { // landingId: the automatic landing's, marked on the event (landingStore)
    return writeMrEvent(landingId === undefined ? this.#store : landingStore(this.#store, landingId), job, action);
  }

  // sf mr create: opens the merge request of a pushed job on the Git host, or reuses the
  // one already open for the branch; from ready_for_human_review it is approve (the push) and then
  // the merge request, in one action. The host and its token are checked before anything is pushed.
  // With delivery (pushEffect), the combined push is its attempt (the host-only create pushes nothing
  // and records nothing), and a job that is no longer the one it began on is refused.
  createMergeRequest(workspaceName: string, ticket: string, delivery?: PushDelivery, landingId?: string): Promise<MrOutcome> {
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      // On a ticket the automatic landing owns, its own only (landingId; landing_in_progress otherwise).
      await checkLandingFence(this.#settings.config.stateDir, workspaceName, ticket, landingId);
      // A job that approve would push: its runner has ended first.
      if (this.#approvable(await this.#store.job(workspaceName, ticket))) {
        await this.settled(workspaceName, ticket);
      }
      const job = await this.#store.job(workspaceName, ticket);
      this.#checkOrigin(job, delivery);
      const combined = this.#approvable(job);
      if (combined) {
        this.#checkApprovable(job, 'sf mr create');
      }
      if (!(job.state === 'pushed' || combined)) {
        throw new FactoryError('invalid_state', `sf mr create needs pushed, or ready_for_human_review (approve, then the merge request); the job is ${job.state}.`);
      }
      if (job.mr?.state === 'merged') {
        throw new FactoryError('invalid_state', `The merge request #${job.mr.number} of ${workspaceName}/${ticket} is already merged.`);
      }
      const workspace = await this.#settings.resolve(workspaceName);
      if (combined) {
        await this.#checkBuildsOnMerged(job, workspace.workCheckout);
      }
      const forge = await this.#forge(job, workspace);
      const content = await this.mrContent(job);
      if (combined) {
        return this.#approve(job, workspace, false, { forge, content }, delivery?.attempt, landingId);
      }
      await this.#checkGuard(job, workspace, undefined);
      const opened = await this.#openMr(job, forge, content);
      const next: Job = { ...job, mr: { host: opened.host, number: opened.number, url: opened.url, state: opened.state } };
      await this.#store.jobs.write(next);
      await this.#mrEvent(next, opened.reused ? 'reused' : 'created', landingId);
      this.#notice.announce(next, [content.title, `Merge request #${opened.number}: ${opened.url}`]);
      return { state: next.state, branch: next.branch, title: content.title, mr: opened };
    });
  }

  // The Merge request screen: the job's MR text as mrMessage reads mr.md, the factory's
  // (mr-factory.md, or the same without one), whether and when the user edited it, the branch and
  // the base and whether each can change, every problem of the saved text, the state of the screen
  // (editable, or why not), the target (the workspace's Git host and the repository of its origin),
  // the rules the page checks with, the message of the commit the push would carry, and the
  // factory's notes for the user (src/mr-notes.ts), never part of the text. Undefined without mr.md.
  // No network call: the origin is checked only at Save.
  async mergeRequestView(workspaceName: string, ticket: string): Promise<MrView | undefined> {
    const job = await this.#store.job(workspaceName, ticket);
    const text = await this.#store.jobs.readMrText(workspaceName, ticket);
    if (text === undefined) {
      return undefined;
    }
    const factoryText = await this.#store.jobs.readMrFactoryText(workspaceName, ticket);
    const message = mrMessage(text);
    const factory = factoryText === undefined ? message : mrMessage(factoryText);
    const edited = editedText(factoryText, text);
    const events = await this.#mrEvents(job);
    const editable = this.#mrEditable(job);
    const pushed = job.state === 'pushed';
    // From the job only (not pushed, not handed over, no merge request); the screen's own state
    // (editable) is separate, and the page disables the fields while it is read-only.
    const fixed = pushed || job.mr !== null ? 'pushed' : job.state === 'handed_over' ? 'handed_over' : undefined;
    let readonly: string | null = null;
    if (pushed) {
      readonly = `${events.pushed_at !== null ? `Pushed at ${hhmm(events.pushed_at)}. ` : ''}${MR_READONLY.pushed}`;
    } else if (!editable) {
      readonly = job.state === 'handed_over' ? MR_READONLY.handed_over : MR_READONLY.other;
    }
    let checkout: string | undefined;
    try {
      checkout = (await this.#settings.resolve(workspaceName)).workCheckout;
    } catch (error) {
      if (!(error instanceof FactoryError)) {
        throw error;
      }
    }
    const sha = job.state === 'handed_over' ? job.handover?.saved ?? null : job.prepared_commit;
    const commit = checkout === undefined || sha === null ? undefined : await commitMessage(checkout, sha);
    const url = checkout === undefined ? undefined : await originUrl(checkout);
    return {
      title: message.title, body: message.body, factory, edited,
      edited_at: edited ? events.saved_at : null,
      factory_new_at: events.factory_new_at,
      branch: job.branch, base: job.base,
      branch_editable: fixed === undefined, branch_reason: fixed === undefined ? null : FIELD_FIXED[fixed],
      base_editable: fixed === undefined, base_reason: fixed === undefined ? null : FIELD_FIXED[fixed],
      problems: await this.#shownProblems(job, message),
      pushed, pushed_at: events.pushed_at, editable, readonly_reason: readonly,
      target: { host: (await this.mergeRequestHost(workspaceName)).host, repository: (url === undefined ? undefined : parseOrigin(url)?.path) ?? null },
      rules: {
        commit_types: [...COMMIT_TYPES], max_header_chars: MAX_HEADER_CHARS, required_headings: [...MR_REQUIRED_HEADINGS],
        manual_claim: { source: MANUAL_CLAIM.source, flags: MANUAL_CLAIM.flags },
      },
      commit: commit ?? null,
      commit_differs: commit !== undefined && !sameMessage(commit, message),
      notes: await mrNotes(this.#store.jobs, job),
    };
  }

  // The problems the Merge request screen lists: found on the text as it is, and quoted
  // from it with the guard's terms masked first (a quote is cut, which would cut a secret out of
  // its match). When the masked text gives other problems, or the terms cannot be read, a problem
  // that quotes the text says only which field fails.
  async #shownProblems(job: Job, message: MrContent): Promise<MrView['problems']> {
    const problems = mrProblems(job.ticket, message, job.branch, job.base);
    if (problems.length === 0) {
      return problems;
    }
    let terms: GuardTerm[] | undefined;
    try {
      terms = await this.#pushTerms(await this.#settings.resolve(job.workspace));
    } catch (error) {
      if (!(error instanceof FactoryError)) {
        throw error;
      }
    }
    const masked = terms === undefined ? undefined : mrProblems(job.ticket, { title: maskTerms(message.title, terms), body: maskTerms(message.body, terms) }, job.branch, job.base);
    if (terms !== undefined && masked !== undefined && masked.length === problems.length && masked.every((problem, index) => problem.field === problems[index]!.field)) {
      return masked.map((problem) => ({ field: problem.field, message: maskTerms(problem.message, terms) }));
    }
    return problems.map((problem) => (problem.message.includes('"') ? { field: problem.field, message: `The ${problem.field} does not pass the rules.` } : problem));
  }

  // From the job's events: the last save that is not undone by a reset after it, the
  // last factory_new after the last save or reset, and the last change to pushed.
  async #mrEvents(job: Job): Promise<{ saved_at: string | null; factory_new_at: string | null; pushed_at: string | null }> {
    const found = { saved_at: null as string | null, factory_new_at: null as string | null, pushed_at: null as string | null };
    let stream;
    try {
      stream = createReadStream(this.#store.jobs.eventsPath(job.workspace, job.ticket), { encoding: 'utf8' });
      for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
        if (!line.includes('"mr_edited"') && !line.includes('"pushed"')) {
          continue;
        }
        let record: Record<string, unknown>;
        try {
          record = JSON.parse(line) as Record<string, unknown>;
        } catch { // not a JSON line: skipped
          continue;
        }
        const ts = typeof record.ts === 'string' ? record.ts : null;
        if (record.type === 'mr_edited') {
          if (record.action === 'factory_new') {
            found.factory_new_at = ts;
          } else {
            found.saved_at = record.action === 'saved' ? ts : null;
            found.factory_new_at = null;
          }
        } else if (typeof record.state === 'object' && record.state !== null && (record.state as { to?: unknown }).to === 'pushed') {
          found.pushed_at = ts;
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    } finally {
      stream?.destroy();
    }
    return found;
  }

  // The MR text can be edited: ready_for_human_review, or needs_human after a push that
  // failed or was refused (the prepared commit and its worktree are kept until the push).
  #mrEditable(job: Job): boolean {
    return job.state === 'ready_for_human_review' || (job.state === 'needs_human' && job.prepared_commit !== null && MR_PUSH_CODES.includes(job.error?.code ?? ''));
  }

  // Refuses (invalid_state) a Save or Reset in a state that does not take it, or while a step of the
  // hand-over is cut off.
  #checkMrEditable(job: Job, command: string): void {
    if (job.handover !== undefined && job.handover.step !== null) {
      throw cutOffError(job, job.handover.step);
    }
    if (!this.#mrEditable(job)) {
      throw new FactoryError('invalid_state', `${command} needs ready_for_human_review, or needs_human after a failed push; the job is ${job.state}.`);
    }
  }

  // Save of the Merge request screen, as approve runs: refused at once in a state it
  // does not take, then once the runner has ended (runner_active while a request runs), checked
  // again. The text is composed as mr.md is written (messageText of mrMessage) and must pass
  // mrTextProblem as the factory's does; the branch and the base, when they change, are checked
  // (#checkRename, #checkBase); the prepared commit's message is rewritten when it differs. Every
  // check comes first: a refusal changes nothing. The first save keeps the factory's text as
  // mr-factory.md.
  saveMr(workspaceName: string, ticket: string, input: MrInput): Promise<MrSaved> {
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      this.#checkMrEditable(await this.#store.job(workspaceName, ticket), 'Save');
      await checkLandingFence(this.#settings.config.stateDir, workspaceName, ticket);
      await this.settled(workspaceName, ticket);
      const job = await this.#store.job(workspaceName, ticket);
      this.#checkMrEditable(job, 'Save');
      const current = await this.#store.jobs.readMrText(workspaceName, ticket);
      if (current === undefined) {
        throw new FactoryError('mr_text_missing', `The job ${workspaceName}/${ticket} has no MR text yet.`);
      }
      if (/[\r\n]/.test(input.title)) {
        throw new FactoryError('mr_text_invalid', 'The MR title must be one line.');
      }
      const message = mrMessage(messageText({ title: input.title, body: input.body }));
      const text = messageText(message);
      if (mrTextProblem(ticket, text) !== undefined) {
        // Masked before the problem cuts its quote: validity is the original text's.
        const terms = await this.#pushTerms(await this.#settings.resolve(workspaceName));
        throw new FactoryError('mr_text_invalid', maskTerms(`The MR text is invalid: ${maskedMrTextProblem(ticket, text, terms)!}.`, terms));
      }
      const saved = await this.#applyMr(job, message, input.branch ?? job.branch, input.base ?? job.base);
      if ((await this.#store.jobs.readMrFactoryText(workspaceName, ticket)) === undefined) {
        await this.#store.jobs.writeMrFactoryText(workspaceName, ticket, current);
      }
      await this.#store.jobs.writeMrText(workspaceName, ticket, text);
      return this.#mrApplied(saved, 'saved', job);
    });
  }

  // Reset to factory text: mr-factory.md back as mr.md (it stays), and the commit message
  // rewritten as a save does; branch and base stay. Refused when the text already is the factory's.
  resetMr(workspaceName: string, ticket: string): Promise<MrSaved> {
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      this.#checkMrEditable(await this.#store.job(workspaceName, ticket), 'Reset');
      await checkLandingFence(this.#settings.config.stateDir, workspaceName, ticket);
      await this.settled(workspaceName, ticket);
      const job = await this.#store.job(workspaceName, ticket);
      this.#checkMrEditable(job, 'Reset');
      const factory = await this.#store.jobs.readMrFactoryText(workspaceName, ticket);
      const current = await this.#store.jobs.readMrText(workspaceName, ticket);
      if (factory === undefined || !editedText(factory, current)) {
        throw new FactoryError('invalid_state', "The MR text is already the factory's.");
      }
      const saved = await this.#applyMr(job, mrMessage(factory), job.branch, job.base);
      await this.#store.jobs.writeMrText(workspaceName, ticket, factory);
      return this.#mrApplied(saved, 'reset', job);
    });
  }

  // The job record and the mr_edited event after a save or a reset.
  async #mrApplied(job: Job, action: 'saved' | 'reset', before: Job): Promise<MrSaved> {
    await this.#store.jobs.write(job);
    await this.#store.jobs.appendEvent(job.workspace, job.ticket, {
      ts: now(), iteration: job.iteration, type: 'mr_edited', action,
      ...(job.branch !== before.branch ? { branch: job.branch } : {}), ...(job.base !== before.base ? { base: job.base } : {}),
    });
    const edited = editedText(await this.#store.jobs.readMrFactoryText(job.workspace, job.ticket), await this.#store.jobs.readMrText(job.workspace, job.ticket));
    return { state: job.state, branch: job.branch, base: job.base, edited, prepared_commit: job.prepared_commit };
  }

  // Under the workspace's Git lock: the rename and the base change checked, the prepared commit
  // checked when its message must change (the worktree there, the branch's tip and the worktree's
  // HEAD the prepared commit); then the message rewritten and the branch renamed. A rename that
  // fails puts the prepared commit back (branch_locked): a refusal changes nothing. Returns the job
  // as it is to be written (not written here).
  async #applyMr(job: Job, message: MrContent, branch: string, base: string): Promise<Job> {
    const checkout = (await this.#settings.resolve(job.workspace)).workCheckout;
    return this.#locks.gitLocked(job.workspace, async () => {
      const renaming = branch !== job.branch;
      if (renaming) {
        await this.#checkRename(job, checkout, branch, base);
      }
      if (base !== job.base) {
        await this.#checkBase(job, checkout, branch, base);
      }
      const prepared = job.prepared_commit;
      const commit = prepared === null ? undefined : await commitMessage(checkout, prepared);
      const rewrite = prepared !== null && (commit === undefined || !sameMessage(commit, message));
      const worktree = job.worktree;
      if (rewrite) {
        if (worktree === null || !(await exists(worktree))) {
          throw new FactoryError('invalid_state', "The job's worktree is gone; the commit message cannot be changed.");
        }
        const tip = (await runGit(checkout, ['rev-parse', '--verify', '--quiet', `refs/heads/${job.branch}`])).stdout.toString('utf8').trim();
        const head = (await runGit(worktree, ['symbolic-ref', '-q', 'HEAD'])).stdout.toString('utf8').trim();
        if (tip !== prepared || head !== `refs/heads/${job.branch}`) {
          throw new FactoryError('branch_changed', `The tip of ${job.branch} is ${tip === '' ? 'missing' : tip.slice(0, 12)}, not the prepared ${prepared.slice(0, 12)}${head !== `refs/heads/${job.branch}` ? ", or the job's worktree is not on it" : ''}: it was edited by hand. The commit message cannot be changed; push it as it is or restart the job.`);
        }
      }
      // Applied: the message, then the rename.
      const next: Job = { ...job, prepared_commit: rewrite ? await rewriteMessage(worktree!, message) : prepared, base };
      if (!renaming) {
        return next;
      }
      const args = ['branch', '-m', job.branch, branch];
      const renamed = await runGit(checkout, args);
      if (renamed.code !== 0) {
        if (rewrite) {
          // The branch is still the worktree's HEAD: --soft moves it back, the index and files stay.
          await runGit(worktree!, ['reset', '-q', '--soft', prepared]);
        }
        throw new FactoryError('branch_locked', `The branch cannot be renamed to ${branch}: ${gitFailure(args, renamed)}.`);
      }
      return { ...next, branch };
    });
  }

  // A rename before the first push: the job not pushed, handed over or with a merge
  // request; a valid name that is neither protected nor the base, that exists neither in the
  // checkout nor on origin; the branch never pushed (not on origin) and checked out in no worktree
  // but the job's own, the user's checkout included. Otherwise branch_locked with the reason.
  async #checkRename(job: Job, checkout: string, branch: string, base: string): Promise<void> {
    const refuse = (why: string): FactoryError => new FactoryError('branch_locked', `The branch cannot be renamed to ${branch}: ${why}.`);
    if (job.state === 'pushed' || job.state === 'handed_over' || job.mr !== null) {
      throw refuse(`${job.branch} is fixed after the first push`);
    }
    if (!(await validBranchName(checkout, branch))) {
      throw refuse('it is not a valid branch name');
    }
    if (PROTECTED_BRANCHES.includes(branch) || branch === base) {
      throw refuse(`nothing is pushed to main, master or the base branch (${base}) directly`);
    }
    if ((await runGit(checkout, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).code === 0) {
      throw refuse('a branch of that name exists in the checkout');
    }
    const others: string[] = [];
    for (const path of await worktreesOn(checkout, job.branch)) {
      if (!(await samePath(path, job.worktree))) {
        others.push(path);
      }
    }
    if (others.length > 0) {
      throw refuse(`${job.branch} is checked out in ${others.join(', ')}`);
    }
    const onOrigin = await branchesOnOrigin(checkout, [job.branch, branch]);
    if (onOrigin.has(job.branch)) {
      throw refuse(`${job.branch} is already on origin; it is fixed after the first push`);
    }
    if (onOrigin.has(branch)) {
      throw refuse('a branch of that name exists on origin');
    }
  }

  // A base change before the push: the job's branch has never reached origin (a failed
  // push may have; git ls-remote), and the new base exists on origin and contains the commit the
  // change was rebased onto at Clean, so the merge request carries only the job's commit;
  // otherwise base_unrelated. The commit is not rebased.
  async #checkBase(job: Job, checkout: string, branch: string, base: string): Promise<void> {
    const unrelated = new FactoryError('base_unrelated', `The change was prepared on ${job.base}; restart the job with base ${base} instead.`);
    if (job.state === 'pushed' || job.state === 'handed_over' || job.mr !== null) {
      throw new FactoryError('base_unrelated', `The base is fixed after the push; ${job.branch} was pushed for ${job.base}.`);
    }
    if (base === branch || !(await validBranchName(checkout, base))) {
      throw new FactoryError('base_unrelated', `"${base}" cannot be the base of ${branch}.`);
    }
    if (job.target_commit === null) {
      throw unrelated;
    }
    // A push that failed may still have reached origin (the connection dropped after the remote took
    // the branch): the branch on origin means pushed, whatever the job's state says. An origin that
    // cannot be asked refuses too (branch_locked, "Could not check origin for <branch>: …").
    if ((await branchesOnOrigin(checkout, [job.branch])).has(job.branch)) {
      throw new FactoryError('base_unrelated', `The base is fixed after the push; ${job.branch} is already on origin for ${job.base}.`);
    }
    const args = ['fetch', '--no-recurse-submodules', 'origin', `refs/heads/${base}`];
    const fetched = await runGit(checkout, args, 1024 * 1024, 60_000);
    if (fetched.code !== 0) {
      throw new FactoryError('base_unrelated', /couldn't find remote ref/i.test(fetched.stderr) ? `The base ${base} does not exist on origin.` : `${gitFailure(args, fetched)}.`);
    }
    if ((await runGit(checkout, ['merge-base', '--is-ancestor', job.target_commit, 'FETCH_HEAD'])).code !== 0) {
      throw unrelated;
    }
  }

  // Before a push: the MR text is valid and is the message of the commit the push would
  // carry (the prepared commit; in handed_over, the saved one), else mr_text_invalid naming the
  // problem. Saving a valid text or Reset clears it. Not for a handed-over branch the user pushes
  // with their own commits.
  // The problem quotes the title, which the guard has not checked yet: every match of the push
  // check's terms in it is masked.
  async #checkMrText(job: Job, workspace: Workspace, checkout: string, commit: string | null): Promise<void> {
    const text = await this.#store.jobs.readMrText(job.workspace, job.ticket);
    if (text === undefined) {
      return;
    }
    if (mrTextProblem(job.ticket, text) !== undefined) {
      // Masked before the problem cuts its quote.
      const terms = await this.#pushTerms(workspace);
      const message = `The MR text is invalid: ${maskedMrTextProblem(job.ticket, text, terms)!}. Save a valid text, or reset it to the factory's, on the Merge request screen.`;
      throw new FactoryError('mr_text_invalid', maskTerms(message, terms));
    }
    const message = commit === null ? undefined : await commitMessage(checkout, commit);
    if (message !== undefined && !sameMessage(message, mrMessage(text))) {
      throw new FactoryError('mr_text_invalid', `The MR text differs from the message of the prepared commit ${commit!.slice(0, 12)}, which the push would carry: save the text or reset it on the Merge request screen.`);
    }
  }

  // sf mr merge: merges the job's open merge request through the host's API (no push, no
  // force), after the merge check of a workspace with a test command (src/merge-check.ts). The
  // host's refusal (conflicts, failing required checks, a draft) comes back as mr_not_mergeable
  // with its reason, and nothing changes. After the merge, the pushed branch is deleted on the
  // host; a deletion that fails keeps the branch, with the reason, and leaves the merge as it is.
  // The landing and the host's merge time: src/execution/mr-landing.ts. The automatic landing's merge (landing: its id, the attempted
  // commit and the check's observer), on a ticket it owns (its own only), merges the attempted commit only (checkLandingHead).
  mergeMergeRequest(workspaceName: string, ticket: string, landing?: { id: string; sha: string; onOutcome?: (observed: MergeCheckObservation) => void }): Promise<{ state: JobState; branch: string; mr: JobMr; remote_branch: RemoteBranch }> {
    return this.#mergeChecks.merge(workspaceName, ticket, async (job) => {
      await checkLandingFence(this.#settings.config.stateDir, workspaceName, ticket, landing?.id);
      checkLandingHead(landing, job.prepared_commit, `The prepared commit of ${workspaceName}/${ticket}`);
      return this.#forge(job);
    }, (job, forge, head) => {
      checkLandingHead(landing, head ?? landing?.sha ?? null, `The head the merge check tested (${head})`); // none without a check
      return landMergeRequest({ store: landing === undefined ? this.#store : landingStore(this.#store, landing.id), notice: this.#notice }, job, forge, landing?.sha ?? head);
    }, landing?.onOutcome !== undefined ? { onOutcome: landing.onOutcome } : {});
  }

  // sf mr status, and whether the merge request actions are on (src/execution/mr-host.ts).
  mergeRequestStatus(workspaceName: string, ticket: string): Promise<MrStatusOutcome> {
    return this.#hostReads.status(workspaceName, ticket);
  }

  mergeRequestHost(workspaceName: string): Promise<{ host: ForgeKind | null; reason: string | null }> {
    return this.#hostReads.host(workspaceName);
  }
}
