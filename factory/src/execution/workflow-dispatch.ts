// Route runner requests on the job's frozen workflow. Old runs cannot advance.
// The runner recovers under its lock before taking requests.
// See ADR 0006, Commands and answers.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { DecisionNote } from '../decision-records.js';
import { FactoryError } from '../errors.js';
import { type Job, type JobAction, type JobState, oldRun } from '../jobs.js';
import { type RunnerRequest, type RunnerWork, sayScope } from '../runner.js';
import { canonicalStop, engineActions, type StopAction, type StopCode, STOPS } from '../stops.js';
import { type CommandKind, COMMAND_KINDS, type StopReason } from '../workflow-evaluator.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { isGroup } from '../workflow-schema.js';
import { place } from '../workflow-graph.js';
import { type ArbiterGrant, carryingDecisions, type DecisionAnswer, type Resolved, stagedHooks } from './workflow-decisions.js';
import type { WorkflowArbiter } from './workflow-arbiter.js';
import { GO_ON_MESSAGE, type HeldCommand, heldCommand, skillHeld, skillHeldRefusal } from './agent-holds.js';
import { answerRoute } from './workflow-decision-continue.js';
import { refuseDesignHold } from './workflow-design-proof.js';
import { atGuardedStop, guardedRetryAt } from './workflow-guarded-retry.js';
import type { Resumed } from './dto.js';
import { refuseAtHookStop } from './workflow-hook-holds.js';
import { cancelAfterHooks } from './workflow-dispatch-hooks.js';
import { costStopMessage } from '../workflow-budget.js';
import { type BatchRequest, classicDecision, type Confirmed } from './workflow-confirmation.js';

// Apply the staged decision just before the handler's first change.
// Discard the staged decision if the handler makes no change.
// Once applied, the continuation stays open until its effects are proved.
export type ContinueOnFirstChange = <T>(job: Job, key: string, work: () => Promise<T>) => Promise<T>;
// Fallback means the frozen workflow has no route for this command.
export type CommandRoute = { kind: 'decided'; result: unknown } | { kind: 'continue'; key: string } | { kind: 'fallback' };

const COMMAND_NAMES: Readonly<Record<CommandKind | 'quick_fix', string>> = {
  say: 'a message', quick_fix: 'a quick fix', fix: 'a requested Fix', clean: 'the clean verdict', review: 'Retry review', accept: 'Accept', settle: 'Settle', simplify: 'Simplify', retry: 'Retry',
};

const BY_HAND = 'Make the change by hand in the job\'s files, or start a new ticket for it.';

function adviceFor({ workspace, ticket, state }: Pick<Job, 'workspace' | 'ticket' | 'state'>, kind: CommandKind | 'quick_fix'): string | undefined {
  const message = kind === 'say' || kind === 'quick_fix';
  switch (state) {
    case 'needs_human':
      return `${message ? 'Use Retry if the stop offers it' : 'Send a message that says what to do next'}, or start again with the files: sf restart ${workspace} ${ticket} --keep-files.`;
    case 'working':
      return kind === 'say' ? undefined : `Send a message instead: sf say ${workspace} ${ticket} <message>. The agent reads it while it works.`;
    case 'awaiting_review':
      return 'Wait until the reviews end, then send a message.';
    case 'ready_for_human_review':
    case 'handed_over':
      return message ? BY_HAND : 'Send a message that says what to change.';
    default:
      return BY_HAND;
  }
}

export function noRoute(job: Pick<Job, 'workspace' | 'ticket' | 'state'>, kind: CommandKind | 'quick_fix'): FactoryError {
  const advice = adviceFor(job, kind);
  return new FactoryError('invalid_state', `The workflow engine has no route for ${COMMAND_NAMES[kind]} here. Nothing was changed.${advice === undefined ? '' : ` ${advice}`}`);
}

// Name Abort as well as Restart because Restart can refuse the saved state.
export function classicRunGone(job: Pick<Job, 'workspace' | 'ticket'>): FactoryError {
  const { workspace, ticket } = job;
  return new FactoryError('invalid_state', `This run was made on the classic engine, which is gone. Start again with the files: sf abort ${workspace} ${ticket}, then sf restart ${workspace} ${ticket} --keep-files.`);
}

// Use job.json to identify old runs. A pin in the checkpoint alone does not count.
export function refuseOldRun(job: Job): void {
  if (oldRun(job)) {
    throw classicRunGone(job);
  }
}

// Use the continuation key to deduplicate the handler's writes and events on replay.
export const continuationScope = new AsyncLocalStorage<string>();

export interface ClassicPair {
  code: string;
  message: string;
}

export interface ClassicStop {
  classic?: ClassicPair;
  lines?: string[];
  note?: DecisionNote;
  handoverDue?: boolean;
  // Clean's selected target may not be saved yet. Verify carried checks against it.
  target?: string;
  // True when the part moves off the commit of the ticket it builds on.
  offPart?: boolean;
  // Write the ledger before publishing a stop and include the returned counts with the job.
  // The handler does its own writes when it can continue.
  beforeStop?: () => Promise<Pick<Job, 'stalled_fixes' | 'least_open'>>;
  // Use the step's message when its Fix edge reaches its cap.
  failedMessage?: string;
  // Only these handlers can run next at this boundary. A different choice stops the job.
  // Omit expect to skip the check.
  expect?: readonly string[];
}

export type WorkflowStop =
  | { kind: 'stop'; error: ClassicPair; row: StopCode; actions: readonly StopAction[] }
  | { kind: 'hold'; state: 'waiting_limit' | 'awaiting_review'; actions: readonly HoldAction[] };

// review_stop has a Clean action without a stop row.
export interface HoldAction {
  id: 'resume' | 'abort' | 'clean';
  label: string;
}
const RESUME_NOW: HoldAction = { id: 'resume', label: 'Resume now' };
const ABORT: HoldAction = { id: 'abort', label: 'Abort…' };
const CLEAN: HoldAction = { id: 'clean', label: 'Clean' };

function stopOf(error: ClassicPair, row: StopCode = canonicalStop(error.code, error.message, new Date())): WorkflowStop {
  return { kind: 'stop', error, row, actions: engineActions(row, STOPS[row].actions) };
}

const rounds = (count: number): string => (count === 1 ? 'round' : 'rounds');
const REVIEW_LIMIT_GOES_ON = 'The findings of the last round stay open. Go on gives it another round, a message gives that round a direction, and Accept takes the iteration as it is.';

// Prefer the step's error for needs_human or unhandled results.
// Use its limit message for capped review, test or E2E Fix edges. early means that the job stands
// before its first change: an edge of such a name is the workspace's own there, and no review, test
// or Fix belongs to it.
export function workflowStop(reason: StopReason, at: string, classic?: ClassicPair, failedMessage?: string, early = false): WorkflowStop {
  switch (reason.code) {
    case 'result_mismatch':
      return stopOf({ code: 'workflow_result_mismatch', message: 'Workflow result does not match the current attempt.' }, 'other');
    case 'result_needs_human':
      return stopOf(classic ?? { code: 'workflow_result_needs_human', message: 'A workflow result needs your decision.' });
    case 'unhandled_result':
      return stopOf(classic ?? { code: 'workflow_unhandled_result', message: 'No workflow transition handles this result.' });
    case 'manual_reset':
      return { kind: 'hold', state: 'waiting_limit', actions: [RESUME_NOW, ABORT] };
    case 'human_step':
      return at === 'review_stop'
        ? { kind: 'hold', state: 'awaiting_review', actions: [CLEAN] }
        : stopOf({ code: 'workflow_human_step', message: 'The workflow is waiting for your decision.' }, 'other');
    case 'edge_cap': {
      if (reason.edgeId === 'review_fix' && !early) {
        return stopOf({ code: 'iteration_limit', message: failedMessage ?? `The reviews sent this job ${reason.cap} Fix ${rounds(reason.cap)}, the most it gets.\n${REVIEW_LIMIT_GOES_ON}` }, 'iteration_limit');
      }
      const limit = `Workflow edge ${reason.edgeId} reached limit ${reason.cap}.`;
      if (!early && (reason.edgeId === 'tests_fix' || reason.edgeId === 'e2e_fix')) {
        const code = reason.edgeId === 'tests_fix' ? 'tests_failed' : 'e2e_failed';
        return stopOf({ code, message: failedMessage ?? limit }, code);
      }
      return stopOf({ code: 'workflow_edge_cap', message: limit }, 'other');
    }
    case 'iteration_cap': {
      // The job-wide limit counts all automatic loop iterations, so name no kind of round.
      const limit = `This job reached its limit of ${reason.cap} ${rounds(reason.cap)}.`;
      return stopOf({ code: 'iteration_limit', message: reason.edgeId === 'review_fix' && !early ? `${limit}\n${REVIEW_LIMIT_GOES_ON}` : limit }, 'iteration_limit');
    }
    case 'unresolved_edge_cap':
      return stopOf({ code: 'workflow_unresolved_edge_cap', message: `Workflow edge ${reason.edgeId} has no resolved limit.` }, 'other');
    case 'cost_cap':
      return stopOf({ code: 'workflow_cost_cap', message: costStopMessage(reason) }, 'other');
    case 'usage_incomplete':
      return stopOf({ code: 'workflow_usage_incomplete', message: `Workflow usage is incomplete for ${reason.usage}.` }, 'other');
    // Only a proved E2E failure offers Accept. An inconclusive comparison offers Retry.
    case 'e2e_baseline_reproduced':
      return stopOf({ code: 'e2e_failed', message: E2E_BASELINE_REPRODUCED }, 'e2e_failed');
    case 'e2e_baseline_no_fix':
      return stopOf({ code: 'e2e_failed', message: E2E_BASELINE_NO_FIX }, 'e2e_failed');
    case 'e2e_baseline_inconclusive':
      return stopOf(classic?.code === 'e2e_unavailable' ? classic : { code: 'e2e_unavailable', message: E2E_BASELINE_INCONCLUSIVE }, 'e2e_unavailable');
  }
}

export const E2E_BASELINE_REPRODUCED = 'All failed E2E specs also failed on the pinned target.';
export const E2E_BASELINE_NO_FIX = 'The workflow offers no further E2E Fix.';
export const E2E_BASELINE_INCONCLUSIVE = 'The comparison of the failed E2E specs with the pinned target proved nothing, so no E2E Fix is due; run sf retry to run the e2e specs again on the same target.';

export type Phase = 'working' | 'awaiting_review' | 'preparing_mr';
const PHASES: Readonly<Record<string, Phase>> = {
  implement: 'working', fix: 'working', skill: 'awaiting_review', run: 'awaiting_review', question: 'awaiting_review',
  claude_review: 'awaiting_review', codex_gate: 'awaiting_review', review_stop: 'awaiting_review', clean: 'awaiting_review', simplify: 'awaiting_review',
  tests: 'preparing_mr', e2e: 'preparing_mr', dashboard_screenshots: 'preparing_mr', mr_text: 'preparing_mr', last_review: 'preparing_mr', evidence: 'preparing_mr',
  design_review: 'preparing_mr', last_review_triage: 'preparing_mr', commit: 'preparing_mr', handover: 'preparing_mr', visual: 'preparing_mr',
};

// A group takes its first descendant step's phase. Undefined leaves the phase unchanged.
export function phaseOf(workflow: EffectiveWorkflow, nodeId: string): Phase | undefined {
  const node = place(workflow.flow).find((placed) => placed.node.id === nodeId)?.node;
  let step = node;
  while (step !== undefined && isGroup(step)) {
    step = step.children[0];
  }
  if (step === undefined || isGroup(step)) {
    return undefined;
  }
  const actions = workflow.bindings.actions ?? {};
  const handler = Object.hasOwn(actions, step.action) ? actions[step.action]!.handler : undefined;
  return handler !== undefined && Object.hasOwn(PHASES, handler) ? PHASES[handler] : undefined;
}

export function phaseMove(from: JobState, to: Phase | undefined): { to: JobState; action: JobAction } | undefined {
  if (to === undefined || to === from) {
    return undefined;
  }
  if (from === 'working' && to === 'awaiting_review') {
    return { to, action: 'publish' };
  }
  if (from === 'awaiting_review' && to === 'working') {
    return { to, action: 'fix' };
  }
  if ((from === 'awaiting_review' || from === 'needs_human') && to === 'preparing_mr') {
    return { to, action: 'prepare_mr' };
  }
  if (from === 'preparing_mr' && to === 'working') {
    return { to, action: 'tests' };
  }
  return undefined;
}

export function stopAction(from: JobState): JobAction | undefined {
  return ({ working: 'publish', running_step: 'stop_step', awaiting_review: 'verdict', preparing_mr: 'mr_turn_end' } as Partial<Record<JobState, JobAction>>)[from];
}

export function commandOf(request: RunnerRequest): CommandKind | undefined {
  return (COMMAND_KINDS as readonly string[]).includes(request.kind) ? request.kind as CommandKind : undefined;
}

export interface WorkflowSide {
  recover(): Promise<void>;
  // Reconcile interrupted continuations before taking the request.
  reconcile?(request?: RunnerRequest): Promise<void>;
  // Initialize the checkpoint and begin the first attempt before launching the turn.
  firstTurn(job: Job): Promise<void>;
  // requestId is the request's queue ID.
  command(job: Job, request: Exclude<RunnerRequest, { kind: 'turn' }>, kind: CommandKind, requestId?: string): Promise<CommandRoute>;
  // Return the staged continuation key. A refusal changes nothing.
  move(job: Job): Promise<string>;
  // Refuse Send when the recovery data cannot be verified.
  checkSend(job: Job): Promise<void>;
  checkResume(job: Job): Promise<void>;
  limitReset(job: Job, request: Extract<RunnerRequest, { kind: 'limit_reset' }>): Promise<unknown>;
  // Only the runner's arbiter can supply a grant.
  resolveDecision(job: Job, request: DecisionAnswer, grant?: ArbiterGrant): Promise<Resolved>;
  confirmDecisionBatch?(job: Job, request: BatchRequest): Promise<Confirmed>;
  classicContinued(job: Job, requestId: string, key: string): Promise<void>;
  // At the saved stop or its restored cause, restore decision_requested without a state event
  // so the consumed answer can be retried.
  classicRefused(job: Job, requestId: string): Promise<void>;
  // Finalize journaled continuations only after their effects are proved.
  finalize?(): Promise<void>;
  heldRoundGoOn?(job: Job, message: string): Promise<boolean>;
  heldReview?(job: Job): Promise<boolean>;
  // Undefined lets the caller take its usual route. The native result means rerun Clean.
  // Check for a held Design review first.
  heldStep?(job: Job, command: HeldCommand): Promise<{ state: JobState } | 'native' | undefined>;
  sayBinding?(job: Job, id: string): Promise<{ sha256: string; continuation: string } | undefined>;
  // Refuses what a workflow step that a person controls does not take. True means its Retry.
  stepRequest?(job: Job, request: RunnerRequest): Promise<boolean>;
}

// tellWorking returns undefined if the job left working before taking the message.
export interface ClassicWork extends RunnerWork {
  tellWorking?(say: { id: string; message: string }): Promise<{ state: JobState; queued: boolean } | undefined>;
}

export class WorkflowDispatch implements RunnerWork {
  readonly #classic: ClassicWork;
  readonly #workflow: WorkflowSide;
  readonly #job: () => Promise<Job | undefined>;
  readonly #continueOnFirstChange: ContinueOnFirstChange;
  readonly #arbiter: WorkflowArbiter | undefined;

  // The arbiter is available only in the runner.
  constructor(classic: ClassicWork, workflow: WorkflowSide, job: () => Promise<Job | undefined>,
    continueOnFirstChange: ContinueOnFirstChange = (_job, _key, work) => work(), arbiter?: WorkflowArbiter) {
    this.#classic = classic;
    this.#workflow = workflow;
    this.#job = job;
    this.#continueOnFirstChange = continueOnFirstChange;
    this.#arbiter = arbiter;
    if (arbiter?.jobDir !== undefined) {
      stagedHooks.set(arbiter.jobDir, () => this.#arbitrate());
    }
  }

  get idle(): boolean {
    return this.#classic.idle && this.#arbiter?.busy !== true;
  }

  // The runner treats arbitration as work that keeps the job busy.
  get advisory(): boolean {
    return this.#classic.advisory === true && this.#arbiter?.busy !== true;
  }

  // Clear both scopes so arbitration cannot inherit another command's key or message.
  #arbitrate(): void {
    continuationScope.exit(() => sayScope.exit(() => this.#kick()));
  }

  #kick(): void {
    this.#arbiter?.kick(() => this.#job(), async (answer, grant) => {
      const job = await this.#job();
      if (job === undefined || oldRun(job)) {
        throw new FactoryError('invalid_state', 'The job is gone or its run is an old one.');
      }
      return this.#carryOut(job, answer.request, await this.#workflow.resolveDecision(job, answer, grant));
    });
  }

  // Run a decision answer's command on the frozen workflow for either actor.
  async #carryOut(job: Job, answeredId: string, resolved: Resolved): Promise<unknown> {
    if (resolved.classic === undefined) {
      return resolved.result;
    }
    // A leading sibling's command can carry out the answer.
    const { key, kind, requestId = answeredId } = resolved.classic;
    const current = (await this.#job()) ?? job;
    let answered: unknown;
    carryingDecisions.add(key);
    try {
      const review = kind === 'retry' && (await this.#workflow.heldReview?.(current)) === true;
      const held = kind === 'retry' && !review ? await this.#workflow.heldStep?.(current, { kind }) : undefined;
      if (held !== undefined && held !== 'native') {
        answered = held;
      } else if (guardedRetryAt(current, { kind }) || review || held === 'native') {
        answered = await this.#classic.apply({ kind });
      } else {
        const route = answerRoute((at, request, command) => this.#workflow.command(at, request, command),
          (at, routed, request) => this.#continueOnFirstChange(at, routed, () => this.#classic.apply(request)));
        answered = await route(current, key, kind);
      }
    } catch (error) {
      await this.#workflow.classicRefused(current, requestId);
      throw error;
    } finally {
      carryingDecisions.delete(key);
    }
    await this.#workflow.classicContinued(current, requestId, key);
    return { ...resolved.result, ...(typeof answered === 'object' && answered !== null && 'state' in answered ? { state: (answered as { state: unknown }).state } : {}) };
  }

  async #workflowJob(): Promise<Job | undefined> {
    const job = await this.#job();
    return job === undefined || oldRun(job) ? undefined : job;
  }

  #gone(request: RunnerRequest): Promise<unknown> {
    if (request.kind === 'limit_reset') {
      throw new FactoryError('invalid_state', 'There is no job to reset the usage limit of.');
    }
    if (request.kind === 'resolve_decision' || request.kind === 'confirm_decision_batch') {
      throw classicDecision(request);
    }
    return this.#classic.apply(request);
  }

  async apply(request: RunnerRequest, id?: string): Promise<unknown> {
    const job = await this.#job();
    if (job === undefined) {
      return this.#gone(request);
    }
    refuseOldRun(job);
    if ((await this.#workflow.stepRequest?.(job, request)) === true) {
      return this.#classic.apply(request);
    }
    // A missing or corrupt pinned skill requires Restart or Abort.
    if (skillHeld(job)) {
      throw skillHeldRefusal();
    }
    refuseDesignHold(job);
    if (request.kind === 'limit_reset') {
      return this.#workflow.limitReset(job, request);
    }
    if (request.kind === 'resolve_decision' || request.kind === 'confirm_decision_batch') {
      if (request.kind === 'confirm_decision_batch' && this.#workflow.confirmDecisionBatch === undefined) {
        throw classicDecision(request);
      }
      // Queued answers carry no arbiter grant.
      // After a single answer, try to finish notices even if it failed. Log notice failures
      // without replacing the answer's result. The next arbiter pass can retry them.
      if (request.kind === 'resolve_decision') {
        try {
          return await this.#carryOut(job, request.request, await this.#workflow.resolveDecision(job, request));
        } finally {
          await this.#arbiter?.finishNotices(job).catch((error: unknown) => console.error(error));
        }
      }
      const { receipt, carried } = await this.#workflow.confirmDecisionBatch!(job, request);
      await (carried === undefined ? undefined : this.#carryOut(job, carried.requestId, carried.resolved));
      return receipt;
    }
    refuseAtHookStop(job);
    if (request.kind === 'move') {
      return this.#continueOnFirstChange(job, await this.#workflow.move(job), () => this.#classic.apply(request));
    }
    const command = heldCommand(request, id);
    const review = command !== undefined && (await this.#workflow.heldReview?.(job)) === true;
    const held = command === undefined || review ? undefined : await this.#workflow.heldStep?.(job, command);
    if (held !== undefined && held !== 'native') {
      return request.kind === 'retry' ? { state: held.state, iteration: job.iteration, branch: job.branch } : { state: held.state, queued: false };
    }
    if (request.kind === 'turn') {
      await this.#workflow.firstTurn(job);
      return this.#classic.apply(request);
    }
    if (request.kind === 'resume') {
      await this.#workflow.checkResume(job);
      const resumed = await this.#classic.apply(request);
      return job.paused?.from === 'preparing_mr' ? this.#replayPaused(resumed as Resumed) : resumed;
    }
    if (request.kind === 'say' || request.kind === 'quick_fix') {
      await this.#workflow.checkSend(job);
    }
    if (request.kind === 'say' && job.state === 'working') {
      return this.#tellWorking(job, request, id);
    }
    // A quick fix takes the message route and is judged at the end of its turn.
    const kind = request.kind === 'quick_fix' ? 'say' : commandOf(request);
    // Guarded Retry and Go on for a held review round use their own routes, with no command edge.
    const rerun = request.kind === 'say' && atGuardedStop(job) && (await this.#workflow.heldRoundGoOn?.(job, request.message)) === true;
    if (kind === undefined || guardedRetryAt(job, request) || rerun || review || held === 'native') {
      return this.#classic.apply(request);
    }
    const routed = await this.#workflow.command(job, request, kind, id);
    if (routed.kind === 'decided') {
      return routed.result;
    }
    if (routed.kind === 'continue') {
      return this.#continueOnFirstChange(job, routed.key, () => this.#classic.apply(request, id));
    }
    // Read the job again because a turn or landing can finish while the command waits for the lock.
    const now = (await this.#job()) ?? job;
    refuseOldRun(now);
    // If the job moved to working, deliver the message to its turn.
    if (request.kind === 'say' && now.state === 'working') {
      return this.#tellWorking(now, request, id);
    }
    throw noRoute(now, request.kind === 'quick_fix' ? request.kind : kind);
  }

  // If the job leaves working before taking the message, apply it again in the new state.
  // Go on has no effect on a running turn. Reopening an accepted risk requires needs_human.
  async #tellWorking(job: Job, request: Extract<RunnerRequest, { kind: 'say' }>, id: string | undefined): Promise<unknown> {
    if (request.reopens !== undefined) {
      throw new FactoryError('invalid_state', `sf settle needs needs_human; the job is ${job.state}.`);
    }
    if (request.message.trim() === GO_ON_MESSAGE) {
      throw new FactoryError('invalid_state', 'The agent is already working. Nothing was changed.');
    }
    if (this.#classic.tellWorking === undefined || id === undefined) {
      throw noRoute(job, request.kind);
    }
    const told = await this.#classic.tellWorking({ id, message: request.message });
    if (told !== undefined) {
      return told;
    }
    await this.reconcile(request).catch((error: unknown) => console.error(error));
    return this.apply(request, id);
  }

  // Recover after the Resume handler releases the operation lock. Recovery takes the lock itself.
  // It can launch a step or stop the job, so report the state it left.
  async #replayPaused(resumed: Resumed): Promise<Resumed> {
    await this.recover();
    const job = await this.#job();
    return job === undefined ? resumed : { ...resumed, state: job.state, iteration: job.iteration };
  }

  async resume(): Promise<void> {
    if ((await this.#workflowJob()) !== undefined) {
      await this.#classic.resume();
    }
  }

  async recover(): Promise<void> {
    if ((await this.#workflowJob()) !== undefined) {
      await this.#workflow.recover();
      this.#arbitrate();
    }
  }

  async reconcile(request?: RunnerRequest): Promise<void> {
    if ((await this.#workflowJob()) !== undefined) {
      await this.#workflow.reconcile?.(request);
    }
  }

  async finalize(): Promise<void> {
    if ((await this.#workflowJob()) !== undefined) {
      await this.#workflow.finalize?.();
    }
  }

  async stop(): Promise<void> {
    // After hooks can run with the operation lock released. Cancel them first so they save nothing.
    if (this.#arbiter?.jobDir !== undefined) {
      cancelAfterHooks(this.#arbiter.jobDir);
      stagedHooks.delete(this.#arbiter.jobDir);
    }
    this.#arbiter?.cancel();
    await this.#classic.stop();
    await this.#arbiter?.settled();
  }

  async sayBinding(id: string): Promise<{ sha256: string; continuation: string } | undefined> {
    const job = await this.#workflowJob();
    return job === undefined ? undefined : this.#workflow.sayBinding?.(job, id);
  }
}
