// The Design review (src/execution/workflow-principle-review.ts) on Core's ports: a workflow job at
// its Design review's attempt, a real Git worktree, the iteration's Report, metadata and Implementer
// record as JobStore holds them, the guarded launch through the fake bubblewrap and the fake Claude
// Code. What is asked and skipped, what the session is given, how each principle's judgment is
// published and read back under its attempt, every end without a judgment, and the sandbox's hold.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Config } from '../src/config.js';
import { heldError } from '../src/execution/agent-holds.js';
import { Core } from '../src/execution/core.js';
import { commitEffect, openAttempt, ownCommits, recoveryCommitEffect } from '../src/execution/delivery-effects.js';
import { deliveryRefusal, provedMove, rebindCommit } from '../src/execution/workflow-design-proof.js';
import { checkpointStore, type WorkflowPorts } from '../src/execution/workflow-dispatch-recovery.js';
import {
  designReviewPrompt, DESIGN_REVIEW_TIMEOUT_MS, MAX_DESIGN_INPUT_BYTES, NO_JUDGMENT, NO_REPORT_TEXT, PRINCIPLE_MEANING, type PrincipleReviewEnd, runPrincipleReview,
} from '../src/execution/workflow-principle-review.js';
import { worktreeTree } from '../src/guard.js';
import { type ImplementerResult, recordImplementerResult } from '../src/implementer-results.js';
import { type IterationMeta, type Job, JobStore } from '../src/jobs.js';
import { abortRebase, commitAndRebase, continueRebase, rebaseInProgress, rebaseOnto } from '../src/mr.js';
import { saveRegistry, type Workspace } from '../src/registry.js';
import { type BoundRef, deliveryResultRef, readBoundResult, writeResultAt } from '../src/review-result-store.js';
import type { ReviewResult } from '../src/review-results.js';
import { DASHBOARD_TOKEN_FILE } from '../src/secrets.js';
import { canonicalStop, DESIGN_HOLD_REFUSAL, STOPS } from '../src/stops.js';
import { lockPath } from '../src/runner.js';
import { writeTask } from '../src/task-file.js';
import { positionOf } from '../src/workflow-checkpoint.js';
import { CHECKPOINT_FILE, type DesignProofV1, parseCheckpoint, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { STOCK_EDGES } from '../src/workflow-graph.js';
import { TicketHistory } from '../src/ticket-history.js';
import { DesignFreeze, type DesignPrinciples } from '../src/workflow-principles.js';
import { validateQualityFloor } from '../src/workflow-quality.js';
import type { Template } from '../src/workflow-schema.js';
import { readVerifiedSnapshot, workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { buildWorkflow } from '../src/workflow.js';
import { call, codexScript, type Env, FAKE, fakeBwrapBin, fakeCodex, git, newEnv, newRepo, reviewLog, reviewScript, runCli, script, serve, type Served, stop, task, temp, useFakeBwrap } from './support/harness.js';
import { act } from './support/dashboard-client.js';
import { startFakeForge } from './support/fake-forge.js';
import { mrText, mrTurn } from './support/handoff.js';
import { asRunner } from './support/triage-world.js';

const STARTED = '2026-12-12T10:00:00.000Z';
const REDESIGN = 'redesign_from_first_principles';
const LEVER = 'build_the_lever';
const TOKEN = 'd'.repeat(64);

type Entry = DesignPrinciples['principles'][number];
const asked = (id: Entry['id']): Entry => ({ id, waived: false, reason: null });
const waived = (id: Entry['id']): Entry => ({ id, waived: true, reason: 'A one-line change.' });
const BOTH = [asked(REDESIGN), asked(LEVER)];

const pass = (rationale: string, paths = ['src/a.ts']) => ({ verdict: 'pass', rationale, paths });
const finding = (rationale: string, paths = ['src/a.ts']) => ({ verdict: 'findings', rationale, paths });
const GOOD = { [REDESIGN]: pass('src/a.ts follows the problem.'), [LEVER]: pass('src/a.ts repeats nothing.') };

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

// ---------- The delivery's design proof, end to end over IPC (src/execution/workflow-design-proof.ts) ----------

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);
async function until(what: string, condition: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!(await condition())) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await sleep(50);
  }
}
const ENABLED = 'schema_version: 1\nextends: classic\nsteps:\n  design_review: {enabled: true}\n';
// The only review, right after this step.
const reviewAfter = (step: string): string => `schema_version: 1\nextends: classic\ninsert_after:\n  - after: ${step}\n    step: {id: placed_design, executor: claude, action: design_review}\n`;
const RESUMING = 'schema_version: 1\nextends: classic\nsteps:\n  design_review: {enabled: true, session: {resume: implement}}\n';
// The stock review in its place, after one right behind the MR text that would resume the Implementer's session.
const RESUMING_BESIDE = `${reviewAfter('mr_text').replace('action: design_review}', 'action: design_review, session: {resume: implement}}')}steps:\n  design_review: {enabled: true}\n`;
const CLEAN_GATE = { output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } };
const PASSED = { output: GOOD };
const HELD = { output: { ...GOOD, [LEVER]: finding('src/a.ts is copied by hand') } };
const SETTLED = ['ready_for_human_review', 'handed_over', 'needs_human', 'failed'];
const checkpointIn = async (dir: string): Promise<WorkflowCheckpointV1> => JSON.parse(await readFile(join(dir, CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
const stepAttempts = (checkpoint: WorkflowCheckpointV1, step: string): string[] => Object.values(checkpoint.attempts).filter((each) => each.stepId === step).map((each) => each.disposition);
const proofs = (checkpoint: WorkflowCheckpointV1): DesignProofV1[] => Object.values(checkpoint.attempts).flatMap((each) => each.design_proof ?? []);

// The job's snapshot without its design policy, its digest right for what it holds: valid, but not the run's.
async function policyFree(dir: string): Promise<string> {
  const { payload } = JSON.parse(await readFile(join(dir, 'workflow.snapshot.json'), 'utf8')) as { payload: WorkflowSnapshotV1 };
  const { design_principles: _policy, ...free } = payload;
  return JSON.stringify({ digest: workflowSnapshotDigest(free as WorkflowSnapshotV1), payload: free });
}

interface Claim { env: Env; repo: string; origin: string; jobs: JobStore; dir: string; served: Served; ticket: string; job: () => Promise<Job>; settled: (iteration?: number) => Promise<Job>; restart: () => Promise<void> }

// A workflow claim of a Task with these front-matter lines, on the overlay given, in a repository with
// an origin: its first turn writes src/a.ts (paused at its start with hold, until go-1), its MR text
// turns and its Design reviews follow the scripts.
async function claim(name: string, ticket: string, reviews: unknown[], options: { lines?: string[]; overlay?: string | null; turns?: unknown[]; hold?: boolean; handoff?: boolean; gates?: number | object[]; hooks?: Record<string, string>; auth?: string; engine?: 'workflow' | 'classic'; first?: Record<string, unknown>; part?: boolean; lastReview?: boolean; extra?: Record<string, string> } = {}): Promise<Claim> {
  const env = await newEnv(name, { ...options.extra, SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'auto', SF_CODEX: fakeCodex, SF_CLAUDE_REVIEW: 'ticket', ...(options.handoff === true ? { SF_HANDOFF: 'checkout' } : {}) });
  await mkdir(env.config, { recursive: true });
  if (options.auth !== undefined) await writeFile(join(env.config, 'auth.env'), options.auth, { mode: 0o600 });
  const repo = await newRepo(env, `${name}-repo`, true);
  const skill = join(env.home, 'team-review');
  if (options.lastReview === true) {
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, 'SKILL.md'), '---\nname: team-review\ndescription: How the team reads a change.\n---\n# Team review\n\nRead every changed line.\n');
  }
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed', ...(options.handoff === true ? { handoff: 'checkout' } : {}), ...(options.lastReview === true ? { last_review_skill: skill } : {}) } } }, env.config);
  if (options.engine !== 'classic') {
    const engines = join(env.state, 'workspace-engines');
    await mkdir(engines, { recursive: true, mode: 0o700 });
    const history = [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }];
    await writeFile(join(engines, 'app.json'), JSON.stringify({ schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1, history }), { mode: 0o600 });
  }
  if (options.overlay !== null) {
    await mkdir(join(env.config, 'workflows'), { recursive: true });
    await writeFile(join(env.config, 'workflows', 'app.yaml'), options.overlay ?? ENABLED);
  }
  for (const [hook, text] of Object.entries(options.hooks ?? {})) {
    await mkdir(join(env.config, 'hooks'), { recursive: true, mode: 0o700 });
    await writeFile(join(env.config, 'hooks', `${hook}.sh`), text, { mode: 0o700 });
  }
  const jobs = new JobStore(env.state);
  const lines = options.lines ?? ['plan_flags: [redesign, nontrivial]'];
  if (options.part === true) {
    // A part on Q-1, whose job is ready with its one commit (part1.txt); Q-9 is another job, for a second pass of the moves.
    git(repo, 'checkout', '-q', '-b', 'Q-1-part', 'main');
    await writeFile(join(repo, 'part1.txt'), 'part one\n');
    git(repo, 'add', 'part1.txt');
    git(repo, 'commit', '-q', '-m', 'feat(Q-1): Part one');
    git(repo, 'checkout', '-q', 'main');
    const at = new Date().toISOString();
    for (const [part, state] of [['Q-1', 'ready_for_human_review'], ['Q-9', 'pushed']] as const) {
      await jobs.write({
        workspace: 'app', ticket: part, branch: 'Q-1-part', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: git(repo, 'rev-parse', 'main').trim(), target_commit: null, worktree: null,
        prepared_commit: git(repo, 'rev-parse', 'Q-1-part').trim(), mr_attempts: 1, mr_conflict_turn: false, state, iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, created_at: at, updated_at: at, mr: null,
      });
    }
    lines.push('builds_on: Q-1');
  }
  await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, ticket, task(ticket, 'Prove it').replace('---\n', `---\n${lines.map((line) => `${line}\n`).join('')}`), jobs);
  await script(env, [{ write: { 'src/a.ts': 'export const a = 1;\n', ...options.first }, ...(options.hold === true ? { startFile: 'started-1', waitFile: 'go-1' } : {}), text: '# Report\n\nDone.' }, ...(options.turns ?? [mrTurn(ticket)])]);
  await codexScript(env, Array.isArray(options.gates) ? options.gates : Array.from({ length: options.gates ?? 1 }, () => CLEAN_GATE));
  await reviewScript(env, reviews);
  const dir = jobs.dir('app', ticket);
  const job = async (): Promise<Job> => (await jobs.read('app', ticket))!;
  const at: Claim = {
    env, repo, origin: join(temp, `${name}-repo-origin.git`), jobs, dir, ticket, job, served: await serve(env),
    settled: async (iteration) => {
      await until(`${ticket} to settle`, async () => {
        const now = await jobs.read('app', ticket);
        return now !== undefined && SETTLED.includes(now.state) && (iteration === undefined || now.iteration === iteration);
      });
      await until('its runner to end', async () => !(await exists(lockPath(dir))));
      return job();
    },
    restart: async () => {
      await stop(at.served);
      at.served = await serve(env);
    },
  };
  await call(at.served, 'start', { workspace: 'app', ticket });
  return at;
}

const HOLD_COMMANDS = (ticket: string): string[][] => [['say', 'app', ticket, 'go', 'on'], ['say', 'app', ticket, 'Go on.'], ['retry', 'app', ticket], ['accept', 'app', ticket], ['handover', 'app', ticket], ['approve', 'app', ticket], ['approve', 'app', ticket, '--as-is'], ['mr', 'create', 'app', ticket]];

// The delivery's hold: its code, what its reason says, only Restart and Abort offered, every other
// command refused with nothing changed, nothing committed for the user and nothing on origin.
async function assertHeld(at: Claim, reason: RegExp): Promise<Job> {
  const job = await at.job();
  assert.deepEqual([job.state, job.error?.code, job.prepared_commit], ['needs_human', 'design_proof_required', null], JSON.stringify(job.error));
  assert.match(job.error!.message, reason);
  assert.match(job.error!.message, /Restart or abort the job\.$/);
  assert.deepEqual(STOPS.design_proof_required.actions.map((action) => action.label), ['Restart…', 'Abort…']);
  for (const args of HOLD_COMMANDS(at.ticket)) {
    const refused = await runCli(at.env, args);
    assert.equal(refused.code, 1, `${args.join(' ')}: ${refused.stdout}`);
  }
  assert.deepEqual(await at.job(), job);
  assert.equal(git(at.origin, 'branch', '--list', job.branch).trim(), '');
  return job;
}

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
    // And one whose only review runs where MR preparation starts none: right after Clean, or between the dashboard's screenshots and the MR text.
    // And one whose review would resume the Implementer's session, which its launch refuses once the work has run, also beside one that is fresh.
    for (const text of ['schema_version: 1\nextends: classic\n', idle, reviewAfter('clean'), reviewAfter('dashboard_screenshots'), RESUMING, RESUMING_BESIDE]) {
      await writeFile(overlay, text);
      for (const args of [['restart', 'app', 'P-2'], ['start', 'app', 'P-20']]) {
        const unrouted = await runCli(at.env, args);
        assert.equal(unrouted.code, 1);
        assert.match(unrouted.stderr, /redesign_from_first_principles needs an enabled design review on every delivery route\./);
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
    assert.deepEqual([proofs(checkpoint).map((proof) => proof.outcome), checkpoint.delivered_commit, held.workflow_superseded], [['pass'], undefined, 'delivery']);
    // The rebased commit stays on the branch, on the target, and the worktree is as the rebase left it.
    const worktree = held.worktree!;
    assert.deepEqual([git(worktree, 'rev-parse', 'HEAD^').trim(), git(worktree, 'status', '--porcelain'), await readFile(join(worktree, 'other.txt'), 'utf8')], [git(at.origin, 'rev-parse', 'main').trim(), '', 'more\n']);
    await restartsOver(at);
  } finally {
    await stop(at.served);
  }
});

// At the hold with a commit of the factory's own on the branch: one more by hand refuses the Restart
// and changes nothing, so does the factory's amended by hand; without them the Restart delivers.
async function restartsOver(at: Claim): Promise<void> {
  const held = await at.job();
  const worktree = held.worktree!;
  const own = git(worktree, 'rev-parse', 'HEAD').trim();
  assert.deepEqual([(await checkpointIn(at.dir)).branch_tip, own === held.base_commit], [own, false]);
  for (const args of [['--allow-empty', '-m', 'by hand'], ['--amend', '-m', 'by hand']]) {
    git(worktree, 'commit', '-q', ...args);
    const refused = await runCli(at.env, ['restart', 'app', at.ticket]);
    assert.equal(refused.code, 1, refused.stdout);
    assert.match(refused.stderr, /has \d+ commit\(s\) beyond the base/);
    assert.deepEqual(await at.job(), held);
    git(worktree, 'reset', '-q', '--soft', own);
  }
  const restarted = await runCli(at.env, ['restart', 'app', at.ticket]);
  assert.equal(restarted.code, 0, restarted.stderr);
  await until('the new run', async () => (await at.job()).created_at !== held.created_at);
  const again = await at.settled();
  assert.deepEqual([again.state, again.error, (await checkpointIn(at.dir)).delivered_commit?.oid], ['ready_for_human_review', undefined, again.prepared_commit]);
}
const AGAIN = (ticket: string): unknown[] => [{ write: { 'src/a.ts': 'export const a = 9;\n' }, text: '# Report\n\nDone.' }, mrTurn(ticket)];

// The part's base merged on origin with these files (part1.txt as the part had it), and said so: the
// part is moved onto it.
async function landBase(at: Claim, files: Record<string, string>): Promise<void> {
  for (const [file, text] of Object.entries({ 'part1.txt': 'part one\n', ...files })) await upstream(at, file, text);
  await at.jobs.write({ ...(await at.jobs.read('app', 'Q-1'))!, state: 'pushed' });
  await sayMerged(at, 'Q-1');
}
async function sayMerged(at: Claim, ticket: string): Promise<void> {
  const done = await runCli(at.env, ['handed-done', 'app', ticket, '--merged']);
  assert.equal(done.code, 0, done.stderr);
}

test('a move onto the base takes the proof along only from the proved commit to its own of the same tree: one amended by hand is not moved, bound or delivered', async () => {
  const at = await claim('proof-move', 'P-18', [PASSED], { part: true });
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
    await until('the move', async () => (await at.job()).workflow_superseded === 'move');
    const moved = await at.settled();
    assert.deepEqual([moved.state, moved.error, moved.builds_on_commit, moved.base_commit], ['ready_for_human_review', undefined, null, git(at.origin, 'rev-parse', 'main').trim()]);
    assert.notEqual(moved.prepared_commit, ready.prepared_commit);
    assert.equal(git(at.repo, 'rev-parse', 'refs/heads/kept').trim(), ready.prepared_commit);
    assert.deepEqual([(await checkpointIn(at.dir)).delivered_commit?.oid, (await checkpointIn(at.dir)).branch_tip], [moved.prepared_commit, undefined]);
    const approved = await runCli(at.env, ['approve', 'app', 'P-18', '--commit', moved.prepared_commit!]);
    assert.equal(approved.code, 0, approved.stderr);
    assert.equal(git(at.origin, 'rev-parse', moved.branch).trim(), moved.prepared_commit);
  } finally {
    await stop(at.served);
  }
});

test('a move onto a base with more changes holds the delivery: its commit is not of the tree the review passed, and a Restart delivers', async () => {
  const at = await claim('proof-move-tree', 'P-19', [PASSED, PASSED], { part: true, turns: [mrTurn('P-19'), ...AGAIN('P-19')], gates: 2 });
  try {
    const ready = await at.settled();
    await landBase(at, { 'other.txt': 'more\n' });
    await until('the hold', async () => (await at.job()).state === 'needs_human');
    await at.settled();
    await assertHeld(at, /^The move onto the base changed the tree the design review of iteration 1 passed\. /);
    assert.equal((await checkpointIn(at.dir)).delivered_commit?.oid, ready.prepared_commit);
    await restartsOver(at);
  } finally {
    await stop(at.served);
  }
});

test('a conflict of a move resolved is an iteration the classic fallback never had judged: its commit is held, and a Restart delivers', async () => {
  const at = await claim('proof-move-conflict', 'P-21', [PASSED, PASSED], { part: true, turns: [mrTurn('P-21'), { write: { 'src/a.ts': 'export const a = 5;\n' }, text: '# Report\n\nKept both.' }, mrTurn('P-21'), ...AGAIN('P-21')], gates: 3 });
  try {
    await at.settled();
    await landBase(at, { 'src/a.ts': 'export const a = 4;\n' });
    await until('the hold', async () => (await at.job()).state === 'needs_human');
    await at.settled(2);
    await assertHeld(at, /^Iteration 2 has no usable design proof: no design review of it completed\. /);
    await restartsOver(at);
  } finally {
    await stop(at.served);
  }
});

// A conflict at Commit resolved by the Implementer: iteration 2, made by a rebase turn. killed: the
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
  assert.equal((JSON.parse(await readFile(join(at.dir, made.path), 'utf8')) as ImplementerResult).implementer.kind, 'rebase');
  return at;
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
      await restartsOver(at);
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

// A preload of the sf processes with this module text, which may use the node:fs functions imported here,
// Core, WorkflowCheckpointStore and die(): the process killed as by a crash, once across the test's processes.
async function preload(text: string): Promise<{ env: Record<string, string>; died: () => Promise<boolean> }> {
  const dir = await mkdtemp(join(temp, 'preload-'));
  const mark = join(dir, 'died');
  const from = (path: string): string => JSON.stringify(new URL(path, import.meta.url).href);
  await writeFile(join(dir, 'preload.mjs'), `import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Core } from ${from('../src/execution/core.js')};
import { WorkflowCheckpointStore } from ${from('../src/workflow-checkpoint.js')};
const dead = () => existsSync(${JSON.stringify(mark)});
const die = () => {
  if (!dead()) {
    writeFileSync(${JSON.stringify(mark)}, '');
    process.kill(process.pid, 'SIGKILL');
  }
};
${text}`);
  return { env: { NODE_OPTIONS: `--import=${join(dir, 'preload.mjs')}` }, died: () => exists(mark) };
}

// A preload that replaces the ticket's published findings with a well-formed pass of the same attempt
// as soon as the operation lock they were published under is let go; killed: the runner dies right then,
// before it binds them, and replaces nothing afterwards.
function swapsFindings(name: string, ticket: string, killed = false): ReturnType<typeof preload> {
  const dir = JSON.stringify(join(temp, name, 'state', 'jobs', 'app', ticket, 'iterations', '001'));
  return preload(`const locked = Core.prototype.locked;
Core.prototype.locked = async function (...args) {
  const done = await locked.apply(this, args);
  for (const each of existsSync(${dir}) && !dead() ? readdirSync(${dir}).filter((entry) => /^design-review\\.result-.*Z-[0-9a-f]{8}\\.json$/.test(entry)) : []) {
    const result = JSON.parse(readFileSync(${dir} + '/' + each, 'utf8'));
    if (result.status === 'findings') {
      writeFileSync(${dir} + '/' + each, JSON.stringify({ ...result, status: 'pass', findings: result.findings.map((row) => ({ ...row, severity: 'advice' })) }, null, 2) + '\\n');
      ${killed ? 'die();' : ''}
    }
  }
  return done;
};
`);
}

for (const hooked of [false, true]) {
  test(`findings replaced by a pass of the same attempt before the gate binds them are unavailable proof${hooked ? ', with an after hook too' : ''}`, async () => {
    const name = `proof-swapped-${hooked}`;
    const hook = '#!/bin/sh\ncat > /dev/null\necho \'{"schema_version":1,"findings":[]}\'\n';
    const at = await claim(name, 'P-23', [HELD], {
      extra: (await swapsFindings(name, 'P-23')).env,
      ...(hooked ? { hooks: { quiet: hook }, overlay: `schema_version: 1\nextends: classic\nbindings:\n  hooks:\n    quiet: {script: quiet, sha256: ${createHash('sha256').update(hook).digest('hex')}, timeout_ms: 5000}\nsteps:\n  design_review:\n    enabled: true\n    hooks: {after: [quiet]}\n` } : {}),
    });
    try {
      await at.settled();
      await assertHeld(at, /^The design review of iteration 1 gave no usable proof\. /);
      const checkpoint = await checkpointIn(at.dir);
      const [proof] = proofs(checkpoint);
      const bytes = await readFile(join(at.dir, proof!.result!.path), 'utf8');
      assert.equal((JSON.parse(bytes) as ReviewResult).status, 'pass', 'the publication was replaced');
      assert.notEqual(proof!.result!.sha256, createHash('sha256').update(bytes).digest('hex'), 'the reviewer\'s own publication stays bound');
      assert.deepEqual([proof!.outcome, stepAttempts(checkpoint, 'design_review'), stepAttempts(checkpoint, 'commit'), (await reviewLog(at.env)).length], ['unavailable', ['completed'], [], 1]);
    } finally {
      await stop(at.served);
    }
  });
}

test('findings replaced by a pass of the same attempt, the runner killed before it bound them, are never credited: the pickup has the change judged again', async () => {
  const swap = await swapsFindings('proof-swapped-killed', 'P-28', true);
  const at = await claim('proof-swapped-killed', 'P-28', [HELD, HELD], { extra: swap.env });
  try {
    await until('the runner to die', swap.died);
    const cut = await checkpointIn(at.dir);
    const attempt = cut.position.attempt!;
    const left = JSON.parse(await readFile(join(at.dir, 'iterations', '001', `design-review.result-${attempt}.json`), 'utf8')) as ReviewResult;
    assert.deepEqual([left.status, left.attempt, cut.attempts[attempt]!.disposition, cut.attempts[attempt]!.resultRef], ['pass', attempt, 'active', undefined], 'a pass is at the attempt\'s path, unbound');
    await at.restart();
    await at.settled();
    await assertHeld(at, /^The design review of iteration 1 has findings: /);
    const checkpoint = await checkpointIn(at.dir);
    assert.deepEqual([stepAttempts(checkpoint, 'design_review'), proofs(checkpoint).map((proof) => proof.outcome), stepAttempts(checkpoint, 'commit'), (await reviewLog(at.env)).length], [['interrupted', 'completed'], ['findings'], [], 2]);
  } finally {
    await stop(at.served);
  }
});

// The checkout changed while the reviewer runs, its files as they were: [what, the change, its branch].
for (const [index, [what, change, branch]] of ([
  ['another branch with a commit of the same tree', (cwd: string) => void (git(cwd, 'checkout', '-q', '-b', 'mine'), git(cwd, 'add', '-A'), git(cwd, 'commit', '-q', '-m', 'by hand')), 'mine'],
  ['another branch at the same commit', (cwd: string) => void git(cwd, 'checkout', '-q', '-b', 'mine'), 'mine'],
  ['a commit of the same tree on the job\'s branch', (cwd: string) => void (git(cwd, 'add', '-A'), git(cwd, 'commit', '-q', '-m', 'by hand')), undefined],
] as [string, (cwd: string) => void, string | undefined][]).entries()) test(`${what}, made while the reviewer runs, holds the delivery with the checkout left as it is`, async () => {
  const at = await claim(`proof-checkout-${index}`, 'P-29', [{ ...PASSED, startFile: 'review-started', waitFile: 'review-go' }]);
  try {
    await until('the design review to start', async () => exists(join(at.env.home, 'review-started')));
    const { worktree, branch: own, base_commit: base } = await at.job();
    change(worktree!);
    const state = async (): Promise<unknown[]> => [...['HEAD', `refs/heads/${own}`].map((ref) => git(worktree!, 'rev-parse', ref)), git(worktree!, 'symbolic-ref', 'HEAD').trim(), git(worktree!, 'status', '--porcelain'), await worktreeTree(worktree!, base!)];
    const before = await state();
    assert.equal(before[2], `refs/heads/${branch ?? own}`);
    await writeFile(join(at.env.home, 'review-go'), '');
    await at.settled();
    await assertHeld(at, new RegExp(`^The worktree is not on ${own} at a commit the factory left there, so nothing was committed or changed\\. `));
    assert.deepEqual(await state(), before);
    const checkpoint = await checkpointIn(at.dir);
    assert.deepEqual([proofs(checkpoint).map((proof) => proof.outcome), checkpoint.delivered_commit, checkpoint.branch_tip], [['pass'], undefined, undefined]);
  } finally {
    await stop(at.served);
  }
});

// How the factory's commit is amended by hand after a crash: not at all, with a message of its own, or
// with everything a commit says of itself kept but its author.
const AMENDS: [string, string[] | undefined][] = [['', undefined], ['with another message', ['-m', 'by hand']], ['with the same message, tree and parent, by another author', ['--no-edit', '--author=By Hand <hand@example.invalid>']]];
for (const rebased of [false, true]) for (const [index, [how, amend]] of AMENDS.entries()) test(`a runner killed right after its commit${rebased ? ' was rebased onto the target' : ''}, before it was bound: a Retry ${amend === undefined ? `knows it as the factory's and ${rebased ? 'holds its other tree, and a Restart delivers' : 'delivers'}` : `refuses the commit amended by hand ${how}, and leaves it`}`, async () => {
  const mark = join(await mkdtemp(join(temp, 'cut-')), 'fired');
  const at = await claim(`proof-cut-commit-${rebased}-${index}`, 'P-30', [PASSED, PASSED], {
    hold: true, turns: [mrTurn('P-30'), mrTurn('P-30'), ...AGAIN('P-30')], gates: 2,
    extra: { NODE_OPTIONS: `--import=${new URL('./support/fault.js', import.meta.url).href}`, SF_TEST_FAULT: 'event:base_preparation', SF_TEST_FAULT_MARK: mark, SF_TEST_FAULT_MODE: 'kill' },
  });
  try {
    await until('the first turn', async () => exists(join(at.env.home, 'started-1')));
    if (rebased) await upstream(at, 'other.txt', 'more\n');
    await writeFile(join(at.env.home, 'go-1'), '');
    await until('the runner to die', () => exists(mark));
    await at.restart();
    const cut = await at.settled();
    const worktree = cut.worktree!;
    const { delivered_commit: delivered, branch_tip: tip } = await checkpointIn(at.dir);
    assert.deepEqual([cut.state, cut.error?.code, git(worktree, 'rev-parse', 'HEAD^').trim(), delivered, tip], ['needs_human', 'mr_serve_restarted', rebased ? git(at.origin, 'rev-parse', 'main').trim() : cut.base_commit, undefined, undefined]);
    const shape = (): string => git(worktree, 'show', '-s', '--format=%P %T %B', 'HEAD');
    const [made, before] = [git(worktree, 'rev-parse', 'HEAD').trim(), shape()];
    if (amend !== undefined) git(worktree, 'commit', '-q', '--amend', ...amend);
    const head = git(worktree, 'rev-parse', 'HEAD').trim();
    assert.deepEqual([head === made, shape() === before], [amend === undefined, index !== 1]);
    const retried = await runCli(at.env, ['retry', 'app', 'P-30']);
    assert.equal(retried.code, 0, retried.stderr);
    const job = await at.settled();
    if (amend !== undefined) {
      await assertHeld(at, /^The worktree is not on .* at a commit the factory left there/);
      assert.deepEqual([git(worktree, 'rev-parse', 'HEAD').trim(), git(worktree, 'status', '--porcelain')], [head, '']);
      return;
    }
    if (rebased) {
      await assertHeld(at, /^The worktree is not the tree the design review of iteration 1 passed\. /); // it holds the target's changes too
      assert.equal(git(worktree, 'rev-parse', 'HEAD').trim(), made);
      await restartsOver(at);
      return;
    }
    assert.deepEqual([job.state, job.error, (await checkpointIn(at.dir)).delivered_commit?.oid], ['ready_for_human_review', undefined, job.prepared_commit]);
  } finally {
    await stop(at.served);
  }
});

// A commit of the user's on the job's branch at the hold: left where it is, of no name in the checkpoint
// (which may know one the factory left there before, last), and refused by a Restart.
async function assertUsersKept(at: Claim, held: Job, shape: string, last?: string): Promise<void> {
  const worktree = held.worktree!;
  const head = git(worktree, 'rev-parse', 'HEAD').trim();
  const kept = async (): Promise<unknown[]> => {
    const { delivered_commit: delivered, branch_tip: tip } = await checkpointIn(at.dir);
    return [git(worktree, 'rev-parse', 'HEAD').trim(), git(worktree, 'show', '-s', '--format=%an %s', 'HEAD').trim(), git(worktree, 'symbolic-ref', 'HEAD').trim(), git(worktree, 'status', '--porcelain'), delivered, tip];
  };
  assert.deepEqual(await kept(), [head, shape, `refs/heads/${held.branch}`, '', undefined, last]);
  assert.equal((await readFile(join(at.dir, 'own-commits'), 'utf8')).includes(head), false);
  const refused = await runCli(at.env, ['restart', 'app', at.ticket]);
  assert.equal(refused.code, 1, refused.stdout);
  assert.match(refused.stderr, /has \d+ commit\(s\) beyond the base/);
  assert.deepEqual(await kept(), [head, shape, `refs/heads/${held.branch}`, '', undefined, last]);
}

test('the staged change committed by hand while the factory signs its own commit: the branch is not moved, and the user\'s commit is left there and never known as the factory\'s', async () => {
  const at = await claim('proof-race-sign', 'P-35', [PASSED], { hold: true });
  try {
    await until('the first turn', async () => exists(join(at.env.home, 'started-1')));
    const gpg = join(at.env.home, 'gpg');
    const mark = join(at.env.home, 'signed');
    await writeFile(gpg, `#!/bin/sh\ncat > /dev/null\nif [ ! -e '${mark}' ]; then\n  touch '${mark}'\n  unset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE\n  git -c user.name=Hand -c user.email=hand@example.invalid -c commit.gpgSign=false commit -q -m 'by hand' >&2\nfi\necho "[GNUPG:] SIG_CREATED D" >&2\necho "-----BEGIN PGP SIGNATURE-----"\necho "-----END PGP SIGNATURE-----"\n`, { mode: 0o755 });
    git(at.repo, 'config', 'gpg.program', gpg);
    git(at.repo, 'config', 'commit.gpgSign', 'true');
    await writeFile(join(at.env.home, 'go-1'), '');
    await at.settled();
    const held = await assertHeld(at, /^The branch .* does not hold the commit the factory made of iteration 1, so the commit there was left as it is\. /);
    assert.equal((await readFile(join(at.dir, 'own-commits'), 'utf8')).trim().split('\n').length, 1, 'the factory\'s own was made, and recorded');
    await assertUsersKept(at, held, 'Hand by hand');
  } finally {
    await stop(at.served);
  }
});

// The sf processes' Git with something done by hand in the ticket's worktree, once armed, right before the
// first command whose arguments contain at, one on a temporary index left out: byHand is shell text, $GIT
// the real Git; a failure of it fails that command.
async function byHandAt(name: string, ticket: string, at: string, byHand: string): Promise<{ env: Record<string, string>; arm: () => Promise<void>; done: () => Promise<boolean> }> {
  const bin = await mkdtemp(join(temp, 'by-hand-'));
  const [armed, done] = [join(bin, 'armed'), join(bin, 'done')];
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  await writeFile(join(bin, 'git'), `#!/bin/sh
GIT='${real} -c user.name=Hand -c user.email=hand@example.invalid -c commit.gpgSign=false'
case " $* " in *'${at}'*)
  if [ -z "$GIT_INDEX_FILE" ] && mv '${armed}' '${done}' 2>/dev/null; then
    ( set -e; cd '${join(temp, name, 'state', 'worktrees', 'app', ticket)}'; unset GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_AUTHOR_DATE; ${byHand} ) >&2 || { echo 'failed by hand' >&2; exit 1; }
  fi;;
esac
exec '${real}' "$@"
`, { mode: 0o755 });
  return { env: { PATH: `${bin}:${fakeBwrapBin}:${process.env.PATH ?? ''}` }, arm: () => writeFile(armed, ''), done: () => exists(done) };
}
// The sf processes' Git with something done by hand in the factory's next rebase, once armed: between its pick (or the
// continue after its conflict) and the rebase's own --exec, before anything reads the commit. By default that commit
// amended, its tree the same; byHand is shell text, $GIT the real Git.
const PICKED_AMENDS = '$GIT commit -q --amend --reset-author -m "by hand"';
// A commit put on the branch being rebased, which the worktree is off by then, over the one it holds.
const PICKED_ADVANCES = 'ref=$(cat "$($GIT rev-parse --git-path rebase-merge/head-name)") && $GIT update-ref "$ref" "$($GIT commit-tree "$ref^{tree}" -p "$ref" -m "by hand")"';
async function handAtPick(byHand = PICKED_AMENDS): Promise<{ env: Record<string, string>; arm: () => Promise<void>; done: () => Promise<boolean> }> {
  const bin = await mkdtemp(join(temp, 'picked-'));
  const [armed, done, hand] = [join(bin, 'armed'), join(bin, 'done'), join(bin, 'hand.sh')];
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  await writeFile(hand, `unset GIT_REFLOG_ACTION\nGIT='${real} -c user.name=Hand -c user.email=hand@example.invalid -c commit.gpgSign=false'\n${byHand} && touch '${done}'\n`);
  await writeFile(join(bin, 'git'), `#!/bin/sh
case " $* " in *' rebase '*' --exec '*)
  if [ -e '${armed}' ]; then
    n=$#; before=
    while [ "$n" -gt 0 ]; do
      arg=$1; shift
      [ "$before" != --exec ] || arg="sh '${hand}'; $arg"
      before=$arg; set -- "$@" "$arg"; n=$((n - 1))
    done
  fi;;
esac
exec '${real}' "$@"
`, { mode: 0o755 });
  return { env: { PATH: `${bin}:${fakeBwrapBin}:${process.env.PATH ?? ''}` }, arm: () => writeFile(armed, ''), done: () => exists(done) };
}
const HAND_AMENDS = '$GIT commit -q --amend --reset-author -m "by hand"';

for (const conflict of [false, true]) test(`the commit a rebase ${conflict ? 'made of a resolved conflict' : 'just picked'}, amended by hand before the factory recorded it, is never known as the factory's: it stays the branch's tip, and nothing is delivered`, async () => {
  const hand = await handAtPick();
  const at = await claim(`proof-race-pick-${conflict}`, 'P-44', [PASSED, PASSED], {
    hold: true, extra: hand.env, gates: 2, ...(conflict ? { first: { 'README.md': 'hello world\n' }, turns: [mrTurn('P-44'), { write: { 'README.md': 'both\n' }, text: '# Report\n\nKept both.' }, mrTurn('P-44')] } : {}),
  });
  try {
    await until('the first turn', async () => exists(join(at.env.home, 'started-1')));
    await upstream(at, conflict ? 'README.md' : 'other.txt', 'more\n');
    await hand.arm();
    await writeFile(join(at.env.home, 'go-1'), '');
    await at.settled(conflict ? 2 : 1);
    assert.ok(await hand.done());
    const held = await assertHeld(at, conflict ? /^The worktree is not on .* at a commit the factory left there/ : /^The branch .* does not hold the commit the factory made of iteration 1/);
    const worktree = held.worktree!;
    const own = (await readFile(join(at.dir, 'own-commits'), 'utf8')).trim().split('\n');
    // The rebase's own commit is recorded, on the target and of the amended one's tree: made before it, and not at the branch.
    assert.deepEqual([own.length, git(worktree, 'rev-parse', `${own[1]}^{tree}`), git(worktree, 'rev-parse', `${own[1]}^`).trim()], [2, git(worktree, 'rev-parse', 'HEAD^{tree}'), git(at.origin, 'rev-parse', 'main').trim()]);
    await assertUsersKept(at, held, 'Hand by hand', conflict ? own[0] : undefined); // the commit the stopped rebase left there
  } finally {
    await stop(at.served);
  }
});

for (const conflict of [false, true]) test(`a commit put on the branch by hand while ${conflict ? 'a resolved conflict\'s continue' : 'the rebase'} has the worktree off it stays the branch's tip once that fails and is aborted, and nothing is delivered`, async () => {
  const hand = await handAtPick(PICKED_ADVANCES);
  const at = await claim(`proof-race-advanced-${conflict}`, 'P-49', [PASSED, PASSED], {
    hold: true, extra: hand.env, gates: 2, ...(conflict ? { first: { 'README.md': 'hello world\n' }, turns: [mrTurn('P-49'), { write: { 'README.md': 'both\n' }, text: '# Report\n\nKept both.' }, { write: { 'src/a.ts': 'export const a = 2;\n' }, text: '# Report\n\nWent on.' }, mrTurn('P-49')] } : {}),
  });
  try {
    await until('the first turn', async () => exists(join(at.env.home, 'started-1')));
    await upstream(at, conflict ? 'README.md' : 'other.txt', 'more\n');
    await hand.arm();
    await writeFile(join(at.env.home, 'go-1'), '');
    let job = await at.settled(1);
    assert.ok(await hand.done());
    const worktree = job.worktree!;
    const own = (await readFile(join(at.dir, 'own-commits'), 'utf8')).trim().split('\n');
    const head = git(worktree, 'rev-parse', 'HEAD').trim();
    // The rebase made its commit; the user's sits on the one the rebase began at, and the worktree is back on the branch there.
    const left = (): string[] => [git(worktree, 'symbolic-ref', 'HEAD').trim(), git(worktree, 'rev-parse', 'HEAD').trim(), git(worktree, 'rev-parse', 'HEAD^').trim(), git(worktree, 'status', '--porcelain')];
    assert.deepEqual([own.length, left()], [2, [`refs/heads/${job.branch}`, head, own[0], '']]);
    if (conflict) {
      assert.deepEqual([job.state, job.error?.code], ['needs_human', 'mr_conflict']);
      assert.match(job.error!.message, /the resolved files are saved in .*\. git rebase failed: .*The rebase was aborted\.$/s);
      await assertUsersKept(at, job, 'Hand by hand', own[0]); // the commit the stopped rebase left there
      // Told to go on, the job has its next iteration judged, and commits and resets nothing over it.
      const said = await runCli(at.env, ['say', 'app', 'P-49', 'Go on.']);
      assert.equal(said.code, 0, said.stderr);
      job = await at.settled(2);
    }
    const held = await assertHeld(at, conflict ? /^The worktree is not on .* at a commit the factory left there/ : /^The branch .* does not hold the commit the factory made of iteration 1/);
    assert.deepEqual(left(), [`refs/heads/${job.branch}`, head, own[0], conflict ? ' M src/a.ts\n' : '']);
    if (!conflict) await assertUsersKept(at, held, 'Hand by hand');
  } finally {
    await stop(at.served);
  }
});

test('the reviewed change committed by hand before the factory reads its tree is no parent of the factory\'s commit: it stays the branch\'s tip, and nothing is delivered', async () => {
  const hand = await byHandAt('proof-race-parent', 'P-39', ' write-tree ', '$GIT commit -q -m "by hand"');
  const at = await claim('proof-race-parent', 'P-39', [PASSED], { hold: true, extra: hand.env });
  try {
    await until('the first turn', async () => exists(join(at.env.home, 'started-1')));
    await hand.arm();
    await writeFile(join(at.env.home, 'go-1'), '');
    await at.settled();
    assert.ok(await hand.done());
    const held = await assertHeld(at, /^The branch .* does not hold the commit the factory made of iteration 1/);
    assert.equal(git(held.worktree!, 'rev-parse', 'HEAD^').trim(), held.base_commit);
    await assertUsersKept(at, held, 'Hand by hand');
  } finally {
    await stop(at.served);
  }
});

// The worktree switched to a branch of the user's, at the job's base: [when, the Git command, whether the job's branch holds the factory's commit then].
for (const [index, [when, command, kept]] of ([['before the factory makes its commit', ' commit-tree ', false], ['right before its branch moves', ' commit: the reviewed change ', true]] as const).entries()) {
  test(`a branch switch ${when} leaves the user's branch where it was, and nothing is delivered`, async () => {
    const hand = await byHandAt(`proof-race-switch-${index}`, 'P-40', command, '$GIT checkout -q -b mine');
    const at = await claim(`proof-race-switch-${index}`, 'P-40', [PASSED], { hold: true, extra: hand.env });
    try {
      await until('the first turn', async () => exists(join(at.env.home, 'started-1')));
      await hand.arm();
      await writeFile(join(at.env.home, 'go-1'), '');
      await at.settled();
      assert.ok(await hand.done());
      const held = await assertHeld(at, /^The branch .* does not hold the commit the factory made of iteration 1/);
      const worktree = held.worktree!;
      const [made] = (await readFile(join(at.dir, 'own-commits'), 'utf8')).trim().split('\n');
      const checkpoint = await checkpointIn(at.dir);
      assert.deepEqual([git(worktree, 'symbolic-ref', 'HEAD').trim(), git(worktree, 'rev-parse', 'mine').trim(), git(worktree, 'rev-parse', held.branch).trim(), await readFile(join(worktree, 'src', 'a.ts'), 'utf8'), checkpoint.delivered_commit, checkpoint.branch_tip],
        ['refs/heads/mine', held.base_commit, kept ? made : held.base_commit, 'export const a = 1;\n', undefined, kept ? made : undefined]);
    } finally {
      await stop(at.served);
    }
  });
}

// The worktree changed right before the branch of a commit that could not be bound goes back, once it was found as the factory left it: [what, the change, the branch it is on then, its status].
for (const [index, [what, byHand, branch, status]] of ([
  ['a file edited', 'echo "export const a = 77;" > src/a.ts', undefined, 'AM src/a.ts'],
  ['a file staged', 'echo mine > mine.txt; $GIT add mine.txt', undefined, 'A  mine.txt\nA  src/a.ts'],
  ['another branch', '$GIT checkout -q -b mine', 'mine', ''],
] as const).entries()) test(`${what} while a refused commit is taken back stays: only the job's branch moves`, async () => {
  const name = `proof-race-undo-${index}`;
  const hand = await byHandAt(name, 'P-46', ' reset: the refused commit ', byHand);
  const unbindable = await preload(`const { amend } = WorkflowCheckpointStore.prototype;
WorkflowCheckpointStore.prototype.amend = async function (apply) {
  const next = structuredClone(await this.load());
  apply(next);
  if (next.delivered_commit !== undefined) throw new Error('the checkpoint cannot be changed');
  return amend.call(this, apply);
};
`);
  const at = await claim(name, 'P-46', [PASSED], { hold: true, extra: { ...unbindable.env, ...hand.env } });
  try {
    await until('the first turn', async () => exists(join(at.env.home, 'started-1')));
    await hand.arm();
    await writeFile(join(at.env.home, 'go-1'), '');
    await at.settled();
    assert.ok(await hand.done());
    const held = await assertHeld(at, /^The commit of iteration 1 could not be recorded beside its design proof\. /);
    const worktree = held.worktree!;
    const [made] = (await readFile(join(at.dir, 'own-commits'), 'utf8')).trim().split('\n');
    assert.deepEqual([git(worktree, 'symbolic-ref', 'HEAD').trim(), git(worktree, 'rev-parse', held.branch).trim(), git(worktree, 'rev-parse', 'HEAD').trim(), git(worktree, 'status', '--porcelain').trim()],
      [`refs/heads/${branch ?? held.branch}`, held.base_commit, branch === undefined ? held.base_commit : made, status]);
    assert.equal(await readFile(join(worktree, 'src', 'a.ts'), 'utf8'), index === 0 ? 'export const a = 77;\n' : 'export const a = 1;\n');
  } finally {
    await stop(at.served);
  }
});

// ---------- The hand-over: the verified commit by its id, the branch moved only from it ----------

// The proved commit replaced on the job's branch by one made by hand of the same tree, in the hand-over: [when, the Git command it comes right before, whether the branch had moved by then].
const REPLACES = '$GIT update-ref refs/heads/P-45-prove-it "$($GIT commit-tree "HEAD^{tree}" -p "HEAD^" -m "by hand")"';
for (const [index, [when, command, byHand, moved]] of ([
  ['after the proof was checked, before the hand-over changes anything', ' switch -q --detach ', HAND_AMENDS, false],
  ['once the commit is in the checkout, before the branch moves', ' -m hand-over ', REPLACES, false],
  ['once the branch moved to the base', ' -- . ', REPLACES, true],
] as const).entries()) test(`a commit made by hand on the branch ${when}, is left there: the hand-over is ${moved ? 'interrupted, and its repair keeps it' : 'refused and the checkout given back'}`, async () => {
  const name = `proof-race-handover-${index}`;
  const hand = await byHandAt(name, 'P-45', command, byHand);
  const at = await claim(name, 'P-45', [PASSED], { extra: hand.env });
  try {
    const ready = await at.settled();
    assert.deepEqual([ready.state, ready.branch], ['ready_for_human_review', 'P-45-prove-it']);
    const checkout = async (): Promise<unknown[]> => [git(at.repo, 'symbolic-ref', 'HEAD').trim(), git(at.repo, 'rev-parse', 'HEAD').trim(), git(at.repo, 'status', '--porcelain', '--untracked-files=no'), await exists(join(at.repo, 'src', 'a.ts'))];
    const before = await checkout();
    await hand.arm();
    const handed = await runCli(at.env, ['handover', 'app', 'P-45']);
    assert.ok(await hand.done());
    assert.equal(handed.code, 1, handed.stdout);
    const tip = (): string => git(at.repo, 'rev-parse', `refs/heads/${ready.branch}`).trim();
    const left = tip();
    assert.deepEqual([left === ready.prepared_commit, git(at.repo, 'show', '-s', '--format=%an %s', left).trim(), git(at.repo, 'rev-parse', `${left}^{tree}`)], [false, 'Hand by hand', git(at.repo, 'rev-parse', `${ready.prepared_commit}^{tree}`)]);
    if (moved) {
      assert.match(handed.stderr, /the hand-over failed and could not be undone/);
      assert.deepEqual([(await at.job()).state, (await at.job()).error?.code], ['needs_human', 'handover_interrupted']);
      await at.restart();
      await until('the repair', async () => (await at.job()).handover === undefined);
      assert.deepEqual([(await at.job()).state, (await at.job()).error?.code, tip(), git(at.repo, 'rev-parse', 'refs/factory/P-45').trim()], ['needs_human', 'handover_interrupted', left, ready.prepared_commit]);
      return;
    }
    assert.match(handed.stderr, /does not hold [0-9a-f]{12}, the commit to hand over, any more/);
    const job = await at.job();
    assert.deepEqual([job.state, job.handover, job.prepared_commit, await checkout(), git(ready.worktree!, 'symbolic-ref', 'HEAD').trim(), git(ready.worktree!, 'status', '--porcelain')], ['ready_for_human_review', undefined, ready.prepared_commit, before, `refs/heads/${ready.branch}`, '']);
    assert.equal((await runCli(at.env, ['approve', 'app', 'P-45', '--as-is', '--commit', left])).code, 1);
    // The proved commit back on the branch is handed over.
    git(ready.worktree!, 'reset', '-q', '--soft', ready.prepared_commit!);
    const again = await runCli(at.env, ['handover', 'app', 'P-45']);
    assert.equal(again.code, 0, again.stderr);
    assert.deepEqual([(await at.job()).state, tip(), git(at.repo, 'symbolic-ref', 'HEAD').trim(), git(at.repo, 'status', '--porcelain', '--', 'src').trim()], ['handed_over', ready.base_commit, `refs/heads/${ready.branch}`, 'A  src/a.ts']);
  } finally {
    await stop(at.served);
  }
});

// The process killed in the hand-over right before a Git command: [where, that command].
for (const [index, [where, command]] of ([['the commit in the checkout on no branch', ' -m hand-over '], ['the branch at the base, the checkout on none', ' symbolic-ref -m '], ['the checkout on the branch at the base', ' -- . ']] as const).entries()) {
  test(`a hand-over killed with ${where} is undone at the next start, and handed over again`, async () => {
    const name = `proof-cut-handover-${index}`;
    const kill = await byHandAt(name, 'P-48', command, 'kill -9 "$PPID"; exit 1');
    const at = await claim(name, 'P-48', [PASSED], { extra: kill.env });
    try {
      const ready = await at.settled();
      const checkout = (): string[] => [git(at.repo, 'symbolic-ref', 'HEAD').trim(), git(at.repo, 'rev-parse', 'HEAD').trim(), git(at.repo, 'status', '--porcelain', '--untracked-files=no')];
      const before = checkout();
      await kill.arm();
      assert.notEqual((await runCli(at.env, ['handover', 'app', 'P-48'])).code, 0);
      await until('sf serve to die', async () => at.served.child.signalCode === 'SIGKILL');
      at.served = await serve(at.env);
      await until('the repair', async () => (await at.job()).handoff_skipped !== undefined);
      const job = await at.job();
      assert.deepEqual([job.state, job.handoff_skipped?.code, job.handover, git(at.repo, 'rev-parse', ready.branch).trim(), checkout(), git(ready.worktree!, 'symbolic-ref', 'HEAD').trim(), git(ready.worktree!, 'status', '--porcelain')],
        ['ready_for_human_review', 'handover_interrupted', undefined, ready.prepared_commit, before, `refs/heads/${ready.branch}`, '']);
      const again = await runCli(at.env, ['handover', 'app', 'P-48']);
      assert.equal(again.code, 0, again.stderr);
      assert.deepEqual([(await at.job()).state, git(at.repo, 'rev-parse', 'HEAD').trim()], ['handed_over', ready.base_commit]);
    } finally {
      await stop(at.served);
    }
  });
}

// ---------- Save and Reset of the MR text: the prepared commit's message rewritten ----------

for (const action of ['mr-save', 'mr-reset'] as const) test(`${action} takes the proof only to the exact commit it makes: one amended by hand meanwhile, its tree the same, stays and is never bound, also when the rewrite is taken back; one cut off by a crash is taken back at the next Save`, async () => {
  const name = `proof-${action}`;
  const files = await mkdtemp(join(temp, 'arms-'));
  const [unbindable, unwritable] = [join(files, 'unbindable'), join(files, 'unwritable')];
  const worktree = join(temp, name, 'state', 'worktrees', 'app', 'P-41');
  // While unbindable is there, its text (a shell command) is run in the worktree in place of the checkpoint's next change, which fails; while unwritable is, job.json's next write kills the process.
  const faults = await preload(`import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { JobStore } from ${JSON.stringify(new URL('../src/jobs.js', import.meta.url).href)};
const { amend } = WorkflowCheckpointStore.prototype;
WorkflowCheckpointStore.prototype.amend = async function (...args) {
  if (!existsSync(${JSON.stringify(unbindable)})) return amend.apply(this, args);
  const command = readFileSync(${JSON.stringify(unbindable)}, 'utf8');
  rmSync(${JSON.stringify(unbindable)});
  execFileSync('sh', ['-c', command], { cwd: ${JSON.stringify(worktree)} });
  throw new Error('the checkpoint cannot be changed');
};
const { write } = JobStore.prototype;
JobStore.prototype.write = async function (...args) {
  if (existsSync(${JSON.stringify(unwritable)})) die();
  return write.apply(this, args);
};
`);
  const signing = await byHandAt(name, 'P-41', ' commit-tree ', HAND_AMENDS);
  const at = await claim(name, 'P-41', [PASSED], { extra: { ...faults.env, ...signing.env } });
  try {
    const ready = await at.settled();
    assert.deepEqual([ready.state, ready.error], ['ready_for_human_review', undefined]);
    const { branch } = ready;
    const post = async (route: string, body: object): Promise<{ status: number; body: string }> => act(at.served.dashboard!, `api/jobs/app/P-41/${route}`, body);
    const body = mrText('').trim();
    const save = (title: string, more: object = {}): Promise<{ status: number; body: string }> => post('mr-save', { title: `feat(P-41): ${title}`, body, ...more });
    const tip = (): string => git(at.repo, 'rev-parse', `refs/heads/${branch}`).trim();
    const shown = (commit: string): string => git(at.repo, 'show', '-s', '--format=%an %s', commit).trim();
    const boundOid = async (): Promise<string | undefined> => (await checkpointIn(at.dir)).delivered_commit?.oid;
    const recorded = async (): Promise<string | undefined> => (await readFile(join(at.dir, 'own-commits'), 'utf8')).trim().split('\n').at(-1);

    // Saved: a commit of the same tree, parent and author with the new message, which the proof follows to.
    const first = await save('Saved once');
    assert.equal(first.status, 200, first.body);
    const job = await at.job();
    const prepared = job.prepared_commit!;
    const same = (commit: string): string => git(at.repo, 'show', '-s', '--format=%T %P %an %ae %ad', commit);
    assert.deepEqual([prepared === ready.prepared_commit, tip(), await boundOid(), await recorded(), same(prepared), shown(prepared), git(worktree, 'status', '--porcelain')], [false, prepared, prepared, prepared, same(ready.prepared_commit!), 'Test User feat(P-41): Saved once', '']);

    const change = (): Promise<{ status: number; body: string }> => (action === 'mr-save' ? save('Saved again') : post('mr-reset', {}));
    const text = await at.jobs.readMrText('app', 'P-41');
    // Refused with the job, its text and its binding as they were; the user's commit on the branch (users) or the prepared one.
    const unchanged = async (reply: { status: number; body: string }, users: boolean, why: RegExp): Promise<void> => {
      assert.notEqual(reply.status, 200);
      assert.match(reply.body, why);
      assert.deepEqual([await at.job(), await at.jobs.readMrText('app', 'P-41'), await boundOid()], [job, text, prepared]);
      if (!users) {
        assert.equal(tip(), prepared);
        return;
      }
      const head = tip();
      assert.deepEqual([head === prepared, shown(head), git(at.repo, 'rev-parse', `${head}^{tree}`), git(worktree, 'symbolic-ref', 'HEAD').trim(), git(worktree, 'status', '--porcelain')], [false, 'Hand by hand', git(at.repo, 'rev-parse', `${prepared}^{tree}`), `refs/heads/${branch}`, '']);
      for (const commit of [head, prepared]) {
        const approved = await runCli(at.env, ['approve', 'app', 'P-41', '--as-is', '--commit', commit]);
        assert.equal(approved.code, 1, approved.stdout);
      }
      assert.deepEqual([await at.job(), tip(), git(at.origin, 'branch', '--list', branch).trim()], [job, head, '']);
      git(worktree, 'reset', '-q', '--soft', prepared);
    };
    const amends = 'git -c user.name=Hand -c user.email=hand@example.invalid commit -q --amend --reset-author -m "by hand"';

    // Amended while the new commit is made: nothing moves.
    await signing.arm();
    await unchanged(await change(), true, /branch_changed/);
    assert.ok(await signing.done());
    // The binding fails: the rewrite is taken back; not where it was amended meanwhile.
    await writeFile(unbindable, 'true');
    await unchanged(await change(), false, /the checkpoint cannot be changed|internal/);
    await writeFile(unbindable, amends);
    await unchanged(await change(), true, /the checkpoint cannot be changed|internal/);
    // The process killed once the branch and the binding moved, before job.json: nothing is delivered then, and the next change starts from the prepared commit.
    await writeFile(unwritable, '');
    await change().then((reply) => assert.fail(reply.body), () => undefined);
    await until('sf serve to die', async () => at.served.child.signalCode === 'SIGKILL' && (await faults.died()));
    await rm(unwritable);
    const cut = tip();
    assert.deepEqual([cut === prepared, await boundOid(), (await at.job()).prepared_commit], [false, cut, prepared]);
    at.served = await serve(at.env);
    assert.equal((await runCli(at.env, ['approve', 'app', 'P-41', '--as-is', '--commit', cut])).code, 1);
    const again = await save('Saved after the crash');
    assert.equal(again.status, 200, again.body);
    const last = (await at.job()).prepared_commit!;
    assert.deepEqual([[prepared, cut].includes(last), tip(), await boundOid(), same(last)], [false, last, last, same(prepared)]);
    const approved = await runCli(at.env, ['approve', 'app', 'P-41', '--commit', last]);
    assert.equal(approved.code, 0, approved.stderr);
    assert.equal(git(at.origin, 'rev-parse', branch).trim(), last);
  } finally {
    await stop(at.served);
  }
});

// A Save that renames the branch, killed once the branch is renamed and before job.json: [what it changes, whether the commit is amended by hand after].
for (const [index, [what, message, amended]] of ([['the message and the name', true, false], ['the message and the name, then amended by hand', true, true], ['the name alone', false, false], ['the name alone, then amended by hand', false, true]] as const).entries()) {
  test(`a Save cut off by a crash after it changed ${what}: the next Save ${amended ? 'leaves the amended commit, and goes on once the factory\'s is back' : 'takes it back by its record and goes on'}; one on a prepared commit of another's, or whose proof cannot follow, changes nothing`, async () => {
    const name = `proof-save-renamed-${index}`;
    const files = await mkdtemp(join(temp, 'arms-'));
    const [idle, unwritable] = [join(files, 'idle'), join(files, 'unwritable')];
    // While idle is there, the checkpoint's next change is not made and nothing says so; while unwritable is, job.json's next write kills the process.
    const faults = await preload(`import { rmSync } from 'node:fs';
import { JobStore } from ${JSON.stringify(new URL('../src/jobs.js', import.meta.url).href)};
const { amend } = WorkflowCheckpointStore.prototype;
WorkflowCheckpointStore.prototype.amend = async function (...args) {
  if (!existsSync(${JSON.stringify(idle)})) return amend.apply(this, args);
  rmSync(${JSON.stringify(idle)});
  return this.load();
};
const { write } = JobStore.prototype;
JobStore.prototype.write = async function (...args) {
  if (existsSync(${JSON.stringify(unwritable)})) die();
  return write.apply(this, args);
};
`);
    const at = await claim(name, 'P-47', [PASSED], { extra: faults.env });
    try {
      const ready = await at.settled();
      assert.deepEqual([ready.state, ready.error], ['ready_for_human_review', undefined]);
      const [prepared, worktree, renamed] = [ready.prepared_commit!, ready.worktree!, 'P-47-renamed'];
      const text = (await at.jobs.readMrText('app', 'P-47'))!;
      const [title, body] = [text.split('\n')[0]!, text.split('\n').slice(2).join('\n').trim()];
      const save = (more: object = {}): Promise<{ status: number; body: string }> => act(at.served.dashboard!, 'api/jobs/app/P-47/mr-save', { title, body, ...more });
      const tip = (branch: string): string => git(at.repo, 'for-each-ref', '--format=%(objectname)', `refs/heads/${branch}`).trim();
      const boundOid = async (): Promise<string | undefined> => (await checkpointIn(at.dir)).delivered_commit?.oid;
      const state = async (): Promise<unknown[]> => [await at.job(), await at.jobs.readMrText('app', 'P-47'), tip(ready.branch), tip(renamed), await boundOid(), await exists(join(at.dir, 'mr-change.json'))];
      const before = await state();
      assert.deepEqual(before, [ready, text, prepared, '', prepared, false]);

      // job.json alone names a commit made by hand, of the same tree, parent and message: the genuine one stays bound and on the branch, also for the text as it is.
      git(worktree, 'commit', '-q', '--amend', '--no-edit', '--author=By Hand <hand@example.invalid>');
      const foreign = git(worktree, 'rev-parse', 'HEAD').trim();
      git(worktree, 'reset', '-q', '--soft', prepared);
      await at.jobs.write({ ...ready, prepared_commit: foreign });
      for (const more of [{}, { title: 'feat(P-47): Saved on it' }, { branch: renamed }]) {
        const drifted = await save(more);
        assert.notEqual(drifted.status, 200);
        assert.match(drifted.body, /is not the one made from the tree the design review of iteration 1 passed/);
        assert.deepEqual(await state(), [{ ...ready, prepared_commit: foreign }, ...before.slice(1)]);
      }
      await at.jobs.write(ready);
      // The review's publication is gone: refused before anything moves. The binding is not changed though nothing failed: taken back.
      const published = join(at.dir, proofs(await checkpointIn(at.dir))[0]!.result!.path);
      const bytes = await readFile(published);
      await rm(published);
      const unproved = await save({ title: 'feat(P-47): Saved without its proof' });
      assert.notEqual(unproved.status, 200);
      assert.match(unproved.body, /published result cannot be read back/);
      await writeFile(published, bytes, { mode: 0o600 });
      assert.deepEqual(await state(), before);
      await writeFile(idle, '');
      const unmoved = await save({ title: 'feat(P-47): Saved unbound' });
      assert.notEqual(unmoved.status, 200);
      assert.match(unmoved.body, /could not follow to the commit/);
      assert.deepEqual([await state(), await exists(idle)], [before, false]);

      // Killed after the rename.
      const change = { branch: renamed, ...(message ? { title: 'feat(P-47): Saved and renamed' } : {}) };
      await writeFile(unwritable, '');
      await save(change).then((reply) => assert.fail(reply.body), () => undefined);
      await until('sf serve to die', async () => at.served.child.signalCode === 'SIGKILL' && (await faults.died()));
      await rm(unwritable);
      const cut = tip(renamed);
      assert.deepEqual([await at.job(), tip(ready.branch), cut === prepared, await boundOid(), JSON.parse(await readFile(join(at.dir, 'mr-change.json'), 'utf8'))],
        [ready, '', !message, cut, { run: ready.created_at, branch: ready.branch, renamed, from: prepared, to: cut }]);
      at.served = await serve(at.env);
      if (amended) {
        git(worktree, 'commit', '-q', '--amend', '--no-edit', '--author=By Hand <hand@example.invalid>');
        const head = tip(renamed);
        // Refused as often as it is tried, whatever it asks for: the record stays, naming the rename still to be taken back.
        const kept = async (): Promise<unknown[]> => [await at.job(), tip(ready.branch), tip(renamed), git(worktree, 'rev-parse', 'HEAD').trim(), await boundOid(), await readFile(join(at.dir, 'mr-change.json'), 'utf8')];
        const left = await kept();
        assert.deepEqual(left.slice(0, 5), [ready, '', head, head, cut]);
        for (const more of [change, change, {}]) {
          const refused = await save(more);
          assert.notEqual(refused.status, 200);
          assert.match(refused.body, new RegExp(`branch_changed.* was renamed to ${renamed}, which holds ${head.slice(0, 12)} now, not ${cut.slice(0, 12)}; put ${renamed} back at ${cut.slice(0, 12)}`));
          assert.deepEqual(await kept(), left);
        }
        git(worktree, 'reset', '-q', '--soft', cut);
      }
      const again = await save(change);
      assert.equal(again.status, 200, again.body);
      const job = await at.job();
      const last = job.prepared_commit!;
      assert.deepEqual([job.branch, tip(ready.branch), tip(renamed), await boundOid(), last === prepared, await exists(join(at.dir, 'mr-change.json')), git(worktree, 'symbolic-ref', 'HEAD').trim(), git(worktree, 'status', '--porcelain')],
        [renamed, '', last, last, !message, false, `refs/heads/${renamed}`, '']);
      const approved = await runCli(at.env, ['approve', 'app', 'P-47', '--commit', last]);
      assert.equal(approved.code, 0, approved.stderr);
      assert.equal(git(at.origin, 'rev-parse', renamed).trim(), last);
    } finally {
      await stop(at.served);
    }
  });
}

for (const amended of [false, true]) test(`a Save whose rename fails ${amended ? 'leaves the commit amended by hand meanwhile, its tree the same, and binds the prepared one again' : 'takes the rewritten commit and its proof back'}`, async () => {
  const name = `proof-rename-${amended}`;
  const renaming = await byHandAt(name, 'P-42', ' branch -m ', `${amended ? `${HAND_AMENDS}; ` : ''}exit 1`);
  const at = await claim(name, 'P-42', [PASSED], { extra: renaming.env });
  try {
    const ready = await at.settled();
    await renaming.arm();
    const reply = await act(at.served.dashboard!, 'api/jobs/app/P-42/mr-save', { title: 'feat(P-42): Renamed', body: mrText('').trim(), branch: 'P-42-renamed' });
    assert.ok(await renaming.done());
    assert.match(reply.body, /branch_locked/);
    const head = git(ready.worktree!, 'rev-parse', 'HEAD').trim();
    assert.deepEqual([await at.job(), (await checkpointIn(at.dir)).delivered_commit?.oid, git(at.repo, 'rev-parse', ready.branch).trim(), git(ready.worktree!, 'show', '-s', '--format=%an %s').trim(), git(ready.worktree!, 'status', '--porcelain')],
      [ready, ready.prepared_commit, amended ? head : ready.prepared_commit, amended ? 'Hand by hand' : 'Test User feat(P-42): Hand it over', '']);
    const approved = await runCli(at.env, ['approve', 'app', 'P-42', '--as-is', '--commit', head]);
    assert.equal(approved.code, amended ? 1 : 0, approved.stderr);
  } finally {
    await stop(at.served);
  }
});

for (const message of [false, true]) test(`a Save whose rename takes along a commit amended by hand right before it, its tree the same, ${message ? 'the message changed too, ' : ''}is refused: the old name is back with that commit, the prepared one stays bound, and once it is back the Save goes on`, async () => {
  const name = `proof-renamed-amended-${message}`;
  const renaming = await byHandAt(name, 'P-50', ' branch -m ', HAND_AMENDS);
  const at = await claim(name, 'P-50', [PASSED], { extra: renaming.env });
  try {
    const ready = await at.settled();
    const [prepared, worktree, renamed] = [ready.prepared_commit!, ready.worktree!, 'P-50-renamed'];
    const text = (await at.jobs.readMrText('app', 'P-50'))!;
    const save = (): ReturnType<typeof act> => act(at.served.dashboard!, 'api/jobs/app/P-50/mr-save', { title: message ? 'feat(P-50): Renamed' : text.split('\n')[0]!, body: text.split('\n').slice(2).join('\n').trim(), branch: renamed });
    const tip = (branch: string): string => git(at.repo, 'for-each-ref', '--format=%(objectname)', `refs/heads/${branch}`).trim();
    await renaming.arm();
    const refused = await save();
    assert.ok(await renaming.done());
    assert.notEqual(refused.status, 200);
    assert.match(refused.body, new RegExp(`branch_changed.*Put the branch back at ${prepared.slice(0, 12)}, then save again`));
    const head = tip(ready.branch);
    assert.deepEqual([await at.job(), await at.jobs.readMrText('app', 'P-50'), tip(renamed), (await checkpointIn(at.dir)).delivered_commit?.oid, head === prepared, git(worktree, 'show', '-s', '--format=%an %s', head).trim(), git(worktree, 'symbolic-ref', 'HEAD').trim(), git(worktree, 'status', '--porcelain')],
      [ready, text, '', prepared, false, 'Hand by hand', `refs/heads/${ready.branch}`, '']);
    // Not while that commit is there: neither saved again nor pushed.
    assert.notEqual((await save()).status, 200);
    assert.equal((await runCli(at.env, ['approve', 'app', 'P-50', '--as-is', '--commit', head])).code, 1);
    assert.deepEqual([await at.job(), tip(ready.branch), tip(renamed)], [ready, head, '']);
    git(worktree, 'reset', '-q', '--soft', prepared);
    const again = await save();
    assert.equal(again.status, 200, again.body);
    const job = await at.job();
    const last = job.prepared_commit!;
    assert.deepEqual([job.branch, tip(ready.branch), tip(renamed), (await checkpointIn(at.dir)).delivered_commit?.oid, last === prepared, await exists(join(at.dir, 'mr-change.json'))], [renamed, '', last, last, !message, false]);
    const approved = await runCli(at.env, ['approve', 'app', 'P-50', '--commit', last]);
    assert.equal(approved.code, 0, approved.stderr);
  } finally {
    await stop(at.served);
  }
});

for (const rebased of [false, true]) test(`the factory's commit amended by hand, its tree the same, while its ${rebased ? 'rebase' : 'base'} is recorded is never bound, kept or taken back`, async () => {
  const amend = await preload(`import { execFileSync } from 'node:child_process';
import { JobStore } from ${JSON.stringify(new URL('../src/jobs.js', import.meta.url).href)};
const appendEvent = JobStore.prototype.appendEvent;
JobStore.prototype.appendEvent = async function (workspace, ticket, event, ...rest) {
  if (event?.type === 'base_preparation') {
    const { worktree } = await this.read(workspace, ticket);
    execFileSync('git', ['-c', 'user.name=Hand', '-c', 'user.email=hand@example.invalid', 'commit', '-q', '--amend', '--reset-author', '-m', 'by hand'], { cwd: worktree });
  }
  return appendEvent.call(this, workspace, ticket, event, ...rest);
};
`);
  const at = await claim(`proof-race-amend-${rebased}`, 'P-36', [PASSED], { hold: true, extra: amend.env });
  try {
    await until('the first turn', async () => exists(join(at.env.home, 'started-1')));
    if (rebased) await upstream(at, 'other.txt', 'more\n');
    await writeFile(join(at.env.home, 'go-1'), '');
    await at.settled();
    const held = await assertHeld(at, /^The branch .* does not hold the commit the factory made of iteration 1/);
    const recorded = (await readFile(join(at.dir, 'own-commits'), 'utf8')).trim().split('\n').at(-1)!;
    assert.equal(git(held.worktree!, 'rev-parse', `${recorded}^{tree}`), git(held.worktree!, 'rev-parse', 'HEAD^{tree}'), 'amended with its tree');
    await assertUsersKept(at, held, 'Hand by hand');
  } finally {
    await stop(at.served);
  }
});

test('a rebase that drops the change, already on the target beside others, leaves the target\'s own commit: held, and a Restart goes on', async () => {
  const at = await claim('proof-dropped', 'P-37', [PASSED, PASSED], { hold: true, turns: [mrTurn('P-37'), ...AGAIN('P-37')], gates: 2 });
  try {
    await until('the first turn', async () => exists(join(at.env.home, 'started-1')));
    await upstream(at, 'src/a.ts', 'export const a = 1;\n');
    await upstream(at, 'other.txt', 'more\n');
    await writeFile(join(at.env.home, 'go-1'), '');
    await at.settled();
    const held = await assertHeld(at, /^The rebase onto the target changed the tree the design review of iteration 1 passed\. /);
    const landed = git(at.origin, 'rev-parse', 'main').trim();
    assert.deepEqual([git(held.worktree!, 'rev-parse', 'HEAD').trim(), (await checkpointIn(at.dir)).branch_tip], [landed, landed]);
    const restarted = await runCli(at.env, ['restart', 'app', 'P-37']);
    assert.equal(restarted.code, 0, restarted.stderr);
    await until('the new run', async () => (await at.job()).created_at !== held.created_at);
    assert.equal((await at.settled()).state, 'ready_for_human_review');
  } finally {
    await stop(at.served);
  }
});

test('a move binds only the exact commit its rebase made: one amended by hand before the rebase is not moved, one amended after it, or before the rebase recorded it, is not bound, and one put on the branch during the rebase stays there', async () => {
  const at = await claim('proof-race-move', 'P-38', [PASSED], { part: true });
  try {
    const ready = await at.settled();
    const worktree = ready.worktree!;
    const target = git(worktree, 'commit-tree', `${ready.base_commit}^{tree}`, '-p', git(worktree, 'rev-parse', 'main').trim(), '-m', 'landed').trim();
    const byHand = (): void => void git(worktree, 'commit', '-q', '--amend', '--no-edit', '--author=By Hand <hand@example.invalid>');
    for (const when of ['before', 'during', 'under', 'after'] as const) {
      let left = '';
      const moved = await asRunner(at.dir, () => provedMove(at.jobs, ready, worktree, target, async (own) => {
        if (when === 'before') {
          byHand();
          left = git(worktree, 'rev-parse', 'HEAD').trim();
        }
        // During: between the pick and the recording of its commit. Under: a commit put on the branch then, which the rebase has the worktree off; it fails and is aborted.
        const hand = { during: 'git commit -q --amend --no-edit --author="By Hand <hand@example.invalid>"', under: PICKED_ADVANCES.replaceAll('$GIT', 'git') }[when as string];
        const done = await rebaseOnto(worktree, target, ready.base_commit!, hand === undefined ? own : { ...own!, exec: (to) => `${hand}; ${own!.exec(to)}` });
        assert.equal(done.kind, ['before', 'under'].includes(when) ? 'failed' : 'ready', when);
        if (when !== 'before') {
          if (when === 'after') byHand();
          left = git(worktree, 'rev-parse', 'HEAD').trim();
        }
        return done;
      }));
      assert.ok(moved.kind === 'failed' && moved.failure.code === 'design_proof_required', JSON.stringify(moved));
      assert.match(moved.failure.message, /does not hold the commit the factory made of iteration 1/);
      const checkpoint = await checkpointIn(at.dir);
      assert.deepEqual([git(worktree, 'rev-parse', 'HEAD').trim(), git(worktree, 'symbolic-ref', 'HEAD').trim(), git(worktree, 'status', '--porcelain'), checkpoint.delivered_commit?.oid, checkpoint.branch_tip], [left, `refs/heads/${ready.branch}`, '', ready.prepared_commit, undefined], when);
      assert.equal((await readFile(join(at.dir, 'own-commits'), 'utf8')).includes(left), false, when);
      git(worktree, 'reset', '-q', '--hard', ready.prepared_commit!);
    }
    const moved = await asRunner(at.dir, () => provedMove(at.jobs, ready, worktree, target, (own) => rebaseOnto(worktree, target, ready.base_commit!, own)));
    assert.deepEqual([moved, (await checkpointIn(at.dir)).delivered_commit?.oid, git(worktree, 'rev-parse', 'HEAD^').trim()], [{ kind: 'ready' }, git(worktree, 'rev-parse', 'HEAD').trim(), target]);
  } finally {
    await stop(at.served);
  }
});

test('a commit recorded before the branch moves onto it is what git commit makes: the index\'s tree, the identity, the message, and the signature commit.gpgSign asks for; one that cannot be recorded is not made', async () => {
  const root = await realpath(await mkdtemp(join(temp, 'own-\'quoted\'-')));
  const repo = join(root, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  const gpg = join(root, 'gpg');
  await writeFile(gpg, '#!/bin/sh\ncat > /dev/null\necho "[GNUPG:] SIG_CREATED D" >&2\necho "-----BEGIN PGP SIGNATURE-----"\necho "-----END PGP SIGNATURE-----"\n', { mode: 0o755 });
  for (const [key, value] of [['user.name', 't'], ['user.email', 't@example.invalid'], ['commit.gpgSign', 'false'], ['gpg.program', gpg]] as const) git(repo, 'config', key, value);
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'base');
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  const mrText = 'feat(T-1): Change a\n\n## What\n# kept\n';
  const raw = (): string => git(repo, 'cat-file', 'commit', 'HEAD').replaceAll(/> \d+ /g, '> 0 ');
  await writeFile(join(repo, 'a.txt'), 'a\n');
  for (const sign of ['false', 'true']) {
    git(repo, 'config', 'commit.gpgSign', sign);
    const input = { baseCommit: base, targetCommit: base, mrText };
    assert.deepEqual(await commitAndRebase(repo, input), { kind: 'ready' });
    const plain = raw();
    assert.deepEqual(await commitAndRebase(repo, { ...input, own: ownCommits(root, repo, 'main', git(repo, 'rev-parse', 'HEAD').trim()) }), { kind: 'ready' });
    assert.equal(raw(), plain);
    assert.equal(plain.includes('gpgsig'), sign === 'true');
    assert.deepEqual([git(repo, 'symbolic-ref', 'HEAD').trim(), git(repo, 'status', '--porcelain'), (await readFile(join(root, 'own-commits'), 'utf8')).trim().split('\n').at(-1)], ['refs/heads/main', '', git(repo, 'rev-parse', 'HEAD').trim()]);
  }
  // Rebased, a commit of its own: recorded too.
  git(repo, 'branch', 'other', base);
  const target = git(repo, 'commit-tree', await treeWith(repo, base, 'b.txt', 'b\n'), '-p', base, '-m', 'upstream').trim();
  assert.deepEqual(await commitAndRebase(repo, { baseCommit: base, targetCommit: target, mrText, own: ownCommits(root, repo, 'main', git(repo, 'rev-parse', 'HEAD').trim()) }), { kind: 'ready' });
  const head = git(repo, 'rev-parse', 'HEAD').trim();
  assert.deepEqual([git(repo, 'rev-parse', 'HEAD^').trim(), (await readFile(join(root, 'own-commits'), 'utf8')).trim().split('\n').at(-1)], [target, head]);
  git(repo, 'checkout', '-q', 'other');
  await writeFile(join(repo, 'a.txt'), 'a\n');
  await assert.rejects(commitAndRebase(repo, { baseCommit: base, targetCommit: base, mrText, own: ownCommits(join(root, 'none'), repo, 'other', base) }), { code: 'ENOENT' });
  assert.equal(git(repo, 'rev-parse', 'HEAD').trim(), base);
  // Of a branch the worktree is not on, or that holds another commit than the one verified: nothing is moved, committed or rebased.
  const refs = (): string => git(repo, 'for-each-ref') + git(repo, 'symbolic-ref', 'HEAD');
  const before = refs();
  for (const [branch, from] of [['main', head], ['other', head]] as const) {
    const own = ownCommits(root, repo, branch, from);
    const done = await commitAndRebase(repo, { baseCommit: base, targetCommit: target, mrText, own });
    assert.deepEqual([done.kind, done.kind === 'failed' && done.failure.code, refs()], ['failed', 'mr_commit_failed', before], branch);
    const moved = await rebaseOnto(repo, target, base, own.rebase());
    assert.deepEqual([moved.kind, moved.kind === 'failed' && moved.failure.code, refs()], ['failed', 'mr_rebase_failed', before], branch);
  }
  // A conflict's resolution: the commit the continue makes is recorded, one committed by hand before it is not.
  const clash = git(repo, 'commit-tree', await treeWith(repo, base, 'a.txt', 'theirs\n'), '-p', base, '-m', 'clash').trim();
  git(repo, 'checkout', '-q', '-f', 'main');
  for (const byHand of [true, false]) {
    git(repo, 'reset', '-q', '--hard', head);
    const stopped = await rebaseOnto(repo, clash, target, ownCommits(root, repo, 'main', head).rebase());
    assert.deepEqual(stopped, { kind: 'conflict', files: ['a.txt'] });
    await writeFile(join(repo, 'a.txt'), 'both\n');
    if (byHand) {
      git(repo, 'add', 'a.txt');
      git(repo, 'commit', '-q', '-m', 'by hand');
    }
    assert.equal(await continueRebase(repo, { files: ['a.txt'], targetCommit: clash, save: async () => assert.fail('not saved') }), undefined);
    const tip = git(repo, 'rev-parse', 'main').trim();
    assert.deepEqual([git(repo, 'rev-parse', 'main^').trim(), git(repo, 'show', 'main:a.txt'), (await readFile(join(root, 'own-commits'), 'utf8')).trim().split('\n').includes(tip)], [clash, 'both\n', !byHand]);
  }
});

for (const amended of [false, true]) test(`a runner killed right after it moved the commit onto its base, before the proof followed: a Retry ${amended ? 'refuses the moved commit amended by hand by another author, and leaves it' : 'knows the moved commit as the factory\'s and delivers'}`, async () => {
  // The first change of a checkpoint pinned by a move: the binding of the moved commit.
  const cut = await preload(`const amend = WorkflowCheckpointStore.prototype.amend;
WorkflowCheckpointStore.prototype.amend = async function (...args) {
  const now = await this.load().catch(() => undefined);
  if (now?.superseded === 'move') die();
  return amend.apply(this, args);
};
`);
  const at = await claim(`proof-cut-move-${amended}`, 'P-31', [PASSED], { part: true, turns: [mrTurn('P-31'), mrTurn('P-31')], extra: cut.env });
  try {
    const ready = await at.settled();
    await landBase(at, {});
    await until('the runner to die', cut.died);
    await at.restart();
    await until('the stop', async () => (await at.job()).state === 'needs_human'); // sf serve's own: no runner takes the dead one's lock
    const left = await at.job();
    const moved = git(left.worktree!, 'rev-parse', 'HEAD').trim();
    assert.deepEqual([left.state, left.error?.code, moved === ready.prepared_commit, (await checkpointIn(at.dir)).delivered_commit?.oid], ['needs_human', 'mr_serve_restarted', false, ready.prepared_commit]);
    if (amended) git(left.worktree!, 'commit', '-q', '--amend', ...AMENDS[2]![1]!);
    const head = git(left.worktree!, 'rev-parse', 'HEAD').trim();
    const retried = await runCli(at.env, ['retry', 'app', 'P-31']);
    assert.equal(retried.code, 0, retried.stderr);
    const job = await at.settled();
    if (amended) {
      await assertHeld(at, /^The worktree is not on .* at a commit the factory left there/);
      assert.equal(git(left.worktree!, 'rev-parse', 'HEAD').trim(), head);
      return;
    }
    assert.deepEqual([job.state, job.error, (await checkpointIn(at.dir)).delivered_commit?.oid], ['ready_for_human_review', undefined, job.prepared_commit]);
  } finally {
    await stop(at.served);
  }
});

for (const [index, [what, text, reviewed]] of ([['kept', null, PASSED], ['missing', undefined, PASSED], ['malformed', '{', PASSED], ['missing', undefined, HELD]] as [string, string | null | undefined, typeof PASSED][]).entries()) {
  const judged = reviewed === PASSED ? 'pass' : 'findings';
  test(`a runner killed while the review's after hook runs, the iteration's metadata ${what}: the pickup completes the staged ${judged} once, ${text === null ? 'and delivers' : 'its proof unavailable'}`, async () => {
    const world = `proof-hook-cut-${index}`;
    const home = join(temp, world, 'home');
    const hook = `#!/bin/sh\ncat > /dev/null\n: > '${home}/hook-started'\nwhile [ ! -e '${home}/hook-go' ]; do sleep 0.1; done\necho '{"schema_version":1,"findings":[]}'\n`;
    const digest = createHash('sha256').update(hook).digest('hex');
    const at = await claim(world, 'P-32', [reviewed], { hooks: { slow: hook }, overlay: `schema_version: 1\nextends: classic\nbindings:\n  hooks:\n    slow: {script: slow, sha256: ${digest}, timeout_ms: 60000}\nsteps:\n  design_review:\n    enabled: true\n    hooks: {after: [slow]}\n` });
    try {
      await until('the after hook to start', async () => exists(join(home, 'hook-started')));
      process.kill(Number((await readFile(lockPath(at.dir), 'utf8')).trim().split(' ')[0]), 'SIGKILL');
      const cut = await checkpointIn(at.dir);
      const attempt = cut.position.attempt!;
      const staged = cut.hook_results![attempt]!;
      assert.deepEqual([staged.original.status, staged.ref, cut.attempts[attempt]!.disposition], [judged, cut.attempts[attempt]!.resultRef, 'active']);
      const meta = join(at.dir, 'iterations', '001', 'meta.json');
      await (text === null ? undefined : text === undefined ? rm(meta) : writeFile(meta, text));
      await writeFile(join(home, 'hook-go'), '');
      await at.restart();
      const job = await at.settled();
      const checkpoint = await checkpointIn(at.dir);
      assert.deepEqual([stepAttempts(checkpoint, 'design_review'), checkpoint.hook_results![attempt], checkpoint.results.design_review!.status, checkpoint.hook_receipts!.map((receipt) => receipt.outcome), (await reviewLog(at.env)).length], [['completed'], staged, judged, ['ok'], 1]);
      assert.deepEqual(proofs(checkpoint).map((proof) => proof.outcome), [text === null ? 'pass' : 'unavailable']);
      if (text === null) assert.deepEqual([job.state, job.error], ['ready_for_human_review', undefined]);
      else await assertHeld(at, /^The design review of iteration 1 gave no usable proof/);
    } finally {
      await stop(at.served);
    }
  });
}

for (const [what, text] of [['missing', undefined], ['malformed', '{']] as const) {
  for (const killed of [false, true]) {
    test(`the iteration's metadata ${what} ${killed ? 'at the pickup of a cut-off review' : 'while the reviewer runs'} is unavailable proof, held with only Restart and Abort`, async () => {
      const at = await claim(`proof-meta-${what}-${killed}`, 'P-24', [{ ...PASSED, startFile: 'review-started', waitFile: 'review-go' }, PASSED]);
      try {
        await until('the design review to start', async () => exists(join(at.env.home, 'review-started')));
        const meta = join(at.dir, 'iterations', '001', 'meta.json');
        const { commit_tree: tree } = await at.jobs.readMeta('app', 'P-24', 1);
        if (killed) process.kill(Number((await readFile(lockPath(at.dir), 'utf8')).trim().split(' ')[0]), 'SIGKILL');
        await (text === undefined ? rm(meta) : writeFile(meta, text));
        await (killed ? at.restart() : writeFile(join(at.env.home, 'review-go'), ''));
        await at.settled();
        await assertHeld(at, /^The design review of iteration 1 gave no usable proof\. /);
        const checkpoint = await checkpointIn(at.dir);
        assert.deepEqual([proofs(checkpoint).map((proof) => [proof.outcome, proof.tree]), stepAttempts(checkpoint, 'design_review'), stepAttempts(checkpoint, 'commit')], [[['unavailable', tree]], ['completed'], []]);
      } finally {
        await stop(at.served);
      }
    });
  }
}

test('the iteration\'s metadata missing fails the MR preparation of a claim without a principle to judge, as before', async () => {
  const at = await claim('proof-meta-none', 'P-25', [], { lines: [], turns: [{ ...mrTurn('P-25'), startFile: 'mr-started', waitFile: 'mr-go' }] });
  try {
    await until('the MR text turn', async () => exists(join(at.env.home, 'mr-started')));
    await rm(join(at.dir, 'iterations', '001', 'meta.json'));
    await writeFile(join(at.env.home, 'mr-go'), '');
    const job = await at.settled();
    assert.deepEqual([job.state, job.error?.code], ['needs_human', 'mr_failed']);
  } finally {
    await stop(at.served);
  }
});

for (const killed of [undefined, 'consumed', 'interrupted', 'begun', 'interrupted without metadata'] as const) {
  test(`the Retry of a Design review whose sandbox did not start runs it again on the workflow${killed === undefined ? '' : `, also when the runner dies right after ${killed === 'consumed' ? 'the decision was consumed' : killed === 'begun' ? 'the new attempt was begun' : `the refused attempt was ${killed.replace(' without', ', and settles it as unavailable without')}`}`}`, async () => {
    const unread = killed === 'interrupted without metadata';
    const name = `proof-sandbox-${unread ? 'unread' : killed ?? 'live'}`;
    // A bubblewrap that starts nothing while $HOME/no-sandbox is there: the MR text turn makes it, so the Design review is refused.
    const refuse = join(temp, name, 'home', 'no-sandbox');
    const bin = await mkdtemp(join(temp, 'no-bwrap-'));
    await writeFile(join(bin, 'bwrap'), `#!/bin/sh\n[ -e '${refuse}' ] && exit 1\nexec '${join(fakeBwrapBin, 'bwrap')}' "$@"\n`, { mode: 0o755 });
    // The Retry's cut: right after one write of the checkpoint once a decision was consumed.
    const method = killed === 'consumed' ? 'consumeDecisionResolution' : killed === 'begun' ? 'beginAttempt' : 'interruptAttempt';
    const cut = killed === undefined ? undefined : await preload(`const write = WorkflowCheckpointStore.prototype.${method};
WorkflowCheckpointStore.prototype.${method} = async function (...args) {
  const done = await write.apply(this, args);
  if (Object.values(done.decision_requests ?? {}).some((entry) => entry.consumed !== null)) die();
  return done;
};
`);
    const at = await claim(name, 'P-26', [PASSED, PASSED], {
      turns: [{ ...mrTurn('P-26'), startFile: 'no-sandbox' }],
      overlay: `${ENABLED}bindings:\n  decisions:\n    infra: { category_handler: infrastructure_error, mode: human, rule_version: v1, actions: { retry: retry, stop: stop } }\n`,
      extra: {
        PATH: `${bin}:${fakeBwrapBin}:${process.env.PATH ?? ''}`,
        ...cut?.env,
      },
    });
    try {
      const stopped = await at.settled();
      assert.deepEqual([stopped.state, stopped.error?.code], ['needs_human', 'decision_requested'], JSON.stringify(stopped.error));
      const [request, entry] = Object.entries((await checkpointIn(at.dir)).decision_requests!)[0]!;
      assert.deepEqual([entry.request.stop_code, entry.request.origin.step_id], ['sandbox_unavailable', 'design_review']);
      await rm(refuse);
      const answered = await runCli(at.env, ['decision', 'resolve', 'app', 'P-26', request, 'none', 'retry', 'none', 'Again.']);
      if (cut !== undefined) {
        await until('the runner to die', cut.died);
        const left = await checkpointIn(at.dir);
        assert.deepEqual([(await at.job()).state, stepAttempts(left, 'design_review')], ['needs_human', killed === 'consumed' ? ['active'] : killed === 'begun' ? ['interrupted', 'active'] : ['interrupted']]);
        if (unread) await rm(join(at.dir, 'iterations', '001', 'meta.json'));
        await at.restart();
      } else {
        assert.equal(answered.code, 0, answered.stderr);
      }
      if (unread) {
        await until('the hold', async () => (await at.job()).error?.code === 'design_proof_required');
        await at.settled();
        await assertHeld(at, /^The design review of iteration 1 gave no usable proof\. /);
        const held = await checkpointIn(at.dir);
        assert.deepEqual([held.superseded, stepAttempts(held, 'design_review'), proofs(held).map((proof) => proof.outcome), (await reviewLog(at.env).catch(() => [])).length], [undefined, ['interrupted', 'completed'], ['unavailable'], 0]);
        return;
      }
      await until('the delivery', async () => (await at.job()).state === 'ready_for_human_review');
      const job = await at.settled();
      const checkpoint = await checkpointIn(at.dir);
      assert.deepEqual([job.error, job.workflow_superseded, checkpoint.superseded, checkpoint.decision_requests![request]!.continued], [undefined, undefined, undefined, true]);
      assert.deepEqual([stepAttempts(checkpoint, 'design_review'), proofs(checkpoint).map((proof) => proof.outcome), checkpoint.delivered_commit?.oid, (await reviewLog(at.env)).length], [[...(killed === 'begun' ? ['interrupted'] : []), 'interrupted', 'completed'], ['pass'], job.prepared_commit, 1]);
    } finally {
      await stop(at.served);
    }
  });
}

test('a runner killed during the review: the pickup begins a new attempt without writing the MR text again, and only that attempt\'s pass is credited', async () => {
  const at = await claim('proof-killed', 'P-8', [{ ...PASSED, startFile: 'review-started', waitFile: 'never' }, PASSED]);
  try {
    await until('the design review to start', async () => exists(join(at.env.home, 'review-started')));
    process.kill(Number((await readFile(lockPath(at.dir), 'utf8')).trim().split(' ')[0]), 'SIGKILL');
    await at.restart();
    const job = await at.settled();
    assert.deepEqual([job.state, job.error, job.workflow_superseded], ['ready_for_human_review', undefined, undefined]);
    const checkpoint = await checkpointIn(at.dir);
    assert.deepEqual([stepAttempts(checkpoint, 'design_review'), stepAttempts(checkpoint, 'mr_text'), proofs(checkpoint).length], [['interrupted', 'completed'], ['completed'], 1]);
  } finally {
    await stop(at.served);
  }
});

// The run cut back to its Design review as of a crash, keeping its published result: completed with
// its proof but undecided, decided but the next attempt not begun, bound and not completed, or published
// and not bound.
async function cutBack(at: Claim, crash: 'published' | 'bound' | 'completed' | 'staged' | 'applied'): Promise<void> {
  const done = await checkpointIn(at.dir);
  const [attempt, record] = Object.entries(done.attempts).find(([, each]) => each.stepId === 'design_review')!;
  const ids = Object.keys(done.attempts);
  const attempts = Object.fromEntries(Object.entries(done.attempts).slice(0, ids.indexOf(attempt) + 1));
  const { commit: _commit, handover: _handover, ...results } = done.results;
  const { delivered_commit: _delivered, ...rest } = done;
  const cursor = { ...done.position, stepId: 'design_review', attempt };
  const applied = done.decisions.applied.filter((id) => !id.startsWith('result:') || Object.hasOwn(attempts, id.slice('result:'.length)));
  const decision = { source: { ...positionOf(done), stepId: 'design_review', attempt }, findings: done.results.design_review!.findings, iterationDelta: 0, kind: 'advance', to: 'commit', rule: { kind: 'sequential' } };
  const undecided = applied.filter((id) => id !== `result:${attempt}`);
  if (crash === 'published' || crash === 'bound') {
    const { design_proof: _proof, resultRef: ref, adapterAttempt: adapter, ...open } = record;
    attempts[attempt] = { ...open, ...(crash === 'bound' ? { resultRef: ref!, adapterAttempt: adapter! } : {}), disposition: 'active' };
    delete results.design_review;
  }
  const last = done.decisions.last!;
  const cut = {
    ...rest, attempts, results, position: crash === 'applied' ? { ...cursor, stepId: 'commit', attempt: null } : cursor,
    decisions: crash === 'applied' ? { ...done.decisions, applied, last: { ...last, id: `result:${attempt}`, decision } } : { ...done.decisions, applied: undecided, last: null, ...(crash === 'staged' ? { pending: { id: `result:${attempt}`, decision } } : {}) },
  };
  await writeFile(join(at.dir, CHECKPOINT_FILE), JSON.stringify(cut), { mode: 0o600 });
  await at.jobs.write({ ...(await at.job()), state: 'preparing_mr', prepared_commit: null });
  // The commit undone in the worktree: the change is there, uncommitted, as before it.
  const { worktree, base_commit: base } = await at.job();
  git(worktree!, 'reset', '-q', '--mixed', base!);
}

for (const crash of ['published', 'bound', 'completed', 'staged', 'applied'] as const) {
  test(`a crash with the review ${crash}: the pickup ${crash === 'published' ? 'cannot tell who wrote it, and has the change judged again' : 'settles it once and runs no second review'}`, async () => {
    const at = await claim(`proof-cut-${crash}`, 'P-9', [PASSED, PASSED]);
    try {
      assert.equal((await at.settled()).state, 'ready_for_human_review');
      await stop(at.served);
      await cutBack(at, crash);
      at.served = await serve(at.env);
      const job = await at.settled();
      if (crash === 'applied') {
        // Between the decision and the commit's attempt, as at any delivery step: the interrupted delivery's own stop, nothing committed.
        assert.deepEqual([job.state, job.error?.code, job.prepared_commit, job.workflow_superseded], ['needs_human', 'mr_serve_restarted', null, 'delivery']);
        return;
      }
      assert.deepEqual([job.state, job.error, job.workflow_superseded], ['ready_for_human_review', undefined, undefined]);
      const checkpoint = await checkpointIn(at.dir);
      assert.deepEqual([stepAttempts(checkpoint, 'design_review'), proofs(checkpoint).map((proof) => proof.outcome), checkpoint.delivered_commit?.oid], [crash === 'published' ? ['interrupted', 'completed'] : ['completed'], ['pass'], job.prepared_commit]);
      assert.equal((await reviewLog(at.env)).length, crash === 'published' ? 2 : 1);
    } finally {
      await stop(at.served);
    }
  });
}

test('a pass bound and not completed that cites the Report alone, or a folder, is credited at the pickup', async () => {
  const at = await claim('proof-report', 'P-27', [{ output: { [REDESIGN]: pass('The Report says why.', ['REPORT']), [LEVER]: pass('src repeats nothing.', ['src']) } }]);
  try {
    await at.settled();
    await stop(at.served);
    await cutBack(at, 'bound');
    at.served = await serve(at.env);
    const job = await at.settled();
    assert.deepEqual([job.state, job.error], ['ready_for_human_review', undefined]);
    const checkpoint = await checkpointIn(at.dir);
    assert.deepEqual([checkpoint.results.design_review!.findings.map((row) => row.path), proofs(checkpoint).map((proof) => proof.outcome), (await reviewLog(at.env)).length], [[null, 'src'], ['pass'], 1]);
  } finally {
    await stop(at.served);
  }
});

for (const both of [true, false]) test(`a pass bound and not completed is of the tree its reviewer read: ${both ? 'an iteration and a worktree both' : 'a worktree alone'} moved to another one since is not proved by it, and the proof keeps the tree it read`, async () => {
  const at = await claim(`proof-moved-${both}`, 'P-17', [PASSED]);
  try {
    const { worktree, base_commit: base } = await at.settled();
    await stop(at.served);
    await cutBack(at, 'bound');
    await writeFile(join(worktree!, 'src', 'a.ts'), 'export const a = 3;\n');
    const path = join(at.dir, 'iterations', '001', 'meta.json');
    const meta = JSON.parse(await readFile(path, 'utf8')) as IterationMeta;
    const tree = await worktreeTree(worktree!, base!);
    if (both) await writeFile(path, JSON.stringify({ ...meta, commit_tree: tree }));
    at.served = await serve(at.env);
    await at.settled();
    await assertHeld(at, /^The design review of iteration 1 gave no usable proof/);
    const checkpoint = await checkpointIn(at.dir);
    assert.deepEqual([proofs(checkpoint).map((proof) => [proof.outcome, proof.tree]), stepAttempts(checkpoint, 'commit'), checkpoint.delivered_commit], [[['unavailable', meta.commit_tree]], [], undefined]);
    // An unavailable proof of another tree than the recorded one, or of none, does not read either.
    const [attempt, record] = Object.entries(checkpoint.attempts).find(([, each]) => each.stepId === 'design_review')!;
    for (const other of [tree, null]) {
      assert.throws(() => parseCheckpoint({ ...checkpoint, attempts: { ...checkpoint.attempts, [attempt]: { ...record, design_proof: { ...record.design_proof!, tree: other } } } }));
    }
    assert.equal(git(worktree!, 'rev-parse', 'HEAD').trim(), base);
  } finally {
    await stop(at.served);
  }
});

// The published pass with its findings changed: [redesign's row, the lever's].
const withRows = (change: (rows: ReviewResult['findings']) => object[]) => (text: string): string => {
  const result = JSON.parse(text) as ReviewResult;
  return `${JSON.stringify({ ...result, findings: change(result.findings) }, null, 2)}\n`;
};
for (const [index, [name, changed]] of ([
  ['another attempt\'s', (text: string, attempt: string) => text.replaceAll(attempt, '20261212T100000000Z-0a1b2c3d')],
  ['a reused one', (text: string) => text.replace('"reused_from": null', '"reused_from": 1')],
  ['a pass with no judgment', withRows(() => [])],
  ['a pass that leaves out a principle', withRows((rows) => rows.slice(0, 1))],
  ['a pass that judges one principle twice', withRows((rows) => [rows[0]!, rows[0]!])],
  ['a pass that contradicts itself', withRows((rows) => [rows[0]!, { ...rows[1]!, severity: 'major' }])],
  ['a pass with a blocking finding beside its judgments', withRows((rows) => [...rows, { ...rows[1]!, severity: 'blocker', text: 'Broken.' }])],
  ['a pass that cites a file that is not there', withRows((rows) => [rows[0]!, { ...rows[1]!, path: 'src/none.ts' }])],
  ['a pass of another reviewer', withRows((rows) => [rows[0]!, { ...rows[1]!, source: 'codex' }])],
  ['a pass that cites a line', withRows((rows) => [rows[0]!, { ...rows[1]!, line: 1 }])],
] as [string, (text: string, attempt: string) => string][]).entries()) test(`a bound result that is ${name} is never credited, whatever its digest: the pickup holds the delivery`, async () => {
  const at = await claim(`proof-foreign-${index}`, 'P-12', [PASSED]);
  try {
    const { attempts } = await at.settled().then(() => checkpointIn(at.dir));
    const [attempt, record] = Object.entries(attempts).find(([, each]) => each.stepId === 'design_review')!;
    await stop(at.served);
    await cutBack(at, 'bound');
    const path = join(at.dir, record.resultRef!.path);
    const text = await readFile(path, 'utf8');
    const other = changed(text, attempt);
    assert.notEqual(other, text);
    await writeFile(path, other);
    const cut = await checkpointIn(at.dir);
    cut.attempts[attempt]!.resultRef!.sha256 = createHash('sha256').update(other).digest('hex');
    await writeFile(join(at.dir, CHECKPOINT_FILE), JSON.stringify(cut), { mode: 0o600 });
    at.served = await serve(at.env);
    await at.settled();
    await assertHeld(at, /^The design review of iteration 1 gave no usable proof\. /);
    const checkpoint = await checkpointIn(at.dir);
    assert.deepEqual([stepAttempts(checkpoint, 'design_review'), proofs(checkpoint).map((proof) => proof.outcome), (await reviewLog(at.env)).length], [['completed'], ['unavailable'], 1]);
  } finally {
    await stop(at.served);
  }
});

// A valid Design review of another attempt or iteration, bound as if it were this one's: its canonical
// path and its own digest. staged: beside the original this attempt's hooks were reading.
const OTHER = '20261212T100000000Z-0a1b2c3d';
for (const [index, [name, to, staged]] of ([
  ['another attempt\'s', { attempt: OTHER, iteration: 1 }, false], ['another iteration\'s', { iteration: 2 }, false], ['another attempt\'s of another iteration', { attempt: OTHER, iteration: 2 }, false], ['another attempt\'s, its own staged for the hooks', { attempt: OTHER, iteration: 1 }, true],
] as [string, { attempt?: string; iteration: number }, boolean][]).entries()) for (const hooked of staged ? [true] : [false, true]) test(`a valid publication that is ${name}, bound to the active review with its own path and digest, is unavailable proof at the pickup${hooked ? ', and no hook reads it' : ''}`, async () => {
  const world = `proof-bound-foreign-${index}-${hooked}`;
  const ran = join(temp, world, 'home', 'hook-ran');
  const hook = `#!/bin/sh\ncat > /dev/null\necho ran >> '${ran}'\necho '{"schema_version":1,"findings":[]}'\n`;
  const at = await claim(world, 'P-33', [PASSED], !hooked ? {} : {
    hooks: { count: hook }, overlay: `schema_version: 1\nextends: classic\nbindings:\n  hooks:\n    count: {script: count, sha256: ${createHash('sha256').update(hook).digest('hex')}, timeout_ms: 5000}\nsteps:\n  design_review:\n    enabled: true\n    hooks: {after: [count]}\n`,
  });
  try {
    await at.settled();
    await stop(at.served);
    await cutBack(at, 'bound');
    const cut = await checkpointIn(at.dir);
    const [attempt, record] = Object.entries(cut.attempts).find(([, each]) => each.stepId === 'design_review')!;
    const own = record.resultRef!;
    const { attempt: by, iteration } = { attempt, ...to };
    const text = `${JSON.stringify({ ...(JSON.parse(await readFile(join(at.dir, own.path), 'utf8')) as ReviewResult), attempt: by, iteration }, null, 2)}\n`;
    const ref: BoundRef = { ...own, attempt: by, iteration, path: `iterations/00${iteration}/design-review.result-${by}.json`, sha256: createHash('sha256').update(text).digest('hex') };
    await mkdir(dirname(join(at.dir, ref.path)), { recursive: true });
    await writeFile(join(at.dir, ref.path), text, { mode: 0o600 });
    assert.equal((await readBoundResult(at.dir, ref))?.status, 'pass', 'a valid publication of its own');
    Object.assign(record, { adapterAttempt: by, resultRef: ref });
    delete cut.hook_receipts;
    if (!staged) delete cut.hook_results;
    await writeFile(join(at.dir, CHECKPOINT_FILE), JSON.stringify(cut), { mode: 0o600 });
    await rm(ran, { force: true });
    at.served = await serve(at.env);
    await at.settled();
    await assertHeld(at, /^The design review of iteration 1 gave no usable proof\. /);
    const checkpoint = await checkpointIn(at.dir);
    assert.deepEqual([stepAttempts(checkpoint, 'design_review'), proofs(checkpoint).map((proof) => [proof.attempt, proof.outcome, proof.result]), stepAttempts(checkpoint, 'commit'), checkpoint.hook_receipts ?? [], await exists(ran), (await reviewLog(at.env)).length], [['completed'], [[attempt, 'unavailable', null]], [], [], false, 1]);
  } finally {
    await stop(at.served);
  }
});

for (const hooked of [false, true]) test(`a pass of the attempt's own, bound with the source of a reused result, is unavailable proof at the pickup${hooked ? ', the blocking hook it would skip configured' : ''}`, async () => {
  const world = `proof-reused-source-${hooked}`;
  const blocks = join(temp, world, 'home', 'hook-blocks');
  const hook = `#!/bin/sh\ncat > /dev/null\nif [ -e '${blocks}' ]; then echo '{"schema_version":1,"findings":[{"severity":"major","path":null,"line":null,"text":"The hook objects"}]}'; else echo '{"schema_version":1,"findings":[]}'; fi\n`;
  const at = await claim(world, 'P-34', [PASSED], !hooked ? {} : {
    hooks: { object: hook }, overlay: `schema_version: 1\nextends: classic\nbindings:\n  hooks:\n    object: {script: object, sha256: ${createHash('sha256').update(hook).digest('hex')}, timeout_ms: 5000}\nsteps:\n  design_review:\n    enabled: true\n    hooks: {after: [object]}\n`,
  });
  try {
    assert.equal((await at.settled()).state, 'ready_for_human_review');
    await stop(at.served);
    await cutBack(at, 'bound');
    const cut = await checkpointIn(at.dir);
    const [attempt, record] = Object.entries(cut.attempts).find(([, each]) => each.stepId === 'design_review')!;
    assert.equal((await readBoundResult(at.dir, record.resultRef!))?.status, 'pass');
    record.sourceRef = { iteration: 1, attempt: OTHER };
    delete cut.hook_receipts;
    delete cut.hook_results;
    await writeFile(join(at.dir, CHECKPOINT_FILE), JSON.stringify(cut), { mode: 0o600 });
    await writeFile(blocks, '');
    at.served = await serve(at.env);
    await at.settled();
    await assertHeld(at, /^The design review of iteration 1 gave no usable proof\. /);
    const checkpoint = await checkpointIn(at.dir);
    assert.deepEqual([stepAttempts(checkpoint, 'design_review'), proofs(checkpoint).map((proof) => [proof.attempt, proof.outcome, proof.result]), stepAttempts(checkpoint, 'commit'), checkpoint.delivered_commit, (await reviewLog(at.env)).length], [['completed'], [[attempt, 'unavailable', null]], [], undefined, 1]);
  } finally {
    await stop(at.served);
  }
});

test('the fallback to classic is held to the same proof: a Retry commits only the tree a completed pass judged', async () => {
  const at = await claim('proof-fallback', 'P-13', [PASSED], { turns: [mrTurn('P-13'), mrTurn('P-13'), mrTurn('P-13'), mrTurn('P-13')] });
  try {
    const ready = await at.settled();
    assert.equal(ready.state, 'ready_for_human_review');
    const path = join(at.dir, CHECKPOINT_FILE);
    // The commit failed and the run went on classic: the checkpoint and the job pinned, as the gate does it.
    const checkpoint = { ...(await checkpointIn(at.dir)), superseded: 'delivery' };
    const { delivered_commit: _delivered, ...unbound } = checkpoint;
    const again = async (record: object): Promise<Job> => {
      await writeFile(path, JSON.stringify(record), { mode: 0o600 });
      git(ready.worktree!, 'reset', '-q', '--mixed', ready.base_commit!);
      await at.jobs.write({ ...ready, state: 'needs_human', prepared_commit: null, workflow_superseded: 'delivery', error: { code: 'mr_rebase_failed', message: 'The rebase failed.' } });
      const retried = await runCli(at.env, ['retry', 'app', 'P-13']);
      assert.equal(retried.code, 0, retried.stderr);
      return at.settled();
    };
    const proved = await again(unbound);
    const fallback = (await checkpointIn(at.dir)).delivered_commit!;
    assert.deepEqual([proved.state, proved.error, fallback.oid, fallback.classic, Object.hasOwn(checkpoint.attempts, fallback.result.attempt)], ['ready_for_human_review', undefined, proved.prepared_commit, true, false]);
    assert.equal(await deliveryRefusal(at.jobs, proved, proved.prepared_commit!, at.repo), undefined);
    // A commit that cannot be kept beside its result (no runner lock here) is no pass: settled as failed, and taken back.
    git(ready.worktree!, 'reset', '-q', '--mixed', ready.base_commit!);
    const refusedCommit = async (reason: RegExp): Promise<void> => {
      const attempt = openAttempt();
      const locks = { gitLocked: <T>(_workspace: string, work: () => Promise<T>) => work() };
      const effect = await commitEffect(at.jobs, locks, { ...ready, state: 'preparing_mr', prepared_commit: null }, ready.worktree!, { baseCommit: ready.base_commit!, targetCommit: ready.base_commit!, mrText: '# feat(P-13): Prove it\n\nText.\n' }, attempt);
      assert.ok(effect.kind === 'failed' && effect.failure.code === 'design_proof_required', JSON.stringify(effect));
      assert.match(effect.failure.message, reason);
      assert.equal((JSON.parse(await readFile(join(at.dir, deliveryResultRef('commit', attempt.id).path), 'utf8')) as { status: string }).status, 'fail');
      assert.equal(git(ready.worktree!, 'rev-parse', 'HEAD').trim(), ready.base_commit);
    };
    await refusedCommit(/could not be recorded beside its design proof/);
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
      const locks = { gitLocked: <T>(_workspace: string, work: () => Promise<T>) => work() };
      const effect = await commitEffect(new Changed(at.env.state), locks, { ...ready, state: 'preparing_mr', prepared_commit: null }, worktree, { baseCommit: ready.base_commit!, targetCommit: ready.base_commit!, mrText: '# feat(P-13): Prove it\n\nText.\n' }, openAttempt());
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
    const recovering: Job = { ...ready, state: 'preparing_mr', prepared_commit: null, landing_recovery: { landing_id: 'l', pushed_sha: ready.base_commit!, base_sha: ready.base_commit!, fix_parent_sha: ready.base_commit!, mr: { host: 'github', number: 1, url: 'https://example.invalid/1' } } };
    const recovered = await asRunner(at.dir, () => recoveryCommitEffect(at.jobs, { gitLocked: (_workspace, work) => work() }, recovering, worktree, { parent: ready.base_commit!, mrText: '# feat(P-13): Prove it\n\nText.\n', reviewedTree }, openAttempt()));
    assert.deepEqual([recovered, (await checkpointIn(at.dir)).delivered_commit?.oid], [{ kind: 'ready' }, git(worktree, 'rev-parse', 'HEAD').trim()]);
    git(worktree, 'reset', '-q', '--mixed', ready.base_commit!);
    // Its proof gone: held, nothing committed.
    const attempts = Object.fromEntries(Object.entries(checkpoint.attempts).map(([id, { design_proof: _proof, ...record }]) => [id, record]));
    await again({ ...unbound, attempts });
    await assertHeld(at, /^Iteration 1 has no usable design proof: no design review of it completed\. /);
    assert.equal(git(ready.worktree!, 'rev-parse', 'HEAD').trim(), ready.base_commit);
    // The claim gone: a snapshot of no policy, or none, with the Task's copies refreshed without its flags, exempts
    // nothing. The Retry stops before its MR text turn (no guarded launch without the claim); its commit is refused too.
    const edited = join(at.repo, '.software-factory', 'P-13.md');
    assert.match(await readFile(edited, 'utf8'), /plan_flags/);
    await writeFile(edited, task('P-13', 'Prove it'));
    for (const snapshot of [await policyFree(at.dir), undefined]) {
      const file = join(at.dir, 'workflow.snapshot.json');
      await (snapshot === undefined ? rm(file) : writeFile(file, snapshot, { mode: 0o600 }));
      const stopped = await again(unbound);
      assert.deepEqual([stopped.state, stopped.prepared_commit, git(ready.worktree!, 'rev-parse', 'HEAD').trim()], ['needs_human', null, ready.base_commit]);
      assert.doesNotMatch((await at.jobs.readReviewTask('app', 'P-13'))!, /plan_flags/);
      await refusedCommit(/^Iteration 1 has no usable design proof: the run's workflow records cannot be read\. /);
    }
    // Every record of the claim gone, the Task's copies too: still no exemption.
    for (const name of [CHECKPOINT_FILE, 'review-task.md', 'task.md']) await rm(join(at.dir, name));
    await refusedCommit(/^Iteration 1 has no usable design proof: the run's workflow records cannot be read\. /);
  } finally {
    await stop(at.served);
  }
});

test('delivery drift: the proof, the binding, the prepared commit and the push target are read again at approval, --as-is, the combined merge request and the hand-over', async () => {
  const fake = await startFakeForge('github', 'acme/app');
  const at = await claim('proof-drift', 'P-10', [PASSED], { auth: `SF_GITHUB_TOKEN=ghp_${'x'.repeat(36)}\nSF_GITHUB_API=${fake.url}\n` });
  try {
    const ready = await at.settled();
    assert.equal(ready.state, 'ready_for_human_review');
    const path = join(at.dir, CHECKPOINT_FILE);
    const kept = await readFile(path);
    const prepared = ready.prepared_commit!;
    const refusedWith = async (args: string[], reason: RegExp): Promise<void> => {
      const job = await at.job();
      const run = await runCli(at.env, args);
      assert.equal(run.code, 1, run.stdout);
      assert.match(run.stderr, reason, args.join(' '));
      assert.deepEqual(await at.job(), job, 'the job unchanged');
      assert.equal(git(at.origin, 'branch', '--list', ready.branch).trim(), '');
    };
    // A tip edited by hand, of another tree or of the same one, is not the proved commit: --as-is included.
    const other = git(at.repo, 'commit-tree', `${ready.base_commit}^{tree}`, '-p', ready.base_commit!, '-m', 'feat(P-10): Another tree').trim();
    const same = git(at.repo, 'commit-tree', `${prepared}^{tree}`, '-p', ready.base_commit!, '-m', 'feat(P-10): The same tree').trim();
    for (const oid of [other, same]) {
      git(at.repo, 'update-ref', `refs/heads/${ready.branch}`, oid);
      await refusedWith(['approve', 'app', 'P-10', '--as-is', '--commit', oid], /is not the one made from the tree the design review of iteration 1 passed/);
      await at.jobs.write({ ...ready, prepared_commit: oid });
      await refusedWith(['approve', 'app', 'P-10', '--commit', oid], /is not the one made from the tree the design review/);
      await at.jobs.write(ready);
    }
    git(at.repo, 'update-ref', `refs/heads/${ready.branch}`, prepared);
    // The checkpoint without the binding, without the proof, or unreadable; the publication changed.
    const checkpoint = JSON.parse(kept.toString('utf8')) as WorkflowCheckpointV1;
    const [attempt, record] = Object.entries(checkpoint.attempts).find(([, each]) => each.stepId === 'design_review')!;
    const { delivered_commit: _delivered, ...unbound } = checkpoint;
    const { design_proof: _proof, ...unproved } = record;
    for (const [text, reason] of [
      [JSON.stringify(unbound), /has no proved commit to deliver/], [JSON.stringify({ ...checkpoint, attempts: { ...checkpoint.attempts, [attempt]: unproved } }), /no design review of it completed/], ['{', /recovery_unverified/],
    ] as const) {
      await writeFile(path, text, { mode: 0o600 });
      await refusedWith(['approve', 'app', 'P-10', '--commit', prepared], reason);
      await refusedWith(['approve', 'app', 'P-10', '--as-is', '--commit', prepared], reason);
    }
    // The combined create checks the same before it sends (a GitHub origin whose pushes go to the bare one).
    await writeFile(path, JSON.stringify(unbound), { mode: 0o600 });
    git(at.repo, 'remote', 'set-url', 'origin', 'https://github.com/acme/app.git');
    git(at.repo, 'remote', 'set-url', '--push', 'origin', at.origin);
    await refusedWith(['mr', 'create', 'app', 'P-10', '--commit', prepared], /has no proved commit to deliver/);
    assert.equal(fake.requests.filter((request) => request.method !== 'GET').length, 0);
    git(at.repo, 'remote', 'set-url', 'origin', at.origin);
    await writeFile(path, kept, { mode: 0o600 });
    const refusalNow = async (): Promise<string | undefined> => (await deliveryRefusal(at.jobs, ready, prepared, at.repo))?.message;
    assert.equal(await refusalNow(), undefined);
    // A hand-over refused for want of the proof stops the job at the hold, the checkout untouched; the job put back after.
    const branch = git(at.repo, 'symbolic-ref', 'HEAD');
    const handoverHeld = async (reason: RegExp): Promise<void> => {
      const handed = await runCli(at.env, ['handover', 'app', 'P-10']);
      assert.equal(handed.code, 1);
      const job = await at.job();
      assert.deepEqual([job.state, job.error?.code, job.handover, git(at.repo, 'symbolic-ref', 'HEAD')], ['needs_human', 'design_proof_required', undefined, branch]);
      assert.match(job.error!.message, reason);
      await at.jobs.write(ready);
    };
    // The frozen claim lost or replaced, the Task's copies without its flags since: a snapshot of no policy that is not
    // this checkpoint's, one that does not verify, none, and no checkpoint beside it, exempt nothing.
    const snapshotPath = join(at.dir, 'workflow.snapshot.json');
    const snapshot = await readFile(snapshotPath);
    const free = await policyFree(at.dir);
    const copies = ['review-task.md', 'task.md'].map((name) => join(at.dir, name));
    const texts = await Promise.all(copies.map((copy) => readFile(copy)));
    for (const copy of copies) await writeFile(copy, task('P-10', 'Prove it'));
    for (const [text, withCheckpoint] of [[free, true], ['{}', true], [undefined, true], [free, false], [undefined, false]] as const) {
      await (text === undefined ? rm(snapshotPath, { force: true }) : writeFile(snapshotPath, text, { mode: 0o600 }));
      await (withCheckpoint ? writeFile(path, kept, { mode: 0o600 }) : rm(path, { force: true }));
      assert.match((await refusalNow())!, /workflow records cannot be read/);
      await handoverHeld(/workflow records cannot be read/);
      const run = await runCli(at.env, ['approve', 'app', 'P-10', '--commit', prepared]);
      assert.deepEqual([run.code, git(at.origin, 'branch', '--list', ready.branch).trim()], [1, ''], run.stdout);
    }
    // Every record gone, the Task's copies too: the job and its MR text alone hand nothing over.
    for (const copy of copies) await rm(copy);
    await handoverHeld(/workflow records cannot be read/);
    await writeFile(snapshotPath, snapshot, { mode: 0o600 });
    await writeFile(path, kept, { mode: 0o600 });
    for (const [index, copy] of copies.entries()) await writeFile(copy, texts[index]!, { mode: 0o600 });
    assert.equal(await refusalNow(), undefined);
    // The branch moved since: a later commit with one more file, or another commit of the same tree. The hand-over is refused with the
    // branch, the saved ref and the evidence as they were.
    const extra = git(at.repo, 'commit-tree', await treeWith(at.repo, prepared, 'later.txt', 'unreviewed\n'), '-p', prepared, '-m', 'later').trim();
    const evidence = async (): Promise<string[]> => (await readdir(at.dir)).filter((name) => /^(ready-to-test|preview-checkout)/.test(name));
    const before = await evidence();
    for (const oid of [extra, same]) {
      git(at.repo, 'update-ref', `refs/heads/${ready.branch}`, oid);
      await handoverHeld(/is not the one made from the tree the design review of iteration 1 passed/);
      assert.deepEqual([git(at.repo, 'rev-parse', `refs/heads/${ready.branch}`).trim(), git(at.repo, 'for-each-ref', 'refs/factory/P-10').trim(), await evidence(), await exists(join(at.repo, 'later.txt'))], [oid, '', before, false]);
    }
    // The job's record moved to that commit made by hand too: the hand-over is refused, and so is a Restart, which would retire it.
    git(at.repo, 'update-ref', `refs/heads/${ready.branch}`, same);
    await at.jobs.write({ ...ready, prepared_commit: same });
    assert.equal((await runCli(at.env, ['handover', 'app', 'P-10'])).code, 1);
    const drifted = await at.job();
    assert.deepEqual([drifted.state, drifted.error?.code, drifted.prepared_commit], ['needs_human', 'design_proof_required', same]);
    const retired = await runCli(at.env, ['restart', 'app', 'P-10']);
    assert.equal(retired.code, 1, retired.stdout);
    assert.match(retired.stderr, /has 1 commit\(s\) beyond the base/);
    assert.deepEqual([await at.job(), git(at.repo, 'rev-parse', `refs/heads/${ready.branch}`).trim(), await exists(ready.worktree!)], [drifted, same, true]);
    await at.jobs.write(ready);
    git(at.repo, 'update-ref', `refs/heads/${ready.branch}`, prepared);
    const published = join(at.dir, record.resultRef!.path);
    const bytes = await readFile(published);
    await writeFile(published, bytes.toString('utf8').replace('"iteration": 1', '"iteration":  1'));
    await refusedWith(['approve', 'app', 'P-10', '--commit', prepared], /published result cannot be read back/);
    // A reused judgment, bound as its bytes are, is none of this tree.
    const reused = bytes.toString('utf8').replace('"reused_from": null', '"reused_from": 1');
    const rebound = { ...record.resultRef!, sha256: createHash('sha256').update(reused).digest('hex') };
    await writeFile(published, reused);
    await writeFile(path, JSON.stringify({ ...checkpoint, attempts: { ...checkpoint.attempts, [attempt]: { ...record, resultRef: rebound, design_proof: { ...record.design_proof!, result: rebound } } } }), { mode: 0o600 });
    await refusedWith(['approve', 'app', 'P-10', '--commit', prepared], /published result cannot be read back/);
    await handoverHeld(/published result cannot be read back/);
    await writeFile(published, bytes);
    // The review's effective result missing, another attempt's or no pass; the commit's attempt without its result, cut off, of
    // another step, or no pass after all; none of the run's: each is refused at the approval and the hand-over alike.
    const { design_review: judged, ...unjudged } = checkpoint.results;
    const [commitId, commit] = Object.entries(checkpoint.attempts).find(([, each]) => each.stepId === 'commit')!;
    const [otherId] = Object.entries(checkpoint.attempts).find(([, each]) => each.stepId === 'evidence')!;
    const { resultRef: _bound, adapterAttempt: _adapter, ...unboundCommit } = commit;
    const { [commitId]: _gone, ...uncommitted } = checkpoint.attempts;
    const stray = (await readFile(join(at.dir, commit.resultRef!.path), 'utf8')).replaceAll(commitId, otherId);
    const strayRef = { ...commit.resultRef!, ...deliveryResultRef('commit', otherId), sha256: createHash('sha256').update(stray).digest('hex') };
    await writeFile(join(at.dir, strayRef.path), stray);
    const withResults = (results: object): object => ({ ...checkpoint, results: { ...unjudged, ...results } });
    const withCommit = (change: object): object => ({ ...checkpoint, attempts: { ...checkpoint.attempts, [commitId]: change } });
    for (const [name, changed, reason] of [
      ['no effective result', withResults({}), /effective result is not its pass/], ['another attempt\'s', withResults({ design_review: { ...judged, attempt: otherId } }), /effective result is not its pass/],
      ['a reused publication', { ...checkpoint, attempts: { ...checkpoint.attempts, [attempt]: { ...record, sourceRef: { iteration: 1, attempt: otherId } } } }, /workflow records cannot be read|recovery_unverified/],
      ['findings after all', withResults({ design_review: { ...judged, status: 'findings' } }), /effective result is not its pass/],
      ['unbound', withCommit(unboundCommit), /has no proved commit to deliver/], ['cut off', withCommit({ ...commit, disposition: 'interrupted' }), /has no proved commit to deliver/],
      ['still running', withCommit({ ...commit, disposition: 'active' }), /has no proved commit to deliver/],
      ['failed after all', { ...checkpoint, results: { ...checkpoint.results, commit: { ...checkpoint.results.commit, status: 'fail' } } }, /has no proved commit to deliver/],
      ['another step\'s', { ...checkpoint, delivered_commit: { ...checkpoint.delivered_commit, result: strayRef } }, /has no proved commit to deliver/],
      ['none of the run\'s', { ...checkpoint, attempts: uncommitted, position: { ...checkpoint.position, attempt: null } }, /workflow records cannot be read|recovery_unverified/],
    ] as const) {
      await writeFile(path, JSON.stringify(changed), { mode: 0o600 });
      await refusedWith(['approve', 'app', 'P-10', '--commit', prepared], reason);
      await handoverHeld(reason);
      assert.ok(name);
    }
    await writeFile(path, kept, { mode: 0o600 });
    // A saved MR text rewrites the commit's message: the binding follows to the same tree, never to another one or from another commit.
    const boundOid = async (): Promise<string | undefined> => (await checkpointIn(at.dir)).delivered_commit?.oid;
    for (const [from, to] of [[prepared, other], [other, same]] as const) {
      await assert.rejects(rebindCommit(at.jobs, ready, from, to, at.repo), { code: 'design_proof_required' });
    }
    assert.equal(await boundOid(), prepared);
    await rebindCommit(at.jobs, ready, prepared, same, at.repo);
    assert.equal(await boundOid(), same);
    assert.equal(await deliveryRefusal(at.jobs, { ...ready, prepared_commit: same }, same, at.repo), undefined);
    await rebindCommit(at.jobs, ready, same, prepared, at.repo);
    // At the hold of a refused hand-over the approval is refused, and a Restart counts only commits beyond the factory's own, which
    // only the checkpoint names: without its binding the prepared commit is not known as one.
    await writeFile(path, JSON.stringify(unbound), { mode: 0o600 });
    await runCli(at.env, ['handover', 'app', 'P-10']);
    const refused = await runCli(at.env, ['approve', 'app', 'P-10', '--commit', prepared]);
    assert.match(refused.stderr, new RegExp(DESIGN_HOLD_REFUSAL.replace(/[.]/g, '\\.')));
    assert.match((await runCli(at.env, ['restart', 'app', 'P-10'])).stderr, /has 1 commit\(s\) beyond the base/);
    await writeFile(path, kept, { mode: 0o600 });
    const worktree = ready.worktree!;
    git(worktree, 'commit', '-q', '--allow-empty', '-m', 'by hand');
    const edited = await runCli(at.env, ['restart', 'app', 'P-10']);
    assert.match(edited.stderr, /has 2 commit\(s\) beyond the base/);
    git(worktree, 'reset', '-q', '--soft', prepared);
    const restarted = await runCli(at.env, ['restart', 'app', 'P-10']);
    assert.equal(restarted.code, 0, restarted.stderr);
    await until('the new run', async () => (await at.job()).created_at !== ready.created_at);
    await at.settled();
  } finally {
    await fake.close();
    await stop(at.served);
  }
});

test('claims without a principle to judge keep their routes on both engines: no fact, no proof, no binding, no review, the stock edges as they were', async () => {
  const claims: [string, Parameters<typeof claim>[3]][] = [
    ['overlay', { lines: [] }], ['stock', { lines: [], overlay: null }], ['classic', { lines: [], overlay: null, engine: 'classic' }],
  ];
  for (const [name, options] of claims) {
    const at = await claim(`proof-none-${name}`, 'P-11', [], options);
    try {
      const job = await at.settled();
      assert.deepEqual([job.state, job.error], ['ready_for_human_review', undefined], name);
      const { workflow } = (await readVerifiedSnapshot(at.dir))!.payload;
      assert.deepEqual((workflow.transitions ?? []).filter((edge) => STOCK_EDGES.some((stock) => stock.id === edge.id)), STOCK_EDGES, name);
      if (name === 'classic') {
        assert.equal(await exists(join(at.dir, CHECKPOINT_FILE)), false);
      } else {
        assert.doesNotMatch(await readFile(join(at.dir, CHECKPOINT_FILE), 'utf8'), /design_proof|delivered_commit|design_review_due/);
        assert.deepEqual(Object.values((await checkpointIn(at.dir)).attempts).map((each) => each.stepId), ['implement', 'review_round', 'codex_gate', 'clean', 'mr_prep', 'tests', 'mr_text', 'evidence', 'commit']);
      }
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

// The tree of a commit with one more file at its root.
async function treeWith(repo: string, commit: string, file: string, text: string): Promise<string> {
  const path = join(await mkdtemp(join(temp, 'blob-')), file);
  await writeFile(path, text);
  const blob = git(repo, 'hash-object', '-w', path).trim();
  const listing = join(await mkdtemp(join(temp, 'index-')), 'index');
  const at = (...args: string[]): string => execFileSync('git', args, { cwd: repo, env: { ...process.env, GIT_INDEX_FILE: listing }, encoding: 'utf8' });
  at('read-tree', commit);
  at('update-index', '--add', '--cacheinfo', `100644,${blob},${file}`);
  return at('write-tree').trim();
}

// A commit on origin's main of one changed file, from another clone.
async function upstream(at: Claim, file: string, text: string): Promise<void> {
  const clone = await mkdtemp(join(temp, 'upstream-'));
  git(temp, 'clone', '-q', at.origin, clone);
  await mkdir(dirname(join(clone, file)), { recursive: true });
  await writeFile(join(clone, file), text);
  git(clone, 'add', '.');
  git(clone, 'commit', '-q', '-m', 'upstream');
  git(clone, 'push', '-q', 'origin', 'main');
}

test('designReviewPrompt names only what it asks and cites the ticket\'s Task', () => {
  const prompt = designReviewPrompt({ ticket: 'T-1', iteration: 3 }, [REDESIGN], { diff: Buffer.from('+x\n'), report: 'R\n', task: 'T\n' });
  assert.ok(prompt.startsWith('Design review of ticket T-1, iteration 3:'));
  assert.ok(prompt.includes('<task_file path=".software-factory/T-1.md">\nT\n</task_file>') && prompt.includes('<report>\nR\n</report>') && prompt.endsWith('<patch>\n+x\n</patch>'));
  assert.ok(!prompt.includes(LEVER));
});
