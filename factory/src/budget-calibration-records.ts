// Read job records and verified checkpoints for budget calibration.
// A missing checkpoint adds no usage or gaps.
// An unreadable checkpoint leaves a gap for both providers in that run.
import { type BudgetCalibration, type BudgetScanNotes, calibrateBudgets, type RunSupplement, runsOf } from './budget-calibration.js';
import type { GoalsRecords, JobFacts, ReadableDir } from './goals-records.js';
import { type JobStore, TERMINAL_STATES } from './jobs.js';
import { WorkflowCheckpointStore } from './workflow-checkpoint.js';
import { READ_ONLY_SCRUB } from './workflow-checkpoint-budget.js';
import type { WorkflowCheckpointV1 } from './workflow-checkpoint-schema.js';

export interface BudgetRun {
  dir: ReadableDir;
  facts: JobFacts;
}

export interface BudgetRecordScan {
  runs: BudgetRun[];
  notes: BudgetScanNotes;
}

// A null workspace scans all workspaces. Current nonterminal jobs count toward the scan cap
// even though their records are skipped. A completed workflow delivered nothing to calibrate by, so
// it is left out before the cap and takes no other run's place.
export async function scanBudgetRecords(jobs: Pick<JobStore, 'listAll'>, records: GoalsRecords, workspace: string | null, maxJobs: number): Promise<BudgetRecordScan> {
  const notes: BudgetScanNotes = { truncated: 0, unreadable: 0, events_skipped: 0 };
  const dirs = await jobs.listAll();
  records.prune(new Set(dirs.map((dir) => `${dir.workspace}/${dir.name}`)));
  let readable: ReadableDir[] = [];
  for (const dir of dirs) {
    if (workspace !== null && dir.workspace !== workspace) {
      continue;
    }
    if (dir.job === undefined) {
      notes.unreadable += 1;
    } else if (dir.job.state !== 'completed') {
      readable.push(dir as ReadableDir);
    }
  }
  readable.sort((a, b) => b.job.created_at.localeCompare(a.job.created_at));
  if (readable.length > maxJobs) {
    notes.truncated = readable.length - maxJobs;
    readable = readable.slice(0, maxJobs);
  }
  const runs: BudgetRun[] = [];
  for (const dir of readable) {
    if (!dir.archived && !TERMINAL_STATES.includes(dir.job.state)) {
      continue;
    }
    const facts = await records.job(dir);
    notes.unreadable += facts.unreadable;
    notes.events_skipped += facts.events === 'skipped' ? 1 : 0;
    runs.push({ dir, facts });
  }
  return { runs, notes };
}

// Verify the checkpoint against this directory's job.json so a different run cannot add usage.
async function supplementOf(jobs: Pick<JobStore, 'dir'>, dir: ReadableDir): Promise<RunSupplement | 'unreadable'> {
  try {
    return arbiterSupplement(await new WorkflowCheckpointStore(jobs.dir(dir.workspace, dir.name), dir.job, READ_ONLY_SCRUB).load());
  } catch { // Flag invalid or unreadable checkpoints as gaps for both providers.
    return 'unreadable';
  }
}

// Count attempts by request and attempt number. A recorded zero is valid, such as for an oversized
// input that prevented launch. Null usage leaves a gap for the attempt's provider.
export function arbiterSupplement(checkpoint: Pick<WorkflowCheckpointV1, 'arbitrations' | 'usage'> | undefined): RunSupplement {
  const attempts: Array<RunSupplement['attempts'][number]> = [];
  const seen = new Set<string>();
  for (const [requestId, record] of Object.entries(checkpoint?.arbitrations ?? {})) {
    for (const attempt of record.attempts) {
      const key = JSON.stringify([requestId, attempt.n]);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      const usage = attempt.usage === null ? null : 'claude_usd' in attempt.usage ? attempt.usage.claude_usd : attempt.usage.codex_tokens;
      attempts.push({ provider: attempt.receipt.vendor, started_at: attempt.started_at, usage });
    }
  }
  // An incomplete checkpoint total leaves a gap even when other attempts have readings.
  const usage = checkpoint?.usage;
  return { attempts, gaps: { claude: usage?.claude_usd.complete === false, codex: usage?.codex_tokens.complete === false } };
}

export async function readBudgetCalibration(jobs: Pick<JobStore, 'dir'>, scan: BudgetRecordScan, workspace: string, now: Date): Promise<BudgetCalibration> {
  const notes = { ...scan.notes };
  const facts = scan.runs.map((run) => run.facts);
  const dirs = new Map(scan.runs.map((run) => [run.facts, run.dir]));
  const supplements = new Map<JobFacts, RunSupplement>();
  for (const run of runsOf(workspace, facts)) {
    const supplement = await supplementOf(jobs, dirs.get(run)!);
    if (supplement === 'unreadable') {
      notes.unreadable += 1;
      supplements.set(run, { attempts: [], gaps: { claude: true, codex: true } });
    } else {
      supplements.set(run, supplement);
    }
  }
  return calibrateBudgets(workspace, facts, now, notes, supplements);
}
