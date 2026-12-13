// The execution's side of the unified review results (src/review-results.ts): one call at the end
// of each attempt of the Claude review, the gate, the last review's sessions and the simplification
// pass, with what the attempt ended with and the settings it ran under, after the classic code's own
// checks that the attempt still counts (not cancelled, the same job). Each call writes the attempt's
// result beside its classic file (src/review-result-store.ts) and never throws: a failure is logged
// as a gap, and the classic verdicts, records, transitions and counters go on as they would. And the
// writers of the user's answers over those results: the Skip of the simplification's suggestions
// (writeSkip) and the gate override of an Accept over a review stop (writeGateOverride).
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { continuationScope } from './workflow-dispatch.js';
import type { Config } from '../config.js';
import { type CodexRunSettings, GATE_REVIEWER, type GateOutcome } from '../gate.js';
import { type GateOverride, type Job, type JobStore, now, type SimplifyRecord } from '../jobs.js';
import { LAST_REVIEWER, type LastReviewOutput } from '../last-review.js';
import { SIMPLIFIER } from '../ledger.js';
import { REVIEWER, type ReviewOutcome, type StructuredOutcome } from '../review.js';
import { recordPublishedResult, recordResult, type ResultAttemptRef, type ResultSite } from '../review-result-store.js';
import { lastReviewResult, metricsOf, type ResultRole, simplifyResult, verdictResult } from '../review-results.js';
import type { SimplifyOutput, Suggestion } from '../simplify.js';

// The settings of the Claude sessions (the review, the simplification pass, the last review).
export type ClaudeSettings = Pick<Config, 'reviewModel' | 'reviewEffort'>;

const siteOf = (jobs: JobStore, job: Job): ResultSite => ({ workspace: job.workspace, ticket: job.ticket, stateDir: dirname(jobs.root), cwd: job.worktree ?? '' });
const classicFile = (jobs: JobStore, job: Job, iteration: number, name: string): string => join(jobs.iterationDir(job.workspace, job.ticket, iteration), name);

// A Claude review's attempt of the iteration; job: the job its end belongs to (#ended), undefined
// when it was cancelled or the ticket's job is another one: then nothing is recorded. role: joint in
// a joint round with the gate, else only. Returns the attempt's reference (recordPublishedResult),
// undefined when nothing was recorded.
export async function recordClaudeReview(jobs: JobStore, job: Job | undefined, iteration: number, outcome: ReviewOutcome, role: ResultRole, settings: ClaudeSettings): Promise<ResultAttemptRef | undefined> {
  if (job === undefined) {
    return undefined;
  }
  return recordPublishedResult(jobs, job, 'claude_review', iteration, outcome.startedAt, (scrub, attempt) => verdictResult('claude_review', iteration, outcome.ok ? outcome.output : undefined, REVIEWER, metricsOf({
    startedAt: outcome.startedAt, endedAt: outcome.endedAt, costUsd: outcome.ok ? outcome.costUsd : null, model: settings.reviewModel, reported: outcome.model, effort: settings.reviewEffort, role,
  }, scrub), scrub, attempt));
}

// A gate run of the iteration, as recordClaudeReview; its tokens, and the model and effort its
// settings read as it started (codexRunSettings).
export async function recordGate(jobs: JobStore, job: Job | undefined, iteration: number, outcome: GateOutcome, role: ResultRole, settings: CodexRunSettings): Promise<ResultAttemptRef | undefined> {
  if (job === undefined) {
    return undefined;
  }
  return recordPublishedResult(jobs, job, 'codex_gate', iteration, outcome.startedAt, (scrub, attempt) => verdictResult('codex_gate', iteration, outcome.ok ? outcome.output : undefined, GATE_REVIEWER, metricsOf({
    startedAt: outcome.startedAt, endedAt: outcome.endedAt, tokens: outcome.tokens, model: settings.model, effort: settings.reasoning_effort, role,
  }, scrub), scrub, attempt));
}

// A simplification pass of the iteration that ended for this job: offered, the suggestions the ledger
// guard kept (undefined when the pass failed). Returns the published attempt (recordPublishedResult),
// which the suggestions' simplify.json binds (SimplifyRecord.result_attempt); undefined when nothing
// was recorded.
export async function recordSimplify(jobs: JobStore, job: Job, iteration: number, outcome: StructuredOutcome<SimplifyOutput>, offered: readonly Suggestion[] | undefined, settings: ClaudeSettings): Promise<ResultAttemptRef | undefined> {
  return recordPublishedResult(jobs, job, 'simplify', iteration, outcome.startedAt, (scrub, attempt) => simplifyResult(iteration, outcome.ok ? offered : undefined, SIMPLIFIER, metricsOf({
    startedAt: outcome.startedAt, endedAt: outcome.endedAt, costUsd: outcome.ok ? outcome.costUsd : null, model: settings.reviewModel, reported: outcome.model, effort: settings.reviewEffort, role: 'advisory',
  }, scrub), scrub, attempt));
}

// The user's Skip of the simplification's suggestions (Accept at simplify_offered), once every check
// of MR preparation passed: the iteration's simplify.json marked skipped (suggestions saved only) and
// the simplify_chosen event with how many it skipped. record: simplify.json as the Skip read it.
// Run as a continuation's adapter (continuationScope), the record and the event carry its key; a
// replay finds the Skip recorded (the iteration's simplify.json skipped) and writes it no more, and
// appends the event only when none of that continuation is in the log (a cut between the two).
export async function writeSkip(jobs: JobStore, job: Job, record: SimplifyRecord | undefined): Promise<void> {
  const continuation = continuationScope.getStore();
  const keyed = continuation === undefined ? {} : { continuation };
  const saved = await jobs.readSimplify(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  const at = now();
  if (saved === undefined || !('suggestions' in saved) || saved.skipped_at === undefined) {
    if (record !== undefined && 'suggestions' in record) {
      await jobs.writeSimplify(job.workspace, job.ticket, job.iteration, { ...record, skipped_at: at, ...keyed });
    }
  } else if (continuation === undefined || saved.continuation !== continuation || (await hasEvent(jobs, job, 'simplify_chosen', continuation))) {
    return;
  }
  await jobs.appendEvent(job.workspace, job.ticket, {
    ts: at, iteration: job.iteration, type: 'simplify_chosen', choice: 'skip', suggestions: record !== undefined && 'suggestions' in record ? record.suggestions.length : 0, ...keyed,
  });
}

// The user's Accept over a review stop: the iteration's gate override (the findings the Accept waives,
// exactly as listed) and its gate_overridden event; once per iteration, as writeSkip (a continuation's
// key on both; a replay writes the override no more, and its event only when the log has none of it).
export async function writeGateOverride(jobs: JobStore, job: Job, override: GateOverride): Promise<void> {
  const continuation = continuationScope.getStore();
  const keyed = continuation === undefined ? {} : { continuation };
  const saved = await jobs.readGateOverride(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  if (saved === undefined) {
    await jobs.writeGateOverride(job.workspace, job.ticket, job.iteration, { ...override, ...keyed });
  } else if (continuation === undefined || saved.continuation !== continuation || (await hasEvent(jobs, job, 'gate_overridden', continuation))) {
    return;
  }
  await jobs.appendEvent(job.workspace, job.ticket, {
    ts: override.at, iteration: job.iteration, type: 'gate_overridden', code: override.code, unapplied: Array.isArray(override.unapplied) ? override.unapplied.length : 0, ...keyed,
  });
}

// Whether the job's log holds an event of the type recorded against the continuation.
export async function hasEvent(jobs: Pick<JobStore, 'eventsPath'>, job: Pick<Job, 'workspace' | 'ticket'>, type: string, continuation: string): Promise<boolean> {
  const text = await readFile(jobs.eventsPath(job.workspace, job.ticket), 'utf8').catch(() => '');
  return text.split('\n').some((line) => line.includes(`"type":"${type}"`) && line.includes(`"continuation":${JSON.stringify(continuation)}`));
}

// A simplification pass whose runner ended while it ran, recorded as failed when the job is picked up
// again (at: the time of that record). How long it ran and the model it reported are unknown.
export async function recordSimplifyInterrupted(jobs: JobStore, job: Job, iteration: number, at: string, settings: ClaudeSettings): Promise<void> {
  await recordResult(siteOf(jobs, job), 'simplify', classicFile(jobs, job, iteration, 'simplify.json'), at, (scrub, attempt) => simplifyResult(iteration, undefined, SIMPLIFIER, metricsOf({
    startedAt: at, endedAt: '', model: settings.reviewModel, effort: settings.reviewEffort, role: 'advisory',
  }, scrub), scrub, attempt));
}

// One session of the last review of the iteration (the first one too when it failed and runs once
// more), for the job it still belongs to, into that iteration's directory as it is (never made
// here); its tokens and USD as its session measured them (StructuredOutcome.usage). cancelled: a
// session launched and then cancelled (abort, reset, stop(), a newer iteration's run).
export async function recordLastReview(jobs: JobStore, job: Job, iteration: number, outcome: StructuredOutcome<LastReviewOutput>, settings: ClaudeSettings, cancelled = false): Promise<void> {
  await recordResult(siteOf(jobs, job), 'last_review', classicFile(jobs, job, iteration, 'last-review.json'), outcome.startedAt, (scrub, attempt) => lastReviewResult(iteration, outcome.ok ? outcome.output : undefined, LAST_REVIEWER, metricsOf({
    startedAt: outcome.startedAt, endedAt: outcome.endedAt, costUsd: outcome.usage?.costUsd ?? null, tokens: outcome.usage?.tokens ?? null,
    model: settings.reviewModel, reported: outcome.model, effort: settings.reviewEffort, role: 'advisory',
  }, scrub), scrub, attempt, cancelled ? 'cancelled' : undefined));
}
