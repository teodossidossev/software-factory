// Budget accounting for the workflow checkpoint (ADR 0006, "Budget fuse").
// Run changes inside the store's serialized write so admission cannot race usage settlement.
import { FactoryError } from './errors.js';
import { type BudgetUsageKey, effectiveCaps, type EffectiveCaps, reachedWarning, USAGE_OF } from './workflow-budget.js';
import { type AttemptRecord, PROVIDERS, type Usage, type WorkflowCheckpointV1 } from './workflow-checkpoint-schema.js';
import { dispatchBudgetStop, type StopReason } from './workflow-evaluator.js';
import type { VerifiedSnapshot, WorkflowSnapshotV1 } from './workflow-snapshot.js';

// The caller must settle each reading once. A missing or invalid expected reading
// marks its total incomplete. Claude usage is SDK USD. Codex counts input plus output tokens.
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

// Without a fuse, return undefined so dispatch uses the workflow's absolute caps.
export function budgetOf(snapshot: { payload: Pick<WorkflowSnapshotV1, 'workflow' | 'budget_fuse'> }): EffectiveCaps | undefined {
  const { workflow, budget_fuse: fuse } = snapshot.payload;
  return fuse === undefined ? undefined : effectiveCaps(workflow.limits, fuse);
}

// Reread and verify the snapshot so admission uses the frozen caps.
export async function budgetIn(store: { snapshot(): Promise<VerifiedSnapshot | undefined> }): Promise<EffectiveCaps | undefined> {
  const snapshot = await store.snapshot();
  return snapshot === undefined ? undefined : budgetOf(snapshot);
}

// Use only for reads. This scrub returns text verbatim.
export const READ_ONLY_SCRUB = { freeText: (text: string): string => text };

export interface BudgetRun {
  workspace: string;
  ticket: string;
  created_at: string;
  iteration: number;
}

// Commit the first warning in the same checkpoint write as the totals that reached it.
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

// A refused launch can use its attempt ID as the budget stop key.
// With no key, use budget:after:<last applied decision ID or start> so recovery can replay it.
export class BudgetRefusal extends FactoryError {
  readonly reason: StopReason;
  readonly key: string | undefined;

  constructor(reason: StopReason, key?: string) {
    // usage_incomplete is for replaying a saved stop. Admission checks only the cost cap.
    super(reason.code === 'cost_cap' ? 'workflow_cost_cap' : 'workflow_usage_incomplete', reason.code === 'cost_cap' ? 'The workflow cost limit is reached.' : 'The workflow usage is incomplete.');
    this.reason = reason;
    this.key = key;
  }
}

// Settle a refusal only with proof the launch never started. Use zero for expected providers
// without earlier sessions. A null reading from an earlier session keeps the total incomplete.
export function settleRefused(next: WorkflowCheckpointV1, record: AttemptRecord, ran: Usage = {}): void {
  record.disposition = 'interrupted';
  settleUsage(next, record, Object.fromEntries(record.usageKeys.map((provider) => [provider, Object.hasOwn(ran, provider) ? ran[provider]! : 0])));
}

// Measured usage can reach a cap even when its total is incomplete.
// Throw before writing so a refused admission allocates no attempt.
export function admitBudget(next: WorkflowCheckpointV1, snapshot: VerifiedSnapshot | undefined): void {
  if (snapshot === undefined) {
    return;
  }
  const stop = dispatchBudgetStop(snapshot.payload.workflow, next.usage, budgetOf(snapshot));
  if (stop !== undefined) {
    throw new BudgetRefusal(stop);
  }
}
