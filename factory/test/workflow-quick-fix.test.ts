// A quick fix of a finished job (ready for the user's review, or handed over to the checkout) of the
// workflow engine, through the real sf serve, runner and CLI with the fake Claude and Codex: it takes a
// message's way back to the Fix step on the run's frozen workflow, its change is judged as its iteration
// is published (src/execution/quick-fix-step.ts), and a small one passes its round without a reviewer
// while any other gets the full one. Its refusals, each before the job's first write; a conflict at its
// commit, a Tests Fix, a pause and a limit inside it; the runner killed at each cut of its delivery, which
// sf serve's start picks up alone; and a run pinned earlier, which keeps the classic way.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { type Job, JobStore } from '../src/jobs.js';
import { type HeldLock, tryLock } from '../src/pid-lock.js';
import { saveRegistry } from '../src/registry.js';
import { lockPath } from '../src/runner.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import type { Group, Step } from '../src/workflow-schema.js';
import { SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1 } from '../src/workflow-snapshot.js';
import { eventsOf, exists, mrText, until, worktreeOf } from './support/gate.js';
import { call, codexLog, codexScript, type Env, fakeCodex, fakeLog, git, newEnv, newRepo, putTask, reviewLog, reviewScript, runCli, script, serve, type Served, stop, waitFor } from './support/harness.js';

const TIMEOUT = { timeout: 240_000 };
// Cases that share nothing (each its own environment and repository), some at a time.
const PARALLEL = { concurrency: 4 };
const T = 'E-1';
const TITLE = 'Greet the reader';
const BRANCH = 'E-1-greet-the-reader';
const CLEAN = { output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } };
const FINDING = { output: { verdict: 'fix', summary: 'Unchecked.', items: [{ path: 'README.md', problem: 'It greets anyone.', expected: 'Check the reader first.', severity: 'major' }], accepted_sensitive: [] } };
const accepts = (path: string): unknown => ({ output: { ...CLEAN.output, accepted_sensitive: [path] } });
const turn = (name: string): Record<string, unknown> => ({ write: { 'README.md': `hello ${name}\n` }, text: `Report of ${name}` });
// A change over the size a quick fix may have.
const LARGE = { write: { 'README.md': Array.from({ length: 40 }, (_, line) => `line ${line} for the reader\n`).join('') }, text: 'Report of large' };
const PREPARED = { write: { [`.software-factory/${T}.mr.md`]: mrText(`feat(${T}): ${TITLE}`) }, text: 'prepared' };
// A turn that tells it started (<name>.started) and waits for the test (<name>.go), then changes the README.
const held = (name: string): Record<string, unknown> => ({ ...turn(name), startFile: `${name}.started`, waitFile: `${name}.go` });

type Finished = 'ready_for_human_review' | 'handed_over';
const READY = 'ready_for_human_review';
interface World { env: Env; repo: string; jobs: JobStore; dir: string; served: Served }
interface Options {
  // The turns and reviews after the first delivery's own.
  turns?: unknown[];
  reviews?: unknown[];
  // The first delivery's reviews, in place of one clean one.
  first?: unknown[];
  extra?: Record<string, string>;
  command?: string;
  scope?: string;
  origin?: boolean;
  gates?: unknown[];
  lastReview?: boolean;
  // The first delivery's turns, each an iteration but the last (the MR text), in place of one.
  delivery?: unknown[];
}

// A job of workspace app brought to its first finished state by a workflow claim, its runner ended.
async function finished(name: string, state: Finished, options: Options = {}): Promise<World> {
  const env = await newEnv(name, { SF_REVIEW: 'on', SF_HANDOFF: state === 'handed_over' ? 'checkout' : 'off', ...(options.gates === undefined ? {} : { SF_GATE: 'codex', SF_GATE_LEVEL: 'full', SF_CODEX: fakeCodex }), ...options.extra });
  const engines = join(env.state, 'workspace-engines');
  await mkdir(engines, { recursive: true, mode: 0o700 });
  const history = [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }];
  await writeFile(join(engines, 'app.json'), JSON.stringify({ schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1, history }), { mode: 0o600 });
  const repo = await newRepo(env, `${name}-repo`, options.origin === true);
  const skill = join(env.home, 'team-review');
  if (options.lastReview === true) {
    await mkdir(skill);
    await writeFile(join(skill, 'SKILL.md'), '---\nname: team-review\ndescription: How the team reads a change.\n---\n# Team review\n\nRead every changed line.\n');
  }
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: options.command ?? 'echo all tests passed', ...(options.lastReview === true ? { last_review_skill: skill } : {}) } } }, env.config);
  await putTask(env, repo, T, TITLE, `main\nscope: [${options.scope ?? 'README.md'}]`);
  const delivery = options.delivery ?? [turn('reader'), PREPARED];
  await script(env, [...delivery, ...(options.turns ?? [turn('fix'), PREPARED])]);
  await reviewScript(env, [...(options.first ?? [CLEAN]), ...(options.reviews ?? [])]);
  if (options.gates !== undefined) {
    await codexScript(env, options.gates);
  }
  const jobs = new JobStore(env.state);
  const w: World = { env, repo, jobs, dir: jobs.dir('app', T), served: await serve(env) };
  try {
    await call(w.served, 'start', { workspace: 'app', ticket: T });
    await reach(w, state, delivery.length - 1);
    assert.equal((await jobOf(w)).engine, 'workflow');
  } catch (error) {
    await stop(w.served);
    throw error;
  }
  return w;
}

const jobOf = async (w: World): Promise<Job> => (await w.jobs.read('app', T))!;
const checkpointOf = async (w: World): Promise<WorkflowCheckpointV1> => JSON.parse(await readFile(join(w.dir, CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
const runnerGone = (w: World): Promise<void> => until('the runner to end', async () => !(await exists(lockPath(w.dir))));
const started = (w: World, name: string): Promise<void> => until(`${name} to start`, () => exists(join(w.env.home, `${name}.started`)));
const release = (w: World, name: string): Promise<void> => writeFile(join(w.env.home, `${name}.go`), '');
async function reach(w: World, state: Finished, iteration: number): Promise<void> {
  await waitFor(w.served, T, state, iteration);
  await runnerGone(w);
}
type Told = Awaited<ReturnType<typeof runCli>>;
const sf = async (w: World, ...words: string[]): Promise<void> => {
  const said = await runCli(w.env, words);
  assert.equal(said.code, 0, said.stdout + said.stderr);
};
const quickfix = (w: World, message = 'Greet the user.'): Promise<Told> => runCli(w.env, ['quickfix', 'app', T, message]);
async function asked(w: World, message?: string): Promise<void> {
  const said = await quickfix(w, message);
  assert.equal(said.code, 0, said.stdout + said.stderr);
  assert.match(said.stdout, /^state: working$/m);
}
// sf serve stopped, and started again with these variables beside the job's own.
async function restart(w: World, extra: Record<string, string> = {}): Promise<void> {
  await stop(w.served);
  w.env.extra = { ...w.env.extra, ...extra };
  w.served = await serve(w.env);
}
// The variables that make a writer of the runner fail once (support/fault.ts), its first skip calls passed.
const failing = async (writer: string, skip = 0): Promise<Record<string, string>> => ({
  NODE_OPTIONS: `--import=${new URL('./support/fault.js', import.meta.url).href}`, SF_TEST_FAULT: writer, SF_TEST_FAULT_SKIP: String(skip), SF_TEST_FAULT_MARK: join(await mkdtemp(join(tmpdir(), 'sf-fault-')), 'fired'),
});
// Those that kill a process right after a writer of its completed, once, its first skip calls passed, and whether it did.
async function killedAfter(writer: string, skip: number): Promise<{ extra: Record<string, string>; fired: () => Promise<boolean> }> {
  const extra: Record<string, string> = { ...await failing(writer, skip), SF_TEST_FAULT_TIMES: '1', SF_TEST_FAULT_MODE: 'kill' };
  return { extra, fired: async () => (await readFile(extra.SF_TEST_FAULT_MARK!, 'utf8').catch(() => '')).split('\n').some((line) => /^\d+$/.test(line)) };
}
// A change of README.md pushed to the base meanwhile, with this many new files beside it.
async function pushUpstream(w: World, others: number): Promise<void> {
  const upstream = join(await mkdtemp(join(tmpdir(), 'sf-upstream-')), 'app');
  execFileSync('git', ['clone', '-q', git(w.repo, 'remote', 'get-url', 'origin').trim(), upstream]);
  await writeFile(join(upstream, 'README.md'), 'hello upstream\n');
  for (let index = 0; index < others; index += 1) {
    await writeFile(join(upstream, `other-${index}.txt`), 'other\n');
  }
  git(upstream, 'add', '.');
  git(upstream, 'commit', '-q', '-m', 'upstream');
  git(upstream, 'push', '-q', 'origin', 'main');
}
const RESOLVED = { write: { 'README.md': 'hello user and upstream\n' }, text: 'Resolved.' };
async function within(w: World, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } finally {
    await stop(w.served);
  }
}

// The steps begun since the run was as before says, in order (the checks beside them left out).
const FLOW = ['fix', 'review_round', 'claude_review', 'codex_gate', 'simplify', 'mr_text', 'last_review', 'evidence', 'commit', 'handover'];
const begunSince = (before: WorkflowCheckpointV1, after: WorkflowCheckpointV1): string[] =>
  Object.keys(after.attempts).sort().filter((id) => before.attempts[id] === undefined).map((id) => after.attempts[id]!.stepId).filter((step) => FLOW.includes(step));
const reviewed = async (w: World): Promise<number> => (await reviewLog(w.env)).length;
const unpinned = async (w: World): Promise<void> => assert.deepEqual([(await jobOf(w)).workflow_superseded, (await checkpointOf(w)).superseded], [undefined, undefined], 'no pin');

// The quick fix's events, in order, and those of one asked for in iteration n and judged small in n + 1.
const quickEvents = async (w: World): Promise<Array<Record<string, unknown>>> => (await eventsOf(w.env, T)).filter((event) => event.type === 'quick_fix').map(({ ts: _ts, type: _type, continuation: _continuation, effect: _effect, ...rest }) => rest);
const actions = async (w: World): Promise<unknown[]> => (await quickEvents(w)).map((event) => event.action);
const small = (iteration: number, from: Finished = READY, files = 1, lines = 2): Array<Record<string, unknown>> => [{ iteration, action: 'asked', from }, { iteration: iteration + 1, action: 'quick', files, lines }];

// Every quick fix asked so far carried out once: its continuation finalized with every effect done, its
// request retired, its prompt sent (prompts times), and no event of an ordinary message.
async function assertAskedOnce(w: World, count = 1, prompts = 1): Promise<void> {
  const says = Object.values((await checkpointOf(w)).continuations ?? {}).filter((record) => record.action === 'say');
  assert.deepEqual(says.map((record) => [typeof record.continued_at, record.intent?.effects.filter((effect) => !effect.done)]), Array(count).fill(['string', []]), JSON.stringify(says));
  const events = await eventsOf(w.env, T);
  assert.deepEqual(says.map(({ input }) => events.filter((event) => typeof event.prompt === 'string' && String(event.say).startsWith(`say: ${input!.request_id} `)).length), Array(count).fill(prompts), 'the prompts of each');
  assert.equal(events.filter((event) => event.type === 'user_action' && event.action === 'say').length, 0);
  assert.deepEqual((await readdir(join(w.dir, 'queue'))).sort(), says.map((record) => `.said-${record.input!.request_id}.json`).sort());
}

// The job's frozen workflow changed as another version could have frozen it, its checkpoint bound to it.
async function refreeze(w: World, change: (workflow: WorkflowSnapshotV1['workflow']) => void): Promise<void> {
  let lock: HeldLock | undefined;
  await until('the runner\'s lock', async () => {
    const taken = await tryLock(lockPath(w.dir));
    lock = 'held' in taken ? taken.held : undefined;
    return lock !== undefined;
  });
  const { payload } = JSON.parse(await readFile(join(w.dir, SNAPSHOT_FILE), 'utf8')) as { payload: WorkflowSnapshotV1 };
  change(payload.workflow);
  const digest = workflowSnapshotDigest(payload);
  await writeFile(join(w.dir, SNAPSHOT_FILE), `${JSON.stringify({ digest, payload }, null, 2)}\n`);
  await writeFile(join(w.dir, CHECKPOINT_FILE), `${JSON.stringify({ ...await checkpointOf(w), snapshot_digest: digest }, null, 2)}\n`);
  await lock!.release();
}

describe('a small quick fix of a finished workflow job', PARALLEL, () => {
  test('in a ready job, the gate and a last review configured: a turn, a new MR text and commit, no reviewer; the same again', TIMEOUT, async () => {
    const said = { output: { summary: 'Nothing to say.', comments: [] } };
    const w = await finished('qf-ready', READY, { gates: [CLEAN], lastReview: true, first: [CLEAN, said], turns: [held('fix'), PREPARED, turn('again'), PREPARED] });
    await within(w, async () => {
      const before = await checkpointOf(w);
      const reviewers = async (): Promise<number[]> => [await reviewed(w), (await codexLog(w.env)).length];
      const read = await reviewers();
      await asked(w);
      await started(w, 'fix');
      const at = await jobOf(w);
      assert.deepEqual([at.state, at.prepared_commit, at.quick_fix?.from], ['working', null, READY]);
      const entered = await checkpointOf(w);
      const record = entered.continuations![`command:say:${before.position.attempt}`]!;
      assert.ok(record.route === 'workflow' && record.decision.kind === 'back');
      assert.deepEqual([record.decision.to, entered.position], ['fix', { stepId: 'fix', attempt: record.destination_attempt }]);
      await release(w, 'fix');
      await reach(w, READY, 2);
      await unpinned(w);
      assert.deepEqual(begunSince(before, await checkpointOf(w)), ['fix', 'review_round', 'mr_text', 'evidence', 'commit']);
      assert.deepEqual([await reviewers(), await quickEvents(w)], [read, small(1)]);
      const job = await jobOf(w);
      assert.deepEqual([job.quick_fix, git(w.repo, 'show', `${job.prepared_commit}:README.md`)], [undefined, 'hello fix\n']);
      await assertAskedOnce(w);
      await asked(w, 'And again.');
      await reach(w, READY, 3);
      await unpinned(w);
      assert.deepEqual([await reviewers(), await quickEvents(w)], [read, [...small(1), ...small(2)]]);
      await assertAskedOnce(w, 2);
    });
  });

  test('in a handed-over job, the hand-over switched off since: the user\'s edit comes back and counts, and it is handed over again', TIMEOUT, async () => {
    const w = await finished('qf-handed', 'handed_over', { turns: [held('fix'), PREPARED], scope: 'README.md, notes.txt' });
    await within(w, async () => {
      await restart(w, { SF_HANDOFF: 'off' });
      const before = await checkpointOf(w);
      await writeFile(join(w.repo, 'notes.txt'), 'mine\n');
      await asked(w);
      await started(w, 'fix');
      assert.equal(await readFile(join(worktreeOf(w.env, T), 'notes.txt'), 'utf8'), 'mine\n');
      await release(w, 'fix');
      await reach(w, 'handed_over', 2);
      await unpinned(w);
      assert.deepEqual(begunSince(before, await checkpointOf(w)), ['fix', 'review_round', 'mr_text', 'evidence', 'commit', 'handover']);
      assert.deepEqual([await quickEvents(w), await reviewed(w)], [small(1, 'handed_over', 2, 3), 1]);
      await assertAskedOnce(w);
    });
  });

  test('two one after the other, each measured from the job as the user had it; a message after them is reviewed', TIMEOUT, async () => {
    // The first adds a line the second keeps: three lines from the first delivery to either, two from the one to the other.
    const greeting = (name: string): Record<string, unknown> => ({ write: { 'README.md': `hello ${name}\nand welcome\n` }, text: `Report of ${name}` });
    const w = await finished('qf-twice', READY, { turns: [greeting('one'), PREPARED, greeting('two'), PREPARED, turn('three'), PREPARED], reviews: [CLEAN] });
    await within(w, async () => {
      await asked(w, 'One.');
      await reach(w, READY, 2);
      await asked(w, 'Two.');
      await reach(w, READY, 3);
      assert.equal(await reviewed(w), 1);
      await sf(w, 'say', 'app', T, 'Three.');
      await reach(w, READY, 4);
      await unpinned(w);
      assert.deepEqual([await quickEvents(w), await reviewed(w)], [[...small(1, READY, 1, 3), ...small(2)], 2]);
    });
  });

  for (const [name, title, options, reviews, judged] of [
    ['tests-small', 'a Tests Fix inside it is judged again: still small, no review', { command: 'grep -q reader README.md', turns: [turn('user'), turn('user, dear reader'), PREPARED] }, [], ['asked', 'quick', 'quick']],
    ['tests-large', 'a Tests Fix inside it is judged again: too large now, the full round', { command: 'grep -q reader README.md', turns: [turn('user'), LARGE, PREPARED] }, [CLEAN], ['asked', 'quick', 'full']],
    ['text-small', 'a change made by its MR text turn is judged too: still small, no review', { turns: [turn('fix'), { ...PREPARED, write: { ...PREPARED.write, ...(turn('text').write as object) } }, PREPARED] }, [], ['asked', 'quick', 'quick']],
    ['text-large', 'a change made by its MR text turn is judged too: too large now, the full round', { turns: [turn('fix'), { ...PREPARED, write: { ...PREPARED.write, ...LARGE.write } }, PREPARED] }, [CLEAN], ['asked', 'quick', 'full']],
  ] as Array<[string, string, Options, unknown[], string[]]>) {
    test(title, TIMEOUT, async () => {
      const w = await finished(`qf-${name}`, READY, { ...options, reviews });
      await within(w, async () => {
        await asked(w);
        await reach(w, READY, 3);
        await unpinned(w);
        assert.deepEqual([await actions(w), await reviewed(w)], [judged, 1 + reviews.length]);
        await assertAskedOnce(w);
      });
    });
  }

  test('the reviews switched off since the claim: a small one goes on, a full one waits for the user', TIMEOUT, async () => {
    const w = await finished('qf-review-off', READY, { turns: [turn('fix'), PREPARED, LARGE] });
    await within(w, async () => {
      await restart(w, { SF_REVIEW: 'off' });
      await asked(w);
      await reach(w, READY, 2);
      await assertAskedOnce(w);
      await asked(w, 'More.');
      await waitFor(w.served, T, 'awaiting_review', 3);
      await unpinned(w);
      assert.deepEqual([(await checkpointOf(w)).position.stepId, (await jobOf(w)).quick_fix, await actions(w)], ['review_round', undefined, ['asked', 'quick', 'asked', 'full']]);
    });
  });

  for (const [name, title, others, reviews] of [
    ['small', 'still small, no review', 0, []],
    ['full', 'too large with the base\'s change, both reviewers', 3, [CLEAN]],
  ] as const) {
    test(`a conflict at its commit is judged again after the conflict turn: ${title}`, TIMEOUT, async () => {
      const w = await finished(`qf-conflict-${name}`, READY, { gates: [CLEAN, CLEAN], turns: [held('fix'), PREPARED, RESOLVED, PREPARED], reviews: [...reviews], origin: true });
      await within(w, async () => {
        await asked(w);
        await started(w, 'fix');
        await pushUpstream(w, others);
        await release(w, 'fix');
        await reach(w, READY, 3);
        await unpinned(w);
        assert.deepEqual([await actions(w), await reviewed(w), (await codexLog(w.env)).length], [['asked', 'quick', others === 0 ? 'quick' : 'full'], 1 + reviews.length, 1 + reviews.length]);
        await assertAskedOnce(w);
      });
    });
  }
});

describe('a quick fix whose change is not small', PARALLEL, () => {
  const cases: Array<{ what: string; options: Options; reason: RegExp }> = [
    { what: 'over the size limit', options: { extra: { SF_QUICK_FIX_MAX_LINES: '1' } }, reason: /size: 2 lines/ },
    { what: 'outside the Task\'s scope', options: { scope: 'notes.txt', first: [accepts('README.md')], reviews: [FINDING, accepts('README.md')] }, reason: /README\.md/ },
    { what: 'on a sensitive path', options: { scope: 'README.md, package.json', reviews: [FINDING, accepts('package.json')], turns: [{ write: { 'package.json': '{}\n' }, text: 'fix' }, turn('reviewed'), PREPARED] }, reason: /package\.json/ },
  ];
  cases.forEach(({ what, options, reason }, index) => {
    test(`${what}: the round with its reviewers, its finding fixed`, TIMEOUT, async () => {
      const w = await finished(`qf-full-${index}`, READY, { turns: [turn('fix'), turn('reviewed'), PREPARED], reviews: [FINDING, CLEAN], ...options });
      await within(w, async () => {
        const before = await checkpointOf(w);
        await asked(w);
        await reach(w, READY, 3);
        await unpinned(w);
        const [first, second, ...others] = await quickEvents(w);
        assert.deepEqual([first, second?.action, others], [small(1)[0], 'full', []]);
        assert.match(JSON.stringify(second!.reasons), reason);
        assert.deepEqual(begunSince(before, await checkpointOf(w)).filter((step) => step !== 'claude_review'), ['fix', 'review_round', 'fix', 'review_round', 'mr_text', 'evidence', 'commit']);
        assert.equal(await reviewed(w), 3);
        await assertAskedOnce(w);
      });
    });
  });

  test('on a frozen workflow without the stock review routes: full whatever its size, with that reason', TIMEOUT, async () => {
    const w = await finished('qf-own-round', READY, { reviews: [CLEAN] });
    await within(w, async () => {
      await refreeze(w, (workflow) => {
        const round = workflow.flow.children.find((child) => child.id === 'review_round') as Group;
        delete (round.children.find((child) => child.id === 'claude_review') as Step).when;
      });
      await asked(w);
      await reach(w, READY, 2);
      await unpinned(w);
      const [, judged] = await quickEvents(w);
      assert.deepEqual([judged!.action, judged!.reasons, await reviewed(w)], ['full', ['review: the workflow has review steps of its own'], 2]);
      await assertAskedOnce(w);
    });
  });

  test('one that cannot be read, its baseline gone from the repository: full, with that reason', TIMEOUT, async () => {
    const w = await finished('qf-unread', READY, { turns: [held('fix'), PREPARED], reviews: [CLEAN] });
    await within(w, async () => {
      await asked(w);
      await started(w, 'fix');
      const job = await jobOf(w);
      await w.jobs.write({ ...job, quick_fix: { ...job.quick_fix!, tree: '1'.repeat(40) } });
      await release(w, 'fix');
      await reach(w, READY, 2);
      const [, judged] = await quickEvents(w);
      assert.deepEqual([judged!.action, await reviewed(w)], ['full', 2]);
      assert.match(JSON.stringify(judged!.reasons), /^\["unknown: /);
    });
  });

  test('a stop at the gate of its turn: the job stops at the judged iteration, no longer a quick fix', TIMEOUT, async () => {
    const w = await finished('qf-gate-stop', READY, { turns: [LARGE] });
    await within(w, async () => {
      // A review that resumes a session is a setting its launch cannot apply: the gate that plans it stops the job.
      await refreeze(w, (workflow) => {
        const round = workflow.flow.children.find((child) => child.id === 'review_round') as Group;
        (round.children.find((child) => child.id === 'claude_review') as Step).session = { resume: 'implement' };
      });
      await asked(w);
      await waitFor(w.served, T, 'needs_human', 2);
      await runnerGone(w);
      const job = await jobOf(w);
      assert.deepEqual([job.error?.code, job.quick_fix, await actions(w), await reviewed(w)], ['workflow_setting_unsupported', undefined, ['asked', 'full'], 1]);
    });
  });
});

describe('a quick fix whose turn\'s end fails inside the factory once its change is judged', PARALLEL, () => {
  for (const [name, change, judged, from] of [['full', LARGE, 'full', undefined], ['small', turn('fix'), 'quick', READY]] as const) {
    test(`judged ${name}, the ledger unreadable: the job stops at the judged iteration, and a message gets its review`, TIMEOUT, async () => {
      const w = await finished(`qf-ledger-${name}`, READY, { turns: [{ ...change, startFile: 'fix.started', waitFile: 'fix.go' }, turn('after'), PREPARED], reviews: [CLEAN] });
      await within(w, async () => {
        await asked(w);
        await started(w, 'fix');
        await writeFile(join(w.dir, 'ledger.json'), 'not a ledger');
        await release(w, 'fix');
        await waitFor(w.served, T, 'needs_human', 2);
        await runnerGone(w);
        const job = await jobOf(w);
        assert.deepEqual([job.error?.code, job.iteration, job.quick_fix?.from, await actions(w), await reviewed(w)], ['publish_failed', 2, from, ['asked', judged], 1]);
        await rm(join(w.dir, 'ledger.json'));
        await sf(w, 'say', 'app', T, 'Go on.');
        await reach(w, READY, 3);
        await unpinned(w);
        assert.deepEqual([await actions(w), await reviewed(w), (await jobOf(w)).quick_fix], [['asked', judged], 2, undefined]);
      });
    });
  }

  test('judged full, its state change to the review failing: the job stops from there, no longer a quick fix, and a message gets its review', TIMEOUT, async () => {
    const w = await finished('qf-review-failed', READY, { turns: [LARGE, turn('after'), PREPARED], reviews: [CLEAN] });
    await within(w, async () => {
      await restart(w, await failing('state:working>awaiting_review'));
      await asked(w);
      await waitFor(w.served, T, 'needs_human', 2);
      await runnerGone(w);
      const job = await jobOf(w);
      assert.deepEqual([job.error?.code, job.quick_fix, await actions(w), await reviewed(w)], ['publish_failed', undefined, ['asked', 'full'], 1]);
      assert.deepEqual((await eventsOf(w.env, T)).flatMap((event) => (event.state === undefined ? [] : [event.state as { from: string; to: string }])).at(-1)?.from, 'awaiting_review');
      await sf(w, 'say', 'app', T, 'Go on.');
      await reach(w, READY, 3);
      await unpinned(w);
      assert.deepEqual([await actions(w), await reviewed(w)], [['asked', 'full'], 2]);
    });
  });
});

describe('a quick fix whose MR text turn changes the code too, MR preparation failing inside the factory once that change is judged', PARALLEL, () => {
  const written = (change: Record<string, unknown>): Record<string, unknown> => ({ ...PREPARED, write: { ...PREPARED.write, ...(change.write as object) } });
  const UNSTARTED = 'its review not started';
  // The change, what fails, the writer that does (undefined: none), its calls passed before, and the last state change's from.
  const failures: Array<[judged: 'full' | 'quick', what: string, writer: string | undefined, skip: number, from: string]> = [
    ['full', 'its state change not written', 'write:awaiting_review', 1, 'preparing_mr'],
    ['full', 'its state change written without its event', 'state:preparing_mr>awaiting_review', 0, 'awaiting_review'],
    ['full', UNSTARTED, undefined, 0, 'awaiting_review'],
    ['full', `${UNSTARTED}, the stop written without its event`, 'state:awaiting_review>needs_human', 0, 'preparing_mr'],
    ['quick', 'its state change not written', 'write:awaiting_review', 1, 'preparing_mr'],
    ['quick', 'its state change written without its event', 'state:preparing_mr>awaiting_review', 0, 'awaiting_review'],
  ];
  failures.forEach(([judged, what, writer, skip, from], index) => {
    test(`judged ${judged}, ${what}: the job stops at the judged iteration, a Retry is refused, and a message gets its review`, TIMEOUT, async () => {
      const w = await finished(`qf-text-failed-${index}`, READY, { turns: [turn('fix'), written(judged === 'full' ? LARGE : turn('text')), turn('after'), PREPARED], reviews: [CLEAN] });
      await within(w, async () => {
        // The review's start reads the new iteration's gate.json: a folder there makes that read fail.
        const gate = join(w.jobs.iterationDir('app', T, 3), 'gate.json');
        await (what.startsWith(UNSTARTED) ? mkdir(gate, { recursive: true }) : undefined);
        await (writer === undefined ? undefined : restart(w, await failing(writer, skip)));
        await asked(w);
        await waitFor(w.served, T, 'needs_human', 3);
        await runnerGone(w);
        const job = await jobOf(w);
        assert.deepEqual([job.error?.code, job.iteration, job.quick_fix?.from, await actions(w), await reviewed(w)], ['mr_failed', 3, judged === 'full' ? undefined : READY, ['asked', 'quick', judged], 1]);
        assert.equal((await eventsOf(w.env, T)).flatMap((event) => (event.state === undefined ? [] : [event.state as { from: string }])).at(-1)?.from, from);
        await rm(gate, { recursive: true, force: true });
        const retried = await runCli(w.env, ['retry', 'app', T]);
        assert.deepEqual([retried.code, (await jobOf(w)).state], [1, 'needs_human'], retried.stdout);
        await sf(w, 'say', 'app', T, 'Go on.');
        await reach(w, READY, 4);
        await unpinned(w);
        assert.deepEqual([await actions(w), await reviewed(w), (await jobOf(w)).quick_fix], [['asked', 'quick', judged], 2, undefined]);
      });
    });
  });

  test('judged full, the event that says so not written: the record is gone all the same, and the change gets its review', TIMEOUT, async () => {
    const w = await finished('qf-text-event', READY, { turns: [turn('fix'), written(LARGE), PREPARED], reviews: [CLEAN] });
    await within(w, async () => {
      await restart(w, await failing('event:quick_fix', 2));
      await asked(w);
      await reach(w, READY, 3);
      await unpinned(w);
      assert.deepEqual([await actions(w), await reviewed(w), (await jobOf(w)).quick_fix], [['asked', 'quick'], 2, undefined]);
    });
  });

  test('judged small, the event that says so not written: the record stays, and the job goes on from that iteration, published once, to MR preparation without a reviewer', TIMEOUT, async () => {
    const texted = { ...written(turn('text')), text: 'Report of text' };
    const w = await finished('qf-text-event-small', READY, { turns: [turn('fix'), texted, { ...PREPARED, startFile: 'again.started', waitFile: 'again.go' }] });
    await within(w, async () => {
      await restart(w, await failing('event:quick_fix', 2));
      await asked(w);
      await started(w, 'again');
      const at = await jobOf(w);
      assert.deepEqual([at.state, at.iteration, at.quick_fix?.from, await reviewed(w)], ['preparing_mr', 3, READY, 1]);
      const published = (): Promise<string[]> => Promise.all(['report.md', 'patch.diff'].map((name) => readFile(join(w.jobs.iterationDir('app', T, 3), name), 'utf8')));
      const [report, patch] = await published();
      assert.match(report!, /^Report of text\n/);
      assert.match(patch!, /^\+hello text$/m);
      await release(w, 'again');
      await reach(w, READY, 3);
      await unpinned(w);
      assert.deepEqual([await published(), (await readdir(join(w.dir, 'iterations'))).sort()], [[report, patch], ['001', '002', '003']]);
      const job = await jobOf(w);
      assert.deepEqual([await actions(w), await reviewed(w), git(w.repo, 'show', `${job.prepared_commit}:README.md`)], [['asked', 'quick'], 1, 'hello text\n']);
      // One turn each: the first delivery's two, the quick fix's, the MR text that changed the code and the MR text after it.
      assert.equal((await fakeLog(w.env)).length, 5);
      const moves = (await eventsOf(w.env, T)).flatMap((event) => (event.state === undefined ? [] : [event.state as { from: string; to: string }]));
      assert.equal(moves.filter(({ from, to }) => from === 'preparing_mr' && to === 'awaiting_review').length, 1);
      await assertAskedOnce(w);
    });
  });
});

describe('a quick fix with a conflict at its commit, stopped once the resolution is judged and before the checkpoint settles the commit', PARALLEL, () => {
  const cases = (['full', 'quick'] as const).flatMap((judged) => (['the settlement failing', 'the runner killed after the event'] as const).map((what) => [judged, what] as const));
  cases.forEach(([judged, what], index) => {
    test(`judged ${judged}, ${what}: the recovery stop at the judged iteration, ${judged === 'full' ? 'no longer a quick fix' : 'still a quick fix'}, the conflict's record kept and nothing going on from there`, TIMEOUT, async () => {
      const w = await finished(`qf-conflict-cut-${index}`, READY, { turns: [turn('fix'), PREPARED, RESOLVED], origin: true });
      await within(w, async () => {
        const killed = what === 'the settlement failing' ? undefined : await killedAfter('event:quick_fix', 2); // asked, quick, then the resolution's
        await restart(w, killed?.extra ?? await failing('complete:commit'));
        await pushUpstream(w, judged === 'full' ? 3 : 0);
        await quickfix(w);
        if (killed !== undefined) {
          await until('the cut', killed.fired);
          await restart(w);
        }
        await waitFor(w.served, T, 'needs_human', 3);
        await runnerGone(w);
        const job = await jobOf(w);
        const record = JSON.parse(await readFile(join(w.dir, 'commit-conflict.json'), 'utf8')) as { pre_rebase_oid: string; commit_attempt: string };
        assert.deepEqual([job.error?.code, job.quick_fix?.from, await actions(w), await reviewed(w)], ['workflow_recovery_invalid', judged === 'full' ? undefined : READY, ['asked', 'quick', judged], 1]);
        assert.ok(job.error!.message.includes(record.pre_rebase_oid), job.error!.message);
        const { attempts, position } = await checkpointOf(w);
        assert.deepEqual([position.attempt, attempts[record.commit_attempt]?.disposition, attempts[record.commit_attempt]?.settled_sessions?.length], [record.commit_attempt, 'active', 1]);
        for (const words of [['retry', 'app', T], ['say', 'app', T, 'Go on.']]) {
          const said = await runCli(w.env, words);
          assert.deepEqual([said.code, (await jobOf(w)).state], [1, 'needs_human'], said.stdout);
          assert.match(said.stderr, /Restart or Abort the job\./);
        }
        await runnerGone(w);
        const before = [await jobOf(w), ...await logsOf(w)];
        await restart(w);
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        assert.deepEqual([await jobOf(w), ...await logsOf(w)], before);
      });
    });
  });
});

describe('a quick fix whose turn does not end', PARALLEL, () => {
  test('a turn that fails stops the job; a message then ends the quick fix, and its iteration is reviewed', TIMEOUT, async () => {
    const w = await finished('qf-failed', READY, { turns: [{ subtype: 'error_during_execution', errors: ['It broke.'] }, turn('after'), PREPARED], reviews: [CLEAN] });
    await within(w, async () => {
      await asked(w);
      await waitFor(w.served, T, 'needs_human', 1);
      await runnerGone(w);
      const stopped = await jobOf(w);
      assert.deepEqual([stopped.error?.code, stopped.quick_fix?.from], ['turn_failed', READY]);
      await sf(w, 'say', 'app', T, 'Go on.');
      await reach(w, READY, 2);
      await unpinned(w);
      assert.deepEqual([await actions(w), await reviewed(w)], [['asked'], 2]);
    });
  });

  test('a turn that stops the job before its first answer: the next message\'s runner tells the quick fix again first, and the change of both is reviewed', TIMEOUT, async () => {
    const w = await finished('qf-unanswered', READY, { turns: [{ startupFailure: 'The sandbox could not start.' }, turn('fix'), turn('both'), PREPARED], reviews: [CLEAN] });
    await within(w, async () => {
      await asked(w);
      await waitFor(w.served, T, 'needs_human', 1);
      await runnerGone(w);
      await sf(w, 'say', 'app', T, 'Go on.');
      await reach(w, READY, 2);
      await unpinned(w);
      const told = (await eventsOf(w.env, T)).filter((event) => event.by === 'user' && typeof event.prompt === 'string').map((event) => String(event.prompt).split('\n')[0]);
      assert.deepEqual([told, await actions(w), await reviewed(w)], [['Greet the user.', 'Greet the user.', 'Go on.'], ['asked'], 2]);
      assert.equal((await jobOf(w)).quick_fix, undefined);
    });
  });

  for (const [name, title, cut, message] of [
    ['limit', 'the usage limit, then a Resume', { subtype: 'error_during_execution', errors: ["You've hit your limit · try again in 2 hours"] }, []],
    ['pause', 'a Pause, then a Resume', { ...turn('fix'), startFile: 'fix.started', hangTool: {} }, []],
    ['message', 'a Pause, then a Resume with a message', { ...turn('fix'), startFile: 'fix.started', hangTool: {} }, ['Greet the guest instead.']],
  ] as const) {
    test(`${title}: still a quick fix, judged by its size`, TIMEOUT, async () => {
      const w = await finished(`qf-${name}`, READY, { turns: [cut, turn('guest'), PREPARED] });
      await within(w, async () => {
        await asked(w);
        if (name !== 'limit') {
          await started(w, 'fix');
          await sf(w, 'pause', 'app', T);
        }
        await waitFor(w.served, T, name === 'limit' ? 'waiting_limit' : 'paused', 1);
        await runnerGone(w);
        assert.equal((await jobOf(w)).quick_fix?.from, READY);
        await sf(w, 'resume', 'app', T, ...message);
        await reach(w, READY, 2);
        await unpinned(w);
        assert.deepEqual([await quickEvents(w), await reviewed(w)], [small(1), 1]);
      });
    });
  }
});

// The job's logs, its checkpoint and its queue, byte for byte.
const logsOf = async (w: World): Promise<string[]> => [...await Promise.all(['events.jsonl', 'decisions.jsonl', CHECKPOINT_FILE].map((name) => readFile(join(w.dir, name), 'utf8'))), ...await readdir(join(w.dir, 'queue'))];

describe('a quick fix whose runner is killed', PARALLEL, () => {
  // The quick fix asked for, its runner killed once at the writer (its first skip calls passed), sf serve stopped.
  async function cutAt(w: World, writer: string, skip = 0): Promise<void> {
    const { extra, fired } = await killedAfter(writer, skip);
    await restart(w, extra);
    await quickfix(w);
    await until('the cut', fired);
    await stop(w.served);
  }

  // Each cut: the state the job was finished in, the writer, the state it leaves, whether the entry's
  // decision is applied by then, and how often the message is told in all.
  const cuts: Array<[from: Finished, writer: string, left: string, applied: boolean, prompts?: number]> = [
    [READY, 'intent:say', READY, false],
    [READY, 'apply:say', READY, true],
    [READY, `write:${READY}`, READY, true],
    [READY, 'record:event', READY, true],
    [READY, 'event:quick_fix', READY, true],
    [READY, `state:${READY}>working`, 'working', true],
    [READY, 'prompt', 'working', true, 2], // before the turn's first answer: told again, as a message is
    [READY, 'begun:review_round', 'working', true], // the turn's gate decided, its state change not written
    [READY, 'state:working>awaiting_review', 'awaiting_review', true],
    [READY, 'begun:clean', 'awaiting_review', true],
    [READY, 'state:awaiting_review>preparing_mr', 'preparing_mr', true],
    ['handed_over', 'intent:say', 'handed_over', false],
    ['handed_over', 'write:handed_over', 'handed_over', true],
    ['handed_over', 'event:quick_fix', 'handed_over', true],
    ['handed_over', 'state:handed_over>working', 'working', true],
  ];
  cuts.forEach(([from, writer, left, applied, prompts = 1], index) => {
    test(`${from} at ${writer}: the next start goes on once, a further one changes nothing`, TIMEOUT, async () => {
      const w = await finished(`qf-kill-${index}`, from, { turns: [turn('fix'), PREPARED, PREPARED] });
      await within(w, async () => {
        const key = `command:say:${(await checkpointOf(w)).position.attempt}`;
        await cutAt(w, writer);
        assert.deepEqual([(await jobOf(w)).state, (await checkpointOf(w)).decisions.applied.includes(key)], [left, applied]);
        w.served = await serve(w.env);
        await reach(w, from, 2);
        await unpinned(w);
        assert.deepEqual([await quickEvents(w), await reviewed(w), (await jobOf(w)).quick_fix], [small(1, from), 1, undefined]);
        await assertAskedOnce(w, 1, prompts);
        // The turns: the first delivery's two, the quick fix's and one MR text. A cut comes before the turn it stands at was sent.
        assert.equal((await fakeLog(w.env)).length, 4);
        const before = await logsOf(w);
        await restart(w);
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        assert.deepEqual(await logsOf(w), before);
      });
    });
  });

  test('judged full, cut at the gate of its turn: the next start gives that iteration its review', TIMEOUT, async () => {
    const w = await finished('qf-kill-full', READY, { turns: [LARGE, PREPARED], reviews: [CLEAN] });
    await within(w, async () => {
      await cutAt(w, 'begun:review_round');
      w.served = await serve(w.env);
      await reach(w, READY, 2);
      await unpinned(w);
      assert.deepEqual([await actions(w), await reviewed(w), (await fakeLog(w.env)).length], [['asked', 'full'], 2, 4]);
      await assertAskedOnce(w);
    });
  });

  for (const [name, change, reviews, judged] of [['small', turn('fix'), [], ['asked', 'quick', 'quick']], ['full', LARGE, [CLEAN], ['asked', 'full']]] as const) {
    test(`judged ${name}, cut before the gate of its turn: the turn goes on, and its next iteration is ${name === 'small' ? 'judged as well' : 'reviewed'}`, TIMEOUT, async () => {
      const w = await finished(`qf-kill-judged-${name}`, READY, { turns: [change, change, PREPARED], reviews: [...reviews] });
      await within(w, async () => {
        await cutAt(w, 'event:quick_fix', 1);
        const cut = await jobOf(w);
        assert.deepEqual([cut.state, cut.iteration, cut.quick_fix?.from], ['working', 2, name === 'small' ? READY : undefined]);
        w.served = await serve(w.env);
        await reach(w, READY, 3);
        await unpinned(w);
        assert.deepEqual([await actions(w), await reviewed(w), (await fakeLog(w.env)).length], [judged, 1 + reviews.length, 5]);
        await assertAskedOnce(w);
      });
    });
  }

  for (const judged of ['full', 'quick'] as const) {
    test(`its MR text turn's own change judged ${judged}, cut before the state change to the review: the next start stops the job at the judged iteration, a Retry is refused, and a message gets its review`, TIMEOUT, async () => {
      const change = { ...PREPARED, write: { ...PREPARED.write, ...((judged === 'full' ? LARGE : turn('text')).write as object) } };
      const w = await finished(`qf-kill-text-${judged}`, READY, { turns: [turn('fix'), change, turn('after'), PREPARED], reviews: [CLEAN] });
      await within(w, async () => {
        await cutAt(w, 'event:quick_fix', 2);
        w.served = await serve(w.env);
        await waitFor(w.served, T, 'needs_human', 3);
        const job = await jobOf(w);
        assert.deepEqual([job.error?.code, job.quick_fix?.from, await actions(w), await reviewed(w)], ['mr_serve_restarted', judged === 'full' ? undefined : READY, ['asked', 'quick', judged], 1]);
        const retried = await runCli(w.env, ['retry', 'app', T]);
        assert.deepEqual([retried.code, (await jobOf(w)).state], [1, 'needs_human'], retried.stdout);
        await sf(w, 'say', 'app', T, 'Go on.');
        await reach(w, READY, 4);
        await unpinned(w);
        assert.deepEqual([await actions(w), await reviewed(w), (await jobOf(w)).quick_fix], [['asked', 'quick', judged], 2, undefined]);
      });
    });
  }

  test('once judged small, a size limit lowered before the next start changes nothing', TIMEOUT, async () => {
    const w = await finished('qf-limit-later', READY, {});
    await within(w, async () => {
      await cutAt(w, 'state:working>awaiting_review');
      w.env.extra = { ...w.env.extra, SF_QUICK_FIX_MAX_LINES: '1' };
      w.served = await serve(w.env);
      await reach(w, READY, 2);
      await unpinned(w);
      assert.deepEqual([await quickEvents(w), await reviewed(w)], [small(1), 1]);
      await assertAskedOnce(w);
    });
  });

  // The quick fix of a handed-over job whose Ask for changes failed past its first write, sf serve stopped.
  async function askFailed(w: World): Promise<void> {
    await writeFile(join(w.repo, 'notes.txt'), 'mine\n');
    const lock = join(w.repo, '.git', 'index.lock');
    await writeFile(lock, '');
    const said = await quickfix(w);
    assert.equal(said.code, 1, said.stdout);
    assert.match(said.stderr, /Ask for changes failed after your checkout was saved/);
    await runnerGone(w);
    const { state, handover, quick_fix: record } = await jobOf(w);
    assert.deepEqual([state, handover?.step, record?.from], ['needs_human', 'asking', 'handed_over']);
    await rm(lock);
    await stop(w.served);
  }
  // The request told as an ordinary message (prompts times), its continuation carried out once and its request retired.
  async function assertToldAsMessage(w: World, prompts: number): Promise<void> {
    const [record, ...others] = Object.values((await checkpointOf(w)).continuations ?? {}).filter((each) => each.action === 'say');
    assert.deepEqual([others, typeof record?.continued_at, record?.intent?.effects.filter((effect) => !effect.done)], [[], 'string', []], JSON.stringify(record));
    const events = await eventsOf(w.env, T);
    assert.deepEqual([
      events.filter((event) => typeof event.prompt === 'string' && String(event.say).startsWith(`say: ${record!.input!.request_id} `)).length,
      events.filter((event) => event.type === 'user_action' && event.action === 'say').length, await readdir(join(w.dir, 'queue')),
    ], [prompts, 1, [`.said-${record!.input!.request_id}.json`]]);
  }

  for (const [index, [what, writer, prompts]] of ([
    ['', undefined, 1],
    [', cut again as the job goes to working', 'write:working', 1],
    [', cut again after that state change', 'state:needs_human>working', 1],
    [', cut again at its prompt', 'prompt', 2], // before the turn's first answer: told again, as a message is
  ] as const).entries()) {
    test(`an Ask for changes that cannot be finished: the next start goes on as an ordinary message, reviewed${what}`, TIMEOUT, async () => {
      const w = await finished(`qf-ask-failed-${index}`, 'handed_over', { reviews: [CLEAN], scope: 'README.md, notes.txt' });
      await within(w, async () => {
        await askFailed(w);
        if (writer !== undefined) {
          const { extra, fired } = await killedAfter(writer, 0);
          w.env.extra = { ...w.env.extra, ...extra };
          w.served = await serve(w.env);
          await until('the cut', fired);
          await stop(w.served);
          assert.deepEqual([(await jobOf(w)).state, (await jobOf(w)).quick_fix], ['working', undefined]);
        }
        w.served = await serve(w.env);
        await reach(w, 'handed_over', 2);
        await unpinned(w);
        assert.deepEqual([await actions(w), await reviewed(w), (await fakeLog(w.env)).length, (await jobOf(w)).quick_fix], [[], 2, 4, undefined]);
        await assertToldAsMessage(w, prompts);
        const before = await logsOf(w);
        await restart(w);
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        assert.deepEqual(await logsOf(w), before);
      });
    });
  }

  test('an Ask for changes that cannot be finished, a saved Fix before the message, cut again as that Fix starts: the record is gone with it, and the next start tells an ordinary message', TIMEOUT, async () => {
    const w = await finished('qf-ask-fix', 'handed_over', { delivery: [turn('reader'), turn('fixed'), PREPARED], first: [FINDING, CLEAN], turns: [turn('user')], scope: 'README.md, notes.txt' });
    await within(w, async () => {
      await askFailed(w);
      await w.jobs.writeFixLedger('app', T, 2, { ledger: null, action: 'fix', by: 'factory', counts: {} });
      await w.jobs.writeFix('app', T, { kind: 'iteration', n: 2 }, '## Fix 2\n\nGreet by name.\n');
      const { extra, fired } = await killedAfter('write:working', 0);
      w.env.extra = { ...w.env.extra, ...extra };
      w.served = await serve(w.env);
      await until('the cut', fired);
      await stop(w.served);
      const cut = await jobOf(w);
      assert.deepEqual([cut.state, cut.last_applied_fix?.n, cut.quick_fix], ['working', 2, undefined]);
      w.served = await serve(w.env);
      const told = async (): Promise<unknown[]> => (await eventsOf(w.env, T)).filter((event) => typeof event.prompt === 'string' && event.say !== undefined);
      await until('the message to be told', async () => (await told()).length > 0);
      const said = (await eventsOf(w.env, T)).filter((event) => event.type === 'user_action' && event.action === 'say').length;
      assert.deepEqual([said, (await told()).length, await actions(w), (await jobOf(w)).quick_fix], [1, 1, [], undefined]);
    });
  });
});

describe('a quick fix that is refused', PARALLEL, () => {
  // Refused with these words: the job, its logs and its checkpoint as they were (a withdrawn continuation left out).
  async function refused(w: World, message: string, words: RegExp): Promise<void> {
    const records = async (): Promise<unknown[]> => {
      const [events, decisions, checkpoint] = await logsOf(w);
      const { continuations: _continuations, ...run } = JSON.parse(checkpoint!) as WorkflowCheckpointV1;
      return [events, decisions, run, await jobOf(w)];
    };
    const before = await records();
    const said = await quickfix(w, message);
    assert.equal(said.code, 1, said.stdout);
    assert.match(said.stderr, words);
    await runnerGone(w);
    assert.deepEqual(await records(), before);
  }

  test('an empty message, a job without a prepared commit, and a second one while the job works', TIMEOUT, async () => {
    const w = await finished('qf-refused', READY, { turns: [held('fix'), PREPARED] });
    await within(w, async () => {
      await refused(w, ' ', /message/i);
      const job = await jobOf(w);
      await w.jobs.write({ ...job, prepared_commit: null });
      await refused(w, 'Greet the user.', /no prepared commit to measure a quick fix against/);
      await w.jobs.write(job);
      await asked(w);
      await started(w, 'fix');
      const before = [await checkpointOf(w), await quickEvents(w)];
      assert.equal((await quickfix(w, 'And the guest.')).code, 1);
      assert.deepEqual([await checkpointOf(w), await quickEvents(w)], before);
      await release(w, 'fix');
      await reach(w, READY, 2);
      await unpinned(w);
      assert.deepEqual(await quickEvents(w), small(1));
    });
  });

  test('the job\'s branch in the user\'s checkout; free again, the same quick fix works', TIMEOUT, async () => {
    const w = await finished('qf-branch', READY, {});
    await within(w, async () => {
      git(w.repo, 'checkout', '-q', '--ignore-other-worktrees', BRANCH);
      await refused(w, 'Greet the user.', /checkout/);
      git(w.repo, 'checkout', '-q', 'main');
      await asked(w);
      await reach(w, READY, 2);
      await unpinned(w);
      assert.deepEqual(await quickEvents(w), small(1));
    });
  });

  test('a run over its frozen budget', TIMEOUT, async () => {
    const w = await finished('qf-budget', READY, {});
    await within(w, async () => {
      await refreeze(w, (workflow) => { workflow.limits.cost_usd = 0.0001; });
      await refused(w, 'Greet the user.', /cost limit reached/i);
    });
  });
});

test('a run pinned to the classic engine earlier takes its quick fix there', TIMEOUT, async () => {
  const w = await finished('qf-pinned', READY, {});
  await within(w, async () => {
    await w.jobs.write({ ...(await jobOf(w)), workflow_superseded: 'command' });
    const { position } = await checkpointOf(w);
    await asked(w);
    await reach(w, READY, 2);
    const after = await checkpointOf(w);
    assert.deepEqual([(await jobOf(w)).workflow_superseded, after.position, after.continuations ?? {}], ['command', position, {}]);
    assert.deepEqual([await quickEvents(w), await reviewed(w)], [small(1), 1]);
  });
});
