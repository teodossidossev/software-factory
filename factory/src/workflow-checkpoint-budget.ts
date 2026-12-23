// The budget side of a job's checkpoint (src/workflow-checkpoint.ts), under WorkflowCheckpointStore's
// ownership: each change runs inside the store's serialized read, validate and replace, so an
// admission and a settlement never interleave.
//
// Settlement (settleUsage): an ending attempt's readings, each added once to its provider's total
// (Claude in SDK USD, Codex in input plus output tokens); an expected provider without a reading
// leaves its total incomplete. A refused admission writes nothing: no attempt began, so none is
// settled. A stock launch refused after its attempt began is settled at zero (settleRefused).
//
// The warning (commitBudgetWarning): once per run, the first change whose totals reach a warning the
// snapshot's budget fuse froze (src/workflow-budget.ts: the calibrated 2×) commits budget_warning in
// the same write: the provider (the first in order that reached it), the total it reached, an
// overshoot included, and the warning, with its event's ID, the time and the job's iteration.
//
// Final admission (admitBudget): a new attempt (the cursor's, a join's children, a child's
// replacement) is refused while the checkpoint's measured usage reaches an enabled effective cap,
// incomplete or not (src/workflow-evaluator.ts's dispatchBudgetStop, with the snapshot's caps): a
// BudgetRefusal carrying the stop, coded as the workflow's stop is (workflow_cost_cap), and nothing
// written. Its other code, workflow_usage_incomplete, republishes an older run's saved stop.
import { FactoryError } from './errors.js';
import { type BudgetUsageKey, effectiveCaps, type EffectiveCaps, reachedWarning, USAGE_OF } from './workflow-budget.js';
import { type AttemptRecord, PROVIDERS, type Usage, type WorkflowCheckpointV1 } from './workflow-checkpoint-schema.js';
import { dispatchBudgetStop, type StopReason } from './workflow-evaluator.js';
import type { VerifiedSnapshot, WorkflowSnapshotV1 } from './workflow-snapshot.js';

// The usage an ending attempt settles (the file's header).
export function settleUsage(checkpoint: WorkflowCheckpointV1, record: AttemptRecord, usage: Usage): void {
  for (const provider of PROVIDERS) {
    const reading = usage[provider];
    const total = checkpoint.usage[USAGE_OF[provider]];
    if (typeof reading === 'number' && Number.isFinite(reading) && reading >= 0) {
      total.total += reading;
    } else if (record.usageKeys.includes(provider)) {
      total.complete = false;
    }
  }
}

// The caps a job's verified snapshot gives: its absolute caps with its frozen fuse; undefined without
// a fuse (the absolute caps alone apply, as dispatchBudgetStop reads them from the workflow).
export function budgetOf(snapshot: { payload: Pick<WorkflowSnapshotV1, 'workflow' | 'budget_fuse'> }): EffectiveCaps | undefined {
  const { workflow, budget_fuse: fuse } = snapshot.payload;
  return fuse === undefined ? undefined : effectiveCaps(workflow.limits, fuse);
}

// The caps of the snapshot a store verifies (its job's): read and verified again, never cached.
export async function budgetIn(store: { snapshot(): Promise<VerifiedSnapshot | undefined> }): Promise<EffectiveCaps | undefined> {
  const snapshot = await store.snapshot();
  return snapshot === undefined ? undefined : budgetOf(snapshot);
}

// The scrub of a store that only reads a checkpoint: nothing is written, so nothing is scrubbed.
export const READ_ONLY_SCRUB = { freeText: (text: string): string => text };

// The run a warning belongs to: the job's workspace, ticket and created_at, and its iteration now.
export interface BudgetRun {
  workspace: string;
  ticket: string;
  created_at: string;
  iteration: number;
}

// The run's warning committed on the change's copy when its totals reached a frozen warning first
// (the file's header).
export function commitBudgetWarning(next: WorkflowCheckpointV1, snapshot: VerifiedSnapshot | undefined, run: BudgetRun, ts: string): void {
  const budget = snapshot === undefined ? undefined : budgetOf(snapshot);
  if (budget === undefined || next.budget_warning !== undefined) {
    return;
  }
  const reached = reachedWarning(budget.warnings, next.usage as Record<BudgetUsageKey, { total: number }>, { ...run, ts });
  if (reached !== undefined) {
    next.budget_warning = reached;
  }
}

// A final admission's refusal: the budget stop that refuses the attempt, and the key its stop is
// applied under (budget:<key>): the refused stock launch's attempt; absent for an attempt that never
// began (budget:after:<the last applied decision's ID, or start>, as the recovery's).
export class BudgetRefusal extends FactoryError {
  readonly reason: StopReason;
  readonly key: string | undefined;

  constructor(reason: StopReason, key?: string) {
    super(reason.code === 'cost_cap' ? 'workflow_cost_cap' : 'workflow_usage_incomplete', reason.code === 'cost_cap' ? 'The workflow cost limit is reached.' : 'The workflow usage is incomplete.');
    this.reason = reason;
    this.key = key;
  }
}

// A refused launch proven not to have started, settled on the change's copy: interrupted, with what
// the attempt's earlier sessions measured (ran: a retry's or a rewrite's; null where unknown, its
// total incomplete) and a zero reading of each other provider it expected (nothing launched now).
export function settleRefused(next: WorkflowCheckpointV1, record: AttemptRecord, ran: Usage = {}): void {
  record.disposition = 'interrupted';
  settleUsage(next, record, Object.fromEntries(record.usageKeys.map((provider) => [provider, Object.hasOwn(ran, provider) ? ran[provider]! : 0])));
}

// The final admission of a new attempt on the change's copy (the file's header).
export function admitBudget(next: WorkflowCheckpointV1, snapshot: VerifiedSnapshot | undefined): void {
  if (snapshot === undefined) {
    return;
  }
  const stop = dispatchBudgetStop(snapshot.payload.workflow, next.usage, budgetOf(snapshot));
  if (stop !== undefined) {
    throw new BudgetRefusal(stop);
  }
}
