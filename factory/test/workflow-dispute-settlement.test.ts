// The user's settlement of a review_disputed stop on the workflow engine
// (src/execution/workflow-dispute-settlement.ts), with the real sf serve, runner and CLI, the fake
// Claude and the fake Codex: two contested findings the review reopens, settled through sf settle, the
// dashboard's Settle and sf decision resolve. The run stays on its frozen workflow: every finding
// accepted goes on to Clean with no new review; one to fix is one Fix in the Implementer's session,
// then a fresh review, the tests and the E2E run. Then the paths that stay as they were (a round without
// the gate's verdict, a batch's Yes, a workflow without the stock routes, its own command_settle,
// classic and pinned runs), the refusals that write nothing (stale evidence, a spent budget), the stale
// checks and the withheld approval that keep the change from delivery, and a runner killed at each write
// of the handoff, picked up by two restarts of sf serve: the Fix (the user's, the round's own) sent as
// it was saved or stopped at when it may have run, the evidence or the ledger changed meanwhile, two disputes in a row and two requests at one stop; and a Fix that
// ended at a published stop before its provider started, its settlement closed and the stop kept. The jobs run eight at a time.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, chmod, link, mkdir, mkdtemp, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { IMPLEMENTER_SCRATCH_KEY, scratchRoot } from '../src/agent-scratch.js';
import { noAnswerRoute } from '../src/execution/workflow-decision-continue.js';
import { disputeRoutes } from '../src/execution/workflow-dispute-settlement.js';
import { userActionsOf } from '../src/goals.js';
import { GoalsRecords } from '../src/goals-records.js';
import { worktreeTree } from '../src/guard.js';
import { writeReceipt } from '../src/implementer-results.js';
import { type Job, JobStore } from '../src/jobs.js';
import { applyVerdict, type LedgerEntry } from '../src/ledger.js';
import { saveRegistry } from '../src/registry.js';
import { type ReviewItem, REVIEWER } from '../src/review.js';
import { attemptId } from '../src/review-results.js';
import { lockPath } from '../src/runner.js';
import { findingFacts, stopFindings, type StopFindings } from '../src/stop-findings.js';
import { MAX_TASK_BYTES } from '../src/task-file.js';
import { ARBITER_RULES_VERSION } from '../src/workflow-arbiter.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { type ArbitrationRecordV1, requestId, resolveRequest, type WorkflowDecisionRequestV1 } from '../src/workflow-decision-records.js';
import { SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1 } from '../src/workflow-snapshot.js';
import { killGroup } from './support/children.js';
import { act } from './support/dashboard-client.js';
import { call, codexLog, codexScript, type Env, fakeCodex, fakeLog, git, newEnv, newRepo, putTask, reviewLog, reviewScript, runCli, runnerPids, script, serve, type Served, stop } from './support/harness.js';

const TIMEOUT = { timeout: 240_000 };
const T = 'S-1';
type Fields = Record<string, unknown>;

const MR_TEXT = [
  `feat(${T}): Greet the reader`, '',
  '## What', 'x', '## Why', 'The ticket asks for it.', '## How', 'x', '## Why the change', 'x', '## Special things to note', '- None.',
  '## Change outline', 'x', '## Testing', 'x', '## Screenshots', 'N/A', '## Checklist', '- [x] Branch name', '',
].join('\n');
const PREPARED = { write: { [`.software-factory/${T}.mr.md`]: MR_TEXT }, text: 'prepared' };
const verdict = (items: Fields[]): Fields => ({ output: { verdict: items.length === 0 ? 'clean' : 'fix', summary: 'Read.', items, accepted_sensitive: [] } });
const CLEAN = verdict([]);
const item = (path: string, extra: Fields = {}): Fields => ({ path, problem: `${path} greets anyone.`, expected: 'Check the reader first.', severity: 'major', ...extra });
const FOUND = verdict([item('README.md'), item('guard.txt')]);
const reopened = (path: string, id: string): Fields => item(path, { problem: `${path} still greets anyone.`, reopens: id });
const AGAIN = [reopened('README.md', 'R1'), reopened('guard.txt', 'R2')];
const REOPENED = verdict(AGAIN);
// R1 and R2 contested, each with its evidence.
const DISPUTE = [
  { write: { 'README.md': 'hello world\n', 'guard.txt': 'guard\n' }, text: 'Report of iteration 1' },
  { write: { 'a.txt': 'a\n' }, text: '| R1 | contested | The reader is checked at README.md:1 |\n| R2 | contested | The guard is at guard.txt:1 |' },
];
const FIXED = { write: { 'README.md': 'hello reader\n' }, text: '| R1 | fixed | Checked now. |\n| R2 | fixed | Checked now. |' };

const DISPUTES = (mode: string): string => [
  `    disputes: { category_handler: reviewer_dispute, mode: ${mode}, rule_version: v1, actions: { settle_findings: settle_findings, rerun_review: rerun_review }`,
  ...(mode === 'human' ? [] : [', arbitration: { actions: [settle_findings], disputed_vendors: { claude: codex_gate, codex: claude_review } }']), ' }',
].join('');
const OVERLAY = (...lines: string[]): string => ['schema_version: 1', 'extends: classic', ...lines, ''].join('\n');
const BOUND = OVERLAY('bindings:', '  decisions:', DISPUTES('human'));
// The workspace switched to the workflow engine, as sf workflow engine writes it (src/workspace-engine.ts).
const SWITCHED = {
  schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1,
  history: [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }],
};

interface World { env: Env; repo: string; jobs: JobStore; served: Served; frozen: Buffer }
interface Options {
  extra?: Record<string, string>; overlay?: string; turns?: unknown[]; reviews?: unknown[]; codex?: unknown[];
  classic?: boolean; e2e?: string; test?: string; code?: string; hook?: string;
  // A checkout with an origin, which an approved commit can be pushed to.
  origin?: boolean;
  // The Task file filled up to its size limit, so it shows no Fix.
  full?: boolean;
  // The workspace's rule checks (checks.json).
  checks?: unknown[];
  // Run once the job is started, before it reaches its stop.
  meanwhile?: (env: Env) => Promise<void>;
}

// A job of the real flow at its dispute's stop (code, review_disputed by default), sf serve running.
async function disputed(name: string, options: Options = {}): Promise<World> {
  const env = await newEnv(`dispute-${name}`, {
    SF_REVIEW: 'on', ...(options.codex === undefined ? {} : { SF_GATE: 'codex', SF_GATE_LEVEL: 'full', SF_CODEX: fakeCodex }), ...options.extra,
  });
  if (options.classic !== true) {
    await mkdir(join(env.state, 'workspace-engines'), { recursive: true, mode: 0o700 });
    await writeFile(join(env.state, 'workspace-engines', 'app.json'), JSON.stringify(SWITCHED), { mode: 0o600 });
  }
  const repo = await newRepo(env, `dispute-${name}-repo`, options.origin === true);
  await saveRegistry({ workspaces: { app: {
    read_checkout: repo, work_checkout: repo, test_command: options.test ?? 'echo all tests passed', ...(options.e2e === undefined ? {} : { e2e_command: options.e2e }),
  } } }, env.config);
  await mkdir(join(env.config, 'workflows'), { recursive: true, mode: 0o700 });
  await (options.overlay === undefined ? undefined : writeFile(join(env.config, 'workflows', 'app.yaml'), options.overlay));
  await (options.checks === undefined ? undefined : writeFile(join(env.config, 'checks.json'), JSON.stringify({ version: 1, workspaces: { app: options.checks } })));
  if (options.hook !== undefined) {
    await mkdir(join(env.config, 'hooks'), { recursive: true });
    await writeFile(join(env.config, 'hooks', 'lint.sh'), options.hook);
  }
  await putTask(env, repo, T, 'Greet the reader');
  if (options.full === true) {
    const file = join(repo, '.software-factory', `${T}.md`);
    const line = `${'Greet every reader by name. '.repeat(35)}\n`;
    const text = await readFile(file, 'utf8');
    await writeFile(file, `${text}\n${line.repeat(Math.floor((MAX_TASK_BYTES - text.length - 1) / line.length))}`.padEnd(MAX_TASK_BYTES - 20, '.').concat('\n'));
  }
  await script(env, options.turns ?? [...DISPUTE, PREPARED]);
  await reviewScript(env, options.reviews ?? [FOUND, REOPENED]);
  await (options.codex === undefined ? undefined : codexScript(env, options.codex));
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: T });
    await options.meanwhile?.(env);
    await reached(jobs, (job) => job.iteration >= 2 && atStop(options.code ?? 'review_disputed')(job));
  } catch (error) {
    await stop(served);
    throw error;
  }
  return { env, repo, jobs, served, frozen: await readFile(join(jobs.dir('app', T), SNAPSHOT_FILE)).catch(() => Buffer.alloc(0)) };
}

// Waits (polling) until the job meets the condition; fails after 60 s with the job as it is.
async function reached(jobs: JobStore, done: (job: Job) => boolean): Promise<Job> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const job = await jobs.read('app', T);
    if (job !== undefined && done(job)) {
      return job;
    }
    assert.ok(Date.now() < deadline, `timed out: ${JSON.stringify({ state: job?.state, iteration: job?.iteration, error: job?.error })}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
// Waits (polling) until a fake's turn wrote its startFile.
async function begun(env: Env, file: string): Promise<void> {
  for (const deadline = Date.now() + 60_000; !existsSync(join(env.home, file));) {
    assert.ok(Date.now() < deadline, `${file}: the turn starts`);
    await new Promise((done) => setTimeout(done, 50));
  }
}
const isReady = (job: Job): boolean => job.state === 'ready_for_human_review';
const atStop = (code: string) => (job: Job): boolean => job.state === 'needs_human' && job.error?.code === code;

const jobOf = async (w: World): Promise<Job> => (await w.jobs.read('app', T))!;
const fileOf = (w: World, name: string): string => join(w.jobs.dir('app', T), name);
const jsonOf = async <V>(w: World, name: string): Promise<V> => JSON.parse(await readFile(fileOf(w, name), 'utf8')) as V;
const checkpointOf = (w: World): Promise<WorkflowCheckpointV1> => jsonOf<WorkflowCheckpointV1>(w, CHECKPOINT_FILE);
const eventsOf = async (w: World): Promise<Fields[]> => (await readFile(w.jobs.eventsPath('app', T), 'utf8')).split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Fields);
const settlesOf = async (w: World): Promise<Fields[]> => (await eventsOf(w)).filter((event) => event.type === 'user_action' && event.action === 'settle');
const statuses = async (w: World): Promise<string[]> => (await w.jobs.readLedger('app', T)).map((entry) => `${entry.id}:${entry.status}`);
// The saved Fix sections, by the iteration each was sent at (src/fix-history.ts), and one's text.
const fixesOf = async (w: World): Promise<number[]> => {
  const found = await Promise.all([1, 2, 3, 4, 5].map((n) => readFile(join(w.jobs.iterationDir('app', T, n), 'fix.md')).then(() => [n], () => [])));
  return found.flat();
};
const fixText = (w: World, n: number): Promise<string> => readFile(join(w.jobs.iterationDir('app', T, n), 'fix.md'), 'utf8');
const settle = (w: World, id: string, decision: 'accept' | 'fix', ...note: string[]): ReturnType<typeof runCli> => runCli(w.env, ['settle', 'app', T, id, decision, ...note]);
async function settled(w: World, id: string, decision: 'accept' | 'fix', ...note: string[]): Promise<void> {
  const done = await settle(w, id, decision, ...note);
  assert.equal(done.code, 0, done.stdout + done.stderr);
}
// The bound result of the stopped round's Claude review.
const claudeResult = (checkpoint: WorkflowCheckpointV1): string => checkpoint.attempts[checkpoint.joins![checkpoint.position.attempt!]!.childAttempts.claude_review!]!.resultRef!.path;
// The steps the workflow entered after an attempt, in order, the round's children left out.
const entered = (checkpoint: WorkflowCheckpointV1, after: string): string[] => {
  const ids = Object.keys(checkpoint.attempts);
  return ids.slice(ids.indexOf(after) + 1).map((id) => checkpoint.attempts[id]!.stepId).filter((step) => !['claude_review', 'codex_gate'].includes(step));
};

// The checkpoint once every continuation is carried out: a pickup writes the job's stop first and
// carries out the rest after it. After 20 s, as it stands.
async function carriedOut(w: World): Promise<WorkflowCheckpointV1> {
  for (const deadline = Date.now() + 20_000; ;) {
    const checkpoint = await checkpointOf(w);
    if (Date.now() > deadline || Object.values(checkpoint.continuations ?? {}).every((record) => record.continued_at !== null && record.intent?.effects.every((effect) => effect.done) !== false)) {
      return checkpoint;
    }
    await new Promise((done) => setTimeout(done, 50));
  }
}

// The run on its frozen workflow, as the settlement must leave it: no pin on the job or in the
// checkpoint, the snapshot's bytes unchanged, every continuation carried out.
async function onWorkflow(w: World): Promise<WorkflowCheckpointV1> {
  const checkpoint = await carriedOut(w);
  const job = await jobOf(w);
  assert.deepEqual([job.engine, job.workflow_superseded, checkpoint.superseded], ['workflow', undefined, undefined]);
  assert.deepEqual(await readFile(fileOf(w, SNAPSHOT_FILE)), w.frozen, 'the frozen workflow is unchanged');
  for (const [key, record] of Object.entries(checkpoint.continuations ?? {})) {
    assert.deepEqual([typeof record.continued_at, record.intent?.effects.filter((effect) => !effect.done)], ['string', []], key);
  }
  return checkpoint;
}

// The settlement with nothing to go on from: refused, the finding open and the run untouched; the message its refusal names goes on.
async function refusedThenTold(w: World, id: string, decision: 'accept' | 'fix' = 'accept'): Promise<void> {
  const before = await recorded(w);
  const refused = await settle(w, id, decision);
  assert.equal(refused.code, 1, refused.stdout);
  assert.ok((refused.stdout + refused.stderr).includes(`The workflow engine has no route for Settle here. Nothing was changed. Send a message that says what to do next, or start again with the files: sf restart app ${T} --keep-files.`), refused.stdout + refused.stderr);
  assert.deepEqual([await recorded(w), (await statuses(w)).find((each) => each.startsWith(`${id}:`))], [before, `${id}:contested`]);
  const told = await runCli(w.env, ['say', 'app', T, 'Keep it as it is.']);
  assert.equal(told.code, 0, told.stdout + told.stderr);
}

async function within(w: World, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } finally {
    await stop(w.served);
  }
}

// sf serve and the job's runner stopped, the files changed, and sf serve started again.
async function restarted(w: World, change: () => Promise<void>): Promise<void> {
  await stop(w.served);
  for (const pid of await runnerPids(w.env.state)) {
    assert.ok(await killGroup(pid));
  }
  await change();
  w.served = await serve(w.env);
}

// The run's frozen workflow as another claim would have frozen it: its payload changed, the digest
// computed again and the checkpoint's with it.
async function refrozen(w: World, change: (payload: WorkflowSnapshotV1) => void): Promise<void> {
  await restarted(w, async () => {
    const { payload } = await jsonOf<{ payload: WorkflowSnapshotV1 }>(w, SNAPSHOT_FILE);
    change(payload);
    const digest = workflowSnapshotDigest(payload);
    await writeFile(fileOf(w, SNAPSHOT_FILE), `${JSON.stringify({ digest, payload }, null, 2)}\n`);
    await writeFile(fileOf(w, CHECKPOINT_FILE), JSON.stringify({ ...(await checkpointOf(w)), snapshot_digest: digest }));
    w.frozen = await readFile(fileOf(w, SNAPSHOT_FILE));
  });
}

// What a refused settlement must leave as it was.
const recorded = (w: World): Promise<string[]> => Promise.all(['ledger.json', 'events.jsonl', CHECKPOINT_FILE, 'job.json', 'decisions.jsonl'].map((name) => readFile(fileOf(w, name), 'utf8').catch(() => 'none')));

// The one pending request's ID, and an answer of the user's to it.
async function requestOf(w: World): Promise<string> {
  const listed = await runCli(w.env, ['decision', 'list', 'app', T]);
  const id = /request ([0-9a-f]{64}) /.exec(listed.stdout)?.[1];
  assert.ok(id !== undefined, listed.stdout + listed.stderr);
  return id;
}
const choices = (one: string, two: string): string => JSON.stringify([{ id: 'R1', choice: one }, { id: 'R2', choice: two }]);
const resolve = (w: World, request: string, payload: string, head = 'none'): ReturnType<typeof runCli> => runCli(w.env, ['decision', 'resolve', 'app', T, request, head, 'settle_findings', payload, 'As agreed.']);

async function offerOf(w: World): Promise<StopFindings> {
  const job = await jobOf(w);
  return stopFindings(job, await findingFacts(w.jobs, job, 'workflow', new Date()), new Date())!;
}
const post = (w: World, body: unknown): ReturnType<typeof act> => act(w.served.dashboard!, `api/jobs/app/${T}/settle`, body);

// A rule the dispute's turn breaks: the factory's own finding of the round, kept in meta.json alone;
// then meta.json without it, without its file among the judged ones, and with a delta that leaves it out.
const RULED: Options = { checks: [{ id: 'no-a', message: 'No bare a.', added_line: '^a$' }], turns: [...DISPUTE, { write: { 'a.txt': 'b\n' }, text: '| R3 | fixed | Changed now. |' }, PREPARED], reviews: [FOUND, REOPENED, CLEAN] };
type Meta = { rule_checks: { findings: unknown[] }; files: Array<{ path: string }>; commit_tree: string };
async function changedMeta(w: World, change: (saved: Meta) => Fields): Promise<void> {
  const meta = join(w.jobs.iterationDir('app', T, 2), 'meta.json');
  const saved = JSON.parse(await readFile(meta, 'utf8')) as Meta;
  assert.deepEqual([saved.rule_checks.findings.length, saved.files.some(({ path }) => path === 'a.txt')], [1, true]);
  await writeFile(meta, `${JSON.stringify({ ...saved, ...change(saved) }, null, 2)}\n`);
}
const withoutRules = (w: World): Promise<void> => changedMeta(w, (saved) => ({ rule_checks: { ...saved.rule_checks, findings: [] } }));
const withoutFile = (w: World): Promise<void> => changedMeta(w, (saved) => ({ files: saved.files.filter(({ path }) => path !== 'a.txt') }));
// The rule's file in the first iteration's list too, so a delta since then does not judge it.
async function otherDelta(w: World): Promise<void> {
  const { files } = await jsonOf<Meta>(w, 'iterations/002/meta.json');
  await writeFile(fileOf(w, 'iterations/001/meta.json'), JSON.stringify({ ...(await jsonOf<Meta>(w, 'iterations/001/meta.json')), files }));
  await changedMeta(w, (saved) => ({ delta: { from: 1, from_tree: saved.commit_tree, files: [] } }));
}

// The gate turned on since the stop, whose round ran without it: no level of it is decided yet for the iteration.
const gateSince = (w: World, level: string): Promise<void> => restarted(w, async () => {
  await codexScript(w.env, [CLEAN]);
  Object.assign(w.env.extra!, { SF_GATE: 'codex', SF_GATE_LEVEL: level, SF_CODEX: fakeCodex });
});
const levelsOf = async (w: World): Promise<unknown[]> => (await eventsOf(w)).filter((event) => event.type === 'gate_level').map((event) => [event.iteration, event.level, event.ran]);
// A dispute whose changes are documentation alone, which the gate's level then skips, with another blocker of the
// stopped round: both contests accepted, that blocker is the round's own Fix.
const DOCS_BLOCKED: Options = {
  turns: [
    { write: { 'README.md': 'hello world\n', 'guide.md': 'guard\n' }, text: 'Report of iteration 1' },
    { write: { 'notes.md': 'a\n' }, text: '| R1 | contested | The reader is checked at README.md:1 |\n| R2 | contested | The guard is at guide.md:1 |' },
    { write: { 'notes.md': 'b\n' }, text: '| R3 | fixed | Checked now. |' }, PREPARED,
  ],
  reviews: [verdict([item('README.md'), item('guide.md')]), verdict([reopened('README.md', 'R1'), reopened('guide.md', 'R2'), item('notes.md', { severity: 'blocker' })]), CLEAN],
};
// That Fix sent once, and the skipped gate's level recorded once for the stopped round's iteration, with its event, as for the Fix's own.
async function levelBesideFix(w: World): Promise<void> {
  await reached(w.jobs, isReady);
  await onWorkflow(w);
  assert.deepEqual([await statuses(w), await fixesOf(w)], [['R1:accepted_risk', 'R2:accepted_risk', 'R3:fixed'], [1, 2]]);
  assert.deepEqual(await levelsOf(w), [[2, 'none', false], [3, 'none', false]]);
  const { at, level, ran } = await jsonOf<Fields>(w, 'iterations/002/gate-level.json');
  assert.deepEqual([(await eventsOf(w)).find((event) => event.type === 'gate_level')!.ts, level, ran], [at, 'none', false]);
}

describe('a dispute settled on the workflow engine', { concurrency: 8 }, () => {
  test('sf settle, all accepted: the first choice keeps the stop with the other due; the last goes on to Clean with no new review, unpinned, its usage carried; nothing is pushed while the user\'s Approve is withheld, and the approved commit is',TIMEOUT, async () => {
    const w = await disputed('accept', { reviews: [FOUND, REOPENED, CLEAN], origin: true });
    await within(w, async () => {
      const stopped = await jobOf(w);
      const before = await checkpointOf(w);
      const bound = await readFile(fileOf(w, claudeResult(before)));
      await settled(w, 'R1', 'accept', 'Rare.');
      const held = await jobOf(w);
      assert.deepEqual([held.state, held.error, held.updated_at], ['needs_human', stopped.error, stopped.updated_at], 'the original stop');
      assert.deepEqual(await statuses(w), ['R1:accepted_risk', 'R2:contested']);
      assert.deepEqual((await settlesOf(w)).map((event) => event.id), ['R1']);
      assert.equal((await checkpointOf(w)).continuations, undefined);
      assert.deepEqual((await offerOf(w)).findings.map((finding) => finding.id), ['R2']);
      const again = await settle(w, 'R1', 'fix');
      assert.deepEqual([again.code, /R1/.test(again.stderr)], [1, true], again.stdout + again.stderr);

      await settled(w, 'R2', 'accept', 'Rare', 'too.');
      const ready = await reached(w.jobs, isReady);
      const after = await onWorkflow(w);
      assert.deepEqual(await statuses(w), ['R1:accepted_risk', 'R2:accepted_risk']);
      assert.deepEqual((await settlesOf(w)).map((event) => [event.id, event.decision]), [['R1', 'accept'], ['R2', 'accept']]);
      assert.equal((await reviewLog(w.env)).length, 2, 'no new review');
      assert.equal(entered(after, before.position.attempt!)[0], 'clean');
      assert.deepEqual(Object.keys(after.continuations!), [`command:settle:${before.position.attempt}`]);
      assert.deepEqual(after.attempts[before.position.attempt!], before.attempts[before.position.attempt!], 'the stopped attempt is kept');
      assert.ok(after.usage.claude_usd.total >= before.usage.claude_usd.total && before.usage.claude_usd.total > 0, 'the usage is carried');
      assert.deepEqual(await readFile(fileOf(w, claudeResult(before))), bound, 'the reviewer\'s result is kept');
      assert.equal(await w.jobs.readGateOverride('app', T, 2), undefined);
      assert.deepEqual([await fixesOf(w), ready.mr], [[1], null]);
      // Nothing is pushed while the Approve is withheld, another pickup included; given, the same job is pushed.
      const pushed = (): string => git(w.repo, 'ls-remote', 'origin', `refs/heads/${ready.branch}`).trim();
      await restarted(w, async () => undefined);
      await new Promise((done) => setTimeout(done, 1_500));
      assert.deepEqual([(await jobOf(w)).state, pushed()], ['ready_for_human_review', '']);
      const unnamed = await runCli(w.env, ['approve', 'app', T]);
      assert.equal(unnamed.code, 1, unnamed.stdout);
      const commit = /needs your approval of this run and of the commit it sends \(([0-9a-f]{40})\)/.exec(unnamed.stderr)?.[1];
      assert.deepEqual([typeof commit, (await jobOf(w)).state, pushed()], ['string', 'ready_for_human_review', ''], unnamed.stderr);
      const approved = await runCli(w.env, ['approve', '--commit', commit!, 'app', T]);
      assert.equal(approved.code, 0, approved.stdout + approved.stderr);
      const done = await reached(w.jobs, (job) => job.state === 'pushed');
      assert.equal(pushed().split(/\s/u)[0], done.prepared_commit);
    });
  });

  // The MR text turn is held while the evidence of the checks, which ran before it, is made stale.
  const HELD_TEXT = { ...PREPARED, startFile: 'text-started', waitFile: 'text-release' };
  const beforeTheFloor = async (w: World, change: () => Promise<void>): Promise<void> => {
    await settled(w, 'R1', 'accept');
    await settled(w, 'R2', 'accept');
    await begun(w.env, 'text-started');
    await change();
    await writeFile(join(w.env.home, 'text-release'), '');
  };
  for (const kind of ['tests', 'e2e'] as const) {
    test(`all accepted, the ${kind} evidence of another tree by the time of the quality floor: workflow_floor_unmet naming it, nothing committed or pushed, unpinned`, TIMEOUT, async () => {
      const w = await disputed(`floor-${kind}`, { turns: [...DISPUTE, HELD_TEXT], e2e: 'echo e2e passed', origin: true });
      await within(w, async () => {
        await beforeTheFloor(w, async () => {
          const record = await w.jobs.readTests('app', T, 2, kind);
          assert.equal(record?.outcome, 'passed');
          await w.jobs.writeTests('app', T, 2, { ...record!, tree: 'a'.repeat(40) }, kind);
        });
        const job = await reached(w.jobs, atStop('workflow_floor_unmet'));
        assert.match(job.error!.message, new RegExp(`The quality floor is not met before the commit \\(${kind}: no_reusable_pass`));
        assert.equal(job.prepared_commit ?? null, null);
        assert.equal(git(w.repo, 'ls-remote', 'origin', `refs/heads/${job.branch}`), '');
        const approved = await runCli(w.env, ['approve', 'app', T]);
        assert.equal(approved.code, 1, approved.stdout);
        await onWorkflow(w);
        assert.deepEqual(await statuses(w), ['R1:accepted_risk', 'R2:accepted_risk']);
      });
    });
  }

  test('all accepted, the worktree changed after its tests and E2E run: the review, the tests and the E2E run are done again on the new tree before the commit', TIMEOUT, async () => {
    const w = await disputed('floor-tree', { turns: [...DISPUTE, HELD_TEXT], reviews: [FOUND, REOPENED, CLEAN], e2e: 'echo e2e passed' });
    await within(w, async () => {
      const counted = async (): Promise<number[]> => {
        const events = await eventsOf(w);
        return [(await reviewLog(w.env)).length, ...['tests_started', 'e2e_started'].map((type) => events.filter((event) => event.type === type).length)];
      };
      await beforeTheFloor(w, async () => {
        assert.deepEqual(await counted(), [2, 1, 1], 'checked once, on the tree both reviews read');
        await writeFile(join((await jobOf(w)).worktree!, 'late.txt'), 'late\n');
      });
      await reached(w.jobs, isReady);
      assert.deepEqual(await counted(), [3, 2, 2]);
      // The delivery's own rebuild of a tree changed after its checks stays on the workflow.
      assert.deepEqual([(await jobOf(w)).workflow_superseded, Object.values((await checkpointOf(w)).continuations!).every((record) => record.continued_at !== null)], [undefined, true]);
    });
  });

  test('sf settle, all to fix, at a round limit of 1: the user\'s one Fix of both is sent in the same session with the frozen model, then a fresh review with its frozen model and hook, the tests and the E2E run', TIMEOUT, async () => {
    const hook = '#!/bin/sh\necho \'{"schema_version":1}\'\n';
    const w = await disputed('fix', {
      turns: [...DISPUTE, FIXED, PREPARED], reviews: [FOUND, REOPENED, CLEAN], e2e: 'echo e2e passed', extra: { SF_MAX_ITERATIONS: '1' }, hook,
      overlay: OVERLAY('bindings:', '  hooks:', `    lint: {script: lint, sha256: ${createHash('sha256').update(hook).digest('hex')}, timeout_ms: 30000}`, 'steps:', '  fix:', '    model: own-fix', '  claude_review:', '    model: own-review', '    hooks: {after: [lint]}'),
    });
    await within(w, async () => {
      const before = await checkpointOf(w);
      // The workspace's overlay changed since: the claim's frozen one stays.
      await writeFile(join(w.env.config, 'workflows', 'app.yaml'), OVERLAY('steps:', '  fix:', '    model: other-fix', '  claude_review:', '    model: other-review'));
      await settled(w, 'R1', 'fix', 'Check', 'it.');
      await settled(w, 'R2', 'fix');
      await reached(w.jobs, isReady);
      const after = await onWorkflow(w);
      assert.deepEqual(await fixesOf(w), [1, 2]);
      const fix = await fixText(w, 2);
      assert.match(fix, /Review by the user: .*R1, R2 to fix\./);
      assert.match(fix, /\[R1, major\].*Check it\./);
      assert.match(fix, /\[R2, major\]/);
      assert.deepEqual(await statuses(w), ['R1:fixed', 'R2:fixed']);
      assert.deepEqual(entered(after, before.position.attempt!).slice(0, 3), ['fix', 'review_round', 'clean']);
      const runs = await fakeLog(w.env);
      assert.equal(new Set(runs.map((run) => run.sessionId)).size, 1, 'the Implementer\'s session goes on');
      const reviews = await reviewLog(w.env);
      assert.deepEqual([reviews.length, runs[2]!.argv.join(' ').includes('own-fix'), reviews[2]!.argv.join(' ').includes('own-review')], [3, true, true]);
      assert.deepEqual((after.hook_receipts ?? []).map((receipt) => receipt.outcome), ['ok', 'ok', 'ok'], 'the hook ran after each review');
      assert.deepEqual([(await jsonOf<Fields>(w, 'tests-3.json')).outcome, (await jsonOf<Fields>(w, 'e2e-3.json')).outcome], ['passed', 'passed']);
      assert.deepEqual(after.counters.edgeUses, before.counters.edgeUses, 'the user\'s Fix uses no review_fix');
    });
  });

  test('sf settle, mixed, with the Codex gate deciding: the accepted risk stays out of the Fix and of the next gate\'s findings, which the fresh round reviews', TIMEOUT, async () => {
    const w = await disputed('mixed', { turns: [...DISPUTE, FIXED, PREPARED], reviews: [CLEAN, CLEAN, CLEAN], codex: [FOUND, REOPENED, verdict([reopened('README.md', 'R1')])] });
    await within(w, async () => {
      await settled(w, 'R1', 'accept', 'Rare.');
      await settled(w, 'R2', 'fix');
      await reached(w.jobs, isReady);
      await onWorkflow(w);
      const fix = await fixText(w, 2);
      assert.deepEqual([/\[R2, major\]/.test(fix), /\[R1,/.test(fix)], [true, false], fix);
      assert.deepEqual(await statuses(w), ['R1:accepted_risk', 'R2:fixed']);
      assert.deepEqual([(await reviewLog(w.env)).length, (await codexLog(w.env)).length], [3, 3]);
    });
  });

  test('sf settle, all accepted, the gate\'s verdict and the review\'s bound to this tree: Clean with neither run again and no gate override', TIMEOUT, async () => {
    const w = await disputed('gate-accept', { reviews: [CLEAN, CLEAN], codex: [FOUND, REOPENED] });
    await within(w, async () => {
      await settled(w, 'R1', 'accept');
      await settled(w, 'R2', 'accept');
      await reached(w.jobs, isReady);
      await onWorkflow(w);
      assert.deepEqual([(await reviewLog(w.env)).length, (await codexLog(w.env)).length, await w.jobs.readGateOverride('app', T, 2)], [2, 2, undefined]);
    });
  });

  test('sf settle, all accepted, another blocker open: it is the review\'s own Fix (review_fix used once), without the accepted risks; failed tests are a Tests Fix, never delivered', TIMEOUT, async () => {
    const w = await disputed('unrelated', {
      turns: [...DISPUTE, { write: { 'a.txt': 'b\n' }, text: '| R3 | fixed | Checked now. |' }, { write: { 'ok.txt': 'ok\n' }, text: 'Tests fixed.' }, PREPARED],
      reviews: [FOUND, verdict([...AGAIN, item('a.txt', { severity: 'blocker' })]), CLEAN, CLEAN], test: 'test -f ok.txt',
    });
    await within(w, async () => {
      const before = await checkpointOf(w);
      await settled(w, 'R1', 'accept');
      await settled(w, 'R2', 'accept');
      await reached(w.jobs, isReady);
      const after = await onWorkflow(w);
      const [fix, tests] = [await fixText(w, 2), await fixText(w, 3)];
      assert.deepEqual([/\[R3, blocker\]/.test(fix), /\[R[12],/.test(fix)], [true, false], fix);
      assert.ok(!/\[R[12],/.test(tests), tests);
      assert.deepEqual(await statuses(w), ['R1:accepted_risk', 'R2:accepted_risk', 'R3:fixed']);
      assert.deepEqual([(await jsonOf<Fields>(w, 'tests-3.json')).outcome, (await jsonOf<Fields>(w, 'tests-4.json')).outcome], ['failed', 'passed']);
      const uses = (checkpoint: WorkflowCheckpointV1): number => Object.values(checkpoint.counters.edgeUses).reduce<number>((sum, count) => sum + (count ?? 0), 0);
      assert.equal(entered(after, before.position.attempt!)[0], 'fix');
      assert.ok(uses(after) > uses(before));
    });
  });

  for (const [name, one, two, ledger] of [['accept', 'accept_risk', 'accept_risk', ['R1:accepted_risk', 'R2:accepted_risk']], ['fix', 'must_fix', 'must_fix', ['R1:fixed', 'R2:fixed']], ['mixed', 'accept_risk', 'must_fix', ['R1:accepted_risk', 'R2:fixed']]] as const) {
    test(`sf decision resolve, ${name}: one consumed resolution leads ${name === 'accept' ? 'to Clean with no new review' : 'to one Fix and a fresh review'}, one settle event per entry, unpinned`, TIMEOUT, async () => {
      const w = await disputed(`decision-${name}`, { overlay: BOUND, code: 'decision_requested', turns: [...DISPUTE, ...(name === 'accept' ? [] : [FIXED]), PREPARED], reviews: [FOUND, REOPENED, CLEAN] });
      await within(w, async () => {
        const before = await checkpointOf(w);
        const request = await requestOf(w);
        if (name === 'accept') {
          // Refused with nothing written: a stale head, a payload that leaves a finding out, then a reviewer's result changed since.
          const saved = await recorded(w);
          const stale = await resolve(w, request, choices(one, two), 'a'.repeat(64));
          assert.match(stale.stderr, /was answered meanwhile; list it again/);
          assert.equal((await resolve(w, request, JSON.stringify([{ id: 'R1', choice: one }]))).code, 1);
          const bound = fileOf(w, claudeResult(before));
          await rename(bound, `${bound}.away`);
          assert.equal((await resolve(w, request, choices(one, two))).code, 1);
          await rename(`${bound}.away`, bound);
          assert.deepEqual(await recorded(w), saved);
        }
        const answered = await resolve(w, request, choices(one, two));
        assert.equal(answered.code, 0, answered.stdout + answered.stderr);
        await reached(w.jobs, isReady);
        const after = await onWorkflow(w);
        const entry = after.decision_requests![request]!;
        assert.deepEqual([entry.continued, entry.resolutions.length, Object.keys(after.continuations!)], [true, 1, [`decision:${entry.consumed}`]]);
        assert.deepEqual(await statuses(w), ledger);
        assert.deepEqual((await settlesOf(w)).map((event) => event.id), ['R1', 'R2']);
        assert.equal(entered(after, before.position.attempt!)[0], name === 'accept' ? 'clean' : 'fix');
        assert.deepEqual([(await reviewLog(w.env)).length, await fixesOf(w)], name === 'accept' ? [2, [1]] : [3, [1, 2]]);
      });
    });
  }

  for (const [name, ticked, ledger] of [['fix', ['R1', 'R2'], ['R1:fixed', 'R2:fixed']], ['mixed', ['R2'], ['R1:accepted_risk', 'R2:fixed']]] as const) {
    test(`the dashboard's Settle, ${name}: the ticked findings are one Fix with the note, the others accepted risks; one Settle event and one on the Goals page, unpinned`, TIMEOUT, async () => {
      const w = await disputed(`batch-${name}`, { turns: [...DISPUTE, FIXED, PREPARED], reviews: [FOUND, REOPENED, CLEAN] });
      await within(w, async () => {
        const before = await checkpointOf(w);
        const offer = await offerOf(w);
        assert.deepEqual(offer.findings.map((finding) => finding.id), ['R1', 'R2']);
        const saved = await recorded(w);
        for (const [body, status, code] of [[{ offer_id: 'f'.repeat(24), selected_ids: ['R1'] }, 409, 'invalid_state'], [{ offer_id: offer.offer_id, selected_ids: ['R9'] }, 400, 'invalid_content'], [{ offer_id: offer.offer_id, selected_ids: [] }, 400, 'invalid_content']] as const) {
          const refusal = await post(w, body);
          assert.deepEqual([refusal.status, (JSON.parse(refusal.body) as { error: { code: string } }).error.code], [status, code], refusal.body);
        }
        assert.deepEqual(await recorded(w), saved);
        const done = await post(w, { offer_id: offer.offer_id, selected_ids: ticked, note: 'Greet in German.' });
        assert.deepEqual([done.status, JSON.parse(done.body)], [200, { ok: true, result: { state: 'working' } }]);
        await reached(w.jobs, isReady);
        const after = await onWorkflow(w);
        assert.deepEqual(await statuses(w), ledger);
        assert.deepEqual((await settlesOf(w)).map((event) => [event.id, event.offer_id]), [[undefined, offer.offer_id]]);
        const fix = await fixText(w, 2);
        assert.deepEqual([/\[R1, major\]/.test(fix), /\[R2, major\].*Greet in German\./.test(fix), await fixesOf(w)], [name === 'fix', true, [1, 2]], fix);
        assert.equal(entered(after, before.position.attempt!)[0], 'fix');
        assert.equal(userActionsOf(await new GoalsRecords(w.jobs).job({ workspace: 'app', name: T, archived: false, job: await jobOf(w) })).settle, 1);
      });
    });
  }

  test('one finding settled to fix by sf settle, then the other ticked in the dashboard: one Fix with both, each with its note', TIMEOUT, async () => {
    const w = await disputed('batch-after', { turns: [...DISPUTE, FIXED, PREPARED], reviews: [FOUND, REOPENED, CLEAN] });
    await within(w, async () => {
      await settled(w, 'R1', 'fix', 'Greet by name.');
      const offer = await offerOf(w);
      assert.deepEqual(offer.findings.map((finding) => finding.id), ['R2']);
      const done = await post(w, { offer_id: offer.offer_id, selected_ids: ['R2'], note: 'Greet in German.' });
      assert.deepEqual([done.status, JSON.parse(done.body)], [200, { ok: true, result: { state: 'working' } }]);
      assert.deepEqual((await w.jobs.readLedger('app', T)).map((entry) => [entry.status, entry.asked]), [['user_fix', 2], ['user_fix', 2]]);
      await reached(w.jobs, isReady);
      await onWorkflow(w);
      const fix = await fixText(w, 2);
      assert.deepEqual([/R1, R2 to fix\./.test(fix), /\[R1, major\].*Greet by name\./.test(fix), /\[R2, major\].*Greet in German\./.test(fix)], [true, true, true], fix);
      assert.deepEqual([await fixesOf(w), await statuses(w), (await settlesOf(w)).map((event) => event.id ?? event.offer_id)], [[1, 2], ['R1:fixed', 'R2:fixed'], ['R1', offer.offer_id]]);
    });
  });

  // The hook of the Claude review: it returns a blocker while a.txt holds the line the dispute's turn wrote.
  const BLOCKING_HOOK = '#!/bin/sh\nif grep -qx a a.txt 2>/dev/null; then echo \'{"schema_version":1,"findings":[{"severity":"blocker","path":"a.txt","line":1,"text":"a.txt greets nobody."}]}\'; else echo \'{"schema_version":1}\'; fi\n';
  const HOOKED: Options = {
    hook: BLOCKING_HOOK, turns: [...DISPUTE, { write: { 'a.txt': 'b\n' }, text: '| R3 | fixed | Checked now. |' }, PREPARED], reviews: [FOUND, REOPENED, CLEAN],
    overlay: OVERLAY('bindings:', '  hooks:', `    lint: {script: lint, sha256: ${createHash('sha256').update(BLOCKING_HOOK).digest('hex')}, timeout_ms: 30000}`, 'steps:', '  claude_review:', '    hooks: {after: [lint]}'),
  };
  test('all accepted beside a blocker the review\'s hook returned: never Clean on the review alone; the hook\'s finding is the round\'s own Fix, then a fresh review', TIMEOUT, async () => {
    const w = await disputed('hook-blocker', HOOKED);
    await within(w, async () => {
      const before = await checkpointOf(w);
      assert.deepEqual((before.hook_receipts ?? []).map((receipt) => receipt.additions?.findings.length), [0, 1]);
      await settled(w, 'R1', 'accept');
      await settled(w, 'R2', 'accept');
      await reached(w.jobs, isReady);
      const after = await onWorkflow(w);
      assert.deepEqual(entered(after, before.position.attempt!).slice(0, 3), ['fix', 'review_round', 'clean']);
      const fix = await fixText(w, 2);
      assert.match(fix, /\[R3, blocker\] `a\.txt:1`: a\.txt greets nobody\. Expected: The workflow's hook lint no longer returns it\./);
      assert.ok(!/\[R[12],/.test(fix), fix);
      assert.deepEqual([await statuses(w), (await reviewLog(w.env)).length], [['R1:accepted_risk', 'R2:accepted_risk', 'R3:fixed'], 3]);
    });
  });

  test('all accepted beside a finding of the rule checks: refused while meta.json no longer gives it (the finding, its judged file, or the delta changed); whole again, it is the round\'s own Fix', TIMEOUT, async () => {
    const w = await disputed('rule', RULED);
    await within(w, async () => {
      await settled(w, 'R1', 'accept');
      const meta = join(w.jobs.iterationDir('app', T, 2), 'meta.json');
      const text = await readFile(meta, 'utf8');
      const first = await readFile(fileOf(w, 'iterations/001/meta.json'), 'utf8');
      const saved = await recorded(w);
      for (const change of [withoutRules, withoutFile, otherDelta]) {
        await change(w);
        const answer = await settle(w, 'R2', 'accept');
        assert.equal(answer.code, 1, answer.stdout);
        assert.match(answer.stderr, /The settlement cannot go on: the iteration's meta\.json no longer gives the findings of the stopped round\. Nothing was changed\./);
        assert.deepEqual(await recorded(w), saved);
        await writeFile(meta, text);
        await writeFile(fileOf(w, 'iterations/001/meta.json'), first);
      }
      await settled(w, 'R2', 'accept');
      await reached(w.jobs, isReady);
      await onWorkflow(w);
      assert.match(await fixText(w, 2), /\[R3, major\] `a\.txt`: Breaks the workspace's rule no-a\./);
      assert.deepEqual(await statuses(w), ['R1:accepted_risk', 'R2:accepted_risk', 'R3:fixed']);
    });
  });

  test('a decision\'s answer beside a finding of the rule checks: refused, not recorded, while its file is no longer among meta.json\'s judged ones', TIMEOUT, async () => {
    const w = await disputed('decision-rule', { ...RULED, overlay: BOUND, code: 'decision_requested' });
    await within(w, async () => {
      const request = await requestOf(w);
      await withoutFile(w);
      const saved = await recorded(w);
      const answer = await resolve(w, request, choices('accept_risk', 'accept_risk'));
      assert.equal(answer.code, 1, answer.stdout);
      assert.match(answer.stderr, /meta\.json no longer gives the findings of the stopped round\. Nothing was changed\./);
      assert.deepEqual(await recorded(w), saved);
    });
  });

  test('all accepted, a rule finding of the first Fix left open by an iteration whose rules could not run: the round\'s own Fix, never Clean with it open', TIMEOUT, async () => {
    const rules = [{ id: 'no-a', message: 'No bare a.', added_line: '^a$' }];
    const checks = (env: Env, app: unknown[]): Promise<void> => writeFile(join(env.config, 'checks.json'), JSON.stringify({ version: 1, workspaces: { app } }));
    const w = await disputed('rule-open', {
      checks: rules, reviews: [FOUND, REOPENED, CLEAN],
      turns: [
        { ...DISPUTE[0]!, write: { ...DISPUTE[0]!.write, 'a.txt': 'a\n' } }, { ...DISPUTE[1]!, write: { 'b.txt': 'b\n' }, startFile: 'contest-started', waitFile: 'contest-release' },
        { write: { 'a.txt': 'b\n' }, text: '| R3 | fixed | Changed now. |' }, PREPARED,
      ],
      meanwhile: async (env) => {
        await begun(env, 'contest-started');
        await checks(env, []);
        await writeFile(join(env.home, 'contest-release'), '');
      },
    });
    await within(w, async () => {
      assert.deepEqual(await statuses(w), ['R1:contested', 'R2:contested', 'R3:open']);
      await checks(w.env, rules);
      const before = await checkpointOf(w);
      await settled(w, 'R1', 'accept');
      await settled(w, 'R2', 'accept');
      await reached(w.jobs, isReady);
      assert.deepEqual(entered(await onWorkflow(w), before.position.attempt!).slice(0, 3), ['fix', 'review_round', 'clean']);
      const fix = await fixText(w, 2);
      assert.deepEqual([/\[R3, major\] `a\.txt`: Breaks the workspace's rule no-a\./.test(fix), /\[R[12],/.test(fix)], [true, false], fix);
      assert.deepEqual([await statuses(w), (await reviewLog(w.env)).length], [['R1:accepted_risk', 'R2:accepted_risk', 'R3:fixed'], 3]);
    });
  });

  test('the dashboard\'s offer showing a finding of a gate.json that took no part in the round: refused, ticked or not, the ledger unchanged; without that file the reloaded offer is settled', TIMEOUT, async () => {
    const w = await disputed('batch-stray', { turns: [...DISPUTE, FIXED, PREPARED], reviews: [FOUND, REOPENED, CLEAN] });
    await within(w, async () => {
      const gate = join(w.jobs.iterationDir('app', T, 2), 'gate.json');
      await writeFile(gate, `${JSON.stringify({
        reviewer: 'codex', verdict: 'fix', summary: 'Read.', items: [item('a.txt')], accepted_sensitive: [], tokens: { input: 1, cached_input: 0, output: 1 }, started_at: '2026-12-14T10:00:00.000Z', ended_at: '2026-12-14T10:01:00.000Z',
        result_attempt: { id: '20261214T100000000Z-00000000', path: 'iterations/002/gate.result-20261214T100000000Z-00000000.json' },
      }, null, 2)}\n`);
      const shown = await offerOf(w);
      const stray = shown.findings.find((finding) => finding.path === 'a.txt')!.id;
      const saved = await recorded(w);
      for (const ids of [['R1', 'R2', stray], ['R1', 'R2']]) {
        const refusal = await post(w, { offer_id: shown.offer_id, selected_ids: ids });
        const { error } = JSON.parse(refusal.body) as { error: { code: string; message: string } };
        assert.deepEqual([refusal.status, error.code], [409, 'invalid_state'], refusal.body);
        assert.match(error.message, /a reviewer that took no part in the stopped round/);
        assert.deepEqual(await recorded(w), saved);
      }
      await unlink(gate);
      const done = await post(w, { offer_id: (await offerOf(w)).offer_id, selected_ids: ['R1', 'R2'] });
      assert.equal(done.status, 200, done.body);
      await reached(w.jobs, isReady);
      await onWorkflow(w);
      assert.deepEqual(await statuses(w), ['R1:fixed', 'R2:fixed']);
    });
  });

  test('a supported route without its proof is refused (invalid_state, the reason named) with nothing written: a reviewer\'s result missing or changed, the round\'s own record, an interrupted read of review.json, a digest the stop did not record; whole again, it goes on', TIMEOUT, async () => {
    const w = await disputed('stale', {});
    await within(w, async () => {
      await settled(w, 'R1', 'accept');
      const result = fileOf(w, claudeResult(await checkpointOf(w)));
      const review = join(w.jobs.iterationDir('app', T, 2), 'review.json');
      const refusedNow = async (what: string): Promise<void> => {
        const saved = await recorded(w);
        for (const decision of ['accept', 'fix'] as const) {
          const answer = await settle(w, 'R2', decision);
          assert.equal(answer.code, 1, what);
          assert.match(answer.stderr, /The settlement cannot go on: .*Nothing was changed\./, what);
        }
        assert.deepEqual(await recorded(w), saved, what);
      };
      await rename(result, `${result}.away`);
      await refusedNow('the result missing');
      await writeFile(result, (await readFile(`${result}.away`, 'utf8')).replace('still greets', 'never greets'));
      await refusedNow('the result changed');
      await rename(`${result}.away`, result);
      const text = await readFile(review, 'utf8');
      await writeFile(review, text.slice(0, 20));
      await refusedNow('review.json cut off');
      await writeFile(review, text.replace(/("result_attempt":\s*\{[^}]*"id":\s*")[^"]*/, '$1another'));
      await refusedNow('review.json of another attempt');
      // Its attempt kept, what it says changed: a finding left out, and a sensitive path accepted that the review did not.
      type Saved = { items: unknown[]; accepted_sensitive: unknown[] };
      const rewrite = (change: (record: Saved) => Partial<Saved>): Promise<void> => {
        const record = JSON.parse(text) as Saved;
        return writeFile(review, `${JSON.stringify({ ...record, ...change(record) }, null, 2)}\n`);
      };
      await rewrite((record) => ({ items: record.items.slice(1) }));
      await refusedNow('a finding of review.json left out');
      await rewrite(() => ({ accepted_sensitive: [{ path: 'package.json', reason: 'Fine.' }] }));
      await refusedNow('an accepted path added to review.json');
      // The stop's row without a file's digest: a changed `reopens`, which no result keeps, is no longer seen; refused with the file changed or not.
      type Row = { to: string; results?: Array<{ path: string }> };
      const logged = await readFile(fileOf(w, 'decisions.jsonl'), 'utf8');
      const rows = logged.trim().split('\n').map((line) => JSON.parse(line) as Row);
      const last = rows.findLastIndex((row) => row.to === 'needs_human');
      const unnamed = (name: string): Promise<void> => writeFile(fileOf(w, 'decisions.jsonl'),
        rows.map((row, index) => `${JSON.stringify(index !== last ? row : { ...row, results: row.results!.filter(({ path }) => !path.includes(name)) })}\n`).join(''));
      await unnamed('/review.json');
      await rewrite((record) => ({ items: (record.items as Fields[]).map(({ reopens: _reopens, ...rest }) => rest) }));
      await refusedNow('no digest of review.json, its reopens left out');
      await writeFile(review, text);
      await refusedNow('no digest of review.json');
      await unnamed('review-round-');
      await refusedNow('no digest of the capture');
      await writeFile(fileOf(w, 'decisions.jsonl'), logged);
      // The round's capture itself, which the stop's decision row names.
      const capture = fileOf(w, rows.findLast((row) => row.to === 'needs_human')!.results!.find(({ path }) => path.includes('review-round-'))!.path);
      const round = await readFile(capture, 'utf8');
      await writeFile(capture, `${round.trimEnd()} \n`);
      await refusedNow('the capture changed');
      await writeFile(capture, round);
      await settled(w, 'R2', 'accept');
      await reached(w.jobs, isReady);
      await onWorkflow(w);
    });
  });

  test('a frozen budget spent refuses the last settlement: the user\'s Fix is not sent, the run keeps its workflow', TIMEOUT, async () => {
    const w = await disputed('budget', {});
    await within(w, async () => {
      await refrozen(w, (payload) => {
        payload.workflow.limits.cost_usd = 0.000001;
      });
      await settled(w, 'R1', 'fix');
      const saved = await statuses(w);
      const refusal = await settle(w, 'R2', 'fix');
      assert.equal(refusal.code, 1, refusal.stdout);
      assert.deepEqual([await statuses(w), await fixesOf(w), (await fakeLog(w.env)).length], [saved, [1], 2], refusal.stderr);
      await onWorkflow(w);
    });
  });

  test('a frozen budget spent refuses a decision\'s Fix before its answer is recorded', TIMEOUT, async () => {
    const w = await disputed('decision-budget', { overlay: BOUND, code: 'decision_requested' });
    await within(w, async () => {
      await refrozen(w, (payload) => {
        payload.workflow.limits.cost_usd = 0.000001;
      });
      // The request as made on that frozen workflow.
      await restarted(w, async () => {
        const checkpoint = await checkpointOf(w);
        const [entry] = Object.values(checkpoint.decision_requests!);
        const made = { ...entry!.request, snapshot_digest: checkpoint.snapshot_digest };
        const id = requestId(made);
        await writeFile(fileOf(w, CHECKPOINT_FILE), JSON.stringify({ ...checkpoint, decision_requests: { [id]: { ...entry!, request: { ...made, id } } } }));
      });
      const request = await requestOf(w);
      const saved = await recorded(w);
      const refusal = await resolve(w, request, choices('must_fix', 'must_fix'));
      assert.equal(refusal.code, 1, refusal.stdout);
      assert.match(refusal.stderr, /The settlement cannot go on: .*cost.*Nothing was changed\./i);
      assert.deepEqual(await recorded(w), saved);
    });
  });

  // An answer without a route: refused with its text, and the job's records as they were, no gate level decided for the iteration.
  async function unrouted(w: World, request: string, payload: string, iteration: number): Promise<void> {
    const files = async (): Promise<unknown[]> => [await recorded(w), (await readdir(w.jobs.iterationDir('app', T, iteration))).toSorted(), await readFile(join(w.jobs.iterationDir('app', T, iteration), 'meta.json'), 'utf8')];
    const saved = await files();
    const refusal = await resolve(w, request, payload);
    assert.equal(refusal.code, 1, refusal.stdout);
    assert.ok(refusal.stderr.includes(noAnswerRoute({ workspace: 'app', ticket: T }, 'settle_findings').message), refusal.stderr);
    assert.deepEqual(await files(), saved);
    assert.equal(await requestOf(w), request, 'still to answer');
  }
  const again = (w: World, request: string): ReturnType<typeof runCli> => runCli(w.env, ['decision', 'resolve', 'app', T, request, 'none', 'rerun_review', 'null', 'Look again.']);

  test('a decision\'s answer that accepts all, the gate turned on since the stop: refused with no gate level recorded while the gate would have to run; a new review then runs both', TIMEOUT, async () => {
    const w = await disputed('gate-since', { overlay: BOUND, code: 'decision_requested', reviews: [FOUND, REOPENED, CLEAN] });
    await within(w, async () => {
      await gateSince(w, 'full');
      const request = await requestOf(w);
      await unrouted(w, request, choices('accept_risk', 'accept_risk'), 2);
      const other = await again(w, request);
      assert.equal(other.code, 0, other.stdout + other.stderr);
      await reached(w.jobs, isReady);
      await onWorkflow(w);
      assert.deepEqual([await levelsOf(w), (await reviewLog(w.env)).length, (await codexLog(w.env)).length], [[[2, 'full', true]], 3, 1]);
    });
  });

  test('a decision\'s answer that accepts all, the gate turned on since the stop at a level that skips it: on to Clean on the review alone, the level recorded once by the round', TIMEOUT, async () => {
    const turns = [
      { write: { 'README.md': 'hello world\n', 'guide.md': 'guard\n' }, text: 'Report of iteration 1' },
      { write: { 'notes.md': 'a\n' }, text: '| R1 | contested | The reader is checked at README.md:1 |\n| R2 | contested | The guard is at guide.md:1 |' }, PREPARED,
    ];
    const w = await disputed('gate-skipped', { overlay: BOUND, code: 'decision_requested', turns, reviews: [verdict([item('README.md'), item('guide.md')]), verdict([reopened('README.md', 'R1'), reopened('guide.md', 'R2')])] });
    await within(w, async () => {
      await gateSince(w, 'auto');
      const answered = await resolve(w, await requestOf(w), choices('accept_risk', 'accept_risk'));
      assert.equal(answered.code, 0, answered.stdout + answered.stderr);
      await reached(w.jobs, isReady);
      await onWorkflow(w);
      assert.deepEqual([await statuses(w), await levelsOf(w), (await reviewLog(w.env)).length, await codexLog(w.env).catch(() => 'never ran')], [['R1:accepted_risk', 'R2:accepted_risk'], [[2, 'none', false]], 2, 'never ran']);
    });
  });

  test('a dispute settled all accepted beside another blocker, the gate turned on since the stop at a level that skips it: the stored round is its own Fix, and the level of its iteration is recorded once, with its event', TIMEOUT, async () => {
    const w = await disputed('gate-skipped-fix', DOCS_BLOCKED);
    await within(w, async () => {
      await gateSince(w, 'auto');
      await settled(w, 'R1', 'accept');
      await settled(w, 'R2', 'accept');
      await levelBesideFix(w);
    });
  });

  test('a decision\'s answer to an escalation that leaves the contests of an earlier dispute unsettled: refused with nothing recorded, whatever its choice; a new review then goes on', TIMEOUT, async () => {
    // The dispute answered by a new review, which raises another finding; its Fix turn asks the user about that one.
    const w = await disputed('left-over', { overlay: BOUND, code: 'decision_requested', turns: [...DISPUTE, { text: '| R3 | escalated | Which reader? |' }, PREPARED], reviews: [FOUND, REOPENED, verdict([item('a.txt')]), CLEAN] });
    await within(w, async () => {
      const first = await again(w, await requestOf(w));
      assert.equal(first.code, 0, first.stdout + first.stderr);
      await reached(w.jobs, (job) => job.iteration === 3 && atStop('decision_requested')(job));
      const request = await requestOf(w);
      const entry = (await checkpointOf(w)).decision_requests![request]!;
      assert.deepEqual([entry.request.cause, await statuses(w)], [{ kind: 'dispute', code: 'escalated', ledger_ids: ['R3'] }, ['R1:contested', 'R2:contested', 'R3:escalated']]);
      for (const choice of ['accept_risk', 'must_fix']) {
        await unrouted(w, request, one('R3', choice), 3);
      }
      const other = await again(w, request);
      assert.equal(other.code, 0, other.stdout + other.stderr);
      await reached(w.jobs, isReady);
      await onWorkflow(w);
    });
  });

  test('all accepted without a verdict of the gate the round needs, or on a worktree changed since the reviews, is refused, the finding open: a message goes on, and the whole round runs', { timeout: 300_000 }, async () => {
    const gate = await disputed('no-gate', { turns: [...DISPUTE, FIXED, PREPARED], reviews: [FOUND, REOPENED, CLEAN] });
    await within(gate, async () => {
      // The gate turned on since the stop: the round has no verdict of it.
      await restarted(gate, async () => {
        await codexScript(gate.env, [CLEAN]);
        Object.assign(gate.env.extra!, { SF_GATE: 'codex', SF_GATE_LEVEL: 'full', SF_CODEX: fakeCodex });
      });
      await settled(gate, 'R1', 'accept');
      await refusedThenTold(gate, 'R2');
      await reached(gate.jobs, isReady);
      await onWorkflow(gate);
      assert.equal((await codexLog(gate.env)).length, 1);
    });
    // A gate.json of the iteration no round of this run cites: never the gate's verdict of this tree, nor its accepted paths.
    const foreign = (w: World): Promise<void> => writeFile(join(w.jobs.iterationDir('app', T, 2), 'gate.json'), `${JSON.stringify({
      reviewer: 'codex', verdict: 'clean', summary: 'Read.', items: [], accepted_sensitive: ['package.json'], tokens: { input: 1, cached_input: 0, output: 1 }, started_at: '2026-12-14T10:00:00.000Z', ended_at: '2026-12-14T10:01:00.000Z',
      result_attempt: { id: '20261214T100000000Z-00000000', path: 'iterations/002/gate.result-20261214T100000000Z-00000000.json' },
    }, null, 2)}\n`);
    const stray = await disputed('stray-gate', { turns: [...DISPUTE, FIXED, PREPARED], reviews: [FOUND, REOPENED, CLEAN] });
    await within(stray, async () => {
      await restarted(stray, async () => {
        await foreign(stray);
        await codexScript(stray.env, [CLEAN]);
        Object.assign(stray.env.extra!, { SF_GATE: 'codex', SF_GATE_LEVEL: 'full', SF_CODEX: fakeCodex });
      });
      await settled(stray, 'R1', 'accept');
      await refusedThenTold(stray, 'R2');
      await reached(stray.jobs, isReady);
      await onWorkflow(stray);
      assert.equal((await codexLog(stray.env)).length, 1, 'the gate runs on this tree');
    });
    const off = await disputed('stray-off', {});
    await within(off, async () => {
      await foreign(off);
      await settled(off, 'R1', 'accept');
      await settled(off, 'R2', 'accept');
      await reached(off.jobs, isReady);
      await onWorkflow(off);
      const capture = JSON.parse(await readFile(join(off.jobs.iterationDir('app', T, 2), (await readdir(off.jobs.iterationDir('app', T, 2))).filter((name) => name.startsWith('review-round-')).toSorted().at(-1)!), 'utf8')) as { place: string };
      assert.deepEqual([capture.place, (await reviewLog(off.env)).length], ['off', 2], 'Clean on the review alone, the stray record left out');
    });
    const tree = await disputed('other-tree', { turns: [...DISPUTE, FIXED, PREPARED], reviews: [FOUND, REOPENED, CLEAN] });
    await within(tree, async () => {
      await writeFile(join((await jobOf(tree)).worktree!, 'mine.txt'), 'mine\n');
      await settled(tree, 'R1', 'accept');
      await refusedThenTold(tree, 'R2');
      await reached(tree.jobs, isReady);
      await onWorkflow(tree);
      assert.ok((await reviewLog(tree.env)).length > 2, 'reviewed again');
    });
  });

  test('a finding each reviewer disputes: both are settled at the workflow\'s own stop, one after the other, then Clean on the round both judged', TIMEOUT, async () => {
    const w = await disputed('both', { reviews: [FOUND, verdict([AGAIN[0]!])], codex: [CLEAN, verdict([AGAIN[1]!])] });
    await within(w, async () => {
      await settled(w, 'R1', 'accept');
      assert.ok(atStop('review_disputed')(await jobOf(w)));
      assert.deepEqual((await offerOf(w)).findings.map((finding) => finding.id), ['R2']);
      await settled(w, 'R2', 'accept');
      await reached(w.jobs, isReady);
      await onWorkflow(w);
      assert.deepEqual([await statuses(w), (await reviewLog(w.env)).length, (await codexLog(w.env)).length], [['R1:accepted_risk', 'R2:accepted_risk'], 2, 2]);
      assert.deepEqual((await settlesOf(w)).map((event) => event.id), ['R1', 'R2']);
    });
  });

  test('a joint dispute with another blocker of the gate\'s, the gate turned off since: the blocker is the Fix, never Clean on Claude\'s verdict alone', TIMEOUT, async () => {
    const w = await disputed('gate-off', {
      turns: [...DISPUTE, { write: { 'a.txt': 'b\n' }, text: '| R3 | fixed | Checked now. |' }, PREPARED],
      reviews: [FOUND, verdict([AGAIN[0]!]), CLEAN], codex: [CLEAN, verdict([AGAIN[1]!, item('a.txt', { severity: 'blocker' })])],
    });
    await within(w, async () => {
      const before = await checkpointOf(w);
      await restarted(w, async () => void Object.assign(w.env.extra!, { SF_GATE: 'off' }));
      await settled(w, 'R1', 'accept');
      await settled(w, 'R2', 'accept');
      await reached(w.jobs, isReady);
      assert.equal(entered(await onWorkflow(w), before.position.attempt!)[0], 'fix');
      const fix = await fixText(w, 2);
      assert.deepEqual([/\[R3, blocker\]/.test(fix), /\[R[12],/.test(fix)], [true, false], fix);
      assert.deepEqual(await statuses(w), ['R1:accepted_risk', 'R2:accepted_risk', 'R3:fixed']);
      assert.deepEqual([(await reviewLog(w.env)).length, (await codexLog(w.env)).length], [3, 2], 'the gate stays off for the new round');
    });
  });

  test('another finding at the review_fix cap once both are accepted: the stop and the actions of an ordinary round at that cap', TIMEOUT, async () => {
    const caps = OVERLAY('bindings:', '  decisions:', '    caps: { category_handler: cap_reached, mode: human, rule_version: v1, actions: { stop: stop, accept: accept } }');
    const other = item('a.txt', { severity: 'blocker' });
    const shown = async (w: World): Promise<unknown> => {
      const job = await jobOf(w);
      const pending = Object.values((await checkpointOf(w)).decision_requests ?? {}).filter((entry) => entry.consumed === null);
      return [job.state, job.error, pending.map(({ request }) => [request.category, request.cause, request.offers, request.stop_code, request.stop_message])];
    };
    const plain = await disputed('cap-round', { overlay: caps, code: 'decision_requested', extra: { SF_MAX_ITERATIONS: '1' }, reviews: [FOUND, verdict([other])] });
    let ordinary: unknown;
    await within(plain, async () => {
      ordinary = await shown(plain);
    });
    const w = await disputed('cap-settled', { overlay: caps, extra: { SF_MAX_ITERATIONS: '1' }, reviews: [FOUND, verdict([...AGAIN, other])] });
    await within(w, async () => {
      await settled(w, 'R1', 'accept');
      await settled(w, 'R2', 'accept');
      await reached(w.jobs, atStop('decision_requested'));
      assert.deepEqual(await shown(w), ordinary);
      assert.deepEqual((ordinary as [string, unknown, Array<[string, { code: string }, Array<{ action: string }>]>])[2].map(([category, cause, offers]) => [category, cause.code, offers.map((offer) => offer.action)]), [['cap_reached', 'edge_cap', ['stop']]]);
      assert.deepEqual([await statuses(w), await fixesOf(w)], [['R1:accepted_risk', 'R2:accepted_risk', 'R3:open'], [1]]);
      await onWorkflow(w);
    });
  });

  test('a settle event that could not be appended is written once from the settled ledger by sf serve\'s restart, with no other request; the last settlement then goes on', TIMEOUT, async () => {
    const mark = join(await mkdtemp(join(tmpdir(), 'sf-gap-')), 'fired');
    const w = await disputed('gap', { extra: { NODE_OPTIONS: `--import=${new URL('./support/fault.js', import.meta.url).href}`, SF_TEST_FAULT: 'event:user_action', SF_TEST_FAULT_MARK: mark } });
    await within(w, async () => {
      await settled(w, 'R1', 'accept', 'Rare.');
      assert.deepEqual([await statuses(w), await settlesOf(w)], [['R1:accepted_risk', 'R2:contested'], []]);
      const stopped = await jobOf(w);
      for (const pickup of ['first', 'second']) {
        await restarted(w, async () => undefined);
        for (const deadline = Date.now() + 20_000; (await settlesOf(w)).length === 0;) {
          assert.ok(Date.now() < deadline, `the event is appended by the ${pickup} pickup`);
          await new Promise((done) => setTimeout(done, 100));
        }
        await new Promise((done) => setTimeout(done, 1_000));
        assert.deepEqual([(await settlesOf(w)).map((event) => event.id), (await jobOf(w)).state, (await jobOf(w)).error, await statuses(w)], [['R1'], stopped.state, stopped.error, ['R1:accepted_risk', 'R2:contested']], pickup);
      }
      await settled(w, 'R2', 'accept');
      await reached(w.jobs, isReady);
      await onWorkflow(w);
      const at = Object.fromEntries((await w.jobs.readLedger('app', T)).map((entry) => [entry.id, entry.settled!.at]));
      assert.deepEqual((await settlesOf(w)).map((event) => [event.id, event.ts]), [['R1', at.R1], ['R2', at.R2]]);
    });
  });

  test('events.jsonl unreadable at a pickup after a partial settlement: no event is recorded again; readable at the next ones, exactly one stays', TIMEOUT, async () => {
    const w = await disputed('unread-log', {});
    await within(w, async () => {
      const log = w.jobs.eventsPath('app', T);
      await settled(w, 'R1', 'accept', 'Rare.');
      // Appended to, but not read.
      await restarted(w, () => chmod(log, 0o200));
      await new Promise((done) => setTimeout(done, 4_000));
      await chmod(log, 0o600);
      for (const pickup of ['the unreadable', 'the next', 'another']) {
        assert.deepEqual([(await settlesOf(w)).map((event) => event.id), await statuses(w)], [['R1'], ['R1:accepted_risk', 'R2:contested']], `${pickup} pickup`);
        await restarted(w, async () => undefined);
        await new Promise((done) => setTimeout(done, 1_500));
      }
      await settled(w, 'R2', 'accept');
      await reached(w.jobs, isReady);
      assert.deepEqual((await settlesOf(w)).map((event) => event.id), ['R1', 'R2']);
    });
  });

  test('a run pinned already and a classic run keep today\'s path: all accepted runs the review again; no settlement continuation', TIMEOUT, async () => {
    const pinned = await disputed('pinned', { reviews: [FOUND, REOPENED, CLEAN] });
    await within(pinned, async () => {
      await restarted(pinned, async () => writeFile(fileOf(pinned, 'job.json'), JSON.stringify({ ...(await jobOf(pinned)), workflow_superseded: 'command' })));
      await settled(pinned, 'R1', 'accept');
      await settled(pinned, 'R2', 'accept');
      await reached(pinned.jobs, isReady);
      assert.deepEqual([(await jobOf(pinned)).workflow_superseded, (await checkpointOf(pinned)).continuations, (await reviewLog(pinned.env)).length], ['command', undefined, 3]);
    });
    const classic = await disputed('classic', { classic: true, reviews: [FOUND, REOPENED, CLEAN] });
    await within(classic, async () => {
      await settled(classic, 'R1', 'accept');
      await settled(classic, 'R2', 'accept');
      await reached(classic.jobs, isReady);
      assert.deepEqual([(await jobOf(classic)).engine, (await reviewLog(classic.env)).length], ['classic', 3]);
    });
  });

  test('a frozen workflow without the stock review_fix route refuses a settlement; one with its own command_settle edge keeps it', TIMEOUT, async () => {
    const without = await disputed('no-route', { turns: [...DISPUTE, FIXED, PREPARED], reviews: [FOUND, REOPENED, CLEAN] });
    await within(without, async () => {
      const { payload } = await jsonOf<{ payload: WorkflowSnapshotV1 }>(without, SNAPSHOT_FILE);
      assert.equal(disputeRoutes(payload), true);
      assert.equal(disputeRoutes({ ...payload, template_id: 'mini' }), false);
      // Each name kept, what it stands for changed.
      const edge = (frozen: WorkflowSnapshotV1) => frozen.workflow.transitions!.find((each) => each.id === 'review_fix')!;
      const round = (frozen: WorkflowSnapshotV1) => frozen.workflow.flow.children.find((node) => node.id === 'review_round') as unknown as { join: string; children: Array<{ when?: unknown }> };
      for (const [what, change] of [
        ['another edge ID', (frozen) => void (edge(frozen).id = 'other_fix')],
        ['the edge of a failed round', (frozen) => void (edge(frozen).from.status = 'fail')],
        ['the edge on a condition', (frozen) => void (edge(frozen).when = { fact: 'fix_due', equals: true })],
        ['the edge to another step', (frozen) => void (edge(frozen).to = 'clean')],
        ['one reviewer only', (frozen) => void round(frozen).children.pop()],
        ['another join', (frozen) => void (round(frozen).join = 'any_pass')],
        ['a reviewer with no condition', (frozen) => void delete round(frozen).children[0]!.when],
      ] as Array<[string, (frozen: WorkflowSnapshotV1) => void]>) {
        const frozen = structuredClone(payload);
        change(frozen);
        assert.equal(disputeRoutes(frozen), false, what);
      }
      await refrozen(without, (frozen) => {
        edge(frozen).from.status = 'fail';
      });
      await refusedThenTold(without, 'R1', 'fix');
      await reached(without.jobs, isReady);
      await onWorkflow(without);
    });
    const own = await disputed('own-edge', { turns: [...DISPUTE, FIXED, PREPARED], reviews: [FOUND, REOPENED, CLEAN] });
    await within(own, async () => {
      const attempt = (await checkpointOf(own)).position.attempt;
      await refrozen(own, (frozen) => {
        frozen.workflow.facts = [...new Set([...(frozen.workflow.facts ?? []), 'command_settle' as const])];
        frozen.workflow.transitions!.push({ id: 'own_settle', from: { node: 'review_round', status: 'needs_human' }, to: 'fix', when: { fact: 'command_settle', equals: true }, cap: 9 });
        assert.equal(disputeRoutes(frozen), false);
      });
      // The declared edge is taken at the command, as for any declared command: its decision applied, no handoff staged.
      await settled(own, 'R1', 'fix');
      const checkpoint = await checkpointOf(own);
      assert.deepEqual([checkpoint.decisions.applied.includes(`command:settle:${attempt}`), checkpoint.position.stepId, checkpoint.continuations, (await jobOf(own)).workflow_superseded], [true, 'fix', undefined, undefined]);
    });
  });

  test('the user\'s own answer to a request the arbiter left to them: refused with nothing recorded while the round\'s evidence is stale; on the same head it then goes on, unpinned', TIMEOUT, async () => {
    const w = await disputed('arbiter-left', { overlay: OVERLAY('bindings:', '  decisions:', DISPUTES('arbiter')), code: 'decision_requested', turns: [...DISPUTE, FIXED, PREPARED], reviews: [CLEAN, CLEAN, CLEAN], codex: [FOUND, REOPENED, CLEAN] });
    await within(w, async () => {
      const request = await requestOf(w);
      for (const deadline = Date.now() + 30_000; (await checkpointOf(w)).arbitrations?.[request]?.attempts.at(-1)?.outcome !== 'refused';) {
        assert.ok(Date.now() < deadline, 'the arbiter, its vendor unavailable, leaves the request');
        await new Promise((done) => setTimeout(done, 100));
      }
      const before = await checkpointOf(w);
      assert.equal(before.decision_requests![request]!.request.mode, 'arbiter');
      const saved = await recorded(w);
      const refusedNow = async (what: string, reason: RegExp): Promise<void> => {
        for (const choice of ['accept_risk', 'must_fix']) {
          const answer = await resolve(w, request, choices(choice, choice));
          assert.equal(answer.code, 1, what);
          assert.match(answer.stderr, reason, what);
        }
        assert.deepEqual(await recorded(w), saved, what);
      };
      const child = (step: string): string => fileOf(w, before.attempts[before.joins![before.position.attempt!]!.childAttempts[step]!]!.resultRef!.path);
      await rename(child('codex_gate'), `${child('codex_gate')}.away`);
      await refusedNow('the gate\'s result moved away', /./);
      await rename(`${child('codex_gate')}.away`, child('codex_gate'));
      const review = join(w.jobs.iterationDir('app', T, 2), 'review.json');
      const text = await readFile(review, 'utf8');
      await writeFile(review, text.replace(/("result_attempt":\s*\{[^}]*"id":\s*")[^"]*/, '$1another'));
      await refusedNow('review.json of another attempt', /The settlement cannot go on: the claude_review verdict \(review\.json\) is not the one of the stopped round\. Nothing was changed\./);
      await writeFile(review, text);
      const answered = await resolve(w, request, choices('must_fix', 'must_fix'));
      assert.equal(answered.code, 0, answered.stdout + answered.stderr);
      await reached(w.jobs, isReady);
      const after = await onWorkflow(w);
      assert.deepEqual([entered(after, before.position.attempt!)[0], after.decision_requests![request]!.resolutions.length, await statuses(w)], ['fix', 1, ['R1:fixed', 'R2:fixed']]);
    });
  });

  test('a proposed settlement, which no edge takes, is frozen as a manual batch: a Yes to it is refused with nothing changed, and the user\'s own answer goes by the settlement\'s route', TIMEOUT, async () => {
    const w = await disputed('batch-yes', { overlay: OVERLAY('bindings:', '  decisions:', DISPUTES('propose')), code: 'decision_requested', turns: [...DISPUTE, FIXED, PREPARED], reviews: [CLEAN, CLEAN, CLEAN], codex: [FOUND, REOPENED, CLEAN] });
    await within(w, async () => {
      const request = await requestOf(w);
      // The arbiter's proposal as its attempt saves it (no session here); sf serve's start freezes the batch.
      await restarted(w, async () => {
        const checkpoint = await checkpointOf(w);
        const at = new Date().toISOString();
        const reason = 'Both are real defects.';
        const candidate = { decision: 'resolve' as const, action: 'settle_findings', payload: JSON.parse(choices('must_fix', 'must_fix')) as [], reason, assessments: [] };
        const proposal: ArbitrationRecordV1 = { schema_version: 1, request_id: request, attempts: [{
          n: 1, version: ARBITER_RULES_VERSION, receipt: { created_at: checkpoint.created_at, request_id: request, snapshot_digest: checkpoint.snapshot_digest, head: null, vendor: 'codex' }, model: null, effort: null,
          started_at: at, ended_at: at, outcome: 'proposed', candidate, reason, usage: { codex_tokens: 7 }, resolution: null,
        }] };
        await writeFile(fileOf(w, CHECKPOINT_FILE), JSON.stringify({ ...checkpoint, arbitrations: { [request]: proposal }, decision_batches: undefined }));
      });
      let selector: string | undefined;
      for (const deadline = Date.now() + 30_000; selector === undefined;) {
        const listed = await runCli(w.env, ['decision', 'list', 'app', T]);
        selector = /batch (\S+) ordinary manual/.exec(listed.stdout)?.[1];
        assert.ok(Date.now() < deadline, listed.stdout + listed.stderr);
      }
      const before = await recorded(w);
      const yes = await runCli(w.env, ['decide', selector, 'yes']);
      assert.equal(yes.code, 1, yes.stdout + yes.stderr);
      assert.match(yes.stderr, /show them again and answer anew/);
      assert.deepEqual(await recorded(w), before);
      const own = await resolve(w, request, choices('must_fix', 'must_fix'));
      assert.equal(own.code, 0, own.stdout + own.stderr);
      await reached(w.jobs, isReady);
      await onWorkflow(w);
      assert.deepEqual(await statuses(w), ['R1:fixed', 'R2:fixed']);
    });
  });
});

// The writes of the handoff at which its runner is SIGKILLed (test/support/fault.ts), by the last
// answer, each run cut at several in their order (the pickup of one cut is cut at the next): the
// staging (before the ledger), the ledger, the audit events, the decision, the destination's
// admission, the publication with its Fix text, the launch and the finalization.
const CUTS = [
  ['fix', ['intent:settle', 'event:user_action', 'attempt', 'write:working', 'launched']],
  ['fix', ['ledger', 'apply:settle', 'task', 'record:launch', 'final']],
  ['accept', ['intent:settle', 'event:user_action', 'write:awaiting_review']],
  ['accept', ['ledger', 'apply:settle', 'final']],
  ['decision', ['intent:decision', 'event:user_action', 'apply:decision', 'write:working']],
  ['decision', ['ledger', 'attempt', 'task', 'launched']],
] as const;

// A dispute whose last answer's runner is killed at a write, and each pickup of it at the next one;
// then sf serve started again, with between run before it. answer: other answers than how's.
interface Cut { between?: (w: World) => Promise<void>; answer?: (w: World) => Promise<unknown>; options?: Options }
async function cutAt(name: string, how: (typeof CUTS)[number][0], writers: readonly string[], { between, answer, options }: Cut = {}): Promise<World> {
  const mark = join(await mkdtemp(join(tmpdir(), 'sf-kill-')), 'fired');
  const w = await disputed(name, {
    turns: [...DISPUTE, ...(how === 'accept' ? [] : [FIXED]), PREPARED], reviews: [FOUND, REOPENED, CLEAN], ...(how === 'decision' ? { overlay: BOUND, code: 'decision_requested' } : {}), ...options,
    extra: {
      NODE_OPTIONS: `--import=${new URL('./support/fault.js', import.meta.url).href}`, SF_TEST_FAULT: writers.join(','), SF_TEST_FAULT_MARK: mark, SF_TEST_FAULT_MODE: 'kill', ...options?.extra,
    },
  });
  try {
    if (answer !== undefined) {
      await answer(w);
    } else if (how === 'decision') {
      await resolve(w, await requestOf(w), choices('must_fix', 'must_fix'));
    } else {
      await settled(w, 'R1', how);
      await settle(w, 'R2', how);
    }
    for (const [index, writer] of writers.entries()) {
      if (index > 0) {
        await stop(w.served);
        w.served = await serve(w.env);
      }
      for (const deadline = Date.now() + 20_000; (await readFile(mark, 'utf8').catch(() => '')).split('\n').length < index + 2;) {
        assert.ok(Date.now() < deadline, `the runner was killed at ${writer}: ${JSON.stringify({ state: (await jobOf(w)).state, error: (await jobOf(w)).error })}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  } finally {
    await stop(w.served);
  }
  await between?.(w);
  w.served = await serve(w.env);
  return w;
}

// The turns sent with the command of the user's Fix, and every turn's session, in order.
const fixTurns = async (w: World): Promise<{ sent: Array<{ prompt: string; sessionId: string }>; sessions: string[] }> => {
  const runs = await fakeLog(w.env);
  return { sent: runs.filter((run) => run.prompt.startsWith(`/implement .software-factory/${T}.md Fix 2`)), sessions: runs.map((run) => run.sessionId) };
};
// The time a pickup that has nothing to do is given.
const quiet = (): Promise<void> => new Promise((done) => setTimeout(done, 1_500));

// The stop's dispute request made two, one per finding, as two reviewers' own requests would be.
async function siblings(w: World): Promise<[string, string]> {
  const ids: string[] = [];
  await restarted(w, async () => {
    const checkpoint = await checkpointOf(w);
    const [entry] = Object.values(checkpoint.decision_requests!);
    const made = ['R1', 'R2'].map((id) => {
      const offers = entry!.request.offers.map((offer) => (offer.payload.type === 'array' ? { ...offer, payload: { ...offer.payload, required_ids: [id] } } : offer));
      const request = { ...entry!.request, offers, cause: { ...entry!.request.cause, ledger_ids: [id] } } as WorkflowDecisionRequestV1;
      return { ...entry!, request: { ...request, id: requestId(request) } };
    });
    ids.push(...made.map(({ request }) => request.id));
    await writeFile(fileOf(w, CHECKPOINT_FILE), JSON.stringify({ ...checkpoint, decision_requests: Object.fromEntries(made.map((each) => [each.request.id, each])) }));
  });
  return ids as [string, string];
}
const one = (id: string, choice: string): string => JSON.stringify([{ id, choice }]);
const accepting = async (w: World): Promise<unknown> => resolve(w, await requestOf(w), choices('accept_risk', 'accept_risk'));
// A user's answer recorded as its request's head and nothing more (a runner cut right after it), then sf serve's pickup.
const recordedOnly = (w: World, request: string, payload: string): Promise<void> => restarted(w, async () => {
  const checkpoint = await checkpointOf(w);
  resolveRequest(checkpoint.decision_requests!, { requestId: request, priorHead: null, action: 'settle_findings', payload: JSON.parse(payload) as unknown, actor: 'user', at: new Date().toISOString(), reason: 'As agreed.' });
  await writeFile(fileOf(w, CHECKPOINT_FILE), JSON.stringify(checkpoint));
});
// Both siblings carried out once: R1 accepted, R2 the one Fix; the last answer the lead, the first consumed in place.
async function siblingsCarried(w: World, first: string, second: string): Promise<void> {
  await reached(w.jobs, isReady);
  const after = await onWorkflow(w);
  const requests = after.decision_requests!;
  assert.deepEqual([first, second].map((id) => [requests[id]!.consumed !== null && requests[id]!.consumed === requests[id]!.head, requests[id]!.continued, requests[id]!.resolutions.length]), [[true, true, 1], [true, true, 1]]);
  const leads = Object.keys(after.continuations!);
  assert.equal(leads.length, 1, 'one handoff');
  assert.ok([first, second].some((id) => leads[0] === `decision:${requests[id]!.consumed}`), leads[0]);
  assert.deepEqual([await statuses(w), (await settlesOf(w)).map((event) => event.id).toSorted()], [['R1:accepted_risk', 'R2:fixed'], ['R1', 'R2']]);
  const fix = await fixText(w, 2);
  assert.deepEqual([/\[R2, major\]/.test(fix), /\[R1,/.test(fix), await fixesOf(w), (await fixTurns(w)).sent.length], [true, false, [1, 2], 1], fix);
}

describe('a settlement\'s runner killed, or its Fix ended before the provider\'s start', { concurrency: 8 }, () => {
  for (const [index, [how, writers]] of CUTS.entries()) {
    test(`${how}: right after ${writers.join(', then ')}: sf serve's restart carries it on once: one settlement, one handoff, no pin; another pickup adds nothing`, TIMEOUT, async () => {
      const w = await cutAt(`cut-${index}`, how, writers);
      await within(w, async () => {
        await reached(w.jobs, isReady);
        await onWorkflow(w);
        assert.deepEqual(await statuses(w), how === 'accept' ? ['R1:accepted_risk', 'R2:accepted_risk'] : ['R1:fixed', 'R2:fixed']);
        assert.deepEqual((await settlesOf(w)).map((event) => event.id), ['R1', 'R2']);
        assert.deepEqual([await fixesOf(w), (await reviewLog(w.env)).length], how === 'accept' ? [[1], 2] : [[1, 2], 3]);
        const { sent, sessions } = await fixTurns(w);
        // Cut at the finalization, the Fix's turn had run: the interrupted step goes on in one more turn.
        const goneOn = how !== 'accept' && writers.at(-1) === 'final' ? 1 : 0;
        assert.deepEqual([sent.length, sessions.length], how === 'accept' ? [0, 3] : [1, 4 + goneOn], 'the Fix\'s own command reached the provider, once');
        const handed = (await eventsOf(w)).filter((event) => (event.state as { from?: string } | undefined)?.from === 'needs_human');
        assert.deepEqual(handed.map((event) => (event.state as { to: string }).to), [how === 'accept' ? 'awaiting_review' : 'working']);
        // The ready job's own last records (its decision row) follow its state.
        await quiet();
        const saved = await recorded(w);
        await restarted(w, async () => undefined);
        await quiet();
        assert.deepEqual((await recorded(w)).toSpliced(1, 1), saved.toSpliced(1, 1), 'another pickup adds nothing');
      });
    });
  }

  for (const [how, input] of [['fix', 'kept'], ['fix', 'missing'], ['fix', 'corrupt'], ['decision', 'missing']] as const) {
    test(`${how}: a Fix whose turn may have run and left no record of its launch, the launch's saved input ${input}: workflow_recovery_invalid naming the step, once, the ledger, the worktree and the run's workflow kept, nothing sent again`, TIMEOUT, async () => {
      let launches = 0;
      const w = await cutAt(`ambiguous-${how}-${input}`, how, ['record:launch', 'write:working'], { between: async (cut) => {
        launches = (await fakeLog(cut.env)).length;
        const job = await jobOf(cut);
        const at = new Date().toISOString();
        await writeReceipt(cut.jobs.dir('app', T), { created_at: job.created_at, started_at: at, iteration: 3, attempt: attemptId(at), kind: 'implementation' });
        const [record] = Object.values((await checkpointOf(cut)).continuations!);
        const saved = fileOf(cut, join('continuation-inputs', `${record!.intent!.effects.find((effect) => effect.kind === 'launch')!.input_sha256}.json`));
        await (input === 'missing' ? rename(saved, `${saved}.away`) : input === 'corrupt' ? writeFile(saved, '{') : undefined);
      } });
      await within(w, async () => {
        const job = await reached(w.jobs, atStop('workflow_recovery_invalid'));
        assert.match(job.error!.message, /step fix/);
        const checkpoint = await checkpointOf(w);
        assert.deepEqual([job.workflow_superseded, checkpoint.superseded, await statuses(w)], [undefined, undefined, ['R1:user_fix', 'R2:user_fix']]);
        assert.equal(await readFile(join(job.worktree!, 'a.txt'), 'utf8'), 'a\n');
        await restarted(w, async () => undefined);
        await quiet();
        assert.deepEqual([(await fakeLog(w.env)).length, (await jobOf(w)).error], [launches, job.error]);
      });
    });
  }

  for (const [index, what] of (['the Implementer\'s scratch leased', 'the log cut off'] as const).entries()) {
    test(`a Fix cut after its prompt was recorded, ${what} since: the provider may have started: workflow_recovery_invalid naming the step, nothing sent again`, TIMEOUT, async () => {
      let launches = 0;
      const w = await cutAt(`started-${index}`, 'fix', ['launched'], { between: async (cut) => {
        launches = (await fakeLog(cut.env)).length;
        const scratch = join(scratchRoot(cut.jobs.dir('app', T)), IMPLEMENTER_SCRATCH_KEY);
        await mkdir(scratch, { recursive: true, mode: 0o700 });
        await (index === 0 ? writeFile(join(scratch, 'lease'), '999999 1\n') : appendFile(cut.jobs.eventsPath('app', T), '{"ts":"2026-12-14T10:00:00.000Z","iteration":3,"mess\n'));
      } });
      await within(w, async () => {
        const job = await reached(w.jobs, atStop('workflow_recovery_invalid'));
        assert.match(job.error!.message, /\(step fix\) may have run already and left no record of its launch/);
        await restarted(w, async () => undefined);
        await quiet();
        assert.deepEqual([(await fakeLog(w.env)).length, (await jobOf(w)).error, await statuses(w)], [launches, job.error, ['R1:user_fix', 'R2:user_fix']]);
      });
    });
  }

  test('a Fix whose provider ran when its runner was killed, no message of it recorded: its scratch was leased, so it is never sent again', TIMEOUT, async () => {
    const w = await disputed('leased', { turns: [...DISPUTE, { ...FIXED, startFile: 'fix-started', waitFile: 'fix-release' }, PREPARED], reviews: [FOUND, REOPENED, CLEAN] });
    await within(w, async () => {
      await settled(w, 'R1', 'fix');
      await settled(w, 'R2', 'fix');
      await begun(w.env, 'fix-started');
      await restarted(w, async () => {
        const events = await eventsOf(w);
        assert.equal(events.filter((event) => event.launch !== undefined).length, 1);
        await writeFile(join(w.env.home, 'fix-release'), ''); // another Fix turn would end and be logged; the killed one never is
        await writeFile(w.jobs.eventsPath('app', T), events.filter((event) => event.message === undefined || event.iteration !== 3).map((event) => `${JSON.stringify(event)}\n`).join(''));
      });
      const job = await reached(w.jobs, atStop('workflow_recovery_invalid'));
      assert.match(job.error!.message, /\(step fix\) may have run already and left no record of its launch/);
      await quiet();
      assert.equal((await fakeLog(w.env)).length, 2);
    });
  });

  // Code preloaded into every sf process beside fault.ts, given its imports of this build.
  const preloaded = (code: string): Record<string, string> => ({
    NODE_OPTIONS: `--import=${new URL('./support/fault.js', import.meta.url).href} --import=data:text/javascript,${encodeURIComponent(code).replaceAll('\'', '%27')}`,
  });
  const built = (path: string): string => JSON.stringify(new URL(path, import.meta.url).href);

  // The Fix's turn fails once right after its keyed prompt was recorded, before the provider's start, and its
  // runner is killed once that failure is recorded as the turn's result.
  const PRELAUNCH = preloaded(`
    import { appendFileSync, existsSync, promises, writeFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { JobStore } from ${built('../src/jobs.js')};
    const mark = process.env.SF_TEST_FAULT_MARK;
    const failed = mark + '.failed';
    const { appendEvent } = JobStore.prototype;
    JobStore.prototype.appendEvent = async function (...args) {
      const done = await appendEvent.apply(this, args);
      if (typeof args[2]?.prompt === 'string' && typeof args[2]?.launch === 'string' && !existsSync(failed)) {
        writeFileSync(failed, '');
        throw new Error('The provider could not be prepared.');
      }
      return done;
    };
    const { link } = promises;
    promises.link = async (...args) => {
      await link(...args);
      if (existsSync(failed) && !existsSync(mark) && /implementer[.]result-[^/]+[.]json$/.test(String(args[1]))) {
        appendFileSync(mark, process.pid + '\\n');
        process.kill(process.pid, 'SIGKILL');
      }
    };
    syncBuiltinESMExports();
  `);
  // The recorded results of the job's turns of iteration 3 (the Fix's), by file.
  const fixResults = async (w: World): Promise<Array<{ file: string; record: { iteration: number; implementer?: { outcome: string } } }>> => {
    const names = (await readdir(w.jobs.dir('app', T))).filter((name) => name.startsWith('implementer.result-'));
    const all = await Promise.all(names.map(async (name) => ({ file: fileOf(w, name), record: await jsonOf<{ iteration: number; implementer?: { outcome: string } }>(w, name) })));
    return all.filter(({ record }) => record.iteration === 3);
  };
  for (const how of ['fix', 'decision'] as const) {
    test(`${how}: a Fix whose turn failed before the provider's start, cut once that failure was recorded: the saved command reaches the provider once, never a bare "continue"`, TIMEOUT, async () => {
      const w = await cutAt(`prelaunch-${how}`, how, ['prelaunch'], { options: { extra: PRELAUNCH }, between: async (cut) => {
        assert.deepEqual([(await fixResults(cut)).map(({ record }) => record.implementer?.outcome), (await fakeLog(cut.env)).length], [['execution_error'], 2], 'failed, no provider run');
      } });
      await within(w, async () => {
        await reached(w.jobs, isReady);
        await onWorkflow(w);
        const { sent, sessions } = await fixTurns(w);
        assert.deepEqual([sent.length, sessions.length, sent[0]!.sessionId === sessions[1]], [1, 4, true]);
        assert.deepEqual([await fixesOf(w), await statuses(w)], [[1, 2], ['R1:fixed', 'R2:fixed']]);
      });
    });
  }
  for (const [index, what] of (['its scratch leased since', 'the recorded result not valid', 'the recorded result of another attempt than its file names'] as const).entries()) {
    test(`a Fix whose turn failed, ${what}: whether the provider got it is uncertain: workflow_recovery_invalid naming the step, nothing sent again`, TIMEOUT, async () => {
      const w = await cutAt(`prelaunch-uncertain-${index}`, 'fix', ['prelaunch'], { options: { extra: PRELAUNCH }, between: async (cut) => {
        const [result] = await fixResults(cut);
        if (index === 0) {
          const scratch = join(scratchRoot(cut.jobs.dir('app', T)), IMPLEMENTER_SCRATCH_KEY);
          await mkdir(scratch, { recursive: true, mode: 0o700 });
          await writeFile(join(scratch, 'lease'), '999999 1\n');
        } else {
          const { implementer, ...rest } = result!.record;
          await writeFile(result!.file, JSON.stringify(index === 1 ? rest : { ...rest, implementer: { ...implementer, outcome: 'done' }, attempt: attemptId(new Date().toISOString()) }));
        }
      } });
      await within(w, async () => {
        const job = await reached(w.jobs, atStop('workflow_recovery_invalid'));
        assert.match(job.error!.message, /\(step fix\) may have run already and left no record of its launch/);
        await restarted(w, async () => undefined);
        await quiet();
        assert.deepEqual([(await fakeLog(w.env)).length, (await jobOf(w)).error, await statuses(w)], [2, job.error, ['R1:user_fix', 'R2:user_fix']]);
      });
    });
  }

  // The settlement's own change into working in the log, and the state rows after it.
  const sinceWorking = async (w: World): Promise<{ own: Fields; states: Fields[] }> => {
    const events = await eventsOf(w);
    const [key] = Object.keys((await checkpointOf(w)).continuations!);
    const at = events.findIndex((event) => event.continuation === key && event.effect === 'event:state/working/1');
    assert.ok(at >= 0, 'the settlement\'s own change into working is in the log');
    return { own: events[at]!, states: events.slice(at + 1).filter((event) => event.state !== undefined) };
  };
  // Two pickups of a job whose Fix ended at a published stop before its provider started: the stop as it
  // was published, the settlement and the request it consumed closed, the choices kept, no Fix sent, no
  // pin; the second pickup changes nothing.
  async function closedAt(w: World, stopped: Job): Promise<void> {
    let saved: string[] = [];
    for (const pickup of ['first', 'second']) {
      await restarted(w, async () => undefined);
      for (const deadline = Date.now() + 20_000; Object.values((await checkpointOf(w)).continuations!).some((record) => record.continued_at === null);) {
        assert.ok(Date.now() < deadline, `the settlement is closed by the ${pickup} pickup`);
        await new Promise((done) => setTimeout(done, 100));
      }
      await quiet();
      const checkpoint = await onWorkflow(w);
      const job = await jobOf(w);
      assert.deepEqual([job.state, job.error, job.iteration], ['needs_human', stopped.error, stopped.iteration], pickup);
      assert.deepEqual(Object.values(checkpoint.decision_requests ?? {}).filter((entry) => entry.consumed !== null).map((entry) => entry.continued), Object.keys(checkpoint.continuations!)[0]!.startsWith('decision:') ? [true] : [], pickup);
      assert.deepEqual([await statuses(w), (await fakeLog(w.env)).length], [['R1:user_fix', 'R2:user_fix'], 2], pickup);
      if (pickup === 'second') {
        assert.deepEqual((await recorded(w)).toSpliced(1, 1), saved.toSpliced(1, 1), 'another pickup changes nothing');
      }
      saved = await recorded(w);
    }
  }
  for (const how of ['fix', 'decision'] as const) {
    test(`${how}: a Fix that failed before the provider's start in a runner that lives on: its stop published and kept, the settlement closed after a pickup; Go on is then accepted and reaches the provider`, TIMEOUT, async () => {
      // The mark is there already: PRELAUNCH fails the turn and kills nothing.
      const mark = join(await mkdtemp(join(tmpdir(), 'sf-ended-')), 'fired');
      await writeFile(mark, '');
      const w = await disputed(`ended-${how}`, {
        turns: [...DISPUTE, FIXED, PREPARED], reviews: [FOUND, REOPENED, CLEAN], extra: { ...PRELAUNCH, SF_TEST_FAULT_MARK: mark }, ...(how === 'decision' ? { overlay: BOUND, code: 'decision_requested' } : {}),
      });
      await within(w, async () => {
        if (how === 'decision') {
          await resolve(w, await requestOf(w), choices('must_fix', 'must_fix'));
        } else {
          await settled(w, 'R1', 'fix');
          await settled(w, 'R2', 'fix');
        }
        const stopped = await reached(w.jobs, atStop('session_failed'));
        assert.equal(stopped.error!.message, 'The provider could not be prepared.');
        await closedAt(w, stopped);
        const said = await runCli(w.env, ['say', 'app', T, 'Go on.']);
        assert.equal(said.code, 0, said.stdout + said.stderr);
        await reached(w.jobs, isReady);
        assert.match((await fakeLog(w.env))[2]!.prompt, /Go on\./);
      });
    });
  }

  // Every agent scratch's .claude.json of the job given a second link, so the next guarded launch that
  // prepares that scratch is refused before its provider starts (src/agent-scratch.ts: scratch_unsafe).
  async function unsafeScratch(w: World): Promise<number> {
    const root = scratchRoot(w.jobs.dir('app', T));
    let linked = 0;
    for (const key of await readdir(root)) {
      const global = join(root, key, 'config', '.claude.json');
      if (existsSync(global)) {
        await link(global, join(w.env.home, `${key}.claude.json`));
        linked += 1;
      }
    }
    return linked;
  }
  const INFRA = '    infra: { category_handler: infrastructure_error, mode: human, rule_version: v1, actions: { retry: retry, stop: stop } }';
  for (const [name, overlay, code] of [['native', BOUND, 'sandbox_unavailable'], ['bound', OVERLAY('bindings:', '  decisions:', DISPUTES('human'), INFRA), 'decision_requested']] as const) {
    test(`a decision's Fix the sandbox refuses to start, its stop published as ${code}: the settlement and its consumed request closed after a pickup, the stop${name === 'bound' ? ' and the request it opened' : ''} kept`, TIMEOUT, async () => {
      const w = await disputed(`refused-${name}`, { overlay, code: 'decision_requested', turns: [...DISPUTE, FIXED, PREPARED], reviews: [FOUND, REOPENED, CLEAN] });
      await within(w, async () => {
        const request = await requestOf(w);
        assert.ok((await unsafeScratch(w)) > 0, 'a guarded launch made the job\'s agent scratch');
        await resolve(w, request, choices('must_fix', 'must_fix'));
        const stopped = await reached(w.jobs, (job) => job.state === 'needs_human' && /^The workflow agent sandbox could not start/.test(job.error?.message ?? ''));
        assert.equal(stopped.error!.code, code);
        // The stop's own row follows its write of job.json.
        for (const deadline = Date.now() + 20_000; (await sinceWorking(w)).states.length === 0;) {
          assert.ok(Date.now() < deadline, 'the stop is in the log');
          await new Promise((done) => setTimeout(done, 50));
        }
        const { own, states } = await sinceWorking(w);
        assert.deepEqual(states.map(({ iteration, state }) => [iteration, state]), [[own.iteration, { from: 'working', to: 'needs_human', error: stopped.error }]]);
        await closedAt(w, stopped);
        const open = Object.entries((await checkpointOf(w)).decision_requests!).filter(([, entry]) => entry.consumed === null);
        assert.deepEqual(open.map(([id, entry]) => [id === request, entry.request.category, entry.request.offers.map((offer) => offer.action)]), name === 'bound' ? [[false, 'infrastructure_error', ['retry', 'stop']]] : []);
      });
    });
  }

  test('a Fix\'s stop published and its runner killed before the settlement was closed: a log whose last state row is another change, whose stop has another code or iteration than it should, whose rows name no iteration, or with a line cut off since closes nothing; the log as it was does', TIMEOUT, async () => {
    // The mark made before the Fix: PRELAUNCH only fails the turn, and the kill comes after the stop's own row.
    let kept = '';
    let others: Array<[string, string]> = [];
    const w = await cutAt('ended-log', 'decision', ['state:working>needs_human'], {
      options: { extra: PRELAUNCH, meanwhile: (env) => writeFile(env.extra!.SF_TEST_FAULT_MARK!, '') },
      between: async (cut) => {
        kept = await readFile(cut.jobs.eventsPath('app', T), 'utf8');
        const lines = kept.trimEnd().split('\n');
        const at = lines.findLastIndex((line) => (JSON.parse(line) as Fields).state !== undefined);
        const row = JSON.parse(lines[at]!) as { iteration: number; state: Fields };
        assert.deepEqual([row.state.from, row.state.to], ['working', 'needs_human']);
        const instead = (other: Fields): string => `${lines.with(at, JSON.stringify({ ...row, ...other })).join('\n')}\n`;
        // The settlement's own row into working and the stop's, both with that iteration (undefined: without one).
        const working = lines.findLastIndex((line) => (JSON.parse(line) as Fields).effect === 'event:state/working/1');
        assert.ok(working >= 0 && working < at);
        const both = (iteration?: null): string => `${lines.map((line, index) => (index === at || index === working ? JSON.stringify({ ...JSON.parse(line) as Fields, iteration }) : line)).join('\n')}\n`;
        others = [
          ['another change last', `${kept}${JSON.stringify({ ts: new Date().toISOString(), iteration: row.iteration, state: { from: 'needs_human', to: 'awaiting_review' } })}\n`],
          ['another code', instead({ state: { ...row.state, error: { code: 'turn_failed', message: 'x' } } })],
          ['another iteration', instead({ iteration: row.iteration + 1 })],
          ['no iteration in either row', both()],
          ['a null iteration in both rows', both(null)],
          ['a line cut off', `${lines.toSpliced(at, 0, '{"ts":"2026-12-14T10:00:00.000Z","iteration":2,"sta').join('\n')}\n`],
        ];
        await writeFile(cut.jobs.eventsPath('app', T), others[0]![1]);
      },
    });
    await within(w, async () => {
      const stopped = await jobOf(w);
      assert.equal(stopped.error?.code, 'session_failed');
      const log = w.jobs.eventsPath('app', T);
      for (const [what, text] of others) {
        // A killed runner's stale lock: gone once the runner the pickup starts took it over and ended.
        await restarted(w, async () => {
          await writeFile(log, text);
          await writeFile(lockPath(w.jobs.dir('app', T)), '999999 1\n');
        });
        for (const deadline = Date.now() + 20_000; existsSync(lockPath(w.jobs.dir('app', T)));) {
          assert.ok(Date.now() < deadline, `${what}: the pickup's runner ran and ended`);
          await new Promise((done) => setTimeout(done, 50));
        }
        const checkpoint = await checkpointOf(w);
        assert.deepEqual([Object.values(checkpoint.continuations!).map((record) => record.continued_at), Object.values(checkpoint.decision_requests!).map((entry) => entry.continued), (await jobOf(w)).error, (await fakeLog(w.env)).length], [[null], [false], stopped.error, 2], what);
      }
      await restarted(w, () => writeFile(log, kept));
      await closedAt(w, stopped);
    });
  });

  // The runner killed once, right after the drop the settled round makes is written to review.json, before the round is captured again.
  const DROPPED = preloaded(`
    import { appendFileSync, existsSync } from 'node:fs';
    import { JobStore } from ${built('../src/jobs.js')};
    const mark = process.env.SF_TEST_FAULT_MARK;
    const { writeReview } = JobStore.prototype;
    JobStore.prototype.writeReview = async function (...args) {
      await writeReview.apply(this, args);
      if (args[3]?.dropped?.length > 0 && !existsSync(mark)) {
        appendFileSync(mark, process.pid + '\\n');
        process.kill(process.pid, 'SIGKILL');
      }
    };
  `);
  const captures = async (w: World): Promise<string[]> => (await readdir(w.jobs.iterationDir('app', T, 2))).filter((name) => name.startsWith('review-round-'));
  const byteAt = (text: string, at: number): string => `${text.slice(0, at)}S${text.slice(at + 1)}`;
  for (const [index, [what, file, change]] of ([
    ['whole', '', (text) => text],
    ['a byte of the dropped finding in review.json changed', 'review.json', (text) => (text.lastIndexOf('still greets') === text.indexOf('still greets') ? text : byteAt(text, text.lastIndexOf('still greets')))],
    ['null beside the dropped finding in review.json', 'review.json', (text) => {
      const record = JSON.parse(text) as { dropped: unknown[] };
      return `${JSON.stringify({ ...record, dropped: [...record.dropped, null] }, null, 2)}\n`;
    }],
    ['a byte of gate.json changed', 'gate.json', (text) => byteAt(text, text.indexOf('still greets'))],
  ] as Array<[string, string, (text: string) => string]>).entries()) {
    test(`a reworded finding of both reviewers, only the gate naming the accepted entry, cut right after its drop was written, the records ${what}: ${file === '' ? 'on to Clean once, with no new review and no Fix' : 'workflow_recovery_invalid naming the record, never Clean'}`, TIMEOUT, async () => {
      const again = item('README.md', { problem: 'README.md still greets anyone.' });
      let before: { attempt: string; rounds: string[] } | undefined;
      const w = await cutAt(`dropped-${index}`, 'accept', ['dropped'], {
        options: {
          extra: DROPPED, turns: [DISPUTE[0], { write: { 'a.txt': 'a\n' }, text: '| R1 | contested | The reader is checked at README.md:1 |' }, PREPARED],
          reviews: [verdict([item('README.md')]), verdict([again])], codex: [CLEAN, verdict([{ ...again, reopens: 'R1' }])],
        },
        answer: async (each) => {
          before = { attempt: (await checkpointOf(each)).position.attempt!, rounds: await captures(each) };
          await settle(each, 'R1', 'accept');
        },
        between: async (cut) => {
          assert.deepEqual(await captures(cut), before!.rounds, 'cut before a new capture');
          if (file !== '') {
            const path = join(cut.jobs.iterationDir('app', T, 2), file);
            const text = await readFile(path, 'utf8');
            assert.ok(text.includes('still greets') && change(text) !== text);
            await writeFile(path, change(text));
          }
        },
      });
      await within(w, async () => {
        const job = await reached(w.jobs, file === '' ? isReady : atStop('workflow_recovery_invalid'));
        if (file === '') {
          assert.equal(entered(await onWorkflow(w), before!.attempt)[0], 'clean');
          const saved = await jsonOf<{ items: ReviewItem[]; dropped: ReviewItem[] }>(w, 'iterations/002/review.json');
          assert.deepEqual([saved.items.map(({ problem, reopens }) => [problem, reopens ?? '']), saved.dropped], [[[again.problem, '']], saved.items]);
        } else {
          assert.match(job.error!.message, new RegExp(`The settled review round \\(step review_round\\) changed before its outcome was applied: the \\w+ verdict \\(${file.replace('.', '\\.')}\\)`));
          assert.notEqual((await checkpointOf(w)).results.clean?.status, 'pass');
        }
        assert.deepEqual([await statuses(w), await fixesOf(w), (await reviewLog(w.env)).length, (await codexLog(w.env)).length], [['R1:accepted_risk'], [1], 2, 2]);
      });
    });
  }

  // The ledger lost or changed once the round was published, before its outcome was applied. before: the
  // ledger the last settlement was decided on.
  const LEFT_OPEN: Options = {
    turns: [DISPUTE[0], DISPUTE[1], PREPARED], reviews: [verdict([item('README.md'), item('guard.txt'), item('c.txt')]), REOPENED],
  };
  type Change = (w: World, before: string) => Promise<void>;
  const rewritten = (change: (ledger: LedgerEntry[]) => LedgerEntry[]): Change => async (w) => w.jobs.writeLedger('app', T, change(await w.jobs.readLedger('app', T)));
  const MISSING: Change = (w) => unlink(fileOf(w, 'ledger.json'));
  const REVERTED: Change = (w, before) => writeFile(fileOf(w, 'ledger.json'), before);
  const EDITED = rewritten((ledger) => ledger.map((entry) => (entry.id === 'R1' ? { ...entry, status: 'open', settled: null } : entry)));
  // What the round's own outcome writes first: the entry its clean verdict settles is fixed.
  const APPLIED = rewritten((ledger) => applyVerdict({ ledger, items: AGAIN as unknown as ReviewItem[], extra: [], reviewer: REVIEWER, iteration: 2, decides: true }).ledger);
  for (const [index, [what, how, writers, change, goesOn, options]] of ([
    ['missing', 'accept', ['intent:settle', 'write:awaiting_review'], MISSING, true, {}], ['missing', 'accept', ['final'], MISSING, true, {}],
    ['back at the one before', 'accept', ['intent:settle', 'write:awaiting_review'], REVERTED, true, {}], ['back at the one before', 'accept', ['final'], REVERTED, true, {}],
    ['back at the one before', 'decision', ['final'], REVERTED, true, {}], ['missing', 'accept', ['apply:settle'], MISSING, true, {}],
    ['written by the round\'s own outcome', 'accept', ['final'], APPLIED, true, LEFT_OPEN],
    ['another one', 'accept', ['intent:settle', 'write:awaiting_review'], EDITED, false, {}], ['another one', 'accept', ['final'], EDITED, false, {}],
    ['not readable', 'accept', ['final'], (w) => writeFile(fileOf(w, 'ledger.json'), '{'), false, {}],
  ] as Array<[string, 'accept' | 'decision', string[], Change, boolean, Options]>).entries()) {
    test(`${how}, all accepted, the ledger ${what} after ${writers.at(-1)}: ${goesOn ? 'the choices are kept and the round goes on to Clean once, with no new review' : 'workflow_recovery_invalid naming the round, that ledger left as it is, never Clean'}`, TIMEOUT, async () => {
      let before = '';
      let left = '';
      const w = await cutAt(`ledger-${index}`, how, writers, {
        options: { ...options, ...(how === 'decision' ? { overlay: BOUND, code: 'decision_requested', turns: [...DISPUTE, PREPARED] } : {}) },
        answer: async (each) => {
          await (how === 'decision' ? undefined : settled(each, 'R1', 'accept'));
          before = await readFile(fileOf(each, 'ledger.json'), 'utf8');
          await (how === 'decision' ? accepting(each) : settle(each, 'R2', 'accept'));
        },
        between: async (cut) => {
          await change(cut, before);
          left = await readFile(fileOf(cut, 'ledger.json'), 'utf8').catch(() => '');
        },
      });
      await within(w, async () => {
        const job = await reached(w.jobs, goesOn ? isReady : atStop('workflow_recovery_invalid'));
        if (goesOn) {
          await onWorkflow(w);
          assert.deepEqual(await statuses(w), ['R1:accepted_risk', 'R2:accepted_risk', ...(options === LEFT_OPEN ? ['R3:fixed'] : [])]);
          assert.deepEqual((await settlesOf(w)).map((event) => event.id), ['R1', 'R2']);
        } else {
          assert.match(job.error!.message, /The settled review round \(step review_round\) changed before its outcome was applied: the ledger is neither/);
          await restarted(w, async () => undefined);
          await quiet();
          assert.deepEqual([(await jobOf(w)).error, await readFile(fileOf(w, 'ledger.json'), 'utf8')], [job.error, left]);
          assert.notEqual((await checkpointOf(w)).results.clean?.status, 'pass');
        }
        assert.deepEqual([(await reviewLog(w.env)).length, await fixesOf(w)], [2, [1]]);
      });
    });
  }

  // Killed when the consumed decision would be marked carried out in a write of its own, its continuation marked before.
  const APART = preloaded(`import { WorkflowCheckpointStore } from ${built('../src/workflow-checkpoint.js')}; WorkflowCheckpointStore.prototype.markDecisionContinued = () => process.kill(process.pid, 'SIGKILL');`);
  test('a decision\'s ambiguous Fix stopped: its continuation and its request are carried out in one write, complete after two pickups with no other answer', TIMEOUT, async () => {
    const w = await cutAt('released', 'decision', ['launched'], {
      options: { extra: APART },
      between: async (cut) => {
        const scratch = join(scratchRoot(cut.jobs.dir('app', T)), IMPLEMENTER_SCRATCH_KEY);
        await mkdir(scratch, { recursive: true, mode: 0o700 });
        await writeFile(join(scratch, 'lease'), '999999 1\n');
      },
    });
    await within(w, async () => {
      const job = await reached(w.jobs, atStop('workflow_recovery_invalid'));
      for (const pickup of ['first', 'second']) {
        await quiet();
        const checkpoint = await checkpointOf(w);
        const [entry] = Object.values(checkpoint.decision_requests!);
        assert.deepEqual([entry!.continued, entry!.resolutions.length, Object.values(checkpoint.continuations!).map((record) => typeof record.continued_at), (await jobOf(w)).error], [true, 1, ['string'], job.error], pickup);
        await restarted(w, async () => undefined);
      }
    });
  });

  // The round's own Fix of another blocker, both disputed findings accepted.
  const OWN_FIX: Options = {
    turns: [...DISPUTE, { write: { 'a.txt': 'b\n' }, text: '| R3 | fixed | Checked now. |' }, PREPARED], reviews: [FOUND, verdict([...AGAIN, item('a.txt', { severity: 'blocker' })]), CLEAN],
  };
  for (const [index, [how, writers, full]] of ([
    ['accept', ['intent:settle', 'write:working', 'launched'], false], ['accept', ['apply:settle', 'task', 'record:launch', 'launched'], true], ['decision', ['intent:decision', 'attempt', 'write:working'], false],
  ] as Array<['accept' | 'decision', string[], boolean]>).entries()) {
    test(`${how}, all accepted beside another blocker, cut right after ${writers.join(', then ')}: the round's own Fix is sent once as saved, never a bare "continue", its edge used once`, TIMEOUT, async () => {
      let before: WorkflowCheckpointV1 | undefined;
      const w = await cutAt(`own-fix-${index}`, how, writers, { options: { ...OWN_FIX, full, ...(how === 'decision' ? { overlay: BOUND, code: 'decision_requested' } : {}) }, answer: async (each) => {
        before = await checkpointOf(each);
        await (how === 'decision' ? accepting(each) : settled(each, 'R1', 'accept').then(() => settle(each, 'R2', 'accept')));
      } });
      await within(w, async () => {
        await reached(w.jobs, isReady);
        const after = await onWorkflow(w);
        const fix = await fixText(w, 2);
        assert.deepEqual([/\[R3, blocker\]/.test(fix), /\[R[12],/.test(fix), /Review by Claude/.test(fix)], [true, false, true], fix);
        const { sent, sessions } = await fixTurns(w);
        assert.deepEqual([sent.length, sessions.length, sent[0]!.sessionId === sessions[1]], [1, 4, true]);
        assert.equal(/<fix_section n="2"[^>]*>([\s\S]*?)<\/fix_section>/.exec(sent[0]!.prompt)?.[1]?.trim(), full ? fix.trim() : undefined);
        assert.deepEqual([await fixesOf(w), await statuses(w), (await reviewLog(w.env)).length], [[1, 2], ['R1:accepted_risk', 'R2:accepted_risk', 'R3:fixed'], 3]);
        const uses = (checkpoint: WorkflowCheckpointV1): number => Object.values(checkpoint.counters.edgeUses).reduce<number>((sum, count) => sum + (count ?? 0), 0);
        assert.equal(uses(after) - uses(before!), 1);
      });
    });
  }

  for (const [index, [what, how, writers, fresh, options]] of ([
    ['its prompt was recorded', 'fix', ['launched'], false, {}],
    ['a decision\'s prompt was recorded, twice', 'decision', ['launched', 'launched'], false, {}],
    ['its prompt was recorded, the Task file too full to show it', 'fix', ['launched'], false, { full: true }],
    ['its prompt was recorded, Fixes in new sessions, the Task file full', 'fix', ['launched'], true, { full: true, extra: { SF_FIX_SESSION: 'fresh' } }],
    ['its state change', 'fix', ['intent:settle', 'write:working'], false, {}],
    ['a decision\'s state change', 'decision', ['intent:decision', 'write:working'], false, {}],
    ['its state change, the Task file too full to show it', 'fix', ['intent:settle', 'write:working'], false, { full: true }],
    ['its state change, Fixes in new sessions', 'fix', ['intent:settle', 'write:working'], true, { extra: { SF_FIX_SESSION: 'fresh' } }],
    ['its state change and again the end of the old session, Fixes in new sessions, the Task file full', 'fix', ['intent:settle', 'write:working', 'write:working'], true, { full: true, extra: { SF_FIX_SESSION: 'fresh' } }],
  ] as Array<[string, 'fix' | 'decision', string[], boolean, Options]>).entries()) {
    test(`a Fix cut right after ${what} is sent once as saved: its command${options.full === true ? ', its whole text' : ''} and ${fresh ? 'a new session' : 'the Implementer\'s session'}, never a bare "continue"`, TIMEOUT, async () => {
      const w = await cutAt(`unsent-${index}`, how, writers, { options });
      await within(w, async () => {
        await reached(w.jobs, isReady);
        await onWorkflow(w);
        const { sent, sessions } = await fixTurns(w);
        assert.deepEqual([sent.length, sessions.length], [1, 4], 'the two turns before, the Fix and the MR text');
        assert.equal(sent[0]!.sessionId, sessions[2]);
        assert.equal(sessions[2] === sessions[1], !fresh);
        const block = /<fix_section n="2"[^>]*>([\s\S]*?)<\/fix_section>/.exec(sent[0]!.prompt)?.[1];
        assert.equal(block !== undefined, options.full === true);
        if (block !== undefined) {
          assert.equal(block.trim(), (await fixText(w, 2)).trim());
        }
        assert.deepEqual([await fixesOf(w), await statuses(w), (await settlesOf(w)).map((event) => event.id)], [[1, 2], ['R1:fixed', 'R2:fixed'], ['R1', 'R2']]);
      });
    });
  }

  const TREE = async (w: World): Promise<void> => writeFile(join((await jobOf(w)).worktree!, 'late.txt'), 'late\n');
  // Another tree, and meta.json naming it as the reviewed one.
  const BOTH = async (w: World): Promise<void> => {
    await TREE(w);
    const job = await jobOf(w);
    const meta = join(w.jobs.iterationDir('app', T, 2), 'meta.json');
    await writeFile(meta, `${JSON.stringify({ ...JSON.parse(await readFile(meta, 'utf8')) as Fields, commit_tree: await worktreeTree(job.worktree!, job.base_commit!) }, null, 2)}\n`);
  };
  const RECORD = async (w: World): Promise<void> => {
    const review = join(w.jobs.iterationDir('app', T, 2), 'review.json');
    await writeFile(review, `${JSON.stringify({ ...JSON.parse(await readFile(review, 'utf8')) as Fields, verdict: 'clean', items: [] }, null, 2)}\n`);
  };
  const NULLED = (w: World): Promise<void> => writeFile(join(w.jobs.iterationDir('app', T, 2), 'review.json'), 'null\n');
  for (const [index, [how, writers, what, change, options]] of ([
    ['accept', ['intent:settle'], 'the worktree and meta.json with it', BOTH], ['accept', ['final'], 'the worktree and meta.json with it', BOTH],
    ['accept', ['intent:settle'], 'the rule checks\' finding in meta.json', withoutRules, RULED], ['accept', ['intent:settle'], 'the judged files in meta.json', withoutFile, RULED],
    ['accept', ['intent:settle'], 'the worktree', TREE], ['accept', ['apply:settle'], 'review.json', RECORD], ['accept', ['intent:settle', 'write:awaiting_review'], 'the worktree', TREE],
    ['accept', ['final'], 'review.json', RECORD], ['decision', ['intent:decision'], 'review.json', RECORD], ['decision', ['final'], 'the worktree', TREE],
    ['accept', ['intent:settle'], 'review.json, now null,', NULLED],
  ] as Array<['accept' | 'decision', string[], string, (w: World) => Promise<void>, Options?]>).entries()) {
    test(`${how}, all accepted, ${what} changed after ${writers.at(-1)}: the pickup stops with workflow_recovery_invalid naming the round, the choices kept, never Clean; another pickup adds nothing`, TIMEOUT, async () => {
      let before = '';
      const w = await cutAt(`changed-${index}`, how, writers, { ...(options === undefined ? {} : { options }), between: change, answer: async (each) => {
        before = (await checkpointOf(each)).position.attempt!;
        await (how === 'decision' ? accepting(each) : settled(each, 'R1', 'accept').then(() => settle(each, 'R2', 'accept')));
      } });
      await within(w, async () => {
        const job = await reached(w.jobs, atStop('workflow_recovery_invalid'));
        assert.match(job.error!.message, /The settled review round \(step review_round\) changed before its outcome was applied/);
        for (const pickup of ['first', 'second']) {
          const checkpoint = await onWorkflow(w);
          assert.ok(checkpoint.continuations, `${pickup}: the checkpoint has its continuations`);
          assert.deepEqual([await statuses(w), (await settlesOf(w)).map((event) => event.id)], [['R1:accepted_risk', 'R2:accepted_risk'], ['R1', 'R2']], pickup);
          assert.deepEqual(entered(checkpoint, before).filter((step) => step !== 'clean'), [], pickup);
          assert.notEqual(checkpoint.results.clean?.status, 'pass', pickup);
          assert.deepEqual([(await fakeLog(w.env)).length, (await reviewLog(w.env)).length, (await jobOf(w)).error], [2, 2, job.error], pickup);
          await (pickup === 'first' ? restarted(w, async () => undefined).then(quiet) : undefined);
        }
      });
    });
  }

  for (const [index, writers] of [['intent:settle', 'event:user_action', 'record:job_write'], ['ledger', 'apply:settle', 'write:needs_human'], ['ledger', 'ledger', 'final']].entries()) {
    test(`a finding each reviewer disputes, the first one's settlement cut right after ${writers.join(', then ')}: the stop and the finding left to settle agree after two pickups; the last settlement then goes on to Clean`, TIMEOUT, async () => {
      const w = await cutAt(`joint-${index}`, 'accept', writers, {
        options: { reviews: [FOUND, verdict([AGAIN[0]!])], codex: [CLEAN, verdict([AGAIN[1]!])] },
        answer: (each) => settle(each, 'R1', 'accept'),
      });
      await within(w, async () => {
        for (const pickup of ['first', 'second']) {
          await reached(w.jobs, (job) => atStop('review_disputed')(job) && /R2/.test(job.error!.message) && !/R1/.test(job.error!.message));
          await quiet();
          assert.deepEqual([(await offerOf(w)).findings.map((finding) => finding.id), await statuses(w), (await settlesOf(w)).map((event) => event.id)], [['R2'], ['R1:accepted_risk', 'R2:contested'], ['R1']], pickup);
          await onWorkflow(w);
          await restarted(w, async () => undefined);
        }
        await settled(w, 'R2', 'accept');
        await reached(w.jobs, isReady);
        await onWorkflow(w);
        assert.deepEqual([await statuses(w), (await settlesOf(w)).map((event) => event.id), (await reviewLog(w.env)).length, (await codexLog(w.env)).length], [['R1:accepted_risk', 'R2:accepted_risk'], ['R1', 'R2'], 2, 2]);
      });
    });
  }

  for (const logged of [true, false]) {
    test(`the stored round's own Fix, its runner killed ${logged ? 'right after the event of the gate\'s level' : 'between the gate\'s level and its event'}: the pickup leaves the level recorded once, with its event, and sends the one Fix`, TIMEOUT, async () => {
      const w = await cutAt(`level-cut-${logged}`, 'accept', ['event:gate_level'], {
        options: DOCS_BLOCKED,
        answer: async (each) => {
          await gateSince(each, 'auto');
          await settled(each, 'R1', 'accept');
          await settle(each, 'R2', 'accept');
        },
        between: async (each) => {
          const log = await readFile(each.jobs.eventsPath('app', T), 'utf8');
          assert.ok(log.split('\n').at(-2)!.includes('"type":"gate_level"'), 'the last event before the cut');
          assert.deepEqual([(await jobOf(each)).state, await fixesOf(each), existsSync(fileOf(each, 'iterations/002/gate-level.json'))], ['needs_human', [1], true]);
          await (logged ? undefined : writeFile(each.jobs.eventsPath('app', T), log.split('\n').toSpliced(-2, 1).join('\n')));
        },
      });
      await within(w, () => levelBesideFix(w));
    });

    test(`the stored round applied on its way to Clean, its runner killed ${logged ? 'right after the event of the gate\'s level' : 'between the gate\'s level and its event'}: the pickup leaves the level recorded once, with its event, and goes on with no new review; another pickup adds nothing`, TIMEOUT, async () => {
      let written = '';
      const levelFile = (each: World): Promise<string> => readFile(fileOf(each, 'iterations/002/gate-level.json'), 'utf8');
      const w = await cutAt(`level-clean-cut-${logged}`, 'accept', ['event:gate_level'], {
        // The same documentation alone, with no other blocker; the third review would be a new one.
        options: { turns: [...DOCS_BLOCKED.turns!.slice(0, 2), PREPARED], reviews: [DOCS_BLOCKED.reviews![0], verdict([reopened('README.md', 'R1'), reopened('guide.md', 'R2')]), CLEAN] },
        answer: async (each) => {
          await gateSince(each, 'auto');
          await settled(each, 'R1', 'accept');
          await settle(each, 'R2', 'accept');
        },
        between: async (each) => {
          const log = await readFile(each.jobs.eventsPath('app', T), 'utf8');
          assert.ok(log.split('\n').at(-2)!.includes('"type":"gate_level"'), 'the last event before the cut');
          assert.equal((await jobOf(each)).state, 'awaiting_review');
          written = await levelFile(each);
          await (logged ? undefined : writeFile(each.jobs.eventsPath('app', T), log.split('\n').toSpliced(-2, 1).join('\n')));
        },
      });
      await within(w, async () => {
        for (const pickup of ['first', 'second']) {
          await reached(w.jobs, isReady);
          await onWorkflow(w);
          assert.deepEqual([await levelsOf(w), await levelFile(w), (await reviewLog(w.env)).length], [[[2, 'none', false]], written, 2], pickup);
          assert.deepEqual([(await eventsOf(w)).find((event) => event.type === 'gate_level')!.ts, await statuses(w), await fixesOf(w)], [(JSON.parse(written) as Fields).at, ['R1:accepted_risk', 'R2:accepted_risk'], [1]], pickup);
          await (pickup === 'first' ? restarted(w, async () => undefined).then(quiet) : undefined);
        }
      });
    });
  }

  test('a decision\'s answer recorded and nothing more: sf serve\'s restart carries it out once, no other answer needed', TIMEOUT, async () => {
    const w = await disputed('head-only', { overlay: BOUND, code: 'decision_requested', turns: [...DISPUTE, FIXED, PREPARED], reviews: [FOUND, REOPENED, CLEAN] });
    await within(w, async () => {
      const request = await requestOf(w);
      await recordedOnly(w, request, choices('must_fix', 'must_fix'));
      await reached(w.jobs, isReady);
      const after = await onWorkflow(w);
      assert.deepEqual([after.decision_requests![request]!.resolutions.length, after.decision_requests![request]!.continued, await statuses(w), (await settlesOf(w)).map((event) => event.id), await fixesOf(w)], [1, true, ['R1:fixed', 'R2:fixed'], ['R1', 'R2'], [1, 2]]);
    });
  });

  const SIBLINGS: Options = { overlay: BOUND, code: 'decision_requested', turns: [...DISPUTE, FIXED, PREPARED], reviews: [FOUND, REOPENED, CLEAN] };
  test('two requests at one stop answered by the user: the first held with nothing settled, the last leads both settlements on the frozen route', TIMEOUT, async () => {
    const w = await disputed('siblings', SIBLINGS);
    await within(w, async () => {
      const [first, second] = await siblings(w);
      // The first answer too is refused, nothing of it recorded, while the round's evidence is stale.
      const review = join(w.jobs.iterationDir('app', T, 2), 'review.json');
      const text = await readFile(review, 'utf8');
      await writeFile(review, text.replace(/("result_attempt":\s*\{[^}]*"id":\s*")[^"]*/, '$1another'));
      const saved = await recorded(w);
      const stale = await resolve(w, first, one('R1', 'accept_risk'));
      assert.deepEqual([stale.code, await recorded(w)], [1, saved]);
      assert.match(stale.stderr, /The settlement cannot go on: .*review\.json.*Nothing was changed\./);
      await writeFile(review, text);
      const held = await resolve(w, first, one('R1', 'accept_risk'));
      assert.equal(held.code, 0, held.stdout + held.stderr);
      assert.deepEqual([(await jobOf(w)).error?.code, await statuses(w), await settlesOf(w)], ['decision_requested', ['R1:contested', 'R2:contested'], []]);
      const last = await resolve(w, second, one('R2', 'must_fix'));
      assert.equal(last.code, 0, last.stdout + last.stderr);
      await siblingsCarried(w, first, second);
    });
  });

  test('a settlement by the user is held beside an answered Retry, which would lead, while another request is unanswered: it has the settlement\'s own route', TIMEOUT, async () => {
    const w = await disputed('siblings-retry', SIBLINGS);
    await within(w, async () => {
      const [first, second] = await siblings(w);
      await restarted(w, async () => {
        const checkpoint = await checkpointOf(w);
        const requests = checkpoint.decision_requests!;
        const offers = ['retry', 'stop'].map((handler) => ({ action: handler, handler, payload: { type: 'null' as const } }));
        const made = { ...requests[first]!.request, category: 'infrastructure_error', binding: 'infra', cause: { kind: 'infrastructure', code: 'tests_unavailable' }, offers, stop_code: 'tests_unavailable' } as WorkflowDecisionRequestV1;
        const infra = { ...made, id: requestId(made) };
        requests[infra.id] = { ...requests[first]!, request: infra, resolutions: [] };
        resolveRequest(requests, { requestId: infra.id, priorHead: null, action: 'retry', payload: null, actor: 'user', at: new Date().toISOString(), reason: 'Again.' });
        await writeFile(fileOf(w, CHECKPOINT_FILE), JSON.stringify(checkpoint));
      });
      const held = await resolve(w, first, one('R1', 'accept_risk'));
      assert.equal(held.code, 0, held.stdout + held.stderr);
      const requests = (await checkpointOf(w)).decision_requests!;
      assert.deepEqual([(await jobOf(w)).error?.code, [first, second].map((id) => [requests[id]!.head !== null, requests[id]!.consumed]), await statuses(w)], ['decision_requested', [[true, null], [false, null]], ['R1:contested', 'R2:contested']]);
    });
  });

  test('two requests at one stop, both answers recorded and nothing more: sf serve\'s restart carries both out once', TIMEOUT, async () => {
    const w = await disputed('siblings-head', SIBLINGS);
    await within(w, async () => {
      const [first, second] = await siblings(w);
      assert.equal((await resolve(w, first, one('R1', 'accept_risk'))).code, 0);
      await recordedOnly(w, second, one('R2', 'must_fix'));
      await siblingsCarried(w, first, second);
    });
  });

  for (const [index, writers] of [['intent:decision', 'ledger', 'event:user_action', 'apply:decision'], ['ledger', 'attempt', 'write:working']].entries()) {
    test(`two requests at one stop, the last answer's runner killed right after ${writers.join(', then ')}: both settlements carried out once`, TIMEOUT, async () => {
      let ids: [string, string] = ['', ''];
      const w = await cutAt(`siblings-cut-${index}`, 'decision', writers, { answer: async (each) => {
        ids = await siblings(each);
        assert.equal((await resolve(each, ids[0], one('R1', 'accept_risk'))).code, 0);
        await resolve(each, ids[1], one('R2', 'must_fix'));
      } });
      await within(w, () => siblingsCarried(w, ...ids));
    });
  }
});
