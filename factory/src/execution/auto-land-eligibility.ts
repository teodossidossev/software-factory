// Whether the automatic landing may take a job's current revision, read only (src/execution/auto-land.ts claims with it, the dashboard
// projects it): an open or no merge request, no landing record of the revision yet (looked up before any other check, so a revision
// a landing owns or finished never gets an exclusion or a refusal), no cut-off hand-over step, a valid prepared commit, the current
// iteration's latest state event the job's state (a push not from handed_over), no continues and no workflow canary of a workspace
// whose engine is not workflow (each refused: reported and notified by the landing), every
// lands_after ticket merged (dependencyStates, fresh), a builds_on ticket merged and this part moved off it, a workflow run's
// current paired screenshots with differences confirmed by the user (visual-confirm.ts; unreadable ones are missing proof), and the evidence
// (landingEvidence). Each check that fails says why in the user's words (an exclusion); a closed or merged merge request and an
// existing landing record say nothing. The outer filters (the job ready or pushed, its workspace opted in) are the callers'.
//
// The evidence: the iteration's recorded tree; the prepared commit's change the reviewed one (auto-land-evidence.ts changeProof); the
// review proved by the iteration's unified results (a gate's Accept waives the findings it named, by their ledger entry or their text, no other); the test and e2e commands,
// when configured, proved passed with the command configured now (auto-land-evidence.ts commandProof).
import { readFile } from 'node:fs/promises';
import { sitsOnPart } from '../builds-on.js';
import { claudeReviews, type Job, type JobStore } from '../jobs.js';
import type { Workspace } from '../registry.js';
import { iterationResults } from '../review-result-store.js';
import type { ReviewResult } from '../review-results.js';
import type { DependencyRow } from '../setup.js';
import { ticketMerged } from '../setup-dependencies.js';
import { landsAfter, parseFrontMatter, readTask, type TicketRef } from '../task-file.js';
import { readWorkspaceEngine } from '../workspace-engine.js';
import { changeProof, commandProof } from './auto-land-evidence.js';
import { CANARY_REFUSAL, CONTINUES_REFUSAL, FULL_OID, landingId, readLanding } from './auto-land.js';
import { screenshotsUnconfirmed } from './visual-confirm.js';

// What the eligibility reads: the state folder (the landing records), the job store and the dependency rule's states; evidence:
// the evaluator of the evidence (landingEvidence unless given: AutoLand gives its own evidence method).
export interface EligibilityPorts {
  stateDir: string;
  jobs: JobStore;
  dependencyStates(refs: TicketRef[], options: { fresh: boolean }): Promise<DependencyRow[]>;
  evidence?: (job: Job, workspace: Workspace, sha: string) => Promise<string | undefined>;
}

// The answer: eligible (its landing's ID, the prepared commit and the time it is sorted by), excluded (why, with the landing's ID when
// the prepared commit is valid; missing: the evaluator's own reason of a proof exclusion), refused (continues: reported and notified by the landing), or none (nothing to say).
export type Eligibility =
  | { kind: 'eligible'; id: string; sha: string; readyAt: string }
  | { kind: 'excluded'; id: string | null; reason: string; missing?: string }
  | { kind: 'refused'; id: string; reason: string }
  | { kind: 'none' };

// The exclusions' words, as the job's landing_exclusion events and the Merge request screen show them.
export const EXCLUSIONS = {
  handover: 'The IDE hand-over needs attention.',
  sha: 'The job has no valid prepared commit.',
  state: 'The current iteration has no matching readiness or push record.',
  handedOver: 'This branch was pushed from your IDE checkout.',
  landsAfter: 'A required earlier ticket has yet to merge.',
  buildsOn: 'The earlier part must merge and this branch must move onto the target.',
  screenshots: 'The screenshots differ: confirm them on the job page.',
} as const;
// The exclusion of a revision whose evidence is missing: the evaluator's reason after it.
export const proofExclusion = (missing: string): string => `Automatic landing needs more proof: ${missing}.`;

// One state event of a job's log.
interface StateEvent { ts: string; iteration: number; from: string | null; to: string }

// The state events of the job's log, in order; a line that does not parse is skipped. Read whole.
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
    } catch { // a line that is not JSON says nothing
    }
  }
  return events;
}

// Whether the automatic landing may take the job's current revision (see the top of the file). Appends nothing, notifies nothing, logs
// nothing; throws when a read it depends on fails (the Task file, the dependency states).
export async function landingEligibility(ports: EligibilityPorts, job: Job, workspace: Workspace): Promise<Eligibility> {
  const { jobs, stateDir } = ports;
  if (job.mr !== null && job.mr.state !== 'open') {
    return { kind: 'none' };
  }
  const sha = job.prepared_commit;
  const valid = sha !== null && FULL_OID.test(sha);
  const id = valid ? landingId({ workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, iteration: job.iteration, sha }) : null;
  const excluded = (reason: string): Eligibility => ({ kind: 'excluded', id, reason });
  // A revision with a landing record (owning it, or finished) is the landing's: nothing to say, whatever changed since.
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
  // A workflow canary waits while its workspace's engine is not workflow (the advisory reader: a file it cannot read is classic).
  if (job.canary_revision !== undefined && (await readWorkspaceEngine(job.workspace, stateDir)) !== 'workflow') {
    return { kind: 'refused', id, reason: CANARY_REFUSAL };
  }
  // Every ticket it lands after merged, asked now.
  const refs = landsAfter(parseFrontMatter(await readTask(workspace, job.ticket)) ?? new Map<string, string>(), job.workspace);
  if (refs.length > 0 && (await ports.dependencyStates(refs, { fresh: true })).some((row) => row.state !== 'merged')) {
    return excluded(EXCLUSIONS.landsAfter);
  }
  if (job.builds_on !== null && (sitsOnPart(job) || !(await ticketMerged(jobs, { workspace: job.workspace, ticket: job.builds_on }, workspace.workCheckout)))) {
    return excluded(EXCLUSIONS.buildsOn);
  }
  // The current iteration's paired screenshots with differences wait for the user's confirmation (visual-confirm.ts); a workflow run's only.
  const unconfirmed = job.engine === 'workflow' ? await screenshotsUnconfirmed(jobs, job) : false;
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

// Why the job's iteration lacks the evidence a landing needs, or undefined when it has it all.
export async function landingEvidence(jobs: JobStore, job: Job, workspace: Workspace, sha: string): Promise<string | undefined> {
  const meta = await jobs.readMeta(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  const tree = meta?.commit_tree;
  if (meta === undefined || tree === undefined) {
    return 'the reviewed iteration has no recorded tree';
  }
  // The prepared tree is the tree of sha, the commit the claim names and the landing pushes.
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

// The iteration's review by its unified results: the Claude review's latest result passed (or only
// nits and advice), and the gate's, when a gate record exists or the Claude review is off, the same;
// a gate's Accept (gate-override.json) waives exactly the findings it named.
async function reviewProof(jobs: JobStore, job: Job): Promise<string | undefined> {
  const { results, failed, unlisted } = await iterationResults(jobs, job.workspace, job.ticket, job.iteration);
  // A result that cannot be read could be the latest attempt: nothing older stands in for it.
  if (unlisted || failed.some((entry) => entry.stem === 'review' || entry.stem === 'gate')) {
    return 'a review or gate result of the iteration cannot be read';
  }
  const latest = (stem: string): ReviewResult | undefined => results.filter((entry) => entry.stem === stem).map((entry) => entry.result).sort((a, b) => (a.attempt < b.attempt ? -1 : 1)).at(-1);
  const blocking = (result: ReviewResult): ReviewResult['findings'] => result.findings.filter((finding) => finding.severity === 'blocker' || finding.severity === 'major');
  const clean = (result: ReviewResult | undefined): boolean => result !== undefined && (result.status === 'pass' || (result.status === 'findings' && blocking(result).length === 0));
  if (claudeReviews(job) && !clean(latest('review'))) {
    return 'the Claude review of the iteration has no clean result';
  }
  // No gate.json passes only as a recorded skip: no gate level (the gate off) or one that did not run; an unreadable gate.json or level never does.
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
  // Only a findings result with blocking findings can be waived: a failed, unavailable or empty one stays with the user.
  const override = await jobs.readGateOverride(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  if (override === undefined || gate?.status !== 'findings' || blocking(gate).length === 0 || !Array.isArray(override.unapplied)) {
    return 'the gate of the iteration has no clean result';
  }
  // A finding that reopens a ledger entry is named by that entry alone, wherever either places it: an
  // item of another entry, or of none (null), never names it. Without an entry, or for an item
  // written without ledger_id: a finding's text is its item's problem, then "Expected: ..."
  // (scrubbed), and an item names it by its problem's start, on the same path when the finding has one.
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
