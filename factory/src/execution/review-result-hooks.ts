// The execution's side of the unified review results (src/review-results.ts): one call at the end
// of each attempt of the Claude review, the gate, the last review's sessions, a workspace's own step
// and the simplification pass, with what the attempt ended with and the settings it ran under, after the classic code's own
// checks that the attempt still counts (not cancelled, the same job). Each call writes the attempt's
// result beside its classic file (src/review-result-store.ts) and never throws: a failure is logged
// as a gap, and the classic verdicts, records, transitions and counters go on as they would. And the
// writers of the user's answers over those results: the Skip of the simplification's suggestions
// (writeSkip) and the gate override of an Accept over a review stop (writeGateOverride).
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { continuationScope } from './workflow-dispatch.js';
import { digestOf, journaled, journaledEvent, journalOf, savedEffect, scrubTexts } from './continuation-journal.js';
import { FactoryError } from '../errors.js';
import type { Config } from '../config.js';
import { type CodexRunSettings, GATE_REVIEWER, type GateOutcome } from '../gate.js';
import { type GateOverride, type GateRecord, type Job, type JobStore, now, type ReviewRecord, type SimplifyRecord } from '../jobs.js';
import { withoutEmptyReasons } from '../review-delta.js';
import { LAST_REVIEWER, type LastReviewOutput } from '../last-review.js';
import { type LedgerEntry, SIMPLIFIER } from '../ledger.js';
import { ownStepResult } from '../own-step-result.js';
import { type RecordedSkills, REVIEWER, type ReviewOutcome, type ReviewOutput, type StructuredOutcome, type Verdict } from '../review.js';
import { readReviewerResult, recordPublishedResult, recordResult, type ResultAttemptRef, type ResultSite } from '../review-result-store.js';
import { lastReviewResult, metricsOf, type ResultRole, simplifyResult, verdictResult } from '../review-results.js';
import type { SimplifyOutput, Suggestion } from '../simplify.js';
import type { EventRecord } from '../job-events.js';
import type { TestsRecord } from '../test-command.js';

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
// settings read as it started (codexRunSettings). ledger: the ledger the run was given; a finding
// whose item reopens one of its entries keeps that entry's id (ledger_id).
export async function recordGate(jobs: JobStore, job: Job | undefined, iteration: number, outcome: GateOutcome, role: ResultRole, settings: CodexRunSettings, ledger: readonly LedgerEntry[] = []): Promise<ResultAttemptRef | undefined> {
  if (job === undefined) {
    return undefined;
  }
  return recordPublishedResult(jobs, job, 'codex_gate', iteration, outcome.startedAt, (scrub, attempt) => {
    const made = verdictResult('codex_gate', iteration, outcome.ok ? outcome.output : undefined, GATE_REVIEWER, metricsOf({
      startedAt: outcome.startedAt, endedAt: outcome.endedAt, tokens: outcome.tokens, model: settings.model, effort: settings.reasoning_effort, role,
    }, scrub), scrub, attempt);
    // verdictResult gives one finding per item, in the items' order.
    const items = outcome.ok ? outcome.output.items : [];
    return { ...made, findings: made.findings.map((finding, index) => {
      const entry = ledger.find((each) => each.id === items[index]?.reopens?.trim());
      return entry === undefined ? finding : { ...finding, ledger_id: entry.id };
    }) };
  });
}

// The verdict a review's event records: the reviewer's own and, when the factory's checks change it, the effective one.
type VerdictOf = (job: Job, output: ReviewOutput) => Promise<{ verdict: Verdict; effective?: Verdict }>;

// A Claude review's end published for the job it belongs to (ReviewsPart's #reviewed, after its
// result): review.json, with the review method's record and the attempt's reference, and its event
// (review, or review_failed), ignored when the job no longer awaits review of the iteration.
export async function publishReviewEnd(jobs: JobStore, job: Job, iteration: number, outcome: ReviewOutcome, method: RecordedSkills, ref: ResultAttemptRef | undefined, verdictOf: (output: ReviewOutput) => ReturnType<VerdictOf>): Promise<void> {
  const ignored = job.state === 'awaiting_review' && job.iteration === iteration ? {} : { ignored: true as const };
  const attempt = ref === undefined ? {} : { result_attempt: ref };
  const record: ReviewRecord = outcome.ok
    ? { reviewer: REVIEWER, ...withoutEmptyReasons(outcome.output), cost_usd: outcome.costUsd, started_at: outcome.startedAt, ended_at: outcome.endedAt, ...method, ...attempt }
    : { reviewer: REVIEWER, error: outcome.message, ...method, ...attempt };
  await jobs.writeReview(job.workspace, job.ticket, iteration, record);
  await jobs.appendEvent(job.workspace, job.ticket, outcome.ok
    ? { ts: now(), iteration, type: 'review', reviewer: REVIEWER, ...(await verdictOf(outcome.output)), items: outcome.output.items.length, ...ignored }
    : { ts: now(), iteration, type: 'review_failed', reviewer: REVIEWER, error: outcome.message, ...ignored });
}

// A gate run's end published for the job it belongs to (ReviewsPart's #gated, after its result): its
// tokens counted for the job, gate.json (the settings it started with, its tokens, times, the
// attempt's reference and the review method's record) and its event (naming a skill it omitted),
// ignored when the job no longer awaits review of the iteration.
export async function publishGateEnd(jobs: JobStore, read: Job, iteration: number, outcome: GateOutcome, method: RecordedSkills, settings: CodexRunSettings, ref: ResultAttemptRef | undefined, verdictOf: VerdictOf): Promise<void> {
  const current = read.state === 'awaiting_review' && read.iteration === iteration;
  let job = read;
  const used = outcome.tokens.input + outcome.tokens.output;
  if (used > 0) {
    job = { ...job, gate_tokens: job.gate_tokens + used };
    await jobs.write(job);
  }
  const ignored = current ? {} : { ignored: true as const };
  const run = { started_at: outcome.startedAt, ended_at: outcome.endedAt, ...(ref === undefined ? {} : { result_attempt: ref }) };
  const record: GateRecord = outcome.ok
    ? { reviewer: GATE_REVIEWER, ...withoutEmptyReasons(outcome.output), ...settings, tokens: outcome.tokens, ...run, ...method }
    : { reviewer: GATE_REVIEWER, error: outcome.message, ...settings, tokens: outcome.tokens, ...run, ...method };
  await jobs.writeGate(job.workspace, job.ticket, iteration, record);
  const omitted = method.skills_omitted !== undefined && method.skills_omitted.length > 0 ? { skills_omitted: method.skills_omitted } : {};
  await jobs.appendEvent(job.workspace, job.ticket, outcome.ok
    ? { ts: now(), iteration, type: 'review', reviewer: GATE_REVIEWER, ...(await verdictOf(job, outcome.output)), items: outcome.output.items.length, ...ignored, ...omitted }
    : { ts: now(), iteration, type: 'review_failed', reviewer: GATE_REVIEWER, error: outcome.message, ...ignored });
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
// In a continuation's journal (src/execution/continuation-journal.ts) both are its effects: skip <iteration>
// (the skipped_at and the digest of the suggestions it skips, which must still be those saved) and
// event simplify_chosen.
export async function writeSkip(jobs: JobStore, job: Job, record: SimplifyRecord | undefined): Promise<void> {
  const journal = journalOf(job);
  if (journal !== undefined && record !== undefined && 'suggestions' in record) {
    const iteration = job.iteration;
    const saved = await journaled(job, 'skip', String(iteration), () => ({ source_iteration: iteration, skipped_at: now(), suggestions_sha256: digestOf(record.suggestions)! }),
      async (input) => (await jobs.readSimplify(job.workspace, job.ticket, input.source_iteration).catch(() => undefined) as { skipped_at?: string } | undefined)?.skipped_at === input.skipped_at,
      async (input) => {
        const current = await jobs.readSimplify(job.workspace, job.ticket, input.source_iteration);
        if (current === undefined || !('suggestions' in current) || digestOf(current.suggestions) !== input.suggestions_sha256) {
          throw new FactoryError('invalid_state', 'The saved suggestions changed since the Skip was recorded.');
        }
        await jobs.writeSimplify(job.workspace, job.ticket, input.source_iteration, { ...current, skipped_at: input.skipped_at, continuation: journal.key });
      });
    await journaledEvent(jobs, job, 'simplify_chosen', () => ({ ts: saved.skipped_at, iteration, type: 'simplify_chosen', choice: 'skip', suggestions: record.suggestions.length, continuation: journal.key }));
    return;
  }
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

// The unapplied items of an override, each with the ledger entry it stands for (ledger_id, null for
// none): a ledger-backed item its own id, an item copied from the stopped verdict (gate) the one its
// finding holds in the verdict's linked result. A copy may be redacted, reordered or one of a part of
// the verdict's items, so it is found by its content, redacted alike; equal items reopen the same
// entry. A linked result that is missing, unreadable or of other items gives none. A failed gate's
// error stays a string.
async function withLedgerIds(jobs: JobStore, job: Job, listed: GateOverride['unapplied'], gate: GateRecord | undefined): Promise<GateOverride['unapplied']> {
  const unapplied = scrubTexts(job, listed);
  if (!Array.isArray(unapplied)) {
    return unapplied;
  }
  const verdict = gate !== undefined && 'verdict' in gate ? gate : undefined;
  const result = verdict?.result_attempt === undefined ? undefined : await readReviewerResult(jobs, job, 'codex_gate', job.iteration, verdict.result_attempt);
  const digests = (verdict?.items ?? []).map((item) => digestOf(scrubTexts(job, item)));
  const findings = result?.findings.length === digests.length ? result.findings : [];
  return unapplied.map((item) => ({ ...item, ledger_id: item.id ?? findings[digests.indexOf(digestOf(item))]?.ledger_id ?? null }));
}

// The user's Accept over a review stop: the iteration's gate override (the findings the Accept waives,
// as listed, each with its ledger entry: withLedgerIds) and its gate_overridden event; once per
// iteration, as writeSkip (a continuation's key on both; a replay writes the override no more, and its
// event only when the log has none of it). gate: the verdict the job stopped with. In a continuation's
// journal: gate_override <iteration> (the exact override, its text redacted) and event gate_overridden.
export async function writeGateOverride(jobs: JobStore, job: Job, override: GateOverride, gate?: GateRecord): Promise<void> {
  const journal = journalOf(job);
  if (journal !== undefined) {
    const iteration = job.iteration;
    const fresh = async (): Promise<GateOverride> => ({ at: override.at, code: override.code, unapplied: await withLedgerIds(jobs, job, override.unapplied, gate) });
    const saved = await journaled(job, 'gate_override', String(iteration), async () => ({ source_iteration: iteration, override: await fresh() }),
      async (input) => (await jobs.readGateOverride(job.workspace, job.ticket, input.source_iteration).catch(() => undefined))?.continuation === journal.key,
      (input) => jobs.writeGateOverride(job.workspace, job.ticket, input.source_iteration, { ...input.override, continuation: journal.key }));
    const unapplied = saved.override.unapplied;
    await journaledEvent(jobs, job, 'gate_overridden', () => ({ ts: saved.override.at, iteration, type: 'gate_overridden', code: saved.override.code, unapplied: Array.isArray(unapplied) ? unapplied.length : 0, continuation: journal.key }));
    return;
  }
  const continuation = continuationScope.getStore();
  const keyed = continuation === undefined ? {} : { continuation };
  const saved = await jobs.readGateOverride(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  if (saved === undefined) {
    await jobs.writeGateOverride(job.workspace, job.ticket, job.iteration, { ...override, unapplied: await withLedgerIds(jobs, job, override.unapplied, gate), ...keyed });
  } else if (continuation === undefined || saved.continuation !== continuation || (await hasEvent(jobs, job, 'gate_overridden', continuation))) {
    return;
  }
  await jobs.appendEvent(job.workspace, job.ticket, {
    ts: override.at, iteration: job.iteration, type: 'gate_overridden', code: override.code, unapplied: Array.isArray(override.unapplied) ? override.unapplied.length : 0, ...keyed,
  });
}

// The user's Accept over a failed or unavailable check (kind tests or e2e), once every check of MR
// preparation passed: the iteration's record accepted_failing (accepted_at, accepted_from, the run's
// proof and payload kept) and its event (eventOf). In a continuation's journal: check_waiver <kind>
// (the original record's digest, accepted_at, accepted_from; a record no longer the original refuses
// the write) and event <kind>.
export async function writeCheckWaiver(jobs: JobStore, job: Job, kind: 'tests' | 'e2e', record: TestsRecord, from: TestsRecord['outcome'], eventOf: (at: string, waived: TestsRecord) => EventRecord): Promise<void> {
  const iteration = job.iteration;
  const waived = (at: string, accepted: 'failed' | 'unavailable'): TestsRecord => ({ ...record, outcome: 'accepted_failing', accepted_at: at, accepted_from: accepted });
  const saved = await journaled(job, 'check_waiver', kind, () => ({ original_sha256: digestOf(record)!, accepted_at: now(), accepted_from: from as 'failed' | 'unavailable' }),
    async (input) => (await jobs.readTests(job.workspace, job.ticket, iteration, kind).catch(() => undefined))?.accepted_at === input.accepted_at,
    async (input) => {
      if (journalOf(job) !== undefined && digestOf(await jobs.readTests(job.workspace, job.ticket, iteration, kind)) !== input.original_sha256) {
        throw new FactoryError('invalid_state', 'The check\'s record changed since its Accept was recorded.');
      }
      await jobs.writeTests(job.workspace, job.ticket, iteration, waived(input.accepted_at, input.accepted_from), kind);
    });
  await journaledEvent(jobs, job, kind, () => eventOf(saved.accepted_at, waived(saved.accepted_at, saved.accepted_from)));
}

// The waiver a journaled Accept saved for the check: what its replay stands on, the record it waived
// being written already; undefined outside a journal or before the waiver was recorded.
export async function savedWaiver(job: Job, kind: 'tests' | 'e2e'): Promise<{ accepted_from: 'failed' | 'unavailable' } | undefined> {
  const scope = journalOf(job);
  return scope === undefined ? undefined : (await savedEffect<{ accepted_from: 'failed' | 'unavailable' }>(scope, 'check_waiver', kind))?.input;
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
// session launched and then cancelled (abort, reset, stop(), a newer iteration's run). Returns the
// publication that won its name (recordPublishedResult), undefined after a gap (logged).
export async function recordLastReview(jobs: JobStore, job: Job, iteration: number, outcome: StructuredOutcome<LastReviewOutput>, settings: ClaudeSettings, cancelled = false): Promise<ResultAttemptRef | undefined> {
  return recordPublishedResult(jobs, job, 'last_review', iteration, outcome.startedAt, (scrub, attempt) => lastReviewResult(iteration, outcome.ok ? outcome.output : undefined, LAST_REVIEWER, metricsOf({
    startedAt: outcome.startedAt, endedAt: outcome.endedAt, costUsd: outcome.usage?.costUsd ?? null, tokens: outcome.usage?.tokens ?? null,
    model: settings.reviewModel, reported: outcome.model, effort: settings.reviewEffort, role: 'advisory',
  }, scrub), scrub, attempt, cancelled ? 'cancelled' : undefined));
}

// One session of the workspace's own step stepId that read the iteration, as recordLastReview; fix:
// the step's changes go to a Fix (ownStepResult); settings: what the session ran with.
export async function recordOwnStep(jobs: JobStore, job: Job, iteration: number, stepId: string, outcome: StructuredOutcome<LastReviewOutput>, fix: boolean, settings: ClaudeSettings, cancelled = false): Promise<ResultAttemptRef | undefined> {
  return recordPublishedResult(jobs, job, 'skill', iteration, outcome.startedAt, (scrub, attempt) => ownStepResult(iteration, stepId, outcome.ok ? outcome.output : undefined, fix, metricsOf({
    startedAt: outcome.startedAt, endedAt: outcome.endedAt, costUsd: outcome.usage?.costUsd ?? null, tokens: outcome.usage?.tokens ?? null,
    model: settings.reviewModel, reported: outcome.model, effort: settings.reviewEffort, role: 'advisory',
  }, scrub), scrub, attempt, cancelled ? 'cancelled' : undefined));
}
