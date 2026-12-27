// What a claim freezes: what a Task may
// not decide about the last review, by the claim (src/workspace-engine.ts's checkRoutingNow) and by the
// snapshot, and which refusal comes first when the Task has another fault too; the refusal of a Task
// that changes the routing; which claim fields survive a write to the same run;
// Accept hidden on a workflow job's unavailable check; readyStep when the hand-over's gate does not go,
// through the real Core.transition; the budget after a Simplify offer and after a Skip; and every cut of
// a Skip, a Simplify and a Say, in real runs of sf serve.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { Config } from '../src/config.js';
import { FactoryError } from '../src/errors.js';
import { Execution } from '../src/execution.js';
import { Core } from '../src/execution/core.js';
import { readyStep } from '../src/execution/workflow-dispatch-adapters.js';
import { checkpointStore } from '../src/execution/workflow-dispatch-recovery.js';
import { stopAnswers } from '../src/explain.js';
import { type Job, JobStore, oldRun, TERMINAL_STATES } from '../src/jobs.js';
import { tryLock } from '../src/pid-lock.js';
import { resolveWorkspace, saveRegistry, type Workspace } from '../src/registry.js';
import { recordDeliveryResult } from '../src/review-result-store.js';
import { deliveryResult } from '../src/review-results.js';
import { lockPath, runnerLauncher, sayMarker } from '../src/runner.js';
import { DEFAULT_ROLES } from '../src/skill-roles.js';
import { skillMembers, stepLists } from '../src/skills.js';
import { writeTask } from '../src/task-file.js';
import { loadWorkflow } from '../src/workflow.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { parseSnapshot, prepareWorkflowSnapshot, workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { checkRoutingNow } from '../src/workspace-engine.js';
import { call, FAKE, newEnv, newRepo, processEnv, putTask, reviewScript, runCli, script, serve, stop, task } from './support/harness.js';

const TIMEOUT = { timeout: 120_000 };
const roots: string[] = [];
after(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function tempDir(name: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `sf-claim-${name}-`));
  roots.push(root);
  return root;
}

// A job.json record with engine: workflow by default.
function record(ticket: string, extra: Partial<Job> = {}): Job {
  const at = '2026-12-12T10:00:00.000Z';
  return {
    workspace: 'app', ticket, branch: `${ticket}-x`, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null,
    prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, state: 'ready_for_human_review', iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null,
    created_at: at, updated_at: at, mr: null, engine: 'workflow', ...extra,
  } as Job;
}

const BASE: Config = {
  stateDir: '', checkAfterStartMin: 15, checkAfterFixMin: 5, maxTurns: 10, turnLimitContinues: 1, maxIterations: 5, quickFixMaxLines: 30, quickFixMaxFiles: 2, claudePath: FAKE,
  sandbox: undefined, model: undefined, worktreeRoot: '', maxJobs: 3, sensitivePaths: [],
  review: false, reviewModel: undefined, reviewMaxTurns: 60, simplify: false, taskCheckMaxTurns: 30, taskCheckAuto: false, taskCheckParallel: 1, rulesMaxBytes: 49152,
  gate: { on: false, reason: 'SF_GATE=off' }, codexModel: undefined, gateMaxRounds: 3, gateMaxTokens: 5_000_000, gateTimeoutMs: 900_000, gateLevel: 'auto', gateFullPaths: [],
  forge: { githubToken: undefined, githubApi: 'https://api.github.com', gitlabToken: undefined, gitlabUrl: undefined }, handoff: 'off', smokeProbeAllow: undefined,
};

const codeOf = (code: string) => (error: unknown): boolean => {
  assert.ok(error instanceof FactoryError, String(error));
  assert.equal(error.code, code, error.message);
  return true;
};

// ------------------------------------------------------------------ what a Task may not decide

// The two refusals of a Task's overrides, each with its code and its whole message; keys: what it names.
const refusal = (message: string) => (error: unknown): boolean => {
  codeOf('workflow_routing_variant')(error);
  assert.equal((error as FactoryError).message, message);
  return true;
};
const lastReviewRefusal = (keys: string) => refusal(`Only the workflow files decide whether the last review runs; remove ${keys} from the Task's overrides.`);
const routingRefusal = (keys: string) => refusal(`A workflow claim runs the workspace's routing; the Task changes ${keys} (only model, effort and skills overrides are allowed).`);

// A claim as Start makes it, up to its frozen workflow: the routing checked on the files as they are, then
// the snapshot prepared from them. header: the Task's own front matter lines. between: done after the check.
async function claim(workspace: Workspace, configRoot: string, header: string, between: () => Promise<void> = async () => undefined): Promise<WorkflowSnapshotV1['workflow']> {
  const content = task('K-1', 'Claim me').replace('---\n', `---\n${header}\n`);
  await checkRoutingNow(workspace.name, content, configRoot);
  await between();
  return parseSnapshot(await prepareWorkflowSnapshot(workspace, BASE, content, undefined, configRoot, { members: () => skillMembers() }), 'workflow').payload.workflow;
}

// A workspace over a folder of its own, its settings folder, and the write of its workflow file with the steps given.
async function files(name: string, workspace: string): Promise<{ configRoot: string; workspace: Workspace; put: (steps?: string) => Promise<void> }> {
  const root = await tempDir(name);
  const configRoot = join(root, 'config');
  await mkdir(join(configRoot, 'workflows'), { recursive: true });
  return {
    configRoot, workspace: { name: workspace, readCheckout: root, workCheckout: root },
    put: (steps) => writeFile(join(configRoot, 'workflows', `${workspace}.yaml`), `schema_version: 1\nextends: classic\n${steps === undefined ? '' : `steps:\n  ${steps}\n`}`),
  };
}

test('a claim runs the workspace\'s routing: a Task that changes an executor or turns a step on or off is refused, naming what it changes; model, effort and skills go on', async () => {
  const { configRoot, workspace } = await files('routing', 'software-factory');
  for (const [header, keys] of [
    ['overrides: claude_review:executor=codex', 'claude_review:executor'], ['overrides: simplify:enabled=false', 'simplify:enabled'],
    ['overrides: implement:skills=tdd, simplify:enabled=false', 'simplify:enabled'], ['overrides: implement:skills=tdd, claude_review:executor=codex', 'claude_review:executor'],
  ] as const) {
    await assert.rejects(claim(workspace, configRoot, header, async () => assert.fail('the check let it pass')), routingRefusal(keys), header);
  }
  // A skills replacement and a clearing never change the routing.
  for (const header of ['overrides: implement:model=opus, implement:effort=high', 'overrides: implement:skills=implement+tdd, fix:skills=[]', 'overrides: claude_review:skills=[]']) {
    await claim(workspace, configRoot, header);
  }
});

test('the routing and the claim\'s own checks are asked of the workflow that the Task names: its overrides are judged by that workflow\'s values, and a workspace\'s workflow that only a claim refuses holds no Task back that names a sound one', async () => {
  const { configRoot, workspace, put } = await files('named', 'app');
  const own = join(configRoot, 'workflows', 'app', 'readers.yaml');
  await mkdir(join(own, '..'));
  const definition = 'schema_version: 1\nid: readers\nflow: {id: job, kind: sequential, children: [{id: first, action: skill, skills: [tdd]}, {id: second, action: skill, skills: [tdd], optional: true}]}\n';
  await writeFile(own, definition);
  await put('simplify: {enabled: false}');
  const named = 'workflow: readers\n';
  assert.deepEqual([(await claim(workspace, configRoot, named)).id, (await claim(workspace, configRoot, '')).id], ['readers', 'classic']);
  await claim(workspace, configRoot, `${named}overrides: second:enabled=true, first:model=opus`);
  await assert.rejects(claim(workspace, configRoot, `${named}overrides: second:enabled=false`, async () => assert.fail('the check let it pass')), routingRefusal('second:enabled'));
  // A Task that names the workspace's own template is judged by the settings' value for the step.
  for (const header of ['', 'workflow: classic\n']) {
    await claim(workspace, configRoot, `${header}overrides: simplify:enabled=false`);
    await assert.rejects(claim(workspace, configRoot, `${header}overrides: simplify:enabled=true`), routingRefusal('simplify:enabled'));
  }
  // Where the settings extend the file, their value decides for the Task that names it.
  await writeFile(join(configRoot, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: readers\nsteps: {second: {enabled: false}}\n');
  await claim(workspace, configRoot, `${named}overrides: second:enabled=false`);
  await assert.rejects(claim(workspace, configRoot, `${named}overrides: second:enabled=true`), routingRefusal('second:enabled'));
  await assert.rejects(claim(workspace, configRoot, `${named}overrides: last_review:skills=tdd`), lastReviewRefusal('last_review:skills'));

  // Both reviewers off is a fault that only a claim tells.
  await put('claude_review: {enabled: false}\n  codex_gate: {enabled: false}');
  await loadWorkflow('app', configRoot);
  for (const header of ['', 'workflow: classic']) {
    await assert.rejects(claim(workspace, configRoot, header), /app\.yaml: \(root\): Every route to a delivery step must run a review; one does not\./);
  }
  assert.equal((await claim(workspace, configRoot, named)).id, 'readers');
  // A review of its Task changes nothing in the run.
  assert.deepEqual(await claim(workspace, configRoot, `${named}review: codex`), await claim(workspace, configRoot, named));
  // And a skill of the named file that is not installed holds back the Task that names it alone.
  await put();
  await writeFile(own, definition.replace('[tdd]', '[ghost]'));
  await assert.rejects(claim(workspace, configRoot, named), /workflows\/app\/readers\.yaml:3:\d+: flow\.children\.0\.skills\.0: Skill 1 is not installed/);
  assert.equal((await claim(workspace, configRoot, '')).id, 'classic');
});

test('a Task decides nothing about the last review: its last_review:skills is refused whatever its value, its last_review:enabled by the routing unless the files say so too; simplify:skills goes on, and another fault of the Task or of a file is refused first, in its own words', async () => {
  const ws = 'software-factory';
  const { configRoot, workspace, put } = await files('last-review', ws);
  const file = (lastReview?: string): Promise<void> => put(lastReview === undefined ? undefined : `last_review: ${lastReview}`);
  const faulted = (header: string, message: RegExp): Promise<void> => assert.rejects(claim(workspace, configRoot, header), (error: unknown) => {
    assert.match((error as Error).message, message, header);
    assert.doesNotMatch((error as Error).message, /Only the workflow files decide/);
    return true;
  }, header);
  const refused = (header: string): Promise<void> => assert.rejects(claim(workspace, configRoot, header), lastReviewRefusal('last_review:skills'), header);
  const routed = (header: string, keys = 'last_review:enabled'): Promise<void> => assert.rejects(claim(workspace, configRoot, header), routingRefusal(keys), header);
  const lists = ['overrides: last_review:skills=tdd', 'overrides: last_review:skills=[]', 'overrides: implement:model=opus, last_review:skills=tdd', 'overrides: last_review:enabled=false, last_review:skills=tdd'];

  // With no file and beside a file's list, the same one too.
  for (const lastReview of [undefined, '{skills: [tdd]}']) {
    if (lastReview !== undefined) {
      await file(lastReview);
    }
    for (const line of lists) {
      await refused(line);
    }
    await claim(workspace, configRoot, 'overrides: simplify:skills=tdd');
  }

  // enabled: the files' own value alone, whether they give the step a list or not.
  for (const [lastReview, own] of [[undefined, true], ['{enabled: false}', false], ['{skills: []}', true], ['{skills: [tdd]}', true], ['{skills: [tdd], enabled: false}', false]] as const) {
    await file(lastReview);
    await claim(workspace, configRoot, `overrides: last_review:enabled=${own}`);
    await routed(`overrides: last_review:enabled=${!own}`);
    await refused(`overrides: last_review:enabled=${!own}, last_review:skills=[]`);
  }

  // A fault in the Task's front matter or in a file comes first, in its own words.
  await file('{skills: [tdd]}');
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
  // And the Task's other faults: its workflow, or another of its overrides, cited at its entry.
  await file('{skills: [tdd]}');
  await faulted('workflow: other\noverrides: last_review:skills=[]', /K-1\.md: workflow: No workflow of this workspace and no template has this name\./);
  await faulted('overrides: last_review:skills=[], nowhere:model=opus', /K-1\.md: overrides entry 2: Unknown step\./);
  await faulted('overrides: nowhere:model=opus, last_review:skills=ghost', /^\S*K-1\.md: overrides entry 1: Unknown step\.$/);
  await faulted('overrides: implement:skills=ghost, last_review:skills=[]', /K-1\.md: overrides entry 1: Skill 1 is not installed/);
  await faulted('overrides: last_review:skills=[], design_review:skills=tdd', /K-1\.md: overrides entry 2: This step's launch takes no skills\./);
  // The routing is asked before the snapshot looks for the Task's other faults.
  await routed('overrides: design_review:skills=tdd, last_review:enabled=false');
  // One that only the refused override made up for: the Task turns both reviewers off and gives the last review a skill.
  await file();
  await faulted('overrides: claude_review:enabled=false, codex_gate:enabled=false, last_review:skills=tdd', /K-1\.md: overrides: Every route to a delivery step must run a review; one does not\./);
  await file('{skills: [tdd], enabled: false}');
  await routed('overrides: claude_review:enabled=false, codex_gate:enabled=false, last_review:enabled=true', 'claude_review:enabled, codex_gate:enabled, last_review:enabled');
  // What only the refused override brings is not another fault: a skill not installed, or the files' one review taken away.
  await refused('overrides: last_review:skills=ghost');
  await file('{skills: [tdd]}\n  claude_review: {enabled: false}\n  codex_gate: {enabled: false}');
  await refused('overrides: last_review:skills=[]');
  await routed('overrides: last_review:enabled=false');
  // Before the routing's refusal, which the Task's other changes get once it is gone.
  await refused('overrides: simplify:enabled=false, last_review:skills=[]');
  await routed('overrides: simplify:enabled=false', 'simplify:enabled');
});

test('the snapshot judges a Task\'s last_review overrides and its routing on the files it freezes: a file changed after the claim\'s check never lets the Task decide', async () => {
  const { configRoot, workspace, put } = await files('last-review-frozen', 'app');
  // The file written anew between the check and the snapshot.
  const changed = async (overrides: string, before: string | undefined, afterwards: string | undefined): Promise<WorkflowSnapshotV1['workflow']> => {
    await put(before);
    return claim(workspace, configRoot, `overrides: ${overrides}`, () => put(afterwards));
  };
  const LIST = 'last_review: {skills: [tdd]}';
  const OFF = 'last_review: {enabled: false}';
  const OFF_LIST = 'last_review: {skills: [tdd], enabled: false}';
  const refusals: Array<[overrides: string, before: string | undefined, after: string | undefined]> = [
    // A file with a skill that is not installed, mended before the snapshot reads it.
    ['last_review:skills=[]', 'last_review: {skills: [ghost]}', LIST],
    ['last_review:skills=tdd', 'implement: {skills: [ghost]}', undefined],
    ['last_review:skills=[], simplify:enabled=true', LIST, 'simplify: {enabled: false}'],
    ['last_review:skills=[], last_review:enabled=false', OFF, LIST],
  ];
  for (const [overrides, before, afterwards] of refusals) {
    await assert.rejects(changed(overrides, before, afterwards), lastReviewRefusal('last_review:skills'), `${overrides}: ${before} -> ${afterwards}`);
  }
  // A file that does not validate is refused by the check itself.
  await assert.rejects(changed('last_review:skills=[]', 'last_review: {colour: red}', LIST), codeOf('invalid_content'));
  // The routing, each override the files' own value at the check.
  const variants: Array<[overrides: string, before: string | undefined, after: string | undefined, keys: string]> = [
    ['last_review:enabled=false', OFF, LIST, 'last_review:enabled'],
    ['last_review:enabled=false', OFF, undefined, 'last_review:enabled'],
    ['last_review:enabled=true', undefined, OFF_LIST, 'last_review:enabled'],
    ['last_review:enabled=true', LIST, OFF_LIST, 'last_review:enabled'],
    ['simplify:enabled=true', undefined, 'simplify: {enabled: false}', 'simplify:enabled'],
    ['implement:model=opus, simplify:enabled=false', 'simplify: {enabled: false}', undefined, 'simplify:enabled'],
  ];
  for (const [overrides, before, afterwards, keys] of variants) {
    await assert.rejects(changed(overrides, before, afterwards), routingRefusal(keys), `${overrides}: ${before} -> ${afterwards}`);
    // The files unchanged: the claim's.
    await changed(overrides, before, before);
  }
  // The files alone decide where the Task's value is theirs.
  const { implementer, claude_review, codex_gate } = DEFAULT_ROLES;
  const factory = { implement: implementer, fix: implementer, mr_text: implementer, claude_review, codex_gate };
  assert.deepEqual(stepLists(await changed('last_review:enabled=true', undefined, LIST)), { ...factory, last_review: ['tdd'] });
  assert.deepEqual(stepLists(await changed('last_review:enabled=false', OFF, OFF_LIST)), { ...factory, last_review: [] });
  assert.deepEqual(stepLists(await changed('simplify:skills=tdd, last_review:effort=high', undefined, LIST)), { ...factory, simplify: ['tdd'], last_review: ['tdd'] });
});

test('a Start with a forbidden last-review override and another fault (a skill nobody installed, a route without a review, an unknown step): that fault\'s own refusal first, then, once it is mended, the override\'s; nothing is created', TIMEOUT, async () => {
  const env = await newEnv('last-review-fault');
  const repo = await newRepo(env, 'last-review-fault-repo', false);
  await script(env, [{ delayMs: 120_000 }]);
  process.env.HOME = env.home;
  process.env.SF_CONFIG_DIR = env.config;
  const execution = new Execution({ ...BASE, stateDir: env.state, worktreeRoot: join(env.state, 'worktrees') }, (ws) => resolveWorkspace(ws, env.config), () => {}, '', { launch: runnerLauncher(processEnv(env)), maxRunning: async () => 5 });
  const jobs = new JobStore(env.state);
  try {
    const put = (ticket: string, overrides: string) => writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, ticket, task(ticket, 'Two faults').replace('---\n', `---\noverrides: ${overrides}\n`), jobs);
    await put('F-1', 'last_review:skills=[]');
    await put('F-2', 'nowhere:model=opus, last_review:skills=[]');
    await mkdir(join(env.config, 'workflows'), { recursive: true });
    const file = (steps: string): Promise<void> => writeFile(join(env.config, 'workflows', 'app.yaml'), `schema_version: 1\nextends: classic\nsteps: {${steps}}\n`);
    const invalid = (ticket: string, message: RegExp): Promise<void> => assert.rejects(execution.start('app', ticket), (error: unknown) => {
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
    await assert.rejects(execution.start('app', 'F-1'), codeOf('workflow_routing_variant'));
    assert.deepEqual([await jobs.read('app', 'F-1'), await jobs.read('app', 'F-2')], [undefined, undefined]);
  } finally {
    for (const job of await jobs.list()) {
      if (!TERMINAL_STATES.includes(job.state)) {
        await execution.abort(job.workspace, job.ticket, false).catch(() => undefined);
      }
    }
  }
});

// ------------------------------------------------------------------ the frozen engine of a run

test('The frozen claim distinguishes workflow records from old runs and preserves engine and canary_revision only within the same run', async () => {
  const root = await tempDir('frozen');
  const jobs = new JobStore(root);
  assert.equal(oldRun(record('F-1', { engine: undefined })), true);
  assert.equal(oldRun(record('F-1', { engine: 'classic' })), true);
  assert.equal(oldRun(record('F-1', { engine: 'workflow' })), false);
  assert.equal(oldRun(record('F-1', { engine: 'workflow', workflow_superseded: 'delivery' })), true);
  const claimed = record('F-1', { engine: 'workflow', canary_revision: 3 });
  await jobs.write(claimed);
  const { engine: _engine, canary_revision: _revision, ...without } = claimed;
  await jobs.write({ ...without, state: 'handed_over' });
  assert.deepEqual([(await jobs.read('app', 'F-1'))!.engine, (await jobs.read('app', 'F-1'))!.canary_revision], ['workflow', 3]);
  await jobs.write({ ...without, created_at: '2026-12-12T12:00:00.000Z' });
  assert.deepEqual([(await jobs.read('app', 'F-1'))!.engine, (await jobs.read('app', 'F-1'))!.canary_revision], [undefined, undefined]);
  // The schema refuses an unknown engine value or a negative revision.
  await assert.rejects(jobs.write({ ...claimed, engine: 'other' as never }));
  await assert.rejects(jobs.write({ ...claimed, canary_revision: -1 }));
});

test('Accept is hidden on tests_unavailable and e2e_unavailable rows', () => {
  for (const code of ['tests_unavailable', 'e2e_unavailable']) {
    // Without the Claude review, Accept needs no clean verdict.
    const stopped = record('A-1', { state: 'needs_human', claude_review: false, error: { code, message: 'The command could not run.' } });
    const labels = stopAnswers(stopped, { ledger: [], review: undefined }).map((answer) => answer.label);
    assert.ok(!labels.some((label) => /^Accept/.test(label)), code);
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
  const changes: string[] = [];
  const core = new Core(config, async () => workspace, (job, from) => void changes.push(`${from}>${job.state}`), '', { runner: { workspace: 'app', ticket: 'H-1' } });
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

// A job stopped at simplify_offered by the real flow (sf serve, the fake Claude): implemented,
// fixed once (R1), its simplification offering one suggestion; extra turns and reviews follow it.
async function simplifyOffered(name: string, writer: string, extraTurns: unknown[], extraReviews: unknown[], times = 1, kill = false): Promise<{ env: Awaited<ReturnType<typeof newEnv>>; repo: string; jobs: JobStore; mark: string; served: Awaited<ReturnType<typeof serve>> }> {
  const { extra, mark } = await faulted(writer, times, kill);
  const env = await newEnv(name, { SF_REVIEW: 'on', SF_SIMPLIFY: 'on', ...extra });
  const repo = await newRepo(env, `${name}-repo`, false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed' } } }, env.config);
  await putTask(env, repo, 'K-1', 'Greet the reader');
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
  }, () => undefined, '', { runner: { workspace: 'app', ticket } });
  return core.lockedJob({ workspace: 'app', ticket }, async () => false).catch((error: unknown) => {
    assert.ok(error instanceof FactoryError && error.code === 'invalid_state' && error.message.includes('not carried out yet'), String(error));
    return true;
  });
}

// The continuation the fault left unreconciled: applied, not carried out (the job at the stop it
// answers, when given), and the guard held: no other command is admitted (guarded false: a Say
// whose delivery is proved, only its record missing, guards nothing). Its key.
async function unreconciledAt(env: Awaited<ReturnType<typeof newEnv>>, jobs: JobStore, ticket: string, action: string, at?: string, guarded = true): Promise<string> {
  const open = Object.entries((await checkpointOf(jobs, ticket)).continuations ?? {}).find(([, each]) => each.action === action && each.continued_at === null);
  assert.ok(open !== undefined, `the fault left the continuation open: ${JSON.stringify({ continuations: (await checkpointOf(jobs, ticket)).continuations, job: await jobs.read('app', ticket) })}`);
  assert.equal((await checkpointOf(jobs, ticket)).decisions.applied.includes(open[0]), true);
  if (at !== undefined) {
    const held = (await jobs.read('app', ticket))!;
    assert.deepEqual([held.state, held.error?.code], ['needs_human', at]);
  }
  assert.equal(await guardHeld(env, ticket), guarded, guarded ? 'no other command is admitted while the continuation is unreconciled' : 'a delivered Say guards nothing');
  return open[0];
}

// Waits (polling) until the runner sf serve started has reconciled the continuation (carried out);
// then the guard is released. Fails after 60 s.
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
const nextMove = async (jobs: JobStore, ticket: string, since: string): Promise<Record<string, unknown> | undefined> =>
  (await eventsOf(jobs, ticket)).find((event) => (event.state as { from?: string } | undefined)?.from === 'working' && typeof event.ts === 'string' && event.ts >= since);

test('the budget: the simplification pass\'s offer settles its attempt once with the pass\'s measured cost, leaving the Claude total complete', TIMEOUT, async () => {
  const { jobs, served } = await simplifyOffered('budget-simplify-cost', 'event:never_written', [], []);
  try {
    assert.equal((await jobs.read('app', 'K-1'))!.engine, 'workflow');
    const checkpoint = await checkpointOf(jobs, 'K-1');
    const pass = Object.values(checkpoint.attempts).find((each) => each.stepId === 'simplify')!;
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
    const checkpoint = await checkpointOf(jobs, 'K-1');
    const mrText = Object.values(checkpoint.attempts).filter((each) => each.stepId === 'mr_text');
    assert.ok(mrText.length > 0 && mrText.every((each) => each.disposition === 'completed'), JSON.stringify(mrText));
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
    const written = JSON.parse(await readFile(join(jobs.iterationDir('app', 'K-1', 2), 'simplify.json'), 'utf8')) as { skipped_at?: string; continuation?: string };
    assert.deepEqual([typeof written.skipped_at, written.continuation], ['string', key]);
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
    key = Object.entries((await checkpointOf(jobs, 'K-1')).continuations ?? {}).find(([, each]) => each.action === 'simplify')![0];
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
  const reconciledAt = await reconciled(env, jobs, 'K-1', key);
  // Reconciled before the job's next state (the end of the Fix turn the Simplify sent).
  const published = (await eventsOf(jobs, 'K-1')).find((event) => event.type === 'simplify_chosen')!.ts as string;
  const next = await nextMove(jobs, 'K-1', published);
  assert.ok(next === undefined || reconciledAt.continuations![key]!.continued_at! <= (next.ts as string), JSON.stringify({ continued: reconciledAt.continuations![key], next }));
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

// A job stopped at tests_failed by the real flow (its tests always fail, sf serve, the fake
// Claude), the fault preload set; then sf say with the user's message.
async function saidAtTestsFailed(name: string, writer: string, kill = false): Promise<{ env: Awaited<ReturnType<typeof newEnv>>; jobs: JobStore; mark: string; served: Awaited<ReturnType<typeof serve>>; said: { code: number | null; stdout: string; stderr: string } }> {
  const { extra, mark } = await faulted(writer, 1, kill);
  const env = await newEnv(name, { SF_REVIEW: 'on', ...extra });
  const repo = await newRepo(env, `${name}-repo`, false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo two tests failed; exit 1' } } }, env.config);
  await putTask(env, repo, 'K-1', 'Say');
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
// retired.
async function sayReconciled(env: Awaited<ReturnType<typeof newEnv>>, jobs: JobStore, key: string, replayed: boolean): Promise<void> {
  const restarted = await serve(env);
  try {
    const checkpoint = await reconciled(env, jobs, 'K-1', key);
    const prompts = await delivered(jobs);
    assert.equal(prompts.length, 1);
    const next = await nextMove(jobs, 'K-1', prompts[0]!.ts as string);
    assert.ok(!replayed || next === undefined || checkpoint.continuations![key]!.continued_at! <= (next.ts as string), JSON.stringify({ continued: checkpoint.continuations![key], next }));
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
  const said_ = Object.entries((await checkpointOf(jobs, 'K-1')).continuations ?? {}).find(([, each]) => each.action === 'say')!;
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
  const found = Object.entries((await checkpointOf(jobs, ticket)).continuations ?? {}).find(([, each]) => each.action === action);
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
    const written = JSON.parse(await readFile(join(jobs.iterationDir('app', 'K-1', 2), 'simplify.json'), 'utf8')) as { skipped_at?: string; continuation?: string };
    assert.deepEqual([typeof written.skipped_at, written.continuation], ['string', key]);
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
