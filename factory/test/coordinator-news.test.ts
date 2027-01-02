// sf coordinator news (src/coordinator-news.ts) in this process on real stores: the line of each kind
// of news and what gives none, the factory's own next steps (a landing, an automatic landing, a running
// update), what was told and the file that keeps it, the calls that run together and those that fail.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { coordinatorNews, newsFile, type NewsMode } from '../src/coordinator-news.js';
import { EXCLUSIONS } from '../src/execution/auto-land-eligibility.js';
import { landingId, type LandingRecord, writeLanding } from '../src/execution/auto-land.js';
import { type EventRecord, type Job, type JobState, JobStore } from '../src/jobs.js';
import { localTime } from '../src/local-time.js';
import type { PlanCheck } from '../src/queue-plan.js';
import { type QueueFile, QueueStore, RunQueue } from '../src/queue.js';
import { resolveWorkspace, saveRegistry } from '../src/registry.js';
import { writeResult } from '../src/review-result-store.js';
import { Setup } from '../src/setup.js';
import { type CheckRecord, currentCheckSha256, TaskChecks } from '../src/task-check.js';
import { ARCHIVE_DIR, DRAFT_MARKER, OLD_DRAFT_MARKER, TASK_DIR } from '../src/task-file.js';
import { newMarker, removeMarker, type UpdatePhase, writeMarker } from '../src/update.js';
import { type Env, git, newEnv, newRepo } from './support/harness.js';

// The one workspace that may land by itself.
const WS = 'software-factory';
const HOUR = 3_600_000;
// A moment of the last hours, with milliseconds that no printed line shows.
const ago = (hours: number): string => new Date(Math.floor(Date.now() / 1000) * 1000 - hours * HOUR + 250).toISOString();
const line = (ticket: string, time: string, words: string): string => `${localTime(time)}  ${WS}/${ticket}  ${words}`;
const NOTHING = ['nothing new'];

interface World {
  env: Env;
  repo: string;
  jobs: JobStore;
  queue: QueueStore;
  checks: TaskChecks;
  plans: Map<string, PlanCheck>;
  news(mode?: NewsMode): Promise<string[]>;
}

async function world(name: string, autoLand = false): Promise<World> {
  const env = await newEnv(`news-${name}`);
  const repo = await newRepo(env, `news-${name}-repo`, false);
  await saveRegistry({ workspaces: { [WS]: { read_checkout: repo, work_checkout: repo, ...(autoLand ? { auto_land: true } : {}) } } }, env.config);
  await mkdir(join(repo, TASK_DIR), { recursive: true });
  await mkdir(env.state, { recursive: true });
  const jobs = new JobStore(env.state);
  const resolve = (workspace: string) => resolveWorkspace(workspace, env.config);
  const setup = new Setup({ configDir: env.config, jobs, exclusive: () => Promise.reject(new Error('news changes nothing')) });
  const checks = new TaskChecks({
    resolve, claudePath: undefined, sandbox: undefined, model: undefined, maxTurns: 1, rulesMaxBytes: 49152, stateDir: env.state, configDir: env.config, worktreeRoot: join(env.state, 'worktrees'),
  });
  const queue = new QueueStore(env.state, 1);
  const plans = new Map<string, PlanCheck>();
  const run = new RunQueue(queue, { start: async () => ({}) as never, fetchBase: async () => undefined, limitReset: async () => 'skipped' as const }, setup, jobs, {
    resolve, planCheck: async (_workspace, ticket) => plans.get(ticket)!,
  });
  return { env, repo, jobs, queue, checks, plans, news: async (mode = 'new') => (await coordinatorNews({ setup, queue: run, checks }, env.state, mode)).lines };
}

const taskPath = (w: World, ticket: string): string => join(w.repo, TASK_DIR, `${ticket}.md`);
const taskText = (ticket: string, body = 'Change the README.', front = ''): string => `---\nticket: ${ticket}\ntitle: Title of ${ticket}\nbase: main\n${front}---\n\n# ${ticket}\n\n${body}\n`;
async function putTask(w: World, ticket: string, text = taskText(ticket), written = ago(1)): Promise<string> {
  await writeFile(taskPath(w, ticket), text);
  await utimes(taskPath(w, ticket), new Date(written), new Date(written));
  return written;
}

const MR = { host: 'github' as const, number: 7, url: 'https://github.com/acme/app/pull/7' };
async function putJob(w: World, ticket: string, state: JobState, extra: Partial<Job> = {}): Promise<Job> {
  const job = {
    workspace: WS, ticket, branch: `${ticket}-branch`, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null,
    prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, state, iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, created_at: ago(9), updated_at: ago(3),
    mr: null, ...extra,
  } as Job;
  await w.jobs.write(job);
  return job;
}

// A merged job with the landing mark of its log.
async function putLanded(w: World, ticket: string, merged: string): Promise<void> {
  await putJob(w, ticket, 'pushed', { mr: { ...MR, state: 'merged', merged_at: merged } });
  await w.jobs.appendEvent(WS, ticket, { ts: merged, type: 'merge_request', action: 'merged', ...MR, mr_state: 'merged', iteration: 1, merged_at: merged } as unknown as EventRecord);
}

const finding = (severity: string) => ({ kind: 'gap', where: 'Files', problem: 'It is not said.', fix: 'Say it.', severity });
// A finished check of the ticket's present text.
async function putCheck(w: World, ticket: string, ended: string, fields: object = {}): Promise<void> {
  const workspace = await resolveWorkspace(WS, w.env.config);
  await w.checks.store.write({
    workspace: WS, ticket, sha256: await currentCheckSha256(workspace, ticket, await readFile(taskPath(w, ticket), 'utf8')), commit: null, status: 'checked',
    output: { paraphrase: 'Ready.', findings: [], files: [], verdict: 'ready' }, error: null, model: null, cost_usd: null, started_at: ended, ended_at: ended, ...fields,
  } as CheckRecord);
}
const notReady = { output: { paraphrase: 'Not ready.', findings: [finding('blocker'), finding('major'), finding('major')], files: [], verdict: 'not_ready' } };

async function putQueue(w: World, fields: Partial<QueueFile>): Promise<void> {
  await w.queue.write({ ...(await w.queue.read()), ...fields });
}
const queued = (...tickets: string[]): QueueFile['entries'] => tickets.map((ticket) => ({ workspace: WS, ticket, queued_at: ago(5) }));

test('each row of the table gives its line, the oldest first, with the local time', async () => {
  const w = await world('table');
  const times = Object.fromEntries(['N-1', 'N-2', 'N-3', 'N-4', 'N-5', 'N-6', 'N-7', 'N-8', 'N-9', 'N-10', 'N-11', 'N-12'].map((ticket, index) => [ticket, ago(20 - index)])) as Record<string, string>;
  const expected: string[] = [];
  const expect = (ticket: string, words: string): void => void expected.push(line(ticket, times[ticket]!, words));

  await putTask(w, 'N-1');
  await putLanded(w, 'N-1', times['N-1']!);
  expect('N-1', 'landed: Title of N-1');
  await putJob(w, 'N-2', 'needs_human', { updated_at: times['N-2']!, error: { code: 'gate_rounds', message: 'The gate still has findings.\nA second line.' } });
  expect('N-2', 'needs_human gate_rounds: The gate still has findings.');
  await putTask(w, 'N-3');
  await putJob(w, 'N-3', 'ready_for_human_review', { updated_at: times['N-3']! });
  expect('N-3', 'ready_for_human_review: Title of N-3');
  // Without a Task file the Board shows the branch.
  await putJob(w, 'N-4', 'completed', { updated_at: times['N-4']! });
  expect('N-4', 'completed: N-4-branch');
  await putTask(w, 'N-5');
  await putCheck(w, 'N-5', times['N-5']!, notReady);
  w.plans.set('N-5', { state: 'not_ready', blockers: 1, majors: 2 });
  expect('N-5', 'plan not ready: 1 blocker, 2 major');
  // A queued plan without a finished check has the time of its last write.
  await putTask(w, 'N-6', undefined, times['N-6']);
  w.plans.set('N-6', { state: 'failed', blockers: 0, majors: 0 });
  expect('N-6', 'plan check failed');
  await putQueue(w, {
    entries: queued('N-5', 'N-6'),
    errors: [{ workspace: WS, ticket: 'N-7', code: 'worktree_failed', message: 'The worktree could not be made.\nTry again.', at: times['N-7']! }],
  });
  expect('N-7', 'start failed: The worktree could not be made.');
  for (const [ticket, fields, words] of [
    ['N-8', {}, 'plan ready'], ['N-9', notReady, 'plan not ready: 1 blocker, 2 major'],
    ['N-10', { status: 'failed', output: null, error: 'The model did not answer.\nIts log.' }, 'plan check failed: The model did not answer.'],
  ] as const) {
    await putTask(w, ticket);
    await putCheck(w, ticket, times[ticket]!, fields);
    expect(ticket, words);
  }
  await putTask(w, 'N-11', taskText('N-11', `  ${DRAFT_MARKER}  \n\nWrite me.`), times['N-11']);
  expect('N-11', 'waits for the coordinator: Title of N-11');
  // The Board lists this one, and the Task reader refuses its two keys together.
  await putTask(w, 'N-12', taskText('N-12', DRAFT_MARKER, 'builds_on: N-1\ncontinues: other\n'), times['N-12']);
  expect('N-12', 'waits for the coordinator: Title of N-12');
  assert.deepEqual(await w.news(), expected);
});

test('no line: a job at work, each reason of a queued plan that passes by itself, a landing older than 72 hours, a draft that waits for screenshots, a Task without a check', async () => {
  const w = await world('none');
  await putJob(w, 'W-1', 'working');
  await putJob(w, 'W-2', 'awaiting_review');
  const old = ago(73);
  await putLanded(w, 'W-3', old);
  await putTask(w, 'W-4', taskText('W-4', OLD_DRAFT_MARKER));
  // The Board lists this one too, and the Task reader refuses its two keys together.
  await putTask(w, 'W-7', taskText('W-7', OLD_DRAFT_MARKER, 'builds_on: W-5\ncontinues: other\n'));
  await putTask(w, 'W-5');
  // Told as text and not as a line of its own.
  await putTask(w, 'W-6', taskText('W-6', `The mark is \`${DRAFT_MARKER}\`.`));
  const none = { blockers: 0, majors: 0 };
  const passing: PlanCheck[] = [
    { state: 'checking', ...none }, { state: 'none', ...none }, { state: 'not_ready', ...none, revision: { state: 'revising' } }, { state: 'failed', ...none, revision: { state: 'retry' } },
    { state: 'none', ...none, revision: { state: 'revised', rounds: 1, max: 3 } }, { state: 'not_ready', ...none, revision: { state: 'forced', rounds: 1, majors: 1 } },
    { state: 'not_ready', ...none, revision: { state: 'forced', rounds: 2, majors: 3 } }, { state: 'ready', ...none },
  ];
  for (const [index, plan] of passing.entries()) {
    await putTask(w, `P-${index}`);
    await putCheck(w, `P-${index}`, ago(1), notReady);
    w.plans.set(`P-${index}`, plan);
  }
  const reasons = passing.map((_, index) => `P-${index}`);
  await putQueue(w, { entries: queued(...reasons) });
  assert.deepEqual(await w.news(), NOTHING);
  // The reasons that wait for somebody, from the same place.
  const standing: Array<[PlanCheck['revision'], string]> = [
    [{ state: 'needs_blockers', count: 1 }, 'plan needs you: 1 blocker'], [{ state: 'needs_majors', count: 2 }, 'plan needs you: 2 majors'], [{ state: 'failed' }, 'plan revision failed'],
    [{ state: 'sandbox' }, 'plan revision needs the sandbox'],
  ];
  standing.forEach(([revision], index) => w.plans.set(`P-${index}`, { state: 'not_ready', ...none, revision: revision! }));
  assert.deepEqual((await w.news()).map((each) => each.split('  ').slice(1).join('  ')), standing.map(([, words], index) => `${WS}/P-${index}  ${words}`));
});

const landing = (job: Job, status: LandingRecord['status'], extra: Partial<LandingRecord> = {}): LandingRecord => ({
  key: { workspace: WS, ticket: job.ticket, created_at: job.created_at, iteration: job.iteration, sha: job.prepared_commit! }, status, ready_at: job.created_at, retries: 0, check_deadline: null,
  update_deadline: null, update_started_at: null, request_id: null, merge_commit: null, archive_dir: null, mr: null, updater: null, steps: {}, result: null, ...extra,
});

test('a job that the factory lands gives no line: one under way and one that waits for its automatic landing; a manual one gives its reason', async () => {
  const w = await world('auto', true);
  const sha = git(w.repo, 'rev-parse', 'HEAD').trim();
  const tree = git(w.repo, 'rev-parse', 'HEAD^{tree}').trim();
  // Under way: the landing owns this run and revision.
  const owned = await putJob(w, 'A-1', 'pushed', { prepared_commit: sha, mr: { ...MR, state: 'open' } });
  const pending = landing(owned, 'pending');
  await writeLanding(w.env.state, landingId(pending.key), pending);
  // Eligible: the reviewed tree is the prepared one, and its review passed.
  await putTask(w, 'A-2');
  const eligible = await putJob(w, 'A-2', 'ready_for_human_review', { prepared_commit: sha, engine: 'workflow' });
  await w.jobs.appendEvent(WS, 'A-2', { ts: eligible.updated_at, iteration: 1, state: { from: 'preparing_mr', to: 'ready_for_human_review' } } as unknown as EventRecord);
  await w.jobs.writeIteration(WS, 'A-2', {
    report: 'Done.', patch: Buffer.from(''),
    meta: {
      iteration: 1, started_at: ago(4), ended_at: ago(4), denials: [], changed_files: [], patch_truncated: false, submodule_changed: [], cost_usd: null, cost_usd_total: null, duration_ms: null, commit_tree: tree,
    },
  });
  await writeResult(join(w.jobs.iterationDir(WS, 'A-2', 1), 'review.json'), ago(4), (attempt) => ({
    schema_version: 1, step: 'claude_review', attempt, iteration: 1, status: 'pass', reason: null, classic_reason: null, reused_from: null, findings: [], omissions: [], evidence: [],
    metrics: { seconds: null, cost_usd: null, tokens: null, model: null, model_version: null, effort: null, role: 'only' },
  }));
  assert.deepEqual(await w.news(), NOTHING);

  const manual = await putJob(w, 'A-3', 'ready_for_human_review', { prepared_commit: null });
  // A landing that ended without the merge leaves its reason.
  const released = await putJob(w, 'A-4', 'ready_for_human_review', { prepared_commit: sha, updated_at: ago(2) });
  const ended = landing(released, 'finished', { result: { code: 'remote_moved', reason: 'The branch on origin moved.\nMore.' } });
  await writeLanding(w.env.state, landingId(ended.key), ended);
  const lines = [line('A-3', manual.updated_at, `ready_for_human_review: ${EXCLUSIONS.sha}`), line('A-4', released.updated_at, 'ready_for_human_review: The branch on origin moved.')];
  assert.deepEqual(await w.news(), lines);
  // The landing under way ends the same way: its job stands still from then on.
  await writeLanding(w.env.state, landingId(pending.key), { ...pending, status: 'finished', result: { code: 'remote_moved', reason: 'The branch on origin moved.' } });
  assert.deepEqual(await w.news(), [line('A-1', owned.updated_at, 'pushed: The branch on origin moved.')]);
});

test('a job that the running update paused gives no line while the update or sf serve resumes it; one paused by hand gives its line', async () => {
  const w = await world('update');
  await putTask(w, 'U-1');
  const byUpdate = await putJob(w, 'U-1', 'paused');
  const byHand = await putJob(w, 'U-2', 'paused');
  const dead = spawnSync('true').pid;
  const hand = line('U-2', byHand.updated_at, 'paused: U-2-branch');
  const both = [line('U-1', byUpdate.updated_at, 'paused: Title of U-1'), hand];
  const at = (phase: UpdatePhase, extra: object = {}): Promise<void> => writeMarker(w.env.state, { ...newMarker(phase, 'b'.repeat(40), [{ workspace: WS, ticket: 'U-1' }]), ...extra });
  const gone = { pid: dead, pid_start: null };
  for (const phase of ['draining', 'building', 'restart_pending', 'resuming'] as const) {
    await at(phase);
    assert.deepEqual(await w.news('all'), [hand], phase);
  }
  for (const phase of ['draining', 'resuming'] as const) {
    await at(phase, gone);
    assert.deepEqual(await w.news('all'), [hand], `${phase}, a dead updater`);
  }
  for (const phase of ['building', 'restart_pending'] as const) {
    await at(phase, gone);
    assert.deepEqual(await w.news('all'), both, `${phase}, a dead updater`);
  }
  await at('rollback_failed');
  assert.deepEqual(await w.news('all'), both);
  await removeMarker(w.env.state);
  assert.deepEqual(await w.news('all'), both);
  // The marker names the job, which stopped for another reason.
  await at('building');
  await putJob(w, 'U-1', 'needs_human', { updated_at: ago(1), error: { code: 'turn_failed', message: 'The turn failed.' } });
  assert.deepEqual(await w.news(), [line('U-1', (await w.jobs.read(WS, 'U-1'))!.updated_at, 'needs_human turn_failed: The turn failed.')]);
});

test('a check outside the queue: none beside a working or a ready job, or an ended job that ran after it; told once the text was checked again after an abort', async () => {
  const w = await world('outside');
  const checked = ago(2);
  for (const [ticket, state] of [['O-1', 'working'], ['O-2', 'ready_for_human_review'], ['O-3', 'aborted'], ['O-4', 'aborted']] as const) {
    await putTask(w, ticket);
    await putJob(w, ticket, state, { updated_at: ticket === 'O-3' ? ago(1) : ago(3) });
    await putCheck(w, ticket, checked);
  }
  const lines = await w.news();
  assert.deepEqual(lines.filter((each) => each.includes('plan')), [line('O-4', checked, 'plan ready')]);
  assert.equal(lines.filter((each) => each.includes('  aborted: ')).length, 2);
});

test('a text that comes back has its own check with its own end, and none when the prepared commit it was checked on no longer holds', async () => {
  const w = await world('restored');
  const a = taskText('R-2', 'Text A.', 'builds_on: R-1\n');
  const b = taskText('R-2', 'Text B.', 'builds_on: R-1\n');
  await putTask(w, 'R-1');
  await putJob(w, 'R-1', 'ready_for_human_review', { prepared_commit: '1'.repeat(40) });
  const prepared = { builds_on: [{ ticket: 'R-1', sha256: null, how: 'prepared', commit: '1'.repeat(40) }] };
  const plans = async (mode: NewsMode): Promise<string[]> => (await w.news(mode)).filter((each) => each.includes('/R-2  '));
  await putTask(w, 'R-2', a);
  const first = ago(4);
  await putCheck(w, 'R-2', first, prepared);
  await putTask(w, 'R-2', b);
  const second = ago(2);
  await putCheck(w, 'R-2', second, { ...prepared, ...notReady });
  await putTask(w, 'R-2', a);
  assert.deepEqual(await plans('look'), [line('R-2', first, 'plan ready')]);
  await putTask(w, 'R-2', b);
  assert.deepEqual(await plans('look'), [line('R-2', second, 'plan not ready: 1 blocker, 2 major')]);
  await putTask(w, 'R-2', a);
  await putJob(w, 'R-1', 'ready_for_human_review', { prepared_commit: '2'.repeat(40) });
  assert.deepEqual(await plans('look'), []);
});

test('told once: the second call has nothing new; a job that went on and stopped again is told again, and so is an item that was away during a call and came back unchanged', async () => {
  const w = await world('once');
  const stop = { code: 'turn_failed', message: 'The turn failed.' };
  const job = await putJob(w, 'T-1', 'needs_human', { error: stop });
  const told = line('T-1', job.updated_at, 'needs_human turn_failed: The turn failed.');
  assert.deepEqual(await w.news(), [told]);
  assert.deepEqual(await w.news(), NOTHING);
  // The same second, another millisecond.
  const again = new Date(Date.parse(job.updated_at) + 1).toISOString();
  await putJob(w, 'T-1', 'needs_human', { error: stop, updated_at: again });
  assert.deepEqual(await w.news(), [told]);
  await putJob(w, 'T-1', 'working');
  assert.deepEqual(await w.news('look'), NOTHING);
  await putJob(w, 'T-1', 'needs_human', { error: stop, updated_at: again });
  assert.deepEqual(await w.news(), NOTHING, 'a look forgets nothing');
  await putJob(w, 'T-1', 'working');
  assert.deepEqual(await w.news(), NOTHING);
  assert.deepEqual(JSON.parse(await readFile(newsFile(w.env.state), 'utf8')), { version: 1, told: [] });
  await putJob(w, 'T-1', 'needs_human', { error: stop, updated_at: again });
  assert.deepEqual(await w.news(), [told]);
});

test('--look gives the same twice and remembers nothing; --all gives what was told too, and remembers it', async () => {
  const w = await world('modes');
  const first = line('M-1', (await putJob(w, 'M-1', 'failed', { updated_at: ago(4) })).updated_at, 'failed: M-1-branch');
  assert.deepEqual([await w.news('look'), await w.news('look')], [[first], [first]]);
  assert.equal(existsSync(newsFile(w.env.state)), false);
  assert.deepEqual(await w.news(), [first]);
  const second = line('M-2', (await putJob(w, 'M-2', 'failed')).updated_at, 'failed: M-2-branch');
  assert.deepEqual(await w.news('look'), [second]);
  assert.deepEqual(await w.news('all'), [first, second]);
  assert.deepEqual(await w.news('all'), [first, second]);
  assert.deepEqual(await w.news(), NOTHING);
});

test('a missing or unusable coordinator-news.json means that nothing was told', async () => {
  const w = await world('file');
  const job = await putJob(w, 'F-1', 'failed');
  const told = [line('F-1', job.updated_at, 'failed: F-1-branch')];
  assert.deepEqual(await w.news(), told);
  const warned = mock.method(console, 'error', () => undefined);
  try {
    await rm(newsFile(w.env.state));
    assert.deepEqual([await w.news(), await w.news()], [told, NOTHING]);
    assert.equal(warned.mock.callCount(), 0);
    const good = await readFile(newsFile(w.env.state), 'utf8');
    const row = JSON.parse(good).told[0];
    const unusable = ['{ broken', 'null', '[]', JSON.stringify({ version: 2, told: [row] }), JSON.stringify({ version: 1, told: [{ ...row, time: null }] }), JSON.stringify({ version: 1, told: row })];
    for (const text of unusable) {
      await writeFile(newsFile(w.env.state), text);
      assert.deepEqual([await w.news(), await w.news()], [told, NOTHING], text);
    }
    assert.equal(warned.mock.callCount(), unusable.length);
  } finally {
    warned.mock.restore();
  }
});

test('two calls at the same time tell each piece of news once', async () => {
  const w = await world('together');
  const jobs = [await putJob(w, 'C-1', 'failed', { updated_at: ago(4) }), await putJob(w, 'C-2', 'aborted')];
  assert.deepEqual(await Promise.all([w.news(), w.news()]), [jobs.map((job) => line(job.ticket, job.updated_at, `${job.state}: ${job.ticket}-branch`)), NOTHING]);
});

test('with the queue held, the entry of an archived Task gives no line, and a landing is still told once', async () => {
  const w = await world('held');
  await putTask(w, 'H-1');
  w.plans.set('H-1', { state: 'not_ready', blockers: 1, majors: 0 });
  await putQueue(w, { held: true, entries: queued('H-1') });
  await mkdir(join(w.repo, TASK_DIR, ARCHIVE_DIR), { recursive: true });
  await rename(taskPath(w, 'H-1'), join(w.repo, TASK_DIR, ARCHIVE_DIR, 'H-1.md'));
  const merged = ago(1);
  await putTask(w, 'H-2');
  await putLanded(w, 'H-2', merged);
  assert.deepEqual([await w.news(), await w.news()], [[line('H-2', merged, 'landed: Title of H-2')], NOTHING]);
});

test('a reader or a write that fails ends the call with its error and remembers nothing; the next good call tells everything untold', async () => {
  const w = await world('fails');
  const first = await putJob(w, 'E-1', 'failed', { updated_at: ago(4) });
  const lineOf = (job: Job): string => line(job.ticket, job.updated_at, `failed: ${job.ticket}-branch`);
  assert.deepEqual(await w.news(), [lineOf(first)]);
  const before = await readFile(newsFile(w.env.state), 'utf8');
  const second = await putJob(w, 'E-2', 'failed');
  await writeFile(w.queue.path, '{ broken');
  for (const mode of ['new', 'all', 'look'] as const) {
    await assert.rejects(w.news(mode), { code: 'queue_invalid' });
  }
  assert.equal(await readFile(newsFile(w.env.state), 'utf8'), before);
  await rm(w.queue.path);
  // A folder in the file's place can be neither read nor replaced.
  await rm(newsFile(w.env.state));
  await mkdir(join(newsFile(w.env.state), 'in'), { recursive: true });
  const warned = mock.method(console, 'error', () => undefined);
  try {
    await assert.rejects(w.news());
  } finally {
    warned.mock.restore();
  }
  await rm(newsFile(w.env.state), { recursive: true });
  await writeFile(newsFile(w.env.state), before);
  assert.deepEqual([await w.news(), await w.news()], [[lineOf(second)], NOTHING]);
});

test('a checkout that cannot be used ends the call where its plan or its job needs it, and remembers nothing; the next good call tells everything untold', async () => {
  const w = await world('checkout', true);
  const first = await putJob(w, 'K-1', 'failed', { updated_at: ago(5) });
  const failed = (job: Job): string => line(job.ticket, job.updated_at, `failed: ${job.ticket}-branch`);
  assert.deepEqual(await w.news(), [failed(first)]);
  const before = await readFile(newsFile(w.env.state), 'utf8');
  const away = `${w.repo}-away`;
  const fails = async (what: string): Promise<void> => {
    await rename(w.repo, away);
    for (const mode of ['new', 'all', 'look'] as const) {
      await assert.rejects(w.news(mode), { code: 'workspace_invalid' }, `${what}, ${mode}`);
    }
    assert.equal(await readFile(newsFile(w.env.state), 'utf8'), before, what);
    await rename(away, w.repo);
  };
  const second = await putJob(w, 'K-2', 'failed', { updated_at: ago(4) });

  // A queued plan without a finished check needs the last write of its Task file.
  const written = await putTask(w, 'K-3', undefined, ago(2));
  w.plans.set('K-3', { state: 'failed', blockers: 0, majors: 0 });
  await putQueue(w, { entries: queued('K-3') });
  await fails('a queued plan');

  // Whether the factory lands a ready job by itself is a setting of its workspace.
  await putQueue(w, { entries: [] });
  const ready = await putJob(w, 'K-4', 'ready_for_human_review', { prepared_commit: null });
  await fails('a ready job');

  await putQueue(w, { entries: queued('K-3') });
  const untold = [failed(second), line('K-4', ready.updated_at, `ready_for_human_review: ${EXCLUSIONS.sha}`), line('K-3', written, 'plan check failed')];
  assert.deepEqual([await w.news(), await w.news()], [untold, NOTHING]);
});

test('a pushed job of a workspace that was taken off the list still gives its line', async () => {
  const w = await world('removed', true);
  const job = await putJob(w, 'G-1', 'pushed', { mr: { ...MR, state: 'open' } });
  await saveRegistry({ workspaces: {} }, w.env.config);
  assert.deepEqual(await w.news(), [line('G-1', job.updated_at, 'pushed: G-1-branch')]);
});
