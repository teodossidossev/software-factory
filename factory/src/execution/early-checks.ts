// Returns what the workspace's marked rules found to the Implementer right before the reviews of a
// version. This costs a turn and no review round. See ADR 0006, Checks without a model before the
// reviews.
// The version's meta.json says which findings are of a marked rule. checks.json is not read here.
import type { FileChange, IterationMeta, Job } from '../jobs.js';
import { CHECKS_NAME, earlyEntries, earlyItems, type LedgerEntry } from '../ledger.js';
import { earlyFixContent, type ReviewItem } from '../review.js';
import { checkedMeta, type DeltaReads, judgedChange } from '../review-delta.js';
import type { ReviewsTurns } from './reviews.js';
import { stopInvalidRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';

export interface EarlyChecks {
  ports: WorkflowPorts;
  reads: DeltaReads;
  fix: ReviewsTurns['fix'];
}

// checkedMeta drops a delta that cannot be rebuilt, because the round then reads the whole change. So the
// judged paths are the same here as in the round. Without a readable meta.json nothing goes back early:
// the round raises no rule finding without it either.
async function violations(reads: DeltaReads, iteration: number, ledger: readonly LedgerEntry[]): Promise<ReviewItem[]> {
  const found = ({ rule_checks: checks }: IterationMeta, files: readonly FileChange[] | undefined): ReviewItem[] => earlyItems(checks, (files ?? []).map((file) => file.path), ledger);
  try {
    const meta = await reads.meta(iteration);
    if (found(meta, meta.files).length === 0) {
      return [];
    }
    return found(meta, await judgedChange(iteration, async (n) => (n === iteration ? checkedMeta(n, reads) : reads.meta(n))));
  } catch (error) {
    console.error(error);
    return [];
  }
}

// Hold the operation lock. True means that the Fix has started or that the job has stopped, so no
// reviewer starts for this version. The violations stay with the reviews when no step can take the Fix.
export async function returnsEarly({ ports, reads, fix }: EarlyChecks, job: Job): Promise<boolean> {
  const { workspace, ticket, iteration } = job;
  const ledger = await ports.store.jobs.readLedger(workspace, ticket);
  const items = await violations(reads, iteration, ledger);
  if (items.length === 0) {
    return false;
  }
  const admission = (await ports.settings.steps?.fixAdmission?.(job)) ?? 'no_step';
  if (admission === 'no_step') {
    return false;
  }
  if (admission === 'invalid') {
    await stopInvalidRecovery(ports, job);
    return true;
  }
  const entries = earlyEntries(ledger, items, iteration);
  await fix(job, earlyFixContent(entries.items), { ledger: entries.ledger, title: CHECKS_NAME, overLimit: true }, { by: 'rule' });
  return true;
}
