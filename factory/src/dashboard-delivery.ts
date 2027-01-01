// Delivery evidence and landing progress for live and archived runs.
// The landing screen polls detail. Only check eligibility for opted-in ready or pushed jobs
// without an owning landing or active recovery.
import { readdir } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { landingEligibility } from './execution/auto-land-eligibility.js';
import { changeProof, commandProved } from './execution/auto-land-evidence.js';
import { type LandingRecord, landingId, LANDED_CODE, type listLandings, OWNING_STATUSES } from './execution/auto-land.js';
import type { DashboardSetup } from './dashboard.js';
import type { Job, JobState, JobStore } from './jobs.js';
import { mergeTime } from './merge-time.js';
import { deliveryEvidence } from './ready-to-test.js';
import type { Workspace } from './registry.js';
import { commandClassic, readCommandAttempt } from './review-result-store.js';
import { ATTEMPT_ID, commandSha256, type ReviewResult } from './review-results.js';
import { evidenceBytes } from './result-evidence.js';

export type CheckProof = 'passed' | 'accepted_failure' | 'missing' | 'not_required';

export interface LandingStep {
  label: string;
  state: 'done' | 'current' | 'waiting' | 'failed';
  detail: string | null;
}

// On reuse, test_passed_at comes from the original pass.
// It is null when no pass is proved, including when a failure was accepted.
export interface DeliveryView {
  auto_land: boolean;
  update_pending: boolean;
  // True only when the view has steps and the log shows a merge that the factory did not make.
  merged_outside_factory: boolean;
  mode: 'manual' | 'automatic';
  reason: string | null;
  test_passed_at: string | null;
  conflict_files: string[];
  steps: LandingStep[];
  evidence: { tests: CheckProof; e2e: CheckProof };
}

export type DeliverySetup = Pick<DashboardSetup, 'deliveryWorkspace' | 'dependencyStates'>;
type Listed = Awaited<ReturnType<typeof listLandings>>;

// JobStore.archive uses <ticket>.<YYYYMMDDTHHMMSSZ>.
const ARCHIVED_STAMP = /^\d{8}T\d{6}Z$/u;
export const archivedRunDir = (name: string, ticket: string): boolean => name.startsWith(`${ticket}.`) && ARCHIVED_STAMP.test(name.slice(ticket.length + 1));

const FULL_OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/u;
// Show the update step for a saved landing that started an update and lacks the landed result.
const withUpdate = (record: LandingRecord | undefined): boolean => record !== undefined && record.update_started_at !== null && record.result?.code !== LANDED_CODE;
const UPDATED_CODES: readonly string[] = ['updated', 'up_to_date'];
const UPDATE_FAILED_CODES: readonly string[] = ['update_failed', 'rollback_failed', 'smoke_failed', 'serve_not_started', 'update_interrupted'];
const RECOVERING_STATES: readonly JobState[] = ['starting', 'working', 'awaiting_review', 'preparing_mr', 'waiting_limit'];
const log = (job: Pick<Job, 'workspace' | 'ticket'>, what: string, error: unknown): void => console.error(`${job.workspace}/${job.ticket}: the Merge request screen cannot read ${what}: ${error instanceof Error ? error.message : String(error)}`);

// Ignore base preparations from other landings. Keep conflicts across preparations so a
// successful retry does not erase the files that needed resolution.
interface LogFacts {
  base: { method: 'rebase' | 'merge'; state: 'current' | 'done' | 'failed'; landing_id: string | null; conflict_files: string[] } | null;
  conflicted: string[];
  mergeCheck: string | null;
  // The log has a merged_on_target mark.
  merged: boolean;
  checks: LoggedCheck[];
  // The factory's own merge with the last check above it in the log.
  factoryMerge: { check: LoggedCheck | undefined } | null;
  // The events that found the change merged, in log order. They count when factoryMerge is null.
  found: FoundMerge[];
}

// Moments in milliseconds, null for a missing or invalid time. The outcome is null when it is no text.
interface LoggedCheck { at: number | null; outcome: string | null }
interface FoundMerge { at: number | null; place: string; mergedAt: number | null }

const moment = (value: unknown): number | null => {
  const at = Date.parse(mergeTime(value) ?? '');
  return Number.isFinite(at) ? at : null;
};

// A mark with `how` hand or base, or without it, which means base (job-events.ts), names its target.
function mergePlace(record: Record<string, unknown>): string {
  const how = record.type === 'merge_request' ? 'host' : record.how;
  if (how === 'user') {
    return 'Marked as merged';
  }
  if (how === 'host') {
    const host = record.type === 'merge_request' ? record.host : record.mr_host;
    return `Merged on ${host === 'github' ? 'GitHub' : host === 'gitlab' ? 'GitLab' : 'the host'}`;
  }
  return typeof record.target === 'string' && record.target !== '' ? `Merged into ${record.target} outside the factory` : 'Merged outside the factory';
}

function logFacts(text: string, landing: string | null): LogFacts {
  const facts: LogFacts = { base: null, conflicted: [], mergeCheck: null, merged: false, checks: [], factoryMerge: null, found: [] };
  for (const line of text.split('\n')) {
    if (!/"type":"(?:base_preparation|merge_checked|merged_on_target|merge_request)"/u.test(line)) {
      continue;
    }
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch { // Skip a torn or malformed log line.
      continue;
    }
    if (record.type === 'base_preparation' && (record.method === 'rebase' || record.method === 'merge') && (record.state === 'current' || record.state === 'done' || record.state === 'failed')) {
      const landingId = typeof record.landing_id === 'string' ? record.landing_id : null;
      if (landingId !== null && landingId !== landing) {
        continue;
      }
      const files = Array.isArray(record.conflict_files) ? record.conflict_files.filter((file): file is string => typeof file === 'string') : [];
      facts.base = { method: record.method, state: record.state, landing_id: landingId, conflict_files: files };
      for (const file of files.filter((each) => !facts.conflicted.includes(each))) {
        facts.conflicted.push(file);
      }
    } else if (record.type === 'merge_checked') {
      const outcome = typeof record.outcome === 'string' ? record.outcome : null;
      facts.mergeCheck = outcome ?? facts.mergeCheck;
      facts.checks.push({ at: moment(record.ts), outcome });
    } else if (record.type === 'merge_request' && record.action === 'merged') {
      facts.factoryMerge ??= { check: facts.checks.at(-1) };
    } else if (record.type === 'merged_on_target' || (record.type === 'merge_request' && record.mr_state === 'merged')) {
      facts.merged ||= record.type === 'merged_on_target';
      facts.found.push({ at: moment(record.ts), place: mergePlace(record), mergedAt: moment(record.merged_at) });
    }
  }
  return facts;
}

const CHECK_SENTENCES: ReadonlyMap<string | null, string> = new Map([
  ['passed', 'Its last check before that passed, on the change as it was then.'], ['failed', 'Its last check before that failed.'],
  ['conflict', 'Its last check before that found a conflict.'], ['timed_out', 'Its last check before that timed out.'], ['aborted', 'Its last check before that was stopped.'],
]);

// What the last check gave that had ended by the moment of the merge. Of equal moments the later
// entry counts. A check without a valid time is left out.
function checkBefore(checks: readonly LoggedCheck[], mergedAt: number): string {
  let last: { at: number; outcome: string | null } | undefined;
  for (const { at, outcome } of checks) {
    if (at !== null && at <= mergedAt && (last === undefined || at >= last.at)) {
      last = { at, outcome };
    }
  }
  return last === undefined ? 'Its records hold no check before that.' : CHECK_SENTENCES.get(last.outcome) ?? 'The result of its last check before that is unknown.';
}

// The step of a merged job. Of several marks of a merge outside the factory the earliest counts,
// then the order of the log, so a later discovery does not replace what was found first.
function mergeStep(job: Job, facts: LogFacts): { label: string; detail: string | null; outside: boolean } {
  if (facts.factoryMerge !== null) {
    return { label: facts.factoryMerge.check?.outcome === 'passed' ? 'Merged after the checks passed' : 'Merged by the factory', detail: null, outside: false };
  }
  const found = facts.found.toSorted((one, other) => (one.at ?? Number.MAX_VALUE) - (other.at ?? Number.MAX_VALUE));
  const first = found[0];
  if (first === undefined) {
    return { label: 'Merged', detail: null, outside: false };
  }
  const mergedAt = moment(job.mr?.merged_at) ?? found.find((each) => each.mergedAt !== null)?.mergedAt ?? null;
  const detail = ['The factory has no record that it merged this itself.', ...(mergedAt === null ? [] : [checkBefore(facts.checks, mergedAt)])].join(' ');
  return { label: first.place, detail, outside: true };
}

// An unreadable check record still requires proof. The classic flag means a separate check
// record exists or could not be read. With no workspace configuration, use the saved results.
async function required(jobs: JobStore, job: Job, step: 'tests' | 'e2e', configured: boolean | null): Promise<{ needed: boolean; classic: boolean }> {
  if (job.iteration <= 0) {
    return { needed: configured === true, classic: false };
  }
  let record: unknown;
  try {
    record = await jobs.readTests(job.workspace, job.ticket, job.iteration, step);
  } catch (error) {
    log(job, `the ${step} record`, error);
    return { needed: true, classic: true };
  }
  if (record !== undefined || configured === true) {
    return { needed: true, classic: record !== undefined };
  }
  const runs = await unifiedRuns(jobs, job, step);
  return { needed: runs === 'unreadable' || runs.length > 0, classic: false };
}

// Read <stem>-<N>.result-<attempt>.json in attempt ID order. Any unreadable attempt
// invalidates the set so an older pass cannot stand in for a missing result.
async function unifiedRuns(jobs: JobStore, job: Job, step: 'tests' | 'e2e'): Promise<ReviewResult[] | 'unreadable'> {
  const classic = commandClassic(jobs.dir(job.workspace, job.ticket), step, job.iteration);
  const prefix = `${basename(classic).slice(0, -'.json'.length)}.result-`;
  let names: string[];
  try {
    names = await readdir(dirname(classic));
  } catch (error) { // A missing directory has no attempts.
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : 'unreadable';
  }
  const attempts = names.filter((name) => name.startsWith(prefix) && name.endsWith('.json')).map((name) => name.slice(prefix.length, -'.json'.length)).sort();
  const runs: ReviewResult[] = [];
  for (const attempt of attempts) {
    const result = ATTEMPT_ID.test(attempt) ? await readCommandAttempt(jobs, job, step, job.iteration, attempt) : undefined;
    if (result === undefined) {
      log(job, `the ${step} result ${attempt}`, new Error('it cannot be read'));
      return 'unreadable';
    }
    runs.push(result);
  }
  return runs;
}

// A comparison with the frozen target cannot prove the check ran.
async function readableEvidence(jobs: JobStore, job: Job, result: ReviewResult): Promise<boolean> {
  const jobDir = jobs.dir(job.workspace, job.ticket);
  const files = result.evidence.filter((entry) => entry.kind !== 'comparison');
  return files.length > 0 && (await Promise.all(files.map((entry) => evidenceBytes(jobDir, result, entry.path)))).every((bytes) => bytes !== undefined);
}

// An archived check without a separate check record must prove the reviewed tree. A reuse
// must cite a direct pass of the same command and tree with readable evidence.
async function unifiedPass(jobs: JobStore, job: Job, step: 'tests' | 'e2e', tree: string | null): Promise<{ ended_at: string } | undefined> {
  const runs = await unifiedRuns(jobs, job, step);
  const latest = runs === 'unreadable' ? undefined : runs.at(-1);
  const proof = latest?.command_proof;
  if (latest === undefined || proof === undefined || latest.status !== 'pass' || proof.outcome !== 'passed' || tree === null || proof.tree !== tree) {
    return undefined;
  }
  if (proof.source === undefined) {
    return (await readableEvidence(jobs, job, latest)) ? { ended_at: proof.ended_at } : undefined;
  }
  const source = await readCommandAttempt(jobs, job, step, proof.source.iteration, proof.source.attempt);
  const original = source?.command_proof;
  if (source === undefined || original === undefined || source.status !== 'pass' || original.outcome !== 'passed' || original.source !== undefined
    || original.command_sha256 !== proof.command_sha256 || original.tree === undefined || original.tree !== proof.tree) {
    return undefined;
  }
  return (await readableEvidence(jobs, job, source)) ? { ended_at: original.ended_at } : undefined;
}

// Use a prepared commit's proof only after changeProof verifies it carries the reviewed change.
async function proofs(jobs: JobStore, job: Job, workspace: Workspace | null): Promise<{ evidence: DeliveryView['evidence']; test_passed_at: string | null }> {
  const asked = {
    tests: await required(jobs, job, 'tests', workspace === null ? null : workspace.testCommand !== undefined),
    e2e: await required(jobs, job, 'e2e', workspace === null ? null : workspace.e2eCommand !== undefined),
  };
  const needed = { tests: asked.tests.needed, e2e: asked.e2e.needed };
  const evidence: DeliveryView['evidence'] = { tests: needed.tests ? 'missing' : 'not_required', e2e: needed.e2e ? 'missing' : 'not_required' };
  if (!needed.tests && !needed.e2e) {
    return { evidence, test_passed_at: null };
  }
  const meta = job.iteration > 0 ? await jobs.readMeta(job.workspace, job.ticket, job.iteration).catch(() => undefined) : undefined;
  const tree = meta?.commit_tree ?? null;
  let testEnd: string | null = null;
  if (workspace === null) {
    for (const step of (['tests', 'e2e'] as const).filter((each) => needed[each] && !asked[each].classic)) {
      const pass = await unifiedPass(jobs, job, step, tree);
      if (pass !== undefined) {
        evidence[step] = 'passed';
        testEnd = step === 'tests' ? pass.ended_at : testEnd;
      }
    }
  }
  try {
    const found = await deliveryEvidence(jobs, job, needed.e2e, tree);
    for (const step of ['tests', 'e2e'] as const) {
      const refs = found.evidence.filter((ref) => ref.step === step);
      if (!needed[step] || found.gaps.some((gap) => gap.step === step) || refs.length === 0) {
        continue;
      }
      // A configured check must prove the command in the live workspace.
      const configured = workspace === null ? undefined : step === 'tests' ? workspace.testCommand : workspace.e2eCommand;
      const cited = await Promise.all(refs.map((ref) => readCommandAttempt(jobs, job, step, ref.iteration, ref.attempt)));
      if (configured !== undefined && !cited.every((attempt) => attempt?.command_proof?.command_sha256 === commandSha256(configured))) {
        continue;
      }
      // Read cited files through the same checks as the evidence route.
      const jobDir = jobs.dir(job.workspace, job.ticket);
      const readable = await Promise.all(refs.map(async (ref, index) => cited[index] !== undefined && (await evidenceBytes(jobDir, cited[index]!, ref.path)) !== undefined));
      if (!readable.every(Boolean)) {
        continue;
      }
      evidence[step] = refs.some((ref) => ref.accepted_failure) ? 'accepted_failure' : 'passed';
      if (step === 'tests' && evidence.tests === 'passed') {
        testEnd = cited[0]?.command_proof?.ended_at ?? null;
      }
    }
  } catch (error) {
    log(job, 'the delivery evidence', error);
  }
  const sha = job.prepared_commit;
  const unproved = (['tests', 'e2e'] as const).filter((step) => evidence[step] === 'missing' && (step === 'tests' ? workspace?.testCommand : workspace?.e2eCommand) !== undefined);
  if (workspace !== null && meta !== undefined && tree !== null && sha !== null && FULL_OID.test(sha) && unproved.length > 0) {
    try {
      const change = await changeProof(workspace.workCheckout, job, meta, sha);
      const preparedTree = change.missing === undefined ? change.preparedTree : undefined;
      for (const step of preparedTree === undefined ? [] : unproved) {
        const command = (step === 'tests' ? workspace.testCommand : workspace.e2eCommand)!;
        const proved = await commandProved(jobs, job, step, tree, command, preparedTree!);
        if (!('gap' in proved)) {
          evidence[step] = proved.accepted ? 'accepted_failure' : 'passed';
          if (step === 'tests' && evidence.tests === 'passed') {
            testEnd = proved.ended_at;
          }
        }
      }
    } catch (error) {
      log(job, 'the proof on the prepared commit', error);
    }
  }
  return { evidence, test_passed_at: testEnd };
}

// Prefer the record owning the current revision, then the recovery's record, then any
// record for the current revision.
function matchRecord(listed: Listed, job: Job): { id: string; record: LandingRecord } | undefined {
  const sha = job.prepared_commit;
  const id = sha !== null && FULL_OID.test(sha) ? landingId({ workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, iteration: job.iteration, sha }) : null;
  const ofRun = listed.records.filter(({ record: { key } }) => key.workspace === job.workspace && key.ticket === job.ticket && key.created_at === job.created_at);
  return ofRun.find((entry) => entry.id === id && OWNING_STATUSES.includes(entry.record.status))
    ?? ofRun.find((entry) => entry.id === job.landing_recovery?.landing_id)
    ?? ofRun.find((entry) => entry.id === id);
}

// A completed landing step marks earlier steps done on the rail, even after a conflict.
// The tests row needs its own proof and cannot mark an earlier step done.
function rail(rows: Array<{ label: string; done: boolean; failed?: boolean; detail?: string | null; alone?: boolean }>): LandingStep[] {
  const lastDone = rows.findLastIndex((row) => row.done && row.alone !== true);
  const done = rows.map((row, index) => row.done || (index < lastDone && row.alone !== true));
  const first = done.indexOf(false);
  return rows.map((row, index) => ({
    label: row.label, detail: done[index] && !row.done ? null : row.detail ?? null,
    state: done[index] ? 'done' : index !== first ? 'waiting' : row.failed === true ? 'failed' : 'current',
  }));
}

const TEST_STEPS: Readonly<Record<CheckProof, { label: string; detail: string | null }>> = {
  passed: { label: 'Tests passed', detail: null },
  accepted_failure: { label: 'Tests failed, accepted by you', detail: 'The tests failed on this change and you accepted the failure.' },
  not_required: { label: 'No tests to run', detail: 'No test command applies to this run.' },
  missing: { label: 'No proved test pass', detail: 'No passing test run proves the change as it is now.' },
};

const NO_STEPS: Pick<DeliveryView, 'steps' | 'merged_outside_factory'> = { steps: [], merged_outside_factory: false };

function steps(job: Job, input: { tests: CheckProof; mrText: boolean; facts: LogFacts; record: LandingRecord | undefined; recovering: boolean }): Pick<DeliveryView, 'steps' | 'merged_outside_factory'> {
  const { facts, record } = input;
  const base = facts.base;
  const merging = base?.method === 'merge';
  const conflicts = base?.conflict_files.length ?? 0;
  const stopped = conflicts > 0 ? `stopped with conflicts in ${conflicts} ${conflicts === 1 ? 'file' : 'files'}` : 'stopped';
  const next = !input.recovering ? '.' : conflicts > 0 ? '; the agent resolves them in the stream.' : '; the agent takes it up in the stream.';
  const baseDetail = base?.state !== 'failed' ? null : `${job.base} moved on while the job ran. The ${merging ? 'merge' : 'rebase'} ${stopped}${next}`;
  const archived = record?.archive_dir !== null && record?.archive_dir !== undefined;
  const merge = archived || facts.merged || job.mr?.state === 'merged' ? mergeStep(job, facts) : null;
  const pushed = merge !== null || (job.state === 'pushed' && job.mr !== null);
  const result = record?.result ?? null;
  const updated = result !== null && UPDATED_CODES.includes(result.code);
  const updateFailed = result !== null && archived && !updated && (UPDATE_FAILED_CODES.includes(result.code) || record?.status === 'finished');
  const released = record?.status === 'finished' && !archived && result !== null && result.code !== 'recovery';
  const shown = rail([
    { ...TEST_STEPS[input.tests], done: input.tests !== 'missing', alone: true },
    { label: 'The merge request text is written', done: input.mrText },
    { label: merging ? `Merge ${job.base} into the branch` : `Rebase on ${job.base}`, done: base === null ? job.prepared_commit !== null : base.state !== 'failed', failed: base?.state === 'failed' && !input.recovering, detail: baseDetail },
    {
      label: 'Push the branch and open the merge request', done: pushed, failed: released && !pushed, detail: released && !pushed ? result.reason
        : !pushed && record === undefined ? 'Waits for the landing slot.' : null,
    },
    merge !== null ? { label: merge.label, done: true, detail: merge.detail } : {
      label: 'Merge when the checks pass', done: false, failed: released && pushed,
      detail: released && pushed ? result.reason : record?.status === 'retry_wait' ? `The merge check ${facts.mergeCheck === 'timed_out' ? 'timed out' : 'failed'}; it runs once more on a calm machine.` : null,
    },
    { label: 'Archive the job and its Task', done: archived },
    ...(withUpdate(record) ? [{
      label: updated ? 'Factory updated' : 'Update the factory', done: updated, failed: updateFailed,
      detail: updateProgress(record, updated, updateFailed ? result.reason : null),
    }] : []),
  ]);
  return { steps: shown, merged_outside_factory: merge?.outside === true };
}

const UPDATE_PHASES: ReadonlyArray<{ word: string; steps: (name: string) => boolean; last: (name: string) => boolean }> = [
  { word: 'pull', steps: (name) => name.startsWith('git pull'), last: (name) => name.startsWith('git pull') },
  { word: 'build', steps: (name) => name === 'npm ci' || name === 'npm run build' || name === 'npm run typecheck', last: (name) => name === 'npm run typecheck' },
  { word: 'restart', steps: (name) => name === 'restart', last: (name) => name === 'restart' },
  { word: 'smoke test', steps: (name) => name === 'smoke', last: (name) => name === 'smoke' },
];

function updateProgress(record: LandingRecord | undefined, updated: boolean, failure: string | null): string {
  const recorded = Object.entries(record?.steps ?? {});
  if (updated || record === undefined || (recorded.length === 0 && failure === null && record.status !== 'updating')) {
    return 'Pull, build, restart and the smoke test.';
  }
  let open = false;
  const words = UPDATE_PHASES.map((phase) => {
    const failed = recorded.some(([name, code]) => phase.steps(name) && code !== 0);
    const done = !failed && recorded.some(([name, code]) => phase.last(name) && code === 0);
    const word = failed ? 'failed' : done ? 'done' : open ? 'waiting' : failure !== null ? 'failed' : 'running';
    open ||= !done;
    return `${phase.word} ${word}`;
  });
  const progress = `${words.join(', ').replace(/^./u, (first) => first.toUpperCase())}${recorded.some(([name]) => name.startsWith('git reset')) ? ', rolled back' : ''}.`;
  return failure === null ? progress : `${failure} ${progress}`;
}

// This view is read-only. A fresh eligibility refusal takes precedence over a saved landing reason.
export async function deliveryView(jobs: JobStore, job: Job, setup: DeliverySetup, read: { events: string; landings: Listed; mrText: boolean }): Promise<DeliveryView> {
  const workspace = await setup.deliveryWorkspace(job.workspace).catch(() => null);
  const autoLand = workspace?.autoLand === true;
  const proof = await proofs(jobs, job, workspace);
  const matched = matchRecord(read.landings, job);
  const facts = logFacts(read.events, matched?.id ?? null);
  const record = matched?.record;
  const owning = record !== undefined && OWNING_STATUSES.includes(record.status);
  const recovering = job.landing_recovery !== undefined && matched?.id === job.landing_recovery.landing_id && RECOVERING_STATES.includes(job.state);
  const released = record !== undefined && record.status === 'finished' && record.archive_dir === null && record.result !== null && record.result.code !== 'recovery';
  let mode: DeliveryView['mode'] = autoLand && (owning || recovering) ? 'automatic' : 'manual';
  let reason: string | null = null;
  if (autoLand && mode === 'manual' && workspace !== null && (job.state === 'ready_for_human_review' || job.state === 'pushed')) {
    const found = await landingEligibility({ stateDir: dirname(jobs.root), jobs, dependencyStates: (refs, options) => setup.dependencyStates(refs, options) }, job, workspace)
      .catch((error: unknown) => (log(job, 'whether the factory lands it', error), undefined));
    if (found?.kind === 'eligible') {
      mode = 'automatic';
    } else if (found?.kind === 'excluded' || found?.kind === 'refused') {
      reason = found.reason;
    } else if (released) {
      reason = record.result!.reason;
    }
  } else if (autoLand && mode === 'manual' && released) {
    reason = record.result!.reason;
  }
  return {
    auto_land: autoLand,
    update_pending: record !== undefined && record.archive_dir !== null && record.status !== 'finished' && withUpdate(record),
    mode, reason, test_passed_at: proof.test_passed_at, conflict_files: facts.conflicted,
    ...(mode === 'automatic' ? steps(job, { tests: proof.evidence.tests, mrText: read.mrText, facts, record: owning || recovering ? record : undefined, recovering }) : NO_STEPS),
    evidence: proof.evidence,
  };
}

// Pass the archive directory name as job.ticket so all reads stay in the archived run.
// Pass its matching landing record, if any. This view does not read the registry.
export async function archivedDelivery(jobs: JobStore, job: Job, read: { events: string; record: LandingRecord | undefined; mrText: boolean }): Promise<DeliveryView> {
  const record = read.record;
  const facts = logFacts(read.events, record === undefined ? null : landingId(record.key));
  const proof = await proofs(jobs, job, null);
  return {
    auto_land: record !== undefined,
    update_pending: record !== undefined && record.status !== 'finished' && withUpdate(record),
    mode: record === undefined ? 'manual' : 'automatic',
    reason: null, test_passed_at: proof.test_passed_at, conflict_files: facts.conflicted,
    ...(record === undefined ? NO_STEPS : steps(job, { tests: proof.evidence.tests, mrText: read.mrText, facts, record, recovering: false })),
    evidence: proof.evidence,
  };
}
