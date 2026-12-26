// The start of a job and its recovery: start (the record, the fetch, the worktree and the first
// turn), the Task file's copy in the worktree and its images, restart and the rule for a restart of
// sf serve (recover).
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '../atomic.js';
import { type ImageRef, jobAttachment, type ResolvedImage, resolveTaskImages, writeImages } from '../attachments.js';
import type { Decider } from '../decision-records.js';
import { FactoryError } from '../errors.js';
import { checklistPath } from '../findings-checklist.js';
import { runGit } from '../git.js';
import { recoverInterrupted } from '../implementer-results.js';
import { claudeReviewDecision, fixSessionDecision, planningDir } from '../config.js';
import { buildsOnPoint, buildsOnTarget, notReadyAtStart } from '../builds-on.js';
import { startBranch, taskContinues } from '../continues.js';
import { checkTransition, claudeReviews, type Handover, type Job, type JobState, now, RESTARTABLE_STATES, runningJobs, TERMINAL_STATES } from '../jobs.js';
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
import { jobSkills, recordSkills, skillMembers, stepLists, turnSkills } from '../skills.js';
import { pickUpAgentScratch, releaseAllAgentScratch } from '../agent-scratch.js';
import { claimWriteGrant } from '../protected-paths.js';
import { rulesBudget } from '../task-check-settings.js';
import { isDraft, parseFrontMatter, readTask, TASK_DIR, taskBuildsOn, taskFixSession, taskImportant, taskPoints, taskReview, taskSha256, TICKET_DESCRIPTION, TICKET_PATTERN } from '../task-file.js';
import { WorkflowError } from '../workflow.js';
import { claimsDesign, DesignFreeze, touchesDesign } from '../workflow-principles.js';
import { designSnapshotBytes, parseSnapshot, prepareWorkflowSnapshot, reviewsOff, writeWorkflowSnapshot } from '../workflow-snapshot.js';
import { publishStartWarnings } from '../workflow-warnings.js';
import { addWorktree, removeOwnWorktree } from '../worktree.js';
import { checkRoutingNow } from '../workspace-engine.js';
import { ClaimBudgets, publishClaimNote } from './workflow-budget.js';
import { type JobStorePort, type LockPort, lockedJob, type RunnerPort, type SettingsPort } from './ports.js';
import { archiveWithFindings } from './archive.js';
import { storeCheckNotes } from './check-notes.js';
import { checkNotInCheckout, cutPreparation } from './errors.js';
import { findingsBlock, firstPrompt, writeJobFindings } from './prompts.js';
import { branchName, lstatOrMissing, ownTaskDir, restartableBranch } from './shared.js';
import { verifyClaimHooks } from './workflow-hooks.js';
import { discardRestartHold, retireAndClaim } from './restart-retirement.js';
import { classicRunGone, jobEngine, runEngine } from './workflow-dispatch.js';
import { servePickup, workflowReplay } from './workflow-dispatch-recovery.js';
import { arbitrationOutstanding, recoverArbitrationNotices } from './workflow-arbiter.js';
import { checkLandingFence } from './auto-land.js';
import type { LandingRecovery } from './auto-land-recovery.js';
import { restartedFrom } from './workflow-design-proof.js';
import { unreconciled } from './workflow-continuations.js';
import type { BuildsOnStart, Plan } from './start-plan.js';

// A job record claimed by start or restart, before its worktree exists.
interface Claimed {
  workspace: Workspace;
  ticket: string;
  base: string;
  continues: string | null;
  buildsOn: BuildsOnStart;
  branch: string;
  worktree: string;
  // The images the Task file refers to, read when the start was accepted.
  images: ResolvedImage[];
  // Where the workspace requires plan approval, or for a design claim: the Task text the claim read, which the first turn's copies (the worktree's
  // Task file, task.md, review-task.md) and job.task_sha256 use, whatever the checkout holds by then. Undefined otherwise in advisory mode: the checkout's file is copied.
  approved?: string;
  admitted?: string; // without approved: the text the claim read and admitted with no design claim, copied in place of a checkout revision that now makes one
}

// The run queue's fetch of a base (fetchBase), as the fetch of a start.
const FETCH_TIMEOUT_MS = 60_000;

// What StartPart calls of the other parts, by just those methods.
export interface StartControl {
  endSession(workspace: string, ticket: string): Promise<void>;
  readonly recovery: Pick<LandingRecovery, 'orphaned'>; // the automatic landing's merge conflict turn whose runner ended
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
  // The parts it calls (src/execution.ts wires them).
  readonly #peers: StartPeers;
  readonly #budgets: ClaimBudgets; // a claim's budget fuse, its own records kept across claims

  constructor(store: JobStorePort, locks: LockPort, runner: RunnerPort, settings: SettingsPort, peers: StartPeers) {
    this.#store = store;
    this.#locks = locks;
    this.#runner = runner;
    this.#settings = settings;
    this.#peers = peers;
    this.#budgets = new ClaimBudgets(store.jobs);
  }

  // At serve start, jobs with a live runner, paused ones and ones parked on a usage limit are left alone. Without a runner, a workflow job is picked up first (workflow-dispatch-recovery.ts:
  // invalid data stops it, a runner replays its interrupted step); a working job or MR preparation it cannot replay needs a person (the automatic landing's merge conflict turn: its merge aborted, mr_conflict),
  // an interrupted start failed, and a job awaiting review with a step left (review, gate, simplification pass, Clean with the gate off) gets a runner. An old run (refuseOldRun) never gets one. With startRunners false (an updating marker stays) the states are repaired and ensureResumable starts runners later.
  recover({ startRunners = true }: { startRunners?: boolean } = {}): Promise<void> {
    return this.#locks.locked(async () => {
      const runners = this.#runner.serveRunners();
      for (const job of await this.#store.jobs.list()) {
        // The decision records an ended process left pending, before the job's own recovery adds rows.
        await this.#store.decisions?.reconcile(job.workspace, job.ticket);
        // One job's error is logged and the others are recovered all the same (an illegal
        // state change of one job cannot stop sf serve's start).
        await this.#recoverJob(runners, job, startRunners).catch((error: unknown) => console.error(error));
      }
      await this.#peers.handover.cleanSavedRefs().catch((error: unknown) => console.error(error));
    });
  }

  // The catch-up after an update: a runner for each job awaiting review that has something to resume and none running, as recover() starts them;
  // and for each job, at any state, with a continuation its runner still reconciles (unreconciled's records: an aborted run's journaled one among them);
  // and for each held job with arbitration or confirmation work left (arbitrationOutstanding: a freeze due, a confirmed Yes to carry out), as recover() starts them.
  // An old run is passed over.
  ensureResumable(): Promise<void> {
    return this.#locks.locked(async () => {
      const runners = this.#runner.serveRunners();
      for (const job of await this.#store.jobs.list()) {
        if (runEngine(this.#settings.engine ?? jobEngine, job) !== 'workflow') {
          continue;
        }
        const ports = { store: this.#store, locks: this.#locks, settings: this.#settings };
        const unowned = (await runners.owner(job.workspace, job.ticket)) === undefined;
        if (unowned && ((await unreconciled(ports, job, true).catch(() => [] as string[])).length > 0 || (await arbitrationOutstanding(ports, job).catch(() => false)))) {
          await runners.ensure(job.workspace, job.ticket).catch((error: unknown) => console.error(error));
          continue;
        }
        if (['awaiting_review', 'working', 'preparing_mr'].includes(job.state) && (job.handover === undefined || job.handover.step === null) && (await runners.owner(job.workspace, job.ticket)) === undefined) {
          await (async () => {
            const ports = { store: this.#store, locks: this.#locks, settings: this.#settings };
            // The workflow's pickup first (invalid data stops the job; its agents' scratch reconciled), then what each state resumes.
            const picked = await pickUpAgentScratch(this.#store.jobs.dir(job.workspace, job.ticket), job).then(() => servePickup(ports, job, false));
            if (picked !== undefined && (job.state !== 'awaiting_review' ? await workflowReplay(ports, picked) : await this.resumable(picked))) {
              await runners.ensure(job.workspace, job.ticket);
            }
          })().catch((error: unknown) => console.error(error));
        }
      }
    });
  }

  // recover() for one job. Only under the lock.
  async #recoverJob(runners: Runners, found: Job, startRunners: boolean): Promise<void> {
    const owned = (await runners.owner(found.workspace, found.ticket)) !== undefined;
    if (await this.#recoverOldRun(found, owned)) {
      return;
    }
    // A stock command's continuation not reconciled yet: the job's runner reconciles it first (its
    // pickup), before anything here judges the job. Recovery data that fails its checks proves none.
    if (!owned && (await unreconciled({ store: this.#store, locks: this.#locks, settings: this.#settings }, found, true).catch(() => [] as string[])).length > 0) {
      await (startRunners ? runners.ensure(found.workspace, found.ticket) : undefined);
      return;
    }
    // A workflow job's pickup first (workflow-dispatch-recovery.ts): stopped on invalid data, pinned before a classic delivery recovery; the agents' scratch of a job no runner holds reconciled for its run (agent-scratch.ts).
    await (owned ? undefined : pickUpAgentScratch(this.#store.jobs.dir(found.workspace, found.ticket), found));
    const job = await servePickup({ store: this.#store, locks: this.#locks, settings: this.#settings }, found, owned);
    // The pickup writes a pin that stood in the checkpoint alone into job.json: an old run from then on.
    if (job === undefined || (await this.#recoverOldRun(job, owned))) {
      return;
    }
    // A step of the hand-over cut off, before the job's generic handling; left alone
    // while its runner still runs it.
    if (job.handover !== undefined && job.handover.step !== null) {
      if (!owned) {
        await this.#peers.handover.repairHandover(job, job.handover).catch((error: unknown) => console.error(error));
      }
      return;
    }
    if (['working', 'preparing_mr', 'awaiting_review'].includes(job.state) && owned) {
      return;
    }
    // A turn whose runner ended without settling it: recorded as interrupted (no runner owns the job).
    if ((await runners.owner(job.workspace, job.ticket)) === undefined) {
      await recoverInterrupted(this.#store.jobs.dir(job.workspace, job.ticket), job, job.created_at);
      // The arbiter's notices a runner left after their continuation, finished; a decision the
      // arbiter may still take (a saved candidate, an attempt cut off, room for one) gets a runner.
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
    } else if ((job.state === 'working' || job.state === 'preparing_mr') && (await workflowReplay({ store: this.#store, locks: this.#locks, settings: this.#settings }, job))) {
      // A workflow job's interrupted step (a turn, a check, the MR text): its runner replays it (startRunners false: the catch-up).
      await (startRunners ? runners.ensure(job.workspace, job.ticket) : undefined);
    } else if (job.state === 'working' && job.landing_recovery !== undefined && job.landing_recovery.fix_parent_sha === null) {
      await this.#peers.control.recovery.orphaned(job); // the landing's merge conflict turn: the merge aborted, mr_conflict
    } else if (job.state === 'working') {
      // from: working (the branch above)
      await this.#store.transition(job, 'needs_human', 'recover', { code: 'serve_restarted', message: 'sf serve restarted and the runner of the job had ended while the iteration ran; use sf say to continue.' });
    } else if (job.state === 'preparing_mr') {
      // from: preparing_mr (the branch above)
      await this.#store.transition(job, 'needs_human', 'recover', cutPreparation(job, 'mr_serve_restarted'));
    } else if (job.state === 'starting') {
      await this.#cutStart(job);
    }
  }

  // recover() for an old run, which gets no runner: one that a runner still owns is left alone, a cut-off step of its
  // hand-over is repaired, one found at work stops, and any other keeps its record. Whether the job is one.
  async #recoverOldRun(job: Job, owned: boolean): Promise<boolean> {
    if (runEngine(this.#settings.engine ?? jobEngine, job) === 'workflow') {
      return false;
    }
    if (owned) {
      return true;
    }
    if (job.handover !== undefined && job.handover.step !== null) {
      await this.#peers.handover.repairHandover(job, job.handover).catch((error: unknown) => console.error(error));
    } else if (job.state === 'working' || job.state === 'awaiting_review' || job.state === 'preparing_mr') {
      // from: working, awaiting_review, preparing_mr (the branch above)
      await this.#store.transition(job, 'needs_human', 'recover', { code: 'serve_restarted', message: classicRunGone(job).message });
    } else if (job.state === 'starting') {
      await this.#cutStart(job);
    }
    return true;
  }

  // A start that a restart of sf serve cut off.
  async #cutStart(job: Job): Promise<void> {
    // from: starting (the callers' branches)
    await this.#store.transition(job, 'failed', 'recover', { code: 'serve_restarted', message: 'sf serve restarted while the job was starting.' });
  }

  // A job awaiting review that has something to resume, with the review on (a quick fix's, whatever SF_REVIEW says: its decision first): its round (src/round.ts) while a reviewer
  // of it has no stored verdict, or with every verdict stored its outcome, which never applied (the Fix section, a stop, the pass, its record or MR preparation). Without the Claude review the gate is the round: no gate.json, or a verdict.
  async resumable(job: Job): Promise<boolean> {
    if (job.state !== 'awaiting_review' || job.iteration === 0 || (!this.#settings.config.review && job.quick_fix === undefined)) {
      return false;
    }
    const gate = await this.#store.jobs.readGate(job.workspace, job.ticket, job.iteration);
    return claudeReviews(job) || gate === undefined || 'verdict' in gate;
  }

  // Creates the job record, on the workflow engine, and its worktree, then runs the first iteration. The validation and the record are under the lock, which keeps two claims
  // apart, the fetch and the worktree under the workspace's Git lock only; a ticket the automatic landing owns is
  // refused (job_exists), and so is a Task text without the approval its workspace requires (plan_approval_required, before the archive and the claim; Resume claims nothing and needs none).
  // queued: the run queue's own start, refused with job_limit unless fewer than max_running jobs run.
  async start(workspaceName: string, ticket: string, { queued = false }: { queued?: boolean } = {}): Promise<{ branch: string; state: JobState; check_after_minutes: number; worktree: string }> {
    const claimed = await this.#locks.locked(async () => {
      if (!TICKET_PATTERN.test(ticket)) {
        throw new FactoryError('invalid_ticket', `ticket must be ${TICKET_DESCRIPTION}.`);
      }
      const workspace = await this.#settings.resolve(workspaceName);
      const plan = await this.#plan(workspace, ticket);
      // Every image the Task file refers to must be usable: attachment_invalid otherwise.
      const images = await resolveTaskImages(workspace.workCheckout, ticket, plan.content);
      const existing = await this.#store.jobs.read(workspace.name, ticket);
      if (existing !== undefined && !TERMINAL_STATES.includes(existing.state)) {
        throw new FactoryError('job_exists', `The job for ${workspace.name}/${ticket} is ${existing.state}.`);
      }
      await checkLandingFence(this.#settings.config.stateDir, workspace.name, ticket, undefined, 'job_exists'); // owned by the automatic landing: before the archive and the claim
      // The workspace's approval of the text read (plan_approval_required), then a queued Start's slot, before the archive and the claim; a design claim's after its admission and the snapshot's checks (#snapshot: a waiver's own message first), as on Restart.
      const checks = (): Promise<{ approved?: string; admitted?: string }> => this.#approval(workspace, ticket, plan).then(async (approved) => { await (queued ? this.#checkSlot(workspace.name, ticket) : undefined); return approved; });
      const early = touchesDesign(plan.content) ? undefined : await checks();
      const created = now(); // the claim's created_at, before the archive: the record's and the budget calibration's
      const designs = this.#designs(workspace.name, ticket);
      await checkRoutingNow(workspace.name, plan.content, configDir());
      const snapshot = await this.#budgets.prepare(await this.#snapshot(workspace, plan, designs), workspace.name, plan.points, created); // before the archive and the claim
      await verifyClaimHooks(snapshot); // the hooks, checked on the exact snapshot before anything is archived
      const approved = early ?? (await checks());
      // The claim validated: a runner an ended run left (its screenshot judgement's advice still running after a push) is
      // stopped right before its folder is archived and claimed again, so it never sees the new run's requests
      // (src/runner-advisory.ts); a Start refused before this leaves it and its advice running.
      await this.#runner.runners?.stop(workspace.name, ticket);
      await (existing === undefined ? undefined : archiveWithFindings(this.#store, existing));
      return { ...(await this.#claim(workspace, ticket, plan, images, queued ? 'rule' : { command: 'start', actor: 'unknown' }, snapshot, created, designs)), ...approved };
    });
    return this.#launch(claimed, { queued });
  }

  // The plan of a job from the Task file (readTask validates it, continues and builds_on too:
  // invalid_content), which must not be a draft. A job that builds on a ticket not merged starts from
  // its job's prepared commit; refused (builds_on_not_ready) when it has none to build on.
  async #plan(workspace: Workspace, ticket: string): Promise<Plan> {
    const content = await readTask(workspace, ticket);
    if (isDraft(content)) {
      throw new FactoryError('task_draft', `${TASK_DIR}/${ticket}.md is still the skeleton: the Context owner writes the Task with write_task first, then the user starts the job.`);
    }
    const fields = parseFrontMatter(content)!;
    const buildsOn = taskBuildsOn(fields);
    let commit: string | null = null;
    if (buildsOn !== null) {
      const point = await buildsOnPoint(this.#store.jobs, workspace.name, workspace.workCheckout, buildsOn);
      if (point === undefined) {
        throw notReadyAtStart(ticket, buildsOn);
      }
      commit = point === 'merged' ? null : point.commit;
    }
    const points = taskPoints(fields);
    return {
      base: fields.get('base')!, continues: taskContinues(fields), buildsOn: { ticket: buildsOn, commit }, branch: branchName(ticket, fields.get('title')!), content, review: taskReview(fields),
      fixSession: taskFixSession(fields), important: taskImportant(fields), points,
    };
  }

  // The claim's workflow snapshot (src/workflow-snapshot.ts): the Task's design claim admitted first, its waivers' approval and prototype checked (src/workflow-principles.ts, designs holding the verified bytes), its policy frozen in and every delivery route of the result checked for its Design review;
  // every layer's skills checked against the installed ones; invalid_content when either does not validate.
  #snapshot = (workspace: Workspace, plan: Plan, designs: DesignFreeze): Promise<Buffer> => designs.prepare(plan.content).then((design) => prepareWorkflowSnapshot(workspace, this.#settings.config, plan.content, plan.review, configDir(), { members: () => skillMembers() })
    .then((bytes) => (design === undefined ? bytes : designs.routes(designSnapshotBytes(bytes, design.policy))), (error: unknown) => Promise.reject(error instanceof WorkflowError ? new FactoryError('invalid_content', error.message) : error)));
  // One Start's or Restart's design claim checks (#snapshot's designs), with the ticket's History and the configured planning folder.
  #designs = (workspace: string, ticket: string): DesignFreeze => new DesignFreeze({ workspace, ticket, history: new TicketHistory(this.#settings.config.stateDir), planningDir: () => planningDir() });

  // The plan approval a new claim needs (src/plan-approval.ts checkPlanApproval) of the text the plan read: plan_approval_required without it where the workspace requires it. Only under the lock.
  // In required mode, or for a design claim (the text #snapshot admitted, a waiver's approval of it included), that text, carried into the claim's first copies; else admitted.
  async #approval(workspace: Workspace, ticket: string, plan: Plan): Promise<{ approved?: string; admitted?: string }> {
    const mode = await checkPlanApproval(workspace, ticket, configDir(), new TicketHistory(this.#settings.config.stateDir), plan.content);
    return mode === 'required' || claimsDesign(plan.content) ? { approved: plan.content } : { admitted: plan.content };
  }

  // The run queue's limit: the running jobs of every workspace (RUNNING_STATES), the ticket's own aside, are fewer than
  // max_running (ExecutionOptions.maxRunning: sf serve reads queue.json; without it, config.maxJobs); job_limit
  // otherwise. Only the queue's own start runs it, only under the lock.
  async #checkSlot(workspaceName: string, ticket: string): Promise<void> {
    const limit = this.#settings.maxRunning === undefined ? this.#settings.config.maxJobs : await this.#settings.maxRunning();
    const running = runningJobs(await this.#store.jobs.list()).filter((job) => !(job.workspace === workspaceName && job.ticket === ticket));
    if (running.length >= limit) {
      throw new FactoryError('job_limit', `${running.length} job${running.length === 1 ? '' : 's'} run (${running.map((job) => `${job.ticket} ${job.state}`).join(', ')}); the limit is ${limit}.`);
    }
  }

  // git fetch of the base from origin in the workspace's checkout (the run queue, before it
  // checks again whether a ticket it waits for is merged), under the workspace's Git lock; nothing
  // without an origin. fetch_failed when Git fails.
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

  // Writes the record of a new job in starting (the ticket's directory must be free); under the lock. Decided here, once: the job's Claude review (claude_review, its review_setup event), the session of its fix rounds (fix_session, its fix_session_setup event), its skills (synced, its skills event), whether it is important (important), its points (points, frozen), its engine (engine: always the workflow engine) and its write grant of the approved text (workflow_write_grant: taskWriteFiles; Restart claims again, so it recomputes); its Say and Settle are recorded as user_action events (user_actions). The plan's workflow snapshot is published in the job's directory before anything else, and archived with it.
  // by: who started it (the run queue, sf start, sf restart); snapshot: its bytes (#snapshot), whose pinned prototype designs publishes first. The claim records the lists of skills the snapshot gives its steps.
  async #claim(workspace: Workspace, ticket: string, plan: Plan, images: ResolvedImage[], by: Decider, snapshot: Buffer, created: string, designs: DesignFreeze): Promise<Claimed> {
    const { base, continues, buildsOn, branch } = plan;
    const worktree = this.#peers.handover.worktreePath(workspace.name, ticket);
    // The reviewers as the snapshot was settled: by what the workflow turns off, which a snapshot frozen with SF_REVIEW=off does not tell, and by the settings files' word, which that one holds too.
    const frozen = parseSnapshot(snapshot).payload.workflow;
    const setup = claudeReviewDecision(this.#settings.config, plan.review, this.#settings.config.review ? reviewsOff(frozen) : undefined, frozen.reviews?.claude_review);
    const fixSession = fixSessionDecision(this.#settings.config, plan.fixSession, workspace.name, ticket);
    // A Restart's claim releases the earlier run's agent scratch for good (agent-scratch.ts). A claim of the approved text freezes its write grant (the approved ## Files); an unapproved claim has none.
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
    // The prototype, then the workflow snapshot, before the decision row and the first job.json, over any left by a claim
    // that failed before its record; start_failed when either cannot be published.
    await designs.publish(this.#store.jobs.dir(workspace.name, ticket), snapshot);
    await writeWorkflowSnapshot(this.#store.jobs.dir(workspace.name, ticket), snapshot).catch((error: unknown) => {
      throw new FactoryError('start_failed', `The workflow snapshot could not be written (${(error as NodeJS.ErrnoException).code ?? String(error)}).`);
    });
    // The approval snapshot of the exact Task text the plan read (src/ready-to-test.ts); never refuses the claim.
    await freezeApprovedAcceptance(this.#store.jobs.dir(workspace.name, ticket), new TicketHistory(this.#settings.config.stateDir), job, plan.content);
    const write = async (): Promise<void> => {
      await this.#store.jobs.write(job);
      await this.#store.jobs.appendEvent(workspace.name, ticket, { ts: created, iteration: 0, state: { from: null, to: 'starting' } });
    };
    // The decision row of the new record, with its first settings snapshot (the Task's overrides as read here).
    const overrides = { review: plan.review ?? null, fix_session: plan.fixSession ?? null, important: plan.important };
    await (this.#store.decisions === undefined ? write() : this.#store.decisions.record(job, null, 0, 'create', { by, ticket: overrides }, write));
    await this.#store.jobs.appendEvent(workspace.name, ticket, { ts: created, iteration: 0, type: 'review_setup', ...setup });
    await this.#store.jobs.appendEvent(workspace.name, ticket, { ts: created, iteration: 0, type: 'fix_session_setup', ...fixSession });
    await publishClaimNote(this.#store.jobs, job, snapshot); // a failed calibration's one Stream note (src/execution/workflow-budget.ts)
    await publishStartWarnings(this.#store.jobs, job, workspace, configDir()); // what the workspace's settings make the job meet later
    // The steps' lists are the snapshot's.
    await recordSkills(this.#settings.config.stateDir, (record) => this.#store.jobs.appendEvent(workspace.name, ticket, { ts: created, iteration: 0, ...record }), {
      job: `${workspace.name}/${ticket}`, log: join(this.#store.jobs.dir(workspace.name, ticket), 'runner.log'), steps: stepLists(frozen),
    });
    return { workspace, ticket, base, continues, buildsOn, branch, worktree, images };
  }

  // The claimed job's worktree, then its first turn. kept (sf restart --keep-files): the previous job's files, saved
  // aside, carried into the worktree before the first turn from earlierBase, the previous job's base commit: copied, or
  // merged when the base changed them since; the prompt names those written (kept in the result) and those the base had changed;
  // the directory goes once they are carried over, and stays when the job could not start (named in the error) or a file was
  // not carried over (named in the log, src/execution/kept-files.ts). queued (the run queue's own start): a fetch of
  // the start branch that fails (fetch_failed, before any branch or worktree exists) removes the record claimed, so no
  // job is left and the queue tries again (src/queue.ts).
  // blocked: a failure that stops the launch before its Git lock (Restart's lock left held), handled as Git's.
  async #launch(claimed: Claimed, { kept, earlierBase = null, queued = false, blocked }: { kept?: Kept; earlierBase?: string | null; queued?: boolean; blocked?: FactoryError } = {}): Promise<{ branch: string; state: JobState; check_after_minutes: number; worktree: string; kept?: string[] }> {
    const { workspace, ticket, base, continues, buildsOn, branch, worktree } = claimed;
    const keptNote = kept !== undefined && kept.paths.length > 0 ? ` The files kept from the previous job are in ${kept.dir}.` : '';
    let carried: Carried | undefined;
    let baseCommit: string;
    try {
      if (blocked !== undefined) {
        throw blocked;
      }
      baseCommit = await this.#locks.gitLocked(workspace.name, () => this.#createWorktree(workspace.workCheckout, base, continues, buildsOn.commit, branch, worktree));
    } catch (error) {
      const failure = error instanceof FactoryError ? error : new FactoryError('start_failed', 'Git failed while creating the worktree.');
      await this.#locks.locked(async () => {
        const job = await this.#store.jobs.read(workspace.name, ticket);
        if (job !== undefined && job.state === 'starting') {
          if (queued && failure.code === 'fetch_failed') {
            // Nothing exists yet but the record this start claimed: it goes, as if never made.
            await rm(this.#store.jobs.dir(workspace.name, ticket), { recursive: true, force: true });
            return;
          }
          // from: starting (the guard above)
          await this.#store.transition({ ...job, worktree: null }, 'failed', 'launch', { code: failure.code, message: `${failure.message}${keptNote}` });
        }
      });
      throw new FactoryError(failure.code, `${failure.message}${keptNote}`);
    }
    const result = await this.#locks.locked(async () => {
      let job = await this.#store.jobs.read(workspace.name, ticket);
      if (job === undefined || job.state !== 'starting') {
        // Only the worktree this launch made goes, under the Git lock; other registrations are left alone (no prune).
        // A Git lock not taken or not released is logged like a failed removal: job_ended and keptNote still reach the caller.
        const failure = await this.#locks.gitLocked(workspace.name, () => removeOwnWorktree(workspace.workCheckout, worktree))
          .catch((error: unknown) => `the Git lock around removing the worktree failed: ${error instanceof Error ? error.message : String(error)}`);
        if (failure !== undefined) {
          console.error(`${workspace.name}/${ticket}: ${failure}`);
        }
        throw new FactoryError('job_ended', `The job for ${workspace.name}/${ticket} ended while it was starting.${keptNote}`);
      }
      job = { ...job, base_commit: baseCommit };
      await this.#store.jobs.write(job);
      try {
        await this.#storeJobRules(workspace, ticket, baseCommit);
      } catch (error) {
        // No Implementer session without the rules: the job fails with its worktree, which
        // sf restart removes once the cause is fixed.
        const failure = error instanceof FactoryError ? error : new FactoryError('rules_failed', 'The coding rules could not be collected or stored.');
        if (!(error instanceof FactoryError)) {
          console.error(error);
        }
        const message = `${failure.message} Fix it, then sf restart the ticket.${keptNote}`;
        // from: starting (checked when the job was read above)
        await this.#store.transition(job, 'failed', 'launch', { code: failure.code, message });
        throw new FactoryError(failure.code, message);
      }
      const findings = await this.#storeFindings(workspace.name, ticket);
      job = { ...job, findings_checklist: findings === '' ? null : createHash('sha256').update(findings, 'utf8').digest('hex') };
      // Files are kept only of a job with a base commit (restart-retirement.ts), so earlierBase is set beside kept.
      carried = kept === undefined ? undefined : await carryKept(kept, worktree, { from: earlierBase!, to: baseCommit, tmpRoot: join(this.#settings.config.stateDir, 'tmp') }, `${workspace.name}/${ticket}`);
      job = await this.storeImages(job, claimed.images);
      // from: starting (checked when the job was read above)
      // After the kept files, the approved text where the workspace requires approval (a design claim's admitted text): an edit since the claim reaches no first copy. Otherwise the checkout's, read once, unless it now makes a design claim the claim never admitted (the snapshot has no policy for it): then the admitted text.
      const text = claimed.approved ?? (await readFile(join(workspace.workCheckout, TASK_DIR, `${ticket}.md`), 'utf8').then((now) => (touchesDesign(now) ? claimed.admitted : now)));
      // The open notes of this text's check, for this prompt and the reviewers.
      const notes = text === undefined ? '' : await storeCheckNotes(this.#store.jobs, this.#settings.config.stateDir, workspace, job, text);
      job = await this.#store.transition(await this.syncTask(workspace, job, text), 'working', 'launch');
      // The first turn runs in the job's runner, with the images' blocks.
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

  // The job's coding rules, collected once at its first base commit and stored in its directory
  // (rules.md, rules.json): every Implementer session has them as its system prompt, the reviewers in their prompts.
  // Throws when they cannot be collected or stored, or when a file does not fit the workspace's budget (rulesBudget) whole (rules_over_budget): the job does not start without them.
  async #storeJobRules(workspace: Workspace, ticket: string, baseCommit: string): Promise<void> {
    const collected = await collectStartRules(workspace.workCheckout, baseCommit, {
      workspace: workspace.name, skip: workspace.rulesSkip ?? [], configDir: configDir(), ...(await rulesBudget(workspace.name, configDir(), this.#settings.config.rulesMaxBytes)),
    });
    await writeJobRules(this.#store.jobs.dir(workspace.name, ticket), collected);
  }

  // The job's <recurring_findings> block, made once at Start from the workspace's findings checklist
  // (src/findings-checklist.ts) and stored in its directory (findings.md) for every prompt that
  // opens an Implementer session; '' with SF_FINDINGS_CHECKLIST off, without the file, or when it
  // holds no check, and then nothing is stored. The checklist only helps, so it never stops a Start:
  // a file that cannot be read, or a findings.md that cannot be written, gives '' and a
  // findings_checklist_unavailable event with the error's message.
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

  // Checks the names, fetches the start branch (continues, else the base) when origin exists,
  // creates the branch and its worktree from it and returns the base commit. With buildsOnCommit
  // (the prepared commit of the ticket the job builds on) the branch is created at that commit of
  // the checkout instead, and nothing is fetched.
  async #createWorktree(checkout: string, base: string, continues: string | null, buildsOnCommit: string | null, branch: string, path: string): Promise<string> {
    const valid = async (name: string): Promise<boolean> => !name.startsWith('-') && (await runGit(checkout, ['check-ref-format', '--branch', name])).code === 0;
    if (!(await valid(base))) {
      throw new FactoryError('base_not_found', `The base "${base}" is not a valid branch name.`);
    }
    if (!(await valid(branch))) {
      throw new FactoryError('invalid_ticket', `"${branch}" is not a valid branch name.`);
    }
    const { commit } = buildsOnCommit !== null ? await buildsOnTarget(checkout, { ref: buildsOnCommit, commit: buildsOnCommit }) : await resolveTarget(checkout, await startBranch(checkout, base, continues));
    if ((await runGit(checkout, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).code === 0) {
      throw new FactoryError('branch_exists', `The branch ${branch} already exists in the checkout.`);
    }
    await mkdir(join(path, '..'), { recursive: true, mode: 0o700 });
    // From the commit, not its ref: a fetch outside the factory may move the ref in between.
    await addWorktree(checkout, path, branch, { create: true, ref: commit });
    return commit;
  }

  // The Task file of the checkout, copied into the worktree before every Implementer turn. The
  // version copied is the one the Implementer was last given: kept as task.md in the job
  // directory, and recorded as the job's version (recordTask). text: the Task text to copy instead of
  // the checkout's file (the launch's approved text). Returns the job.
  async syncTask(workspace: Workspace, job: Job, text?: string): Promise<Job> {
    const content = await this.copyTask(workspace, job, text);
    if (content === undefined) {
      return job;
    }
    if ((await this.#store.jobs.readTaskCopy(job.workspace, job.ticket)) !== content) {
      await this.#store.jobs.writeTaskCopy(job.workspace, job.ticket, Buffer.from(content, 'utf8'));
    }
    return this.recordTask(job, content);
  }

  // The Task file's version the job works from: its sha256 in job.json, written when it changed.
  async recordTask(job: Job, content: string): Promise<Job> {
    const sha256 = taskSha256(content);
    if (job.task_sha256 === sha256) {
      return job;
    }
    const next: Job = { ...job, task_sha256: sha256 };
    await this.#store.jobs.write(next);
    return next;
  }

  // Copies the checkout's Task file into the worktree, where the Implementer reads it, and the same
  // bytes into the job directory as the reviewers' copy (review-task.md). Called alone on Resume of
  // a review round, it leaves task.md, what the Implementer was last given, as it is, so its next
  // prompt carries the change. text: the Task text to copy instead of the checkout's file (syncTask's).
  // Returns the text copied; undefined without a worktree.
  async copyTask(workspace: Workspace, job: Job, text?: string): Promise<string | undefined> {
    if (job.worktree === null) {
      return undefined;
    }
    const content = text !== undefined ? Buffer.from(text, 'utf8') : await readFile(join(workspace.workCheckout, TASK_DIR, `${job.ticket}.md`));
    const path = join(await ownTaskDir(job.worktree), `${job.ticket}.md`);
    const info = await lstatOrMissing(path);
    if (info !== undefined && !info.isFile()) {
      console.error(`replaced ${path}: it was not a file`);
      if (info.isDirectory()) { // the rename cannot replace a folder; a link it replaces
        await rm(path, { recursive: true, force: true });
      }
    }
    await writeFileAtomic(path, content, 0o644);
    await this.#store.jobs.writeReviewTask(job.workspace, job.ticket, content);
    return content.toString('utf8');
  }

  // The job's images: copied into its directory (attachments/, the copy its agents are
  // given) and into the worktree's .software-factory/<ticket>/ (kept out of Git as the Task file
  // there), each replacing the copy before; recorded in job.json (absent with none) and logged with
  // an attachments event. A job that had none and gets none is left as it is. Returns the job.
  async storeImages(job: Job, images: ResolvedImage[]): Promise<Job> {
    const { workspace, ticket } = job;
    if (images.length === 0 && job.attachments === undefined) {
      return job;
    }
    const dirs = [this.#store.jobs.attachmentsDir(workspace, ticket), ...(job.worktree !== null ? [join(await ownTaskDir(job.worktree), ticket)] : [])];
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

  // Removes the sandbox's placeholder files from the worktree; a failure is logged and the steps
  // that follow (Patch, MR commit) still skip them.
  removePlaceholders(cwd: string): Promise<string[]> {
    return removeSandboxPlaceholders(cwd).catch((error: unknown) => {
      console.error(error);
      return [];
    });
  }

  // sf restart: the ticket starts again from its current Task file, as a new job on a fresh worktree and branch from
  // the Task's base, for a job that is paused, parked on a usage limit, aborted, failed or needs the user, on the
  // workflow engine whatever engine the old job ran on. The old job is retired (its runner stopped, its worktree and its branch set aside, its
  // directory archived), its branch only when it has no commit beyond the job's base and was never pushed;
  // otherwise nothing is touched (restart_refused), as with a Task text without the approval its workspace requires
  // (plan_approval_required). A refusal of the last check of the routing puts the old worktree and branch back
  // (restart-retirement.ts); once the new claim is recorded they are dropped. keepFiles: the old worktree's changed
  // and new files go into the new worktree before the first turn, whose prompt says so.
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
      // Every image the Task file refers to must be usable, and the claim valid, before anything changes.
      const images = await resolveTaskImages(checkout, ticket, plan.content);
      const checkRouting = (): Promise<void> => checkRoutingNow(workspaceName, plan.content, configDir());
      const designs = this.#designs(workspaceName, ticket); // the design claim checked at the probe and again at the final claim's preparation
      // The early probe: before the runner stops, the claim validated as it would be now, its hooks
      // checked on its exact snapshot, before anything is retired (hooked: the snapshot they were checked on).
      await checkRouting();
      const hooked = await this.#snapshot(workspace, plan, designs);
      await verifyClaimHooks(hooked);
      // The approval the workspace requires, before the runner stops and the kept files, the branch or the worktree are touched.
      const approved = await this.#approval(workspace, ticket, plan);
      // Checked before anything changes, and again in the Git lock that sets the branch aside (restart-retirement.ts),
      // once the runner has stopped: nothing can add a commit between that check and the retirement.
      const branchCheck = async (): Promise<boolean> => {
        const oldExists = await restartableBranch(checkout, await restartedFrom(this.#store.jobs, old, checkout)); // a held delivery's own commit is not the user's
        if (plan.branch !== old.branch && (await runGit(checkout, ['rev-parse', '--verify', '--quiet', `refs/heads/${plan.branch}`])).code === 0) {
          throw new FactoryError('branch_exists', `The branch ${plan.branch} of the current Task file already exists in the checkout.`);
        }
        return oldExists;
      };
      await this.#locks.gitLocked(workspaceName, branchCheck);
      const created = now(); // the new run's created_at, before the runner stops: the record's and the budget calibration's
      await this.#peers.control.endSession(workspaceName, ticket);
      // The kept files staged, the job checked again, the claim prepared, the old worktree and branch set aside reversibly, then archived and claimed (restart-retirement.ts).
      const done = await retireAndClaim({
        ports: { store: this.#store, locks: this.#locks, settings: this.#settings }, old, checkout, worktree: old.worktree ?? this.#peers.handover.worktreePath(workspaceName, ticket), keepFiles, checkRouting, branchCheck,
        // A fresh snapshot only shows that the claim is still valid: the claim's bytes are the early probe's, whose hooks were verified, with the budget fuse at this run's created_at.
        prepare: () => this.#snapshot(workspace, plan, designs).then(() => this.#budgets.prepare(hooked, workspaceName, plan.points, created)),
        claimWith: async (snapshot) => ({ ...(await this.#claim(workspace, ticket, plan, images, { command: 'restart', actor: 'unknown' }, snapshot, created, designs)), ...approved }),
      });
      return { claimed: done.claim, kept: done.saved, earlierBase: old.base_commit, archived: done.archived, retired: done.retired };
    });
    // The new claim recorded: the old worktree and branch held aside go (a failure is logged; the launch goes on,
    // unless the Git lock was left held and could not be freed: the launch then fails as if Git had).
    const blocked = await discardRestartHold(this.#locks, workspaceName, ticket, retired, join(this.#settings.config.stateDir, 'locks', `git-${workspaceName}.lock`));
    const { kept: written = [], ...started } = await this.#launch(claimed, { kept, earlierBase, blocked });
    return { ...started, archived, branch_deleted: retired.branch, kept: written };
  }

}
