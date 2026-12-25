// The engine a job runs on and the routing of the runner's work between the two engines (ADR 0006):
// Execution's apply, resume, recover, idle and stop come here. jobEngine is production's selector
// and answers the engine frozen in the job's claim; ExecutionOptions.engine injects another (a test). A
// run pinned to classic (job.workflow_superseded: the classic recovery of an interrupted delivery step
// or, by an earlier version, a move, a quick fix or a command the workflow misses, mirrored from the
// checkpoint's superseded) is classic whatever the selector says; nothing unpins it.
//
// On the workflow engine (src/execution/workflow-dispatch-recovery.ts holds the checkpoint's
// side): the runner's pickup recovers the workflow after each lock it takes (recover), before it
// takes a request; the first turn initializes the checkpoint at the frozen workflow's root and
// begins its first step's attempt before the classic turn is sent with its prompt and images; a
// user's command is evaluated (src/workflow-evaluator.ts's evaluateCommand): a stock command edge
// (classic.yaml's) stages a continuation and the classic handler runs as its adapter, the decision
// applied just before the handler's first change (continueOnFirstChange: a handler that refuses
// before any change drops it); any other declared decision is staged, applied and published; every
// miss, once its classic guards pass, is refused and nothing changes (noRoute). The factory's move of a
// part onto its base is staged and carried out as a stock command is (WorkflowSide.move). A message to a job in
// working is no command: it goes into the turn that runs (#tellWorking). An answer to a
// decision request has its own rule (#carryOut). Send refuses while the recovery data is invalid. The
// limit_reset request is the workflow's own reset of a parked job (classic keeps its resume).
//
// The stop table (workflowStop) and the phase moves (phaseMove, stopAction) are what a workflow
// decision publishes: a stop's job.error and the stop row whose actions (src/stops.ts) the user is
// offered, or a hold that keeps the job's state without an error.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { DecisionNote } from '../decision-records.js';
import { FactoryError } from '../errors.js';
import type { Job, JobAction, JobState } from '../jobs.js';
import { type RunnerRequest, type RunnerWork, sayScope } from '../runner.js';
import { canonicalStop, engineActions, type StopAction, type StopCode, STOPS } from '../stops.js';
import { type CommandKind, COMMAND_KINDS, type StopReason } from '../workflow-evaluator.js';
import type { EffectiveWorkflow } from '../workflow.js';
import type { Superseded } from '../workflow-checkpoint-schema.js';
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

export type Engine = 'classic' | 'workflow';
// Runs work with the job's run pinned to classic (kind) just before work's first change (Core's).
export type PinOnFirstChange = <T>(job: Job, kind: Superseded, work: () => Promise<T>) => Promise<T>;
// Runs work (the classic handler) as a staged continuation's adapter: its decision applied just
// before work's first change, the continuation carried out once work ends (Core's).
export type ContinueOnFirstChange = <T>(job: Job, key: string, work: () => Promise<T>) => Promise<T>;
// What a user's command comes to on the workflow's side (WorkflowSide.command); fallback: it has no route there.
export type CommandRoute = { kind: 'decided'; result: unknown } | { kind: 'continue'; key: string } | { kind: 'fallback' };

// How a refusal names a command, by its kind.
const COMMAND_NAMES: Readonly<Record<CommandKind | 'quick_fix', string>> = {
  say: 'a message', quick_fix: 'a quick fix', fix: 'a requested Fix', clean: 'the clean verdict', review: 'Retry review', accept: 'Accept', settle: 'Settle', simplify: 'Simplify', retry: 'Retry',
};

const BY_HAND = 'Make the change by hand in the job\'s files, or start a new ticket for it.';

// What the user of a refused command can do instead, in the job's state; undefined: nothing to advise.
function adviceFor({ workspace, ticket, state }: Pick<Job, 'workspace' | 'ticket' | 'state'>, kind: CommandKind | 'quick_fix'): string | undefined {
  const message = kind === 'say' || kind === 'quick_fix'; // a quick fix takes a message's route
  switch (state) {
    case 'needs_human':
      return `${message ? 'Use Retry if the stop offers it' : 'Send a message that says what to do next'}, or start again with the files: sf restart ${workspace} ${ticket} --keep-files.`;
    case 'working': // a message goes into the turn that runs (tellWorking): refused there only where nothing takes it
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

// The refusal of a command that the run's frozen workflow has no route for.
export function noRoute(job: Pick<Job, 'workspace' | 'ticket' | 'state'>, kind: CommandKind | 'quick_fix'): FactoryError {
  const advice = adviceFor(job, kind);
  return new FactoryError('invalid_state', `The workflow engine has no route for ${COMMAND_NAMES[kind]} here. Nothing was changed.${advice === undefined ? '' : ` ${advice}`}`);
}

export type EngineSelector = (job: Job) => Engine;

// Production's selector: the engine frozen in the job's claim (job.engine, written at Start or
// Restart by src/workspace-engine.ts's withClaimEngine); a job claimed before the switch, without
// it, is classic.
export const jobEngine: EngineSelector = (job) => job.engine ?? 'classic';

// The engine of the job's run: classic once pinned (workflow_superseded), else the selector's.
export const runEngine = (select: EngineSelector, job: Job): Engine => (job.workflow_superseded !== undefined ? 'classic' : select(job));

// The continuation a classic handler runs as the adapter of (Core.continueOnFirstChange sets it for
// the handler's whole run): the effects it writes (a waiver, a Skip, a Fix section and their events)
// are recorded against its key and written once (src/execution/review-result-hooks.ts, TurnsPart.fix).
export const continuationScope = new AsyncLocalStorage<string>();

// A classic stop's code and message, as the classic step would have written it.
export interface ClassicPair {
  code: string;
  message: string;
}

// What a stop the gate publishes carries of the classic step it replaces: its code and message, its
// notification lines, its decision note; its state change's action (a check's stop is tests's).
export interface ClassicStop {
  classic?: ClassicPair;
  lines?: string[];
  note?: DecisionNote;
  // handover_due, for the commit's gate: readyStep's decision.
  handoverDue?: boolean;
  // MR preparation's: the target commit Clean selected (StepOutcome.target), which its carried checks are proved for.
  target?: string;
  // Whether that preparation takes a part off the commit of the ticket it builds on (StepOutcome.offPart).
  offPart?: boolean;
  // What the classic step writes before its own stop (a Fix round's ledger): run before a stop's
  // state change, never when the classic continuation runs. It gives what that write counts for in the
  // job (the round's judgeRound counts), which the stop is classified on and written with.
  beforeStop?: () => Promise<Pick<Job, 'stalled_fixes' | 'least_open'>>;
  // The message of the step's own limit, for the stop at its Fix edge's cap: a failed check's (the test
  // or e2e step's failedMessage, with tests_failed or e2e_failed), a review round's at the limit of
  // rounds without progress (iterationLimitMessage).
  failedMessage?: string;
  // The action handlers the classic continuation runs next (a Fix turn, the review round's reviewers,
  // Clean, MR preparation's children, the commit, the hand-over): a step the evaluator selects that is
  // not one of them stops the job (workflow_route_unsupported), so classic never runs a step the
  // workflow did not choose. Absent: no check (a step completed in passing, the end of the flow).
  expect?: readonly string[];
}

// What a workflow stop publishes: a stop with its error and its row's actions, or a hold of the job's
// state (waiting_limit for a manual reset, awaiting_review at the review stop) with its own actions.
export type WorkflowStop =
  | { kind: 'stop'; error: ClassicPair; row: StopCode; actions: readonly StopAction[] }
  | { kind: 'hold'; state: 'waiting_limit' | 'awaiting_review'; actions: readonly HoldAction[] };

// The actions of the holds: a manual reset's Resume now and Abort; the review stop's classic Clean
// (mark_clean, which has no stop row: the review is off).
export interface HoldAction {
  id: 'resume' | 'abort' | 'clean';
  label: string;
}
const RESUME_NOW: HoldAction = { id: 'resume', label: 'Resume now' };
const ABORT: HoldAction = { id: 'abort', label: 'Abort…' };
const CLEAN: HoldAction = { id: 'clean', label: 'Clean' };

// The stop row of a code and its actions as the workflow engine offers them (canonicalStop: an
// unknown code is other, Send and Abort; an unavailable check without Accept, engineActions).
function stopOf(error: ClassicPair, row: StopCode = canonicalStop(error.code, error.message, new Date())): WorkflowStop {
  return { kind: 'stop', error, row, actions: engineActions(row, STOPS[row].actions, 'workflow') };
}

const rounds = (count: number): string => (count === 1 ? 'round' : 'rounds');
// The second line of a stop at the limit of Fix rounds (review_fix): what the user can do there.
const REVIEW_LIMIT_GOES_ON = 'The findings of the last round stay open. Go on gives it another round, a message gives that round a direction, and Accept takes the iteration as it is.';

// What a decision's stop publishes, by its reason (the Task's table): classic: the classic pair the
// step that ended would have stopped with (TurnsPart's idle, the review round, the Simplify offer,
// the check's and the delivery's settlement); failedMessage: the step's own message for the cap of its
// Fix edge (ClassicStop). review_fix's cap without one: a number the workflow gives it, which counts
// every Fix round, or a stop recovery publishes with nothing but the checkpoint.
export function workflowStop(reason: StopReason, at: string, classic?: ClassicPair, failedMessage?: string): WorkflowStop {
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
      if (reason.edgeId === 'review_fix') {
        return stopOf({ code: 'iteration_limit', message: failedMessage ?? `The reviews sent this job ${reason.cap} Fix ${rounds(reason.cap)}, the most it gets.\n${REVIEW_LIMIT_GOES_ON}` }, 'iteration_limit');
      }
      const limit = `Workflow edge ${reason.edgeId} reached limit ${reason.cap}.`;
      if (reason.edgeId === 'tests_fix' || reason.edgeId === 'e2e_fix') {
        const code = reason.edgeId === 'tests_fix' ? 'tests_failed' : 'e2e_failed';
        return stopOf({ code, message: failedMessage ?? limit }, code);
      }
      return stopOf({ code: 'workflow_edge_cap', message: limit }, 'other');
    }
    case 'iteration_cap': {
      // The limit of the whole job counts every edge that goes back, so the text names no kind of round.
      const limit = `This job reached its limit of ${reason.cap} ${rounds(reason.cap)}.`;
      return stopOf({ code: 'iteration_limit', message: reason.edgeId === 'review_fix' ? `${limit}\n${REVIEW_LIMIT_GOES_ON}` : limit }, 'iteration_limit');
    }
    case 'unresolved_edge_cap':
      return stopOf({ code: 'workflow_unresolved_edge_cap', message: `Workflow edge ${reason.edgeId} has no resolved limit.` }, 'other');
    case 'cost_cap':
      return stopOf({ code: 'workflow_cost_cap', message: costStopMessage(reason) }, 'other');
    case 'usage_incomplete':
      return stopOf({ code: 'workflow_usage_incomplete', message: `Workflow usage is incomplete for ${reason.usage}.` }, 'other');
    // The E2E comparison's stops (src/workflow-e2e-baseline.ts): its e2e_failed rows keep Accept over
    // the proved failure; an inconclusive comparison is the unavailable check's, Retry without Accept.
    case 'e2e_baseline_reproduced':
      return stopOf({ code: 'e2e_failed', message: E2E_BASELINE_REPRODUCED }, 'e2e_failed');
    case 'e2e_baseline_no_fix':
      return stopOf({ code: 'e2e_failed', message: E2E_BASELINE_NO_FIX }, 'e2e_failed');
    case 'e2e_baseline_inconclusive':
      return stopOf(classic?.code === 'e2e_unavailable' ? classic : { code: 'e2e_unavailable', message: E2E_BASELINE_INCONCLUSIVE }, 'e2e_unavailable');
  }
}

// The messages of the E2E comparison's stops.
export const E2E_BASELINE_REPRODUCED = 'All failed E2E specs also failed on the pinned target.';
export const E2E_BASELINE_NO_FIX = 'The workflow offers no further E2E Fix.';
export const E2E_BASELINE_INCONCLUSIVE = 'The comparison of the failed E2E specs with the pinned target proved nothing, so no E2E Fix is due; run sf retry to run the e2e specs again on the same target.';

// The phase a step runs in, by its action's handler: the Implementer's turns are working, an own step
// (skill), the review round, its stop, Clean and Simplify awaiting_review, and MR preparation's steps
// preparing_mr; undefined for a group or a handler none of those (it stays in the phase it is in).
export type Phase = 'working' | 'awaiting_review' | 'preparing_mr';
const PHASES: Readonly<Record<string, Phase>> = {
  implement: 'working', fix: 'working', skill: 'awaiting_review',
  claude_review: 'awaiting_review', codex_gate: 'awaiting_review', review_stop: 'awaiting_review', clean: 'awaiting_review', simplify: 'awaiting_review',
  tests: 'preparing_mr', e2e: 'preparing_mr', dashboard_screenshots: 'preparing_mr', mr_text: 'preparing_mr', last_review: 'preparing_mr', evidence: 'preparing_mr',
  design_review: 'preparing_mr', last_review_triage: 'preparing_mr', commit: 'preparing_mr', handover: 'preparing_mr', visual: 'preparing_mr',
};

// The phase of a node: a step's by its action's handler; a group's by its first descendant step's.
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

// The state change a routing between phases publishes: the published iteration to awaiting_review
// (publish), a review Fix to working (fix), MR preparation to preparing_mr (prepare_mr), a check's
// Fix to working (tests). Same-phase routing, and a move none of those, publishes none.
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

// The action a phase's stop publishes to needs_human with: publish from working, verdict from
// awaiting_review, mr_turn_end from preparing_mr; undefined from any other state.
export function stopAction(from: JobState): JobAction | undefined {
  return ({ working: 'publish', awaiting_review: 'verdict', preparing_mr: 'mr_turn_end' } as Partial<Record<JobState, JobAction>>)[from];
}

// The command a runner request is, when it is one a workflow may route.
export function commandOf(request: RunnerRequest): CommandKind | undefined {
  return (COMMAND_KINDS as readonly string[]).includes(request.kind) ? request.kind as CommandKind : undefined;
}

// What the routing calls of the workflow's side (src/execution/workflow-dispatch-recovery.ts).
export interface WorkflowSide {
  // The pickup after each lock the runner takes: the recovery of a workflow job, else nothing.
  recover(): Promise<void>;
  // Its first step alone: the stock command continuations a cut left, reconciled (before a request: request).
  reconcile?(request?: RunnerRequest): Promise<void>;
  // The first turn of a workflow job: the checkpoint initialized, its first attempt begun.
  firstTurn(job: Job): Promise<void>;
  // A user's command: decided by the workflow (its reply), a staged continuation the classic handler
  // carries out as its adapter, or no route. requestId: the request's queue ID.
  command(job: Job, request: Exclude<RunnerRequest, { kind: 'turn' }>, kind: CommandKind, requestId?: string): Promise<CommandRoute>;
  // The move of a finished part onto its base (workflow-command.ts's movePart): the key of the staged continuation that the
  // classic handler carries out as its adapter. A refusal changes nothing.
  move(job: Job): Promise<string>;
  // Whether a decision request's Retry goes only through the workflow's own edge (command), refused without one, never the pinned classic Retry:
  // an opted-in e2e step's e2e_unavailable request (src/execution/e2e-baseline.ts's workflowRetryRequest). Absent: none does.
  workflowRetry?(job: Job, requestId: string): Promise<boolean>;
  // Send while the recovery data is invalid: refused (workflow_recovery_invalid).
  checkSend(job: Job): Promise<void>;
  // The validation on Resume of a paused or parked job; the workflow's own reset request.
  checkResume(job: Job): Promise<void>;
  limitReset(job: Job, request: Extract<RunnerRequest, { kind: 'limit_reset' }>): Promise<unknown>;
  // An answer to a decision request (src/execution/workflow-decisions.ts's resolveDecision): the
  // user's, or the arbiter's with the grant only the runner's arbitration holds.
  resolveDecision(job: Job, request: DecisionAnswer, grant?: ArbiterGrant): Promise<Resolved>;
  // The user's answer to a decision batch (src/execution/workflow-confirmation.ts's confirmBatch); absent: no batch is answered.
  confirmDecisionBatch?(job: Job, request: BatchRequest): Promise<Confirmed>;
  // A classic-route continuation whose native command ran: it and its request carried out (once).
  classicContinued(job: Job, requestId: string, key: string): Promise<void>;
  // A classic-route continuation whose native command refused: the job, still at the saved stop on
  // an unpinned run, back at decision_requested (no state event).
  classicRefused(job: Job, requestId: string): Promise<void>;
  // RunnerWork.finalize's: the journaled continuations whose effects all have their proof, finalized; absent: nothing.
  finalize?(): Promise<void>;
  // Whether a Say is Go on at a reviewer's after hook's guarded stop (agent-holds.ts's heldRoundGoOn),
  // which reruns the review round on the workflow; absent: never.
  heldRoundGoOn?(job: Job, message: string): Promise<boolean>;
  // Whether the job is held before its Design review started (workflow-design-proof.ts's atHeldReview); absent: never.
  heldReview?(job: Job): Promise<boolean>;
  // Go on or a Retry at an agent's sign-in or sandbox hold (agent-holds.ts's atHeldStep), asked once heldReview said no: the held
  // step runs again on the frozen workflow, the job's state then; undefined at any other stop, where the caller goes on by its
  // own route; absent: never. A Retry at a failed step of MR preparation likewise (workflow-dispatch-pickup.ts's
  // atPreparationStop): that step runs again; native: Clean runs again, by the classic handler as at a guarded stop, never pinned.
  heldStep?(job: Job, command: HeldCommand): Promise<{ state: JobState } | 'native' | undefined>;
  // A held Say's journal binding (RunnerWork.sayBinding); absent: none.
  sayBinding?(job: Job, id: string): Promise<{ sha256: string; continuation: string } | undefined>;
  // Runs a classic route's native command in its continuation's journal; absent: as it is.
  journal?<T>(job: Job, key: string, work: () => Promise<T>): Promise<T>;
}

// The classic part's work, and what it does with a message to a job in working on the workflow engine
// (working-messages.ts's tellWorking); undefined: the job is not in working. Absent: no such message is taken.
export interface ClassicWork extends RunnerWork {
  tellWorking?(say: { id: string; message: string }): Promise<{ state: JobState; queued: boolean } | undefined>;
}

// The runner's work by engine: the classic part's (ControlPart's apply, resume and stop; Execution's
// idle) and the workflow's side for a job whose run is on the workflow engine.
export class WorkflowDispatch implements RunnerWork {
  readonly #classic: ClassicWork;
  readonly #workflow: WorkflowSide;
  readonly #select: EngineSelector;
  readonly #job: () => Promise<Job | undefined>;
  readonly #pinOnFirstChange: PinOnFirstChange;
  readonly #continueOnFirstChange: ContinueOnFirstChange;
  readonly #arbiter: WorkflowArbiter | undefined;

  // job: runner mode's job as job.json holds it now (undefined when it is gone); pinOnFirstChange:
  // Core's, which records the run's pin to classic just before the first change work makes;
  // continueOnFirstChange: Core's, which applies a staged continuation's decision there; arbiter: the
  // runner's (src/execution/workflow-arbiter.ts), kicked once a decision request is staged in this
  // process and after each recovery of a workflow job; none outside a runner.
  constructor(classic: ClassicWork, workflow: WorkflowSide, select: EngineSelector, job: () => Promise<Job | undefined>, pinOnFirstChange: PinOnFirstChange = (_job, _kind, work) => work(),
    continueOnFirstChange: ContinueOnFirstChange = (_job, _key, work) => work(), arbiter?: WorkflowArbiter) {
    this.#classic = classic;
    this.#workflow = workflow;
    this.#select = select;
    this.#job = job;
    this.#pinOnFirstChange = pinOnFirstChange;
    this.#continueOnFirstChange = continueOnFirstChange;
    this.#arbiter = arbiter;
    if (arbiter?.jobDir !== undefined) {
      stagedHooks.set(arbiter.jobDir, () => this.#arbitrate());
    }
  }

  // Nothing runs, the arbiter's work included.
  get idle(): boolean {
    return this.#classic.idle && this.#arbiter?.busy !== true;
  }

  // Nothing runs but advisory work (the classic part's: a screenshot judgement), the arbiter's included.
  get advisory(): boolean {
    return this.#classic.advisory === true && this.#arbiter?.busy !== true;
  }

  // The arbiter kicked for the runner's job (its own checks find whether anything is to decide),
  // outside the scopes of whatever kicked it: its continuation records no other command's key or Say.
  #arbitrate(): void {
    continuationScope.exit(() => sayScope.exit(() => this.#kick()));
  }

  #kick(): void {
    this.#arbiter?.kick(() => this.#job(), async (answer, grant) => {
      const job = await this.#job();
      if (job === undefined || runEngine(this.#select, job) !== 'workflow') {
        throw new FactoryError('invalid_state', 'The job is gone or no longer on the workflow engine.');
      }
      return this.#carryOut(job, answer.request, await this.#workflow.resolveDecision(job, answer, grant));
    });
  }

  // A resolution carried out: its reply, or for a classic-route continuation (Accept, Skip, Simplify,
  // Retry the native handler admits) its command, then carried out. Whoever answered, it takes the
  // frozen workflow's own route (workflow-decision-continue.ts's answerRoute): the command's stock
  // edge (WorkflowRecovery.command) carries it, its native handler the edge's adapter
  // (continueOnFirstChange), or its declared decision is the outcome, so the workflow's gates and
  // quality floor hold delivery. Refused (before any change), the job goes back to its decision stop
  // and the refusal is the reply. Only on a run pinned to classic before does the native command run.
  async #carryOut(job: Job, answeredId: string, resolved: Resolved): Promise<unknown> {
    if (resolved.classic === undefined) {
      return resolved.result;
    }
    // The request whose command runs: a leading sibling's (carrySiblings), else the answered one.
    const { key, kind, requestId = answeredId, native = false } = resolved.classic;
    const current = (await this.#job()) ?? job;
    // The native command of a run pinned to classic before, in its continuation's journal when it has one.
    const pinned = (): Promise<unknown> => {
      const run = (): Promise<unknown> => this.#pinOnFirstChange(current, 'command', () => this.#classic.apply({ kind }));
      return this.#workflow.journal === undefined ? run() : this.#workflow.journal(current, key, run);
    };
    let answered: unknown;
    carryingDecisions.add(key);
    try {
      const review = kind === 'retry' && (await this.#workflow.heldReview?.(current)) === true;
      // A Retry at an agent's hold or at a failed step of MR preparation: that step again, on the workflow (heldStep).
      const held = kind === 'retry' && !review ? await this.#workflow.heldStep?.(current, { kind }) : undefined;
      if (held !== undefined && held !== 'native') {
        answered = held;
      } else if (guardedRetryAt(current, { kind }) || review || held === 'native') {
        // A guarded stop's Retry (workflow-guarded-retry.ts), a held Design review's, or one that runs Clean again (heldStep's native): on the workflow, the user's or the arbiter's, never pinned.
        answered = await this.#classic.apply({ kind });
      } else {
        const route = answerRoute((at, request, command) => this.#workflow.command(at, request, command),
          (at, routed, request) => this.#continueOnFirstChange(at, routed, () => this.#classic.apply(request)));
        // A Retry of an opted-in e2e step's e2e_unavailable request never goes natively.
        const opted = native && kind === 'retry' && (await this.#workflow.workflowRetry?.(current, requestId)) === true;
        answered = await (native && !opted ? pinned() : route(current, key, kind));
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

  // The engine of the runner's job now; classic for a job that is gone.
  async #engine(): Promise<{ engine: Engine; job: Job | undefined }> {
    const job = await this.#job();
    return { engine: job === undefined ? 'classic' : runEngine(this.#select, job), job };
  }

  async apply(request: RunnerRequest, id?: string): Promise<unknown> {
    const { engine, job } = await this.#engine();
    // A pinned skill missing or corrupt (agent-holds.ts's skillHeld): no command goes on, on either route; Restart and Abort are no runner requests.
    if (job !== undefined && skillHeld(job)) {
      throw skillHeldRefusal();
    }
    // Nor at the hold of a delivery without its design proof, on either route.
    if (job !== undefined) {
      refuseDesignHold(job);
    }
    if (request.kind === 'limit_reset') {
      if (engine !== 'workflow' || job === undefined) {
        throw new FactoryError('invalid_state', 'The workflow\'s limit reset needs a job on the workflow engine; a classic job is resumed.');
      }
      return this.#workflow.limitReset(job, request);
    }
    if (request.kind === 'resolve_decision' || request.kind === 'confirm_decision_batch') {
      // A batch's answer goes to the workflow's side on either engine: an exact repeat of its recorded answer is its receipt on a run
      // pinned since too (its pickup's going on pinned it after the repeat was queued); anything else there is stale (confirmBatch).
      const batch = request.kind === 'confirm_decision_batch' && this.#workflow.confirmDecisionBatch !== undefined;
      if ((engine !== 'workflow' && !batch) || job === undefined || (request.kind === 'confirm_decision_batch' && !batch)) {
        throw classicDecision(request);
      }
      // The user's answer recorded, consumed and carried out by the workflow's side (#carryOut): a
      // queued request never carries the arbiter's grant. A batch's Yes carries its last member out so.
      // The arbiter's notices finished after it, whatever its outcome (a held arbiter answer it carried
      // out, an Accept's risks written before a failure); a failing pass is logged, retried by the next
      // kick or recovery, and never replaces the answer's own result or error.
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
    if (engine !== 'workflow' || job === undefined) {
      return this.#classic.apply(request);
    }
    // A failed hook's stop takes no continuation (Say, Go on, Retry, Accept, …): only Restart and Abort, which are no runner request.
    refuseAtHookStop(job);
    if (request.kind === 'move') {
      return this.#continueOnFirstChange(job, await this.#workflow.move(job), () => this.#classic.apply(request));
    }
    // Go on or Retry at the hold of a Design review that never started runs that review again on the workflow, by its own route below;
    // at any other agent's hold, or for Retry a failed step of MR preparation, that step runs again there (heldStep).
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
    // A quick fix takes a message's route: its change is judged at the end of its turn (quick-fix-step.ts).
    const kind = request.kind === 'quick_fix' ? 'say' : commandOf(request);
    // A guarded stop's Retry (workflow-guarded-retry.ts), one that runs Clean again (heldStep's native), and Go on at a
    // reviewer's after hook's guarded stop (rerunHeldRound: the round runs again), stay on the workflow: no command evaluated, no pin.
    const rerun = request.kind === 'say' && atGuardedStop(job) && (await this.#workflow.heldRoundGoOn?.(job, request.message)) === true;
    if (kind === undefined || guardedRetryAt(job, request) || rerun || review || held === 'native') {
      return this.#classic.apply(request);
    }
    const routed = await this.#workflow.command(job, request, kind, id);
    if (routed.kind === 'decided') {
      return routed.result;
    }
    if (routed.kind === 'continue') {
      // A stock command edge: the classic handler is the continuation's adapter, never pinned.
      return this.#continueOnFirstChange(job, routed.key, () => this.#classic.apply(request, id));
    }
    // No route: refused by the job as it is now, since a turn or a landing may have ended while the command waited for the
    // lock. One that pinned the run meanwhile leaves the command to the classic handler.
    const now = (await this.#job()) ?? job;
    if (runEngine(this.#select, now) !== 'workflow') {
      return this.#classic.apply(request);
    }
    // A message whose job went to working meanwhile goes into its turn.
    if (request.kind === 'say' && now.state === 'working') {
      return this.#tellWorking(now, request, id);
    }
    throw noRoute(now, request.kind === 'quick_fix' ? request.kind : kind);
  }

  // A message to a job in working: no command, but the user's words into the turn that runs. A job that left
  // working before the message was taken gets the request applied from the start, by the state it is in then.
  // "Go on." is refused: the agent goes on anyway, and the factory's own retry sends it too. So is a message that
  // reopens a risk the arbiter accepted, in checkSettle's words: the risk stays accepted, and the next stop takes the command.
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

  // The Resume of a paused or parked MR preparation, once the classic handler put the job back in preparing_mr
  // and let the operation lock go (recover takes it itself; it is not reentrant): the pickup's recovery
  // replays the preparation from its cursor, as for a runner that died. It starts the step without
  // waiting for its end, and may stop the job: the reply is the job's state and iteration after it.
  async #replayPaused(resumed: Resumed): Promise<Resumed> {
    await this.recover();
    const job = await this.#job();
    return job === undefined ? resumed : { ...resumed, state: job.state, iteration: job.iteration };
  }

  // The classic pickup (the runner recovered the workflow when it took the lock).
  resume(): Promise<void> {
    return this.#classic.resume();
  }

  // A run claimed on the workflow engine and pinned to classic since has its journaled decisions
  // reconciled (WorkflowSide.reconcile) before the classic engine goes on: its classic route's pin
  // or its Stop may have been cut off.
  async recover(): Promise<void> {
    const { engine, job } = await this.#engine();
    if (engine === 'workflow') {
      await this.#workflow.recover();
      // A request held at the stop, a saved candidate or a notice left: the arbiter looks again.
      this.#arbitrate();
    } else if (job !== undefined && this.#select(job) === 'workflow') {
      await this.#workflow.reconcile?.();
    }
  }

  async reconcile(request?: RunnerRequest): Promise<void> {
    const { job } = await this.#engine();
    if (job !== undefined && this.#select(job) === 'workflow') {
      await this.#workflow.reconcile?.(request);
    }
  }

  // The journaled continuations finalized before the runner lets go (a run pinned since included).
  async finalize(): Promise<void> {
    const { job } = await this.#engine();
    if (job !== undefined && this.#select(job) === 'workflow') {
      await this.#workflow.finalize?.();
    }
  }

  // The arbiter's session cancelled (its attempt ends interrupted), then the classic stop.
  async stop(): Promise<void> {
    // The runner's job's after hooks running with the operation lock given up are cancelled first
    // (nothing of them is recorded); outside a runner (no arbiter) none run.
    if (this.#arbiter?.jobDir !== undefined) {
      cancelAfterHooks(this.#arbiter.jobDir);
      stagedHooks.delete(this.#arbiter.jobDir);
    }
    this.#arbiter?.cancel();
    await this.#classic.stop();
    await this.#arbiter?.settled();
  }

  // A held Say's journal binding: the workflow side's for a job claimed on the workflow engine, a run
  // pinned to classic since included (its open journal still binds the Say), else none.
  async sayBinding(id: string): Promise<{ sha256: string; continuation: string } | undefined> {
    const { job } = await this.#engine();
    return job === undefined || this.#select(job) !== 'workflow' ? undefined : this.#workflow.sayBinding?.(job, id);
  }
}
