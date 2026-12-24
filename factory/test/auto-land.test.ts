// SF-405: sf serve lands the factory's own ready jobs (src/execution/auto-land.ts) and recovers a
// pushed branch whose merge check failed or conflicted (src/execution/auto-land-recovery.ts): the
// opt-in and its workspace, the landing records and the claim, eligibility and its order, the
// landing against fake ports and a local origin, the retry's timing, cancellation, the forge's
// error with and without the base's proof, the archive's replay, the planner wait and the update's
// holds; the recovery's Git (main merged in, the merge conflict turn, the one Clean commit, the
// plain push's checks) against a local origin and the fake forge; the merge check's observer, the
// Stream, the notifications and Goals.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, mock, test } from 'node:test';
import { FactoryError } from '../src/errors.js';
import { type Forge } from '../src/forge.js';
import { GoalsRecords } from '../src/goals-records.js';
import { checkTransition, type Job, type JobState, JobStore, now } from '../src/jobs.js';
import { lineEntries, streamContext } from '../src/job-stream.js';
import { MergeChecks, OBSERVED_TAIL_LINES, type MergeCheckObservation } from '../src/merge-check.js';
import { commitOnPushedBranch } from '../src/mr.js';
import { landingNotification, landingNotifier } from '../src/notify.js';
import { activityFile, plannerActivity, plannerSession, recordLink, removeRecord, sessionFile } from '../src/planner-session.js';
import { parseRegistry, resolveWorkspace, saveRegistry, type Workspace } from '../src/registry.js';
import type { IdleOutcome, ImplementerSession } from '../src/session.js';
import { runLandingUpdate, smokeAfterRestart, type UpdateOptions } from '../src/update.js';
import { describeEvent, followLines } from '../src/watch.js';
import {
  AutoLand, type AutoLandPorts, CANARY_REFUSAL, checkLandingFence, claimLanding, CONTINUES_REFUSAL, landingId, landingPath, type LandingRecord, listLandings, readLanding,
  writeLanding, PLANNER_QUIET_MS, UPDATE_CAP_MS, CHECK_RETRY_CAP_MS, UPDATER_START_MS,
} from '../src/execution/auto-land.js';
import { ownHold, serveStartHolds } from '../src/execution/auto-land-holds.js';
import { claimStart } from '../src/execution/auto-land-start.js';
import { EXCLUSIONS, landingEligibility, proofExclusion } from '../src/execution/auto-land-eligibility.js';
import { commandProved } from '../src/execution/auto-land-evidence.js';
import { applyRecoveryFix, checkRecoveryPush, commitMerge, LANDING_FIX_FILE, LandingRecovery, mergeBase, recoveryFix } from '../src/execution/auto-land-recovery.js';
import type { JobStorePort, LockPort, SettingsPort } from '../src/execution/ports.js';
import type { Live } from '../src/execution/shared.js';
import { appendFile, chmod, lstat, open, readdir, rename } from 'node:fs/promises';
import type { Config } from '../src/config.js';
import { Execution } from '../src/execution.js';
import { attachCommandResult, type CommandRun, recordCommandRun } from '../src/execution/test-result-hooks.js';
import { readyStep } from '../src/execution/workflow-dispatch-adapters.js';
import { messageText, mrMessage } from '../src/mr.js';
import { stateNotifier } from '../src/notify.js';
import { OutputTail } from '../src/result-evidence.js';
import { publishGateEnd, recordGate, writeGateOverride } from '../src/execution/review-result-hooks.js';
import type { GateOutcome } from '../src/gate.js';
import { applyVerdict, type LedgerEntry } from '../src/ledger.js';
import type { ReviewItem } from '../src/review.js';
import { overrideUnapplied } from '../src/stop-findings.js';
import { commandClassic, readCommandAttempt, readReviewerResult, resultPath, writeResult, writeResultAt } from '../src/review-result-store.js';
import { type ResultEvidence, type ResultFinding, type ReviewResult, visualResult } from '../src/review-results.js';
import { CASE_ROLES, VISUAL_REASONS, type VisualCase, type VisualCaseStatus, visualEvidence, visualFolder } from '../src/visual-result.js';
import { confirmScreenshots } from '../src/execution/visual-confirm.js';
import { createHash } from 'node:crypto';
import { runnerLauncher } from '../src/runner.js';
import { Setup } from '../src/setup.js';
import { Stats } from '../src/stats.js';
import type { TestsRecord } from '../src/test-command.js';
import { startFakeForge, type FakeForge } from './support/fake-forge.js';
import { call, FAKE, fakeBwrapBin, newEnv, newRepo, processEnv, putTask as putHarnessTask, reviewScript, runCli, script, serve, stop } from './support/harness.js';
import { archivedMrView } from '../src/dashboard-reads.js';
import { landingHolds } from '../src/execution/auto-land-holds.js';
import { QueueStore, RunQueue } from '../src/queue.js';

const root = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 'sf-auto-land-'));
after(() => rm(root, { recursive: true, force: true }));
let counter = 0;
const fresh = async (name: string): Promise<string> => {
  counter += 1;
  const dir = join(root, `${name}-${counter}`);
  await mkdir(dir, { recursive: true });
  return dir;
};

const WS = 'software-factory';
// A path the scrub removes (Claude Code's credentials file, scrubCredentials), so the scrubbing is tested without any key in the file.
const CREDENTIALS_PATH = '/home/someone/.claude/.credentials.json';
const T0 = '2026-12-13T09:00:00.000Z';
const ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false'];
const git = (cwd: string, ...args: string[]): string => execFileSync('git', [...ID, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// A checkout cloned from a bare origin whose main has README.md; the branch SF-1-x with one commit
// (feature.txt, and README.md as readme when given) pushed. Local identity set for the factory's own Git.
async function world(readme?: string): Promise<{ repo: string; bare: string; sha: string; pusher: string; moveMain: (file: string, text: string) => string }> {
  const dir = await fresh('world');
  const seed = join(dir, 'seed');
  await mkdir(seed);
  git(seed, 'init', '-q', '-b', 'main');
  await writeFile(join(seed, 'README.md'), 'hello\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-q', '-m', 'initial');
  const bare = join(dir, 'origin.git');
  execFileSync('git', ['clone', '-q', '--bare', seed, bare]);
  const repo = join(dir, 'repo');
  execFileSync('git', ['clone', '-q', bare, repo]);
  for (const [key, value] of [['user.name', 't'], ['user.email', 't@example.invalid'], ['gc.auto', '0'], ['maintenance.auto', 'false']]) {
    git(repo, 'config', key!, value!);
  }
  git(repo, 'checkout', '-q', '-b', 'SF-1-x');
  await writeFile(join(repo, 'feature.txt'), 'feature\n');
  if (readme !== undefined) {
    await writeFile(join(repo, 'README.md'), readme);
  }
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'feat(SF-1): The feature');
  git(repo, 'push', '-q', 'origin', 'SF-1-x');
  const sha = git(repo, 'rev-parse', 'HEAD').trim();
  git(repo, 'checkout', '-q', 'main');
  const pusher = join(dir, 'pusher');
  execFileSync('git', ['clone', '-q', bare, pusher]);
  const moveMain = (file: string, text: string): string => {
    execFileSync('sh', ['-c', 'printf "%s" "$1" > "$2"', 'sh', text, file], { cwd: pusher });
    git(pusher, 'add', file);
    git(pusher, 'commit', '-q', '-m', `chore: ${file}`);
    git(pusher, 'push', '-q', 'origin', 'main');
    return git(pusher, 'rev-parse', 'HEAD').trim();
  };
  return { repo, bare, sha, pusher, moveMain };
}

const SHA = 'a'.repeat(40);
const MR = { host: 'github' as const, number: 7, url: 'https://github.com/acme/factory/pull/7', state: 'open' as const };

function jobOf(extra: Partial<Job> = {}): Job {
  return {
    workspace: WS, ticket: 'SF-1', branch: 'SF-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null,
    worktree: null, prepared_commit: SHA, mr_attempts: 1, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state: 'ready_for_human_review',
    iteration: 1, session_id: null, mr: null, created_at: T0, updated_at: T0, ...extra,
  };
}

// A job written with its state events: each [from, to, iteration, ts].
async function putJob(jobs: JobStore, job: Job, events: Array<[JobState | null, JobState, number, string]>): Promise<void> {
  await jobs.write(job);
  for (const [from, to, iteration, ts] of events) {
    await jobs.appendEvent(job.workspace, job.ticket, { ts, iteration, state: { from, to } });
  }
}

async function putTask(checkout: string, ticket: string, extra = ''): Promise<void> {
  await mkdir(join(checkout, '.software-factory'), { recursive: true });
  await writeFile(join(checkout, '.software-factory', `${ticket}.md`), `---\nticket: ${ticket}\ntitle: The feature\nbase: main\n${extra}---\n\n# ${ticket}: The feature\n\nDo it.\n`);
}

async function events(jobs: JobStore, ticket = 'SF-1'): Promise<Array<Record<string, unknown>>> {
  const text = await readFile(jobs.eventsPath(WS, ticket), 'utf8').catch(() => '');
  return text.trim().split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, unknown>);
}

// The job's base_preparation events: [method, state, landing_id, conflict_files].
const basePreparations = async (jobs: JobStore, ticket = 'SF-1'): Promise<unknown[]> =>
  (await events(jobs, ticket)).filter((event) => event.type === 'base_preparation').map((event) => [event.method, event.state, event.landing_id, event.conflict_files]);

const autoLandEvents = async (jobs: JobStore, ticket = 'SF-1'): Promise<Array<[unknown, unknown]>> =>
  (await events(jobs, ticket)).filter((event) => event.type === 'auto_land').map((event) => [event.action, event.detail]);

// AutoLand with the evidence taken as given (the evidence has its own test).
class Evidenced extends AutoLand {
  override async evidence(): Promise<string | undefined> {
    return undefined;
  }
}

interface Rig {
  state: string;
  jobs: JobStore;
  workspace: Workspace;
  calls: string[];
  notes: Array<[string, string]>;
  // The holds the landing took, and the run queue's hold as it is now (RunQueue's rules: taken only when free, released only while still the same).
  holds: string[];
  queue: { reason: string | null };
  spawned: string[];
  recovered: Array<{ landing_id: string; fix: string }>;
  clock: { now: number };
  load: { value: number };
  ports(over?: Partial<AutoLandPorts>): AutoLandPorts;
}

// The ports of the automatic landing with fakes for the merge request, the archive and the rest; the
// merge passes unless the test's merge port says otherwise.
async function rig(checkout?: string): Promise<Rig> {
  const state = await fresh('state');
  const jobs = new JobStore(state);
  const workspace: Workspace = { name: WS, readCheckout: checkout ?? state, workCheckout: checkout ?? state, autoLand: true };
  const r: Omit<Rig, 'ports'> = { state, jobs, workspace, calls: [], notes: [], holds: [], queue: { reason: null }, spawned: [], recovered: [], clock: { now: Date.parse('2026-12-13T10:00:00.000Z') }, load: { value: 0 } };
  const ports = (over: Partial<AutoLandPorts> = {}): AutoLandPorts => ({
    stateDir: state, jobs, locks: { locked: (work) => work(), gitLocked: (_name, work) => work() },
    resolve: async (name) => (name === WS ? workspace : { ...workspace, name, autoLand: undefined }), updatesOff: async () => false,
    createMergeRequest: async (w, t, landing) => {
      r.calls.push(`create ${landing.id.slice(0, 8)}`);
      const job = (await jobs.read(w, t))!;
      await jobs.write({ ...job, state: 'pushed', mr: MR });
      return { state: 'pushed', branch: job.branch, mr: { ...MR, reused: false } };
    },
    mergeMergeRequest: async (w, t, landing) => {
      r.calls.push(`merge ${landing.sha.slice(0, 8)}`);
      landing.onOutcome({ outcome: 'passed', diagnostic: undefined, outputTail: [] });
      const job = (await jobs.read(w, t))!;
      const mr = { ...MR, state: 'merged' as const, merge_commit: 'c'.repeat(40) };
      await jobs.write({ ...job, mr });
      return { mr };
    },
    markLanded: async (job) => {
      r.calls.push('mark');
      return job;
    },
    archive: async (w, t) => {
      r.calls.push('archive');
      const name = await jobs.archive(w, t);
      return { archived: `jobs/${w}/${name}`, branch: 'SF-1-x' };
    },
    archiveTask: async () => {
      r.calls.push('archive task');
    },
    recover: async (_w, _t, request) => {
      r.recovered.push(request);
    },
    dependencyStates: async (refs) => refs.map((ref) => ({ ...ref, state: 'merged' as const })),
    updating: () => false,
    queueHeld: async () => false,
    holdIfFree: async (reason) => {
      if (r.queue.reason !== null) {
        return r.queue.reason === reason ? 'own' : 'other';
      }
      r.holds.push((r.queue.reason = reason));
      return 'taken';
    },
    releaseIfOwn: async (reason) => (r.queue.reason === reason ? ((r.queue.reason = null), true) : false),
    replaceHoldIfOwn: async (own, failure) => {
      if (r.queue.reason !== null && r.queue.reason !== own && r.queue.reason !== failure) {
        return 'other';
      }
      const was = r.queue.reason !== null;
      r.holds.push((r.queue.reason = failure));
      return was ? 'replaced' : 'taken';
    },
    holdReason: async () => r.queue.reason,
    plannerActivity: async () => undefined,
    spawnUpdater: (id) => {
      r.spawned.push(id);
    },
    updaterAlive: () => true,
    notify: (_w, _t, action, detail) => {
      r.notes.push([action, detail]);
    },
    remoteTip: async () => SHA,
    baseContains: async () => false,
    clock: () => r.clock.now,
    load: () => r.load.value,
    parallelism: () => 4,
    log: () => undefined,
    ...over,
  });
  return { ...r, ports };
}

const READY: Array<[JobState | null, JobState, number, string]> = [[null, 'starting', 0, T0], ['preparing_mr', 'ready_for_human_review', 1, '2026-12-13T09:30:00.000Z']];

test('auto_land: off by default, only the workspace software-factory without product may set it, and resolveWorkspace exposes it', async () => {
  const checkout = await fresh('reg');
  git(checkout, 'init', '-q', '-b', 'main');
  const config = await fresh('reg-config');
  assert.throws(() => parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: checkout, auto_land: true } } })),
    (error: unknown) => error instanceof FactoryError && error.code === 'registry_invalid' && /workspaces\.app\.auto_land: auto_land is only for the workspace software-factory without product/.test(error.message));
  assert.throws(() => parseRegistry(JSON.stringify({ workspaces: { [WS]: { read_checkout: checkout, product: true, auto_land: true } } })),
    (error: unknown) => error instanceof FactoryError && error.code === 'registry_invalid');
  await saveRegistry({ workspaces: { [WS]: { read_checkout: checkout } } }, config);
  assert.equal((await resolveWorkspace(WS, config)).autoLand, undefined);
  await saveRegistry({ workspaces: { [WS]: { read_checkout: checkout, auto_land: false } } }, config);
  assert.equal((await resolveWorkspace(WS, config)).autoLand, undefined);
  await saveRegistry({ workspaces: { [WS]: { read_checkout: checkout, auto_land: true } } }, config);
  assert.equal((await resolveWorkspace(WS, config)).autoLand, true);
});

test('a landing id is the SHA-256 of [workspace, ticket, created_at, iteration, sha]; the claim is exclusive and a link or an unreadable record leaves ownership unresolved', async () => {
  const key = { workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 3, sha: SHA };
  const expected = (await import('node:crypto')).createHash('sha256').update(JSON.stringify([WS, 'SF-1', T0, 3, SHA])).digest('hex');
  assert.equal(landingId(key), expected);
  const state = await fresh('claim');
  const record: LandingRecord = {
    key, status: 'pending', ready_at: T0, retries: 0, check_deadline: null, update_deadline: null, update_started_at: null, request_id: null,
    merge_commit: null, archive_dir: null, mr: null, updater: null, steps: {}, result: null,
  };
  assert.equal(await claimLanding(state, expected, record), true);
  assert.equal(await claimLanding(state, expected, record), false);
  assert.deepEqual(await readLanding(state, expected), record);
  // The owner fences everyone but itself; Start refuses with job_exists.
  await assert.rejects(checkLandingFence(state, WS, 'SF-1'), (error: unknown) => error instanceof FactoryError && error.code === 'landing_in_progress');
  await assert.rejects(checkLandingFence(state, WS, 'SF-1', undefined, 'job_exists'), (error: unknown) => error instanceof FactoryError && error.code === 'job_exists');
  await checkLandingFence(state, WS, 'SF-1', expected);
  await checkLandingFence(state, WS, 'SF-2');
  await writeLanding(state, expected, { ...record, status: 'finished' });
  await checkLandingFence(state, WS, 'SF-1');
  // A link in place of a record is unreadable; a link in place of the folder too.
  const other = 'b'.repeat(64);
  await symlink(join(state, 'auto-land', `${expected}.json`), join(state, 'auto-land', `${other}.json`));
  assert.deepEqual((await listLandings(state)).unreadable, [other]);
  // Unresolved ownership fails closed: every ticket's fence refuses, Start with job_exists.
  await assert.rejects(checkLandingFence(state, WS, 'SF-9'), (error: unknown) => error instanceof FactoryError && error.code === 'landing_in_progress' && /cannot be read/.test(error.message));
  await assert.rejects(checkLandingFence(state, WS, 'SF-9', undefined, 'job_exists'), (error: unknown) => error instanceof FactoryError && error.code === 'job_exists');
  // The exclusive create never writes through the link.
  assert.equal(await claimLanding(state, other, record), false);
  assert.equal((await readLanding(state, expected))!.status, 'finished');
  // Where no temporary file can be written, a taken name (a record, a link, a link to nothing) is still answered with false.
  const dangling = 'c'.repeat(64);
  await symlink(join(state, 'missing.json'), join(state, 'auto-land', `${dangling}.json`));
  await chmod(join(state, 'auto-land'), 0o500);
  try {
    for (const taken of [expected, other, dangling]) {
      assert.equal(await claimLanding(state, taken, record), false);
    }
    await assert.rejects(claimLanding(state, 'd'.repeat(64), record), /EACCES/);
  } finally {
    await chmod(join(state, 'auto-land'), 0o700);
  }
  const linked = await fresh('claim-link');
  await symlink(state, join(linked, 'auto-land'));
  assert.deepEqual((await listLandings(linked)).unreadable, ['auto-land']);
  await assert.rejects(checkLandingFence(linked, WS, 'SF-1'), (error: unknown) => error instanceof FactoryError && error.code === 'landing_in_progress');
  await assert.rejects(claimLanding(linked, expected, record), (error: unknown) => error instanceof FactoryError && error.code === 'landing_dir_unsafe');
  // Records of every id length the spec allows: a 64-hex SHA-256 OID too.
  const long = { ...key, sha: 'f'.repeat(64) };
  assert.equal(await claimLanding(state, landingId(long), { ...record, key: long }), true);
});

test('a records folder that cannot be inspected (EACCES on its listing, or on its lstat through the state folder) is unresolved ownership: every fence refuses; only ENOENT is no folder', async () => {
  const state = await fresh('eacces');
  await checkLandingFence(state, WS, 'SF-1'); // no folder: nothing owns the ticket
  const dir = join(state, 'auto-land');
  await mkdir(dir, { mode: 0o700 });
  const refused = (error: unknown): boolean => error instanceof FactoryError && error.code === 'landing_in_progress' && /cannot be read/.test(error.message);
  try {
    await chmod(dir, 0o000); // lstat works, the listing fails
    assert.deepEqual(await listLandings(state), { records: [], unreadable: ['auto-land'] });
    await assert.rejects(checkLandingFence(state, WS, 'SF-1'), refused);
  } finally {
    await chmod(dir, 0o700);
  }
  const inner = join(state, 'inner');
  await mkdir(join(inner, 'auto-land'), { recursive: true });
  try {
    await chmod(inner, 0o600); // no search permission: the folder's own lstat fails with EACCES
    assert.deepEqual(await listLandings(inner), { records: [], unreadable: ['auto-land'] });
    await assert.rejects(checkLandingFence(inner, WS, 'SF-1', undefined, 'job_exists'), (error: unknown) => error instanceof FactoryError && error.code === 'job_exists');
  } finally {
    await chmod(inner, 0o700);
  }
});

test('eligibility: the opted-in workspace, ready or pushed in the current iteration, not from handed_over, no cut-off hand-over, lands_after merged; oldest readiness first, then ticket', async () => {
  const r = await rig();
  await putTask(r.state, 'SF-1');
  await putTask(r.state, 'SF-2');
  await putTask(r.state, 'SF-3', 'lands_after: [SF-1]\n');
  await putJob(r.jobs, jobOf(), READY);
  await putJob(r.jobs, jobOf({ ticket: 'SF-2', branch: 'SF-2-x' }), [[null, 'starting', 0, T0], ['preparing_mr', 'ready_for_human_review', 1, '2026-12-13T09:10:00.000Z']]);
  await putJob(r.jobs, jobOf({ ticket: 'SF-3', branch: 'SF-3-x' }), [[null, 'starting', 0, T0], ['preparing_mr', 'ready_for_human_review', 1, '2026-12-13T09:05:00.000Z']]);
  // Excluded: pushed from handed_over; readiness of an older iteration; a cut-off hand-over step; another workspace.
  await putJob(r.jobs, jobOf({ ticket: 'SF-4', branch: 'SF-4-x', state: 'pushed', mr: MR }), [[null, 'starting', 0, T0], ['handed_over', 'pushed', 1, T0]]);
  await putJob(r.jobs, jobOf({ ticket: 'SF-5', branch: 'SF-5-x', iteration: 2 }), [[null, 'starting', 0, T0], ['preparing_mr', 'ready_for_human_review', 1, T0]]);
  await putJob(r.jobs, jobOf({ workspace: 'app', ticket: 'SF-6', branch: 'SF-6-x' }), []);
  await r.jobs.appendEvent('app', 'SF-6', { ts: T0, iteration: 1, state: { from: 'preparing_mr', to: 'ready_for_human_review' } });
  const pending = new Set(['SF-1']);
  const land = new Evidenced(r.ports({ dependencyStates: async (refs) => refs.map((ref) => ({ ...ref, state: pending.has(ref.ticket) ? 'running' as const : 'merged' as const })) }));
  // SF-3 waits for SF-1 (lands_after); SF-2 is ready before SF-1.
  assert.deepEqual((await land.candidates()).map((candidate) => candidate.job.ticket), ['SF-2', 'SF-1']);
  pending.clear();
  assert.deepEqual((await land.candidates()).map((candidate) => candidate.job.ticket), ['SF-3', 'SF-2', 'SF-1']);
  // Off in the registry: nothing.
  r.workspace.autoLand = undefined;
  assert.deepEqual(await land.candidates(), []);
});

test('a job that continues another ticket\'s merge request is not landed: reported once per revision, again for a new iteration', async () => {
  const r = await rig();
  await putTask(r.state, 'SF-1');
  await putJob(r.jobs, jobOf({ continues: 'release' }), READY);
  const land = new Evidenced(r.ports());
  await land.pass();
  await land.pass();
  assert.deepEqual(await autoLandEvents(r.jobs), [['refused', CONTINUES_REFUSAL]]);
  assert.deepEqual(r.notes, [['refused', CONTINUES_REFUSAL]]);
  assert.deepEqual(r.calls, []);
  const job = (await r.jobs.read(WS, 'SF-1'))!;
  await putJob(r.jobs, { ...job, iteration: 2, prepared_commit: 'b'.repeat(40) }, [['preparing_mr', 'ready_for_human_review', 2, '2026-12-13T09:40:00.000Z']]);
  await land.pass();
  assert.deepEqual((await autoLandEvents(r.jobs)).map(([action]) => action), ['refused', 'refused']);
  assert.deepEqual((await listLandings(r.state)).records, []);
});

// The workspace's engine file (src/workspace-engine.ts) in the rig's state directory: switched to workflow by default.
const ENGINE_FILE = (state: string): string => join(state, 'workspace-engines', `${WS}.json`);
const WORKFLOW_ENGINE = JSON.stringify({
  schema_version: 1, workspace: WS, mode: 'workflow', revision: 1,
  history: [{ mode: 'workflow', revision: 1, at: '2026-12-13T08:00:00.000Z', actor: 'user', via: 'dashboard', canaries: ['SF-8@2026-12-13T07:00:00.000Z', 'SF-9@2026-12-13T07:00:00.000Z'] }],
});
async function putEngine(state: string, text = WORKFLOW_ENGINE): Promise<void> {
  await mkdir(join(state, 'workspace-engines'), { recursive: true });
  await writeFile(ENGINE_FILE(state), text);
}

test('a workflow canary of a classic workspace is not landed: reported once per revision; once the engine file says workflow, the next pass lands it', async () => {
  const r = await rig();
  await putTask(r.state, 'SF-1');
  await putJob(r.jobs, jobOf({ canary_revision: 0 }), READY);
  const land = new Evidenced(r.ports());
  // No engine file: classic at revision 0.
  await land.pass();
  await land.pass();
  assert.deepEqual(await autoLandEvents(r.jobs), [['refused', CANARY_REFUSAL]]);
  assert.deepEqual(r.notes, [['refused', CANARY_REFUSAL]]);
  assert.deepEqual(r.calls, []);
  assert.deepEqual((await listLandings(r.state)).records, []);
  assert.equal((await r.jobs.read(WS, 'SF-1'))!.state, 'ready_for_human_review');
  // The switch, read at the next pass by the same AutoLand (never cached).
  await putEngine(r.state);
  await land.pass();
  const id = landingId({ workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: SHA });
  assert.deepEqual(r.calls, [`create ${id.slice(0, 8)}`, `merge ${SHA.slice(0, 8)}`, 'mark', 'archive']);
  assert.equal((await readLanding(r.state, id))!.status, 'planner_wait');
  assert.deepEqual(r.notes.map(([action]) => action), ['refused', 'archived']);
});

test('a ready job without canary_revision lands beside a waiting canary of its classic workspace', async () => {
  const r = await rig();
  await putTask(r.state, 'SF-1');
  await putJob(r.jobs, jobOf({ canary_revision: 0 }), READY);
  await putTask(r.state, 'SF-2');
  // SF-2 is ready later than the canary, so the canary comes first in the order and is passed over.
  await putJob(r.jobs, jobOf({ ticket: 'SF-2', branch: 'SF-2-x' }), [[null, 'starting', 0, T0], ['preparing_mr', 'ready_for_human_review', 1, '2026-12-13T09:50:00.000Z']]);
  const land = new Evidenced(r.ports());
  assert.deepEqual((await land.candidates()).map((candidate) => candidate.job.ticket), ['SF-2']);
  await land.pass();
  const id = landingId({ workspace: WS, ticket: 'SF-2', created_at: T0, iteration: 1, sha: SHA });
  assert.deepEqual(r.calls, [`create ${id.slice(0, 8)}`, `merge ${SHA.slice(0, 8)}`, 'mark', 'archive']);
  assert.equal((await readLanding(r.state, id))!.key.ticket, 'SF-2');
  assert.deepEqual(await autoLandEvents(r.jobs), [['refused', CANARY_REFUSAL]]);
  assert.equal((await r.jobs.read(WS, 'SF-1'))!.state, 'ready_for_human_review');
});

test('an engine file the reader cannot read keeps the canary waiting: not JSON, inconsistent, a link, a folder, unreadable', async () => {
  const r = await rig();
  await putTask(r.state, 'SF-1');
  await putJob(r.jobs, jobOf({ canary_revision: 0 }), READY);
  const land = new Evidenced(r.ports());
  const elsewhere = join(await fresh('engine'), 'workflow.json');
  await writeFile(elsewhere, WORKFLOW_ENGINE);
  const layouts: Array<[string, () => Promise<void>]> = [
    ['not JSON', () => putEngine(r.state, '{"mode": "workflow"')],
    ['inconsistent', () => putEngine(r.state, WORKFLOW_ENGINE.replace('"revision":1,"history"', '"revision":2,"history"'))],
    ['a link', async () => {
      await rm(ENGINE_FILE(r.state), { force: true });
      await symlink(elsewhere, ENGINE_FILE(r.state));
    }],
    ['a folder', async () => {
      await rm(ENGINE_FILE(r.state), { force: true });
      await mkdir(ENGINE_FILE(r.state));
    }],
    ['unreadable', async () => {
      await rm(ENGINE_FILE(r.state), { recursive: true, force: true });
      await putEngine(r.state);
      await chmod(ENGINE_FILE(r.state), 0o000);
    }],
  ];
  for (const [layout, put] of layouts) {
    await put();
    await land.pass();
    assert.deepEqual([layout, r.calls], [layout, []]);
    assert.deepEqual([layout, (await listLandings(r.state)).records], [layout, []]);
  }
  assert.deepEqual(await autoLandEvents(r.jobs), [['refused', CANARY_REFUSAL]]);
  await chmod(ENGINE_FILE(r.state), 0o600);
});

test('the claim refuses a canary whose workspace went back to classic between the eligibility and the claim', async () => {
  const r = await rig();
  await putTask(r.state, 'SF-1');
  await putJob(r.jobs, jobOf({ canary_revision: 0 }), READY);
  await putEngine(r.state);
  const land = new Evidenced(r.ports({
    locks: {
      locked: async (work) => {
        // A rollback to classic lands between the eligibility and the lock.
        await rm(ENGINE_FILE(r.state), { force: true });
        return work();
      },
      gitLocked: (_name, work) => work(),
    },
  }));
  await land.pass();
  assert.deepEqual((await listLandings(r.state)).records, []);
  assert.deepEqual(r.calls, []);
  // The next pass finds it waiting and reports it once.
  await land.pass();
  assert.deepEqual(await autoLandEvents(r.jobs), [['refused', CANARY_REFUSAL]]);
});

test('landingEligibility: each exclusion in the user\'s words (the landing id when the prepared commit is valid), none for a closed MR or an existing record, refused for continues, eligible with its readiness; read only', async () => {
  const r = await rig();
  const ports = { ...r.ports(), evidence: async () => undefined };
  const handover = { branch: 'SF-1-x', saved: SHA, base: 'b'.repeat(40), previous: { branch: 'main' }, untracked: [], template: null, cleanup: null, at: T0, checked_at: null };
  const id = landingId({ workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: SHA });
  const answer = async (job: Job, events: Array<[JobState | null, JobState, number, string]> = READY, task = '', over: Partial<typeof ports> = {}): Promise<unknown> => {
    await rm(r.jobs.dir(WS, 'SF-1'), { recursive: true, force: true });
    await putTask(r.state, 'SF-1', task);
    await putJob(r.jobs, job, events);
    return landingEligibility({ ...ports, ...over }, job, r.workspace);
  };
  assert.deepEqual(await answer(jobOf({ state: 'pushed', mr: { ...MR, state: 'closed' } })), { kind: 'none' });
  assert.deepEqual(await answer(jobOf({ handover: { ...handover, step: 'handing_over' } })), { kind: 'excluded', id, reason: 'The IDE hand-over needs attention.' });
  assert.deepEqual(await answer(jobOf({ prepared_commit: null })), { kind: 'excluded', id: null, reason: 'The job has no valid prepared commit.' });
  assert.deepEqual(await answer(jobOf({ prepared_commit: 'a'.repeat(50) })), { kind: 'excluded', id: null, reason: EXCLUSIONS.sha });
  assert.deepEqual(await answer(jobOf(), []), { kind: 'excluded', id, reason: 'The current iteration has no matching readiness or push record.' });
  assert.deepEqual(await answer(jobOf({ iteration: 2 }), READY), { kind: 'excluded', id: landingId({ workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 2, sha: SHA }), reason: EXCLUSIONS.state });
  assert.deepEqual(await answer(jobOf({ state: 'pushed', mr: MR }), [['handed_over', 'pushed', 1, T0]]), { kind: 'excluded', id, reason: 'This branch was pushed from your IDE checkout.' });
  assert.deepEqual(await answer(jobOf({ continues: 'release' })), { kind: 'refused', id, reason: CONTINUES_REFUSAL });
  assert.deepEqual(await answer(jobOf(), READY, 'lands_after: [SF-9]\n', { dependencyStates: async (refs) => refs.map((ref) => ({ ...ref, state: 'pushed' as const })) }),
    { kind: 'excluded', id, reason: 'A required earlier ticket has yet to merge.' });
  assert.deepEqual(await answer(jobOf({ builds_on: 'SF-0' })), { kind: 'excluded', id, reason: 'The earlier part must merge and this branch must move onto the target.' });
  // The evaluator's own reason after the user's words (the real evidence: no recorded tree).
  assert.deepEqual(await answer(jobOf(), READY, '', { evidence: undefined }), {
    kind: 'excluded', id, reason: 'Automatic landing needs more proof: the reviewed iteration has no recorded tree.', missing: 'the reviewed iteration has no recorded tree',
  });
  assert.equal(proofExclusion('x'), 'Automatic landing needs more proof: x.');
  assert.deepEqual(await answer(jobOf()), { kind: 'eligible', id, sha: SHA, readyAt: '2026-12-13T09:30:00.000Z' });
  assert.deepEqual(await answer(jobOf({ state: 'pushed', mr: MR }), [['ready_for_human_review', 'pushed', 1, '2026-12-13T09:40:00.000Z']]), { kind: 'eligible', id, sha: SHA, readyAt: '2026-12-13T09:40:00.000Z' });
  assert.equal(await claimLanding(r.state, id, {
    key: { workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: SHA }, status: 'finished', ready_at: T0, retries: 0, check_deadline: null, update_deadline: null,
    update_started_at: null, request_id: null, merge_commit: null, archive_dir: null, mr: null, updater: null, steps: {}, result: { code: 'cancelled', reason: 'x' },
  }), true);
  assert.deepEqual(await answer(jobOf()), { kind: 'none' });
  // The record is found first: a revision it landed or released says nothing, though a check would fail now.
  const unmerged = { dependencyStates: async (refs: Array<{ workspace: string; ticket: string }>) => refs.map((ref) => ({ ...ref, state: 'pushed' as const })) };
  assert.deepEqual(await answer(jobOf(), READY, 'lands_after: [SF-9]\n', unmerged), { kind: 'none' });
  assert.deepEqual(await answer(jobOf(), READY, '', { evidence: undefined }), { kind: 'none' });
  assert.deepEqual(await answer(jobOf({ continues: 'release' })), { kind: 'none' });
  assert.deepEqual(await answer(jobOf({ handover: { ...handover, step: 'handing_over' } })), { kind: 'none' });
  assert.deepEqual(await answer(jobOf(), []), { kind: 'none' });
  // Read only: no event besides the state events written here, no notification.
  assert.deepEqual((await events(r.jobs)).filter((event) => event.type !== undefined), []);
  assert.deepEqual(r.notes, []);
  // A pass over that revision with its dependency unmerged records no exclusion either.
  await answer(jobOf(), READY, 'lands_after: [SF-9]\n');
  await new AutoLand(r.ports(unmerged)).pass();
  assert.deepEqual((await events(r.jobs)).filter((event) => event.type === 'landing_exclusion' || event.type === 'auto_land'), []);
  assert.deepEqual(r.notes, []);
});

// SF-397: a visual result of the job's iteration at attempt with cases of the statuses given (no PNG
// is needed to read it back); the SHA-256 of its bytes.
async function putVisual(jobs: JobStore, job: Job, attempt: string, statuses: readonly VisualCaseStatus[]): Promise<string> {
  const cases: VisualCase[] = statuses.map((status, position) => ({
    index: position + 1, id: `case-${position + 1}`, label: `Case ${position + 1}`, status, side: status === 'failed' ? 'change' : null, reason: status === 'failed' ? 'timeout' : null,
    files: Object.fromEntries((status === 'failed' ? [] : CASE_ROLES[status]).map((role) => [role, `${visualFolder(attempt)}${visualEvidence(role, position + 1)}`])),
  }));
  const evidence: ResultEvidence[] = cases.flatMap((entry) => Object.entries(entry.files).map(([note, path]) => ({ kind: 'screenshot' as const, path, note, producer: 'visual', created_at: T0 })));
  const status = statuses.includes('failed') ? 'needs_human' : 'pass';
  const result = visualResult(job.iteration, status, status === 'pass' ? null : VISUAL_REASONS.incomplete, { target_commit: null, change_tree: null, profile_sha256: null, cases },
    { evidence, omissions: [] }, { startedAt: T0, endedAt: T0 }, attempt);
  const path = await writeResultAt(commandClassic(jobs.dir(job.workspace, job.ticket), 'visual', job.iteration), result);
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

test('SF-397: paired screenshots with differences keep a workflow job from landing until the user confirms the current result (right before the evidence proof); equal or failed captures, none and a classic run are unaffected; an unreadable one is missing proof', async () => {
  const r = await rig();
  const ports = { ...r.ports(), evidence: async (): Promise<string | undefined> => undefined };
  const id = landingId({ workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: SHA });
  const job = jobOf({ engine: 'workflow' });
  const locks = { locked: <T>(work: () => Promise<T>): Promise<T> => work() };
  const reset = async (current: Job = job): Promise<void> => {
    await rm(r.jobs.dir(WS, 'SF-1'), { recursive: true, force: true });
    await putTask(r.state, 'SF-1');
    await putJob(r.jobs, current, READY);
  };
  const answer = (over: Partial<typeof ports> = {}, current: Job = job): Promise<unknown> => landingEligibility({ ...ports, ...over }, current, r.workspace);
  const eligible = { kind: 'eligible', id, sha: SHA, readyAt: '2026-12-13T09:30:00.000Z' };
  const unconfirmed = { kind: 'excluded', id, reason: 'The screenshots differ: confirm them on the job page.' };
  // None, equal only, failed only: no word of the screenshots.
  await reset();
  assert.deepEqual(await answer(), eligible);
  await putVisual(r.jobs, job, '20261213T091000000Z-00000001', ['equal', 'equal']);
  assert.deepEqual(await answer(), eligible);
  await putVisual(r.jobs, job, '20261213T091100000Z-00000002', ['failed', 'failed']);
  assert.deepEqual(await answer(), eligible);
  // Unconfirmed differences: excluded, before the evidence proof (whose own reason would come next); a dependency's wait comes first.
  const first = await putVisual(r.jobs, job, '20261213T091200000Z-00000003', ['equal', 'different']);
  assert.deepEqual(await answer(), unconfirmed);
  assert.equal(EXCLUSIONS.screenshots, unconfirmed.reason);
  assert.deepEqual(await answer({ evidence: async () => 'the test command was not proved' }), unconfirmed);
  await putTask(r.state, 'SF-1', 'lands_after: [SF-9]\n');
  assert.deepEqual(await answer({ dependencyStates: async (refs) => refs.map((ref) => ({ ...ref, state: 'pushed' as const })) }), { kind: 'excluded', id, reason: EXCLUSIONS.landsAfter });
  await putTask(r.state, 'SF-1');
  // A classic run is unaffected by the same file.
  assert.deepEqual(await answer({}, jobOf()), eligible);
  // The confirmation of the current result lands it.
  await confirmScreenshots({ store: { jobs: r.jobs }, locks }, WS, 'SF-1', first, 'dashboard');
  assert.deepEqual(await answer(), eligible);
  // A later capture with differences beside failed cases is unconfirmed: the older confirmation does not stand for it.
  const partial = await putVisual(r.jobs, job, '20261213T091300000Z-00000004', ['different', 'failed']);
  assert.deepEqual(await answer(), unconfirmed);
  await confirmScreenshots({ store: { jobs: r.jobs }, locks }, WS, 'SF-1', partial, 'cli');
  assert.deepEqual(await answer(), eligible);
  // A newest result that cannot be read is missing proof.
  await writeFile(resultPath(commandClassic(r.jobs.dir(WS, 'SF-1'), 'visual', 1), '20261213T091400000Z-00000005'), 'not json\n');
  assert.deepEqual(await answer(), { kind: 'excluded', id, reason: proofExclusion('readable screenshot evidence'), missing: 'readable screenshot evidence' });
  // A pass records the exclusion and lands nothing; once confirmed it lands.
  await reset();
  const shown = await putVisual(r.jobs, job, '20261213T091500000Z-00000006', ['different']);
  await new Evidenced(r.ports()).pass();
  assert.deepEqual(r.calls, []);
  assert.deepEqual((await events(r.jobs)).filter((event) => event.type === 'landing_exclusion').map((event) => event.detail), [EXCLUSIONS.screenshots]);
  await confirmScreenshots({ store: { jobs: r.jobs }, locks }, WS, 'SF-1', shown, 'dashboard');
  await new Evidenced(r.ports()).pass();
  assert.deepEqual(r.calls, [`create ${id.slice(0, 8)}`, `merge ${SHA.slice(0, 8)}`, 'mark', 'archive']);
});

test('exclusions: recorded once per run, iteration, landing id and reason (scrubbed), never notified; a new reason or iteration is recorded again; a job changed under the lock records nothing; continues stays a notified refusal', async () => {
  const r = await rig();
  await putTask(r.state, 'SF-1');
  await putJob(r.jobs, jobOf(), READY);
  const exclusions = async (): Promise<unknown[]> => (await events(r.jobs)).filter((event) => event.type === 'landing_exclusion').map(({ iteration, created_at, landing_id, detail }) => [iteration, created_at, landing_id, detail]);
  const id = landingId({ workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: SHA });
  const proof = 'Automatic landing needs more proof: the reviewed iteration has no recorded tree.';
  const land = new AutoLand(r.ports());
  await land.pass();
  await land.pass();
  assert.deepEqual(await exclusions(), [[1, T0, id, proof]]);
  // Another reason for the same revision: recorded once more.
  await putTask(r.state, 'SF-1', 'lands_after: [SF-9]\n');
  const waiting = new AutoLand(r.ports({ dependencyStates: async (refs) => refs.map((ref) => ({ ...ref, state: 'running' as const })) }));
  await waiting.pass();
  await waiting.pass();
  assert.deepEqual(await exclusions(), [[1, T0, id, proof], [1, T0, id, 'A required earlier ticket has yet to merge.']]);
  // The job changed between the eligibility and the lock: nothing recorded.
  await putTask(r.state, 'SF-1');
  const job = (await r.jobs.read(WS, 'SF-1'))!;
  const handover = { branch: 'SF-1-x', saved: SHA, base: 'b'.repeat(40), previous: { branch: 'main' }, untracked: [], template: null, cleanup: null, at: T0, checked_at: null, step: 'asking' as const };
  await r.jobs.write({ ...job, handover });
  const moving = new AutoLand(r.ports({
    locks: { locked: async (work) => (await r.jobs.write({ ...job, handover, prepared_commit: 'b'.repeat(40) }), work()), gitLocked: (_name, work) => work() },
  }));
  await moving.pass();
  assert.equal((await exclusions()).length, 2);
  // Unchanged under the lock: the hand-over's exclusion is recorded.
  await r.jobs.write({ ...job, handover });
  await land.pass();
  assert.deepEqual((await exclusions()).at(-1), [1, T0, id, 'The IDE hand-over needs attention.']);
  await r.jobs.write(job);
  // A new iteration: its own exclusion; an eligible revision then lands without one.
  await putJob(r.jobs, { ...job, iteration: 2 }, [['preparing_mr', 'ready_for_human_review', 2, '2026-12-13T09:50:00.000Z']]);
  await land.pass();
  assert.deepEqual((await exclusions()).at(-1), [2, T0, landingId({ workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 2, sha: SHA }), proof]);
  await new Evidenced(r.ports()).pass();
  const archived = (await r.jobs.listAll()).find((dir) => dir.archived && dir.job?.ticket === 'SF-1')!.name;
  assert.equal((await events(r.jobs, archived)).filter((event) => event.type === 'landing_exclusion').length, 4);
  assert.deepEqual(r.calls.slice(0, 2), ['create ' + landingId({ workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 2, sha: SHA }).slice(0, 8), `merge ${SHA.slice(0, 8)}`]);
  // Never notified: only the landing's own actions are.
  assert.equal(r.notes.some(([action]) => action === 'refused'), false);
  // continues: a notified refusal, never an exclusion.
  const c = await rig();
  await putTask(c.state, 'SF-1');
  await putJob(c.jobs, jobOf({ continues: 'release' }), READY);
  await new Evidenced(c.ports()).pass();
  assert.deepEqual(c.notes, [['refused', CONTINUES_REFUSAL]]);
  assert.deepEqual((await events(c.jobs)).filter((event) => event.type === 'landing_exclusion'), []);
});

test('evidence: a job whose iteration lacks the reviewed tree stays with the user, logged once, with no refusal reported', async () => {
  const r = await rig();
  await putTask(r.state, 'SF-1');
  await putJob(r.jobs, jobOf(), READY);
  const logged: string[] = [];
  const land = new AutoLand(r.ports({ log: (line) => logged.push(line) }));
  await land.pass();
  await land.pass();
  assert.deepEqual(logged, ['software-factory/SF-1: not landed by itself: the reviewed iteration has no recorded tree.']);
  assert.deepEqual([await autoLandEvents(r.jobs), r.notes, r.calls], [[], [], []]);
  assert.deepEqual((await listLandings(r.state)).records, []);
});

test('a landing merged before sf serve stopped (its record still pending) is marked once and archived on the next pass, not refused', async () => {
  const r = await rig();
  await putJob(r.jobs, jobOf({ state: 'pushed', mr: { ...MR, state: 'merged', merge_commit: 'c'.repeat(40) } }), []);
  const key = { workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: SHA };
  const id = landingId(key);
  await writeLanding(r.state, id, {
    key, status: 'pending', ready_at: T0, retries: 0, check_deadline: null, update_deadline: null, update_started_at: null, request_id: null,
    merge_commit: null, archive_dir: null, mr: { host: MR.host, number: MR.number, url: MR.url }, updater: null, steps: {}, result: null,
  });
  await new Evidenced(r.ports()).pass();
  assert.deepEqual(r.calls, ['mark', 'archive']);
  assert.equal((await readLanding(r.state, id))!.status, 'planner_wait');
  assert.deepEqual(r.notes.map(([action]) => action), ['archived']);
});

test('a ready job lands: push and merge request, origin\'s branch checked, merged, marked once, archived; then the planner wait and the updater; one record owns the slot throughout', async () => {
  const r = await rig();
  await putTask(r.state, 'SF-1');
  await putJob(r.jobs, jobOf(), READY);
  await putTask(r.state, 'SF-2');
  await putJob(r.jobs, jobOf({ ticket: 'SF-2', branch: 'SF-2-x' }), [[null, 'starting', 0, T0], ['preparing_mr', 'ready_for_human_review', 1, '2026-12-13T09:50:00.000Z']]);
  let quietSince = r.clock.now;
  const land = new Evidenced(r.ports({ plannerActivity: async () => quietSince }));
  await land.pass();
  const id = landingId({ workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: SHA });
  assert.deepEqual(r.calls, [`create ${id.slice(0, 8)}`, `merge ${SHA.slice(0, 8)}`, 'mark', 'archive']);
  let record = (await readLanding(r.state, id))!;
  assert.equal(record.status, 'planner_wait');
  assert.deepEqual(record.mr, { host: MR.host, number: MR.number, url: MR.url });
  assert.equal(record.merge_commit, 'c'.repeat(40));
  assert.match(record.archive_dir!, /^jobs\/software-factory\/SF-1\.\d{8}T\d{6}Z$/);
  assert.equal(record.update_deadline, new Date(r.clock.now + UPDATE_CAP_MS).toISOString());
  // The archived event went with the job; the other ready job waits while the slot is owned.
  const archived = record.archive_dir!.split('/').at(-1)!;
  assert.deepEqual((await events(r.jobs, archived)).filter((event) => event.type === 'auto_land').map((event) => event.action), ['archived']);
  await land.pass();
  assert.equal(r.calls.filter((call) => call.startsWith('create')).length, 1);
  assert.deepEqual(r.spawned, []);
  // Ten quiet planner minutes: the updater, once.
  r.clock.now += PLANNER_QUIET_MS;
  await land.pass();
  await land.pass();
  assert.deepEqual(r.spawned, [id]);
  record = (await readLanding(r.state, id))!;
  assert.equal(record.update_started_at, new Date(r.clock.now).toISOString());
  // The landing's own hold, taken before the spawn, holds the queue through the whole update.
  assert.deepEqual([r.holds, r.queue.reason], [[ownHold(record, id)], ownHold(record, id)]);
  // The updater takes the record and installs; the next pass finishes it and claims SF-2.
  await writeLanding(r.state, id, { ...record, status: 'updating', updater: { pid: 1, start: 'x' }, result: { code: 'updated', reason: 'The install is updated and its smoke passed.' } });
  quietSince = 0;
  await land.pass();
  assert.equal((await readLanding(r.state, id))!.status, 'finished');
  assert.deepEqual([r.holds.length, r.queue.reason], [1, null]); // released with the outcome applied
  assert.deepEqual(r.notes.map(([action]) => action), ['archived', 'updated', 'archived']);
  assert.equal(r.calls.filter((call) => call.startsWith('create')).length, 2);
});

test('passes are serialized: a pass asked during a landing runs once more after it, never beside it', async () => {
  const r = await rig();
  await putTask(r.state, 'SF-1');
  await putJob(r.jobs, jobOf(), READY);
  let release: () => void = () => undefined;
  let started: () => void = () => undefined;
  const merging = new Promise<void>((resolve) => {
    started = resolve;
  });
  let running = 0;
  let most = 0;
  const base = r.ports();
  const land = new Evidenced(r.ports({
    mergeMergeRequest: async (w, t, landing) => {
      running += 1;
      most = Math.max(most, running);
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      started();
      await held;
      running -= 1;
      return base.mergeMergeRequest(w, t, landing);
    },
  }));
  const first = land.pass();
  // The landing is inside its merge: the next passes are asked while it runs.
  await merging;
  const second = land.pass();
  const third = land.pass();
  release();
  await Promise.all([first, second, third]);
  assert.equal(most, 1);
  assert.equal(r.calls.filter((call) => call.startsWith('create')).length, 1);
});

test('the claim is atomic: a job that changed between the eligibility and the claim, or a ticket owned meanwhile, is not claimed', async () => {
  const r = await rig();
  await putTask(r.state, 'SF-1');
  await putJob(r.jobs, jobOf(), READY);
  const land = new Evidenced(r.ports({
    locks: {
      locked: async (work) => {
        // A Fix lands between the read and the lock: the job is working on iteration 2.
        const job = (await r.jobs.read(WS, 'SF-1'))!;
        await r.jobs.write({ ...job, state: 'working', iteration: 2, prepared_commit: null });
        return work();
      },
      gitLocked: (_name, work) => work(),
    },
  }));
  await land.pass();
  assert.deepEqual((await listLandings(r.state)).records, []);
  assert.deepEqual(r.calls, []);
});

test('the claim refuses a job marked merged between the eligibility and the claim (the pass of merged jobs found it merged by hand, before its Archive)', async () => {
  const r = await rig();
  await putTask(r.state, 'SF-1');
  await putJob(r.jobs, jobOf(), READY);
  const land = new Evidenced(r.ports({
    locks: {
      locked: async (work) => {
        await r.jobs.appendEvent(WS, 'SF-1', { ts: new Date().toISOString(), iteration: 1, type: 'merged_on_target', commit: 'c'.repeat(40), target: 'main', how: 'hand', subject: 'SF-1 by hand' });
        return work();
      },
      gitLocked: (_name, work) => work(),
    },
  }));
  await land.pass();
  assert.deepEqual((await listLandings(r.state)).records, []);
  assert.deepEqual(r.calls, []);
});

test('a failed check waits for a calm machine (or 30 minutes) and retries once; a second failure sends the recovery with its diagnostic and 60-line tail', async () => {
  const r = await rig();
  await putTask(r.state, 'SF-1');
  await putJob(r.jobs, jobOf({ state: 'pushed', mr: MR }), [[null, 'starting', 0, T0], ['ready_for_human_review', 'pushed', 1, T0]]);
  const tail = Array.from({ length: OBSERVED_TAIL_LINES }, (_, index) => `line ${index + 41}`);
  let merges = 0;
  r.load.value = 9;
  const land = new Evidenced(r.ports({
    mergeMergeRequest: async (_w, _t, landing) => {
      merges += 1;
      landing.onOutcome({ outcome: 'failed', diagnostic: 'npm test failed (exit 1)', outputTail: tail });
      throw new FactoryError('mr_check_failed', 'The merge check failed.');
    },
  }));
  await land.pass();
  const id = landingId({ workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: SHA });
  let record = (await readLanding(r.state, id))!;
  assert.deepEqual([record.status, record.retries, record.check_deadline], ['retry_wait', 0, new Date(r.clock.now + CHECK_RETRY_CAP_MS).toISOString()]);
  // Busy: no retry; the load is sampled at most every 30 s.
  r.clock.now += 10_000;
  await land.pass();
  assert.equal(merges, 1);
  r.load.value = 1;
  await land.pass();
  assert.equal(merges, 1, 'sampled again only after 30 s');
  r.clock.now += 30_000;
  await land.pass();
  assert.equal(merges, 2);
  record = (await readLanding(r.state, id))!;
  assert.deepEqual([record.status, record.result?.code], ['finished', 'recovery']);
  assert.equal(r.recovered.length, 1);
  assert.equal(r.recovered[0]!.landing_id, id);
  assert.match(r.recovered[0]!.fix, /failed twice/);
  assert.match(r.recovered[0]!.fix, /npm test failed \(exit 1\)/);
  assert.ok(r.recovered[0]!.fix.includes(tail.join('\n')));
  // One retry event per retry; the Fix kept beside the record for a dispatch after a restart.
  assert.deepEqual((await autoLandEvents(r.jobs)).map(([action]) => action), ['retry', 'recovery']);
  assert.equal(await readFile(join(r.state, 'auto-land', `${id}.json.fix`), 'utf8'), r.recovered[0]!.fix);
});

test('the retry runs at the 30-minute cap whatever the load', async () => {
  const r = await rig();
  await putTask(r.state, 'SF-1');
  await putJob(r.jobs, jobOf({ state: 'pushed', mr: MR }), [[null, 'starting', 0, T0], ['ready_for_human_review', 'pushed', 1, T0]]);
  let merges = 0;
  r.load.value = 99;
  const land = new Evidenced(r.ports({
    mergeMergeRequest: async (_w, _t, landing) => {
      merges += 1;
      landing.onOutcome({ outcome: 'timed_out', diagnostic: 'timed out', outputTail: [] });
      throw new FactoryError('mr_check_failed', 'timed out');
    },
  }));
  await land.pass();
  r.clock.now += CHECK_RETRY_CAP_MS - 1;
  await land.pass();
  assert.equal(merges, 1);
  r.clock.now += 1;
  await land.pass();
  assert.equal(merges, 2);
});

test('a conflict goes to the recovery at once; a cancelled check leaves the job pushed and releases the revision', async () => {
  const r = await rig();
  await putTask(r.state, 'SF-1');
  await putJob(r.jobs, jobOf({ state: 'pushed', mr: MR }), [[null, 'starting', 0, T0], ['ready_for_human_review', 'pushed', 1, T0]]);
  const land = new Evidenced(r.ports({
    mergeMergeRequest: async (_w, _t, landing) => {
      landing.onOutcome({ outcome: 'conflict', diagnostic: 'The merge conflicted in README.md.', outputTail: [] });
      throw new FactoryError('mr_check_failed', 'conflict');
    },
  }));
  await land.pass();
  assert.equal(r.recovered.length, 1);
  assert.match(r.recovered[0]!.fix, /conflicted with the base/);

  const c = await rig();
  await putTask(c.state, 'SF-1');
  await putJob(c.jobs, jobOf({ state: 'pushed', mr: MR }), [[null, 'starting', 0, T0], ['ready_for_human_review', 'pushed', 1, T0]]);
  const cancelled = new Evidenced(c.ports({
    mergeMergeRequest: async (_w, _t, landing) => {
      landing.onOutcome({ outcome: 'aborted', diagnostic: undefined, outputTail: [] });
      throw new FactoryError('runner_stopping', 'cancelled');
    },
  }));
  await cancelled.pass();
  const id = landingId({ workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: SHA });
  assert.deepEqual([(await readLanding(c.state, id))!.status, (await readLanding(c.state, id))!.result?.code], ['finished', 'cancelled']);
  assert.equal((await c.jobs.read(WS, 'SF-1'))!.state, 'pushed');
  assert.deepEqual(c.recovered, []);
  // The revision is not attempted again.
  await cancelled.pass();
  assert.equal((await listLandings(c.state)).records.length, 1);
});

test('a forge error on the merge (502) lands only when origin\'s fetched base contains the attempted commit', async () => {
  const w = await world();
  for (const merged of [false, true]) {
    if (merged) {
      git(w.pusher, 'fetch', '-q', 'origin', 'SF-1-x');
      git(w.pusher, 'merge', '-q', '--no-ff', '--no-edit', 'origin/SF-1-x');
      git(w.pusher, 'push', '-q', 'origin', 'main');
    }
    const r = await rig(w.repo);
    await putTask(w.repo, 'SF-1');
    await putJob(r.jobs, jobOf({ state: 'pushed', mr: MR, prepared_commit: w.sha }), [[null, 'starting', 0, T0], ['ready_for_human_review', 'pushed', 1, T0]]);
    const { baseContains: _fake, ...ports } = r.ports({
      remoteTip: async () => w.sha,
      mergeMergeRequest: async (_wn, _t, landing) => {
        landing.onOutcome({ outcome: 'passed', diagnostic: undefined, outputTail: [] });
        throw new FactoryError('mr_merge_failed', 'GitHub answered 502.');
      },
    });
    await new Evidenced(ports).pass();
    const id = landingId({ workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: w.sha });
    const record = (await readLanding(r.state, id))!;
    if (merged) {
      assert.equal(record.status, 'planner_wait');
      assert.deepEqual(r.calls.slice(-2), ['mark', 'archive']);
    } else {
      assert.deepEqual([record.status, record.result?.code], ['finished', 'mr_merge_failed']);
      assert.ok(!r.calls.includes('mark'));
    }
  }
});

test('stale tips: origin\'s branch is not the attempted commit, so nothing is merged and the revision goes to the user', async () => {
  const r = await rig();
  await putTask(r.state, 'SF-1');
  await putJob(r.jobs, jobOf({ state: 'pushed', mr: MR }), [[null, 'starting', 0, T0], ['ready_for_human_review', 'pushed', 1, T0]]);
  await new Evidenced(r.ports({ remoteTip: async () => 'e'.repeat(40) })).pass();
  assert.ok(!r.calls.some((call) => call.startsWith('merge')));
  const id = landingId({ workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: SHA });
  assert.equal((await readLanding(r.state, id))!.result?.code, 'remote_moved');
  assert.deepEqual(r.notes.map(([action]) => action), ['refused']);
});

test('claims wait while sf update runs or the run queue is held', async () => {
  const r = await rig();
  await putTask(r.state, 'SF-1');
  await putJob(r.jobs, jobOf(), READY);
  await new Evidenced(r.ports({ updating: () => true })).pass();
  await new Evidenced(r.ports({ queueHeld: async () => true })).pass();
  assert.deepEqual(r.calls, []);
});

test('archive replay: a job archived before an interruption is found by its created_at and its Task file\'s move resumed', async () => {
  const r = await rig();
  await putJob(r.jobs, jobOf({ state: 'pushed', mr: { ...MR, state: 'merged' } }), []);
  const name = await r.jobs.archive(WS, 'SF-1');
  const key = { workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: SHA };
  const id = landingId(key);
  await writeLanding(r.state, id, {
    key, status: 'archiving', ready_at: T0, retries: 0, check_deadline: null, update_deadline: null, update_started_at: null, request_id: null,
    merge_commit: null, archive_dir: null, mr: null, updater: null, steps: {}, result: null,
  });
  await new Evidenced(r.ports()).pass();
  const record = (await readLanding(r.state, id))!;
  assert.deepEqual([record.status, record.archive_dir], ['planner_wait', `jobs/${WS}/${name}`]);
  assert.deepEqual(r.calls, ['archive task']);
});

test('the planner wait: ten quiet minutes or the two-hour cap; an updater that never takes its record, a failed or interrupted update, hold the run queue', async () => {
  const r = await rig();
  const key = { workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: SHA };
  const id = landingId(key);
  const base: LandingRecord = {
    key, status: 'planner_wait', ready_at: T0, retries: 0, check_deadline: null, update_deadline: new Date(r.clock.now + UPDATE_CAP_MS).toISOString(),
    update_started_at: null, request_id: null, merge_commit: null, archive_dir: `jobs/${WS}/SF-1.20261213T100000Z`, mr: null, updater: null, steps: {}, result: null,
  };
  await writeLanding(r.state, id, base);
  let activity = r.clock.now;
  let alive = true;
  const land = new Evidenced(r.ports({ plannerActivity: async () => activity, updaterAlive: () => alive }));
  // A planner keeps working: no update until the cap.
  for (let minutes = 0; minutes < 120; minutes += 30) {
    activity = r.clock.now - 60_000;
    await land.pass();
    r.clock.now += 30 * 60_000;
  }
  assert.deepEqual(r.spawned, []);
  activity = r.clock.now - 60_000;
  await land.pass();
  assert.deepEqual([r.spawned, r.holds], [[id], [ownHold(base, id)]]); // the landing's own hold, taken before the spawn
  // Never taken to updating: interrupted after a minute, the own hold swapped for the failure hold.
  r.clock.now += UPDATER_START_MS;
  await land.pass();
  assert.equal(r.holds.length, 2);
  assert.match(r.holds[1]!, /update_interrupted/);
  assert.equal(r.queue.reason, r.holds[1]);
  assert.equal((await readLanding(r.state, id))!.result?.code, 'update_interrupted');
  // A smoke that failed: held; an updater that died without an outcome: held (the user released the hold before each).
  for (const [result, dead, code] of [[{ code: 'smoke_failed', reason: 'The smoke failed.' }, false, 'smoke_failed'], [null, true, 'update_interrupted']] as const) {
    r.queue.reason = null;
    await writeLanding(r.state, id, { ...base, status: 'updating', updater: { pid: 99999999, start: 'x' }, result });
    alive = !dead;
    await land.pass();
    assert.equal((await readLanding(r.state, id))!.result?.code, code);
  }
  assert.equal(r.holds.length, 4);
  assert.deepEqual(r.notes.map(([action]) => action), ['held', 'held', 'held']);
  // A failure on a queue held already (here the last failure's, not released): no second hold, the one there stays.
  const there = r.queue.reason;
  await writeLanding(r.state, id, { ...base, status: 'updating', updater: { pid: 1, start: 'x' }, result: { code: 'update_failed', reason: 'The build failed.' } });
  await land.pass();
  assert.deepEqual([r.holds.length, r.queue.reason, r.notes.at(-1)?.[0]], [4, there, 'held']);
  assert.match(r.notes.at(-1)![1], /held by someone else already: that hold stays as it is/);
  // A refusal before anything was pulled (a drain that timed out) is reported, not held, and leaves the hold there as it is.
  await writeLanding(r.state, id, { ...base, status: 'updating', updater: { pid: 1, start: 'x' }, result: { code: 'drain_timeout', reason: 'did not settle' } });
  await land.pass();
  assert.deepEqual([r.holds.length, r.queue.reason, r.notes.at(-1)?.[0], (await readLanding(r.state, id))!.status], [4, there, 'refused', 'finished']);
});

test('an updater that took its record past the start limit is followed, not declared interrupted', async () => {
  const r = await rig();
  const key = { workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: SHA };
  const id = landingId(key);
  await writeLanding(r.state, id, {
    key, status: 'updating', ready_at: T0, retries: 0, check_deadline: null, update_deadline: null, update_started_at: new Date(r.clock.now - 10 * UPDATER_START_MS).toISOString(),
    request_id: null, merge_commit: null, archive_dir: `jobs/${WS}/SF-1.20261213T100000Z`, mr: null, updater: { pid: 1, start: 'x' }, steps: {}, result: null,
  });
  await new Evidenced(r.ports()).pass();
  assert.deepEqual([(await readLanding(r.state, id))!.status, r.holds], ['updating', []]);
});

test('sf update --landing takes an archived record to updating with its pid before any gate, records each step and the outcome; any other status is refused', async () => {
  const state = await fresh('updater');
  const key = { workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: SHA };
  const id = landingId(key);
  const base: LandingRecord = {
    key, status: 'pending', ready_at: T0, retries: 0, check_deadline: null, update_deadline: null, update_started_at: null, request_id: null,
    merge_commit: null, archive_dir: null, mr: null, updater: null, steps: {}, result: null,
  };
  await writeLanding(state, id, base);
  const options = { stateDir: state } as unknown as UpdateOptions;
  await assert.rejects(runLandingUpdate(options, id, { pid: 4242, start: 's' }), (error: unknown) => error instanceof FactoryError && error.code === 'landing_not_updatable');
  await assert.rejects(runLandingUpdate(options, 'nope', { pid: 4242, start: 's' }), (error: unknown) => error instanceof FactoryError && error.code === 'landing_not_found');
  // An install that is not a Git clone: the refusal is the recorded outcome.
  await writeLanding(state, id, { ...base, status: 'planner_wait', archive_dir: `jobs/${WS}/SF-1.20261213T100000Z`, update_started_at: T0 });
  const install = await fresh('updater-install');
  const lines: string[] = [];
  await assert.rejects(runLandingUpdate({
    stateDir: state, install, packageDir: '', mode: 'update', smoke: true, print: (line) => lines.push(line),
    server: { answers: async () => false, request: async () => ({ ok: true, result: null }) },
    service: { installed: async () => false, active: async () => false, restart: async () => undefined, start: async () => undefined },
    npm: async () => ({ code: 0, output: '' }), runSmoke: async () => true,
  }, id, { pid: 4242, start: 's' }));
  const record = (await readLanding(state, id))!;
  assert.deepEqual([record.status, record.updater, record.update_started_at], ['updating', { pid: 4242, start: 's' }, T0]);
  assert.ok(record.result !== null && record.result.code !== 'updated');
});

test('the merge check\'s observer gets the outcome, the refusal\'s diagnostic and the last 60 lines of the run\'s output, apart from the refusal\'s 20', async () => {
  const w = await world();
  const home = await fresh('observer-home');
  await writeFile(join(home, '.gitconfig'), '[user]\n\tname = t\n\temail = t@example.invalid\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n');
  process.env.HOME = home;
  if (!(process.env.PATH ?? '').startsWith(`${fakeBwrapBin}${delimiter}`)) {
    process.env.PATH = `${fakeBwrapBin}${delimiter}${process.env.PATH ?? ''}`;
  }
  const state = await fresh('observer-state');
  const jobs = new JobStore(state);
  await jobs.write(jobOf({ state: 'pushed', mr: MR, prepared_commit: w.sha }));
  const command = 'i=1; while [ $i -le 100 ]; do echo "out $i"; i=$((i+1)); done; exit 1';
  const workspace: Workspace = { name: WS, readCheckout: w.repo, workCheckout: w.repo, testCommand: command };
  const ports = {
    store: { jobs, job: async (wn: string, t: string) => (await jobs.read(wn, t))!, transition: async () => { throw new Error('no transition'); } },
    locks: { locked: <T>(work: () => Promise<T>) => work(), gitLocked: <T>(_n: string, work: () => Promise<T>) => work(), lockProc: undefined },
    sessions: { live: new Map(), reviews: new Map(), appendLive: async () => undefined, afterSession: async () => undefined },
    settings: { config: { stateDir: state, worktreeRoot: join(state, 'worktrees'), testTimeoutMs: 60_000 }, handbook: '', resolve: async () => workspace, maxRunning: undefined, archiveTicket: undefined },
    stop: { isStopping: () => false, setStopping: () => undefined },
  };
  const seen: MergeCheckObservation[] = [];
  const checks = new MergeChecks(ports as unknown as ConstructorParameters<typeof MergeChecks>[0]);
  await assert.rejects(checks.merge(WS, 'SF-1', async () => undefined, async () => 'merged', { onOutcome: (observed) => {
    seen.push(observed);
  } }), (error: unknown) => error instanceof FactoryError && error.code === 'mr_check_failed');
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.outcome, 'failed');
  assert.deepEqual(seen[0]!.outputTail, Array.from({ length: 60 }, (_, index) => `out ${index + 41}`));
  // The refusal quotes its own last 20 lines at most.
  assert.match(seen[0]!.diagnostic!, /^The change fails on main as it is now/);
  assert.match(seen[0]!.diagnostic!, /out 81\n/);
  assert.doesNotMatch(seen[0]!.diagnostic!, /out 79\n/);
});

// A JobStorePort over a JobStore for the recovery: every state change checked against JOB_TRANSITIONS.
function storePort(jobs: JobStore, notes: Array<string | undefined>): JobStorePort {
  return {
    jobs,
    job: async (w, t) => {
      const job = await jobs.read(w, t);
      if (job === undefined) {
        throw new FactoryError('job_not_found', 'none');
      }
      return job;
    },
    transition: async (job, to, action, error, _lines, note) => {
      checkTransition(job.state, to, action);
      notes.push(note?.note);
      const { error: _old, ...rest } = job;
      const next: Job = { ...rest, state: to, updated_at: now(), ...(error !== undefined ? { error } : {}) };
      await jobs.write(next);
      await jobs.appendEvent(job.workspace, job.ticket, { ts: next.updated_at, iteration: next.iteration, state: { from: job.state, to, ...(error !== undefined ? { error } : {}) } });
      return next;
    },
  };
}

const locks: LockPort = { locked: (work) => work(), gitLocked: (_name, work) => work(), lockProc: undefined };

// A forge whose merge request #7 answers with state.
const fakeForge = (state: 'open' | 'closed' | 'merged'): Forge => ({ kind: 'github', name: 'GitHub', status: async () => ({ number: 7, url: MR.url, state, draft: false, mergeable: true }) }) as unknown as Forge;

interface RecoveryRig {
  w: Awaited<ReturnType<typeof world>>;
  jobs: JobStore;
  state: string;
  recovery: LandingRecovery;
  fixes: Array<{ content: string; state: JobState }>;
  sent: string[];
  notes: Array<string | undefined>;
  id: string;
  worktree: string;
}

// A pushed job of the world's branch with an open merge request, its landing record in recovering.
async function recoveryRig(readme?: string): Promise<RecoveryRig> {
  const w = await world(readme);
  const state = await fresh('recovery-state');
  const jobs = new JobStore(state);
  const worktree = join(state, 'worktrees', WS, 'SF-1');
  await mkdir(join(state, 'worktrees', WS), { recursive: true });
  const job = jobOf({ state: 'pushed', mr: MR, prepared_commit: w.sha, base_commit: git(w.repo, 'rev-parse', 'main').trim() });
  await jobs.write(job);
  const key = { workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: w.sha };
  const id = landingId(key);
  await writeLanding(state, id, {
    key, status: 'recovering', ready_at: T0, retries: 1, check_deadline: null, update_deadline: null, update_started_at: null, request_id: null,
    merge_commit: null, archive_dir: null, mr: { host: MR.host, number: MR.number, url: MR.url }, updater: null, steps: {}, result: null,
  });
  const fixes: Array<{ content: string; state: JobState }> = [];
  const sent: string[] = [];
  const notes: Array<string | undefined> = [];
  const store = storePort(jobs, notes);
  const workspace: Workspace = { name: WS, readCheckout: w.repo, workCheckout: w.repo, autoLand: true };
  const settings = { config: { stateDir: state, forge: {} }, handbook: '', resolve: async () => workspace, maxRunning: undefined, archiveTicket: undefined } as unknown as SettingsPort;
  const recovery = new LandingRecovery(store, locks, settings, () => ({
    worktreePath: () => worktree,
    fix: async (current, content, options, note) => {
      assert.equal(options.fromLanding, true);
      fixes.push({ content, state: current.state });
      // As TurnsPart's fix: from pushed by recover_landing, from working without a change of state.
      await applyRecoveryFix(store, { ...current, fixes: current.fixes + 1 }, note);
      return { iteration: current.iteration + 1, check_after_minutes: 5 };
    },
    session: () => ({ send: (prompt: string) => sent.push(prompt) }) as unknown as ImplementerSession,
    forge: async () => fakeForge('open'),
  }));
  return { w, jobs, state, recovery, fixes, sent, notes, id, worktree };
}

test('recovery with an unchanged base: the worktree back on the pushed commit, the Fix sent once by recover_landing (rule), reviewed against the base', async () => {
  const x = await recoveryRig();
  await x.recovery.recoverInRunner(WS, 'SF-1', { landing_id: x.id, fix: 'Make it pass.' });
  const job = (await x.jobs.read(WS, 'SF-1'))!;
  const main = git(x.w.repo, 'rev-parse', 'origin/main').trim();
  assert.equal(job.state, 'working');
  assert.deepEqual(job.landing_recovery, { landing_id: x.id, pushed_sha: x.w.sha, base_sha: main, fix_parent_sha: x.w.sha, mr: { host: MR.host, number: MR.number, url: MR.url } });
  assert.deepEqual([job.prepared_commit, job.base_commit, job.worktree], [null, main, x.worktree]);
  assert.equal(git(x.worktree, 'rev-parse', 'HEAD').trim(), x.w.sha);
  assert.deepEqual(x.fixes, [{ content: 'Make it pass.', state: 'pushed' }]);
  assert.deepEqual(x.notes, ['auto_land: recovery']);
  assert.deepEqual(await basePreparations(x.jobs), [['merge', 'current', x.id, []]]);
  // A second request of the same landing, once dispatched (the job left pushed), is refused; another landing's on a working job too.
  await assert.rejects(x.recovery.recoverInRunner(WS, 'SF-1', { landing_id: x.id, fix: 'again' }), (error: unknown) => error instanceof FactoryError && error.code === 'landing_recovered');
  assert.throws(() => x.recovery.check(job, 'f'.repeat(64)), (error: unknown) => error instanceof FactoryError && error.code === 'invalid_state');
  // Still pushed with the record (cut off before the dispatch): taken up again.
  x.recovery.check({ ...job, state: 'pushed' }, x.id);
});

test('recovery with a moved base merges main in with a merge commit (no rebase); the Clean commit goes on top, the reviewed tree checked; the push is a plain fast-forward of the same merge request', async () => {
  const x = await recoveryRig();
  const main = x.w.moveMain('other.txt', 'other\n');
  await x.recovery.recoverInRunner(WS, 'SF-1', { landing_id: x.id, fix: 'Fix it.' });
  let job = (await x.jobs.read(WS, 'SF-1'))!;
  const merge = git(x.worktree, 'rev-parse', 'HEAD').trim();
  assert.deepEqual(git(x.worktree, 'rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ').slice(1), [x.w.sha, main]);
  assert.deepEqual([job.landing_recovery?.fix_parent_sha, job.landing_recovery?.base_sha, job.base_commit], [merge, main, main]);
  assert.deepEqual(await basePreparations(x.jobs), [['merge', 'done', x.id, []]]);
  // The Fix's change, its reviewed tree, and the one Clean commit on the merge.
  await writeFile(join(x.worktree, 'feature.txt'), 'feature, fixed\n');
  git(x.worktree, 'add', '-A');
  const reviewed = git(x.worktree, 'write-tree').trim();
  git(x.worktree, 'reset', '-q');
  const wrong = await commitOnPushedBranch(x.worktree, { parent: merge, mrText: 'feat(SF-1): The feature\n\n## What\nIt.\n', reviewedTree: 'f'.repeat(40) });
  assert.equal(wrong.kind, 'unreviewed');
  assert.deepEqual((await commitOnPushedBranch(x.worktree, { parent: x.w.sha, mrText: 'x', reviewedTree: reviewed })).kind, 'failed');
  assert.deepEqual(await commitOnPushedBranch(x.worktree, { parent: merge, mrText: 'feat(SF-1): The feature\n\n## What\nIt.\n', reviewedTree: reviewed }), { kind: 'ready' });
  const clean = git(x.worktree, 'rev-parse', 'HEAD').trim();
  assert.equal(git(x.worktree, 'rev-parse', 'HEAD^{tree}').trim(), reviewed);
  assert.deepEqual(git(x.worktree, 'rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ').slice(1), [merge]);
  job = { ...job, state: 'ready_for_human_review', prepared_commit: clean };
  const ports = { forge: async () => fakeForge('open'), gitLocked: <T>(work: () => Promise<T>) => work() };
  // The checks before the push: one commit on the merge, the pushed commit and the base in it, the same open merge request, origin unmoved.
  await checkRecoveryPush(ports, { ...job, mr: MR }, x.w.repo, clean);
  await assert.rejects(checkRecoveryPush(ports, { ...job, mr: MR }, x.w.repo, merge), (error: unknown) => error instanceof FactoryError && error.code === 'landing_recovery_mismatch');
  await assert.rejects(checkRecoveryPush({ ...ports, forge: async () => fakeForge('closed') }, { ...job, mr: MR }, x.w.repo, clean), (error: unknown) => error instanceof FactoryError && error.code === 'landing_recovery_mismatch');
  await assert.rejects(checkRecoveryPush(ports, { ...job, mr: { ...MR, number: 8 } }, x.w.repo, clean), (error: unknown) => error instanceof FactoryError && error.code === 'landing_recovery_mismatch');
  // A plain push: a fast-forward of origin's branch, the base untouched.
  git(x.w.repo, 'push', '-q', 'origin', 'SF-1-x');
  assert.equal(execFileSync('git', ['--git-dir', x.w.bare, 'rev-parse', 'SF-1-x'], { encoding: 'utf8' }).trim(), clean);
  assert.equal(execFileSync('git', ['--git-dir', x.w.bare, 'rev-parse', 'main'], { encoding: 'utf8' }).trim(), main);
  assert.equal(execFileSync('git', ['--git-dir', x.w.bare, 'merge-base', '--is-ancestor', x.w.sha, 'SF-1-x']).toString(), '');
  // That push again, cut off before the job was saved as pushed: origin's branch is the commit already.
  await checkRecoveryPush(ports, { ...job, mr: MR }, x.w.repo, clean);
  // Origin moved meanwhile: refused.
  execFileSync('git', ['--git-dir', x.w.bare, 'update-ref', 'refs/heads/SF-1-x', main]);
  await assert.rejects(checkRecoveryPush(ports, { ...job, mr: MR }, x.w.repo, clean), (error: unknown) => error instanceof FactoryError && /origin's branch/.test(error.message));
});

test('recovery with a conflict: the merge conflict turn, then the merge committed by the factory and the Fix; markers left abort the merge and stop the job (mr_conflict)', async () => {
  for (const resolved of [true, false]) {
    const x = await recoveryRig('hello from the branch\n');
    x.w.moveMain('README.md', 'hello from main\n');
    await x.recovery.recoverInRunner(WS, 'SF-1', { landing_id: x.id, fix: 'The Fix after the merge.' });
    let job = (await x.jobs.read(WS, 'SF-1'))!;
    assert.deepEqual([job.state, job.landing_recovery?.fix_parent_sha], ['working', null]);
    assert.equal(x.sent.length, 1);
    assert.match(x.sent[0]!, /^The factory's merge of origin\/main \([0-9a-f]{40}\) into the pushed branch of SF-1 stopped with conflicts in these files:\n- README\.md\n/);
    assert.deepEqual(x.fixes, []);
    assert.equal(await readFile(join(x.jobs.dir(WS, 'SF-1'), LANDING_FIX_FILE), 'utf8'), 'The Fix after the merge.');
    assert.equal(await x.recovery.inMergeConflict(job, x.worktree), true);
    // The conflict is recorded with its files, under the landing's id.
    assert.deepEqual(await basePreparations(x.jobs), [['merge', 'failed', x.id, ['README.md']]]);
    await writeFile(join(x.worktree, 'README.md'), resolved ? 'hello from both\n' : '<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> main\n');
    const live = { cwd: x.worktree } as Live;
    await x.recovery.mergeConflictIdle(job, live, { ok: true } as IdleOutcome);
    job = (await x.jobs.read(WS, 'SF-1'))!;
    // Resolved: done, the files kept; markers left: failed again.
    assert.deepEqual((await basePreparations(x.jobs)).at(-1), ['merge', resolved ? 'done' : 'failed', x.id, ['README.md']]);
    if (resolved) {
      const head = git(x.worktree, 'rev-parse', 'HEAD').trim();
      assert.equal(git(x.worktree, 'rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ').length, 3);
      assert.deepEqual([job.state, job.landing_recovery?.fix_parent_sha], ['working', head]);
      assert.deepEqual(x.fixes, [{ content: 'The Fix after the merge.', state: 'working' }]);
      await assert.rejects(readFile(join(x.jobs.dir(WS, 'SF-1'), LANDING_FIX_FILE)), { code: 'ENOENT' });
    } else {
      assertKeptOnPushedPath(x, job);
    }
  }
});

// After an aborted merge the job stays on the pushed branch's path: stopped with mr_conflict, nothing prepared, the merge gone, and
// landing_recovery kept with its Clean commit to sit on the pushed commit and the base the pushed commit holds (also base_commit).
function assertKeptOnPushedPath(x: RecoveryRig, job: Job): void {
  const held = git(x.w.repo, 'merge-base', x.w.sha, 'origin/main').trim();
  assert.deepEqual([job.state, job.error?.code, job.prepared_commit, job.base_commit], ['needs_human', 'mr_conflict', null, held]);
  assert.deepEqual(job.landing_recovery, { landing_id: x.id, pushed_sha: x.w.sha, base_sha: held, fix_parent_sha: x.w.sha, mr: { host: MR.host, number: MR.number, url: MR.url } });
  assert.equal(git(x.worktree, 'rev-parse', 'HEAD').trim(), x.w.sha);
  assert.throws(() => git(x.worktree, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD'));
  assert.deepEqual(x.fixes, []);
}

test('a merge conflict turn whose runner ended (sf serve restarted), or that undid the merge itself: the merge aborted, the job stopped with mr_conflict, still on the pushed branch\'s path', async () => {
  const x = await recoveryRig('hello from the branch\n');
  x.w.moveMain('README.md', 'hello from main\n');
  await x.recovery.recoverInRunner(WS, 'SF-1', { landing_id: x.id, fix: 'Fix.' });
  await x.recovery.orphaned((await x.jobs.read(WS, 'SF-1'))!);
  assertKeptOnPushedPath(x, (await x.jobs.read(WS, 'SF-1'))!);
  await assert.rejects(readFile(join(x.jobs.dir(WS, 'SF-1'), LANDING_FIX_FILE)), { code: 'ENOENT' });
  // A turn that ran git merge --abort itself: no merge in progress at its end, so nothing is published.
  const y = await recoveryRig('hello from the branch\n');
  y.w.moveMain('README.md', 'hello from main\n');
  await y.recovery.recoverInRunner(WS, 'SF-1', { landing_id: y.id, fix: 'Fix.' });
  git(y.worktree, 'merge', '--abort');
  const job = (await y.jobs.read(WS, 'SF-1'))!;
  assert.equal(await y.recovery.inMergeConflict(job, y.worktree), true);
  await y.recovery.mergeConflictIdle(job, { cwd: y.worktree } as Live, { ok: true } as IdleOutcome);
  assertKeptOnPushedPath(y, (await y.jobs.read(WS, 'SF-1'))!);
});

for (const { file, title } of [
  { file: 'other.txt', title: 'main brought in, over which git merge --abort fails' },
  { file: 'feature.txt', title: 'main never touched, whose edit git merge --abort keeps' },
]) {
  test(`a merge conflict turn that left markers and edited a file ${title}: the branch and the worktree back on the pushed commit all the same`, async () => {
    const x = await recoveryRig('hello from the branch\n');
    x.w.moveMain('other.txt', 'other\n');
    x.w.moveMain('README.md', 'hello from main\n');
    await x.recovery.recoverInRunner(WS, 'SF-1', { landing_id: x.id, fix: 'Fix.' });
    await writeFile(join(x.worktree, file), 'edited in the turn\n');
    await x.recovery.mergeConflictIdle((await x.jobs.read(WS, 'SF-1'))!, { cwd: x.worktree } as Live, { ok: true } as IdleOutcome);
    assertKeptOnPushedPath(x, (await x.jobs.read(WS, 'SF-1'))!);
    assert.equal(git(x.worktree, 'status', '--porcelain'), '');
  });
}

test('a merge conflict turn given up while Git cannot reset its worktree: the stop says so, the job still in that turn with its Fix kept; the end of the next turn puts the branch back', async () => {
  const x = await recoveryRig('hello from the branch\n');
  x.w.moveMain('README.md', 'hello from main\n');
  await x.recovery.recoverInRunner(WS, 'SF-1', { landing_id: x.id, fix: 'Fix.' });
  const working = (await x.jobs.read(WS, 'SF-1'))!;
  // Another Git holds the worktree's index.
  const lock = join(git(x.worktree, 'rev-parse', '--absolute-git-dir').trim(), 'index.lock');
  await writeFile(lock, '');
  await x.recovery.mergeConflictIdle(working, { cwd: x.worktree } as Live, { ok: true } as IdleOutcome);
  const stuck = (await x.jobs.read(WS, 'SF-1'))!;
  assert.deepEqual([stuck.state, stuck.error?.code, stuck.landing_recovery, stuck.base_commit], ['needs_human', 'mr_conflict', working.landing_recovery, working.base_commit]);
  assert.match(stuck.error!.message, new RegExp(`^The branch SF-1-x could not be put back on the pushed ${x.w.sha}: [^]*index\\.lock[^]*conflict markers are left in README\\.md\\.$`));
  assert.equal(await readFile(join(x.jobs.dir(WS, 'SF-1'), LANDING_FIX_FILE), 'utf8'), 'Fix.');
  // The user's message once the lock is gone, whose turn leaves the markers too.
  await rm(lock);
  await x.jobs.write({ ...stuck, state: 'working' });
  await x.recovery.mergeConflictIdle((await x.jobs.read(WS, 'SF-1'))!, { cwd: x.worktree } as Live, { ok: true } as IdleOutcome);
  assertKeptOnPushedPath(x, (await x.jobs.read(WS, 'SF-1'))!);
});

test('a turn that ends over a merge committed already, its Fix not sent then: the Fix is sent, the merge kept', async () => {
  const x = await recoveryRig('hello from the branch\n');
  x.w.moveMain('README.md', 'hello from main\n');
  await x.recovery.recoverInRunner(WS, 'SF-1', { landing_id: x.id, fix: 'The Fix after the merge.' });
  await writeFile(join(x.worktree, 'README.md'), 'hello from both\n');
  assert.ok('commit' in (await commitMerge(x.worktree, ['README.md'])));
  const head = git(x.worktree, 'rev-parse', 'HEAD').trim();
  await x.recovery.mergeConflictIdle((await x.jobs.read(WS, 'SF-1'))!, { cwd: x.worktree } as Live, { ok: true } as IdleOutcome);
  const job = (await x.jobs.read(WS, 'SF-1'))!;
  assert.deepEqual([job.state, job.landing_recovery?.fix_parent_sha, x.fixes], ['working', head, [{ content: 'The Fix after the merge.', state: 'working' }]]);
});

test('finishMerge: the Fix goes on over a merge the conflict turn\'s end committed, once; false while the conflict is not resolved and out of that turn', async () => {
  const x = await recoveryRig('hello from the branch\n');
  const main = x.w.moveMain('README.md', 'hello from main\n');
  assert.equal(await x.recovery.finishMerge((await x.jobs.read(WS, 'SF-1'))!), false);
  await x.recovery.recoverInRunner(WS, 'SF-1', { landing_id: x.id, fix: 'The Fix after the merge.' });
  const job = (await x.jobs.read(WS, 'SF-1'))!;
  assert.equal(await x.recovery.finishMerge(job), false);
  await writeFile(join(x.worktree, 'README.md'), 'hello from both\n');
  assert.equal(await x.recovery.finishMerge(job), false);
  assert.ok('commit' in (await commitMerge(x.worktree, ['README.md'])));
  assert.equal(await x.recovery.finishMerge(job), true);
  const head = git(x.worktree, 'rev-parse', 'HEAD').trim();
  assert.deepEqual(git(x.worktree, 'rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ').slice(1), [x.w.sha, main]);
  const done = (await x.jobs.read(WS, 'SF-1'))!;
  assert.deepEqual([done.state, done.landing_recovery?.fix_parent_sha, x.fixes], ['working', head, [{ content: 'The Fix after the merge.', state: 'working' }]]);
  await assert.rejects(readFile(join(x.jobs.dir(WS, 'SF-1'), LANDING_FIX_FILE)), { code: 'ENOENT' });
  assert.equal(await x.recovery.finishMerge(done), false);
});

test('a recovery cut off between its metadata and the Fix\'s dispatch: the job still pushed is taken up again once (its unpushed merge undone), and sf serve dispatches again instead of counting it recovered', async () => {
  const x = await recoveryRig();
  const main = x.w.moveMain('other.txt', 'other\n');
  // The cut: the worktree attached with the merge committed on the branch, job.json holding this landing's record, still pushed.
  git(x.w.repo, 'fetch', '-q', 'origin');
  git(x.w.repo, 'worktree', 'add', '-q', x.worktree, 'SF-1-x');
  git(x.worktree, 'merge', '-q', '--no-ff', '--no-edit', main);
  const stale = git(x.worktree, 'rev-parse', 'HEAD').trim();
  const pushed = (await x.jobs.read(WS, 'SF-1'))!;
  const cut: Job = { ...pushed, worktree: x.worktree, prepared_commit: null, base_commit: main, landing_recovery: { landing_id: x.id, pushed_sha: x.w.sha, base_sha: main, fix_parent_sha: stale, mr: { host: MR.host, number: MR.number, url: MR.url } } };
  await x.jobs.write(cut);
  // sf serve: still pushed, so not counted as recovered: dispatched again with the kept Fix.
  const r = await rig();
  const dispatched: Array<{ landing_id: string; fix: string }> = [];
  const record = (await readLanding(x.state, x.id))!;
  await writeLanding(r.state, x.id, record);
  await writeFile(join(r.state, 'auto-land', `${x.id}.json.fix`), 'The kept Fix.');
  await new Evidenced(r.ports({ jobs: x.jobs, recover: async (_w, _t, request) => void dispatched.push(request) })).pass();
  assert.deepEqual(dispatched, [{ landing_id: x.id, fix: 'The kept Fix.' }]);
  assert.equal((await readLanding(r.state, x.id))!.result?.code, 'recovery');
  // The runner takes it up: the unpushed merge undone, the attempt run again, the Fix sent once from pushed.
  x.recovery.check(cut, x.id);
  await x.recovery.recoverInRunner(WS, 'SF-1', { landing_id: x.id, fix: 'The kept Fix.' });
  const job = (await x.jobs.read(WS, 'SF-1'))!;
  assert.deepEqual(x.fixes, [{ content: 'The kept Fix.', state: 'pushed' }]);
  assert.equal(job.state, 'working');
  assert.deepEqual(git(x.worktree, 'rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ').slice(1), [x.w.sha, main]);
  assert.equal(job.landing_recovery?.fix_parent_sha, git(x.worktree, 'rev-parse', 'HEAD').trim());
  // Dispatched: the job left pushed; a second request of the landing is refused, and sf serve counts it recovered.
  assert.throws(() => x.recovery.check(job, x.id), (error: unknown) => error instanceof FactoryError && error.code === 'landing_recovered');
  await writeLanding(r.state, x.id, record);
  await new Evidenced(r.ports({ jobs: x.jobs, recover: async (_w, _t, request) => void dispatched.push(request) })).pass();
  assert.equal(dispatched.length, 1);
});

test('recovery refuses stale tips and another run, before anything changes', async () => {
  const x = await recoveryRig();
  // Origin's branch moved after the check.
  git(x.w.pusher, 'fetch', '-q', 'origin', 'SF-1-x');
  git(x.w.pusher, 'checkout', '-q', '-b', 'SF-1-x', 'origin/SF-1-x');
  await writeFile(join(x.w.pusher, 'extra.txt'), 'x\n');
  git(x.w.pusher, 'add', 'extra.txt');
  git(x.w.pusher, 'commit', '-q', '-m', 'extra');
  git(x.w.pusher, 'push', '-q', 'origin', 'SF-1-x');
  await assert.rejects(x.recovery.recoverInRunner(WS, 'SF-1', { landing_id: x.id, fix: 'x' }), (error: unknown) => error instanceof FactoryError && error.code === 'landing_recovery_mismatch' && /branch tips/.test(error.message));
  const job = (await x.jobs.read(WS, 'SF-1'))!;
  assert.deepEqual([job.state, job.landing_recovery, job.prepared_commit], ['pushed', undefined, x.w.sha]);
  // Another run of the ticket: refused.
  await x.jobs.write({ ...job, created_at: '2026-12-13T09:59:00.000Z' });
  await assert.rejects(x.recovery.recoverInRunner(WS, 'SF-1', { landing_id: x.id, fix: 'x' }), (error: unknown) => error instanceof FactoryError && error.code === 'landing_recovery_mismatch');
});

test('mergeBase and commitMerge: unchanged, merged and conflict; a commit of a resolution', async () => {
  const w = await world('branch readme\n');
  git(w.repo, 'checkout', '-q', 'SF-1-x');
  const main = git(w.repo, 'rev-parse', 'origin/main').trim();
  assert.deepEqual(await mergeBase(w.repo, 'main', main), { kind: 'unchanged' });
  assert.equal((await mergeBase(w.repo, 'main', 'f'.repeat(40))).kind, 'failed');
  // The base has a file where the worktree has an ignored folder, and a folder where it has an ignored file.
  await appendFile(join(w.repo, '.git', 'info', 'exclude'), '*.local\n');
  w.moveMain('out.local', 'a file\n');
  await mkdir(join(w.pusher, 'in.local'));
  const shaped = w.moveMain('in.local/a.txt', 'in a folder\n');
  git(w.repo, 'fetch', '-q', 'origin');
  await mkdir(join(w.repo, 'out.local'));
  for (const file of ['out.local/mine', 'in.local', 'free.local']) await writeFile(join(w.repo, file), 'mine\n');
  const head = git(w.repo, 'rev-parse', 'HEAD');
  assert.deepEqual(await mergeBase(w.repo, 'main', shaped), { kind: 'failed', failure: { code: 'mr_merge_failed', message: 'origin/main was not merged: it would overwrite ignored files of the worktree (in.local, out.local/mine).' } });
  assert.deepEqual([git(w.repo, 'rev-parse', 'HEAD'), await readFile(join(w.repo, 'out.local/mine'), 'utf8'), await readFile(join(w.repo, 'in.local'), 'utf8')], [head, 'mine\n', 'mine\n']);
  for (const file of ['out.local', 'in.local']) await rm(join(w.repo, file), { recursive: true });
  const moved = w.moveMain('README.md', 'main readme\n');
  git(w.repo, 'fetch', '-q', 'origin');
  const conflict = await mergeBase(w.repo, 'main', moved);
  assert.deepEqual(conflict, { kind: 'conflict', files: ['README.md'] });
  await writeFile(join(w.repo, 'README.md'), 'both\n');
  const committed = await commitMerge(w.repo, ['README.md']);
  assert.ok('commit' in committed);
  assert.equal(git(w.repo, 'rev-parse', 'HEAD').trim(), committed.commit);
});

test('Simplify\'s rule Skip is no Accept in Goals; the user\'s Skip is', async () => {
  const state = await fresh('goals');
  const jobs = new JobStore(state);
  for (const [ticket, by] of [['SF-1', 'rule'], ['SF-2', undefined]] as const) {
    const job = jobOf({ ticket, branch: `${ticket}-x`, state: 'needs_human' });
    await jobs.write(job);
    await mkdir(jobs.iterationDir(WS, ticket, 1), { recursive: true });
    await jobs.writeSimplify(WS, ticket, 1, {
      reviewer: 'claude', summary: 's', suggestions: [], dropped: [], cost_usd: null, model: null, started_at: T0, ended_at: T0, skipped_at: T0, ...(by !== undefined ? { skipped_by: by } : {}),
    });
    await jobs.appendEvent(WS, ticket, { ts: T0, iteration: 1, type: 'simplify_chosen', choice: 'skip', suggestions: 1, ...(by !== undefined ? { by } : {}) });
  }
  const goals = new GoalsRecords(jobs);
  for (const [ticket, count] of [['SF-1', 0], ['SF-2', 1]] as const) {
    const facts = await goals.job({ workspace: WS, name: ticket, archived: false, job: (await jobs.read(WS, ticket))! });
    assert.deepEqual([facts.accept_events.length, facts.accept_files.length], [count, count], ticket);
  }
  const line = JSON.stringify({ ts: T0, iteration: 1, type: 'simplify_chosen', choice: 'skip', suggestions: 2, by: 'rule' });
  assert.match(describeEvent(line)!.lines.join('\n'), /simplification skipped by the automatic landing's rule: 2 suggestions$/);
});

test('the Stream shows each automatic landing action once, scrubbed, in the current and the archived job', async () => {
  const state = await fresh('stream');
  const jobs = new JobStore(state);
  await jobs.write(jobOf());
  const id = 'd'.repeat(64);
  const line = JSON.stringify({ ts: T0, iteration: 1, type: 'auto_land', action: 'refused', landing_id: id, detail: `read ${CREDENTIALS_PATH} failed` });
  for (const name of ['SF-1', await (async () => {
    await jobs.appendEvent(WS, 'SF-1', JSON.parse(line));
    return jobs.archive(WS, 'SF-1');
  })()]) {
    const ctx = streamContext(jobs, WS, name);
    const first = await lineEntries(line, 0, ctx);
    const again = await lineEntries(line, 1, ctx);
    assert.equal(first.length, 1);
    assert.deepEqual(again, []);
    const entry = first[0] as { t: string; text: string };
    assert.equal(entry.t, 'note');
    assert.match(entry.text, /^Landing refused: /);
    assert.ok(!entry.text.includes('.credentials.json') && entry.text.includes('[redacted]'), entry.text);
  }
  assert.match(describeEvent(line)!.lines.join('\n'), /Landing refused/);
});

test('notifications: refused and held are high, the others low; the workspace\'s notify mode applies (off: none, brief: the workspace and the action)', async () => {
  assert.deepEqual(['refused', 'retry', 'recovery', 'archived', 'updated', 'held'].map((action) => landingNotification(WS, 'SF-1', action as never, 'd').priority),
    ['high', 'low', 'low', 'low', 'low', 'high']);
  assert.equal(landingNotification(WS, 'SF-1', 'archived', 'Merged.').title, 'SF-1: Merged and archived');
  const sent: Array<{ title: string; ntfyBody?: string }> = [];
  const send = async (notification: { title: string; ntfyBody?: string }) => {
    sent.push(notification);
    return [];
  };
  const modes: Record<string, 'full' | 'brief' | 'off'> = { a: 'off', b: 'brief', c: 'full' };
  const notifier = landingNotifier({} as never, async (workspace) => modes[workspace]!, send as never);
  for (const workspace of ['a', 'b', 'c']) {
    await notifier(workspace, 'SF-1', 'held', 'The update failed at /home/x.');
  }
  assert.deepEqual(sent.map((one) => [one.title, one.ntfyBody]), [['SF-1: Update held', 'b · held'], ['SF-1: Update held', undefined]]);
});

test('the planner\'s activity: the newest record time; recordLink refreshes an unchanged link\'s time', async () => {
  const state = await fresh('planner');
  assert.equal(await plannerActivity(state), undefined);
  const file = sessionFile(state, WS, 'SF-1');
  await mkdir(join(state, 'planner', WS), { recursive: true });
  const bridge = 'session_0123456789abcdefABCDEF';
  const record = { workspace: WS, ticket: 'SF-1', id: 'p1', pid: process.pid, start: 'x', name: 'n', started_at: T0, link: `https://claude.ai/code/${bridge}` };
  await writeFile(file, JSON.stringify(record));
  const old = new Date(Date.now() - 3_600_000);
  await utimes(file, old, old);
  assert.ok(Math.abs((await plannerActivity(state))! - old.getTime()) < 1000);
  await recordLink(WS, { env: { SF_PLANNER_TICKET: 'SF-1', SF_PLANNER_ID: 'p1', CLAUDE_CODE_BRIDGE_SESSION_ID: bridge }, stateDir: state });
  const refreshed = (await plannerActivity(state))!;
  assert.ok(refreshed > old.getTime() + 60_000, `${refreshed} vs ${old.getTime()}`);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).link, record.link);
});

// A session record of a planner that ended (its pid is no process, so the next look removes it), last active at.
async function endedRecord(state: string, ticket: string, at: Date): Promise<string> {
  const file = sessionFile(state, WS, ticket);
  await mkdir(join(state, 'planner', WS), { recursive: true });
  await writeFile(file, JSON.stringify({ workspace: WS, ticket, id: 'p1', pid: 2 ** 22 + 7, start: 'x', name: 'n', started_at: T0 }));
  await utimes(file, at, at);
  return file;
}

const near = (actual: number | undefined, expected: Date): boolean => actual !== undefined && Math.abs(actual - expected.getTime()) < 1000;
// The time a ticket's activity marker holds (its one line, ISO UTC).
const markerOf = async (state: string, ticket: string): Promise<number> => Date.parse((await readFile(activityFile(state, WS, ticket), 'utf8')).trim());

test('the planner\'s activity outlives its record: the stale cleanup writes the record\'s time to its own ticket\'s marker before removing it, and the landing still waits ten quiet minutes from it', async () => {
  const state = await fresh('planner-gone');
  const recent = new Date(Date.now() - 2 * 60_000);
  await endedRecord(state, 'SF-1', recent);
  assert.equal(await plannerSession(WS, 'SF-1', { env: {}, stateDir: state, configDir: state }), undefined);
  await assert.rejects(readFile(sessionFile(state, WS, 'SF-1')), { code: 'ENOENT' });
  assert.ok(near(await markerOf(state, 'SF-1'), recent));
  assert.ok(near(await plannerActivity(state), recent));
  // No shared marker: the planner folder holds only workspace folders.
  assert.deepEqual(await readdir(join(state, 'planner')), [WS]);
  // The landing archived long ago (the cap far off): it waits until ten minutes after that activity.
  const r = await rig();
  r.clock.now = Date.now();
  const key = { workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: SHA };
  const id = landingId(key);
  await writeLanding(r.state, id, {
    key, status: 'planner_wait', ready_at: T0, retries: 0, check_deadline: null, update_deadline: new Date(r.clock.now + 60 * 60_000).toISOString(), update_started_at: null,
    request_id: null, merge_commit: null, archive_dir: `jobs/${WS}/SF-1.20261213T100000Z`, mr: null, updater: null, steps: {}, result: null,
  });
  const land = new Evidenced(r.ports({ plannerActivity: () => plannerActivity(state) }));
  await land.pass();
  assert.deepEqual(r.spawned, []);
  r.clock.now = recent.getTime() + PLANNER_QUIET_MS;
  await land.pass();
  assert.deepEqual(r.spawned, [id]);
});

test('planner activity markers: two concurrent removals of different tickets keep both times; a read between the marker write and the record\'s removal, and one after it, both see the activity; a marker past the two-hour cap no longer counts', async () => {
  const state = await fresh('planner-markers');
  const first = new Date(Date.now() - 3 * 60_000);
  const second = new Date(Date.now() - 7 * 60_000);
  const [a, b] = [await endedRecord(state, 'SF-1', first), await endedRecord(state, 'SF-2', second)];
  // Concurrent removals of different tickets: each writes only its own marker.
  await Promise.all([removeRecord(a), removeRecord(b), plannerSession(WS, 'SF-1', { env: {}, stateDir: state, configDir: state })]);
  assert.ok(near(await markerOf(state, 'SF-1'), first));
  assert.ok(near(await markerOf(state, 'SF-2'), second));
  assert.ok(near(await plannerActivity(state), first));
  // A read between the marker's write and the record's removal, and one after it.
  const third = new Date(Date.now() - 60_000);
  const c = await endedRecord(state, 'SF-3', third);
  let between: number | undefined;
  await removeRecord(c, async () => {
    between = await plannerActivity(state);
    await lstat(c); // the record is still there
  });
  assert.ok(near(between, third));
  await assert.rejects(lstat(c), { code: 'ENOENT' });
  assert.ok(near(await plannerActivity(state), third));
  // A marker older than the cap is ignored; the records' own times still count.
  assert.equal(await plannerActivity(state, Date.now() + UPDATE_CAP_MS + 60_000), undefined);
  const live = await endedRecord(state, 'SF-4', new Date(Date.now() - 4 * 60 * 60_000));
  assert.ok(near(await plannerActivity(state, Date.now() + UPDATE_CAP_MS + 60_000), new Date(Date.now() - 4 * 60 * 60_000)));
  await rm(live);
});

test('recoveryFix: the diagnostic and the tail, credentials scrubbed', () => {
  const fix = recoveryFix({ outcome: 'failed', diagnostic: `failed reading ${CREDENTIALS_PATH}`, outputTail: ['a', `cat ${CREDENTIALS_PATH}`] });
  assert.ok(!fix.includes('.credentials.json') && fix.includes('[redacted]'), fix);
  assert.match(fix, /```text\na\ncat \[redacted\]\n```/);
});

// --- Evidence on the job's real records, and the production wiring on the fake forge -----------------

const COMMAND = 'npm test';
const RESULT_AT = '2026-12-13T09:20:00.000Z';

// The iteration's meta.json with its commit_tree and, when given, the base_commit it was reviewed on, as publish writes them.
async function putIteration(jobs: JobStore, ticket: string, iteration: number, tree: string, base?: string): Promise<void> {
  await jobs.writeIteration(WS, ticket, {
    report: 'r', patch: Buffer.from(''),
    meta: {
      iteration, started_at: T0, ended_at: T0, denials: [], changed_files: [], patch_truncated: false, submodule_changed: [], cost_usd: null, cost_usd_total: null, duration_ms: null,
      commit_tree: tree, ...(base !== undefined ? { base_commit: base } : {}),
    },
  });
}

// A reviewer's unified result of the iteration, as the review round records it beside review.json or gate.json.
async function putResult(jobs: JobStore, ticket: string, iteration: number, step: 'claude_review' | 'codex_gate', status: ReviewResult['status'], findings: ResultFinding[] = []): Promise<void> {
  await writeResult(join(jobs.iterationDir(WS, ticket, iteration), step === 'claude_review' ? 'review.json' : 'gate.json'), RESULT_AT, (attempt) => ({
    schema_version: 1, step, attempt, iteration, status, reason: null, classic_reason: null, reused_from: null, findings, omissions: [], evidence: [],
    metrics: { seconds: null, cost_usd: null, tokens: null, model: null, model_version: null, effort: null, role: 'only' },
  }));
}

// One run of the check's command recorded as its step records it: the classic record, its proved result, the attachment; the
// attempt's id. proof: the tree the run saw (the test step's record names it too, the e2e step's only its attachment); log:
// the output the result keeps as its evidence file (undefined: none, evidence: [], the classic record's output aside).
async function putCommand(jobs: JobStore, job: Job, check: 'tests' | 'e2e', classic: TestsRecord, proof: string | undefined, log: string | undefined): Promise<string> {
  await jobs.writeTests(job.workspace, job.ticket, job.iteration, classic, check);
  let output: OutputTail | undefined;
  if (log !== undefined) {
    output = new OutputTail();
    output.push(Buffer.from(log));
  }
  const run: CommandRun = { cwd: '/wt/SF-1', ...(output !== undefined ? { output } : {}), proof: proof === undefined ? {} : { tree: proof } };
  const id = await recordCommandRun(jobs, job, check, run, classic);
  assert.ok(id !== undefined, `the ${check} result was published`);
  await attachCommandResult(jobs, job, check, run, classic, id);
  return id;
}

// One run of the test command as the test step records it, its output kept as the result's evidence.
async function putTests(jobs: JobStore, job: Job, classic: TestsRecord): Promise<void> {
  await putCommand(jobs, job, 'tests', classic, classic.tree, 'ok 1\n');
}

const testsRecord = (tree: string, extra: Partial<TestsRecord> = {}): TestsRecord => ({
  command: COMMAND, started_at: '2026-12-13T09:10:00.000Z', ended_at: '2026-12-13T09:11:00.000Z', duration_ms: 60_000, exit_code: 0, timed_out: false, outcome: 'passed',
  output: '', output_truncated: false, tree, ...extra,
});

test('evidence on real records: a proved pass and a recorded Accept of a proved failure land; an unavailable run, or an Accept over one, stays manual; a gate Accept waives only the blocking findings it names', async () => {
  const w = await world();
  const tree = git(w.repo, 'rev-parse', `${w.sha}^{tree}`).trim();
  const evidenceOf = async (setup: (jobs: JobStore, job: Job) => Promise<void>, extra: Partial<Job> = {}): Promise<string | undefined> => {
    const r = await rig(w.repo);
    r.workspace.testCommand = COMMAND;
    const job = jobOf({ prepared_commit: w.sha, worktree: '/wt/SF-1', ...extra });
    await r.jobs.write(job);
    await putIteration(r.jobs, 'SF-1', 1, tree);
    await setup(r.jobs, job);
    return new AutoLand(r.ports()).evidence(job, r.workspace, w.sha);
  };
  const claudePass = (jobs: JobStore): Promise<void> => putResult(jobs, 'SF-1', 1, 'claude_review', 'pass');
  assert.equal(await evidenceOf(async (jobs, job) => {
    await claudePass(jobs);
    await putTests(jobs, job, testsRecord(tree));
  }), undefined);
  assert.equal(await evidenceOf(async (jobs, job) => {
    await claudePass(jobs);
    await putTests(jobs, job, testsRecord(tree, { outcome: 'failed', exit_code: 1 }));
    await jobs.writeTests(WS, 'SF-1', 1, { ...(await jobs.readTests(WS, 'SF-1', 1))!, outcome: 'accepted_failing', accepted_at: '2026-12-13T09:12:00.000Z', accepted_from: 'failed' });
  }), undefined);
  // What proved the tests (the Merge request screen's fallback reads it): a pass, or the Accept of a
  // proved failure, said by the unified result that proves it even with no classic record to read.
  const provedOf = async (setup: (jobs: JobStore, job: Job) => Promise<void>, engine?: 'workflow'): Promise<unknown> => {
    const r = await rig(w.repo);
    const job = jobOf({ prepared_commit: w.sha, worktree: '/wt/SF-1', ...(engine === undefined ? {} : { engine }) });
    await r.jobs.write(job);
    await putIteration(r.jobs, 'SF-1', 1, tree);
    await setup(r.jobs, job);
    return commandProved(r.jobs, job, 'tests', tree, COMMAND, tree);
  };
  const acceptedFailure = async (jobs: JobStore, job: Job): Promise<void> => {
    await putTests(jobs, job, testsRecord(tree, { outcome: 'failed', exit_code: 1 }));
    await jobs.writeTests(WS, 'SF-1', 1, { ...(await jobs.readTests(WS, 'SF-1', 1))!, outcome: 'accepted_failing', accepted_at: '2026-12-13T09:12:00.000Z', accepted_from: 'failed' });
  };
  // Each with the end of the run that proves it: the classic record's, or the unified result's (the
  // workflow engine reads no classic record for it).
  const END = '2026-12-13T09:11:00.000Z';
  assert.deepEqual(await provedOf((jobs, job) => putTests(jobs, job, testsRecord(tree))), { accepted: false, ended_at: END });
  assert.deepEqual(await provedOf((jobs, job) => putTests(jobs, job, testsRecord(tree)), 'workflow'), { accepted: false, ended_at: END });
  assert.deepEqual(await provedOf(acceptedFailure), { accepted: true, ended_at: END });
  assert.deepEqual(await provedOf(acceptedFailure, 'workflow'), { accepted: true, ended_at: END });
  assert.match(((await provedOf(async () => undefined)) as { gap: string }).gap, /^the test command has no proved pass/);
  const unavailable = { outcome: 'unavailable' as const, exit_code: 127, reason: 'the command was not found (exit 127)' };
  assert.match((await evidenceOf(async (jobs, job) => {
    await claudePass(jobs);
    await putTests(jobs, job, testsRecord(tree, unavailable));
  }))!, /^the test command has no proved pass/);
  assert.match((await evidenceOf(async (jobs, job) => {
    await claudePass(jobs);
    await putTests(jobs, job, testsRecord(tree, unavailable));
    await jobs.writeTests(WS, 'SF-1', 1, { ...(await jobs.readTests(WS, 'SF-1', 1))!, outcome: 'accepted_failing', accepted_at: '2026-12-13T09:12:00.000Z', accepted_from: 'unavailable' });
  }))!, /^the test command has no proved pass/);
  // No test run recorded at all; a review that is not clean.
  assert.match((await evidenceOf(claudePass))!, /^the test command has no proved pass/);
  // Unreadable or missing review evidence never lands: a malformed gate.json, a gate level that says the gate ran without a
  // gate.json, an unreadable gate level, and an unreadable result that could be the latest attempt (a passing older one aside).
  const passing = async (jobs: JobStore, job: Job): Promise<void> => {
    await claudePass(jobs);
    await putTests(jobs, job, testsRecord(tree));
  };
  assert.equal(await evidenceOf(async (jobs, job) => {
    await passing(jobs, job);
    await writeFile(join(jobs.iterationDir(WS, 'SF-1', 1), 'gate.json'), '{ broken');
  }), 'the gate record of the iteration cannot be read');
  assert.equal(await evidenceOf(async (jobs, job) => {
    await passing(jobs, job);
    await jobs.writeGateLevel(WS, 'SF-1', 1, { level: 'full', reasons: ['large change'], ran: true, files: 1, lines: 10, at: RESULT_AT });
  }), 'the gate ran on the iteration but left no record');
  assert.equal(await evidenceOf(async (jobs, job) => {
    await passing(jobs, job);
    await jobs.writeGateLevel(WS, 'SF-1', 1, { level: 'none', reasons: ['docs only'], ran: false, files: 1, lines: 10, at: RESULT_AT });
  }), undefined);
  assert.equal(await evidenceOf(async (jobs, job) => {
    await passing(jobs, job);
    await writeFile(join(jobs.iterationDir(WS, 'SF-1', 1), 'gate-level.json'), '{ broken');
  }), 'the gate record of the iteration cannot be read');
  assert.equal(await evidenceOf(async (jobs, job) => {
    await passing(jobs, job);
    await writeFile(join(jobs.iterationDir(WS, 'SF-1', 1), resultPath('review.json', '20261213T095900000Z-0000000f').split('/').at(-1)!), '{ broken');
  }), 'a review or gate result of the iteration cannot be read');
  assert.equal(await evidenceOf(async (jobs, job) => {
    await putResult(jobs, 'SF-1', 1, 'claude_review', 'fail');
    await putTests(jobs, job, testsRecord(tree));
  }), 'the Claude review of the iteration has no clean result');
  // The gate as the review: a failed gate result is never waived, even by an Accept that names nothing (an iteration limit's).
  const blocker: ResultFinding = { severity: 'blocker', path: 'README.md', line: null, text: 'It greets anyone. Expected: Check the reader first.', source: 'codex' };
  const gateCase = async (status: ReviewResult['status'], findings: ResultFinding[], unapplied: Array<{ path: string; problem: string; expected: string; severity: 'blocker' }>): Promise<string | undefined> => evidenceOf(async (jobs, job) => {
    await putResult(jobs, 'SF-1', 1, 'codex_gate', status, findings);
    await jobs.writeGateOverride(WS, 'SF-1', 1, { at: RESULT_AT, code: 'gate_rounds', unapplied });
    await putTests(jobs, job, testsRecord(tree));
  }, { claude_review: false });
  assert.equal(await gateCase('fail', [], []), 'the gate of the iteration has no clean result');
  assert.equal(await gateCase('findings', [blocker], []), 'the gate\'s Accept does not name every finding');
  assert.equal(await gateCase('findings', [blocker], [{ path: 'README.md', problem: 'It greets anyone.', expected: 'Check the reader first.', severity: 'blocker' }]), undefined);
});

// A workflow job of iteration 3 whose last gate was accepted, made by the production writers: the gate's result published against
// the ledger its run had, its verdict applied to the ledger (the Fix round limit's and a ledger stop's), the Accept's findings and
// its override. failed: the gate fails instead; edit: a change of the written override's items (a legacy one, one that misses some).
interface AcceptedGate { r: Rig; job: Job; land: AutoLand; logged: string[]; result: ReviewResult; items: Array<Record<string, unknown>> | string }
const T_GATE = '2026-12-13T09:15:00.000Z';
const ledgerEntry = (id: string, path: string, problem: string, extra: Partial<LedgerEntry> = {}): LedgerEntry => ({
  id, iteration: 1, reviewer: 'codex', severity: 'major', path, problem, expected: 'Better.', status: 'fixed', response: 'Done.', evidence: '', reopened: 0, asked: 1, caused_by: '', dispute: null, settled: null, ...extra,
});
const gateItem = (path: string, problem: string, extra: Partial<ReviewItem> = {}): ReviewItem => ({ path, problem, expected: 'Fine.', severity: 'major', reopens: '', caused_by: '', ...extra });
async function acceptedGate(code: string, ledger: LedgerEntry[], items: ReviewItem[], options: { failed?: boolean; edit?: (items: Array<ReviewItem & { id?: string; ledger_id?: string | null }>) => Array<ReviewItem & { id?: string; ledger_id?: string | null }> } = {}): Promise<AcceptedGate> {
  const w = await world();
  const tree = git(w.repo, 'rev-parse', `${w.sha}^{tree}`).trim();
  await putTask(w.repo, 'SF-1');
  const r = await rig(w.repo);
  r.workspace.testCommand = COMMAND;
  const reviewed = jobOf({ engine: 'workflow', iteration: 3, prepared_commit: null, worktree: '/wt/SF-1', state: 'awaiting_review' });
  await r.jobs.write(reviewed);
  await putIteration(r.jobs, 'SF-1', 3, tree);
  await putResult(r.jobs, 'SF-1', 3, 'claude_review', 'pass');
  // The gate's run, published as the review round does.
  const times = { tokens: { input: 0, cached_input: 0, output: 0 }, startedAt: T_GATE, endedAt: T_GATE };
  const outcome: GateOutcome = options.failed === true ? { ok: false, message: 'Codex broke.', ...times } : { ok: true, output: { verdict: 'fix', summary: 'Still wrong.', items, accepted_sensitive: [] }, ...times };
  const settings = { model: null, model_source: 'unknown' as const, reasoning_effort: null, reasoning_effort_source: 'unknown' as const };
  const ref = await recordGate(r.jobs, reviewed, 3, outcome, 'joint', settings, ledger);
  assert.ok(ref !== undefined);
  await publishGateEnd(r.jobs, reviewed, 3, outcome, { review_method: 'none' }, settings, ref, async () => ({ verdict: 'fix' }));
  // The stop and its Accept.
  const applied = applyVerdict({ ledger, items, extra: [], reviewer: 'codex', iteration: 3 });
  if (code === 'review_churn') {
    assert.deepEqual([applied.kind, (applied as { code?: string }).code], ['stop', 'review_churn']);
  }
  await r.jobs.writeLedger(WS, 'SF-1', code === 'review_churn' || code === 'iteration_limit' ? applied.ledger : ledger);
  const gate = await r.jobs.readGate(WS, 'SF-1', 3);
  await writeGateOverride(r.jobs, reviewed, { at: RESULT_AT, code, unapplied: await overrideUnapplied(r.jobs, reviewed, gate, code, RESULT_AT) }, gate);
  const written = (await r.jobs.readGateOverride(WS, 'SF-1', 3))!;
  if (options.edit !== undefined && typeof written.unapplied !== 'string') {
    await r.jobs.writeGateOverride(WS, 'SF-1', 3, { ...written, unapplied: options.edit(written.unapplied) });
  }
  // Prepared and ready.
  const job: Job = { ...(await r.jobs.read(WS, 'SF-1'))!, state: 'ready_for_human_review', prepared_commit: w.sha };
  await putJob(r.jobs, job, [[null, 'starting', 0, T0], ['preparing_mr', 'ready_for_human_review', 3, '2026-12-13T09:30:00.000Z']]);
  await putCommand(r.jobs, job, 'tests', testsPass(tree), tree, 'ok 1\n');
  const logged: string[] = [];
  const result = (await readReviewerResult(r.jobs, job, 'codex_gate', 3, ref))!;
  return { r, job, logged, result, items: written.unapplied as AcceptedGate['items'], land: new AutoLand(r.ports({ log: (line) => logged.push(line), remoteTip: async () => w.sha })) };
}
const UNNAMED = 'the gate\'s Accept does not name every finding';
async function assertLands({ r, job, land, logged }: AcceptedGate, what: string): Promise<void> {
  await land.pass();
  const id = landingId({ workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 3, sha: job.prepared_commit! });
  assert.deepEqual(r.calls, [`create ${id.slice(0, 8)}`, `merge ${job.prepared_commit!.slice(0, 8)}`, 'mark', 'archive'], `${what}: ${logged.join('\n')}`);
}
async function assertRefused({ r, land, logged }: AcceptedGate, what: string, reason = UNNAMED): Promise<void> {
  await land.pass();
  assert.deepEqual([r.calls, logged, (await listLandings(r.state)).records], [[], [`${WS}/SF-1: not landed by itself: ${reason}.`], []], what);
}
const without = <T extends { ledger_id?: string | null }>(item: T): T => {
  const { ledger_id: _dropped, ...legacy } = item;
  return legacy as T;
};

const AUTO = 'factory/src/task-check-auto.ts';
const AUTO_STATE = 'factory/src/task-check-auto-state.ts';
const MOVED = 'The automatic check can still be started twice when its saved state is read before the lock.';
// The ledger the third gate run had, and its verdict: R1 reopened a second time (review_churn) in another file, R2 and R3 reopened
// in place, and a finding of no entry.
const CHURN_LEDGER = [ledgerEntry('R1', AUTO, 'The check starts twice.', { reopened: 1 }), ledgerEntry('R2', 'README.md', 'It greets anyone.'), ledgerEntry('R3', 'feature.txt', 'It is empty.')];
const CHURN_ITEMS = [
  gateItem(AUTO_STATE, MOVED, { severity: 'blocker', reopens: 'R1' }), gateItem('README.md', 'It still greets anyone.', { reopens: 'R2' }),
  gateItem('feature.txt', 'It is still empty.', { reopens: ' R3 ' }), gateItem('other.txt', 'It is missing.', { caused_by: 'R2' }),
];

test('auto_land: an Accept over review_churn in iteration 3 lands a workflow job whose gate finding moved to another file: the finding and the item name the same ledger entry', async () => {
  const accepted = await acceptedGate('review_churn', CHURN_LEDGER, CHURN_ITEMS);
  // The gate's own words and paths, each with the entry it reopens; caused_by names none.
  assert.deepEqual(accepted.result.findings.map((finding) => [finding.path, finding.ledger_id, 'ledger_id' in finding]), [[AUTO_STATE, 'R1', true], ['README.md', 'R2', true], ['feature.txt', 'R3', true], ['other.txt', undefined, false]]);
  assert.ok(accepted.result.findings[0]!.text.includes(MOVED));
  // The item keeps the entry's file.
  assert.deepEqual((accepted.items as Array<Record<string, unknown>>).map((item) => [item.id, item.path, item.ledger_id]), [['R1', AUTO, 'R1'], ['R2', 'README.md', 'R2'], ['R3', 'feature.txt', 'R3'], ['R4', 'other.txt', 'R4']]);
  await assertLands(accepted, 'every finding named');
});

test('auto_land: a gate Accept that leaves a finding out, names the same words and file under another ledger entry or under none, or knows a moved finding only by caused_by does not land the job', async () => {
  // An extra blocker of a different problem that the Accept does not list.
  await assertRefused(await acceptedGate('review_churn', CHURN_LEDGER, CHURN_ITEMS, { edit: (items) => items.filter((item) => item.path !== 'other.txt') }), 'an extra blocker');
  // Two entries of the same first words in the same file: the item of the one never stands for the other.
  const same = 'The same words begin both of these problems, up to well past the prefix that is compared: ';
  const twins = [ledgerEntry('R1', 'a.ts', `${same}one.`, { reopened: 1 }), ledgerEntry('R2', 'a.ts', `${same}two.`)];
  const reopened = [gateItem('a.ts', `${same}one.`, { reopens: 'R1' }), gateItem('a.ts', `${same}two.`, { severity: 'blocker', reopens: 'R2' })];
  await assertLands(await acceptedGate('review_churn', twins, reopened), 'both entries named');
  await assertRefused(await acceptedGate('review_churn', twins, reopened, { edit: (items) => items.filter((item) => item.id === 'R1') }), 'another entry');
  await assertRefused(await acceptedGate('review_churn', twins, reopened, { edit: (items) => items.map((item) => (item.id === 'R2' ? { ...item, ledger_id: null } : item)) }), 'an item of no entry');
  // caused_by names the fix that made the finding, not the finding: a moved one stays unnamed by R1's item.
  const caused = await acceptedGate('review_churn', [ledgerEntry('R1', AUTO, MOVED, { status: 'open' })], [gateItem(AUTO_STATE, MOVED, { caused_by: 'R1' })], { edit: (items) => items.filter((item) => item.id === 'R1') });
  assert.equal('ledger_id' in caused.result.findings[0]!, false);
  assert.equal((caused.items as unknown[]).length, 2);
  await assertRefused(caused, 'caused_by alone');
});

test('auto_land: without a ledger identity on either side a gate Accept is judged by text and file: an override written without ledger_id lands a same-file finding and refuses a moved one, as does a new override for a finding of no entry', async () => {
  const legacy = { edit: <T extends { ledger_id?: string | null }>(items: T[]): T[] => items.map(without) };
  // R1 reopened in its own file: the entry holds the finding's words.
  await assertLands(await acceptedGate('review_churn', CHURN_LEDGER, [gateItem(AUTO, MOVED, { reopens: 'R1' }), ...CHURN_ITEMS.slice(1)], legacy), 'legacy, same file');
  await assertRefused(await acceptedGate('review_churn', CHURN_LEDGER, CHURN_ITEMS, legacy), 'legacy, moved');
  // A new override at the gate's own stop; reopens of an id the run's ledger does not hold is no identity.
  const own = [gateItem('a.ts', 'A new problem.'), gateItem('b.ts', 'Another one.', { reopens: 'R9' })];
  const fresh = await acceptedGate('gate_rounds', CHURN_LEDGER, own);
  assert.deepEqual(fresh.result.findings.map((finding) => 'ledger_id' in finding), [false, false]);
  assert.deepEqual((fresh.items as Array<Record<string, unknown>>).map((item) => item.ledger_id), [null, null]);
  await assertLands(fresh, 'new, no entry');
  await assertRefused(await acceptedGate('gate_rounds', CHURN_LEDGER, own, { edit: (items) => items.map((item) => ({ ...item, path: 'c.ts' })) }), 'new, no entry, moved');
});

test('auto_land: an Accept at each gate stop takes the identity from the verdict\'s linked result, at the Fix round limit from the ledger; a failed gate keeps its error and never lands', async () => {
  const items = [gateItem(AUTO_STATE, MOVED, { reopens: 'R1' }), gateItem('other.txt', 'It is missing.', { caused_by: 'R2' })];
  const ledger = [ledgerEntry('R1', AUTO, 'The check starts twice.'), ledgerEntry('R2', 'README.md', 'It greets anyone.')];
  for (const code of ['gate_rounds', 'gate_budget']) {
    const stopped = await acceptedGate(code, ledger, items);
    assert.deepEqual(stopped.items, items.map((item, index) => ({ ...item, ledger_id: index === 0 ? 'R1' : null })), code);
    await assertLands(stopped, code);
  }
  const limited = await acceptedGate('iteration_limit', ledger, items.slice(0, 1));
  assert.deepEqual((limited.items as Array<Record<string, unknown>>).map((item) => [item.id, item.path, item.ledger_id]), [['R1', AUTO, 'R1']]);
  await assertLands(limited, 'iteration_limit');
  const failed = await acceptedGate('gate_failed', ledger, [], { failed: true });
  assert.equal(failed.items, 'Codex broke.');
  await assertRefused(failed, 'gate_failed', 'the gate of the iteration has no clean result');
});

// --- A change reviewed on an older main, and the classic records' own proof ----------------------------------

const E2E_COMMAND = 'npm run e2e';

// A world whose main moved after the review: the change reviewed on main's first commit (base, the branch's tree), main moved
// (other.txt) to target, the change prepared on target as the same change (prepared, a cherry-pick) and as other ones
// (changed: feature.txt resolved otherwise; spaced: only a trailing space more); the checkout back on main.
async function movedMain(): Promise<{ w: Awaited<ReturnType<typeof world>>; base: string; tree: string; target: string; prepared: string; changed: string; spaced: string }> {
  const w = await world();
  const base = git(w.repo, 'rev-parse', 'main').trim();
  const tree = git(w.repo, 'rev-parse', `${w.sha}^{tree}`).trim();
  const target = w.moveMain('other.txt', 'main moved\n');
  git(w.repo, 'fetch', '-q', 'origin');
  git(w.repo, 'checkout', '-q', '--detach', target);
  git(w.repo, 'cherry-pick', w.sha);
  const prepared = git(w.repo, 'rev-parse', 'HEAD').trim();
  const otherwise = async (text: string): Promise<string> => {
    git(w.repo, 'checkout', '-q', '--detach', target);
    await writeFile(join(w.repo, 'feature.txt'), text);
    git(w.repo, 'add', 'feature.txt');
    git(w.repo, 'commit', '-q', '-m', 'feat(SF-1): The feature');
    return git(w.repo, 'rev-parse', 'HEAD').trim();
  };
  const changed = await otherwise('feature, resolved otherwise\n');
  const spaced = await otherwise('feature \n'); // whitespace counts
  git(w.repo, 'checkout', '-q', 'main');
  await putTask(w.repo, 'SF-1');
  return { w, base, tree, target, prepared, changed, spaced };
}

// The test and e2e records as the classic steps leave them: a pass on the tree with the command and its embedded output,
// each unified result without an evidence file (evidence: []); the e2e record names its tree only in its attachment.
const testsPass = (tree: string, extra: Partial<TestsRecord> = {}): TestsRecord => testsRecord(tree, { output: 'ok 1\n', ...extra });
const e2ePass = (extra: Partial<TestsRecord> = {}): TestsRecord & { ports: number[]; failed_tests: string[] } => ({
  command: E2E_COMMAND, started_at: '2026-12-13T09:12:00.000Z', ended_at: '2026-12-13T09:14:00.000Z', duration_ms: 120_000, exit_code: 0, timed_out: false, outcome: 'passed',
  output: '  ✓ the feature (1 spec)\n', output_truncated: false, ports: [], failed_tests: [], ...extra,
});

interface Moved { r: Rig; job: Job; logged: string[]; land: AutoLand }

// A ready classic job of the moved world on a fresh rig, both commands configured: prepared on target as the commit given,
// reviewed on base (the meta's base_commit unless base is null) with a clean Claude review, its records put by setup.
async function movedJob(m: Awaited<ReturnType<typeof movedMain>>, prepared: string, setup: (jobs: JobStore, job: Job) => Promise<void>, extra: Partial<Job> = {}, base: string | null = m.base): Promise<Moved> {
  const r = await rig(m.w.repo);
  r.workspace.testCommand = COMMAND;
  r.workspace.e2eCommand = E2E_COMMAND;
  const job = jobOf({ prepared_commit: prepared, target_commit: m.target, base_commit: m.target, worktree: '/wt/SF-1', ...extra });
  await putJob(r.jobs, job, READY);
  await putIteration(r.jobs, 'SF-1', 1, m.tree, base ?? undefined);
  await putResult(r.jobs, 'SF-1', 1, 'claude_review', 'pass');
  await setup(r.jobs, job);
  const logged: string[] = [];
  return { r, job, logged, land: new AutoLand(r.ports({ log: (line) => logged.push(line), remoteTip: async () => prepared })) };
}

// The classic records of a clean run: the tests and the e2e passes as the classic steps leave them.
const classicPasses = (tree: string) => async (jobs: JobStore, job: Job): Promise<void> => {
  await putCommand(jobs, job, 'tests', testsPass(tree), tree, undefined);
  await putCommand(jobs, job, 'e2e', e2ePass(), tree, undefined);
};

test('auto_land: a classic job reviewed on an older main lands when its prepared diff is the reviewed change, its test and e2e passes proved by their classic records and embedded output with evidence: []', async () => {
  const m = await movedMain();
  assert.notEqual(git(m.w.repo, 'rev-parse', `${m.prepared}^{tree}`).trim(), m.tree, 'main moved: the trees differ');
  assert.notEqual(m.base, m.target);
  const { r, job, logged, land } = await movedJob(m, m.prepared, classicPasses(m.tree));
  // The unified results keep no evidence file: only the classic records prove the runs.
  for (const check of ['tests', 'e2e'] as const) {
    const attempt = (await r.jobs.readTests(WS, 'SF-1', 1, check))!.workflow_result!.attempt;
    assert.deepEqual((await readCommandAttempt(r.jobs, job, check, 1, attempt))?.evidence, [], check);
  }
  assert.equal((await r.jobs.readTests(WS, 'SF-1', 1, 'e2e'))!.tree, undefined, 'the e2e record names its tree in its attachment only');
  await land.pass();
  const id = landingId({ workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: m.prepared });
  assert.deepEqual(r.calls, [`create ${id.slice(0, 8)}`, `merge ${m.prepared.slice(0, 8)}`, 'mark', 'archive'], logged.join('\n'));
  assert.deepEqual(logged, []);
  // A job pinned to classic (a quick fix) on the workflow engine is classic too.
  const pinned = await movedJob(m, m.prepared, classicPasses(m.tree), { engine: 'workflow', workflow_superseded: 'quick_fix' });
  assert.equal(await pinned.land.evidence(pinned.job, pinned.r.workspace, m.prepared), undefined);
  // An e2e output of whitespace alone is still output: it proves the run as its evidence file would.
  const blank = await movedJob(m, m.prepared, async (jobs, job) => {
    await putCommand(jobs, job, 'tests', testsPass(m.tree), m.tree, undefined);
    await putCommand(jobs, job, 'e2e', e2ePass({ output: ' \n\t\n' }), m.tree, undefined);
  });
  assert.equal(await blank.land.evidence(blank.job, blank.r.workspace, m.prepared), undefined);
});

test('auto_land: a classic job whose test and e2e passed on the prepared commit\'s tree (test_merged) lands that commit, the e2e tree from its attachment alone, evidence: []; on the workflow engine a pass there with its evidence file lands, an Accept there alone does not', async () => {
  const m = await movedMain();
  const preparedTree = git(m.w.repo, 'rev-parse', `${m.prepared}^{tree}`).trim();
  assert.notEqual(preparedTree, m.tree, 'main moved: the trees differ');
  const { r, job, logged, land } = await movedJob(m, m.prepared, classicPasses(preparedTree));
  for (const check of ['tests', 'e2e'] as const) {
    const record = (await r.jobs.readTests(WS, 'SF-1', 1, check))!;
    assert.equal(record.workflow_result!.tree, preparedTree, check);
    assert.deepEqual((await readCommandAttempt(r.jobs, job, check, 1, record.workflow_result!.attempt))?.evidence, [], check);
  }
  assert.equal((await r.jobs.readTests(WS, 'SF-1', 1, 'tests'))!.tree, preparedTree);
  assert.equal((await r.jobs.readTests(WS, 'SF-1', 1, 'e2e'))!.tree, undefined, 'the e2e record names its tree in its attachment only');
  await land.pass();
  await land.pass();
  const id = landingId({ workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: m.prepared });
  assert.deepEqual(r.calls, [`create ${id.slice(0, 8)}`, `merge ${m.prepared.slice(0, 8)}`, 'mark', 'archive'], logged.join('\n'));
  assert.deepEqual(logged, []);
  // Each check proved on either eligible tree: the test on the reviewed tree, the e2e on the prepared one.
  const mixed = await movedJob(m, m.prepared, async (jobs, job) => {
    await putCommand(jobs, job, 'tests', testsPass(m.tree), m.tree, undefined);
    await putCommand(jobs, job, 'e2e', e2ePass(), preparedTree, undefined);
  });
  assert.equal(await mixed.land.evidence(mixed.job, mixed.r.workspace, m.prepared), undefined);
  // The workflow engine's unified results prove a pass on the prepared commit's tree too (a run on the
  // merge), with a readable evidence file: it lands.
  const workflow = await movedJob(m, m.prepared, async (jobs, job) => {
    await putCommand(jobs, job, 'tests', testsPass(preparedTree), preparedTree, 'ok 1\n');
    await putCommand(jobs, job, 'e2e', e2ePass(), preparedTree, 'ok 1\n');
  }, { engine: 'workflow' });
  assert.equal(await workflow.land.evidence(workflow.job, workflow.r.workspace, m.prepared), undefined);
  await workflow.land.pass();
  assert.deepEqual(workflow.r.calls, [`create ${id.slice(0, 8)}`, `merge ${m.prepared.slice(0, 8)}`, 'mark', 'archive'], workflow.logged.join('\n'));
  // Without its evidence file, it does not.
  const unread = await movedJob(m, m.prepared, async (jobs, job) => {
    await putCommand(jobs, job, 'tests', testsPass(preparedTree), preparedTree, undefined);
    await putCommand(jobs, job, 'e2e', e2ePass(), preparedTree, 'ok 1\n');
  }, { engine: 'workflow' });
  assert.equal(await unread.land.evidence(unread.job, unread.r.workspace, m.prepared), 'the test command\'s evidence cannot be read');
  // The user's Accept of a failure counts on the reviewed tree only: one on the prepared tree alone leaves the job unlanded.
  const accepted = await movedJob(m, m.prepared, async (jobs, job) => {
    await putCommand(jobs, job, 'tests', testsPass(preparedTree, { outcome: 'failed', exit_code: 1 }), preparedTree, 'not ok 1\n');
    const failed = (await jobs.readTests(job.workspace, job.ticket, job.iteration))!;
    await jobs.writeTests(job.workspace, job.ticket, job.iteration, { ...failed, outcome: 'accepted_failing', accepted_at: '2026-12-13T09:20:00.000Z', accepted_from: 'failed' });
    await putCommand(jobs, job, 'e2e', e2ePass(), preparedTree, 'ok 1\n');
  }, { engine: 'workflow' });
  assert.match((await accepted.land.evidence(accepted.job, accepted.r.workspace, m.prepared)) ?? '', /^the test command has no proved pass \(/);
  await accepted.land.pass();
  assert.deepEqual(accepted.r.calls, []);
});

test('auto_land: a submodule pointer counts in both changes, whatever the checkout\'s settings ignore: another prepared pointer is refused, the reviewed one lands', async () => {
  const m = await movedMain();
  const repo = m.w.repo;
  const [reviewedSub, otherSub] = ['2'.repeat(40), '3'.repeat(40)];
  // A commit on parent with the files and, when given, the gitlink sub at that commit.
  const commit = async (parent: string, files: Record<string, string>, sub?: string): Promise<string> => {
    git(repo, 'checkout', '-q', '--detach', parent);
    for (const [file, text] of Object.entries(files)) {
      await writeFile(join(repo, file), text);
      git(repo, 'add', file);
    }
    if (sub !== undefined) {
      git(repo, 'update-index', '--add', '--cacheinfo', `160000,${sub},sub`);
    }
    git(repo, 'commit', '-q', '-m', 'commit');
    return git(repo, 'rev-parse', 'HEAD').trim();
  };
  const gitmodules = '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = all\n';
  const base = await commit(m.base, { '.gitmodules': gitmodules }, '1'.repeat(40));
  const reviewed = await commit(base, { 'feature.txt': 'feature\n' }, reviewedSub);
  const target = await commit(base, { 'other.txt': 'main moved\n' });
  const prepared = await commit(target, { 'feature.txt': 'feature\n' }, reviewedSub);
  const otherPointer = await commit(target, { 'feature.txt': 'feature\n' }, otherSub);
  // Every setting that hides a submodule's changes: the checkout's .gitmodules (on a branch with the submodule) and its config.
  git(repo, 'checkout', '-q', '--detach', prepared);
  git(repo, 'config', 'diff.ignoreSubmodules', 'all');
  git(repo, 'config', 'submodule.sub.ignore', 'all');
  assert.equal(await readFile(join(repo, '.gitmodules'), 'utf8'), gitmodules);
  const sub = { ...m, base, target, tree: git(repo, 'rev-parse', `${reviewed}^{tree}`).trim() };
  const refused = await movedJob(sub, otherPointer, classicPasses(sub.tree));
  assert.equal(await refused.land.evidence(refused.job, refused.r.workspace, otherPointer), 'the prepared change differs from the reviewed change');
  const same = await movedJob(sub, prepared, classicPasses(sub.tree));
  assert.equal(await same.land.evidence(same.job, same.r.workspace, prepared), undefined);
});

const DIFFERS = 'the prepared change differs from the reviewed change';

// The numbered lines of a file, those given replaced.
const numbered = (changes: Record<number, string> = {}): string => Array.from({ length: 12 }, (_, index) => `${changes[index + 1] ?? `line ${index + 1}`}\n`).join('');

// A commit on parent with the files, the checkout left on it.
async function commitOn(repo: string, parent: string, files: Record<string, string>): Promise<string> {
  git(repo, 'checkout', '-q', '--detach', parent);
  for (const [file, text] of Object.entries(files)) {
    await writeFile(join(repo, file), text);
    git(repo, 'add', file);
  }
  git(repo, 'commit', '-q', '-m', 'commit');
  return git(repo, 'rev-parse', 'HEAD').trim();
}

// movedMain's repository with a base, a reviewed and a target commit of its own (each the files it
// writes): the world movedJob takes, and the reviewed commit.
async function movedFiles(files: { base: Record<string, string>; reviewed: Record<string, string>; target: Record<string, string> }): Promise<{ m: Awaited<ReturnType<typeof movedMain>>; repo: string; reviewed: string }> {
  const m = await movedMain();
  const repo = m.w.repo;
  const base = await commitOn(repo, m.base, files.base);
  const reviewed = await commitOn(repo, base, files.reviewed);
  const target = await commitOn(repo, base, files.target);
  return { m: { ...m, base, target, tree: git(repo, 'rev-parse', `${reviewed}^{tree}`).trim() }, repo, reviewed };
}

// Git's cherry-pick of the commit onto the target.
function pickOnto(repo: string, target: string, commit: string): string {
  git(repo, 'checkout', '-q', '--detach', target);
  git(repo, 'cherry-pick', commit);
  return git(repo, 'rev-parse', 'HEAD').trim();
}

// Main changed line 3, the reviewed change line 5 of the same file.
const besideLine = (): ReturnType<typeof movedFiles> => movedFiles({
  base: { 'list.txt': numbered() }, reviewed: { 'list.txt': numbered({ 5: 'reviewed' }) }, target: { 'list.txt': numbered({ 3: 'main' }) },
});

// Every object of the checkout, its refs, its index and its status, read without writing any.
const checkoutState = (repo: string): Record<string, string> => ({
  objects: git(repo, 'cat-file', '--batch-all-objects', '--batch-check'),
  refs: `${git(repo, 'rev-parse', 'HEAD')}${git(repo, 'for-each-ref')}`,
  index: readFileSync(join(repo, '.git', 'index')).toString('hex'),
  status: git(repo, '--no-optional-locks', 'status', '--porcelain'),
});

test('auto_land: a change that Git alone moved onto the new main lands, though main changed a line beside it or already holds one of its files; one more changed line is refused', async () => {
  const situations: Array<[string, () => ReturnType<typeof movedFiles>, Record<string, string>]> = [
    ['main changed a line beside the change', besideLine, { 'list.txt': numbered({ 3: 'main', 5: 'reviewed', 11: 'nobody saw this' }) }],
    ['main holds one of the two files as reviewed', () => movedFiles({
      base: { 'list.txt': numbered(), 'same.txt': numbered() },
      reviewed: { 'list.txt': numbered({ 5: 'reviewed' }), 'same.txt': numbered({ 5: 'reviewed' }) },
      target: { 'same.txt': numbered({ 5: 'reviewed' }), 'other.txt': 'main moved\n' }, // other.txt keeps the prepared tree off the reviewed one
    }), { 'list.txt': numbered({ 5: 'reviewed' }), 'same.txt': numbered({ 5: 'reviewed', 11: 'nobody saw this' }) }],
  ];
  for (const [what, make, more] of situations) {
    const { m, repo, reviewed } = await make();
    const prepared = pickOnto(repo, m.target, reviewed);
    const extra = await commitOn(repo, m.target, more);
    git(repo, 'checkout', '-q', 'main');
    assert.notEqual(git(repo, 'rev-parse', `${prepared}^{tree}`).trim(), m.tree, what); // else it lands as the reviewed tree itself
    const picked = await movedJob(m, prepared, classicPasses(m.tree));
    assert.equal(await picked.land.evidence(picked.job, picked.r.workspace, prepared), undefined, what);
    await picked.land.pass();
    const id = landingId({ workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: prepared });
    assert.deepEqual([picked.r.calls, picked.logged], [[`create ${id.slice(0, 8)}`, `merge ${prepared.slice(0, 8)}`, 'mark', 'archive'], []], what);
    const changed = await movedJob(m, extra, classicPasses(m.tree));
    assert.equal(await changed.land.evidence(changed.job, changed.r.workspace, extra), DIFFERS, what);
    await changed.land.pass();
    assert.deepEqual([changed.r.calls, (await listLandings(changed.r.state)).records], [[], []], what);
  }
});

test('auto_land: a prepared commit that holds the resolution of a conflict between main and the reviewed change waits for the user', async () => {
  // Main's other.txt keeps a resolution to the reviewed line off the reviewed tree itself.
  const { m, repo } = await movedFiles({
    base: { 'list.txt': numbered() }, reviewed: { 'list.txt': numbered({ 5: 'reviewed' }) }, target: { 'list.txt': numbered({ 5: 'main' }), 'other.txt': 'main moved\n' },
  });
  // Resolved to both lines, and to the reviewed line alone (main's line is gone).
  for (const line of ['main\nreviewed', 'reviewed']) {
    const resolved = await commitOn(repo, m.target, { 'list.txt': numbered({ 5: line }) });
    git(repo, 'checkout', '-q', 'main');
    const { r, job, logged, land } = await movedJob(m, resolved, classicPasses(m.tree));
    assert.equal(await land.evidence(job, r.workspace, resolved), DIFFERS);
    await land.pass();
    assert.deepEqual([r.calls, logged, (await listLandings(r.state)).records], [[], [`${WS}/SF-1: not landed by itself: ${DIFFERS}.`], []]);
  }
});

test('auto_land: asked twice about a moved change, the checkout keeps the objects of the first time, and its refs, index and status never change', async () => {
  const { m, repo, reviewed } = await besideLine();
  const prepared = pickOnto(repo, m.target, reviewed);
  git(repo, 'checkout', '-q', 'main');
  const { r, job, land } = await movedJob(m, prepared, classicPasses(m.tree));
  const { objects: _before, ...before } = checkoutState(repo);
  assert.equal(await land.evidence(job, r.workspace, prepared), undefined);
  const first = checkoutState(repo);
  const { objects: _first, ...rest } = first;
  assert.deepEqual(rest, before);
  await new Promise((resolve) => setTimeout(resolve, 1100)); // another second: a commit dated now would be another object
  assert.equal(await land.evidence(job, r.workspace, prepared), undefined);
  assert.deepEqual(checkoutState(repo), first);
});

test('auto_land: a Git that does not know the merge, is stopped in it, cannot write the reviewed tree\'s commit or cannot start for either leaves the moved change to the user', async () => {
  const { m, repo, reviewed } = await besideLine();
  const prepared = pickOnto(repo, m.target, reviewed);
  git(repo, 'checkout', '-q', 'main');
  const { r, job, land } = await movedJob(m, prepared, classicPasses(m.tree));
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const path = process.env.PATH;
  // The last call before the one that cannot start takes the execute permission off the only git on
  // PATH: the second of the two diffs (started after the first) before commit-tree, commit-tree before merge-tree.
  const noStart = '/bin/chmod 600 "$0"';
  const failures = [
    ['merge-tree', 'exit 129'], ['merge-tree', 'kill -TERM $$'], ['commit-tree', 'exit 128'], [`${m.target} ${prepared}`, noStart], ['commit-tree', noStart],
  ] as const;
  for (const [args, action] of failures) {
    const bin = await fresh('git-bin');
    await writeFile(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" ${args} "*) ${action} ;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
    process.env.PATH = bin;
    try {
      assert.equal(await land.evidence(job, r.workspace, prepared), DIFFERS, `${args}: ${action}`);
    } finally {
      process.env.PATH = path;
    }
  }
  assert.equal(await land.evidence(job, r.workspace, prepared), undefined);
});

test('auto_land: a changed prepared diff, a missing object or base, a failed, missing or outputless run, a wrong tree and a stale command each leave the classic job ready with no claim, their reason logged once', async () => {
  const m = await movedMain();
  const missingTarget = 'f'.repeat(40);
  const preparedTree = git(m.w.repo, 'rev-parse', `${m.prepared}^{tree}`).trim();
  const targetTree = git(m.w.repo, 'rev-parse', `${m.target}^{tree}`).trim();
  assert.equal(new Set([m.tree, preparedTree, targetTree]).size, 3, 'three distinct trees');
  // A test record on one tree whose attachment names another (the step's writer drops such a tree: a record edited or
  // left by an older factory), the e2e passed on the reviewed tree.
  const splitTests = (recordTree: string, attachedTree: string) => async (jobs: JobStore, job: Job): Promise<void> => {
    await putCommand(jobs, job, 'tests', testsPass(recordTree), recordTree, undefined);
    const record = (await jobs.readTests(WS, 'SF-1', 1, 'tests'))!;
    await jobs.writeTests(WS, 'SF-1', 1, { ...record, workflow_result: { ...record.workflow_result!, tree: attachedTree } }, 'tests');
    await putCommand(jobs, job, 'e2e', e2ePass(), m.tree, undefined);
  };
  const cases: Array<[string, () => Promise<Moved>]> = [
    ['the prepared change differs from the reviewed change', () => movedJob(m, m.changed, classicPasses(m.tree))],
    ['the prepared change differs from the reviewed change', () => movedJob(m, m.spaced, classicPasses(m.tree))],
    ['a commit or tree of the reviewed or the prepared change is missing from the checkout', () => movedJob(m, m.prepared, classicPasses(m.tree), { target_commit: missingTarget })],
    ['the prepared commit is not the reviewed tree, and the reviewed base or the target it was prepared on is not recorded', () => movedJob(m, m.prepared, classicPasses(m.tree), {}, null)],
    ['the test command has no proved pass (its run is failed)', () => movedJob(m, m.prepared, async (jobs, job) => {
      await putCommand(jobs, job, 'tests', testsPass(m.tree, { outcome: 'failed', exit_code: 1 }), m.tree, undefined);
      await putCommand(jobs, job, 'e2e', e2ePass(), m.tree, undefined);
    })],
    ['the e2e command has no proved pass (no run is recorded)', () => movedJob(m, m.prepared, async (jobs, job) => {
      await putCommand(jobs, job, 'tests', testsPass(m.tree), m.tree, undefined);
    })],
    ['the e2e command has no proved pass (its record keeps no output)', () => movedJob(m, m.prepared, async (jobs, job) => {
      await putCommand(jobs, job, 'tests', testsPass(m.tree), m.tree, undefined);
      await putCommand(jobs, job, 'e2e', e2ePass({ output: '' }), m.tree, undefined);
    })],
    // A tree that is neither the reviewed nor the prepared one (main's moved tree): a run there proves nothing.
    ['the test command has no proved pass (its run was on another tree than the reviewed one)', () => movedJob(m, m.prepared, async (jobs, job) => {
      await putCommand(jobs, job, 'tests', testsPass(targetTree), targetTree, undefined);
      await putCommand(jobs, job, 'e2e', e2ePass(), m.tree, undefined);
    })],
    // A record and its attachment on two eligible trees, either way round, bind no run to one tree.
    ['the test command has no proved pass (its run was on another tree than the reviewed one)', () => movedJob(m, m.prepared, splitTests(m.tree, preparedTree))],
    ['the test command has no proved pass (its run was on another tree than the reviewed one)', () => movedJob(m, m.prepared, splitTests(preparedTree, m.tree))],
    ['the e2e command has no proved pass (its run was on another tree than the reviewed one)', () => movedJob(m, m.prepared, async (jobs, job) => {
      await putCommand(jobs, job, 'tests', testsPass(m.tree), m.tree, undefined);
      await putCommand(jobs, job, 'e2e', e2ePass(), targetTree, undefined);
    })],
    ['the test command has no proved pass (its run had another command than the one configured now)', () => movedJob(m, m.prepared, async (jobs, job) => {
      await putCommand(jobs, job, 'tests', testsPass(m.tree, { command: 'npm run old-test' }), m.tree, undefined);
      await putCommand(jobs, job, 'e2e', e2ePass(), m.tree, undefined);
    })],
  ];
  for (const [reason, make] of cases) {
    const { r, logged, land } = await make();
    await land.pass();
    await land.pass();
    assert.deepEqual(logged, [`software-factory/SF-1: not landed by itself: ${reason}.`], reason);
    assert.deepEqual([r.calls, await autoLandEvents(r.jobs), (await listLandings(r.state)).records, (await r.jobs.read(WS, 'SF-1'))!.state], [[], [], [], 'ready_for_human_review'], reason);
  }
});

test('auto_land: a workflow job\'s command proof needs the unified results\' evidence files: readable ones pass, evidence: [] is refused whatever the classic records hold', async () => {
  const m = await movedMain();
  const workflowJob = (log: string | undefined): Promise<Moved> => movedJob(m, m.prepared, async (jobs, job) => {
    await putCommand(jobs, job, 'tests', testsPass(m.tree), m.tree, log);
    await putCommand(jobs, job, 'e2e', e2ePass(), m.tree, log);
  }, { engine: 'workflow' });
  const files = await workflowJob('ok 1\n');
  assert.equal(await files.land.evidence(files.job, files.r.workspace, m.prepared), undefined);
  const empty = await workflowJob(undefined);
  assert.equal(await empty.land.evidence(empty.job, empty.r.workspace, m.prepared), 'the test command\'s evidence cannot be read');
  await empty.land.pass();
  assert.deepEqual([empty.r.calls, (await listLandings(empty.r.state)).records], [[], []]);
});

test('the quiet planner minutes count from the archive too: an update right after the archive waits ten minutes even with no planner at all', async () => {
  const r = await rig();
  const key = { workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: SHA };
  const id = landingId(key);
  await writeLanding(r.state, id, {
    key, status: 'planner_wait', ready_at: T0, retries: 0, check_deadline: null, update_deadline: new Date(r.clock.now + UPDATE_CAP_MS).toISOString(), update_started_at: null,
    request_id: null, merge_commit: null, archive_dir: `jobs/${WS}/SF-1.20261213T100000Z`, mr: null, updater: null, steps: {}, result: null,
  });
  const land = new Evidenced(r.ports({ plannerActivity: async () => undefined }));
  await land.pass();
  r.clock.now += PLANNER_QUIET_MS - 1;
  await land.pass();
  assert.deepEqual(r.spawned, []);
  r.clock.now += 1;
  await land.pass();
  assert.deepEqual(r.spawned, [id]);
});

test('the transition-free merge request events of a landing carry its id (auto_land), and only those', async () => {
  const state = await fresh('mark');
  const jobs = new JobStore(state);
  await jobs.write(jobOf());
  const { landingStore } = await import('../src/execution/auto-land.js');
  const store = landingStore(storePort(jobs, []), 'f'.repeat(64));
  await store.jobs.appendEvent(WS, 'SF-1', { ts: T0, iteration: 1, type: 'merge_request', action: 'created', host: 'github', number: 7, url: MR.url, mr_state: 'open' });
  await store.jobs.appendEvent(WS, 'SF-1', { ts: T0, iteration: 1, type: 'notify_failed', channel: 'ntfy', message: 'x' });
  await store.jobs.write({ ...jobOf(), mr: MR });
  const [created, other] = await events(jobs);
  assert.deepEqual([created!.auto_land, other!.auto_land, (await jobs.read(WS, 'SF-1'))!.mr?.number], [{ landing_id: 'f'.repeat(64) }, undefined, 7]);
});

test('Stats keeps a recovered job\'s terminal finish at its first push, through pushed → working → pushed', async () => {
  const state = await fresh('stats');
  const jobs = new JobStore(state);
  const first = '2026-12-10T10:00:00.000Z';
  const again = '2026-12-12T10:00:00.000Z';
  const job = jobOf({ state: 'working', mr: MR, iteration: 2, created_at: '2026-12-10T08:00:00.000Z', updated_at: '2026-12-11T09:00:00.000Z' });
  await putJob(jobs, job, [[null, 'starting', 0, job.created_at], ['preparing_mr', 'ready_for_human_review', 1, '2026-12-10T09:00:00.000Z'], ['ready_for_human_review', 'pushed', 1, first], ['pushed', 'working', 1, '2026-12-11T09:00:00.000Z']]);
  const compute = async (): Promise<{ total: number; pushed: number; day: string | undefined }> => {
    const payload = await new Stats(state, jobs, { now: () => new Date('2026-12-13T12:00:00.000Z') }).compute({ days: 7, workspace: null });
    return { ...payload.totals.jobs_finished, day: payload.days_rows.find((row) => row.finished > 0)?.day };
  };
  const recovering = await compute();
  assert.deepEqual([recovering.total, recovering.pushed, recovering.day], [1, 1, '2026-12-10']);
  await jobs.write({ ...job, state: 'pushed', updated_at: again });
  await jobs.appendEvent(WS, 'SF-1', { ts: again, iteration: 2, state: { from: 'ready_for_human_review', to: 'pushed' } });
  const repushed = await compute();
  assert.deepEqual([repushed.total, repushed.pushed, repushed.day], [1, 1, '2026-12-10']);
});

test('readyStep publishes a recovered job ready for its next landing, fresh, without a hand-over, and its notification is low', async () => {
  const w = await world();
  const state = await fresh('ready');
  const jobs = new JobStore(state);
  const target = git(w.repo, 'rev-parse', 'main').trim();
  const recovery = { landing_id: 'e'.repeat(64), pushed_sha: w.sha, base_sha: target, fix_parent_sha: w.sha, mr: { host: MR.host, number: MR.number, url: MR.url } };
  const job = jobOf({ state: 'preparing_mr', mr: MR, target_commit: target, landing_recovery: recovery });
  await jobs.write(job);
  const handovers: string[] = [];
  const workspace: Workspace = { name: WS, readCheckout: w.repo, workCheckout: w.repo, handoff: 'checkout' };
  await readyStep({
    store: storePort(jobs, []), sessions: { live: new Map() }, settings: { config: { handoff: 'checkout', sensitivePaths: [] } as unknown as Config, resolve: async () => workspace },
    lastFiles: async () => [], handOver: async (ready) => {
      handovers.push(ready.ticket);
      return { ok: true, job: ready };
    },
  }, job, w.repo, workspace, 'feat(SF-1): The feature\n\n## What\nIt.\n');
  const ready = (await jobs.read(WS, 'SF-1'))!;
  assert.deepEqual([ready.state, ready.prepared_commit, ready.base_commit, ready.handoff_skipped?.code, handovers], ['ready_for_human_review', git(w.repo, 'rev-parse', 'SF-1-x').trim(), target, 'landing_recovery', []]);
  assert.deepEqual((await events(jobs)).filter((event) => event.state !== undefined).at(-1)!.state, { from: 'preparing_mr', to: 'ready_for_human_review' });
  const sent: Array<{ priority: string }> = [];
  await stateNotifier({} as never, jobs, async () => 'full', (async (notification: { priority: string }) => {
    sent.push(notification);
    return [];
  }) as never)(ready, 'preparing_mr');
  assert.deepEqual(sent.map((one) => one.priority), ['low']);
});

const MR_TEXT = [
  'feat(SF-1): The feature', '',
  '## What', 'Adds the feature.', '## Why', 'The ticket asks for it.', '## How', 'One file.', '## Why the change', 'Readers need it.',
  '## Special things to note', '- None.', '## Change outline', '- feature.txt', '## Testing', 'npm test: passed', '## Screenshots', 'N/A',
  '## Checklist', '- [x] Branch name', '- [x] Target branch', '',
].join('\n');

// The production wiring in this process: the workspace software-factory (auto_land on) over a checkout whose origin is
// git@github.com:acme/factory.git served from the bare repository (an ssh command), the fake GitHub, an Execution with Setup's
// ticket archive bound exactly as sf serve binds it, and the automatic landing on its parts.
interface Wired { w: Awaited<ReturnType<typeof world>>; fake: FakeForge; execution: Execution; setup: Setup; state: string; config: string; notes: Array<[string, string]>; land: AutoLand }

async function wired(over: Partial<Parameters<Execution['autoLand']>[0]> = {}): Promise<Wired> {
  const w = await world();
  const root = await fresh('wired');
  const state = join(root, 'state');
  const config = join(root, 'config');
  await mkdir(join(state, 'worktrees', WS), { recursive: true });
  const ssh = join(root, 'ssh');
  await writeFile(ssh, `#!/bin/sh\ncase "$*" in *git-receive-pack*) exec git-receive-pack '${w.bare}';; *) exec git-upload-pack '${w.bare}';; esac\n`);
  await chmod(ssh, 0o755);
  git(w.repo, 'remote', 'set-url', 'origin', 'git@github.com:acme/factory.git');
  git(w.repo, 'config', 'core.sshCommand', ssh);
  git(w.repo, 'config', 'ssh.variant', 'simple');
  await saveRegistry({ workspaces: { [WS]: { read_checkout: w.repo, auto_land: true, handoff: 'off' } } }, config);
  process.env.SF_CONFIG_DIR = config;
  const fake = await startFakeForge('github', 'acme/factory');
  const settings: Config = {
    stateDir: state, checkAfterStartMin: 15, checkAfterFixMin: 5, maxTurns: 10, turnLimitContinues: 1, maxIterations: 5, quickFixMaxLines: 30, quickFixMaxFiles: 2, claudePath: FAKE,
    sandbox: undefined, model: undefined, worktreeRoot: join(state, 'worktrees'), maxJobs: 3, sensitivePaths: [],
    review: false, reviewModel: undefined, reviewMaxTurns: 60, simplify: false, taskCheckMaxTurns: 30, taskCheckAuto: false, taskCheckParallel: 1, rulesMaxBytes: 49152,
    gate: { on: false, reason: 'SF_GATE=off' }, codexModel: undefined, gateMaxRounds: 3, gateMaxTokens: 5_000_000, gateTimeoutMs: 900_000, gateLevel: 'auto', gateFullPaths: [],
    forge: { githubToken: 'github_pat_TEST', githubApi: fake.url, gitlabToken: undefined, gitlabUrl: undefined }, handoff: 'off', smokeProbeAllow: undefined, testTimeoutMs: 60_000,
  };
  const env = await newEnv(`auto-land-wired-${counter}`);
  let setup: Setup | undefined;
  // As sf serve binds it (src/cli-main.ts): Setup's ticket archive with the landing's id.
  const archiveTicket = async (workspace: string, ticket: string, landingId?: string) => (await setup!.archiveTicket(workspace, ticket, landingId)).retired;
  const execution = new Execution(settings, (name) => resolveWorkspace(name, config), () => {}, '', { launch: runnerLauncher(processEnv(env)), archiveTicket });
  setup = new Setup({ configDir: config, jobs: execution.jobs, exclusive: (work) => execution.exclusive(work) });
  const notes: Array<[string, string]> = [];
  const land = execution.autoLand({
    dependencyStates: async (refs) => refs.map((ref) => ({ ...ref, state: 'merged' as const })), updating: () => false, queueHeld: async () => false, holdIfFree: async () => 'taken', releaseIfOwn: async () => false, replaceHoldIfOwn: async () => 'taken', holdReason: async () => null,
    plannerActivity: async () => undefined, spawnUpdater: () => undefined, updaterAlive: () => true, notify: (_w, _t, action, detail) => void notes.push([action, detail]),
    archiveTask: async (workspace, ticket, id) => void await setup!.archiveTicket(workspace, ticket, id).catch((error: unknown) => (error instanceof FactoryError && error.code === 'task_not_found' ? undefined : Promise.reject(error))),
    log: () => undefined,
    ...over,
  });
  return { w, fake, execution, setup, state, config, notes, land };
}

const mrTextOf = (ticket: string): string => MR_TEXT.replace('feat(SF-1)', `feat(${ticket})`);

// A commit on the checkout's branch with the ticket's MR text as its message (as Clean commits it).
function commitWithMrText(repo: string, file: string, text: string, ticket: string): string {
  execFileSync('sh', ['-c', 'printf "%s" "$1" > "$2"', 'sh', text, file], { cwd: repo });
  git(repo, 'add', file);
  const message = join(repo, '.git', 'test-message');
  execFileSync('sh', ['-c', 'printf "%s" "$1" > "$2"', 'sh', messageText(mrMessage(mrTextOf(ticket))), message]);
  git(repo, 'commit', '-q', '--cleanup=verbatim', '-F', message);
  return git(repo, 'rev-parse', 'HEAD').trim();
}

// A ready job of the branch with its evidence (meta.json's tree, a clean Claude review result), its Task file and MR text.
async function readyJob(x: Wired, job: Job): Promise<void> {
  const jobs = x.execution.jobs;
  await putJob(jobs, job, [[null, 'starting', 0, T0], ['preparing_mr', 'ready_for_human_review', job.iteration, '2026-12-13T09:30:00.000Z']]);
  await putIteration(jobs, job.ticket, job.iteration, git(x.w.repo, 'rev-parse', `${job.prepared_commit}^{tree}`).trim());
  await putResult(jobs, job.ticket, job.iteration, 'claude_review', 'pass');
  await jobs.writeMrText(WS, job.ticket, mrTextOf(job.ticket));
  await putTask(x.w.repo, job.ticket);
}

test('production wiring on the fake forge: a ready job is pushed, its pull request opened and merged, marked once and archived with its Task file (the landing id through Setup), each merge_request event the landing\'s', async () => {
  const x = await wired();
  try {
    git(x.w.repo, 'checkout', '-q', '-b', 'SF-2-x', 'main');
    const tip = commitWithMrText(x.w.repo, 'two.txt', 'two\n', 'SF-2');
    git(x.w.repo, 'checkout', '-q', 'main');
    await readyJob(x, jobOf({ ticket: 'SF-2', branch: 'SF-2-x', prepared_commit: tip }));
    // The user's Archive of a ticket the landing owns is refused; the landing's own goes through.
    await x.land.pass();
    const id = landingId({ workspace: WS, ticket: 'SF-2', created_at: T0, iteration: 1, sha: tip });
    const record = (await readLanding(x.state, id))!;
    assert.deepEqual([record.status, record.result], ['planner_wait', null], JSON.stringify([record, x.notes]));
    assert.equal(execFileSync('git', ['--git-dir', x.w.bare, 'rev-parse', 'SF-2-x'], { encoding: 'utf8' }).trim(), tip);
    assert.deepEqual(x.fake.mrs.map((mr) => [mr.number, mr.branch, mr.state]), [[1, 'SF-2-x', 'merged']]);
    assert.deepEqual(x.fake.requests.filter((request) => request.method === 'PUT').map((request) => request.body), [{ merge_method: 'merge', sha: tip }]);
    // Archived with its Task file: the job directory and .software-factory/archive/SF-2.md.
    assert.equal(await x.execution.jobs.read(WS, 'SF-2'), undefined);
    assert.deepEqual(await readdir(join(x.w.repo, '.software-factory', 'archive')), ['SF-2.md']);
    const archived = record.archive_dir!.split('/').at(-1)!;
    const logged = (await readFile(x.execution.jobs.eventsPath(WS, archived), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(logged.filter((event) => event.type === 'merge_request').map((event) => [event.action, event.auto_land]), [['created', { landing_id: id }], ['merged', { landing_id: id }]]);
    assert.equal(logged.filter((event) => event.type === 'merged_on_target').length, 1);
    assert.deepEqual(logged.filter((event) => event.state !== undefined).map((event) => (event.state as { to: string }).to).slice(-1), ['pushed']);
    assert.deepEqual(x.notes.map(([action]) => action), ['archived']);
  } finally {
    await x.fake.close();
  }
});

test('production wiring: an archive cut off after the Task file moved is finished on replay (the MR text and the images follow it) before the landing moves on', async () => {
  const x = await wired();
  try {
    const dir = join(x.w.repo, '.software-factory');
    await putTask(x.w.repo, 'SF-4');
    await writeFile(join(dir, 'SF-4.mr.md'), mrTextOf('SF-4'));
    await mkdir(join(dir, 'SF-4'));
    await writeFile(join(dir, 'SF-4', '1.png'), 'png');
    // The old archive of the ticket, then the cut: the job retired and the Task file moved, the rest still active.
    await mkdir(join(dir, 'archive', 'SF-4'), { recursive: true });
    await writeFile(join(dir, 'archive', 'SF-4', 'old.png'), 'old');
    await x.execution.jobs.write(jobOf({ ticket: 'SF-4', branch: 'SF-4-x', state: 'pushed', mr: { ...MR, state: 'merged' } }));
    const name = await x.execution.jobs.archive(WS, 'SF-4');
    await writeFile(join(dir, 'archive', 'SF-4.md'), await readFile(join(dir, 'SF-4.md')));
    await rm(join(dir, 'SF-4.md'));
    const key = { workspace: WS, ticket: 'SF-4', created_at: T0, iteration: 1, sha: SHA };
    const id = landingId(key);
    await writeLanding(x.state, id, {
      key, status: 'archiving', ready_at: T0, retries: 0, check_deadline: null, update_deadline: null, update_started_at: null, request_id: null,
      merge_commit: null, archive_dir: null, mr: null, updater: null, steps: {}, result: null,
    });
    await x.land.pass();
    assert.deepEqual([(await readLanding(x.state, id))!.status, (await readLanding(x.state, id))!.archive_dir], ['planner_wait', `jobs/${WS}/${name}`]);
    assert.deepEqual((await readdir(dir)).sort(), ['archive']);
    assert.deepEqual((await readdir(join(dir, 'archive'))).sort(), ['SF-4', 'SF-4.md', 'SF-4.mr.md']);
    assert.deepEqual(await readdir(join(dir, 'archive', 'SF-4')), ['1.png']);
    // Without the landing's id, a Task file no longer active is still task_not_found.
    await assert.rejects(x.setup.archiveTicket(WS, 'SF-4'), (error: unknown) => error instanceof FactoryError && error.code === 'task_not_found');
  } finally {
    await x.fake.close();
  }
});

test('production wiring: Start refuses a ticket the landing owns (job_exists), before the archive and the claim; the user\'s Archive is refused while it owns the ticket', async () => {
  const x = await wired();
  try {
    await putTask(x.w.repo, 'SF-3');
    await x.execution.jobs.write(jobOf({ ticket: 'SF-3', branch: 'SF-3-x', state: 'pushed', mr: MR }));
    const key = { workspace: WS, ticket: 'SF-3', created_at: T0, iteration: 1, sha: SHA };
    await claimLanding(x.state, landingId(key), {
      key, status: 'pending', ready_at: T0, retries: 0, check_deadline: null, update_deadline: null, update_started_at: null, request_id: null,
      merge_commit: null, archive_dir: null, mr: null, updater: null, steps: {}, result: null,
    });
    await assert.rejects(x.execution.start(WS, 'SF-3'), (error: unknown) => error instanceof FactoryError && error.code === 'job_exists');
    await assert.rejects(x.execution.archiveFinished(WS, 'SF-3'), (error: unknown) => error instanceof FactoryError && error.code === 'landing_in_progress');
    await assert.rejects(x.execution.reset(WS, 'SF-3'), (error: unknown) => error instanceof FactoryError && error.code === 'landing_in_progress');
    // Nothing archived, nothing claimed.
    assert.equal((await x.execution.jobs.read(WS, 'SF-3'))!.created_at, T0);
    assert.deepEqual(await readdir(join(x.w.repo, '.software-factory')), ['SF-3.md']);
  } finally {
    await x.fake.close();
  }
});

test('a claim whose write fails halfway leaves no record: nothing is unreadable, not even while it is written, another ticket starts, and the next claim of the landing succeeds', async () => {
  const x = await wired();
  try {
    await putTask(x.w.repo, 'SF-3');
    const key = { workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: SHA };
    const id = landingId(key);
    const record: LandingRecord = {
      key, status: 'pending', ready_at: T0, retries: 0, check_deadline: null, update_deadline: null, update_started_at: null, request_id: null,
      merge_commit: null, archive_dir: null, mr: null, updater: null, steps: {}, result: null,
    };
    const dir = join(x.state, 'auto-land');
    const probe = await open(join(x.w.repo, 'README.md'));
    const handles = Object.getPrototypeOf(probe) as { writeFile: (this: unknown, data: string) => Promise<void> };
    await probe.close();
    const writeWhole = handles.writeFile;
    // What a kill at this point would leave: the half-written file, whatever its name.
    let cut: { listed: Awaited<ReturnType<typeof listLandings>>; names: string[] } | undefined;
    const failing = mock.method(handles, 'writeFile', async function (this: unknown, data: string) {
      await writeWhole.call(this, data.slice(0, data.length / 2));
      cut = { listed: await listLandings(x.state), names: await readdir(dir) };
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    });
    try {
      await assert.rejects(claimLanding(x.state, id, record), /ENOSPC/);
    } finally {
      failing.mock.restore();
    }
    assert.deepEqual(cut?.listed, { records: [], unreadable: [] });
    assert.equal(cut.names.length, 1);
    assert.deepEqual(await readdir(dir), []);
    assert.equal(await readLanding(x.state, id), undefined);
    // The leftover of a killed write blocks nothing either.
    await writeFile(join(dir, cut.names[0]!), '{ "key": {');
    assert.deepEqual(await listLandings(x.state), { records: [], unreadable: [] });
    await x.execution.start(WS, 'SF-3');
    assert.notEqual(await x.execution.jobs.read(WS, 'SF-3'), undefined);
    assert.equal(await claimLanding(x.state, id, record), true);
    assert.deepEqual(await readLanding(x.state, id), record);
    assert.equal(await claimLanding(x.state, id, record), false);
  } finally {
    await x.execution.abort(WS, 'SF-3', false).catch(() => undefined);
    await x.fake.close();
  }
});

test('production wiring: a recovered branch lands by a plain fast-forward of the same pull request, the Clean commit on the merge checked first, one push delivery, no rebase', async () => {
  const x = await wired();
  try {
    x.fake.mrs.push({ number: 1, branch: 'SF-1-x', base: 'main', title: 'feat(SF-1): The feature', body: 'Published.', state: 'open', draft: false, mergeable: true, mergeableState: 'clean', detailed: 'mergeable', merge_commit: null });
    const main = x.w.moveMain('other.txt', 'other\n');
    git(x.w.repo, 'fetch', '-q', x.w.bare, 'main:refs/remotes/origin/main');
    git(x.w.repo, 'checkout', '-q', 'SF-1-x');
    git(x.w.repo, 'merge', '-q', '--no-ff', '--no-edit', 'origin/main');
    const merge = git(x.w.repo, 'rev-parse', 'HEAD').trim();
    const clean = commitWithMrText(x.w.repo, 'feature.txt', 'feature, fixed\n', 'SF-1');
    git(x.w.repo, 'checkout', '-q', 'main');
    const opened = (await (await import('../src/forge.js')).forgeFor('git@github.com:acme/factory.git', { githubToken: 'github_pat_TEST', githubApi: x.fake.url, gitlabToken: undefined, gitlabUrl: undefined }).status(1));
    const identity = { host: 'github' as const, number: 1, url: opened.url };
    const recovery = { landing_id: 'e'.repeat(64), pushed_sha: x.w.sha, base_sha: main, fix_parent_sha: merge, mr: identity };
    await readyJob(x, jobOf({ iteration: 2, prepared_commit: clean, mr: { ...identity, state: 'open' }, base_commit: main, landing_recovery: recovery }));
    await x.land.pass();
    const id = landingId({ workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 2, sha: clean });
    const record = (await readLanding(x.state, id))!;
    assert.deepEqual([record.status, record.result], ['planner_wait', null], JSON.stringify([record, x.notes]));
    // Origin's branch fast-forwarded from the pushed commit through the merge to the Clean commit; main untouched; the same pull request.
    assert.equal(execFileSync('git', ['--git-dir', x.w.bare, 'rev-parse', 'SF-1-x'], { encoding: 'utf8' }).trim(), clean);
    execFileSync('git', ['--git-dir', x.w.bare, 'merge-base', '--is-ancestor', x.w.sha, clean]);
    assert.equal(execFileSync('git', ['--git-dir', x.w.bare, 'rev-parse', 'main'], { encoding: 'utf8' }).trim(), main);
    assert.deepEqual(x.fake.mrs.map((one) => [one.number, one.state, one.body]), [[1, 'merged', 'Published.']]);
    assert.ok(!x.fake.requests.some((request) => request.method === 'POST' && request.path.endsWith('/pulls')), 'no new pull request');
    const archived = record.archive_dir!.split('/').at(-1)!;
    const dir = x.execution.jobs.dir(WS, archived);
    const pushes = (await readdir(dir)).filter((name) => /^job\.result-.+\.json$/.test(name));
    const results = await Promise.all(pushes.map(async (name) => JSON.parse(await readFile(join(dir, name), 'utf8')) as { step: string; iteration: number; status: string }));
    assert.deepEqual(results.filter((result) => result.step === 'push').map((result) => [result.iteration, result.status]), [[2, 'pass']]);
    const pushed = JSON.parse(await readFile(join(dir, 'job.json'), 'utf8')) as Job;
    assert.equal(pushed.landing_recovery, undefined);
  } finally {
    await x.fake.close();
  }
});

test('the rule Skip on a real run: the simplification pass\'s suggestions are skipped by the rule in the opted-in workspace (skipped_by and by rule, decision row auto_land: simplify_skip), and MR preparation goes on', async () => {
  const env = await newEnv('auto-land-skip', { SF_REVIEW: 'on', SF_SIMPLIFY: 'on', SF_GATE: 'off' });
  const repo = await newRepo(env, 'auto-land-skip-repo', false);
  await saveRegistry({ workspaces: { [WS]: { read_checkout: repo, auto_land: true, handoff: 'off' } } }, env.config);
  await putHarnessTask(env, repo, 'S-5', 'Greet the reader');
  const item = { path: 'README.md', problem: 'It greets anyone.', expected: 'Check the reader first.', severity: 'blocker' };
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, text: 'Report of iteration 1' },
    { write: { 'README.md': 'hello reader\n', 'guard.txt': 'guard\nguard again\n' }, text: '| R1 | fixed | Checked now. |' },
    { write: { '.software-factory/S-5.mr.md': MR_TEXT.replace('feat(SF-1)', 'feat(S-5)') }, text: 'prepared' },
  ]);
  await reviewScript(env, [
    { output: { verdict: 'fix', summary: 'Unchecked.', items: [item], accepted_sensitive: [] } }, { output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } },
    { output: { summary: 'One guard too many.', suggestions: [{ path: 'guard.txt', what: 'The second guard.', why: 'The first one covers it.', saves_lines: 3, ledger_ids: [] }] } },
  ]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: WS, ticket: 'S-5' });
    const jobs = new JobStore(env.state);
    let job: Job | undefined;
    for (const deadline = Date.now() + 120_000; Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 200))) {
      job = await jobs.read(WS, 'S-5');
      if (job !== undefined && (['ready_for_human_review', 'pushed', 'failed', 'aborted'].includes(job.state) || (job.state === 'needs_human' && job.error?.code !== undefined))) {
        break;
      }
    }
    assert.ok(job !== undefined && job.state !== 'needs_human', JSON.stringify(job));
    const record = await jobs.readSimplify(WS, 'S-5', 2);
    assert.ok(record !== undefined && 'suggestions' in record);
    assert.deepEqual([typeof record.skipped_at, record.skipped_by], ['string', 'rule']);
    const logged = (await readFile(jobs.eventsPath(WS, 'S-5'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(logged.filter((event) => event.type === 'simplify_chosen').map((event) => [event.choice, event.by]), [['skip', 'rule']]);
    const rows = (await readFile(join(jobs.dir(WS, 'S-5'), 'decisions.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(rows.filter((row) => row.action === 'prepare_mr').map((row) => [row.decided_by, row.note]), [['rule', 'auto_land: simplify_skip']]);
  } finally {
    await stop(served);
  }
});

test('sf update --landing on a real install: a build that fails rolls back and records update_failed, a smoke that fails records smoke_failed, a build left for a restart by hand records restart_pending (no restart, no smoke); the pass holds the run queue for each, and only a restarted install whose smoke passed is updated', async () => {
  // build, smoke: the service restarts; hand: sf serve started by hand (it answers, no service), direct: no sf serve and no service; passed: the service restarts and the smoke passes.
  for (const failing of ['build', 'smoke', 'hand', 'direct', 'passed'] as const) {
    const root = await fresh(`install-${failing}`);
    const seed = join(root, 'seed');
    await mkdir(seed);
    git(seed, 'init', '-q', '-b', 'main');
    await writeFile(join(seed, 'package-lock.json'), '{}\n');
    git(seed, 'add', '.');
    git(seed, 'commit', '-q', '-m', 'initial');
    const bare = join(root, 'origin.git');
    execFileSync('git', ['clone', '-q', '--bare', seed, bare]);
    const install = join(root, 'install');
    execFileSync('git', ['clone', '-q', bare, install]);
    await writeFile(join(seed, 'new.txt'), 'new\n');
    git(seed, 'add', '.');
    git(seed, 'commit', '-q', '-m', 'newer');
    git(seed, 'push', '-q', bare, 'main');
    const r = await rig();
    const key = { workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: SHA };
    const id = landingId(key);
    await writeLanding(r.state, id, {
      key, status: 'planner_wait', ready_at: T0, retries: 0, check_deadline: null, update_deadline: null, update_started_at: r.clock.now === 0 ? null : new Date(r.clock.now).toISOString(),
      request_id: null, merge_commit: null, archive_dir: `jobs/${WS}/SF-1.20261213T100000Z`, mr: null, updater: null, steps: {}, result: null,
    });
    let builds = 0;
    let answers = 0;
    let smokes = 0;
    let askedAtAsk: string | undefined; // the record's restart_asked_at when the updater asks for the restart by hand
    const service = failing !== 'hand' && failing !== 'direct';
    const options: UpdateOptions = {
      stateDir: r.state, install, packageDir: '', mode: 'update', smoke: true, pollMs: 1,
      print: (line) => void (/Restart sf serve now|Start sf serve/.test(line) ? (askedAtAsk = (JSON.parse(readFileSync(join(r.state, 'auto-land', `${id}.json`), 'utf8')) as LandingRecord).restart_asked_at) : undefined),
      server: { answers: async () => (failing === 'hand' ? true : failing === 'direct' ? false : (answers += 1) > 1), request: async () => ({ ok: true, result: { checks: [], handovers: [] } }) },
      service: { installed: async () => service, active: async () => service, restart: async () => undefined, start: async () => undefined },
      npm: async (args) => ({ code: failing === 'build' && args[1] === 'build' && (builds += 1) === 1 ? 1 : 0, output: '' }),
      runSmoke: async () => {
        smokes += 1;
        return failing !== 'smoke';
      },
    };
    const run = runLandingUpdate(options, id, { pid: process.pid, start: 'x' });
    if (failing === 'build') {
      await assert.rejects(run, (error: unknown) => error instanceof FactoryError && error.code === 'update_failed');
    } else {
      assert.equal(await run, failing === 'smoke' ? 1 : 0);
    }
    const expected = { build: 'update_failed', smoke: 'smoke_failed', hand: 'restart_pending', direct: 'restart_pending', passed: 'updated' }[failing];
    const recorded = (await readLanding(r.state, id))!;
    assert.deepEqual([recorded.status, recorded.result?.code], ['updating', expected]);
    assert.equal(recorded.steps['git pull --ff-only origin main'], 0);
    if (failing === 'smoke' || failing === 'passed') {
      assert.deepEqual([recorded.steps.restart, recorded.steps.smoke], [0, failing === 'smoke' ? 1 : 0]);
    }
    if (failing === 'hand' || failing === 'direct') {
      // Neither the restart nor the smoke happened; the restart boundary was written before the ask (and is the recorded one).
      assert.deepEqual([recorded.steps.restart, recorded.steps.smoke, smokes], [undefined, undefined, 0]);
      assert.equal(typeof askedAtAsk, 'string');
      assert.equal(recorded.restart_asked_at, askedAtAsk);
    } else {
      assert.deepEqual([askedAtAsk, recorded.restart_asked_at], [undefined, undefined]);
    }
    if (failing === 'hand' || failing === 'direct') {
      // Left for a restart by hand: the landing keeps the slot and its own hold (ownHold, on the free queue) while the build's sf serve
      // runs; an sf serve started after the build runs the installed smoke. A passing one finishes the landing and releases its hold only
      // while it is still its own (hand: the user put a hold of their own in its place, which stays); a failing one (direct) holds again.
      let startedAt = 0;
      // The archived job, whose event log the landing's held event goes to (a restarted sf serve finds it there and sends none again).
      await mkdir(join(r.state, 'jobs', WS, 'SF-1.20261213T100000Z'), { recursive: true });
      const ports = r.ports({
        verifyRestart: (landing) => smokeAfterRestart(r.state, landing, startedAt, async () => {
          smokes += 1;
          return failing === 'hand';
        }),
      });
      const land = new Evidenced(ports); // one per sf serve, as sf serve keeps it
      await land.pass();
      await land.pass();
      assert.deepEqual([(await readLanding(r.state, id))!.status, r.holds, smokes, r.notes.map(([action]) => action)], ['updating', [ownHold(recorded, id)], 0, ['held']]);
      if (failing === 'hand') {
        r.queue.reason = 'the user\'s own hold';
      }
      startedAt = Date.now() + 1000;
      await new Evidenced(ports).pass(); // the restarted sf serve: a new AutoLand
      const done = (await readLanding(r.state, id))!;
      assert.deepEqual([done.status, done.result?.code, done.steps.smoke, smokes], ['finished', failing === 'hand' ? 'updated' : 'smoke_failed', failing === 'hand' ? 0 : 1, 1]);
      assert.deepEqual(r.notes.map(([action]) => action), ['held', failing === 'hand' ? 'updated' : 'held']);
      // hand: the user's hold stays as it is; direct: the landing's own hold released, the smoke failure's taken on the free queue.
      assert.equal(r.queue.reason, failing === 'hand' ? 'the user\'s own hold' : r.holds[1]);
      assert.match(r.queue.reason!, failing === 'hand' ? /user/ : /^auto_land:software-factory\/SF-1 The automatic landing's update smoke_failed/);
      continue;
    }
    await new Evidenced(r.ports()).pass();
    assert.equal((await readLanding(r.state, id))!.status, 'finished');
    assert.deepEqual([r.holds.length, r.notes.map(([action]) => action)], failing === 'passed' ? [0, ['updated']] : [1, ['held']]);
  }
});

test('a restart by hand releases the landing\'s own hold once the installed smoke passed', async () => {
  const r = await rig();
  const key = { workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: SHA };
  const id = landingId(key);
  await writeLanding(r.state, id, {
    key, status: 'updating', ready_at: T0, retries: 0, check_deadline: null, update_deadline: null, update_started_at: T0, request_id: null, merge_commit: null,
    archive_dir: `jobs/${WS}/SF-1.20261213T100000Z`, mr: null, updater: { pid: 1, start: 'x' }, steps: { 'npm run build': 0 }, result: { code: 'restart_pending', reason: 'Restart it.' },
  });
  const ports = r.ports({ verifyRestart: (landing) => smokeAfterRestart(r.state, landing, Date.now() + 1000, async () => true) });
  await new Evidenced(ports).pass();
  const done = (await readLanding(r.state, id))!;
  assert.deepEqual([done.status, done.result?.code, done.steps, r.holds.length, r.queue.reason], ['finished', 'updated', { 'npm run build': 0, smoke: 0 }, 1, null]);
  assert.deepEqual(r.notes.map(([action]) => action), ['held', 'updated']);
});

test('a user\'s hold placed before the landing survives the restart_pending update and the installed smoke, passed or failed; the landing records it took none', async () => {
  for (const passes of [true, false]) {
    const r = await rig();
    const key = { workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: SHA };
    const id = landingId(key);
    await writeLanding(r.state, id, {
      key, status: 'updating', ready_at: T0, retries: 0, check_deadline: null, update_deadline: null, update_started_at: T0, request_id: null, merge_commit: null,
      archive_dir: `jobs/${WS}/SF-1.20261213T100000Z`, mr: null, updater: { pid: 1, start: 'x' }, steps: { 'npm run build': 0 }, result: { code: 'restart_pending', reason: 'Restart it.' },
    });
    r.queue.reason = 'the user\'s own hold';
    await mkdir(join(r.state, 'jobs', WS, 'SF-1.20261213T100000Z'), { recursive: true }); // the held event's log: sent once
    let startedAt = 0; // the build's sf serve, started before it: no smoke yet
    const ports = r.ports({ verifyRestart: (landing) => smokeAfterRestart(r.state, landing, startedAt, async () => passes) });
    await new Evidenced(ports).pass();
    assert.deepEqual([(await readLanding(r.state, id))!.status, r.holds, r.queue.reason], ['updating', [], 'the user\'s own hold']);
    assert.match(r.notes[0]![1], /held by someone else already: that hold stays as it is, and the landing took none/);
    startedAt = Date.now() + 1000; // the restarted sf serve
    await new Evidenced(ports).pass();
    const done = (await readLanding(r.state, id))!;
    assert.deepEqual([done.status, done.result?.code, r.holds, r.queue.reason], ['finished', passes ? 'updated' : 'smoke_failed', [], 'the user\'s own hold']);
    assert.deepEqual(r.notes.map(([action]) => action), ['held', passes ? 'updated' : 'held']);
    assert.match(r.notes[1]![1], passes ? /./ : /held by someone else already: that hold stays as it is/);
    assert.match(done.result!.reason, passes ? /./ : /held by someone else already: that hold stays as it is/); // recorded on the landing record
  }
});

test('an interrupted finish (record finished or gone, the hold still the landing\'s own) is released on the next pass; a user\'s hold, a failure hold and a live landing\'s hold stay', async () => {
  const key = { workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: SHA };
  const id = landingId(key);
  const user = 'the user\'s own hold', failure = 'auto_land:software-factory/SF-1 The automatic landing\'s update smoke_failed: Failed.';
  const cases: Array<[string, 'finished' | 'restart_pending' | 'missing' | 'unreadable', string, string | null]> = [
    ['finished', 'finished', ownHold({ key }, id), null], ['missing', 'missing', ownHold({ key }, id), null],
    ['user', 'finished', user, user], ['failure hold', 'finished', failure, failure],
    ['live', 'restart_pending', ownHold({ key }, id), ownHold({ key }, id)], ['unreadable', 'unreadable', ownHold({ key }, id), ownHold({ key }, id)],
  ];
  for (const [name, state, before, after] of cases) {
    const r = await rig();
    if (state === 'finished' || state === 'restart_pending') {
      await writeLanding(r.state, id, {
        key, status: state === 'finished' ? 'finished' : 'updating', ready_at: T0, retries: 0, check_deadline: null, update_deadline: null, update_started_at: T0,
        request_id: null, merge_commit: null, archive_dir: `jobs/${WS}/SF-1.20261213T100000Z`, mr: null, updater: { pid: 1, start: 'x' }, steps: { 'npm run build': 0 },
        result: { code: state === 'finished' ? 'updated' : 'restart_pending', reason: 'Then.' },
      });
    } else if (state === 'unreadable') {
      await mkdir(join(r.state, 'auto-land'), { recursive: true });
      await writeFile(join(r.state, 'auto-land', `${id}.json`), '{');
    }
    r.queue.reason = before;
    await new Evidenced(r.ports()).pass();
    assert.equal(r.queue.reason, after, name);
  }
});

test('R23, R25: sf serve\'s start holds for a failure not applied yet (serve_not_started, update_failed after a rollback) and for an updater spawned but not updating yet; the pass swaps the own hold for the failure hold', async () => {
  for (const code of ['serve_not_started', 'update_failed', 'spawned'] as const) {
    const r = await rig();
    const key = { workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: SHA };
    const id = landingId(key);
    await writeLanding(r.state, id, {
      key, status: code === 'spawned' ? 'planner_wait' : 'updating', ready_at: T0, retries: 0, check_deadline: null, update_deadline: null,
      update_started_at: new Date(r.clock.now - UPDATER_START_MS).toISOString(), request_id: null, merge_commit: null, archive_dir: `jobs/${WS}/SF-1.20261213T100000Z`, mr: null,
      updater: code === 'spawned' ? null : { pid: 1, start: 'x' }, steps: {}, result: code === 'spawned' ? null : { code, reason: 'It failed.' },
    });
    const ports = r.ports();
    await serveStartHolds(await listLandings(r.state), r.queue.reason, ports);
    assert.equal(r.queue.reason, ownHold({ key }, id), code);
    await new Evidenced(ports).pass();
    assert.deepEqual([(await readLanding(r.state, id))!.status, r.holds.length], ['finished', 2]);
    assert.match(r.queue.reason!, new RegExp(`^auto_land:software-factory/SF-1 The automatic landing's update ${code === 'spawned' ? 'update_interrupted' : code}`));
  }
});

test('R26: the updater\'s start and the pass\'s "did not start" claim the start once: a live updater that claimed first stays updating, an interrupted landing never starts', async () => {
  for (const order of ['updater first', 'dead updater', 'timeout first'] as const) {
    const r = await rig();
    const key = { workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: SHA };
    const id = landingId(key);
    const waiting: LandingRecord = {
      key, status: 'planner_wait', ready_at: T0, retries: 0, check_deadline: null, update_deadline: null, update_started_at: new Date(r.clock.now - UPDATER_START_MS).toISOString(),
      request_id: null, merge_commit: null, archive_dir: `jobs/${WS}/SF-1.20261213T100000Z`, mr: null, updater: null, steps: {}, result: null,
    };
    await writeLanding(r.state, id, waiting);
    const updater = { pid: 4242, start: 'x' };
    const land = new Evidenced(r.ports({ updaterAlive: () => order !== 'dead updater' }));
    if (order === 'timeout first') {
      // The pass claimed the start as interrupted between the updater's read of planner_wait and its claim: the updater refuses, writing nothing.
      assert.equal(await claimStart(landingPath(r.state, id), 'interrupted'), undefined);
      await assert.rejects(runLandingUpdate({ stateDir: r.state } as UpdateOptions, id, updater), (error: unknown) => error instanceof FactoryError && error.code === 'landing_not_updatable');
      assert.deepEqual([(await readLanding(r.state, id))!.status, (await readLanding(r.state, id))!.updater], ['planner_wait', null]);
      await land.pass(); // the interrupted claim, replayed: the landing finished, the failure hold taken
      assert.deepEqual([(await readLanding(r.state, id))!.status, (await readLanding(r.state, id))!.result?.code], ['finished', 'update_interrupted']);
      continue;
    }
    // The updater claimed the start (its first step) and has not written updating yet when the start limit passes.
    assert.equal(await claimStart(landingPath(r.state, id), updater), undefined);
    await land.pass();
    if (order === 'dead updater') { // it died before it took the record: interrupted
      assert.deepEqual([(await readLanding(r.state, id))!.status, (await readLanding(r.state, id))!.result?.code], ['finished', 'update_interrupted']);
      continue;
    }
    assert.deepEqual([(await readLanding(r.state, id))!.status, r.notes], ['planner_wait', []]); // followed, not declared interrupted
    await writeLanding(r.state, id, { ...waiting, status: 'updating', updater, steps: { 'npm run build': 0 } }); // the updater takes the record
    await land.pass();
    assert.equal((await readLanding(r.state, id))!.status, 'updating');
    await writeLanding(r.state, id, { ...waiting, status: 'updating', updater, steps: { 'npm run build': 0, restart: 0, smoke: 0 }, result: { code: 'updated', reason: 'Updated.' } });
    await land.pass(); // its outcome is kept and applied
    assert.deepEqual([(await readLanding(r.state, id))!.status, (await readLanding(r.state, id))!.result?.code, r.notes.map(([action]) => action)], ['finished', 'updated', ['updated']]);
  }
});

test('R26: claims of the start made at once: exactly one wins, the others find its claim whole; no temporary file stays', async () => {
  const r = await rig();
  await mkdir(join(r.state, 'auto-land'), { recursive: true });
  const record = landingPath(r.state, 'f'.repeat(64));
  const results = await Promise.all([claimStart(record, 'interrupted'), claimStart(record, { pid: 7, start: 'x' }), claimStart(record, { pid: 8, start: 'y' })]);
  assert.equal(results.filter((found) => found === undefined).length, 1);
  const winner = [{ code: 'interrupted' }, { pid: 7, start: 'x' }, { pid: 8, start: 'y' }][results.indexOf(undefined)]!;
  for (const found of results.filter((one) => one !== undefined)) {
    assert.deepEqual(found === 'interrupted' ? { code: 'interrupted' } : found, winner);
  }
  assert.deepEqual(await readdir(join(r.state, 'auto-land')), [`${'f'.repeat(64)}.start`]);
});

test('R24: a restart by hand counts from the restart boundary written before the ask, also when sf serve started before the outcome\'s write', async () => {
  const r = await rig();
  const key = { workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: SHA };
  const id = landingId(key);
  const asked = Date.now() - 60_000;
  const record: LandingRecord = {
    key, status: 'updating', ready_at: T0, retries: 0, check_deadline: null, update_deadline: null, update_started_at: T0, request_id: null, merge_commit: null,
    archive_dir: `jobs/${WS}/SF-1.20261213T100000Z`, mr: null, updater: { pid: 1, start: 'x' }, steps: { 'npm run build': 0 }, result: { code: 'restart_pending', reason: 'Restart it.' },
  };
  let smokes = 0;
  const smoke = async (): Promise<boolean> => ((smokes += 1), true);
  // No boundary (an older record): the record's last write, as before; this sf serve started before it.
  await writeLanding(r.state, id, record);
  assert.equal(await smokeAfterRestart(r.state, id, asked + 1000, smoke), 'waiting');
  // The boundary: the build's sf serve (started before the ask) waits; one started after the ask, before the outcome's write (now), smokes.
  await writeLanding(r.state, id, { ...record, restart_asked_at: new Date(asked).toISOString() });
  assert.equal(await smokeAfterRestart(r.state, id, asked - 1, smoke), 'waiting');
  assert.equal(smokes, 0);
  assert.equal(await smokeAfterRestart(r.state, id, asked + 1000, smoke), 'updated');
  const done = (await readLanding(r.state, id))!;
  assert.deepEqual([smokes, done.result?.code, done.steps.smoke, done.restart_asked_at], [1, 'updated', 0, new Date(asked).toISOString()]);
});

test('R23: sf serve\'s start holds the queue for an update still under way (no outcome yet: the restart\'s sf serve, the smoke to come); the outcome releases or swaps that hold, never with a free moment', async () => {
  for (const outcome of ['updated', 'smoke_failed'] as const) {
    const r = await rig();
    const key = { workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: SHA };
    const id = landingId(key);
    const record: LandingRecord = {
      key, status: 'updating', ready_at: T0, retries: 0, check_deadline: null, update_deadline: null, update_started_at: T0, request_id: null, merge_commit: null,
      archive_dir: `jobs/${WS}/SF-1.20261213T100000Z`, mr: null, updater: { pid: 1, start: 'x' }, steps: { 'npm run build': 0, restart: 0 }, result: null,
    };
    await writeLanding(r.state, id, record);
    const ports = r.ports(); // updaterAlive: true, the updater runs its smoke
    await serveStartHolds(await listLandings(r.state), r.queue.reason, ports);
    assert.equal(r.queue.reason, ownHold({ key }, id));
    const land = new Evidenced(ports);
    await land.pass(); // still no outcome: the hold stays
    assert.deepEqual([(await readLanding(r.state, id))!.status, r.queue.reason], ['updating', ownHold({ key }, id)]);
    await writeLanding(r.state, id, { ...record, steps: { ...record.steps, smoke: outcome === 'updated' ? 0 : 1 }, result: { code: outcome, reason: 'The outcome.' } });
    await land.pass();
    assert.equal((await readLanding(r.state, id))!.status, 'finished');
    assert.equal(r.queue.reason, outcome === 'updated' ? null : r.holds.at(-1));
    assert.match(r.queue.reason ?? 'free', outcome === 'updated' ? /free/ : /^auto_land:software-factory\/SF-1 The automatic landing's update smoke_failed/);
  }
});

test('a replayed updated result (the record finished by no sf serve yet) finishes the landing and releases its own hold; a user\'s stays', async () => {
  for (const before of ['own', 'user', null] as const) {
    const r = await rig();
    const key = { workspace: WS, ticket: 'SF-1', created_at: T0, iteration: 1, sha: SHA };
    const id = landingId(key);
    await writeLanding(r.state, id, {
      key, status: 'updating', ready_at: T0, retries: 0, check_deadline: null, update_deadline: null, update_started_at: T0, request_id: null, merge_commit: null,
      archive_dir: `jobs/${WS}/SF-1.20261213T100000Z`, mr: null, updater: { pid: 1, start: 'x' }, steps: { 'npm run build': 0, smoke: 0 }, result: { code: 'updated', reason: 'Updated.' },
    });
    r.queue.reason = before === 'own' ? ownHold({ key }, id) : before === 'user' ? 'the user\'s own hold' : null;
    await new Evidenced(r.ports()).pass();
    assert.deepEqual([(await readLanding(r.state, id))!.status, r.holds, r.queue.reason], ['finished', [], before === 'user' ? 'the user\'s own hold' : null]);
    assert.deepEqual(r.notes.map(([action]) => action), ['updated']);
  }
});

const UPDATE_OFF = { code: 'auto_land_update_off', reason: 'Automatic landing updates are off.' };

// The production wiring with the run queue's own holds (a real RunQueue on the state folder), the updater's launches and the
// taken holds recorded, a clock the test moves, and the registry's auto_land_update set as the user edits workspaces.json.
interface Updates extends Wired {
  queue: RunQueue; store: QueueStore; spawned: string[]; taken: string[]; clock: { now: number }; planner: { at: number | undefined };
  set(value: boolean | undefined, more?: Record<string, unknown>): Promise<void>;
}

async function wiredUpdates(): Promise<Updates> {
  const spawned: string[] = [];
  const taken: string[] = [];
  const clock = { now: Date.now() };
  const planner: { at: number | undefined } = { at: undefined };
  let store: QueueStore | undefined;
  let holds: ReturnType<typeof landingHolds> | undefined;
  const x = await wired({
    queueHeld: async () => (await store!.read()).held, holdReason: async () => (await store!.read()).hold_reason,
    holdIfFree: async (reason) => {
      taken.push(reason);
      return holds!.holdIfFree(reason);
    },
    releaseIfOwn: (reason) => holds!.releaseIfOwn(reason), replaceHoldIfOwn: (own, failure) => holds!.replaceHoldIfOwn(own, failure),
    spawnUpdater: (id) => void spawned.push(id), plannerActivity: async () => planner.at, clock: () => clock.now,
  });
  store = new QueueStore(x.state, 3);
  const queue = new RunQueue(store, { start: async () => ({}) as never, fetchBase: async () => undefined, limitReset: async () => 'skipped' as const }, x.setup, x.execution.jobs);
  holds = landingHolds(queue);
  const set = (value: boolean | undefined, more: Record<string, unknown> = {}): Promise<unknown> => writeFile(join(x.config, 'workspaces.json'), JSON.stringify({
    workspaces: { [WS]: { read_checkout: x.w.repo, auto_land: true, handoff: 'off', ...(value !== undefined ? { auto_land_update: value } : {}), ...more } },
  }));
  return { ...x, queue, store, spawned, taken, clock, planner, set: async (value, more) => void await set(value, more) };
}

// A ready job of its own branch and commit; its landing's id.
async function readyBranch(x: Wired, ticket: string): Promise<string> {
  git(x.w.repo, 'checkout', '-q', '-b', `${ticket}-x`, 'main');
  const tip = commitWithMrText(x.w.repo, `${ticket}.txt`, `${ticket}\n`, ticket);
  git(x.w.repo, 'checkout', '-q', 'main');
  await readyJob(x, jobOf({ ticket, branch: `${ticket}-x`, prepared_commit: tip }));
  return landingId({ workspace: WS, ticket, created_at: T0, iteration: 1, sha: tip });
}

// What the archived job of a landing shows: its update_skipped events, the skips in its Stream and its delivery's rail.
async function archivedShows(x: Wired, id: string): Promise<{ logged: unknown[]; skips: string[]; rail: string[]; pending: boolean }> {
  const record = (await readLanding(x.state, id))!;
  const name = record.archive_dir!.split('/').at(-1)!;
  const jobs = x.execution.jobs;
  const lines: string[] = [];
  await followLines(jobs.eventsPath(WS, name), false, (line) => void lines.push(line)); // the Stream's reader: a line without its newline is not shown
  const context = streamContext(jobs, WS, name);
  const entries: Array<{ text?: string }> = [];
  for (const [n, line] of lines.entries()) {
    entries.push(...await lineEntries(line, n, context) as Array<{ text?: string }>);
  }
  const { delivery } = (await archivedMrView(jobs, x.state, WS, record.key.ticket, record.key.created_at))!;
  return {
    logged: lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((event) => event.type === 'auto_land' && event.action === 'update_skipped').map((event) => [event.action, event.landing_id, event.detail]),
    skips: entries.flatMap((entry) => (entry.text?.startsWith('Update skipped') === true ? [entry.text] : [])),
    rail: delivery.steps.map((step) => step.label), pending: delivery.update_pending,
  };
}

// An archived landing waiting for the planners' quiet, its archived job on disk.
async function waiting(x: Updates, ticket: string, extra: Partial<LandingRecord> = {}): Promise<{ id: string; record: LandingRecord }> {
  await putJob(x.execution.jobs, jobOf({ ticket, branch: `${ticket}-x`, state: 'pushed', mr: { ...MR, state: 'merged' } }), READY);
  const name = await x.execution.jobs.archive(WS, ticket);
  const key = { workspace: WS, ticket, created_at: T0, iteration: 1, sha: SHA };
  const id = landingId(key);
  const record: LandingRecord = {
    key, status: 'planner_wait', ready_at: T0, retries: 0, check_deadline: null, update_deadline: new Date(x.clock.now + UPDATE_CAP_MS).toISOString(), update_started_at: null,
    request_id: null, merge_commit: null, archive_dir: `jobs/${WS}/${name}`, mr: null, updater: null, steps: {}, result: null, ...extra,
  };
  await writeLanding(x.state, id, record);
  return { id, record };
}

test('auto_land_update: true and false on the workspace software-factory without product only, a boolean only; an Edit of another field, also one that turns auto_land off, keeps it', async () => {
  const checkout = await fresh('update-reg');
  git(checkout, 'init', '-q', '-b', 'main');
  const config = await fresh('update-reg-config');
  const refused = (name: string, entry: Record<string, unknown>, message: RegExp): void => {
    assert.throws(() => parseRegistry(JSON.stringify({ workspaces: { [name]: { read_checkout: checkout, ...entry } } })),
      (error: unknown) => error instanceof FactoryError && error.code === 'registry_invalid' && message.test(error.message), JSON.stringify([name, entry]));
  };
  for (const value of [true, false]) {
    for (const autoLand of [{}, { auto_land: true }, { auto_land: false }]) {
      await saveRegistry({ workspaces: { [WS]: { read_checkout: checkout, ...autoLand, auto_land_update: value } } }, config);
      assert.equal((await resolveWorkspace(WS, config)).autoLandUpdate, value);
    }
    refused('app', { auto_land_update: value }, /workspaces\.app\.auto_land_update: auto_land_update is only for the workspace software-factory without product/);
    refused(WS, { product: true, auto_land_update: value }, /auto_land_update is only for/);
  }
  for (const value of ['false', 0, null, {}]) {
    refused(WS, { auto_land: true, auto_land_update: value }, /auto_land_update/);
  }
  const x = await wiredUpdates();
  try {
    await x.set(false);
    const stored = async (): Promise<Record<string, unknown>> => (JSON.parse(await readFile(join(x.config, 'workspaces.json'), 'utf8')) as { workspaces: Record<string, Record<string, unknown>> }).workspaces[WS]!;
    await x.setup.editWorkspace(WS, { description: 'The factory' });
    assert.deepEqual([(await stored()).description, (await stored()).auto_land, (await stored()).auto_land_update], ['The factory', true, false]);
    await x.setup.editWorkspace(WS, { auto_land: false });
    assert.deepEqual([(await stored()).auto_land === true, (await stored()).auto_land_update], [false, false]);
  } finally {
    x.queue.close();
    await x.fake.close();
  }
});

test('auto_land_update false, production wiring: two ready jobs land in order beside a running one, each finished without an update, told once in its Stream, its rail ending at Archive; true or no key updates again', async () => {
  const x = await wiredUpdates();
  try {
    await x.set(false);
    const jobs = x.execution.jobs;
    const ids = [await readyBranch(x, 'SF-2'), await readyBranch(x, 'SF-3')];
    await putJob(jobs, jobOf({ ticket: 'SF-9', branch: 'SF-9-x', state: 'working', prepared_commit: null }), [[null, 'starting', 0, T0], ['starting', 'working', 1, T0]]);
    const running = [await jobs.read(WS, 'SF-9'), await events(jobs, 'SF-9')];
    x.planner.at = x.clock.now; // a planner at work
    await x.land.pass();
    assert.deepEqual([(await readLanding(x.state, ids[0]!))?.status, await readLanding(x.state, ids[1]!)], ['finished', undefined], JSON.stringify(x.notes));
    for (let pass = 0; pass < 3; pass += 1) {
      await x.land.pass();
    }
    assert.deepEqual(x.fake.mrs.map((mr) => [mr.branch, mr.state]), [['SF-2-x', 'merged'], ['SF-3-x', 'merged']]);
    for (const id of ids) {
      const record = (await readLanding(x.state, id))!;
      assert.deepEqual([record.status, record.result, record.update_started_at], ['finished', UPDATE_OFF, null]);
      const shown = await archivedShows(x, id);
      assert.deepEqual(shown.logged, [['update_skipped', id, UPDATE_OFF.reason]]);
      assert.deepEqual(shown.skips, [`Update skipped: ${UPDATE_OFF.reason}`]);
      assert.deepEqual([shown.rail.at(-1), shown.pending], ['Archive the job and its Task', false]);
    }
    assert.deepEqual([x.spawned, x.taken, (await x.store.read()).held], [[], [], false]);
    assert.deepEqual([await jobs.read(WS, 'SF-9'), await events(jobs, 'SF-9')], running);
    assert.deepEqual(x.notes.map(([action]) => action), ['archived', 'archived']);

    // Updates on again, by true and by no key: the next landing waits for the planners, holds the queue and starts the updater once.
    for (const [ticket, value] of [['SF-4', true], ['SF-5', undefined]] as const) {
      await x.set(value);
      x.spawned.length = 0;
      x.taken.length = 0;
      const id = await readyBranch(x, ticket);
      x.planner.at = x.clock.now;
      await x.land.pass();
      await x.land.pass();
      assert.deepEqual([(await readLanding(x.state, id))?.status, x.spawned, x.taken], ['planner_wait', [], []], ticket);
      assert.deepEqual([(await archivedShows(x, id)).rail.at(-1), (await archivedShows(x, id)).pending], ['Update the factory', true]);
      x.clock.now += PLANNER_QUIET_MS + 60_000;
      await x.land.pass();
      await x.land.pass();
      const launched = (await readLanding(x.state, id))!;
      const own = ownHold(launched, id);
      assert.deepEqual([x.spawned, x.taken, (await x.store.read()).hold_reason], [[id], [own], own], ticket);
      // The updater's outcome: finished, its own hold released.
      await writeLanding(x.state, id, { ...launched, status: 'updating', updater: { pid: 1, start: 'x' }, result: { code: 'updated', reason: 'Updated.' } });
      await x.land.pass();
      assert.deepEqual([(await readLanding(x.state, id))!.status, (await x.store.read()).held], ['finished', false]);
      assert.deepEqual((await archivedShows(x, id)).skips, []);
    }
  } finally {
    x.queue.close();
    await x.fake.close();
  }
});

test('auto_land_update turned off during the planner wait: the next pass finishes the landing whatever the planners do, a user\'s hold kept, its own released; an updater launched already is followed to its outcome', async () => {
  const x = await wiredUpdates();
  try {
    await x.set(true);
    x.planner.at = x.clock.now;
    const first = await waiting(x, 'SF-2');
    await x.land.pass();
    assert.deepEqual([(await readLanding(x.state, first.id))!.status, x.spawned], ['planner_wait', []]);
    await x.set(false);
    await x.queue.hold('the user\'s own hold');
    await x.land.pass();
    await x.land.pass();
    assert.deepEqual([(await readLanding(x.state, first.id))!.status, (await readLanding(x.state, first.id))!.result], ['finished', UPDATE_OFF]);
    assert.deepEqual([x.spawned, x.taken, (await x.store.read()).hold_reason], [[], [], 'the user\'s own hold']);
    assert.equal((await archivedShows(x, first.id)).skips.length, 1);
    // Stopped between the landing's own hold and the launch's record: the hold is released with the finish.
    await x.queue.release();
    const held = await waiting(x, 'SF-3');
    await x.queue.hold(ownHold(held.record, held.id));
    await x.land.pass();
    assert.deepEqual([(await readLanding(x.state, held.id))!.status, (await x.store.read()).held, x.spawned], ['finished', false, []]);
    // Launched already: waited for, then an updater that never started holds the queue; one that finished is told as updated.
    const launched = await waiting(x, 'SF-4', { update_started_at: new Date(x.clock.now).toISOString() });
    await x.land.pass();
    assert.deepEqual([(await readLanding(x.state, launched.id))!.status, (await readLanding(x.state, launched.id))!.result], ['planner_wait', null]);
    x.clock.now += UPDATER_START_MS;
    await x.land.pass();
    assert.equal((await readLanding(x.state, launched.id))!.result?.code, 'update_interrupted');
    assert.match((await x.store.read()).hold_reason ?? '', /update_interrupted/);
    await x.queue.release();
    const updating = await waiting(x, 'SF-5', { status: 'updating', update_started_at: new Date(x.clock.now).toISOString(), updater: { pid: 1, start: 'x' } });
    await x.land.pass();
    assert.deepEqual([(await readLanding(x.state, updating.id))!.status, (await readLanding(x.state, updating.id))!.result], ['updating', null]);
    await writeLanding(x.state, updating.id, { ...updating.record, result: { code: 'updated', reason: 'Updated.' } });
    await x.land.pass();
    assert.deepEqual([(await readLanding(x.state, updating.id))!.status, (await readLanding(x.state, updating.id))!.result?.code], ['finished', 'updated']);
    assert.deepEqual((await archivedShows(x, launched.id)).skips.concat((await archivedShows(x, updating.id)).skips), []);
  } finally {
    x.queue.close();
    await x.fake.close();
  }
});

test('auto_land_update: a skip cut off after its result, or after its event, is completed once even with updates on again; a registry that cannot be read neither skips nor updates; auto_land off leaves the setting without effect', async () => {
  const x = await wiredUpdates();
  try {
    await x.set(true);
    x.planner.at = x.clock.now;
    const result = await waiting(x, 'SF-2', { result: UPDATE_OFF });
    const event = await waiting(x, 'SF-3', { result: UPDATE_OFF });
    await x.execution.jobs.appendEvent(WS, event.record.archive_dir!.split('/').at(-1)!, { ts: T0, iteration: 1, type: 'auto_land', action: 'update_skipped', landing_id: event.id, detail: UPDATE_OFF.reason } as never);
    assert.deepEqual([(await archivedShows(x, result.id)).rail.at(-1), (await archivedShows(x, result.id)).pending], ['Archive the job and its Task', false]);
    await x.land.pass();
    await x.land.pass();
    for (const { id } of [result, event]) {
      assert.deepEqual([(await readLanding(x.state, id))!.status, (await archivedShows(x, id)).logged.length, (await archivedShows(x, id)).skips.length], ['finished', 1, 1]);
    }
    // Unreadable: the wait goes on past the quiet minutes; readable again, the setting decides.
    const unknown = await waiting(x, 'SF-4');
    x.clock.now += PLANNER_QUIET_MS + 60_000;
    await writeFile(join(x.config, 'workspaces.json'), '{ not json');
    await x.land.pass();
    assert.deepEqual([(await readLanding(x.state, unknown.id))!.status, (await readLanding(x.state, unknown.id))!.result, x.spawned, x.taken], ['planner_wait', null, [], []]);
    await x.set(false);
    await x.land.pass();
    assert.deepEqual([(await readLanding(x.state, unknown.id))!.result, x.spawned], [UPDATE_OFF, []]);
    const off = await waiting(x, 'SF-5');
    await x.set(false, { auto_land: false });
    x.clock.now += PLANNER_QUIET_MS + 60_000;
    await x.land.pass();
    assert.deepEqual([(await readLanding(x.state, off.id))!.result, x.spawned], [null, [off.id]]);
  } finally {
    x.queue.close();
    await x.fake.close();
  }
});

test('auto_land_update false: an archived log that cannot be read or written keeps the recorded skip and the slot; once it can, also with updates on again, the event is there exactly once and the landing finished', async () => {
  const x = await wiredUpdates();
  try {
    const jobs = x.execution.jobs;
    const logOf = (record: LandingRecord): string => jobs.eventsPath(WS, record.archive_dir!.split('/').at(-1)!);
    const skipped = (id: string): string => JSON.stringify({ ts: T0, iteration: 1, type: 'auto_land', action: 'update_skipped', landing_id: id, detail: UPDATE_OFF.reason });
    // 0o200: not readable, the event there already or not; 0o400: readable, not appendable.
    for (const [ticket, mode, there] of [['SF-2', 0o200, false], ['SF-3', 0o200, true], ['SF-4', 0o400, false]] as const) {
      await x.set(false);
      const { id, record } = await waiting(x, ticket);
      const log = logOf(record);
      if (there) await appendFile(log, `${skipped(id)}\n`);
      const before = await readFile(log, 'utf8');
      await chmod(log, mode);
      await x.land.pass();
      await x.land.pass();
      const kept = (await readLanding(x.state, id))!;
      assert.deepEqual([kept.status, kept.result, kept.update_started_at], ['planner_wait', UPDATE_OFF, null], ticket);
      await chmod(log, 0o600);
      assert.equal(await readFile(log, 'utf8'), before, ticket);
      await x.set(true);
      x.clock.now += PLANNER_QUIET_MS + 60_000;
      await x.land.pass();
      await x.land.pass();
      assert.deepEqual([(await readLanding(x.state, id))!.status, (await readLanding(x.state, id))!.result], ['finished', UPDATE_OFF], ticket);
      const shown = await archivedShows(x, id);
      assert.deepEqual([shown.logged.length, shown.skips.length], [1, 1], ticket);
    }
    // An append cut off by a full disk is no event: its line is closed, the event written whole.
    await x.set(false);
    const torn = await waiting(x, 'SF-5');
    await appendFile(logOf(torn.record), skipped(torn.id).slice(0, -5));
    await x.land.pass();
    const lines = (await readFile(logOf(torn.record), 'utf8')).split('\n');
    assert.deepEqual([lines.at(-3), (JSON.parse(lines.at(-2)!) as { landing_id: string }).landing_id, lines.at(-1)], [skipped(torn.id).slice(0, -5), torn.id, '']);
    assert.equal((await readLanding(x.state, torn.id))!.status, 'finished');
    // The archived job removed by hand: no Stream is left, so the slot is not kept for it.
    const gone = await waiting(x, 'SF-6');
    await rm(join(x.state, gone.record.archive_dir!), { recursive: true });
    await x.land.pass();
    assert.deepEqual([(await readLanding(x.state, gone.id))!.status, (await readLanding(x.state, gone.id))!.result], ['finished', UPDATE_OFF]);
    assert.deepEqual([x.spawned, x.taken], [[], []]);
  } finally {
    x.queue.close();
    await x.fake.close();
  }
});

test('auto_land_update false: a whole skip event missing only its newline is closed, not written again, before the landing finishes; a failed repair keeps the skip and the slot, also with updates on again', async () => {
  const x = await wiredUpdates();
  try {
    for (const [ticket, repairFails, after] of [['SF-2', false, false], ['SF-3', false, true], ['SF-4', true, false], ['SF-5', true, true]] as const) {
      await x.set(false);
      const { id, record } = await waiting(x, ticket, { result: UPDATE_OFF });
      const log = x.execution.jobs.eventsPath(WS, record.archive_dir!.split('/').at(-1)!);
      await appendFile(log, JSON.stringify({ ts: T0, iteration: 1, type: 'auto_land', action: 'update_skipped', landing_id: id, detail: UPDATE_OFF.reason }));
      const before = await readFile(log, 'utf8');
      assert.deepEqual((await archivedShows(x, id)).skips, [], ticket); // not in the Stream yet
      if (repairFails) {
        await chmod(log, 0o400);
        await x.land.pass();
        assert.deepEqual([(await readLanding(x.state, id))!.status, (await readLanding(x.state, id))!.result], ['planner_wait', UPDATE_OFF], ticket);
        await chmod(log, 0o600);
        assert.equal(await readFile(log, 'utf8'), before, ticket);
      }
      await x.set(after);
      x.clock.now += PLANNER_QUIET_MS + 60_000;
      await x.land.pass();
      await x.land.pass();
      assert.equal(await readFile(log, 'utf8'), `${before}\n`, ticket);
      const shown = await archivedShows(x, id);
      assert.deepEqual([(await readLanding(x.state, id))!.status, shown.logged.length, shown.skips.length], ['finished', 1, 1], ticket);
    }
    assert.deepEqual([x.spawned, x.taken], [[], []]);
  } finally {
    x.queue.close();
    await x.fake.close();
  }
});

test('auto_land_update during the planner wait with the checkout gone: false finishes the landing, true and no key wait for the planners and start the updater', async () => {
  const x = await wiredUpdates();
  try {
    await rename(x.w.repo, `${x.w.repo}.away`);
    await assert.rejects(resolveWorkspace(WS, x.config),(error: unknown) => error instanceof FactoryError && error.code === 'workspace_invalid');
    await x.set(false);
    x.planner.at = x.clock.now;
    const off = await waiting(x, 'SF-2');
    await x.land.pass();
    assert.deepEqual([(await readLanding(x.state, off.id))!.status, (await readLanding(x.state, off.id))!.result, x.spawned, x.taken], ['finished', UPDATE_OFF, [], []]);
    assert.equal((await archivedShows(x, off.id)).skips.length, 1);
    for (const [ticket, value] of [['SF-3', true], ['SF-4', undefined]] as const) {
      await x.set(value);
      x.spawned.length = 0;
      x.planner.at = x.clock.now;
      const { id } = await waiting(x, ticket);
      await x.land.pass();
      assert.deepEqual([(await readLanding(x.state, id))!.status, x.spawned], ['planner_wait', []], ticket);
      x.clock.now += PLANNER_QUIET_MS + 60_000;
      await x.land.pass();
      await x.land.pass();
      const launched = (await readLanding(x.state, id))!;
      assert.deepEqual([x.spawned, launched.result, (await x.store.read()).hold_reason], [[id], null, ownHold(launched, id)], ticket);
      await writeLanding(x.state, id, { ...launched, status: 'updating', updater: { pid: 1, start: 'x' }, result: { code: 'updated', reason: 'Updated.' } });
      await x.land.pass();
      assert.equal((await readLanding(x.state, id))!.status, 'finished', ticket);
    }
  } finally {
    x.queue.close();
    await x.fake.close();
  }
});

test('sf queue list on a running sf serve: "Landing updates are off." right after held, once, only while auto_land is on and auto_land_update false, each edit of workspaces.json read without a restart', async () => {
  const env = await newEnv('auto-land-queue-list');
  const repo = await newRepo(env, WS, false);
  const set = (entry: Record<string, unknown>): Promise<void> => writeFile(join(env.config, 'workspaces.json'), JSON.stringify({ workspaces: { [WS]: { read_checkout: repo, handoff: 'off', ...entry } } }));
  await set({ auto_land: true, auto_land_update: false });
  const served = await serve(env);
  try {
    const list = async (): Promise<string[]> => {
      const run = await runCli(env, ['queue', 'list']);
      assert.equal(run.code, 0, run.stderr);
      return run.stdout.trimEnd().split('\n');
    };
    const line = 'Landing updates are off.';
    const off = await list();
    assert.deepEqual([off.filter((one) => one === line).length, off[off.indexOf(line) - 1]], [1, 'held: no']);
    for (const entry of [{ auto_land: true, auto_land_update: true }, { auto_land: true }, { auto_land: false, auto_land_update: false }, { auto_land_update: false }]) {
      await set(entry);
      assert.deepEqual(await list(), off.filter((one) => one !== line), JSON.stringify(entry));
    }
    await set({ auto_land: true, auto_land_update: false });
    assert.deepEqual(await list(), off);
  } finally {
    await stop(served);
  }
});
