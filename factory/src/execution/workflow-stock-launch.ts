// The final budget admission of a stock launch (ADR 0006, "Budget fuse"): the classic handler a
// workflow step runs as its adapter launches its agent (a Claude review, the gate, the simplification
// pass from src/execution/reviews.ts; the MR text turn from src/execution/mr-steps.ts, after the
// command checks' continuation of src/execution/workflow-command-adapters.ts) only while the job's
// checkpoint is under its caps: the frozen fuse's effective caps, else the workflow's absolute ones
// (src/workflow-evaluator.ts's dispatchBudgetStop).
//
// The admission is one change of the checkpoint (WorkflowCheckpointStore.amend), serialized with every
// settlement. The launching attempts are the active attempts of the steps the handler runs (the
// cursor's or a join's children). Their earlier sessions (a retry's, a guard rewrite's, a turn's before
// its continuation) are settled first in that change, each once (src/execution/workflow-sessions.ts's
// settleSessions: known readings added, an unknown one leaving its total incomplete), so a first
// warning they cross is committed with it and published by the store's warning publisher. The
// attempts are then marked admitted (admitted_at) when the totals are under the caps; a fused run's
// Implementer attempt (implement, fix, mr_text) has its stamp cleared instead, the turn's dequeue
// stamping it again (src/execution/implementer-adapter.ts's stampImplementerTurn). When they are
// not, the launch is refused before anything starts: each attempt is interrupted in the same change
// with a zero reading of each provider beyond its settled sessions (src/workflow-checkpoint-budget.ts's
// settleRefused), and a BudgetRefusal is thrown, keyed by the first of them. The caller publishes it
// (src/execution/workflow-budget.ts's publishBudgetStop): the budget stop applied under
// budget:<attempt> and published as the Stop-only cap_reached request.
//
// A launch of a run that is not on the workflow engine (runEngine) is not refused here. A job without
// a snapshot or a checkpoint, or whose data cannot be read, is left to the recovery's validation,
// which stops it (workflow_recovery_invalid): the launch is not refused here for it.
import { FactoryError } from '../errors.js';
import { type Job, now } from '../jobs.js';
import { BudgetRefusal, budgetOf, READ_ONLY_SCRUB, settleRefused } from '../workflow-checkpoint-budget.js';
import { WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import { activeAttempts, type WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { dispatchBudgetStop, type StopReason } from '../workflow-evaluator.js';
import type { JobStorePort } from './ports.js';
import { stepHandler } from './workflow-dispatch-adapters.js';
import { type EngineSelector, jobEngine, runEngine } from './workflow-dispatch.js';
import { publishBudgetStop, publishBudgetWarning } from './workflow-budget.js';
import { attemptSessions, type Session, settleSessions } from './workflow-sessions.js';
import type { WorkflowPorts } from './workflow-dispatch-recovery.js';

// The workflow handlers whose steps run the Implementer's turns (a turn's chain is admitted as theirs).
export const TURN_HANDLERS = ['implement', 'fix', 'mr_text'] as const;

// What the admission reads: the job store, and the engine selector (production's: jobEngine).
export interface StockLaunchPorts {
  store: Pick<JobStorePort, 'jobs'>;
  settings: { engine?: EngineSelector };
}

// The admission (the file's header) of a launch of handler's step (of any of the handlers given):
// resolves when the launch may go on.
export async function admitStockLaunch(ports: StockLaunchPorts, job: Job, handler: string | readonly string[]): Promise<void> {
  const handlers: readonly string[] = typeof handler === 'string' ? [handler] : handler;
  if (runEngine(ports.settings.engine ?? jobEngine, job) !== 'workflow') {
    return;
  }
  // The production warning publisher: a first warning this change commits goes out now (workflow-budget.ts).
  const store = new WorkflowCheckpointStore(ports.store.jobs.dir(job.workspace, job.ticket), job, READ_ONLY_SCRUB, (warning) => publishBudgetWarning(ports.store.jobs, job, warning, { detach: true }));
  let snapshot;
  try {
    snapshot = await store.snapshot();
    if (snapshot === undefined || (await store.load()) === undefined) {
      return;
    }
  } catch (error) {
    if (error instanceof FactoryError) {
      return; // the recovery's validation has it
    }
    throw error;
  }
  const { workflow } = snapshot.payload;
  const caps = budgetOf(snapshot);
  const at = now();
  // A fused run's Implementer turn is stamped at its own dequeue (implementer-adapter.ts's stampImplementerTurn), not here.
  const turnStamped = (stepId: string): boolean => snapshot.payload.budget_fuse !== undefined && (TURN_HANDLERS as readonly string[]).includes(stepHandler(workflow, stepId) ?? '');
  const launchingOf = (checkpoint: WorkflowCheckpointV1): string[] =>
    [...activeAttempts(checkpoint)].filter((id) => checkpoint.attempts[id]?.disposition === 'active' && handlers.includes(stepHandler(workflow, checkpoint.attempts[id].stepId) ?? ''));
  // Each launching attempt's earlier sessions, read before the change from records only they wrote.
  const read = (await store.load())!;
  const sessions = new Map<string, Session[]>();
  for (const id of launchingOf(read)) {
    sessions.set(id, (await attemptSessions(ports.store.jobs, job, stepHandler(workflow, read.attempts[id]!.stepId), read.attempts[id]!, true)) ?? []); // launched again: the earlier launch ended
  }
  let refused: { stop: StopReason; attempts: string[] } | undefined;
  await store.amend((next) => {
    const launching = launchingOf(next);
    for (const id of launching) {
      settleSessions(next, next.attempts[id]!, sessions.get(id) ?? []);
    }
    const stop = dispatchBudgetStop(workflow, next.usage, caps);
    refused = stop === undefined ? undefined : { stop, attempts: launching };
    for (const id of launching) {
      if (stop === undefined && turnStamped(next.attempts[id]!.stepId)) {
        delete next.attempts[id]!.admitted_at;
        delete next.attempts[id]!.admitted_turn;
      } else if (stop === undefined) {
        next.attempts[id]!.admitted_at = at;
      } else {
        settleRefused(next, next.attempts[id]!);
      }
    }
    return launching.length > 0;
  });
  if (refused !== undefined) {
    throw new BudgetRefusal(refused.stop, refused.attempts[0]);
  }
}

// The launch, once admitted; a refusal thrown to the caller, which publishes it.
export async function stockLaunch<T>(ports: StockLaunchPorts, job: Job, handler: string, launch: () => Promise<T>): Promise<T> {
  await admitStockLaunch(ports, job, handler);
  return launch();
}

// The admission of a launch whose caller has no stop of its own for a refusal (a command check's,
// the MR text turn's): true when admitted; refused, the budget stop published under the operation
// lock (taken in its turn; a caller that holds it gives it up meanwhile: LockPort.unlocked) and false.
export async function admittedLaunch(ports: WorkflowPorts, job: Job, handler: string | readonly string[]): Promise<boolean> {
  try {
    await admitStockLaunch(ports, job, handler);
    return true;
  } catch (error) {
    if (!(error instanceof BudgetRefusal)) {
      throw error;
    }
    const publish = (): Promise<Job> => ports.locks.locked(() => publishBudgetStop(ports, job, error));
    await (ports.locks.unlocked === undefined ? publish() : ports.locks.unlocked(publish));
    return false;
  }
}

// The launch, once admitted; refused, the budget stop published instead and nothing launched.
export async function launchOrStop(ports: WorkflowPorts, job: Job, handler: string, launch: () => Promise<void>): Promise<void> {
  await ((await admittedLaunch(ports, job, handler)) ? launch() : undefined);
}
