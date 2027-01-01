// Runs review rounds and the simplification pass, and applies their outcomes.
// Apply the sandbox's read denials to Codex. Redact verdicts before passing them on.
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFileAtomic } from '../atomic.js';
import { type ImageRef, imageRefs } from '../attachments.js';
import { OFF_BY_WORKFLOW } from '../config.js';
import { FactoryError } from '../errors.js';
import type { GateDecision } from '../gate-level.js';
import { codexHome, type CodexRunSettings, codexRunSettings, findBwrap, GATE_REVIEWER, type GateOutcome, gatePrompt, noTokens, redactedGateOutcome, runGate } from '../gate.js';
import { jobUserMessages } from '../job-stream.js';
import { claudeReviews, type FileChange, type GateOverride, type GateRecord, type IterationMeta, type Job, type JobState, now, type PauseStep, type SimplifyRecord } from '../jobs.js';
import { acceptUnapplied, checkBatch, overrideUnapplied, settleBatch, type StopBatch } from '../stop-findings.js';
import { isSimplification, SIMPLIFIER, type Decision, DECISIONS, LEDGER_ID, type LedgerEntry, FACTORY_PROBLEMS, ruleItems, settle, unsettled } from '../ledger.js';
import { fileSections, filesOfTree, treeDiff } from '../patch.js';
import { checkedMeta, type DeltaReads, dropOutside, judgedChange, roundGateDecision, withClean, withinDelta } from '../review-delta.js';
import { budgetMessage, type GateBudget, type GatePlace, gatePlace, roundOutcome, roundRuns, type SessionEnd } from '../round.js';
import { acceptedBefore, actedVerdict, decide, eachRecord, type Verdict, REVIEWER, type ReviewInput, type ReviewItem, type RecordedSkills, type ReviewOutcome, type ReviewOutput, reviewPrompt, runReview, type StructuredOutcome, unacceptedItems } from '../review.js';
import { USER_SETTINGS_WEAKEN_SANDBOX } from '../sandbox-denials.js';
import { gateSandboxFor, type GateSandbox } from '../sandbox-restart.js';
import { guardSuggestions, offerMessage, SIMPLIFY_CODE, SIMPLIFY_TITLE, simplifyFix, type SimplifyOutput } from '../simplify.js';
import { checkAcceptable } from './test-step.js';
import { continuationScope, refuseOldRun } from './workflow-dispatch.js';
import { hasContinuationFix } from './continuation-effects.js';
import { judgedByGate } from './settled-round-evidence.js';
import { settleSimplifyOffer } from './workflow-dispatch-adapters.js';
import { requestHold } from './workflow-decisions.js';
import { restoreLegacyRound, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { publishHold, roundHold } from './agent-holds.js';
import { type AgentHold, type AgentLauncherOption, agentLaunchFor } from './workflow-agent-launch.js';
import { stockLaunch } from './workflow-stock-launch.js';
import { publishBudgetStop, publishRefusedRound, settleDetached, settleParkedRound } from './workflow-budget.js';
import { BudgetRefusal } from '../workflow-checkpoint-budget.js';
import type { SavedRound } from './workflow-dispute-settlement.js';
import { fixCounts, judgeRound } from './workflow-settled-round.js';
import { runSimplifyAttempt } from './simplify-step.js';
// The round publishes a guarded launch hold or a final budget refusal.
type HeldEnd = SessionEnd & { hold?: AgentHold; refused?: BudgetRefusal };
const LAUNCH_HANDLER = { review: 'claude_review', gate: 'codex_gate', simplify: 'simplify' } as const;
import { fixReopened, reopensArbiterRisk } from './workflow-arbiter.js';
import { reopenedMessage } from '../workflow-arbiter.js';
import { codesWith, codesWithAction, settleCodes, withoutDropped } from '../stops.js';
import { mayTouch, parseFrontMatter, readTask } from '../task-file.js';
import { TEST_CODES } from '../test-command.js';
import { type UsageLimit, usageLimit } from '../usage-limit.js';
import type { RunnerRequest } from '../runner.js';
import { type JobStorePort, type LivePort, type LockPort, lockedJob, type RunnerPort, type SettingsPort, type StopPort } from './ports.js';
import { skipSimplifyByRule } from './auto-land-hooks.js';
import { LEDGER_ACCEPT_CODES } from './errors.js';
import { returnsEarly } from './early-checks.js';
import { e2eEvent, testsEvent } from './events.js';
import { LastReviewStep } from './last-review-step.js';
import { OwnStep, type OwnStepPorts } from './own-step.js';
import { markedGroups } from './prompts.js';
import { exists, type FixOptions, type RunningReview } from './shared.js';
import { reviewAttemptInput } from './review-attempt-input.js';
import { denialScope, reviewRedactor, sessionDenials } from './review-denials.js';
import { checkStepRequest, type StepAnswer, unfinishedStop } from './workflow-step-control.js';
import { launchModel, reviewLimits, reviewRules, simplifyOn, stepOff } from './workflow-step-model.js';
import {
  type ClaudeSettings, hasEvent, publishGateEnd, publishReviewEnd, recordClaudeReview, recordGate, recordSimplify, recordSimplifyInterrupted, savedWaiver, writeCheckWaiver, writeGateOverride, writeSkip,
} from './review-result-hooks.js';
import { journaledEvent, journaledLaunch, journaledLedger, journalOf, planEvent } from './continuation-journal.js';
import type { EventRecord } from '../job-events.js';
import { prepareRound, recordBudgetHold, recordReviewRound, roundBudget, type RoundDeps, writeDropped } from './review-round.js';
import type { ParkEvidence } from './control.js';
import type { ResultAttemptRef } from '../review-result-store.js';
import { recordSettle } from '../user-actions.js';

// A churn settlement only records the answer. The user must send a message to continue.
const SETTLE_CODES: readonly string[] = settleCodes({ resumes: true });

const ACCEPT_CODES: readonly string[] = codesWithAction('accept');

const refusalCode = (error: unknown): string | undefined =>
  error instanceof FactoryError && error.code === USER_SETTINGS_WEAKEN_SANDBOX ? error.code : undefined;

// Count from the baseline set by a user message that restarts the review limits.
const countedTokens = (job: Job): number => job.gate_tokens - (job.gate_budget_from ?? 0);

export interface ReviewsControl {
  park(job: Job, step: PauseStep, limit: UsageLimit, options?: { evidence?: ParkEvidence }): Promise<void>;
  request(workspaceName: string, ticket: string, request: Exclude<RunnerRequest, { kind: 'turn' }>): Promise<unknown>;
}

export interface ReviewsMr {
  prepareMr(job: Job, sensitive: string[], options?: { beforeGuard?: () => Promise<void>; onAccepted?: () => Promise<void>; retry?: boolean; note?: import('../decision-records.js').DecisionNote }): Promise<{ state: JobState; iteration: number; branch: string }>;
}

export interface ReviewsStatus {
  lastFiles(job: Job): Promise<FileChange[] | undefined>;
}

export interface ReviewsTurns {
  fix(current: Job, content: string, options?: FixOptions, note?: import('../decision-records.js').DecisionNote): Promise<{ iteration: number; check_after_minutes: number }>;
  resumeFix?(job: Job): Promise<boolean>;
  goOn(job: Job, ledger: LedgerEntry[]): Promise<JobState>;
}

// The own step always needs the workflow's steps, with more of them than SettingsPort offers.
export interface ReviewsSettings extends SettingsPort {
  readonly steps: OwnStepPorts['settings']['steps'];
}

export interface ReviewsPeers {
  readonly control: ReviewsControl;
  readonly mr: ReviewsMr;
  readonly status: ReviewsStatus;
  readonly turns: ReviewsTurns;
}

export class ReviewsPart {
  readonly #store: JobStorePort;
  readonly #locks: LockPort;
  readonly #sessions: LivePort;
  readonly #runner: RunnerPort;
  readonly #settings: ReviewsSettings;
  readonly #stop: StopPort;
  readonly #peers: ReviewsPeers;
  readonly #lastReview: LastReviewStep;
  readonly #ownStep: OwnStep;
  readonly #roundDeps: RoundDeps;

  constructor(store: JobStorePort, locks: LockPort, sessions: LivePort, runner: RunnerPort, settings: ReviewsSettings, stop: StopPort, peers: ReviewsPeers) {
    this.#store = store;
    this.#locks = locks;
    this.#sessions = sessions;
    this.#runner = runner;
    this.#settings = settings;
    this.#stop = stop;
    this.#peers = peers;
    this.#lastReview = new LastReviewStep({ store, locks, sessions, runner, settings, stop });
    this.#ownStep = new OwnStep({ store, locks, sessions, settings }, {
      control: () => peers.control, turns: () => peers.turns, startReview: (job) => this.startReview(job), applying: (job, work) => this.applying(job, work),
      stopping: () => stop.isStopping(),
    });
    this.#roundDeps = {
      jobs: store.jobs, config: settings.config, withinDelta: (job, record) => withinDelta(job, record, this.#deltaReads(job)),
      deltaReads: (job) => this.#deltaReads(job), unaccepted: (job, accepted) => this.unaccepted(job, accepted),
    };
  }

  // Use the job's image copies and alt text from the same Task text the agent reads.
  imageRefs(job: Job, task: string): ImageRef[] {
    return imageRefs(job.ticket, this.#store.jobs.attachmentsDir(job.workspace, job.ticket), job.attachments ?? [], task);
  }

  // Hold the operation lock. Resume a saved Fix before considering a new round or its limits.
  // What the marked rules found goes back after the own steps and before the reviewers and their budget.
  // Resolve the gate level before checking its token budget.
  // An answer is that of a person at a workspace's own step, before or after Implement.
  async startReview(job: Job, answer?: StepAnswer): Promise<void> {
    this.#runner.runnerJob();
    const { config } = this.#settings;
    if (this.#stop.isStopping()) {
      return;
    }
    if (job.state === 'running_step') {
      // Before the first change there is no review and no Fix: the workspace's own steps go on.
      return this.applying(job, async () => void (await this.#ownStep.start(job, answer)));
    }
    if ((await this.#peers.turns.resumeFix?.(job)) === true) {
      return;
    }
    if (!(await this.#restored(job)) || !config.review || (await this.#ownStep.start(job, answer)) || (await this.#returnedEarly(job))) {
      return;
    }
    const { workspace, ticket, iteration } = job;
    const { place, runs, limit } = await this.#placed(job);
    const { budget, lines, limits } = limit;
    if (place === 'only' && runs.gate && countedTokens(job) >= budget) {
      // Capture the held round before publishing its stop, even though no reviewer ran.
      const held = await recordBudgetHold(this.#roundDeps, job, limit);
      const error = { code: 'gate_budget', message: budgetMessage(countedTokens(job), budget, lines, limits?.gate_token_budget) };
      if ((await this.#settings.steps?.gate(job, 'review', { status: 'needs_human', gateHeld: true }, { classic: error, note: held }))?.go === false) {
        return;
      }
      // Use gate_budget as the fallback if the captured round cannot support a decision request.
      await this.#store.transition(job, 'needs_human', 'verdict', await requestHold({ store: this.#store, locks: this.#locks, settings: this.#settings }, job, error), undefined, held);
      return;
    }
    if (!runs.claude && !runs.gate) {
      await this.applying(job, () => this.#applyRound(job, place, {}, limit));
      return;
    }
    const key = `${workspace}/${ticket}`;
    this.#sessions.reviews.get(key)?.controller.abort();
    const running: RunningReview = { reviewer: runs.claude ? REVIEWER : GATE_REVIEWER, iteration, controller: new AbortController() };
    this.#sessions.reviews.set(key, running);
    // Run sessions outside the operation lock so reviewers can take it to save their results.
    await journaledLaunch(job, 'review', iteration, null, () => void this.#round(job, running, runs, place, limit).catch((error: unknown) => console.error(error)));
  }

  // A Retry can come here without a pickup that restored the round of an earlier release. A failure
  // stops the job, so the reviews do not start behind it.
  async #restored(job: Job): Promise<boolean> {
    let restored = job.quick_fix === undefined;
    await (restored ? undefined : this.applying(job, async () => {
      await restoreLegacyRound(this.#holdPorts, job, await validateRecovery(this.#holdPorts, job));
      restored = true;
    }));
    return restored;
  }

  // A failure stops the job, so the reviews do not start behind it.
  async #returnedEarly(job: Job): Promise<boolean> {
    let returned = true;
    await this.applying(job, async () => void (returned = await returnsEarly({ ports: this.#holdPorts, reads: this.#deltaReads(job, true), fix: (...args) => this.#peers.turns.fix(...args) }, job)));
    return returned;
  }

  // Read one budget and set of limits for the whole round.
  async #placed(job: Job, record = true): Promise<{ place: GatePlace; runs: { claude: boolean; gate: boolean }; limit: GateBudget; level: GateDecision | undefined }> {
    const review = claudeReviews(job) ? await this.#store.jobs.readReview(job.workspace, job.ticket, job.iteration) : undefined;
    const gate = await this.#store.jobs.readGate(job.workspace, job.ticket, job.iteration);
    const stored = { claude: review !== undefined && 'verdict' in review, gate: gate !== undefined && 'verdict' in gate };
    // A gate verdict cited by the saved round counts even with the gate off.
    const kept = stored.gate && (await judgedByGate(this.#store.jobs, job, gate));
    const level = kept || !claudeReviews(job) || this.#settings.config.gate.on ? await this.#gateRuns(job, record) : undefined;
    const limit = await roundBudget(this.#holdPorts, job);
    const place = gatePlace({ claudeReview: claudeReviews(job), levelRuns: level?.ran === true, stored: stored.gate, tokens: countedTokens(job), maxTokens: limit.budget });
    return { place, runs: roundRuns(place, stored), limit, level };
  }

  // Hold the operation lock. Return undefined if reviews are off, a reviewer must run, or the
  // gate budget holds the round. Defer writes to the returned callback so admission is read-only.
  // The callback saves the gate level before capture. Settlement needs the original meta.json.
  async savedRound(job: Job): Promise<SavedRound | undefined> {
    const { place, runs, limit, level } = await this.#placed(job, false);
    return !this.#settings.config.review || place === 'budget' || runs.claude || runs.gate ? undefined : {
      round: await prepareRound(this.#roundDeps, job, place, {}, limit),
      record: async (round, outcome) => (await (level === undefined ? undefined : this.#recordLevel(job, level)), await writeDropped(this.#store.jobs, job, round, outcome), recordReviewRound(this.#roundDeps, job, round, outcome)),
    };
  }

  // Keep each result as it ends. Apply the outcome under lock to the same run and iteration.
  async #round(job: Job, running: RunningReview, runs: { claude: boolean; gate: boolean }, place: GatePlace, limit: GateBudget): Promise<void> {
    const [claude, gate] = await Promise.all([runs.claude ? this.#review(job, running, place) : undefined, runs.gate ? this.#gate(job, running) : undefined]);
    await this.#locks.locked(async () => {
      const key = `${job.workspace}/${job.ticket}`;
      if (this.#sessions.reviews.get(key) !== running || running.controller.signal.aborted) {
        return;
      }
      this.#sessions.reviews.delete(key);
      const read = await this.#store.jobs.read(job.workspace, job.ticket);
      // Match the run as well as the iteration because a ticket can be reset and reused.
      if (read !== undefined && read.created_at === job.created_at && read.state === 'awaiting_review' && read.iteration === job.iteration) {
        // A launch hold wins over the sibling's findings and gives the round no credit.
        const hold = roundHold({ claude, gate });
        // Settle the admitted reviewer before publishing a budget stop.
        const refused = claude?.refused ?? gate?.refused;
        await this.applying(read, async () => void (hold !== undefined ? await publishHold(this.#holdPorts, read, { ok: false, hold }, { action: 'verdict' })
          : refused !== undefined ? await publishRefusedRound(this.#holdPorts, this.#roundDeps, read, place, { claude, gate }, limit, refused) : await this.#applyRound(read, place, { claude, gate }, limit)));
      }
    });
  }

  // Hold the operation lock. Capture the inputs used to decide the round before applying it.
  // For a park, capture the resolved usage limit in its decision evidence.
  async #applyRound(job: Job, place: GatePlace, ends: { claude?: SessionEnd; gate?: SessionEnd }, limit: GateBudget): Promise<void> {
    const round = await prepareRound(this.#roundDeps, job, place, ends, limit);
    const outcome = roundOutcome(round.input);
    await writeDropped(this.#store.jobs, job, round, outcome);
    const iterationResults = [round.stored && 'review.json', round.storedGate && 'gate.json'].filter((name): name is string => typeof name === 'string');
    if (outcome.kind === 'park') {
      // Settle admitted reviewers first. A failed after hook takes precedence over parking.
      if (await settleParkedRound(this.#holdPorts, job, ends, {}, round.input)) return;
      await this.#peers.control.park(job, outcome.step, outcome.limit, { evidence: async (resolved) => ({ results: await recordReviewRound(this.#roundDeps, job, round, outcome, resolved), iterationResults }) });
      return;
    }
    const note = { results: await recordReviewRound(this.#roundDeps, job, round, outcome), iterationResults };
    // Use the round's captured stalled-round limit when judging whether to stop before the Fix.
    const judged = outcome.kind === 'fix' ? judgeRound(job, outcome.progress, (limit.limits ?? await reviewLimits(this.#holdPorts, job)).stalled_review_rounds) : undefined;
    // The workflow join can stop the job. gateHeld means the token budget prevented a Codex run.
    const gate = async (status: 'pass' | 'findings' | 'needs_human', classic?: { code: string; message: string }): Promise<boolean> => (await this.#settings.steps?.gate(job, 'review', { status, ...(place === 'budget' ? { gateHeld: true as const } : {}), ...(judged !== undefined ? { stalled: judged.uses } : {}) }, {
      ...(classic !== undefined ? { classic } : {}), note, expect: status === 'findings' ? ['fix'] : ['clean'],
      // Keep the round's ledger and counts if the workflow stops before the Fix.
      ...(outcome.kind === 'fix' && judged !== undefined ? { failedMessage: judged.message, beforeStop: () => this.#store.jobs.writeLedger(job.workspace, job.ticket, outcome.ledger).then(() => judged.counts) } : {}),
    }))?.go !== false;
    if (outcome.kind === 'fix' && !(await gate('findings'))) {
      return;
    }
    if (outcome.kind === 'fix') {
      await this.#peers.turns.fix(job, outcome.content, { ledger: outcome.ledger, counts: fixCounts(job, outcome) }, { by: 'rule', ...note });
    } else {
      if (outcome.ledger !== undefined) {
        await this.#store.jobs.writeLedger(job.workspace, job.ticket, outcome.ledger);
      }
      if (!(await gate(outcome.kind === 'stop' ? 'needs_human' : 'pass', outcome.kind === 'stop' ? { code: outcome.code, message: outcome.message } : undefined))) {
        return;
      }
      await (outcome.kind === 'stop' ? this.#store.transition(job, 'needs_human', 'verdict', { code: outcome.code, message: outcome.message }, undefined, note) : this.afterClean(job, outcome.accepted, note));
    }
  }

  retryReview(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number }> {
    return this.#peers.control.request(workspaceName, ticket, { kind: 'review' }) as Promise<{ state: JobState; iteration: number }>;
  }

  checkRetryReview(job: Job): void {
    if (!this.#settings.config.review) {
      throw new FactoryError('review_off', 'The Claude review is off (SF_REVIEW=off); nothing would review the iteration.');
    }
    if (job.state !== 'needs_human' || job.error?.code !== 'review_failed') {
      throw new FactoryError('invalid_state', `sf review needs needs_human after a failed review (review_failed); the job is ${job.state}${job.error !== undefined ? ` (${job.error.code})` : ''}.`);
    }
  }

  retryReviewInRunner(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number }> {
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      const job = await this.#store.job(workspaceName, ticket);
      this.checkRetryReview(job);
      if (job.worktree === null || !(await exists(job.worktree))) {
        throw new FactoryError('worktree_missing', `The worktree of ${workspaceName}/${ticket} is missing; sf reset the ticket and start again.`);
      }
      await this.#store.jobs.removeReview(workspaceName, ticket, job.iteration);
      // A journaled retry starts a new round, so discard the gate's verdict as well.
      await (journalOf(job) === undefined ? undefined : this.#store.jobs.removeGate(workspaceName, ticket, job.iteration));
      const next = await this.#store.transition(job, 'awaiting_review', 'review_retry');
      await this.startReview(next);
      // Read back the state because the budget check can stop the job immediately.
      const started = await this.#store.job(workspaceName, ticket);
      return { state: started.state, iteration: started.iteration };
    });
  }

  acceptGate(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number; branch: string }> {
    return this.#peers.control.request(workspaceName, ticket, { kind: 'accept' }) as Promise<{ state: JobState; iteration: number; branch: string }>;
  }

  checkAcceptGate(job: Job): string {
    const code = job.error?.code;
    if (job.state !== 'needs_human' || code === undefined || !ACCEPT_CODES.includes(code)) {
      throw new FactoryError('invalid_state', `sf accept needs needs_human after the gate or the ledger stopped the job or at the Fix round limit, or when the simplification pass offered suggestions (${ACCEPT_CODES.join(', ')}); the job is ${job.state}${code !== undefined ? ` (${code})` : ''}.`);
    }
    return code;
  }

  // Admission is read-only so a batch can check the saved stop before answering.
  // Use Claude's accepted paths when Claude reviews, otherwise use the gate's.
  // At the Fix round limit, skip the clean verdict and marked path checks here.
  async admitAccept(job: Job): Promise<{ code: string; gate: GateRecord | undefined; gateAccepted: string[]; accepted: string[] }> {
    const code = this.checkAcceptGate(job);
    const gate = job.iteration > 0 ? await this.#store.jobs.readGate(job.workspace, job.ticket, job.iteration) : undefined;
    const gateAccepted = gate !== undefined && 'verdict' in gate ? gate.accepted_sensitive : [];
    if (!claudeReviews(job)) {
      return { code, gate, gateAccepted, accepted: gateAccepted };
    }
    const review = job.iteration > 0 ? await this.#store.jobs.readReview(job.workspace, job.ticket, job.iteration) : undefined;
    if (code !== 'iteration_limit') { // Dropped findings do not affect the verdict.
      if (review === undefined || !('verdict' in review) || actedVerdict(withoutDropped(review)) !== 'clean') {
        const what = review === undefined ? 'has none' : !('verdict' in review) ? 'failed' : review.verdict === 'fix' ? 'says fix' : 'says clean with a blocker or major item';
        throw new FactoryError('invalid_state', `sf accept needs a clean Claude review of the last iteration (${job.iteration}); it ${what}.`);
      }
      const unaccepted = await this.unaccepted(job, review.accepted_sensitive);
      // Standing rule findings do not block Accept.
      if (markedGroups(unaccepted).length > 0) {
        throw new FactoryError('invalid_state', `sf accept needs a clean Claude review of the last iteration (${job.iteration}); it does not accept the ${markedGroups(unaccepted).map((group) => `${group.label} ${group.paths.join(', ')}`).join(' and the ')}.`);
      }
    }
    return { code, gate, gateAccepted, accepted: review !== undefined && 'verdict' in review ? review.accepted_sensitive : [] };
  }

  acceptGateInRunner(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number; branch: string }> {
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      const job = await this.#store.job(workspaceName, ticket);
      const { code, gate, gateAccepted, accepted } = await this.admitAccept(job);
      if ((codesWith('tests') as string[]).includes(code)) {
        return this.#acceptTests(job, accepted, gate, TEST_CODES.includes(code) ? 'tests' : 'e2e');
      }
      if (code === SIMPLIFY_CODE) {
        // Skip uses both reviewers' accepted paths and keeps the suggestions visible in MR notes.
        const record = await this.#store.jobs.readSimplify(workspaceName, ticket, job.iteration);
        return this.#prepare(job, [...new Set([...accepted, ...gateAccepted])], { onAccepted: () => writeSkip(this.#store.jobs, job, record) });
      }
      const at = now();
      // Use only the gate's items until the ledger acceptance is final.
      const override: GateOverride = { at, code, unapplied: await overrideUnapplied(this.#store.jobs, job, gate, LEDGER_ACCEPT_CODES.includes(code) ? 'gate' : code, at) };
      // Finalize the ledger acceptance before the guard and branch checks.
      // Replay uses the saved ledger and findings.
      const beforeGuard = LEDGER_ACCEPT_CODES.includes(code) ? async (): Promise<void> => {
        const made = await journaledLedger(this.#store.jobs, job, 'accept', async () => acceptUnapplied({ code, ledger: await this.#store.jobs.readLedger(workspaceName, ticket), gate, iteration: job.iteration, at }) as { ledger: LedgerEntry[]; unapplied: unknown[] });
        override.unapplied = made.unapplied as GateOverride['unapplied'];
      } : undefined;
      return this.#peers.mr.prepareMr(job, accepted, { beforeGuard, onAccepted: () => writeGateOverride(this.#store.jobs, job, override, gate) });
    });
  }

  // Hold the operation lock. Add a clean gate's accepted paths only if it was not overridden.
  // Write accepted_failing after admission so MR preparation skips that check.
  async #acceptTests(job: Job, accepted: string[], gate: GateRecord | undefined, kind: 'tests' | 'e2e'): Promise<{ state: JobState; iteration: number; branch: string }> {
    const { workspace: workspaceName, ticket, iteration } = job;
    const record = await this.#store.jobs.readTests(workspaceName, ticket, iteration, kind);
    // Waive only a proved failure. Replay can use the saved waiver with the test record.
    const saved = await savedWaiver(job, kind);
    if (saved === undefined || record === undefined) checkAcceptable(record, kind, iteration);
    const overridden = (await this.#store.jobs.readGateOverride(workspaceName, ticket, iteration)) !== undefined;
    const gateAccepted = claudeReviews(job) && !overridden && gate !== undefined && 'verdict' in gate && actedVerdict(withoutDropped(gate)) === 'clean' ? gate.accepted_sensitive : [];
    const from = saved?.accepted_from ?? record!.outcome;
    return this.#peers.mr.prepareMr(job, [...new Set([...accepted, ...gateAccepted])], { onAccepted: () => writeCheckWaiver(this.#store.jobs, job, kind, record!, from, (at, waived) => ({ ...(kind === 'e2e' ? e2eEvent : testsEvent)(iteration, at, waived), ts: at })) });
  }

  // Send a user message to reopen an arbiter risk so the workflow can stop the resulting Fix.
  // Read the ledger after the reply because the risk may remain accepted.
  settle(workspaceName: string, ticket: string, id: string, decision: Decision, note?: string): Promise<{ state: JobState; id: string; status: string; waiting: string[] }>;
  settle(workspaceName: string, ticket: string, batch: StopBatch): Promise<{ state: JobState }>;
  async settle(workspaceName: string, ticket: string, first: string | StopBatch, decision: Decision = 'accept', note = ''): Promise<unknown> {
    const send = (request: Exclude<RunnerRequest, { kind: 'turn' }>): Promise<unknown> => this.#peers.control.request(workspaceName, ticket, request);
    if (typeof first !== 'string') {
      return send({ kind: 'settle', ...first });
    }
    const request = { kind: 'settle', id: first, decision, note } as const;
    const job = decision === 'fix' ? await this.#store.job(workspaceName, ticket) : undefined;
    if (job !== undefined) {
      refuseOldRun(job);
      await checkStepRequest(this.#store.jobs, job, request);
      this.checkSettle(job, request);
      if (reopensArbiterRisk(await this.#store.jobs.readLedger(workspaceName, ticket), first, job.state)) {
        const { state } = await send({ kind: 'say', message: reopenedMessage(first), reopens: { id: first, note } }) as { state: JobState };
        const ledger = await this.#store.jobs.readLedger(workspaceName, ticket);
        return { state, id: first, status: ledger.find((entry) => entry.id === first)?.status, waiting: unsettled(ledger).map((entry) => entry.id) };
      }
    }
    return send(request);
  }

  checkSettle(job: Job, request: Extract<RunnerRequest, { kind: 'settle' }>): void {
    if ('offer_id' in request) {
      return checkBatch(job, request, new Date());
    }
    const { id, decision, note } = request;
    if (job.state !== 'needs_human' && !(job.state === 'ready_for_human_review' && decision === 'fix')) {
      throw new FactoryError('invalid_state', job.state === 'pushed' && decision === 'fix' ? `The change is pushed: open a follow-up ticket to fix ${id}.` : `sf settle needs needs_human; the job is ${job.state}.`);
    }
    if (!LEDGER_ID.test(id)) {
      throw new FactoryError('invalid_content', 'id must be a ledger id such as R7.');
    }
    if (!(DECISIONS as readonly string[]).includes(decision)) {
      throw new FactoryError('invalid_content', 'decision must be accept or fix.');
    }
    if (note.includes('\0') || note.length > 2000) {
      throw new FactoryError('invalid_content', 'note must be text of at most 2000 characters.');
    }
  }

  settleInRunner(workspaceName: string, ticket: string, request: Extract<RunnerRequest, { kind: 'settle' }>): Promise<unknown> {
    const read = (): Promise<Job> => this.#store.job(workspaceName, ticket);
    if ('offer_id' in request) {
      return lockedJob(this.#locks, { workspace: workspaceName, ticket }, () => settleBatch({ jobs: this.#store.jobs, job: read, turns: this.#peers.turns }, request, new Date()));
    }
    const { id, decision, note } = request;
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      const job = await read();
      this.checkSettle(job, request);
      const before = await this.#store.jobs.readLedger(workspaceName, ticket);
      const reopened = reopensArbiterRisk(before, id, job.state);
      const ledger = settle(before, id, decision, note, now());
      if (typeof ledger === 'string') {
        throw new FactoryError('invalid_state', ledger);
      }
      await journaledLedger(this.#store.jobs, job, 'settle', () => ({ ledger }));
      await recordSettle(this.#store.jobs, workspaceName, ticket, job.iteration, ledger, id);
      const status = ledger.find((entry) => entry.id === id)!.status;
      const waiting = unsettled(ledger).map((entry) => entry.id);
      const code = job.error?.code;
      if (reopened) {
        return { state: await fixReopened(this.#peers.turns, { store: this.#store }, job, ledger, id), id, status, waiting };
      }
      if (waiting.length > 0 || code === undefined || !SETTLE_CODES.includes(code)) {
        return { state: job.state, id, status, waiting };
      }
      return { state: await this.#peers.turns.goOn(job, ledger), id, status, waiting };
    });
  }

  get #holdPorts(): WorkflowPorts {
    return { store: this.#store, locks: this.#locks, settings: this.#settings };
  }
  // Check the budget before the guarded launch.
  #launch = (role: 'review' | 'gate' | 'simplify'): ((job: Job) => Promise<AgentLauncherOption>) => (job) => stockLaunch(this.#holdPorts, job, LAUNCH_HANDLER[role], () => agentLaunchFor(this.#holdPorts, job, role));

  #reviewInput(job: Job, worktree: string, role: 'claude_review' | 'codex_gate'): ReturnType<typeof reviewAttemptInput> {
    return reviewAttemptInput({ jobs: this.#store.jobs, settings: this.#settings, mayTouch: (of) => this.#mayTouch(of), deltaReads: (of) => this.#deltaReads(of) }, job, worktree, role);
  }

  async #review(job: Job, running: RunningReview, place: GatePlace): Promise<HeldEnd> {
    const { model, maxTurns } = await launchModel(this.#holdPorts, job, 'claude_review');
    // Undefined if the attempt failed before resolving its effort.
    let effort: ClaudeSettings['reviewEffort'];
    let outcome: ReviewOutcome;
    let method: RecordedSkills = { review_method: 'none' };
    let stop: string | undefined;
    const redactor = await reviewRedactor(this.#settings, job);
    try {
      if (job.worktree === null) {
        throw new Error('the job has no worktree');
      }
      const worktree = job.worktree;
      const input = await this.#reviewInput(job, worktree, 'claude_review');
      method = input.recorded;
      effort = (await this.#settings.steps?.override(job, 'claude_review'))?.effort ?? this.#settings.config.reviewEffort;
      outcome = await runReview(reviewPrompt(input), {
        cwd: worktree, claudePath: this.#settings.config.claudePath, sandbox: this.#settings.config.sandbox, model, effort,
        pathDenials: (sessionTmp) => sessionDenials(this.#settings, job, worktree, sessionTmp),
        maxTurns, signal: running.controller.signal, images: this.imageRefs(job, input.task),
        onMessage: (message) => this.#sessions.appendLive(job, 'review_message', redactor.reviewMessage(message)), ...(await this.#launch('review')(job)),
      });
    } catch (error) {
      // Admission refused before launch. No review result or credit.
      if (error instanceof BudgetRefusal) return this.#sessions.afterSession(job).then(() => ({ refused: error }));
      const at = now();
      stop = refusalCode(error);
      outcome = { ok: false, message: `The review could not start: ${(error as Error).message}`.slice(0, 1000), startedAt: at, endedAt: at };
    }
    // The round publishes the hold without a review record or credit.
    if (!outcome.ok && outcome.hold !== undefined) {
      await this.#sessions.afterSession(job);
      return { hold: outcome.hold };
    }
    // Read the usage limit before redaction so masking cannot hide it.
    const limit = outcome.ok ? undefined : usageLimit(outcome.message, new Date(), 'claude');
    // Keep the factory's refusal message intact so the user can find the settings file and key.
    // Redact or withhold session failures before publishing them.
    if (!outcome.ok && stop === undefined) {
      outcome = { ...outcome, message: redactor.failure(outcome.message) };
    }
    if (outcome.ok) {
      outcome = { ...outcome, output: redactor.output(outcome.output) };
    }
    const ended = outcome;
    await this.#sessions.afterSession(job);
    const result_attempt = await this.#locks.locked(() => this.#reviewed(job, running, ended, method, place, { reviewModel: model, reviewEffort: effort }, limit));
    return { limit, code: stop, result_attempt };
  }

  // Write the attempt result before review.json and its event. A current run that hits its usage
  // limit keeps only the attempt result so it can park and rerun. Return undefined if there is
  // no result, including after cancellation or a failed result write.
  async #reviewed(reviewed: Job, running: RunningReview, outcome: ReviewOutcome, method: RecordedSkills, place: GatePlace, settings: ClaudeSettings, limit?: UsageLimit): Promise<ResultAttemptRef | undefined> {
    const { iteration } = reviewed;
    const job = await this.#ended(reviewed, running);
    const ref = await recordClaudeReview(this.#store.jobs, job, iteration, outcome, place === 'joint' ? 'joint' : 'only', settings);
    if (job === undefined || (limit !== undefined && job.state === 'awaiting_review' && job.iteration === iteration)) {
      return ref;
    }
    await publishReviewEnd(this.#store.jobs, job, iteration, outcome, method, ref, (output) => this.#verdictOf(job, output));
    return ref;
  }

  async #ended(started: Job, running: RunningReview): Promise<Job | undefined> {
    if (this.#sessions.reviews.get(`${started.workspace}/${started.ticket}`) !== running || running.controller.signal.aborted) {
      return undefined;
    }
    const job = await this.#store.jobs.read(started.workspace, started.ticket);
    return job !== undefined && job.created_at === started.created_at ? job : undefined;
  }

  // Prior acceptance covers out-of-scope paths. Undeclared sensitive paths need fresh acceptance.
  // A delta round checks only the paths it reviews and any whole-change rules. A rule finding
  // needs its own accepted risk in the ledger, even when a reviewer accepts the path.
  async unaccepted(job: Job, accepted: string[]): Promise<ReviewItem[]> {
    const byUser = await this.#markedAcceptedByUser(job);
    const files = job.iteration === 0 ? undefined : await judgedChange(job.iteration, this.#deltaReads(job).meta);
    return [...unacceptedItems(files ?? [], [...accepted, ...byUser], await acceptedBefore(job.iteration, (n) => eachRecord(() => this.#store.jobs.readReview(job.workspace, job.ticket, n), () => this.#store.jobs.readGate(job.workspace, job.ticket, n)))), ...ruleItems(job.iteration === 0 ? undefined : await this.#deltaReads(job).meta(job.iteration).then((meta) => meta?.rule_checks, (error: unknown) => void console.error(error)), (files ?? []).map((file) => file.path), await this.#store.jobs.readLedger(job.workspace, job.ticket))];
  }

  // Record a skipped delta under the operation lock, only for the same run. held means
  // the caller already holds that lock.
  #deltaReads(job: Job, held = false): DeltaReads {
    const { workspace, ticket } = job;
    const cwd = (): string => job.worktree ?? ((): never => { throw new Error('the job has no worktree'); })();
    const record = async (meta: IterationMeta): Promise<void> => ((await this.#store.jobs.read(workspace, ticket))?.created_at === job.created_at ? writeFileAtomic(join(this.#store.jobs.iterationDir(workspace, ticket, meta.iteration), 'meta.json'), Buffer.from(`${JSON.stringify(meta, null, 2)}\n`)) : undefined);
    return {
      meta: (iteration) => this.#store.jobs.readMeta(workspace, ticket, iteration), messages: () => jobUserMessages(this.#store.jobs, workspace, ticket),
      filesOf: async (tree, paths) => filesOfTree(cwd(), tree, paths), diff: async (from, to, paths) => treeDiff(cwd(), from, to, paths), sections: fileSections,
      record: (meta) => (held ? record(meta) : this.#locks.locked(() => record(meta))),
    };
  }

  async #markedAcceptedByUser(job: Job): Promise<string[]> {
    return (await this.#store.jobs.readLedger(job.workspace, job.ticket))
      .filter((entry) => entry.status === 'accepted_risk' && FACTORY_PROBLEMS.includes(entry.problem))
      .map((entry) => entry.path);
  }

  async #verdictOf(job: Job, output: ReviewOutput): Promise<{ verdict: Verdict; effective?: Verdict }> {
    const { kept } = await dropOutside(job, output.items, this.#deltaReads(job));
    const effective = decide({ items: kept }, await this.unaccepted(job, output.accepted_sensitive)).verdict;
    return effective === output.verdict ? { verdict: output.verdict } : { verdict: output.verdict, effective };
  }

  // Hold the operation lock. Reuse the saved gate level, even on resume.
  // With record false, write neither the level nor a skipped delta.
  async #gateRuns(job: Job, record: boolean): Promise<GateDecision> {
    const { workspace, ticket, iteration } = job;
    const recorded = await this.#store.jobs.readGateLevel(workspace, ticket, iteration);
    if (recorded !== undefined) {
      await (record ? this.#recordLevel(job, recorded) : undefined);
      return recorded;
    }
    if (claudeReviews(job) && (await stepOff(this.#holdPorts, job, 'codex_gate'))) {
      const off: GateDecision = { level: 'none', ran: false, reasons: [OFF_BY_WORKFLOW], files: null, lines: null };
      await (record ? this.#recordLevel(job, off) : undefined);
      return off;
    }
    let meta: IterationMeta | undefined;
    try {
      meta = await checkedMeta(iteration, { ...this.#deltaReads(job, true), ...(record ? {} : { record: async () => undefined }) });
    } catch (error) {
      // Without the file list, use the full gate level.
      console.error(error);
    }
    // When Codex is the only reviewer, use the full gate level.
    const decision = roundGateDecision({
      files: meta?.files, patchTruncated: meta?.patch_truncated === true, mayTouch: claudeReviews(job) ? await this.#mayTouch(job) : [], ...(await reviewRules(this.#holdPorts, job)),
    }, { claudeReview: claudeReviews(job), gateFixes: job.gate_fixes, clean: job.clean }, meta?.delta);
    await (record ? this.#recordLevel(job, decision) : undefined);
    return decision;
  }

  // Write gate-level.json before its event. Reuse the saved timestamp to repair a missing event.
  async #recordLevel({ workspace, ticket, iteration }: Job, decision: GateDecision): Promise<void> {
    const { jobs } = this.#store;
    const recorded = await jobs.readGateLevel(workspace, ticket, iteration);
    const { at, level, ran, reasons } = recorded ?? { ...decision, at: now() };
    await (recorded === undefined ? jobs.writeGateLevel(workspace, ticket, iteration, { ...decision, at }) : undefined);
    const event: EventRecord = { ts: at, iteration, type: 'gate_level', level, ran, reasons };
    const logged = recorded !== undefined && (await readFile(jobs.eventsPath(workspace, ticket), 'utf8')).split('\n').includes(JSON.stringify(event));
    await (logged ? undefined : jobs.appendEvent(workspace, ticket, event));
  }

  // Read may_touch from the checkout because the Implementer can edit the worktree's copy.
  // If the Task cannot be read, return undefined so the gate uses the full level.
  async #mayTouch(job: Job): Promise<string[] | undefined> {
    try {
      return mayTouch(parseFrontMatter(await readTask(await this.#settings.resolve(job.workspace), job.ticket)) ?? new Map<string, string>());
    } catch (error) {
      console.error(error);
      return undefined;
    }
  }

  // Hold the operation lock. On failure, stop the job if it is waiting for review or runs one of
  // the workspace's own steps before the first change.
  async applying(job: Job, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      // The iteration limit already stopped the job.
      if (error instanceof FactoryError && error.code === 'iteration_limit') {
        return;
      }
      console.error(error);
      const latest = await this.#store.jobs.read(job.workspace, job.ticket);
      if (latest?.state === 'running_step' && latest.created_at === job.created_at) {
        this.#settings.steps.takeMark(latest); // No decision of the workflow made this stop, so it names none.
        await this.#store.transition(latest, 'needs_human', 'stop_step', await unfinishedStop(this.#settings.config.stateDir, latest, error));
      } else if (latest?.state === 'awaiting_review') {
        const code = error instanceof FactoryError ? error.code : 'review_failed';
        await this.#store.transition(latest, 'needs_human', 'verdict', { code, message: `The review's verdict could not be applied: ${(error as Error).message}`.slice(0, 1000) });
      }
    }
  }

  async #gate(job: Job, running: RunningReview): Promise<HeldEnd> {
    const { workspace: name, ticket, iteration } = job;
    const { gate } = this.#settings.config;
    const { model, literal } = await launchModel(this.#holdPorts, job, 'codex_gate');
    const codexEffort = (await this.#settings.steps?.override(job, 'codex_gate'))?.effort ?? this.#settings.config.codexEffort;
    // A literal model from the frozen workflow is recorded as an overlay.
    const settings: CodexRunSettings = { ...(await codexRunSettings({ model, effort: codexEffort })), ...(literal ? { model_source: 'overlay' } : {}) };
    let outcome: GateOutcome;
    let method: RecordedSkills = { review_method: 'none' };
    let ledger: ReviewInput['ledger'];
    const redactor = await reviewRedactor(this.#settings, job);
    try {
      if (!gate.on) {
        throw new Error(`the gate is off (${gate.reason})`);
      }
      if (job.worktree === null || job.base_commit === null) {
        throw new Error('the job has no worktree or base commit');
      }
      const input = await this.#reviewInput(job, job.worktree, 'codex_gate');
      ({ recorded: method, ledger } = input);
      const dir = this.#store.jobs.iterationDir(name, ticket, iteration);
      const images = this.imageRefs(job, input.task).map((image) => image.path);
      // Rebuild the wrapper if a denied path disappears or the config bind fails at launch.
      // Skip wrapping with SF_SANDBOX=off.
      const worktree = job.worktree;
      const build = async (): Promise<GateSandbox> => gateSandboxFor(await denialScope(this.#settings, job, worktree), { worktree, codexPath: gate.codexPath, codexHome: codexHome(), iterationDir: dir, images, tmp: tmpdir() });
      const sandbox = this.#settings.config.sandbox === undefined ? undefined : await build();
      outcome = await runGate(gatePrompt({ ...input, baseCommit: job.base_commit, onlyReviewer: !claudeReviews(job) }), {
        codexPath: gate.codexPath, cwd: job.worktree, dir, model, effort: codexEffort, images, wrapper: sandbox?.wrapper, ...(sandbox === undefined ? {} : { listed: sandbox.listed, configBind: sandbox.configBind, rewrap: build }), bwrapPath: findBwrap(),
        timeoutMs: this.#settings.config.gateTimeoutMs, signal: running.controller.signal,
        onEvent: (event) => this.#sessions.appendLive(job, 'gate_event', redactor.codexEvent(event)), onRestart: (restart) => this.#store.jobs.appendEvent(name, ticket, { ts: now(), iteration, type: 'sandbox_restarted', ...restart }), ...(await this.#launch('gate')(job)),
      });
    } catch (error) {
      // Admission refused before launch. No gate record or tokens.
      if (error instanceof BudgetRefusal) return this.#sessions.afterSession(job).then(() => ({ refused: error }));
      const at = now();
      outcome = { ok: false, message: `The gate could not start: ${(error as Error).message}`.slice(0, 1000), tokens: noTokens(), startedAt: at, endedAt: at };
    }
    // The round publishes the hold without a gate record, tokens or a failure count.
    if (!outcome.ok && outcome.hold !== undefined) {
      await this.#sessions.afterSession(job);
      return { hold: outcome.hold };
    }
    // Read the usage limit before redaction so masking cannot hide it.
    const limit = outcome.ok ? undefined : usageLimit(outcome.message, new Date(), 'codex');
    const ended = redactedGateOutcome(outcome, redactor);
    await this.#sessions.afterSession(job);
    const result_attempt = await this.#locks.locked(() => this.#gated(job, running, ended, method, settings, ledger, limit));
    return { limit, code: ended.ok ? undefined : ended.code, result_attempt };
  }

  // Record the attempt first, using the prompt's ledger so reopened findings keep their IDs.
  // A current run that hits its usage limit keeps only that result and charges no gate tokens.
  // Return undefined if there is no attempt result, including after cancellation or a failed write.
  async #gated(gated: Job, running: RunningReview, outcome: GateOutcome, method: RecordedSkills, settings: CodexRunSettings, ledger: ReviewInput['ledger'], limit?: UsageLimit): Promise<ResultAttemptRef | undefined> {
    const { iteration } = gated;
    const read = await this.#ended(gated, running);
    const ref = await recordGate(this.#store.jobs, read, iteration, outcome, claudeReviews(gated) ? 'joint' : 'only', settings, ledger);
    const current = read !== undefined && read.state === 'awaiting_review' && read.iteration === iteration;
    if (read === undefined || (current && limit !== undefined)) {
      return ref;
    }
    await publishGateEnd(this.#store.jobs, read, iteration, outcome, method, settings, ref, (job, output) => this.#verdictOf(job, output));
    return ref;
  }

  // Hold the operation lock. Save the clean iteration first as the baseline for later delta reviews.
  // On recovery, apply the saved simplification result or mark the interrupted pass failed.
  // The note carries the round's evidence to the MR preparation decision.
  async afterClean(given: Job, sensitive: string[], note?: import('../decision-records.js').DecisionNote): Promise<void> {
    const { workspace, ticket, iteration } = given;
    const job = withClean(given, now());
    if (job !== given) {
      await this.#store.jobs.write(job);
    }
    const record = await this.#store.jobs.readSimplify(workspace, ticket, iteration);
    if (record !== undefined) {
      await this.#offerSimplify(job, record, sensitive);
    } else if (job.simplify_iteration === iteration) {
      const at = now();
      const error = 'The simplification pass was interrupted (its runner ended while it ran); it runs once per job.';
      await this.#store.jobs.writeSimplify(workspace, ticket, iteration, { reviewer: SIMPLIFIER, error, started_at: at, ended_at: at });
      await this.#store.jobs.appendEvent(workspace, ticket, { ts: at, iteration, type: 'simplify', reviewer: SIMPLIFIER, suggestions: 0, dropped: 0, error });
      // Record only the frozen model and step effort because live settings may have changed.
      const { literal, model, effort } = await launchModel(this.#holdPorts, job, 'simplify');
      await recordSimplifyInterrupted(this.#store.jobs, job, iteration, at, { reviewModel: literal ? model : undefined, reviewEffort: effort });
      await this.#prepare(job, sensitive, { note });
    } else if (await this.#simplifyDue(job)) {
      await this.#startSimplify(job, sensitive);
    } else {
      await this.#prepare(job, sensitive, { note });
    }
  }

  // Hold the operation lock.
  async #prepare(job: Job, sensitive: string[], options?: { onAccepted?: () => Promise<void>; note?: import('../decision-records.js').DecisionNote }): Promise<{ state: JobState; iteration: number; branch: string }> {
    return this.#peers.mr.prepareMr(job, sensitive, options);
  }

  // Return true and register resume when this iteration's last review holds MR preparation.
  // With startRun, try starting that review when the workflow reaches last_review.
  holdsMr(job: Job, resume: (job: Job) => Promise<void>, startRun: boolean, reached?: string): Promise<boolean> {
    return this.#lastReview.holds(job, resume, startRun, reached);
  }

  lastReviewRuns(): boolean {
    return this.#lastReview.running() || this.#ownStep.running();
  }

  // Call outside the operation lock so cancelled sessions can acquire it to save their results.
  // Wait for those writes before returning, including from sessions that were replaced.
  async stopLastReviews(): Promise<void> {
    await Promise.all([this.#lastReview.stopAll(), this.#ownStep.stopAll()]);
  }

  // Even at the Fix round limit, a job with a Fix can run the pass once.
  // Use SF_SIMPLIFY when the frozen workflow leaves the choice open.
  async #simplifyDue(job: Job): Promise<boolean> {
    return job.fixes >= 1 && job.simplify_iteration === undefined && (await simplifyOn(this.#holdPorts, job));
  }

  // Hold the operation lock. Write simplify_iteration before launching so a crash cannot start
  // a second pass.
  async #startSimplify(current: Job, sensitive: string[]): Promise<void> {
    this.#runner.runnerJob();
    if (this.#stop.isStopping()) {
      return;
    }
    const job: Job = { ...current, simplify_iteration: current.iteration };
    await this.#store.jobs.write(job);
    const key = `${job.workspace}/${job.ticket}`;
    this.#sessions.reviews.get(key)?.controller.abort();
    const running: RunningReview = { reviewer: SIMPLIFIER, iteration: job.iteration, controller: new AbortController() };
    this.#sessions.reviews.set(key, running);
    this.#runSimplifyPass(job, running, sensitive).catch((error: unknown) => console.error(error));
  }

  async #runSimplifyPass(job: Job, running: RunningReview, sensitive: string[]): Promise<void> {
    const deps = { settings: this.#settings, store: this.#store, sessions: this.#sessions, redactor: (of: Job) => reviewRedactor(this.#settings, of), imageRefs: (of: Job, task: string) => this.imageRefs(of, task),
      pathDenials: (of: Job, worktree: string, tmp: string) => sessionDenials(this.#settings, of, worktree, tmp), launch: (of: Job) => this.#launch('simplify')(of).catch((error: unknown) => Promise.reject(error instanceof BudgetRefusal ? (refused = error) : error)) };
    let refused: BudgetRefusal | undefined;
    const { outcome, limit, stop, settings } = await runSimplifyAttempt(deps, job, running);
    await this.#locks.locked(async () => {
      if (refused === undefined) return this.#simplifyEnded(job, running, sensitive, outcome, settings, limit, stop);
      this.#sessions.reviews.delete(`${job.workspace}/${job.ticket}`);
      await publishBudgetStop(this.#holdPorts, job, refused);
    });
  }

  // Write the attempt result first. An outdated pass keeps only that result and an ignored event.
  // A current pass that hits its usage limit keeps only the result and runs again on Resume.
  async #simplifyEnded(started: Job, running: RunningReview, sensitive: string[], outcome: StructuredOutcome<SimplifyOutput>, settings: ClaudeSettings, limit?: UsageLimit, stop?: string): Promise<void> {
    const { workspace, ticket, iteration } = started;
    const key = `${workspace}/${ticket}`;
    if (this.#sessions.reviews.get(key) !== running || running.controller.signal.aborted) {
      return;
    }
    this.#sessions.reviews.delete(key);
    const job = await this.#store.jobs.read(workspace, ticket);
    if (job === undefined || job.created_at !== started.created_at) {
      return;
    }
    const current = job.state === 'awaiting_review' && job.iteration === iteration;
    // A launch hold leaves the pass available to rerun.
    if (!outcome.ok && outcome.hold !== undefined) {
      const { simplify_iteration: _used, ...unused } = job;
      return void (current ? await publishHold(this.#holdPorts, unused, outcome, { action: 'verdict' }) : undefined);
    }
    const guarded = outcome.ok ? guardSuggestions(outcome.output.suggestions, await this.#store.jobs.readLedger(workspace, ticket)) : undefined;
    const published = await recordSimplify(this.#store.jobs, job, iteration, outcome, guarded?.kept, settings);
    if (current && limit !== undefined) {
      // Charge the attempt to the workflow budget before parking.
      await settleDetached(this.#holdPorts, job, 'simplify', published?.id, outcome.startedAt);
      await this.#peers.control.park(job, 'simplify', limit);
      return;
    }
    await this.#store.jobs.appendEvent(workspace, ticket, {
      ts: now(), iteration, type: 'simplify', reviewer: SIMPLIFIER, suggestions: guarded?.kept.length ?? 0, dropped: guarded?.dropped.length ?? 0,
      ...(outcome.ok ? {} : { error: outcome.message }), ...(current ? {} : { ignored: true as const }),
    });
    if (!current) {
      return;
    }
    const record: SimplifyRecord = outcome.ok
      ? { reviewer: SIMPLIFIER, summary: outcome.output.summary, suggestions: guarded!.kept, dropped: guarded!.dropped, cost_usd: outcome.costUsd, model: outcome.model, started_at: outcome.startedAt, ended_at: outcome.endedAt,
        ...(published !== undefined ? { result_attempt: published } : {}) }
      : { reviewer: SIMPLIFIER, error: outcome.message, started_at: outcome.startedAt, ended_at: outcome.endedAt };
    await this.#store.jobs.writeSimplify(workspace, ticket, iteration, record);
    if (stop !== undefined && !outcome.ok) {
      await this.#store.transition(job, 'needs_human', 'verdict', { code: stop, message: outcome.message });
      return;
    }
    await this.applying(job, () => this.#offerSimplify(job, record, sensitive));
  }

  // Hold the operation lock.
  async #offerSimplify(job: Job, record: SimplifyRecord, sensitive: string[]): Promise<void> {
    const offered = 'suggestions' in record && record.suggestions.length > 0;
    if (!offered || (await skipSimplifyByRule(this.#settings, this.#store, job, record))) {
      await this.#prepare(job, sensitive, offered ? { note: { by: 'rule', note: 'auto_land: simplify_skip' } } : undefined);
      return;
    }
    const ports = { store: this.#store, locks: this.#locks, settings: this.#settings };
    // Settle the verified result first. A hook stop takes precedence over the offer.
    if (await settleSimplifyOffer(ports, job, record.result_attempt)) return;
    await this.#store.transition(job, 'needs_human', 'verdict', await requestHold(ports, job, { code: SIMPLIFY_CODE, message: offerMessage(record.suggestions) }));
  }

  simplify(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number; check_after_minutes: number }> {
    return this.#peers.control.request(workspaceName, ticket, { kind: 'simplify' }) as Promise<{ state: JobState; iteration: number; check_after_minutes: number }>;
  }

  checkSimplify(job: Job): void {
    if (job.state !== 'needs_human' || job.error?.code !== SIMPLIFY_CODE) {
      throw new FactoryError('invalid_state', `sf simplify needs needs_human with ${SIMPLIFY_CODE}; the job is ${job.state}${job.error !== undefined ? ` (${job.error.code})` : ''}.`);
    }
  }

  applySimplify(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number; check_after_minutes: number }> {
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      const job = await this.#store.job(workspaceName, ticket);
      this.checkSimplify(job);
      const ledger = await this.#store.jobs.readLedger(workspaceName, ticket);
      // Replay may finish its own saved Fix. Any other second application is refused.
      const continuation = continuationScope.getStore();
      const ours = await hasContinuationFix(await this.#settings.resolve(workspaceName), ticket, continuation, { jobs: this.#store.jobs, job });
      if (ledger.some(isSimplification) && !ours) {
        throw new FactoryError('invalid_state', 'The simplification was applied on this job already; it runs once per job.');
      }
      const record = await this.#store.jobs.readSimplify(workspaceName, ticket, job.iteration);
      if (record === undefined || !('suggestions' in record) || record.suggestions.length === 0) {
        throw new FactoryError('invalid_state', `Iteration ${job.iteration} has no suggestion of the simplification pass.`);
      }
      if (job.worktree === null || !(await exists(job.worktree))) {
        throw new FactoryError('worktree_missing', `The worktree of ${workspaceName}/${ticket} is missing; sf reset the ticket and start again.`);
      }
      const fix = simplifyFix(ledger, record.summary, record.suggestions, job.iteration, now());
      const chosen = (): EventRecord => ({ ts: now(), iteration: job.iteration, type: 'simplify_chosen', choice: 'simplify', suggestions: record.suggestions.length, ...(continuation === undefined ? {} : { continuation }) });
      // Save the event before the Fix so replay publishes the same choice.
      await planEvent(job, 'simplify_chosen', chosen);
      const result = await this.#peers.turns.fix(job, fix.content, { ...(ledger.some(isSimplification) ? {} : { ledger: fix.ledger }), fromStop: true, title: SIMPLIFY_TITLE, overLimit: true }, { by: { command: 'simplify', actor: 'unknown' } });
      if (continuation === undefined || journalOf(job) !== undefined || !(await hasEvent(this.#store.jobs, job, 'simplify_chosen', continuation))) {
        await journaledEvent(this.#store.jobs, job, 'simplify_chosen', chosen);
      }
      return { state: 'working', ...result };
    });
  }
}
