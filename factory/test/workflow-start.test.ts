// The workflow snapshot at a job's claim (src/workflow-snapshot.ts, src/execution/start.ts): a
// manual and a queued Start publish workflow.snapshot.json (0o600, in a 0o700 job folder) before the
// first job.json; an invalid Task or overlay refuses the Start before anything is created or
// retired; a blocked publication fails the Start with start_failed before launch and a retry
// replaces the bytes a failed claim left; the tests slot stays without a test command, the e2e
// step only with an e2e command; an overlay saved by the dashboard's editor is what the next manual
// and queued claims freeze; the frozen reviewer flags match the classic engine's choice at the
// claim; where the workspace requires plan approval, every new claim (manual, queued, canary,
// Restart with or without kept files) needs the approval of the exact text it read, and an edit after
// it reaches none of the first copies. Those tests run a real Execution in this process (the fake Claude Code as the
// Implementer, its turn held so no review starts) and abort their live jobs at the end. The last
// runs sf serve with the fake Claude and the fake Codex through each setting's first review round
// and checks the reviewers that ran against the frozen flags.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { cp, lstat, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename, delimiter, dirname, join } from 'node:path';
import { mock, test } from 'node:test';
import type { Config } from '../src/config.js';
import { Execution } from '../src/execution.js';
import { type Job, JobStore, TERMINAL_STATES } from '../src/jobs.js';
import { approvePlan } from '../src/plan-approval.js';
import { resolveWorkspace, saveRegistry } from '../src/registry.js';
import { TicketHistory } from '../src/ticket-history.js';
import { runnerLauncher } from '../src/runner.js';
import { writeTask } from '../src/task-file.js';
import { prepareWorkflowSnapshot, readVerifiedSnapshot, readWorkflowSnapshot, workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { skillClaim } from '../src/workflow-skills.js';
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
import { call, codexScript, type Env, FAKE, fakeCodex, git, newEnv, newRepo, processEnv, reviewScript, script, serve, stop, task, waitFor } from './support/harness.js';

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
async function world(name: string, entry: Record<string, unknown> = {}, settings: Partial<Config> = {}): Promise<World> {
  const env = await newEnv(name);
  const repo = await newRepo(env, `${name}-repo`, false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, ...entry } } }, env.config);
  await script(env, [{ delayMs: 120_000 }]);
  process.env.HOME = env.home;
  process.env.SF_CONFIG_DIR = env.config;
  const config: Config = { ...BASE, stateDir: env.state, worktreeRoot: join(env.state, 'worktrees'), ...settings };
  const execution = new Execution(config, (workspace) => resolveWorkspace(workspace, env.config), () => {}, '', { launch: runnerLauncher(processEnv(env)), maxRunning: async () => 5 });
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

const OVERLAY = 'schema_version: 1\nextends: classic\nsteps:\n  implement: {skills: [tdd, implement]}\n  claude_review: {skills: [frontend-design]}\n';

// Two sources: pstack (tdd with a support file, implement), ux (frontend-design); the overlay selecting them.
async function skillWorld(name: string): Promise<{ w: World; pstack: Awaited<ReturnType<typeof skillSource>>; ux: Awaited<ReturnType<typeof skillSource>> }> {
  const w = await world(name);
  const pstack = await skillSource(w, 'pstack', { 'skills/tdd/SKILL.md': '---\nname: tdd\n---\nRed, green.\n', 'skills/tdd/ref.md': 'more\n', 'skills/implement/SKILL.md': 'Implement.\n' }, { tdd: 'skills/tdd', implement: 'skills/implement' });
  const ux = await skillSource(w, 'ux', { 'frontend-design/SKILL.md': '---\nname: frontend-design\n---\nDesign.\n' }, { 'frontend-design': 'frontend-design' });
  await writeSkillRegistry(w, [pstack, ux]);
  await mkdir(join(w.env.config, 'workflows'), { recursive: true });
  await writeFile(join(w.env.config, 'workflows', 'app.yaml'), OVERLAY);
  return { w, pstack, ux };
}

const pinOf = (source: { commit: string; content_sha256: string; skills: Record<string, string> }) => ({ commit: source.commit, content_sha256: source.content_sha256, skills: source.skills });
const eventTypes = async (world: World, ticket: string): Promise<string[]> => (await readFile(world.jobs.eventsPath('app', ticket), 'utf8')).trim().split('\n').map((line) => String((JSON.parse(line) as { type?: unknown }).type));

test('skills: manual and queued workflow claims pin their selection (deterministic bytes, no recorded skills); a classic claim stays pinless and reads no registry', TIMEOUT, async () => {
  const { w, pstack, ux } = await skillWorld('wf-skill-claims');
  try {
    await workflowWorkspace(w);
    const content = await putTask(w, 'K-1', 'overrides: fix:skills=implement, codex_gate:skills=[]');
    await putTask(w, 'K-2');
    await w.execution.start('app', 'K-1');
    await w.execution.start('app', 'K-2', { queued: true });
    const { bytes, payload } = await readSnapshot(w, 'K-1');
    assert.deepEqual(payload.skill_pins, { pstack: pinOf(pstack), ux: pinOf(ux) });
    const workspace = await resolveWorkspace('app', w.env.config);
    assert.deepEqual(bytes, await prepareWorkflowSnapshot(workspace, w.config, content, undefined, w.env.config, skillClaim(w.env.state, w.env.config)));
    assert.deepEqual((await readSnapshot(w, 'K-2')).payload.skill_pins, { pstack: pinOf(pstack), ux: pinOf(ux) });
    for (const ticket of ['K-1', 'K-2']) {
      assert.ok(!(await eventTypes(w, ticket)).includes('skills'), `${ticket} records no legacy skills`);
    }
    // Classic: the registry gone, the same Task claims a pinless snapshot, its digest as before pins.
    await workflowWorkspace(w, 'classic');
    await rm(join(w.env.config, 'skill-sources.json'));
    await removeSealed(join(w.env.state, 'skill-sources'));
    const classic = await putTask(w, 'K-3', 'overrides: fix:skills=implement');
    await w.execution.start('app', 'K-3');
    const pinless = await readSnapshot(w, 'K-3');
    assert.equal(Object.hasOwn(pinless.payload, 'skill_pins'), false);
    assert.deepEqual(pinless.bytes, await prepareWorkflowSnapshot(workspace, w.config, classic, undefined, w.env.config));
    assert.ok((await eventTypes(w, 'K-3')).includes('skills'));
  } finally {
    await shutdown(w);
  }
});

test('skills: a workflow claim refuses an unregistered ID or a bundle that does not verify (invalid_content) before anything is created; zero skills pin {}', TIMEOUT, async () => {
  const { w, pstack, ux } = await skillWorld('wf-skill-refused');
  try {
    await workflowWorkspace(w);
    await putTask(w, 'K-4', 'overrides: implement:skills=tdd+nobody');
    await assert.rejects(w.execution.start('app', 'K-4'), (error: { code?: string; message?: string }) => error.code === 'invalid_content' && error.message === '.software-factory/K-4.md: overrides entry 1: Skill 2 is not registered.');
    await nothingOf(w, 'K-4');
    // A selected SKILL.md whose front matter holds an alias without its anchor: refused at the claim
    // by the launch's own transform, never left to stop the job at its launch.
    const broken = await skillSource(w, 'broken', { 'alias/SKILL.md': '---\nname: *missing\n---\nBody.\n' }, { alias: 'alias' });
    await writeSkillRegistry(w, [pstack, ux, broken]);
    await putTask(w, 'K-6', 'overrides: implement:skills=alias');
    await assert.rejects(w.execution.start('app', 'K-6'), (error: { code?: string; message?: string }) => error.code === 'invalid_content' && error.message === 'skill-sources.json: sources.3.skills: A selected skill\'s SKILL.md front matter is not a YAML mapping without duplicate keys.');
    await nothingOf(w, 'K-6');
    await writeSkillRegistry(w, [pstack, ux]);
    // A bundle that is not materialized refuses, without Git: the mirror is there.
    await removeSealed(join(w.env.state, 'skill-sources', 'ux'));
    await putTask(w, 'K-5');
    await assert.rejects(w.execution.start('app', 'K-5'), (error: { code?: string; message?: string }) => error.code === 'invalid_content' && error.message === 'skill-sources.json: sources.2: The pinned bundle is not materialized or does not verify.');
    await nothingOf(w, 'K-5');
    // No step names a skill: the registry is not read (a broken one passes) and the pins are {}.
    await writeFile(join(w.env.config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\n');
    await writeFile(join(w.env.config, 'skill-sources.json'), 'not json', { mode: 0o600 });
    await w.execution.start('app', 'K-5');
    assert.deepEqual((await readSnapshot(w, 'K-5')).payload.skill_pins, {});
    void pstack;
    void ux;
  } finally {
    await shutdown(w);
  }
});

test('skills: one registry view serves the membership check and the pins, so a bump in between changes neither', TIMEOUT, async () => {
  const { w, pstack, ux } = await skillWorld('wf-skill-view');
  try {
    const content = await putTask(w, 'K-6');
    const claim = skillClaim(w.env.state, w.env.config);
    const bumped = await skillSource(w, 'pstack', { 'skills/tdd/SKILL.md': 'Bumped.\n', 'skills/implement/SKILL.md': 'Implement.\n' }, { tdd: 'skills/tdd', implement: 'skills/implement' });
    const members = claim.members;
    let reads = 0;
    claim.members = async () => {
      reads += 1;
      const found = await members();
      await writeSkillRegistry(w, [bumped, ux], 2); // the bump lands after the membership read
      return found;
    };
    const bytes = await prepareWorkflowSnapshot(await resolveWorkspace('app', w.env.config), w.config, content, undefined, w.env.config, claim);
    const { payload } = JSON.parse(bytes.toString('utf8')) as { payload: WorkflowSnapshotV1 };
    assert.equal(reads, 1);
    assert.deepEqual(payload.skill_pins!.pstack, pinOf(pstack));
  } finally {
    await shutdown(w);
  }
});

test('skills: Restart validates early before the runner stops (an invalid one keeps job, snapshot, branch and worktree), pins afresh after a bump, revalidates under its final selection, and goes classic after a rollback during the shutdown', TIMEOUT, async () => {
  const { w, ux } = await skillWorld('wf-skill-restart');
  const original = ControlPart.prototype.endSession;
  try {
    await workflowWorkspace(w);
    await putTask(w, 'K-7');
    await w.execution.start('app', 'K-7');
    await w.execution.abort('app', 'K-7', false);
    const before = await w.jobs.read('app', 'K-7');
    const snapshot = await readSnapshot(w, 'K-7');
    // Early: an invalid selection refuses before the runner stops; nothing of the old run changes.
    await writeFile(join(w.env.config, 'workflows', 'app.yaml'), OVERLAY.replace('frontend-design', 'unknown-skill'));
    let ended = 0;
    ControlPart.prototype.endSession = async function (this: ControlPart, ...args: Parameters<ControlPart['endSession']>) {
      ended += 1;
      return original.apply(this, args);
    };
    await assert.rejects(w.execution.restart('app', 'K-7'), (error: { code?: string }) => error.code === 'invalid_content');
    assert.equal(ended, 0);
    assert.deepEqual(await w.jobs.read('app', 'K-7'), before);
    assert.deepEqual((await readSnapshot(w, 'K-7')).bytes, snapshot.bytes);
    assert.notEqual(git(w.repo, 'branch', '--list', `${before!.branch}`).trim(), '');
    assert.equal(await exists(before!.worktree!), true);
    // Fresh: a bump pins the new commit.
    await writeFile(join(w.env.config, 'workflows', 'app.yaml'), OVERLAY);
    const bumped = await skillSource(w, 'pstack', { 'skills/tdd/SKILL.md': 'Bumped.\n', 'skills/implement/SKILL.md': 'Implement.\n' }, { tdd: 'skills/tdd', implement: 'skills/implement' });
    await writeSkillRegistry(w, [bumped, ux], 2);
    await w.execution.restart('app', 'K-7');
    assert.deepEqual((await readSnapshot(w, 'K-7')).payload.skill_pins, { pstack: pinOf(bumped), ux: pinOf(ux) });
    await w.execution.abort('app', 'K-7', false);
    // Final: the selection broken while the runner stops refuses the claim; the old record stays.
    ControlPart.prototype.endSession = async function (this: ControlPart, ...args: Parameters<ControlPart['endSession']>) {
      await original.apply(this, args);
      await removeSealed(join(w.env.state, 'skill-sources', 'ux'));
    };
    const held = await w.jobs.read('app', 'K-7');
    await assert.rejects(w.execution.restart('app', 'K-7', true), (error: { code?: string }) => error.code === 'invalid_content');
    assert.equal((await w.jobs.read('app', 'K-7'))?.created_at, held!.created_at);
    await materializeSkillSource(ux, { configRoot: w.env.config, stateRoot: w.env.state });
    // A rollback during the shutdown: the claim is classic, pinless, without the registry.
    ControlPart.prototype.endSession = async function (this: ControlPart, ...args: Parameters<ControlPart['endSession']>) {
      await original.apply(this, args);
      await workflowWorkspace(w, 'classic');
    };
    // The next second first: a Restart archives the old run under a name stamped to the second.
    await new Promise((done) => setTimeout(done, 1010 - (Date.now() % 1000)));
    await w.execution.restart('app', 'K-7');
    const after = await readSnapshot(w, 'K-7');
    assert.equal(Object.hasOwn(after.payload, 'skill_pins'), false);
    assert.equal((await w.jobs.read('app', 'K-7'))?.engine, 'classic');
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

test('skills: a claimed job\'s pins stay frozen across overlay edits and source bumps, on Resume and on a takeover of its folder; its Start prompt carries no /implement, a classic one does', TIMEOUT, async () => {
  const { w, pstack, ux } = await skillWorld('wf-skill-frozen');
  try {
    await workflowWorkspace(w);
    await putTask(w, 'K-9');
    await w.execution.start('app', 'K-9');
    const claimed = (await readSnapshot(w, 'K-9')).payload;
    // The Start prompt: the Task file's path without /implement, and no recorded skills.
    const [pinnedStart] = await prompts(w, 'K-9');
    assert.ok(pinnedStart !== undefined && pinnedStart.includes('.software-factory/K-9.md') && !pinnedStart.includes('/implement'), pinnedStart);
    // The selection edited and the source bumped after the claim.
    await writeFile(join(w.env.config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\nsteps:\n  implement: {skills: [implement]}\n');
    const bumped = await skillSource(w, 'pstack', { 'skills/tdd/SKILL.md': 'Bumped.\n', 'skills/implement/SKILL.md': 'Bumped too.\n' }, { tdd: 'skills/tdd', implement: 'skills/implement' });
    await writeSkillRegistry(w, [bumped, ux], 2);
    const launched = async (jobs: JobStore) => {
      const job = (await jobs.read('app', 'K-9'))!;
      const ports = { store: { jobs }, locks: {}, settings: { config: w.config, resolve: (name: string) => resolveWorkspace(name, w.env.config) } } as never;
      return (await agentLaunchFor(ports, job, 'implementer')).agentLaunch?.pinned;
    };
    // The selection a review round's launch takes, from the job folder's frozen snapshot.
    const reviewSelection = async (jobs: JobStore) => pinnedLaunch({ snapshot: (await readVerifiedSnapshot(jobs.dir('app', 'K-9')))! }, 'review', { stepId: 'claude_review' })?.skills;
    const expected = { pstack: pinOf(pstack), ux: pinOf(ux) };
    assert.deepEqual((await launched(w.jobs))?.pins, expected, 'the claim\'s pins, not the bump');
    assert.deepEqual(await reviewSelection(w.jobs), ['frontend-design'], 'the claim\'s selection, not the edited overlay');
    assert.deepEqual(claimed.skill_pins, expected);
    // Resume: the same snapshot, the same pins.
    await w.execution.pause('app', 'K-9');
    await w.execution.resumePaused('app', 'K-9', '');
    assert.deepEqual((await readSnapshot(w, 'K-9')).payload, claimed);
    assert.deepEqual((await launched(w.jobs))?.pins, expected);
    // A takeover: another machine receives the job folder; its launch reads the same pins.
    const other = join(w.env.state, '..', 'takeover-state');
    await cp(w.jobs.dir('app', 'K-9'), new JobStore(other).dir('app', 'K-9'), { recursive: true });
    assert.deepEqual((await launched(new JobStore(other)))?.pins, expected);
    assert.deepEqual(await reviewSelection(new JobStore(other)), ['frontend-design']);
    // A classic claim keeps /implement.
    await workflowWorkspace(w, 'classic');
    await putTask(w, 'K-10');
    await w.execution.start('app', 'K-10');
    const [classicStart] = await prompts(w, 'K-10');
    assert.ok(classicStart !== undefined && classicStart.includes('/implement .software-factory/K-10.md'), classicStart);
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
    const pinned = JSON.parse((await prepareWorkflowSnapshot(workspace, w.config, content, undefined, w.env.config, skillClaim(w.env.state, w.env.config))).toString('utf8')) as { payload: WorkflowSnapshotV1 };
    const write = async (payload: WorkflowSnapshotV1): Promise<void> => writeWorkflowSnapshot(dir, Buffer.from(JSON.stringify({ digest: workflowSnapshotDigest(payload), payload })));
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

// Removes a sealed bundle folder (its folders are 0555).
async function removeSealed(path: string): Promise<void> {
  spawnSync('chmod', ['-R', 'u+w', path]);
  await rm(path, { recursive: true, force: true });
}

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
// initialized submodule with a change of its own.
async function dirty(world: World, worktree: string): Promise<void> {
  const sub = join(world.env.home, `sub-${basename(worktree)}`);
  git(world.env.home, 'init', '-q', '-b', 'main', sub);
  await writeFile(join(sub, 's.txt'), 's\n');
  git(sub, 'add', '.');
  git(sub, 'commit', '-q', '-m', 'sub');
  git(worktree, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'sub');
  await writeFile(join(worktree, 'sub', 's.txt'), 'changed in the submodule\n');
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

test('retirement: a Restart refused at its last check (the overlay broken while Git sets the branch aside: invalid_content) puts the old run back whole with --keep-files: job, snapshot, registration, HEAD, tip, staged, unstaged, untracked, ignored and submodule changes, no archive, no staging', TIMEOUT, async () => {
  const w = await world('wf-retire-routing');
  try {
    await workflowWorkspace(w);
    const old = await abortedJob(w, 'V-1');
    await dirty(w, old.worktree!);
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
    await dirty(w, old.worktree!);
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
    await dirty(w, old.worktree!);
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
