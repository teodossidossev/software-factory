// The Design review (src/execution/workflow-principle-review.ts) on Core's ports: a workflow job at
// its Design review's attempt, a real Git worktree, the iteration's Report, metadata and Implementer
// record as JobStore holds them, the guarded launch through the fake bubblewrap and the fake Claude
// Code. What is asked and skipped, what the session is given, how each principle's judgment is
// published and read back under its attempt, every end without a judgment, and the sandbox's hold.
// Then the delivery's design proof through a job's runner: the pass, the holds, the routes, a rebase and
// its conflicts. The commits made by hand are in workflow-design-commit.test.ts, the reviews replaced or
// cut off in workflow-design-pickup.test.ts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Config } from '../src/config.js';
import { heldError } from '../src/execution/agent-holds.js';
import { Core } from '../src/execution/core.js';
import { commitEffect, type DeliveryAttempt, openAttempt, ownCommits, recoveryCommitEffect } from '../src/execution/delivery-effects.js';
import { deliveryRefusal } from '../src/execution/workflow-design-proof.js';
import { checkpointStore, type WorkflowPorts } from '../src/execution/workflow-dispatch-recovery.js';
import { designReviewPrompt, DESIGN_REVIEW_TIMEOUT_MS, MAX_DESIGN_INPUT_BYTES, NO_JUDGMENT, NO_REPORT_TEXT, PRINCIPLE_MEANING, type PrincipleReviewEnd, runPrincipleReview } from '../src/execution/workflow-principle-review.js';
import { worktreeTree } from '../src/guard.js';
import { type ImplementerResult, recordImplementerResult } from '../src/implementer-results.js';
import { type IterationMeta, type Job, JobStore } from '../src/jobs.js';
import { abortRebase, continueRebase, rebaseInProgress, rebaseOnto } from '../src/mr.js';
import type { Workspace } from '../src/registry.js';
import { type BoundRef, deliveryResultRef, readBoundResult, writeResultAt } from '../src/review-result-store.js';
import type { ReviewResult } from '../src/review-results.js';
import { DASHBOARD_TOKEN_FILE } from '../src/secrets.js';
import { canonicalStop, STOPS } from '../src/stops.js';
import { lockPath } from '../src/runner.js';
import { writeTask } from '../src/task-file.js';
import { positionOf } from '../src/workflow-checkpoint.js';
import { CHECKPOINT_FILE, parseCheckpoint } from '../src/workflow-checkpoint-schema.js';
import { STOCK_EDGES } from '../src/workflow-graph.js';
import { TicketHistory } from '../src/ticket-history.js';
import { DesignFreeze, type DesignPrinciples } from '../src/workflow-principles.js';
import { validateQualityFloor } from '../src/workflow-quality.js';
import type { Template } from '../src/workflow-schema.js';
import { readVerifiedSnapshot, workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { buildWorkflow } from '../src/workflow.js';
import { type Env, FAKE, git, newEnv, reviewLog, reviewScript, runCli, serve, stop, task, temp, useFakeBwrap } from './support/harness.js';
import { startFakeForge } from './support/fake-forge.js';
import { mrTurn } from './support/handoff.js';
import { asRunner } from './support/triage-world.js';
import { AGAIN, assertHeld, checkpointIn, type Claim, claim, CLEAN_GATE, ENABLED, exists, finding, GOOD, HELD, landBase, LEVER, pass, PASSED, policyFree, proofs, REDESIGN, restartsOver, sayMerged, stepAttempts, treeWith, until, upstream } from './support/design-proof.js';

const STARTED = '2026-12-12T10:00:00.000Z';
const TOKEN = 'd'.repeat(64);

type Entry = DesignPrinciples['principles'][number];
const asked = (id: Entry['id']): Entry => ({ id, waived: false, reason: null });
const waived = (id: Entry['id']): Entry => ({ id, waived: true, reason: 'A one-line change.' });
const BOTH = [asked(REDESIGN), asked(LEVER)];

interface World { env: Env; core: Core; ports: WorkflowPorts; job: Job; dir: string; attempt: string; worktree: string; meta: IterationMeta }

let counter = 0;

const MINI = JSON.stringify({
  schema_version: 1, id: 'mini', limits: { iterations: null, cost_usd: null, codex_tokens: null }, facts: [],
  bindings: {
    executors: { claude: { kind: 'agent', handler: 'claude' }, builtin: { kind: 'builtin', handler: 'builtin' } },
    actions: { design: { executor: 'claude', handler: 'design_review' }, commit: { executor: 'builtin', handler: 'commit' } },
  },
  flow: { id: 'job', kind: 'sequential', children: [{ id: 'judge', executor: 'claude', action: 'design' }, { id: 'commit', executor: 'builtin', action: 'commit' }] },
});

// A completed Implementer turn's record of the iteration, changed by a test.
const implementerRecord = (iteration: number, kind: ImplementerResult['implementer']['kind'] = 'implementation'): ImplementerResult => ({
  schema_version: 1, step: 'implementer', attempt: `20261212T100${iteration}00000Z-0a1b2c3d`, iteration, status: 'pass', reason: null, classic_reason: null, reused_from: null, findings: [], omissions: [], evidence: [],
  metrics: { seconds: 60, cost_usd: 1, tokens: null, model: null, model_version: null, effort: null, role: 'only' },
  implementer: { kind, outcome: 'done', disposition: 'completed', provider_limit: null, source_result: null, stopped_at: null },
}) as ImplementerResult;

// A workflow job at iteration 1 with a published change (src/a.ts edited, old.ts deleted, new.ts
// untracked) and the cursor at the active attempt of its Design review.
async function world(overrides: Partial<Config> = {}): Promise<World> {
  const env = await newEnv(`principles-${(counter += 1)}`);
  process.env.HOME = env.home;
  useFakeBwrap();
  const root = await realpath(await mkdtemp(join(temp, 'design-')));
  const worktree = join(root, 'worktrees', 'app', 'T-1');
  await mkdir(join(worktree, 'src'), { recursive: true });
  await writeFile(join(worktree, 'src', 'a.ts'), 'export const a = 1;\n');
  await writeFile(join(worktree, 'src', 'kept.ts'), 'export const kept = 1;\n');
  await writeFile(join(worktree, 'old.ts'), 'export const old = 1;\n');
  git(worktree, 'init', '-q', '-b', 'main');
  git(worktree, 'add', '.');
  git(worktree, 'commit', '-q', '-m', 'initial');
  const base = git(worktree, 'rev-parse', 'HEAD').trim();
  await writeFile(join(worktree, 'src', 'a.ts'), 'export const a = 2; // edited\n');
  await writeFile(join(worktree, 'new.ts'), 'export const added = 1;\n');
  await rm(join(worktree, 'old.ts'));
  const config = {
    stateDir: join(root, 'state'), worktreeRoot: join(root, 'worktrees'), claudePath: FAKE, sandbox: { enabled: true }, reviewModel: 'review-model', reviewEffort: 'high', reviewMaxTurns: 7,
    checkAfterStartMin: 15, checkAfterFixMin: 5, review: true, gate: { on: true }, maxIterations: 3, gateMaxRounds: 5, ...overrides,
  } as Config;
  await mkdir(config.stateDir);
  await writeFile(join(config.stateDir, DASHBOARD_TOKEN_FILE), `${TOKEN}\n`, { mode: 0o600 });
  const core = new Core(config, async (): Promise<Workspace> => {
    throw new Error('not resolved here');
  }, () => undefined, '', {});
  const job = {
    workspace: 'app', ticket: 'T-1', branch: 'T-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: base, target_commit: null, worktree,
    prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, state: 'preparing_mr', iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null,
    created_at: STARTED, updated_at: STARTED, mr: null, engine: 'workflow',
  } as unknown as Job;
  await core.jobs.write(job);
  const dir = core.jobs.dir('app', 'T-1');
  const ports = { store: core, locks: core, settings: core };
  await core.jobs.writeReviewTask('app', 'T-1', Buffer.from('# T-1: A change\n\nThe Task text.\n'));
  const meta: IterationMeta = {
    iteration: 1, started_at: STARTED, ended_at: STARTED, denials: [], changed_files: [], patch_truncated: false, submodule_changed: [], cost_usd: 1, cost_usd_total: 1, duration_ms: 1000,
    base_commit: base, commit_tree: (await worktreeTree(worktree, base))!, implementer_result: await recordImplementerResult(dir, implementerRecord(1)),
  };
  await core.jobs.writeIteration('app', 'T-1', { meta, patch: Buffer.from('stored'), report: '# Report\n\nThe Report text.\n' });
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'mini', workflow: buildWorkflow('mini', MINI).workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
  await writeWorkflowSnapshot(dir, Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`));
  const attempt = await asRunner(dir, async () => {
    const store = await checkpointStore(ports, job);
    const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
    const checkpoint = await store.initialize({ stepId: 'judge', attempt: null, iterations: 1, edgeUses: {} }, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: {} });
    return (await store.beginAttempt(positionOf(checkpoint), STARTED, [])).position.attempt!;
  });
  return { env, core, ports, job, dir, attempt, worktree, meta };
}

// The job's verified snapshot with the policy given, added to what the reader verified: the fixture's
// job was admitted without a claim.
const withPolicy = (principles: Entry[] | null): typeof readVerifiedSnapshot => async (jobDir, engine) => {
  const read = await readVerifiedSnapshot(jobDir, engine);
  return read === undefined || principles === null ? read : { ...read, payload: { ...read.payload, design_principles: { version: 1, flags: [], principles, approval: null, prototype: null } } };
};

const review = (at: World, principles: Entry[] | null = BOTH, signal = new AbortController().signal): Promise<PrincipleReviewEnd> =>
  runPrincipleReview(at.ports, at.job, { signal, readSnapshot: withPolicy(principles) });

const iterationFiles = async (at: World): Promise<string[]> => (await readdir(join(at.dir, 'iterations', '001'))).filter((name) => name.startsWith('design-review'));
const sessions = async (at: World): Promise<number> => (await reviewLog(at.env).catch(() => [])).length;

// The published result of an end, read back from its reference: the bytes on disk are the ones named.
async function published(at: World, end: PrincipleReviewEnd): Promise<ReviewResult> {
  assert.ok('ref' in end && end.ref !== undefined, `published: ${JSON.stringify(end)}`);
  assert.deepEqual([end.ref.step, end.ref.iteration, end.ref.attempt, end.ref.path], ['design_review', 1, at.attempt, `iterations/001/design-review.result-${at.attempt}.json`]);
  assert.equal(createHash('sha256').update(await readFile(join(at.dir, end.ref.path))).digest('hex'), end.ref.sha256);
  const read = await readBoundResult(at.dir, end.ref) as ReviewResult;
  assert.deepEqual(read, end.result);
  assert.equal(read.status, end.status);
  return read;
}

// The one finding of an end without a judgment.
async function assertNoJudgment(at: World, end: PrincipleReviewEnd, why: keyof typeof NO_JUDGMENT): Promise<void> {
  const result = await published(at, end);
  assert.deepEqual([result.status, result.findings], ['needs_human', [{ severity: 'major', path: null, line: null, text: NO_JUDGMENT[why], source: 'claude' }]]);
}

test('nothing to judge is skipped and publishes nothing: no policy, UI principles only, and every review principle waived', async () => {
  const at = await world();
  for (const principles of [null, [], [asked('experience_first')], [waived(REDESIGN), waived(LEVER)]]) {
    assert.deepEqual(await review(at, principles), { status: 'skipped' });
  }
  // Without the fixture's reader: the snapshot on disk has no policy.
  assert.deepEqual(await runPrincipleReview(at.ports, at.job, { signal: new AbortController().signal }), { status: 'skipped' });
  assert.deepEqual([await iterationFiles(at), await sessions(at)], [[], 0]);
});

test('a mixed selection asks for its unwaived review principles alone, in the snapshot\'s order', async () => {
  const at = await world();
  await reviewScript(at.env, [{ output: { [LEVER]: pass('src/a.ts repeats nothing.') } }]);
  const result = await published(at, await review(at, [asked('experience_first'), waived(REDESIGN), asked(LEVER)]));
  assert.deepEqual([result.status, result.findings.map((each) => each.text)], ['pass', [`[${LEVER}] src/a.ts repeats nothing.`]]);
  const [run] = await reviewLog(at.env);
  assert.ok(!run!.prompt.includes(PRINCIPLE_MEANING[REDESIGN]!) && run!.prompt.includes(PRINCIPLE_MEANING[LEVER]!));
  const reversed = await world();
  await reviewScript(reversed.env, [{ output: GOOD }]);
  assert.deepEqual((await published(reversed, await review(reversed, [asked(LEVER), asked(REDESIGN)]))).findings.map((each) => each.text.split(' ')[0]), [`[${LEVER}]`, `[${REDESIGN}]`]);
});

test('the session is guarded, fresh and read-only: the review\'s settings, no tools, no project settings, the verified diff, Report and Task in the prompt, both meanings verbatim', async () => {
  const at = await world();
  await reviewScript(at.env, [{ output: GOOD }]);
  const result = await published(at, await review(at));
  assert.deepEqual([result.metrics.role, result.metrics.model, result.metrics.effort], ['advisory', 'review-model', 'high']);
  assert.equal(DESIGN_REVIEW_TIMEOUT_MS, 600_000);
  const [run] = await reviewLog(at.env);
  for (const option of ['--model=review-model', '--effort=high', '--max-turns=7', '--tools=', '--setting-sources=']) {
    assert.ok(run!.argv.includes(option), option);
  }
  assert.ok(!run!.argv.some((arg) => arg.startsWith('--resume')));
  assert.ok(run!.env.includes('CLAUDE_CONFIG_DIR'), 'the attempt\'s scratch configuration');
  // The wrapper binds the worktree read-only, never writable.
  const [wrapped] = (await readFile(join(at.env.home, 'fake-bwrap.log'), 'utf8')).trim().split('\n').map((line) => (JSON.parse(line) as { argv: string[] }).argv);
  const bound = (option: string): boolean => wrapped!.some((arg, index) => arg === option && wrapped![index + 2] === at.worktree);
  assert.deepEqual([bound('--ro-bind'), bound('--bind')], [true, false]);
  // The whole change of the verified tree: an edit, a deletion and an untracked file; not the stored patch.
  for (const text of ['+export const a = 2; // edited', 'deleted file mode', '+export const added = 1;', 'The Report text.', 'The Task text.', `- ${REDESIGN}: the design follows from the problem rather than patching the old shape.`, `- ${LEVER}: repeated or manual work that this change touches becomes a reusable artifact`]) {
    assert.ok(run!.prompt.includes(text), text);
  }
  assert.ok(!run!.prompt.includes('stored'));
  assert.equal(PRINCIPLE_MEANING[REDESIGN], 'the design follows from the problem rather than patching the old shape. New or changed concepts are reflected where they are defined (types and interfaces), where the Task says they are explained, and in the tests or examples that use them; old structure kept only for compatibility has a stated reason.');
  assert.equal(PRINCIPLE_MEANING[LEVER], 'repeated or manual work that this change touches becomes a reusable artifact (a script, check, codemod, skill or factory feature) instead of being done by hand, or the Report says why the work is one-off and the reviewer finds that sufficient.');
});

test('each principle\'s pass is advice and its finding major, under its id with the first path it cites; one finding makes the review findings', async () => {
  for (const [redesign, lever, status] of [
    [pass('src/a.ts fits.'), pass('The Report says why.', ['REPORT']), 'pass'],
    [finding('src/a.ts keeps the old shape.', ['REPORT', 'old.ts', 'src/a.ts']), pass('new.ts is one-off.', ['new.ts']), 'findings'],
    [pass('src fits.', ['src']), finding('src/kept.ts is copied by hand.', ['src/kept.ts']), 'findings'],
    [finding('src/a.ts again.'), finding('The Report gives no reason.', ['REPORT']), 'findings'],
  ] as const) {
    const at = await world();
    await reviewScript(at.env, [{ output: { [REDESIGN]: redesign, [LEVER]: lever } }]);
    const result = await published(at, await review(at));
    const row = (id: string, entry: { verdict: string; rationale: string; paths: readonly string[] }) => ({
      severity: entry.verdict === 'pass' ? 'advice' : 'major', path: entry.paths.find((path) => path !== 'REPORT') ?? null, line: null, text: `[${id}] ${entry.rationale}`, source: 'claude',
    });
    assert.deepEqual([result.status, result.findings], [status, [row(REDESIGN, redesign), row(LEVER, lever)]]);
  }
});

test('an answer that is not exactly the requested judgments gives none: missing and extra keys, a blank or oversized rationale, an unknown verdict, no path, too many, one outside the change', async () => {
  const bad: Array<[string, unknown]> = [
    ['a missing key', { [REDESIGN]: GOOD[REDESIGN] }],
    ['an extra key', { ...GOOD, prove_it_works: pass('src/a.ts') }],
    ['an extra field', { ...GOOD, [LEVER]: { ...GOOD[LEVER], severity: 'low' } }],
    ['a blank rationale', { ...GOOD, [LEVER]: pass(' \n ') }],
    ['an oversized rationale', { ...GOOD, [LEVER]: pass('x'.repeat(2001)) }],
    ['an unknown verdict', { ...GOOD, [LEVER]: { ...GOOD[LEVER], verdict: 'n/a' } }],
    ['no path', { ...GOOD, [LEVER]: pass('Fine.', []) }],
    ['eleven paths', { ...GOOD, [LEVER]: pass('Fine.', Array.from({ length: 11 }, () => 'src/a.ts')) }],
    ['a path of no file', { ...GOOD, [LEVER]: pass('Fine.', ['src/a.ts', 'src/none.ts']) }],
    ['an absolute path', { ...GOOD, [LEVER]: pass('Fine.', ['/etc/passwd']) }],
    ['a path out of the repository', { ...GOOD, [LEVER]: pass('Fine.', ['../a.ts']) }],
  ];
  for (const [name, output] of bad) {
    const at = await world();
    await reviewScript(at.env, [{ output }]);
    await assertNoJudgment(at, await review(at), 'answer').catch((error: unknown) => assert.fail(`${name}: ${String(error)}`));
  }
  // The largest rationale is one.
  const at = await world();
  await reviewScript(at.env, [{ output: { ...GOOD, [LEVER]: pass('x'.repeat(2000)) } }]);
  assert.equal((await published(at, await review(at))).status, 'pass');
});

test('a session that fails once its provider started, or answers nothing, publishes needs_human; a cancelled one publishes nothing', async () => {
  for (const [entry, why] of [[{ subtype: 'error_during_execution' }, 'session'], [{ subtype: 'error_max_turns' }, 'session'], [{ noOutput: true }, 'answer'], [{ subtype: 'error_max_structured_output_retries' }, 'answer']] as const) {
    const at = await world();
    await reviewScript(at.env, [entry]);
    await assertNoJudgment(at, await review(at), why);
    assert.equal(await sessions(at), 1);
  }
  const at = await world();
  await reviewScript(at.env, [{ startFile: 'started', waitFile: 'never', output: GOOD }]);
  const cancel = new AbortController();
  const running = review(at, BOTH, cancel.signal);
  await started(at);
  cancel.abort();
  assert.deepEqual([await running, await iterationFiles(at)], [{ status: 'needs_human' }, []]);
});

test('a review cancelled while its publication waits for the operation lock publishes nothing', async () => {
  const at = await world();
  await reviewScript(at.env, [{ startFile: 'started', waitFile: 'go', output: GOOD }]);
  const cancel = new AbortController();
  // Resolved when the publication asks for the lock, which another operation holds by then.
  let queue = (): void => undefined;
  const queued = new Promise<void>((resolve) => {
    queue = resolve;
  });
  const locks: WorkflowPorts['locks'] = {
    gitLocked: (...args) => at.core.gitLocked(...args),
    locked: (work) => {
      const waiting = at.core.locked(work);
      queue();
      return waiting;
    },
  };
  const running = review({ ...at, ports: { ...at.ports, locks } }, BOTH, cancel.signal);
  await started(at);
  let release = (): void => undefined;
  const held = at.core.locked(() => new Promise<void>((resolve) => {
    release = resolve;
  }));
  await writeFile(join(at.env.home, 'go'), '');
  await queued;
  assert.equal(cancel.signal.aborted, false);
  cancel.abort();
  release();
  await held;
  assert.deepEqual([await running, await sessions(at), await iterationFiles(at)], [{ status: 'needs_human' }, 1, []]);
});

// Waits until the world's session has its prompt (the script's startFile).
async function started(at: World): Promise<void> {
  const until = Date.now() + 60_000;
  while (!existsSync(join(at.env.home, 'started'))) {
    assert.ok(Date.now() < until, 'the session started');
    await sleep(50);
  }
}

test('inputs that are missing or do not agree give no judgment and start no session: the Report, the candidate tree, the base, the iteration, the Implementer\'s result, the size', async () => {
  const cases: Array<[string, keyof typeof NO_JUDGMENT, (at: World) => Promise<unknown>]> = [
    ['no Report', 'report', (at) => rm(join(at.dir, 'iterations', '001', 'report.md'))],
    ['a blank Report', 'report', (at) => writeFile(join(at.dir, 'iterations', '001', 'report.md'), ' \n')],
    // As turns.ts publishes an iteration whose Implementer wrote none: its own sections follow.
    ['the factory\'s text for no Report', 'report', (at) => writeFile(join(at.dir, 'iterations', '001', 'report.md'), `${NO_REPORT_TEXT}\n\n## Changed files\n\n| Path | Added | Removed |\n|---|---|---|\n| src/a.ts | 1 | 1 |\n\n## Denied actions\n\n- Bash\n`)],
    ['no metadata', 'change', (at) => rm(join(at.dir, 'iterations', '001', 'meta.json'))],
    ['a worktree edited since', 'change', (at) => writeFile(join(at.worktree, 'src', 'a.ts'), 'export const a = 3;\n')],
    ['no recorded tree', 'change', (at) => rewrite(at, { commit_tree: undefined })],
    ['another base', 'change', (at) => rewrite(at, { base_commit: '0'.repeat(40) })],
    ['another iteration\'s metadata', 'change', (at) => rewrite(at, { iteration: 2 })],
    ['no Implementer result', 'implementer', (at) => rewrite(at, { implementer_result: undefined })],
    ['a missing Implementer result', 'implementer', (at) => rm(join(at.dir, at.meta.implementer_result!.path))],
    ['a changed Implementer result', 'implementer', async (at) => {
      const path = join(at.dir, at.meta.implementer_result!.path);
      const text = await readFile(path, 'utf8');
      await rm(path);
      await writeFile(path, text.replace('"cost_usd": 1', '"cost_usd": 2'));
    }],
    ['a turn that made no change to judge', 'implementer', async (at) => rewrite(at, { implementer_result: await recordImplementerResult(at.dir, { ...implementerRecord(1, 'mr_text'), attempt: '20261212T100200000Z-0a1b2c3d' }) })],
    ['another iteration\'s Implementer result', 'implementer',async (at) => rewrite(at, { implementer_result: await recordImplementerResult(at.dir, implementerRecord(2)) })],
    ['a truncated stored patch', 'size', (at) => rewrite(at, { patch_truncated: true })],
    ['a Report over the bound', 'size', (at) => writeFile(join(at.dir, 'iterations', '001', 'report.md'), 'x'.repeat(MAX_DESIGN_INPUT_BYTES))],
    ['a diff over the bound', 'size', async (at) => {
      await writeFile(join(at.worktree, 'big.txt'), 'line of text\n'.repeat(MAX_DESIGN_INPUT_BYTES / 13));
      await rewrite(at, { commit_tree: (await worktreeTree(at.worktree, at.job.base_commit!))! });
    }],
    ['no Task text', 'session', (at) => rm(join(at.dir, 'review-task.md'))],
    ['an empty Task text', 'session', (at) => writeFile(join(at.dir, 'review-task.md'), '')],
    ['a blank Task text', 'session', (at) => writeFile(join(at.dir, 'review-task.md'), ' \n\t\n')],
  ];
  // The text is the one the publication writes, not a copy that drifted from it.
  assert.ok((await readFile(new URL('../src/execution/turns.js', import.meta.url), 'utf8')).includes(`outcome.text.trim() || '${NO_REPORT_TEXT}'`));
  for (const [name, why, change] of cases) {
    const at = await world();
    await change(at);
    await assertNoJudgment(at, await review(at), why).catch((error: unknown) => assert.fail(`${name}: ${String(error)}`));
    assert.equal(await sessions(at), 0, name);
  }
});

test('a completed rebase turn\'s iteration is judged like an implementation\'s; a review started for another tree, or for none, judges nothing', async () => {
  const rebased = await world();
  await rewrite(rebased, { implementer_result: await recordImplementerResult(rebased.dir, { ...implementerRecord(1, 'rebase'), attempt: '20261212T100200000Z-0a1b2c3d' }) });
  await reviewScript(rebased.env, [{ output: GOOD }]);
  assert.equal((await published(rebased, await review(rebased))).status, 'pass');
  for (const tree of [null, '0'.repeat(40)]) {
    const at = await world();
    await assertNoJudgment(at, await runPrincipleReview(at.ports, at.job, { signal: new AbortController().signal, tree, readSnapshot: withPolicy(BOTH) }), 'change');
    assert.equal(await sessions(at), 0);
  }
});

// The iteration's metadata replaced with these fields changed (undefined: left out).
const rewrite = (at: World, changes: Partial<Record<keyof IterationMeta, unknown>>): Promise<void> => writeFile(join(at.dir, 'iterations', '001', 'meta.json'), `${JSON.stringify({ ...at.meta, ...changes }, null, 2)}\n`);

test('a refused sandbox is the step\'s existing hold, before the provider starts: no session, no result, and the stop with Go on and Abort', async () => {
  const at = await world({ sandbox: undefined });
  await reviewScript(at.env, [{ output: GOOD }]);
  const end = await review(at);
  assert.ok(end.status === 'held' && end.hold.code === 'sandbox_unavailable', JSON.stringify(end));
  const { context, reason } = end.hold.refusal;
  assert.deepEqual([reason, context.role, context.step_id, context.attempt, context.executor.handler, context.snapshot_digest], [
    'sandbox_disabled', 'review', 'judge', at.attempt, 'design_review', (await readVerifiedSnapshot(at.dir))!.digest,
  ]);
  assert.deepEqual([await iterationFiles(at), await sessions(at)], [[], 0]);
  const error = await asRunner(at.dir, () => heldError(at.ports, at.job, end.hold));
  assert.equal(error?.code, 'sandbox_unavailable');
  assert.deepEqual(STOPS[canonicalStop(error.code, error.message, new Date())].actions.map((action) => action.label), ['Tell it to go on', 'Abort…']);
});

test('the output is scrubbed before it is written: the factory\'s tokens and keys in a rationale never reach the result', async () => {
  const at = await world();
  await reviewScript(at.env, [{ output: { ...GOOD, [LEVER]: finding(`src/a.ts prints ${TOKEN} and OPENAI_API_KEY=abcdefgh12345678 here.`) } }]);
  const end = await review(at);
  const result = await published(at, end);
  assert.ok('ref' in end && end.ref !== undefined);
  const bytes = await readFile(join(at.dir, end.ref.path), 'utf8');
  assert.ok(!bytes.includes(TOKEN) && !bytes.includes('abcdefgh12345678'), bytes);
  assert.match(result.findings[1]!.text, /^\[build_the_lever\] src\/a\.ts prints \[redacted\]/);
});

test('a published review binds only at its own path, step, iteration, attempt and bytes, and a second one never replaces it', async () => {
  const at = await world();
  await reviewScript(at.env, [{ output: GOOD }, { output: { ...GOOD, [LEVER]: finding('src/a.ts changed its mind.') } }]);
  const end = await review(at);
  await published(at, end);
  assert.ok('ref' in end && end.ref !== undefined);
  const { ref } = end;
  const other = '20261212T110000000Z-ffffffff';
  const wrong: Array<[string, Partial<BoundRef>]> = [
    ['path', { path: `iterations/001/last-review.result-${at.attempt}.json` }], ['folder', { path: `iterations/002/design-review.result-${at.attempt}.json` }], ['step', { step: 'last_review' }],
    ['iteration', { iteration: 2 }], ['stale attempt', { attempt: other }], ['stale attempt at its own path', { attempt: other, path: `iterations/001/design-review.result-${other}.json` }], ['bytes', { sha256: '0'.repeat(64) }],
  ];
  for (const [name, changes] of wrong) {
    assert.equal(await readBoundResult(at.dir, { ...ref, ...changes }), undefined, name);
  }
  // The same attempt again: its name is taken, so that review has no usable verdict and the first one stands.
  assert.deepEqual(await review(at), { status: 'needs_human' });
  await assert.rejects(writeResultAt(join(at.dir, 'iterations', '001', 'design-review.json'), end.result as ReviewResult), { code: 'EEXIST' });
  assert.deepEqual(await readBoundResult(at.dir, ref), end.result);
  await writeFile(join(at.dir, ref.path), `${JSON.stringify({ ...end.result, status: 'findings' }, null, 2)}\n`);
  assert.equal(await readBoundResult(at.dir, ref), undefined, 'changed bytes');
});

test('a review whose attempt is not the current one publishes nothing: ended before it began, or while its session ran', async () => {
  const complete = (at: World): Promise<unknown> => asRunner(at.dir, async () => (await checkpointStore(at.ports, at.job)).completeAttempt({ stepId: 'judge', attempt: at.attempt, status: 'pass', findings: [] }, {}));
  const early = await world();
  await complete(early);
  assert.deepEqual([await review(early), await sessions(early), await iterationFiles(early)], [{ status: 'needs_human' }, 0, []]);
  const at = await world();
  await reviewScript(at.env, [{ startFile: 'started', waitFile: 'go', output: GOOD }]);
  const running = review(at);
  await started(at);
  await complete(at);
  await writeFile(join(at.env.home, 'go'), '');
  assert.deepEqual([await running, await iterationFiles(at)], [{ status: 'needs_human' }, []]);
  // The job at another iteration by then.
  const moved = await world();
  await reviewScript(moved.env, [{ startFile: 'started', waitFile: 'go', output: GOOD }]);
  const late = review(moved);
  await started(moved);
  await moved.core.jobs.write({ ...moved.job, iteration: 2 });
  await writeFile(join(moved.env.home, 'go'), '');
  assert.deepEqual([await late, await iterationFiles(moved)], [{ status: 'needs_human' }, []]);
});
// The only review, right after this step.
const reviewAfter = (step: string): string => `schema_version: 1\nextends: classic\ninsert_after:\n  - after: ${step}\n    step: {id: placed_design, executor: claude, action: design_review}\n`;
const RESUMING = 'schema_version: 1\nextends: classic\nsteps:\n  design_review: {enabled: true, session: {resume: implement}}\n';
// The stock review in its place, after one right behind the MR text that would resume the Implementer's session.
const RESUMING_BESIDE = `${reviewAfter('mr_text').replace('action: design_review}', 'action: design_review, session: {resume: implement}}')}steps:\n  design_review: {enabled: true}\n`;

describe('the delivery\'s design proof', { concurrency: 4 }, () => {
test('a pass: the MR text\'s gate waits for the review\'s own attempt, its proof is written with the completion, the commit is bound to it, the hand-over and the push deliver that commit', async () => {
  const fake = await startFakeForge('github', 'acme/app');
  const at = await claim('proof-pass', 'P-1', [{ ...PASSED, startFile: 'review-started', waitFile: 'review-go' }], { handoff: true, auth: `SF_GITHUB_TOKEN=ghp_${'x'.repeat(36)}\nSF_GITHUB_API=${fake.url}\n` });
  try {
    await until('the design review to start', async () => exists(join(at.env.home, 'review-started')));
    const waiting = await checkpointIn(at.dir);
    assert.deepEqual([(await at.job()).state, waiting.position.stepId, stepAttempts(waiting, 'design_review'), stepAttempts(waiting, 'commit'), waiting.context.facts.design_review_due], ['preparing_mr', 'design_review', ['active'], [], true]);
    assert.equal(waiting.attempts[waiting.position.attempt!]!.design_tree, (await at.jobs.readMeta('app', 'P-1', 1)).commit_tree, 'the tree to judge, kept before the reviewer answers');
    await writeFile(join(at.env.home, 'review-go'), '');
    const job = await at.settled();
    assert.deepEqual([job.state, job.error, job.workflow_superseded], ['handed_over', undefined, undefined]);
    const checkpoint = await checkpointIn(at.dir);
    const [attempt, record] = Object.entries(checkpoint.attempts).find(([, each]) => each.stepId === 'design_review')!;
    const meta = await at.jobs.readMeta('app', 'P-1', 1);
    assert.deepEqual(record.design_proof, {
      version: 1, workspace: 'app', ticket: 'P-1', created_at: job.created_at, snapshot_digest: (await readVerifiedSnapshot(at.dir))!.digest, iteration: 1, step: 'design_review', attempt, tree: meta.commit_tree, result: record.resultRef, outcome: 'pass',
    });
    // A checkpoint whose proof is not its attempt's own, of this run and its publication, does not read.
    const changed = (change: object): unknown => ({ ...checkpoint, attempts: { ...checkpoint.attempts, [attempt]: { ...record, design_proof: { ...record.design_proof!, ...change } } } });
    assert.deepEqual(parseCheckpoint(changed({})), checkpoint);
    // Nor does a pass of an attempt that says it reused its publication.
    assert.throws(() => parseCheckpoint({ ...checkpoint, attempts: { ...checkpoint.attempts, [attempt]: { ...record, sourceRef: { iteration: 1, attempt: '20261212T100000000Z-0a1b2c3d' } } } }));
    for (const change of [
      { version: 2 }, { workspace: 'other' }, { ticket: 'P-9' }, { created_at: '2026-12-01T10:00:00.000Z' }, { snapshot_digest: 'a'.repeat(64) }, { step: 'commit' }, { attempt: '20261212T100000000Z-0a1b2c3d' }, { iteration: 2 },
      { tree: null }, { tree: 'main' }, { tree: 'c'.repeat(40) }, { result: null }, { result: { ...record.resultRef!, sha256: 'b'.repeat(64) } }, { outcome: 'waived' }, { more: true },
    ]) {
      assert.throws(() => parseCheckpoint(changed(change)), JSON.stringify(change));
    }
    assert.throws(() => parseCheckpoint({ ...checkpoint, delivered_commit: { ...checkpoint.delivered_commit!, result: record.resultRef } }));
    assert.throws(() => parseCheckpoint({ ...checkpoint, delivered_commit: { ...checkpoint.delivered_commit!, oid: job.prepared_commit!.slice(0, 12) } }));
    assert.throws(() => parseCheckpoint({ ...checkpoint, branch_tip: job.branch }));
    assert.ok(parseCheckpoint({ ...checkpoint, branch_tip: job.prepared_commit! }));
    // An attempt the run does not hold is the classic fallback's alone, marked so on a pinned run.
    const { result: own, oid } = checkpoint.delivered_commit!;
    const foreign = { ...own, ...deliveryResultRef('commit', '20261212T100000000Z-0a1b2c3d') };
    for (const wrong of [
      { ...checkpoint, delivered_commit: { result: foreign, oid } }, { ...checkpoint, delivered_commit: { result: foreign, oid, classic: true } }, { ...checkpoint, superseded: 'delivery', delivered_commit: { result: foreign, oid } },
      { ...checkpoint, superseded: 'delivery', delivered_commit: { result: own, oid, classic: true } }, { ...checkpoint, delivered_commit: { result: { ...own, sha256: 'b'.repeat(64) }, oid } },
    ]) {
      assert.throws(() => parseCheckpoint(wrong), JSON.stringify(wrong.delivered_commit));
    }
    assert.ok(parseCheckpoint({ ...checkpoint, superseded: 'delivery', delivered_commit: { result: foreign, oid, classic: true } }));
    // The bound commit result and its OID; the delivery result itself has no new field.
    const commit = Object.entries(checkpoint.attempts).find(([, each]) => each.stepId === 'commit')![1];
    assert.deepEqual(checkpoint.delivered_commit, { result: commit.resultRef, oid: job.prepared_commit });
    assert.equal(git(at.repo, 'rev-parse', `${job.prepared_commit}^{tree}`).trim(), meta.commit_tree);
    assert.equal('oid' in (JSON.parse(await readFile(join(at.dir, commit.resultRef!.path), 'utf8')) as object), false);
    // The saved ref the hand-over left moved since: nothing is pushed, by an approval or with the merge request, and nothing is recorded.
    const saved = 'refs/factory/P-1';
    assert.equal(git(at.repo, 'rev-parse', saved).trim(), job.prepared_commit);
    git(at.repo, 'remote', 'set-url', 'origin', 'https://github.com/acme/app.git');
    git(at.repo, 'remote', 'set-url', '--push', 'origin', at.origin);
    const results = async (): Promise<string[]> => (await readdir(at.dir)).filter((name) => name.includes('.result-')).sort(); // the hand-over's and, once sent, the push's
    const recorded = await results();
    for (const moved of [git(at.repo, 'commit-tree', `${job.base_commit}^{tree}`, '-p', job.base_commit!, '-m', 'feat(P-1): Another tree').trim(), undefined]) {
      git(at.repo, 'update-ref', ...(moved === undefined ? ['-d', saved] : [saved, moved]));
      for (const args of [['approve', 'app', 'P-1'], ['mr', 'create', 'app', 'P-1']]) {
        const refused = await runCli(at.env, [...args, '--commit', job.prepared_commit!]);
        assert.equal(refused.code, 1, refused.stdout);
        assert.match(refused.stderr, /The saved commit refs\/factory\/P-1 is .*, the one handed over; nothing was pushed\./);
        assert.deepEqual([await at.job(), git(at.origin, 'branch', '--list', job.branch).trim(), await results(), fake.requests.filter((request) => request.method !== 'GET').length], [job, '', recorded, 0]);
      }
    }
    git(at.repo, 'update-ref', saved, job.prepared_commit!);
    git(at.repo, 'remote', 'set-url', 'origin', at.origin);
    const approved = await runCli(at.env, ['approve', 'app', 'P-1', '--commit', job.prepared_commit!]);
    assert.equal(approved.code, 0, approved.stderr);
    assert.equal(git(at.origin, 'rev-parse', job.branch).trim(), job.prepared_commit);
  } finally {
    await fake.close();
    await stop(at.served);
  }
});

test('findings hold the delivery with only Restart and Abort; the restarted run delivers once its own review passes', async () => {
  const at = await claim('proof-findings', 'P-2', [HELD, PASSED], { turns: [mrTurn('P-2'), { write: { 'src/a.ts': 'export const a = 2;\n' }, text: '# Report\n\nDone.' }, mrTurn('P-2')], gates: 2 });
  try {
    await at.settled();
    await assertHeld(at, /^The design review of iteration 1 has findings: \[build_the_lever\] src\/a\.ts is copied by hand\. /);
    const checkpoint = await checkpointIn(at.dir);
    assert.deepEqual([proofs(checkpoint).map((proof) => proof.outcome), stepAttempts(checkpoint, 'commit'), checkpoint.delivered_commit], [['findings'], [], undefined]);
    // sf serve's restart changes nothing of the hold.
    const before = await at.job();
    await at.restart();
    assert.deepEqual(await at.job(), before);
    // A Restart on a route without the review is refused before the old job, its folder or its worktree is touched.
    const overlay = join(at.env.config, 'workflows', 'app.yaml');
    // So is one whose flow has no delivery step left to hold: MR preparation would deliver all the same.
    const idle = 'schema_version: 1\nextends: classic\nsteps:\n  commit: {when: {fact: design_review_due, equals: false}}\n  handover: {enabled: false}\n';
    await writeTask({ name: 'app', readCheckout: at.repo, workCheckout: at.repo }, 'P-20', task('P-20', 'Prove it').replace('---\n', '---\nplan_flags: [redesign, nontrivial]\n'), at.jobs);
    // And one whose only review stands where no job can go on (right after Clean, or between the dashboard's screenshots and the MR text), by the order of its steps.
    // And one whose review would resume the Implementer's session, which its launch refuses once the work has run, also beside one that is fresh.
    const UNROUTED = /redesign_from_first_principles needs an enabled design review on every delivery route\./;
    const MISPLACED = /workflows\/app\.yaml:5:\d+: insert_after\.0\.step\.action: No job can run the step placed_design here: write after: mr_text\.\n/;
    for (const [text, refusal] of [
      ['schema_version: 1\nextends: classic\n', UNROUTED], [idle, UNROUTED], [reviewAfter('clean'), MISPLACED], [reviewAfter('dashboard_screenshots'), MISPLACED], [RESUMING, UNROUTED], [RESUMING_BESIDE, UNROUTED],
    ] as const) {
      await writeFile(overlay, text);
      for (const args of [['restart', 'app', 'P-2'], ['start', 'app', 'P-20']]) {
        const unrouted = await runCli(at.env, args);
        assert.equal(unrouted.code, 1);
        assert.match(unrouted.stderr, refusal);
      }
      assert.deepEqual([await at.job(), await exists(before.worktree!), await exists(join(at.dir, CHECKPOINT_FILE)), await at.jobs.read('app', 'P-20')], [before, true, true, undefined]);
    }
    await writeFile(overlay, ENABLED);
    const restarted = await runCli(at.env, ['restart', 'app', 'P-2']);
    assert.equal(restarted.code, 0, restarted.stderr);
    await until('the new run', async () => (await at.job()).created_at !== before.created_at);
    const again = await at.settled();
    assert.deepEqual([again.state, again.error], ['ready_for_human_review', undefined]);
  } finally {
    await stop(at.served);
  }
});

// The places the route check admits beside the stock one, with a last review configured: [after, the order the two reviews run in].
for (const [after, order] of [['mr_text', ['design_review', 'last_review']], ['last_review', ['last_review', 'design_review']], ['last_review_triage', ['last_review', 'design_review']]] as const) {
  test(`the only review placed right after ${after} is run there, and the delivery is bound to its proof`, async () => {
    const answers = { design_review: PASSED, last_review: { output: { summary: 'Read.', comments: [] } } };
    const at = await claim(`proof-placed-${after}`, 'P-43', order.map((step) => answers[step]), { overlay: reviewAfter(after), lastReview: true });
    try {
      const job = await at.settled();
      assert.deepEqual([job.state, job.error, job.workflow_superseded], ['ready_for_human_review', undefined, undefined]);
      const checkpoint = await checkpointIn(at.dir);
      assert.deepEqual([proofs(checkpoint).map((proof) => [proof.step, proof.outcome]), checkpoint.delivered_commit?.oid], [[['placed_design', 'pass']], job.prepared_commit]);
      const run = Object.values(checkpoint.attempts).map((each) => each.stepId).filter((step) => ['placed_design', 'last_review'].includes(step));
      assert.deepEqual(run, order.map((step) => (step === 'design_review' ? 'placed_design' : step)));
    } finally {
      await stop(at.served);
    }
  });
}

test('a review without a judgment is unavailable proof, never a pass: its hold says so', async () => {
  const at = await claim('proof-unavailable', 'P-3', [{ noOutput: true }]);
  try {
    await at.settled();
    await assertHeld(at, /^The design review of iteration 1 gave no usable proof: /);
    assert.deepEqual(proofs(await checkpointIn(at.dir)).map((proof) => proof.outcome), ['unavailable']);
  } finally {
    await stop(at.served);
  }
});

test('an after hook\'s finding on a passing review is the effective result: the proof is findings and the delivery held', async () => {
  const text = '#!/bin/sh\ncat > /dev/null\necho \'{"schema_version":1,"findings":[{"severity":"major","path":null,"line":null,"text":"The hook objects"}]}\'\n';
  const digest = createHash('sha256').update(text).digest('hex');
  const at = await claim('proof-hook', 'P-4', [PASSED], { hooks: { object: text }, overlay: `schema_version: 1\nextends: classic\nbindings:\n  hooks:\n    object: {script: object, sha256: ${digest}, timeout_ms: 5000}\nsteps:\n  design_review:\n    enabled: true\n    hooks: {after: [object]}\n` });
  try {
    await at.settled();
    await assertHeld(at, /has findings: The hook objects\. /);
    const checkpoint = await checkpointIn(at.dir);
    assert.deepEqual([proofs(checkpoint).map((proof) => proof.outcome), (checkpoint.hook_receipts ?? []).map((receipt) => receipt.outcome)], [['findings'], ['ok']]);
  } finally {
    await stop(at.served);
  }
});

test('the paired capture\'s gate waits for the review too, and the delivery goes on after both', async () => {
  const overlay = [
    'schema_version: 1', 'extends: classic', 'bindings:', '  actions:', '    visual: {executor: command, handler: visual, settings: {on_unavailable: evidence}}',
    '  commands:', '    visual: {shell: "exit 1"}', 'steps:', '  design_review: {enabled: true}', 'insert_after:', '  - after: last_review',
    '    step: {id: visual, executor: command, action: visual, command: visual, timeout_ms: 60000, lock: null, ports: []}', '',
  ].join('\n');
  const at = await claim('proof-visual', 'P-5', [{ ...PASSED, startFile: 'review-started', waitFile: 'review-go' }], { overlay });
  try {
    await until('the design review to start', async () => exists(join(at.env.home, 'review-started')));
    const waiting = await checkpointIn(at.dir);
    assert.deepEqual([stepAttempts(waiting, 'visual'), stepAttempts(waiting, 'design_review'), stepAttempts(waiting, 'commit')], [['completed'], ['active'], []]);
    await writeFile(join(at.env.home, 'review-go'), '');
    const job = await at.settled();
    assert.deepEqual([job.state, job.error, (await checkpointIn(at.dir)).delivered_commit?.oid], ['ready_for_human_review', undefined, job.prepared_commit]);
  } finally {
    await stop(at.served);
  }
});

test('a rebase that brings in the target\'s changes holds the delivery: the commit is not of the tree the review passed and stays as the factory\'s own, and a Restart delivers; a commit of the user\'s own still refuses it', async () => {
  const at = await claim('proof-rebase', 'P-6', [PASSED, PASSED], { hold: true, turns: [mrTurn('P-6'), ...AGAIN('P-6')], gates: 2 });
  try {
    await until('the first turn', async () => exists(join(at.env.home, 'started-1')));
    await upstream(at, 'other.txt', 'more\n');
    await writeFile(join(at.env.home, 'go-1'), '');
    await at.settled();
    const held = await assertHeld(at, /^The rebase onto the target changed the tree the design review of iteration 1 passed\. /);
    const checkpoint = await checkpointIn(at.dir);
    assert.deepEqual([proofs(checkpoint).map((proof) => proof.outcome), checkpoint.delivered_commit, held.workflow_superseded], [['pass'], undefined, undefined]);
    // The rebased commit stays on the branch, on the target, and the worktree is as the rebase left it.
    const worktree = held.worktree!;
    assert.deepEqual([git(worktree, 'rev-parse', 'HEAD^').trim(), git(worktree, 'status', '--porcelain'), await readFile(join(worktree, 'other.txt'), 'utf8')], [git(at.origin, 'rev-parse', 'main').trim(), '', 'more\n']);
    await restartsOver(at);
  } finally {
    await stop(at.served);
  }
});

test('a move onto the base is a preparation with a design review of its own, from the proved commit alone: one amended by hand is not moved, bound or delivered', async () => {
  const at = await claim('proof-move', 'P-18', [PASSED, PASSED], { part: true, turns: [mrTurn('P-18'), mrTurn('P-18')] });
  try {
    const ready = await at.settled();
    assert.equal(ready.state, 'ready_for_human_review', JSON.stringify(ready.error));
    const worktree = ready.worktree!;
    let log = '';
    at.served.child.stderr!.on('data', (chunk: Buffer) => { log += chunk.toString('utf8'); });
    git(worktree, 'commit', '-q', '--amend', '-m', 'by hand');
    const amended = git(worktree, 'rev-parse', 'HEAD').trim();
    assert.equal(git(worktree, 'rev-parse', `${amended}^{tree}`), git(worktree, 'rev-parse', `${ready.prepared_commit}^{tree}`));
    await landBase(at, {});
    await until('the move to be refused', async () => /P-18: not moved onto main: The commit to deliver \([0-9a-f]{12}\) is not the one made from the tree/.test(log));
    assert.deepEqual([await at.job(), git(worktree, 'rev-parse', 'HEAD').trim(), (await checkpointIn(at.dir)).delivered_commit?.oid], [ready, amended, ready.prepared_commit]);
    // The factory's commit back: the next pass moves it, and that commit alone goes out. The user's own branch at the commit stays, whatever rebase.updateRefs says.
    git(worktree, 'reset', '-q', '--soft', ready.prepared_commit!);
    git(at.repo, 'config', 'rebase.updateRefs', 'true');
    git(at.repo, 'branch', 'kept', ready.prepared_commit!);
    await sayMerged(at, 'Q-9');
    await until('the move', async () => (await at.job()).builds_on_commit === null);
    const moved = await at.settled();
    assert.deepEqual([moved.state, moved.error, moved.iteration, moved.base_commit, moved.workflow_superseded], ['ready_for_human_review', undefined, 1, git(at.origin, 'rev-parse', 'main').trim(), undefined]);
    assert.notEqual(moved.prepared_commit, ready.prepared_commit);
    assert.equal(git(at.repo, 'rev-parse', 'refs/heads/kept').trim(), ready.prepared_commit);
    const checkpoint = await checkpointIn(at.dir);
    assert.deepEqual([checkpoint.delivered_commit?.oid, checkpoint.superseded, stepAttempts(checkpoint, 'design_review')], [moved.prepared_commit, undefined, ['completed', 'completed']]);
    const approved = await runCli(at.env, ['approve', 'app', 'P-18', '--commit', moved.prepared_commit!]);
    assert.equal(approved.code, 0, approved.stderr);
    assert.equal(git(at.origin, 'rev-parse', moved.branch).trim(), moved.prepared_commit);
  } finally {
    await stop(at.served);
  }
});

test('a move runs the last review and the design review again: nothing they found on the old base counts for the moved change', async () => {
  const read = { output: { summary: 'Read.', comments: [] } };
  const at = await claim('proof-move-last', 'P-44', [read, PASSED, read, PASSED], { part: true, lastReview: true, turns: [mrTurn('P-44'), mrTurn('P-44')] });
  try {
    assert.equal((await at.settled()).state, 'ready_for_human_review');
    const before = (await at.jobs.readLastReview('app', 'P-44', 1))!;
    await landBase(at, {});
    await until('the move', async () => (await at.job()).builds_on_commit === null);
    const moved = await at.settled();
    assert.deepEqual([moved.state, moved.error, moved.iteration], ['ready_for_human_review', undefined, 1]);
    const checkpoint = await checkpointIn(at.dir);
    for (const step of ['last_review', 'design_review']) assert.deepEqual(stepAttempts(checkpoint, step), ['completed', 'completed'], step);
    const after = (await at.jobs.readLastReview('app', 'P-44', 1))!;
    assert.ok(after.started_at > before.ended_at, JSON.stringify([before, after]));
  } finally {
    await stop(at.served);
  }
});

test('a move onto a base with more changes holds the delivery: its commit is not of the tree the review passed, and a Restart delivers', async () => {
  const at = await claim('proof-move-tree', 'P-19', [PASSED, PASSED, PASSED], { part: true, turns: [mrTurn('P-19'), mrTurn('P-19'), ...AGAIN('P-19')], gates: 2 });
  try {
    assert.equal((await at.settled()).state, 'ready_for_human_review');
    await landBase(at, { 'other.txt': 'more\n' });
    await until('the hold', async () => (await at.job()).state === 'needs_human');
    await at.settled();
    const held = await assertHeld(at, /^The rebase onto the target changed the tree the design review of iteration 1 passed\. /);
    assert.deepEqual([held.builds_on_commit, held.workflow_superseded], [null, undefined]);
    await restartsOver(at);
  } finally {
    await stop(at.served);
  }
});

test('a conflict of a move is the Fix Conflict, and the iteration that resolves it has a design review of its own', async () => {
  const at = await claim('proof-move-conflict', 'P-21', [PASSED, PASSED, PASSED], { part: true, turns: [mrTurn('P-21'), mrTurn('P-21'), { write: { 'src/a.ts': 'export const a = 5;\n' }, text: '# Report\n\nKept both.' }, mrTurn('P-21')], gates: 2 });
  try {
    await at.settled(1);
    await landBase(at, { 'src/a.ts': 'export const a = 4;\n' });
    await until('the resolution', async () => (await at.job()).iteration === 2);
    const job = await at.settled(2);
    assert.deepEqual([job.state, job.error, job.builds_on_commit, job.workflow_superseded], ['ready_for_human_review', undefined, null, undefined]);
    assert.match(await readFile(join(at.repo, '.software-factory', 'P-21.md'), 'utf8'), /^## Fix 1: Conflict$/mu);
    const checkpoint = await checkpointIn(at.dir);
    assert.deepEqual([proofs(checkpoint).at(-1)?.outcome, checkpoint.delivered_commit?.oid], ['pass', job.prepared_commit]);
    // The first preparation's, the move's before its commit, and the resolution's.
    assert.deepEqual(stepAttempts(checkpoint, 'design_review'), ['completed', 'completed', 'completed']);
    assert.deepEqual([git(at.repo, 'rev-parse', `${job.branch}~1`).trim(), git(at.repo, 'show', `${job.branch}:src/a.ts`)], [git(at.origin, 'rev-parse', 'main').trim(), 'export const a = 5;\n']);
  } finally {
    await stop(at.served);
  }
});

// A conflict at Commit resolved by the Implementer: iteration 2, made by the turn of its Fix. killed: the
// runner dies once the resolution is back in review, and the pickup goes on from there. The scripts
// hold one more run, for a Restart.
async function resolved(name: string, ticket: string, second: object, killed = false): Promise<Claim> {
  const resolve = { write: { 'README.md': 'both\n' }, text: '# Report\n\nKept both.' };
  const cut = { ...CLEAN_GATE, startFile: 'gate-started', waitFile: 'never' };
  const at = await claim(name, ticket, [PASSED, second, PASSED], { hold: true, first: { 'README.md': 'hello world\n' }, turns: [mrTurn(ticket), resolve, mrTurn(ticket), ...AGAIN(ticket)], gates: killed ? [CLEAN_GATE, cut, CLEAN_GATE, CLEAN_GATE] : 3 });
  await until('the first turn', async () => exists(join(at.env.home, 'started-1')));
  await upstream(at, 'README.md', 'hello upstream\n');
  await writeFile(join(at.env.home, 'go-1'), '');
  if (killed) {
    await until('the resolution\'s review', async () => exists(join(at.env.home, 'gate-started')));
    process.kill(Number((await readFile(lockPath(at.dir), 'utf8')).trim().split(' ')[0]), 'SIGKILL');
    await at.restart();
  }
  const job = await at.settled();
  assert.equal(job.iteration, 2, JSON.stringify(job.error));
  const made = (await at.jobs.readMeta('app', ticket, 2)).implementer_result!;
  assert.equal((JSON.parse(await readFile(join(at.dir, made.path), 'utf8')) as ImplementerResult).implementer.kind, 'implementation');
  return at;
}

// At the hold of the iteration that resolved the conflict: the factory took its own commit back, so the branch
// is at the job's base, the target. A commit by hand on it refuses the Restart and changes nothing; without it
// the Restart delivers.
async function restartsFromTarget(at: Claim): Promise<void> {
  const held = await at.job();
  const worktree = held.worktree!;
  const target = git(at.origin, 'rev-parse', 'main').trim();
  assert.deepEqual([held.base_commit, git(worktree, 'rev-parse', 'HEAD').trim(), git(worktree, 'symbolic-ref', '--short', 'HEAD').trim()], [target, target, held.branch]);
  git(worktree, 'commit', '-q', '--allow-empty', '-m', 'by hand');
  const refused = await runCli(at.env, ['restart', 'app', at.ticket]);
  assert.equal(refused.code, 1, refused.stdout);
  assert.match(refused.stderr, /has 1 commit\(s\) beyond the base/);
  assert.deepEqual(await at.job(), held);
  git(worktree, 'reset', '-q', '--soft', target);
  const restarted = await runCli(at.env, ['restart', 'app', at.ticket]);
  assert.equal(restarted.code, 0, restarted.stderr);
  await until('the new run', async () => (await at.job()).created_at !== held.created_at);
  const again = await at.settled();
  assert.deepEqual([again.state, again.error, (await checkpointIn(at.dir)).delivered_commit?.oid], ['ready_for_human_review', undefined, again.prepared_commit]);
}

for (const [how, killed, ticket] of [['live', false, 'P-7'], ['after a pickup', true, 'P-14']] as const) {
  test(`a conflict at Commit resolved is a new iteration, ${how}: its own fresh pass delivers its tree`, async () => {
    const at = await resolved(`proof-conflict-${ticket}`, ticket, PASSED, killed);
    try {
      const job = await at.job();
      assert.deepEqual([job.state, job.error, job.workflow_superseded], ['ready_for_human_review', undefined, undefined]);
      const checkpoint = await checkpointIn(at.dir);
      assert.deepEqual(proofs(checkpoint).map((proof) => [proof.iteration, proof.outcome]), [[1, 'pass'], [2, 'pass']]);
      const { commit_tree: tree } = await at.jobs.readMeta('app', ticket, 2);
      assert.notEqual(tree, proofs(checkpoint)[0]!.tree);
      assert.deepEqual([checkpoint.delivered_commit?.oid, checkpoint.delivered_commit?.result.iteration, git(at.repo, 'rev-parse', `${job.prepared_commit}^{tree}`).trim()], [job.prepared_commit, 2, tree]);
    } finally {
      await stop(at.served);
    }
  });

  test(`a conflict at Commit resolved is a new iteration, ${how}: the first pass proves nothing of it, findings hold it, and a Restart delivers`, async () => {
    const at = await resolved(`proof-conflict-held-${ticket}`, ticket, HELD, killed);
    try {
      await assertHeld(at, /^The design review of iteration 2 has findings: /);
      const checkpoint = await checkpointIn(at.dir);
      assert.deepEqual([proofs(checkpoint).map((proof) => [proof.iteration, proof.outcome]), stepAttempts(checkpoint, 'commit').length, checkpoint.delivered_commit], [[[1, 'pass'], [2, 'findings']], 1, undefined]);
      await restartsFromTarget(at);
    } finally {
      await stop(at.served);
    }
  });
}

test('a conflict at Commit resolved is a new iteration: a review of it without a judgment holds it', async () => {
  const at = await resolved('proof-conflict-none', 'P-15', { noOutput: true });
  try {
    await assertHeld(at, /^The design review of iteration 2 gave no usable proof: /);
    assert.deepEqual(proofs(await checkpointIn(at.dir)).map((proof) => [proof.iteration, proof.outcome]), [[1, 'pass'], [2, 'unavailable']]);
  } finally {
    await stop(at.served);
  }
});

for (const [name, file, text] of [['checkpoint removed', CHECKPOINT_FILE, undefined], ['checkpoint unreadable', CHECKPOINT_FILE, '{'], ['snapshot removed', 'workflow.snapshot.json', undefined]] as const) {
  test(`the ${name} while the reviewer runs stops the job at its recovery stop, nothing left running`, async () => {
    const at = await claim(`proof-lost-${name.replace(' ', '-')}`, 'P-16', [{ ...PASSED, startFile: 'review-started', waitFile: 'review-go' }]);
    try {
      await until('the design review to start', async () => exists(join(at.env.home, 'review-started')));
      await (text === undefined ? rm(join(at.dir, file)) : writeFile(join(at.dir, file), text, { mode: 0o600 }));
      await writeFile(join(at.env.home, 'review-go'), '');
      const job = await at.settled();
      assert.deepEqual([job.state, job.error?.code, job.prepared_commit], ['needs_human', 'workflow_recovery_invalid', null]);
      assert.equal(git(job.worktree!, 'rev-parse', 'HEAD').trim(), job.base_commit);
    } finally {
      await stop(at.served);
    }
  });
}

for (const [name, file, text] of [['checkpoint removed', CHECKPOINT_FILE, undefined], ['checkpoint unreadable', CHECKPOINT_FILE, '{'], ['snapshot removed', 'workflow.snapshot.json', undefined]] as const) {
  test(`the ${name} while the review's after hook runs stops the job at its recovery stop, the MR turn settled and nothing left running`, async () => {
    const world = `hook-${name.replace(' ', '-')}`;
    const home = join(temp, world, 'home');
    const hook = `#!/bin/sh\ncat > /dev/null\n: > '${home}/hook-started'\nwhile [ ! -e '${home}/hook-go' ]; do sleep 0.1; done\necho '{"schema_version":1,"findings":[]}'\n`;
    const digest = createHash('sha256').update(hook).digest('hex');
    const at = await claim(world, 'P-22', [PASSED], { hooks: { slow: hook }, overlay: `schema_version: 1\nextends: classic\nbindings:\n  hooks:\n    slow: {script: slow, sha256: ${digest}, timeout_ms: 60000}\nsteps:\n  design_review:\n    enabled: true\n    hooks: {after: [slow]}\n` });
    try {
      await until('the after hook to start', async () => exists(join(home, 'hook-started')));
      await (text === undefined ? rm(join(at.dir, file)) : writeFile(join(at.dir, file), text, { mode: 0o600 }));
      await writeFile(join(home, 'hook-go'), '');
      const job = await at.settled();
      assert.deepEqual([job.state, job.error?.code, job.prepared_commit], ['needs_human', 'workflow_recovery_invalid', null]);
      const drafts = (await readdir(at.dir)).filter((each) => each.startsWith('mr.result-')); // the MR text's; no commit's beside it
      assert.deepEqual(await Promise.all(drafts.map(async (each) => (JSON.parse(await readFile(join(at.dir, each), 'utf8')) as { step: string }).step)), ['mr_text'], 'the MR turn settled once');
      assert.equal(git(job.worktree!, 'rev-parse', 'HEAD').trim(), job.base_commit);
    } finally {
      await stop(at.served);
    }
  });
}

test('a commit is kept only beside the proof of a completed pass: one that cannot be is taken back, unless the checkout changed since, and without the proof or the run\'s records nothing is committed and the job stops for the user', async () => {
  const at = await claim('proof-commit', 'P-13', [PASSED]);
  try {
    const ready = await at.settled();
    assert.equal(ready.state, 'ready_for_human_review');
    const path = join(at.dir, CHECKPOINT_FILE);
    // The run at its Commit step again: the step's attempt active, without a result or a bound commit.
    const checkpoint = await checkpointIn(at.dir);
    const { delivered_commit: _delivered, results: { commit: _committed, ...results }, ...unbound } = checkpoint;
    const [commitId, { resultRef, adapterAttempt: _adapter, ...commit }] = Object.entries(checkpoint.attempts).find(([, each]) => each.stepId === 'commit')!;
    const committing = { ...unbound, results, position: { ...checkpoint.position, stepId: 'commit', attempt: commitId }, attempts: { ...checkpoint.attempts, [commitId]: { ...commit, disposition: 'active' } } };
    const atCommit = async (record: object): Promise<DeliveryAttempt> => {
      await writeFile(path, JSON.stringify(record), { mode: 0o600 });
      git(ready.worktree!, 'reset', '-q', '--mixed', ready.base_commit!);
      await rm(join(at.dir, resultRef!.path), { force: true });
      return { id: commitId, startedAt: STARTED };
    };
    const own = await atCommit(committing);
    const preparing: Job = { ...ready, state: 'preparing_mr', prepared_commit: null };
    const input = { baseCommit: ready.base_commit!, targetCommit: ready.base_commit!, mrText: '# feat(P-13): Prove it\n\nText.\n' };
    const unlocked = { gitLocked: <T>(_workspace: string, work: () => Promise<T>) => work() };
    const proved = await asRunner(at.dir, () => commitEffect(at.jobs, unlocked, preparing, ready.worktree!, input, own));
    const made = git(ready.worktree!, 'rev-parse', 'HEAD').trim();
    const bound = (await checkpointIn(at.dir)).delivered_commit!;
    assert.deepEqual([proved, bound.oid, bound.result.attempt, bound.classic], [{ kind: 'ready' }, made, commitId, undefined]);
    assert.equal(await deliveryRefusal(at.jobs, { ...preparing, prepared_commit: made }, made, at.repo, true), undefined);
    // A commit that cannot be kept beside its result (no runner lock here) is no pass: settled as failed, and taken back.
    const refusedCommit = async (reason: RegExp, attempt = openAttempt()): Promise<void> => {
      const effect = await commitEffect(at.jobs, unlocked, preparing, ready.worktree!, input, attempt);
      assert.ok(effect.kind === 'failed' && effect.failure.code === 'design_proof_required', JSON.stringify(effect));
      assert.match(effect.failure.message, reason);
      assert.equal((JSON.parse(await readFile(join(at.dir, deliveryResultRef('commit', attempt.id).path), 'utf8')) as { status: string }).status, 'fail');
      assert.equal(git(ready.worktree!, 'rev-parse', 'HEAD').trim(), ready.base_commit);
    };
    await refusedCommit(/could not be recorded beside its design proof/, await atCommit(committing));
    // The checkout changed between that commit and its taking back (as the failed attempt is settled): nothing of it is reset.
    const worktree = ready.worktree!;
    const changes: [string, () => Promise<void>, () => Promise<unknown>][] = [
      ['a file edited', () => writeFile(join(worktree, 'src', 'a.ts'), 'export const a = 77;\n'), () => readFile(join(worktree, 'src', 'a.ts'), 'utf8')],
      ['a file added', () => writeFile(join(worktree, 'mine.txt'), 'mine\n'), () => readFile(join(worktree, 'mine.txt'), 'utf8')],
      ['a commit by hand', async () => void git(worktree, 'commit', '-q', '--allow-empty', '-m', 'by hand'), async () => git(worktree, 'log', '-1', '--format=%s')],
      ['another branch', async () => void git(worktree, 'checkout', '-q', '-b', 'mine'), async () => git(worktree, 'symbolic-ref', 'HEAD')],
    ];
    for (const [name, change, kept] of changes) {
      let left: unknown[] = [];
      const state = async (): Promise<unknown[]> => [git(worktree, 'rev-parse', 'HEAD').trim(), git(worktree, 'status', '--porcelain'), await kept()];
      class Changed extends JobStore {
        override async read(...args: Parameters<JobStore['read']>): ReturnType<JobStore['read']> {
          if (left.length === 0) {
            await change();
            left = await state();
          }
          return super.read(...args);
        }
      }
      const effect = await commitEffect(new Changed(at.env.state), unlocked, preparing, worktree, input, openAttempt());
      assert.ok(effect.kind === 'failed' && effect.failure.code === 'design_proof_required', name);
      assert.deepEqual(await state(), left, name);
      assert.notEqual(left[0], ready.base_commit, `${name}: the commit was made before the change`);
      // Back to the judged change, uncommitted on the job's branch.
      git(worktree, 'checkout', '-q', '-f', '-B', ready.branch, ready.prepared_commit!);
      await rm(join(worktree, 'mine.txt'), { force: true });
      git(worktree, 'reset', '-q', '--mixed', ready.base_commit!);
    }
    // The commit on a pushed branch the landing recovers is bound by the OID it made too.
    const { commit_tree: reviewedTree } = await at.jobs.readMeta('app', 'P-13', 1);
    const recovering: Job = { ...preparing, landing_recovery: { landing_id: 'l', pushed_sha: ready.base_commit!, base_sha: ready.base_commit!, fix_parent_sha: ready.base_commit!, mr: { host: 'github', number: 1, url: 'https://example.invalid/1' } } };
    const again = await atCommit(committing);
    const recovered = await asRunner(at.dir, () => recoveryCommitEffect(at.jobs, unlocked, recovering, worktree, { parent: ready.base_commit!, mrText: input.mrText, reviewedTree }, again));
    assert.deepEqual([recovered, (await checkpointIn(at.dir)).delivered_commit?.oid], [{ kind: 'ready' }, git(worktree, 'rev-parse', 'HEAD').trim()]);
    // Its proof gone: held, nothing committed.
    const attempts = Object.fromEntries(Object.entries(committing.attempts).map(([id, { design_proof: _proof, ...record }]) => [id, record]));
    await atCommit({ ...committing, attempts });
    const unproved = /^Iteration 1 has no usable design proof: no design review of it completed\. /;
    await refusedCommit(unproved);
    // The job itself picked up by sf serve with these attempts, where its review sent it on to a Commit not begun.
    const pickedUp = async ({ [commitId]: _begun, ...reviewed }: typeof attempts): Promise<Job> => {
      await stop(at.served);
      const review = Object.entries(reviewed).find(([, each]) => each.stepId === 'design_review')![0];
      const decision = { source: { ...positionOf(checkpoint), stepId: 'design_review', attempt: review }, findings: checkpoint.results.design_review!.findings, iterationDelta: 0, kind: 'advance', to: 'commit', rule: { kind: 'sequential' } };
      const applied = checkpoint.decisions.applied.filter((id) => id !== `result:${commitId}`);
      await atCommit({ ...committing, attempts: reviewed, position: { ...committing.position, attempt: null }, decisions: { ...checkpoint.decisions, applied, last: { ...checkpoint.decisions.last!, id: `result:${review}`, decision } } });
      await at.jobs.write(preparing);
      at.served = await serve(at.env);
      return at.settled();
    };
    // It is held at that Commit: only Restart and Abort, nothing committed or pushed.
    await pickedUp(attempts);
    const held = await assertHeld(at, unproved);
    const stopped = await checkpointIn(at.dir);
    assert.deepEqual([git(worktree, 'rev-parse', 'HEAD', held.branch).trim().split('\n'), proofs(stopped), stepAttempts(stopped, 'commit').length, stopped.delivered_commit, held.workflow_superseded], [[ready.base_commit, ready.base_commit], [], 1, undefined, undefined]);
    // The claim gone: a snapshot of no policy, or none, with the Task's copies written again without its flags, exempts nothing.
    await atCommit(committing);
    const copies = ['review-task.md', 'task.md'].map((name) => join(at.dir, name));
    for (const copy of copies) {
      assert.match(await readFile(copy, 'utf8'), /plan_flags/);
      await writeFile(copy, task('P-13', 'Prove it'));
    }
    for (const snapshot of [await policyFree(at.dir), undefined]) {
      const file = join(at.dir, 'workflow.snapshot.json');
      await (snapshot === undefined ? rm(file) : writeFile(file, snapshot, { mode: 0o600 }));
      await refusedCommit(/^Iteration 1 has no usable design proof: the run's workflow records cannot be read\. /);
      // The job picked up there stops at its recovery stop, before any Commit.
      const lost = await pickedUp(committing.attempts);
      assert.deepEqual([lost.state, lost.error?.code, lost.prepared_commit, git(worktree, 'rev-parse', 'HEAD').trim()], ['needs_human', 'workflow_recovery_invalid', null, ready.base_commit]);
    }
    // Every record of the claim gone, the Task's copies too: still no exemption.
    for (const record of [path, ...copies]) await rm(record);
    await refusedCommit(/^Iteration 1 has no usable design proof: the run's workflow records cannot be read\. /);
  } finally {
    await stop(at.served);
  }
});

test('claims without a principle to judge keep their routes: no fact, no proof, no binding, no review, the stock edges as they were', async () => {
  const claims: [string, Parameters<typeof claim>[3]][] = [['overlay', { lines: [] }], ['stock', { lines: [], overlay: null }]];
  for (const [name, options] of claims) {
    const at = await claim(`proof-none-${name}`, 'P-11', [], options);
    try {
      const job = await at.settled();
      assert.deepEqual([job.state, job.error], ['ready_for_human_review', undefined], name);
      const { workflow } = (await readVerifiedSnapshot(at.dir))!.payload;
      assert.deepEqual((workflow.transitions ?? []).filter((edge) => STOCK_EDGES.some((stock) => stock.id === edge.id)), STOCK_EDGES, name);
      assert.doesNotMatch(await readFile(join(at.dir, CHECKPOINT_FILE), 'utf8'), /design_proof|delivered_commit|design_review_due/);
      assert.deepEqual(Object.values((await checkpointIn(at.dir)).attempts).map((each) => each.stepId), ['implement', 'review_round', 'codex_gate', 'clean', 'mr_prep', 'tests', 'mr_text', 'evidence', 'commit']);
      assert.equal((await reviewLog(at.env).catch(() => [])).length, 0);
      const approved = await runCli(at.env, ['approve', 'app', 'P-11', '--commit', job.prepared_commit!]);
      assert.equal(approved.code, 0, approved.stderr);
    } finally {
      await stop(at.served);
    }
  }
});
});

// ---------- The claim's route check (designReviewHolds, DesignFreeze's routes) ----------

const CLASSIC_TEXT = await readFile(new URL('../../workflows/classic.yaml', import.meta.url), 'utf8');
type Loose = Record<string, unknown> & { children: Loose[] };
// The flow's root group or one of its nodes, for a test to change.
const nodeIn = (node: Loose, id: string): Loose | undefined => (node.id === id ? node : (node.children as Loose[] | undefined)?.map((child) => nodeIn(child, id)).find((found) => found !== undefined));
const stepOf = (flow: Template['flow'], id: string): Loose => {
  const found = nodeIn(flow as unknown as Loose, id);
  assert.ok(found !== undefined, id);
  return found;
};

test('the route check admits the stock flow with its Design review enabled and refuses every route that can deliver without it, naming the principle', () => {
  const edge = (from: string, status: string, to: string, more: object = {}) => ({ id: `extra_${from}_${status}`, from: { node: from, status }, to, cap: 1, ...more });
  const jump = (at: Template, transition: object): void => void (at.transitions as object[]).push(transition);
  const group = (at: Template): Loose => stepOf(at.flow, 'delivery');
  const on = (change: (at: Template) => void = () => undefined): Template => {
    const { workflow } = buildWorkflow('classic', CLASSIC_TEXT, { workspace: 'app', text: ENABLED });
    const copy = structuredClone(workflow) as unknown as Template;
    change(copy);
    return copy;
  };
  const design = (at: Template): Record<string, unknown> => stepOf(at.flow, 'design_review');
  const refusal = (workflow: Template, principles: Entry[]): string | undefined => {
    const bytes = Buffer.from(JSON.stringify({ payload: { workflow, design_principles: { version: 1, flags: [], principles, approval: null, prototype: null } } }));
    const freeze = new DesignFreeze({ workspace: 'app', ticket: 'R-1', history: new TicketHistory(join(temp, 'no-history')), planningDir: () => temp });
    try {
      assert.equal(freeze.routes(bytes), bytes, 'the bytes given back as they are');
      return undefined;
    } catch (error) {
      assert.equal((error as { code?: string }).code, 'invalid_content');
      return (error as Error).message;
    }
  };
  const refused = (id: string): string => `${id} needs an enabled design review on every delivery route.`;
  const admitted: [string, Template, Entry[]?][] = [
    ['the overlay', on()], ['the review of exactly the principles', on((at) => { design(at).principles = [REDESIGN, LEVER]; })],
    ['a review of the one unwaived principle', on((at) => { design(at).principles = [LEVER]; }), [waived(REDESIGN), asked(LEVER)]],
    ['no condition', on((at) => { delete design(at).when; })],
    ['another that never runs resuming the Implementer\'s session', on((at) => { group(at).children.splice(group(at).children.findIndex((step) => step.id === 'design_review'), 0, { ...design(at), id: 'other', session: { resume: 'implement' }, enabled: false } as unknown as Loose); })],
    ['no session named (fresh by default)', on((at) => { delete design(at).session; })],
    ['a jump over the review\'s own findings back to a fix', on((at) => jump(at, edge('design_review', 'findings', 'fix')))],
    ['its findings, its group\'s failure and the commit\'s failure leading on only while no review is due, which the claim rules out', on((at) => {
      for (const [from, status, to] of [['design_review', 'findings', 'commit'], ['delivery', 'needs_human', 'commit'], ['commit', 'fail', 'handover']] as const) jump(at, edge(from, status, to, { when: { fact: 'design_review_due', equals: false } }));
    })],
    ['nothing to judge', buildWorkflow('classic', CLASSIC_TEXT).workflow as unknown as Template, [waived(REDESIGN), { id: 'experience_first', waived: false, reason: null }]],
  ];
  for (const [name, workflow, principles = BOTH] of admitted) {
    assert.equal(refusal(workflow, principles), undefined, name);
  }
  const cases: [string, Template, string?][] = [
    ['disabled (the stock template)', buildWorkflow('classic', CLASSIC_TEXT).workflow as unknown as Template],
    ['missing', on((at) => { group(at).children = group(at).children.filter((step) => step.id !== 'design_review'); })],
    ['incomplete: only the other principle', on((at) => { design(at).principles = [REDESIGN]; }), LEVER],
    ['its action bound to another handler', on((at) => { (at.bindings.actions as Record<string, { handler: string }>).design_review!.handler = 'evidence'; })],
    ['its step on another action', on((at) => { design(at).action = 'evidence'; })],
    ['its step on another executor', on((at) => { design(at).executor = 'codex'; })],
    ['its executor rebound', on((at) => { (at.bindings.executors as Record<string, { handler: string }>).claude!.handler = 'codex'; })],
    ['its session resuming the Implementer\'s', buildWorkflow('classic', CLASSIC_TEXT, { workspace: 'app', text: RESUMING }).workflow as unknown as Template],
    ['another before it resuming that session', buildWorkflow('classic', CLASSIC_TEXT, { workspace: 'app', text: RESUMING_BESIDE }).workflow as unknown as Template],
    ['another before it that may be skipped resuming that session', on((at) => { group(at).children.splice(group(at).children.findIndex((step) => step.id === 'design_review'), 0, { ...design(at), id: 'other', session: { resume: 'implement' }, when: { fact: 'tests_configured', equals: true } } as unknown as Loose); })],
    ['another before it on another executor', on((at) => { group(at).children.splice(group(at).children.findIndex((step) => step.id === 'design_review'), 0, { ...design(at), id: 'other', executor: 'codex' } as unknown as Loose); })],
    ['skipped by a fact not resolved', on((at) => { design(at).when = { fact: 'tests_configured', equals: true }; })],
    ['skipped when due', on((at) => { design(at).when = { fact: 'design_review_due', equals: false }; })],
    ['inside a parallel join', on((at) => { group(at).kind = 'parallel'; })],
    ['jumped over from an earlier step', on((at) => jump(at, edge('review_round', 'pass', 'commit')))],
    ['jumped over from a condition that may hold', on((at) => jump(at, edge('mr_text', 'pass', 'commit', { when: { fact: 'e2e_configured', equals: true } })))],
    ['jumped over to the hand-over', on((at) => jump(at, edge('clean', 'fail', 'handover')))],
    ['its findings lead to the commit', on((at) => jump(at, edge('design_review', 'findings', 'commit')))],
    ['its findings lead to the commit while a review is due', on((at) => jump(at, edge('design_review', 'findings', 'commit', { when: { fact: 'design_review_due', equals: true } })))],
    ['its findings lead to the commit by a fact not resolved', on((at) => jump(at, edge('design_review', 'findings', 'commit', { when: { fact: 'e2e_configured', equals: true } })))],
    ['its findings lead to the commit unless a fact not resolved and one ruled out both hold', on((at) => jump(at, edge('design_review', 'findings', 'commit', { when: { not: { all: [{ fact: 'e2e_configured', equals: true }, { fact: 'design_review_due', equals: false }] } } })))],
    ['the commit\'s failure leads to the hand-over by a fact not resolved', on((at) => jump(at, edge('commit', 'fail', 'handover', { when: { fact: 'tests_configured', equals: true } })))],
    ['its failure leads to the commit',on((at) => jump(at, edge('design_review', 'fail', 'commit')))],
    ['its group\'s failure leads on', on((at) => jump(at, edge('delivery', 'needs_human', 'commit')))],
    ['a fix after the review goes on to the commit', on((at) => { jump(at, edge('design_review', 'findings', 'fix')); jump(at, edge('fix', 'pass', 'commit')); })],
    ['past the commit to the hand-over', on((at) => jump(at, edge('design_review', 'pass', 'handover')))],
    ['the commit\'s failure leads to the hand-over', on((at) => jump(at, edge('commit', 'fail', 'handover')))],
    ['the commit conditional before the hand-over', on((at) => { stepOf(at.flow, 'commit').when = { fact: 'tests_configured', equals: true }; })],
    ['no delivery step left, the review disabled too', on((at) => { design(at).enabled = false; stepOf(at.flow, 'commit').when = { fact: 'design_review_due', equals: false }; stepOf(at.flow, 'handover').enabled = false; })],
    ['no delivery step left after the review', on((at) => { stepOf(at.flow, 'commit').enabled = false; stepOf(at.flow, 'handover').enabled = false; })],
    ['the commit disabled before the hand-over',on((at) => { stepOf(at.flow, 'commit').enabled = false; })],
  ];
  for (const [name, workflow, id = REDESIGN] of cases) {
    assert.equal(refusal(workflow, BOTH), refused(id), name);
  }
  // Where the review runs: only the gates after the MR text start one. Placed where another step's gate would have to, it is refused, also
  // beside the stock review in its place, whose gate the job would never reach.
  const placed = (after: string, more = '', change: (at: Template) => void = () => undefined): Template => {
    const { workflow } = buildWorkflow('classic', CLASSIC_TEXT, { workspace: 'app', text: `${reviewAfter(after)}${more}` });
    const copy = structuredClone(workflow) as unknown as Template;
    change(copy);
    return copy;
  };
  const beside = 'steps:\n  design_review: {enabled: true}\n';
  const required = (at: Template): void => void delete stepOf(at.flow, 'dashboard_screenshots').when; // the screenshots required of every run
  for (const after of ['clean', 'simplify', 'dashboard_screenshots','commit', 'handover']) {
    for (const more of ['', beside]) {
      for (const change of [undefined, required]) {
        assert.equal(refusal(placed(after, more, change), BOTH), refused(REDESIGN), `after ${after}${more === '' ? '' : ', beside the stock one'}${change === undefined ? '' : ', the screenshots required'}`);
      }
    }
    assert.equal(refusal(placed(after), [waived(REDESIGN), waived(LEVER)]), undefined);
  }
  const triaged = 'bindings:\n  decisions:\n    comments: { category_handler: last_review_comments, mode: human, rule_version: v1, actions: { select_comments: select_comments, dismiss_comments: dismiss_comments } }\n';
  for (const after of ['mr_text', 'last_review', 'evidence', 'last_review_triage']) {
    for (const change of [undefined, required]) {
      assert.equal(refusal(placed(after, '', change), BOTH), undefined, after);
    }
    // A dismissal of the last review's comments goes on to the commit alone.
    assert.equal(refusal(placed(after, triaged), BOTH), after === 'last_review_triage' ? refused(REDESIGN) : undefined, `${after}, the comments the user's to answer`);
  }
  for (const [name, change] of [
    ['a step of another kind between the MR text and the review', (at) => void group(at).children.splice(-1, 0, { id: 'again', executor: 'command', action: 'tests', command: 'tests' } as unknown as Loose)],
    ['the MR text conditional', (at) => { stepOf(at.flow, 'mr_text').when = { fact: 'tests_configured', equals: true }; }],
    ['the review leads back to the MR text', (at) => jump(at, edge('evidence', 'fail', 'mr_text'))],
    ['a jump from Clean to the review', (at) => jump(at, edge('clean', 'fail', 'design_review'))],
  ] as [string, (at: Template) => void][]) {
    assert.equal(refusal(name.startsWith('the review leads') ? placed('mr_text', '', change) : on(change), BOTH), refused(REDESIGN), name);
  }
  const facts = new Map([['review_enabled', true]]);
  const floor = (workflow: Template): unknown => {
    const { gaps, eligible } = validateQualityFloor(workflow, facts, false);
    return [gaps.map((gap) => gap.floor), eligible];
  };
  assert.deepEqual(floor(placed('clean')), floor(on()));
  // A push past the commit is a delivery like the hand-over.
  const push = on((at) => {
    (at.bindings.actions as Record<string, unknown>).push = { executor: 'builtin', handler: 'push' };
    (at.flow as unknown as { children: object[] }).children.push({ id: 'push', executor: 'builtin', action: 'push' });
  });
  assert.equal(refusal(push, BOTH), undefined);
  jump(push, edge('design_review', 'pass', 'push'));
  assert.equal(refusal(push, BOTH), refused(REDESIGN));
  // Two reviews that split the principles hold neither together.
  const split = on((at) => {
    design(at).principles = [REDESIGN];
    group(at).children.push({ ...design(at), id: 'design_review_lever', principles: [LEVER] } as unknown as Loose);
  });
  assert.equal(refusal(split, BOTH), refused(REDESIGN));
});

test('the abort of a rebase that moves only its own branch never writes that branch: the worktree goes back onto it at what it holds by then, also when the abort was cut off or the branch is gone; any other rebase is aborted as before', async () => {
  const root = await realpath(await mkdtemp(join(temp, 'abort-')));
  const repo = join(root, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  for (const [key, value] of [['user.name', 't'], ['user.email', 't@example.invalid'], ['commit.gpgSign', 'false'], ['rebase.abbreviateCommands', 'true']] as const) git(repo, 'config', key, value);
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'base');
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  await writeFile(join(repo, 'a.txt'), 'mine\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', 'mine');
  const head = git(repo, 'rev-parse', 'HEAD').trim();
  const clash = git(repo, 'commit-tree', await treeWith(repo, base, 'a.txt', 'theirs\n'), '-p', base, '-m', 'clash').trim();
  const byHand = git(repo, 'commit-tree', await treeWith(repo, head, 'b.txt', 'b\n'), '-p', head, '-m', 'by hand').trim();
  const another = git(repo, 'commit-tree', await treeWith(repo, head, 'c.txt', 'c\n'), '-p', head, '-m', 'by hand too').trim();
  const tip = (): string => git(repo, 'for-each-ref', '--format=%(objectname)', 'refs/heads/main').trim();
  const put = (): void => void git(repo, 'update-ref', 'refs/heads/main', byHand);
  // An abort that ended: on the branch at commit, each of its files in the worktree with its content and no other, nothing of the rebase or its pick left.
  const at = async (commit: string, why: string): Promise<void> => {
    assert.deepEqual([tip(), git(repo, 'symbolic-ref', 'HEAD').trim(), git(repo, 'status', '--porcelain'), await rebaseInProgress(repo)], [commit, 'refs/heads/main', '', false], why);
    const files = git(repo, 'ls-tree', '-r', '--name-only', commit).trim().split('\n');
    assert.deepEqual((await readdir(repo)).filter((name) => name !== '.git').sort(), files, why);
    for (const file of files) assert.equal(await readFile(join(repo, file), 'utf8'), git(repo, 'show', `${commit}:${file}`), `${why}: ${file}`);
    for (const name of ['CHERRY_PICK_HEAD', 'MERGE_MSG', 'AUTO_MERGE']) assert.equal(await exists(join(repo, '.git', name)), false, `${why}: ${name}`);
  };
  const stopped = async (own: boolean): Promise<void> => {
    git(repo, 'checkout', '-q', '-f', 'main');
    git(repo, 'reset', '-q', '--hard', head);
    assert.deepEqual(await rebaseOnto(repo, clash, undefined, own ? ownCommits(root, repo, 'main', head).rebase() : undefined), { kind: 'conflict', files: ['a.txt'] });
  };
  await stopped(true);
  assert.equal(await abortRebase(repo), true);
  await at(head, 'not moved');
  assert.equal(await abortRebase(repo), false);
  await stopped(true);
  put();
  assert.equal(await abortRebase(repo), true);
  await at(byHand, 'moved during the conflict');
  await stopped(true);
  git(repo, 'update-ref', '-d', 'refs/heads/main');
  await abortRebase(repo);
  await at(head, 'gone');

  // The abort's Git, with the branch moved by hand right before one of its commands, or failing there, the first times it runs.
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const [bin, armed] = [join(root, 'bin'), join(root, 'armed')];
  await mkdir(bin);
  const path = process.env.PATH;
  const before = async (command: string, does: string, times = 1): Promise<void> => {
    await writeFile(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *' ${command} '*) n=$(cat '${armed}'); if [ "$n" -gt 0 ]; then echo $((n - 1)) > '${armed}'; ${does}; fi;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
    await writeFile(armed, String(times));
  };
  const left = async (): Promise<string> => (await readFile(armed, 'utf8')).trim();
  // From either commit made by hand to the other one.
  const moves = `if [ "$('${real}' rev-parse refs/heads/main)" = ${byHand} ]; then to=${another}; else to=${byHand}; fi; '${real}' update-ref refs/heads/main $to`;
  try {
    process.env.PATH = `${bin}:${path}`;
    for (const command of ['update-ref --no-deref', 'reset -q --hard', 'symbolic-ref -m', 'rebase --quit']) {
      // Not right before --quit: the abort has read the branch for the last time by then, and a branch moved from there on is moved under a worktree that is on it.
      if (command !== 'rebase --quit') {
        for (const [times, ends] of [[1, byHand], [2, another], [4, another]] as const) {
          await stopped(true);
          await before(command, moves, times);
          assert.equal(await abortRebase(repo), true);
          assert.equal(await left(), '0');
          await at(ends, `moved ${times} times right before ${command}`);
        }
        // Moved every time: the abort gives up with the rebase in progress and the branch as it was moved last; the next one ends.
        await stopped(true);
        await before(command, moves, 5);
        await assert.rejects(abortRebase(repo), /refs\/heads\/main kept changing while its rebase was aborted, so the rebase is still in progress/);
        assert.deepEqual([await left(), tip(), await rebaseInProgress(repo)], ['0', byHand, true]);
        assert.equal(await abortRebase(repo), true);
        await at(byHand, `given up, moved right before ${command}`);
      }
      // Cut off there, and the branch moved until the next abort.
      await stopped(true);
      await before(command, 'exit 1');
      await assert.rejects(abortRebase(repo), /failed/);
      assert.deepEqual([await left(), await rebaseInProgress(repo)], ['0', true]);
      put();
      assert.equal(await abortRebase(repo), true);
      await at(byHand, `cut off at ${command}`);
    }
  } finally {
    process.env.PATH = path;
  }
  // One without the factory's exec (a job that needs no proof): back at the commit it began at.
  await stopped(false);
  put();
  assert.equal(await abortRebase(repo), true);
  await at(head, 'another rebase');
});

test('a rebase that moves only its own branch never begins over an uncommitted change of a tracked file, also with rebase.autoStash: the edit, the branch and HEAD stay; any other rebase follows the setting', async () => {
  const root = await realpath(await mkdtemp(join(temp, 'autostash-')));
  const repo = join(root, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  for (const [key, value] of [['user.name', 't'], ['user.email', 't@example.invalid'], ['commit.gpgSign', 'false'], ['rebase.autoStash', 'true']] as const) git(repo, 'config', key, value);
  await writeFile(join(repo, 'a.txt'), 'base\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', 'base');
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  const target = git(repo, 'commit-tree', await treeWith(repo, base, 'b.txt', 'b\n'), '-p', base, '-m', 'upstream').trim();
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'mine');
  const head = git(repo, 'rev-parse', 'HEAD').trim();
  await writeFile(join(repo, 'a.txt'), 'edited\n');
  const state = async (): Promise<unknown[]> => [git(repo, 'for-each-ref'), git(repo, 'symbolic-ref', 'HEAD').trim(), git(repo, 'rev-parse', 'HEAD').trim(), git(repo, 'reflog'), git(repo, 'status', '--porcelain'), await readFile(join(repo, 'a.txt'), 'utf8'), await rebaseInProgress(repo)];
  const before = await state();
  assert.deepEqual(before.slice(1, 3).concat(before.slice(4)), ['refs/heads/main', head, ' M a.txt\n', 'edited\n', false]);
  const refused = await rebaseOnto(repo, target, undefined, ownCommits(root, repo, 'main', head).rebase());
  assert.ok(refused.kind === 'failed' && refused.failure.code === 'mr_rebase_failed', JSON.stringify(refused));
  assert.match(refused.failure.message, /^git rebase failed: .*unstaged changes/s);
  assert.deepEqual([await state(), await exists(join(root, 'own-commits'))], [before, false]);
  assert.deepEqual(await rebaseOnto(repo, target), { kind: 'ready' });
  assert.deepEqual([git(repo, 'rev-parse', 'HEAD^').trim(), await readFile(join(repo, 'a.txt'), 'utf8'), git(repo, 'status', '--porcelain')], [target, 'edited\n', ' M a.txt\n']);
});

test('a rebase that moves only its own branch leaves another branch at the same commit where it is, also with rebase.updateRefs: a clean one, one continued after a conflict and one aborted; any other rebase follows the setting', async () => {
  const root = await realpath(await mkdtemp(join(temp, 'update-refs-')));
  const repo = join(root, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  for (const [key, value] of [['user.name', 't'], ['user.email', 't@example.invalid'], ['commit.gpgSign', 'false'], ['rebase.updateRefs', 'true']] as const) git(repo, 'config', key, value);
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'base');
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  await writeFile(join(repo, 'a.txt'), 'mine\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', 'mine');
  const head = git(repo, 'rev-parse', 'HEAD').trim();
  const target = git(repo, 'commit-tree', await treeWith(repo, base, 'b.txt', 'b\n'), '-p', base, '-m', 'upstream').trim();
  const clash = git(repo, 'commit-tree', await treeWith(repo, base, 'a.txt', 'theirs\n'), '-p', base, '-m', 'clash').trim();
  git(repo, 'branch', 'kept', head);
  const own = (): ReturnType<typeof rebaseOnto> => rebaseOnto(repo, clash, undefined, ownCommits(root, repo, 'main', head).rebase());
  const refs = (): string[] => ['HEAD^', 'refs/heads/kept'].map((name) => git(repo, 'rev-parse', name).trim());

  assert.deepEqual(await rebaseOnto(repo, target, undefined, ownCommits(root, repo, 'main', head).rebase()), { kind: 'ready' });
  assert.deepEqual(refs(), [target, head], 'clean');
  git(repo, 'reset', '-q', '--hard', head);
  assert.deepEqual(await own(), { kind: 'conflict', files: ['a.txt'] });
  await writeFile(join(repo, 'a.txt'), 'both\n');
  assert.equal(await continueRebase(repo, { files: ['a.txt'], targetCommit: clash, save: async () => assert.fail('not saved') }), undefined);
  assert.deepEqual(refs(), [clash, head], 'continued');
  git(repo, 'reset', '-q', '--hard', head);
  assert.deepEqual(await own(), { kind: 'conflict', files: ['a.txt'] });
  assert.equal(await abortRebase(repo), true);
  assert.deepEqual(refs(), [base, head], 'aborted');

  assert.deepEqual(await rebaseOnto(repo, target), { kind: 'ready' });
  assert.deepEqual(refs(), [target, git(repo, 'rev-parse', 'refs/heads/main').trim()], 'another rebase');
});

test('designReviewPrompt names only what it asks and cites the ticket\'s Task', () => {
  const prompt = designReviewPrompt({ ticket: 'T-1', iteration: 3 }, [REDESIGN], { diff: Buffer.from('+x\n'), report: 'R\n', task: 'T\n' });
  assert.ok(prompt.startsWith('Design review of ticket T-1, iteration 3:'));
  assert.ok(prompt.includes('<task_file path=".software-factory/T-1.md">\nT\n</task_file>') && prompt.includes('<report>\nR\n</report>') && prompt.endsWith('<patch>\n+x\n</patch>'));
  assert.ok(!prompt.includes(LEVER));
});
