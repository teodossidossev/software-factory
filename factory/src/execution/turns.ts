// Manages Implementer sessions, publishes iterations, and starts Fix turns.
// Replay a saved Fix before starting another turn.
import { join, resolve as resolvePath, sep } from 'node:path';
import { type ImageRef, jobAttachment, type ResolvedImage, resolveTaskImages, sameImages } from '../attachments.js';
import { targetBranch } from '../continues.js';
import type { DecisionNote } from '../decision-records.js';
import { FactoryError } from '../errors.js';
import { checkStagedState, type FixStage, hasStagedFix, headingTitle, type Onto, sameTaskBase, stagedFix, withoutPointerSuffixes } from '../fix-history.js';
import { runGit } from '../git.js';
import { worktreeTree } from '../guard.js';
import { attachWorktree, branchFree, checkBranchFree, isAncestor } from '../handoff.js';
import { batchStale } from '../workflow-decision-records.js';
import { OWN_HANDLERS } from '../workflow-schema.js';
import { iterationTime } from '../iteration-time.js';
import { jobUserMessages } from '../job-stream.js';
import { claudeReviews, type FileChange, type Handover, type Job, type JobState, now, type PauseStep } from '../jobs.js';
import { answerFix, CHECKS_NAME, escalationMessage, headings, type LedgerEntry, roundProgress, userFixItems } from '../ledger.js';
import { buildPatch, changedFilesSection, fileChanges, iterationDelta, notificationLine, type Patch, treeChanges } from '../patch.js';
import { factoryPrompt, iterationCost, roundUsd } from '../prompts.js';
import { DENIED_TOOLS, type Marks, marksOf } from '../rules.js';
import { configDir, type Workspace } from '../registry.js';
import { checkIteration } from '../rule-checks.js';
import { copyRulesRecord } from '../rules-docs.js';
import { fixContent } from '../review.js';
import { reviewBase } from '../review-base.js';
import { endSession, type IdleOutcome, type ImplementerSession } from '../session.js';
import { mayTouch, parseFrontMatter, readTask, TASK_DIR, taskScope } from '../task-file.js';
import { TicketHistory } from '../ticket-history.js';
import { usageLimit, type UsageLimit } from '../usage-limit.js';
import type { RunnerRequest } from '../runner.js';
import { jobSkills, turnSkills } from '../skills.js';
import type { JobStorePort, LivePort, LockPort, RunnerPort, SettingsPort, StopPort } from './ports.js';
import { checkNotInCheckout } from './errors.js';
import { evidenceLines } from './evidence-lines.js';
import { createImplementerSession, LOGIN_EXHAUSTED_CODE, LOGIN_EXHAUSTED_MESSAGE, loginRecovery } from './implementer-adapter.js';
import { changeNote, type FixPack, fixSectionBlock, freshFixPrompt, implementCommand, readJobFindings, resumedFixPrompt } from './prompts.js';
import { exists, type FixOptions, type Live } from './shared.js';
import type { WorkflowPorts } from './workflow-dispatch-recovery.js';
import { requestHold } from './workflow-decisions.js';
import { reviewLimits, reviewRules } from './workflow-step-model.js';
import { appendKeyedFix } from './continuation-effects.js';
import { goOnChoice, journaledChoice, journaledLaunch, journaledLedger, journaledReset, launchKey, planLaunch } from './continuation-journal.js';
import { recordBatchSettles } from '../user-actions.js';
import { applyRecoveryFix, checkRecoveryFix, type LandingRecovery } from './auto-land-recovery.js';
import { publishHold } from './agent-holds.js';
import { CONFLICT_TITLE, markersLeft, mergedBaseline, moveOnto } from './onto-target.js';
import { rowFix, unsentFix } from './reader-fix.js';
import { settledBeforeStop } from './workflow-budget.js';
import { iterationLimitMessage, judgeRound, stalledRoundsText } from './workflow-settled-round.js';
import { UserTurns } from './user-turns.js';

type Success = Extract<IdleOutcome, { ok: true }>;

// A Fix whose job is working. images are there only for a fresh session, and change is the paused edit
// of the Task that a resumed one has not read.
interface AppliedFix { job: Job; workspace: Workspace; text: string; images: ResolvedImage[] | undefined; change: { diff: string | undefined } | undefined }

export { iterationLimitMessage };

// Guard, Conflict and Checks enter the workflow Fix step without a review edge.
const entersFixStep = (title: string | null | undefined): boolean => title === 'Guard' || title === CONFLICT_TITLE || title === CHECKS_NAME;

async function worktreeOnDisk(job: Job): Promise<void> {
  if (job.worktree === null || !(await exists(job.worktree))) {
    throw new FactoryError('worktree_missing', `The worktree of ${job.workspace}/${job.ticket} is missing; sf reset the ticket and start again.`);
  }
}

export interface TurnsControl {
  clean(job: Job, iteration: number, cwd: string): Promise<void>;
  park(job: Job, step: PauseStep, limit: UsageLimit, prepared?: { at: string; result?: string }): Promise<void>;
  request(workspaceName: string, ticket: string, request: Exclude<RunnerRequest, { kind: 'turn' }>): Promise<unknown>;
  taskChange(workspace: Workspace, job: Job): Promise<{ diff: string | undefined; sha256: string } | undefined>;
  readonly recovery: Pick<LandingRecovery, 'idleIfMergeConflict'>;
}

export interface TurnsHandover {
  askForChanges(job: Job, workspace: Workspace): Promise<Job>;
  checkHandedOverJob(job: Job, command: string): Handover;
  worktreePath(workspace: string, ticket: string): string;
}

export interface TurnsMr { stopForOpenRebase(job: Job, live: Live, note?: DecisionNote): Promise<boolean>; mrIdle(job: Job, live: Live, outcome: IdleOutcome): Promise<void>;
  retryMrInRunner?(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number; branch: string }> }

export interface TurnsReviews {
  startReview(job: Job): Promise<void>;
  readonly quickFix: { published(job: Job): Promise<Job> };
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
  readonly #peers: TurnsPeers;
  readonly #history: TicketHistory;

  readonly #user: UserTurns;

  constructor(store: JobStorePort, locks: LockPort, sessions: LivePort, runner: RunnerPort, settings: SettingsPort, stop: StopPort, peers: TurnsPeers) {
    this.#store = store;
    this.#locks = locks;
    this.#sessions = sessions;
    this.#runner = runner;
    this.#settings = settings;
    this.#stop = stop;
    this.#peers = peers;
    this.#history = new TicketHistory(settings.config.stateDir);
    this.#user = new UserTurns(store, locks, sessions, settings, peers, { session: (job, workspace) => this.session(job, workspace), resumeFix: async (job) => (await this.resumeFix(job)) || this.#sendUnsent(job), rowFix: (job) => this.#rowFix(job), reopen: (job, workspace) => this.#reopen(job, workspace), withChange: (prompt, ticket, change) => this.withChange(prompt, ticket, change), imagesLine: (job) => this.imagesLine(job) });
  }

  // The change is relative to the Task copy the Implementer last received.
  withChange(prompt: string, ticket: string, change: { diff: string | undefined } | undefined): string {
    return change === undefined ? prompt : `${prompt}\n\n${changeNote(ticket, change.diff)}`;
  }

  imagesLine(job: Job): { dir: string; names: string[] } | undefined {
    const attachments = job.attachments ?? [];
    if (attachments.length === 0 || job.worktree === null) {
      return undefined;
    }
    return { dir: join(job.worktree, TASK_DIR, job.ticket), names: attachments.map((image) => image.name) };
  }

  // Call in the runner.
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
    const session = createImplementerSession({ store: this.#store, locks: this.#locks, settings: this.#settings }, job, workspace, (outcome) => this.#idle(job.workspace, job.ticket, outcome));
    this.#sessions.live.set(key, { workspace, session, cwd: job.worktree });
    return session;
  }

  #idle(workspaceName: string, ticket: string, outcome: IdleOutcome): Promise<void> {
    return this.#locks.locked(async () => {
      const live = this.#sessions.live.get(`${workspaceName}/${ticket}`);
      const read = await this.#store.jobs.read(workspaceName, ticket);
      // A prompt may have arrived after the queue drained. The next idle callback publishes.
      if (live === undefined || read === undefined || live.session.busy) {
        return;
      }
      if (read.state !== 'working' && read.state !== 'preparing_mr') {
        return;
      }
      const job = await this.#recordSessionCost(read, outcome);
      // Release the sandbox's leftover config lock before handing the worktree over.
      await this.#sessions.afterSession(job, job.iteration + 1);
      // Remove placeholders before publishing a Patch or committing, even when the turn failed.
      await this.#peers.control.clean(job, job.iteration + 1, live.cwd);
      const result = outcome.settled?.ref?.path;
      const note: DecisionNote | undefined = result === undefined ? undefined : { results: [result] };
      // Stop for an open rebase before handling the outcome, including a hold or usage limit.
      try {
        if (await this.#peers.mr.stopForOpenRebase(job, live, note)) {
          return;
        }
      } catch (error) {
        // MR preparation rechecks for a rebase. Uncertainty blocks iteration publication.
        console.error(error);
        if (job.state === 'working') {
          await this.#publishFailed(job, note);
          return;
        }
      }
      if (job.state === 'preparing_mr') {
        if (await this.#peers.reviews.holdsMr(job, (held) => this.#peers.mr.mrIdle(held, live, outcome), outcome.ok && !job.mr_conflict_turn)) {
          return;
        }
        await this.#peers.mr.mrIdle(job, live, outcome);
        return;
      }
      // Handle a guarded launch's hold before parking for a usage limit.
      if (await publishHold(this.#holdPorts(), job, outcome, { action: 'publish', note })) {
        return;
      }
      // Use the reset time saved at settlement when it is available.
      const prepared = outcome.settled?.limit;
      const limit = prepared?.kind === 'login' ? undefined : prepared ?? (!outcome.ok && (outcome.code === 'session_failed' || outcome.code === 'turn_failed') ? usageLimit(outcome.message, new Date(), 'claude') : undefined);
      if (limit !== undefined) {
        await this.#peers.control.park(job, 'turn', limit, prepared === undefined ? undefined : { at: prepared.at, ...(result === undefined ? {} : { result }) });
        return;
      }
      // Save the login retry count with the park so a restart keeps the same budget.
      if (!outcome.ok) {
        const at = outcome.settled?.at ?? now();
        const login = loginRecovery(outcome, job, at);
        if (login?.kind === 'park') {
          await this.#peers.control.park({ ...job, login_retries: login.retries }, 'turn', login.limit, { at, ...(result === undefined ? {} : { result }) });
          return;
        }
        if (login?.kind === 'exhausted') {
          await this.#store.transition(job, 'needs_human', 'publish', { code: LOGIN_EXHAUSTED_CODE, message: LOGIN_EXHAUSTED_MESSAGE }, undefined, note);
          return;
        }
      }
      if (await this.#peers.control.recovery.idleIfMergeConflict(job, live, outcome)) {
        return;
      }
      if (!outcome.ok) {
        // Account for finished sessions first so exceeding the cost cap takes precedence.
        if (await settledBeforeStop(this.#holdPorts(), job)) {
          return;
        }
        await this.#store.transition(job, 'needs_human', 'publish', { code: outcome.code, message: outcome.message }, undefined, note);
        return;
      }
      try {
        const onto = job.last_applied_fix?.n === job.iteration ? await this.#savedOnto(job, job.iteration) : undefined;
        const marked = onto?.files === undefined ? [] : await markersLeft(live.cwd, onto, await worktreeTree(live.cwd, job.base_commit!));
        if (marked.length > 0) {
          if (await settledBeforeStop(this.#holdPorts(), job)) {
            return;
          }
          const message = `The change conflicts with origin/${targetBranch(job)}: the merge had conflicts in ${onto!.files!.join(', ')}; conflict markers are left in ${marked.join(', ')}.`;
          await this.#store.transition(job, 'needs_human', 'publish', { code: 'mr_conflict', message: message.slice(0, 1000) }, undefined, note);
          return;
        }
        const onTarget = job.target_commit !== null && job.target_commit !== job.base_commit && (await isAncestor(live.cwd, job.target_commit, 'HEAD'));
        const rebased = onTarget ? { ...job, base_commit: job.target_commit, mr_conflict_turn: false } : job;
        const based = { ...rebased, base_commit: await reviewBase(live.cwd, { recorded: rebased.base_commit!, tip: 'HEAD', target: targetBranch(job) }) };
        const { job: published, changes } = await this.publish(based, live, outcome, await buildPatch(live.cwd, based.base_commit!), []);
        const escalated = await this.#answerFix(published, live.cwd, outcome.text);
        const escalation = escalated.length > 0 ? { code: 'escalated', message: escalationMessage(escalated) } : undefined;
        const stop = { ...(escalation !== undefined ? { classic: escalation } : {}), lines: [notificationLine(changes)], note, expect: ['claude_review', 'codex_gate', ...OWN_HANDLERS] };
        if ((await this.#settings.steps?.gate(published, 'turn', { status: escalation === undefined ? 'pass' : 'needs_human' }, stop))?.go === false) {
          return;
        }
        if (escalation !== undefined) {
          await this.#store.transition(published, 'needs_human', 'publish', await requestHold(this.#holdPorts(), published, escalation), [notificationLine(changes)], note);
          return;
        }
        await this.#peers.reviews.startReview(await this.#store.transition(published, 'awaiting_review', 'publish', undefined, [notificationLine(changes)], note));
      } catch (error) {
        console.error(error);
        await this.#publishFailed(job, note);
      }
    });
  }

  // Call under the operation lock. Reread the job because publication may have advanced
  // the iteration or started review before it failed.
  async #publishFailed({ workspace, ticket, created_at: run }: Job, note: DecisionNote | undefined): Promise<void> {
    const current = await this.#store.jobs.read(workspace, ticket);
    if (current?.created_at !== run || (current.state !== 'working' && current.state !== 'awaiting_review')) {
      return;
    }
    const failure = { code: 'publish_failed', message: 'The Report and Patch could not be published.' };
    if (current.state === 'working') {
      await this.#store.transition(current, 'needs_human', 'publish', failure, undefined, note);
    } else {
      await this.#store.transition(current, 'needs_human', 'verdict', failure, undefined, note);
    }
  }

  // Call under the operation lock. Check the contested section against the Task copy
  // the reviewers read.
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
    // Untracked test files also count as evidence for a named test.
    const testNamed = async (name: string): Promise<boolean> =>
      (await runGit(cwd, ['grep', '--untracked', '-q', '-F', '-e', name, '--', '*test*', '*spec*'])).code === 0;
    const userMessages = (await jobUserMessages(this.#store.jobs, job.workspace, job.ticket)).filter((m) => m.iteration <= job.iteration).map((m) => m.text);
    // Remove Fix pointer suffixes so contests can cite the original headings.
    const answered = await answerFix(ledger, report, fix, { lines, testNamed, sections: headings(withoutPointerSuffixes(task)), userMessages });
    await this.#store.jobs.writeLedger(job.workspace, job.ticket, answered.ledger);
    return answered.escalated;
  }

  async #marks(workspace: Workspace, job: Job): Promise<(path: string) => Marks> {
    let declared: string[] = [];
    let scope: string[] | undefined;
    try {
      const fields = parseFrontMatter(await readTask(workspace, job.ticket)) ?? new Map<string, string>();
      declared = mayTouch(fields);
      scope = taskScope(fields);
    } catch (error) {
      console.error(error);
    }
    return marksOf(declared, scope, (await reviewRules(this.#holdPorts(), job)).sensitivePaths);
  }

  // An unreadable saved move is logged and treated as absent.
  #savedOnto(job: Job, n: number): Promise<Onto | undefined> {
    return this.#store.jobs.readFixLedger(job.workspace, job.ticket, n).then((stage) => stage?.onto, (error: unknown) => void console.error(error));
  }

  // Use the clean merge as the review baseline so the delta excludes the target's changes.
  // After a conflict, review the whole change against the new base.
  async publish(job: Job, live: Live, outcome: Success, built: Patch, extraSections: string[]): Promise<{ job: Job; changes: FileChange[] }> {
    const { workspace: workspaceName, ticket } = job;
    const number = job.iteration + 1;
    const total = outcome.result.total_cost_usd ?? null;
    const previous = number > 1 ? await this.#store.jobs.readMeta(workspaceName, ticket, number - 1) : undefined;
    const marks = await this.#marks(live.workspace, job);
    const changes = await fileChanges(live.cwd, job.base_commit!, built.files, marks);
    const commitTree = await worktreeTree(live.cwd, job.base_commit!);
    // Count added lines for rule checks from the full change when the Patch was truncated.
    const checked = await checkIteration({ workspace: live.workspace, ticket, configDir: configDir(), files: changes, patch: built.patch, truncated: built.truncated, previous, earlier: (n) => this.#store.jobs.readMeta(workspaceName, ticket, n), counts: (paths) => treeChanges(live.cwd, job.base_commit!, commitTree, paths) });
    const clean = job.clean?.iteration;
    const baseline = clean === undefined ? undefined : await this.#store.jobs.readMeta(workspaceName, ticket, clean).catch((error: unknown): undefined => {
      console.error(error);
      return undefined;
    });
    const onto = clean === undefined ? undefined : await this.#savedOnto(job, clean);
    // If Git cannot list the merged files, keep the baseline's old base so review skips the delta.
    const from = baseline !== undefined && onto !== undefined && onto.files === undefined && onto.target === job.base_commit
      ? await mergedBaseline(live.cwd, baseline, onto, marks).catch((error: unknown) => {
        console.error(error);
        return baseline;
      }) : baseline;
    const delta = clean === undefined ? {} : { delta: await iterationDelta(live.cwd, clean, from, { tree: commitTree, truncated: built.truncated, files: changes, base_commit: job.base_commit! }) };
    const sections = [outcome.text.trim() || '(The Implementer wrote no report text.)', ...extraSections, changedFilesSection(built.files, built.truncated, changes), ...(checked.section === undefined ? [] : [checked.section])];
    if (outcome.denials.length > 0) {
      sections.push(['## Denied actions', '', ...outcome.denials.map((tool) => `- ${tool}`)].join('\n'));
    }
    // Copy the rules before the Report marks the iteration complete.
    await copyRulesRecord(this.#store.jobs.dir(workspaceName, ticket), this.#store.jobs.iterationDir(workspaceName, ticket, number));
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
        ...(outcome.settled?.ref === undefined ? {} : { implementer_result: outcome.settled.ref }),
      },
    });
    return { job: await this.#peers.reviews.quickFix.published({ ...job, iteration: number, ...(job.unpublished_cost_usd !== undefined ? { unpublished_cost_usd: 0 } : {}) }), changes };
  }

  // Call under the operation lock. Record missing batch settlements before replay.
  // Journal the review launch before transitioning so it can be resumed after a crash.
  async goOn(job: Job, ledger: LedgerEntry[]): Promise<JobState> {
    const { workspace: workspaceName, ticket, iteration } = job;
    await recordBatchSettles(this.#store.jobs, workspaceName, ticket, iteration, ledger);
    const fix = userFixItems(ledger, iteration);
    const choice = await goOnChoice(this.#store.jobs, job, claudeReviews(job), fix.items.length > 0);
    if (choice === 'fix') {
      const decided = fix.items.filter((item) => item.userNote !== undefined).map((item) => item.id).join(', ');
      // A Fix the user chose from a stop bypasses the review round limit.
      await this.fix(job, fixContent(`The user settled the stop (${job.error?.code}): ${decided} to fix.`, fix.items, 'the user'), { ledger: fix.ledger, fromStop: true, byUser: true }, { by: { command: 'settle', actor: 'user' } });
      return 'working';
    }
    await worktreeOnDisk(job);
    await journaledReset(this.#store.jobs, job, 'gate');
    if (choice === 'rerun_review') await journaledReset(this.#store.jobs, job, 'review');
    await planLaunch(job, 'review', iteration, null);
    await this.#peers.reviews.startReview(await this.#store.transition(job, 'awaiting_review', 'go_on'));
    return (await this.#store.job(workspaceName, ticket)).state;
  }

  // Check the settlement without changing the job or worktree.
  async admitGoOn(job: Job, ledger: LedgerEntry[]): Promise<void> {
    return userFixItems(ledger, job.iteration).items.length === 0 ? worktreeOnDisk(job) : this.admitFix(job);
  }

  // The step can name a future Fix attempt. Without it, use the active attempt's override.
  // A detached worktree that needs to switch back to its branch fails admission.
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

  checkFix(job: Job): void {
    checkNotInCheckout(job);
    if (job.state !== 'awaiting_review' && job.state !== 'ready_for_human_review') {
      throw new FactoryError('invalid_state', `request_fix needs awaiting_review or ready_for_human_review; the job is ${job.state}.`);
    }
  }

  // Call under the operation lock. A saved Fix uses its staged inputs and skips a new judgement.
  // Finish its saved worktree move before launching. The same iteration cannot apply a Fix twice.
  async fix(current: Job, content: string, options: FixOptions = {}, note?: DecisionNote): Promise<{ iteration: number; check_after_minutes: number }> {
    const applied = await this.#applyFix(current, content, options, note);
    const { workspace } = applied;
    const { job, prompt, images } = await this.#fixPrompt(applied);
    await journaledLaunch(job, 'fix', job.iteration, null, () => this.session(job, workspace).send(factoryPrompt(prompt, job.ticket, job.iteration + 1, this.imagesLine(job), job.base_commit, workspace.testCommand !== undefined), DENIED_TOOLS, images, 'factory', undefined, undefined, launchKey(job)));
    return { iteration: job.iteration + 1, check_after_minutes: this.#settings.config.checkAfterFixMin };
  }

  // Everything of a Fix up to its state change. The caller sends the prompt. step names a Fix step that
  // the workflow has yet to enter, whose turn a message starts: then the message proves the launch.
  async #applyFix(current: Job, content: string, options: FixOptions, note?: DecisionNote, step?: string): Promise<AppliedFix> {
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
      checkNotInCheckout(job);
      checkStagedState(job);
    } else if (fromTests) {
      if (job.state !== 'preparing_mr') {
        throw new FactoryError('invalid_state', `A Tests Fix needs preparing_mr; the job is ${job.state}.`);
      }
    } else if (!(fromStop && job.state === 'needs_human')) {
      this.checkFix(job);
    }
    let judged: Pick<Job, 'stalled_fixes' | 'least_open'> = {};
    if (!overLimit) {
      const before = await this.#store.jobs.readLedger(workspaceName, ticket);
      const round = roundProgress(before, ledger ?? before, job.least_open);
      // Use the same limit for judging the round, publishing the stop, and reporting the refusal.
      const { stalled_review_rounds: limit } = await reviewLimits(this.#holdPorts(), job);
      const { value: max, frozen } = limit;
      const { counts: { stalled_fixes: stalled, least_open }, message } = judgeRound(job, round, limit);
      judged = { stalled_fixes: stalled, least_open };
      if ((await journaledChoice(job, 'fix', () => (message !== undefined ? 'refuse' : 'launch'))) === 'refuse') {
        // Save the open findings so Accept can list them as unapplied on the merge request screen.
        if (ledger !== undefined) await this.#store.jobs.writeLedger(workspaceName, ticket, ledger);
        // Replay can keep a refusal even when the new judgement has no message.
        // Only a frozen limit can produce a decision request here.
        // The current workflow attempt must have the review result for the request to be staged.
        const limited = { code: 'iteration_limit', message: iterationLimitMessage(stalled, max, round, job.iteration, frozen) };
        const error = frozen ? await requestHold(this.#holdPorts(), { ...job, ...judged }, limited) : limited;
        await this.#store.transition({ ...job, ...judged }, 'needs_human', 'fix', error, undefined, { ...note, by: 'rule' });
        throw new FactoryError('iteration_limit', frozen ? `${stalledRoundsText(stalled, max)} The job needs the user.` : `${stalled} of the job's review rounds made no progress (SF_MAX_ITERATIONS is ${max}); the job needs the user.`);
      }
    }
    const workspace = await this.#settings.resolve(workspaceName);
    const free = job;
    await this.#locks.gitLocked(workspaceName, () => checkBranchFree(workspace.workCheckout, free.worktree, free.branch, ticket));
    // For Guard, Conflict and Checks, read whether the Fix needs a fresh session before it has an attempt.
    // Resolve images before reopening the worktree or saving the Fix.
    const enters = entersFixStep(staged === undefined ? title : headingTitle(((await this.#store.jobs.readFix(workspaceName, ticket, { kind: 'iteration', n: job.iteration })) ?? '').split('\n')[0]!));
    const images = await this.#freshImages(job, workspace, enters || step !== undefined ? () => this.#settings.steps?.freshAt?.(job, step) : undefined);
    const fresh = images !== undefined;
    if (job.state === 'ready_for_human_review') {
      job = await this.#reopen(job, workspace);
    }
    const fix = job.iteration;
    // Detect paused Task edits before adding the factory's Fix section.
    const changed = job.task_sha256 === undefined || job.worktree === null || fresh ? undefined : await this.#peers.control.taskChange(workspace, job);
    // On replay, compare the Task base so the saved Fix itself does not look like a paused edit.
    const change = changed !== undefined && staged !== undefined && (await sameTaskBase(this.#store.jobs, job, await readTask(workspace, ticket))) ? undefined : changed;
    // Stage the full decision note, including the settings it used, before writing the Fix.
    // Replay must record that decision even if the workspace settings changed.
    const stage: FixStage = staged ?? { ledger: ledger ?? null, action: fromTests ? 'tests' : 'fix', by: byUser ? 'you' : 'factory', counts: { ...counts, ...judged }, ...(note === undefined ? {} : { note }), ...(options.onto === undefined ? {} : { onto: options.onto }) };
    const appended = await appendKeyedFix(workspace, this.#store.jobs, this.#history, job, fix, content, title, stage);
    if (entersFixStep(headingTitle(appended.fullFix.split('\n')[0]!))) await this.#settings.steps?.enterGuardFix?.(job);
    const applied = (await this.#store.jobs.readFixLedger(workspaceName, ticket, fix)) ?? stage;
    if (applied.onto !== undefined) {
      job = await moveOnto({ store: this.#store, settings: this.#settings, locks: this.#locks }, job, applied.onto);
    }
    if (applied.ledger !== null) {
      // Save the ledger first so replay can recover a missing batch Settle event from it.
      await journaledLedger(this.#store.jobs, job, 'fix', () => ({ ledger: applied.ledger! }));
      await recordBatchSettles(this.#store.jobs, workspaceName, ticket, job.iteration, applied.ledger);
    }
    job = await this.#peers.start.syncTask(workspace, job);
    // Clear the prepared commit so it cannot be pushed after this Fix starts.
    const marked = { ...job, ...applied.counts, last_applied_fix: { n: fix, visibility: appended.visibility }, prepared_commit: null };
    const counted = applied.action === 'tests' ? marked : { ...marked, fixes: job.fixes + 1 };
    // Stage the keyed launch before the transition so replay can send a missing Fix prompt.
    await (step === undefined ? planLaunch(job, 'fix', job.iteration, null) : undefined);
    job = fromLanding ? await applyRecoveryFix(this.#store, counted, applied.note)
      : (staged === undefined ? applied.action === 'tests' : job.state === 'preparing_mr')
        ? await this.#store.transition(counted, 'working', 'tests', undefined, undefined, applied.note)
        : await this.#store.transition(counted, 'working', 'fix', undefined, undefined, applied.note);
    return { job, workspace, text: appended.fullFix, images, change };
  }

  // The Task's pictures where the Fix gets a fresh session, otherwise undefined.
  async #freshImages(job: Job, workspace: Workspace, ahead?: () => Promise<boolean | undefined> | undefined): Promise<ResolvedImage[] | undefined> {
    const fresh = (await this.#settings.steps?.override(job, 'fix'))?.fresh ?? (await ahead?.()) ?? (job.fix_session === 'fresh');
    return fresh ? resolveTaskImages(workspace.workCheckout, job.ticket, await readTask(workspace, job.ticket)) : undefined;
  }

  async #fixPrompt({ job, text, images, change }: AppliedFix): Promise<{ job: Job; prompt: string; images?: ImageRef[] }> {
    const { workspace: name, ticket, last_applied_fix: applied } = job;
    const dir = this.#store.jobs.dir(name, ticket);
    const command = implementCommand(ticket, (await (await import('../workflow-skills.js')).pinBearing(dir)) ? [] : turnSkills(await jobSkills(this.#settings.config.stateDir, this.#store.jobs.eventsPath(name, ticket)), 'fix'), applied!.n);
    // Include the full Fix in the prompt if the Task omits or cuts it.
    const fixBlock = applied!.visibility === 'full' ? '' : fixSectionBlock(applied!.n, text);
    if (images === undefined) {
      return { job, prompt: this.withChange(resumedFixPrompt(command, fixBlock), ticket, change) };
    }
    // A fresh session reads the Task in full, so omit the paused-edit diff.
    const next = await this.#currentImages(await this.#endSessionForFix(job), images);
    return {
      job: next, prompt: freshFixPrompt(command, await this.#fixPack(next), next.base_commit, await readJobFindings(dir), fixBlock),
      images: this.#peers.reviews.imageRefs(next, (await this.#store.jobs.readTaskCopy(name, ticket)) ?? ''),
    };
  }

  // Call under the operation lock. A message that ends the row after Implement starts one turn with what
  // the steps there asked for in front of its words. Undefined leaves the message to its own turn. When a replay finds
  // the job working, the Fix stands and its prompt is made again.
  async #rowFix(job: Job): Promise<{ job: Job; prompt: string; images?: ImageRef[] } | undefined> {
    const row = await rowFix(this.#holdPorts(), job);
    if (row === undefined || (job.state !== 'needs_human' && (job.state !== 'working' || job.last_applied_fix?.n !== job.iteration))) {
      return undefined;
    }
    await worktreeOnDisk(job);
    if (job.state === 'needs_human') {
      return this.#fixPrompt(await this.#applyFix(job, row.content, { overLimit: true, fromStop: true }, { by: { command: 'say', actor: 'user' } }, row.fix));
    }
    const { workspace: name, ticket, iteration } = job;
    const workspace = await this.#settings.resolve(name);
    const text = await this.#store.jobs.readFix(name, ticket, { kind: 'iteration', n: iteration });
    if (text === undefined) {
      throw new FactoryError('job_invalid', `The Fix of iteration ${iteration} of ${name}/${ticket} is missing.`);
    }
    return this.#fixPrompt({ job, workspace, text, images: await this.#freshImages(job, workspace), change: undefined });
  }

  // Call under the operation lock. Replay the saved Fix before any other action.
  async resumeFix(job: Job): Promise<boolean> {
    if (!(await hasStagedFix(this.#store.jobs, job))) {
      return false;
    }
    await this.fix(job, '');
    return true;
  }

  // Send the workspace step's Fix before the user's message so findings absent from the ledger
  // reach the Implementer.
  async #sendUnsent(job: Job): Promise<boolean> {
    const content = await unsentFix(this.#holdPorts(), job);
    if (content === undefined) {
      return false;
    }
    await this.fix(job, content, { overLimit: true, fromStop: true }, { by: 'rule' });
    return true;
  }

  // Call under the operation lock. Carry spend after the last published iteration into the next
  // iteration so ending the session does not lose that cost.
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

  // Call under the operation lock.
  async #currentImages(job: Job, images: ResolvedImage[]): Promise<Job> {
    return sameImages(job.attachments ?? [], images.map(jobAttachment)) ? job : this.#peers.start.storeImages(job, images);
  }

  async #fixPack(job: Job): Promise<FixPack> {
    const { workspace, ticket, iteration } = job;
    const report = await this.#store.jobs.readIteration(workspace, ticket, iteration).then((read) => read.report, () => '');
    const files = await this.#store.jobs.readMeta(workspace, ticket, iteration).then((meta) => meta.files ?? [], () => []);
    return { iteration, report, files };
  }

  // Call under the operation lock. Keep the cumulative cost for carryover in a fresh Fix.
  async #recordSessionCost(job: Job, outcome: IdleOutcome): Promise<Job> {
    const usd = outcome.ok ? outcome.result.total_cost_usd : undefined;
    if (job.fix_session !== 'fresh' || !outcome.ok || typeof usd !== 'number') {
      return job;
    }
    const next: Job = { ...job, session_cost_usd: { session_id: outcome.sessionId, usd } };
    await this.#store.jobs.write(next);
    return next;
  }

  say(workspaceName: string, ticket: string, message: string): Promise<{ state: JobState; queued: boolean }> {
    return this.#user.say(workspaceName, ticket, message);
  }

  sendLastReview(workspaceName: string, ticket: string, iteration: number, ids: string[], shownIds: string[]): Promise<{ state: JobState; queued: boolean }> {
    return this.#user.sendLastReview(workspaceName, ticket, iteration, ids, shownIds);
  }

  dismissLastReview(workspaceName: string, ticket: string, iteration: number, ids: string[]): Promise<{ dismissed: number }> {
    return this.#user.dismissLastReview(workspaceName, ticket, iteration, ids);
  }

  checkSay(job: Job, message: string): void {
    this.#user.checkSay(job, message);
  }

  quickFix(workspaceName: string, ticket: string, message: string): Promise<{ state: JobState; queued: boolean }> {
    return this.#user.quickFix(workspaceName, ticket, message);
  }

  checkQuickFix(job: Job, message: string): void {
    this.#user.checkQuickFix(job, message);
  }

  quickFixInRunner(workspaceName: string, ticket: string, message: string): Promise<{ state: JobState; queued: boolean }> {
    return this.#user.quickFixInRunner(workspaceName, ticket, message);
  }

  sayInRunner(workspaceName: string, ticket: string, message: string, reopens?: { id: string; note: string }): Promise<{ state: JobState; queued: boolean }> {
    return this.#user.sayInRunner(workspaceName, ticket, message, reopens);
  }

  #holdPorts(): WorkflowPorts {
    return { store: this.#store, locks: this.#locks, settings: this.#settings };
  }
}
