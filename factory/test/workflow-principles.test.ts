// The Design review (src/execution/workflow-principle-review.ts) on Core's ports: a workflow job at
// its Design review's attempt, a real Git worktree, the iteration's Report, metadata and Implementer
// record as JobStore holds them, the guarded launch through the fake bubblewrap and the fake Claude
// Code. What is asked and skipped, what the session is given, how each principle's judgment is
// published and read back under its attempt, every end without a judgment, and the sandbox's hold.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Config } from '../src/config.js';
import { heldError } from '../src/execution/agent-holds.js';
import { Core } from '../src/execution/core.js';
import { checkpointStore, type WorkflowPorts } from '../src/execution/workflow-dispatch-recovery.js';
import {
  designReviewPrompt, DESIGN_REVIEW_TIMEOUT_MS, MAX_DESIGN_INPUT_BYTES, NO_JUDGMENT, NO_REPORT_TEXT, PRINCIPLE_MEANING, type PrincipleReviewEnd, runPrincipleReview,
} from '../src/execution/workflow-principle-review.js';
import { worktreeTree } from '../src/guard.js';
import { type ImplementerResult, recordImplementerResult } from '../src/implementer-results.js';
import type { IterationMeta, Job } from '../src/jobs.js';
import type { Workspace } from '../src/registry.js';
import { type BoundRef, readBoundResult, writeResultAt } from '../src/review-result-store.js';
import type { ReviewResult } from '../src/review-results.js';
import { DASHBOARD_TOKEN_FILE } from '../src/secrets.js';
import { canonicalStop, STOPS } from '../src/stops.js';
import { positionOf } from '../src/workflow-checkpoint.js';
import type { DesignPrinciples } from '../src/workflow-principles.js';
import { readVerifiedSnapshot, workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { buildWorkflow } from '../src/workflow.js';
import { type Env, FAKE, git, newEnv, reviewLog, reviewScript, temp, useFakeBwrap } from './support/harness.js';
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
const implementerRecord = (iteration: number, disposition: ImplementerResult['implementer']['disposition'] = 'completed'): ImplementerResult => ({
  schema_version: 1, step: 'implementer', attempt: `20261212T100${iteration}00000Z-0a1b2c3d`, iteration, status: 'pass', reason: null, classic_reason: null, reused_from: null, findings: [], omissions: [], evidence: [],
  metrics: { seconds: 60, cost_usd: 1, tokens: null, model: null, model_version: null, effort: null, role: 'only' },
  implementer: { kind: 'implementation', outcome: 'done', disposition, provider_limit: null, source_result: null, stopped_at: null },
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

// The job's verified snapshot with the policy given: an unwaived review principle is refused by the
// reader itself, as at admission, so the fixture adds it to what the reader verified.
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
    ['another iteration\'s Implementer result', 'implementer', async (at) => rewrite(at, { implementer_result: await recordImplementerResult(at.dir, implementerRecord(2)) })],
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

test('designReviewPrompt names only what it asks and cites the ticket\'s Task', () => {
  const prompt = designReviewPrompt({ ticket: 'T-1', iteration: 3 }, [REDESIGN], { diff: Buffer.from('+x\n'), report: 'R\n', task: 'T\n' });
  assert.ok(prompt.startsWith('Design review of ticket T-1, iteration 3:'));
  assert.ok(prompt.includes('<task_file path=".software-factory/T-1.md">\nT\n</task_file>') && prompt.includes('<report>\nR\n</report>') && prompt.endsWith('<patch>\n+x\n</patch>'));
  assert.ok(!prompt.includes(LEVER));
});
