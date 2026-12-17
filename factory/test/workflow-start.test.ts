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
import { cp, lstat, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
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
import { prepareRestartClaim, restartClaimBytes } from '../src/execution/workflow-budget.js';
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
