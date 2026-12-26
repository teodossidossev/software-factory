// Eligibility for automatic landing. Callers filter by job state and workspace opt-in.
import { readFile } from 'node:fs/promises';
import { sitsOnPart } from '../builds-on.js';
import { claudeReviews, type Job, type JobStore, oldRun } from '../jobs.js';
import type { Workspace } from '../registry.js';
import { iterationResults } from '../review-result-store.js';
import type { ReviewResult } from '../review-results.js';
import type { DependencyRow } from '../setup.js';
import { ticketMerged } from '../setup-dependencies.js';
import { landsAfter, parseFrontMatter, readTask, type TicketRef } from '../task-file.js';
import { changeProof, commandProof } from './auto-land-evidence.js';
import { CONTINUES_REFUSAL, FULL_OID, landingId, readLanding } from './auto-land.js';
import { screenshotsUnconfirmed } from './visual-confirm.js';

export interface EligibilityPorts {
  stateDir: string;
  jobs: JobStore;
  dependencyStates(refs: TicketRef[], options: { fresh: boolean }): Promise<DependencyRow[]>;
  evidence?: (job: Job, workspace: Workspace, sha: string) => Promise<string | undefined>;
}

// An exclusion's missing field carries the proof evaluator's reason before it is formatted.
export type Eligibility =
  | { kind: 'eligible'; id: string; sha: string; readyAt: string }
  | { kind: 'excluded'; id: string | null; reason: string; missing?: string }
  | { kind: 'refused'; id: string; reason: string }
  | { kind: 'none' };

export const EXCLUSIONS = {
  handover: 'The IDE hand-over needs attention.',
  sha: 'The job has no valid prepared commit.',
  state: 'The current iteration has no matching readiness or push record.',
  handedOver: 'This branch was pushed from your IDE checkout.',
  landsAfter: 'A required earlier ticket has yet to merge.',
  buildsOn: 'The earlier part must merge and this branch must move onto the target.',
  oldRun: 'This run was made on the classic engine, which is gone.',
  screenshots: 'The screenshots differ: confirm them on the job page.',
} as const;
export const proofExclusion = (missing: string): string => `Automatic landing needs more proof: ${missing}.`;

interface StateEvent { ts: string; iteration: number; from: string | null; to: string }

async function stateEvents(jobs: JobStore, job: Job): Promise<StateEvent[]> {
  const text = await readFile(jobs.eventsPath(job.workspace, job.ticket), 'utf8').catch(() => '');
  const events: StateEvent[] = [];
  for (const line of text.split('\n')) {
    if (!line.includes('"state":{')) {
      continue;
    }
    try {
      const record = JSON.parse(line) as { ts?: unknown; iteration?: unknown; state?: { from?: unknown; to?: unknown } };
      if (typeof record.ts === 'string' && typeof record.iteration === 'number' && typeof record.state?.to === 'string') {
        events.push({ ts: record.ts, iteration: record.iteration, from: typeof record.state.from === 'string' ? record.state.from : null, to: record.state.to });
      }
    } catch { // A malformed log line cannot prove a state change.
    }
  }
  return events;
}

// Leaves job records untouched and sends no notices. Git may write objects to check the merge.
// A failed Task, dependency or landing record read can reject.
export async function landingEligibility(ports: EligibilityPorts, job: Job, workspace: Workspace): Promise<Eligibility> {
  const { jobs, stateDir } = ports;
  if (job.mr !== null && job.mr.state !== 'open') {
    return { kind: 'none' };
  }
  const sha = job.prepared_commit;
  const valid = sha !== null && FULL_OID.test(sha);
  const id = valid ? landingId({ workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, iteration: job.iteration, sha }) : null;
  const excluded = (reason: string): Eligibility => ({ kind: 'excluded', id, reason });
  // A landing record, including a finished one, suppresses new exclusions for this revision.
  if (id !== null && (await readLanding(stateDir, id)) !== undefined) {
    return { kind: 'none' };
  }
  if ((job.handover?.step ?? null) !== null) {
    return excluded(EXCLUSIONS.handover);
  }
  if (!valid || id === null) {
    return excluded(EXCLUSIONS.sha);
  }
  const events = await stateEvents(jobs, job);
  const latest = [...events].reverse().find((event) => event.to === job.state);
  if (latest === undefined || latest.iteration !== job.iteration) {
    return excluded(EXCLUSIONS.state);
  }
  if (job.state === 'pushed' && latest.from === 'handed_over') {
    return excluded(EXCLUSIONS.handedOver);
  }
  if (job.continues !== null) {
    return { kind: 'refused', id, reason: CONTINUES_REFUSAL };
  }
  // Use fresh dependency states so a cached answer cannot decide whether to land.
  const refs = landsAfter(parseFrontMatter(await readTask(workspace, job.ticket)) ?? new Map<string, string>(), job.workspace);
  if (refs.length > 0 && (await ports.dependencyStates(refs, { fresh: true })).some((row) => row.state !== 'merged')) {
    return excluded(EXCLUSIONS.landsAfter);
  }
  if (job.builds_on !== null && (sitsOnPart(job) || !(await ticketMerged(jobs, { workspace: job.workspace, ticket: job.builds_on }, workspace.workCheckout)))) {
    return excluded(EXCLUSIONS.buildsOn);
  }
  if (oldRun(job)) {
    return excluded(EXCLUSIONS.oldRun);
  }
  // Unreadable comparison results block landing even when no screenshot difference is known.
  const unconfirmed = await screenshotsUnconfirmed(jobs, job);
  if (unconfirmed !== false) {
    return unconfirmed === 'unreadable' ? { kind: 'excluded', id, reason: proofExclusion('readable screenshot evidence'), missing: 'readable screenshot evidence' } : excluded(EXCLUSIONS.screenshots);
  }
  const missing = await (ports.evidence ?? ((at: Job, where: Workspace, commit: string) => landingEvidence(jobs, at, where, commit)))(job, workspace, sha);
  if (missing !== undefined) {
    return { kind: 'excluded', id, reason: proofExclusion(missing), missing };
  }
  const lastReady = [...events].reverse().find((event) => event.to === 'ready_for_human_review');
  const pushedAt = [...events].reverse().find((event) => event.to === 'pushed');
  return { kind: 'eligible', id, sha, readyAt: lastReady?.ts ?? pushedAt?.ts ?? job.updated_at };
}

export async function landingEvidence(jobs: JobStore, job: Job, workspace: Workspace, sha: string): Promise<string | undefined> {
  const meta = await jobs.readMeta(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  const tree = meta?.commit_tree;
  if (meta === undefined || tree === undefined) {
    return 'the reviewed iteration has no recorded tree';
  }
  const change = await changeProof(workspace.workCheckout, job, meta, sha);
  if (change.missing !== undefined) {
    return change.missing;
  }
  const review = await reviewProof(jobs, job);
  if (review !== undefined) {
    return review;
  }
  for (const [check, command] of [['tests', workspace.testCommand], ['e2e', workspace.e2eCommand]] as const) {
    const missing = command === undefined ? undefined : await commandProof(jobs, job, check, tree, command, change.preparedTree);
    if (missing !== undefined) {
      return missing;
    }
  }
  return undefined;
}

async function reviewProof(jobs: JobStore, job: Job): Promise<string | undefined> {
  const { results, failed, unlisted } = await iterationResults(jobs, job.workspace, job.ticket, job.iteration);
  // An unreadable result could be the latest attempt, so older results cannot prove the review.
  if (unlisted || failed.some((entry) => entry.stem === 'review' || entry.stem === 'gate')) {
    return 'a review or gate result of the iteration cannot be read';
  }
  const latest = (stem: string): ReviewResult | undefined => results.filter((entry) => entry.stem === stem).map((entry) => entry.result).sort((a, b) => (a.attempt < b.attempt ? -1 : 1)).at(-1);
  const blocking = (result: ReviewResult): ReviewResult['findings'] => result.findings.filter((finding) => finding.severity === 'blocker' || finding.severity === 'major');
  const clean = (result: ReviewResult | undefined): boolean => result !== undefined && (result.status === 'pass' || (result.status === 'findings' && blocking(result).length === 0));
  if (claudeReviews(job) && !clean(latest('review'))) {
    return 'the Claude review of the iteration has no clean result';
  }
  // With a clean Claude review, missing gate.json counts as a skip if no gate level says it ran.
  // An unreadable gate.json or gate level blocks landing.
  const gateRecord = await jobs.readGate(job.workspace, job.ticket, job.iteration).catch(() => 'unreadable' as const);
  const level = await jobs.readGateLevel(job.workspace, job.ticket, job.iteration).catch(() => 'unreadable' as const);
  if (gateRecord === 'unreadable' || level === 'unreadable') {
    return 'the gate record of the iteration cannot be read';
  }
  if (gateRecord === undefined && claudeReviews(job)) {
    return level?.ran === true ? 'the gate ran on the iteration but left no record' : undefined;
  }
  const gate = latest('gate');
  if (clean(gate)) {
    return undefined;
  }
  // Accept waives blocking findings only. It cannot stand in for a failed or unavailable gate.
  const override = await jobs.readGateOverride(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  if (override === undefined || gate?.status !== 'findings' || blocking(gate).length === 0 || !Array.isArray(override.unapplied)) {
    return 'the gate of the iteration has no clean result';
  }
  // Prefer ledger IDs so a finding can move files without losing its waiver.
  // An explicit null on the waiver cannot match a ledger ID. A missing ID falls back to text.
  // Match the start of the saved, scrubbed problem within the finding text, on its path if given.
  const names = (finding: ReviewResult['findings'][number], item: (typeof override.unapplied)[number]): boolean => {
    if (finding.ledger_id !== undefined && item.ledger_id !== undefined) {
      return item.ledger_id === finding.ledger_id;
    }
    const problem = String(item.problem ?? '').trim().slice(0, 60);
    return problem !== '' && finding.text.includes(problem) && (finding.path === null || finding.path === String(item.path ?? ''));
  };
  const unapplied = override.unapplied;
  return blocking(gate).every((finding) => unapplied.some((item) => names(finding, item))) ? undefined : 'the gate\'s Accept does not name every finding';
}
