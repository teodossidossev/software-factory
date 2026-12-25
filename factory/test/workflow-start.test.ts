// The workflow snapshot at a job's claim (src/workflow-snapshot.ts, src/execution/start.ts): a
// manual and a queued Start publish workflow.snapshot.json (0o600, in a 0o700 job folder) before the
// first job.json; an invalid Task or overlay refuses the Start before anything is created or
// retired; a blocked publication fails the Start with start_failed before launch and a retry
// replaces the bytes a failed claim left; the tests slot stays without a test command, the e2e
// step only with an e2e command; an overlay saved by the dashboard's editor is what the next manual
// and queued claims freeze; the frozen reviewer flags match the classic engine's choice at the
// claim, on the workflow engine also from the settings files' claude_review; where the workspace requires plan approval, every new claim (manual, queued, canary,
// Restart with or without kept files) needs the approval of the exact text it read, and an edit after
// it reaches none of the first copies; a Task's design claim is admitted, approved, frozen and published at every claim,
// and its Implement and Fix launches mount the pinned prototype (the section at the end). Those tests run a real Execution in this process (the fake Claude Code as the
// Implementer, its turn held so no review starts) and abort their live jobs at the end. The last
// runs sf serve with the fake Claude and the fake Codex through each setting's first review round
// and checks the reviewers that ran against the frozen flags.
import assert from 'node:assert/strict';
import { type ChildProcess, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { chmod, cp, link, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { mock, test } from 'node:test';
import { type Config, sandboxSettings } from '../src/config.js';
import type { IdleOutcome } from '../src/session.js';
import { Execution } from '../src/execution.js';
import { type Job, JobStore, TERMINAL_STATES } from '../src/jobs.js';
import { approvePlan } from '../src/plan-approval.js';
import { resolveWorkspace, saveRegistry } from '../src/registry.js';
import { TicketHistory } from '../src/ticket-history.js';
import { lockPath, runnerLauncher } from '../src/runner.js';
import { writeTask } from '../src/task-file.js';
import { prepareWorkflowSnapshot, readVerifiedSnapshot, readWorkflowSnapshot, workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { resolveWorkflowSkillPins, skillRegistryView } from '../src/workflow-skills.js';
import { contentDigest, materializeSkillSource, openMirror, readSkillFiles } from '../src/skill-source-store.js';
import { ControlPart } from '../src/execution/control.js';
import { Core } from '../src/execution/core.js';
import { discardRestartHold } from '../src/execution/restart-retirement.js';
import { ClaimBudgets, prepareRestartClaim, restartClaimBytes } from '../src/execution/workflow-budget.js';
import { inspectWorkspaceEngine, setWorkspaceEngine } from '../src/workspace-engine.js';
import { RetirementError, removeOwnWorktree, restoreRetiredWorktree, retireWorktree } from '../src/worktree.js';
import { FactoryError } from '../src/errors.js';
import { agentLaunchFor } from '../src/execution/workflow-agent-launch.js';
import { pinnedLaunch } from '../src/execution/workflow-skill-launch.js';
import { saveWorkflowOverlay } from '../src/workflow-overlay.js';
import { isGroup, type Node, type Step } from '../src/workflow-schema.js';
import { STOCK_EDGES } from '../src/workflow-graph.js';
import { call, codexScript, type Env, FAKE, fakeCodex, fakeLog, git, newEnv, newRepo, probeLog, processEnv, reviewLog, reviewScript, script, serve, stop, task, turnsStarted, waitFor } from './support/harness.js';
import { canonicalStop, STOPS } from '../src/stops.js';
import type { ExclusiveScope } from '../src/execution.js';
import { GuardedClaudeSpawn, guardedTurn } from '../src/execution/agent-runs.js';
import { createImplementerSession, implementerLaunch, turnKind } from '../src/execution/implementer-adapter.js';
import { ACK_PREFIX, Acknowledgement, type AgentLaunch, prepareGuardedLaunch, refusalHold } from '../src/execution/workflow-agent-launch.js';
import { heldError } from '../src/execution/agent-holds.js';
import { GuardRefusal } from '../src/protected-paths.js';
import { withSkills } from '../src/execution/workflow-skill-launch.js';
import { statusOf } from '../src/http.js';
import { QueueStore, RunQueue } from '../src/queue.js';
import { Setup } from '../src/setup.js';
import type { TurnError } from '../src/turn-failure.js';
import { CHECKPOINT_FILE } from '../src/workflow-checkpoint-schema.js';
import { designClaim, DesignFreeze, queuePlanApproval } from '../src/workflow-principles.js';
import { DEFAULT_ROLES } from '../src/skill-roles.js';
import { jobSkills, stepLists, turnSkills } from '../src/skills.js';
import { taskWorkflow } from '../src/task-workflow.js';
import { WorkflowError } from '../src/workflow.js';
import { NO_TEST_COMMAND_WARNING, noAddressWarning } from '../src/workflow-warnings.js';

const TIMEOUT = { timeout: 90_000 };

interface World {
  env: Env;
  repo: string;
  config: Config;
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

// A workspace "app" with the registry entry's extra fields, the settings folder this process reads
// (SF_CONFIG_DIR), and an Execution whose Implementer's first turn waits long enough for the test.
// runnerEnv: what the job runners' environment adds or replaces.
async function world(name: string, entry: Record<string, unknown> = {}, settings: Partial<Config> = {}, runnerEnv: NodeJS.ProcessEnv = {}): Promise<World> {
  const env = await newEnv(name);
  const repo = await newRepo(env, `${name}-repo`, false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, ...entry } } }, env.config);
  await script(env, [{ delayMs: 120_000 }]);
  process.env.HOME = env.home;
  process.env.SF_CONFIG_DIR = env.config;
  const config: Config = { ...BASE, stateDir: env.state, worktreeRoot: join(env.state, 'worktrees'), ...settings };
  const execution = new Execution(config, (workspace) => resolveWorkspace(workspace, env.config), () => {}, '', { launch: runnerLauncher({ ...processEnv(env), ...runnerEnv }), maxRunning: async () => 5 });
  return { env, repo, config, execution, jobs: new JobStore(env.state) };
}

async function shutdown(world: World): Promise<void> {
  for (const job of await world.execution.jobs.list()) {
    if (!TERMINAL_STATES.includes(job.state)) {
      await world.execution.abort(job.workspace, job.ticket, false).catch(() => undefined);
    }
  }
  // Sealed skill bundles (0555 folders) made writable again, so the run's folder can be removed.
  spawnSync('chmod', ['-R', 'u+w', join(world.env.state, 'skill-sources')]);
}

// The Task file of the ticket with extra front-matter lines.
async function putTask(world: World, ticket: string, ...lines: string[]): Promise<string> {
  const content = task(ticket, `Task ${ticket}`).replace('---\n', `---\n${lines.map((line) => `${line}\n`).join('')}`);
  await writeTask({ name: 'app', readCheckout: world.repo, workCheckout: world.repo }, ticket, content, world.jobs);
  return content;
}

const snapshotPath = (world: World, ticket: string): string => join(world.jobs.dir('app', ticket), 'workflow.snapshot.json');
const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);
const sha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

async function readSnapshot(world: World, ticket: string): Promise<{ bytes: Buffer; digest: string; payload: WorkflowSnapshotV1 }> {
  const bytes = await readFile(snapshotPath(world, ticket));
  const { digest, payload } = JSON.parse(bytes.toString('utf8')) as { digest: string; payload: WorkflowSnapshotV1 };
  return { bytes, digest, payload };
}

const stepIds = (node: Node): string[] => (isGroup(node) ? node.children.flatMap(stepIds) : [node.id]);
const stepsOf = (node: Node): Step[] => (isGroup(node) ? node.children.flatMap(stepsOf) : [node]);

// Nothing of the ticket's job exists: no record, no branch, no worktree.
async function nothingOf(world: World, ticket: string): Promise<void> {
  assert.equal(await exists(join(world.jobs.dir('app', ticket), 'job.json')), false);
  assert.equal(git(world.repo, 'branch', '--list', `${ticket}-*`).trim(), '');
  assert.equal(await exists(join(world.env.state, 'worktrees', 'app', ticket)), false);
}

test('manual and queued claims publish the snapshot before the first job.json: its exact bytes, 0o600 in a 0o700 folder; without a test command the tests slot stays with a null fingerprint, without an e2e command no e2e step', TIMEOUT, async () => {
  const w = await world('wf-claims');
  try {
    const contents = { 'W-1': await putTask(w, 'W-1'), 'W-2': await putTask(w, 'W-2', 'review: codex') };
    const original = w.execution.jobs.write.bind(w.execution.jobs);
    const seen = new Map<string, boolean>();
    w.execution.jobs.write = async (job: Job) => {
      if (!seen.has(job.ticket)) {
        seen.set(job.ticket, await exists(snapshotPath(w, job.ticket)));
      }
      return original(job);
    };
    await w.execution.start('app', 'W-1');
    await w.execution.start('app', 'W-2', { queued: true });
    assert.deepEqual(Object.fromEntries(seen), { 'W-1': true, 'W-2': true });
    for (const [ticket, content] of Object.entries(contents)) {
      const { bytes, digest, payload } = await readSnapshot(w, ticket);
      const workspace = await resolveWorkspace('app', w.env.config);
      assert.deepEqual(bytes, await prepareWorkflowSnapshot(workspace, w.config, content, ticket === 'W-2' ? 'codex' : undefined, w.env.config));
      assert.equal(digest, workflowSnapshotDigest(payload));
      assert.equal((await stat(snapshotPath(w, ticket))).mode & 0o777, 0o600);
      assert.equal((await stat(w.jobs.dir('app', ticket))).mode & 0o777, 0o700);
      assert.deepEqual(payload.command_fingerprints, { tests: null });
      assert.ok(payload.required_check_ids.includes('tests'));
      assert.ok(stepIds(payload.workflow.flow).includes('tests'));
      assert.ok(!stepIds(payload.workflow.flow).includes('e2e'));
      assert.ok(!payload.required_check_ids.includes('e2e'));
      // SF_REVIEW off here: no reviewer, the allowed gap.
      assert.deepEqual(payload.floor_gaps, ['review']);
    }
  } finally {
    await shutdown(w);
  }
});

test('an invalid Task or overlay refuses manual and queued Starts with invalid_content before anything is created or a finished job retired', TIMEOUT, async () => {
  const w = await world('wf-invalid');
  try {
    await putTask(w, 'W-3', 'overrides: nope:model=secret-model');
    for (const queued of [false, true]) {
      await assert.rejects(w.execution.start('app', 'W-3', { queued }), { code: 'invalid_content', message: '.software-factory/W-3.md: overrides entry 1: Unknown step.' });
    }
    assert.equal(await exists(w.jobs.dir('app', 'W-3')), false);
    await nothingOf(w, 'W-3');
    // A finished job of the ticket is not archived by a refused Start.
    const at = new Date().toISOString();
    const failed: Job = {
      workspace: 'app', ticket: 'W-3', branch: 'W-3-old', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, state: 'failed', worktree: null, prepared_commit: null,
      iteration: 0, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, mr: null, target_commit: null, mr_attempts: 0, mr_conflict_turn: false, created_at: at, updated_at: at,
    };
    await w.jobs.write(failed);
    await assert.rejects(w.execution.start('app', 'W-3'), { code: 'invalid_content' });
    assert.equal((await w.jobs.read('app', 'W-3'))?.state, 'failed');
    assert.equal(await exists(snapshotPath(w, 'W-3')), false);

    await putTask(w, 'W-4');
    await mkdir(join(w.env.config, 'workflows'));
    await writeFile(join(w.env.config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\nsteps:\n  tests: {enabled: false}\n');
    for (const queued of [false, true]) {
      await assert.rejects(w.execution.start('app', 'W-4', { queued }), { code: 'invalid_content', message: /^workflows\/app\.yaml:4:\d+: steps\.tests\.enabled: Only an optional step can be disabled\.$/ });
    }
    assert.equal(await exists(w.jobs.dir('app', 'W-4')), false);
    await nothingOf(w, 'W-4');
    // The floor, refused the same way; with SF_REVIEW off (here) and another category missing, the
    // review's gap is no longer allowed either.
    await writeFile(join(w.env.config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\nsteps:\n  evidence: {action: clean}\n');
    await assert.rejects(w.execution.start('app', 'W-4'), {
      code: 'invalid_content',
      message: 'classic.yaml: flow.children.8: Every route to a delivery step must run a review; one does not.\nworkflows/app.yaml: (root): Every route to a delivery step must run the evidence check; one does not.',
    });
    await nothingOf(w, 'W-4');
  } finally {
    await shutdown(w);
  }
});

test('a workflow file whose steps stand where no job can go on: on the workflow engine a manual and a queued Start are refused with invalid_content and the sentence, and nothing is created; on the classic engine the same file starts a job', TIMEOUT, async () => {
  const w = await world('wf-order');
  try {
    await putTask(w, 'W-5');
    await mkdir(join(w.env.config, 'workflows'));
    await writeFile(join(w.env.config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\ninsert_after:\n  - after: clean\n    step:\n      id: proofread\n      executor: claude\n      action: claude_review\n');
    await workflowWorkspace(w);
    for (const queued of [false, true]) {
      await assert.rejects(w.execution.start('app', 'W-5', { queued }), {
        code: 'invalid_content',
        message: 'workflows/app.yaml:8:7: insert_after.0.step.action: No job can run the step proofread here: to have the finished change read once more, name the skill at steps.last_review.skills.',
      });
      assert.equal(await exists(w.jobs.dir('app', 'W-5')), false);
      await nothingOf(w, 'W-5');
    }
    await workflowWorkspace(w, 'classic');
    await w.execution.start('app', 'W-5');
    assert.equal((await w.jobs.read('app', 'W-5'))?.ticket, 'W-5');
    assert.ok(stepIds((await readSnapshot(w, 'W-5')).payload.workflow.flow).includes('proofread'));
  } finally {
    await shutdown(w);
  }
});

test('a snapshot that cannot be published fails the Start with start_failed before launch; once the blocker is gone a retry replaces what a failed claim left', TIMEOUT, async () => {
  const w = await world('wf-blocked');
  try {
    const content = await putTask(w, 'W-6');
    // A folder at the snapshot's path: the atomic rename cannot replace it.
    await mkdir(snapshotPath(w, 'W-6'), { recursive: true });
    await assert.rejects(w.execution.start('app', 'W-6'), { code: 'start_failed', message: 'The workflow snapshot could not be written (EISDIR).' });
    await nothingOf(w, 'W-6');
    await rm(snapshotPath(w, 'W-6'), { recursive: true });
    // Bytes a claim left without its record are replaced.
    await writeFile(snapshotPath(w, 'W-6'), 'orphan');
    await w.execution.start('app', 'W-6');
    const { bytes } = await readSnapshot(w, 'W-6');
    assert.deepEqual(bytes, await prepareWorkflowSnapshot(await resolveWorkspace('app', w.env.config), w.config, content, undefined, w.env.config));
    assert.equal((await w.jobs.read('app', 'W-6'))?.state, 'working');
    // A link left at the path is replaced by the file, never followed.
    await putTask(w, 'W-11');
    const outside = join(w.env.home, 'outside.json');
    await writeFile(outside, 'outside');
    await mkdir(w.jobs.dir('app', 'W-11'), { recursive: true });
    await symlink(outside, snapshotPath(w, 'W-11'));
    await w.execution.start('app', 'W-11');
    assert.equal((await lstat(snapshotPath(w, 'W-11'))).isFile(), true);
    assert.equal(await readFile(outside, 'utf8'), 'outside');
  } finally {
    await shutdown(w);
  }
});

test('with a test and an e2e command: the tests and e2e IDs and the fingerprints of both commands', TIMEOUT, async () => {
  const w = await world('wf-commands', { test_command: 'npm test', e2e_command: 'npm run e2e -- --spec "a b"' });
  try {
    await putTask(w, 'W-7');
    await w.execution.start('app', 'W-7');
    const { payload } = await readSnapshot(w, 'W-7');
    assert.deepEqual(payload.command_fingerprints, { e2e: sha('npm run e2e -- --spec "a b"'), tests: sha('npm test') });
    assert.deepEqual(payload.required_check_ids, ['e2e', 'evidence', 'tests']);
    assert.ok(stepIds(payload.workflow.flow).includes('e2e'));
    // The five result edges, then the 36 command edges in classic.yaml's order, frozen as they are.
    assert.deepEqual(payload.workflow.transitions!.map((transition) => transition.id), ['review_fix', 'simplify_failed', 'tests_fix', 'e2e_fix', 'last_review_triage_fix', ...STOCK_EDGES.map((edge) => edge.id)]);
    assert.deepEqual(payload.workflow.transitions!.slice(5), STOCK_EDGES);
    assert.equal(payload.template_id, 'classic');
  } finally {
    await shutdown(w);
  }
});

test('an overlay saved by the dashboard\'s editor (saveWorkflowOverlay) is what the next manual and queued claims freeze: the Implementer\'s model, as the Save\'s projection shows it', TIMEOUT, async () => {
  const w = await world('wf-editor-save');
  try {
    await putTask(w, 'W-8');
    await putTask(w, 'W-9');
    const service = { config: w.config, configRoot: w.env.config };
    const first = await saveWorkflowOverlay('app', 'schema_version: 1\nextends: classic\nsteps:\n  implement: {model: claude-sonnet-4-5}\n', null, service);
    const saved = await saveWorkflowOverlay('app', 'schema_version: 1\nextends: classic\nsteps:\n  implement: {model: claude-opus-4-1}\n', first.sha256, service);
    const shown = saved.projection.nodes.find((node) => node.id === 'implement');
    assert.deepEqual(shown?.type === 'step' && [shown.model, shown.model_from], ['claude-opus-4-1', 'step']);
    await w.execution.start('app', 'W-8');
    await w.execution.start('app', 'W-9', { queued: true });
    for (const ticket of ['W-8', 'W-9']) {
      const { payload } = await readSnapshot(w, ticket);
      const implement = stepsOf(payload.workflow.flow).find((step) => step.id === 'implement')!;
      assert.equal(implement.model, 'claude-opus-4-1', ticket);
    }
  } finally {
    await shutdown(w);
  }
});

test('the frozen reviewer flags match the classic engine\'s choice at the claim: review: claude both, review: codex the gate alone, no key under SF_CLAUDE_REVIEW=ticket the gate alone', TIMEOUT, async () => {
  const w = await world('wf-reviewers', {}, { review: true, gate: { on: true, codexPath: fakeCodex }, claudeReview: 'ticket' });
  try {
    const cases = [['W-8', 'review: claude', true], ['W-9', 'review: codex', false], ['W-10', '', false]] as const;
    for (const [ticket, line, claude] of cases) {
      await putTask(w, ticket, ...(line === '' ? [] : [line]));
      await w.execution.start('app', ticket);
      const job = (await w.jobs.read('app', ticket))!;
      const { payload } = await readSnapshot(w, ticket);
      const flag = (id: string): boolean | undefined => {
        const find = (node: Node): Node[] => (isGroup(node) ? node.children.flatMap(find) : node.id === id ? [node] : []);
        return (find(payload.workflow.flow)[0] as { enabled?: boolean } | undefined)?.enabled;
      };
      // The classic engine runs the Claude review on job.claude_review and the gate whenever it is on.
      assert.deepEqual([job.claude_review, flag('claude_review'), flag('codex_gate')], [claude, claude, true], ticket);
      assert.deepEqual(payload.required_check_ids[0], { any_of: claude ? ['claude_review', 'codex_gate'] : ['codex_gate'] });
      assert.deepEqual(payload.floor_gaps, []);
    }
  } finally {
    await shutdown(w);
  }
});

// The workspace's overlay requiring plan approval, in the settings folder this process reads.
async function requireApproval(world: World): Promise<void> {
  await mkdir(join(world.env.config, 'workflows'), { recursive: true });
  await writeFile(join(world.env.config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\nplanning:\n  approval: {mode: required}\n');
}

// The user's approval of the ticket's saved Task file, as sf plan approve records it.
async function approve(world: World, ticket: string): Promise<string> {
  const workspace = await resolveWorkspace('app', world.env.config);
  return (await approvePlan(workspace, ticket, new TicketHistory(world.env.state), world.jobs)).sha256;
}

// The refusal of a claim without the approval of the text of sha256.
const unapproved = (ticket: string, sha256: string): { code: string; message: string } => ({
  code: 'plan_approval_required', message: `app requires plan approval: the saved revision of .software-factory/${ticket}.md is not approved. Review it, then run: sf plan approve app ${ticket} --sha256 ${sha256}`,
});

// A finished job record of the ticket, as a refused claim must leave it.
function failedJob(ticket: string): Job {
  const at = new Date().toISOString();
  return {
    workspace: 'app', ticket, branch: `${ticket}-old`, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, state: 'failed', worktree: null, prepared_commit: null,
    iteration: 0, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, mr: null, target_commit: null, mr_attempts: 0, mr_conflict_turn: false, created_at: at, updated_at: at,
  };
}

// The job's first copies of its Task (the worktree's file, task.md, review-task.md) and job.task_sha256.
async function firstCopies(world: World, ticket: string): Promise<[string, string | undefined, string, string | undefined]> {
  const job = (await world.jobs.read('app', ticket))!;
  return [
    await readFile(join(job.worktree!, '.software-factory', `${ticket}.md`), 'utf8'), await world.jobs.readTaskCopy('app', ticket),
    await readFile(join(world.jobs.dir('app', ticket), 'review-task.md'), 'utf8'), job.task_sha256,
  ];
}

// The Task file edited in the checkout behind the factory's back (no write of its own), the first time the claim writes its job record.
function editAtClaim(world: World, ticket: string, edited: string): void {
  const original = world.execution.jobs.write.bind(world.execution.jobs);
  let done = false;
  world.execution.jobs.write = async (job: Job) => {
    if (!done && job.ticket === ticket && job.state === 'starting') {
      done = true;
      await writeFile(join(world.repo, '.software-factory', `${ticket}.md`), edited);
    }
    return original(job);
  };
}

test('plan approval (advisory): a Start needs none, without an overlay and with mode advisory', TIMEOUT, async () => {
  const w = await world('wf-approval-advisory');
  try {
    await putTask(w, 'P-1');
    await w.execution.start('app', 'P-1');
    await mkdir(join(w.env.config, 'workflows'));
    await writeFile(join(w.env.config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\nplanning:\n  approval: {mode: advisory}\n');
    await putTask(w, 'P-2');
    await w.execution.start('app', 'P-2', { queued: true });
    assert.deepEqual([(await w.jobs.read('app', 'P-1'))?.state, (await w.jobs.read('app', 'P-2'))?.state], ['working', 'working']);
  } finally {
    await shutdown(w);
  }
});

test('plan approval (required): manual, queued and canary claims without an approval, with a stale one or with an unreadable History are refused before anything is created or a finished job archived; the approved revision starts', TIMEOUT, async () => {
  const w = await world('wf-approval-required');
  try {
    await requireApproval(w);
    const content = await putTask(w, 'P-3');
    await w.jobs.write(failedJob('P-3'));
    const refusedEverywhere = async (expected: { code: string; message: string | RegExp }): Promise<void> => {
      for (const options of [{}, { queued: true }, { canary: true }]) {
        await assert.rejects(w.execution.start('app', 'P-3', options), expected, JSON.stringify(options));
      }
      assert.equal((await w.jobs.read('app', 'P-3'))?.state, 'failed');
      assert.equal((await w.jobs.read('app', 'P-3'))?.branch, 'P-3-old');
      assert.equal(await exists(snapshotPath(w, 'P-3')), false);
      assert.equal(git(w.repo, 'branch', '--list', 'P-3-*').trim(), '');
      assert.equal(await exists(join(w.env.state, 'worktrees', 'app', 'P-3')), false);
    };
    // Missing.
    await refusedEverywhere(unapproved('P-3', sha(content)));
    // Stale: an earlier revision approved.
    await approve(w, 'P-3');
    const edited = await putTask(w, 'P-3', 'points: 2');
    await refusedEverywhere(unapproved('P-3', sha(edited)));
    // An unreadable History: the same code, naming the History.
    const history = join(w.env.state, 'tickets', 'app', 'P-3', 'history.jsonl');
    const kept = await readFile(history);
    await rm(history);
    await mkdir(history);
    await refusedEverywhere({ code: 'plan_approval_required', message: /^app\/P-3's History could not be read \(EISDIR\), so the approval the workspace requires is unknown\. .*sf plan approve app P-3 --sha256 [0-9a-f]{64}$/ });
    await rm(history, { recursive: true });
    await writeFile(history, kept);
    // Approved: the manual and the queued claims start.
    await approve(w, 'P-3');
    await w.execution.start('app', 'P-3');
    assert.equal((await w.jobs.read('app', 'P-3'))?.state, 'working');
    const content4 = await putTask(w, 'P-4');
    await assert.rejects(w.execution.start('app', 'P-4', { queued: true }), unapproved('P-4', sha(content4)));
    await approve(w, 'P-4');
    await w.execution.start('app', 'P-4', { queued: true });
    assert.equal((await w.jobs.read('app', 'P-4'))?.task_sha256, sha(content4));
    // A canary claim, approved, on the workflow engine.
    const content6 = await putTask(w, 'P-6');
    await assert.rejects(w.execution.start('app', 'P-6', { canary: true }), unapproved('P-6', sha(content6)));
    await nothingOf(w, 'P-6');
    await approve(w, 'P-6');
    await w.execution.start('app', 'P-6', { canary: true });
    const canary = (await w.jobs.read('app', 'P-6'))!;
    assert.deepEqual([canary.engine, canary.task_sha256], ['workflow', sha(content6)]);
  } finally {
    await shutdown(w);
  }
});

test('plan approval (required): Restart and Restart --keep-files refused without the approval of the current text keep the old job, its branch and its worktree; Start and Restart claims edited after the approval copy the approved text', TIMEOUT, async () => {
  const w = await world('wf-approval-restart');
  try {
    await requireApproval(w);
    const approved = await putTask(w, 'P-5');
    await approve(w, 'P-5');
    // An edit between the claim and the first turn reaches no first copy, nor the snapshot.
    const late = approved.replace('# P-5', '# P-5 edited late');
    assert.notEqual(late, approved);
    editAtClaim(w, 'P-5', late);
    await w.execution.start('app', 'P-5');
    assert.deepEqual(await firstCopies(w, 'P-5'), [approved, approved, approved, sha(approved)]);
    const workspace = await resolveWorkspace('app', w.env.config);
    assert.deepEqual((await readSnapshot(w, 'P-5')).bytes, await prepareWorkflowSnapshot(workspace, w.config, approved, undefined, w.env.config));
    assert.equal(await readFile(join(w.repo, '.software-factory', 'P-5.md'), 'utf8'), late);
    // The job ends; its text was edited after the approval.
    await w.execution.abort('app', 'P-5', false);
    const old = (await w.jobs.read('app', 'P-5'))!;
    assert.equal(old.state, 'aborted');
    const worktree = old.worktree ?? join(w.env.state, 'worktrees', 'app', 'P-5');
    await writeFile(join(worktree, 'kept.txt'), 'kept\n');
    for (const keepFiles of [false, true]) {
      await assert.rejects(w.execution.restart('app', 'P-5', keepFiles), unapproved('P-5', sha(late)), String(keepFiles));
      const after = (await w.jobs.read('app', 'P-5'))!;
      assert.deepEqual([after.state, after.created_at, after.branch], ['aborted', old.created_at, old.branch]);
      assert.equal(git(w.repo, 'branch', '--list', old.branch).trim(), `+ ${old.branch}`); // still checked out in the old worktree
      assert.equal(await readFile(join(worktree, 'kept.txt'), 'utf8'), 'kept\n');
      assert.deepEqual(await readdir(join(w.env.state, 'jobs', 'app')).then((names) => names.filter((name) => name !== 'P-5')), []);
    }
    // Approved now, Restart --keep-files claims, and an edit at its claim reaches no first copy either.
    await approve(w, 'P-5');
    const later = late.replace('edited late', 'edited at the restart');
    editAtClaim(w, 'P-5', later);
    const restarted = await w.execution.restart('app', 'P-5', true);
    assert.deepEqual(restarted.kept, ['kept.txt']);
    assert.deepEqual(await firstCopies(w, 'P-5'), [late, late, late, sha(late)]);
    assert.deepEqual((await readSnapshot(w, 'P-5')).bytes, await prepareWorkflowSnapshot(workspace, w.config, late, undefined, w.env.config));
  } finally {
    await shutdown(w);
  }
});

// The managed preview's overlay: the handover step's preview on port, with its shell command.
const previewOverlay = (port: number): string =>
  `schema_version: 1\nextends: classic\nbindings:\n  commands:\n    preview: {shell: npm run dev -- --port ${port}}\nsteps:\n  handover:\n    preview: {command: preview, port: ${port}}\n`;
const frozenPreview = (payload: WorkflowSnapshotV1): [unknown, unknown] =>
  [stepsOf(payload.workflow.flow).find((step) => step.id === 'handover')!.preview, payload.workflow.bindings.commands?.preview];

test('the managed preview is frozen with its binding by manual and queued Starts; a Resume and sf serve\'s restart read the same snapshot after the overlay changed; a Restart freezes the new one', TIMEOUT, async () => {
  const w = await world('wf-preview-freeze');
  try {
    await putTask(w, 'V-1');
    await putTask(w, 'V-2');
    await mkdir(join(w.env.config, 'workflows'), { recursive: true });
    await writeFile(join(w.env.config, 'workflows', 'app.yaml'), previewOverlay(4173));
    await w.execution.start('app', 'V-1');
    await w.execution.start('app', 'V-2', { queued: true });
    const frozen = [{ command: 'preview', port: 4173, readiness_path: '/', timeout_ms: 30000 }, { shell: 'npm run dev -- --port 4173' }];
    for (const ticket of ['V-1', 'V-2']) {
      assert.deepEqual(frozenPreview((await readSnapshot(w, ticket)).payload), frozen, ticket);
    }
    // The overlay changes: a Resume and a restarted sf serve read the job's own snapshot (readWorkflowSnapshot).
    await writeFile(join(w.env.config, 'workflows', 'app.yaml'), previewOverlay(5173));
    const before = (await readSnapshot(w, 'V-1')).bytes;
    await w.execution.pause('app', 'V-1');
    await w.execution.resumePaused('app', 'V-1');
    assert.deepEqual((await readSnapshot(w, 'V-1')).bytes, before);
    const { readWorkflowSnapshot } = await import('../src/workflow-snapshot.js');
    assert.deepEqual(frozenPreview((await readWorkflowSnapshot(w.jobs.dir('app', 'V-1')))!), frozen);
    // A Restart freezes the overlay of its time.
    await w.execution.abort('app', 'V-2', false);
    await w.execution.restart('app', 'V-2');
    assert.deepEqual(frozenPreview((await readSnapshot(w, 'V-2')).payload), [{ ...frozen[0] as object, port: 5173 }, { shell: 'npm run dev -- --port 5173' }]);
  } finally {
    await shutdown(w);
  }
});

const CLEAN = { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] };

// An MR text that passes the factory's rules.
function mrText(ticket: string): string {
  return [
    `feat(${ticket}): Task ${ticket}`, '',
    '## What', 'x', '## Why', 'The ticket asks for it.', '## How', 'x', '## Why the change', 'x', '## Special things to note', '- None.',
    '## Change outline', 'x', '## Testing', 'x', '## Screenshots', 'N/A', '## Checklist', '- [x] Branch name', '',
  ].join('\n');
}

// One sf serve with the environment's review settings runs each ticket (with its Task's review
// line) through its first review round, one after another: who reviewed (the job's review events),
// beside the frozen snapshot's reviewer flags, reviewer group and gaps.
async function reviewRounds(name: string, extra: Record<string, string>, tickets: [string, string | undefined][]): Promise<Record<string, unknown[]>> {
  const env = await newEnv(name, { SF_CODEX: fakeCodex, SF_GATE_LEVEL: 'full', ...extra });
  const repo = await newRepo(env, `${name}-repo`, false);
  const jobs = new JobStore(env.state);
  const reviewed = extra.SF_REVIEW === 'on';
  for (const [ticket, line] of tickets) {
    const content = task(ticket, `Task ${ticket}`).replace('---\n', `---\n${line !== undefined ? `${line}\n` : ''}`);
    await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, ticket, content, jobs);
  }
  await script(env, tickets.flatMap(([ticket]) => [
    { write: { 'a.txt': `${ticket}\n` } },
    ...(reviewed ? [{ write: { [`.software-factory/${ticket}.mr.md`]: mrText(ticket) }, text: 'prepared' }] : []),
  ]));
  await reviewScript(env, tickets.map(() => ({ output: CLEAN })));
  await codexScript(env, tickets.map(() => ({ output: CLEAN })));
  const found: Record<string, unknown[]> = {};
  const served = await serve(env);
  try {
    for (const [ticket] of tickets) {
      await call(served, 'start', { workspace: 'app', ticket });
      await waitFor(served, ticket, reviewed ? 'ready_for_human_review' : 'awaiting_review', 1);
      const events = (await readFile(join(env.state, 'jobs', 'app', ticket, 'events.jsonl'), 'utf8')).trim().split('\n').map((text) => JSON.parse(text) as Record<string, unknown>);
      const { payload } = JSON.parse(await readFile(join(env.state, 'jobs', 'app', ticket, 'workflow.snapshot.json'), 'utf8')) as { payload: WorkflowSnapshotV1 };
      const flag = (id: string): boolean | undefined => {
        const find = (node: Node): Node[] => (isGroup(node) ? node.children.flatMap(find) : node.id === id ? [node] : []);
        return (find(payload.workflow.flow)[0] as { enabled?: boolean } | undefined)?.enabled;
      };
      const ran = events.filter((record) => record.type === 'review').map((record) => String(record.reviewer)).sort();
      found[ticket] = [ran, flag('claude_review'), flag('codex_gate'), payload.required_check_ids.filter((check) => typeof check !== 'string'), payload.floor_gaps];
    }
  } finally {
    await stop(served);
  }
  return found;
}

test('classic reviewer invocations match the frozen flags: the reviewers that ran each first round are the snapshot\'s enabled ones and its reviewer group', { timeout: 300_000 }, async () => {
  const both = (...ids: string[]): unknown[] => [{ any_of: ids }];
  // The review and the gate on, SF_CLAUDE_REVIEW=ticket: review: claude both, review: codex and no key the gate alone.
  assert.deepEqual(await reviewRounds('wf-rounds-ticket', { SF_REVIEW: 'on', SF_GATE: 'codex', SF_CLAUDE_REVIEW: 'ticket' }, [['V-1', 'review: claude'], ['V-2', 'review: codex'], ['V-3', undefined]]), {
    'V-1': [['claude', 'codex'], true, true, both('claude_review', 'codex_gate'), []],
    'V-2': [['codex'], false, true, both('codex_gate'), []],
    'V-3': [['codex'], false, true, both('codex_gate'), []],
  });
  // SF_CLAUDE_REVIEW=always and no key: both.
  assert.deepEqual(await reviewRounds('wf-rounds-always', { SF_REVIEW: 'on', SF_GATE: 'codex', SF_CLAUDE_REVIEW: 'always' }, [['V-4', undefined]]), {
    'V-4': [['claude', 'codex'], true, true, both('claude_review', 'codex_gate'), []],
  });
  // The gate off: Claude alone, even for review: codex.
  assert.deepEqual(await reviewRounds('wf-rounds-gate-off', { SF_REVIEW: 'on', SF_GATE: 'off', SF_CLAUDE_REVIEW: 'ticket' }, [['V-5', 'review: codex']]), {
    'V-5': [['claude'], true, false, both('claude_review'), []],
  });
  // The gate on but Codex missing (SF_CODEX names no executable file): Claude alone too.
  assert.deepEqual(await reviewRounds('wf-rounds-codex-missing', { SF_REVIEW: 'on', SF_GATE: 'codex', SF_CODEX: '/nonexistent-sf-codex/codex', SF_CLAUDE_REVIEW: 'ticket' }, [['V-7', 'review: codex']]), {
    'V-7': [['claude'], true, false, both('claude_review'), []],
  });
  // Both switches off and no last review: no reviewer runs, no group, the allowed gap.
  assert.deepEqual(await reviewRounds('wf-rounds-off', { SF_REVIEW: 'off', SF_GATE: 'off' }, [['V-6', 'review: claude']]), {
    'V-6': [[], false, false, [], ['review']],
  });
});

// What a real Start of the ticket decided about its Claude review: claude_review of job.json, the
// review_setup events, the frozen enabled of the Claude review and the section the snapshot holds.
async function reviewSetup(world: World, ticket: string, ...lines: string[]): Promise<unknown[]> {
  await putTask(world, ticket, ...lines);
  await world.execution.start('app', ticket);
  const job = (await world.jobs.read('app', ticket))!;
  const events = (await eventLines(world, ticket)).filter(({ type }) => type === 'review_setup') as Array<{ claude_review?: unknown; reason?: unknown }>;
  const { workflow } = (await readSnapshot(world, ticket)).payload;
  return [job.claude_review, events.map((event) => [event.claude_review, event.reason]), stepsOf(workflow.flow).find(({ id }) => id === 'claude_review')!.enabled, workflow.reviews];
}

test('real starts on the workflow engine go by the settings files\' claude_review over SF_CLAUDE_REVIEW and under the Task\'s key, in job.json, the event and the snapshot alike; a changed file reaches only the jobs started after it', TIMEOUT, async () => {
  const gate = { on: true as const, codexPath: fakeCodex };
  const says = (word: string): [string, boolean, string] => [word, word === 'always', `the job's workflow says claude_review: ${word}`];
  for (const [setting, word, other] of [['ticket', 'always', 'ticket'], ['always', 'ticket', 'always']] as const) {
    const w = await world(`wf-file-${word}`, {}, { review: true, gate, claudeReview: setting });
    try {
      await workflowWorkspace(w);
      await mkdir(join(w.env.config, 'workflows'), { recursive: true });
      const save = (name: string, base: string, value: string): Promise<void> => writeFile(join(w.env.config, 'workflows', `${name}.yaml`), `schema_version: 1\nextends: ${base}\nreviews:\n  claude_review: ${value}\n`);
      await save('_shared', 'classic', word);
      const [, runs, reason] = says(word);
      const first = [runs, [[runs, reason]], runs, { claude_review: word }];
      assert.deepEqual(await reviewSetup(w, 'F-1'), first);
      // The Task's key, against the file's word.
      const [key, asked] = word === 'always' ? ['codex', false] : ['claude', true];
      assert.deepEqual(await reviewSetup(w, 'F-2', `review: ${key}`), [asked, [[asked, `the Task file says review: ${key}`]], asked, { claude_review: word }]);
      // The workspace's own file over the shared one, for the next job alone.
      await save('app', 'shared', other);
      const [, next, why] = says(other);
      assert.deepEqual(await reviewSetup(w, 'F-3'), [next, [[next, why]], next, { claude_review: other }]);
      await w.execution.pause('app', 'F-1');
      await w.execution.resumePaused('app', 'F-1');
      assert.equal((await w.jobs.read('app', 'F-1'))!.claude_review, first[0]);
      assert.equal((await eventLines(w, 'F-1')).filter(({ type }) => type === 'review_setup').length, 1);
    } finally {
      await shutdown(w);
    }
  }
});

test('the settings files\' claude_review with SF_REVIEW=off is the job\'s answer, both frozen reviews off; the classic engine goes by SF_CLAUDE_REVIEW although its snapshot holds the section', TIMEOUT, async () => {
  const gate = { on: true as const, codexPath: fakeCodex };
  for (const [name, settings, engine, expected] of [
    ['wf-file-review-off', { review: false, gate, claudeReview: 'ticket' }, 'workflow', [true, [[true, 'the job\'s workflow says claude_review: always']], false]],
    ['wf-file-classic-ticket', { review: true, gate, claudeReview: 'ticket' }, 'classic', [false, [[false, 'SF_CLAUDE_REVIEW=ticket']], false]],
    ['wf-file-classic-always', { review: true, gate, claudeReview: 'always' }, 'classic', [true, [[true, 'SF_CLAUDE_REVIEW=always']], true]],
  ] as const) {
    const w = await world(name, {}, settings);
    try {
      if (engine === 'workflow') {
        await workflowWorkspace(w);
      }
      const word = settings.claudeReview === 'ticket' ? 'always' : 'ticket';
      await mkdir(join(w.env.config, 'workflows'), { recursive: true });
      await writeFile(join(w.env.config, 'workflows', 'app.yaml'), `schema_version: 1\nextends: classic\nreviews: {claude_review: ${word}}\n`);
      assert.deepEqual(await reviewSetup(w, 'F-4'), [...expected, { claude_review: word }], name);
      assert.equal((await w.jobs.read('app', 'F-4'))!.engine ?? 'classic', engine);
    } finally {
      await shutdown(w);
    }
  }
});

// ---------- Skill selection at the claim (ADR 0006, Part 4B) ----------

const SKILL_ORIGIN = 'https://example.com/skills';

// A source of the settings folder: a bare mirror holding the files at one commit, its pin (the
// registry's entry, its digest computed from the mirror) and, when sealed, its bundle under the state.
async function skillSource(world: World, id: string, files: Record<string, string>, skills: Record<string, string>, sealed = true): Promise<{ id: string; origin: string; commit: string; content_sha256: string; skills: Record<string, string> }> {
  const base = join(world.env.state, '..');
  const work = join(base, `${id}-${Object.keys(files).join('').length}-${Date.now()}`);
  await mkdir(work, { recursive: true });
  git(work, 'init', '-q');
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(work, path, '..'), { recursive: true });
    await writeFile(join(work, path), text);
  }
  git(work, 'add', '-A');
  git(work, 'commit', '-qm', 'skills');
  const commit = git(work, 'rev-parse', 'HEAD').trim();
  const mirror = join(world.env.config, 'skill-repositories', id);
  await rm(mirror, { recursive: true, force: true });
  await mkdir(join(world.env.config, 'skill-repositories'), { recursive: true });
  git(base, 'clone', '-q', '--bare', work, mirror);
  git(mirror, 'config', 'remote.origin.url', SKILL_ORIGIN);
  const opened = await openMirror(world.env.config, id);
  const pin = { id, origin: SKILL_ORIGIN, commit, content_sha256: contentDigest(await readSkillFiles(opened, commit, skills)), skills };
  if (sealed) {
    await materializeSkillSource(pin, { configRoot: world.env.config, stateRoot: world.env.state });
  }
  return pin;
}

async function writeSkillRegistry(world: World, sources: unknown[], revision = 1): Promise<void> {
  await writeFile(join(world.env.config, 'skill-sources.json'), JSON.stringify({ schema_version: 1, revision, sources }), { mode: 0o600 });
}

// The workspace switched to the workflow engine (its settings file as a recorded switch writes it).
async function workflowWorkspace(world: World, mode: 'workflow' | 'classic' = 'workflow'): Promise<void> {
  const dir = join(world.env.state, 'workspace-engines');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const history = [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }];
  if (mode === 'classic') {
    history.push({ mode: 'classic', revision: 2, at: '2026-12-14T11:00:00.000Z', actor: 'user', via: 'cli' } as never);
  }
  await writeFile(join(dir, 'app.json'), JSON.stringify({ schema_version: 1, workspace: 'app', mode, revision: history.length, history }), { mode: 0o600 });
}

const OVERLAY = 'schema_version: 1\nextends: classic\nsteps:\n  implement: {skills: [tdd, implement]}\n  claude_review: {skills: [grilling]}\n';

// The template's lists by step.
const TEMPLATE_LISTS = { implement: [...DEFAULT_ROLES.implementer], fix: [...DEFAULT_ROLES.implementer], mr_text: [...DEFAULT_ROLES.implementer], claude_review: ['code-review'], codex_gate: ['code-review'] };

// A workspace whose own file gives two steps a list of installed skills (harness.ts's FAKE_SKILLS).
// runnerEnv, settings: as world's.
async function listedWorld(name: string, runnerEnv: NodeJS.ProcessEnv = {}, settings: Partial<Config> = {}): Promise<World> {
  const w = await world(name, {}, settings, runnerEnv);
  await mkdir(join(w.env.config, 'workflows'), { recursive: true });
  await writeFile(join(w.env.config, 'workflows', 'app.yaml'), OVERLAY);
  return w;
}

// The same with a registry of two sources whose skills the lists name, for the pins an earlier
// factory's claim froze: pstack (tdd with a support file, implement), ux (grilling).
async function skillWorld(name: string, runnerEnv: NodeJS.ProcessEnv = {}, settings: Partial<Config> = {}): Promise<{ w: World; pstack: Awaited<ReturnType<typeof skillSource>>; ux: Awaited<ReturnType<typeof skillSource>> }> {
  const w = await listedWorld(name, runnerEnv, settings);
  const pstack = await skillSource(w, 'pstack', { 'skills/tdd/SKILL.md': '---\nname: tdd\n---\nRed, green.\n', 'skills/tdd/ref.md': 'more\n', 'skills/implement/SKILL.md': 'Implement.\n' }, { tdd: 'skills/tdd', implement: 'skills/implement' });
  const ux = await skillSource(w, 'ux', { 'grilling/SKILL.md': '---\nname: grilling\n---\nAsk.\n' }, { grilling: 'grilling' });
  await writeSkillRegistry(w, [pstack, ux]);
  return { w, pstack, ux };
}

// The snapshot as an earlier factory's claim wrote it: with the lists of OVERLAY alone, as its template
// had none, and the pins of the skills they name.
async function withPins(w: World, payload: WorkflowSnapshotV1): Promise<WorkflowSnapshotV1> {
  const workflow = structuredClone(payload.workflow);
  const visit = (node: Node): void => {
    if (isGroup(node)) {
      node.children.forEach(visit);
    } else if (node.skills !== undefined && !['implement', 'claude_review'].includes(node.id)) {
      delete node.skills;
    }
  };
  visit(workflow.flow);
  return { ...payload, workflow, skill_pins: await resolveWorkflowSkillPins(workflow, skillRegistryView(w.env.config), w.env.state) };
}
const snapshotBytes = (payload: WorkflowSnapshotV1): Buffer => Buffer.from(JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }));
// The ticket's job made one an earlier factory claimed with pins: its snapshot, and its checkpoint bound to it.
async function pinJob(w: World, ticket: string): Promise<void> {
  const dir = w.jobs.dir('app', ticket);
  const bytes = snapshotBytes(await withPins(w, (await readSnapshot(w, ticket)).payload));
  await writeWorkflowSnapshot(dir, bytes);
  const checkpoint = JSON.parse(await readFile(join(dir, CHECKPOINT_FILE), 'utf8')) as Record<string, unknown>;
  await writeFile(join(dir, CHECKPOINT_FILE), JSON.stringify({ ...checkpoint, snapshot_digest: (JSON.parse(bytes.toString('utf8')) as { digest: string }).digest }));
}

const pinOf = (source: { commit: string; content_sha256: string; skills: Record<string, string> }) => ({ commit: source.commit, content_sha256: source.content_sha256, skills: source.skills });
type EventLine = { type?: unknown; text?: unknown; steps?: unknown; versions?: Record<string, string> };
const eventLines = async (world: World, ticket: string): Promise<EventLine[]> => (await readFile(world.jobs.eventsPath('app', ticket), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as EventLine);
const eventTypes = async (world: World, ticket: string): Promise<string[]> => (await eventLines(world, ticket)).map(({ type }) => String(type));

// What the job's skills event, written once at its start and without a role's list, recorded: the steps' lists, and the skills its snapshot holds.
async function recordedSkills(world: World, ticket: string): Promise<{ steps: unknown; versions: string[] }> {
  const events = (await eventLines(world, ticket)).filter((line) => line.type === 'skills');
  assert.equal(events.length, 1, `${ticket} records its skills once`);
  assert.equal(Object.hasOwn(events[0]!, 'roles'), false, ticket);
  return { steps: events[0]!.steps, versions: Object.keys(events[0]!.versions ?? {}).sort() };
}
const notInstalled = (place: string, skill: number): { code: string; message: string } => ({ code: 'invalid_content', message: `${place}: Skill ${skill} is not installed (sf skills lists the installed ones).` });

test('skills: a claim by hand, a queued one and a classic one record the steps\' lists, an empty one included, and the template\'s where no file sets one; the snapshot has them and no pins, and no registry is read', TIMEOUT, async () => {
  const w = await listedWorld('wf-skill-claims');
  try {
    await writeFile(join(w.env.config, 'skill-sources.json'), 'not json', { mode: 0o600 });
    const workspace = await resolveWorkspace('app', w.env.config);
    const steps = { ...TEMPLATE_LISTS, implement: ['tdd', 'implement'], claude_review: ['grilling'] };
    for (const [ticket, mode, queued, line, expected] of [
      ['K-1', 'workflow', false, 'overrides: fix:skills=implement, codex_gate:skills=[]', { ...steps, fix: ['implement'], codex_gate: [] }],
      ['K-2', 'workflow', true, undefined, steps],
      ['K-3', 'classic', false, 'overrides: fix:skills=implement', { ...steps, fix: ['implement'] }],
    ] as const) {
      await workflowWorkspace(w, mode);
      const content = await putTask(w, ticket, ...(line === undefined ? [] : [line]));
      await w.execution.start('app', ticket, { queued });
      const { bytes, payload } = await readSnapshot(w, ticket);
      assert.equal(Object.hasOwn(payload, 'skill_pins'), false, ticket);
      assert.deepEqual(bytes, await prepareWorkflowSnapshot(workspace, w.config, content, undefined, w.env.config, { members: async () => new Set(['tdd', 'implement', 'grilling']), workflow: mode === 'workflow' }), ticket);
      const { steps: recorded, versions } = await recordedSkills(w, ticket);
      assert.deepEqual(recorded, expected, ticket);
      assert.ok(['tdd', 'implement', 'grilling'].every((skill) => versions.includes(skill)), versions.join(', '));
    }
  } finally {
    await shutdown(w);
  }
});

test('skills: a claim refuses a skill that is not installed, and one at the Design review (invalid_content), before anything is created, by its place; the template\'s list at a step whose launch takes no skills is in neither the snapshot nor the event', TIMEOUT, async () => {
  const w = await listedWorld('wf-skill-refused');
  try {
    for (const mode of ['workflow', 'classic'] as const) {
      await workflowWorkspace(w, mode);
      await putTask(w, 'K-4', 'overrides: implement:skills=tdd+nobody');
      await assert.rejects(w.execution.start('app', 'K-4'), notInstalled('.software-factory/K-4.md: overrides entry 1', 2));
      await nothingOf(w, 'K-4');
      // An installed skill at a step whose launch uses none.
      await putTask(w, 'K-5', 'overrides: design_review:skills=tdd');
      await assert.rejects(w.execution.start('app', 'K-5'), { code: 'invalid_content', message: '.software-factory/K-5.md: overrides entry 1: This step\'s launch takes no skills.' });
      await nothingOf(w, 'K-5');
    }
    // The gate given to an agent that takes no skills: its list from the template goes, the others stay.
    const bound = 'schema_version: 1\nextends: classic\nbindings:\n  executors:\n    gemini: {kind: agent, handler: gemini}\n  actions:\n    codex_gate: {executor: gemini, handler: codex_gate}\nsteps:\n  codex_gate: {executor: gemini}\n';
    await writeFile(join(w.env.config, 'workflows', 'app.yaml'), bound);
    await putTask(w, 'K-11');
    await w.execution.start('app', 'K-11');
    const { codex_gate: _dropped, ...others } = TEMPLATE_LISTS;
    assert.deepEqual((await recordedSkills(w, 'K-11')).steps, others);
    assert.deepEqual(stepLists((await readSnapshot(w, 'K-11')).payload.workflow), others);
  } finally {
    await shutdown(w);
  }
});

test('skills: Restart validates early before the runner stops (an invalid one keeps job, snapshot, branch and worktree), records the lists of its time, and revalidates under its final selection', TIMEOUT, async () => {
  const w = await listedWorld('wf-skill-restart');
  const original = ControlPart.prototype.endSession;
  const file = join(w.env.config, 'workflows', 'app.yaml');
  const unknown = OVERLAY.replace('grilling', 'unknown-skill');
  const refusal = notInstalled(`workflows/app.yaml:5:19: steps.claude_review.skills`, 1);
  try {
    await workflowWorkspace(w);
    await putTask(w, 'K-7');
    await w.execution.start('app', 'K-7');
    await w.execution.abort('app', 'K-7', false);
    const before = await w.jobs.read('app', 'K-7');
    const snapshot = await readSnapshot(w, 'K-7');
    // Early: an invalid selection refuses before the runner stops; nothing of the old run changes.
    await writeFile(file, unknown);
    let ended = 0;
    ControlPart.prototype.endSession = async function (this: ControlPart, ...args: Parameters<ControlPart['endSession']>) {
      ended += 1;
      return original.apply(this, args);
    };
    await assert.rejects(w.execution.restart('app', 'K-7'), refusal);
    assert.equal(ended, 0);
    assert.deepEqual(await w.jobs.read('app', 'K-7'), before);
    assert.deepEqual((await readSnapshot(w, 'K-7')).bytes, snapshot.bytes);
    assert.notEqual(git(w.repo, 'branch', '--list', `${before!.branch}`).trim(), '');
    assert.equal(await exists(before!.worktree!), true);
    // Fresh: the lists of the workspace's file as it is now.
    await writeFile(file, OVERLAY.replace('[tdd, implement]', '[implement]'));
    await w.execution.restart('app', 'K-7');
    assert.deepEqual((await recordedSkills(w, 'K-7')).steps, { ...TEMPLATE_LISTS, implement: ['implement'], claude_review: ['grilling'] });
    await w.execution.abort('app', 'K-7', false);
    // Final: the selection broken while the runner stops refuses the claim; the old record stays.
    ControlPart.prototype.endSession = async function (this: ControlPart, ...args: Parameters<ControlPart['endSession']>) {
      await original.apply(this, args);
      await writeFile(file, unknown);
    };
    const held = await w.jobs.read('app', 'K-7');
    await assert.rejects(w.execution.restart('app', 'K-7', true), refusal);
    assert.equal((await w.jobs.read('app', 'K-7'))?.created_at, held!.created_at);
  } finally {
    ControlPart.prototype.endSession = original;
    await shutdown(w);
  }
});

// The prompts the job's runner recorded (its turns' prompt events), within 60 s of the first.
async function prompts(world: World, ticket: string): Promise<string[]> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const lines = (await readFile(world.jobs.eventsPath('app', ticket), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { prompt?: unknown });
    const found = lines.flatMap((line) => (typeof line.prompt === 'string' ? [line.prompt] : []));
    if (found.length > 0 || Date.now() > deadline) {
      return found;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

test('skills: a claimed job keeps the lists it recorded across an edit of the workspace\'s file, on Resume and on a takeover of its folder; its Start prompt begins with /implement only when its Implement step\'s list holds it', TIMEOUT, async () => {
  const w = await listedWorld('wf-skill-frozen');
  try {
    await workflowWorkspace(w);
    await putTask(w, 'K-9');
    await w.execution.start('app', 'K-9');
    const claimed = await readSnapshot(w, 'K-9');
    const [start] = await prompts(w, 'K-9');
    assert.ok(start !== undefined && start.startsWith('/implement .software-factory/K-9.md\n'), start);
    await writeFile(join(w.env.config, 'workflows', 'app.yaml'), OVERLAY.replace('[tdd, implement]', '[tdd]').replace('[grilling]', '[tdd]'));
    // What a launch of the job reads: the folder and the lists of its skills event.
    const lists = async (jobs: JobStore) => {
      const { roles } = await jobSkills(w.env.state, jobs.eventsPath('app', 'K-9'));
      return [turnSkills({ roles }, 'implement'), roles.claude_review, turnSkills({ roles }, 'fix')];
    };
    const expected = [['tdd', 'implement'], ['grilling'], DEFAULT_ROLES.implementer];
    assert.deepEqual(await lists(w.jobs), expected);
    await w.execution.pause('app', 'K-9');
    await w.execution.resumePaused('app', 'K-9', '');
    assert.deepEqual((await readSnapshot(w, 'K-9')).bytes, claimed.bytes);
    assert.deepEqual(await lists(w.jobs), expected);
    // A takeover: another machine receives the job folder, without the runner's lock, which a runner
    // that ends removes during the copy.
    const other = join(w.env.state, '..', 'takeover-state');
    const folder = w.jobs.dir('app', 'K-9');
    await cp(folder, new JobStore(other).dir('app', 'K-9'), { recursive: true, filter: (path) => path !== lockPath(folder) });
    assert.deepEqual(await lists(new JobStore(other)), expected);
    // The edited file's list, without implement: the next job's Start prompt has no command.
    await putTask(w, 'K-10');
    await w.execution.start('app', 'K-10');
    const [bare] = await prompts(w, 'K-10');
    assert.ok(bare !== undefined && bare.startsWith('.software-factory/K-10.md\n'), bare);
  } finally {
    await shutdown(w);
  }
});

test('skills: a job an earlier factory claimed with pins goes on with them, across an edit of the workspace\'s file and a bump of the source; its Restart claims without pins',TIMEOUT, async () => {
  const { w, pstack, ux } = await skillWorld('wf-skill-pinned');
  try {
    await workflowWorkspace(w);
    await putTask(w, 'K-12');
    await w.execution.start('app', 'K-12');
    await prompts(w, 'K-12');
    const dir = w.jobs.dir('app', 'K-12');
    await pinJob(w, 'K-12');
    await writeFile(join(w.env.config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\n');
    const bumped = await skillSource(w, 'pstack', { 'skills/tdd/SKILL.md': 'Bumped.\n', 'skills/implement/SKILL.md': 'Bumped too.\n' }, { tdd: 'skills/tdd', implement: 'skills/implement' });
    await writeSkillRegistry(w, [bumped, ux], 2);
    const job = (await w.jobs.read('app', 'K-12'))!;
    const ports = { store: { jobs: w.jobs }, locks: {}, settings: { config: w.config, resolve: (name: string) => resolveWorkspace(name, w.env.config) } } as never;
    assert.deepEqual((await agentLaunchFor(ports, job, 'implementer')).agentLaunch?.pinned?.pins, { pstack: pinOf(pstack), ux: pinOf(ux) });
    // The selection a review round's launch takes, from the job folder's frozen snapshot.
    assert.deepEqual(pinnedLaunch({ snapshot: (await readVerifiedSnapshot(dir))! }, 'review', { stepId: 'claude_review' })?.skills, ['grilling']);
    // Its Restart claims without pins, with the lists of its time: the file sets none now, so the template's.
    await w.execution.abort('app', 'K-12', false);
    await w.execution.restart('app', 'K-12');
    assert.equal(Object.hasOwn((await readSnapshot(w, 'K-12')).payload, 'skill_pins'), false);
    assert.deepEqual((await recordedSkills(w, 'K-12')).steps, TEMPLATE_LISTS);
  } finally {
    await shutdown(w);
  }
});

test('skills: the turns and the review of a job with pins use its pins alone, not the lists its skills event holds: a Resume that opens a new session, its review and its Fix carry no /implement and no recorded skill', TIMEOUT, async () => {
  const { w } = await skillWorld('wf-skill-pinned-run', { SF_REVIEW: 'on' }, { review: true });
  try {
    await workflowWorkspace(w);
    await putTask(w, 'K-13');
    // The first turn reports no session, so the Resume opens one; no turn's session has an implement skill.
    await script(w.env, [
      { delayMs: 120_000 }, { write: { 'README.md': 'hello reader\n' }, text: 'Report of iteration 1', slashCommands: [] },
      { slashCommands: [], startFile: 'pinned-fix-started', waitFile: 'never-made', text: 'Never ends.' },
    ]);
    await reviewScript(w.env, [{ output: MAJOR_FINDING }]);
    await w.execution.start('app', 'K-13');
    await turnsStarted(w.env, 1);
    await w.execution.pause('app', 'K-13');
    await jobIn(w, 'K-13', 'paused');
    await pinJob(w, 'K-13');
    await w.execution.resumePaused('app', 'K-13');
    for (const deadline = Date.now() + 60_000; !(await exists(join(w.env.home, 'pinned-fix-started')));) {
      assert.ok(Date.now() < deadline, JSON.stringify(await w.jobs.read('app', 'K-13').then((job) => [job?.state, job?.iteration, job?.error])));
      await new Promise((done) => setTimeout(done, 100));
    }
    const [start, resumed, fix] = await prompts(w, 'K-13');
    assert.ok(start!.startsWith('/implement .software-factory/K-13.md\n'), start);
    assert.ok(resumed!.startsWith('.software-factory/K-13.md\n'), resumed);
    assert.ok(fix!.startsWith('.software-factory/K-13.md Fix 1\n'), fix);
    assert.equal((await eventTypes(w, 'K-13')).includes('skill_missing'), false);
    // The review: its pinned skill in its prompt, neither the recorded one nor a method.
    const review = JSON.parse(await readFile(join(w.jobs.iterationDir('app', 'K-13', 1), 'review.json'), 'utf8')) as Record<string, unknown>;
    assert.deepEqual([review.review_method, review.skills], ['none', undefined]);
    const [asked] = await reviewLog(w.env);
    assert.ok(asked!.prompt.includes('/tmp/sf-pinned-skills/1-grilling/SKILL.md') && !asked!.prompt.includes('<skill name='), asked!.prompt.slice(0, 600));
  } finally {
    await shutdown(w);
  }
});

// The hooks' overlay: a before hook lint on the Implementer's step, registered with the digest given.
const HOOK_SCRIPT = '#!/bin/sh\necho \'{"schema_version":1}\'\n';
async function hookOverlay(world: World, digest = sha(HOOK_SCRIPT)): Promise<void> {
  await mkdir(join(world.env.config, 'workflows'), { recursive: true });
  await writeFile(join(world.env.config, 'workflows', 'app.yaml'), `schema_version: 1\nextends: classic\nbindings:\n  hooks:\n    lint: {script: lint, sha256: ${digest}, timeout_ms: 5000}\nsteps:\n  implement:\n    hooks: {before: [lint]}\n`);
}
async function hookScript(world: World, text: string | undefined): Promise<void> {
  await mkdir(join(world.env.config, 'hooks'), { recursive: true });
  await (text === undefined ? rm(join(world.env.config, 'hooks', 'lint.sh'), { force: true }) : writeFile(join(world.env.config, 'hooks', 'lint.sh'), text));
}
// The workspace's engine as its recorded switches leave it: workflow, then (rolled back) classic.
async function engineHistory(world: World, modes: Array<'workflow' | 'classic'>): Promise<void> {
  const at = new Date().toISOString();
  const history = modes.map((mode, index) => ({ mode, revision: index + 1, at, actor: 'user', via: 'cli', ...(mode === 'workflow' ? { canaries: [`C-1@${at}`, `C-2@${at}`] } : {}) }));
  await mkdir(join(world.env.state, 'workspace-engines'), { recursive: true });
  await writeFile(join(world.env.state, 'workspace-engines', 'app.json'), JSON.stringify({ schema_version: 1, workspace: 'app', mode: modes.at(-1), revision: modes.length, history }));
}
const missingHook = { code: 'invalid_content', message: 'hooks/lint.sh: bindings.hooks.lint: The hook\'s script is missing.' };
const changedHook = { code: 'invalid_content', message: 'hooks/lint.sh: bindings.hooks.lint: The hook\'s script is not the registered one: its SHA-256 differs.' };

test('hooks at the claim: a workflow Start and a canary are refused on a missing or changed script before anything is created; an invalid Restart keeps the old job, its branch and its worktree', TIMEOUT, async () => {
  const w = await world('wf-hooks-claim');
  try {
    await hookOverlay(w);
    await putTask(w, 'H-1');
    await hookScript(w, undefined);
    await assert.rejects(w.execution.start('app', 'H-1', { canary: true }), missingHook);
    await hookScript(w, `${HOOK_SCRIPT}# edited\n`);
    await assert.rejects(w.execution.start('app', 'H-1', { canary: true }), changedHook);
    await nothingOf(w, 'H-1');
    await engineHistory(w, ['workflow']);
    for (const queued of [false, true]) {
      await assert.rejects(w.execution.start('app', 'H-1', { queued }), changedHook, String(queued));
    }
    await nothingOf(w, 'H-1');
    // The registered bytes: the workflow claim goes on.
    await hookScript(w, HOOK_SCRIPT);
    await w.execution.start('app', 'H-1');
    assert.equal((await w.jobs.read('app', 'H-1'))!.engine, 'workflow');
    await w.execution.abort('app', 'H-1', false);
    const old = (await w.jobs.read('app', 'H-1'))!;
    const worktree = old.worktree ?? join(w.env.state, 'worktrees', 'app', 'H-1');
    await writeFile(join(worktree, 'kept.txt'), 'kept\n');
    for (const [text, refusal] of [[undefined, missingHook], [`${HOOK_SCRIPT}#\n`, changedHook]] as const) {
      await hookScript(w, text);
      for (const keepFiles of [false, true]) {
        await assert.rejects(w.execution.restart('app', 'H-1', keepFiles), refusal);
        const after = (await w.jobs.read('app', 'H-1'))!;
        assert.deepEqual([after.state, after.created_at, after.branch], ['aborted', old.created_at, old.branch]);
        assert.equal(await readFile(join(worktree, 'kept.txt'), 'utf8'), 'kept\n');
        assert.deepEqual(await readdir(join(w.env.state, 'jobs', 'app')).then((names) => names.filter((name) => name !== 'H-1')), []);
      }
    }
  } finally {
    await shutdown(w);
  }
});

test('skills: both snapshot readers keep pinless snapshots as they were and refuse pins that do not fit the workflow', TIMEOUT, async () => {
  const { w, pstack } = await skillWorld('wf-skill-read');
  try {
    const content = await putTask(w, 'K-8');
    const workspace = await resolveWorkspace('app', w.env.config);
    const dir = join(w.env.state, 'read-check');
    const pinless = await prepareWorkflowSnapshot(workspace, w.config, content, undefined, w.env.config);
    await writeWorkflowSnapshot(dir, pinless);
    assert.equal(Object.hasOwn((await readWorkflowSnapshot(dir))!, 'skill_pins'), false);
    assert.equal((await readVerifiedSnapshot(dir))!.digest, (JSON.parse(pinless.toString('utf8')) as { digest: string }).digest);
    const pinned = { payload: await withPins(w, (JSON.parse(pinless.toString('utf8')) as { payload: WorkflowSnapshotV1 }).payload) };
    const write = async (payload: WorkflowSnapshotV1): Promise<void> => writeWorkflowSnapshot(dir, snapshotBytes(payload));
    await write(pinned.payload);
    assert.deepEqual((await readWorkflowSnapshot(dir))!.skill_pins, pinned.payload.skill_pins);
    for (const pins of [{ pstack: pinOf(pstack) }, { ...pinned.payload.skill_pins, extra: pinOf(pstack) }, { pstack: { ...pinOf(pstack), origin: SKILL_ORIGIN } }, { pstack: { ...pinOf(pstack), commit: 'nope' } }]) {
      await write({ ...pinned.payload, skill_pins: pins as never });
      await assert.rejects(readVerifiedSnapshot(dir), (error: { code?: string }) => error.code === 'snapshot_malformed', JSON.stringify(pins).slice(0, 80));
    }
    // A pinless snapshot keeps the skill rules it was written under: skills on a builtin step and a
    // repeated ID read as they are, by both readers; with pins, the same lists are malformed.
    const legacy = (payload: WorkflowSnapshotV1): WorkflowSnapshotV1 => {
      const copy = structuredClone(payload);
      const visit = (node: Record<string, unknown>): void => {
        (node.children as Array<Record<string, unknown>> | undefined)?.forEach(visit);
        const skills = ({ handover: ['tdd'], implement: ['tdd', 'tdd'] } as Record<string, string[]>)[node.id as string];
        if (skills !== undefined) {
          node.skills = skills;
        }
      };
      visit(copy.workflow.flow as unknown as Record<string, unknown>);
      return copy;
    };
    const old = legacy((JSON.parse(pinless.toString('utf8')) as { payload: WorkflowSnapshotV1 }).payload);
    await write(old);
    assert.deepEqual(await readWorkflowSnapshot(dir), old);
    assert.deepEqual((await readVerifiedSnapshot(dir))!.payload, old);
    await write(legacy(pinned.payload));
    await assert.rejects(readVerifiedSnapshot(dir), (error: { code?: string }) => error.code === 'snapshot_malformed');
  } finally {
    await shutdown(w);
  }
});

test('hooks at the claim: after the rollback a classic manual and queued Start and a Restart read no script, missing or changed', TIMEOUT, async () => {
  const w = await world('wf-hooks-classic');
  try {
    await hookOverlay(w);
    await engineHistory(w, ['workflow', 'classic']);
    await hookScript(w, undefined);
    await putTask(w, 'H-2');
    await putTask(w, 'H-3');
    await w.execution.start('app', 'H-2');
    await w.execution.start('app', 'H-3', { queued: true });
    assert.deepEqual([(await w.jobs.read('app', 'H-2'))!.engine, (await w.jobs.read('app', 'H-3'))!.engine], ['classic', 'classic']);
    await w.execution.abort('app', 'H-2', false);
    await hookScript(w, `${HOOK_SCRIPT}# changed\n`);
    const restarted = await w.execution.restart('app', 'H-2');
    assert.equal(restarted.state === 'starting' || restarted.state === 'working', true);
    assert.equal((await w.jobs.read('app', 'H-2'))!.engine, 'classic');
  } finally {
    await shutdown(w);
  }
});

test('hooks at the claim: a script changed while Restart\'s runner drains is not read again once the old worktree and branch are retired; the claim keeps the snapshot its precheck verified, and the launch catches the change (hook_failed)', TIMEOUT, async () => {
  const w = await world('wf-hooks-drain');
  const original = ControlPart.prototype.endSession;
  try {
    await hookOverlay(w);
    await hookScript(w, HOOK_SCRIPT);
    await engineHistory(w, ['workflow']);
    await putTask(w, 'H-4');
    await w.execution.start('app', 'H-4');
    await w.execution.abort('app', 'H-4', false);
    const old = (await w.jobs.read('app', 'H-4'))!;
    // While the runner drains (after the precheck verified the script), the script and the overlay's registered digest change.
    const changed = `${HOOK_SCRIPT}# changed while the runner drained\n`;
    ControlPart.prototype.endSession = async function (this: ControlPart, ...args: Parameters<ControlPart['endSession']>) {
      await original.apply(this, args);
      await hookScript(w, changed);
      await hookOverlay(w, sha(changed));
    };
    await w.execution.restart('app', 'H-4');
    const restarted = (await w.jobs.read('app', 'H-4'))!;
    assert.deepEqual([restarted.created_at !== old.created_at, restarted.engine], [true, 'workflow']);
    // The claim's snapshot is the precheck's: the digest it verified, not the one registered since.
    assert.equal((await readSnapshot(w, 'H-4')).payload.workflow.bindings.hooks?.lint?.sha256, sha(HOOK_SCRIPT));
    // At launch the Implementer's before hook finds its script changed: the run's durable stop.
    const deadline = Date.now() + 60_000;
    let held = await w.jobs.read('app', 'H-4');
    while (held?.error?.code !== 'hook_failed' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      held = await w.jobs.read('app', 'H-4');
    }
    assert.deepEqual([held?.state, held?.error?.code], ['needs_human', 'hook_failed']);
  } finally {
    ControlPart.prototype.endSession = original;
    await shutdown(w);
  }
});

// The start_warning lines of the ticket's log.
const startWarnings = async (world: World, ticket: string): Promise<EventLine[]> => (await eventLines(world, ticket)).filter(({ type }) => type === 'start_warning');
// The one a claim writes on the workflow engine in a workspace without a test command.
async function warnedOnce(world: World, ticket: string): Promise<void> {
  const job = (await world.jobs.read('app', ticket))!;
  assert.equal(job.engine, 'workflow', ticket);
  assert.deepEqual(await startWarnings(world, ticket), [{ ts: job.created_at, iteration: 0, type: 'start_warning', text: NO_TEST_COMMAND_WARNING }], ticket);
}

test('a claim on the workflow engine without a test command writes the warning once, before the skills: a Start by hand, one from the queue, a canary of a classic workspace and a Restart in its own new log; a refused Start or Restart writes none', TIMEOUT, async () => {
  const w = await world('wf-start-warning');
  try {
    await workflowWorkspace(w);
    await putTask(w, 'S-1');
    await putTask(w, 'S-2');
    assert.equal((await w.execution.start('app', 'S-1')).state, 'working');
    assert.equal((await w.execution.start('app', 'S-2', { queued: true })).state, 'working');
    await warnedOnce(w, 'S-1');
    await warnedOnce(w, 'S-2');
    assert.deepEqual((await eventTypes(w, 'S-1')).filter((type) => ['fix_session_setup', 'start_warning', 'skills'].includes(type)), ['fix_session_setup', 'start_warning', 'skills']);
    // Refused before the claim: no log of its own.
    await putTask(w, 'S-3', 'overrides: implement:skills=nobody');
    await assert.rejects(w.execution.start('app', 'S-3'), { code: 'invalid_content' });
    assert.equal(await exists(w.jobs.dir('app', 'S-3')), false);
    // A refused Restart leaves the old log as it was; a Restart archives it and warns in the new one.
    const first = (await w.jobs.read('app', 'S-1'))!;
    await w.execution.abort('app', 'S-1', false);
    await putTask(w, 'S-1', 'overrides: implement:skills=nobody');
    await assert.rejects(w.execution.restart('app', 'S-1'), { code: 'invalid_content' });
    await warnedOnce(w, 'S-1');
    await putTask(w, 'S-1');
    const again = await w.execution.restart('app', 'S-1');
    assert.equal(again.state, 'working');
    assert.notEqual((await w.jobs.read('app', 'S-1'))!.created_at, first.created_at);
    await warnedOnce(w, 'S-1');
    // The job's engine decides, not the workspace's: a canary warns, a classic job beside it does not.
    await workflowWorkspace(w, 'classic');
    await putTask(w, 'S-4');
    await putTask(w, 'S-5');
    await w.execution.start('app', 'S-4', { canary: true });
    await warnedOnce(w, 'S-4');
    await w.execution.start('app', 'S-5');
    assert.deepEqual([(await w.jobs.read('app', 'S-5'))!.engine, await startWarnings(w, 'S-5')], ['classic', []]);
  } finally {
    await shutdown(w);
  }
});

test('a claim with a test command writes no warning, by hand, from the queue and at a Restart; a warning that cannot be written is logged and the Start goes on', TIMEOUT, async () => {
  const w = await world('wf-start-no-warning', { test_command: 'npm test' });
  const logged = mock.method(console, 'error', () => undefined);
  try {
    await workflowWorkspace(w);
    await putTask(w, 'S-6');
    await putTask(w, 'S-7');
    await w.execution.start('app', 'S-6');
    await w.execution.start('app', 'S-7', { queued: true });
    await w.execution.abort('app', 'S-7', false);
    await w.execution.restart('app', 'S-7');
    assert.deepEqual([await startWarnings(w, 'S-6'), await startWarnings(w, 'S-7')], [[], []]);
    // The command gone, and the log refusing the warning's line alone.
    await saveRegistry({ workspaces: { app: { read_checkout: w.repo, work_checkout: w.repo } } }, w.env.config);
    const append = w.execution.jobs.appendEvent.bind(w.execution.jobs);
    const full = new Error('no space left');
    w.execution.jobs.appendEvent = async (...args: Parameters<typeof append>) => {
      if ('type' in args[2] && args[2].type === 'start_warning') {
        throw full;
      }
      return append(...args);
    };
    await putTask(w, 'S-8');
    assert.equal((await w.execution.start('app', 'S-8')).state, 'working');
    assert.ok(logged.mock.calls.some((each) => each.arguments[0] === full));
    assert.deepEqual([await startWarnings(w, 'S-8'), (await eventTypes(w, 'S-8')).filter((type) => type === 'skills')], [[], ['skills']]);
  } finally {
    logged.mock.restore();
    await shutdown(w);
  }
});

test('a claim writes the warning of a message after the merge without an address once, on each engine, after the one of a missing test command; with the address in the environment file it writes none', TIMEOUT, async () => {
  const w = await world('wf-start-message-warning');
  try {
    await mkdir(join(w.env.config, 'workflows'), { recursive: true });
    await writeFile(join(w.env.config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\ninsert_after:\n  - {after: merge, step: {id: tell_team, executor: builtin, action: message, to: SF_TEAM_SECRET, text: "{ticket} is merged"}}\n');
    const missing = noAddressWarning('tell_team', 'SF_TEAM_SECRET');
    const texts = async (ticket: string): Promise<unknown[]> => (await startWarnings(w, ticket)).map(({ text }) => text);
    await putTask(w, 'S-9');
    await w.execution.start('app', 'S-9');
    assert.deepEqual([(await w.jobs.read('app', 'S-9'))!.engine, await texts('S-9')], ['classic', [missing]]);
    await workflowWorkspace(w);
    await putTask(w, 'S-10');
    await w.execution.start('app', 'S-10', { queued: true });
    assert.deepEqual([(await w.jobs.read('app', 'S-10'))!.engine, await texts('S-10')], ['workflow', [NO_TEST_COMMAND_WARNING, missing]]);
    await writeFile(join(w.env.config, 'auth.env'), 'SF_TEAM_SECRET=https://chat.invalid/services/T0/B0\n', { mode: 0o600 });
    await putTask(w, 'S-11');
    await w.execution.start('app', 'S-11');
    assert.deepEqual(await texts('S-11'), [NO_TEST_COMMAND_WARNING]);
  } finally {
    await shutdown(w);
  }
});

const BUDGET_OVERLAY = 'schema_version: 1\nextends: classic\nlimits: {calibrated_budget: true}\n';

test('budget fuse at the claim: opted-in manual and queued workflow claims freeze their fuse at their created_at (sparse: no thresholds; unpointed: missing_points), silently; an opted-out and a classic claim freeze none; Restart recalibrates at its new run', TIMEOUT, async () => {
  const w = await world('wf-budget-claims');
  try {
    await workflowWorkspace(w);
    // Opted out (no overlay): no fuse, the switch off.
    await putTask(w, 'F-0', 'points: 3');
    await w.execution.start('app', 'F-0');
    const off = (await readSnapshot(w, 'F-0')).payload;
    assert.deepEqual([Object.hasOwn(off, 'budget_fuse'), off.workflow.limits.calibrated_budget], [false, false]);
    await mkdir(join(w.env.config, 'workflows'), { recursive: true });
    await writeFile(join(w.env.config, 'workflows', 'app.yaml'), BUDGET_OVERLAY);
    await putTask(w, 'F-1', 'points: 3');
    await putTask(w, 'F-2');
    await w.execution.start('app', 'F-1');
    await w.execution.start('app', 'F-2', { queued: true });
    const first = (await w.jobs.read('app', 'F-1'))!;
    const fuse = (await readVerifiedSnapshot(w.jobs.dir('app', 'F-1'), 'workflow'))!.payload.budget_fuse!;
    assert.equal(fuse.window_end, first.created_at);
    assert.equal(Date.parse(fuse.window_end) - Date.parse(fuse.window_start), 90 * 24 * 3_600_000);
    assert.deepEqual([fuse.providers.claude.reason, fuse.providers.claude.stop, fuse.providers.codex.reason, fuse.coverage === null], ['insufficient_samples', null, 'insufficient_samples', false]);
    const queued = (await w.jobs.read('app', 'F-2'))!;
    const unpointed = (await readVerifiedSnapshot(w.jobs.dir('app', 'F-2'), 'workflow'))!.payload.budget_fuse!;
    assert.deepEqual([unpointed.window_end, unpointed.coverage, unpointed.providers.claude.reason], [queued.created_at, null, 'missing_points']);
    for (const ticket of ['F-0', 'F-1', 'F-2']) {
      assert.ok(!(await eventTypes(w, ticket)).includes('budget_calibration_off'), ticket);
    }
    // Restart: a new run, calibrated again at its own created_at.
    await w.execution.abort('app', 'F-1', false);
    await w.execution.restart('app', 'F-1');
    const again = (await w.jobs.read('app', 'F-1'))!;
    const refrozen = (await readVerifiedSnapshot(w.jobs.dir('app', 'F-1'), 'workflow'))!.payload.budget_fuse!;
    assert.notEqual(again.created_at, first.created_at);
    assert.equal(refrozen.window_end, again.created_at);
    // After the rollback a classic claim of the same overlay freezes no fuse and adds no note.
    await workflowWorkspace(w, 'classic');
    await putTask(w, 'F-3', 'points: 3');
    await w.execution.start('app', 'F-3');
    const classic = (await readSnapshot(w, 'F-3')).payload;
    assert.deepEqual([Object.hasOwn(classic, 'budget_fuse'), classic.workflow.limits.calibrated_budget, (await w.jobs.read('app', 'F-3'))!.engine], [false, true, 'classic']);
    assert.ok(!(await eventTypes(w, 'F-3')).includes('budget_calibration_off'));
  } finally {
    await shutdown(w);
  }
});

test('budget fuse at the claim: a Restart\'s claim prepared before the retirement: the selected engine must prepare; a workflow selection prepares the classic rollback best effort; a classic one prepares nothing of the workflow\'s', async () => {
  const asked: string[] = [];
  const prepare = (failing: 'classic' | 'workflow' | null) => async (engine: 'classic' | 'workflow'): Promise<Buffer> => {
    asked.push(engine);
    if (engine === failing) {
      throw new FactoryError('invalid_content', `${engine} does not validate`);
    }
    return Buffer.from(engine);
  };
  const both = await prepareRestartClaim('workflow', prepare(null));
  assert.deepEqual([restartClaimBytes(both, 'workflow').toString(), restartClaimBytes(both, 'classic').toString()], ['workflow', 'classic']);
  // The rollback's claim failed: kept; a rollback during the retirement meets that failure.
  const failedRollback = await prepareRestartClaim('workflow', prepare('classic'));
  assert.throws(() => restartClaimBytes(failedRollback, 'classic'), { code: 'invalid_content', message: 'classic does not validate' });
  // A classic selection reads nothing of the workflow's; a switch to it during the retirement refuses.
  asked.length = 0;
  const classic = await prepareRestartClaim('classic', prepare(null));
  assert.deepEqual([asked, restartClaimBytes(classic, 'classic').toString()], [['classic'], 'classic']);
  assert.throws(() => restartClaimBytes(classic, 'workflow'), { code: 'restart_failed' });
  // The selected engine failed: the Restart is refused before anything is retired.
  await assert.rejects(prepareRestartClaim('workflow', prepare('workflow')), { code: 'invalid_content' });
});

test('budget fuse at the claim: a Restart whose final claim breaks while its runner stops is refused once it drained, before the old worktree or branch is retired', TIMEOUT, async () => {
  const w = await world('wf-budget-restart-late');
  const original = ControlPart.prototype.endSession;
  try {
    await workflowWorkspace(w);
    await mkdir(join(w.env.config, 'workflows'), { recursive: true });
    await writeFile(join(w.env.config, 'workflows', 'app.yaml'), BUDGET_OVERLAY);
    await putTask(w, 'F-6', 'points: 3');
    await w.execution.start('app', 'F-6');
    await w.execution.abort('app', 'F-6', false);
    const old = (await w.jobs.read('app', 'F-6'))!;
    const bytes = await readFile(snapshotPath(w, 'F-6'));
    // The early probe passes; the overlay is broken while the runner stops.
    ControlPart.prototype.endSession = async function (this: ControlPart, ...args: Parameters<ControlPart['endSession']>) {
      await original.apply(this, args);
      await writeFile(join(w.env.config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\nlimits: {calibrated_budget: sometimes}\n');
    };
    await assert.rejects(w.execution.restart('app', 'F-6'), { code: 'invalid_content' });
    const kept = (await w.jobs.read('app', 'F-6'))!;
    assert.deepEqual([kept.state, kept.created_at], ['aborted', old.created_at]);
    assert.deepEqual(await readFile(snapshotPath(w, 'F-6')), bytes);
    assert.ok(old.worktree !== null && (await exists(old.worktree)), 'the old worktree stays');
    assert.equal(git(w.repo, 'branch', '--list', old.branch).trim().replace(/^[*+ ]+/, ''), old.branch);
  } finally {
    ControlPart.prototype.endSession = original;
    await shutdown(w);
  }
});

test('budget fuse at the claim: a Restart whose switch no longer validates is refused before anything is retired: the old run, its snapshot, worktree and branch stay', TIMEOUT, async () => {
  const w = await world('wf-budget-restart');
  try {
    await workflowWorkspace(w);
    await mkdir(join(w.env.config, 'workflows'), { recursive: true });
    await writeFile(join(w.env.config, 'workflows', 'app.yaml'), BUDGET_OVERLAY);
    await putTask(w, 'F-5', 'points: 3');
    await w.execution.start('app', 'F-5');
    await w.execution.abort('app', 'F-5', false);
    const old = (await w.jobs.read('app', 'F-5'))!;
    const bytes = await readFile(snapshotPath(w, 'F-5'));
    await writeFile(join(w.env.config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\nlimits: {calibrated_budget: sometimes}\n');
    await assert.rejects(w.execution.restart('app', 'F-5'), { code: 'invalid_content' });
    const kept = (await w.jobs.read('app', 'F-5'))!;
    assert.deepEqual([kept.state, kept.created_at], ['aborted', old.created_at]);
    assert.deepEqual(await readFile(snapshotPath(w, 'F-5')), bytes);
    assert.ok(old.worktree !== null && (await exists(old.worktree)), 'the old worktree stays');
    assert.equal(git(w.repo, 'branch', '--list', old.branch).trim().replace(/^[*+ ]+/, ''), old.branch);
  } finally {
    await shutdown(w);
  }
});

// ------------------------------------------------------------------ Restart's reversible retirement

// The Git calls the trap below recognizes: retirement's `branch --move <old> sf-retired/…` (by its
// backup destination), `worktree list --porcelain -z`, the discard's `branch -D sf-retired/…`, a
// branch tip lookup (`for-each-ref … refs/heads/<name>`, backups excluded), a HEAD inspection
// (`symbolic-ref -q HEAD`), `worktree repair`, `worktree unlock`, `worktree add`, `worktree lock`
// the restore's `branch --move sf-retired/… <old>` (unmove) and the branch check's
// `rev-parse --verify --quiet refs/heads/<name>` (verify, backups excluded).
type GitCall = 'move' | 'list' | 'delete' | 'tip' | 'head' | 'repair' | 'unlock' | 'add' | 'lock' | 'unmove' | 'verify';

interface TrapOptions {
  pause?: GitCall;
  // The match of pause that pauses (1: the first).
  nth?: number;
  fail?: GitCall | GitCall[];
  // With fail: only this match of the fail calls fails (1: the first); every other one runs.
  failNth?: number;
  failAfter?: GitCall;
  // A branch move that moves only the ref (update-ref), then exits 1: cut off before Git renames the branch's settings.
  refOnly?: GitCall;
  // With refOnly: the branch's settings under the name it moves from are removed too, so neither name keeps them.
  dropSettings?: boolean;
}

// A delegating git put first on PATH: the nth call of pause writes ready and waits for release;
// every call of fail (one call or several; with failNth only that match) exits 1 without running; every call of failAfter runs,
// then exits 1; refOnly and dropSettings as above. Every recognized call is logged ("<call> <last
// argument>", calls()). restore releases it and puts PATH back.
async function gitTrap(world: World, { pause, nth = 1, fail, failNth, failAfter, refOnly, dropSettings = false }: TrapOptions): Promise<{ ready: string; release: () => Promise<void>; restore: () => Promise<void>; calls: () => Promise<string[]> }> {
  const dir = join(world.env.home, `git-trap-${Date.now()}`);
  await mkdir(dir, { recursive: true });
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  const ready = join(dir, 'ready');
  const released = join(dir, 'release');
  const log = join(dir, 'calls');
  await writeFile(join(dir, 'git'), [
    '#!/bin/bash',
    'call=""',
    'last="${!#}"',
    'case " $* " in',
    '  *" branch --move sf-retired/"*) call=unmove ;;',
    '  *" branch --move "*) [[ "$last" == sf-retired/* ]] && call=move ;;',
    '  *" worktree lock "*) call=lock ;;',
    '  *" worktree list --porcelain -z "*) call=list ;;',
    '  *" branch -D sf-retired/"*) call=delete ;;',
    '  *" rev-parse --verify --quiet refs/heads/"*) [[ "$last" != refs/heads/sf-retired/* && "$last" != *^* ]] && call=verify ;;',
    '  *" for-each-ref "*) [[ "$last" == refs/heads/* && "$last" != refs/heads/sf-retired/* ]] && call=tip ;;',
    '  *" symbolic-ref -q HEAD "*) call=head ;;',
    '  *" worktree repair "*) call=repair ;;',
    '  *" worktree unlock "*) call=unlock ;;',
    '  *" worktree add "*) call=add ;;',
    'esac',
    `if [ -n "$call" ]; then echo "$call $last" >> "${log}"; fi`,
    `if [ -n "$call" ] && [ "$call" = "${pause ?? ''}" ]; then`,
    '  n=1',
    `  while ! mkdir "${dir}/seen-$n" 2>/dev/null; do n=$((n + 1)); done`,
    `  if [ "$n" = "${nth}" ]; then`,
    `    : > "${ready}"`,
    `    while [ ! -e "${released}" ]; do sleep 0.05; done`,
    '  fi',
    'fi',
    `if [ -n "$call" ] && [ "$call" = "${refOnly ?? ''}" ]; then`,
    '  from="${@: -2:1}"',
    `  oid=$("${real}" rev-parse --verify "refs/heads/$from") && "${real}" update-ref "refs/heads/$last" "$oid" && "${real}" update-ref -d "refs/heads/$from"`,
    ...(dropSettings ? [`  "${real}" config --remove-section "branch.$from"`] : []),
    '  echo "git trap: $call cut off after the ref moved" >&2; exit 1',
    'fi',
    `if [ -n "$call" ] && [[ " ${[fail ?? []].flat().join(' ')} " == *" $call "* ]]; then`,
    ...(failNth === undefined ? [] : [
      '  n=1',
      `  while ! mkdir "${dir}/failed-$n" 2>/dev/null; do n=$((n + 1)); done`,
      `  if [ "$n" = "${failNth}" ]; then echo "git trap: $call refused" >&2; exit 1; fi`,
    ]),
    ...(failNth === undefined ? ['  echo "git trap: $call refused" >&2; exit 1'] : []),
    'fi',
    `if [ -n "$call" ] && [ "$call" = "${failAfter ?? ''}" ]; then "${real}" "$@" >/dev/null 2>&1; echo "git trap: $call failed after its change" >&2; exit 1; fi`,
    `exec "${real}" "$@"`,
    '',
  ].join('\n'), { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${path ?? ''}`;
  const release = (): Promise<void> => writeFile(released, '');
  return { ready, release, calls: async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter((line) => line !== ''), restore: async () => {
    await release();
    process.env.PATH = path;
  } };
}

type Outcome = { result: Awaited<ReturnType<Execution['restart']>> } | { error: unknown };

// A Restart held in Git at call (after its claim was prepared, before the final engine selection)
// while during runs; its outcome once released, with the trap's log of recognized calls. options:
// the trap's others (nth: which match of call pauses).
async function pausedRestart(world: World, ticket: string, keepFiles: boolean, call: GitCall, during: () => Promise<void>, options: Omit<TrapOptions, 'pause'> = {}): Promise<Outcome & { calls: string[] }> {
  const trap = await gitTrap(world, { ...options, pause: call });
  try {
    let settled = false;
    const outcome = world.execution.restart('app', ticket, keepFiles).then((result): Outcome => ({ result }), (error: unknown): Outcome => ({ error })).finally(() => {
      settled = true;
    });
    while (!settled && !(await exists(trap.ready))) {
      await new Promise((done) => setTimeout(done, 50));
    }
    assert.equal(settled, false, `the Restart did not pause at ${call}`);
    await during();
    await trap.release();
    return { ...(await outcome), calls: await trap.calls() };
  } finally {
    await trap.restore();
  }
}

function refusalOf(outcome: Outcome): { code: string; message: string } {
  assert.ok('error' in outcome, `the Restart was not refused: ${JSON.stringify(outcome)}`);
  const { code, message } = outcome.error as { code: string; message: string };
  return { code, message };
}

// Every kind of change in the old worktree: staged, unstaged, untracked, ignored, and an
// initialized submodule with a change of its own (submodule; a Restart --keep-files refuses one).
async function dirty(world: World, worktree: string, { submodule = true }: { submodule?: boolean } = {}): Promise<void> {
  if (submodule) {
    const sub = join(world.env.home, `sub-${basename(worktree)}`);
    git(world.env.home, 'init', '-q', '-b', 'main', sub);
    await writeFile(join(sub, 's.txt'), 's\n');
    git(sub, 'add', '.');
    git(sub, 'commit', '-q', '-m', 'sub');
    git(worktree, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'sub');
    await writeFile(join(worktree, 'sub', 's.txt'), 'changed in the submodule\n');
  }
  await writeFile(join(worktree, 'staged.txt'), 'staged\n');
  git(worktree, 'add', 'staged.txt');
  await writeFile(join(worktree, 'README.md'), 'unstaged\n');
  await writeFile(join(worktree, 'untracked.txt'), 'untracked\n');
  await writeFile(join(worktree, 'ignored.log'), 'ignored\n');
}

// What a complete reversal leaves as it was: the old run's job.json and snapshot bytes, its archives,
// the checkout's registrations, refs and branch settings, the old worktree's HEAD, status (ignored
// files included), index and submodule, the kept files' staging and any hold beside the worktree.
async function oldRun(world: World, ticket: string, worktree: string): Promise<Record<string, unknown>> {
  const dir = world.jobs.dir('app', ticket);
  const there = await exists(worktree);
  return {
    job: (await readFile(join(dir, 'job.json'))).toString('base64'),
    snapshot: (await readFile(join(dir, 'workflow.snapshot.json'))).toString('base64'),
    archives: (await readdir(join(world.env.state, 'jobs', 'app'))).filter((name) => name.startsWith(`${ticket}.`)),
    worktrees: git(world.repo, 'worktree', 'list', '--porcelain'),
    refs: git(world.repo, 'for-each-ref', '--format=%(refname) %(objectname)'),
    config: spawnSync('git', ['config', '--get-regexp', '^branch\\.'], { cwd: world.repo, encoding: 'utf8' }).stdout,
    head: there ? `${spawnSync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: worktree, encoding: 'utf8' }).stdout}${git(worktree, 'rev-parse', 'HEAD')}` : null,
    status: there ? git(worktree, 'status', '--porcelain', '--ignored', '--untracked-files=all') : null,
    index: there ? git(worktree, 'diff', '--cached') : null,
    sub: (await exists(join(worktree, 'sub'))) ? git(join(worktree, 'sub'), 'status', '--porcelain') : null,
    staging: (await readdir(join(world.env.state, 'tmp')).catch(() => [] as string[])).filter((name) => name.startsWith(`restart-${ticket}-`)),
    holds: (await readdir(dirname(worktree)).catch(() => [] as string[])).filter((name) => name.startsWith('.retired-')),
  };
}

// A started and aborted job of the ticket (the workspace's engine as it is).
async function abortedJob(world: World, ticket: string): Promise<Job> {
  await putTask(world, ticket);
  await world.execution.start('app', ticket);
  await world.execution.abort('app', ticket, false);
  return (await world.jobs.read('app', ticket))!;
}

async function breakEngineSettings(world: World): Promise<void> {
  await mkdir(join(world.env.state, 'workspace-engines'), { recursive: true, mode: 0o700 });
  await writeFile(join(world.env.state, 'workspace-engines', 'app.json'), 'not json');
}

test('retirement: a Restart refused at its last check (the overlay broken while Git sets the branch aside: invalid_content) puts the old run back whole with --keep-files: job, snapshot, registration, HEAD, tip, staged, unstaged, untracked and ignored changes, no archive, no staging', TIMEOUT, async () => {
  const w = await world('wf-retire-routing');
  try {
    await workflowWorkspace(w);
    const old = await abortedJob(w, 'V-1');
    await dirty(w, old.worktree!, { submodule: false });
    const before = await oldRun(w, 'V-1', old.worktree!);
    const outcome = await pausedRestart(w, 'V-1', true, 'move', async () => {
      await mkdir(join(w.env.config, 'workflows'), { recursive: true });
      await writeFile(join(w.env.config, 'workflows', 'app.yaml'), 'schema_version: [\n');
    });
    const refusal = refusalOf(outcome);
    assert.equal(refusal.code, 'invalid_content', refusal.message);
    assert.doesNotMatch(refusal.message, /Recovery|files kept/);
    assert.deepEqual(await oldRun(w, 'V-1', old.worktree!), before);
  } finally {
    await shutdown(w);
  }
});

test('a workflow file changed between the routing check and the snapshot, against another of the Task\'s overrides, refuses Start and either preparation of a Restart (workflow_routing_variant) before anything is created or retired; a snapshot never holds the Task\'s choice against its files', TIMEOUT, async () => {
  const w = await world('wf-routing-frozen');
  const original = DesignFreeze.prototype.prepare;
  const file = (simplify: string): Promise<void> => writeFile(join(w.env.config, 'workflows', 'app.yaml'), `schema_version: 1\nextends: classic\nsteps:\n  simplify: {${simplify}}\n`);
  // The file turned off as the nth snapshot of the next claim is prepared: after its routing check, before its read.
  const turnedOffAt = async (nth: number): Promise<void> => {
    await file('model: opus');
    let asked = 0;
    DesignFreeze.prototype.prepare = async function (this: DesignFreeze, ...args: Parameters<DesignFreeze['prepare']>) {
      asked += 1;
      await (asked === nth ? file('enabled: false') : undefined);
      return original.apply(this, args);
    };
  };
  const refusal = { code: 'workflow_routing_variant', message: 'A workflow claim runs the workspace\'s routing; the Task changes simplify:enabled (only model, effort and skills overrides are allowed).' };
  try {
    await workflowWorkspace(w);
    await mkdir(join(w.env.config, 'workflows'), { recursive: true });
    await putTask(w, 'V-30', 'overrides: simplify:enabled=true');
    await turnedOffAt(1);
    await assert.rejects(w.execution.start('app', 'V-30'), refusal);
    assert.equal(await w.jobs.read('app', 'V-30'), undefined);
    // The files the Task agrees with: the claim goes on.
    await turnedOffAt(0);
    await w.execution.start('app', 'V-30');
    await w.execution.abort('app', 'V-30', false);
    const old = (await w.jobs.read('app', 'V-30'))!;
    const before = await oldRun(w, 'V-30', old.worktree!);
    // The probe's snapshot, then the final claim's.
    for (const nth of [1, 2]) {
      await turnedOffAt(nth);
      assert.deepEqual(refusalOf(await settle(w.execution.restart('app', 'V-30'))), refusal, `snapshot ${nth}`);
      assert.deepEqual(await oldRun(w, 'V-30', old.worktree!), before, `snapshot ${nth}`);
    }
  } finally {
    DesignFreeze.prototype.prepare = original;
    await shutdown(w);
  }
});

test('retirement: engine settings broken while Git sets the branch aside refuse with engine_settings_invalid and the old run is put back whole without --keep-files', TIMEOUT, async () => {
  const w = await world('wf-retire-settings');
  try {
    const old = await abortedJob(w, 'V-2');
    await dirty(w, old.worktree!);
    const before = await oldRun(w, 'V-2', old.worktree!);
    const refusal = refusalOf(await pausedRestart(w, 'V-2', false, 'move', () => breakEngineSettings(w)));
    assert.equal(refusal.code, 'engine_settings_invalid', refusal.message);
    assert.doesNotMatch(refusal.message, /Recovery/);
    assert.deepEqual(await oldRun(w, 'V-2', old.worktree!), before);
  } finally {
    await shutdown(w);
  }
});

test('retirement: a recorded switch to classic while Git sets the branch aside archives the old run and launches classic at the same path and branch; the hold is dropped', TIMEOUT, async () => {
  const w = await world('wf-retire-rollback');
  try {
    await workflowWorkspace(w);
    const old = await abortedJob(w, 'V-3');
    const outcome = await pausedRestart(w, 'V-3', false, 'move', async () => {
      const written = await setWorkspaceEngine('app', { mode: 'classic' }, 'cli', { root: w.env.state, configRoot: w.env.config });
      assert.equal(written.changed, true);
    });
    assert.ok('result' in outcome, JSON.stringify(outcome));
    const { result } = outcome;
    assert.deepEqual([result.worktree, result.branch, result.branch_deleted, result.state], [old.worktree, old.branch, old.branch, 'working']);
    const job = (await w.jobs.read('app', 'V-3'))!;
    assert.deepEqual([job.engine, job.created_at !== old.created_at], ['classic', true]);
    assert.equal((await readdir(join(w.env.state, 'jobs', 'app'))).filter((name) => name.startsWith('V-3.')).length, 1);
    assert.deepEqual((await readdir(dirname(old.worktree!))).filter((name) => name.startsWith('.retired-')), []);
    assert.equal(git(w.repo, 'for-each-ref', 'refs/heads/sf-retired/'), '');
    assert.equal(git(old.worktree!, 'symbolic-ref', 'HEAD').trim(), `refs/heads/${old.branch}`);
    assert.doesNotMatch(git(w.repo, 'worktree', 'list', '--porcelain'), /locked/);
  } finally {
    await shutdown(w);
  }
});

test('retirement: a switch to classic whose rollback claim could not be prepared refuses with that failure after the switch, and the old run is put back', TIMEOUT, async () => {
  const w = await world('wf-retire-rollback-failed');
  const original = ClaimBudgets.prototype.prepare;
  let armed = false;
  ClaimBudgets.prototype.prepare = async function (this: ClaimBudgets, ...args: Parameters<ClaimBudgets['prepare']>) {
    if (armed && args[0] === 'classic') {
      throw new FactoryError('budget_unavailable', 'The classic claim could not be prepared.');
    }
    return original.apply(this, args);
  };
  try {
    await workflowWorkspace(w);
    const old = await abortedJob(w, 'V-4');
    const before = await oldRun(w, 'V-4', old.worktree!);
    armed = true;
    const refusal = refusalOf(await pausedRestart(w, 'V-4', false, 'move', async () => {
      await setWorkspaceEngine('app', { mode: 'classic' }, 'cli', { root: w.env.state, configRoot: w.env.config });
    }));
    assert.deepEqual(refusal, { code: 'budget_unavailable', message: 'The classic claim could not be prepared.' });
    assert.deepEqual(await oldRun(w, 'V-4', old.worktree!), before);
  } finally {
    ClaimBudgets.prototype.prepare = original;
    await shutdown(w);
  }
});

test('retirement: a recorded switch to workflow while Git sets the branch aside refuses a classic Restart (restart_failed) and the old run is put back', TIMEOUT, async () => {
  const w = await world('wf-retire-activation');
  try {
    const factory = join(w.env.home, 'factory-checkout');
    await mkdir(factory, { recursive: true });
    await saveRegistry({ workspaces: { app: { read_checkout: w.repo, work_checkout: w.repo }, 'software-factory': { read_checkout: factory, work_checkout: factory } } }, w.env.config);
    const at = '2026-12-12T10:00:00.000Z';
    await mkdir(join(w.env.state, 'workspace-engines'), { recursive: true, mode: 0o700 });
    await writeFile(join(w.env.state, 'workspace-engines', 'software-factory.json'), JSON.stringify({
      schema_version: 1, workspace: 'software-factory', mode: 'workflow', revision: 1, history: [{ mode: 'workflow', revision: 1, at, actor: 'user', via: 'cli', canaries: [`F-1@${at}`, `F-2@${at}`] }],
    }), { mode: 0o600 });
    const old = await abortedJob(w, 'V-5');
    assert.equal(old.engine, 'classic');
    // Two eligible canaries of app at its current classic revision (0).
    for (const ticket of ['C-1', 'C-2']) {
      await w.jobs.write({
        workspace: 'app', ticket, branch: `${ticket}-x`, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null,
        prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, state: 'ready_for_human_review', iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null,
        created_at: at, updated_at: at, mr: null, engine: 'workflow', canary_revision: 0,
      } as Job);
    }
    const before = await oldRun(w, 'V-5', old.worktree!);
    const options = { root: w.env.state, configRoot: w.env.config };
    const refusal = refusalOf(await pausedRestart(w, 'V-5', false, 'move', async () => {
      const digest = (await inspectWorkspaceEngine('app', ['C-1', 'C-2'], options)).inspection_sha256;
      assert.ok(digest !== null);
      const written = await setWorkspaceEngine('app', { mode: 'workflow', yes: true, canaries: [`C-1@${at}`, `C-2@${at}`], inspection_sha256: digest }, 'cli', options);
      assert.deepEqual([written.mode, written.changed], ['workflow', true]);
    }));
    assert.deepEqual(refusal, { code: 'restart_failed', message: 'The workspace switched to the workflow engine while the old run was retired; restart the job again.' });
    assert.deepEqual(await oldRun(w, 'V-5', old.worktree!), before);
  } finally {
    await shutdown(w);
  }
});

test('retirement: a branch move that fails after the worktree was moved aside is undone: restart_failed naming the step, the old run as it was, no staging', TIMEOUT, async () => {
  const w = await world('wf-retire-compensate');
  try {
    const old = await abortedJob(w, 'V-6');
    await dirty(w, old.worktree!, { submodule: false });
    const before = await oldRun(w, 'V-6', old.worktree!);
    const trap = await gitTrap(w, { fail: 'move' });
    let refusal: { code: string; message: string };
    try {
      refusal = refusalOf(await w.execution.restart('app', 'V-6', true).then((result): Outcome => ({ result }), (error: unknown): Outcome => ({ error })));
    } finally {
      await trap.restore();
    }
    assert.equal(refusal.code, 'restart_failed');
    assert.match(refusal.message, new RegExp(`^The restart failed while moving the branch ${old.branch} aside: git branch --move ${old.branch} sf-retired/app/V-6-[0-9a-f]{8} failed: git trap: move refused\\. Everything was put back; the old worktree and branch are as they were\\.$`));
    assert.deepEqual(await oldRun(w, 'V-6', old.worktree!), before);
  } finally {
    await shutdown(w);
  }
});

test('retirement: a final refusal that finds the original path taken keeps its code, names the hold and keeps the staged files', TIMEOUT, async () => {
  const w = await world('wf-retire-occupied');
  try {
    const old = await abortedJob(w, 'V-7');
    await writeFile(join(old.worktree!, 'kept.txt'), 'kept\n');
    const job = await readFile(join(w.jobs.dir('app', 'V-7'), 'job.json'));
    const refusal = refusalOf(await pausedRestart(w, 'V-7', true, 'move', async () => {
      await mkdir(old.worktree!, { recursive: true });
      await writeFile(join(old.worktree!, 'other.txt'), 'someone else\n');
      await breakEngineSettings(w);
    }));
    assert.equal(refusal.code, 'engine_settings_invalid');
    const found = new RegExp(`^workspace-engines/app\\.json is not JSON; fix or remove it \\(missing is classic\\)\\. Restoring the old worktree and branch failed while checking that the original names are free: the old worktree's path is taken\\. Recovery: the old worktree is held at (\\S+); the old branch ${old.branch} is kept as (sf-retired/app/V-7-[0-9a-f]{8}) \\(([0-9a-f]{40})\\)\\. The files kept from the old worktree are in (\\S+)\\.$`).exec(refusal.message);
    assert.ok(found !== null, refusal.message);
    const [, held, backup, tip, kept] = found;
    assert.equal(await readFile(join(held!, 'kept.txt'), 'utf8'), 'kept\n');
    assert.equal(git(w.repo, 'rev-parse', backup!).trim(), tip);
    assert.equal(await readFile(join(kept!, 'kept.txt'), 'utf8'), 'kept\n');
    assert.equal(await readFile(join(old.worktree!, 'other.txt'), 'utf8'), 'someone else\n');
    assert.deepEqual(await readFile(join(w.jobs.dir('app', 'V-7'), 'job.json')), job);
    assert.equal(git(w.repo, 'branch', '--list', old.branch).trim(), '');
  } finally {
    await shutdown(w);
  }
});

test('retirement: a backup branch that cannot be deleted after the claim is logged with its location; the launch goes on and branch_deleted names the freed branch', TIMEOUT, async () => {
  const w = await world('wf-retire-discard');
  const logged = mock.method(console, 'error', () => undefined);
  try {
    const old = await abortedJob(w, 'V-8');
    const tip = git(w.repo, 'rev-parse', old.branch).trim();
    const trap = await gitTrap(w, { fail: 'delete' });
    let result: Awaited<ReturnType<Execution['restart']>>;
    try {
      result = await w.execution.restart('app', 'V-8');
    } finally {
      await trap.restore();
    }
    assert.deepEqual([result.state, result.worktree, result.branch, result.branch_deleted], ['working', old.worktree, old.branch, old.branch]);
    const backups = git(w.repo, 'for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads/sf-retired/').trim();
    assert.match(backups, new RegExp(`^sf-retired/app/V-8-[0-9a-f]{8} ${tip}$`));
    const warning = logged.mock.calls.map((each) => String(each.arguments[0])).find((text) => text.includes('not fully discarded'));
    assert.match(warning ?? '', new RegExp(`^app/V-8: The old run's hold was not fully discarded: git branch -D ${backups.split(' ')[0]} failed: git trap: delete refused\\. Recovery: the old branch ${old.branch} is kept as ${backups.split(' ')[0]} \\(${tip}\\)\\.$`));
    assert.deepEqual((await readdir(dirname(old.worktree!))).filter((name) => name.startsWith('.retired-')), []);
  } finally {
    logged.mock.restore();
    await shutdown(w);
  }
});

test('retirement: a detached old worktree whose branch is gone is put back detached, the branch not recreated (paused at retirement\'s first worktree list, --keep-files staging removed)', TIMEOUT, async () => {
  const w = await world('wf-retire-detached');
  try {
    const old = await abortedJob(w, 'V-9');
    git(old.worktree!, 'checkout', '-q', '--detach');
    git(w.repo, 'branch', '-D', old.branch);
    const before = await oldRun(w, 'V-9', old.worktree!);
    // With --keep-files the first worktree list is checkRetirable's, before preparation: the second is retirement's.
    const outcome = await pausedRestart(w, 'V-9', true, 'list', () => breakEngineSettings(w), { nth: 2 });
    const refusal = refusalOf(outcome);
    assert.equal(refusal.code, 'engine_settings_invalid', refusal.message);
    // Retired after the pause (locked, moved aside and repaired to the hold), then put back (repaired at its path, unlocked).
    // Branch lookups left out: the branch check's and retirement's confirmation that the branch is absent.
    assert.deepEqual(outcome.calls.filter((call) => !/^(verify|tip) /.test(call)).slice(0, 3), ['list -z', 'list -z', `lock ${old.worktree}`]);
    const moves = outcome.calls.filter((call) => /^(lock|repair|unlock|move|unmove) /.test(call));
    assert.equal(moves.length, 4, moves.join('\n'));
    assert.equal(moves[0], `lock ${old.worktree}`);
    assert.match(moves[1]!, new RegExp(`^repair ${dirname(old.worktree!)}/\\.retired-V-9-[0-9a-f]{8}$`));
    assert.deepEqual(moves.slice(2), [`repair ${old.worktree}`, `unlock ${old.worktree}`]);
    assert.equal(spawnSync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: old.worktree! }).status, 1);
    assert.equal(git(w.repo, 'branch', '--list', old.branch).trim(), '');
    assert.deepEqual(await oldRun(w, 'V-9', old.worktree!), before);
    assert.match(before.worktrees as string, /\ndetached\n/);
  } finally {
    await shutdown(w);
  }
});

test('retirement: with the old directory and branch both gone, the stale registration is held and put back and an unrelated stale one is never pruned; neither directory nor branch is recreated', TIMEOUT, async () => {
  const w = await world('wf-retire-stale');
  try {
    const old = await abortedJob(w, 'V-10');
    const unrelated = join(w.env.home, 'unrelated');
    git(w.repo, 'worktree', 'add', '-q', '--detach', unrelated);
    await rm(unrelated, { recursive: true, force: true });
    await rm(old.worktree!, { recursive: true, force: true });
    git(w.repo, 'update-ref', '-d', `refs/heads/${old.branch}`);
    const before = await oldRun(w, 'V-10', old.worktree!);
    assert.equal((before.worktrees as string).match(/^prunable /gm)?.length, 2);
    const refusal = refusalOf(await pausedRestart(w, 'V-10', false, 'list', () => breakEngineSettings(w)));
    assert.equal(refusal.code, 'engine_settings_invalid', refusal.message);
    assert.deepEqual(await oldRun(w, 'V-10', old.worktree!), before);
    assert.equal(await exists(old.worktree!), false);
  } finally {
    await shutdown(w);
  }
});

const settle = <T>(work: Promise<T>): Promise<{ result: T } | { error: unknown }> => work.then((result) => ({ result }), (error: unknown) => ({ error }));

// work with the git trap of options first on PATH; PATH put back after.
async function trapped<T>(world: World, options: Parameters<typeof gitTrap>[1], work: () => Promise<T>): Promise<T> {
  const trap = await gitTrap(world, options);
  try {
    return await work();
  } finally {
    await trap.restore();
  }
}

async function restoreFailure(retired: Parameters<typeof restoreRetiredWorktree>[0]): Promise<RetirementError> {
  const error = await restoreRetiredWorktree(retired).then(() => undefined, (failure: unknown) => failure);
  assert.ok(error instanceof RetirementError, `the restore did not fail with a RetirementError: ${String(error)}`);
  assert.equal(error.restored, false);
  return error;
}

test('retirement: a tip lookup of the old branch that fails after the branch check passed refuses the Restart before any change (restart_failed, restored), the old run as it was', TIMEOUT, async () => {
  const w = await world('wf-retire-tip');
  try {
    const old = await abortedJob(w, 'V-11');
    const before = await oldRun(w, 'V-11', old.worktree!);
    const outcome = await trapped(w, { fail: 'tip' }, () => settle(w.execution.restart('app', 'V-11')));
    const refusal = refusalOf(outcome);
    assert.equal(refusal.code, 'restart_failed');
    assert.match(refusal.message, new RegExp(`^The restart was refused: inspecting the old worktree failed: git for-each-ref \\S+ refs/heads/${old.branch} failed: git trap: tip refused\\. Nothing was changed\\.$`));
    assert.equal((outcome as { error: RetirementError }).error.restored, true);
    assert.deepEqual(await oldRun(w, 'V-11', old.worktree!), before);
  } finally {
    await shutdown(w);
  }
});

test('retirement: a branch check under the retirement\'s Git lock that fails to look up the existing branch refuses the Restart before any change once the branch is found (restart_failed, restored), the old run as it was', TIMEOUT, async () => {
  const w = await world('wf-retire-verify');
  try {
    const old = await abortedJob(w, 'V-30');
    await writeFile(join(old.worktree!, 'kept.txt'), 'kept\n');
    const before = await oldRun(w, 'V-30', old.worktree!);
    // The first lookup is the Restart's own branch check, the second the one repeated under the retirement's Git lock.
    const outcome = await trapped(w, { fail: 'verify', failNth: 2 }, () => settle(w.execution.restart('app', 'V-30', true)));
    const refusal = refusalOf(outcome);
    assert.equal(refusal.code, 'restart_failed');
    assert.equal(refusal.message, `The restart was refused: the branch ${old.branch} exists, though the branch check found none; run the restart again. Nothing was changed.`);
    assert.equal((outcome as { error: RetirementError }).error.restored, true);
    assert.deepEqual(await oldRun(w, 'V-30', old.worktree!), before);
    assert.equal((await w.jobs.read('app', 'V-30'))!.state, 'aborted');
  } finally {
    await shutdown(w);
  }
});

test('retirement: a restore never moves back a backup whose tip changed nor counts a removed backup as restored; the other steps still put the worktree back', TIMEOUT, async () => {
  const w = await world('wf-retire-backup-changed');
  try {
    const old = await abortedJob(w, 'V-12');
    const tip = git(w.repo, 'rev-parse', old.branch).trim();
    const retired = await retireWorktree(w.repo, old.worktree!, old.branch, 'app', 'V-12');
    const moved = git(w.repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit-tree', `${tip}^{tree}`, '-p', tip, '-m', 'moved').trim();
    git(w.repo, 'update-ref', `refs/heads/${retired.backup}`, moved);
    const changed = await restoreFailure(retired);
    for (const part of [
      `moving the branch ${old.branch} back (${retired.backup} points at ${moved}, not at ${tip}; it was left as it is)`,
      `the branch ${old.branch} is not back`,
      `Recovery: the old branch ${old.branch} is kept as ${retired.backup} (${moved}).`,
    ]) {
      assert.ok(changed.message.includes(part), `${part}\nnot in\n${changed.message}`);
    }
    assert.equal(git(w.repo, 'rev-parse', retired.backup).trim(), moved);
    assert.equal(git(w.repo, 'branch', '--list', old.branch).trim(), '');
    // The steps after the branch went on: the worktree is back at its path, registered and unlocked.
    assert.deepEqual([await exists(retired.held!), await exists(join(old.worktree!, 'README.md'))], [false, true]);
    assert.match(git(w.repo, 'worktree', 'list', '--porcelain'), new RegExp(`^worktree ${old.worktree}$`, 'm'));
    assert.doesNotMatch(git(w.repo, 'worktree', 'list', '--porcelain'), /^locked/m);

    const gone = await abortedJob(w, 'V-13');
    const removed = await retireWorktree(w.repo, gone.worktree!, gone.branch, 'app', 'V-13');
    git(w.repo, 'update-ref', '-d', `refs/heads/${removed.backup}`);
    const lost = await restoreFailure(removed);
    assert.ok(lost.message.startsWith('Restoring the old worktree and branch failed while checking the result: '), lost.message);
    assert.ok(lost.message.includes(`the branch ${gone.branch} is not back`), lost.message);
    assert.doesNotMatch(lost.message, /Recovery/);
    assert.equal(await exists(join(gone.worktree!, 'README.md')), true);
  } finally {
    await shutdown(w);
  }
});

test('retirement: a HEAD inspection that fails during a restore is reported, not ignored; run again it puts the retargeted HEAD back without creating the branch', TIMEOUT, async () => {
  const w = await world('wf-retire-head');
  try {
    const old = await abortedJob(w, 'V-14');
    git(w.repo, 'update-ref', '-d', `refs/heads/${old.branch}`);
    const retired = await retireWorktree(w.repo, old.worktree!, null, 'app', 'V-14');
    assert.equal(retired.retarget, `refs/heads/${old.branch}`);
    const error = await trapped(w, { fail: 'head' }, () => restoreFailure(retired));
    for (const part of [
      'failed while retargeting the held HEAD back (git symbolic-ref -q HEAD failed: git trap: head refused)',
      'the old worktree\'s HEAD could not be inspected (git symbolic-ref -q HEAD failed: git trap: head refused)',
    ]) {
      assert.ok(error.message.includes(part), `${part}\nnot in\n${error.message}`);
    }
    await restoreRetiredWorktree(retired);
    assert.equal(git(old.worktree!, 'symbolic-ref', 'HEAD').trim(), `refs/heads/${old.branch}`);
    assert.equal(git(w.repo, 'for-each-ref', `refs/heads/${old.branch}`, 'refs/heads/sf-retired/'), '');
  } finally {
    await shutdown(w);
  }
});

test('retirement: a restore that finds a branch created since on the absent ref the held HEAD was on leaves that branch and the hold as they are (restored false, the hold named); once the branch is gone again it puts the HEAD back', TIMEOUT, async () => {
  const w = await world('wf-retire-absent-created');
  try {
    const old = await abortedJob(w, 'V-33');
    git(w.repo, 'update-ref', '-d', `refs/heads/${old.branch}`);
    const retired = await retireWorktree(w.repo, old.worktree!, null, 'app', 'V-33');
    assert.equal(retired.retarget, `refs/heads/${old.branch}`);
    const other = git(w.repo, 'commit-tree', 'HEAD^{tree}', '-m', 'someone else\'s').trim();
    git(w.repo, 'update-ref', `refs/heads/${old.branch}`, other);
    const error = await restoreFailure(retired);
    assert.equal(error.message, `Restoring the old worktree and branch failed while checking that the original names are free: the branch ${old.branch} is taken, though the old worktree's HEAD was on it while it was absent. Recovery: the old worktree is held at ${retired.held}.`);
    assert.equal(git(w.repo, 'rev-parse', `refs/heads/${old.branch}`).trim(), other);
    assert.equal(git(retired.held!, 'symbolic-ref', 'HEAD').trim(), `refs/heads/${retired.backup}`);
    assert.equal(await exists(old.worktree!), false);
    assert.match(git(w.repo, 'worktree', 'list', '--porcelain'), new RegExp(`^locked ${retired.reason}$`, 'm'));
    git(w.repo, 'update-ref', '-d', `refs/heads/${old.branch}`);
    await restoreRetiredWorktree(retired);
    assert.equal(git(old.worktree!, 'symbolic-ref', 'HEAD').trim(), `refs/heads/${old.branch}`);
    assert.equal(git(w.repo, 'for-each-ref', `refs/heads/${old.branch}`, 'refs/heads/sf-retired/'), '');
  } finally {
    await shutdown(w);
  }
});

test('retirement: a branch created on the absent ref while the restore runs (after its names were checked) makes the restoration incomplete, naming the branch', TIMEOUT, async () => {
  const w = await world('wf-retire-absent-race');
  try {
    const old = await abortedJob(w, 'V-34');
    git(w.repo, 'update-ref', '-d', `refs/heads/${old.branch}`);
    const retired = await retireWorktree(w.repo, old.worktree!, null, 'app', 'V-34');
    const other = git(w.repo, 'commit-tree', 'HEAD^{tree}', '-m', 'someone else\'s').trim();
    // Paused at the restore's repair of the original registration: the HEAD is back on the absent ref by then.
    const trap = await gitTrap(w, { pause: 'repair' });
    let error: unknown;
    try {
      let settled = false;
      const pending = restoreRetiredWorktree(retired).then(() => undefined, (failure: unknown) => failure).finally(() => {
        settled = true;
      });
      while (!settled && !(await exists(trap.ready))) {
        await new Promise((done) => setTimeout(done, 50));
      }
      assert.equal(settled, false, 'the restore did not pause at its repair');
      git(w.repo, 'update-ref', `refs/heads/${old.branch}`, other);
      await trap.release();
      error = await pending;
    } finally {
      await trap.restore();
    }
    assert.ok(error instanceof RetirementError, String(error));
    assert.equal(error.restored, false);
    assert.equal(error.message, `Restoring the old worktree and branch failed while checking the result: the branch ${old.branch} exists (${other}), though it was absent when the old worktree's HEAD was set aside.`);
    assert.equal(git(w.repo, 'rev-parse', `refs/heads/${old.branch}`).trim(), other);
  } finally {
    await shutdown(w);
  }
});

test('retirement: a directory put at the original path while the restore moves the branch back (after its names were checked) is never replaced: it and the hold stay, the restoration is incomplete; once it is gone a second restore puts the old run back', TIMEOUT, async () => {
  const w = await world('wf-retire-path-race');
  try {
    const old = await abortedJob(w, 'V-37');
    await dirty(w, old.worktree!);
    const before = await oldRun(w, 'V-37', old.worktree!);
    const retired = await retireWorktree(w.repo, old.worktree!, old.branch, 'app', 'V-37');
    // Paused at the restore's move back of the branch: the original path was found free before it.
    const trap = await gitTrap(w, { pause: 'unmove' });
    let error: unknown;
    try {
      let settled = false;
      const pending = restoreRetiredWorktree(retired).then(() => undefined, (failure: unknown) => failure).finally(() => {
        settled = true;
      });
      while (!settled && !(await exists(trap.ready))) {
        await new Promise((done) => setTimeout(done, 50));
      }
      assert.equal(settled, false, 'the restore did not pause at its move back of the branch');
      await mkdir(old.worktree!);
      await trap.release();
      error = await pending;
    } finally {
      await trap.restore();
    }
    assert.ok(error instanceof RetirementError, String(error));
    assert.equal(error.restored, false);
    assert.equal(error.message, `Restoring the old worktree and branch failed while moving the old worktree back (the old worktree's path is taken; what is there was left as it is): the old worktree is not back at ${old.worktree}. Recovery: the old worktree is held at ${retired.held}.`);
    // The occupant stays as it was (empty), the hold keeps the old worktree with its registration and the restart's lock.
    assert.deepEqual(await readdir(old.worktree!), []);
    assert.equal(await readFile(join(retired.held!, 'untracked.txt'), 'utf8'), 'untracked\n');
    assert.match(git(w.repo, 'worktree', 'list', '--porcelain'), new RegExp(`worktree ${retired.held}\\n[^]*?locked sf restart: held at ${retired.held}`));
    // As the message says: the path freed, the restore run again puts the old run back whole.
    await rm(old.worktree!, { recursive: true });
    await restoreRetiredWorktree(retired);
    assert.deepEqual(await oldRun(w, 'V-37', old.worktree!), before);
  } finally {
    await shutdown(w);
  }
});

test('retirement: a restore whose repair fails names the registration still to repair and its lock; one whose unlock fails after unlocking is complete', TIMEOUT, async () => {
  const w = await world('wf-retire-repair');
  try {
    const old = await abortedJob(w, 'V-15');
    const before = await oldRun(w, 'V-15', old.worktree!);
    const retired = await retireWorktree(w.repo, old.worktree!, old.branch, 'app', 'V-15');
    const error = await trapped(w, { fail: 'repair' }, () => restoreFailure(retired));
    assert.equal(error.message, `Restoring the old worktree and branch failed while repairing the original registration (git worktree repair ${old.worktree} failed: git trap: repair refused): the old worktree at ${old.worktree} is not registered with Git (its registration still names ${retired.held} and is locked by the restart); git worktree repair ${old.worktree} reconnects it.`);
    // As the message says: repaired by hand, the restore run again releases its lock.
    git(w.repo, 'worktree', 'repair', old.worktree!);
    await restoreRetiredWorktree(retired);
    assert.deepEqual(await oldRun(w, 'V-15', old.worktree!), before);

    const next = await abortedJob(w, 'V-16');
    const nextBefore = await oldRun(w, 'V-16', next.worktree!);
    const held = await retireWorktree(w.repo, next.worktree!, next.branch, 'app', 'V-16');
    await trapped(w, { failAfter: 'unlock' }, () => restoreRetiredWorktree(held));
    assert.deepEqual(await oldRun(w, 'V-16', next.worktree!), nextBefore);
  } finally {
    await shutdown(w);
  }
});

test('retirement: an old worktree directory Git does not know is refused (restart_failed) before anything is staged, with and without --keep-files', TIMEOUT, async () => {
  const w = await world('wf-retire-unregistered');
  try {
    const old = await abortedJob(w, 'V-17');
    git(w.repo, 'worktree', 'remove', '--force', old.worktree!);
    await mkdir(old.worktree!, { recursive: true });
    await writeFile(join(old.worktree!, 'stray.txt'), 'stray\n');
    for (const keepFiles of [true, false]) {
      const refusal = refusalOf(await settle(w.execution.restart('app', 'V-17', keepFiles)));
      assert.deepEqual(refusal, { code: 'restart_failed', message: 'The restart was refused: the old worktree directory exists but Git does not know it as a worktree; move it away first. Nothing was changed.' });
      assert.deepEqual((await readdir(join(w.env.state, 'tmp')).catch(() => [] as string[])).filter((name) => name.startsWith('restart-V-17-')), []);
      assert.equal((await w.jobs.read('app', 'V-17'))!.state, 'aborted');
      assert.equal(await readFile(join(old.worktree!, 'stray.txt'), 'utf8'), 'stray\n');
    }
  } finally {
    await shutdown(w);
  }
});

test('hooks at the claim: a workspace switched to workflow while Restart\'s runner stops has the fresh snapshot\'s hooks checked before anything is retired (invalid_content); the old run stays as it was', TIMEOUT, async () => {
  const w = await world('wf-retire-hooks-switch');
  const original = ControlPart.prototype.endSession;
  try {
    await hookOverlay(w);
    await engineHistory(w, ['workflow', 'classic']);
    await hookScript(w, undefined);
    const old = await abortedJob(w, 'V-18');
    assert.equal(old.engine, 'classic');
    const before = await oldRun(w, 'V-18', old.worktree!);
    ControlPart.prototype.endSession = async function (this: ControlPart, ...args: Parameters<ControlPart['endSession']>) {
      await engineHistory(w, ['workflow', 'classic', 'workflow']);
      return original.apply(this, args);
    };
    assert.deepEqual(refusalOf(await settle(w.execution.restart('app', 'V-18'))), missingHook);
    assert.deepEqual(await oldRun(w, 'V-18', old.worktree!), before);
  } finally {
    ControlPart.prototype.endSession = original;
    await shutdown(w);
  }
});

test('retirement: a Restart whose new job is aborted while its worktree is made removes only that worktree (job_ended); an unrelated stale registration is never pruned', TIMEOUT, async () => {
  const w = await world('wf-retire-launch-ended');
  try {
    const old = await abortedJob(w, 'V-19');
    const unrelated = join(w.env.home, 'unrelated');
    git(w.repo, 'worktree', 'add', '-q', '--detach', unrelated);
    await rm(unrelated, { recursive: true, force: true });
    const refusal = refusalOf(await pausedRestart(w, 'V-19', false, 'add', async () => {
      await w.execution.abort('app', 'V-19', false);
    }));
    assert.equal(refusal.code, 'job_ended', refusal.message);
    assert.equal(await exists(old.worktree!), false);
    const list = git(w.repo, 'worktree', 'list', '--porcelain');
    assert.match(list, new RegExp(`^worktree ${unrelated}$`, 'm'));
    assert.doesNotMatch(list, new RegExp(`^worktree ${old.worktree}$`, 'm'));
  } finally {
    await shutdown(w);
  }
});

test('retirement: a Restart --keep-files whose new job is aborted while its worktree is made, the Git lock of that worktree\'s removal not taken or not released, still ends job_ended naming the kept files; the lock failure is logged', TIMEOUT, async () => {
  const w = await world('wf-retire-launch-ended-lock');
  const logged = mock.method(console, 'error', () => undefined);
  let failing: ReturnType<typeof mock.method> | undefined;
  try {
    for (const [ticket, phase] of [['V-35', 'taken'], ['V-36', 'released']] as const) {
      const old = await abortedJob(w, ticket);
      await writeFile(join(old.worktree!, 'kept.txt'), 'kept\n');
      const original = Core.prototype.gitLocked;
      const refusal = refusalOf(await pausedRestart(w, ticket, true, 'add', async () => {
        await w.execution.abort('app', ticket, false);
        // The next Git lock is the removal's of the worktree the launch made: it fails once, the later ones run.
        let calls = 0;
        failing = mock.method(Core.prototype, 'gitLocked', async function (this: Core, workspace: string, work: () => Promise<unknown>) {
          calls += 1;
          if (calls === 1 && phase === 'taken') {
            throw new Error('the Git lock could not be taken');
          }
          const result = await original.call(this, workspace, work);
          if (calls === 1) {
            throw new Error('the Git lock could not be released');
          }
          return result;
        });
      }));
      failing!.mock.restore();
      assert.equal(refusal.code, 'job_ended', refusal.message);
      const found = new RegExp(`^The job for app/${ticket} ended while it was starting\\. The files kept from the previous job are in (\\S+)\\.$`).exec(refusal.message);
      assert.ok(found !== null, refusal.message);
      assert.equal(await readFile(join(found[1]!, 'kept.txt'), 'utf8'), 'kept\n');
      assert.ok(logged.mock.calls.some((each) => String(each.arguments[0]) === `app/${ticket}: the Git lock around removing the worktree failed: the Git lock could not be ${phase}`));
      // A lock not taken removed nothing; one not released removed the worktree first.
      assert.equal(await exists(old.worktree!), phase === 'taken');
    }
  } finally {
    failing?.mock.restore();
    logged.mock.restore();
    await shutdown(w);
  }
});

test('removing a launch\'s own worktree whose directory is gone leaves a locked registration in place with a warning; an unlocked one goes', TIMEOUT, async () => {
  const w = await world('wf-remove-own-locked');
  try {
    const gone = join(w.env.home, 'gone');
    git(w.repo, 'worktree', 'add', '-q', '--detach', gone);
    git(w.repo, 'worktree', 'lock', '--reason', 'kept on purpose', gone);
    await rm(gone, { recursive: true, force: true });
    assert.equal(await removeOwnWorktree(w.repo, gone), `The worktree's registration is locked (kept on purpose), so it was left in place though its directory is gone; git worktree unlock ${gone} releases it.`);
    const list = git(w.repo, 'worktree', 'list', '--porcelain');
    assert.match(list, new RegExp(`^worktree ${gone}$`, 'm'));
    assert.match(list, /^locked kept on purpose$/m);
    git(w.repo, 'worktree', 'unlock', gone);
    assert.equal(await removeOwnWorktree(w.repo, gone), undefined);
    assert.doesNotMatch(git(w.repo, 'worktree', 'list', '--porcelain'), new RegExp(`^worktree ${gone}$`, 'm'));
  } finally {
    await shutdown(w);
  }
});

test('retirement: another checkout on the old branch name whose ref is absent refuses the Restart before retirement (restart_failed), the old run as it was', TIMEOUT, async () => {
  const w = await world('wf-retire-absent-taken');
  try {
    const old = await abortedJob(w, 'V-20');
    git(old.worktree!, 'checkout', '-q', '--detach');
    git(w.repo, 'branch', '-D', old.branch);
    const other = join(w.env.home, 'other');
    git(w.repo, 'worktree', 'add', '-q', '--detach', other);
    git(other, 'symbolic-ref', 'HEAD', `refs/heads/${old.branch}`);
    const before = await oldRun(w, 'V-20', old.worktree!);
    assert.deepEqual(refusalOf(await settle(w.execution.restart('app', 'V-20', true))), {
      code: 'restart_failed', message: `The restart was refused: the branch ${old.branch} is checked out in another checkout; switch that checkout off it first. Nothing was changed.`,
    });
    assert.deepEqual(await oldRun(w, 'V-20', old.worktree!), before);
  } finally {
    await shutdown(w);
  }
});

test('retirement: a move back of the branch cut off after its ref moved leaves its settings under the backup name: the restoration is incomplete, the settings named and the staged files kept', TIMEOUT, async () => {
  const w = await world('wf-retire-config');
  try {
    const old = await abortedJob(w, 'V-21');
    git(w.repo, 'config', `branch.${old.branch}.description`, 'kept settings');
    await writeFile(join(old.worktree!, 'kept.txt'), 'kept\n');
    const refusal = refusalOf(await pausedRestart(w, 'V-21', true, 'move', () => breakEngineSettings(w), { refOnly: 'unmove' }));
    assert.equal(refusal.code, 'engine_settings_invalid', refusal.message);
    const found = new RegExp(`moving the branch ${old.branch} back \\(git branch --move (sf-retired/app/V-21-[0-9a-f]{8}) ${old.branch} failed: git trap: unmove cut off after the ref moved\\).* Recovery: the old branch ${old.branch}'s settings are kept under branch\\.\\1 in the checkout's Git config\\. The files kept from the old worktree are in (\\S+)\\.$`).exec(refusal.message);
    assert.ok(found !== null, refusal.message);
    const [, backup, kept] = found;
    assert.equal(git(w.repo, 'config', `branch.${backup}.description`).trim(), 'kept settings');
    assert.equal(spawnSync('git', ['config', `branch.${old.branch}.description`], { cwd: w.repo }).status, 1);
    assert.notEqual(git(w.repo, 'branch', '--list', old.branch).trim(), '');
    assert.equal(await readFile(join(kept!, 'kept.txt'), 'utf8'), 'kept\n');
  } finally {
    await shutdown(w);
  }
});

test('retirement: a move back of the branch cut off after its ref moved, its settings under neither name: the restoration is incomplete, the missing settings named and the staged files kept', TIMEOUT, async () => {
  const w = await world('wf-retire-config-lost');
  try {
    const old = await abortedJob(w, 'V-24');
    git(w.repo, 'config', `branch.${old.branch}.description`, 'lost settings');
    await writeFile(join(old.worktree!, 'kept.txt'), 'kept\n');
    const refusal = refusalOf(await pausedRestart(w, 'V-24', true, 'move', () => breakEngineSettings(w), { refOnly: 'unmove', dropSettings: true }));
    assert.equal(refusal.code, 'engine_settings_invalid', refusal.message);
    const found = new RegExp(`moving the branch ${old.branch} back \\(git branch --move (sf-retired/app/V-24-[0-9a-f]{8}) ${old.branch} failed: git trap: unmove cut off after the ref moved\\): .*the old branch ${old.branch}'s settings are not back under branch\\.${old.branch} in the checkout's Git config\\. The files kept from the old worktree are in (\\S+)\\.$`).exec(refusal.message);
    assert.ok(found !== null, refusal.message);
    const [, backup, kept] = found;
    assert.equal(spawnSync('git', ['config', `branch.${backup}.description`], { cwd: w.repo }).status, 1);
    assert.equal(spawnSync('git', ['config', `branch.${old.branch}.description`], { cwd: w.repo }).status, 1);
    assert.notEqual(git(w.repo, 'branch', '--list', old.branch).trim(), '');
    assert.equal(await readFile(join(kept!, 'kept.txt'), 'utf8'), 'kept\n');
  } finally {
    await shutdown(w);
  }
});

// Core's Git lock, the nth call's release failing after its work ran (the real lock released); the mock and the failures it gave.
function releaseFailsAt(nth: number): { failing: ReturnType<typeof mock.method>; failed: Error[] } {
  const original = Core.prototype.gitLocked;
  const failed: Error[] = [];
  let calls = 0;
  const failing = mock.method(Core.prototype, 'gitLocked', async function (this: Core, workspace: string, work: () => Promise<unknown>) {
    calls += 1;
    const outcome = await original.call(this, workspace, work).then((result) => ({ result }), (error: unknown) => ({ error }));
    if (calls === nth) {
      const release = new Error('the Git lock could not be released');
      failed.push(release);
      throw release;
    }
    if ('error' in outcome) {
      throw outcome.error;
    }
    return outcome.result;
  });
  return { failing, failed };
}

test('retirement: a retirement that fails part way, its compensation incomplete, then its Git lock failing to release keeps the retirement\'s error and the staged files', TIMEOUT, async () => {
  const w = await world('wf-retire-fail-release');
  const logged = mock.method(console, 'error', () => undefined);
  let failing: ReturnType<typeof mock.method> | undefined;
  try {
    const old = await abortedJob(w, 'V-25');
    await writeFile(join(old.worktree!, 'kept.txt'), 'kept\n');
    // The Restart's Git locks: its branch check, checkRetirable, then the retirement's, whose callback rejects and whose release fails.
    const lock = releaseFailsAt(3);
    failing = lock.failing;
    const refusal = refusalOf(await trapped(w, { fail: ['move', 'unlock'] }, () => settle(w.execution.restart('app', 'V-25', true))));
    failing.mock.restore();
    assert.equal(lock.failed.length, 1);
    assert.equal(refusal.code, 'restart_failed');
    const found = new RegExp(`^The restart failed while moving the branch ${old.branch} aside: .*git trap: move refused\\. Putting it back failed too: Restoring the old worktree and branch failed while unlocking the original registration \\(.*git trap: unlock refused\\): the old worktree's registration is still locked by the restart; git worktree unlock ${old.worktree} releases it\\. The files kept from the old worktree are in (\\S+)\\.$`).exec(refusal.message);
    assert.ok(found !== null, refusal.message);
    assert.equal(await readFile(join(found[1]!, 'kept.txt'), 'utf8'), 'kept\n');
    assert.ok(logged.mock.calls.some((each) => String(each.arguments[0]) === 'app/V-25: the workspace\'s Git lock could not be released: the Git lock could not be released'));
    assert.equal((await w.jobs.read('app', 'V-25'))!.state, 'aborted');
  } finally {
    failing?.mock.restore();
    logged.mock.restore();
    await shutdown(w);
  }
});

test('retirement: a restore after a final refusal that fails, then its Git lock failing to release keeps the restore\'s error naming what is not back', TIMEOUT, async () => {
  const w = await world('wf-restore-fail-release');
  const logged = mock.method(console, 'error', () => undefined);
  let failing: ReturnType<typeof mock.method> | undefined;
  try {
    const old = await abortedJob(w, 'V-26');
    await writeFile(join(old.worktree!, 'kept.txt'), 'kept\n');
    // The Restart's Git locks: its branch check, checkRetirable, the retirement's, then the restore's, whose callback rejects and whose release fails.
    const lock = releaseFailsAt(4);
    failing = lock.failing;
    const refusal = refusalOf(await pausedRestart(w, 'V-26', true, 'move', () => breakEngineSettings(w), { fail: 'unlock' }));
    failing.mock.restore();
    assert.equal(lock.failed.length, 1);
    assert.equal(refusal.code, 'engine_settings_invalid', refusal.message);
    const found = new RegExp(` Restoring the old worktree and branch failed while unlocking the original registration \\(.*git trap: unlock refused\\): the old worktree's registration is still locked by the restart; git worktree unlock ${old.worktree} releases it\\. The files kept from the old worktree are in (\\S+)\\.$`).exec(refusal.message);
    assert.ok(found !== null, refusal.message);
    assert.equal(await readFile(join(found[1]!, 'kept.txt'), 'utf8'), 'kept\n');
    assert.ok(logged.mock.calls.some((each) => String(each.arguments[0]) === 'app/V-26: the workspace\'s Git lock could not be released: the Git lock could not be released'));
    assert.equal((await w.jobs.read('app', 'V-26'))!.state, 'aborted');
  } finally {
    failing?.mock.restore();
    logged.mock.restore();
    await shutdown(w);
  }
});

test('retirement: a retirement fully undone after its branch move failed, then its Git lock failing to release, is not reported put back: the failing step kept, the release named by its code, the staged files kept', TIMEOUT, async () => {
  const w = await world('wf-retire-undone-release');
  const logged = mock.method(console, 'error', () => undefined);
  let failing: ReturnType<typeof mock.method> | undefined;
  try {
    const old = await abortedJob(w, 'V-29');
    await writeFile(join(old.worktree!, 'kept.txt'), 'kept\n');
    const before = await oldRun(w, 'V-29', old.worktree!);
    // The Restart's Git locks: its branch check, checkRetirable, then the retirement's, whose callback rejects (undone) and whose release fails.
    const lock = releaseFailsAt(3);
    failing = lock.failing;
    const refusal = refusalOf(await trapped(w, { fail: 'move' }, () => settle(w.execution.restart('app', 'V-29', true))));
    failing.mock.restore();
    assert.equal(lock.failed.length, 1);
    assert.equal(refusal.code, 'restart_failed');
    const found = new RegExp(`^The restart failed while moving the branch ${old.branch} aside: git branch --move ${old.branch} sf-retired/app/V-29-[0-9a-f]{8} failed: git trap: move refused\\. The workspace's Git lock could not be released afterwards \\(an unexpected error\\), so the old worktree and branch are not confirmed as they were; check them before relying on them\\. The files kept from the old worktree are in (\\S+)\\.$`).exec(refusal.message);
    assert.ok(found !== null, refusal.message);
    assert.doesNotMatch(refusal.message, /Everything was put back/);
    assert.equal(await readFile(join(found[1]!, 'kept.txt'), 'utf8'), 'kept\n');
    const after = await oldRun(w, 'V-29', old.worktree!);
    assert.equal((after.staging as string[]).length, 1);
    assert.deepEqual(after, { ...before, staging: after.staging });
    assert.ok(logged.mock.calls.some((each) => String(each.arguments[0]) === 'app/V-29: the workspace\'s Git lock could not be released: the Git lock could not be released'));
  } finally {
    failing?.mock.restore();
    logged.mock.restore();
    await shutdown(w);
  }
});

// Every removal of a path that matches fails (EIO), the path left in place; undo puts rm back and
// removes the paths left.
function rmFails(match: (path: string) => boolean): { failed: string[]; undo: () => Promise<void> } {
  const original = fs.promises.rm;
  const failed: string[] = [];
  fs.promises.rm = async (path, options) => {
    if (match(String(path))) {
      failed.push(String(path));
      throw Object.assign(new Error(`EIO: i/o error, rm '${String(path)}'`), { code: 'EIO' });
    }
    return original(path, options);
  };
  syncBuiltinESMExports();
  return { failed, undo: async () => {
    fs.promises.rm = original;
    syncBuiltinESMExports();
    for (const path of new Set(failed)) {
      await original(path, { recursive: true, force: true });
    }
  } };
}

// Every release of the lock file named name fails (rmFails).
const lockReleaseFails = (name: string): ReturnType<typeof rmFails> => rmFails((path) => basename(path) === name);

test('retirement: a final refusal (engine settings broken) whose engine lock then fails to release keeps engine_settings_invalid, the release logged; the old run is put back whole and the staging removed', TIMEOUT, async () => {
  const w = await world('wf-retire-engine-release');
  const logged = mock.method(console, 'error', () => undefined);
  let lock: ReturnType<typeof lockReleaseFails> | undefined;
  try {
    const old = await abortedJob(w, 'V-27');
    await dirty(w, old.worktree!, { submodule: false });
    const before = await oldRun(w, 'V-27', old.worktree!);
    const refusal = refusalOf(await pausedRestart(w, 'V-27', true, 'move', async () => {
      await breakEngineSettings(w);
      lock = lockReleaseFails('workspace-engines.lock');
    }));
    const failed = lock!.failed.length;
    await lock!.undo();
    lock = undefined;
    assert.equal(failed, 1);
    assert.equal(refusal.code, 'engine_settings_invalid', refusal.message);
    assert.doesNotMatch(refusal.message, /Recovery|kept from the old worktree/);
    assert.deepEqual(await oldRun(w, 'V-27', old.worktree!), before);
    assert.ok(logged.mock.calls.some((each) => /^app: the workspace engines' lock could not be released: EIO: /.test(String(each.arguments[0]))));
  } finally {
    await lock?.undo();
    logged.mock.restore();
    await shutdown(w);
  }
});

test('retirement: a Restart whose recheck refuses (another run recorded while its runner stopped) and whose decision lock then fails to release keeps invalid_state, the release logged; nothing retired, the staging removed', TIMEOUT, async () => {
  const w = await world('wf-recheck-release');
  const logged = mock.method(console, 'error', () => undefined);
  let lock: ReturnType<typeof lockReleaseFails> | undefined;
  try {
    const old = await abortedJob(w, 'V-28');
    await writeFile(join(old.worktree!, 'kept.txt'), 'kept\n');
    const before = await oldRun(w, 'V-28', old.worktree!);
    // Paused at checkRetirable's worktree list, before the staging and the recheck.
    const outcome = await pausedRestart(w, 'V-28', true, 'list', async () => {
      await w.jobs.write({ ...old, created_at: '2026-12-18T00:00:00.000Z' });
      lock = lockReleaseFails('decision-app-V-28.lock');
    });
    const failed = lock!.failed.length;
    await lock!.undo();
    lock = undefined;
    assert.equal(failed, 1);
    const refusal = refusalOf(outcome);
    assert.equal(refusal.code, 'invalid_state', refusal.message);
    assert.equal(refusal.message, 'The job changed while its runner stopped; it is aborted. Look at it again before a Restart.');
    assert.deepEqual({ ...(await oldRun(w, 'V-28', old.worktree!)), job: before.job }, before);
    assert.ok(logged.mock.calls.some((each) => /^app\/V-28: the restart's decision lock could not be released: EIO: /.test(String(each.arguments[0]))));
  } finally {
    await lock?.undo();
    logged.mock.restore();
    await shutdown(w);
  }
});

const notFinished = (branch: string, ticket: string, cleanup: string): RegExp => new RegExp(`^The restart failed while moving the branch ${branch} aside: git branch --move ${branch} sf-retired/app/${ticket}-[0-9a-f]{8} failed: git trap: move refused\\. ${cleanup} \\(EIO\\) afterwards, so the restart did not finish cleaning up; check the old worktree and branch before relying on them\\.$`);

test('retirement: a retirement fully undone after its branch move failed, then the kept files\' staging failing to be removed, is not reported put back: the failing step kept, the removal named by its code and logged', TIMEOUT, async () => {
  const w = await world('wf-retire-undone-staging');
  const logged = mock.method(console, 'error', () => undefined);
  let removal: ReturnType<typeof rmFails> | undefined;
  try {
    const old = await abortedJob(w, 'V-31');
    await writeFile(join(old.worktree!, 'kept.txt'), 'kept\n');
    const before = await oldRun(w, 'V-31', old.worktree!);
    removal = rmFails((path) => basename(path).startsWith('restart-V-31-'));
    const outcome = await trapped(w, { fail: 'move' }, () => settle(w.execution.restart('app', 'V-31', true)));
    const failed = removal.failed.length;
    await removal.undo();
    removal = undefined;
    assert.equal(failed, 1);
    const refusal = refusalOf(outcome);
    assert.equal(refusal.code, 'restart_failed');
    assert.match(refusal.message, notFinished(old.branch, 'V-31', 'The kept files\' staging could not be removed'));
    assert.equal((outcome as { error: RetirementError }).error.restored, false);
    assert.deepEqual(await oldRun(w, 'V-31', old.worktree!), before);
    assert.ok(logged.mock.calls.some((each) => /^app\/V-31: the kept files' staging \S+ could not be removed: EIO: /.test(String(each.arguments[0]))));
  } finally {
    await removal?.undo();
    logged.mock.restore();
    await shutdown(w);
  }
});

test('retirement: a retirement fully undone after its branch move failed, then the decision lock failing to release, is not reported put back: the failing step kept, the release named by its code and logged, the staging removed', TIMEOUT, async () => {
  const w = await world('wf-retire-undone-decision');
  const logged = mock.method(console, 'error', () => undefined);
  let lock: ReturnType<typeof lockReleaseFails> | undefined;
  try {
    const old = await abortedJob(w, 'V-32');
    await writeFile(join(old.worktree!, 'kept.txt'), 'kept\n');
    const before = await oldRun(w, 'V-32', old.worktree!);
    // Paused at the branch move, the decision lock held since the recheck; the move then fails.
    const outcome = await pausedRestart(w, 'V-32', true, 'move', async () => {
      lock = lockReleaseFails('decision-app-V-32.lock');
    }, { fail: 'move' });
    const failed = lock!.failed.length;
    await lock!.undo();
    lock = undefined;
    assert.equal(failed, 1);
    const refusal = refusalOf(outcome);
    assert.equal(refusal.code, 'restart_failed');
    assert.match(refusal.message, notFinished(old.branch, 'V-32', 'The restart\'s decision lock could not be released'));
    assert.equal((outcome as { error: RetirementError }).error.restored, false);
    assert.deepEqual(await oldRun(w, 'V-32', old.worktree!), before);
    assert.ok(logged.mock.calls.some((each) => /^app\/V-32: the restart's decision lock could not be released: EIO: /.test(String(each.arguments[0]))));
  } finally {
    await lock?.undo();
    logged.mock.restore();
    await shutdown(w);
  }
});

test('retirement: a Git lock that fails to release after the retirement is not an untouched refusal: restart_failed naming the hold, the staged files kept', TIMEOUT, async () => {
  const w = await world('wf-retire-lock-release');
  const logged = mock.method(console, 'error', () => undefined);
  let failing: ReturnType<typeof mock.method> | undefined;
  try {
    const old = await abortedJob(w, 'V-22');
    await writeFile(join(old.worktree!, 'kept.txt'), 'kept\n');
    const original = Core.prototype.gitLocked;
    let calls = 0;
    // The Restart's Git locks: its branch check, checkRetirable, then the retirement's, whose release fails.
    failing = mock.method(Core.prototype, 'gitLocked', async function (this: Core, workspace: string, work: () => Promise<unknown>) {
      calls += 1;
      const result = await original.call(this, workspace, work);
      if (calls === 3) {
        throw new Error('the Git lock could not be released');
      }
      return result;
    });
    const refusal = refusalOf(await settle(w.execution.restart('app', 'V-22', true)));
    failing.mock.restore();
    assert.equal(refusal.code, 'restart_failed');
    const found = new RegExp(`^The restart failed \\(an unexpected error\\)\\. Recovery: the old worktree is held at (\\S+); the old branch ${old.branch} is kept as sf-retired/app/V-22-[0-9a-f]{8} \\([0-9a-f]{40}\\)\\. The files kept from the old worktree are in (\\S+)\\.$`).exec(refusal.message);
    assert.ok(found !== null, refusal.message);
    assert.equal(await readFile(join(found[1]!, 'kept.txt'), 'utf8'), 'kept\n');
    assert.equal(await readFile(join(found[2]!, 'kept.txt'), 'utf8'), 'kept\n');
    assert.equal((await w.jobs.read('app', 'V-22'))!.state, 'aborted');
  } finally {
    failing?.mock.restore();
    logged.mock.restore();
    await shutdown(w);
  }
});

test('retirement: a discard whose Git lock is not acquired logs the hold\'s surviving locations and returns, so the launch goes on', TIMEOUT, async () => {
  const w = await world('wf-retire-discard-lock');
  const logged = mock.method(console, 'error', () => undefined);
  try {
    const old = await abortedJob(w, 'V-23');
    const tip = git(w.repo, 'rev-parse', old.branch).trim();
    const retired = await retireWorktree(w.repo, old.worktree!, old.branch, 'app', 'V-23');
    assert.equal(await discardRestartHold({ gitLocked: () => Promise.reject(new Error('The Git lock could not be taken.')) }, 'app', 'V-23', retired, join(w.config.stateDir, 'locks', 'git-app.lock')), undefined);
    const warning = logged.mock.calls.map((each) => String(each.arguments[0])).find((text) => text.startsWith('app/V-23:'));
    assert.equal(warning, `app/V-23: The Git lock could not be taken. The old run's hold was not discarded. Recovery: the old worktree is held at ${retired.held}; the old branch ${old.branch} is kept as ${retired.backup} (${tip}).`);
    assert.equal(await exists(retired.held!), true);
  } finally {
    logged.mock.restore();
    await shutdown(w);
  }
});

// Only the next removal of the workspace's Git lock file fails (rmFails): the release of the lock
// held when it is called.
function nextReleaseFails(world: World): ReturnType<typeof rmFails> & { file: string } {
  const file = join(world.config.stateDir, 'locks', 'git-app.lock');
  let armed = true;
  const fails = rmFails((path) => {
    if (path !== file || !armed) {
      return false;
    }
    armed = false;
    return true;
  });
  return { ...fails, file };
}

test('retirement: a discard whose Git lock fails to release (its file left naming this process) frees that file, so the launch goes on rather than wait on it for ever', TIMEOUT, async () => {
  const w = await world('wf-retire-discard-release');
  const logged = mock.method(console, 'error', () => undefined);
  let lock: ReturnType<typeof nextReleaseFails> | undefined;
  try {
    const old = await abortedJob(w, 'V-38');
    // Paused at the discard's deletion of the backup, inside its Git lock.
    const outcome = await pausedRestart(w, 'V-38', false, 'delete', async () => {
      lock = nextReleaseFails(w);
    });
    assert.ok('result' in outcome, JSON.stringify(outcome));
    assert.deepEqual([outcome.result.state, outcome.result.worktree, outcome.result.branch_deleted], ['working', old.worktree, old.branch]);
    assert.deepEqual(lock!.failed, [lock!.file]);
    const lines = logged.mock.calls.map((each) => String(each.arguments[0]));
    assert.ok(lines.includes(`app/V-38: EIO: i/o error, rm '${lock!.file}' (the Git lock's release after the old run's hold was discarded)`), lines.join('\n'));
    assert.ok(lines.includes(`app/V-38: the workspace's Git lock ${lock!.file} was left held after its release failed; it was freed.`), lines.join('\n'));
    assert.equal(git(w.repo, 'for-each-ref', 'refs/heads/sf-retired/').trim(), '');
    assert.deepEqual((await readdir(dirname(old.worktree!))).filter((name) => name.startsWith('.retired-')), []);
    // The file was freed already: undo must not remove a lock taken since.
    lock!.failed.splice(0);
  } finally {
    await lock?.undo();
    logged.mock.restore();
    await shutdown(w);
  }
});

test('retirement: a discard whose Git lock fails to release and cannot be freed fails the launch (start_failed) naming the lock file and the kept files, instead of waiting on it for ever', TIMEOUT, async () => {
  const w = await world('wf-retire-discard-stuck');
  const logged = mock.method(console, 'error', () => undefined);
  let lock: ReturnType<typeof nextReleaseFails> | undefined;
  const rename = fs.promises.rename;
  try {
    const old = await abortedJob(w, 'V-39');
    await writeFile(join(old.worktree!, 'kept.txt'), 'kept\n');
    const outcome = await pausedRestart(w, 'V-39', true, 'delete', async () => {
      lock = nextReleaseFails(w);
      // Moving the lock file aside fails too.
      fs.promises.rename = async (from, to) => (String(from) === lock!.file ? Promise.reject(Object.assign(new Error(`EIO: i/o error, rename '${String(from)}'`), { code: 'EIO' })) : rename(from, to));
      syncBuiltinESMExports();
    });
    fs.promises.rename = rename;
    syncBuiltinESMExports();
    const refusal = refusalOf(outcome);
    assert.equal(refusal.code, 'start_failed');
    const found = new RegExp(`^The workspace's Git lock ${lock!.file} was left held after the old run's hold was discarded and could not be freed \\(EIO\\), so the new worktree was not made; remove that file once no other Git work of the factory runs, then sf restart the ticket\\. The files kept from the previous job are in (\\S+)\\.$`).exec(refusal.message);
    assert.ok(found !== null, refusal.message);
    assert.equal(await readFile(join(found[1]!, 'kept.txt'), 'utf8'), 'kept\n');
    const job = (await w.jobs.read('app', 'V-39'))!;
    assert.deepEqual([job.state, job.error?.code], ['failed', 'start_failed']);
    // As the message says: the file is still there, naming this process.
    assert.equal((await readFile(lock!.file, 'utf8')).split(' ')[0]!.trim(), String(process.pid));
  } finally {
    fs.promises.rename = rename;
    syncBuiltinESMExports();
    await lock?.undo();
    logged.mock.restore();
    await shutdown(w);
  }
});

// Only the next removal of a temp file of the workspace's Git lock (pid-lock.ts tryLock's
// .git-app.lock.<uuid>.tmp, removed after its link to the lock file) fails (rmFails).
function nextTakingFails(world: World): ReturnType<typeof rmFails> & { file: string } {
  const file = join(world.config.stateDir, 'locks', 'git-app.lock');
  let armed = true;
  const fails = rmFails((path) => {
    if (!armed || dirname(path) !== dirname(file) || !/^\.git-app\.lock\.[0-9a-f-]+\.tmp$/.test(basename(path))) {
      return false;
    }
    armed = false;
    return true;
  });
  return { ...fails, file };
}

// A Restart paused inside its retirement's Git lock (at the branch move), during which the next taking
// of that lock (the discard's) is made to fail after its link; with rename failing too when stuck.
async function takingFailsRestart(w: World, ticket: string, keepFiles: boolean, stuck: boolean): Promise<{ outcome: Outcome; taking: ReturnType<typeof nextTakingFails>; lines: string[] }> {
  const logged = mock.method(console, 'error', () => undefined);
  const rename = fs.promises.rename;
  let taking: ReturnType<typeof nextTakingFails> | undefined;
  try {
    const outcome = await pausedRestart(w, ticket, keepFiles, 'move', async () => {
      taking = nextTakingFails(w);
      if (stuck) {
        fs.promises.rename = async (from, to) => (String(from) === taking!.file ? Promise.reject(Object.assign(new Error(`EIO: i/o error, rename '${String(from)}'`), { code: 'EIO' })) : rename(from, to));
        syncBuiltinESMExports();
      }
    });
    return { outcome, taking: taking!, lines: logged.mock.calls.map((each) => String(each.arguments[0])) };
  } finally {
    fs.promises.rename = rename;
    syncBuiltinESMExports();
    logged.mock.restore();
  }
}

test('retirement: a discard whose Git lock taking fails after making the lock file (its temp file not removed) frees that file, so the launch goes on and the hold stays for recovery', TIMEOUT, async () => {
  const w = await world('wf-retire-discard-taking');
  let taking: ReturnType<typeof nextTakingFails> | undefined;
  try {
    const old = await abortedJob(w, 'V-40');
    const run = await takingFailsRestart(w, 'V-40', false, false);
    taking = run.taking;
    const { outcome, lines } = run;
    assert.ok('result' in outcome, JSON.stringify(outcome));
    assert.deepEqual([outcome.result.state, outcome.result.worktree, outcome.result.branch_deleted], ['working', old.worktree, old.branch]);
    assert.equal(taking.failed.length, 1);
    const held = (await readdir(dirname(old.worktree!))).filter((name) => name.startsWith('.retired-'));
    assert.equal(held.length, 1);
    const backup = git(w.repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/sf-retired/').trim();
    assert.match(backup, /^sf-retired\/app\/V-40-/);
    const warning = `app/V-40: EIO: i/o error, rm '${taking.failed[0]}' The old run's hold was not discarded. Recovery: the old worktree is held at ${join(dirname(old.worktree!), held[0]!)}; the old branch ${old.branch} is kept as ${backup}`;
    assert.ok(lines.some((line) => line.startsWith(warning)), lines.join('\n'));
    assert.ok(lines.includes(`app/V-40: the workspace's Git lock ${taking.file} was left held after its taking failed; it was freed.`), lines.join('\n'));
  } finally {
    await taking?.undo();
    await shutdown(w);
  }
});

test('retirement: a discard whose Git lock taking fails after making the lock file, which cannot be freed, fails the launch (start_failed) naming the lock file and the kept files', TIMEOUT, async () => {
  const w = await world('wf-retire-discard-taking-stuck');
  let taking: ReturnType<typeof nextTakingFails> | undefined;
  try {
    const old = await abortedJob(w, 'V-41');
    await writeFile(join(old.worktree!, 'kept.txt'), 'kept\n');
    const run = await takingFailsRestart(w, 'V-41', true, true);
    taking = run.taking;
    const refusal = refusalOf(run.outcome);
    assert.equal(refusal.code, 'start_failed');
    const found = new RegExp(`^The workspace's Git lock ${taking.file} was left held after its taking for the discard of the old run's hold failed and could not be freed \\(EIO\\), so the new worktree was not made; remove that file once no other Git work of the factory runs, then sf restart the ticket\\. The files kept from the previous job are in (\\S+)\\.$`).exec(refusal.message);
    assert.ok(found !== null, refusal.message);
    assert.equal(await readFile(join(found[1]!, 'kept.txt'), 'utf8'), 'kept\n');
    const job = (await w.jobs.read('app', 'V-41'))!;
    assert.deepEqual([job.state, job.error?.code], ['failed', 'start_failed']);
    assert.equal((await readFile(taking.file, 'utf8')).split(' ')[0]!.trim(), String(process.pid));
  } finally {
    // The lock file left is removed so the world's shutdown does not wait on it.
    await rm(join(w.config.stateDir, 'locks', 'git-app.lock'), { force: true });
    await taking?.undo();
    await shutdown(w);
  }
});

// ------------------------------------------------------------------ Design claims (ADR 0006, "Principles and proof")

const PROTO = '<!doctype html>\n<title>flow</title>\n<p>The approved layout.</p>\n';
const PROTO_NAME = 'flow.html';
const invalidClaim = (key: string): { code: string; message: string } => ({ code: 'invalid_content', message: `Invalid design claim in ${key}.` });
const NEEDS_WORKFLOW = { code: 'design_needs_workflow', message: 'The design principles need the workflow engine.' };
const WAIVER_UNAPPROVED = { code: 'plan_approval_required', message: 'Approve the exact Task revision to use its principle exceptions.' };
const SOURCE = {
  unchecked: 'The planning folder or source for prototype could not be checked.',
  missing: 'The declared prototype was not found.',
  linked: 'prototype must be a single-link regular file reached through real directories.',
  large: 'prototype exceeds 4 MiB.',
  mismatch: 'prototype does not match the declared SHA-256.',
};
const BLOCK_HEAD = ['<design-principles>', 'Follow this run’s frozen design policy.'];
const PROTOTYPE_LINE = `For experience_first, read the approved prototype at /tmp/sf-prototype/${PROTO_NAME} before editing the UI. Use it as the reference for the UI’s layout and interactions. The prototype is read-only.`;

// A world whose planning folder (SF_PLANNING_DIR, read by every claim of this process) is under its home.
async function designWorld(name: string, runnerEnv: NodeJS.ProcessEnv = {}): Promise<World> {
  const w = await world(name, {}, {}, runnerEnv);
  process.env.SF_PLANNING_DIR = planningRoot(w);
  return w;
}
const planningRoot = (world: World): string => join(world.env.home, 'planning');
const prototypeDir = (world: World, ticket: string, workspace = 'app'): string => join(planningRoot(world), 'prototypes', workspace, ticket);
const sourceOf = (world: World, ticket: string): string => join(prototypeDir(world, ticket), PROTO_NAME);
const bytesSha = (bytes: string | Buffer): string => createHash('sha256').update(bytes).digest('hex');

// The planner's prototype of the ticket (these bytes), its SHA-256.
async function plannedPrototype(world: World, ticket: string, bytes: string | Buffer = PROTO, workspace = 'app'): Promise<string> {
  await mkdir(prototypeDir(world, ticket, workspace), { recursive: true });
  await writeFile(join(prototypeDir(world, ticket, workspace), PROTO_NAME), bytes);
  return bytesSha(bytes);
}
const prototypeLine = (digest: string, name = PROTO_NAME): string => `prototype: ${name}@${digest}`;
const exceptionsLine = (reasons: Record<string, string>): string => `principle_exceptions: ${JSON.stringify(reasons)}`;
const jobCopyOf = (world: World, ticket: string): string => join(world.jobs.dir('app', ticket), 'prototype', PROTO_NAME);
// A lone carriage return, U+2028 and U+2029: line breaks to other readers, never to the front matter's (LF and CRLF only).
const [CR, LS, PS] = [0x0d, 0x2028, 0x2029].map((code) => String.fromCharCode(code)) as [string, string, string];
// A Unix socket listening at path, bound by its name from its folder (a socket's path is short; the test's folders are not).
async function socketAt(path: string): Promise<Server> {
  const cwd = process.cwd();
  process.chdir(dirname(path));
  try {
    const server = createServer();
    await new Promise<void>((done, fail) => {
      server.once('error', fail);
      server.listen(basename(path), () => done());
    });
    return server;
  } finally {
    process.chdir(cwd);
  }
}

test('design claims: every malformed key refuses manual, queued and canary Starts with invalid_content naming it, before the engine\'s refusals and before anything is created; a valid claim on classic is design_needs_workflow (HTTP 409) even when waived; the workflow canary refuses each unwaived review principle and an unapproved waiver', TIMEOUT, async () => {
  const w = await designWorld('wf-design-claims');
  try {
    const digest = await plannedPrototype(w, 'D-1');
    await plannedPrototype(w, 'D-2');
    const proto = prototypeLine(digest);
    const cases: Array<[string, string[]]> = [
      ['plan_flags', ['plan_flags: ui', proto]],
      ['plan_flags', ['plan_flags:']],
      ['plan_flags', ['plan_flags: ""']],
      ['plan_flags', ['plan_flags: [ui, ui]', proto]],
      ['plan_flags', ['plan_flags: ["ui"]', proto]],
      ['plan_flags', ['plan_flags: [ui,]', proto]],
      ['plan_flags', ['plan_flags: [prove_it_works]']],
      ['plan_flags', ['plan_flags: [UI]', proto]],
      ['plan_flags', ['plan_flags: [ui]', 'plan_flags: [ui]', proto]],
      ['plan_flags', ['plan_flags:', '  - ui', proto]],
      ['prototype', ['plan_flags: [ui]']],
      ['prototype', ['plan_flags: [ui]', 'prototype:']],
      ['prototype', ['plan_flags: [ui]', `prototype: Flow.html@${digest}`]],
      ['prototype', ['plan_flags: [ui]', `prototype: flow.htm@${digest}`]],
      ['prototype', ['plan_flags: [ui]', `prototype: ${PROTO_NAME}@${digest.toUpperCase()}`]],
      ['prototype', ['plan_flags: [ui]', `prototype: ${PROTO_NAME}@${digest.slice(1)}`]],
      ['prototype', ['plan_flags: [ui]', `prototype: ${PROTO_NAME}`]],
      ['prototype', ['plan_flags: [ui]', proto, proto]],
      ['prototype', ['plan_flags: [ui]', `prototype: ${PROTO_NAME}@`, `  ${digest}`]],
      ['prototype', [proto]],
      ['prototype', ['plan_flags: [nontrivial]', proto, exceptionsLine({ build_the_lever: 'Small.' })]],
      ['prototype', ['plan_flags: [ui]', proto, exceptionsLine({ experience_first: 'No UI change after all.' })]],
      ['principle_exceptions', ['plan_flags: [nontrivial]', 'principle_exceptions: {}']],
      ['principle_exceptions', ['plan_flags: [nontrivial]', 'principle_exceptions:']],
      ['principle_exceptions', ['plan_flags: [nontrivial]', 'principle_exceptions: build_the_lever']],
      ['principle_exceptions', ['plan_flags: [nontrivial]', `principle_exceptions: '${JSON.stringify({ build_the_lever: 'Quoted.' })}'`]],
      ['principle_exceptions', ['plan_flags: [nontrivial]', `${exceptionsLine({ build_the_lever: 'Small.' })} # a comment`]],
      ['principle_exceptions', ['plan_flags: [nontrivial]', `${exceptionsLine({ build_the_lever: 'Small.' })} {}`]],
      ['principle_exceptions', ['plan_flags: [nontrivial]', 'principle_exceptions: {"build_the_lever": "a", "build_the_lever": "b"}']],
      ['principle_exceptions', ['plan_flags: [nontrivial]', 'principle_exceptions: {"build_the_lever": "a", "build_the_lev\\u0065r": "b"}']],
      ['principle_exceptions', ['plan_flags: [nontrivial]', exceptionsLine({ redesign_from_first_principles: 'Not flagged.' })]],
      ['principle_exceptions', ['plan_flags: [nontrivial]', exceptionsLine({ build_the_lever: '   ' })]],
      ['principle_exceptions', ['plan_flags: [nontrivial]', exceptionsLine({ build_the_lever: '' })]],
      ['principle_exceptions', ['plan_flags: [nontrivial]', exceptionsLine({ build_the_lever: 'x'.repeat(501) })]],
      ['principle_exceptions', ['plan_flags: [nontrivial]', 'principle_exceptions: {"build_the_lever": 1}']],
      ['principle_exceptions', ['plan_flags: [nontrivial]', 'principle_exceptions: ["build_the_lever"]']],
      ['principle_exceptions', ['plan_flags: [nontrivial]', 'principle_exceptions: {"build_the_lever":', '  "Small."}']],
      ['principle_exceptions', [exceptionsLine({ build_the_lever: 'No flag.' })]],
      // A lone carriage return, U+2028 or U+2029 on a key's line, or before the key on its line: refused, never read as no key.
      ['principle_exceptions', [`principle_exceptions: {"build_the_lever": "One${LS}line"}`]],
      ['principle_exceptions', [`principle_exceptions: {"build_the_lever": "One${PS}line"}`]],
      ['principle_exceptions', ['plan_flags: [nontrivial]', `principle_exceptions: {"build_the_lever": "Sm${CR}all."}`]],
      ['plan_flags', [`plan_flags: [redesign]${CR}# a note`]],
      ['plan_flags', [`plan_flags: [ui]${LS}`, proto]],
      ['plan_flags', [`note: first${CR}plan_flags: [redesign]`]],
      ['prototype', ['plan_flags: [ui]', `${proto}${PS}`]],
      ['prototype', ['plan_flags: [ui]', `note: first${LS}${proto}`]],
    ];
    for (const [key, lines] of cases) {
      await putTask(w, 'D-1', ...lines);
      for (const options of [{}, { queued: true }, { canary: true }]) {
        await assert.rejects(w.execution.start('app', 'D-1', options), invalidClaim(key), `${lines.join(' | ')} ${JSON.stringify(options)}`);
      }
      await nothingOf(w, 'D-1');
    }
    // Valid claims on the classic engine: refused for the engine before their principles or approval are looked at.
    for (const lines of [['plan_flags: [redesign]'], ['plan_flags: [ui]', proto], ['plan_flags: [nontrivial]', exceptionsLine({ build_the_lever: 'Unapproved.' })]]) {
      await putTask(w, 'D-2', ...lines);
      for (const options of [{}, { queued: true }]) {
        await assert.rejects(w.execution.start('app', 'D-2', options), NEEDS_WORKFLOW, lines.join(' | '));
      }
    }
    assert.equal(statusOf(NEEDS_WORKFLOW.code), 409);
    // The canary claims on the workflow engine: each unwaived review principle, then an unapproved waiver.
    await putTask(w, 'D-2', 'plan_flags: [redesign]');
    await assert.rejects(w.execution.start('app', 'D-2', { canary: true }), { code: 'invalid_content', message: 'redesign_from_first_principles needs an enabled design review on every delivery route.' });
    await putTask(w, 'D-2', 'plan_flags: [ui, nontrivial]', proto);
    await assert.rejects(w.execution.start('app', 'D-2', { canary: true }), { code: 'invalid_content', message: 'build_the_lever needs an enabled design review on every delivery route.' });
    await putTask(w, 'D-2', 'plan_flags: [ui, nontrivial]', proto, exceptionsLine({ build_the_lever: 'Small.' }));
    await assert.rejects(w.execution.start('app', 'D-2', { canary: true }), WAIVER_UNAPPROVED);
    await nothingOf(w, 'D-2');
    // Approved, the canary claims it.
    await approve(w, 'D-2');
    await w.execution.start('app', 'D-2', { canary: true });
    assert.deepEqual((await readSnapshot(w, 'D-2')).payload.design_principles?.flags, ['ui', 'nontrivial']);
  } finally {
    await shutdown(w);
  }
});

test('design claims: the forms the grammar allows are taken as written: comments and outer quotes on plan_flags and prototype, spaces in the list, [] or no key for no claim, a reason of 500 characters, " #" kept inside a reason, keys decoded from escapes', () => {
  const head = (...lines: string[]): string => task('D-9', 'T').replace('---\n', `---\n${lines.map((line) => `${line}\n`).join('')}`);
  const digest = 'a'.repeat(64);
  assert.equal(designClaim(head()), undefined);
  assert.equal(designClaim(head('plan_flags: []')), undefined);
  assert.equal(designClaim(head('plan_flags: [ ]  # none yet')), undefined);
  assert.deepEqual(designClaim(head('plan_flags: \'[ui , nontrivial]\' # flags', `prototype: "flow.html@${digest}" # the approved one`, 'principle_exceptions: {"build_\\u0074he_lever": "Small # not a comment"}')),
    { flags: ['ui', 'nontrivial'], prototype: { name: 'flow.html', sha256: digest }, exceptions: new Map([['build_the_lever', 'Small # not a comment']]) });
  const long = 'é'.repeat(500);
  assert.equal(designClaim(head('plan_flags: [redesign]', exceptionsLine({ redesign_from_first_principles: long })))?.exceptions.get('redesign_from_first_principles'), long);
  assert.throws(() => designClaim(head('plan_flags: [redesign]', exceptionsLine({ redesign_from_first_principles: `${long}é` }))), invalidClaim('principle_exceptions'));
  // CRLF line ends are the front matter's own; U+2028 written as a JSON escape in a reason is a character of it.
  const escaped = `principle_exceptions: {"redesign_from_first_principles": "One${String.fromCharCode(92)}u2028line"}`;
  assert.deepEqual(designClaim(head('plan_flags: [redesign]', escaped).replace(/\n/g, '\r\n'))?.exceptions.get('redesign_from_first_principles'), `One${LS}line`);
  // The workflow's keys are refused the same way on a line with another line break, never read as absent.
  for (const line of [`workflow: app${CR}# note`, `note: first${LS}workflow: app`, `overrides: implement:model=x${PS}`]) {
    assert.throws(() => taskWorkflow(head(line)), (error: unknown) => error instanceof WorkflowError && error.message.includes('The value must stay on one line.'), JSON.stringify(line));
  }
});

test('design claims: an empty claim starts on both engines as before (no design field in the snapshot, the checkpoint or job.json, no prototype folder); legacy snapshots read; a malformed, inconsistent or digest-mismatched policy is refused on read, and any policy on a classic job', TIMEOUT, async () => {
  const w = await designWorld('wf-design-empty');
  try {
    await putTask(w, 'E-1', 'plan_flags: []');
    await w.execution.start('app', 'E-1');
    await workflowWorkspace(w);
    await putTask(w, 'E-2', 'plan_flags: [] # nothing claimed');
    await w.execution.start('app', 'E-2');
    for (const ticket of ['E-1', 'E-2']) {
      const dir = w.jobs.dir('app', ticket);
      for (const file of ['job.json', 'workflow.snapshot.json', CHECKPOINT_FILE]) {
        const text = await readFile(join(dir, file), 'utf8').catch(() => '');
        assert.doesNotMatch(text, /"design_principles"|"plan_flags"|"principle_exceptions"|"prototype"/, `${ticket} ${file}`);
      }
      assert.equal(await exists(join(dir, 'prototype')), false);
    }
    assert.deepEqual([(await w.jobs.read('app', 'E-1'))?.engine, (await w.jobs.read('app', 'E-2'))?.engine], ['classic', 'workflow']);
    // The legacy snapshot (no field) reads on its engine.
    assert.ok((await readVerifiedSnapshot(w.jobs.dir('app', 'E-2'), 'workflow')) !== undefined);
    // Policies written into a copy of it, each with its digest computed over the payload.
    const { payload } = await readSnapshot(w, 'E-2');
    const scratch = join(w.env.home, 'snapshots');
    const policy = {
      version: 1, flags: ['ui', 'redesign'], approval: { task_sha256: 'b'.repeat(64), approved_at: '2026-12-21T09:00:00.000Z' }, prototype: { name: PROTO_NAME, sha256: 'c'.repeat(64) },
      principles: [{ id: 'experience_first', waived: false, reason: null }, { id: 'redesign_from_first_principles', waived: true, reason: 'Not now.' }],
    };
    const written = async (value: unknown, digestOf?: unknown): Promise<string> => {
      const dir = join(scratch, String(Math.random()).slice(2));
      const designed = { ...payload, design_principles: value };
      await writeWorkflowSnapshot(dir, Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest((digestOf ?? designed) as WorkflowSnapshotV1), payload: designed }, null, 2)}\n`));
      return dir;
    };
    const good = await written(policy);
    assert.deepEqual((await readVerifiedSnapshot(good, 'workflow'))?.payload.design_principles, policy);
    await assert.rejects(readVerifiedSnapshot(good, 'classic'), { code: 'snapshot_malformed' });
    await assert.rejects(readVerifiedSnapshot(await written({ ...policy, flags: ['ui', 'nontrivial'] }, { ...payload, design_principles: policy })), { code: 'snapshot_mismatch' });
    const [first, second] = policy.principles;
    const broken: unknown[] = [
      { ...policy, version: 2 }, { ...policy, extra: true }, { ...policy, flags: [] }, { ...policy, flags: ['ui', 'ui'] }, { ...policy, flags: ['redesign', 'ui'] },
      { ...policy, principles: [first] }, { ...policy, principles: [second, first] }, { ...policy, principles: [first, { ...second, reason: null }] },
      { ...policy, principles: [first, { ...second, waived: false, reason: null }] }, { ...policy, principles: [{ ...first, reason: 'Unwaived.' }, second] },
      { ...policy, principles: [first, { ...second, reason: ' ' }] }, { ...policy, approval: null }, { ...policy, approval: { ...policy.approval, approved_at: 'yesterday' } },
      // Over the 500-character bound; times of the right form that the calendar does not have.
      { ...policy, principles: [first, { ...second, reason: 'x'.repeat(501) }] }, { ...policy, principles: [first, { ...second, reason: '😀'.repeat(501) }] },
      ...['2026-99-99T99:99:99Z', '2026-02-30T09:00:00.000Z', '2026-12-21T24:00:00Z', '2026-12-21T09:60:00Z', '2026-12-21T09:00:60Z'].map((approvedAt) => ({ ...policy, approval: { ...policy.approval, approved_at: approvedAt } })),
      { ...policy, approval: { ...policy.approval, task_sha256: 'B'.repeat(64) } }, { ...policy, prototype: null }, { ...policy, prototype: { name: 'Flow.html', sha256: 'c'.repeat(64) } },
      { ...policy, prototype: { ...policy.prototype, sha256: 'c' } }, { ...policy, principles: [{ ...first, waived: true, reason: 'Waived.' }, second] },
      { version: 1, flags: ['nontrivial'], principles: [{ id: 'build_the_lever', waived: true, reason: 'Small.' }], approval: null, prototype: null },
      null, [], 'policy',
    ];
    for (const value of broken) {
      await assert.rejects(readVerifiedSnapshot(await written(value), 'workflow'), { code: 'snapshot_malformed' }, JSON.stringify(value));
    }
    // At the bound (500 code points, 1000 UTF-16 units) and on a leap day: read as written.
    const bounded = { ...policy, approval: { ...policy.approval, approved_at: '2028-02-29T23:59:59Z' }, principles: [first, { ...second, reason: '😀'.repeat(500) }] };
    assert.deepEqual((await readVerifiedSnapshot(await written(bounded), 'workflow'))?.payload.design_principles, bounded);
    // An unwaived review principle: read as frozen, its delivery held by its own proof.
    const reviewed = { version: 1, flags: ['nontrivial'], principles: [{ id: 'build_the_lever', waived: false, reason: null }], approval: null, prototype: null };
    assert.deepEqual((await readVerifiedSnapshot(await written(reviewed), 'workflow'))?.payload.design_principles, reviewed);
  } finally {
    await shutdown(w);
  }
});

test('design claims: a prototype claim publishes the verified bytes (0600 in a 0700 folder, an existing folder open to others made private first) before the snapshot and job record and freezes its exact policy; a blocked or linked publication fails the Start with start_failed and claims nothing', TIMEOUT, async () => {
  const w = await designWorld('wf-design-publish');
  try {
    await workflowWorkspace(w);
    const digest = await plannedPrototype(w, 'F-1');
    await putTask(w, 'F-1', 'plan_flags: [ui]', prototypeLine(digest));
    const dir = w.jobs.dir('app', 'F-1');
    // The snapshot blocked: the prototype was published before it.
    await mkdir(snapshotPath(w, 'F-1'), { recursive: true });
    await assert.rejects(w.execution.start('app', 'F-1'), { code: 'start_failed', message: 'The workflow snapshot could not be written (EISDIR).' });
    assert.equal(await readFile(jobCopyOf(w, 'F-1'), 'utf8'), PROTO);
    assert.equal(await exists(join(dir, 'job.json')), false);
    await rm(snapshotPath(w, 'F-1'), { recursive: true });
    // The prototype's publication blocked (a file where its folder goes): no snapshot, no record.
    await rm(join(dir, 'prototype'), { recursive: true });
    await writeFile(join(dir, 'prototype'), 'not a folder');
    await assert.rejects(w.execution.start('app', 'F-1'), { code: 'start_failed', message: 'The job\'s prototype could not be written.' });
    assert.deepEqual([await exists(snapshotPath(w, 'F-1')), await exists(join(dir, 'job.json'))], [false, false]);
    await rm(join(dir, 'prototype'));
    // A link where its folder goes, to a folder of the home: refused the same way, nothing written through it.
    await mkdir(join(w.env.home, 'linked-prototype'), { mode: 0o700 });
    await symlink(join(w.env.home, 'linked-prototype'), join(dir, 'prototype'));
    await assert.rejects(w.execution.start('app', 'F-1'), { code: 'start_failed', message: 'The job\'s prototype could not be written.' });
    assert.deepEqual([await readdir(join(w.env.home, 'linked-prototype')), await exists(snapshotPath(w, 'F-1')), await exists(join(dir, 'job.json'))], [[], false, false]);
    await rm(join(dir, 'prototype'));
    // A real folder left open to others (0755, a retry's): made private before the bytes go in.
    await mkdir(join(dir, 'prototype'));
    await chmod(join(dir, 'prototype'), 0o755);
    // Published: both files there at the first job.json.
    const original = w.execution.jobs.write.bind(w.execution.jobs);
    let seen: boolean[] | undefined;
    w.execution.jobs.write = async (job: Job) => {
      seen ??= [await exists(jobCopyOf(w, 'F-1')), await exists(snapshotPath(w, 'F-1'))];
      return original(job);
    };
    await w.execution.start('app', 'F-1');
    assert.deepEqual(seen, [true, true]);
    assert.equal(await readFile(jobCopyOf(w, 'F-1'), 'utf8'), PROTO);
    assert.deepEqual([(await stat(jobCopyOf(w, 'F-1'))).mode & 0o777, (await stat(join(dir, 'prototype'))).mode & 0o777], [0o600, 0o700]);
    const { digest: written, payload } = await readSnapshot(w, 'F-1');
    assert.deepEqual(payload.design_principles, { version: 1, flags: ['ui'], principles: [{ id: 'experience_first', waived: false, reason: null }], approval: null, prototype: { name: PROTO_NAME, sha256: digest } });
    assert.equal((await readVerifiedSnapshot(dir, 'workflow'))?.digest, written);
    assert.equal(written, workflowSnapshotDigest(payload));
    const job = (await w.jobs.read('app', 'F-1'))!;
    assert.equal(Object.keys(job).some((key) => /design|prototype|principle/.test(key)), false);
  } finally {
    await shutdown(w);
  }
});

test('design claims: a prototype-only claim in a workspace without required approval keeps its admitted text: an edit after admission (a waiver added, another digest) reaches neither the worktree\'s Task file, task.md, review-task.md nor task_sha256, on Start and on Restart', TIMEOUT, async () => {
  const w = await designWorld('wf-design-admitted');
  try {
    await workflowWorkspace(w);
    const digest = await plannedPrototype(w, 'P-1');
    const admitted = await putTask(w, 'P-1', 'plan_flags: [ui]', prototypeLine(digest));
    const edited = admitted.replace(prototypeLine(digest), `${prototypeLine('e'.repeat(64))}\n${exceptionsLine({ experience_first: 'Added after the check.' })}`);
    assert.notEqual(edited, admitted);
    // The edit lands once the claim was admitted and its record is being written, before the worktree's first copy.
    const original = w.execution.jobs.write.bind(w.execution.jobs);
    w.execution.jobs.write = async (job: Job) => {
      if (job.ticket === 'P-1' && job.state === 'starting' && (await readFile(join(w.repo, '.software-factory', 'P-1.md'), 'utf8')) === admitted) {
        await writeFile(join(w.repo, '.software-factory', 'P-1.md'), edited);
      }
      return original(job);
    };
    const copies = async (): Promise<string[]> => {
      const job = (await w.jobs.read('app', 'P-1'))!;
      return [
        await readFile(join(job.worktree!, '.software-factory', 'P-1.md'), 'utf8'), (await w.jobs.readTaskCopy('app', 'P-1'))!, await readFile(join(w.jobs.dir('app', 'P-1'), 'review-task.md'), 'utf8'), job.task_sha256!,
      ];
    };
    await w.execution.start('app', 'P-1');
    assert.deepEqual(await copies(), [admitted, admitted, admitted, sha(admitted)]);
    assert.equal((await readSnapshot(w, 'P-1')).payload.design_principles?.prototype?.sha256, digest);
    // Restart: the same, from the text its checks admitted.
    await w.execution.abort('app', 'P-1', false);
    await writeFile(join(w.repo, '.software-factory', 'P-1.md'), admitted);
    await w.execution.restart('app', 'P-1');
    assert.deepEqual(await copies(), [admitted, admitted, admitted, sha(admitted)]);
  } finally {
    await shutdown(w);
  }
});

test('design claims: an unflagged Task in a workspace without required approval keeps an ordinary edit made at the claim, but an edit that adds a design claim (a waiver, a UI declaration) reaches no first copy, on both engines and on Restart: the worktree\'s Task file, task.md, review-task.md and task_sha256 are the admitted text, and the snapshot has no policy', TIMEOUT, async () => {
  const w = await designWorld('wf-design-unflagged');
  try {
    // The edit of each ticket lands once its claim was admitted and its record is being written, before the worktree's first copy.
    const edits = new Map<string, { admitted: string; edited: string }>();
    const original = w.execution.jobs.write.bind(w.execution.jobs);
    w.execution.jobs.write = async (job: Job) => {
      const edit = edits.get(job.ticket);
      if (edit !== undefined && job.state === 'starting' && (await readFile(join(w.repo, '.software-factory', `${job.ticket}.md`), 'utf8')) === edit.admitted) {
        await writeFile(join(w.repo, '.software-factory', `${job.ticket}.md`), edit.edited);
      }
      return original(job);
    };
    const copies = async (ticket: string): Promise<string[]> => {
      const job = (await w.jobs.read('app', ticket))!;
      return [
        await readFile(join(job.worktree!, '.software-factory', `${ticket}.md`), 'utf8'), (await w.jobs.readTaskCopy('app', ticket))!, await readFile(join(w.jobs.dir('app', ticket), 'review-task.md'), 'utf8'), job.task_sha256!,
      ];
    };
    const added = {
      ordinary: 'points: 2',
      waiver: `plan_flags: [nontrivial]\n${exceptionsLine({ build_the_lever: 'Added at the claim.' })}`,
      ui: `plan_flags: [ui]\n${prototypeLine('a'.repeat(64))}`,
    };
    let number = 0;
    for (const engine of ['classic', 'workflow'] as const) {
      await (engine === 'workflow' ? workflowWorkspace(w) : undefined);
      for (const [label, lines] of Object.entries(added)) {
        const ticket = `U-${++number}`;
        const admitted = await putTask(w, ticket);
        const edited = admitted.replace('---\n', `---\n${lines}\n`);
        edits.set(ticket, { admitted, edited });
        await w.execution.start('app', ticket);
        const kept = label === 'ordinary' ? edited : admitted;
        assert.deepEqual(await copies(ticket), [kept, kept, kept, sha(kept)], `${engine} ${label}`);
        assert.equal((await w.jobs.read('app', ticket))?.engine, engine, `${engine} ${label}`);
        assert.equal((await readSnapshot(w, ticket)).payload.design_principles, undefined, `${engine} ${label}`);
      }
    }
    // Restart: the same, from the text its checks admitted.
    const ticket = `U-${number}`;
    await w.execution.abort('app', ticket, false);
    await writeFile(join(w.repo, '.software-factory', `${ticket}.md`), edits.get(ticket)!.admitted);
    await w.execution.restart('app', ticket);
    const { admitted } = edits.get(ticket)!;
    assert.deepEqual(await copies(ticket), [admitted, admitted, admitted, sha(admitted)], 'restart');
    assert.equal((await readSnapshot(w, ticket)).payload.design_principles, undefined, 'restart');
  } finally {
    await shutdown(w);
  }
});

test('design claims: every source refusal of the prototype, with its message, on Start and on Restart\'s first check, before anything is created or the old run touched', TIMEOUT, async () => {
  const w = await designWorld('wf-design-source');
  try {
    await workflowWorkspace(w);
    const old = await abortedJob(w, 'S-1');
    const digest = bytesSha(PROTO);
    await putTask(w, 'S-1', 'plan_flags: [ui]', prototypeLine(digest));
    await putTask(w, 'S-2', 'plan_flags: [ui]', prototypeLine(digest));
    const before = await oldRun(w, 'S-1', old.worktree!);
    const refused = async (message: string, label: string): Promise<void> => {
      await assert.rejects(w.execution.start('app', 'S-2'), { code: 'invalid_content', message }, `Start: ${label}`);
      await nothingOf(w, 'S-2');
      await assert.rejects(w.execution.restart('app', 'S-1'), { code: 'invalid_content', message }, `Restart: ${label}`);
      assert.deepEqual(await oldRun(w, 'S-1', old.worktree!), before, label);
    };
    // Each condition made for both tickets from an empty planning folder.
    const each = async (make: (ticket: string) => Promise<void>): Promise<void> => {
      await rm(join(planningRoot(w), 'prototypes'), { recursive: true, force: true });
      await mkdir(planningRoot(w), { recursive: true });
      for (const ticket of ['S-1', 'S-2']) {
        await make(ticket);
      }
    };
    await each(async (ticket) => void (await plannedPrototype(w, ticket)));
    process.env.SF_PLANNING_DIR = join(w.env.home, 'nowhere');
    await refused(SOURCE.unchecked, 'a planning folder that does not exist');
    process.env.SF_PLANNING_DIR = 'planning';
    await refused(SOURCE.unchecked, 'a planning folder that is not absolute');
    process.env.SF_PLANNING_DIR = planningRoot(w);
    await each(async () => undefined);
    await refused(SOURCE.missing, 'no prototypes folder');
    await each(async (ticket) => void (await mkdir(prototypeDir(w, ticket), { recursive: true })));
    await refused(SOURCE.missing, 'no file');
    await each(async (ticket) => {
      await mkdir(join(planningRoot(w), 'elsewhere', ticket), { recursive: true });
      await writeFile(join(planningRoot(w), 'elsewhere', ticket, PROTO_NAME), PROTO);
      await mkdir(join(prototypeDir(w, ticket), '..'), { recursive: true });
      await symlink(join(planningRoot(w), 'elsewhere', ticket), prototypeDir(w, ticket));
    });
    await refused(SOURCE.linked, 'a linked ticket folder');
    await each(async (ticket) => {
      await mkdir(prototypeDir(w, ticket), { recursive: true });
      await writeFile(join(prototypeDir(w, ticket), 'real.html'), PROTO);
      await symlink(join(prototypeDir(w, ticket), 'real.html'), sourceOf(w, ticket));
    });
    await refused(SOURCE.linked, 'a linked file');
    await each(async (ticket) => {
      await plannedPrototype(w, ticket);
      await link(sourceOf(w, ticket), join(prototypeDir(w, ticket), 'second.html'));
    });
    await refused(SOURCE.linked, 'a hard-linked file');
    await each(async (ticket) => void (await mkdir(sourceOf(w, ticket), { recursive: true })));
    await refused(SOURCE.linked, 'a folder at the file');
    await each(async (ticket) => {
      await mkdir(prototypeDir(w, ticket), { recursive: true });
      spawnSync('mkfifo', [sourceOf(w, ticket)]);
    });
    await refused(SOURCE.linked, 'a pipe at the file');
    // A socket at the file, whose open for reading fails (ENXIO) before its type is read: the wrong type all the same.
    const sockets: Server[] = [];
    await each(async (ticket) => {
      await mkdir(prototypeDir(w, ticket), { recursive: true });
      sockets.push(await socketAt(sourceOf(w, ticket)));
    });
    try {
      assert.ok((await lstat(sourceOf(w, 'S-2'))).isSocket());
      await refused(SOURCE.linked, 'a socket at the file');
    } finally {
      await Promise.all(sockets.map((server) => new Promise((done) => server.close(done))));
    }
    await each(async (ticket) => void (await plannedPrototype(w, ticket, Buffer.alloc(4 * 1024 * 1024 + 1, 0x20))));
    await refused(SOURCE.large, 'one byte over 4 MiB');
    await each(async (ticket) => void (await plannedPrototype(w, ticket, `${PROTO}<!-- changed -->\n`)));
    await refused(SOURCE.mismatch, 'other bytes');
    if (process.getuid?.() !== 0) {
      await each(async (ticket) => {
        await plannedPrototype(w, ticket);
        await chmod(prototypeDir(w, ticket), 0o000);
      });
      await refused(SOURCE.unchecked, 'an unreadable ticket folder');
      for (const ticket of ['S-1', 'S-2']) {
        await chmod(prototypeDir(w, ticket), 0o700);
      }
    }
    // Exactly at the bound, with its digest: Start claims it.
    const bound = Buffer.alloc(4 * 1024 * 1024, 0x20);
    await putTask(w, 'S-2', 'plan_flags: [ui]', prototypeLine(await plannedPrototype(w, 'S-2', bound)));
    await w.execution.start('app', 'S-2');
    assert.deepEqual(await readFile(jobCopyOf(w, 'S-2')), bound);
  } finally {
    process.env.SF_PLANNING_DIR = planningRoot(w);
    await shutdown(w);
  }
});

test('design claims: Restart checks the claim before the runner drains and prepares it again before the retirement: a source changed between the checks refuses with the old run kept; a switch to classic during the retirement refuses with design_needs_workflow and puts the old run back; then a Restart publishes the pinned bytes', TIMEOUT, async () => {
  const w = await designWorld('wf-design-restart');
  const original = ControlPart.prototype.endSession;
  try {
    await workflowWorkspace(w);
    const old = await abortedJob(w, 'R-1');
    const digest = await plannedPrototype(w, 'R-1');
    await putTask(w, 'R-1', 'plan_flags: [ui]', prototypeLine(digest));
    const before = await oldRun(w, 'R-1', old.worktree!);
    // The first check passes; the source changes while the runner drains.
    ControlPart.prototype.endSession = async function (this: ControlPart, ...args: Parameters<ControlPart['endSession']>) {
      await original.apply(this, args);
      await writeFile(sourceOf(w, 'R-1'), 'changed while the runner drained\n');
    };
    await assert.rejects(w.execution.restart('app', 'R-1'), { code: 'invalid_content', message: SOURCE.mismatch });
    assert.deepEqual(await oldRun(w, 'R-1', old.worktree!), before);
    ControlPart.prototype.endSession = original;
    await plannedPrototype(w, 'R-1');
    // A recorded switch to classic while Git sets the branch aside: the classic claim's refusal, carried to the final selection.
    const refusal = refusalOf(await pausedRestart(w, 'R-1', false, 'move', async () => {
      await setWorkspaceEngine('app', { mode: 'classic' }, 'cli', { root: w.env.state, configRoot: w.env.config });
    }));
    assert.deepEqual(refusal, NEEDS_WORKFLOW);
    assert.deepEqual(await oldRun(w, 'R-1', old.worktree!), before);
    // Back on workflow, with the source changed after the Restart's checks: the job keeps the pinned bytes.
    await workflowWorkspace(w);
    await w.execution.restart('app', 'R-1');
    await writeFile(sourceOf(w, 'R-1'), 'changed after the Restart\n');
    assert.equal(await readFile(jobCopyOf(w, 'R-1'), 'utf8'), PROTO);
    assert.deepEqual((await readSnapshot(w, 'R-1')).payload.design_principles?.prototype, { name: PROTO_NAME, sha256: digest });
  } finally {
    ControlPart.prototype.endSession = original;
    await shutdown(w);
  }
});

// The advisory workspace software-factory (the factory's own) on the workflow engine, alone in the registry.
const SF = 'software-factory';
async function factoryWorkspace(world: World): Promise<void> {
  await saveRegistry({ workspaces: { [SF]: { read_checkout: world.repo, work_checkout: world.repo } } }, world.env.config);
  const dir = join(world.env.state, 'workspace-engines');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const history = [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }];
  await writeFile(join(dir, `${SF}.json`), JSON.stringify({ schema_version: 1, workspace: SF, mode: 'workflow', revision: 1, history }), { mode: 0o600 });
}
async function factoryTask(world: World, ticket: string, ...lines: string[]): Promise<string> {
  const content = task(ticket, `Task ${ticket}`).replace('---\n', `---\n${lines.map((line) => `${line}\n`).join('')}`);
  await writeTask({ name: SF, readCheckout: world.repo, workCheckout: world.repo }, ticket, content, world.jobs);
  return content;
}
const approveFactory = async (world: World, ticket: string): Promise<string> => (await approvePlan(await resolveWorkspace(SF, world.env.config), ticket, new TicketHistory(world.env.state), world.jobs)).approved_at;

test('design claims (advisory software-factory): a waiver needs the approval of the exact text in every mode: missing, unreadable or of an earlier text refuses with plan_approval_required; an approved claim keeps the approved text (task.md, review-task.md, task_sha256) when the file is edited at the claim and freezes the approval and the scrubbed reasons; a Fix appended needs a fresh approval for the next claim', TIMEOUT, async () => {
  const w = await designWorld('wf-design-waivers');
  try {
    await factoryWorkspace(w);
    // A credentials-file path, which scrubCredentials removes, so the scrub is tested without any key in this file.
    const reason = 'Layout only # not a comment; see /home/someone/.claude/.credentials.json kept out';
    const lines = ['plan_flags: [redesign, nontrivial]', exceptionsLine({ build_the_lever: 'A one-off.', redesign_from_first_principles: reason })];
    const content = await factoryTask(w, 'A-1', ...lines);
    const nothing = async (): Promise<void> => assert.equal(await exists(join(w.jobs.dir(SF, 'A-1'), 'job.json')), false);
    for (const options of [{}, { queued: true }]) {
      await assert.rejects(w.execution.start(SF, 'A-1', options), WAIVER_UNAPPROVED, `missing ${JSON.stringify(options)}`);
    }
    await nothing();
    // The History unreadable.
    const history = join(w.env.state, 'tickets', SF, 'A-1', 'history.jsonl');
    await mkdir(history, { recursive: true });
    await assert.rejects(w.execution.start(SF, 'A-1'), WAIVER_UNAPPROVED, 'unreadable');
    await rm(history, { recursive: true });
    await nothing();
    // An earlier text approved, then edited: refused.
    await approveFactory(w, 'A-1');
    const edited = await factoryTask(w, 'A-1', ...lines, 'points: 3');
    await assert.rejects(w.execution.start(SF, 'A-1'), WAIVER_UNAPPROVED, 'edited after the approval');
    await nothing();
    // The exact text approved; an edit at the claim reaches none of the job's copies.
    await factoryTask(w, 'A-1', ...lines);
    const approvedAt = await approveFactory(w, 'A-1');
    const original = w.execution.jobs.write.bind(w.execution.jobs);
    let done = false;
    w.execution.jobs.write = async (job: Job) => {
      if (!done && job.ticket === 'A-1' && job.state === 'starting') {
        done = true;
        await writeFile(join(w.repo, '.software-factory', 'A-1.md'), edited);
      }
      return original(job);
    };
    await w.execution.start(SF, 'A-1');
    const job = (await w.jobs.read(SF, 'A-1'))!;
    assert.deepEqual([
      await readFile(join(job.worktree!, '.software-factory', 'A-1.md'), 'utf8'), await w.jobs.readTaskCopy(SF, 'A-1'), await readFile(join(w.jobs.dir(SF, 'A-1'), 'review-task.md'), 'utf8'), job.task_sha256,
    ], [content, content, content, sha(content)]);
    const { payload } = JSON.parse(await readFile(join(w.jobs.dir(SF, 'A-1'), 'workflow.snapshot.json'), 'utf8')) as { payload: WorkflowSnapshotV1 };
    assert.deepEqual(payload.design_principles, {
      version: 1, flags: ['redesign', 'nontrivial'], prototype: null, approval: { task_sha256: sha(content), approved_at: approvedAt },
      principles: [{ id: 'redesign_from_first_principles', waived: true, reason: 'Layout only # not a comment; see [redacted] kept out' }, { id: 'build_the_lever', waived: true, reason: 'A one-off.' }],
    });
    // A Fix appended to the approved text: the next claim (Restart) needs its own approval.
    await w.execution.abort(SF, 'A-1', false);
    const fixed = await factoryTask(w, 'A-1', ...lines);
    await writeFile(join(w.repo, '.software-factory', 'A-1.md'), `${fixed}\n## Fix 1\n\nKeep the README short.\n`);
    await assert.rejects(w.execution.restart(SF, 'A-1'), WAIVER_UNAPPROVED);
    assert.equal((await w.jobs.read(SF, 'A-1'))?.state, 'aborted');
    await approveFactory(w, 'A-1');
    await w.execution.restart(SF, 'A-1');
    assert.equal((await w.jobs.read(SF, 'A-1'))?.task_sha256, sha(`${fixed}\n## Fix 1\n\nKeep the README short.\n`));
  } finally {
    await shutdown(w);
  }
});

test('design claims (required approval): the design claim is admitted before the workspace\'s approval on Start as on Restart: a waived claim missing, unreadable or of an earlier text is the waiver\'s own plan_approval_required on manual, queued and canary Start and on Restart, before anything is created or the old run touched; on classic it is design_needs_workflow; a Task without waivers keeps the workspace\'s diagnostic, before a snapshot check that fails (a missing hook); the approved text starts', TIMEOUT, async () => {
  const w = await designWorld('wf-design-required');
  try {
    await requireApproval(w);
    const lines = ['plan_flags: [nontrivial]', exceptionsLine({ build_the_lever: 'A one-off.' })];
    const content = await putTask(w, 'Q-1', ...lines);
    await w.jobs.write(failedJob('Q-1'));
    const oldKept = async (label: string): Promise<void> => {
      const job = await w.jobs.read('app', 'Q-1');
      assert.deepEqual([job?.state, job?.branch], ['failed', 'Q-1-old'], label);
      assert.equal(await exists(snapshotPath(w, 'Q-1')), false, label);
      assert.equal(git(w.repo, 'branch', '--list', 'Q-1-*').trim(), '', label);
      assert.equal(await exists(join(w.env.state, 'worktrees', 'app', 'Q-1')), false, label);
    };
    // Classic: the canary's workflow claim meets the waiver's approval; a classic claim refuses the claim itself.
    await assert.rejects(w.execution.start('app', 'Q-1', { canary: true }), WAIVER_UNAPPROVED, 'canary');
    await assert.rejects(w.execution.start('app', 'Q-1'), { code: 'design_needs_workflow', message: 'The design principles need the workflow engine.' }, 'classic');
    await assert.rejects(w.execution.restart('app', 'Q-1'), { code: 'design_needs_workflow' }, 'classic restart');
    await oldKept('classic');
    await workflowWorkspace(w);
    const refused = async (label: string): Promise<void> => {
      for (const options of [{}, { queued: true }]) {
        await assert.rejects(w.execution.start('app', 'Q-1', options), WAIVER_UNAPPROVED, `${label} ${JSON.stringify(options)}`);
      }
      await assert.rejects(w.execution.restart('app', 'Q-1'), WAIVER_UNAPPROVED, `${label} restart`);
      await oldKept(label);
    };
    await refused('missing');
    const history = join(w.env.state, 'tickets', 'app', 'Q-1', 'history.jsonl');
    await mkdir(history, { recursive: true });
    await refused('unreadable');
    await rm(history, { recursive: true });
    await approve(w, 'Q-1');
    await putTask(w, 'Q-1', ...lines, 'points: 3');
    await refused('an earlier text approved');
    // Without waivers: the workspace's own diagnostic.
    const plain = await putTask(w, 'Q-2');
    await assert.rejects(w.execution.start('app', 'Q-2'), unapproved('Q-2', sha(plain)));
    await nothingOf(w, 'Q-2');
    // A Task without a design claim keeps the workspace's approval first, then a queued Start's slot, before the snapshot's
    // preparation and the hooks' check: with a registered hook whose script is missing, it is still the workspace's diagnostic,
    // manual and queued; once approved, the hook's own refusal. A design claim's admission still comes first (the waiver's message).
    const required = await readFile(join(w.env.config, 'workflows', 'app.yaml'), 'utf8');
    await writeFile(join(w.env.config, 'workflows', 'app.yaml'), `${required}bindings:\n  hooks:\n    lint: {script: lint, sha256: ${sha(HOOK_SCRIPT)}, timeout_ms: 5000}\nsteps:\n  implement:\n    hooks: {before: [lint]}\n`);
    await hookScript(w, undefined);
    for (const options of [{}, { queued: true }]) {
      await assert.rejects(w.execution.start('app', 'Q-2', options), unapproved('Q-2', sha(plain)), `missing hook ${JSON.stringify(options)}`);
      await assert.rejects(w.execution.start('app', 'Q-1', options), WAIVER_UNAPPROVED, `missing hook, waiver ${JSON.stringify(options)}`);
    }
    await nothingOf(w, 'Q-2');
    await oldKept('missing hook');
    await approve(w, 'Q-2');
    await assert.rejects(w.execution.start('app', 'Q-2'), missingHook, 'approved: the hook\'s refusal');
    await nothingOf(w, 'Q-2');
    await writeFile(join(w.env.config, 'workflows', 'app.yaml'), required);
    // The exact text approved: the claim starts and freezes that approval.
    await putTask(w, 'Q-1', ...lines);
    const approvedAt = await approve(w, 'Q-1').then(async () => (await new TicketHistory(w.env.state).approvedAt('app', 'Q-1', sha(content)))!);
    await w.execution.start('app', 'Q-1');
    const { payload } = JSON.parse(await readFile(snapshotPath(w, 'Q-1'), 'utf8')) as { payload: WorkflowSnapshotV1 };
    assert.deepEqual(payload.design_principles?.approval, { task_sha256: sha(content), approved_at: approvedAt });
    assert.equal((await w.jobs.read('app', 'Q-1'))?.task_sha256, sha(content));
  } finally {
    await shutdown(w);
  }
});

test('design claims (advisory software-factory): the queue\'s rows show an unapproved waiver as plan approval required, an entry edited after its approval again; Start anyway is taken and, with the production approval check, the scheduler meets Start\'s refusal, which holds the forced entry for the pass (back in place, last_start restored, no queue error) while the next eligible entry starts', TIMEOUT, async () => {
  const w = await designWorld('wf-design-queue');
  try {
    await factoryWorkspace(w);
    const lines = ['plan_flags: [nontrivial]', exceptionsLine({ build_the_lever: 'A one-off.' })];
    await factoryTask(w, 'Q-1', ...lines);
    const resolve = (name: string) => resolveWorkspace(name, w.env.config);
    const store = new QueueStore(w.env.state, 3);
    const setup = new Setup({ configDir: w.env.config, jobs: w.jobs, exclusive: (work) => work({} as ExclusiveScope) });
    const looked = new RunQueue(store, w.execution, setup, w.jobs, { resolve, planApproval: queuePlanApproval(new TicketHistory(w.env.state), resolve, () => w.env.config) });
    const rows = async (queue: RunQueue): Promise<Array<[string, string | null, boolean]>> => (await queue.view()).entries.map((row) => [row.ticket, row.plan_reason, row.force]);
    await looked.hold();
    await looked.add(SF, 'Q-1');
    assert.deepEqual(await rows(looked), [['Q-1', 'plan approval required', false]]);
    await approveFactory(w, 'Q-1');
    assert.deepEqual(await rows(looked), [['Q-1', null, false]]);
    await factoryTask(w, 'Q-1', ...lines, 'points: 2');
    assert.deepEqual(await rows(looked), [['Q-1', 'plan approval required', false]]);
    // Start anyway is taken: the start meets Start's own claim check. The row still says why.
    assert.deepEqual(await looked.force(SF, 'Q-1'), { force: true });
    assert.deepEqual(await rows(looked), [['Q-1', 'plan approval required', true]]);
    // The production scheduler lets the forced entry through to Start, which refuses: held for the pass, back in place,
    // last_start as it was, no queue error, nothing claimed.
    await store.write({ ...(await store.read()), held: false, hold_reason: null, last_start: '2026-12-01T08:00:00.000Z' });
    const before = await readFile(store.path);
    await looked.schedule();
    await looked.idle();
    assert.deepEqual(await readFile(store.path), before);
    assert.deepEqual((await store.read()).errors, []);
    assert.equal(await exists(join(w.jobs.dir(SF, 'Q-1'), 'job.json')), false);
    // An eligible entry after it starts in the same pass; the held one stays first, unclaimed.
    await factoryTask(w, 'Q-2');
    await looked.hold();
    await looked.add(SF, 'Q-2');
    await store.write({ ...(await store.read()), held: false, hold_reason: null });
    await looked.schedule();
    await looked.idle();
    const after = await store.read();
    assert.deepEqual([after.entries.map((entry) => [entry.ticket, entry.force === true]), after.errors], [[['Q-1', true]], []]);
    assert.notEqual(after.last_start, '2026-12-01T08:00:00.000Z');
    assert.deepEqual([await exists(join(w.jobs.dir(SF, 'Q-1'), 'job.json')), (await w.jobs.read(SF, 'Q-2'))?.ticket], [false, 'Q-2']);
  } finally {
    await shutdown(w);
  }
});

// A stand-in bubblewrap that makes the prototype's read-only bind as a copy under its own root (the
// target /tmp/sf-prototype/<name> mapped there, in the command's words too) and execs the command
// after "--"; a provider that copies what it reads at the mount into seen.
async function prototypeBwrap(world: World, label: string): Promise<{ bwrap: string; provider: string; seen: string }> {
  const dir = join(world.env.home, `bwrap-${label}`);
  const root = join(dir, 'root');
  await mkdir(root, { recursive: true });
  const seen = join(dir, 'seen');
  const bwrap = join(dir, 'bwrap');
  await writeFile(bwrap, [
    '#!/bin/bash',
    `root='${root}'`,
    'while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do',
    '  if [ "$1" = "--ro-bind" ] && [[ "$3" == /tmp/sf-prototype/* ]]; then',
    '    target="$root/sf-prototype/${3#/tmp/sf-prototype/}"',
    '    mkdir -p "$root/sf-prototype" && rm -f "$target" && cp "$2" "$target" && chmod 0444 "$target" || exit 1',
    '    shift 3',
    '    continue',
    '  fi',
    '  shift',
    'done',
    'shift',
    'args=()',
    'for a in "$@"; do args+=("${a//\\/tmp\\/sf-prototype\\//$root/sf-prototype/}"); done',
    'exec "${args[@]}"',
    '',
  ].join('\n'), { mode: 0o755 });
  const provider = join(dir, 'provider');
  await writeFile(provider, `#!/bin/sh\ncat '${root}/sf-prototype/${PROTO_NAME}' > '${seen}' 2>/dev/null || : > '${seen}'\n`, { mode: 0o755 });
  return { bwrap, provider, seen };
}

// One guarded launch of the Implementer through bwrap: its wrapper's arguments, the prototype copy it
// mounted and the copy's modes while it ran, the turn's prompt as the provider gets it, the
// acknowledgement, the hold, whether the provider started (and what it read), and whether the copy
// is gone once the launch ended.
async function launchThrough(launch: AgentLaunch, bwrap: string, provider: string, seen: string, ackMs?: number): Promise<{
  args: string[]; copy: { path: string; bytes: string; modes: [number, number] } | undefined; prompt: string; ack: string; hold: unknown; read: string | undefined; gone: boolean; unconfirmed: unknown;
}> {
  await rm(seen, { force: true });
  const prepared = await prepareGuardedLaunch({ ...launch, sandboxOn: true, bwrapPath: bwrap });
  assert.ok('scratch' in prepared, JSON.stringify(prepared));
  const args = prepared.wrapper(provider);
  const at = args.findIndex((arg, index) => arg === '--ro-bind' && args[index + 2]?.startsWith('/tmp/sf-prototype/'));
  const copy = at < 0 ? undefined : {
    path: args[at + 1]!, bytes: await readFile(args[at + 1]!, 'utf8'),
    modes: [(await stat(args[at + 1]!)).mode & 0o777, (await stat(dirname(args[at + 1]!))).mode & 0o777] as [number, number],
  };
  if (copy !== undefined) {
    assert.equal(args[at + 2], `/tmp/sf-prototype/${PROTO_NAME}`);
    assert.ok(at > args.lastIndexOf('--bind'), 'the read-only copy is bound after every writable bind');
    for (const writable of [launch.worktree, prepared.scratch.dir, prepared.scratch.tmp]) {
      assert.ok(!copy.path.startsWith(`${writable}/`), `${copy.path} is outside ${writable}`);
    }
  }
  const guarded = new GuardedClaudeSpawn({ ...launch, sandboxOn: true, bwrapPath: bwrap }, prepared, () => true, ackMs);
  const child = guarded.spawn({ command: provider, args: [], cwd: launch.worktree, env: { PATH: process.env.PATH }, signal: new AbortController().signal }) as unknown as ChildProcess;
  await new Promise((settle) => child.once('close', settle));
  const hold = await guarded.hold(false);
  const unconfirmed = await guarded.hookFailure(null);
  const prompt = guarded.prompt('Implement the Task.');
  await guarded.dispose();
  const read = await readFile(seen, 'utf8').catch(() => undefined);
  return { args, copy, prompt, ack: guarded.ack.state, hold, read, gone: copy === undefined || !(await exists(dirname(copy.path))), unconfirmed };
}

const launchPorts = (world: World): never => ({ store: { jobs: world.jobs }, locks: {}, settings: { config: world.config, resolve: (name: string) => resolveWorkspace(name, world.env.config) } }) as never;
// The launch an Implementer turn of the job takes (its kind as the adapter finds it).
const turnLaunch = async (world: World, job: Job): Promise<AgentLaunch> => (await implementerLaunch(launchPorts(world), job, await turnKind(job, job.worktree!)))!;

test('design claims: an Implementer launch uses the verified snapshot: the pinned bytes though the planning source changed, a private copy mounted read-only at /tmp/sf-prototype after the writable binds and removed with the launch, the acknowledgement naming it before the provider starts, and the exact design block; a waiver-only claim has the block alone', TIMEOUT, async () => {
  // The runners' own turns refuse at once (no sandbox), so they never hold the Implementer's scratch.
  const w = await designWorld('wf-design-launch', { SF_SANDBOX: 'off' });
  try {
    await workflowWorkspace(w);
    const digest = await plannedPrototype(w, 'L-1');
    await putTask(w, 'L-1', 'plan_flags: [ui, redesign]', prototypeLine(digest), exceptionsLine({ redesign_from_first_principles: 'Not this time.' }));
    await approve(w, 'L-1');
    await w.execution.start('app', 'L-1');
    await writeFile(sourceOf(w, 'L-1'), 'changed after the Start\n');
    const fake = await prototypeBwrap(w, 'L-1');
    const expected = [...BLOCK_HEAD, PROTOTYPE_LINE, 'The user waived redesign_from_first_principles for this run.', '</design-principles>', '', 'Implement the Task.'].join('\n');
    const launch1 = await turnLaunch(w, (await w.jobs.read('app', 'L-1'))!);
    assert.deepEqual(launch1.design, (await readVerifiedSnapshot(w.jobs.dir('app', 'L-1'), 'workflow'))?.payload.design_principles);
    const run1 = await launchThrough(launch1, fake.bwrap, fake.provider, fake.seen);
    assert.deepEqual([run1.ack, run1.hold, run1.unconfirmed, run1.read], ['ok', undefined, undefined, PROTO]);
    assert.deepEqual([run1.copy?.bytes, run1.copy?.modes, run1.gone], [PROTO, [0o600, 0o700], true]);
    assert.equal(run1.prompt, expected);
    // A waiver-only claim: no prototype, no mount, the acknowledgement as before; the block names each waiver in mapping order.
    await putTask(w, 'L-2', 'plan_flags: [nontrivial, ui]', exceptionsLine({ build_the_lever: 'A one-off.', experience_first: 'No screen changes.' }));
    await approve(w, 'L-2');
    await w.execution.start('app', 'L-2');
    const launch = await turnLaunch(w, (await w.jobs.read('app', 'L-2'))!);
    const run = await launchThrough(launch, fake.bwrap, fake.provider, fake.seen);
    assert.deepEqual([run.ack, run.hold, run.copy, run.args.some((arg) => arg.includes('sf-prototype'))], ['ok', undefined, undefined, false]);
    assert.equal(run.prompt, [...BLOCK_HEAD, 'The user waived experience_first for this run.', 'The user waived build_the_lever for this run.', '</design-principles>', '', 'Implement the Task.'].join('\n'));
    // No claim: the prompt as it was.
    await putTask(w, 'L-3');
    await w.execution.start('app', 'L-3');
    const plain = await launchThrough(await turnLaunch(w, (await w.jobs.read('app', 'L-3'))!), fake.bwrap, fake.provider, fake.seen);
    assert.deepEqual([plain.ack, plain.prompt, plain.copy], ['ok', 'Implement the Task.', undefined]);
    // A review's launch carries no design policy.
    const ports = launchPorts(w);
    assert.equal((await agentLaunchFor(ports, (await w.jobs.read('app', 'L-1'))!, 'review')).agentLaunch?.design, undefined);
  } finally {
    await shutdown(w);
  }
});

test('design claims (session): the Implementer session\'s file tools and command sandbox read exactly what the turn\'s own guarded launch mounts: denials built while a replaced snapshot gave no policy (that turn refused, mount_unsafe, no provider) are built again once the original is back, and the next turn of the same session reads the pinned prototype', TIMEOUT, async () => {
  // The runner's own turns refuse at once (no sandbox); this process runs the job's session, through a stand-in bubblewrap.
  const w = await designWorld('wf-design-session', { SF_SANDBOX: 'off' });
  const fake = await runnerBwrap();
  const path = process.env.PATH;
  try {
    await workflowWorkspace(w);
    const digest = await plannedPrototype(w, 'P-1');
    await putTask(w, 'P-1', 'plan_flags: [ui]', prototypeLine(digest));
    await w.execution.start('app', 'P-1');
    const job = await jobIn(w, 'P-1', 'needs_human');
    const dir = w.jobs.dir('app', 'P-1');
    const mount = `/tmp/sf-prototype/${PROTO_NAME}`;
    const frozen = await readFile(snapshotPath(w, 'P-1'));
    const { payload } = JSON.parse(frozen.toString('utf8')) as { payload: WorkflowSnapshotV1 };
    assert.equal(payload.design_principles?.prototype?.name, PROTO_NAME);
    const { design_principles: _policy, ...without } = payload;
    const replace = async (bytes: Buffer): Promise<void> => {
      await rm(snapshotPath(w, 'P-1'));
      await writeWorkflowSnapshot(dir, bytes);
    };
    await script(w.env, [{ text: 'Read it.', calls: [{ tool: 'Read', input: { file_path: mount } }, { tool: 'Read', input: { file_path: '/tmp/elsewhere.txt' } }] }]);
    process.env.PATH = `${fake.bin}${delimiter}${path ?? ''}`;
    const ports = {
      store: { jobs: w.jobs }, locks: { locked: <T>(work: () => Promise<T>): Promise<T> => work() },
      settings: { config: { ...w.config, sandbox: sandboxSettings({}), claudePath: FAKE }, resolve: (name: string) => resolveWorkspace(name, w.env.config) },
    } as never;
    const outcomes: IdleOutcome[] = [];
    let settled: (() => void) | undefined;
    const session = createImplementerSession(ports, job, await resolveWorkspace('app', w.env.config), async (outcome) => {
      outcomes.push(outcome);
      settled?.();
    });
    const turn = (prompt: string): Promise<IdleOutcome> => new Promise<void>((done) => {
      settled = done;
      session.send(prompt, []);
    }).then(() => outcomes.at(-1)!);
    try {
      // A replacement of a valid digest of its own, without the policy, kept while the first turn's launch reads it.
      await replace(Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(without as WorkflowSnapshotV1), payload: without }, null, 2)}\n`));
      const refused = await turn('Implement the Task.');
      assert.ok(!refused.ok && refused.code === 'sandbox_unavailable' && refused.hold?.code === 'sandbox_unavailable' && refused.hold.refusal.reason === 'mount_unsafe', JSON.stringify(refused));
      assert.equal(await exists(join(w.env.home, 'fake-claude.log')), false, 'no provider started');
      // The original back: the same session's next turn mounts the prototype, and its tools may read it.
      await replace(frozen);
      const ran = await turn('Go on.');
      assert.ok(ran.ok, JSON.stringify(ran));
    } finally {
      await session.close();
    }
    const [run, ...more] = await fakeLog(w.env);
    assert.equal(more.length, 0);
    const { filesystem } = (JSON.parse(run!.argv[run!.argv.indexOf('--settings') + 1]!) as { sandbox: { filesystem: { allowRead: string[]; denyRead: string[] } } }).sandbox;
    assert.ok(filesystem.allowRead.includes(mount) && filesystem.denyRead.includes('/tmp'), JSON.stringify(filesystem));
    assert.ok(!filesystem.allowRead.some((entry) => entry.startsWith('/tmp/sf-prototype') && entry !== mount));
    const probes = (await probeLog(w.env)).filter((probe) => probe.tool === 'Read');
    assert.deepEqual(probes.map((probe) => [probe.input.file_path, probe.decision]), [[mount, 'allow'], ['/tmp/elsewhere.txt', 'deny']]);
  } finally {
    process.env.PATH = path;
    await shutdown(w);
    await rm(dirname(fake.bin), { recursive: true, force: true });
  }
});

test('design claims: a pin-bearing job\'s prompt has the skills block first, then the design block, then the turn\'s prompt', TIMEOUT, async () => {
  const { w } = await skillWorld('wf-design-skills', { SF_SANDBOX: 'off' });
  try {
    process.env.SF_PLANNING_DIR = planningRoot(w);
    await workflowWorkspace(w);
    const digest = await plannedPrototype(w, 'K-1');
    await putTask(w, 'K-1', 'plan_flags: [ui]', prototypeLine(digest));
    await w.execution.start('app', 'K-1');
    const dir = w.jobs.dir('app', 'K-1');
    await writeWorkflowSnapshot(dir, snapshotBytes(await withPins(w, (await readSnapshot(w, 'K-1')).payload)));
    const fake = await prototypeBwrap(w, 'K-1');
    const claimed = await turnLaunch(w, (await w.jobs.read('app', 'K-1'))!);
    assert.ok(claimed.pinned !== undefined);
    // The implement step's pinned selection (the runner's own refused turn has moved the cursor on).
    const launch = { ...claimed, pinned: pinnedLaunch({ snapshot: (await readVerifiedSnapshot(w.jobs.dir('app', 'K-1'), 'workflow'))! }, 'implementer', { stepId: 'implement' }) };
    const prepared = await prepareGuardedLaunch({ ...launch, sandboxOn: true, bwrapPath: fake.bwrap });
    assert.ok('scratch' in prepared && prepared.skills.length > 0, JSON.stringify(prepared));
    const guarded = new GuardedClaudeSpawn(launch, prepared, () => true);
    const block = [...BLOCK_HEAD, PROTOTYPE_LINE, '</design-principles>'].join('\n');
    assert.equal(guarded.prompt('Implement the Task.'), withSkills(`${block}\n\nImplement the Task.`, prepared.skills));
    assert.ok(guarded.prompt('Implement the Task.').startsWith('<skills>\n'));
    await guarded.dispose();
  } finally {
    await shutdown(w);
  }
});

test('design claims: a job copy tampered with, or a launch copy that is linked or inside a writable bind, refuses the launch before anything starts (mount_unsafe); an absent, malformed, stale or late acknowledgement is startup_failed and the provider never starts; a line after the deadline changes nothing', TIMEOUT, async () => {
  const w = await designWorld('wf-design-tamper', { SF_SANDBOX: 'off' });
  try {
    await workflowWorkspace(w);
    const digest = await plannedPrototype(w, 'T-1');
    await putTask(w, 'T-1', 'plan_flags: [ui]', prototypeLine(digest));
    await w.execution.start('app', 'T-1');
    const job = (await w.jobs.read('app', 'T-1'))!;
    const fake = await prototypeBwrap(w, 'T-1');
    const launch = { ...(await turnLaunch(w, job)), sandboxOn: true, bwrapPath: fake.bwrap };
    const copy = jobCopyOf(w, 'T-1');
    const unsafe = { code: 'sandbox_unavailable', message: 'The workflow agent sandbox could not start (mount_unsafe).' };
    const refusedLaunch = async (label: string): Promise<void> => {
      assert.deepEqual(await prepareGuardedLaunch(launch), { refusal: 'mount_unsafe' }, label);
      await assert.rejects(guardedTurn(launch, [], () => true), (error: TurnError) => {
        const hold = (error.diagnostics as { hold?: { refusal?: { reason?: string } } } | undefined)?.hold;
        return error.code === unsafe.code && error.message === unsafe.message && hold?.refusal?.reason === 'mount_unsafe';
      }, label);
    };
    const restore = async (): Promise<void> => {
      await rm(join(w.jobs.dir('app', 'T-1'), 'prototype'), { recursive: true, force: true });
      await mkdir(join(w.jobs.dir('app', 'T-1'), 'prototype'), { mode: 0o700 });
      await writeFile(copy, PROTO, { mode: 0o600 });
    };
    await writeFile(copy, 'tampered\n');
    await refusedLaunch('other bytes');
    await restore();
    await rm(copy);
    await refusedLaunch('missing');
    await restore();
    await rm(copy);
    await writeFile(join(w.env.home, 'outside.html'), PROTO);
    await symlink(join(w.env.home, 'outside.html'), copy);
    await refusedLaunch('a link');
    await restore();
    await link(copy, join(w.env.home, 'second.html'));
    await refusedLaunch('a hard link');
    await rm(join(w.env.home, 'second.html'));
    await rm(join(w.jobs.dir('app', 'T-1'), 'prototype'), { recursive: true });
    await mkdir(join(w.env.home, 'elsewhere'));
    await writeFile(join(w.env.home, 'elsewhere', PROTO_NAME), PROTO);
    await symlink(join(w.env.home, 'elsewhere'), join(w.jobs.dir('app', 'T-1'), 'prototype'));
    await refusedLaunch('a linked folder');
    await restore();
    // The launch copy's folder: the state's tmp folder a link into the worktree is refused before anything is written there;
    // a real one inside a writable bind (the worktree, a session's bound folder) is refused by the wrapper (mount_unsafe).
    const linkedState = join(w.env.home, 'linked-state');
    await mkdir(linkedState);
    await mkdir(join(job.worktree!, 'state-tmp'));
    await symlink(join(job.worktree!, 'state-tmp'), join(linkedState, 'tmp'));
    assert.deepEqual(await prepareGuardedLaunch({ ...launch, stateDir: linkedState }), { refusal: 'mount_unsafe' });
    assert.deepEqual(await readdir(join(job.worktree!, 'state-tmp')), []);
    await rm(join(job.worktree!, 'state-tmp'), { recursive: true });
    // In the worktree: refused while the launch is prepared (a state folder in a writable worktree), the copy removed.
    const inWorktree = join(job.worktree!, '.state');
    await mkdir(inWorktree);
    assert.deepEqual(await prepareGuardedLaunch({ ...launch, stateDir: inWorktree }), { refusal: 'mount_unsafe' });
    assert.deepEqual(await readdir(join(inWorktree, 'tmp')), []);
    await rm(inWorktree, { recursive: true });
    // In a session's bound folder (made writable only when the wrapper is built): refused by the wrapper, the copy removed with the launch.
    const bound = join(w.env.home, 'bound');
    await mkdir(bound);
    const boundLaunch = await prepareGuardedLaunch({ ...launch, stateDir: bound });
    assert.ok('scratch' in boundLaunch, JSON.stringify(boundLaunch));
    assert.ok(boundLaunch.wrapper(fake.provider, [join(w.env.home, 'elsewhere')]).includes(`/tmp/sf-prototype/${PROTO_NAME}`), 'outside the binds it is mounted');
    assert.throws(() => boundLaunch.wrapper(fake.provider, [bound]), (error: unknown) => error instanceof GuardRefusal && error.reason === 'mount_unsafe');
    await boundLaunch.dispose();
    assert.deepEqual(await readdir(join(bound, 'tmp')), []);
    await rm(bound, { recursive: true });
    // The acknowledgements: each from a wrapper that would then run the acknowledging command.
    const bwrapWith = async (body: string): Promise<string> => {
      const path = join(w.env.home, `bwrap-${Math.random().toString(16).slice(2)}`);
      await writeFile(path, `#!/bin/bash\n${body}\nexec '${fake.bwrap}' "$@"\n`, { mode: 0o755 });
      return path;
    };
    const startupFailed = (run: Awaited<ReturnType<typeof launchThrough>>, label: string): void => {
      const hold = run.hold as { code?: string; message?: string; refusal?: { reason?: string } } | undefined;
      assert.deepEqual([hold?.code, hold?.message, hold?.refusal?.reason, run.read], ['sandbox_unavailable', 'The workflow agent sandbox could not start (startup_failed).', 'startup_failed', undefined], label);
      assert.ok(run.ack !== 'ok', label);
      assert.equal((run.unconfirmed as TurnError | undefined)?.code, 'sandbox_unavailable', label);
      assert.equal(run.gone, true, label);
    };
    startupFailed(await launchThrough(launch, await bwrapWith('exit 1'), fake.provider, fake.seen), 'absent');
    startupFailed(await launchThrough(launch, await bwrapWith(`printf 'garbage that is longer than any acknowledgement line of a launch\\n' >&2`), fake.provider, fake.seen), 'malformed');
    // Stale: another launch's line, and this launch's nonce in the line of a launch without the prototype.
    startupFailed(await launchThrough(launch, await bwrapWith(`printf '${ACK_PREFIX} ${'d'.repeat(32)} prototype=${PROTO_NAME}\\n' >&2`), fake.provider, fake.seen), 'another launch\'s nonce');
    // The nonce: the fourth word after "--" (/bin/sh -c <script> <nonce> ...).
    const plainLine = await bwrapWith(`after=0; for a in "$@"; do if [ "$after" -gt 0 ]; then after=$((after + 1)); [ "$after" = 5 ] && printf '${ACK_PREFIX} %s\\n' "$a" >&2 && break; fi; [ "$a" = "--" ] && after=1; done`);
    startupFailed(await launchThrough(launch, plainLine, fake.provider, fake.seen), 'without the prototype');
    startupFailed(await launchThrough(launch, await bwrapWith('sleep 5'), fake.provider, fake.seen, 200), 'late');
    // A mount the shell finds missing: no acknowledgement at all.
    const unmounted = join(w.env.home, 'bwrap-unmounted');
    await writeFile(unmounted, '#!/bin/bash\nwhile [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
    startupFailed(await launchThrough(launch, unmounted, fake.provider, fake.seen), 'the mount missing');
    // The deadline passed, then the exact line arrives (one already read into the pipe): it counts for nothing, no approval is
    // written, and the end is the refusal, a result's settlement included.
    const accepted: string[] = [];
    const ack = new Acknowledgement('n'.repeat(32), () => true, () => accepted.push('refused'), () => accepted.push('accepted'), PROTO_NAME);
    ack.expire();
    ack.chunk(`${ACK_PREFIX} ${'n'.repeat(32)} prototype=${PROTO_NAME}\n`);
    ack.expire();
    assert.deepEqual([ack.state, accepted], ['refused', ['refused']]);
    await rm(fake.seen, { force: true });
    const slow = { ...launch, bwrapPath: await bwrapWith('sleep 2') };
    const prepared = await prepareGuardedLaunch(slow);
    assert.ok('scratch' in prepared);
    const late = new GuardedClaudeSpawn(slow, prepared, () => true, 100);
    const child = late.spawn({ command: fake.provider, args: [], cwd: launch.worktree, env: { PATH: process.env.PATH }, signal: new AbortController().signal }) as unknown as ChildProcess;
    await new Promise((done) => setTimeout(done, 300));
    late.ack.chunk(`${ACK_PREFIX} ${prepared.nonce} prototype=${PROTO_NAME}\n`);
    await new Promise((settle) => child.once('close', settle));
    assert.equal(late.ack.state, 'refused');
    const lateHold = await late.hold(false);
    const lateResult = await late.hookFailure(0.01);
    assert.deepEqual([lateHold?.code, lateHold?.message, lateResult?.code, lateResult?.message], ['sandbox_unavailable', 'The workflow agent sandbox could not start (startup_failed).', 'sandbox_unavailable', 'The workflow agent sandbox could not start (startup_failed).']);
    assert.equal(await readFile(fake.seen, 'utf8').catch(() => undefined), undefined, 'the provider never started');
    await late.dispose();
  } finally {
    await shutdown(w);
  }
});

// The workspace's overlay binding the infrastructure category for the user (Retry and Stop).
async function bindInfra(world: World): Promise<void> {
  await mkdir(join(world.env.config, 'workflows'), { recursive: true });
  await writeFile(join(world.env.config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\nbindings:\n  decisions:\n    infra: {category_handler: infrastructure_error, mode: human, rule_version: v1, actions: {retry: retry, stop: stop}}\n');
}

test('design claims: a prototype job\'s refusal that is not its mount\'s or acknowledgement\'s (a disabled sandbox) keeps its bound infrastructure decision: the runner\'s Implement turn stages the request (Retry and Stop) proved by its refusal record, as on any job', TIMEOUT, async () => {
  const w = await designWorld('wf-design-infra', { SF_SANDBOX: 'off' });
  try {
    await workflowWorkspace(w);
    await bindInfra(w);
    const digest = await plannedPrototype(w, 'I-1');
    await putTask(w, 'I-1', 'plan_flags: [ui]', prototypeLine(digest));
    await w.execution.start('app', 'I-1');
    const held = await jobIn(w, 'I-1', 'needs_human');
    assert.deepEqual(held.error, { code: 'decision_requested', message: 'The workflow agent sandbox could not start. Waiting for a decision: sf decision list app I-1' });
    const dir = w.jobs.dir('app', 'I-1');
    const { decision_requests: requests } = JSON.parse(await readFile(join(dir, CHECKPOINT_FILE), 'utf8')) as { decision_requests: Record<string, { request: { cause: unknown; offers: Array<{ handler: string }>; evidence: Array<{ path: string }> } }> };
    const [entry, ...others] = Object.values(requests);
    assert.deepEqual(others, []);
    assert.deepEqual(entry!.request.cause, { kind: 'infrastructure', code: 'sandbox_unavailable', reason: 'sandbox_disabled' });
    assert.deepEqual(entry!.request.offers.map((offer) => offer.handler), ['retry', 'stop']);
    const [record] = entry!.request.evidence;
    assert.ok(record!.path.startsWith('agent-refusals/'), record!.path);
    const refusal = JSON.parse(await readFile(join(dir, record!.path), 'utf8')) as { reason: string; role: string };
    assert.deepEqual([refusal.reason, refusal.role], ['sandbox_disabled', 'implementer']);
  } finally {
    await shutdown(w);
  }
});

// A stand-in bubblewrap for a job's runner (first on its PATH), every guarded launch through it: the prototype's read-only bind
// made as a copy under its own root, the guarded shell's words for the mount (/tmp/sf-prototype/) mapped there, the provider
// told that root (SF_TEST_PROTOTYPE_ROOT), the command after "--" run from --chdir. With $HOME/bypass-ack it skips the guarded
// shell and starts the provider at once, as a wrapper that never acknowledged would.
async function runnerBwrap(): Promise<{ bin: string; root: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'sf-proto-bwrap-'));
  const [bin, root] = [join(dir, 'bin'), join(dir, 'root')];
  await mkdir(bin);
  await mkdir(root);
  await writeFile(join(bin, 'bwrap'), [
    '#!/bin/bash',
    `root='${root}'`,
    'chdir=',
    'while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do',
    '  if [ "$1" = "--ro-bind" ] && [[ "$3" == /tmp/sf-prototype/* ]]; then',
    '    target="$root/sf-prototype/${3#/tmp/sf-prototype/}"',
    '    mkdir -p "$root/sf-prototype" && rm -f "$target" && cp "$2" "$target" && chmod 0444 "$target" || exit 1',
    '    shift 3',
    '    continue',
    '  fi',
    '  [ "$1" = "--chdir" ] && chdir="$2"',
    '  shift',
    'done',
    'shift',
    '[ -n "$chdir" ] && cd "$chdir"',
    'export SF_TEST_PROTOTYPE_ROOT="$root/sf-prototype"',
    'if [ "$1" != /bin/sh ]; then exec "$@"; fi',
    'if [ -e "$HOME/bypass-ack" ]; then shift 4; exec "$@"; fi',
    // Only the guarded shell's script (/bin/sh -c <script> ...) speaks of the mount; the provider's own arguments stay as given.
    'script="${3//\\/tmp\\/sf-prototype\\//$root/sf-prototype/}"',
    'shift 3',
    'exec /bin/sh -c "$script" "$@"',
    '',
  ].join('\n'), { mode: 0o755 });
  return { bin, root };
}

// Polls the job until it is in one of states (at most 90 s).
async function jobIn(world: World, ticket: string, ...states: string[]): Promise<Job> {
  for (const deadline = Date.now() + 90_000; ;) {
    const job = await world.jobs.read('app', ticket);
    if (job !== undefined && states.includes(job.state)) {
      return job;
    }
    assert.ok(Date.now() < deadline, `${ticket} is ${job?.state}, not ${states.join(' or ')}`);
    await new Promise((done) => setTimeout(done, 100));
  }
}
const MAJOR_FINDING = { verdict: 'fix', summary: 'Not the approved layout.', items: [{ path: 'README.md', problem: 'It greets the world.', expected: 'It greets the reader.', severity: 'major' }], accepted_sensitive: [] };

test('design claims (end to end): the job\'s runner runs Implement, Fix and a paused turn\'s Resume through the guarded launch, with an approved waiver and the steps\' selected skills: each provider reads the pinned bytes at /tmp/sf-prototype though the planning source and the Task changed, its file tools and command sandbox may read that file and nothing else of /tmp, its prompt has the frozen design block (the waiver line included), then the turn\'s, with /implement only where the step\'s list holds it; a tampered job copy stops the next Fix with the exact mount_unsafe hold (Go on and Abort, no request, no provider) though the workflow binds infrastructure decisions; a snapshot replaced by one of a valid digest of its own, kept or seen by either of the recovery\'s two reads alone, gives no policy against the run\'s checkpoint (mount_unsafe), and its refusal publishes as the run\'s native stop once the original is back while another attempt\'s or run\'s is dropped; a result no acknowledgement confirmed stops with the exact startup_failed hold', { timeout: 300_000 }, async () => {
  const fake = await runnerBwrap();
  // The Claude review on for the claim's snapshot and for the runner alike.
  const w = await world('wf-design-e2e', {}, { review: true }, { PATH: `${fake.bin}${delimiter}${process.env.PATH ?? ''}`, SF_REVIEW: 'on' });
  process.env.SF_PLANNING_DIR = planningRoot(w);
  try {
    await workflowWorkspace(w);
    // Skills selected for Implement and Fix, and the infrastructure category bound for the user.
    await bindInfra(w);
    await writeFile(join(w.env.config, 'workflows', 'app.yaml'), `${await readFile(join(w.env.config, 'workflows', 'app.yaml'), 'utf8')}steps:\n  implement: {skills: [tdd]}\n  fix: {skills: [implement]}\n`);
    const digest = await plannedPrototype(w, 'E-9');
    const lines = ['plan_flags: [ui, nontrivial]', prototypeLine(digest), exceptionsLine({ build_the_lever: 'A one-off.' })];
    const approvedText = await putTask(w, 'E-9', ...lines);
    await approve(w, 'E-9');
    const mount = `/tmp/sf-prototype/${PROTO_NAME}`;
    const copy = jobCopyOf(w, 'E-9');
    // A turn that copies what its provider reads at the mount into $HOME/seen-<label>, then reads the mount and another file of /tmp through its tools.
    const reads = (label: string): { run: string[][]; calls: Array<{ tool: string; input: Record<string, unknown> }> } => ({
      run: [['sh', '-c', `cat "$SF_TEST_PROTOTYPE_ROOT/${PROTO_NAME}" > "$HOME/seen-${label}"`]],
      calls: [{ tool: 'Read', input: { file_path: mount } }, { tool: 'Read', input: { file_path: '/tmp/elsewhere.txt' } }],
    });
    await script(w.env, [
      { write: { 'README.md': 'hello reader\n' }, text: 'Report of iteration 1', ...reads('implement') },
      { write: { 'README.md': 'hello, reader\n' }, text: 'Report of iteration 2', ...reads('fix') },
      { startFile: 'paused-fix-started', waitFile: 'never-made', text: 'Paused before it ran.' },
      { text: 'Report of iteration 3', calls: reads('resume').calls, run: [...reads('resume').run, ['sh', '-c', `printf 'tampered\\n' > '${copy}'`]] },
      { text: 'A result without a confirmed start.' },
    ]);
    await reviewScript(w.env, [{ output: MAJOR_FINDING }, { output: MAJOR_FINDING }, { output: MAJOR_FINDING }]);
    await w.execution.start('app', 'E-9');
    await writeFile(sourceOf(w, 'E-9'), 'changed after the Start\n');
    // A new revision of the Task, its waiver gone and never approved: the run keeps its frozen approval and waiver.
    await writeFile(join(w.repo, '.software-factory', 'E-9.md'), approvedText.replace(`${lines[2]}\n`, 'points: 2\n').replace(lines[0]!, 'plan_flags: [ui]'));
    // Implement and Fix run; the second Fix is paused while its provider waits, then resumed: the session goes on.
    for (const deadline = Date.now() + 120_000; !(await exists(join(w.env.home, 'paused-fix-started')));) {
      assert.ok(Date.now() < deadline, `turns so far: ${(await fakeLog(w.env).catch(() => [])).length}; the job: ${JSON.stringify(await w.jobs.read('app', 'E-9').then((job) => [job?.state, job?.error]))}`);
      await new Promise((done) => setTimeout(done, 100));
    }
    await w.execution.pause('app', 'E-9');
    await jobIn(w, 'E-9', 'paused');
    await w.execution.resumePaused('app', 'E-9');
    // The resumed turn tampered with the job's copy as its last step: the next Fix's launch refuses.
    const held = await jobIn(w, 'E-9', 'needs_human');
    assert.deepEqual(held.error, { code: 'sandbox_unavailable', message: 'The workflow agent sandbox could not start (mount_unsafe).' });
    assert.deepEqual(STOPS[canonicalStop(held.error?.code, held.error?.message, new Date()) as keyof typeof STOPS].actions.map((action) => action.id), ['goon', 'abort']);
    assert.equal(await exists(join(w.jobs.dir('app', 'E-9'), 'agent-refusals')), false, 'no decision request\'s evidence');
    // The provider logs a turn as it ends: the paused one is not there.
    const turns = await fakeLog(w.env);
    assert.equal(turns.length, 3, 'the refused Fix started no provider');
    const block = [...BLOCK_HEAD, PROTOTYPE_LINE, 'The user waived build_the_lever for this run.', '</design-principles>'].join('\n');
    for (const [index, [label, command]] of [['Implement', '.software-factory/E-9.md\n'], ['Fix', '/implement .software-factory/E-9.md Fix 1\n'], ['Resume', '']].entries()) {
      const turn = turns[index]!;
      // The design block first, then the turn's prompt, its command by the step's own list.
      assert.ok(turn.prompt.startsWith(`${block}\n\n${command}`), `${label}: ${turn.prompt.slice(0, 800)}`);
      const { filesystem } = (JSON.parse(turn.argv[turn.argv.indexOf('--settings') + 1]!) as { sandbox: { filesystem: { allowRead: string[]; denyRead: string[] } } }).sandbox;
      assert.ok(filesystem.allowRead.includes(mount) && filesystem.denyRead.includes('/tmp'), `${label}: ${JSON.stringify(filesystem)}`);
      assert.ok(!filesystem.allowRead.some((path) => path.startsWith('/tmp/sf-prototype') && path !== mount), label);
    }
    assert.ok(turns[2]!.prompt.includes('Continue where you stopped.'), `the Resume's own prompt: ${turns[2]!.prompt.slice(-300)}`);
    for (const label of ['implement', 'fix', 'resume']) {
      assert.equal(await readFile(join(w.env.home, `seen-${label}`), 'utf8'), PROTO, label);
    }
    const probes = (await probeLog(w.env)).filter((probe) => probe.tool === 'Read'); // the reviews' answers are logged there too
    assert.deepEqual(probes.map((probe) => [probe.input.file_path, probe.decision]), [mount, '/tmp/elsewhere.txt', mount, '/tmp/elsewhere.txt', mount, '/tmp/elsewhere.txt'].map((path, index) => [path, index % 2 === 0 ? 'allow' : 'deny']));
    // The policy comes only from the snapshot the run's checkpoint is bound to: a replacement of a valid digest of its own gives none.
    const dir = w.jobs.dir('app', 'E-9');
    const frozen = await readFile(snapshotPath(w, 'E-9'));
    const { payload } = JSON.parse(frozen.toString('utf8')) as { payload: WorkflowSnapshotV1 };
    const { design_principles: policy, ...without } = payload;
    // The approval and the waiver frozen at the claim, whatever the Task now says.
    assert.equal(policy?.approval?.task_sha256, sha(approvedText));
    assert.deepEqual(policy?.principles, [{ id: 'experience_first', waived: false, reason: null }, { id: 'build_the_lever', waived: true, reason: 'A one-off.' }]);
    assert.ok(await exists(join(dir, CHECKPOINT_FILE)), 'the run\'s checkpoint is there');
    const other = { ...payload, design_principles: { ...policy!, prototype: { name: PROTO_NAME, sha256: 'f'.repeat(64) } } };
    const runDigest = (JSON.parse(frozen.toString('utf8')) as { digest: string }).digest;
    const runPosition = (JSON.parse(await readFile(join(dir, CHECKPOINT_FILE), 'utf8')) as { position: { stepId: string; attempt: string | null } }).position;
    // The refusal of a launch that took no policy, as the runner publishes it once the original snapshot is back (publishHold's pair,
    // heldError): the run's own native stop with Go on and Abort, never a stale refusal dropped with the job left working; another
    // attempt's or another run's refusal of the same kind is still stale (dropped).
    const publishedAsRunStop = async (swapped: AgentLaunch, label: string): Promise<void> => {
      assert.equal(swapped.design, 'unbound', label);
      assert.equal(swapped.context.snapshot_digest, runDigest, `${label}: the launch names the run's snapshot`);
      assert.deepEqual([swapped.context.step_id, swapped.context.attempt], [runPosition.stepId, runPosition.attempt], `${label}: and the run's cursor`);
      assert.deepEqual(await prepareGuardedLaunch({ ...swapped, sandboxOn: true, bwrapPath: join(fake.bin, 'bwrap') }), { refusal: 'mount_unsafe' }, label);
      assert.ok((await readVerifiedSnapshot(dir, 'workflow'))?.digest === runDigest, `${label}: the original is back`);
      const stop = await heldError(launchPorts(w), held, refusalHold(swapped, 'mount_unsafe'));
      assert.deepEqual(stop, { code: 'sandbox_unavailable', message: 'The workflow agent sandbox could not start (mount_unsafe).' }, `${label}: a recoverable stop`);
      assert.deepEqual(STOPS[canonicalStop(stop.code, stop.message, new Date()) as keyof typeof STOPS].actions.map((action) => action.id), ['goon', 'abort'], label);
      for (const context of [{ ...swapped.context, attempt: 'stale-attempt' }, { ...swapped.context, created_at: '2000-01-01T00:00:00.000Z' }]) {
        assert.equal(await heldError(launchPorts(w), held, refusalHold({ ...swapped, context }, 'mount_unsafe')), undefined, `${label}: stale`);
      }
    };
    // Kept: both of the recovery's reads see the replacement, so the checkpoint's own check fails; the checkpoint alone still names the run.
    for (const [label, next] of [['no policy', without], ['another prototype', other]] as const) {
      await rm(snapshotPath(w, 'E-9'));
      await writeWorkflowSnapshot(dir, Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(next as WorkflowSnapshotV1), payload: next }, null, 2)}\n`));
      assert.ok((await readVerifiedSnapshot(dir, 'workflow')) !== undefined, `${label}: the replacement verifies on its own`);
      const swapped = (await implementerLaunch(launchPorts(w), held, 'implementation'))!;
      await rm(snapshotPath(w, 'E-9'));
      await writeWorkflowSnapshot(dir, frozen);
      await publishedAsRunStop(swapped, `kept, ${label}`);
    }
    assert.deepEqual((await implementerLaunch(launchPorts(w), held, 'implementation'))?.design, policy);
    // A replacement read by one of the recovery's two reads alone, the original for the other. The first read's: the recovery
    // verifies, but its snapshot is not the one the checkpoint is bound to. The second's (the checkpoint's own): its check fails.
    // Either way the launch takes no policy (mount_unsafe), and its refusal names the run's snapshot and cursor.
    for (const [read, which] of [['first', 0], ['second', 1]] as const) {
      for (const [label, next] of [['no policy', without], ['another prototype', other]] as const) {
        const replacement = join(w.env.home, `replacement-${label.replace(' ', '-')}.json`);
        await writeFile(replacement, `${JSON.stringify({ digest: workflowSnapshotDigest(next as WorkflowSnapshotV1), payload: next }, null, 2)}\n`);
        const open = fs.promises.open;
        let reads = 0;
        fs.promises.open = async (path, ...rest) => {
          const swap = String(path) === snapshotPath(w, 'E-9') && reads++ === which;
          return open(swap ? replacement : path, ...rest);
        };
        syncBuiltinESMExports();
        let swapped: AgentLaunch;
        try {
          swapped = (await implementerLaunch(launchPorts(w), held, 'implementation'))!;
        } finally {
          fs.promises.open = open;
          syncBuiltinESMExports();
        }
        assert.ok(reads >= 2, `${read} read, ${label}: the snapshot read twice`);
        await publishedAsRunStop(swapped, `${read} read, ${label}`);
      }
    }
    assert.equal(await exists(join(dir, 'agent-refusals')), false, 'no decision request\'s evidence');
    assert.deepEqual((await implementerLaunch(launchPorts(w), held, 'implementation'))?.design, policy);
    // The copy put back, then a wrapper that starts the provider without the acknowledgement: its successful result is refused.
    await writeFile(copy, PROTO, { mode: 0o600 });
    await writeFile(join(w.env.home, 'bypass-ack'), '');
    await w.execution.say('app', 'E-9', 'Go on.');
    for (const deadline = Date.now() + 90_000; (await fakeLog(w.env)).length < 4;) {
      assert.ok(Date.now() < deadline, 'the provider of the Go on ran');
      await new Promise((done) => setTimeout(done, 100));
    }
    const unconfirmed = await jobIn(w, 'E-9', 'needs_human');
    assert.deepEqual(unconfirmed.error, { code: 'sandbox_unavailable', message: 'The workflow agent sandbox could not start (startup_failed).' });
    assert.equal((await reviewLog(w.env)).length, 3, 'no review of a result without a confirmed start');
  } finally {
    await shutdown(w);
    await rm(dirname(fake.bin), { recursive: true, force: true });
  }
});
