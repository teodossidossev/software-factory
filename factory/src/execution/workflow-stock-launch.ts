// Admit stock launches against the frozen caps. ADR 0006, Budget fuse.
// Settle earlier sessions in the same checkpoint write as admission so their usage counts.
// A refused launch is interrupted with zero additional usage because it never started.
// If the initial read finds missing or invalid recovery data, let recovery validation handle it,
// except for a launch that must leave its mark.
import { FactoryError } from '../errors.js';
import { type Job, now } from '../jobs.js';
import { BudgetRefusal, budgetOf, READ_ONLY_SCRUB, settleRefused } from '../workflow-checkpoint-budget.js';
import { WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import { activeAttempts, type OwnLaunch, type WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { dispatchBudgetStop, type StopReason } from '../workflow-evaluator.js';
import type { JobStorePort } from './ports.js';
import { stepHandler } from './workflow-dispatch-adapters.js';
import { publishBudgetStop, publishBudgetWarning } from './workflow-budget.js';
import { attemptSessions, type Session, settleSessions } from './workflow-sessions.js';
import { RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE, type WorkflowPorts } from './workflow-dispatch-recovery.js';

export const TURN_HANDLERS = ['implement', 'fix', 'mr_text'] as const;

export interface StockLaunchPorts {
  store: Pick<JobStorePort, 'jobs'>;
}

// The visit of an own step to admit, and the session about to be launched for it.
export type LaunchMark = OwnLaunch & { visit: string };

// Requires the runner lock. A refusal is keyed by the first matching active attempt, if any.
// mark admits its visit alone. It replaces the mark of the session before it in the write that
// settles that session, so a cut leaves neither of them out of the account. Without its mark a
// session could not answer or be charged, so a marked launch throws RECOVERY_INVALID unless the
// visit is still active and holds the mark.
export async function admitStockLaunch(ports: StockLaunchPorts, job: Job, handler: string | readonly string[], mark?: LaunchMark): Promise<void> {
  const unproved = (): void => {
    if (mark !== undefined) {
      throw new FactoryError(RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE);
    }
  };
  const handlers: readonly string[] = typeof handler === 'string' ? [handler] : handler;
  // Append a new warning after the checkpoint write. Notify without waiting for delivery.
  const store = new WorkflowCheckpointStore(ports.store.jobs.dir(job.workspace, job.ticket), job, READ_ONLY_SCRUB, (warning) => publishBudgetWarning(ports.store.jobs, job, warning, { detach: true }));
  let snapshot;
  try {
    snapshot = await store.snapshot();
    if (snapshot === undefined || (await store.load()) === undefined) {
      return unproved();
    }
  } catch (error) {
    if (error instanceof FactoryError) {
      return unproved();
    }
    throw error;
  }
  const { workflow } = snapshot.payload;
  const caps = budgetOf(snapshot);
  const at = now();
  // A fused Implementer turn is stamped at dequeue, when its turn ID is known.
  const turnStamped = (stepId: string): boolean => snapshot.payload.budget_fuse !== undefined && (TURN_HANDLERS as readonly string[]).includes(stepHandler(workflow, stepId) ?? '');
  const launchingOf = (checkpoint: WorkflowCheckpointV1): string[] =>
    [...activeAttempts(checkpoint)].filter((id) => (mark === undefined || id === mark.visit) && checkpoint.attempts[id]?.disposition === 'active' && handlers.includes(stepHandler(workflow, checkpoint.attempts[id].stepId) ?? ''));
  // The previous launch has ended. If it was stamped and lacks a usage record, its cost is unknown.
  const read = (await store.load())!;
  const sessions = new Map<string, Session[]>();
  for (const id of launchingOf(read)) {
    sessions.set(id, (await attemptSessions(ports.store.jobs, job, stepHandler(workflow, read.attempts[id]!.stepId), read.attempts[id]!, true, id)) ?? []);
  }
  let refused: { stop: StopReason; attempts: string[] } | undefined;
  const admitted = await store.amend((next) => {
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
        if (mark !== undefined) {
          next.attempts[id]!.own_launch = { session: mark.session, iteration: mark.iteration };
        }
      } else {
        settleRefused(next, next.attempts[id]!);
      }
    }
    return launching.length > 0;
  });
  if (refused !== undefined) {
    throw new BudgetRefusal(refused.stop, refused.attempts[0]);
  }
  const saved = mark === undefined ? undefined : admitted.attempts[mark.visit]?.own_launch;
  if (saved?.session !== mark?.session || saved?.iteration !== mark?.iteration) {
    unproved();
  }
}

// The caller publishes a thrown budget refusal.
export async function stockLaunch<T>(ports: StockLaunchPorts, job: Job, handler: string, launch: () => Promise<T>): Promise<T> {
  await admitStockLaunch(ports, job, handler);
  return launch();
}

// On budget refusal, release any held operation lock so publication can take it. Return false.
export async function admittedLaunch(ports: WorkflowPorts, job: Job, handler: string | readonly string[], mark?: LaunchMark): Promise<boolean> {
  try {
    await admitStockLaunch(ports, job, handler, mark);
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

export async function launchOrStop(ports: WorkflowPorts, job: Job, handler: string, launch: () => Promise<void>): Promise<void> {
  await ((await admittedLaunch(ports, job, handler)) ? launch() : undefined);
}
