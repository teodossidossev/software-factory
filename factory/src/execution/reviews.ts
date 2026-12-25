// The review and gate pipeline: the Claude review of an iteration, the Codex gate at the
// iteration's gate level, the ledger of findings (settle), the user's retry of a failed review and
// override of a stopped gate, the simplification pass after a clean verdict, and the last review
// that starts with the MR preparation after it (execution/last-review-step.ts).
// The gate runs inside the wrapper of the sessions' read denials, and every reviewer's
// output is redacted (Redactor.output) right after its session ends, before it is stored or used.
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
import { continuationScope, jobEngine, runEngine } from './workflow-dispatch.js';
import { hasContinuationFix } from './continuation-effects.js';
import { judgedByGate } from './settled-round-evidence.js';
import { settleSimplifyOffer } from './workflow-dispatch-adapters.js';
import { requestHold } from './workflow-decisions.js';
import type { WorkflowPorts } from './workflow-dispatch-recovery.js';
import { publishHold, roundHold } from './agent-holds.js';
import { type AgentHold, type AgentLauncherOption, agentLaunchFor } from './workflow-agent-launch.js';
import { stockLaunch } from './workflow-stock-launch.js';
import { publishBudgetStop, publishRefusedRound, settleDetached, settleParkedRound } from './workflow-budget.js';
import { BudgetRefusal } from '../workflow-checkpoint-budget.js';
import type { SavedRound } from './workflow-dispute-settlement.js';
import { fixCounts, judgeRound } from './workflow-settled-round.js';
import { runSimplifyAttempt } from './simplify-step.js';
// A reviewer's end in a round, or its guarded launch's hold.
// refused: its launch the budget's final admission refused (workflow-stock-launch.ts): the round publishes that stop.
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
import { e2eEvent, testsEvent } from './events.js';
import { LastReviewStep } from './last-review-step.js';
import { OwnStep } from './own-step.js';
import { markedGroups } from './prompts.js';
import { QuickFixStep } from './quick-fix-step.js';
import { exists, type FixOptions, type RunningReview } from './shared.js';
import { reviewAttemptInput } from './review-attempt-input.js';
import { denialScope, reviewRedactor, sessionDenials } from './review-denials.js';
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

// The stops whose settlement moves the job on by itself once nothing is left to settle (src/stops.ts:
// escalated, review_disputed). A churn stop's settlement is only recorded: the job stays needs_human, and sf say moves it on.
const SETTLE_CODES: readonly string[] = settleCodes({ resumes: true });

// The stops sf accept takes on (src/stops.ts: every row with an Accept): the gate's and the ledger's, the Fix round limit,
// the simplification pass's offer (its Skip), the test step's (without passing tests) and the e2e step's (without passing e2e specs).
const ACCEPT_CODES: readonly string[] = codesWithAction('accept');

// The code of a session the factory refused to start because the user settings weaken the sandbox; undefined for any other failure.
const refusalCode = (error: unknown): string | undefined =>
  error instanceof FactoryError && error.code === USER_SETTINGS_WEAKEN_SANDBOX ? error.code : undefined;

// The gate tokens the budget counts: those since the user's last message at a limit stop.
const countedTokens = (job: Job): number => job.gate_tokens - (job.gate_budget_from ?? 0);

// What ReviewsPart calls of the other parts, by just those methods.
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
  readonly #settings: SettingsPort;
  readonly #stop: StopPort;
  // The parts it calls (src/execution.ts wires them).
  readonly #peers: ReviewsPeers;
  // The last review after a clean round, beside MR preparation.
  readonly #lastReview: LastReviewStep;
  // A workspace's own step after Implement, before the round.
  readonly #ownStep: OwnStep;
  // The decision of a quick fix, before any round; on a workflow run the turn that publishes it asks (TurnsPart).
  readonly quickFix: QuickFixStep;
  // What a round's preparation and capture read of the job (execution/review-round.ts).
  readonly #roundDeps: RoundDeps;

  constructor(store: JobStorePort, locks: LockPort, sessions: LivePort, runner: RunnerPort, settings: SettingsPort, stop: StopPort, peers: ReviewsPeers) {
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
    });
    this.#roundDeps = {
      jobs: store.jobs, config: settings.config, withinDelta: (job, record) => withinDelta(job, record, this.#deltaReads(job)),
      deltaReads: (job) => this.#deltaReads(job), unaccepted: (job, accepted) => this.unaccepted(job, accepted),
    };
    this.quickFix = new QuickFixStep({
      store, settings, mayTouch: (job) => this.#mayTouch(job),
      prepare: (job, accepted) => this.applying(job, async () => void (await peers.mr.prepareMr(job, accepted))),
    });
  }

  // The job's images as prompt images: the job's own copy, with the alt texts of the Task
  // text given (the one the agent reads); [] without images.
  imageRefs(job: Job, task: string): ImageRef[] {
    return imageRefs(job.ticket, this.#store.jobs.attachmentsDir(job.workspace, job.ticket), job.attachments ?? [], task);
  }

  // Starts the review round of the job's last iteration (src/round.ts); it runs outside the lock. The gate level is decided and recorded first; then
  // each reviewer of the round without a stored verdict starts, both together in a joint round, as one RunningReview (one AbortController cancels
  // both); with every verdict stored the outcome applies at once. A job without the Claude review gets the gate alone, which is then its review; one
  // whose gate runs used up the gate budget gets no gate. A review still running for the job is cancelled. Nothing with SF_REVIEW=off. Every caller
  // (the publish, the go-on after a settlement, the end of a conflict turn, the retry, the pick-up of a runner) goes through here. Only under the lock.
  // A saved, unapplied Fix of the iteration starts its turn first, before any round or limit (TurnsPart.resumeFix). A job with quick_fix meets the
  // quick fix's decision first, whatever SF_REVIEW says (QuickFixStep): quick goes on to MR preparation with no round; full goes on below. Then a job
  // whose workflow stands on a workspace's own step runs that step (OwnStep.start), whose end starts the round, or the Fix it asks for.
  async startReview(given: Job): Promise<void> {
    this.#runner.runnerJob();
    const { config } = this.#settings;
    if (this.#stop.isStopping() || (await this.#peers.turns.resumeFix?.(given)) === true) {
      return;
    }
    const job = given.quick_fix === undefined ? given : await this.quickFix.decide(given);
    if (job === undefined || !config.review || (await this.#ownStep.start(job))) {
      return;
    }
    const { workspace, ticket, iteration } = job;
    const { place, runs, limit } = await this.#placed(job);
    const { budget, lines, limits } = limit;
    if (place === 'only' && runs.gate && countedTokens(job) >= budget) {
      // The held round is captured first (no attempt). A workflow job's gate then completes the round and publishes the stop (go false).
      const held = await recordBudgetHold(this.#roundDeps, job, limit);
      const error = { code: 'gate_budget', message: budgetMessage(countedTokens(job), budget, lines, limits?.gate_token_budget) };
      if ((await this.#settings.steps?.gate(job, 'review', { status: 'needs_human', gateHeld: true }, { classic: error, note: held }))?.go === false) {
        return;
      }
      // from: awaiting_review (every caller)
      // The prelaunch hold has no fresh reviewer result, so requestHold publishes its native error.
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
    await journaledLaunch(job, 'review', iteration, null, () => void this.#round(job, running, runs, place, limit).catch((error: unknown) => console.error(error)));
  }

  // The gate's place in the round of the job's iteration, the reviewers still without a stored verdict, the gate budget with the round's limits (roundBudget: taken here once, for the whole round) and the gate's level (none with the gate off). record: as #gateRuns takes it.
  async #placed(job: Job, record = true): Promise<{ place: GatePlace; runs: { claude: boolean; gate: boolean }; limit: GateBudget; level: GateDecision | undefined }> {
    const review = claudeReviews(job) ? await this.#store.jobs.readReview(job.workspace, job.ticket, job.iteration) : undefined;
    const gate = await this.#store.jobs.readGate(job.workspace, job.ticket, job.iteration);
    const stored = { claude: review !== undefined && 'verdict' in review, gate: gate !== undefined && 'verdict' in gate };
    const kept = stored.gate && job.engine === 'workflow' && job.workflow_superseded === undefined && (await judgedByGate(this.#store.jobs, job, gate)); // the verdict of a gate that judged the saved round on a frozen workflow counts with the gate turned off since
    const level = kept || !claudeReviews(job) || this.#settings.config.gate.on ? await this.#gateRuns(job, record) : undefined;
    const limit = await roundBudget(this.#holdPorts, job);
    const place = gatePlace({ claudeReview: claudeReviews(job), levelRuns: level?.ran === true, stored: stored.gate, tokens: countedTokens(job), maxTokens: limit.budget });
    return { place, runs: roundRuns(place, stored), limit, level };
  }

  // The stored round as startReview would apply it now, and its capture (a settlement's); undefined while a reviewer would still run or the budget holds the gate. Nothing is written here, so a
  // settlement refused on this leaves the job as it was: a gate level not decided yet is recorded where the round is applied, by startReview or, before its capture, by record (meta.json left as it is: standsOn compares it). Only under the lock.
  async savedRound(job: Job): Promise<SavedRound | undefined> {
    const { place, runs, limit, level } = await this.#placed(job, false);
    return !this.#settings.config.review || place === 'budget' || runs.claude || runs.gate ? undefined : {
      round: await prepareRound(this.#roundDeps, job, place, {}, limit),
      record: async (round, outcome) => (await (level === undefined ? undefined : this.#recordLevel(job, level)), await writeDropped(this.#store.jobs, job, round, outcome), recordReviewRound(this.#roundDeps, job, round, outcome)),
    };
  }

  // Runs the reviewers of a round at the same time; each end keeps its record; once both ended, the round's outcome applies under the lock while the job still awaits review of the same iteration.
  async #round(job: Job, running: RunningReview, runs: { claude: boolean; gate: boolean }, place: GatePlace, limit: GateBudget): Promise<void> {
    const [claude, gate] = await Promise.all([runs.claude ? this.#review(job, running, place) : undefined, runs.gate ? this.#gate(job, running) : undefined]);
    await this.#locks.locked(async () => {
      const key = `${job.workspace}/${job.ticket}`;
      if (this.#sessions.reviews.get(key) !== running || running.controller.signal.aborted) {
        return;
      }
      this.#sessions.reviews.delete(key);
      const read = await this.#store.jobs.read(job.workspace, job.ticket);
      // Another job of the ticket (after a reset), or one that moved on, is not this round's.
      if (read !== undefined && read.created_at === job.created_at && read.state === 'awaiting_review' && read.iteration === job.iteration) {
        // A reviewer's hold ends the round before its outcome: no Fix of its sibling's findings, no credit (agent-holds.ts).
        const hold = roundHold({ claude, gate });
        const refused = claude?.refused ?? gate?.refused; // a launch the budget refused: the sibling that ran settled first, then its stop, published once
        await this.applying(read, async () => void (hold !== undefined ? await publishHold(this.#holdPorts, read, { ok: false, hold }, { action: 'verdict' })
          : refused !== undefined ? await publishRefusedRound(this.#holdPorts, this.#roundDeps, read, place, { claude, gate }, limit, refused) : await this.#applyRound(read, place, { claude, gate }, limit)));
      }
    });
  }

  // The round's outcome (roundOutcome) from the reviewers' records of the iteration and how each ended in this round: a usage limit parks the job, a
  // failure or a stop hands it to the user, a fix is the next Fix section, clean goes on to Clean with the paths the verdicts accepted. The items a
  // verdict dropped (they reopened an accepted risk, or lie outside a delta round's delta without a reason, dropOutside) are marked in its record. The
  // inputs are captured from the same RoundInput before the outcome is routed (a park's with its resolved limit: execution/review-round.ts), and each
  // decision row names the capture and the attempts beside review.json and gate.json. Only under the lock.
  async #applyRound(job: Job, place: GatePlace, ends: { claude?: SessionEnd; gate?: SessionEnd }, limit: GateBudget): Promise<void> {
    const round = await prepareRound(this.#roundDeps, job, place, ends, limit);
    const outcome = roundOutcome(round.input);
    await writeDropped(this.#store.jobs, job, round, outcome);
    const iterationResults = [round.stored && 'review.json', round.storedGate && 'gate.json'].filter((name): name is string => typeof name === 'string');
    if (outcome.kind === 'park') {
      if (await settleParkedRound(this.#holdPorts, job, ends, {}, round.input)) return; // admitted reviewers settled first; a failed after hook stops instead
      await this.#peers.control.park(job, outcome.step, outcome.limit, { evidence: async (resolved) => ({ results: await recordReviewRound(this.#roundDeps, job, round, outcome, resolved), iterationResults }) });
      return;
    }
    const note = { results: await recordReviewRound(this.#roundDeps, job, round, outcome), iterationResults };
    // A Fix's round, judged against the limit of rounds without progress it started with: TurnsPart.fix counts the same.
    const judged = outcome.kind === 'fix' ? judgeRound(job, outcome.progress, (limit.limits ?? await reviewLimits(this.#holdPorts, job)).stalled_review_rounds) : undefined;
    // A workflow job's gate (workflow-dispatch-steps.ts): the round's join decides; false: it stopped the job. gateHeld: the budget held the Codex gate, which never ran.
    const gate = async (status: 'pass' | 'findings' | 'needs_human', classic?: { code: string; message: string }): Promise<boolean> => (await this.#settings.steps?.gate(job, 'review', { status, ...(place === 'budget' ? { gateHeld: true as const } : {}), ...(judged !== undefined ? { stalled: judged.uses } : {}) }, {
      ...(classic !== undefined ? { classic } : {}), note, expect: status === 'findings' ? ['fix'] : ['clean'],
      // A workflow stop of a Fix round keeps the round's ledger and counts, as a classic stop does.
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
      // from: awaiting_review (#round, startReview)
      await (outcome.kind === 'stop' ? this.#store.transition(job, 'needs_human', 'verdict', { code: outcome.code, message: outcome.message }, undefined, note) : this.afterClean(job, outcome.accepted, note));
    }
  }

  // The user's retry of a failed review (sf review, the dashboard's Retry review): the job goes back to awaiting_review without a
  // new iteration, the failed review.json goes (on a frozen workflow gate.json too), and the review of the last iteration runs again.
  retryReview(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number }> {
    return this.#peers.control.request(workspaceName, ticket, { kind: 'review' }) as Promise<{ state: JobState; iteration: number }>;
  }

  // sf review needs the review on and a job that a failed review handed to the user.
  checkRetryReview(job: Job): void {
    if (!this.#settings.config.review) {
      throw new FactoryError('review_off', 'The Claude review is off (SF_REVIEW=off); nothing would review the iteration.');
    }
    if (job.state !== 'needs_human' || job.error?.code !== 'review_failed') {
      throw new FactoryError('invalid_state', `sf review needs needs_human after a failed review (review_failed); the job is ${job.state}${job.error !== undefined ? ` (${job.error.code})` : ''}.`);
    }
  }

  // The retry in the runner.
  retryReviewInRunner(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number }> {
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      const job = await this.#store.job(workspaceName, ticket);
      this.checkRetryReview(job);
      if (job.worktree === null || !(await exists(job.worktree))) {
        throw new FactoryError('worktree_missing', `The worktree of ${workspaceName}/${ticket} is missing; sf reset the ticket and start again.`);
      }
      await this.#store.jobs.removeReview(workspaceName, ticket, job.iteration);
      // A continuation's adapter (workflow-command.ts's again): the round is a new attempt, which no stored verdict binds to, so the gate judges again too.
      await (journalOf(job) === undefined ? undefined : this.#store.jobs.removeGate(workspaceName, ticket, job.iteration));
      // from: needs_human (checkRetryReview)
      const next = await this.#store.transition(job, 'awaiting_review', 'review_retry');
      await this.startReview(next);
      // The job as the start left it: a gate over its budget hands it to the user at once.
      const started = await this.#store.job(workspaceName, ticket);
      return { state: started.state, iteration: started.iteration };
    });
  }

  // The user's override of a stopped gate (sf accept, the dashboard's Accept and prepare MR): a job the gate handed over (needs_human with gate_rounds,
  // gate_budget or gate_failed), or the ledger or the Fix round limit (iteration_limit) stopped, goes on as after a clean gate, to MR preparation with
  // the accepted paths. With the Claude review on, its last iteration needs a clean Claude review, except at the Fix round limit (whatever the last
  // verdict), and the paths are the review's accepted_sensitive; with it off no clean review is needed, and the paths are the last gate.json's. Over a
  // ledger stop the findings it covers become accepted risks for the rest of the job, written before the guard (src/stop-findings.ts
  // overrideUnapplied). The override is recorded when MR preparation starts: gate-override.json with what goes unapplied (the Codex items, the gate's
  // error, or the ledger's findings) and a gate_overridden event; the Merge request screen lists it under the MR text (src/mr-notes.ts).
  acceptGate(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number; branch: string }> {
    return this.#peers.control.request(workspaceName, ticket, { kind: 'accept' }) as Promise<{ state: JobState; iteration: number; branch: string }>;
  }

  // The code the gate (or the ledger, or the Fix round limit) stopped with;
  // invalid_state unless it is one sf accept takes on.
  checkAcceptGate(job: Job): string {
    const code = job.error?.code;
    if (job.state !== 'needs_human' || code === undefined || !ACCEPT_CODES.includes(code)) {
      throw new FactoryError('invalid_state', `sf accept needs needs_human after the gate or the ledger stopped the job or at the Fix round limit, or when the simplification pass offered suggestions (${ACCEPT_CODES.join(', ')}); the job is ${job.state}${code !== undefined ? ` (${code})` : ''}.`);
    }
    return code;
  }

  // The override's own checks before anything is written: acceptGateInRunner's, and with no effect a batched Yes's admission of an Accept or a
  // Skip (src/execution/workflow-batch-admission.ts) on the job back at its saved stop, refused in the Accept's own words. The stop sf accept takes
  // on, then with the Claude review on, but at the Fix round limit, its clean verdict of the last iteration and no marked path it leaves unaccepted.
  // Returns the stop's code, the last gate.json and the paths the deciding review accepted: Claude's (whatever its verdict at the Fix round limit),
  // or with the Claude review off the last gate.json's. prepareMr refuses the marked paths they leave (sensitive_unacknowledged).
  async admitAccept(job: Job): Promise<{ code: string; gate: GateRecord | undefined; gateAccepted: string[]; accepted: string[] }> {
    const code = this.checkAcceptGate(job);
    const gate = job.iteration > 0 ? await this.#store.jobs.readGate(job.workspace, job.ticket, job.iteration) : undefined;
    const gateAccepted = gate !== undefined && 'verdict' in gate ? gate.accepted_sensitive : [];
    if (!claudeReviews(job)) {
      return { code, gate, gateAccepted, accepted: gateAccepted };
    }
    const review = job.iteration > 0 ? await this.#store.jobs.readReview(job.workspace, job.ticket, job.iteration) : undefined;
    if (code !== 'iteration_limit') { // items the ledger dropped (they reopened an accepted risk) never count
      if (review === undefined || !('verdict' in review) || actedVerdict(withoutDropped(review)) !== 'clean') {
        const what = review === undefined ? 'has none' : !('verdict' in review) ? 'failed' : review.verdict === 'fix' ? 'says fix' : 'says clean with a blocker or major item';
        throw new FactoryError('invalid_state', `sf accept needs a clean Claude review of the last iteration (${job.iteration}); it ${what}.`);
      }
      const unaccepted = await this.unaccepted(job, review.accepted_sensitive);
      if (markedGroups(unaccepted).length > 0) { // the marked paths only: a standing rule finding never refuses the Accept
        throw new FactoryError('invalid_state', `sf accept needs a clean Claude review of the last iteration (${job.iteration}); it does not accept the ${markedGroups(unaccepted).map((group) => `${group.label} ${group.paths.join(', ')}`).join(' and the ')}.`);
      }
    }
    return { code, gate, gateAccepted, accepted: review !== undefined && 'verdict' in review ? review.accepted_sensitive : [] };
  }

  // The override in the runner.
  acceptGateInRunner(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number; branch: string }> {
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      const job = await this.#store.job(workspaceName, ticket);
      const { code, gate, gateAccepted, accepted } = await this.admitAccept(job);
      if ((codesWith('tests') as string[]).includes(code)) {
        return this.#acceptTests(job, accepted, gate, TEST_CODES.includes(code) ? 'tests' : 'e2e');
      }
      if (code === SIMPLIFY_CODE) {
        // Skip: MR preparation as after the clean gate (no gate override), with the paths both reviewers
        // accepted; simplify.json is marked skipped, so the Merge request screen lists the suggestions (src/mr-notes.ts).
        const record = await this.#store.jobs.readSimplify(workspaceName, ticket, job.iteration);
        return this.#prepare(job, [...new Set([...accepted, ...gateAccepted])], { onAccepted: () => writeSkip(this.#store.jobs, job, record) });
      }
      const at = now();
      // Over a ledger stop the gate's items until the Accept is final.
      const override: GateOverride = { at, code, unapplied: await overrideUnapplied(this.#store.jobs, job, gate, LEDGER_ACCEPT_CODES.includes(code) ? 'gate' : code, at) };
      // A ledger stop's Accept is final once the marked paths are checked, before the guard and the branch and target checks; in a
      // continuation's journal its ledger accept effect (the saved ledger and findings on a replay, never computed again).
      const beforeGuard = LEDGER_ACCEPT_CODES.includes(code) ? async (): Promise<void> => {
        const made = await journaledLedger(this.#store.jobs, job, 'accept', async () => acceptUnapplied({ code, ledger: await this.#store.jobs.readLedger(workspaceName, ticket), gate, iteration: job.iteration, at }) as { ledger: LedgerEntry[]; unapplied: unknown[] });
        override.unapplied = made.unapplied as GateOverride['unapplied'];
      } : undefined;
      return this.#peers.mr.prepareMr(job, accepted, { beforeGuard, onAccepted: () => writeGateOverride(this.#store.jobs, job, override, gate) });
    });
  }

  // The Accept of a stop of the test step (kind tests: tests_failed, tests_unavailable) or of the e2e
  // step (kind e2e: e2e_failed, e2e_unavailable): MR preparation without passing tests or e2e specs.
  // No gate override: the gate was clean, off or already overridden. The accepted paths are the
  // Retry's: accepted (the Claude review's, or the gate's without the Claude review), plus with the
  // Claude review the gate's when it was clean and not overridden. Once every check passed, the kind's record says accepted_failing (with
  // the run's details, an e2e run's ports and failing tests too), so its step is skipped, and a tests or e2e event records it. Only under the lock.
  async #acceptTests(job: Job, accepted: string[], gate: GateRecord | undefined, kind: 'tests' | 'e2e'): Promise<{ state: JobState; iteration: number; branch: string }> {
    const { workspace: workspaceName, ticket, iteration } = job;
    const record = await this.#store.jobs.readTests(workspaceName, ticket, iteration, kind);
    // On the workflow engine only a proved failure is accepted (test-step.ts); a journal's replay stands on the waiver it saved.
    const saved = await savedWaiver(job, kind);
    if (saved === undefined || record === undefined) checkAcceptable(record, kind, iteration, runEngine(this.#settings.engine ?? jobEngine, job) === 'workflow');
    const overridden = (await this.#store.jobs.readGateOverride(workspaceName, ticket, iteration)) !== undefined;
    const gateAccepted = claudeReviews(job) && !overridden && gate !== undefined && 'verdict' in gate && actedVerdict(withoutDropped(gate)) === 'clean' ? gate.accepted_sensitive : [];
    const from = saved?.accepted_from ?? record!.outcome;
    // In a continuation's journal: check_waiver <kind> and event <kind> (review-result-hooks.ts).
    return this.#peers.mr.prepareMr(job, [...new Set([...accepted, ...gateAccepted])], { onAccepted: () => writeCheckWaiver(this.#store.jobs, job, kind, record!, from, (at, waived) => ({ ...(kind === 'e2e' ? e2eEvent : testsEvent)(iteration, at, waived), ts: at })) });
  }

  // The user's settlement of an escalated or contested ledger entry (sf settle, the dashboard's Accept risk and Must fix) at needs_human: accept makes
  // it accepted_risk, fix user_fix. Once an escalated or review_disputed stop has no escalated entry and no disputed contest left, the job goes on by
  // itself: a Fix section with the fixes the user decided, or else the review that was stopped runs again; after review_churn the settlement is only
  // recorded (sf say goes on). fix of a risk the arbiter accepted, at needs_human or ready_for_human_review, reopens it: user_fix, and its Fix runs at
  // once. A batch (the dashboard's stop card) settles the stop's offered findings at once (src/stop-findings.ts settleBatch). A run on its frozen
  // workflow settles in workflow-dispute-settlement.ts instead, but for a reopened arbiter's risk: that goes as the user's message (its checks, its
  // journal), whose turn starts with the ledger written (UserTurns). The answer has the entry as it is after the reply: still accepted_risk where the
  // workflow answered the message with a stop of its own.
  settle(workspaceName: string, ticket: string, id: string, decision: Decision, note?: string): Promise<{ state: JobState; id: string; status: string; waiting: string[] }>;
  settle(workspaceName: string, ticket: string, batch: StopBatch): Promise<{ state: JobState }>;
  async settle(workspaceName: string, ticket: string, first: string | StopBatch, decision: Decision = 'accept', note = ''): Promise<unknown> {
    const send = (request: Exclude<RunnerRequest, { kind: 'turn' }>): Promise<unknown> => this.#peers.control.request(workspaceName, ticket, request);
    if (typeof first !== 'string') {
      return send({ kind: 'settle', ...first });
    }
    const request = { kind: 'settle', id: first, decision, note } as const;
    const job = decision === 'fix' ? await this.#store.job(workspaceName, ticket) : undefined;
    if (job !== undefined && runEngine(this.#settings.engine ?? jobEngine, job) === 'workflow') {
      this.checkSettle(job, request);
      if (reopensArbiterRisk(await this.#store.jobs.readLedger(workspaceName, ticket), first, job.state)) {
        const { state } = await send({ kind: 'say', message: reopenedMessage(first), reopens: { id: first, note } }) as { state: JobState };
        const ledger = await this.#store.jobs.readLedger(workspaceName, ticket);
        return { state, id: first, status: ledger.find((entry) => entry.id === first)?.status, waiting: unsettled(ledger).map((entry) => entry.id) };
      }
    }
    return send(request);
  }

  // sf settle needs needs_human (ready_for_human_review for a fix: a reopened arbiter's risk; after the
  // push, a follow-up ticket), a ledger id, accept or fix, a note of plain text; the entry is the runner's
  // to check. A batch: checkBatch.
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

  // The settlement in the runner.
  settleInRunner(workspaceName: string, ticket: string, request: Extract<RunnerRequest, { kind: 'settle' }>): Promise<unknown> {
    const read = (): Promise<Job> => this.#store.job(workspaceName, ticket);
    if ('offer_id' in request) {
      const engine = (job: Job): 'classic' | 'workflow' => runEngine(this.#settings.engine ?? jobEngine, job);
      return lockedJob(this.#locks, { workspace: workspaceName, ticket }, () => settleBatch({ jobs: this.#store.jobs, job: read, engine, turns: this.#peers.turns }, request, new Date()));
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

  // The ports a hold is published with, and the guarded launch of a workflow job's reviewer
  // (workflow-agent-launch.ts's agentLaunchFor: none on a classic claim).
  get #holdPorts(): WorkflowPorts {
    return { store: this.#store, locks: this.#locks, settings: this.#settings };
  }
  #launch = (role: 'review' | 'gate' | 'simplify'): ((job: Job) => Promise<AgentLauncherOption>) => (job) => stockLaunch(this.#holdPorts, job, LAUNCH_HANDLER[role], () => agentLaunchFor(this.#holdPorts, job, role)); // the budget's final admission first

  // What a reviewer's attempt reads of the job (execution/review-attempt-input.ts).
  #reviewInput(job: Job, worktree: string, role: 'claude_review' | 'codex_gate'): ReturnType<typeof reviewAttemptInput> {
    return reviewAttemptInput({ jobs: this.#store.jobs, settings: this.#settings, mayTouch: (of) => this.#mayTouch(of), deltaReads: (of) => this.#deltaReads(of) }, job, worktree, role);
  }

  // Runs the review session, then keeps its end under the lock; how it ended, for the round (place: the gate's in it).
  async #review(job: Job, running: RunningReview, place: GatePlace): Promise<HeldEnd> {
    const { model, maxTurns } = await launchModel(this.#holdPorts, job, 'claude_review'); // the launch's; the model its result's too
    let effort: ClaudeSettings['reviewEffort']; // the session's and its result's; none for a review that failed before it was given one
    let outcome: ReviewOutcome;
    let method: RecordedSkills = { review_method: 'none' };
    // The code a session refused before it started stops the job with (user_settings_weaken_sandbox).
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
        // The session live in events.jsonl.
        onMessage: (message) => this.#sessions.appendLive(job, 'review_message', redactor.reviewMessage(message)), ...(await this.#launch('review')(job)),
      });
    } catch (error) {
      if (error instanceof BudgetRefusal) return this.#sessions.afterSession(job).then(() => ({ refused: error })); // nothing started: no record, no event, no credit
      const at = now();
      stop = refusalCode(error);
      outcome = { ok: false, message: `The review could not start: ${(error as Error).message}`.slice(0, 1000), startedAt: at, endedAt: at };
    }
    // A guarded launch's hold: no record, no event, no credit; the round publishes it (agent-holds.ts).
    if (!outcome.ok && outcome.hold !== undefined) {
      await this.#sessions.afterSession(job);
      return { hold: outcome.hold };
    }
    // A usage limit is read from the message as the session wrote it, before redaction.
    const limit = outcome.ok ? undefined : usageLimit(outcome.message, new Date(), 'claude');
    // The failure message goes to review.json, the event and the job's error: withheld or redacted like the session's prose (src/redact.ts, failure);
    // a refusal is the factory's own text, which names the settings file and the key for the user (no session ran).
    if (!outcome.ok && stop === undefined) {
      outcome = { ...outcome, message: redactor.failure(outcome.message) };
    }
    // The verdict redacted before review.json, the events, the Fix section and the prompts.
    if (outcome.ok) {
      outcome = { ...outcome, output: redactor.output(outcome.output) };
    }
    const ended = outcome;
    await this.#sessions.afterSession(job);
    const result_attempt = await this.#locks.locked(() => this.#reviewed(job, running, ended, method, place, { reviewModel: model, reviewEffort: effort }, limit));
    return { limit, code: stop, result_attempt };
  }

  // The end of a review (settings: the model and effort it was launched with). A cancelled one leaves no trace. Any other records its attempt's unified result (src/review-results.ts) first. One that hit a usage limit (limit) while
  // the job still awaits review of the same iteration writes nothing more (the round parks the job). Otherwise review.json (with method, the review method's record, and the attempt's reference) and the event are written; the round applies them. Returns the reference, undefined when none was recorded.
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

  // The job a reviewer's end belongs to: undefined when its round was cancelled, or the ticket's job is another one (after a reset).
  async #ended(started: Job, running: RunningReview): Promise<Job | undefined> {
    if (this.#sessions.reviews.get(`${started.workspace}/${started.ticket}`) !== running || running.controller.signal.aborted) {
      return undefined;
    }
    const job = await this.#store.jobs.read(started.workspace, started.ticket);
    return job !== undefined && job.created_at === started.created_at ? job : undefined;
  }

  // The undeclared sensitive paths and the paths outside the Task's scope of the job's last iteration not in accepted, nor accepted by the user as a risk, nor, while a quick fix
  // runs, accepted before it (quick_fix.accepted), as fix items; a path outside the scope that a verdict of an earlier iteration accepted (acceptedBefore of src/review.ts, Claude's and the gate's
  // records, each read on its own by eachRecord) raises no scope item, an undeclared sensitive one still needs this round's acceptance; of a delta round's iteration only
  // those on its judged paths (src/review-delta.ts): the clean round accepted the others. After them the rule checks' findings (meta.json's rule_checks, ruleItems: no accepted_sensitive applies, an Accept risk of the user drops one; of a delta round only those on its judged paths and at '.').
  async unaccepted(job: Job, accepted: string[]): Promise<ReviewItem[]> {
    const byUser = await this.#markedAcceptedByUser(job);
    const files = job.iteration === 0 ? undefined : await judgedChange(job.iteration, this.#deltaReads(job).meta);
    return [...unacceptedItems(files ?? [], [...accepted, ...byUser, ...(job.quick_fix?.accepted ?? [])], await acceptedBefore(job.iteration, (n) => eachRecord(() => this.#store.jobs.readReview(job.workspace, job.ticket, n), () => this.#store.jobs.readGate(job.workspace, job.ticket, n)))), ...ruleItems(job.iteration === 0 ? undefined : await this.#deltaReads(job).meta(job.iteration).then((meta) => meta?.rule_checks, (error: unknown) => void console.error(error)), (files ?? []).map((file) => file.path), await this.#store.jobs.readLedger(job.workspace, job.ticket))];
  }

  // What a delta round reads of the job (src/review-delta.ts): meta.json, the user's messages, the trees in its worktree; its record of a skipped delta writes meta.json under the lock (held: the caller's) while the job is this one.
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

  // The marked paths (undeclared sensitive, outside the Task's scope) whose ledger entry the user settled as an accepted risk.
  async #markedAcceptedByUser(job: Job): Promise<string[]> {
    return (await this.#store.jobs.readLedger(job.workspace, job.ticket))
      .filter((entry) => entry.status === 'accepted_risk' && FACTORY_PROBLEMS.includes(entry.problem))
      .map((entry) => entry.path);
  }

  // The reviewer's verdict for the event, with the one the factory acts on (decide, without the items a delta round drops) when it differs.
  async #verdictOf(job: Job, output: ReviewOutput): Promise<{ verdict: Verdict; effective?: Verdict }> {
    const { kept } = await dropOutside(job, output.items, this.#deltaReads(job));
    const effective = decide({ items: kept }, await this.unaccepted(job, output.accepted_sensitive)).verdict;
    return effective === output.verdict ? { verdict: output.verdict } : { verdict: output.verdict, effective };
  }

  // The gate's level on the job's last iteration and whether the gate runs by it (src/gate-level.ts): decided once per iteration as its round starts, before
  // either review and before the gate's budget check, so a gate that does not run never stops on gate_budget. A decision already recorded in
  // gate-level.json (the job picked up again after a pause, a park or a restart of sf serve) is used as it is, and its event appended when a runner killed
  // between the two left it out of the log (#recordLevel); otherwise the level is decided from the job's change at the iteration (its meta.json files), or
  // in a delta round from its delta (skipped first if it can no longer be rebuilt, checkedMeta), the Task's may_touch and the job's rules (reviewRules), and
  // recorded with its gate_level event. A gate that the job's frozen workflow turns off (stepOff), beside the Claude review, is at level none instead.
  // record false: decided so, and nothing written (a skipped delta neither). Only under the lock.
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
      // No file list: the level cannot be known, so it is full.
      console.error(error);
    }
    // Without the Claude review the gate is the job's only review: it always runs, at level full.
    const decision = roundGateDecision({
      files: meta?.files, patchTruncated: meta?.patch_truncated === true, mayTouch: claudeReviews(job) ? await this.#mayTouch(job) : [], ...(await reviewRules(this.#holdPorts, job)),
    }, { claudeReview: claudeReviews(job), gateFixes: job.gate_fixes, clean: job.clean }, meta?.delta);
    await (record ? this.#recordLevel(job, decision) : undefined);
    return decision;
  }

  // The gate's level recorded for the job's last iteration, once, with its event: one recorded before stays, and its event is appended only when a cut left it out of the log.
  async #recordLevel({ workspace, ticket, iteration }: Job, decision: GateDecision): Promise<void> {
    const { jobs } = this.#store;
    const recorded = await jobs.readGateLevel(workspace, ticket, iteration);
    const { at, level, ran, reasons } = recorded ?? { ...decision, at: now() };
    await (recorded === undefined ? jobs.writeGateLevel(workspace, ticket, iteration, { ...decision, at }) : undefined);
    const event: EventRecord = { ts: at, iteration, type: 'gate_level', level, ran, reasons };
    const logged = recorded !== undefined && (await readFile(jobs.eventsPath(workspace, ticket), 'utf8')).split('\n').includes(JSON.stringify(event));
    await (logged ? undefined : jobs.appendEvent(workspace, ticket, event));
  }

  // The may_touch of the Task file in the work checkout, as the marks of the job's files read it
  // (never the worktree's copy, which the Implementer could edit); undefined when it cannot be read (the level is then full).
  async #mayTouch(job: Job): Promise<string[] | undefined> {
    try {
      return mayTouch(parseFrontMatter(await readTask(await this.#settings.resolve(job.workspace), job.ticket)) ?? new Map<string, string>());
    } catch (error) {
      console.error(error);
      return undefined;
    }
  }

  // Applies a verdict (work) to a job awaiting review; a failure to apply it hands the job to the user. Only under the lock.
  async applying(job: Job, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      // iteration_limit has already handed the job to the user.
      if (error instanceof FactoryError && error.code === 'iteration_limit') {
        return;
      }
      console.error(error);
      const latest = await this.#store.jobs.read(job.workspace, job.ticket);
      if (latest?.state === 'awaiting_review') {
        const code = error instanceof FactoryError ? error.code : 'review_failed';
        // from: awaiting_review (the guard above)
        await this.#store.transition(latest, 'needs_human', 'verdict', { code, message: `The review's verdict could not be applied: ${(error as Error).message}`.slice(0, 1000) });
      }
    }
  }

  // Runs the gate, then keeps its end under the lock; how it ended, for the round. Its role in the
  // prompt: the only reviewer without the Claude review, else one of the joint round's two.
  async #gate(job: Job, running: RunningReview): Promise<HeldEnd> {
    const { workspace: name, ticket, iteration } = job;
    const { gate } = this.#settings.config;
    const { model, literal } = await launchModel(this.#holdPorts, job, 'codex_gate');
    const codexEffort = (await this.#settings.steps?.override(job, 'codex_gate'))?.effort ?? this.#settings.config.codexEffort;
    // The frozen step's literal model is the overlay's.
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
      // Codex inside bubblewrap under the sessions' read denials, built anew for a start that failed on a denied entry gone since (rewrap); unwrapped with SF_SANDBOX=off.
      const worktree = job.worktree;
      const build = async (): Promise<GateSandbox> => gateSandboxFor(await denialScope(this.#settings, job, worktree), { worktree, codexPath: gate.codexPath, codexHome: codexHome(), iterationDir: dir, images, tmp: tmpdir() });
      const sandbox = this.#settings.config.sandbox === undefined ? undefined : await build();
      outcome = await runGate(gatePrompt({ ...input, baseCommit: job.base_commit, onlyReviewer: !claudeReviews(job) }), {
        codexPath: gate.codexPath, cwd: job.worktree, dir, model, effort: codexEffort, images, wrapper: sandbox?.wrapper, ...(sandbox === undefined ? {} : { listed: sandbox.listed, configBind: sandbox.configBind, rewrap: build }), bwrapPath: findBwrap(),
        timeoutMs: this.#settings.config.gateTimeoutMs, signal: running.controller.signal,
        // The run live in events.jsonl, and each restart of its sandbox (sandbox_restarted).
        onEvent: (event) => this.#sessions.appendLive(job, 'gate_event', redactor.codexEvent(event)), onRestart: (restart) => this.#store.jobs.appendEvent(name, ticket, { ts: now(), iteration, type: 'sandbox_restarted', ...restart }), ...(await this.#launch('gate')(job)),
      });
    } catch (error) {
      if (error instanceof BudgetRefusal) return this.#sessions.afterSession(job).then(() => ({ refused: error })); // nothing started: no gate.json, no tokens
      const at = now();
      outcome = { ok: false, message: `The gate could not start: ${(error as Error).message}`.slice(0, 1000), tokens: noTokens(), startedAt: at, endedAt: at };
    }
    // A guarded launch's hold: no gate.json, no tokens, no gate_failed count; the round publishes it.
    if (!outcome.ok && outcome.hold !== undefined) {
      await this.#sessions.afterSession(job);
      return { hold: outcome.hold };
    }
    // A usage limit of the plan, read before redaction.
    const limit = outcome.ok ? undefined : usageLimit(outcome.message, new Date(), 'codex');
    const ended = redactedGateOutcome(outcome, redactor);
    await this.#sessions.afterSession(job);
    const result_attempt = await this.#locks.locked(() => this.#gated(job, running, ended, method, settings, ledger, limit));
    return { limit, code: ended.ok ? undefined : ended.code, result_attempt };
  }

  // The end of a gate run. A cancelled one leaves no trace; any other records its attempt's unified result first (against ledger, the one its prompt held). Then its tokens count for the job, and
  // gate.json (with method: the review method's record and skills' names; settings: the model and effort the attempt started with) and the event (naming a skill
  // left out) are written; the round applies them. A run that hit a usage limit (limit) while the job still awaits review of the same iteration is
  // discarded but for its result: no gate.json, no event, no tokens charged, so a parked rerun never counts to the gate budget. Returns the attempt's reference (in gate.json too), undefined when none was recorded.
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

  // After the deciding clean verdict: the simplification pass when it is due, else MR
  // preparation with the accepted paths (sensitive), and with it the iteration's last review
  // (#prepare). A pass that already ended on this iteration (its runner stopped before the outcome
  // applied) applies its record; one that started on it and never ended (its runner stopped while
  // it ran) is recorded as failed and goes on, as a failed run does. First the iteration becomes
  // the baseline of later delta rounds (job.json's clean, src/review-delta.ts), written at once; a
  // clean that names it already (the job picked up again) is kept as it is. Only under the lock.
  async afterClean(given: Job, sensitive: string[], note?: import('../decision-records.js').DecisionNote): Promise<void> { // note: the round's result files, for MR preparation's row when it starts here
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
      // Only a frozen literal and the step's own effort tell what the ended pass asked for; a setting may have changed since: unknown.
      const { literal, model, effort } = await launchModel(this.#holdPorts, job, 'simplify');
      await recordSimplifyInterrupted(this.#store.jobs, job, iteration, at, { reviewModel: literal ? model : undefined, reviewEffort: effort });
      await this.#prepare(job, sensitive, { note });
    } else if (await this.#simplifyDue(job)) {
      await this.#startSimplify(job, sensitive);
    } else {
      await this.#prepare(job, sensitive, { note });
    }
  }

  // MR preparation after a clean round (afterClean, the pass's outcome and its Skip): once it is
  // under way, the iteration's last review starts beside it (LastReviewStep). Only under the lock.
  async #prepare(job: Job, sensitive: string[], options?: { onAccepted?: () => Promise<void>; note?: import('../decision-records.js').DecisionNote }): Promise<{ state: JobState; iteration: number; branch: string }> {
    const answer = await this.#peers.mr.prepareMr(job, sensitive, options);
    if (answer.state === 'preparing_mr') {
      await this.#lastReview.start(await this.#store.job(job.workspace, job.ticket));
    }
    return answer;
  }

  // Whether the MR preparation of the job waits for its iteration's last review, which then calls
  // resume at its end; with startRun, one its preparation did not start starts (LastReviewStep.holds; reached: dispatch at the workflow's last_review step).
  holdsMr(job: Job, resume: (job: Job) => Promise<void>, startRun: boolean, reached?: string): Promise<boolean> {
    return this.#lastReview.holds(job, resume, startRun, reached);
  }

  // Whether a last review, or an own step's session, is under way.
  lastReviewRuns(): boolean {
    return this.#lastReview.running() || this.#ownStep.running();
  }

  // Cancels every last review and own step under way (stop()); resolves once their sessions' results are written.
  async stopLastReviews(): Promise<void> {
    await Promise.all([this.#lastReview.stopAll(), this.#ownStep.stopAll()]);
  }

  // Whether the simplification pass runs on the job: at least one Fix
  // section written (at the Fix round limit too: Simplify may go over it), and never before: the job's
  // simplify_iteration, written before a pass starts, is still absent. So it runs at most once per job,
  // whether that run ended, failed, was interrupted or the job moved on. And its frozen workflow or, where
  // that leaves it open, SF_SIMPLIFY turns it on (simplifyOn): read last, only while a pass is possible.
  async #simplifyDue(job: Job): Promise<boolean> {
    return job.fixes >= 1 && job.simplify_iteration === undefined && (await simplifyOn(this.#holdPorts, job));
  }

  // Starts the simplification pass after the deciding clean verdict: the job's simplify_iteration is
  // written first, so the pass is used up before it runs. It runs outside the lock, as the reviews
  // do, and stops with them (abort, reset). Only under the lock.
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

  // Runs the pass (its own model, and the review's session settings: SF_REVIEW_MAX_TURNS, the
  // sandbox), then applies its outcome under the lock. Its messages go to events.jsonl redacted, as
  // the review's; a failure message is redacted before it is recorded.
  async #runSimplifyPass(job: Job, running: RunningReview, sensitive: string[]): Promise<void> {
    const deps = { settings: this.#settings, store: this.#store, sessions: this.#sessions, redactor: (of: Job) => reviewRedactor(this.#settings, of), imageRefs: (of: Job, task: string) => this.imageRefs(of, task),
      pathDenials: (of: Job, worktree: string, tmp: string) => sessionDenials(this.#settings, of, worktree, tmp), launch: (of: Job) => this.#launch('simplify')(of).catch((error: unknown) => Promise.reject(error instanceof BudgetRefusal ? (refused = error) : error)) };
    let refused: BudgetRefusal | undefined; // the budget's final admission refused the pass: its stop instead of the pass's end
    const { outcome, limit, stop, settings } = await runSimplifyAttempt(deps, job, running);
    await this.#locks.locked(async () => {
      if (refused === undefined) return this.#simplifyEnded(job, running, sensitive, outcome, settings, limit, stop);
      this.#sessions.reviews.delete(`${job.workspace}/${job.ticket}`);
      await publishBudgetStop(this.#holdPorts, job, refused);
    });
  }

  // The end of the pass. A cancelled one leaves no trace; any other records its attempt's unified result first. One the job moved on from leaves only that and its
  // event (ignored); either way the job's simplify_iteration keeps any later pass from running. Otherwise simplify.json (the suggestions the
  // ledger guard kept, and those it dropped) and the event are written and the outcome applies. A pass that hit a usage limit (limit) while the job is still current
  // parks the job instead: no simplify.json, no event, and the pass runs again on Resume. settings: the model and effort it was launched with. stop: the code of a pass refused before it started: the job stops with it.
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
    // A guarded launch's hold: no record, no event, no skip; its stop while current, as the pass's other stops, the pass not used up (rerunHeldRound).
    if (!outcome.ok && outcome.hold !== undefined) {
      const { simplify_iteration: _used, ...unused } = job;
      return void (current ? await publishHold(this.#holdPorts, unused, outcome, { action: 'verdict' }) : undefined);
    }
    const guarded = outcome.ok ? guardSuggestions(outcome.output.suggestions, await this.#store.jobs.readLedger(workspace, ticket)) : undefined;
    const published = await recordSimplify(this.#store.jobs, job, iteration, outcome, guarded?.kept, settings);
    if (current && limit !== undefined) {
      await settleDetached(this.#holdPorts, job, 'simplify', published?.id, outcome.startedAt); // a workflow run's totals hold the pass before the park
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
      // from: awaiting_review (current)
      await this.#store.transition(job, 'needs_human', 'verdict', { code: stop, message: outcome.message });
      return;
    }
    await this.applying(job, () => this.#offerSimplify(job, record, sensitive));
  }

  // The outcome of the pass: suggestions are offered to the user (needs_human, simplify_offered) or, where jobs land by themselves, skipped by rule
  // (skipSimplifyByRule), then MR preparation as for none or a failed run. Only under the lock.
  async #offerSimplify(job: Job, record: SimplifyRecord, sensitive: string[]): Promise<void> {
    const offered = 'suggestions' in record && record.suggestions.length > 0;
    if (!offered || (await skipSimplifyByRule(this.#settings, this.#store, job, record))) {
      await this.#prepare(job, sensitive, offered ? { note: { by: 'rule', note: 'auto_land: simplify_skip' } } : undefined);
      return;
    }
    // A workflow job's verified offer is settled first (the simplify step at needs_human, bound to its result).
    const ports = { store: this.#store, locks: this.#locks, settings: this.#settings };
    if (await settleSimplifyOffer(ports, job, record.result_attempt)) return; // a hook of Clean or the pass stopped the run: its stop, not the offer
    // from: awaiting_review (afterClean from afterClaude, #gated and #pickUp; #simplifyEnded current)
    await this.#store.transition(job, 'needs_human', 'verdict', await requestHold(ports, job, { code: SIMPLIFY_CODE, message: offerMessage(record.suggestions) }));
  }

  // The user's Simplify on the offer (sf simplify, the dashboard's Simplify): one Fix section "Simplify" with the suggestions, each recorded
  // in the ledger as accepted_risk of reviewer simplify, and the normal pipeline (the Implementer, the Claude review, the gate). Never twice.
  simplify(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number; check_after_minutes: number }> {
    return this.#peers.control.request(workspaceName, ticket, { kind: 'simplify' }) as Promise<{ state: JobState; iteration: number; check_after_minutes: number }>;
  }

  // sf simplify needs needs_human with simplify_offered.
  checkSimplify(job: Job): void {
    if (job.state !== 'needs_human' || job.error?.code !== SIMPLIFY_CODE) {
      throw new FactoryError('invalid_state', `sf simplify needs needs_human with ${SIMPLIFY_CODE}; the job is ${job.state}${job.error !== undefined ? ` (${job.error.code})` : ''}.`);
    }
  }

  // The Simplify in the runner.
  applySimplify(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number; check_after_minutes: number }> {
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      const job = await this.#store.job(workspaceName, ticket);
      this.checkSimplify(job);
      const ledger = await this.#store.jobs.readLedger(workspaceName, ticket);
      // A continuation replayed (continuationScope) whose own Fix section is written (its marker) goes on
      // with what is missing; any other simplification already applied refuses.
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
      await planEvent(job, 'simplify_chosen', chosen); // in a continuation's journal, recorded before its publication
      const result = await this.#peers.turns.fix(job, fix.content, { ...(ledger.some(isSimplification) ? {} : { ledger: fix.ledger }), fromStop: true, title: SIMPLIFY_TITLE, overLimit: true }, { by: { command: 'simplify', actor: 'unknown' } });
      if (continuation === undefined || journalOf(job) !== undefined || !(await hasEvent(this.#store.jobs, job, 'simplify_chosen', continuation))) {
        await journaledEvent(this.#store.jobs, job, 'simplify_chosen', chosen);
      }
      return { state: 'working', ...result };
    });
  }
}
