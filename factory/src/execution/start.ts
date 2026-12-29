// Claims and launches jobs, restarts them, and recovers interrupted work at serve startup.
// Hold the operation lock through validation and claim. Create the worktree and save its base commit
// under the operation lock and, inside it, the Git lock.
import { createHash } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { getSystemErrorMap } from 'node:util';
import { writeFileAtomic } from '../atomic.js';
import { type ImageRef, jobAttachment, type ResolvedImage, resolveTaskImages, writeImages } from '../attachments.js';
import type { Decider } from '../decision-records.js';
import { FactoryError } from '../errors.js';
import { checklistPath } from '../findings-checklist.js';
import { runGit } from '../git.js';
import { recoverInterrupted } from '../implementer-results.js';
import { claudeReviewDecision, fixSessionDecision, planningDir } from '../config.js';
import { buildsOnPoint, buildsOnTarget, completedAtStart, notReadyAtStart } from '../builds-on.js';
import { startBranch, taskContinues } from '../continues.js';
import { checkTransition, claudeReviews, type Handover, type Job, type JobState, madeWorktree, now, oldRun, RESTARTABLE_STATES, runningJobs, TERMINAL_STATES } from '../jobs.js';
import { resolveTarget } from '../mr.js';
import { type Carried, carryKept, type Kept } from './kept-files.js';
import { removeSandboxPlaceholders } from '../placeholders.js';
import { checkPlanApproval } from '../plan-approval.js';
import { factoryPrompt } from '../prompts.js';
import { freezeApprovedAcceptance } from '../ready-to-test.js';
import { TicketHistory } from '../ticket-history.js';
import { configDir, type Workspace } from '../registry.js';
import { collectStartRules, writeJobRules } from '../rules-docs.js';
import { Runners } from '../runner.js';
import { completedWithoutChange } from '../setup-dependencies.js';
import { jobSkills, recordSkills, skillMembers, stepLists, turnSkills } from '../skills.js';
import { pickUpAgentScratch, releaseAllAgentScratch } from '../agent-scratch.js';
import { claimWriteGrant } from '../protected-paths.js';
import { rulesBudget } from '../task-check-settings.js';
import { isDraft, parseFrontMatter, readTask, TASK_DIR, taskBuildsOn, taskFixSession, taskImportant, taskPoints, taskReview, taskSha256, TICKET_DESCRIPTION, TICKET_PATTERN } from '../task-file.js';
import { type EffectiveWorkflow, WorkflowError } from '../workflow.js';
import { claimsDesign, DesignFreeze, touchesDesign } from '../workflow-principles.js';
import { designSnapshotBytes, parseSnapshot, prepareWorkflowSnapshot, reviewsOff, writeWorkflowSnapshot } from '../workflow-snapshot.js';
import { publishStartWarnings } from '../workflow-warnings.js';
import { addWorktree, checkRetirable, updateSubmodules } from '../worktree.js';
import { checkRoutingNow } from '../workspace-engine.js';
import { ClaimBudgets, publishClaimNote } from './workflow-budget.js';
import { type JobStorePort, type LockPort, lockedJob, type RunnerPort, type SettingsPort } from './ports.js';
import { archiveWithFindings } from './archive.js';
import { storeCheckNotes } from './check-notes.js';
import { checkNotInCheckout, cutPreparation } from './errors.js';
import { findingsBlock, firstPrompt, writeJobFindings } from './prompts.js';
import { keepCarriedFiles, startsReading } from './reader-start.js';
import { branchName, lstatOrMissing, ownTaskDir, restartableBranch } from './shared.js';
import { verifyClaimHooks } from './workflow-hooks.js';
import { discardRestartHold, retireAndClaim } from './restart-retirement.js';
import { classicRunGone } from './workflow-dispatch.js';
import { servePickup, stopInvalidRecovery, workflowReplay } from './workflow-dispatch-recovery.js';
import { arbitrationOutstanding, recoverArbitrationNotices } from './workflow-arbiter.js';
import { checkLandingFence } from './auto-land.js';
import type { LandingRecovery } from './auto-land-recovery.js';
import { restartedFrom } from './workflow-design-proof.js';
import { unreconciled } from './workflow-continuations.js';
import type { BuildsOnStart, Plan } from './start-plan.js';

// The claim exists before its worktree does.
interface Claimed {
  workspace: Workspace;
  ticket: string;
  // The created_at of the claim's job tells it from a later job of the ticket.
  created: string;
  base: string;
  continues: string | null;
  buildsOn: BuildsOnStart;
  branch: string;
  worktree: string;
  // Resolved from the Task text at claim time.
  images: ResolvedImage[];
  workflow: EffectiveWorkflow; // As the job's snapshot froze it.
  // Required approval or a design claim pins the Task text for launch.
  approved?: string;
  admitted?: string; // Use this checked Task text if the checkout adds a design claim.
}

const FETCH_TIMEOUT_MS = 60_000;

// The text of an unexpected error can hold host paths, so only the name of a system error is told.
function codeNote(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return [...getSystemErrorMap().values()].some(([name]) => name === code) ? ` (${code})` : '';
}

export interface StartOptions {
  // The run queue's own start: the limit can refuse it, and a failed fetch leaves no job.
  queued?: boolean;
  // Called under the operation lock with the Task text to be claimed. A rejection refuses the start.
  admit?: (task: string) => Promise<void>;
}

export interface StartControl {
  endSession(workspace: string, ticket: string): Promise<void>;
  readonly recovery: Pick<LandingRecovery, 'orphaned'>;
}

export interface StartHandover {
  worktreePath(workspace: string, ticket: string): string;
  repairHandover(job: Job, handover: Handover): Promise<void>;
  cleanSavedRefs(): Promise<void>;
}

export interface StartReviews {
  imageRefs(job: Job, task: string): ImageRef[];
}

export interface StartTurns {
  imagesLine(job: Job): { dir: string; names: string[] } | undefined;
}

export interface StartPeers {
  readonly control: StartControl;
  readonly handover: StartHandover;
  readonly reviews: StartReviews;
  readonly turns: StartTurns;
}

export class StartPart {
  readonly #store: JobStorePort;
  readonly #locks: LockPort;
  readonly #runner: RunnerPort;
  readonly #settings: SettingsPort;
  readonly #peers: StartPeers;
  readonly #budgets: ClaimBudgets;

  constructor(store: JobStorePort, locks: LockPort, runner: RunnerPort, settings: SettingsPort, peers: StartPeers) {
    this.#store = store;
    this.#locks = locks;
    this.#runner = runner;
    this.#settings = settings;
    this.#peers = peers;
    this.#budgets = new ClaimBudgets(store.jobs);
  }

  // With startRunners false, repair job state and defer runner startup to ensureResumable.
  recover({ startRunners = true }: { startRunners?: boolean } = {}): Promise<void> {
    return this.#locks.locked(async () => {
      const runners = this.#runner.serveRunners();
      for (const job of await this.#store.jobs.list()) {
        // Settle pending decision rows before recovery overwrites their evidence in job.json.
        await this.#store.decisions?.reconcile(job.workspace, job.ticket);
        await this.#recoverJob(runners, job, startRunners).catch((error: unknown) => console.error(error));
      }
      await this.#peers.handover.cleanSavedRefs().catch((error: unknown) => console.error(error));
    });
  }

  // Start runners deferred by an update. Even aborted jobs can owe journal work.
  ensureResumable(): Promise<void> {
    return this.#locks.locked(async () => {
      const runners = this.#runner.serveRunners();
      for (const job of await this.#store.jobs.list()) {
        if (oldRun(job)) {
          continue;
        }
        const ports = { store: this.#store, locks: this.#locks, settings: this.#settings };
        const unowned = (await runners.owner(job.workspace, job.ticket)) === undefined;
        if (unowned && ((await unreconciled(ports, job, true).catch(() => [] as string[])).length > 0 || (await arbitrationOutstanding(ports, job).catch(() => false)))) {
          await runners.ensure(job.workspace, job.ticket).catch((error: unknown) => console.error(error));
          continue;
        }
        if (['awaiting_review', 'working', 'running_step', 'preparing_mr'].includes(job.state) && (job.handover === undefined || job.handover.step === null) && (await runners.owner(job.workspace, job.ticket)) === undefined) {
          await (async () => {
            const ports = { store: this.#store, locks: this.#locks, settings: this.#settings };
            const picked = await pickUpAgentScratch(this.#store.jobs.dir(job.workspace, job.ticket), job).then(() => servePickup(ports, job, false));
            if (picked !== undefined && (job.state !== 'awaiting_review' ? await workflowReplay(ports, picked) : await this.resumable(picked))) {
              await runners.ensure(job.workspace, job.ticket);
            }
          })().catch((error: unknown) => console.error(error));
        }
      }
    });
  }

  // Hold the operation lock.
  async #recoverJob(runners: Runners, found: Job, startRunners: boolean): Promise<void> {
    const owned = (await runners.owner(found.workspace, found.ticket)) !== undefined;
    if (await this.#recoverOldRun(found, owned)) {
      return;
    }
    // Let the runner reconcile open continuations before generic recovery can replace their stop.
    if (!owned && (await unreconciled({ store: this.#store, locks: this.#locks, settings: this.#settings }, found, true).catch(() => [] as string[])).length > 0) {
      await (startRunners ? runners.ensure(found.workspace, found.ticket) : undefined);
      return;
    }
    await (owned ? undefined : pickUpAgentScratch(this.#store.jobs.dir(found.workspace, found.ticket), found));
    const job = await servePickup({ store: this.#store, locks: this.#locks, settings: this.#settings }, found, owned);
    if (job === undefined) {
      return;
    }
    // Repair an interrupted handover before applying generic recovery to the job.
    if (job.handover !== undefined && job.handover.step !== null) {
      if (!owned) {
        await this.#peers.handover.repairHandover(job, job.handover).catch((error: unknown) => console.error(error));
      }
      return;
    }
    if (['working', 'running_step', 'preparing_mr', 'awaiting_review'].includes(job.state) && owned) {
      return;
    }
    if ((await runners.owner(job.workspace, job.ticket)) === undefined) {
      await recoverInterrupted(this.#store.jobs.dir(job.workspace, job.ticket), job, job.created_at);
      const ports = { store: this.#store, locks: this.#locks, settings: this.#settings };
      await recoverArbitrationNotices(ports, job);
      if (startRunners && (await arbitrationOutstanding(ports, job))) {
        await runners.ensure(job.workspace, job.ticket);
      }
    }
    if (job.state === 'awaiting_review') {
      if (startRunners && (await this.resumable(job))) {
        await runners.ensure(job.workspace, job.ticket);
      }
    } else if ((job.state === 'working' || job.state === 'running_step' || job.state === 'preparing_mr') && (await workflowReplay({ store: this.#store, locks: this.#locks, settings: this.#settings }, job))) {
      await (startRunners ? runners.ensure(job.workspace, job.ticket) : undefined);
    } else if (job.state === 'running_step') {
      await stopInvalidRecovery({ store: this.#store, locks: this.#locks, settings: this.#settings }, job);
    } else if (job.state === 'working' && job.landing_recovery !== undefined && job.landing_recovery.fix_parent_sha === null) {
      await this.#peers.control.recovery.orphaned(job);
    } else if (job.state === 'working') {
      await this.#store.transition(job, 'needs_human', 'recover', { code: 'serve_restarted', message: 'sf serve restarted and the runner of the job had ended while the iteration ran; use sf say to continue.' });
    } else if (job.state === 'preparing_mr') {
      await this.#store.transition(job, 'needs_human', 'recover', cutPreparation(job, 'mr_serve_restarted'));
    } else if (job.state === 'starting') {
      await this.#cutStart(job);
    }
  }

  // True means this is an old run. It may need repair but gets no runner.
  async #recoverOldRun(job: Job, owned: boolean): Promise<boolean> {
    if (!oldRun(job)) {
      return false;
    }
    if (owned) {
      return true;
    }
    if (job.handover !== undefined && job.handover.step !== null) {
      await this.#peers.handover.repairHandover(job, job.handover).catch((error: unknown) => console.error(error));
    } else if (job.state === 'working' || job.state === 'running_step' || job.state === 'awaiting_review' || job.state === 'preparing_mr') {
      await this.#store.transition(job, 'needs_human', 'recover', { code: 'serve_restarted', message: classicRunGone(job).message });
    } else if (job.state === 'starting') {
      await this.#cutStart(job);
    }
    return true;
  }

  async #cutStart(job: Job): Promise<void> {
    await this.#store.transition({ ...job, worktree: madeWorktree(job) ? job.worktree : null }, 'failed', 'recover', { code: 'serve_restarted', message: 'sf serve restarted while the job was starting.' });
  }

  // Quick fixes can resume with reviews off. A gate-only round can resume if it has no gate
  // record yet or if it needs to publish the outcome of an existing verdict.
  async resumable(job: Job): Promise<boolean> {
    if (job.state !== 'awaiting_review' || job.iteration === 0 || (!this.#settings.config.review && job.quick_fix === undefined)) {
      return false;
    }
    const gate = await this.#store.jobs.readGate(job.workspace, job.ticket, job.iteration);
    return claudeReviews(job) || gate === undefined || 'verdict' in gate;
  }

  // Serialize claims under the operation lock, then launch.
  // Check the caller's admission, the landing fence, approval and any queue slot before archiving
  // the previous run.
  async start(workspaceName: string, ticket: string, { queued = false, admit }: StartOptions = {}): Promise<{ branch: string; state: JobState; check_after_minutes: number; worktree: string }> {
    const claimed = await this.#locks.locked(async () => {
      if (!TICKET_PATTERN.test(ticket)) {
        throw new FactoryError('invalid_ticket', `ticket must be ${TICKET_DESCRIPTION}.`);
      }
      const workspace = await this.#settings.resolve(workspaceName);
      const plan = await this.#plan(workspace, ticket, admit);
      const images = await resolveTaskImages(workspace.workCheckout, ticket, plan.content);
      const existing = await this.#store.jobs.read(workspace.name, ticket);
      if (existing !== undefined && !TERMINAL_STATES.includes(existing.state)) {
        throw new FactoryError('job_exists', `The job for ${workspace.name}/${ticket} is ${existing.state}.`);
      }
      if (existing?.state === 'completed' && existing.completion_note !== undefined) {
        // The note is the only record of what stayed. A new claim would archive it unread.
        throw new FactoryError('worktree_exists', `${existing.completion_note} Run sf reset to archive the completed workflow before starting again.`);
      }
      await checkLandingFence(this.#settings.config.stateDir, workspace.name, ticket, undefined, 'job_exists');
      // Check design admission first so a malformed claim or unapproved waiver gets its own error.
      const checks = (): Promise<{ approved?: string; admitted?: string }> => this.#approval(workspace, ticket, plan).then(async (approved) => { await (queued ? this.#checkSlot(workspace.name, ticket) : undefined); return approved; });
      const early = touchesDesign(plan.content) ? undefined : await checks();
      const created = now(); // Also the end of the calibration window.
      const designs = this.#designs(workspace.name, ticket);
      await checkRoutingNow(workspace.name, plan.content, configDir());
      const snapshot = await this.#budgets.prepare(await this.#snapshot(workspace, plan, designs), workspace.name, plan.points, created);
      await verifyClaimHooks(snapshot);
      const approved = early ?? (await checks());
      // Stop the old runner after validation, before it can read the new run's requests.
      await this.#runner.runners?.stop(workspace.name, ticket);
      await (existing === undefined ? undefined : archiveWithFindings(this.#store, existing));
      return { ...(await this.#claim(workspace, ticket, plan, images, queued ? 'rule' : { command: 'start', actor: 'unknown' }, snapshot, created, designs)), ...approved };
    });
    return this.#launch(claimed, { queued });
  }

  async #plan(workspace: Workspace, ticket: string, admit?: StartOptions['admit']): Promise<Plan> {
    const content = await readTask(workspace, ticket);
    if (isDraft(content)) {
      throw new FactoryError('task_draft', `${TASK_DIR}/${ticket}.md is still the skeleton: the Context owner writes the Task with write_task first, then the user starts the job.`);
    }
    // Before builds_on, whose refusal is a failed start: a ticket in both fields only has to be awaited.
    await admit?.(content);
    const fields = parseFrontMatter(content)!;
    const buildsOn = taskBuildsOn(fields);
    let commit: string | null = null;
    if (buildsOn !== null) {
      const point = await buildsOnPoint(this.#store.jobs, workspace.name, workspace.workCheckout, buildsOn);
      if (point === undefined) {
        throw (await completedWithoutChange(this.#store.jobs, { workspace: workspace.name, ticket: buildsOn })) ? completedAtStart(ticket, buildsOn) : notReadyAtStart(ticket, buildsOn);
      }
      commit = point === 'merged' ? null : point.commit;
    }
    const points = taskPoints(fields);
    return {
      base: fields.get('base')!, continues: taskContinues(fields), buildsOn: { ticket: buildsOn, commit }, branch: branchName(ticket, fields.get('title')!), content, review: taskReview(fields),
      fixSession: taskFixSession(fields), important: taskImportant(fields), points,
    };
  }

  // ADR 0006, Principles and proof. Check the design policy against every delivery route.
  #snapshot = (workspace: Workspace, plan: Plan, designs: DesignFreeze): Promise<Buffer> => designs.prepare(plan.content).then((design) => prepareWorkflowSnapshot(workspace, this.#settings.config, plan.content, plan.review, configDir(), { members: () => skillMembers() })
    .then((bytes) => (design === undefined ? bytes : designs.routes(designSnapshotBytes(bytes, design.policy))), (error: unknown) => Promise.reject(error instanceof WorkflowError ? new FactoryError('invalid_content', error.message) : error)));
  #designs = (workspace: string, ticket: string): DesignFreeze => new DesignFreeze({ workspace, ticket, history: new TicketHistory(this.#settings.config.stateDir), planningDir: () => planningDir() });

  // Hold the operation lock. Check the exact Task text the claim read.
  async #approval(workspace: Workspace, ticket: string, plan: Plan): Promise<{ approved?: string; admitted?: string }> {
    const mode = await checkPlanApproval(workspace, ticket, configDir(), new TicketHistory(this.#settings.config.stateDir), plan.content);
    return mode === 'required' || claimsDesign(plan.content) ? { approved: plan.content } : { admitted: plan.content };
  }

  // Hold the operation lock so queue claims cannot take the same slot.
  async #checkSlot(workspaceName: string, ticket: string): Promise<void> {
    const limit = this.#settings.maxRunning === undefined ? this.#settings.config.maxJobs : await this.#settings.maxRunning();
    const running = runningJobs(await this.#store.jobs.list()).filter((job) => !(job.workspace === workspaceName && job.ticket === ticket));
    if (running.length >= limit) {
      throw new FactoryError('job_limit', `${running.length} job${running.length === 1 ? '' : 's'} run (${running.map((job) => `${job.ticket} ${job.state}`).join(', ')}); the limit is ${limit}.`);
    }
  }

  // A checkout without origin needs no fetch.
  async fetchBase(workspaceName: string, base: string): Promise<void> {
    const workspace = await this.#settings.resolve(workspaceName);
    if (base.startsWith('-') || (await runGit(workspace.workCheckout, ['check-ref-format', '--branch', base])).code !== 0) {
      throw new FactoryError('base_not_found', `The base "${base}" is not a valid branch name.`);
    }
    await this.#locks.gitLocked(workspaceName, async () => {
      if (!(await runGit(workspace.workCheckout, ['remote'])).stdout.toString('utf8').split('\n').includes('origin')) {
        return;
      }
      const fetch = await runGit(workspace.workCheckout, ['fetch', '--no-recurse-submodules', 'origin', base], 1024 * 1024, FETCH_TIMEOUT_MS);
      if (fetch.code !== 0) {
        throw new FactoryError('fetch_failed', fetch.code === null ? `git fetch origin ${base} did not finish in time.` : `git fetch origin ${base} failed.`);
      }
    });
  }

  // Hold the operation lock with the ticket directory free of any previous job record.
  async #claim(workspace: Workspace, ticket: string, plan: Plan, images: ResolvedImage[], by: Decider, snapshot: Buffer, created: string, designs: DesignFreeze): Promise<Claimed> {
    const { base, continues, buildsOn, branch } = plan;
    const worktree = this.#peers.handover.worktreePath(workspace.name, ticket);
    // With SF_REVIEW off, disabled steps cannot tell us which reviewers the workflow selected.
    const frozen = parseSnapshot(snapshot).payload.workflow;
    const setup = claudeReviewDecision(this.#settings.config, plan.review, this.#settings.config.review ? reviewsOff(frozen) : undefined, frozen.reviews?.claude_review);
    const fixSession = fixSessionDecision(this.#settings.config, plan.fixSession, workspace.name, ticket);
    await releaseAllAgentScratch(this.#store.jobs.dir(workspace.name, ticket)).catch((error: unknown) => console.error(error));
    const history = new TicketHistory(this.#settings.config.stateDir);
    const grant = await claimWriteGrant(plan.content, (sha256) => history.approvedAt(workspace.name, ticket, sha256)).then((frozen) => (frozen === undefined ? {} : { workflow_write_grant: frozen }));
    const job: Job = {
      workspace: workspace.name, ticket, branch, base, continues, builds_on: buildsOn.ticket, builds_on_commit: buildsOn.commit, base_commit: null, state: 'starting', worktree, prepared_commit: null,
      iteration: 0, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, mr: null, target_commit: null, mr_attempts: 0, mr_conflict_turn: false, created_at: created, updated_at: created, claude_review: setup.claude_review,
      fix_session: fixSession.fix_session, findings_checklist: null, user_actions: true, engine: 'workflow', ...grant,
      ...(plan.important ? { important: true as const } : {}), ...(plan.points !== undefined ? { points: plan.points } : {}),
    };
    checkTransition(null, 'starting', 'create');
    // Publish the verified prototype before the snapshot that names it, and both before job.json.
    await designs.publish(this.#store.jobs.dir(workspace.name, ticket), snapshot);
    await writeWorkflowSnapshot(this.#store.jobs.dir(workspace.name, ticket), snapshot).catch((error: unknown) => {
      throw new FactoryError('start_failed', `The workflow snapshot could not be written (${(error as NodeJS.ErrnoException).code ?? String(error)}).`);
    });
    // A missing approval or failed acceptance snapshot write never refuses the claim.
    await freezeApprovedAcceptance(this.#store.jobs.dir(workspace.name, ticket), new TicketHistory(this.#settings.config.stateDir), job, plan.content);
    const write = async (): Promise<void> => {
      await this.#store.jobs.write(job);
      await this.#store.jobs.appendEvent(workspace.name, ticket, { ts: created, iteration: 0, state: { from: null, to: 'starting' } });
    };
    const overrides = { review: plan.review ?? null, fix_session: plan.fixSession ?? null, important: plan.important };
    await (this.#store.decisions === undefined ? write() : this.#store.decisions.record(job, null, 0, 'create', { by, ticket: overrides }, write));
    await this.#store.jobs.appendEvent(workspace.name, ticket, { ts: created, iteration: 0, type: 'review_setup', ...setup });
    await this.#store.jobs.appendEvent(workspace.name, ticket, { ts: created, iteration: 0, type: 'fix_session_setup', ...fixSession });
    await publishClaimNote(this.#store.jobs, job, snapshot);
    await publishStartWarnings(this.#store.jobs, job, workspace, configDir(), frozen);
    await recordSkills(this.#settings.config.stateDir, (record) => this.#store.jobs.appendEvent(workspace.name, ticket, { ts: created, iteration: 0, ...record }), {
      job: `${workspace.name}/${ticket}`, log: join(this.#store.jobs.dir(workspace.name, ticket), 'runner.log'), steps: stepLists(frozen),
    });
    return { workspace, ticket, created, base, continues, buildsOn, branch, worktree, images, workflow: frozen };
  }

  // Keep the saved files if launch fails or a file cannot be carried over.
  async #launch(claimed: Claimed, { kept, earlierBase = null, queued = false, blocked }: { kept?: Kept; earlierBase?: string | null; queued?: boolean; blocked?: FactoryError } = {}): Promise<{ branch: string; state: JobState; check_after_minutes: number; worktree: string; kept?: string[] }> {
    const { workspace, ticket, base, continues, buildsOn, branch, worktree } = claimed;
    const checkout = workspace.workCheckout;
    const keptNote = kept !== undefined && kept.paths.length > 0 ? ` The files kept from the previous job are in ${kept.dir}.` : '';
    // This claim's job while it starts. Whenever the operation lock is free it can end, and the ticket can get a new job.
    const own = async (): Promise<Job | undefined> => {
      const job = await this.#store.jobs.read(workspace.name, ticket);
      return job?.state === 'starting' && job.created_at === claimed.created ? job : undefined;
    };
    const ended = `The job for ${workspace.name}/${ticket} ended while it was starting.`;
    const ownOrEnded = async (): Promise<Job> => {
      const job = await own();
      if (job === undefined) {
        throw new FactoryError('job_ended', ended);
      }
      return job;
    };
    // Hold the operation lock. The job keeps its path only when its record says that it made the worktree.
    const fail = async (error: unknown): Promise<never> => {
      const failure = error instanceof FactoryError ? error : new FactoryError('start_failed', 'Git failed while creating the worktree.');
      const job = await own();
      if (job !== undefined && queued && failure.code === 'fetch_failed') {
        // The fetch failed before worktree creation. Remove the claim so the queue can retry.
        await rm(this.#store.jobs.dir(workspace.name, ticket), { recursive: true, force: true });
      } else if (job !== undefined) {
        await this.#store.transition({ ...job, worktree: madeWorktree(job) ? job.worktree : null }, 'failed', 'launch', { code: failure.code, message: `${failure.message}${keptNote}` });
      }
      throw new FactoryError(failure.code, `${failure.message}${keptNote}`);
    };
    const failLocked = (error: unknown): Promise<never> => this.#locks.locked(() => fail(error));
    // Hold the operation lock. End the claim whose preparation threw after its rules were stored. When
    // the active state was saved before the throw, the record stays. An error of this read or of the
    // write goes to the caller, and nothing is written a second time.
    const failPreparation = async (error: unknown, problem: string): Promise<never> => {
      if (!(error instanceof FactoryError)) {
        console.error(error);
      }
      const job = await this.#store.jobs.read(workspace.name, ticket);
      const mine = job?.created_at === claimed.created;
      if (mine && (job.state === 'working' || job.state === 'running_step')) {
        throw error;
      }
      if (!mine || job.state !== 'starting') {
        throw new FactoryError('job_ended', `${ended}${keptNote}`);
      }
      const failure = error instanceof FactoryError ? error : new FactoryError('start_failed', `${problem}${codeNote(error)}.`);
      const message = `${failure.message} Fix it, then sf restart the ticket.${keptNote}`;
      await this.#store.transition(job, 'failed', 'launch', { code: failure.code, message });
      throw new FactoryError(failure.code, message);
    };
    const baseCommit = await (blocked !== undefined ? failLocked(blocked)
      : this.#locks.gitLocked(workspace.name, () => this.#baseCommit(checkout, base, continues, buildsOn.commit, branch)).catch(failLocked));
    // Nothing can end the job between Git's work and the save. A failure is recorded before the
    // operation lock goes, so whoever waits for it finds a true record.
    await this.#locks.locked(() => this.#locks.gitLocked(workspace.name, async () => {
      const job = await ownOrEnded();
      await this.#createWorktree(checkout, branch, worktree, baseCommit);
      await this.#store.jobs.write({ ...job, base_commit: baseCommit }).catch((error: unknown) => {
        throw new FactoryError('start_failed', `The worktree was made, but the job could not be saved: ${error instanceof Error ? error.message : String(error)}`);
      });
    }).catch(fail));
    await this.#locks.gitLocked(workspace.name, async () => {
      await ownOrEnded();
      await updateSubmodules(worktree);
    }).catch(failLocked);
    let carried: Carried | undefined;
    const result = await this.#locks.locked(async () => {
      let job = await ownOrEnded().catch(fail);
      try {
        await this.#storeJobRules(workspace, ticket, baseCommit);
      } catch (error) {
        // The Implementer must have the rules. Keep the worktree for restart.
        const failure = error instanceof FactoryError ? error : new FactoryError('rules_failed', 'The coding rules could not be collected or stored.');
        if (!(error instanceof FactoryError)) {
          console.error(error);
        }
        const message = `${failure.message} Fix it, then sf restart the ticket.${keptNote}`;
        await this.#store.transition(job, 'failed', 'launch', { code: failure.code, message });
        throw new FactoryError(failure.code, message);
      }
      const reading = startsReading(claimed.workflow);
      let findings = '';
      let notes = '';
      let problem = 'The job could not be prepared';
      try {
        findings = await this.#storeFindings(workspace.name, ticket);
        job = { ...job, findings_checklist: findings === '' ? null : createHash('sha256').update(findings, 'utf8').digest('hex') };
        // Retirement saves files only when it has a base commit, so kept implies earlierBase.
        carried = kept === undefined ? undefined : await carryKept(kept, worktree, { from: earlierBase!, to: baseCommit, tmpRoot: join(this.#settings.config.stateDir, 'tmp') }, `${workspace.name}/${ticket}`);
        // The workspace's own steps only read, so the Task and its images stay out of the worktree until an
        // Implementer comes. The files that the restart carried over are in it already.
        job = await this.storeImages(job, claimed.images, !reading);
        // In advisory mode, use the admitted text if a checkout edit adds a design claim
        // that the frozen snapshot does not cover.
        const text = claimed.approved ?? (await readFile(join(workspace.workCheckout, TASK_DIR, `${ticket}.md`), 'utf8').catch((error: unknown) => {
          problem = `The Task file of ${workspace.name}/${ticket} could not be read`;
          throw error;
        }).then((now) => (touchesDesign(now) ? claimed.admitted : now)));
        notes = text === undefined ? '' : await storeCheckNotes(this.#store.jobs, this.#settings.config.stateDir, workspace, job, text);
        await (reading ? keepCarriedFiles(this.#store.jobs.dir(workspace.name, ticket), claimed.workflow, ticket, carried) : undefined);
        job = await this.syncTask(workspace, job, text, !reading);
        job = await (reading ? this.#store.transition(job, 'running_step', 'launch') : this.#store.transition(job, 'working', 'launch'));
      } catch (error) {
        return await failPreparation(error, problem);
      }
      if (reading) {
        await this.#runner.serveRunners().ensure(workspace.name, ticket); // Its pickup enters the workflow.
        return { branch, state: job.state, check_after_minutes: this.#settings.config.checkAfterStartMin, worktree };
      }
      const prompt = factoryPrompt(firstPrompt(ticket, carried?.written ?? [], turnSkills(await jobSkills(this.#settings.config.stateDir, this.#store.jobs.eventsPath(workspace.name, ticket)), 'implement'), findings, carried, notes), ticket, job.iteration + 1, this.#peers.turns.imagesLine(job), job.base_commit, workspace.testCommand !== undefined);
      const images = this.#peers.reviews.imageRefs(job, (await this.#store.jobs.readTaskCopy(workspace.name, ticket)) ?? '');
      await this.#runner.serveRunners().queue(workspace.name, ticket, { kind: 'turn', prompt, ...(images.length > 0 ? { images } : {}) });
      return { branch, state: job.state, check_after_minutes: this.#settings.config.checkAfterStartMin, worktree };
    });
    if (kept !== undefined && carried?.skipped !== true) {
      await rm(kept.dir, { recursive: true, force: true });
    }
    return carried === undefined ? result : { ...result, kept: carried.written };
  }

  // Read repository rules at the pinned base commit. The rules budget must fit all selected files.
  async #storeJobRules(workspace: Workspace, ticket: string, baseCommit: string): Promise<void> {
    const collected = await collectStartRules(workspace.workCheckout, baseCommit, {
      workspace: workspace.name, skip: workspace.rulesSkip ?? [], configDir: configDir(), ...(await rulesBudget(workspace.name, configDir(), this.#settings.config.rulesMaxBytes)),
    });
    await writeJobRules(this.#store.jobs.dir(workspace.name, ticket), collected);
  }

  // The checklist is advisory. Record file failures in the Stream and return an empty block.
  async #storeFindings(workspace: string, ticket: string): Promise<string> {
    if (this.#settings.config.findingsChecklist === false) {
      return '';
    }
    try {
      const text = await readFile(checklistPath(this.#settings.config.stateDir, workspace), 'utf8').catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return '';
        }
        throw error;
      });
      const block = findingsBlock(text);
      if (block !== '') {
        await writeJobFindings(this.#store.jobs.dir(workspace, ticket), block);
      }
      return block;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.#store.jobs.appendEvent(workspace, ticket, { ts: now(), iteration: 0, type: 'findings_checklist_unavailable', message });
      return '';
    }
  }

  // A prepared builds-on commit takes precedence over continues and base, with no fetch.
  async #baseCommit(checkout: string, base: string, continues: string | null, buildsOnCommit: string | null, branch: string): Promise<string> {
    const valid = async (name: string): Promise<boolean> => !name.startsWith('-') && (await runGit(checkout, ['check-ref-format', '--branch', name])).code === 0;
    if (!(await valid(base))) {
      throw new FactoryError('base_not_found', `The base "${base}" is not a valid branch name.`);
    }
    if (!(await valid(branch))) {
      throw new FactoryError('invalid_ticket', `"${branch}" is not a valid branch name.`);
    }
    const { commit } = buildsOnCommit !== null ? await buildsOnTarget(checkout, { ref: buildsOnCommit, commit: buildsOnCommit }) : await resolveTarget(checkout, await startBranch(checkout, base, continues));
    return commit;
  }

  async #createWorktree(checkout: string, branch: string, path: string, commit: string): Promise<void> {
    if ((await runGit(checkout, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).code === 0) {
      throw new FactoryError('branch_exists', `The branch ${branch} already exists in the checkout.`);
    }
    // A fetch outside the factory can move the ref before worktree creation. Use the commit.
    await addWorktree(checkout, path, branch, { create: true, ref: commit });
  }

  // Save the copy the Implementer receives as task.md for later prompt diffs. With toWorktree false
  // only the job's own copies are made, as before the first change, when nobody works in the worktree.
  async syncTask(workspace: Workspace, job: Job, text?: string, toWorktree = true): Promise<Job> {
    const content = await this.copyTask(workspace, job, text, toWorktree);
    if (content === undefined) {
      return job;
    }
    if ((await this.#store.jobs.readTaskCopy(job.workspace, job.ticket)) !== content) {
      await this.#store.jobs.writeTaskCopy(job.workspace, job.ticket, Buffer.from(content, 'utf8'));
    }
    return this.recordTask(job, content);
  }

  async recordTask(job: Job, content: string): Promise<Job> {
    const sha256 = taskSha256(content);
    if (job.task_sha256 === sha256) {
      return job;
    }
    const next: Job = { ...job, task_sha256: sha256 };
    await this.#store.jobs.write(next);
    return next;
  }

  // Keep the last Task given to the Implementer in task.md as the baseline for its next prompt.
  async copyTask(workspace: Workspace, job: Job, text?: string, toWorktree = true): Promise<string | undefined> {
    if (job.worktree === null) {
      return undefined;
    }
    const content = text !== undefined ? Buffer.from(text, 'utf8') : await readFile(join(workspace.workCheckout, TASK_DIR, `${job.ticket}.md`));
    await (toWorktree ? this.#worktreeTask(job.worktree, job.ticket, content) : undefined);
    await this.#store.jobs.writeReviewTask(job.workspace, job.ticket, content);
    return content.toString('utf8');
  }

  async #worktreeTask(worktree: string, ticket: string, content: Buffer): Promise<void> {
    const path = join(await ownTaskDir(worktree), `${ticket}.md`);
    const info = await lstatOrMissing(path);
    if (info !== undefined && !info.isFile()) {
      console.error(`replaced ${path}: it was not a file`);
      if (info.isDirectory()) { // Atomic rename replaces links but cannot replace directories.
        await rm(path, { recursive: true, force: true });
      }
    }
    await writeFileAtomic(path, content, 0o644);
  }

  // Agents receive images from the job directory. The worktree copy stays out of Git.
  async storeImages(job: Job, images: ResolvedImage[], toWorktree = true): Promise<Job> {
    const { workspace, ticket } = job;
    if (images.length === 0 && job.attachments === undefined) {
      return job;
    }
    const dirs = [this.#store.jobs.attachmentsDir(workspace, ticket), ...(job.worktree !== null && toWorktree ? [join(await ownTaskDir(job.worktree), ticket)] : [])];
    for (const dir of dirs) {
      await (images.length > 0 ? writeImages(dir, images) : rm(dir, { recursive: true, force: true }));
    }
    const records = images.map(jobAttachment);
    const { attachments: _before, ...rest } = job;
    const next: Job = records.length > 0 ? { ...rest, attachments: records } : rest;
    await this.#store.jobs.write(next);
    await this.#store.jobs.appendEvent(workspace, ticket, { ts: now(), iteration: job.iteration, type: 'attachments', images: records });
    return next;
  }

  // Log removal errors and return []. Patch and MR commit skip any placeholders left behind.
  removePlaceholders(cwd: string): Promise<string[]> {
    return removeSandboxPlaceholders(cwd).catch((error: unknown) => {
      console.error(error);
      return [];
    });
  }

  // Recheck the branch under the Git lock after the runner stops and before retiring it.
  // If the final routing check refuses, try to restore the worktree and branch before archiving.
  async restart(workspaceName: string, ticket: string, keepFiles = false): Promise<{ branch: string; state: JobState; check_after_minutes: number; worktree: string; archived: string; branch_deleted: string | null; kept: string[] }> {
    const { claimed, kept, earlierBase, archived, retired } = await lockedJob(this.#locks, { workspace: workspaceName, ticket, intent: 'restart' }, async () => {
      const old = await this.#store.job(workspaceName, ticket);
      checkNotInCheckout(old);
      if (!RESTARTABLE_STATES.includes(old.state)) {
        throw new FactoryError('invalid_state', `sf restart needs paused, waiting_limit, aborted, failed or needs_human; the job is ${old.state}.`);
      }
      const workspace = await this.#settings.resolve(workspaceName);
      const checkout = workspace.workCheckout;
      const plan = await this.#plan(workspace, ticket);
      const images = await resolveTaskImages(checkout, ticket, plan.content);
      const checkRouting = (): Promise<void> => checkRoutingNow(workspaceName, plan.content, configDir());
      const designs = this.#designs(workspaceName, ticket);
      // Verify the exact snapshot and hooks before stopping the runner or retiring its worktree.
      await checkRouting();
      const hooked = await this.#snapshot(workspace, plan, designs);
      await verifyClaimHooks(hooked);
      const approved = await this.#approval(workspace, ticket, plan);
      const worktree = old.worktree ?? this.#peers.handover.worktreePath(workspaceName, ticket);
      const branchCheck = async (): Promise<boolean> => {
        // At a design hold, count from the tip only if the checkpoint proves the factory made it.
        const oldExists = await restartableBranch(checkout, await restartedFrom(this.#store.jobs, old, checkout));
        if (plan.branch !== old.branch && (await runGit(checkout, ['rev-parse', '--verify', '--quiet', `refs/heads/${plan.branch}`])).code === 0) {
          throw new FactoryError('branch_exists', `The branch ${plan.branch} of the current Task file already exists in the checkout.`);
        }
        return oldExists;
      };
      await this.#locks.gitLocked(workspaceName, async () => {
        await (madeWorktree(old) ? undefined : checkRetirable(checkout, worktree, false));
        await branchCheck();
      });
      const created = now(); // Also the end of the calibration window.
      await this.#peers.control.endSession(workspaceName, ticket);
      const done = await retireAndClaim({
        ports: { store: this.#store, locks: this.#locks, settings: this.#settings }, old, checkout, worktree, keepFiles, checkRouting, branchCheck,
        // Recheck admission but claim the bytes whose hooks were verified, with the frozen budget.
        prepare: () => this.#snapshot(workspace, plan, designs).then(() => this.#budgets.prepare(hooked, workspaceName, plan.points, created)),
        claimWith: async (snapshot) => ({ ...(await this.#claim(workspace, ticket, plan, images, { command: 'restart', actor: 'unknown' }, snapshot, created, designs)), ...approved }),
      });
      return { claimed: done.claim, kept: done.saved, earlierBase: old.base_commit, archived: done.archived, retired: done.retired };
    });
    // Launch can proceed after cleanup fails unless the Git lock is left held and cannot be freed.
    const blocked = await discardRestartHold(this.#locks, workspaceName, ticket, retired, join(this.#settings.config.stateDir, 'locks', `git-${workspaceName}.lock`));
    const { kept: written = [], ...started } = await this.#launch(claimed, { kept, earlierBase, blocked });
    return { ...started, archived, branch_deleted: retired.branch, kept: written };
  }
}
