// The execution's side of the command steps' unified results (src/review-results.ts): one call at
// the end of each run of the workspace's tests and of the e2e command, and one per run of a merge
// check, after the classic code's own checks that the run still counts (not cancelled, the same job,
// its step) and before the step's event. Each call maps the classic record or run (never its message
// text) to a status and its reasons, and writes the result with its output log
// (src/result-evidence.ts); it never throws: a failure is logged as a gap, and the classic records,
// stops, Fix sections, events and MR text go on as they would. A tests or e2e result also carries
// its command's proof, and its id goes back onto the classic record as its attachment
// (attachCommandResult): a failure there is logged as a gap of its own, the classic outcome stands.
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

// The first line of a text; the colon that leads into the lines after it (a failure's output tail)
// goes with them.
function firstLine(text: string): string {
  const [first, ...rest] = text.split('\n');
  return rest.length > 0 ? first!.replace(/:$/u, '') : first!;
}

// How a run of the test or e2e command ended: a timeout is fail with its own reason, whatever the
// record's outcome says after it (e2e: a port that stopped answering); passed is pass (a reuse with
// the iteration it took over); failed is fail (failureText); unavailable is needs_human with why. The
// record's own reason stays as the classic reason.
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

// How one run of a merge check ended, by its ending: passed is pass (a reuse with the iteration it
// took over), unless it is the check's last run and the check was refused after it (origin moved
// again, or the fetch after it failed): then fail with the refusal's first line; a worktree or
// sandbox that could not be set up and a command that could not run are needs_human; every other
// ending (the command failed or timed out, the merge conflicted, failed or timed out, the worktree
// could not be removed) is fail. Each reason is the failure's first line, without the output's
// tail, but a command's timeout, whose reason is the timeout itself (as for the tests and e2e
// steps); the command's own reason stays as the classic reason.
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

// The end of something that started at start (an ISO time) and took ms; '' (seconds unknown) when
// either cannot be read.
function endOf(start: string, ms: number): string {
  const end = Date.parse(start) + ms;
  return Number.isFinite(end) && Math.abs(end) <= 8.64e15 ? new Date(end).toISOString() : '';
}

// Whose attempt it is, the state directory of the factory's tokens, and where the command ran.
const siteOf = (jobs: JobStore, job: Job, cwd: string): ResultSite => ({ workspace: job.workspace, ticket: job.ticket, stateDir: dirname(jobs.root), cwd });

// Records one attempt, never thrown: a site or a directory that cannot even be named is a gap too.
// Returns the attempt's id once its result is written; undefined after a logged gap.
// failedTests: a fresh e2e run's failed spec names (commandResult keeps them on a failed proof only).
async function record(jobs: JobStore, job: Job, step: CommandStep, cwd: string, attempt: Omit<CommandAttempt, 'step' | 'jobDir'>, outcome: CommandOutcome, endedAt: string, proof?: CommandProof, failedTests?: readonly string[]): Promise<string | undefined> {
  try {
    return await recordCommandResult(siteOf(jobs, job, cwd), { step, jobDir: jobs.dir(job.workspace, job.ticket), ...attempt }, (scrub, id, files) =>
      commandResult(step, attempt.iteration, outcome, files, { startedAt: attempt.startedAt, endedAt }, scrub, id, proof, failedTests));
  } catch { // the shadow record only: the gap is logged, the classic outcome is untouched
    console.error(resultGapLine(job, step));
    return undefined;
  }
}

// Where a run of the test or e2e command ran (the redaction's worktree: the merge's for a run on the
// merge, else the job's), its output as it came (undefined: no command ran), an e2e run's report
// (E2eRun.onArtifacts; undefined: none collected), and what its proof binds: the tree the command
// saw, captured before it ran (undefined: not known), and the original pass a reuse stands for.
// comparison: a failed e2e run's comparison with the job's frozen delivery target
// (src/execution/e2e-baseline.ts), kept beside its attempt; undefined for every other run.
export interface CommandRun {
  cwd: string;
  output?: OutputTail;
  artifacts?: E2eArtifacts;
  proof?: { tree?: string; source?: CommandSource };
  comparison?: E2eBaselineComparison;
}

// The tree and source a run's proof binds, as its result and its attachment both hold them: the
// run's tree when it is a Git object id and the classic record names no other; its source only
// while the classic record is a reuse.
function binding(run: CommandRun, classic: TestsRecord): { tree?: string; source?: CommandSource } {
  const tree = run.proof?.tree;
  const source = run.proof?.source;
  return {
    ...(tree !== undefined && GIT_OBJECT.test(tree) && (classic.tree === undefined || classic.tree === tree) ? { tree } : {}),
    ...(source !== undefined && classic.reused !== undefined ? { source: { iteration: source.iteration, attempt: source.attempt } } : {}),
  };
}

// The outcome the proof keeps: the classic record's. A record is written before any Accept; an
// accepted one would keep the outcome it was accepted from (failed when it names none, which the
// readers never prove).
const proofOutcome = (classic: TestsRecord): ProofOutcome => (classic.outcome === 'accepted_failing' ? classic.accepted_from ?? 'failed' : classic.outcome);

// A run of the test command (tests) or of the e2e command (e2e) that ended for the job's step on
// its iteration, with its classic record. A reuse keeps no output and no report. Its result carries
// the command's proof: the SHA-256 of the exact command, the classic times and outcome, and the
// run's binding (tree, source). Returns the result's attempt id once written; undefined after a
// logged gap. A fresh e2e run's record (E2eRecord) gives its failed spec names too, which its result
// keeps when its proof failed (commandResult); a reuse and a tests run give none.
export async function recordCommandRun(jobs: JobStore, job: Job, step: 'tests' | 'e2e', run: CommandRun, classic: TestsRecord & { failed_tests?: readonly string[] }): Promise<string | undefined> {
  const fresh = classic.reused === undefined;
  const proof: CommandProof = { command_sha256: commandSha256(classic.command), started_at: classic.started_at, ended_at: classic.ended_at, outcome: proofOutcome(classic), ...binding(run, classic) };
  return record(jobs, job, step, run.cwd, {
    iteration: job.iteration, startedAt: classic.started_at, output: fresh ? run.output : undefined, artifacts: fresh ? run.artifacts : undefined,
    ...(fresh && step === 'e2e' && run.comparison !== undefined ? { comparison: run.comparison } : {}),
  }, commandOutcome(classic), classic.ended_at, proof, step === 'e2e' && fresh ? classic.failed_tests : undefined);
}

// The one line a failed attachment logs: the job's identity, the step and a fixed sentence.
export const attachmentGapLine = (job: Pick<Job, 'workspace' | 'ticket'>, step: 'tests' | 'e2e'): string =>
  `review results: ${job.workspace}/${job.ticket}: ${step}: the published result could not be attached to the classic record; the classic outcome stands`;

// The classic record written again with the result published for it (attempt) as its attachment,
// with the binding its result holds. Never throws: a failure is logged as attachmentGapLine only.
export async function attachCommandResult(jobs: Pick<JobStore, 'writeTests'>, job: Job, step: 'tests' | 'e2e', run: CommandRun, classic: TestsRecord, attempt: string): Promise<void> {
  try {
    await jobs.writeTests(job.workspace, job.ticket, job.iteration, { ...classic, workflow_result: { attempt, ...binding(run, classic) } }, step);
  } catch { // the attachment only: the gap is logged, the classic record and outcome stand
    console.error(attachmentGapLine(job, step));
  }
}

// The tree of what the factory would commit in the job's worktree now (guard.ts worktreeTree on
// the job's base_commit), under the workspace's Git lock; undefined, never thrown, without a
// worktree or a base, when it cannot be built (logged) or is not a Git object id, and when classic
// (the classic record's tree, when known) names another.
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

// The shadow record of one merge check: each run's start and worktree (onRound, the check's
// option, in the order the runs start) with its command's output, then, once the check's end
// applies to the job, one result per run (record).
export class MergeCheckShadow {
  readonly startedAt = now();
  readonly #rounds: Array<{ cwd: string; startedAt: string; output: OutputTail }> = [];

  readonly onRound = (worktree: string): ((chunk: Buffer) => void) => {
    const round = { cwd: worktree, startedAt: now(), output: new OutputTail() };
    this.#rounds.push(round);
    return (chunk) => round.output.push(chunk);
  };

  // The results of a check that was not cancelled, on the job's iteration: one per run, its log
  // when its command printed anything; a check refused before its first run (a leftover worktree,
  // a fetch that failed) is one failed attempt without a log.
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
