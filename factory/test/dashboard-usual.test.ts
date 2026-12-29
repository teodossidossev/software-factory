// The mark of a job that is out of the usual before its end (src/dashboard-usual.ts), in the rows of the
// Board and in the detail of a job as they are built from job directories written by hand: its words, how
// often the jobs to compare with are read, and what is left when a read fails.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { mock, test, type TestContext } from 'node:test';
import { Landings } from '../src/dashboard-landings.js';
import { jobDetail, jobsPayload, ToolCallCounter } from '../src/dashboard-payloads.js';
import { fixText } from '../src/fix-history.js';
import { type Job, JobStore } from '../src/jobs.js';
import { factoryPrompt } from '../src/prompts.js';
import { fakeActions, fakeSetup } from './support/dashboard-client.js';
import { temp } from './support/harness.js';

const MINUTE = 60_000;
const START = Date.parse('2026-12-15T12:00:00.000Z');
// Minutes from the start of the day.
const at = (minutes: number): string => new Date(Date.parse('2026-12-15T00:00:00.000Z') + minutes * MINUTE).toISOString();

interface Seed {
  workspace?: string;
  // The cost of each round, null when it is not known.
  usd: ReadonlyArray<number | null>;
  points?: Job['points'];
  state?: Job['state'];
  tokens?: number;
  created?: number;
  ended?: number;
  // What began each round after the first: a message of the user, a Fix with findings of the reviews or with
  // failed tests, or another prompt of the factory.
  began?: ReadonlyArray<'message' | 'review' | 'tests' | 'other'>;
}

interface World {
  jobs: JobStore;
  put(ticket: string, seed: Seed): Promise<Job>;
  finished(count: number, points: Job['points'], seed: Seed): Promise<void>;
  // The mark of each row, null for a row without one.
  board(): Promise<Record<string, string | null>>;
  page(ticket: string): Promise<Awaited<ReturnType<typeof jobDetail>>>;
  pass(ms: number): void;
  // What the console logged as errors.
  errors: string[];
  lists: { callCount(): number };
}

// The landings of the Board list the jobs through a store of their own, so each list that lists counts is
// one for the comparison. No job works where lists are counted, because the estimate of its end lists too.
async function world(t: TestContext, name: string): Promise<World> {
  mock.timers.enable({ apis: ['Date'], now: START });
  const root = join(temp, `usual-${name}`);
  await mkdir(root, { recursive: true });
  const jobs = new JobStore(root);
  const landings = new Landings(new JobStore(root));
  const errors: string[] = [];
  const logged = mock.method(console, 'error', (one: unknown) => void errors.push(String(one)));
  const lists = mock.method(jobs, 'listAll');
  t.after(() => {
    mock.timers.reset();
    logged.mock.restore();
  });
  const put = async (ticket: string, { workspace = 'app', usd, points, state = 'pushed', tokens = 0, created = 0, ended = 100, began = [] }: Seed): Promise<Job> => {
    const job: Job = {
      workspace, ticket, branch: `${ticket}-x`, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null, prepared_commit: null,
      mr_attempts: 0, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: tokens, state, iteration: usd.length, session_id: null, mr: null, created_at: at(created), updated_at: at(ended),
      ...(points === undefined ? {} : { points }),
    };
    await jobs.write(job);
    for (const [index, cost] of usd.entries()) {
      await jobs.writeIteration(workspace, ticket, {
        report: 'Report.', patch: Buffer.from(''),
        meta: { iteration: index + 1, started_at: at(100), ended_at: at(100), denials: [], changed_files: [], patch_truncated: false, submodule_changed: [], cost_usd: cost, cost_usd_total: cost, duration_ms: 10 },
      });
    }
    await rm(jobs.eventsPath(workspace, ticket), { force: true });
    for (const [index, cause] of [null, ...began].entries()) {
      if (cause === 'tests') {
        await jobs.writeFix(workspace, ticket, { kind: 'iteration', n: index }, fixText(index, 'Tests', 'They fail.'));
      }
      const text = cause === 'message' ? 'Make it blue.' : cause === 'other' ? 'Continue where you stopped.' : `/implement .software-factory/${ticket}.md${cause === null ? '' : ` Fix ${index}`}`;
      await jobs.appendEvent(workspace, ticket, { ts: at(1), iteration: index + 1, prompt: factoryPrompt(text, ticket, index + 1), by: cause === 'message' ? 'user' : 'factory' } as never);
    }
    return job;
  };
  return {
    jobs, put, errors, lists: lists.mock,
    finished: async (count, points, seed) => {
      for (let number = 1; number <= count; number += 1) {
        await put(`${points ?? 'N'}P-${number}`, { points, ...seed });
      }
    },
    board: async () => {
      const { jobs: rows } = await jobsPayload(jobs, fakeSetup(), fakeActions(), new ToolCallCounter(), landings);
      return Object.fromEntries(rows.map(({ ticket, unusual }) => [ticket, unusual ?? null]));
    },
    page: async (ticket) => {
      const job = (await jobs.read('app', ticket)) ?? (await jobs.read('web', ticket));
      return jobDetail(jobs, job!, true, fakeActions(), fakeSetup());
    },
    pass: (ms) => mock.timers.tick(ms),
  };
}

type Causes = NonNullable<Seed['began']>;
// Of a job with seven rounds.
const SEVEN: Causes =['message', 'review', 'message', 'message', 'review', 'message'];
const dollars = (count: number, usd = 0.1): number[] => Array.from({ length: count }, () => usd);
const marks = (rows: Record<string, string | null>): Record<string, string> => Object.fromEntries(Object.entries(rows).flatMap(([ticket, mark]) => (mark === null ? [] : [[ticket, mark]])));
const DEAR = 'Out of the usual for its size: $13.00 (usual $4.00)';

// Six jobs of one point that have ended, the last of them archived, and one that waits and is dear.
async function dear(t: TestContext, name: string): Promise<World & { archived: string }> {
  const made = await world(t, name);
  await made.finished(5, 1, { usd: [4] });
  await made.put('GONE', { usd: [4], points: 1 });
  const archived = await made.jobs.archive('app', 'GONE');
  await made.put('T-1', { usd: [13], points: 1, state: 'needs_human' });
  return { ...made, archived };
}

// Makes readFile of node:fs/promises fail for the paths that the test names. ToolCallCounter opens the log.
async function failing(broken: (path: string) => boolean, work: () => Promise<void>): Promise<void> {
  const real = fs.promises.readFile;
  const mocked = mock.method(fs.promises, 'readFile', ((path: string, ...rest: []) => (broken(String(path)) ? Promise.reject(new Error('EIO: the log cannot be read')) : real(path, ...rest))) as never);
  syncBuiltinESMExports();
  try {
    await work();
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
}

// ---------- The words ----------

test('usual: a job before its end has the mark above three times the usual of its points, "so far" while it works and "at least" when a part of its cost is not known; after its end it has none', async (t) => {
  const { finished, put, board, page } = await world(t, 'cost');
  await finished(5, 1, { usd: [4] });
  const both = async (seed: Omit<Seed, 'points'>): Promise<Array<string | null | undefined>> => {
    await put('T-1', { points: 1, ...seed });
    return [(await board())['T-1'], (await page('T-1')).job.unusual];
  };
  const twice = (mark: string): string[] => [mark, mark];
  assert.deepEqual(await both({ usd: [12], state: 'working' }), [null, undefined]);
  assert.deepEqual(await both({ usd: [12.01], state: 'working' }), twice('Out of the usual for its size: $12.01 so far (usual $4.00)'));
  assert.deepEqual(await both({ usd: [12.01], state: 'waiting_limit' }), twice('Out of the usual for its size: $12.01 so far (usual $4.00)'));
  for (const state of ['needs_human', 'paused', 'ready_for_human_review', 'handed_over'] as const) {
    assert.deepEqual(await both({ usd: [12.01], state }), twice('Out of the usual for its size: $12.01 (usual $4.00)'), state);
  }
  assert.deepEqual(await both({ usd: [13, null], state: 'working', began: ['review'] }), twice('Out of the usual for its size: at least $13.00 so far (usual $4.00) · 1 review findings'));
  for (const state of ['pushed', 'aborted', 'failed', 'completed'] as const) {
    assert.deepEqual(await both({ usd: [12.01], state }), [null, undefined], state);
  }
});

test('usual: the cost, the rounds and the tokens stand in this order; without points it is the workspace; the greatest cause stands first and a round of which nothing says the cause last', async (t) => {
  const { finished, put, board, page } = await world(t, 'words');
  await finished(5, undefined, { usd: [9.5, 9.5], tokens: 600_000 });
  await put('ALL', { usd: dollars(7, 64.1 / 7), tokens: 2_100_000, state: 'needs_human', began: SEVEN });
  await put('ROUNDS', { usd: dollars(7), state: 'needs_human', began: ['review', 'message'] });
  const all = 'Out of the usual for its workspace: $64.10 (usual $19.00); 7 rounds (usual 2); 2.1M Codex gate tokens (usual 600k) · 4 your message, 2 review findings';
  const rounds = 'Out of the usual for its workspace: 7 rounds (usual 2) · 1 review findings, 1 your message, 4 not known';
  await put('EACH', { usd: dollars(7), state: 'needs_human', began: ['other', 'message', 'tests', 'review', 'other'] });
  const each = 'Out of the usual for its workspace: 7 rounds (usual 2) · 2 other, 1 review findings, 1 failed tests, 1 your message, 1 not known';
  assert.deepEqual(marks(await board()), { ALL: all, EACH: each, ROUNDS: rounds });
  assert.deepEqual([(await page('ALL')).job.unusual, (await page('ROUNDS')).job.unusual, (await page('EACH')).job.unusual], [all, rounds, each]);
});

test('usual: the finished jobs of its points count also when they lie behind the last 31 of the workspace', async (t) => {
  const { finished, put, board, page } = await world(t, 'behind');
  await finished(5, 1, { usd: [4], ended: 50 });
  await finished(32, 5, { usd: [30] });
  await put('T-1', { usd: [13], points: 1, state: 'needs_human' });
  assert.deepEqual([marks(await board()), (await page('T-1')).job.unusual], [{ 'T-1': DEAR }, DEAR]);
});

test('usual: a usual number of rounds that is no whole one is written as in the warning on Stats', async (t) => {
  const { finished, put, board } = await world(t, 'half');
  await finished(3, 1, { usd: dollars(2) });
  await finished(3, 2, { usd: dollars(3) });
  await put('T-1', { usd: dollars(8), state: 'needs_human', points: 1, began: ['message', ...SEVEN] });
  assert.deepEqual(marks(await board()), { 'T-1': 'Out of the usual for its workspace: 8 rounds (usual 2.5) · 5 your message, 2 review findings' });
});

// ---------- When the jobs to compare with are read ----------

test('usual: the jobs to compare with are listed once in a minute for the Board and the pages; a workspace whose first job begins meanwhile waits for the next time', async (t) => {
  const { finished, put, board, page, pass, lists } = await dear(t, 'minute');
  await finished(5, 1, { workspace: 'web', usd: [4] });
  assert.deepEqual([marks(await board()), lists.callCount()], [{ 'T-1': DEAR }, 1]);
  await put('W-1', { workspace: 'web', usd: [13], points: 1, state: 'needs_human' });
  pass(MINUTE - 1);
  assert.deepEqual([marks(await board()), (await page('W-1')).job.unusual, (await page('T-1')).job.unusual, lists.callCount()], [{ 'T-1': DEAR }, undefined, DEAR, 1]);
  pass(2);
  assert.deepEqual([marks(await board()), (await page('W-1')).job.unusual, lists.callCount()], [{ 'T-1': DEAR, 'W-1': DEAR }, DEAR, 2]);
});

test('usual: a page that is built while the Board still lists the jobs waits for that list, and both have the mark', async (t) => {
  const { jobs, board, page } = await dear(t, 'shared');
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const listAll = jobs.listAll.bind(jobs);
  let listing!: () => void;
  const begun = new Promise<void>((resolve) => (listing = resolve));
  const lists = mock.method(jobs, 'listAll', async (...args: Parameters<typeof listAll>) => {
    listing();
    await held;
    return listAll(...args);
  });
  let ended = 0;
  const counted = <T>(build: Promise<T>): Promise<T> => build.finally(() => (ended += 1));
  const ofBoard = counted(board().then(marks));
  await begun;
  // The page counts its causes right before it asks for the comparison.
  const builds = [ofBoard, counted(page('T-1').then(({ job }) => job.unusual))];
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual([ended, lists.mock.callCount()], [0, 1]);
  release();
  assert.deepEqual([await Promise.all(builds), lists.mock.callCount()], [[{ 'T-1': DEAR }, DEAR], 1]);
});

test('usual: a pushed job that works again within the minute is not compared with itself', async (t) => {
  const { finished, put, board, page } = await world(t, 'again');
  await finished(4, 1, { usd: [4] });
  await put('OTHER', { usd: [4], points: 1, state: 'needs_human' });
  await put('T-1', { usd: [4], points: 1 });
  assert.deepEqual(marks(await board()), {});
  // With the older copy of itself there would be five.
  await put('T-1', { usd: [13], points: 1, state: 'needs_human' });
  assert.deepEqual([marks(await board()), (await page('T-1')).job.unusual], [{}, undefined]);
  // Another job is compared with those five.
  await put('OTHER', { usd: [13], points: 1, state: 'needs_human' });
  assert.deepEqual(marks(await board()), { OTHER: DEAR });
});

// ---------- What is left when a read fails ----------

test('usual: when the jobs cannot be listed, the Board has all its rows and the page the rest of its detail, without the mark for the rest of the minute; the log has the error once', async (t) => {
  const { jobs, board, page, pass, errors } = await dear(t, 'list-fails');
  const lists = mock.method(jobs, 'listAll', () => Promise.reject(new Error('EMFILE: too many open files')));
  const rows = await board();
  assert.deepEqual([Object.keys(rows).length, marks(rows)], [6, {}]);
  const detail = await page('T-1');
  assert.deepEqual([detail.job.unusual, detail.iterations.length, detail.round_causes?.rounds.length], [undefined, 1, 1]);
  assert.deepEqual([errors, lists.mock.callCount()], [['Error: EMFILE: too many open files'], 1]);
  lists.mock.restore();
  pass(MINUTE - 1);
  assert.deepEqual(marks(await board()), {});
  pass(2);
  assert.deepEqual([marks(await board()), (await page('T-1')).job.unusual], [{ 'T-1': DEAR }, DEAR]);
});

test('usual: an archived job whose job.json is broken is left out, and the marks are there', async (t) => {
  const { jobs, board, page, archived, errors } = await dear(t, 'broken');
  await writeFile(join(jobs.dir('app', archived), 'job.json'), '{"workspace": "app", ');
  assert.deepEqual([marks(await board()), (await page('T-1')).job.unusual, errors], [{ 'T-1': DEAR }, DEAR, []]);
});

test('usual: when one finished job cannot be measured, no job has the mark and nothing is listed or measured again within the minute; after it both have it', async (t) => {
  const { jobs, board, page, pass, archived, errors, lists } = await dear(t, 'measure-fails');
  // Only the comparison measures an archived job.
  let measured = 0;
  const iterationDir = jobs.iterationDir.bind(jobs);
  let broken = true;
  mock.method(jobs, 'iterationDir', (workspace: string, name: string, number: number) => {
    if (name === archived) {
      measured += 1;
      if (broken) {
        throw new Error('EIO: the job cannot be measured');
      }
    }
    return iterationDir(workspace, name, number);
  });
  const rows = await board();
  assert.deepEqual([Object.keys(rows).length, marks(rows), measured], [6, {}, 1]);
  const detail = await page('T-1');
  assert.deepEqual([detail.job.unusual, detail.iterations.length, detail.round_causes?.rounds.length], [undefined, 1, 1]);
  broken = false;
  pass(MINUTE - 1);
  assert.deepEqual([marks(await board()), (await page('T-1')).job.unusual], [{}, undefined]);
  assert.deepEqual([errors, lists.callCount(), measured], [['Error: EIO: the job cannot be measured'], 1, 1]);
  pass(2);
  assert.deepEqual([marks(await board()), (await page('T-1')).job.unusual, lists.callCount()], [{ 'T-1': DEAR }, DEAR, 2]);
  assert.ok(measured > 1);
});

// Adds T-7, whose causes the tests make unreadable. The mark of T-1 may not change by that.
async function rounds(t: TestContext, name: string): Promise<World> {
  const made = await dear(t, name);
  await made.put('T-7', { usd: dollars(7), points: 1, state: 'needs_human', began: SEVEN });
  return made;
}
const ROUNDS = 'Out of the usual for its size: 7 rounds (usual 1)';
const ROUNDS_WHY = `${ROUNDS} · 4 your message, 2 review findings`;

test('usual: when the causes of a job cannot be counted, its mark ends after the measures on its card and on its page, which has the rest of its detail; the next build within the minute tries again', async (t) => {
  const { jobs, board, page, errors } = await rounds(t, 'count-fails');
  const iterationDir = jobs.iterationDir.bind(jobs);
  // The cost of the row is read by the same function, outside the count.
  const broken = mock.method(jobs, 'iterationDir', (workspace: string, name: string, number: number) => {
    if (name === 'T-7' && new Error().stack!.includes('roundCauses')) {
      throw new Error('EIO: the causes cannot be counted');
    }
    return iterationDir(workspace, name, number);
  });
  const rows = await board();
  assert.deepEqual([Object.keys(rows).length, marks(rows), errors], [7, { 'T-1': DEAR, 'T-7': ROUNDS }, ['Error: EIO: the causes cannot be counted']]);
  const detail = await page('T-7');
  assert.deepEqual([detail.job.unusual, 'round_causes' in detail, detail.iterations.length, errors.length], [ROUNDS, false, 7, 2]);
  broken.mock.restore();
  assert.deepEqual(marks(await board()), { 'T-1': DEAR, 'T-7': ROUNDS_WHY });
  const again = await page('T-7');
  assert.deepEqual([again.job.unusual, again.round_causes?.rounds.length], [ROUNDS_WHY, 7]);
});

test('usual: when the log of a job cannot be read for its causes, its mark on the Board ends after the measures and every row stays; the next build tries again, and what it counts is kept while the job has these rounds', async (t) => {
  const { jobs, put, board, errors } = await rounds(t, 'log-fails');
  const log = jobs.eventsPath('app', 'T-7');
  let reads = 0;
  let broken = true;
  await failing((path) => {
    reads += path === log ? 1 : 0;
    return broken && path === log;
  }, async () => {
    const { jobs: rows } = await jobsPayload(jobs, fakeSetup(), fakeActions(), new ToolCallCounter());
    assert.deepEqual([rows.length, rows.find(({ ticket }) => ticket === 'T-7')!.tool_calls], [7, 0]);
    assert.deepEqual(marks(Object.fromEntries(rows.map(({ ticket, unusual }) => [ticket, unusual ?? null]))), { 'T-1': DEAR, 'T-7': ROUNDS });
    assert.deepEqual([reads, errors], [1, ['Error: EIO: the log cannot be read']]);
    broken = false;
    assert.deepEqual([marks(await board()), reads], [{ 'T-1': DEAR, 'T-7': ROUNDS_WHY }, 2]);
    assert.deepEqual([marks(await board()), reads], [{ 'T-1': DEAR, 'T-7': ROUNDS_WHY }, 2]);
    await put('T-7', { usd: dollars(8), points: 1, state: 'needs_human', began: [...SEVEN, 'message'] });
    assert.deepEqual([marks(await board())['T-7'], reads], ['Out of the usual for its size: 8 rounds (usual 1) · 5 your message, 2 review findings', 3]);
  });
});

test('usual: a log that cannot be read fails the page of the job', async (t) => {
  const { jobs, page } = await rounds(t, 'page-log');
  await failing((path) => path === jobs.eventsPath('app', 'T-7'), () => assert.rejects(page('T-7'), /EIO: the log cannot be read/u));
});

test('usual: a second run of a ticket with as many rounds as the first shows its own causes', async (t) => {
  const { jobs, put, board } = await rounds(t, 'second-run');
  assert.equal((await board())['T-7'], ROUNDS_WHY);
  await jobs.archive('app', 'T-7');
  await put('T-7', { usd: dollars(7), points: 1, state: 'needs_human', created: 200, began: ['review', 'review', 'review', 'review', 'review', 'message'] });
  assert.equal((await board())['T-7'], `${ROUNDS} · 5 review findings, 1 your message`);
});
