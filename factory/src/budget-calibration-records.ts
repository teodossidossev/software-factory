// The records a budget calibration reads (src/budget-calibration.ts), shared by the Goals page
// (src/goals.ts) and a workflow claim's fuse (src/execution/workflow-budget.ts).
//
// The scan (scanBudgetRecords): every job directory JobStore.listAll finds, the kept records of the
// ones gone pruned; of the workspace's (every workspace's for null), a directory without a readable
// job.json counted unreadable, the rest newest first by created_at, those beyond maxJobs counted
// truncated and left out; of the rest, only an archived or finished job (one that can have landed, or
// be an earlier run of a Task that did) is read (GoalsRecords.job, given the listed entry itself),
// its unreadable files and a skipped event log counted.
//
// The calibration (readBudgetCalibration): of the workspace's runs the calibration selects (once per
// ticket and created_at, the archive preferred), each run's workflow checkpoint is loaded and
// verified as its job's store loads it (WorkflowCheckpointStore.load on the run's folder, bound to
// its job.json). A run without one adds nothing. The arbiter's attempts it records each add their
// usage once (by request and attempt number) to the vendor's provider, as the checkpoint charged it:
// a launch proven not to have run records its zero (an oversize input), and an unknown usage (a
// running or interrupted attempt, a refused session that reported none) is a gap of that provider. The resolution
// notices hold no usage and add none. A provider whose total the checkpoint keeps incomplete is a
// gap of the run's provider, whatever its records measured. A checkpoint that cannot be read or
// validated gaps both providers of its run and counts one unreadable file in the calibration's notes alone.
import { type BudgetCalibration, type BudgetScanNotes, calibrateBudgets, type RunSupplement, runsOf } from './budget-calibration.js';
import type { GoalsRecords, JobFacts, ReadableDir } from './goals-records.js';
import { type JobStore, TERMINAL_STATES } from './jobs.js';
import { WorkflowCheckpointStore } from './workflow-checkpoint.js';
import { READ_ONLY_SCRUB } from './workflow-checkpoint-budget.js';
import type { WorkflowCheckpointV1 } from './workflow-checkpoint-schema.js';

// A scanned run: its listed directory and its facts.
export interface BudgetRun {
  dir: ReadableDir;
  facts: JobFacts;
}

export interface BudgetRecordScan {
  // The archived or finished runs read, newest first.
  runs: BudgetRun[];
  notes: BudgetScanNotes;
}

// The scan of the job directories (the file's header).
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
    } else {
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

// What a run's checkpoint adds (the file's header); 'unreadable' when it cannot be read or validated.
async function supplementOf(jobs: Pick<JobStore, 'dir'>, dir: ReadableDir): Promise<RunSupplement | 'unreadable'> {
  try {
    return arbiterSupplement(await new WorkflowCheckpointStore(jobs.dir(dir.workspace, dir.name), dir.job, READ_ONLY_SCRUB).load());
  } catch { // a refused or unreadable checkpoint: a gap of both providers
    return 'unreadable';
  }
}

// The arbiter's attempts of a verified checkpoint, each once (the file's header); none without one.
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
      // As the checkpoint charged it: a launch proven not to have run records its zero (an oversize input).
      const usage = attempt.usage === null ? null : 'claude_usd' in attempt.usage ? attempt.usage.claude_usd : attempt.usage.codex_tokens;
      attempts.push({ provider: attempt.receipt.vendor, started_at: attempt.started_at, usage });
    }
  }
  // A total the checkpoint keeps incomplete (an attempt it settled without a reading) gaps its provider.
  const usage = checkpoint?.usage;
  return { attempts, gaps: { claude: usage?.claude_usd.complete === false, codex: usage?.codex_tokens.complete === false } };
}

// The workspace's calibration at now from the scan, with its runs' checkpoints (the file's header).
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
