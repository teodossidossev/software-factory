// A job at its dispute's stop and the user's settlement of it, for the dispute's tests
// (workflow-dispute-settlement.test.ts, workflow-dispute-kill.test.ts, workflow-dispute-recovery.test.ts).
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Job, JobStore } from '../../src/jobs.js';
import { saveRegistry } from '../../src/registry.js';
import { findingFacts, stopFindings, type StopFindings } from '../../src/stop-findings.js';
import { MAX_TASK_BYTES } from '../../src/task-file.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../../src/workflow-checkpoint-schema.js';
import { SNAPSHOT_FILE } from '../../src/workflow-snapshot.js';
import { killGroup } from './children.js';
import { rowWritten } from './decision-rows.js';
import { call, codexScript, type Env, fakeCodex, fakeLog, newEnv, newRepo, putTask, reviewScript, runCli, runnerPids, script, serve, type Served, stop } from './harness.js';

export const TIMEOUT = { timeout: 240_000 };
export const T = 'S-1';
export type Fields = Record<string, unknown>;

const MR_TEXT = [
  `feat(${T}): Greet the reader`, '',
  '## What', 'x', '## Why', 'The ticket asks for it.', '## How', 'x', '## Why the change', 'x', '## Special things to note', '- None.',
  '## Change outline', 'x', '## Testing', 'x', '## Screenshots', 'N/A', '## Checklist', '- [x] Branch name', '',
].join('\n');
export const PREPARED = { write: { [`.software-factory/${T}.mr.md`]: MR_TEXT }, text: 'prepared' };
export const verdict = (items: Fields[]): Fields => ({ output: { verdict: items.length === 0 ? 'clean' : 'fix', summary: 'Read.', items, accepted_sensitive: [] } });
export const CLEAN = verdict([]);
export const item = (path: string, extra: Fields = {}): Fields => ({ path, problem: `${path} greets anyone.`, expected: 'Check the reader first.', severity: 'major', ...extra });
export const FOUND = verdict([item('README.md'), item('guard.txt')]);
export const reopened = (path: string, id: string): Fields => item(path, { problem: `${path} still greets anyone.`, reopens: id });
export const AGAIN = [reopened('README.md', 'R1'), reopened('guard.txt', 'R2')];
export const REOPENED = verdict(AGAIN);
// R1 and R2 contested, each with its evidence.
export const DISPUTE = [
  { write: { 'README.md': 'hello world\n', 'guard.txt': 'guard\n' }, text: 'Report of iteration 1' },
  { write: { 'a.txt': 'a\n' }, text: '| R1 | contested | The reader is checked at README.md:1 |\n| R2 | contested | The guard is at guard.txt:1 |' },
];
export const FIXED = { write: { 'README.md': 'hello reader\n' }, text: '| R1 | fixed | Checked now. |\n| R2 | fixed | Checked now. |' };

export const DISPUTES = (mode: string): string => [
  `    disputes: { category_handler: reviewer_dispute, mode: ${mode}, rule_version: v1, actions: { settle_findings: settle_findings, rerun_review: rerun_review }`,
  ...(mode === 'human' ? [] : [', arbitration: { actions: [settle_findings], disputed_vendors: { claude: codex_gate, codex: claude_review } }']), ' }',
].join('');
export const OVERLAY = (...lines: string[]): string => ['schema_version: 1', 'extends: classic', ...lines, ''].join('\n');
export const BOUND = OVERLAY('bindings:', '  decisions:', DISPUTES('human'));
// The workspace switched to the workflow engine, as sf workflow engine writes it (src/workspace-engine.ts).
const SWITCHED = {
  schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1,
  history: [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }],
};

export interface World { env: Env; repo: string; jobs: JobStore; served: Served; frozen: Buffer }
export interface Options {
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
export async function disputed(name: string, options: Options = {}): Promise<World> {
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
export async function reached(jobs: JobStore, done: (job: Job) => boolean): Promise<Job> {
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
export async function begun(env: Env, file: string): Promise<void> {
  for (const deadline = Date.now() + 60_000; !existsSync(join(env.home, file));) {
    assert.ok(Date.now() < deadline, `${file}: the turn starts`);
    await new Promise((done) => setTimeout(done, 50));
  }
}
export const isReady = (job: Job): boolean => job.state === 'ready_for_human_review';
export const atStop = (code: string) => (job: Job): boolean => job.state === 'needs_human' && job.error?.code === code;

export const jobOf = async (w: World): Promise<Job> => (await w.jobs.read('app', T))!;
export const fileOf = (w: World, name: string): string => join(w.jobs.dir('app', T), name);
export const jsonOf = async <V>(w: World, name: string): Promise<V> => JSON.parse(await readFile(fileOf(w, name), 'utf8')) as V;
export const checkpointOf = (w: World): Promise<WorkflowCheckpointV1> => jsonOf<WorkflowCheckpointV1>(w, CHECKPOINT_FILE);
export const eventsOf = async (w: World): Promise<Fields[]> => (await readFile(w.jobs.eventsPath('app', T), 'utf8')).split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Fields);
export const settlesOf = async (w: World): Promise<Fields[]> => (await eventsOf(w)).filter((event) => event.type === 'user_action' && event.action === 'settle');
export const statuses = async (w: World): Promise<string[]> => (await w.jobs.readLedger('app', T)).map((entry) => `${entry.id}:${entry.status}`);
// The saved Fix sections, by the iteration each was sent at (src/fix-history.ts), and one's text.
export const fixesOf = async (w: World): Promise<number[]> => {
  const found = await Promise.all([1, 2, 3, 4, 5].map((n) => readFile(join(w.jobs.iterationDir('app', T, n), 'fix.md')).then(() => [n], () => [])));
  return found.flat();
};
export const fixText = (w: World, n: number): Promise<string> => readFile(join(w.jobs.iterationDir('app', T, n), 'fix.md'), 'utf8');
export const settle = (w: World, id: string, decision: 'accept' | 'fix', ...note: string[]): ReturnType<typeof runCli> => runCli(w.env, ['settle', 'app', T, id, decision, ...note]);
export async function settled(w: World, id: string, decision: 'accept' | 'fix', ...note: string[]): Promise<void> {
  const done = await settle(w, id, decision, ...note);
  assert.equal(done.code, 0, done.stdout + done.stderr);
}
// The steps the workflow entered after an attempt, in order, the round's children left out.
export const entered = (checkpoint: WorkflowCheckpointV1, after: string): string[] => {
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
export async function onWorkflow(w: World): Promise<WorkflowCheckpointV1> {
  const checkpoint = await carriedOut(w);
  const job = await jobOf(w);
  assert.deepEqual([job.engine, job.workflow_superseded, checkpoint.superseded], ['workflow', undefined, undefined]);
  assert.deepEqual(await readFile(fileOf(w, SNAPSHOT_FILE)), w.frozen, 'the frozen workflow is unchanged');
  for (const [key, record] of Object.entries(checkpoint.continuations ?? {})) {
    assert.deepEqual([typeof record.continued_at, record.intent?.effects.filter((effect) => !effect.done)], ['string', []], key);
  }
  return checkpoint;
}

export async function within(w: World, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } finally {
    await stop(w.served);
  }
}

// sf serve and the job's runner stopped, the files changed, and sf serve started again.
export async function restarted(w: World, change: () => Promise<void>): Promise<void> {
  await stop(w.served);
  for (const pid of await runnerPids(w.env.state)) {
    assert.ok(await killGroup(pid));
  }
  await change();
  w.served = await serve(w.env);
}

// What a refused settlement must leave as it was.
export async function recorded(w: World): Promise<string[]> {
  await rowWritten(w.jobs.dir('app', T));
  return Promise.all(['ledger.json', 'events.jsonl', CHECKPOINT_FILE, 'job.json', 'decisions.jsonl'].map((name) => readFile(fileOf(w, name), 'utf8').catch(() => 'none')));
}

// The one pending request's ID, and an answer of the user's to it.
export async function requestOf(w: World): Promise<string> {
  const listed = await runCli(w.env, ['decision', 'list', 'app', T]);
  const id = /request ([0-9a-f]{64}) /.exec(listed.stdout)?.[1];
  assert.ok(id !== undefined, listed.stdout + listed.stderr);
  return id;
}
export const choices = (one: string, two: string): string => JSON.stringify([{ id: 'R1', choice: one }, { id: 'R2', choice: two }]);
export const resolve = (w: World, request: string, payload: string, head = 'none'): ReturnType<typeof runCli> => runCli(w.env, ['decision', 'resolve', 'app', T, request, head, 'settle_findings', payload, 'As agreed.']);

export async function offerOf(w: World): Promise<StopFindings> {
  const job = await jobOf(w);
  return stopFindings(job, await findingFacts(w.jobs, job, 'workflow', new Date()), new Date())!;
}

// A rule the dispute's turn breaks: the factory's own finding of the round, kept in meta.json alone;
// then meta.json without it, and without its file among the judged ones.
export const RULED: Options = { checks: [{ id: 'no-a', message: 'No bare a.', added_line: '^a$' }], turns: [...DISPUTE, { write: { 'a.txt': 'b\n' }, text: '| R3 | fixed | Changed now. |' }, PREPARED], reviews: [FOUND, REOPENED, CLEAN] };
export type Meta = { rule_checks: { findings: unknown[] }; files: Array<{ path: string }>; commit_tree: string };
export async function changedMeta(w: World, change: (saved: Meta) => Fields): Promise<void> {
  const meta = join(w.jobs.iterationDir('app', T, 2), 'meta.json');
  const saved = JSON.parse(await readFile(meta, 'utf8')) as Meta;
  assert.deepEqual([saved.rule_checks.findings.length, saved.files.some(({ path }) => path === 'a.txt')], [1, true]);
  await writeFile(meta, `${JSON.stringify({ ...saved, ...change(saved) }, null, 2)}\n`);
}
export const withoutRules = (w: World): Promise<void> => changedMeta(w, (saved) => ({ rule_checks: { ...saved.rule_checks, findings: [] } }));
export const withoutFile = (w: World): Promise<void> => changedMeta(w, (saved) => ({ files: saved.files.filter(({ path }) => path !== 'a.txt') }));

// The gate turned on since the stop, whose round ran without it: no level of it is decided yet for the iteration.
export const gateSince = (w: World, level: string): Promise<void> => restarted(w, async () => {
  await codexScript(w.env, [CLEAN]);
  Object.assign(w.env.extra!, { SF_GATE: 'codex', SF_GATE_LEVEL: level, SF_CODEX: fakeCodex });
});
export const levelsOf = async (w: World): Promise<unknown[]> => (await eventsOf(w)).filter((event) => event.type === 'gate_level').map((event) => [event.iteration, event.level, event.ran]);
// A dispute whose changes are documentation alone, which the gate's level then skips, with another blocker of the
// stopped round: both contests accepted, that blocker is the round's own Fix.
export const DOCS_BLOCKED: Options = {
  turns: [
    { write: { 'README.md': 'hello world\n', 'guide.md': 'guard\n' }, text: 'Report of iteration 1' },
    { write: { 'notes.md': 'a\n' }, text: '| R1 | contested | The reader is checked at README.md:1 |\n| R2 | contested | The guard is at guide.md:1 |' },
    { write: { 'notes.md': 'b\n' }, text: '| R3 | fixed | Checked now. |' }, PREPARED,
  ],
  reviews: [verdict([item('README.md'), item('guide.md')]), verdict([reopened('README.md', 'R1'), reopened('guide.md', 'R2'), item('notes.md', { severity: 'blocker' })]), CLEAN],
};
// That Fix sent once, and the skipped gate's level recorded once for the stopped round's iteration, with its event, as for the Fix's own.
export async function levelBesideFix(w: World): Promise<void> {
  await reached(w.jobs, isReady);
  await onWorkflow(w);
  assert.deepEqual([await statuses(w), await fixesOf(w)], [['R1:accepted_risk', 'R2:accepted_risk', 'R3:fixed'], [1, 2]]);
  assert.deepEqual(await levelsOf(w), [[2, 'none', false], [3, 'none', false]]);
  const { at, level, ran } = await jsonOf<Fields>(w, 'iterations/002/gate-level.json');
  assert.deepEqual([(await eventsOf(w)).find((event) => event.type === 'gate_level')!.ts, level, ran], [at, 'none', false]);
}

// The writes of the handoff at which its runner is SIGKILLed (test/support/fault.ts), by the last
// answer, each run cut at several in their order (the pickup of one cut is cut at the next): the
// staging (before the ledger), the ledger, the audit events, the decision, the destination's
// admission, the publication with its Fix text, the launch and the finalization.
export const CUTS = [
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
export async function cutAt(name: string, how: (typeof CUTS)[number][0], writers: readonly string[], { between, answer, options }: Cut = {}): Promise<World> {
  const mark = join(await mkdtemp(join(tmpdir(), 'sf-kill-')), 'fired');
  const w = await disputed(name, {
    turns: [...DISPUTE, ...(how === 'accept' ? [] : [FIXED]), PREPARED], reviews: [FOUND, REOPENED, CLEAN], ...(how === 'decision' ? { overlay: BOUND, code: 'decision_requested' } : {}), ...options,
    extra: {
      NODE_OPTIONS: `--import=${new URL('./fault.js', import.meta.url).href}`, SF_TEST_FAULT: writers.join(','), SF_TEST_FAULT_MARK: mark, SF_TEST_FAULT_MODE: 'kill', ...options?.extra,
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
export const fixTurns = async (w: World): Promise<{ sent: Array<{ prompt: string; sessionId: string }>; sessions: string[] }> => {
  const runs = await fakeLog(w.env);
  return { sent: runs.filter((run) => run.prompt.startsWith(`/implement .software-factory/${T}.md Fix 2`)), sessions: runs.map((run) => run.sessionId) };
};
// The time a pickup that has nothing to do is given.
export const quiet = (): Promise<void> => new Promise((done) => setTimeout(done, 1_500));

export const one = (id: string, choice: string): string => JSON.stringify([{ id, choice }]);

// Code preloaded into every sf process beside fault.ts, given its imports of this build.
export const preloaded = (code: string): Record<string, string> => ({
  NODE_OPTIONS: `--import=${new URL('./fault.js', import.meta.url).href} --import=data:text/javascript,${encodeURIComponent(code).replaceAll('\'', '%27')}`,
});
export const built = (path: string): string => JSON.stringify(new URL(path, import.meta.url).href);
