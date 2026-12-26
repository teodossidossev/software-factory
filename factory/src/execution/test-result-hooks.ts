// Publish command evidence for tests, e2e and merge checks.
// Result and attachment failures log gaps without throwing.
import { dirname } from 'node:path';
import type { E2eArtifacts } from '../e2e-artifacts.js';
import type { E2eBaselineComparison } from '../e2e-baseline-report.js';
import type { FactoryError } from '../errors.js';
import { worktreeTree } from '../guard.js';
import { type Job, type JobStore, now } from '../jobs.js';
import type { MergeCheck, MergeCheckRun } from '../merge-check.js';
import { type CommandAttempt, OutputTail, recordCommandResult } from '../result-evidence.js';
import { resultGapLine, type ResultSite } from '../review-result-store.js';
import { type CommandOutcome, type CommandProof, commandResult, commandSha256, type CommandStep, GIT_OBJECT, type ProofOutcome } from '../review-results.js';
import { type CommandSource, durationText, failureText, type TestsRecord } from '../test-command.js';
import type { LockPort } from './ports.js';

function firstLine(text: string): string {
  const [first, ...rest] = text.split('\n');
  return rest.length > 0 ? first!.replace(/:$/u, '') : first!;
}

// A recorded timeout overrides the stored outcome for tests and e2e.
export function commandOutcome(record: TestsRecord): CommandOutcome {
  const classicReason = record.reason ?? null;
  const reusedFrom = record.reused?.iteration ?? null;
  if (record.timed_out) {
    return { status: 'fail', reason: `timed out after ${durationText(record.duration_ms)}`, classicReason, reusedFrom };
  }
  if (record.outcome === 'passed') {
    return { status: 'pass', reason: null, classicReason, reusedFrom };
  }
  if (record.outcome === 'unavailable') {
    return { status: 'needs_human', reason: record.reason ?? 'the command could not run', classicReason, reusedFrom };
  }
  return { status: 'fail', reason: failureText(record), classicReason, reusedFrom };
}

// A merge-check refusal overrides the final pass. This includes a failed follow-up fetch or
// running out of retries because either branch keeps moving.
export function mergeRunOutcome(run: MergeCheckRun, last: boolean, refusal: FactoryError | undefined): CommandOutcome {
  const classicReason = run.command_reason ?? null;
  const reusedFrom = run.reused?.iteration ?? null;
  const reason = run.failure === undefined ? null : firstLine(run.failure);
  if (run.ending === 'passed') {
    return last && refusal !== undefined ? { status: 'fail', reason: firstLine(refusal.message), classicReason, reusedFrom } : { status: 'pass', reason: null, classicReason, reusedFrom };
  }
  if (run.ending === 'timeout') {
    return { status: 'fail', reason: run.timeout_reason ?? reason, classicReason, reusedFrom };
  }
  const human = run.ending === 'setup_failed' || run.ending === 'unavailable';
  return { status: human ? 'needs_human' : 'fail', reason: reason ?? run.ending ?? null, classicReason, reusedFrom };
}

// Return an empty timestamp if the computed end is invalid or out of range.
function endOf(start: string, ms: number): string {
  const end = Date.parse(start) + ms;
  return Number.isFinite(end) && Math.abs(end) <= 8.64e15 ? new Date(end).toISOString() : '';
}

const siteOf = (jobs: JobStore, job: Job, cwd: string): ResultSite => ({ workspace: job.workspace, ticket: job.ticket, stateDir: dirname(jobs.root), cwd });

// Return the published attempt ID, or undefined after a logged gap.
async function record(jobs: JobStore, job: Job, step: CommandStep, cwd: string, attempt: Omit<CommandAttempt, 'step' | 'jobDir'>, outcome: CommandOutcome, endedAt: string, proof?: CommandProof, failedTests?: readonly string[]): Promise<string | undefined> {
  try {
    return await recordCommandResult(siteOf(jobs, job, cwd), { step, jobDir: jobs.dir(job.workspace, job.ticket), ...attempt }, (scrub, id, files) =>
      commandResult(step, attempt.iteration, outcome, files, { startedAt: attempt.startedAt, endedAt }, scrub, id, proof, failedTests));
  } catch { // Recording failed. Log the evidence gap.
    console.error(resultGapLine(job, step));
    return undefined;
  }
}

export interface CommandRun {
  cwd: string; // Use the command's worktree for redaction.
  output?: OutputTail;
  artifacts?: E2eArtifacts;
  // Capture the tree before launch. Source identifies the original pass on reuse.
  proof?: { tree?: string; source?: CommandSource };
  // A fresh e2e failure can include a comparison with the frozen delivery target.
  comparison?: E2eBaselineComparison;
}

// Share the binding between the result and its attachment so readers can verify they agree.
function binding(run: CommandRun, classic: TestsRecord): { tree?: string; source?: CommandSource } {
  const tree = run.proof?.tree;
  const source = run.proof?.source;
  return {
    ...(tree !== undefined && GIT_OBJECT.test(tree) && (classic.tree === undefined || classic.tree === tree) ? { tree } : {}),
    ...(source !== undefined && classic.reused !== undefined ? { source: { iteration: source.iteration, attempt: source.attempt } } : {}),
  };
}

// Prove the outcome before Accept. Readers require the original outcome to verify a waiver.
const proofOutcome = (classic: TestsRecord): ProofOutcome => (classic.outcome === 'accepted_failing' ? classic.accepted_from ?? 'failed' : classic.outcome);

// On reuse, the result can cite the original pass without copying its output or artifacts.
export async function recordCommandRun(jobs: JobStore, job: Job, step: 'tests' | 'e2e', run: CommandRun, classic: TestsRecord & { failed_tests?: readonly string[] }): Promise<string | undefined> {
  const fresh = classic.reused === undefined;
  const proof: CommandProof = { command_sha256: commandSha256(classic.command), started_at: classic.started_at, ended_at: classic.ended_at, outcome: proofOutcome(classic), ...binding(run, classic) };
  return record(jobs, job, step, run.cwd, {
    iteration: job.iteration, startedAt: classic.started_at, output: fresh ? run.output : undefined, artifacts: fresh ? run.artifacts : undefined,
    ...(fresh && step === 'e2e' && run.comparison !== undefined ? { comparison: run.comparison } : {}),
  }, commandOutcome(classic), classic.ended_at, proof, step === 'e2e' && fresh ? classic.failed_tests : undefined);
}

export const attachmentGapLine = (job: Pick<Job, 'workspace' | 'ticket'>, step: 'tests' | 'e2e'): string =>
  `review results: ${job.workspace}/${job.ticket}: ${step}: the published result could not be attached to the classic record; the classic outcome stands`;

// Attach only a published result so the command record never points to an unpublished attempt.
export async function attachCommandResult(jobs: Pick<JobStore, 'writeTests'>, job: Job, step: 'tests' | 'e2e', run: CommandRun, classic: TestsRecord, attempt: string): Promise<void> {
  try {
    await jobs.writeTests(job.workspace, job.ticket, job.iteration, { ...classic, workflow_result: { attempt, ...binding(run, classic) } }, step);
  } catch { // Attachment failed. Log the gap.
    console.error(attachmentGapLine(job, step));
  }
}

// Capture under the Git lock. Omit the tree when it differs from the command record.
// Return undefined for a missing or invalid tree. Log only capture exceptions.
export async function worktreeProofTree(locks: Pick<LockPort, 'gitLocked'>, job: Job, classic: string | undefined): Promise<string | undefined> {
  const { worktree, base_commit: base } = job;
  if (worktree === null || base === null) {
    return undefined;
  }
  let tree: string;
  try {
    tree = await locks.gitLocked(job.workspace, () => worktreeTree(worktree, base));
  } catch (error) {
    console.error(`The tree of ${job.workspace}/${job.ticket}'s worktree could not be captured for its proof: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
  return GIT_OBJECT.test(tree) && (classic === undefined || classic === tree) ? tree : undefined;
}

// Pair output collectors with merge runs in onRound order.
export class MergeCheckShadow {
  readonly startedAt = now();
  readonly #rounds: Array<{ cwd: string; startedAt: string; output: OutputTail }> = [];

  readonly onRound = (worktree: string): ((chunk: Buffer) => void) => {
    const round = { cwd: worktree, startedAt: now(), output: new OutputTail() };
    this.#rounds.push(round);
    return (chunk) => round.output.push(chunk);
  };

  // A check refused before the first run records one failure without a log.
  async record(jobs: JobStore, job: Job, check: MergeCheck): Promise<void> {
    if (check.outcome === 'aborted') {
      return;
    }
    const { iteration } = job;
    if (check.runs.length === 0) {
      const reason = check.refusal === undefined ? null : firstLine(check.refusal.message);
      await record(jobs, job, 'merge_check', job.worktree ?? '', { iteration, startedAt: this.startedAt, output: undefined },
        { status: 'fail', reason, classicReason: null, reusedFrom: null }, endOf(this.startedAt, check.duration_ms));
      return;
    }
    for (const [index, run] of check.runs.entries()) {
      const round = this.#rounds[index];
      if (round === undefined || run.ending === undefined) {
        continue;
      }
      const endedAt = endOf(round.startedAt, run.duration_ms);
      const output = run.reused === undefined ? round.output : undefined;
      await record(jobs, job, 'merge_check', round.cwd, { iteration, startedAt: round.startedAt, output }, mergeRunOutcome(run, index === check.runs.length - 1, check.refusal), endedAt);
    }
  }
}
