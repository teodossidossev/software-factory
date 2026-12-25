// How a job reaches its target, as the Merge request screen shows it (JobDetail.delivery, and the
// archived run's ArchivedMrView.delivery): whether its workspace lands its own jobs (auto_land, read
// live from the registry), manual (the user pushes) or automatic (the factory lands it), the one
// reason it stays manual, the proof of its tests and e2e run, the files that were in conflict while
// its branch was brought onto the target (logFacts: kept after later preparations) and, while the factory lands it, the landing's steps (the rail).
//
// Automatic: auto_land on and the run's current revision owned by a landing record, a dispatched
// recovery of the run (landing_recovery), or the revision eligible now (auto-land-eligibility.ts),
// waiting for the landing slot included. Manual otherwise, with the reason: the current eligibility's
// exclusion or refusal (it supersedes the landing_exclusion events of earlier passes), else a released
// landing record's own reason for the revision (the fallback). Read only; the detail is read again
// every few seconds while the screen shows it, so the eligibility runs only for a ready or pushed job
// of an opted-in workspace without an owning record.
import { readdir } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { landingEligibility } from './execution/auto-land-eligibility.js';
import { changeProof, commandProved } from './execution/auto-land-evidence.js';
import { type LandingRecord, landingId, LANDED_CODE, type listLandings, OWNING_STATUSES } from './execution/auto-land.js';
import type { DashboardSetup } from './dashboard.js';
import type { Job, JobState, JobStore } from './jobs.js';
import { deliveryEvidence } from './ready-to-test.js';
import type { Workspace } from './registry.js';
import { commandClassic, readCommandAttempt } from './review-result-store.js';
import { ATTEMPT_ID, commandSha256, type ReviewResult } from './review-results.js';
import { evidenceBytes } from './result-evidence.js';

// What proves a check of the delivered revision: a pass (its own, or a reuse proved on the same tree
// and command), a failure the user accepted, nothing that proves it, or no such check configured.
export type CheckProof = 'passed' | 'accepted_failure' | 'missing' | 'not_required';

// One step of the landing's rail: its words, where it stands, and a line about it (null: none).
export interface LandingStep {
  label: string;
  state: 'done' | 'current' | 'waiting' | 'failed';
  detail: string | null;
}

// See the top of the file. test_passed_at: the end of the pass that proves the tests (the original
// run's on a proved reuse), null without one; steps: [] in manual mode.
export interface DeliveryView {
  auto_land: boolean;
  update_pending: boolean;
  mode: 'manual' | 'automatic';
  reason: string | null;
  test_passed_at: string | null;
  conflict_files: string[];
  steps: LandingStep[];
  evidence: { tests: CheckProof; e2e: CheckProof };
}

// What the projection reads of the setup: the workspace as the registry holds it now, and the
// dependency rule's states (the eligibility's lands_after).
export type DeliverySetup = Pick<DashboardSetup, 'deliveryWorkspace' | 'dependencyStates'>;
type Listed = Awaited<ReturnType<typeof listLandings>>;

// An archived job directory of the ticket: <ticket>.<YYYYMMDDTHHMMSSZ> (JobStore.archive).
const ARCHIVED_STAMP = /^\d{8}T\d{6}Z$/u;
export const archivedRunDir = (name: string, ticket: string): boolean => name.startsWith(`${ticket}.`) && ARCHIVED_STAMP.test(name.slice(ticket.length + 1));

const FULL_OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/u;
// Only landings of an earlier version went on with an update of the install after the archive: a record of one has the update's
// start (update_started_at) and did not end with landed. Its rail shows the update's step.
const withUpdate = (record: LandingRecord | undefined): boolean => record !== undefined && record.update_started_at !== null && record.result?.code !== LANDED_CODE;
// The outcomes of such an update: the install updated, or a failure (it held the run queue).
const UPDATED_CODES: readonly string[] = ['updated', 'up_to_date'];
const UPDATE_FAILED_CODES: readonly string[] = ['update_failed', 'rollback_failed', 'smoke_failed', 'serve_not_started', 'update_interrupted'];
// The states of a job whose dispatched recovery the factory still runs.
const RECOVERING_STATES: readonly JobState[] = ['starting', 'working', 'awaiting_review', 'preparing_mr', 'waiting_limit'];
const log = (job: Pick<Job, 'workspace' | 'ticket'>, what: string, error: unknown): void => console.error(`${job.workspace}/${job.ticket}: the Merge request screen cannot read ${what}: ${error instanceof Error ? error.message : String(error)}`);

// What the rail reads of the job's log (the run's own: a run's events.jsonl is its own), of the base
// preparations only the run's own (no landing) and the given landing's (its recovery's merge), never
// another landing's: the latest of them; the files that were in conflict in them, each once in the
// order they came (a later preparation without conflicts keeps the earlier ones); the latest merge
// check's outcome; and whether a merge on the target was marked.
interface LogFacts {
  base: { method: 'rebase' | 'merge'; state: 'current' | 'done' | 'failed'; landing_id: string | null; conflict_files: string[] } | null;
  conflicted: string[];
  mergeCheck: string | null;
  merged: boolean;
}

function logFacts(text: string, landing: string | null): LogFacts {
  const facts: LogFacts = { base: null, conflicted: [], mergeCheck: null, merged: false };
  for (const line of text.split('\n')) {
    if (!/"type":"(?:base_preparation|merge_checked|merged_on_target)"/u.test(line)) {
      continue;
    }
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch { // a cut or foreign line says nothing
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
    } else if (record.type === 'merge_checked' && typeof record.outcome === 'string') {
      facts.mergeCheck = record.outcome;
    } else if (record.type === 'merged_on_target') {
      facts.merged = true;
    }
  }
  return facts;
}

// Whether a check needs proof: its command configured now (configured, null for an archived run,
// which reads no registry), or any trace of a run of it in the iteration: its classic record, a record
// that cannot be read (missing proof, never "nothing to prove"), or a unified result of its step.
// classic: whether the classic record is there (absent: the unified results alone can prove it).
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

// The unified results of the check's runs on the job's iteration, oldest first: every attempt file
// of the check in the job's directory (<stem>-<N>.result-<attempt>.json), each read back whole
// (readCommandAttempt); 'unreadable' when the directory cannot be listed or any one of them cannot be
// read, so neither an absent check nor an older result stands in for it.
async function unifiedRuns(jobs: JobStore, job: Job, step: 'tests' | 'e2e'): Promise<ReviewResult[] | 'unreadable'> {
  const classic = commandClassic(jobs.dir(job.workspace, job.ticket), step, job.iteration);
  const prefix = `${basename(classic).slice(0, -'.json'.length)}.result-`;
  let names: string[];
  try {
    names = await readdir(dirname(classic));
  } catch (error) { // no directory: no run; any other failure: the runs are not known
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

// Whether the result's evidence proves its run: at least one file listed, each one readable as the
// evidence route reads it (evidenceBytes); an e2e attempt's comparison with the frozen target proves
// nothing of the run and is left out.
async function readableEvidence(jobs: JobStore, job: Job, result: ReviewResult): Promise<boolean> {
  const jobDir = jobs.dir(job.workspace, job.ticket);
  const files = result.evidence.filter((entry) => entry.kind !== 'comparison');
  return files.length > 0 && (await Promise.all(files.map((entry) => evidenceBytes(jobDir, result, entry.path)))).every((bytes) => bytes !== undefined);
}

// An archived run without its classic record: the latest unified result of the check proves a pass
// when it passed with a command proof on the reviewed tree (both known and the same) and readable
// evidence; a reuse only when its source attempt is a pass of its own run, of the same command, on
// the same tree, with readable evidence. Its end the proof's, on a reuse the source's. Anything else
// (an unreadable result among them included) proves nothing.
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

// The proof of the tests and the e2e run of the job's iteration on its reviewed tree (deliveryEvidence,
// each cited evidence file readable; for a live job, of the command configured now: each cited
// attempt's command_proof is of it), and when that leaves a configured check of a live job unproved, the automatic landing's own proof on
// the prepared commit (commandProved, once changeProof says it carries the reviewed change: a pass, or
// an accepted failure when the result that proves it is the user's Accept); the end of
// the tests' pass (the cited attempt's, or the one commandProved names: the original run's on a reuse).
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
  // An archived run whose classic record is gone: its unified results alone prove what they can.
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
      // A live job's proof is of the command configured now: a pass of another command proves nothing.
      const configured = workspace === null ? undefined : step === 'tests' ? workspace.testCommand : workspace.e2eCommand;
      const cited = await Promise.all(refs.map((ref) => readCommandAttempt(jobs, job, step, ref.iteration, ref.attempt)));
      if (configured !== undefined && !cited.every((attempt) => attempt?.command_proof?.command_sha256 === commandSha256(configured))) {
        continue;
      }
      // Each cited file read as the evidence route reads it: a listed file that cannot be read proves nothing.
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
        // What proved it says which: a pass, or an Accept of a proved failure (never read again apart).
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

// The record of the run's current revision that owns it, else the record its dispatched recovery
// names (landing_recovery), else the revision's record released (finished without an archive): the
// match, by the record's own id and key.
function matchRecord(listed: Listed, job: Job): { id: string; record: LandingRecord } | undefined {
  const sha = job.prepared_commit;
  const id = sha !== null && FULL_OID.test(sha) ? landingId({ workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, iteration: job.iteration, sha }) : null;
  const ofRun = listed.records.filter(({ record: { key } }) => key.workspace === job.workspace && key.ticket === job.ticket && key.created_at === job.created_at);
  return ofRun.find((entry) => entry.id === id && OWNING_STATUSES.includes(entry.record.status))
    ?? ofRun.find((entry) => entry.id === job.landing_recovery?.landing_id)
    ?? ofRun.find((entry) => entry.id === id);
}

// The rail's steps: each step done or not (failed: it stopped there), a step before a done one done
// too (the steps run in order: a merged run's earlier conflict is behind it), except a step alone (a
// proof: its own state only, never implied by later steps); the first one not done is the current
// one, or the failed one, and those after it wait.
function rail(rows: Array<{ label: string; done: boolean; failed?: boolean; detail?: string | null; alone?: boolean }>): LandingStep[] {
  const lastDone = rows.findLastIndex((row) => row.done && row.alone !== true);
  const done = rows.map((row, index) => row.done || (index < lastDone && row.alone !== true));
  const first = done.indexOf(false);
  return rows.map((row, index) => ({
    label: row.label, detail: done[index] && !row.done ? null : row.detail ?? null,
    state: done[index] ? 'done' : index !== first ? 'waiting' : row.failed === true ? 'failed' : 'current',
  }));
}

// The rail's tests step by what proves the tests: a proved pass ("Tests passed", the only pass), a
// failure the user accepted, no test command to prove, or no proof yet (the step still to come).
const TEST_STEPS: Readonly<Record<CheckProof, { label: string; detail: string | null }>> = {
  passed: { label: 'Tests passed', detail: null },
  accepted_failure: { label: 'Tests failed, accepted by you', detail: 'The tests failed on this change and you accepted the failure.' },
  not_required: { label: 'No tests to run', detail: 'No test command applies to this run.' },
  missing: { label: 'No proved test pass', detail: 'No passing test run proves the change as it is now.' },
};

// The rail of a run the factory lands: the proof, the MR text, the base, the push and the merge
// request, the merge and the archive, then the update of a landing that had one (withUpdate), from the
// job, its log and its landing record.
function steps(job: Job, input: { tests: CheckProof; mrText: boolean; facts: LogFacts; record: LandingRecord | undefined; recovering: boolean }): LandingStep[] {
  const { facts, record } = input;
  const base = facts.base;
  const merging = base?.method === 'merge';
  const conflicts = base?.conflict_files.length ?? 0;
  const stopped = conflicts > 0 ? `stopped with conflicts in ${conflicts} ${conflicts === 1 ? 'file' : 'files'}` : 'stopped';
  const next = !input.recovering ? '.' : conflicts > 0 ? '; the agent resolves them in the stream.' : '; the agent takes it up in the stream.';
  const baseDetail = base?.state !== 'failed' ? null : `${job.base} moved on while the job ran. The ${merging ? 'merge' : 'rebase'} ${stopped}${next}`;
  const archived = record?.archive_dir !== null && record?.archive_dir !== undefined;
  const merged = archived || facts.merged || job.mr?.state === 'merged';
  const pushed = merged || (job.state === 'pushed' && job.mr !== null);
  const result = record?.result ?? null;
  const updated = result !== null && UPDATED_CODES.includes(result.code);
  const updateFailed = result !== null && archived && !updated && (UPDATE_FAILED_CODES.includes(result.code) || record?.status === 'finished');
  const released = record?.status === 'finished' && !archived && result !== null && result.code !== 'recovery';
  return rail([
    { ...TEST_STEPS[input.tests], done: input.tests !== 'missing', alone: true },
    { label: 'The merge request text is written', done: input.mrText },
    { label: merging ? `Merge ${job.base} into the branch` : `Rebase on ${job.base}`, done: base === null ? job.prepared_commit !== null : base.state !== 'failed', failed: base?.state === 'failed' && !input.recovering, detail: baseDetail },
    {
      label: 'Push the branch and open the merge request', done: pushed, failed: released && !pushed, detail: released && !pushed ? result.reason
        : !pushed && record === undefined ? 'Waits for the landing slot.' : null,
    },
    {
      label: 'Merge when the checks pass', done: merged, failed: released && pushed,
      detail: released && pushed ? result.reason : record?.status === 'retry_wait' ? `The merge check ${facts.mergeCheck === 'timed_out' ? 'timed out' : 'failed'}; it runs once more on a calm machine.` : null,
    },
    { label: 'Archive the job and its Task', done: archived },
    ...(withUpdate(record) ? [{
      label: updated ? 'Factory updated' : 'Update the factory', done: updated, failed: updateFailed,
      detail: updateProgress(record, updated, updateFailed ? result.reason : null),
    }] : []),
  ]);
}

// The phases of such an update and the steps of the record (each a command, restart or smoke) each
// ends with: the pull, the build (npm ci when the lockfile changed, the build, the typecheck: the
// typecheck ends it), the restart and the installed smoke.
const UPDATE_PHASES: ReadonlyArray<{ word: string; steps: (name: string) => boolean; last: (name: string) => boolean }> = [
  { word: 'pull', steps: (name) => name.startsWith('git pull'), last: (name) => name.startsWith('git pull') },
  { word: 'build', steps: (name) => name === 'npm ci' || name === 'npm run build' || name === 'npm run typecheck', last: (name) => name === 'npm run typecheck' },
  { word: 'restart', steps: (name) => name === 'restart', last: (name) => name === 'restart' },
  { word: 'smoke test', steps: (name) => name === 'smoke', last: (name) => name === 'smoke' },
];

// The update step's detail: before the update and once it updated the install, its phases; while it
// runs or after it failed, each phase as the record's steps say (done: its last step ended 0; failed:
// a step of it ended otherwise or never ended; the first phase neither runs, or failed when the update
// failed without a step that says where; the rest wait), a rollback (a git reset step) said, and the
// failure's reason before it.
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

// The delivery of a live job (see the top of the file). read: the job's events.jsonl as jobDetail
// read it, the landing records it listed, whether the job has its MR text.
export async function deliveryView(jobs: JobStore, job: Job, setup: DeliverySetup, read: { events: string; landings: Listed; mrText: boolean }): Promise<DeliveryView> {
  // A workspace the registry does not resolve (none behind the dashboard, or removed) lands nothing by
  // itself: its landing reads as off, without a log line on every read of the detail.
  const workspace = await setup.deliveryWorkspace(job.workspace).catch(() => null);
  const autoLand = workspace?.autoLand === true;
  const proof = await proofs(jobs, job, workspace);
  const matched = matchRecord(read.landings, job);
  const facts = logFacts(read.events, matched?.id ?? null);
  const record = matched?.record;
  const owning = record !== undefined && OWNING_STATUSES.includes(record.status);
  // A recovery under way: the factory's own run, until the job is ready again (the eligibility decides then) or waits for the user.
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
    steps: mode === 'automatic' ? steps(job, { tests: proof.evidence.tests, mrText: read.mrText, facts, record: owning || recovering ? record : undefined, recovering }) : [],
    evidence: proof.evidence,
  };
}

// The delivery of an archived run: job is its record with ticket the archived directory's name (the
// job store reads that directory by it), record the landing record whose archive_dir is that
// directory and whose key is the run's (undefined: landed by hand). Automatic with that record, its
// rail through its archive (or the update, when it had one); manual without one. Only the
// archive's own files and the record are read: no registry, no newer run of the ticket.
export async function archivedDelivery(jobs: JobStore, job: Job, read: { events: string; record: LandingRecord | undefined; mrText: boolean }): Promise<DeliveryView> {
  const record = read.record;
  const facts = logFacts(read.events, record === undefined ? null : landingId(record.key));
  const proof = await proofs(jobs, job, null);
  return {
    auto_land: record !== undefined,
    update_pending: record !== undefined && record.status !== 'finished' && withUpdate(record),
    mode: record === undefined ? 'manual' : 'automatic',
    reason: null, test_passed_at: proof.test_passed_at, conflict_files: facts.conflicted,
    steps: record === undefined ? [] : steps(job, { tests: proof.evidence.tests, mrText: read.mrText, facts, record, recovering: false }),
    evidence: proof.evidence,
  };
}
