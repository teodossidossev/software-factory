// Review result publication and continuation effects for Skip and Accept.
// A failed result publication logs a gap so verdict recording can proceed.
// Publish the result before the verdict that cites it so the reference has a target.
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { continuationScope } from './workflow-dispatch.js';
import { digestOf, journaled, journaledEvent, journalOf, savedEffect, scrubTexts } from './continuation-journal.js';
import { FactoryError } from '../errors.js';
import type { Config } from '../config.js';
import { type CodexRunSettings, GATE_REVIEWER, type GateOutcome } from '../gate.js';
import { type GateOverride, type GateRecord, type Job, type JobStore, now, type ReviewRecord, type SimplifyRecord } from '../jobs.js';
import { withoutEmptyReasons } from '../review-delta.js';
import { LAST_REVIEWER, lastReviewComments, type LastReviewOutput } from '../last-review.js';
import { type LedgerEntry, SIMPLIFIER } from '../ledger.js';
import { type CollectedOwnFile, publishOwnFiles } from '../own-files.js';
import { changesRequested, endField, judgementError, leftText, type OwnFindings, type OwnStepOutcome, ownStepResult } from '../own-step-result.js';
import { type RecordedSkills, REVIEWER, type ReviewOutcome, type ReviewOutput, type StructuredOutcome, type Verdict } from '../review.js';
import { readReviewerResult, recordLaunchedResult, recordPublishedResult, recordResult, type ResultAttemptRef, type ResultSite } from '../review-result-store.js';
import { bySignal, lastReviewResult, metricsOf, parseResult, type ResultMetrics, type ResultRole, type ReviewResult, safeText, type Scrub, simplifyResult, verdictResult } from '../review-results.js';
import type { SimplifyOutput, Suggestion } from '../simplify.js';
import type { EventRecord } from '../job-events.js';
import type { TestsRecord } from '../test-command.js';
import { sessionEndFits } from './workflow-gate-reads.js';

export type ClaudeSettings = Pick<Config, 'reviewModel' | 'reviewEffort'>;

const siteOf = (jobs: JobStore, job: Job): ResultSite => ({ workspace: job.workspace, ticket: job.ticket, stateDir: dirname(jobs.root), cwd: job.worktree ?? '' });
const classicFile = (jobs: JobStore, job: Job, iteration: number, name: string): string => join(jobs.iterationDir(job.workspace, job.ticket, iteration), name);

// An undefined job means the attempt was cancelled or belongs to a replaced run.
export async function recordClaudeReview(jobs: JobStore, job: Job | undefined, iteration: number, outcome: ReviewOutcome, role: ResultRole, settings: ClaudeSettings): Promise<ResultAttemptRef | undefined> {
  if (job === undefined) {
    return undefined;
  }
  return recordPublishedResult(jobs, job, 'claude_review', iteration, outcome.startedAt, (scrub, attempt) => verdictResult('claude_review', iteration, outcome.ok ? outcome.output : undefined, REVIEWER, metricsOf({
    startedAt: outcome.startedAt, endedAt: outcome.endedAt, costUsd: outcome.ok ? outcome.costUsd : null, model: settings.reviewModel, reported: outcome.model, effort: settings.reviewEffort, role,
  }, scrub), scrub, attempt));
}

// Pass the ledger the gate saw so reopened findings cite the right entry.
export async function recordGate(jobs: JobStore, job: Job | undefined, iteration: number, outcome: GateOutcome, role: ResultRole, settings: CodexRunSettings, ledger: readonly LedgerEntry[] = []): Promise<ResultAttemptRef | undefined> {
  if (job === undefined) {
    return undefined;
  }
  return recordPublishedResult(jobs, job, 'codex_gate', iteration, outcome.startedAt, (scrub, attempt) => {
    const made = verdictResult('codex_gate', iteration, outcome.ok ? outcome.output : undefined, GATE_REVIEWER, metricsOf({
      startedAt: outcome.startedAt, endedAt: outcome.endedAt, tokens: outcome.tokens, model: settings.model, effort: settings.reasoning_effort, role,
    }, scrub), scrub, attempt);
    // Match items by index because verdictResult preserves their order.
    const items = outcome.ok ? outcome.output.items : [];
    return { ...made, findings: made.findings.map((finding, index) => {
      const entry = ledger.find((each) => each.id === items[index]?.reopens?.trim());
      return entry === undefined ? finding : { ...finding, ledger_id: entry.id };
    }) };
  });
}

type VerdictOf = (job: Job, output: ReviewOutput) => Promise<{ verdict: Verdict; effective?: Verdict }>;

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

// Pass only suggestions the ledger guard kept.
export async function recordSimplify(jobs: JobStore, job: Job, iteration: number, outcome: StructuredOutcome<SimplifyOutput>, offered: readonly Suggestion[] | undefined, settings: ClaudeSettings): Promise<ResultAttemptRef | undefined> {
  return recordPublishedResult(jobs, job, 'simplify', iteration, outcome.startedAt, (scrub, attempt) => simplifyResult(iteration, outcome.ok ? offered : undefined, SIMPLIFIER, metricsOf({
    startedAt: outcome.startedAt, endedAt: outcome.endedAt, costUsd: outcome.ok ? outcome.costUsd : null, model: settings.reviewModel, reported: outcome.model, effort: settings.reviewEffort, role: 'advisory',
  }, scrub), scrub, attempt));
}

// Call after MR preparation checks pass. Replay can append the event if interrupted
// after writing simplify.json. The journal binds the Skip to the saved suggestions.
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

// Compare equally redacted item text because an override can reorder or omit verdict items.
// Use the linked findings only when their count matches the verdict.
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

// Write the override before its event so replay can finish a partial write.
// Pass the verdict the job stopped on to recover linked ledger IDs.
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

// Call after MR preparation checks pass to waive a failed or unavailable check. The journal
// binds the waiver to the original check record so replay cannot waive a different run.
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

// A saved waiver can exist before its check record was written.
export async function savedWaiver(job: Job, kind: 'tests' | 'e2e'): Promise<{ accepted_from: 'failed' | 'unavailable' } | undefined> {
  const scope = journalOf(job);
  return scope === undefined ? undefined : (await savedEffect<{ accepted_from: 'failed' | 'unavailable' }>(scope, 'check_waiver', kind))?.input;
}

export async function hasEvent(jobs: Pick<JobStore, 'eventsPath'>, job: Pick<Job, 'workspace' | 'ticket'>, type: string, continuation: string): Promise<boolean> {
  const text = await readFile(jobs.eventsPath(job.workspace, job.ticket), 'utf8').catch(() => '');
  return text.split('\n').some((line) => line.includes(`"type":"${type}"`) && line.includes(`"continuation":${JSON.stringify(continuation)}`));
}

// Use the pickup time because the interrupted attempt's duration is unknown.
export async function recordSimplifyInterrupted(jobs: JobStore, job: Job, iteration: number, at: string, settings: ClaudeSettings): Promise<void> {
  await recordResult(siteOf(jobs, job), 'simplify', classicFile(jobs, job, iteration, 'simplify.json'), at, (scrub, attempt) => simplifyResult(iteration, undefined, SIMPLIFIER, metricsOf({
    startedAt: at, endedAt: '', model: settings.reviewModel, effort: settings.reviewEffort, role: 'advisory',
  }, scrub), scrub, attempt));
}

// Record each session separately, including a failed session that gets retried.
export async function recordLastReview(jobs: JobStore, job: Job, iteration: number, outcome: StructuredOutcome<LastReviewOutput>, settings: ClaudeSettings, cancelled = false): Promise<ResultAttemptRef | undefined> {
  return recordPublishedResult(jobs, job, 'last_review', iteration, outcome.startedAt, (scrub, attempt) => lastReviewResult(iteration, outcome.ok ? outcome.output : undefined, LAST_REVIEWER, metricsOf({
    startedAt: outcome.startedAt, endedAt: outcome.endedAt, costUsd: outcome.usage?.costUsd ?? null, tokens: outcome.usage?.tokens ?? null,
    model: settings.reviewModel, reported: outcome.model, effort: settings.reviewEffort, role: 'advisory',
  }, scrub), scrub, attempt, cancelled ? 'cancelled' : undefined));
}

// The visit of the step that launched the session, the session's ID chosen before the launch, and
// whether the workflow may follow what it says. Where the step names files, they stand here with the
// ones that were written.
export interface OwnStepLaunch {
  visit: string;
  session: string;
  routable: boolean;
  declared?: readonly string[];
  collected?: readonly CollectedOwnFile[];
}

// With a launch, the result keeps the session's ID and what recovery needs without the event log.
export async function recordOwnStep(jobs: JobStore, job: Job, iteration: number, stepId: string, outcome: OwnStepOutcome, mode: OwnFindings, settings: ClaudeSettings, cancelled = false, launch?: OwnStepLaunch): Promise<ResultAttemptRef | undefined> {
  const session = outcome.command === undefined && outcome.answer === undefined;
  const { codex } = outcome;
  const measured = (scrub: Scrub): ResultMetrics => ({
    ...metricsOf({
      startedAt: outcome.startedAt, endedAt: outcome.endedAt, role: 'advisory',
      // A command and a person's answer have no model and are free. A null cost would make the job's
      // unknown. That of a reading by Codex does not, because its metrics name the reader.
      ...(!session ? { costUsd: 0 } : codex !== undefined ? { costUsd: null, ...codex }
        : { costUsd: outcome.usage?.costUsd ?? null, tokens: outcome.usage?.tokens ?? null, model: settings.reviewModel, reported: outcome.model, effort: settings.reviewEffort }),
    }, scrub),
    ...(codex === undefined ? {} : { executor: 'codex' as const }),
  });
  const make = (scrub: Scrub, attempt: string): ReviewResult =>
    ownStepResult(iteration, stepId, outcome.ok ? outcome.output : undefined, mode, measured(scrub), scrub, attempt, cancelled ? 'cancelled' : undefined);
  if (launch === undefined) {
    if (!session || mode === 'fail') {
      throw new Error('A command, an answer or a judgement needs its launch: only with one is its end saved.');
    }
    return recordPublishedResult(jobs, job, 'skill', iteration, outcome.startedAt, make);
  }
  return recordLaunchedResult(jobs, job, iteration, launch.session, async (scrub, attempt, dir) => {
    // An answer that asks for changes keeps its files too.
    const collected = outcome.ok && (session || outcome.command?.exitCode === 0) && launch.routable && !cancelled ? launch.collected : undefined;
    const files = collected === undefined ? undefined : await publishOwnFiles(dir, attempt, collected);
    // Redact before the cut, which could leave part of a secret visible.
    const kept = outcome.ok ? lastReviewComments({ ...outcome.output, summary: leftText(outcome, scrub) }) : undefined;
    // An answer that was cut off judges nothing.
    const requested = changesRequested(mode, outcome.ok && !cancelled ? outcome.output : undefined);
    const result: ReviewResult = { ...make(scrub, attempt), own: {
      workflow_attempt: launch.visit, started_at: outcome.startedAt, ended_at: outcome.endedAt, summary: kept?.summary ?? leftText(outcome, scrub),
      error: !outcome.ok ? safeText(outcome.message, scrub) : requested === 0 ? null : judgementError(requested), ...(requested === 0 ? {} : { changes_requested: requested }),
      left_out: kept?.dropped ?? 0, ...(files === undefined ? {} : { files }), routable: launch.routable, ...endField(outcome),
    } };
    // Nobody could read back an end that contradicts itself, so it is a gap like one that was not saved.
    const code = outcome.command?.exitCode;
    if (!session && (parseResult(result) === undefined || (code !== undefined && bySignal(code)) || (code === 0 && !outcome.ok && launch.declared === undefined))) {
      throw new Error('The end of this command or this answer contradicts itself.');
    }
    // The same holds for a session whose files are not the ones that its step names, or that has some
    // where its step names none.
    if (session && (parseResult(result) === undefined || !sessionEndFits({ files: launch.declared, findings: mode }, result.own))) {
      throw new Error('The end of this session contradicts itself, or its files are not the ones that its step names.');
    }
    return result;
  });
}
