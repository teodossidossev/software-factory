// The workflow engine's cutover per workspace (src/workspace-engine.ts, ADR 0006's switch): the
// strict settings file and its advisory read; the switch to workflow with the user's yes and two or
// three canaries, each refusal by its code; the factory's own workspace first; the rollback at once,
// a no-op when repeated; the claim's engine under the engines' lock against a competing switch; the
// frozen claim the selector reads; a canary Start, ordinary Starts, an active run's rollback and its
// Restart on classic through a real Execution; sf workflow engine offline (inspection, the
// standalone rollback, its update and state version gates) and through sf serve; Accept hidden on a
// workflow job's unavailable check; readyStep's pin when the hand-over's gate does not go, through
// the real Core.transition; and the classic engine's proof (src/classic-proof.ts).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { CLASSIC_PROOF_FILE, readClassicProof, recordClassicProof, recordSmokeProof } from '../src/classic-proof.js';
import { checkArgs, COMMANDS, UsageError } from '../src/commands.js';
import type { Config } from '../src/config.js';
import { FactoryError } from '../src/errors.js';
import { Execution } from '../src/execution.js';
import { Core } from '../src/execution/core.js';
import { readyStep } from '../src/execution/workflow-dispatch-adapters.js';
import { checkpointStore } from '../src/execution/workflow-dispatch-recovery.js';
import { type EngineSelector, jobEngine, runEngine } from '../src/execution/workflow-dispatch.js';
import { stopAnswers } from '../src/explain.js';
import { type Job, JobStore, TERMINAL_STATES } from '../src/jobs.js';
import { tryLock } from '../src/pid-lock.js';
import { resolveWorkspace, saveRegistry, type Workspace } from '../src/registry.js';
import { recordDeliveryResult, writeResult } from '../src/review-result-store.js';
import { commandResult, deliveryResult, metricsOf, verdictResult } from '../src/review-results.js';
import { lockPath, runnerLauncher, sayMarker } from '../src/runner.js';
import { DEFAULT_ROLES } from '../src/skill-roles.js';
import { skillMembers, stepLists } from '../src/skills.js';
import { STATE_VERSION, STATE_VERSION_FILE } from '../src/state-version.js';
import { writeTask } from '../src/task-file.js';
import { markerPath } from '../src/update.js';
import { loadWorkflow } from '../src/workflow.js';
import { CHECKPOINT_FILE } from '../src/workflow-checkpoint-schema.js';
import { parseSnapshot, prepareWorkflowSnapshot, SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import {
  canaryReference, type EngineSettings, inspectWorkspaceEngine, readEngineSettings, readWorkspaceEngine, setWorkspaceEngine, withClaimEngine, WORKSPACE_ENGINES_DIR,
} from '../src/workspace-engine.js';
import { call, FAKE, newEnv, newRepo, processEnv, putTask as putRepoTask, reviewScript, runCli, script, serve, stop, task } from './support/harness.js';
import type { WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';

const TIMEOUT = { timeout: 120_000 };
const roots: string[] = [];
after(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function tempDir(name: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `sf-cutover-${name}-`));
  roots.push(root);
  return root;
}

// A job record as job.json holds it, with the fields given.
function record(ticket: string, extra: Partial<Job> = {}): Job {
  const at = '2026-12-12T10:00:00.000Z';
  return {
    workspace: 'app', ticket, branch: `${ticket}-x`, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null,
    prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, state: 'ready_for_human_review', iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null,
    created_at: at, updated_at: at, mr: null, ...extra,
  } as Job;
}

// A state directory and a settings folder whose registry holds the names given (each over a folder of its own).
async function site(name: string, workspaces: string[] = ['app']): Promise<{ root: string; configRoot: string; jobs: JobStore }> {
  const base = await tempDir(name);
  const root = join(base, 'state');
  const configRoot = join(base, 'config');
  await mkdir(root, { recursive: true });
  const entries: Record<string, { read_checkout: string; work_checkout: string }> = {};
  for (const workspace of workspaces) {
    const checkout = join(base, `checkout-${workspace}`);
    await mkdir(checkout, { recursive: true });
    entries[workspace] = { read_checkout: checkout, work_checkout: checkout };
  }
  await saveRegistry({ workspaces: entries }, configRoot);
  return { root, configRoot, jobs: new JobStore(root) };
}

// A workflow canary of the workspace at the revision, in the state given.
const canary = (ticket: string, revision = 0, extra: Partial<Job> = {}): Job => record(ticket, { engine: 'workflow', canary_revision: revision, ...extra });

const codeOf = (code: string) => (error: unknown): boolean => {
  assert.ok(error instanceof FactoryError, String(error));
  assert.equal(error.code, code, error.message);
  return true;
};

// A well-formed digest no preview gives: for the refusals decided before the digest is compared.
const ANY_DIGEST = 'f'.repeat(64);

// The preview's digest of the references' tickets, in the order given (inspectWorkspaceEngine), as
// the user approves it.
async function previewed(ws: string, refs: readonly string[], options: { root: string; configRoot: string }): Promise<string> {
  const found = await inspectWorkspaceEngine(ws, refs.map((ref) => ref.slice(0, ref.indexOf('@'))), options);
  assert.ok(found.inspection_sha256 !== null, `no digest for ${refs.join(', ')}`);
  return found.inspection_sha256;
}

// The switch to workflow on the references with the yes and the digest of their preview.
async function activate(ws: string, refs: string[], via: 'cli' | 'dashboard', options: { root: string; configRoot: string }) {
  return setWorkspaceEngine(ws, { mode: 'workflow', yes: true, canaries: refs, inspection_sha256: await previewed(ws, refs, options) }, via, options);
}

test('the settings: a missing file is classic at revision 0; a file not of its own, not JSON, not the schema (the old {"mode"} shape included) or inconsistent is refused (engine_settings_invalid), and the advisory read answers classic for it', async () => {
  const { root } = await site('settings');
  assert.deepEqual(await readEngineSettings('app', root), { schema_version: 1, workspace: 'app', mode: 'classic', revision: 0, history: [] });
  const dir = join(root, WORKSPACE_ENGINES_DIR);
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'app.json');
  const at = '2026-12-12T10:00:00.000Z';
  const valid: EngineSettings = {
    schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1,
    history: [{ mode: 'workflow', revision: 1, at, actor: 'user', via: 'cli', canaries: [`T-1@${at}`, `T-2@${at}`] }],
  };
  await writeFile(path, JSON.stringify(valid));
  assert.deepEqual(await readEngineSettings('app', root), valid);
  assert.equal(await readWorkspaceEngine('app', root), 'workflow');
  const refused = [
    '{"mode":"workflow"}', 'not json', JSON.stringify({ ...valid, extra: 1 }), JSON.stringify({ ...valid, workspace: 'web' }), JSON.stringify({ ...valid, revision: 2 }),
    JSON.stringify({ ...valid, mode: 'classic' }), JSON.stringify({ ...valid, history: [{ ...valid.history[0], canaries: [`T-1@${at}`] }] }),
    JSON.stringify({ ...valid, history: [{ ...valid.history[0], canaries: ['T-1', 'T-2'] }] }), JSON.stringify({ ...valid, schema_version: 2 }),
  ];
  // Each refused by the strict reader; the advisory read answers classic for each, never workflow.
  for (const text of refused) {
    await writeFile(path, text);
    await assert.rejects(readEngineSettings('app', root), codeOf('engine_settings_invalid'), text);
    assert.equal(await readWorkspaceEngine('app', root), 'classic', text);
  }
  // A link at the file, a folder in its place, a linked folder: refused, never followed.
  await rm(path);
  const elsewhere = join(root, 'elsewhere.json');
  await writeFile(elsewhere, JSON.stringify(valid));
  await symlink(elsewhere, path);
  await assert.rejects(readEngineSettings('app', root), codeOf('engine_settings_invalid'));
  await rm(path);
  await mkdir(path);
  await assert.rejects(readEngineSettings('app', root), codeOf('engine_settings_invalid'));
  await rm(dir, { recursive: true });
  const real = join(root, 'real-engines');
  await mkdir(real);
  await writeFile(join(real, 'app.json'), JSON.stringify(valid));
  await symlink(real, dir);
  await assert.rejects(readEngineSettings('app', root), codeOf('engine_settings_invalid'));
  assert.equal(await readWorkspaceEngine('app', root), 'classic');
  // A name no workspace may have is refused before any file is read.
  await assert.rejects(readEngineSettings('../app', root), codeOf('invalid_name'));
  assert.equal(await readWorkspaceEngine('../app', root), 'classic');
});

test('the switch: two and then three canaries at the current classic revision activate it; each switch raises the revision, appends mode, revision, UTC time, the user and the exact references, 0600 in a 0700 folder; the rollback goes at once and a repeat writes nothing; reactivation needs fresh canaries', async () => {
  const { root, configRoot, jobs } = await site('switch', ['software-factory']);
  const ws = 'software-factory';
  const options = { root, configRoot };
  const make = async (ticket: string, revision: number, extra: Partial<Job> = {}): Promise<string> => {
    const job = { ...canary(ticket, revision, extra), workspace: ws };
    await jobs.write(job);
    return canaryReference(job);
  };
  const two = [await make('C-1', 0), await make('C-2', 0, { state: 'handed_over' })];
  const before = Date.now();
  const written = await activate(ws, two, 'dashboard', options);
  assert.deepEqual(written, { workspace: ws, mode: 'workflow', revision: 1, changed: true });
  const settings = await readEngineSettings(ws, root);
  assert.equal(settings.history.length, 1);
  const [entry] = settings.history;
  assert.deepEqual({ ...entry, at: undefined }, { mode: 'workflow', revision: 1, at: undefined, actor: 'user', via: 'dashboard', canaries: two });
  assert.match(entry!.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.ok(Date.parse(entry!.at) >= before - 1000);
  assert.equal((await stat(join(root, WORKSPACE_ENGINES_DIR, `${ws}.json`))).mode & 0o777, 0o600);
  assert.equal((await stat(join(root, WORKSPACE_ENGINES_DIR))).mode & 0o777, 0o700);
  // Rollback: at once, with the canaries still running or not; a repeat is a no-op.
  assert.deepEqual(await setWorkspaceEngine(ws, { mode: 'classic' }, 'cli', options), { workspace: ws, mode: 'classic', revision: 2, changed: true });
  assert.deepEqual(await setWorkspaceEngine(ws, { mode: 'classic' }, 'cli', options), { workspace: ws, mode: 'classic', revision: 2, changed: false });
  assert.equal((await readEngineSettings(ws, root)).history.length, 2);
  // The old canaries were claimed at revision 0: stale now.
  await assert.rejects(setWorkspaceEngine(ws, { mode: 'workflow', yes: true, canaries: two, inspection_sha256: ANY_DIGEST }, 'cli', options), codeOf('canary_not_eligible'));
  assert.equal((await inspectWorkspaceEngine(ws, ['C-1', 'C-2'], options)).inspection_sha256, null);
  // Three fresh canaries at revision 2, one pushed.
  const three = [await make('C-3', 2), await make('C-4', 2, { state: 'pushed' }), await make('C-5', 2)];
  assert.deepEqual(await activate(ws, three, 'cli', options), { workspace: ws, mode: 'workflow', revision: 3, changed: true });
  const inspected = await inspectWorkspaceEngine(ws, [], options);
  assert.deepEqual([inspected.mode, inspected.revision, inspected.first_activation?.revision, inspected.history.map((item) => item.mode)], ['workflow', 3, 1, ['workflow', 'classic', 'workflow']]);
  // Already on workflow: refused.
  await assert.rejects(setWorkspaceEngine(ws, { mode: 'workflow', yes: true, canaries: three, inspection_sha256: ANY_DIGEST }, 'cli', options), codeOf('workspace_not_classic'));
  // No digest on a workflow workspace, whatever the selection.
  assert.equal((await inspectWorkspaceEngine(ws, ['C-3', 'C-4'], options)).inspection_sha256, null);
});

test('the switch\'s refusals, each by its code, with nothing written: the yes, the count, duplicates, a malformed reference, a stale, replaced, superseded, unready or non-canary run, a workspace not registered', async () => {
  const { root, configRoot, jobs } = await site('refusals', ['software-factory']);
  const ws = 'software-factory';
  const options = { root, configRoot };
  const make = async (ticket: string, extra: Partial<Job> = {}, revision = 0): Promise<string> => {
    const job = { ...canary(ticket, revision, extra), workspace: ws };
    await jobs.write(job);
    return canaryReference(job);
  };
  const a = await make('R-1');
  const b = await make('R-2');
  const c = await make('R-3');
  const d = await make('R-4');
  const attempt = (canaries: string[], yes = true) => setWorkspaceEngine(ws, { mode: 'workflow', yes, canaries, inspection_sha256: ANY_DIGEST }, 'cli', options);
  await assert.rejects(attempt([a, b], false), codeOf('confirmation_required'));
  await assert.rejects(attempt([a]), codeOf('canary_count'));
  await assert.rejects(attempt([a, b, c, d]), codeOf('canary_count'));
  await assert.rejects(attempt([a, a]), codeOf('canary_count'));
  await assert.rejects(attempt([a, 'R-2']), codeOf('canary_invalid'));
  await assert.rejects(attempt([a, `R-2@not-a-time`]), codeOf('canary_invalid'));
  // Replaced: the ticket's job is a later run than the reference.
  await jobs.write({ ...canary('R-2', 0), workspace: ws, created_at: '2026-12-12T11:00:00.000Z', updated_at: '2026-12-12T11:00:00.000Z' });
  await assert.rejects(attempt([a, b]), (error: unknown) => codeOf('canary_not_eligible')(error) && /replaced/.test((error as Error).message));
  const others: Array<[string, Partial<Job>, number?]> = [
    ['R-5', { workflow_superseded: 'delivery' }], ['R-6', { state: 'needs_human' }], ['R-7', { engine: 'classic', canary_revision: undefined }],
    ['R-8', { engine: undefined, canary_revision: undefined }], ['R-9', {}, 4],
  ];
  for (const [ticket, extra, revision] of others) {
    const ref = await make(ticket, extra, revision);
    await assert.rejects(attempt([a, ref]), codeOf('canary_not_eligible'), ticket);
  }
  await assert.rejects(attempt([a, 'R-10@2026-12-12T10:00:00.000Z']), codeOf('canary_not_eligible'));
  await assert.rejects(setWorkspaceEngine('web', { mode: 'classic' }, 'cli', options), codeOf('workspace_not_found'));
  await assert.rejects(setWorkspaceEngine('../x', { mode: 'classic' }, 'cli', options), codeOf('invalid_name'));
  assert.deepEqual(await readEngineSettings(ws, root), { schema_version: 1, workspace: ws, mode: 'classic', revision: 0, history: [] });
});

test('software-factory switches first: another workspace is refused (factory_first_required) until the registered software-factory has a recorded first activation, which a rollback keeps', async () => {
  const { root, configRoot, jobs } = await site('factory-first', ['app', 'software-factory']);
  const options = { root, configRoot };
  const make = async (workspace: string, ticket: string, revision: number): Promise<string> => {
    const job = { ...canary(ticket, revision), workspace };
    await jobs.write(job);
    return canaryReference(job);
  };
  const app = [await make('app', 'A-1', 0), await make('app', 'A-2', 0)];
  const appDigest = await previewed('app', app, options);
  await assert.rejects(setWorkspaceEngine('app', { mode: 'workflow', yes: true, canaries: app, inspection_sha256: appDigest }, 'cli', options), codeOf('factory_first_required'));
  await activate('software-factory', [await make('software-factory', 'F-1', 0), await make('software-factory', 'F-2', 0)], 'cli', options);
  await setWorkspaceEngine('software-factory', { mode: 'classic' }, 'cli', options);
  // The approval of the earlier preview still stands: the runs did not change.
  assert.deepEqual(await setWorkspaceEngine('app', { mode: 'workflow', yes: true, canaries: app, inspection_sha256: appDigest }, 'cli', options), { workspace: 'app', mode: 'workflow', revision: 1, changed: true });
  // Without software-factory in the registry, its file does not count.
  const other = await site('factory-first-unregistered', ['app']);
  await mkdir(join(other.root, WORKSPACE_ENGINES_DIR), { recursive: true });
  await writeFile(join(other.root, WORKSPACE_ENGINES_DIR, 'software-factory.json'), await readFile(join(root, WORKSPACE_ENGINES_DIR, 'software-factory.json')));
  const refs = [];
  for (const ticket of ['B-1', 'B-2']) {
    const job = canary(ticket, 0);
    await other.jobs.write(job);
    refs.push(canaryReference(job));
  }
  await assert.rejects(setWorkspaceEngine('app', { mode: 'workflow', yes: true, canaries: refs, inspection_sha256: ANY_DIGEST }, 'cli', { root: other.root, configRoot: other.configRoot }), codeOf('factory_first_required'));
});

test('the inspection: each selected run with its exact reference, state and eligibility; review Fix and failed e2e evidence, unavailable when unreadable; the advisory gaps; read-only', async () => {
  const { root, configRoot, jobs } = await site('inspect');
  await jobs.write(canary('I-1'));
  await jobs.write(record('I-2', { state: 'working' }));
  const found = await inspectWorkspaceEngine('app', ['I-1', 'I-2', 'I-3', 'I-1'], { root, configRoot });
  assert.deepEqual([found.workspace, found.mode, found.revision, found.first_activation, found.e2e_configured], ['app', 'classic', 0, null, false]);
  assert.deepEqual(found.canaries.map((item) => [item.ticket, item.reference, item.state, item.engine, item.eligible, item.review_fix, item.e2e_failure]), [
    ['I-1', 'I-1@2026-12-12T10:00:00.000Z', 'ready_for_human_review', 'workflow', true, 'unavailable', null],
    ['I-2', 'I-2@2026-12-12T10:00:00.000Z', 'working', 'classic', false, 'unavailable', null],
    ['I-3', null, null, null, false, 'unavailable', null],
  ]);
  assert.match(found.canaries[1]!.problem!, /no workflow canary/);
  assert.deepEqual(found.gaps, [
    '1 of the selected runs can be canaries; a switch needs 2 or 3.',
    'No eligible canary shows a review Fix.',
    'The evidence of a review Fix is unavailable for I-1.',
  ]);
  await assert.rejects(inspectWorkspaceEngine('app', ['bad/ticket'], { root, configRoot }), codeOf('invalid_ticket'));
  await assert.rejects(stat(join(root, WORKSPACE_ENGINES_DIR)));
});

test('the inspection reads a review Fix from the checkpoint\'s applied review_fix uses and a failed e2e spec from a failed e2e result with a screenshot or bound failed_tests; a later pass keeps it', async () => {
  const { root, configRoot, jobs } = await site('evidence');
  const registry = JSON.parse(await readFile(join(configRoot, 'workspaces.json'), 'utf8')) as { workspaces: Record<string, Record<string, unknown>> };
  registry.workspaces.app!.e2e_command = 'npx cypress run';
  await writeFile(join(configRoot, 'workspaces.json'), JSON.stringify(registry));
  const workflow = (await loadWorkflow('app', configRoot)).workflow;
  const index = workflow.transitions!.findIndex((transition) => transition.id === 'review_fix');
  assert.ok(index >= 0);
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: workflow.id, workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: { tests: null, e2e: null } };
  for (const [ticket, uses] of [['E-1', 2], ['E-2', 0]] as const) {
    const job = canary(ticket, 0, { iteration: 2 });
    await jobs.write(job);
    await writeWorkflowSnapshot(jobs.dir('app', ticket), Buffer.from(JSON.stringify({ digest: workflowSnapshotDigest(payload), payload })));
    const store = await checkpointStore({ store: { jobs } as never, locks: { locked: (work) => work(), gitLocked: (_w, work) => work() }, settings: { config: { stateDir: root } as Config } }, job);
    const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
    const held = await tryLock(lockPath(jobs.dir('app', ticket)));
    assert.ok('held' in held);
    try {
      await store.initialize({ stepId: 'implement', attempt: null, iterations: 0, edgeUses: uses > 0 ? { [index]: uses } : {} }, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: {} });
    } finally {
      await held.held.release();
    }
  }
  // Before any e2e result: none, and the gap says so.
  const before = await inspectWorkspaceEngine('app', ['E-1', 'E-2'], { root, configRoot });
  assert.deepEqual(before.canaries.map((item) => [item.ticket, item.review_fix, item.e2e_failure]), [['E-1', 'seen', 'none'], ['E-2', 'none', 'none']]);
  assert.equal(before.e2e_configured, true);
  assert.ok(before.gaps.includes('No eligible canary shows a failed e2e spec.'));
  assert.ok(before.gaps.includes('No eligible canary shows a review Fix.') === false);
  // An e2e attempt's result written by the store's writer, its command proof failed or passed.
  const e2e = async (ticket: string, iteration: number, startedAt: string, outcome: 'failed' | 'passed'): Promise<string> => {
    const path = await writeResult(join(jobs.dir('app', ticket), `e2e-${iteration}.json`), startedAt, (attempt) => commandResult(
      'e2e', iteration, { status: outcome === 'failed' ? 'fail' : 'pass', reason: outcome === 'failed' ? 'failed' : null, classicReason: null, reusedFrom: null },
      { evidence: [], omissions: [] }, { startedAt, endedAt: startedAt }, undefined, attempt,
      { command_sha256: 'a'.repeat(64), started_at: startedAt, ended_at: startedAt, outcome },
    ));
    return /result-(.+)\.json$/.exec(path)![1]!;
  };
  // E-1: a failed attempt whose e2e record binds its failed specs, then a later pass on iteration 2.
  const failed = await e2e('E-1', 1, '2026-12-12T10:10:00.000Z', 'failed');
  await jobs.writeTests('app', 'E-1', 1, { failed_tests: ['cypress/e2e/forms.cy.ts'], workflow_result: { attempt: failed } } as never, 'e2e');
  await e2e('E-1', 2, '2026-12-12T10:20:00.000Z', 'passed');
  // E-2: a failed attempt whose record binds another attempt: its evidence is unavailable.
  await e2e('E-2', 1, '2026-12-12T10:30:00.000Z', 'failed');
  await jobs.writeTests('app', 'E-2', 1, { failed_tests: ['cypress/e2e/a.cy.ts'], workflow_result: { attempt: '20261212T100000000Z-00000000' } } as never, 'e2e');
  const found = await inspectWorkspaceEngine('app', ['E-1', 'E-2'], { root, configRoot });
  assert.deepEqual(found.canaries.map((item) => [item.ticket, item.e2e_failure]), [['E-1', 'seen'], ['E-2', 'unavailable']]);
  assert.ok(found.gaps.includes('The evidence of a failed e2e spec is unavailable for E-2.'));
  assert.ok(!found.gaps.includes('No eligible canary shows a failed e2e spec.'));
  // E-3: a passed e2e result and one that cannot be read (not JSON): unavailable, not none; E-4 with
  // the passed one alone: none.
  for (const ticket of ['E-3', 'E-4']) {
    await jobs.write(canary(ticket, 0, { iteration: 2 }));
    await e2e(ticket, 1, '2026-12-12T10:40:00.000Z', 'passed');
  }
  await writeFile(join(jobs.dir('app', 'E-3'), 'e2e-2.result-20261212T104500000Z-0123abcd.json'), 'not json');
  const unreadable = await inspectWorkspaceEngine('app', ['E-3', 'E-4'], { root, configRoot });
  assert.deepEqual(unreadable.canaries.map((item) => [item.ticket, item.e2e_failure]), [['E-3', 'unavailable'], ['E-4', 'none']]);
});

// ------------------------------------------------------------------ the approval's digest

const PLAIN = { freeText: (text: string) => text };
const PASSED = { status: 'pass' as const, reason: null, classicReason: null, reusedFrom: null };
const FAILED = { status: 'fail' as const, reason: 'failed', classicReason: null, reusedFrom: null };

// The attempt id of a result path (review-result-store.ts's resultPath).
const attemptOf = (path: string): string => /result-(.+)\.json$/.exec(path)![1]!;

// A tests attempt of the job's folder, passed, started at startedAt.
const testsAttempt = async (jobs: JobStore, ws: string, ticket: string, startedAt: string): Promise<string> => attemptOf(await writeResult(join(jobs.dir(ws, ticket), 'tests-1.json'), startedAt,
  (attempt) => commandResult('tests', 1, PASSED, { evidence: [], omissions: [] }, { startedAt, endedAt: startedAt }, undefined, attempt)));

// An e2e attempt of the iteration, its proof failed or passed, with the failed spec names given
// (kept with a redaction only: names without one are not).
const e2eAttempt = async (jobs: JobStore, ws: string, ticket: string, iteration: number, startedAt: string, outcome: 'failed' | 'passed', names?: string[]): Promise<string> =>
  attemptOf(await writeResult(join(jobs.dir(ws, ticket), `e2e-${iteration}.json`), startedAt, (attempt) => commandResult(
    'e2e', iteration, outcome === 'failed' ? FAILED : PASSED, { evidence: [], omissions: [] }, { startedAt, endedAt: startedAt }, names === undefined ? undefined : PLAIN, attempt,
    { command_sha256: 'a'.repeat(64), started_at: startedAt, ended_at: startedAt, outcome }, names,
  )));

test('the approval\'s digest: set for two or three canaries of a classic workspace, whatever their order or a repeat; null for one, four, none or a mixed selection; each run\'s outcomes in attempt order, Task checks left out; the advisory gaps stay', async () => {
  const { root, configRoot, jobs } = await site('digest', ['software-factory']);
  const ws = 'software-factory';
  const options = { root, configRoot };
  for (const ticket of ['D-1', 'D-2', 'D-3', 'D-4']) {
    await jobs.write({ ...canary(ticket), workspace: ws });
  }
  await jobs.write({ ...record('D-5', { state: 'working' }), workspace: ws });
  // D-1: a Claude review of iteration 1, a tests pass and an e2e failure, one after the other (in
  // attempt order on the line), then a Task check of the ticket.
  const at = '2026-12-12T10:05:00.000Z';
  const tests = await testsAttempt(jobs, ws, 'D-1', at);
  await mkdir(jobs.iterationDir(ws, 'D-1', 1), { recursive: true });
  const review = attemptOf(await writeResult(join(jobs.iterationDir(ws, 'D-1', 1), 'review.json'), '2026-12-12T10:04:00.000Z',
    (attempt) => verdictResult('claude_review', 1, { items: [] }, 'claude', metricsOf({ startedAt: at, endedAt: at, role: 'only' }, PLAIN), PLAIN, attempt)));
  const e2e = await e2eAttempt(jobs, ws, 'D-1', 1, '2026-12-12T10:06:00.000Z', 'failed', ['forms.cy.ts']);
  const found = await inspectWorkspaceEngine(ws, ['D-1', 'D-2'], options);
  assert.deepEqual(found.canaries.map((item) => item.outcomes), [
    [{ step: 'claude_review', attempt: review, status: 'pass' }, { step: 'tests', attempt: tests, status: 'pass' }, { step: 'e2e', attempt: e2e, status: 'fail' }],
    [],
  ]);
  assert.match(found.inspection_sha256 ?? '', /^[0-9a-f]{64}$/);
  // The advisory gaps stay beside the digest.
  assert.ok(found.gaps.includes('No eligible canary shows a review Fix.'), found.gaps.join('\n'));
  // The order of the selection and a ticket given twice do not change it; three canaries have one too.
  assert.equal((await inspectWorkspaceEngine(ws, ['D-2', 'D-1', 'D-2'], options)).inspection_sha256, found.inspection_sha256);
  const three = await inspectWorkspaceEngine(ws, ['D-1', 'D-2', 'D-3'], options);
  assert.match(three.inspection_sha256 ?? '', /^[0-9a-f]{64}$/);
  assert.notEqual(three.inspection_sha256, found.inspection_sha256);
  // None for one, four, an empty selection, or a selection with a run that cannot be a canary (D-5)
  // or no job (D-9).
  for (const tickets of [['D-1'], ['D-1', 'D-2', 'D-3', 'D-4'], [], ['D-1', 'D-5'], ['D-1', 'D-2', 'D-5'], ['D-1', 'D-9']]) {
    assert.equal((await inspectWorkspaceEngine(ws, tickets, options)).inspection_sha256, null, tickets.join(' '));
  }
  // A Task check of the ticket is neither shown nor in the digest.
  const checks = join(root, 'checks', ws, 'D-1');
  await mkdir(checks, { recursive: true });
  await writeResult(join(checks, `${'b'.repeat(16)}.json`), '2026-12-12T10:07:00.000Z', (attempt) => ({ ...commandResult('tests', 1, PASSED, { evidence: [], omissions: [] }, { startedAt: at, endedAt: at }, undefined, attempt), step: 'task_check', iteration: null }));
  const checked = await inspectWorkspaceEngine(ws, ['D-1', 'D-2'], options);
  assert.deepEqual(checked.canaries[0]!.outcomes.map((item) => item.step), ['claude_review', 'tests', 'e2e']);
  assert.equal(checked.inspection_sha256, found.inspection_sha256);
  // Activation takes the digest of exactly the posted runs.
  assert.deepEqual(await setWorkspaceEngine(ws, { mode: 'workflow', yes: true, canaries: [canaryReference(record('D-2')), canaryReference(record('D-1'))], inspection_sha256: found.inspection_sha256! }, 'cli', options),
    { workspace: ws, mode: 'workflow', revision: 1, changed: true });
});

test('the approval stands for what the preview read: changed evidence under the same references (a new attempt, a state, a prepared commit, legacy e2e names) refuses the activation (canary_inspection_changed) with nothing written; a fresh preview and yes go; a missing or malformed digest is bad_request', async () => {
  const { root, configRoot, jobs } = await site('stale', ['software-factory']);
  const registry = JSON.parse(await readFile(join(configRoot, 'workspaces.json'), 'utf8')) as { workspaces: Record<string, Record<string, unknown>> };
  registry.workspaces['software-factory']!.e2e_command = 'npx cypress run';
  await writeFile(join(configRoot, 'workspaces.json'), JSON.stringify(registry));
  const ws = 'software-factory';
  const options = { root, configRoot };
  const refs: string[] = [];
  for (const ticket of ['G-1', 'G-2']) {
    const job = { ...canary(ticket), workspace: ws };
    await jobs.write(job);
    refs.push(canaryReference(job));
  }
  // An older e2e failure without retained names: the legacy record's nonblank names count.
  const failed = await e2eAttempt(jobs, ws, 'G-1', 1, '2026-12-12T10:10:00.000Z', 'failed');
  await jobs.writeTests(ws, 'G-1', 1, { failed_tests: ['a.cy.ts', '  '], workflow_result: { attempt: failed } } as never, 'e2e');
  const switchWith = (digest: unknown) => setWorkspaceEngine(ws, { mode: 'workflow', yes: true, canaries: refs, inspection_sha256: digest as string }, 'cli', options);
  const changes: Array<[string, () => Promise<unknown>]> = [
    ['a new attempt', () => testsAttempt(jobs, ws, 'G-2', '2026-12-12T10:20:00.000Z')],
    ['a state', async () => jobs.write({ ...(await jobs.read(ws, 'G-1'))!, state: 'handed_over' })],
    ['a prepared commit', async () => jobs.write({ ...(await jobs.read(ws, 'G-2'))!, prepared_commit: 'b'.repeat(40) })],
    ['legacy names', () => jobs.writeTests(ws, 'G-1', 1, { failed_tests: ['a.cy.ts', 'b.cy.ts'], workflow_result: { attempt: failed } } as never, 'e2e')],
  ];
  for (const [what, change] of changes) {
    const digest = await previewed(ws, refs, options);
    await change();
    await assert.rejects(switchWith(digest), codeOf('canary_inspection_changed'), what);
    assert.deepEqual(await readEngineSettings(ws, root), { schema_version: 1, workspace: ws, mode: 'classic', revision: 0, history: [] }, what);
  }
  // Blank legacy names name no spec: the failure is unavailable evidence, and they change no digest.
  const before = await inspectWorkspaceEngine(ws, ['G-1', 'G-2'], options);
  assert.equal(before.canaries[0]!.e2e_failure, 'seen');
  await jobs.writeTests(ws, 'G-1', 1, { failed_tests: ['  ', '', 7], workflow_result: { attempt: failed } } as never, 'e2e');
  const blank = await inspectWorkspaceEngine(ws, ['G-1', 'G-2'], options);
  assert.equal(blank.canaries[0]!.e2e_failure, 'unavailable');
  assert.ok(blank.gaps.includes('The evidence of a failed e2e spec is unavailable for G-1.'), blank.gaps.join('\n'));
  await jobs.writeTests(ws, 'G-1', 1, { failed_tests: [], workflow_result: { attempt: failed } } as never, 'e2e');
  assert.equal((await inspectWorkspaceEngine(ws, ['G-1', 'G-2'], options)).inspection_sha256, blank.inspection_sha256);
  // A missing or malformed digest: bad_request, before any digest is compared; nothing written.
  // A trailing line terminator is malformed too: 64 hex digits and nothing else.
  for (const digest of [undefined, '', 'F'.repeat(64), 'f'.repeat(63), 'f'.repeat(65), ` ${'f'.repeat(64)}`, `${'f'.repeat(64)}\n`, `${'f'.repeat(64)}\r\n`, `${'f'.repeat(64)}\r`, `${'f'.repeat(64)} `, 42]) {
    await assert.rejects(switchWith(digest), codeOf('bad_request'), JSON.stringify(digest));
  }
  assert.equal((await readEngineSettings(ws, root)).revision, 0);
  // A fresh preview and yes: the switch goes.
  assert.deepEqual(await switchWith(await previewed(ws, refs, options)), { workspace: ws, mode: 'workflow', revision: 1, changed: true });
});

test('a named e2e failure followed by a pass of the same iteration keeps its coverage: the retained names stand once the classic record is the pass\'s; a failure without names or legacy record stays unavailable', async () => {
  const { root, configRoot, jobs } = await site('retained', ['software-factory']);
  const registry = JSON.parse(await readFile(join(configRoot, 'workspaces.json'), 'utf8')) as { workspaces: Record<string, Record<string, unknown>> };
  registry.workspaces['software-factory']!.e2e_command = 'npx cypress run';
  await writeFile(join(configRoot, 'workspaces.json'), JSON.stringify(registry));
  const ws = 'software-factory';
  for (const ticket of ['N-1', 'N-2']) {
    await jobs.write({ ...canary(ticket), workspace: ws });
  }
  await e2eAttempt(jobs, ws, 'N-1', 1, '2026-12-12T10:10:00.000Z', 'failed', ['cypress/e2e/forms.cy.ts']);
  const pass = await e2eAttempt(jobs, ws, 'N-1', 1, '2026-12-12T10:20:00.000Z', 'passed');
  await jobs.writeTests(ws, 'N-1', 1, { failed_tests: [], workflow_result: { attempt: pass } } as never, 'e2e');
  // N-2: a failure whose names were all blank (none kept) and no classic record.
  await e2eAttempt(jobs, ws, 'N-2', 1, '2026-12-12T10:30:00.000Z', 'failed', ['   ']);
  const found = await inspectWorkspaceEngine(ws, ['N-1', 'N-2'], { root, configRoot });
  assert.deepEqual(found.canaries.map((item) => [item.ticket, item.e2e_failure]), [['N-1', 'seen'], ['N-2', 'unavailable']]);
  assert.ok(!found.gaps.includes('No eligible canary shows a failed e2e spec.'));
});

test('competing confirmations of one preview: the first switches, the other is refused (workspace_not_classic) under the lock, one history entry', async () => {
  const { root, configRoot, jobs } = await site('competing', ['software-factory']);
  const ws = 'software-factory';
  const options = { root, configRoot };
  const refs: string[] = [];
  for (const ticket of ['Q-1', 'Q-2']) {
    const job = { ...canary(ticket), workspace: ws };
    await jobs.write(job);
    refs.push(canaryReference(job));
  }
  const digest = await previewed(ws, refs, options);
  const request = { mode: 'workflow' as const, yes: true, canaries: refs, inspection_sha256: digest };
  const outcomes = await Promise.allSettled([setWorkspaceEngine(ws, request, 'cli', options), setWorkspaceEngine(ws, request, 'dashboard', options)]);
  const won = outcomes.filter((outcome) => outcome.status === 'fulfilled');
  const lost = outcomes.filter((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
  assert.equal(won.length, 1);
  assert.equal(lost.length, 1);
  codeOf('workspace_not_classic')(lost[0]!.reason);
  assert.equal((await readEngineSettings(ws, root)).history.length, 1);
});

test('each workspace keeps its own engine: a product workspace\'s mode and revision survive the factory\'s rollback and reactivation, and its own rollback leaves the factory on workflow', async () => {
  const { root, configRoot, jobs } = await site('independent', ['app', 'software-factory']);
  const options = { root, configRoot };
  const make = async (workspace: string, ticket: string, revision: number): Promise<string> => {
    const job = { ...canary(ticket, revision), workspace };
    await jobs.write(job);
    return canaryReference(job);
  };
  await activate('software-factory', [await make('software-factory', 'F-1', 0), await make('software-factory', 'F-2', 0)], 'cli', options);
  await activate('app', [await make('app', 'A-1', 0), await make('app', 'A-2', 0)], 'dashboard', options);
  const product = await readEngineSettings('app', root);
  await setWorkspaceEngine('software-factory', { mode: 'classic' }, 'cli', options);
  assert.deepEqual(await readEngineSettings('app', root), product);
  await activate('software-factory', [await make('software-factory', 'F-3', 2), await make('software-factory', 'F-4', 2)], 'cli', options);
  assert.deepEqual(await readEngineSettings('app', root), product);
  assert.deepEqual([product.mode, product.revision], ['workflow', 1]);
  assert.deepEqual(await setWorkspaceEngine('app', { mode: 'classic' }, 'cli', options), { workspace: 'app', mode: 'classic', revision: 2, changed: true });
  assert.deepEqual(await setWorkspaceEngine('software-factory', { mode: 'classic' }, 'cli', options), { workspace: 'software-factory', mode: 'classic', revision: 4, changed: true });
});

test('competing claims: a claim holding the engines\' lock delays a switch until its job is published, and a claim after the switch takes the new mode; a canary on a workflow workspace and a routing variant are refused', async () => {
  const { root, configRoot, jobs } = await site('claims', ['software-factory']);
  const ws = 'software-factory';
  const content = task('K-1', 'Claim me');
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const order: string[] = [];
  const claim = withClaimEngine({ root, workspace: ws, canary: true, content, configRoot }, async (engine) => {
    order.push(`claim ${engine.engine} ${engine.canary_revision}`);
    await held;
    await jobs.write({ ...canary('K-1', engine.canary_revision), workspace: ws });
    order.push('published');
    return engine;
  });
  const refs = [];
  for (const ticket of ['K-2', 'K-3']) {
    const job = { ...canary(ticket, 0), workspace: ws };
    await jobs.write(job);
    refs.push(canaryReference(job));
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
  const digest = await previewed(ws, refs, { root, configRoot });
  const switched = setWorkspaceEngine(ws, { mode: 'workflow', yes: true, canaries: refs, inspection_sha256: digest }, 'cli', { root, configRoot }).then((written) => {
    order.push(`switch ${written.revision}`);
    return written;
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(order, ['claim workflow 0']);
  assert.equal((await readEngineSettings(ws, root)).revision, 0);
  release();
  assert.deepEqual(await claim, { engine: 'workflow', canary_revision: 0 });
  await switched;
  assert.deepEqual(order, ['claim workflow 0', 'published', 'switch 1']);
  // After the switch: an ordinary claim is workflow without a revision; a canary is refused.
  assert.deepEqual(await withClaimEngine({ root, workspace: ws, canary: false, content, configRoot }, async (engine) => engine), { engine: 'workflow' });
  await assert.rejects(withClaimEngine({ root, workspace: ws, canary: true, content, configRoot }, async () => assert.fail('no claim')), codeOf('workspace_not_classic'));
  // A workflow claim runs the workspace's routing: executor, enabled and template changes refused; model, effort and skills allowed.
  const withOverrides = (line: string): string => content.replace('---\n', `---\n${line}\n`);
  for (const line of ['overrides: claude_review:executor=codex', 'overrides: simplify:enabled=false', 'workflow: other', 'overrides: implement:skills=tdd, simplify:enabled=false']) {
    await assert.rejects(withClaimEngine({ root, workspace: ws, canary: false, content: withOverrides(line), configRoot }, async () => assert.fail('no claim')), codeOf('workflow_routing_variant'), line);
  }
  await assert.rejects(withClaimEngine({ root, workspace: ws, canary: false, content: withOverrides('overrides: implement:skills=tdd, claude_review:executor=codex'), configRoot }, async () => assert.fail('no claim')),
    (error: unknown) => error instanceof FactoryError && error.message === 'A workflow claim runs the workspace\'s routing; the Task changes claude_review:executor (only model, effort and skills overrides are allowed).');
  // A skills replacement and a clearing never change the routing (their membership is the snapshot's check, not the routing's).
  for (const line of ['overrides: implement:model=opus, implement:effort=high', 'overrides: implement:skills=implement+tdd, fix:skills=[]', 'overrides: claude_review:skills=[]']) {
    assert.deepEqual(await withClaimEngine({ root, workspace: ws, canary: false, content: withOverrides(line), configRoot }, async (engine) => engine), { engine: 'workflow' }, line);
  }
  // The rollback: new claims are classic at once and take no routing check.
  await setWorkspaceEngine(ws, { mode: 'classic' }, 'cli', { root, configRoot });
  assert.deepEqual(await withClaimEngine({ root, workspace: ws, canary: false, content: withOverrides('overrides: claude_review:executor=codex'), configRoot }, async (engine) => engine), { engine: 'classic' });
  // Refused settings refuse the claim.
  await writeFile(join(root, WORKSPACE_ENGINES_DIR, `${ws}.json`), '{"mode":"workflow"}');
  await assert.rejects(withClaimEngine({ root, workspace: ws, canary: false, content, configRoot }, async () => assert.fail('no claim')), codeOf('engine_settings_invalid'));
});

test('a Task decides nothing about the last review: its last_review:skills is refused on a workflow claim, a canary and a classic claim; its last_review:enabled on a classic claim only against the files\' list; simplify:skills goes on, and a fault is left to the claim\'s own refusal', async () => {
  const { root, configRoot, jobs } = await site('last-review-claims', ['software-factory']);
  const ws = 'software-factory';
  const plain = task('K-1', 'Claim me');
  const workspace: Workspace = { name: ws, readCheckout: root, workCheckout: root };
  // A claim as Start makes it: the engine selected, then the snapshot prepared.
  const claim = async (header: string, canaryClaim = false) => {
    const content = plain.replace('---\n', `---\n${header}\n`);
    return withClaimEngine({ root, workspace: ws, canary: canaryClaim, content, configRoot }, async (engine) => {
      await prepareWorkflowSnapshot(workspace, BASE, content, undefined, configRoot, { members: () => skillMembers(), workflow: engine.engine === 'workflow' });
      return engine;
    });
  };
  // Refused for the fault itself, on a classic claim and a canary.
  const faulted = async (header: string, message: RegExp): Promise<void> => {
    for (const canaryClaim of [false, true]) {
      await assert.rejects(claim(header, canaryClaim), (error: unknown) => {
        assert.match((error as Error).message, message, header);
        assert.doesNotMatch((error as Error).message, /Only the workflow files decide/);
        return true;
      }, header);
    }
  };
  const refused = async (header: string, keys: string, canaryClaim = false): Promise<void> => assert.rejects(claim(header, canaryClaim), (error: unknown) => {
    codeOf('workflow_routing_variant')(error);
    assert.equal((error as FactoryError).message, `Only the workflow files decide whether the last review runs; remove ${keys} from the Task's overrides.`, header);
    return true;
  }, header);
  const file = async (lastReview?: string): Promise<void> => {
    await mkdir(join(configRoot, 'workflows'), { recursive: true });
    await writeFile(join(configRoot, 'workflows', `${ws}.yaml`), `schema_version: 1\nextends: classic\n${lastReview === undefined ? '' : `steps:\n  last_review: ${lastReview}\n`}`);
  };
  const SKILLS = 'last_review:skills';
  const ENABLED = 'last_review:enabled';
  const lists = ['overrides: last_review:skills=tdd', 'overrides: last_review:skills=[]', 'overrides: implement:model=opus, last_review:skills=tdd'];

  // A classic claim and a canary, with no file and beside a file's list, the same one too.
  for (const lastReview of [undefined, '{skills: [tdd]}']) {
    if (lastReview !== undefined) {
      await file(lastReview);
    }
    for (const line of lists) {
      await refused(line, SKILLS);
      await refused(line, SKILLS, true);
    }
    assert.deepEqual(await claim('overrides: simplify:skills=tdd'), { engine: 'classic' });
    assert.deepEqual(await claim('overrides: simplify:skills=tdd', true), { engine: 'workflow', canary_revision: 0 });
  }

  // enabled on a classic claim: judged only where the files give the step a list.
  assert.deepEqual(await claim('overrides: last_review:enabled=true'), { engine: 'classic' }, 'the files say so too');
  await refused('overrides: last_review:enabled=false', ENABLED);
  await refused('overrides: last_review:enabled=false, last_review:skills=[]', `${SKILLS}, ${ENABLED}`);
  await file('{skills: [tdd], enabled: false}');
  await refused('overrides: last_review:enabled=true', ENABLED);
  assert.deepEqual(await claim('overrides: last_review:enabled=false'), { engine: 'classic' });
  await file('{skills: []}');
  await refused('overrides: last_review:enabled=false', ENABLED);
  for (const lastReview of [undefined, '{enabled: false}']) {
    await file(lastReview);
    for (const enabled of [true, false]) {
      assert.deepEqual(await claim(`overrides: last_review:enabled=${enabled}`), { engine: 'classic' }, `${lastReview}: ${enabled}`);
    }
    await refused('overrides: last_review:enabled=false, last_review:skills=tdd', SKILLS);
  }

  // A fault in the Task's front matter or in a file comes first, in its own words; the engine's
  // selection lets a classic claim's pass.
  const upper = plain.replace('---\n', '---\noverrides: last_review:skills=Upper\n');
  assert.deepEqual(await withClaimEngine({ root, workspace: ws, canary: false, content: upper, configRoot }, async (engine) => engine), { engine: 'classic' });
  await faulted('overrides: last_review:skills=Upper', /overrides entry 1: Skill IDs must match/);
  await faulted('overrides: last_review:skills=tdd, last_review:skills=[]', /overrides entry 2: The step's field is already assigned\./);
  await file('{skills: [tdd], colour: red}');
  await faulted('overrides: last_review:skills=tdd', /software-factory\.yaml:\d+:\d+: steps\.last_review\.colour: /);
  // A skill of a file that is not installed too, at any step, and the shared file's where the workspace's own replaces it.
  await file('{skills: [tdd]}\n  implement: {skills: [ghost]}');
  for (const line of lists) {
    await faulted(line, /software-factory\.yaml:\d+:\d+: steps\.implement\.skills\S*: Skill 1 is not installed/);
  }
  await writeFile(join(configRoot, 'workflows', '_shared.yaml'), 'schema_version: 1\nextends: classic\nsteps:\n  fix: {skills: [ghost]}\n');
  await writeFile(join(configRoot, 'workflows', `${ws}.yaml`), 'schema_version: 1\nextends: shared\nsteps:\n  fix: {skills: [tdd]}\n  last_review: {skills: [tdd]}\n');
  await faulted('overrides: last_review:skills=[]', /_shared\.yaml:\d+:\d+: steps\.fix\.skills\S*: Skill 1 is not installed/);
  await rm(join(configRoot, 'workflows', '_shared.yaml'));
  // And files that leave a delivery route without a review.
  await file('{model: opus}\n  claude_review: {enabled: false}\n  codex_gate: {enabled: false}');
  for (const line of lists) {
    await faulted(line, /software-factory\.yaml: \(root\): Every route to a delivery step must run a review; one does not\./);
  }
  // And the Task's other faults: its template, or another of its overrides, cited at its entry.
  await file('{skills: [tdd]}');
  await faulted('workflow: other\noverrides: last_review:skills=[]', /K-1\.md: workflow: The workflow must be the template the workspace file extends\./);
  await faulted('overrides: last_review:skills=[], nowhere:model=opus', /K-1\.md: overrides entry 2: Unknown step\./);
  await faulted('overrides: nowhere:model=opus, last_review:skills=ghost', /^\S*K-1\.md: overrides entry 1: Unknown step\.$/);
  await faulted('overrides: implement:skills=ghost, last_review:skills=[]', /K-1\.md: overrides entry 1: Skill 1 is not installed/);
  await faulted('overrides: last_review:skills=[], design_review:skills=tdd', /K-1\.md: overrides entry 2: This step's launch takes no skills\./);
  await assert.rejects(claim('overrides: design_review:skills=tdd, last_review:enabled=false'), /K-1\.md: overrides entry 1: This step's launch takes no skills\./);
  // One that only the refused override made up for: the Task turns both reviewers off and gives the last review a skill, or turns it on.
  await file();
  await faulted('overrides: claude_review:enabled=false, codex_gate:enabled=false, last_review:skills=tdd', /K-1\.md: overrides: Every route to a delivery step must run a review; one does not\./);
  await file('{skills: [tdd], enabled: false}');
  await assert.rejects(claim('overrides: claude_review:enabled=false, codex_gate:enabled=false, last_review:enabled=true'), /K-1\.md: overrides: Every route to a delivery step must run a review; one does not\./);
  // What only the refused override brings is not another fault: a skill not installed, or the files' one review taken away.
  await refused('overrides: last_review:skills=ghost', SKILLS);
  await refused('overrides: last_review:skills=ghost', SKILLS, true);
  await file('{skills: [tdd]}\n  claude_review: {enabled: false}\n  codex_gate: {enabled: false}');
  await refused('overrides: last_review:skills=[]', SKILLS);
  await refused('overrides: last_review:skills=[]', SKILLS, true);
  await refused('overrides: last_review:enabled=false', ENABLED);
  // Before the routing's refusal, which a workflow claim's other changes get once it is gone.
  await refused('overrides: simplify:enabled=false, last_review:skills=[]', SKILLS, true);

  // A workflow claim: the skills by this check; enabled alone by the routing.
  await file('{skills: [tdd]}');
  const refs = [];
  for (const ticket of ['K-2', 'K-3']) {
    const job = { ...canary(ticket, 0), workspace: ws };
    await jobs.write(job);
    refs.push(canaryReference(job));
  }
  await activate(ws, refs, 'cli', { root, configRoot });
  for (const line of [...lists, 'overrides: last_review:enabled=false, last_review:skills=tdd']) {
    await refused(line, SKILLS);
  }
  await assert.rejects(claim('overrides: nowhere:model=opus, last_review:skills=[]'), /K-1\.md: overrides entry 1: Unknown step\./);
  assert.deepEqual(await claim('overrides: simplify:skills=tdd'), { engine: 'workflow' });
  await assert.rejects(claim('overrides: last_review:enabled=false'), (error: unknown) => {
    codeOf('workflow_routing_variant')(error);
    assert.match((error as FactoryError).message, /^A workflow claim runs the workspace's routing; the Task changes last_review:enabled /);
    return true;
  });
});

test('the snapshot judges a Task\'s last_review overrides, and on a workflow claim its routing, on the files it freezes: a file changed after the claim\'s check never lets the Task decide', async () => {
  const { root, configRoot } = await site('last-review-frozen');
  const workspace: Workspace = { name: 'app', readCheckout: root, workCheckout: root };
  const plain = task('K-1', 'Claim me');
  const file = async (steps?: string): Promise<void> => {
    await mkdir(join(configRoot, 'workflows'), { recursive: true });
    await writeFile(join(configRoot, 'workflows', 'app.yaml'), `schema_version: 1\nextends: classic\n${steps === undefined ? '' : `steps:\n  ${steps}\n`}`);
  };
  // A claim as Start makes it, the file written anew between the check and the snapshot.
  const claim = async (overrides: string, before: string | undefined, after: string | undefined, canaryClaim = false): Promise<WorkflowSnapshotV1['workflow']> => {
    const content = plain.replace('---\n', `---\noverrides: ${overrides}\n`);
    await file(before);
    return withClaimEngine({ root, workspace: 'app', canary: canaryClaim, content, configRoot }, async ({ engine }) => {
      await file(after);
      const bytes = await prepareWorkflowSnapshot(workspace, BASE, content, undefined, configRoot, { members: () => skillMembers(), workflow: engine === 'workflow' });
      return parseSnapshot(bytes, engine).payload.workflow;
    });
  };
  const LIST = 'last_review: {skills: [tdd]}';
  const OFF = 'last_review: {enabled: false}';
  const OFF_LIST = 'last_review: {skills: [tdd], enabled: false}';
  const refusals: Array<[overrides: string, before: string | undefined, after: string | undefined, keys: string, canary?: boolean]> = [
    ['last_review:enabled=false', undefined, LIST, 'last_review:enabled'],
    ['last_review:enabled=true', undefined, OFF_LIST, 'last_review:enabled'],
    ['last_review:enabled=true', LIST, OFF_LIST, 'last_review:enabled'],
    // A file with a fault, mended before the snapshot reads it.
    ['last_review:skills=[]', 'last_review: {skills: [ghost]}', LIST, 'last_review:skills'],
    ['last_review:skills=[], last_review:enabled=false', 'last_review: {colour: red}', LIST, 'last_review:skills, last_review:enabled'],
    ['last_review:skills=tdd', 'implement: {skills: [ghost]}', undefined, 'last_review:skills', true],
    ['last_review:skills=[], simplify:enabled=true', LIST, 'simplify: {enabled: false}', 'last_review:skills', true],
  ];
  for (const [overrides, before, after, keys, canaryClaim] of refusals) {
    const name = `${overrides}: ${before} -> ${after}`;
    await assert.rejects(claim(overrides, before, after, canaryClaim), (error: unknown) => {
      codeOf('workflow_routing_variant')(error);
      assert.equal((error as FactoryError).message, `Only the workflow files decide whether the last review runs; remove ${keys} from the Task's overrides.`, name);
      return true;
    }, name);
  }
  // A workflow claim's routing, each override the files' own value at the check.
  const variants: Array<[overrides: string, before: string | undefined, after: string | undefined, keys: string]> = [
    ['last_review:enabled=false', OFF, LIST, 'last_review:enabled'],
    ['last_review:enabled=false', OFF, undefined, 'last_review:enabled'],
    ['simplify:enabled=true', undefined, 'simplify: {enabled: false}', 'simplify:enabled'],
    ['implement:model=opus, simplify:enabled=false', 'simplify: {enabled: false}', undefined, 'simplify:enabled'],
  ];
  for (const [overrides, before, after, keys] of variants) {
    const name = `${overrides}: ${before} -> ${after}`;
    await assert.rejects(claim(overrides, before, after, true), (error: unknown) => {
      codeOf('workflow_routing_variant')(error);
      assert.equal((error as FactoryError).message, `A workflow claim runs the workspace's routing; the Task changes ${keys} (only model, effort and skills overrides are allowed).`, name);
      return true;
    }, name);
    // The files unchanged: the claim's.
    await claim(overrides, before, before, true);
  }
  // A classic claim takes no routing check.
  await claim('simplify:enabled=true', undefined, 'simplify: {enabled: false}');
  // The files alone decide where the Task's value is theirs, and what the classic engine never reads stays allowed.
  const { implementer, claude_review, codex_gate } = DEFAULT_ROLES;
  const factory = { implement: implementer, fix: implementer, mr_text: implementer, claude_review, codex_gate };
  assert.deepEqual(stepLists(await claim('last_review:enabled=true', undefined, LIST)), { ...factory, last_review: ['tdd'] });
  assert.deepEqual(stepLists(await claim('last_review:enabled=false', OFF, OFF_LIST)), { ...factory, last_review: [] });
  assert.deepEqual(stepLists(await claim('last_review:enabled=false', undefined, undefined)), factory);
  assert.deepEqual(stepLists(await claim('simplify:skills=tdd, last_review:effort=high', undefined, LIST, true)), { ...factory, simplify: ['tdd'], last_review: ['tdd'] });
});

test('a Start with a forbidden last-review override and another fault (a skill nobody installed, a route without a review, an unknown step): that fault\'s own refusal first, then, once it is mended, the override\'s; nothing is created', TIMEOUT, async () => {
  const current = await world('last-review-fault');
  try {
    const put = (ticket: string, overrides: string) => writeTask({ name: 'app', readCheckout: current.repo, workCheckout: current.repo }, ticket, task(ticket, 'Two faults').replace('---\n', `---\noverrides: ${overrides}\n`), current.jobs);
    await put('F-1', 'last_review:skills=[]');
    await put('F-2', 'nowhere:model=opus, last_review:skills=[]');
    const path = join(current.env.config, 'workflows', 'app.yaml');
    await mkdir(join(current.env.config, 'workflows'), { recursive: true });
    const file = (steps: string): Promise<void> => writeFile(path, `schema_version: 1\nextends: classic\nsteps: {${steps}}\n`);
    for (const canaryClaim of [false, true]) {
      const invalid = (ticket: string, message: RegExp): Promise<void> => assert.rejects(current.execution.start('app', ticket, { canary: canaryClaim }), (error: unknown) => {
        codeOf('invalid_content')(error);
        assert.match((error as FactoryError).message, message);
        return true;
      });
      await file('implement: {skills: [ghost]}');
      await invalid('F-1', /^workflows\/app\.yaml:\d+:\d+: steps\.implement\.skills\S*: Skill 1 is not installed/);
      await file('claude_review: {enabled: false}, codex_gate: {enabled: false}');
      await invalid('F-1', /^workflows\/app\.yaml: \(root\): Every route to a delivery step must run a review; one does not\.$/);
      await file('implement: {skills: [tdd]}');
      await invalid('F-2', /^\.software-factory\/F-2\.md: overrides entry 1: Unknown step\.$/);
      await assert.rejects(current.execution.start('app', 'F-1', { canary: canaryClaim }), codeOf('workflow_routing_variant'));
    }
    assert.deepEqual([await current.jobs.read('app', 'F-1'), await current.jobs.read('app', 'F-2')], [undefined, undefined]);
  } finally {
    await shutdown(current);
  }
});

test('the workflow-engine socket command: only classic or workflow; classic without canaries, --yes or a digest; workflow with a well-formed --inspection-sha256; a wrong command line is a UsageError (bad_request)', () => {
  const ref = 'C-1@2026-12-12T10:00:00.000Z';
  const digest = '0123456789abcdef'.repeat(4);
  const checked = checkArgs(COMMANDS.workflowEngine, ['app', 'workflow', ref, 'C-2@2026-12-12T10:00:00.000Z', '--yes', '--inspection-sha256', digest]);
  assert.deepEqual([checked.args, checked.flags['inspection-sha256'], checked.flags.yes], [['app', 'workflow', ref, 'C-2@2026-12-12T10:00:00.000Z'], digest, true]);
  assert.deepEqual(checkArgs(COMMANDS.workflowEngine, ['app', 'classic']).args, ['app', 'classic']);
  for (const argv of [
    ['app', 'other', ref, '--yes', '--inspection-sha256', digest], ['app'], ['app', 'classic', ref], ['app', 'classic', '--yes'], ['app', 'workflow', '--now'],
    ['app', 'classic', '--inspection-sha256', digest], ['app', 'workflow', ref, '--yes'], ['app', 'workflow', ref, '--yes', '--inspection-sha256', digest.toUpperCase()],
    ['app', 'workflow', ref, '--yes', '--inspection-sha256', digest.slice(1)], ['app', 'workflow', ref, '--yes', '--inspection-sha256', `${digest}0`], ['app', 'workflow', ref, '--yes', '--inspection-sha256', ''],
    ['app', 'workflow', ref, '--yes', '--inspection-sha256', `${digest}\n`], ['app', 'workflow', ref, '--yes', '--inspection-sha256', `${digest}\r\n`],
  ]) {
    assert.throws(() => checkArgs(COMMANDS.workflowEngine, argv), (error: unknown) => error instanceof UsageError && error.code === 'bad_request', JSON.stringify(argv));
  }
});

test('the frozen claim: the selector reads job.engine with a classic default, a pinned run is classic, and a write of the same run without engine or canary_revision keeps them; a new run does not', async () => {
  const root = await tempDir('frozen');
  const jobs = new JobStore(root);
  assert.equal(jobEngine(record('F-1')), 'classic');
  assert.equal(jobEngine(record('F-1', { engine: 'classic' })), 'classic');
  assert.equal(jobEngine(record('F-1', { engine: 'workflow' })), 'workflow');
  assert.equal(runEngine(jobEngine, record('F-1', { engine: 'workflow', workflow_superseded: 'delivery' })), 'classic');
  const claimed = canary('F-1', 3);
  await jobs.write(claimed);
  const { engine: _engine, canary_revision: _revision, ...without } = claimed;
  await jobs.write({ ...without, state: 'handed_over' });
  assert.deepEqual([(await jobs.read('app', 'F-1'))!.engine, (await jobs.read('app', 'F-1'))!.canary_revision], ['workflow', 3]);
  await jobs.write({ ...without, created_at: '2026-12-12T12:00:00.000Z' });
  assert.deepEqual([(await jobs.read('app', 'F-1'))!.engine, (await jobs.read('app', 'F-1'))!.canary_revision], [undefined, undefined]);
  // A strict job schema refuses another engine or a negative revision.
  await assert.rejects(jobs.write({ ...claimed, engine: 'other' as never }));
  await assert.rejects(jobs.write({ ...claimed, canary_revision: -1 }));
});

test('Accept is hidden on a workflow job\'s tests_unavailable and e2e_unavailable rows (its frozen engine), and stays on a classic one\'s', () => {
  for (const code of ['tests_unavailable', 'e2e_unavailable']) {
    // Without the Claude review, Accept needs no clean verdict.
    const stopped = record('A-1', { state: 'needs_human', claude_review: false, error: { code, message: 'The command could not run.' } });
    const labels = (job: Job): string[] => stopAnswers(job, { ledger: [], review: undefined }).map((answer) => answer.label);
    assert.ok(labels(stopped).some((label) => /^Accept/.test(label)), code);
    assert.ok(!labels({ ...stopped, engine: 'workflow' }).some((label) => /^Accept/.test(label)), code);
    // A run pinned to classic offers it again.
    assert.ok(labels({ ...stopped, engine: 'workflow', workflow_superseded: 'delivery' }).some((label) => /^Accept/.test(label)), code);
  }
});

// The job's folder with the classic template frozen as its snapshot.
async function frozen(jobs: JobStore, ticket: string): Promise<void> {
  const workflow = (await loadWorkflow('app', await tempDir('config'))).workflow;
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: workflow.id, workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: { tests: null, e2e: null } };
  await writeWorkflowSnapshot(jobs.dir('app', ticket), Buffer.from(JSON.stringify({ digest: workflowSnapshotDigest(payload), payload })));
}

test('readyStep: a hand-over whose gate does not go (its recovery data no longer matches) keeps the classic outcome through the real Core.transition: handed_over, nothing pinned', async () => {
  const root = await tempDir('handover');
  const repo = join(root, 'repo');
  const git = (...args: string[]): string => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' }).trim();
  await mkdir(repo);
  git('init', '-q', '-b', 'main');
  await writeFile(join(repo, 'README.md'), 'hello\n');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  const target = git('rev-parse', 'HEAD');
  git('checkout', '-q', '-b', 'H-1-x');
  await writeFile(join(repo, 'a.txt'), 'a\n');
  git('add', '.');
  git('commit', '-q', '-m', 'feat(H-1): Hand it over');
  git('checkout', '-q', 'main');
  const workspace = { name: 'app', readCheckout: repo, workCheckout: repo, handoff: 'checkout' } as Workspace;
  const config = { stateDir: root, review: true, gate: { on: false }, handoff: 'checkout', sensitivePaths: [] } as unknown as Config;
  const workflowAll: EngineSelector = () => 'workflow';
  const changes: string[] = [];
  const core = new Core(config, async () => workspace, (job, from) => void changes.push(`${from}>${job.state}`), '', { runner: { workspace: 'app', ticket: 'H-1' }, engine: workflowAll });
  const preparing = record('H-1', { state: 'preparing_mr', iteration: 1, branch: 'H-1-x', worktree: repo, base_commit: target, target_commit: target, engine: 'workflow' });
  await core.jobs.write(preparing);
  await frozen(core.jobs, 'H-1');
  const dir = core.jobs.dir('app', 'H-1');
  const held = await tryLock(lockPath(dir));
  assert.ok('held' in held);
  try {
    const store = await checkpointStore({ store: core, locks: core, settings: core }, preparing);
    const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
    const position = { stepId: 'commit', attempt: null, iterations: 0, edgeUses: {} };
    await store.initialize(position, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: {} });
    const begun = await store.beginAttempt(position, '2026-12-12T11:00:00.000Z', []);
    const commit = begun.position.attempt!;
    assert.ok((await recordDeliveryResult(dir, deliveryResult('commit', 1, { status: 'pass', reason: null }, { startedAt: begun.attempts[commit]!.startedAt, endedAt: '2026-12-12T11:00:01.000Z' }, commit))) !== undefined);
    const handover = { branch: 'H-1-x', saved: target, base: target, previous: { branch: 'main' }, untracked: [], template: null, cleanup: null, at: '2026-12-12T11:00:02.000Z', checked_at: null, step: null };
    await readyStep({
      store: core, sessions: core, settings: core, lastFiles: async () => [], steps: core.steps,
      // The hand-over succeeds; meanwhile the checkpoint stops matching (unreadable), so its gate does not go.
      handOver: async (ready) => {
        const handed = { ...ready, handover } as Job;
        await core.jobs.write(handed);
        await writeFile(join(dir, CHECKPOINT_FILE), 'not a checkpoint');
        return { ok: true, job: handed };
      },
    }, preparing, repo, workspace, 'feat(H-1): Hand it over\n\nThe change.\n');
    const done = (await core.jobs.read('app', 'H-1'))!;
    assert.deepEqual([done.state, done.workflow_superseded, done.engine, done.handover], ['handed_over', undefined, 'workflow', handover]);
    assert.equal(changes.at(-1), 'preparing_mr>handed_over');
  } finally {
    await held.held.release();
  }
});

// ------------------------------------------------------------------ a real Execution

interface World {
  env: Awaited<ReturnType<typeof newEnv>>;
  repo: string;
  execution: Execution;
  jobs: JobStore;
}

const BASE: Config = {
  stateDir: '', checkAfterStartMin: 15, checkAfterFixMin: 5, maxTurns: 10, turnLimitContinues: 1, maxIterations: 5, quickFixMaxLines: 30, quickFixMaxFiles: 2, claudePath: FAKE,
  sandbox: undefined, model: undefined, worktreeRoot: '', maxJobs: 3, sensitivePaths: [],
  review: false, reviewModel: undefined, reviewMaxTurns: 60, simplify: false, taskCheckMaxTurns: 30, taskCheckAuto: false, taskCheckParallel: 1, rulesMaxBytes: 49152,
  gate: { on: false, reason: 'SF_GATE=off' }, codexModel: undefined, gateMaxRounds: 3, gateMaxTokens: 5_000_000, gateTimeoutMs: 900_000, gateLevel: 'auto', gateFullPaths: [],
  forge: { githubToken: undefined, githubApi: 'https://api.github.com', gitlabToken: undefined, gitlabUrl: undefined }, handoff: 'off', smokeProbeAllow: undefined,
};

async function world(name: string, workspace = 'app'): Promise<World> {
  const env = await newEnv(name);
  const repo = await newRepo(env, `${name}-repo`, false);
  await saveRegistry({ workspaces: { [workspace]: { read_checkout: repo, work_checkout: repo } } }, env.config);
  await script(env, [{ delayMs: 120_000 }]);
  process.env.HOME = env.home;
  process.env.SF_CONFIG_DIR = env.config;
  const config: Config = { ...BASE, stateDir: env.state, worktreeRoot: join(env.state, 'worktrees') };
  const execution = new Execution(config, (ws) => resolveWorkspace(ws, env.config), () => {}, '', { launch: runnerLauncher(processEnv(env)), maxRunning: async () => 5 });
  return { env, repo, execution, jobs: new JobStore(env.state) };
}

async function shutdown(current: World): Promise<void> {
  for (const job of await current.execution.jobs.list()) {
    if (!TERMINAL_STATES.includes(job.state)) {
      await current.execution.abort(job.workspace, job.ticket, false).catch(() => undefined);
    }
  }
}

async function putTask(current: World, workspace: string, ticket: string): Promise<void> {
  await writeTask({ name: workspace, readCheckout: current.repo, workCheckout: current.repo }, ticket, task(ticket, `Task ${ticket}`), current.jobs);
}

test('a canary Start claims workflow at the current classic revision with the snapshot before job.json; an ordinary Start takes the workspace\'s mode; a canary on a workflow workspace is refused before anything is created; an active run keeps its engine across a rollback and its Restart is classic', TIMEOUT, async () => {
  const current = await world('cutover-start', 'software-factory');
  const ws = 'software-factory';
  try {
    for (const ticket of ['S-1', 'S-2', 'S-3', 'S-4', 'S-5']) {
      await putTask(current, ws, ticket);
    }
    await current.execution.start(ws, 'S-1', { canary: true });
    const first = (await current.jobs.read(ws, 'S-1'))!;
    assert.deepEqual([first.engine, first.canary_revision], ['workflow', 0]);
    assert.ok((await lstat(join(current.jobs.dir(ws, 'S-1'), SNAPSHOT_FILE))).isFile());
    await current.execution.start(ws, 'S-2');
    const second = (await current.jobs.read(ws, 'S-2'))!;
    assert.deepEqual([second.engine, second.canary_revision], ['classic', undefined]);
    // The workspace on workflow (its settings written as a switch writes them).
    const at = '2026-12-12T10:00:00.000Z';
    await mkdir(join(current.env.state, WORKSPACE_ENGINES_DIR), { recursive: true, mode: 0o700 });
    await writeFile(join(current.env.state, WORKSPACE_ENGINES_DIR, `${ws}.json`), JSON.stringify({
      schema_version: 1, workspace: ws, mode: 'workflow', revision: 1, history: [{ mode: 'workflow', revision: 1, at, actor: 'user', via: 'cli', canaries: [`X-1@${at}`, `X-2@${at}`] }],
    }));
    await assert.rejects(current.execution.start(ws, 'S-3', { canary: true }), codeOf('workspace_not_classic'));
    assert.equal(await current.jobs.read(ws, 'S-3'), undefined);
    await assert.rejects(stat(current.jobs.dir(ws, 'S-3')));
    await current.execution.start(ws, 'S-3');
    const third = (await current.jobs.read(ws, 'S-3'))!;
    assert.deepEqual([third.engine, third.canary_revision], ['workflow', undefined]);
    await current.execution.start(ws, 'S-5');
    assert.equal((await current.jobs.read(ws, 'S-5'))!.engine, 'workflow');
    // The rollback while S-3 runs: S-3 keeps its frozen engine; a new claim is classic at once.
    await current.execution.exclusive(() => setWorkspaceEngine(ws, { mode: 'classic' }, 'cli', { root: current.env.state, configRoot: current.env.config }));
    assert.equal(jobEngine((await current.jobs.read(ws, 'S-3'))!), 'workflow');
    await current.execution.start(ws, 'S-4');
    assert.equal((await current.jobs.read(ws, 'S-4'))!.engine, 'classic');
    // S-3 stopped by the user and restarted: on classic.
    await current.execution.abort(ws, 'S-3', false);
    await current.execution.restart(ws, 'S-3');
    const restarted = (await current.jobs.read(ws, 'S-3'))!;
    assert.notEqual(restarted.created_at, third.created_at);
    assert.deepEqual([restarted.engine, restarted.canary_revision], ['classic', undefined]);
    // S-5 stopped, Reset (its branch deleted by hand: Reset keeps it) and Started again: on classic too.
    const fifth = (await current.jobs.read(ws, 'S-5'))!;
    await current.execution.abort(ws, 'S-5', false);
    await current.execution.reset(ws, 'S-5');
    execFileSync('git', ['-C', current.repo, 'branch', '-D', fifth.branch], { stdio: 'ignore' });
    await current.execution.start(ws, 'S-5');
    assert.equal((await current.jobs.read(ws, 'S-5'))!.engine, 'classic');
  } finally {
    await shutdown(current);
  }
});

// ------------------------------------------------------------------ the CLI

test('sf workflow engine offline: the inspection prints workspace, mode, revision and each canary; wrong syntax exits 2; a switch to workflow needs sf serve; the rollback runs standalone, a repeat writes nothing; the update marker and a newer state refuse it', TIMEOUT, async () => {
  const env = await newEnv('cutover-cli');
  const repo = await newRepo(env, 'cutover-cli-repo', false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo } } }, env.config);
  const jobs = new JobStore(env.state);
  await jobs.write(canary('C-1'));
  const shown = await runCli(env, ['workflow', 'engine', 'app', '--canary', 'C-1', '--canary', 'C-9']);
  assert.equal(shown.code, 0, shown.stderr);
  assert.match(shown.stdout, /^workspace: app\nmode: classic\nrevision: 0\nfirst activation: none\n/);
  assert.match(shown.stdout, /canary C-1: C-1@2026-12-12T10:00:00\.000Z {2}ready_for_human_review {2}eligible {2}review Fix: unavailable {2}outcomes: none\n/);
  assert.match(shown.stdout, /canary C-9: no job {2}not eligible \(there is no job of the ticket\) {2}review Fix: unavailable {2}outcomes: none\n/);
  assert.match(shown.stdout, /gap: 1 of the selected runs can be canaries/);
  assert.doesNotMatch(shown.stdout, /inspection_sha256/);
  // Two runs that can both switch: their attempts' outcomes and the digest, the inspection's own.
  await jobs.write(canary('C-2'));
  const attempt = await writeResult(join(jobs.dir('app', 'C-2'), 'tests-1.json'), '2026-12-12T10:05:00.000Z', (id) => commandResult(
    'tests', 1, { status: 'pass', reason: null, classicReason: null, reusedFrom: null }, { evidence: [], omissions: [] }, { startedAt: '2026-12-12T10:05:00.000Z', endedAt: '2026-12-12T10:06:00.000Z' }, undefined, id,
  ));
  const id = /result-(.+)\.json$/.exec(attempt)![1]!;
  const pair = await runCli(env, ['workflow', 'engine', 'app', '--canary', 'C-2', '--canary', 'C-1']);
  assert.equal(pair.code, 0, pair.stderr);
  assert.match(pair.stdout, new RegExp(`canary C-2: C-2@2026-12-12T10:00:00\\.000Z {2}ready_for_human_review {2}eligible {2}review Fix: unavailable {2}outcomes: tests#${id}=pass\\n`));
  const digest = (await inspectWorkspaceEngine('app', ['C-1', 'C-2'], { root: env.state, configRoot: env.config })).inspection_sha256;
  assert.match(digest ?? '', /^[0-9a-f]{64}$/);
  assert.ok(pair.stdout.endsWith(`gap: The evidence of a review Fix is unavailable for C-2, C-1.\ninspection_sha256: ${digest}\n`), pair.stdout);
  const ref = (ticket: string): string => `${ticket}@2026-12-12T10:00:00.000Z`;
  for (const args of [['engine'], ['engine', 'app', 'other'], ['engine', 'app', 'classic', '--yes'], ['engine', 'app', 'classic', '--canary', 'C-1'], ['engine', 'app', 'workflow', '--canary', 'C-1@2026-12-12T10:00:00.000Z'],
    ['engine', 'app', 'workflow', '--yes', '--canary', 'C-1'], ['engine', 'app', '--yes'], ['engine', '../app'], ['engine', 'app', '--bogus'],
    // The digest: required by a switch to workflow and well-formed there; no other form takes one.
    ['engine', 'app', 'workflow', '--yes', '--canary', ref('C-1'), '--canary', ref('C-2')], ['engine', 'app', 'workflow', '--yes', '--inspection-sha256', digest!.toUpperCase(), '--canary', ref('C-1'), '--canary', ref('C-2')],
    ['engine', 'app', 'workflow', '--yes', '--inspection-sha256', digest!.slice(2), '--canary', ref('C-1'), '--canary', ref('C-2')], ['engine', 'app', 'workflow', '--yes', '--inspection-sha256', '', '--canary', ref('C-1'), '--canary', ref('C-2')],
    ['engine', 'app', 'workflow', '--yes', '--inspection-sha256', `${digest!}\n`, '--canary', ref('C-1'), '--canary', ref('C-2')],
    ['engine', 'app', 'workflow', '--yes', '--inspection-sha256', `${digest!}\r\n`, '--canary', ref('C-1'), '--canary', ref('C-2')],
    ['engine', 'app', '--inspection-sha256', digest!, '--canary', 'C-1'], ['engine', 'app', 'classic', '--inspection-sha256', digest!]]) {
    const refused = await runCli(env, ['workflow', ...args]);
    assert.equal(refused.code, 2, `${JSON.stringify(args)}: ${refused.stderr}`);
  }
  const unregistered = await runCli(env, ['workflow', 'engine', 'web']);
  assert.deepEqual([unregistered.code, unregistered.stderr.trim()], [1, 'sf: workspace_not_found: workspace "web" is not registered.']);
  const offline = await runCli(env, ['workflow', 'engine', 'app', 'workflow', '--yes', '--inspection-sha256', digest!, '--canary', ref('C-1'), '--canary', ref('C-2')]);
  assert.deepEqual([offline.code, offline.stderr.trim()], [1, 'sf: serve_not_running: sf serve is not running.']);
  // The standalone rollback of a workflow workspace.
  const at = '2026-12-12T10:00:00.000Z';
  await mkdir(join(env.state, WORKSPACE_ENGINES_DIR), { recursive: true, mode: 0o700 });
  const settingsPath = join(env.state, WORKSPACE_ENGINES_DIR, 'app.json');
  await writeFile(settingsPath, JSON.stringify({ schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1, history: [{ mode: 'workflow', revision: 1, at, actor: 'user', via: 'cli', canaries: [`X-1@${at}`, `X-2@${at}`] }] }));
  await chmod(settingsPath, 0o600);
  await writeFile(markerPath(env.state), '{}');
  const updating = await runCli(env, ['workflow', 'engine', 'app', 'classic']);
  assert.equal(updating.code, 1);
  assert.match(updating.stderr, /^sf: update_in_progress: /);
  await rm(markerPath(env.state));
  await writeFile(join(env.state, STATE_VERSION_FILE), `${STATE_VERSION + 1}\n`);
  const newer = await runCli(env, ['workflow', 'engine', 'app', 'classic']);
  assert.equal(newer.code, 1);
  assert.match(newer.stderr, /^sf: state_too_new: the state was written by a newer factory/);
  assert.equal((await readEngineSettings('app', env.state)).mode, 'workflow');
  await writeFile(join(env.state, STATE_VERSION_FILE), `${STATE_VERSION}\n`);
  const rolledBack = await runCli(env, ['workflow', 'engine', 'app', 'classic']);
  assert.deepEqual([rolledBack.code, rolledBack.stdout], [0, 'workspace: app\nmode: classic\nrevision: 2\n'], rolledBack.stderr);
  const again = await runCli(env, ['workflow', 'engine', 'app', 'classic']);
  assert.deepEqual([again.code, again.stdout], [0, 'workspace: app\nmode: classic\nrevision: 2\nThe workspace runs the classic engine already; nothing was written.\n']);
  const history = (await readEngineSettings('app', env.state)).history;
  assert.deepEqual(history.map((entry) => [entry.mode, entry.revision, entry.via]), [['workflow', 1, 'cli'], ['classic', 2, 'cli']]);
  // Corrupt settings: inspection and rollback refuse them.
  await writeFile(settingsPath, '{"mode":"workflow"}');
  const corrupt = await runCli(env, ['workflow', 'engine', 'app']);
  assert.equal(corrupt.code, 1);
  assert.match(corrupt.stderr, /^sf: engine_settings_invalid: /);
});

test('sf workflow engine through sf serve: the switch with --yes, two exact canaries and the digest their preview printed, forwarded and compared; a stale reference and another digest refused with their codes; the rollback', TIMEOUT, async () => {
  const env = await newEnv('cutover-serve');
  const repo = await newRepo(env, 'cutover-serve-repo', false);
  await saveRegistry({ workspaces: { 'software-factory': { read_checkout: repo, work_checkout: repo } } }, env.config);
  const jobs = new JobStore(env.state);
  const refs = [];
  for (const ticket of ['V-1', 'V-2']) {
    const job = { ...canary(ticket, 0), workspace: 'software-factory' };
    await jobs.write(job);
    refs.push(canaryReference(job));
  }
  const served = await serve(env);
  try {
    const preview = await runCli(env, ['workflow', 'engine', 'software-factory', '--canary', 'V-1', '--canary', 'V-2']);
    const digest = /^inspection_sha256: ([0-9a-f]{64})$/m.exec(preview.stdout)?.[1];
    assert.ok(digest !== undefined, preview.stdout);
    const stale = await runCli(env, ['workflow', 'engine', 'software-factory', 'workflow', '--yes', '--inspection-sha256', digest, '--canary', refs[0]!, '--canary', 'V-2@2026-12-12T09:00:00.000Z']);
    assert.equal(stale.code, 1);
    assert.match(stale.stderr, /^sf: canary_not_eligible: V-2@2026-12-12T09:00:00\.000Z: the ticket's job is now V-2@2026-12-12T10:00:00\.000Z/);
    const other = await runCli(env, ['workflow', 'engine', 'software-factory', 'workflow', '--yes', '--inspection-sha256', ANY_DIGEST, '--canary', refs[0]!, '--canary', refs[1]!]);
    assert.equal(other.code, 1);
    assert.match(other.stderr, /^sf: canary_inspection_changed: /);
    assert.equal((await readEngineSettings('software-factory', env.state)).revision, 0);
    const switched = await runCli(env, ['workflow', 'engine', 'software-factory', 'workflow', '--yes', '--inspection-sha256', digest, '--canary', refs[0]!, '--canary', refs[1]!]);
    assert.deepEqual([switched.code, switched.stdout], [0, 'workspace: software-factory\nmode: workflow\nrevision: 1\n'], switched.stderr);
    assert.deepEqual((await readEngineSettings('software-factory', env.state)).history[0]!.canaries, refs);
    const back = await runCli(env, ['workflow', 'engine', 'software-factory', 'classic']);
    assert.deepEqual([back.code, back.stdout], [0, 'workspace: software-factory\nmode: classic\nrevision: 2\n'], back.stderr);
  } finally {
    await stop(served);
  }
});

// ------------------------------------------------------------------ the classic engine's proof

// The classic proof (src/classic-proof.ts): <stateDir>/classic-proof.json read strictly (a link, a
// folder, a file that is not JSON or not a proof is unusable), written under its own lock and only
// with a newer proof, the newest kept under concurrent writers; sf smoke's write refused on a state
// written by a newer factory; and Core.transition's record of a classic job made ready.
const atTime = (iso: string): Date => new Date(iso);
const proofAt = async (dir: string): Promise<string | undefined> => {
  const read = await readClassicProof(dir);
  return read.kind === 'proof' ? read.proof.completed_at : undefined;
};

test('the classic proof: absent without a file; a recorded proof reads back exactly, in a 0600 file, the lock released', async () => {
  const dir = await tempDir('proof');
  assert.deepEqual(await readClassicProof(dir), { kind: 'absent' });
  assert.equal(await recordClassicProof(dir, { completedAt: atTime('2026-12-13T10:00:00.000Z'), source: 'smoke' }), 'written');
  assert.deepEqual(await readClassicProof(dir), { kind: 'proof', proof: { schema_version: 1, completed_at: '2026-12-13T10:00:00.000Z', source: 'smoke' } });
  assert.equal((await stat(join(dir, CLASSIC_PROOF_FILE))).mode & 0o777, 0o600);
  assert.deepEqual((await readdir(dir)).sort(), [CLASSIC_PROOF_FILE]);
  await recordClassicProof(dir, { completedAt: atTime('2026-12-13T11:00:00.000Z'), source: 'job', job: 'app/T-1' });
  assert.deepEqual(await readClassicProof(dir), { kind: 'proof', proof: { schema_version: 1, completed_at: '2026-12-13T11:00:00.000Z', source: 'job', job: 'app/T-1' } });
});

test('the classic proof: only a newer proof replaces the recorded one; an older or equally old one is kept out', async () => {
  const dir = await tempDir('proof-newer');
  await recordClassicProof(dir, { completedAt: atTime('2026-12-13T10:00:00.000Z'), source: 'job', job: 'app/T-1' });
  assert.equal(await recordClassicProof(dir, { completedAt: atTime('2026-12-13T09:59:59.999Z'), source: 'smoke' }), 'kept');
  assert.equal(await recordClassicProof(dir, { completedAt: atTime('2026-12-13T10:00:00.000Z'), source: 'smoke' }), 'kept');
  assert.deepEqual(await readClassicProof(dir), { kind: 'proof', proof: { schema_version: 1, completed_at: '2026-12-13T10:00:00.000Z', source: 'job', job: 'app/T-1' } });
  assert.equal(await recordClassicProof(dir, { completedAt: atTime('2026-12-13T10:00:00.001Z'), source: 'smoke' }), 'written');
  assert.equal(await proofAt(dir), '2026-12-13T10:00:00.001Z');
});

test('the classic proof: concurrent writers in any order leave the newest proof, never an older one or a torn file', async () => {
  const dir = await tempDir('proof-concurrent');
  const times = Array.from({ length: 24 }, (_, index) => new Date(Date.UTC(2026, 11, 13, 10, 0, 0, index * 7 % 24)));
  // Interleaved: the newest starts in the middle, older ones start after it.
  const outcomes = await Promise.all(times.map((time, index) => recordClassicProof(dir, { completedAt: time, source: index % 2 === 0 ? 'smoke' : 'job', ...(index % 2 === 0 ? {} : { job: `app/T-${index}` }) })));
  assert.ok(outcomes.includes('written') && outcomes.includes('kept'));
  const newest = new Date(Math.max(...times.map((time) => time.getTime()))).toISOString();
  assert.equal(await proofAt(dir), newest);
  assert.deepEqual((await readdir(dir)).sort(), [CLASSIC_PROOF_FILE], 'no temp file or lock left');
});

test('the classic proof: a link or a folder at its path is unusable to read and refused to write (classic_proof_unsafe), left as it is', async () => {
  const dir = await tempDir('proof-link');
  const target = join(dir, 'elsewhere.json');
  await writeFile(target, JSON.stringify({ schema_version: 1, completed_at: '2026-12-13T10:00:00.000Z', source: 'smoke' }));
  await symlink(target, join(dir, CLASSIC_PROOF_FILE));
  assert.deepEqual(await readClassicProof(dir), { kind: 'unusable', reason: 'the proof file is a symbolic link' });
  await assert.rejects(recordClassicProof(dir, { completedAt: atTime('2026-12-14T10:00:00.000Z'), source: 'smoke' }), codeOf('classic_proof_unsafe'));
  assert.ok((await lstat(join(dir, CLASSIC_PROOF_FILE))).isSymbolicLink());
  assert.match(await readFile(target, 'utf8'), /2026-12-13T10/);
  const other = await tempDir('proof-folder');
  await mkdir(join(other, CLASSIC_PROOF_FILE));
  assert.deepEqual(await readClassicProof(other), { kind: 'unusable', reason: 'the proof file is not a regular file' });
  await assert.rejects(recordClassicProof(other, { completedAt: atTime('2026-12-14T10:00:00.000Z'), source: 'smoke' }), codeOf('classic_proof_unsafe'));
});

test('the classic proof: a file that is not JSON, not a proof, with extra keys, a non-UTC time or a job on a smoke proof is unusable; a write replaces it', async () => {
  const dir = await tempDir('proof-unusable');
  const path = join(dir, CLASSIC_PROOF_FILE);
  const unusable = async (text: string, reason: string): Promise<void> => {
    await writeFile(path, text);
    assert.deepEqual(await readClassicProof(dir), { kind: 'unusable', reason }, text);
  };
  await unusable('{', 'the proof file is not JSON');
  await unusable('[]', 'the proof file is not a classic proof');
  await unusable(JSON.stringify({ schema_version: 1, completed_at: '2026-12-13T10:00:00.000Z', source: 'smoke', extra: true }), 'the proof file is not a classic proof');
  await unusable(JSON.stringify({ schema_version: 2, completed_at: '2026-12-13T10:00:00.000Z', source: 'smoke' }), 'the proof file is not a classic proof');
  await unusable(JSON.stringify({ schema_version: 1, completed_at: '2026-12-13T10:00:00+02:00', source: 'smoke' }), 'the proof file is not a classic proof');
  await unusable(JSON.stringify({ schema_version: 1, completed_at: '2026-12-13T10:00:00.000Z', source: 'smoke', job: 'app/T-1' }), 'the proof file is not a classic proof');
  await unusable(JSON.stringify({ schema_version: 1, completed_at: '2026-12-13T10:00:00.000Z', source: 'job' }), 'the proof file is not a classic proof');
  assert.equal(await recordClassicProof(dir, { completedAt: atTime('2020-01-01T00:00:00.000Z'), source: 'smoke' }), 'written', 'an unusable file holds no proof to keep');
  assert.equal(await proofAt(dir), '2020-01-01T00:00:00.000Z');
  await assert.rejects(recordClassicProof(dir, { completedAt: atTime('2026-12-13T10:00:00.000Z'), source: 'job' }), codeOf('invalid_argument'));
});

test('the classic proof: sf smoke\'s write checks the state version first; a state written by a newer factory is refused with state_too_new and gets no proof', async () => {
  const dir = await tempDir('proof-smoke');
  assert.equal(await recordSmokeProof(dir, () => atTime('2026-12-13T10:00:00.000Z')), 'classic proof recorded');
  assert.equal((await readFile(join(dir, STATE_VERSION_FILE), 'utf8')).trim(), String(STATE_VERSION));
  assert.equal(await recordSmokeProof(dir, () => atTime('2026-12-13T09:00:00.000Z')), 'classic proof kept: a newer one is recorded');
  const newer = await tempDir('proof-smoke-newer');
  await writeFile(join(newer, STATE_VERSION_FILE), `${STATE_VERSION + 1}\n`);
  assert.match(await recordSmokeProof(newer), /^classic proof not recorded: state_too_new: /);
  assert.deepEqual(await readClassicProof(newer), { kind: 'absent' });
});

// A job at MR preparation's end in a Core over a fresh state directory: classic, or frozen on the
// workflow engine (its claim's engine, or an injected selector over a snapshot).
async function readyCore(engine?: 'claim' | 'selector'): Promise<{ core: Core; job: Job; dir: string }> {
  const dir = await tempDir('proof-core');
  const config = { stateDir: dir, checkAfterStartMin: 15, checkAfterFixMin: 5, review: true, gate: { on: true } } as Config;
  const resolve = async (): Promise<Workspace> => {
    throw new Error('not resolved here');
  };
  const core = new Core(config, resolve, () => undefined, '', engine === 'selector' ? { engine: () => 'workflow' } : {});
  const job = record('T-1', { state: 'preparing_mr', ...(engine === 'claim' ? { engine: 'workflow' as const } : {}) });
  await core.jobs.write(job);
  if (engine === 'selector') {
    await writeFile(join(core.jobs.dir('app', 'T-1'), SNAPSHOT_FILE), '{}');
  }
  return { core, job, dir };
}

test('Core.transition: a classic job\'s ready into ready_for_human_review or handed_over records a job proof at its update time; other actions and states, and a workflow job, do not', async () => {
  const review = await readyCore();
  const ready = await review.core.transition(review.job, 'ready_for_human_review', 'ready');
  assert.deepEqual(await readClassicProof(review.dir), { kind: 'proof', proof: { schema_version: 1, completed_at: ready.updated_at, source: 'job', job: 'app/T-1' } });
  const handed = await readyCore();
  const over = await handed.core.transition(handed.job, 'handed_over', 'ready');
  assert.equal(await proofAt(handed.dir), over.updated_at);
  const stopped = await readyCore();
  await stopped.core.transition(stopped.job, 'needs_human', 'ready', { code: 'handover_interrupted', message: 'cut off' });
  assert.deepEqual(await readClassicProof(stopped.dir), { kind: 'absent' });
  for (const engine of ['claim', 'selector'] as const) {
    const workflow = await readyCore(engine);
    await workflow.core.transition(workflow.job, 'ready_for_human_review', 'ready');
    assert.deepEqual(await readClassicProof(workflow.dir), { kind: 'absent' }, engine);
  }
});

test('Core.transition: a proof that cannot be written is reported and leaves the job ready', async () => {
  const { core, job, dir } = await readyCore();
  await mkdir(join(dir, CLASSIC_PROOF_FILE));
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => errors.push(args.map(String).join(' '));
  let ready: Job;
  try {
    ready = await core.transition(job, 'ready_for_human_review', 'ready');
  } finally {
    console.error = original;
  }
  assert.equal(ready.state, 'ready_for_human_review');
  assert.equal((await new JobStore(dir).read('app', 'T-1'))!.state, 'ready_for_human_review');
  assert.ok(errors.some((line) => line.startsWith('app/T-1: the classic proof could not be recorded: ') && line.includes('not a regular file')), errors.join('\n'));
});

// ------------------------------------------------------------------ continuations replayed after a fault

// The fault preload (test/support/fault.ts) for the sf processes of a run, firing times times, and its
// marker; kill: the process SIGKILLed right after the matching write instead of a thrown fault.
async function faulted(writer: string, times = 1, kill = false): Promise<{ extra: Record<string, string>; mark: string }> {
  const mark = join(await mkdtemp(join(tmpdir(), 'sf-fault-')), 'fired');
  const preload = new URL('./support/fault.js', import.meta.url).href;
  return { mark, extra: { NODE_OPTIONS: `--import=${preload}`, SF_TEST_FAULT: writer, SF_TEST_FAULT_MARK: mark, SF_TEST_FAULT_TIMES: String(times), ...(kill ? { SF_TEST_FAULT_MODE: 'kill' } : {}) } };
}

const MR_TEXT = (ticket: string): string => [
  `feat(${ticket}): Greet the reader`, '',
  '## What', 'x', '## Why', 'The ticket asks for it.', '## How', 'x', '## Why the change', 'x', '## Special things to note', '- None.',
  '## Change outline', 'x', '## Testing', 'x', '## Screenshots', 'N/A', '## Checklist', '- [x] Branch name', '',
].join('\n');
const ITEM = { path: 'README.md', problem: 'It greets anyone.', expected: 'Check the reader first.', severity: 'blocker' };
const FIX = { verdict: 'fix', summary: 'Unchecked.', items: [ITEM], accepted_sensitive: [] };
const CLEAN = { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] };
const SUGGESTION = { path: 'guard.txt', what: 'The second guard.', why: 'The first one covers it.', saves_lines: 3, ledger_ids: [] };

// A workflow job stopped at simplify_offered by the real flow (sf serve, the fake Claude): implemented,
// fixed once (R1), its simplification offering one suggestion; extra turns and reviews follow it.
async function simplifyOffered(name: string, writer: string, extraTurns: unknown[], extraReviews: unknown[], times = 1, kill = false): Promise<{ env: Awaited<ReturnType<typeof newEnv>>; repo: string; jobs: JobStore; mark: string; served: Awaited<ReturnType<typeof serve>> }> {
  const { extra, mark } = await faulted(writer, times, kill);
  const env = await newEnv(name, { SF_TEST_ENGINE: 'workflow', SF_REVIEW: 'on', SF_SIMPLIFY: 'on', ...extra });
  const repo = await newRepo(env, `${name}-repo`, false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed' } } }, env.config);
  await putRepoTask(env, repo, 'K-1', 'Greet the reader');
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, text: 'Report of iteration 1' },
    { write: { 'README.md': 'hello reader\n', 'guard.txt': 'guard\nguard again\n' }, text: '| R1 | fixed | Checked now. |' },
    ...extraTurns,
    { write: { '.software-factory/K-1.mr.md': MR_TEXT('K-1') }, text: 'prepared' },
  ]);
  await reviewScript(env, [{ output: FIX }, { output: CLEAN }, { output: { summary: 'One guard too many.', suggestions: [SUGGESTION] } }, ...extraReviews]);
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  await call(served, 'start', { workspace: 'app', ticket: 'K-1' });
  await settled(jobs, 'K-1', (job) => job.state === 'needs_human' && job.error?.code === 'simplify_offered');
  return { env, repo, jobs, mark, served };
}

// Waits (polling) until the job meets the condition; fails after 60 s with the job as it is.
async function settled(jobs: JobStore, ticket: string, done: (job: Job) => boolean): Promise<Job> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const job = await jobs.read('app', ticket);
    if (job !== undefined && done(job)) {
      return job;
    }
    if (Date.now() > deadline) {
      const kinds = (await readFile(jobs.eventsPath('app', ticket), 'utf8').catch(() => '')).split('\n').filter((line) => line !== '').map((line) => {
        const event = JSON.parse(line) as { type?: string; state?: { to?: string }; reviewer?: string; error?: string };
        return event.type ?? (event.state === undefined ? '' : `>${event.state.to}`);
      }).filter((kind) => kind !== '' && kind !== 'gate_event').slice(-25);
      assert.fail(`timed out: ${JSON.stringify({ state: job?.state, error: job?.error, kinds })}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const checkpointOf = async (jobs: JobStore, ticket: string): Promise<WorkflowCheckpointV1> => JSON.parse(await readFile(join(jobs.dir('app', ticket), CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
const eventsOf = async (jobs: JobStore, ticket: string): Promise<Array<Record<string, unknown>>> =>
  (await readFile(jobs.eventsPath('app', ticket), 'utf8')).split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, unknown>);

// Whether the guard of an unreconciled continuation holds: the real job-scoped entry of the operation
// lock (Core.lockedJob, as the runner takes it for a mutation of the job; a Core in runner mode, so no
// runner is started) refuses another command (invalid_state, not carried out yet) before it runs.
async function guardHeld(env: Awaited<ReturnType<typeof newEnv>>, ticket: string): Promise<boolean> {
  const core = new Core({ stateDir: env.state } as Config, async () => {
    throw new Error('not resolved here');
  }, () => undefined, '', { engine: () => 'workflow', runner: { workspace: 'app', ticket } });
  return core.lockedJob({ workspace: 'app', ticket }, async () => false).catch((error: unknown) => {
    assert.ok(error instanceof FactoryError && error.code === 'invalid_state' && error.message.includes('not carried out yet'), String(error));
    return true;
  });
}

// The continuation the fault left unreconciled: applied, not carried out (the job at the stop it
// answers, when given), and the guard held: no other command is admitted (guarded false: a Say
// whose delivery is proved, only its record missing, guards nothing). Its key.
async function unreconciledAt(env: Awaited<ReturnType<typeof newEnv>>, jobs: JobStore, ticket: string, action: string, stop?: string, guarded = true): Promise<string> {
  const open = Object.entries((await checkpointOf(jobs, ticket)).continuations ?? {}).find(([, record]) => record.action === action && record.continued_at === null);
  assert.ok(open !== undefined, `the fault left the continuation open: ${JSON.stringify({ continuations: (await checkpointOf(jobs, ticket)).continuations, job: await jobs.read('app', ticket) })}`);
  assert.equal((await checkpointOf(jobs, ticket)).decisions.applied.includes(open[0]), true);
  if (stop !== undefined) {
    const held = (await jobs.read('app', ticket))!;
    assert.deepEqual([held.state, held.error?.code], ['needs_human', stop]);
  }
  assert.equal(await guardHeld(env, ticket), guarded, guarded ? 'no other command is admitted while the continuation is unreconciled' : 'a delivered Say guards nothing');
  return open[0];
}

// Waits (polling) until the runner sf serve started has reconciled the continuation (carried out);
// then the guard is released and the run never pinned. Fails after 60 s.
async function reconciled(env: Awaited<ReturnType<typeof newEnv>>, jobs: JobStore, ticket: string, key: string): Promise<WorkflowCheckpointV1> {
  const deadline = Date.now() + 60_000;
  let checkpoint = await checkpointOf(jobs, ticket);
  while (checkpoint.continuations?.[key]?.continued_at === null) {
    assert.ok(Date.now() < deadline, `not reconciled: ${JSON.stringify({ continuation: checkpoint.continuations?.[key], job: await jobs.read('app', ticket) })}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    checkpoint = await checkpointOf(jobs, ticket);
  }
  assert.equal(typeof checkpoint.continuations![key]!.continued_at, 'string');
  assert.equal(await guardHeld(env, ticket), false, 'reconciled, the continuation guards nothing');
  assert.deepEqual([checkpoint.superseded, (await jobs.read('app', ticket))!.workflow_superseded], [undefined, undefined]);
  return checkpoint;
}

// The first state change out of working recorded at or after the given time (the job's next state
// once the turn the time falls in ended).
const nextMove = async (jobs: JobStore, ticket: string, after: string): Promise<Record<string, unknown> | undefined> =>
  (await eventsOf(jobs, ticket)).find((event) => (event.state as { from?: string } | undefined)?.from === 'working' && typeof event.ts === 'string' && event.ts >= after);


test('the budget: the simplification pass\'s offer settles its attempt once with the pass\'s measured cost, leaving the Claude total complete', TIMEOUT, async () => {
  const { jobs, served } = await simplifyOffered('budget-simplify-cost', 'event:never_written', [], []);
  try {
    const checkpoint = JSON.parse(await readFile(join(jobs.dir('app', 'K-1'), CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
    const pass = Object.values(checkpoint.attempts).find((record) => record.stepId === 'simplify')!;
    const sidecar = JSON.parse(await readFile(join(jobs.dir('app', 'K-1'), pass.resultRef!.path), 'utf8')) as { metrics: { cost_usd: number | null } };
    assert.equal(pass.disposition, 'completed');
    assert.equal(typeof sidecar.metrics.cost_usd, 'number');
    assert.equal(checkpoint.usage.claude_usd.complete, true, JSON.stringify(checkpoint.usage));
    assert.ok(checkpoint.usage.claude_usd.total >= sidecar.metrics.cost_usd!);
  } finally {
    await stop(served);
  }
});

test('the budget: MR preparation after a Skip settles each agent step with what it measured: the MR text step with its own turn\'s record (complete exactly when that turn reported its cost)', TIMEOUT, async () => {
  const { env, jobs, served } = await simplifyOffered('budget-mr-prep', 'event:never_written', [], [{ output: CLEAN }]);
  try {
    const accepted = await runCli(env, ['accept', 'app', 'K-1']);
    assert.equal(accepted.code, 0, accepted.stderr);
    await settled(jobs, 'K-1', (job) => job.state === 'ready_for_human_review');
    const checkpoint = JSON.parse(await readFile(join(jobs.dir('app', 'K-1'), CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
    const mrText = Object.values(checkpoint.attempts).filter((record) => record.stepId === 'mr_text');
    assert.ok(mrText.length > 0 && mrText.every((record) => record.disposition === 'completed'), JSON.stringify(mrText));
    // The MR text turn's own record: a resumed session's first turn in a new runner reports no cost (src/session.ts).
    const dir = jobs.dir('app', 'K-1');
    const turns = await Promise.all((await readdir(dir)).filter((name) => name.startsWith('implementer.result-'))
      .map(async (name) => JSON.parse(await readFile(join(dir, name), 'utf8')) as { implementer: { kind: string }; metrics: { cost_usd: number | null } }));
    const mrTurn = turns.find((turn) => turn.implementer.kind === 'mr_text')!;
    // Every other Claude step measured (the turns, the reviews, the simplification pass): the total is complete exactly when the MR text turn reported its cost.
    assert.equal(checkpoint.usage.claude_usd.complete, mrTurn.metrics.cost_usd !== null, JSON.stringify([checkpoint.usage, mrTurn.metrics]));
    const measured = turns.filter((turn) => turn.implementer.kind === 'implementation').reduce((total, turn) => total + (turn.metrics.cost_usd ?? 0), 0);
    assert.ok(checkpoint.usage.claude_usd.total >= measured + (mrTurn.metrics.cost_usd ?? 0) - 1e-9);
  } finally {
    await stop(served);
  }
});

test('a Skip cut after its record, before its simplify_chosen event: at its stop no other command is admitted; the next command through sf serve starts the runner, which reconciles the Skip once (its event, its publication), and only then handles the command; never pinned', TIMEOUT, async () => {
  const { env, jobs, mark, served } = await simplifyOffered('replay-skip-event', 'event:simplify_chosen', [], [{ output: CLEAN }]);
  try {
    const accepted = await runCli(env, ['accept', 'app', 'K-1']);
    assert.notEqual(accepted.code, 0, 'the injected fault refused the Skip');
    assert.ok((await stat(mark)).isFile());
    const key = await unreconciledAt(env, jobs, 'K-1', 'skip', 'simplify_offered');
    // The same command again, through sf serve: handled once its runner reconciled the Skip, on the job
    // the Skip published (refused by its state), never by the guard.
    const again = await runCli(env, ['accept', 'app', 'K-1']);
    assert.notEqual(again.code, 0);
    assert.doesNotMatch(again.stdout + again.stderr, /not carried out yet/);
    await reconciled(env, jobs, 'K-1', key);
    const skips = (await eventsOf(jobs, 'K-1')).filter((event) => event.type === 'simplify_chosen');
    assert.deepEqual(skips.map((event) => [event.choice, event.continuation]), [['skip', key]]);
    const record = JSON.parse(await readFile(join(jobs.iterationDir('app', 'K-1', 2), 'simplify.json'), 'utf8')) as { skipped_at?: string; continuation?: string };
    assert.deepEqual([typeof record.skipped_at, record.continuation], ['string', key]);
    assert.equal((await eventsOf(jobs, 'K-1')).filter((event) => (event.state as { to?: string } | undefined)?.to === 'preparing_mr').length, 1);
    await settled(jobs, 'K-1', (job) => job.state === 'ready_for_human_review');
  } finally {
    await stop(served);
  }
});

test('a Skip cut after its event, before its publication (the job never written as preparing_mr): sf serve\'s startup recovery starts the runner, which publishes it once; the record and the event written once', TIMEOUT, async () => {
  const { env, jobs, mark, served } = await simplifyOffered('replay-skip-publish', 'write:preparing_mr', [], [{ output: CLEAN }]);
  try {
    const accepted = await runCli(env, ['accept', 'app', 'K-1']);
    assert.notEqual(accepted.code, 0, 'the injected fault refused the publication');
  } finally {
    await stop(served);
  }
  assert.ok((await stat(mark)).isFile());
  const key = await unreconciledAt(env, jobs, 'K-1', 'skip', 'simplify_offered');
  const restarted = await serve(env);
  try {
    await reconciled(env, jobs, 'K-1', key);
    await settled(jobs, 'K-1', (job) => job.state === 'ready_for_human_review');
  } finally {
    await stop(restarted);
  }
  const skips = (await eventsOf(jobs, 'K-1')).filter((event) => event.type === 'simplify_chosen');
  assert.deepEqual(skips.map((event) => event.continuation), [key]);
  const moves = (await eventsOf(jobs, 'K-1')).filter((event) => (event.state as { to?: string } | undefined)?.to === 'preparing_mr');
  assert.equal(moves.length, 1);
});

test('a Simplify cut after its Fix section was written, before fix_added (the best-effort write and the settlement\'s repair both failed): published, it stays unreconciled; the next command waits for its reconciliation, the gate barrier writes fix_added before the job\'s next state; one Fix section (one marker), one event', TIMEOUT, async () => {
  const fixTurn = { write: { 'guard.txt': 'guard\n' }, text: 'Simplified.' };
  const { env, repo, jobs, mark, served } = await simplifyOffered('replay-simplify', 'history:fix_added', [fixTurn], [{ output: CLEAN }], 2);
  let key = '';
  try {
    const simplified = await runCli(env, ['simplify', 'app', 'K-1']);
    assert.equal(simplified.code, 0, simplified.stdout + simplified.stderr);
    key = Object.entries((await checkpointOf(jobs, 'K-1')).continuations ?? {}).find(([, record]) => record.action === 'simplify')![0];
    // Another command now is handled only once the continuation is reconciled (by the gate barrier
    // or the runner's pickup before it): refused by the job's state, never by the guard.
    const other = await runCli(env, ['simplify', 'app', 'K-1']);
    assert.notEqual(other.code, 0);
    assert.doesNotMatch(other.stdout + other.stderr, /not carried out yet/);
    assert.equal(typeof (await checkpointOf(jobs, 'K-1')).continuations![key]!.continued_at, 'string', 'reconciled before the command was handled');
    await settled(jobs, 'K-1', (job) => ['ready_for_human_review', 'needs_human'].includes(job.state) && job.error?.code !== 'simplify_offered');
  } finally {
    await stop(served);
  }
  assert.equal((await readFile(mark, 'utf8')).split('\n').length - 1, 2, 'the write failed twice');
  const after = await reconciled(env, jobs, 'K-1', key);
  // Reconciled before the job's next state (the end of the Fix turn the Simplify sent).
  const published = (await eventsOf(jobs, 'K-1')).find((event) => event.type === 'simplify_chosen')!.ts as string;
  const next = await nextMove(jobs, 'K-1', published);
  assert.ok(next === undefined || after.continuations![key]!.continued_at! <= (next.ts as string), JSON.stringify({ continued: after.continuations![key], next }));
  const taskText = await readFile(join(repo, '.software-factory', 'K-1.md'), 'utf8');
  assert.equal(taskText.split('\n').filter((line) => line === `<!-- continuation: ${key} -->`).length, 1);
  assert.equal(taskText.split('\n').filter((line) => /^## Fix \d+: Simplify$/.test(line)).length, 1);
  const history = (await readFile(join(env.state, 'tickets', 'app', 'K-1', 'history.jsonl'), 'utf8')).split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(history.filter((event) => event.kind === 'fix_added' && event.continuation === key).length, 1);
  const chosen = (await eventsOf(jobs, 'K-1')).filter((event) => event.type === 'simplify_chosen');
  assert.deepEqual(chosen.map((event) => [event.choice, event.continuation]), [['simplify', key]]);
  // The Fix turn the Simplify sends ran once: its prompt names the Simplify Fix section once.
  assert.equal((await eventsOf(jobs, 'K-1')).filter((event) => event.by === 'factory' && typeof event.prompt === 'string' && event.iteration === 3).length >= 1, true);
});

// A workflow job stopped at tests_failed by the real flow (its tests always fail, sf serve, the fake
// Claude), the fault preload set; then sf say with the user's message.
async function saidAtTestsFailed(name: string, writer: string, kill = false): Promise<{ env: Awaited<ReturnType<typeof newEnv>>; jobs: JobStore; mark: string; served: Awaited<ReturnType<typeof serve>>; said: { code: number | null; stdout: string; stderr: string } }> {
  const { extra, mark } = await faulted(writer, 1, kill);
  const env = await newEnv(name, { SF_TEST_ENGINE: 'workflow', SF_REVIEW: 'on', ...extra });
  const repo = await newRepo(env, `${name}-repo`, false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo two tests failed; exit 1' } } }, env.config);
  await putRepoTask(env, repo, 'K-1', 'Say');
  await script(env, [{ write: { 'a.txt': '1\n' } }, { write: { 'a.txt': '2\n' }, text: 'fix 1' }, { write: { 'a.txt': '3\n' }, text: 'fix 2' }, { write: { 'a.txt': '4\n' }, text: 'told' }]);
  await reviewScript(env, [{ output: CLEAN }, { output: CLEAN }, { output: CLEAN }, { output: CLEAN }]);
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  await call(served, 'start', { workspace: 'app', ticket: 'K-1' });
  await settled(jobs, 'K-1', (job) => job.state === 'needs_human' && job.error?.code === 'tests_failed');
  return { env, jobs, mark, served, said: await runCli(env, ['say', 'app', 'K-1', 'Make the tests pass.']) };
}

// The prompts of the user that carried the Say's message.
const delivered = async (jobs: JobStore): Promise<Array<Record<string, unknown>>> =>
  (await eventsOf(jobs, 'K-1')).filter((event) => event.by === 'user' && typeof event.prompt === 'string' && event.prompt.includes('Make the tests pass.'));

// The Say continuation reconciled by the runner sf serve's startup recovery starts: its message in one
// prompt of the user (delivered by the replay: carried out before the job's next state); its request
// retired; never pinned.
async function sayReconciled(env: Awaited<ReturnType<typeof newEnv>>, jobs: JobStore, key: string, replayed: boolean): Promise<void> {
  const restarted = await serve(env);
  try {
    const after = await reconciled(env, jobs, 'K-1', key);
    const prompts = await delivered(jobs);
    assert.equal(prompts.length, 1);
    const next = await nextMove(jobs, 'K-1', prompts[0]!.ts as string);
    assert.ok(!replayed || next === undefined || after.continuations![key]!.continued_at! <= (next.ts as string), JSON.stringify({ continued: after.continuations![key], next }));
    await settled(jobs, 'K-1', (job) => job.state !== 'working' && job.state !== 'awaiting_review');
  } finally {
    await stop(restarted);
  }
  // Nothing held or queued; the retired request's bytes (.said-) stay as the proof of what was delivered.
  const queue = await readdir(join(jobs.dir('app', 'K-1'), 'queue')).catch(() => [] as string[]);
  assert.deepEqual(queue.filter((name) => name.startsWith('.say-') || (name.endsWith('.json') && !name.startsWith('.said-'))), []);
  assert.equal(queue.some((name) => name.startsWith('.said-')), true);
}

test('a Say cut after its message was delivered, before its continuation was carried out: delivered once before any later state, the job goes on past its gate, yet its unfinished journal still guards other commands; the runner\'s next boundary or sf serve\'s startup recovery carries it out once; never pinned', TIMEOUT, async () => {
  const { env, jobs, mark, served, said } = await saidAtTestsFailed('replay-say', 'mark:say');
  try {
    assert.equal(said.code, 0, said.stdout + said.stderr);
    // The message is delivered; carrying the continuation out is what the fault refuses.
    await settled(jobs, 'K-1', () => existsSync(mark));
    await settled(jobs, 'K-1', (job) => job.state !== 'working' && job.state !== 'awaiting_review');
  } finally {
    await stop(served);
  }
  // Every effect of its journal has its proof, but until it is finalized (at the runner's next boundary
  // or by the pickup below) it still guards: an unfinished journal never releases the job.
  const said_ = Object.entries((await checkpointOf(jobs, 'K-1')).continuations ?? {}).find(([, record]) => record.action === 'say')!;
  assert.deepEqual(said_[1].intent?.effects.filter((effect) => !effect.done), []);
  const key = said_[1].continued_at === null ? await unreconciledAt(env, jobs, 'K-1', 'say', undefined, true) : said_[0];
  const prompts = await delivered(jobs);
  assert.equal(prompts.length, 1);
  const next = await nextMove(jobs, 'K-1', prompts[0]!.ts as string);
  assert.ok(next !== undefined && (next.ts as string) >= (prompts[0]!.ts as string), 'delivered before the job\'s next state');
  await sayReconciled(env, jobs, key, false);
});

test('a Say cut after its state change, before its turn (job.json written as working, its state event refused): its request stays held and no other command is admitted; sf serve\'s startup recovery starts the runner, which replays it under its continuation; delivered once, never pinned', TIMEOUT, async () => {
  const { env, jobs, mark, served, said } = await saidAtTestsFailed('replay-say-turn', 'state:needs_human>working');
  try {
    assert.notEqual(said.code, 0, 'the injected fault refused the Say');
    assert.ok((await stat(mark)).isFile());
  } finally {
    await stop(served);
  }
  assert.equal((await jobs.read('app', 'K-1'))!.state, 'working');
  const key = await unreconciledAt(env, jobs, 'K-1', 'say');
  const request = (await checkpointOf(jobs, 'K-1')).continuations![key]!.input!.request_id;
  assert.equal(existsSync(join(jobs.dir('app', 'K-1'), 'queue', `.say-${request}.json`)), true, 'the unreconciled continuation keeps its request held');
  assert.equal((await delivered(jobs)).length, 0);
  await sayReconciled(env, jobs, key, true);
});

// ------------------------------------------------------------------ a journaled continuation killed between its writes

// The job's events.jsonl and decisions.jsonl as they are (what a second pickup must leave alone).
const logs = async (jobs: JobStore, ticket: string): Promise<string[]> =>
  Promise.all([readFile(jobs.eventsPath('app', ticket), 'utf8'), readFile(join(jobs.dir('app', ticket), 'decisions.jsonl'), 'utf8').catch(() => '')]);

// The continuation of the action, finalized with every effect of its journal done; its key.
async function finalized(jobs: JobStore, ticket: string, action: string): Promise<string> {
  const found = Object.entries((await checkpointOf(jobs, ticket)).continuations ?? {}).find(([, record]) => record.action === action);
  assert.ok(found !== undefined && found[1].intent !== undefined, JSON.stringify((await checkpointOf(jobs, ticket)).continuations));
  assert.deepEqual([typeof found[1].continued_at, found[1].intent.effects.filter((effect) => !effect.done)], ['string', []], JSON.stringify(found[1]));
  return found[0];
}

// A second sf serve start, its recovery run: nothing of the job's logs changes.
async function secondPickupAddsNothing(env: Awaited<ReturnType<typeof newEnv>>, jobs: JobStore, ticket: string): Promise<void> {
  const before = await logs(jobs, ticket);
  const again = await serve(env);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  } finally {
    await stop(again);
  }
  assert.deepEqual(await logs(jobs, ticket), before, 'a second pickup adds nothing');
}

// Each write of a Skip's journal: its saved input, its record, simplify.json, the effect's mark, its
// event, job.json and the state event of its publication, its launch's record, its finalization.
const SKIP_CUTS = ['sidecar:skip', 'record:skip', 'simplify', 'effect:skip', 'event:simplify_chosen', 'write:preparing_mr', 'state:needs_human>preparing_mr', 'record:launch', 'final'];
for (const [index, writer] of SKIP_CUTS.entries()) {
  test(`a Skip whose runner is SIGKILLed right after ${writer}: sf serve's restart completes it from its journal with nothing given again, each write once; a second pickup adds nothing`, TIMEOUT, async () => {
    const { env, jobs, mark, served } = await simplifyOffered(`kill-skip-${index}`, writer, [], [{ output: CLEAN }], 1, true);
    try {
      await runCli(env, ['accept', 'app', 'K-1']);
      assert.ok((await stat(mark)).isFile(), 'the runner was killed');
    } finally {
      await stop(served);
    }
    const restarted = await serve(env);
    try {
      await settled(jobs, 'K-1', (job) => job.state === 'ready_for_human_review');
    } finally {
      await stop(restarted);
    }
    const key = await finalized(jobs, 'K-1', 'skip');
    const events = await eventsOf(jobs, 'K-1');
    assert.deepEqual(events.filter((event) => event.type === 'simplify_chosen').map((event) => [event.choice, event.continuation]), [['skip', key]]);
    assert.equal(events.filter((event) => (event.state as { to?: string } | undefined)?.to === 'preparing_mr').length, 1);
    const record = JSON.parse(await readFile(join(jobs.iterationDir('app', 'K-1', 2), 'simplify.json'), 'utf8')) as { skipped_at?: string; continuation?: string };
    assert.deepEqual([typeof record.skipped_at, record.continuation], ['string', key]);
    assert.deepEqual([(await checkpointOf(jobs, 'K-1')).superseded, (await jobs.read('app', 'K-1'))!.workflow_superseded], [undefined, undefined]);
    await secondPickupAddsNothing(env, jobs, 'K-1');
  });
}

// A Say killed after its state change (job.json and its event written, its message never sent), or
// right after its user_action event: the restart redelivers its held bytes with the same marker on a
// fresh attempt; delivered once by the journal's evidence, its event once, finalized once.
for (const [index, writer] of ['state:needs_human>working', 'event:user_action'].entries()) {
  test(`a Say whose runner is SIGKILLed right after ${writer}: the restart delivers it with its own marker on a fresh attempt, its event once, finalized once; a second pickup adds nothing`, TIMEOUT, async () => {
    const { env, jobs, mark, served, said } = await saidAtTestsFailed(`kill-say-${index}`, writer, true);
    try {
      assert.notEqual(said.code, 0, 'the runner was killed before it answered');
      assert.ok((await stat(mark)).isFile());
    } finally {
      await stop(served);
    }
    const restarted = await serve(env);
    let key = '';
    try {
      // The Say's turn ran, the review and the tests after it: the next stop (the tests fail again).
      await settled(jobs, 'K-1', (job) => job.state === 'needs_human' && job.iteration > 3);
      key = await finalized(jobs, 'K-1', 'say');
    } finally {
      await stop(restarted);
    }
    const prompts = await delivered(jobs);
    const request = (await checkpointOf(jobs, 'K-1')).continuations![key]!.input!.request_id;
    assert.ok(prompts.length >= 1 && prompts.every((prompt) => prompt.say === sayMarker(request, key)), JSON.stringify(prompts));
    // The answered attempt is one of its marked prompts' own.
    const events = await eventsOf(jobs, 'K-1');
    const attempts = new Set(prompts.map((prompt) => prompt.attempt));
    assert.ok(events.some((event) => typeof event.message === 'object' && (event.message as { type?: string }).type === 'assistant' && attempts.has(event.attempt as string)));
    assert.equal(events.filter((event) => event.type === 'user_action' && event.action === 'say').length, 1);
    assert.equal(events.filter((event) => (event.state as { from?: string; to?: string } | undefined)?.from === 'needs_human' && (event.state as { to?: string }).to === 'working').length, 1);
    await secondPickupAddsNothing(env, jobs, 'K-1');
  });
}
