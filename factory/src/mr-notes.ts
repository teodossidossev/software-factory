// Build notes for the Merge request screen. Keep them out of the commit and MR text.
import { claudeReviews, type Job, type JobStore } from './jobs.js';
import { type LedgerEntry, type LedgerStop, notFixed, notFixedLine } from './ledger.js';
import { itemLine, oneLine, type ReviewItem, uniqueNits } from './review.js';
import { ACCEPTED_HEADING, FINDINGS_HEADING, NITS_HEADING, SIMPLIFY_HEADING } from './rules.js';
import { type Suggestion, suggestionLine } from './simplify.js';

const LEDGER_STOPS: readonly string[] = ['review_churn', 'review_disputed'] satisfies LedgerStop[];

export type NotesStore = Pick<JobStore, 'readReview' | 'readGate' | 'readLedger' | 'readGateOverride' | 'readSimplify'>;

export async function mrNotes(jobs: NotesStore, job: Job): Promise<string> {
  const ledger = await jobs.readLedger(job.workspace, job.ticket);
  const sections: Array<[string, string[]]> = [
    [NITS_HEADING, (await nitsAtClean(jobs, job)).map((item) => `- ${itemLine(item)}`)],
    [SIMPLIFY_HEADING, (await skippedSuggestions(jobs, job)).map((item) => `- ${suggestionLine(item)}`)],
    [FINDINGS_HEADING, notFixed(ledger).map(notFixedLine)],
    [ACCEPTED_HEADING, await acceptedLines(jobs, job, ledger)],
  ];
  return sections.filter(([, lines]) => lines.length > 0).map(([heading, lines]) => [heading, ...lines].join('\n')).join('\n\n');
}

async function nitsAtClean(jobs: NotesStore, job: Job): Promise<ReviewItem[]> {
  const { workspace, ticket, iteration } = job;
  const records = [claudeReviews(job) ? await jobs.readReview(workspace, ticket, iteration) : undefined, await jobs.readGate(workspace, ticket, iteration)];
  return uniqueNits(records.flatMap((record) => (record !== undefined && 'items' in record ? [record] : [])));
}

// The newest simplify record supersedes older skipped suggestions.
async function skippedSuggestions(jobs: NotesStore, job: Job): Promise<Suggestion[]> {
  for (let number = job.iteration; number >= 1; number -= 1) {
    const record = await jobs.readSimplify(job.workspace, job.ticket, number);
    if (record !== undefined) {
      return 'suggestions' in record && record.skipped_at !== undefined ? record.suggestions : [];
    }
  }
  return [];
}

// List an override with Claude review enabled only when the Fix round limit was accepted.
async function acceptedLines(jobs: NotesStore, job: Job, ledger: LedgerEntry[]): Promise<string[]> {
  const override = await jobs.readGateOverride(job.workspace, job.ticket, job.iteration);
  if (override === undefined || (claudeReviews(job) && override.code !== 'iteration_limit')) {
    return [];
  }
  const lines = [`- The user accepted iteration ${job.iteration} over ${override.code}.`];
  if (!claudeReviews(job) && (override.code === 'gate_failed' || override.code === 'gate_budget')) {
    lines.push(`- No reviewer passed iteration ${job.iteration}.`);
  }
  if (typeof override.unapplied === 'string') {
    return [...lines, `- The gate failed: ${oneLine(override.unapplied)}`];
  }
  const listed = new Set(notFixed(ledger).map((entry) => entry.id));
  // After a ledger stop, the iteration's nits are already listed under Nits not applied.
  const nitsListed = LEDGER_STOPS.includes(override.code);
  const unapplied = override.unapplied.filter((item) => (item.id === undefined ? !(nitsListed && item.severity === 'nit') : !listed.has(item.id)));
  return [...lines, ...unapplied.map((item) => `- ${item.id !== undefined ? `${item.id} ` : ''}${itemLine(item)}`)];
}
