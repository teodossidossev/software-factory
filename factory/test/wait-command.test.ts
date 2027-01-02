// sf wait (src/wait-command.ts) against temporary state: each condition matched at invocation and
// during the wait, its state and time source; the first matching look printing every match in
// argument order; an unreadable record keeping its condition open with one stderr line; the timeout's
// open lines (exit 3), a ping sf serve accepts and never answers closed at the deadline; a real sf
// serve's update marker and restarts; and the forms refused as usage (exit 2). The in-process waits
// use a fake clock and a short poll, so no case waits a real poll.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { UsageError } from '../src/commands.js';
import { FactoryError } from '../src/errors.js';
import { listenSocket, socketPath } from '../src/ipc.js';
import { type Job, type JobState, JobStore, statesWith } from '../src/jobs.js';
import { QueueStore } from '../src/queue.js';
import { resolveWorkspace } from '../src/registry.js';
import { type CheckRecord, CheckStore, currentCheckSha256 } from '../src/task-check.js';
import { newMarker, removeMarker, updateMarked, writeMarker } from '../src/update.js';
import { parseWait, waitCommand, type WaitClock } from '../src/wait-command.js';
import { type Env, newEnv, newRepo, runCli, serve, type Served, stop } from './support/harness.js';

const E2E = { timeout: 120_000 };
// The tests' poll, in fake milliseconds, and the fake clock's start.
const POLL = 100;
const START = Date.parse('2026-05-01T08:00:00.000Z');
const at = (ms: number): string => new Date(START + ms).toISOString();
const CREATED = '2026-04-30T09:00:00.000Z';
const UPDATED = '2026-04-30T10:15:30.250Z';
const LATER = '2026-04-30T11:00:00.500Z';
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function job(ticket: string, state: JobState, extra: Partial<Job> = {}, workspace = 'app'): Job {
  return {
    workspace, ticket, branch: `${ticket}-x`, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null,
    prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, state, iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, created_at: CREATED,
    updated_at: UPDATED, mr: null, ...extra,
  } as Job;
}

const mr = (state: 'open' | 'merged', mergedAt?: string): Job['mr'] => ({ host: 'github', number: 7, url: 'https://github.com/acme/app/pull/7', state, ...(mergedAt === undefined ? {} : { merged_at: mergedAt }) });

interface World {
  env: Env;
  repo: string;
  jobs: JobStore;
}

// An env with the workspace app registered on a fresh checkout.
async function world(name: string): Promise<World> {
  const env = await newEnv(name);
  const repo = await newRepo(env, `${name}-repo`, false);
  await mkdir(join(repo, '.software-factory'), { recursive: true });
  return { env, repo, jobs: new JobStore(env.state) };
}

interface Waited {
  code: number;
  stdout: string;
  stderr: string[];
  polls: number;
  ended: number;
}

// The fake clock's time, for a test that moves it while a look runs (a ping that takes time).
interface FakeTime {
  now: number;
}

// sf wait in this process on env's state and config with a fake clock from START: each sleep moves it
// by the time asked (recorded in sleeps), then runs the next step. A wait that sleeps more than
// maxPolls times fails. onReport runs inside the local look that reports an unreadable record, so a
// test can let that look take time.
async function wait(env: Env, args: string[], steps: Array<() => Promise<unknown>> = [], options: { maxPolls?: number; time?: FakeTime; sleeps?: number[]; pollMs?: number; onReport?: () => void } = {}): Promise<Waited> {
  const time = options.time ?? { now: START };
  const pollMs = options.pollMs ?? POLL;
  time.now = START;
  const maxPolls = options.maxPolls ?? steps.length + 2;
  let polls = 0;
  let stdout = '';
  const stderr: string[] = [];
  const clock: WaitClock = {
    now: () => time.now,
    sleep: async (ms) => {
      assert.ok(ms >= 0 && ms <= pollMs, `a sleep of ${ms} ms`);
      options.sleeps?.push(ms);
      time.now += ms;
      polls += 1;
      if (polls > maxPolls) {
        throw new Error(`sf wait ${args.join(' ')} still waits after ${maxPolls} polls`);
      }
      await steps[polls - 1]?.();
    },
  };
  const err = (text: string): void => {
    stderr.push(text);
    options.onReport?.();
  };
  const code = await waitCommand(args, { stateDir: env.state, configDir: env.config, pollMs, clock, out: (text) => (stdout += text), err });
  return { code, stdout, stderr, polls, ended: time.now - START };
}

// A fake sf serve on env's socket: each connection's request is read, then onPing runs, then the
// answer: none (hang, until the caller closes it), a refusal, or ok after the handler of answer.
type Answer = 'hang' | 'refuse' | 'ok';

// answers: the answers of the next connections in turn; then answer.
interface FakeServe {
  onPing: (answer: Answer) => Promise<void> | void;
  answer: Answer;
  answers: Answer[];
  // The result of each ok.
  result: unknown;
  accepted: number;
  closed: number;
  close(): Promise<void>;
}

async function fakeServe(env: Env): Promise<FakeServe> {
  await mkdir(env.state, { recursive: true });
  const sockets: Socket[] = [];
  const fake: FakeServe = {
    onPing: () => undefined, answer: 'hang', answers: [], result: { pid: process.pid }, accepted: 0, closed: 0,
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise((resolve) => server.close(resolve));
    },
  };
  const server = createServer((socket) => {
    sockets.push(socket);
    fake.accepted += 1;
    socket.on('close', () => (fake.closed += 1));
    socket.on('error', () => undefined);
    const answer = fake.answers.shift() ?? fake.answer;
    socket.once('data', () => {
      void Promise.resolve(fake.onPing(answer)).then(() => {
        if (answer === 'refuse') {
          socket.end(`${JSON.stringify({ ok: false, error: { code: 'refused', message: 'no' } })}\n`);
        } else if (answer === 'ok') {
          socket.end(`${JSON.stringify({ ok: true, result: fake.result })}\n`);
        }
      });
    });
    // The request is read; a hanging answer never comes.
    socket.resume();
  });
  await new Promise<void>((resolve) => server.listen(socketPath(env.state), resolve));
  return fake;
}

const nothing = async (): Promise<void> => {};

function taskText(ticket: string, front = '', body = 'Change the README.'): string {
  return `---\nticket: ${ticket}\ntitle: Ticket ${ticket}\nbase: main\n${front}---\n\n# ${ticket}\n\n${body}\n`;
}

const putTask = (w: World, ticket: string, text: string): Promise<void> => writeFile(join(w.repo, '.software-factory', `${ticket}.md`), text);

// A finished check of the ticket's current Task file, stored by the digest a check would get now.
async function storeCheck(w: World, ticket: string, fields: Partial<CheckRecord> = {}): Promise<string> {
  const workspace = await resolveWorkspace('app', w.env.config);
  const text = await readFile(join(w.repo, '.software-factory', `${ticket}.md`), 'utf8');
  const sha256 = await currentCheckSha256(workspace, ticket, text);
  const record = {
    workspace: 'app', ticket, sha256, commit: null, status: 'checked', output: { paraphrase: 'Ready.', findings: [], files: [], verdict: 'ready' }, error: null, model: null,
    cost_usd: null, started_at: CREATED, ended_at: UPDATED, ...fields,
  } as CheckRecord;
  return new CheckStore(w.env.state).write(record);
}

const finding = (severity: string, problem: string): Record<string, unknown> => ({ kind: 'gap', where: 'Files', problem, fix: 'Say it.', severity });

// One events.jsonl line of a job directory (current or archived by its name).
const event = (jobs: JobStore, name: string, record: Record<string, unknown>): Promise<void> => appendFile(join(jobs.root, 'app', name, 'events.jsonl'), `${JSON.stringify(record)}\n`);

test('stopped: a named job in needs_human, aborted or failed, at invocation and reached during the wait; any: the first stopped current job in sf status order', async () => {
  const { env, jobs } = await world('stopped');
  for (const state of ['needs_human', 'aborted', 'failed'] as const) {
    await jobs.write(job(`S-${state}`, state));
    assert.deepEqual(await wait(env, ['stopped', `app/S-${state}`]), { code: 0, stdout: `stopped app/S-${state}\tapp/S-${state}\t${state}\t${UPDATED}\n`, stderr: [], polls: 0, ended: 0 });
    await jobs.write(job(`R-${state}`, 'working'));
    const later = await wait(env, ['stopped', `app/R-${state}`], [() => jobs.write(job(`R-${state}`, 'paused')), () => jobs.write(job(`R-${state}`, state, { updated_at: LATER }))]);
    assert.deepEqual(later, { code: 0, stdout: `stopped app/R-${state}\tapp/R-${state}\t${state}\t${LATER}\n`, stderr: [], polls: 2, ended: 2 * POLL });
  }

  const any = await world('stopped-any');
  await any.jobs.write(job('A-1', 'working'));
  await any.jobs.write(job('A-3', 'needs_human', { updated_at: CREATED }));
  await any.jobs.write(job('A-2', 'failed', { updated_at: LATER }));
  await any.jobs.write(job('A-0', 'aborted', {}, 'web'));
  assert.deepEqual(await wait(any.env, ['stopped', 'any']), { code: 0, stdout: `stopped any\tapp/A-2\tfailed\t${LATER}\n`, stderr: [], polls: 0, ended: 0 });

  const reached = await world('stopped-any-later');
  await reached.jobs.write(job('B-2', 'working'));
  await reached.jobs.write(job('B-1', 'working', {}, 'web'));
  const anyLater = await wait(reached.env, ['stopped', 'any'], [async () => {
    await reached.jobs.write(job('B-1', 'needs_human', { updated_at: CREATED }, 'web'));
    await reached.jobs.write(job('B-2', 'aborted', { updated_at: LATER }));
  }]);
  assert.deepEqual(anyLater, { code: 0, stdout: `stopped any\tapp/B-2\taborted\t${LATER}\n`, stderr: [], polls: 1, ended: POLL });
});

test('ready: ready_for_human_review and handed_over at invocation; a job that goes from preparing_mr straight to handed_over prints handed_over', async () => {
  const { env, jobs } = await world('ready');
  await jobs.write(job('R-1', 'ready_for_human_review'));
  await jobs.write(job('R-2', 'handed_over', { updated_at: LATER }));
  assert.deepEqual(await wait(env, ['ready', 'app/R-1', 'ready', 'app/R-2']), {
    code: 0, stdout: `ready app/R-1\tapp/R-1\tready_for_human_review\t${UPDATED}\nready app/R-2\tapp/R-2\thanded_over\t${LATER}\n`, stderr: [], polls: 0, ended: 0,
  });
  await jobs.write(job('R-3', 'preparing_mr'));
  const later = await wait(env, ['ready', 'app/R-3'], [nothing, () => jobs.write(job('R-3', 'handed_over', { updated_at: LATER }))]);
  assert.deepEqual(later, { code: 0, stdout: `ready app/R-3\tapp/R-3\thanded_over\t${LATER}\n`, stderr: [], polls: 2, ended: 2 * POLL });
});

test('completed: the current run that is completed already or at the next look, with its updated_at; another state, an archived run and a run completed and archived between two looks stay open until the time limit', async () => {
  const { env, jobs } = await world('completed');
  await jobs.write(job('C-1', 'completed', { iteration: 0 }));
  assert.deepEqual(await wait(env, ['completed', 'app/C-1']), { code: 0, stdout: `completed app/C-1\tapp/C-1\tcompleted\t${UPDATED}\n`, stderr: [], polls: 0, ended: 0 });
  await jobs.write(job('C-2', 'running_step', { iteration: 0 }));
  assert.deepEqual(await wait(env, ['completed', 'app/C-2'], [() => jobs.write(job('C-2', 'completed', { iteration: 0, updated_at: LATER }))]), {
    code: 0, stdout: `completed app/C-2\tapp/C-2\tcompleted\t${LATER}\n`, stderr: [], polls: 1, ended: POLL,
  });

  // C-1 becomes an archived run without a current one; C-3 is completed and archived within one sleep.
  await jobs.archive('app', 'C-1');
  await jobs.write(job('C-3', 'running_step', { iteration: 0 }));
  await jobs.write(job('C-4', 'pushed'));
  const open = ['C-1', 'C-3', 'C-4'];
  const archived = async (): Promise<void> => {
    await jobs.write(job('C-3', 'completed', { iteration: 0, updated_at: LATER }));
    await jobs.archive('app', 'C-3');
  };
  assert.deepEqual(await wait(env, [...open.flatMap((ticket) => ['completed', `app/${ticket}`]), '--timeout', '0.004'], [archived], { maxPolls: 3 }), {
    code: 3, stdout: open.map((ticket) => `completed app/${ticket}\tapp/${ticket}\topen\t${at(240)}\n`).join(''), stderr: [], polls: 3, ended: 240,
  });
});

test('landed: a recorded merged MR, dated landing marks of a current or archived run, the earliest mark first; an open MR alone stays open', async () => {
  const { env, jobs } = await world('landed');
  // A merged MR recorded with an offset merge time, and one without a merge time (the observation time).
  await jobs.write(job('L-1', 'pushed', { mr: mr('merged', '2026-03-02T12:00:00+02:00') }));
  await jobs.write(job('L-2', 'pushed', { mr: mr('merged') }));
  // A hand merge: the mark's offset merge time, whatever the MR record says.
  await jobs.write(job('L-3', 'pushed', { mr: mr('open') }));
  await event(jobs, 'L-3', { ts: '2026-03-05T08:00:00.000Z', iteration: 1, type: 'merged_on_target', commit: 'a'.repeat(40), target: 'main', how: 'hand', mr: 7, mr_host: 'github', mr_url: 'https://github.com/acme/app/pull/7', merged_at: '2026-03-03T09:30:00-05:00' });
  // Archived by the user, no MR, a mark with its time only: the newest readable archived run.
  for (const [name, ts] of [['L-4.20260201T100000Z', '2026-02-01T10:00:00.000Z'], ['L-4.20260301T100000Z', '2026-03-04T08:00:00.000Z']] as const) {
    await mkdir(join(jobs.root, 'app', name), { recursive: true });
    await writeFile(join(jobs.root, 'app', name, 'job.json'), JSON.stringify(job('L-4', 'aborted')));
    await event(jobs, name, { ts, iteration: 1, type: 'merged_on_target', commit: null, target: 'main', how: 'user' });
  }
  await mkdir(join(jobs.root, 'app', 'L-4.20260401T100000Z'), { recursive: true });
  await writeFile(join(jobs.root, 'app', 'L-4.20260401T100000Z', 'job.json'), '{not json');
  // The earliest dated mark by its time, a tie to the first in the log; an undated one never counts.
  await jobs.write(job('L-5', 'pushed', { mr: mr('merged', '2026-03-09T00:00:00Z') }));
  await event(jobs, 'L-5', { iteration: 1, type: 'merged_on_target', commit: null, target: 'main', how: 'base' });
  await event(jobs, 'L-5', { ts: '2026-03-08T00:00:00.000Z', iteration: 1, type: 'merged_on_target', commit: null, target: 'main', how: 'base', merged_at: '2026-03-07T23:00:00Z' });
  await event(jobs, 'L-5', { ts: '2026-03-06T00:00:00.000Z', iteration: 1, type: 'merge_request', action: 'merged', host: 'github', number: 7, url: 'https://github.com/acme/app/pull/7', mr_state: 'merged' });
  await event(jobs, 'L-5', { ts: '2026-03-06T00:00:00.000Z', iteration: 1, type: 'merged_on_target', commit: null, target: 'main', how: 'host', merged_at: '2026-03-01T00:00:00Z' });
  // An open MR alone.
  await jobs.write(job('L-6', 'pushed', { mr: mr('open') }));
  await event(jobs, 'L-6', { ts: '2026-03-01T00:00:00.000Z', iteration: 1, type: 'merge_request', action: 'opened', host: 'github', number: 7, url: 'https://github.com/acme/app/pull/7', mr_state: 'opened' });

  const args = ['landed', 'app/L-1', 'landed', 'app/L-6', 'landed', 'app/L-2', 'landed', 'app/L-3', 'landed', 'app/L-4', 'landed', 'app/L-5'];
  assert.deepEqual(await wait(env, args), {
    code: 0,
    stdout: [
      `landed app/L-1\tapp/L-1\tmerged\t2026-03-02T10:00:00.000Z`, `landed app/L-2\tapp/L-2\tmerged\t${at(0)}`, `landed app/L-3\tapp/L-3\tmerged\t2026-03-03T14:30:00.000Z`,
      `landed app/L-4\tapp/L-4\tmerged\t2026-03-04T08:00:00.000Z`, `landed app/L-5\tapp/L-5\tmerged\t2026-03-06T00:00:00.000Z`, '',
    ].join('\n'),
    // The newest archived run that cannot be read is named; the one before it is used.
    stderr: ['sf wait: jobs/app/L-4.20260401T100000Z/job.json: job.json of the archived run L-4.20260401T100000Z is not valid JSON.'], polls: 0, ended: 0,
  });

  // The open MR's wait: an undated mark changes nothing; the merge reached later is printed.
  const later = await wait(env, ['landed', 'app/L-6'], [
    () => event(jobs, 'L-6', { iteration: 1, type: 'merge_request', action: 'merged', host: 'github', number: 7, url: 'https://github.com/acme/app/pull/7', mr_state: 'merged' }),
    () => event(jobs, 'L-6', { ts: '2026-03-10T07:00:00.000Z', iteration: 1, type: 'merge_request', action: 'merged', host: 'github', number: 7, url: 'https://github.com/acme/app/pull/7', mr_state: 'merged' }),
  ]);
  assert.deepEqual(later, { code: 0, stdout: 'landed app/L-6\tapp/L-6\tmerged\t2026-03-10T07:00:00.000Z\n', stderr: [], polls: 2, ended: 2 * POLL });
  // The user archives a run with no MR while the wait runs; its mark is found in the archive.
  await jobs.write(job('L-7', 'ready_for_human_review'));
  const archived = await wait(env, ['landed', 'app/L-7'], [async () => {
    await event(jobs, 'L-7', { ts: '2026-03-11T07:00:00.000Z', iteration: 1, type: 'merged_on_target', commit: null, target: 'main', how: 'user' });
    await jobs.archive('app', 'L-7');
  }]);
  assert.deepEqual(archived, { code: 0, stdout: 'landed app/L-7\tapp/L-7\tmerged\t2026-03-11T07:00:00.000Z\n', stderr: [], polls: 1, ended: POLL });
});

test('checked: the combined verdict, counts and end of a finished check of the current Task file; failed counts; edits of the text, an image or a builds_on Task make it stale', async () => {
  const w = await world('checked');
  await putTask(w, 'C-1', taskText('C-1'));
  await storeCheck(w, 'C-1', { ended_at: '2026-04-01T12:00:00.000Z' });
  await putTask(w, 'C-2', taskText('C-2'));
  await storeCheck(w, 'C-2', { status: 'failed', output: null, error: 'the session failed', ended_at: '2026-04-02T12:00:00+02:00' });
  // Claude's ready with a major, Codex's not_ready with a blocker and the same major: not_ready 1/1.
  await putTask(w, 'C-3', taskText('C-3'));
  await storeCheck(w, 'C-3', {
    output: { paraphrase: 'p', findings: [finding('major', 'One.')], files: [], verdict: 'ready' } as unknown as CheckRecord['output'],
    codex: { reason: 'both', status: 'checked', output: { paraphrase: 'p', findings: [finding('major', 'One.'), finding('blocker', 'Two.')], files: [], verdict: 'not_ready' }, error: null, model: null } as unknown as CheckRecord['codex'],
  });
  assert.deepEqual(await wait(w.env, ['checked', 'app/C-1', 'checked', 'app/C-2', 'checked', 'app/C-3']), {
    code: 0,
    stdout: `checked app/C-1\tapp/C-1\tready 0/0\t2026-04-01T12:00:00.000Z\nchecked app/C-2\tapp/C-2\tfailed 0/0\t2026-04-02T10:00:00.000Z\nchecked app/C-3\tapp/C-3\tnot_ready 1/1\t${UPDATED}\n`,
    stderr: [], polls: 0, ended: 0,
  });

  // Stale: the Task text edited, its image changed, the Task it builds on edited, and a check whose
  // builds_on read no longer holds (the prepared commit it read is gone).
  await putTask(w, 'C-4', taskText('C-4'));
  await storeCheck(w, 'C-4');
  await putTask(w, 'C-4', taskText('C-4', '', 'Change the README twice.'));
  await putTask(w, 'C-5', taskText('C-5', '', 'See ![shot](C-5/1.png).'));
  await mkdir(join(w.repo, '.software-factory', 'C-5'), { recursive: true });
  await writeFile(join(w.repo, '.software-factory', 'C-5', '1.png'), Buffer.from('89504e470d0a1a0a0001', 'hex'));
  await storeCheck(w, 'C-5');
  await writeFile(join(w.repo, '.software-factory', 'C-5', '1.png'), Buffer.from('89504e470d0a1a0a0002', 'hex'));
  await putTask(w, 'C-8', taskText('C-8'));
  await putTask(w, 'C-6', taskText('C-6', 'builds_on: C-8\n'));
  await storeCheck(w, 'C-6');
  await putTask(w, 'C-8', taskText('C-8', '', 'Change the README first.'));
  await putTask(w, 'C-9', taskText('C-9', 'builds_on: C-8\n'));
  await storeCheck(w, 'C-9', { builds_on: [{ ticket: 'C-8', sha256: null, how: 'prepared', commit: 'b'.repeat(40) }] });
  const later = await wait(w.env, ['checked', 'app/C-5', 'checked', 'app/C-6', 'checked', 'app/C-9', 'checked', 'app/C-4'], [nothing, () => storeCheck(w, 'C-4', { ended_at: LATER })]);
  assert.deepEqual(later, { code: 0, stdout: `checked app/C-4\tapp/C-4\tready 0/0\t${LATER}\n`, stderr: [], polls: 2, ended: 2 * POLL });
});

test('idle: every state of the idle trait and a gone job at invocation; a job reaching pushed with an open MR, or going away, during the wait', async () => {
  const { env, jobs } = await world('idle');
  const states = statesWith('idle');
  assert.deepEqual([...states].sort(), ['aborted', 'completed', 'failed', 'handed_over', 'needs_human', 'paused', 'pushed', 'ready_for_human_review', 'waiting_limit']);
  for (const state of states) {
    await jobs.write(job(`I-${state}`, state, state === 'pushed' ? { mr: mr('open') } : {}));
  }
  await jobs.write(job('I-working', 'working'));
  const args = ['idle', 'app/I-working', ...states.flatMap((state) => ['idle', `app/I-${state}`]), 'idle', 'app/I-none'];
  assert.deepEqual(await wait(env, args), {
    code: 0, stdout: [...states.map((state) => `idle app/I-${state}\tapp/I-${state}\t${state}\t${UPDATED}\n`), `idle app/I-none\tapp/I-none\tgone\t${at(0)}\n`].join(''), stderr: [], polls: 0, ended: 0,
  });

  await jobs.write(job('J-1', 'preparing_mr'));
  const pushed = await wait(env, ['idle', 'app/J-1'], [nothing, () => jobs.write(job('J-1', 'pushed', { mr: mr('open'), updated_at: LATER }))]);
  assert.deepEqual(pushed, { code: 0, stdout: `idle app/J-1\tapp/J-1\tpushed\t${LATER}\n`, stderr: [], polls: 2, ended: 2 * POLL });
  await jobs.write(job('J-2', 'awaiting_review'));
  const gone = await wait(env, ['idle', 'app/J-2'], [nothing, nothing, () => jobs.archive('app', 'J-2')]);
  assert.deepEqual(gone, { code: 0, stdout: `idle app/J-2\tapp/J-2\tgone\t${at(3 * POLL)}\n`, stderr: [], polls: 3, ended: 3 * POLL });
});

test('held: the saved hold, the usage-limit hold, saved when both apply; each reached during the wait', async () => {
  const { env, jobs } = await world('held');
  const queue = new QueueStore(env.state, 2);
  const saveHold = (held: boolean): Promise<void> => queue.write({ version: 1, max_running: 2, held, hold_reason: held ? 'by hand' : null, on_limit: 'wait', entries: [], errors: [] });
  const park = (ticket: string): Promise<void> => jobs.write(job(ticket, 'waiting_limit', { paused: { from: 'working', step: 'turn', at: CREATED }, limit: { provider: 'claude', resets_at: LATER } }));

  await jobs.write(job('H-1', 'working'));
  await saveHold(false);
  const saved = await wait(env, ['held'], [nothing, () => saveHold(true)]);
  assert.deepEqual(saved, { code: 0, stdout: `held\t-\tsaved\t${at(2 * POLL)}\n`, stderr: [], polls: 2, ended: 2 * POLL });
  assert.deepEqual(await wait(env, ['held']), { code: 0, stdout: `held\t-\tsaved\t${at(0)}\n`, stderr: [], polls: 0, ended: 0 });

  await saveHold(false);
  const limited = await wait(env, ['held'], [() => park('H-1')]);
  assert.deepEqual(limited, { code: 0, stdout: `held\t-\tusage_limit\t${at(POLL)}\n`, stderr: [], polls: 1, ended: POLL });
  assert.deepEqual(await wait(env, ['held']), { code: 0, stdout: `held\t-\tusage_limit\t${at(0)}\n`, stderr: [], polls: 0, ended: 0 });

  await saveHold(true);
  assert.deepEqual(await wait(env, ['held']), { code: 0, stdout: `held\t-\tsaved\t${at(0)}\n`, stderr: [], polls: 0, ended: 0 });
});

test('the first matching look prints all its matches in argument order with each time source; open conditions are left out', async () => {
  const w = await world('first');
  await w.jobs.write(job('F-1', 'working'));
  await w.jobs.write(job('F-2', 'working'));
  await w.jobs.write(job('F-9', 'working'));
  await putTask(w, 'F-3', taskText('F-3'));
  // Open at that look: stopped app/F-1 (ready), idle app/F-9 (working) and landed app/F-2 (failed, never merged).
  const all = await wait(w.env, ['ready', 'app/F-1', 'held', 'stopped', 'app/F-1', 'idle', 'app/F-9', 'checked', 'app/F-3', 'stopped', 'any', 'landed', 'app/F-2'], [nothing, async () => {
    await w.jobs.write(job('F-1', 'ready_for_human_review', { updated_at: LATER }));
    await w.jobs.write(job('F-2', 'failed'));
    await new QueueStore(w.env.state, 2).write({ version: 1, max_running: 2, held: true, hold_reason: null, on_limit: 'wait', entries: [], errors: [] });
    await storeCheck(w, 'F-3', { ended_at: '2026-04-03T01:02:03.004+01:00' });
  }]);
  assert.equal(all.stdout, [
    `ready app/F-1\tapp/F-1\tready_for_human_review\t${LATER}\n`,
    `held\t-\tsaved\t${at(2 * POLL)}\n`,
    `checked app/F-3\tapp/F-3\tready 0/0\t2026-04-03T00:02:03.004Z\n`,
    `stopped any\tapp/F-2\tfailed\t${UPDATED}\n`,
  ].join(''));
  assert.deepEqual([all.code, all.stderr, all.polls, all.ended], [0, [], 2, 2 * POLL]);
  for (const line of all.stdout.trimEnd().split('\n')) {
    const fields = line.split('\t');
    assert.equal(fields.length, 4, line);
    assert.match(fields[3]!, UTC);
  }
  const observed = Date.parse(at(2 * POLL));
  assert.ok(observed >= START && observed <= START + all.ended);

  // The wait writes nothing: the state directory and the checkout are as they were.
  const before = [await files(w.env.state), await files(w.repo)];
  const again = await wait(w.env, ['updated', 'stopped', 'app/F-1', 'idle', 'app/F-9', 'landed', 'app/F-2', 'ready', 'app/F-1', 'held', 'checked', 'app/F-3', 'stopped', 'any']);
  assert.deepEqual([again.code, again.polls], [0, 0]);
  assert.deepEqual([await files(w.env.state), await files(w.repo)], before);
});

// Every entry under dir with its size and modification time.
async function files(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return Promise.all(entries.map(async (entry) => {
    const path = join(entry.parentPath, entry.name);
    const info = await lstat(path);
    return `${path} ${info.size} ${info.mtimeMs}`;
  })).then((list) => list.sort());
}

test('an unreadable record keeps its condition open with one stderr line per distinct error, and the next look after it is fixed matches', async () => {
  const w = await world('unreadable');
  await mkdir(w.jobs.dir('app', 'U-1'), { recursive: true });
  await writeFile(join(w.jobs.dir('app', 'U-1'), 'job.json'), '{not json');
  await writeFile(join(w.env.state, 'queue.json'), '[]');
  await w.jobs.write(job('U-2', 'pushed'));
  await mkdir(w.jobs.eventsPath('app', 'U-2'), { recursive: true });
  await putTask(w, 'U-3', taskText('U-3'));
  const checkPath = await storeCheck(w, 'U-3');
  await writeFile(checkPath, '{"sha256":');
  const result = await wait(w.env, ['stopped', 'app/U-1', 'held', 'landed', 'app/U-2', 'checked', 'app/U-3'], [nothing, nothing, () => w.jobs.write(job('U-1', 'failed'))]);
  assert.equal(result.stdout, `stopped app/U-1\tapp/U-1\tfailed\t${UPDATED}\n`);
  assert.deepEqual([result.code, result.polls], [0, 3]);
  const checkName = checkPath.slice(w.env.state.length + 1);
  assert.deepEqual(result.stderr, [
    'sf wait: jobs/app/U-1/job.json: job.json of app/U-1 is not valid JSON.',
    'sf wait: queue.json: queue.json is invalid: (root): Invalid input: expected object, received array.',
    'sf wait: jobs/app/U-2/events.jsonl: the events log is not a regular file.',
    `sf wait: ${checkName}: the check record is not valid JSON.`,
  ]);
});

test('a check record that is JSON but not a usable check keeps checked open with one line each, and a repaired one matches', async () => {
  const w = await world('check-shapes');
  const broken: Array<[string, (record: Record<string, any>) => void, string]> = [
    ['M-1', (record) => delete record.output, 'has no readable output for its status'],
    ['M-2', (record) => (record.output.findings = { one: 1 }), 'has no readable output for its status'],
    ['M-3', (record) => (record.codex = { reason: 'both', status: 'checked', output: { verdict: 'ready', findings: {} }, error: null, model: null }), 'has no readable Codex check'],
    ['M-4', (record) => (record.workspace = 'web'), 'does not name app/M-4 and a sha256'],
    ['M-5', (record) => (record.builds_on = { ticket: 'M-1' }), 'has no readable builds_on'],
    // A Codex check without its output; a checked status with a null output; a failed one with an output.
    ['M-6', (record) => (record.codex = { reason: 'both', status: 'checked', error: null, model: null }), 'has no readable Codex check'],
    ['M-7', (record) => (record.output = null), 'has no readable output for its status'],
    ['M-8', (record) => (record.status = 'failed'), 'has no readable output for its status'],
    ['M-9', (record) => (record.codex = { reason: 'both', status: 'failed', output: { paraphrase: 'p', findings: [], files: [], verdict: 'ready' }, error: 'x', model: null }), 'has no readable Codex check'],
  ];
  const paths = new Map<string, string>();
  for (const [ticket, edit] of broken) {
    await putTask(w, ticket, taskText(ticket));
    const path = await storeCheck(w, ticket);
    paths.set(ticket, path);
    const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, any>;
    edit(record);
    await writeFile(path, JSON.stringify(record));
  }
  const result = await wait(w.env, broken.flatMap(([ticket]) => ['checked', `app/${ticket}`]), [nothing, () => storeCheck(w, 'M-3', { ended_at: LATER })]);
  assert.deepEqual(result, {
    code: 0, stdout: `checked app/M-3\tapp/M-3\tready 0/0\t${LATER}\n`,
    stderr: broken.map(([ticket, , what]) => `sf wait: ${paths.get(ticket)!.slice(w.env.state.length + 1)}: the check record ${what}.`), polls: 2, ended: 2 * POLL,
  });

  // A failed Codex check (null output) beside a ready primary counts: the primary's verdict.
  await putTask(w, 'M-10', taskText('M-10'));
  await storeCheck(w, 'M-10', { codex: { reason: 'both', status: 'failed', output: null, error: 'Codex failed', model: null } as unknown as CheckRecord['codex'] });
  assert.deepEqual(await wait(w.env, ['checked', 'app/M-10']), { code: 0, stdout: `checked app/M-10\tapp/M-10\tready 0/0\t${UPDATED}\n`, stderr: [], polls: 0, ended: 0 });
});

test('a FIFO in place of a record never holds up the wait: it is named once, its condition stays open and the timeout applies', E2E, async () => {
  const w = await world('fifo');
  const fifo = (path: string): void => void execFileSync('mkfifo', [path]);
  await mkdir(w.env.state, { recursive: true });
  fifo(join(w.env.state, 'queue.json'));
  await mkdir(w.jobs.dir('app', 'F-1'), { recursive: true });
  fifo(join(w.jobs.dir('app', 'F-1'), 'job.json'));
  await putTask(w, 'F-2', taskText('F-2'));
  const checkPath = await storeCheck(w, 'F-2');
  await rm(checkPath);
  fifo(checkPath);
  await mkdir(join(w.jobs.root, 'app', 'F-3.20260101T000000Z'), { recursive: true });
  fifo(join(w.jobs.root, 'app', 'F-3.20260101T000000Z', 'job.json'));
  await putTask(w, 'F-4', taskText('F-4', '', 'See ![shot](F-4/1.png).'));
  await mkdir(join(w.repo, '.software-factory', 'F-4'), { recursive: true });
  fifo(join(w.repo, '.software-factory', 'F-4', '1.png'));
  const args = ['held', 'stopped', 'app/F-1', 'stopped', 'any', 'checked', 'app/F-2', 'landed', 'app/F-3', 'checked', 'app/F-4', 'idle', 'app/F-1'];
  const result = await wait(w.env, [...args, '--timeout', '0.002'], [], { maxPolls: 2 });
  assert.deepEqual(result, {
    code: 3,
    stdout: ['held\t-', 'stopped app/F-1\tapp/F-1', 'stopped any\t-', 'checked app/F-2\tapp/F-2', 'landed app/F-3\tapp/F-3', 'checked app/F-4\tapp/F-4', 'idle app/F-1\tapp/F-1'].map((start) => `${start}\topen\t${at(120)}\n`).join(''),
    stderr: [
      'sf wait: queue.json: it is not a regular file.',
      'sf wait: jobs/app/F-1/job.json: it is not a regular file.',
      `sf wait: ${checkPath.slice(w.env.state.length + 1)}: it is not a regular file.`,
      'sf wait: jobs/app/F-3.20260101T000000Z/job.json: it is not a regular file.',
      'sf wait: .software-factory/F-4.md of app: the image F-4/1.png is not a regular file.',
    ],
    polls: 2, ended: 120,
  });
});

test('a timely updated is printed beside one whose ping is still unanswered at the deadline', E2E, async () => {
  const { env } = await world('two-pings');
  const fake = await fakeServe(env);
  const time: FakeTime = { now: START };
  try {
    // The first ping is answered at once; the other hangs, and the deadline passes while it does.
    fake.answers = ['ok', 'hang'];
    fake.onPing = async (answer) => {
      if (answer === 'hang') {
        await new Promise((resolve) => setTimeout(resolve, 100));
        time.now = START + 350;
      }
    };
    const result = await wait(env, ['updated', 'updated', '--timeout', '0.005'], [], { time, maxPolls: 0 });
    assert.deepEqual(result, { code: 0, stdout: `updated\t-\tup\t${at(0)}\n`, stderr: [], polls: 0, ended: 350 });
  } finally {
    await fake.close();
  }
});

test('an events log with a malformed line keeps landed open, even over a merged MR, until it is repaired', async () => {
  const { env, jobs } = await world('events-malformed');
  await jobs.write(job('E-1', 'pushed', { mr: mr('merged', '2026-03-02T09:00:00Z') }));
  const good = JSON.stringify({ ts: '2026-03-01T00:00:00.000Z', iteration: 1, type: 'merge_request', action: 'opened', host: 'github', number: 7, url: 'https://github.com/acme/app/pull/7', mr_state: 'opened' });
  await writeFile(jobs.eventsPath('app', 'E-1'), `${good}\n{"ts":\n`);
  const result = await wait(env, ['landed', 'app/E-1'], [nothing, () => writeFile(jobs.eventsPath('app', 'E-1'), `${good}\n`)]);
  assert.deepEqual(result, {
    code: 0, stdout: 'landed app/E-1\tapp/E-1\tmerged\t2026-03-02T09:00:00.000Z\n', stderr: ['sf wait: jobs/app/E-1/events.jsonl: line 2 of the events log is not valid JSON.'], polls: 2, ended: 2 * POLL,
  });
});

test('checked waits while a record its builds_on read needs cannot be read: the job it builds on, the events log of a prepared one', async () => {
  const w = await world('holds-reads');
  const prepared = 'c'.repeat(40);
  await putTask(w, 'D-1', taskText('D-1'));
  await putTask(w, 'D-2', taskText('D-2'));
  await putTask(w, 'N-1', taskText('N-1', 'builds_on: D-1\n'));
  await putTask(w, 'N-2', taskText('N-2', 'builds_on: D-2\n'));
  await storeCheck(w, 'N-1', { builds_on: [{ ticket: 'D-1', sha256: null, how: 'sent' }] });
  await storeCheck(w, 'N-2', { builds_on: [{ ticket: 'D-2', sha256: null, how: 'prepared', commit: prepared }] });
  // Unreadable, holds() would take D-1 for no job (no prepared commit: holds) and D-2's log for no merge.
  await mkdir(w.jobs.dir('app', 'D-1'), { recursive: true });
  await writeFile(join(w.jobs.dir('app', 'D-1'), 'job.json'), '{not json');
  await w.jobs.write(job('D-2', 'pushed', { prepared_commit: prepared }));
  await writeFile(w.jobs.eventsPath('app', 'D-2'), 'not json\n');
  const result = await wait(w.env, ['checked', 'app/N-1', 'checked', 'app/N-2'], [nothing, async () => {
    await w.jobs.write(job('D-1', 'working'));
    await writeFile(w.jobs.eventsPath('app', 'D-2'), '');
  }]);
  assert.deepEqual(result, {
    code: 0, stdout: `checked app/N-1\tapp/N-1\tready 0/0\t${UPDATED}\nchecked app/N-2\tapp/N-2\tready 0/0\t${UPDATED}\n`,
    stderr: ['sf wait: jobs/app/D-1/job.json: job.json of app/D-1 is not valid JSON.', 'sf wait: jobs/app/D-2/events.jsonl: line 1 of the events log is not valid JSON.'], polls: 2, ended: 2 * POLL,
  });
});

test('one broken job record is named once across named and listed reads; stopped any waits while a record before the first stopped job cannot be read; archived runs that cannot be read are each named', async () => {
  const { env, jobs } = await world('identity');
  await mkdir(jobs.dir('app', 'K-0'), { recursive: true });
  await writeFile(join(jobs.dir('app', 'K-0'), 'job.json'), '{not json');
  await jobs.write(job('K-1', 'failed'));
  for (const name of ['Z-1.20260101T000000Z', 'Z-1.20260201T000000Z']) {
    await mkdir(join(jobs.root, 'app', name), { recursive: true });
  }
  await writeFile(join(jobs.root, 'app', 'Z-1.20260201T000000Z', 'job.json'), JSON.stringify({ ...job('Z-9', 'pushed') }));
  const result = await wait(env, ['stopped', 'app/K-0', 'stopped', 'any', 'idle', 'app/K-0', 'held', 'landed', 'app/Z-1'], [nothing, () => jobs.write(job('K-0', 'working'))]);
  assert.deepEqual(result, {
    code: 0, stdout: `stopped any\tapp/K-1\tfailed\t${UPDATED}\n`,
    stderr: [
      'sf wait: jobs/app/K-0/job.json: job.json of app/K-0 is not valid JSON.',
      'sf wait: jobs/app/Z-1.20260201T000000Z/job.json: job.json of the archived run Z-1.20260201T000000Z is invalid.',
      'sf wait: jobs/app/Z-1.20260101T000000Z/job.json: the archived run Z-1.20260101T000000Z has no job.json.',
    ],
    polls: 2, ended: 2 * POLL,
  });
});

test('a timeout exits 3 with an open line per condition in argument order at one expiry time; a ping sf serve accepts and never answers is closed by its deadline', E2E, async () => {
  const w = await world('timeout');
  await w.jobs.write(job('T-1', 'working'));
  const fake = await fakeServe(w.env);
  try {
    // 0.005 minutes: 300 fake ms, three polls.
    const result = await wait(w.env, ['updated', 'ready', 'app/T-1', '--timeout', '0.005', 'held', 'stopped', 'any'], [], { maxPolls: 3 });
    assert.deepEqual(result, {
      code: 3, stdout: `updated\t-\topen\t${at(300)}\nready app/T-1\tapp/T-1\topen\t${at(300)}\nheld\t-\topen\t${at(300)}\nstopped any\t-\topen\t${at(300)}\n`, stderr: [], polls: 3, ended: 300,
    });
    // One ping per look, each closed by the wait itself once its time was up.
    for (let tries = 0; fake.closed < fake.accepted && tries < 50; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual([fake.accepted, fake.closed], [3, 3]);

    // The CLI: a deadline shorter than the poll; the same lines with the real clock.
    const before = Date.now();
    const cli = await runCli(w.env, ['wait', 'updated', 'ready', 'app/T-1', 'held', '--timeout', '0.004']);
    const after = Date.now();
    assert.equal(cli.code, 3, cli.stderr);
    assert.equal(cli.stderr, '');
    const time = /^updated\t-\topen\t(\S+)\n/.exec(cli.stdout)?.[1] ?? '';
    assert.match(time, UTC);
    assert.equal(cli.stdout, `updated\t-\topen\t${time}\nready app/T-1\tapp/T-1\topen\t${time}\nheld\t-\topen\t${time}\n`);
    assert.ok(Date.parse(time) >= before && Date.parse(time) <= after, `${time} within the run`);

    // And a match at invocation through the CLI: its observation time within the run.
    await w.jobs.write(job('T-1', 'failed'));
    const start = Date.now();
    const matched = await runCli(w.env, ['wait', 'idle', 'app/T-0', 'stopped', 'app/T-1']);
    const end = Date.now();
    assert.equal(matched.code, 0, matched.stderr);
    const gone = /^idle app\/T-0\tapp\/T-0\tgone\t(\S+)\n/.exec(matched.stdout)?.[1] ?? '';
    assert.equal(matched.stdout, `idle app/T-0\tapp/T-0\tgone\t${gone}\nstopped app/T-1\tapp/T-1\tfailed\t${UPDATED}\n`);
    assert.ok(Date.parse(gone) >= start && Date.parse(gone) <= end, `${gone} within the run`);
  } finally {
    await fake.close();
  }
});

test('a slow ping never delays the local looks, polls keep their cadence from their start, and a deadline that passes during a poll leaves the observations after it out', E2E, async () => {
  const w = await world('cadence');
  const fake = await fakeServe(w.env);
  const time: FakeTime = { now: START };
  try {
    // A ping that never answers (300 real ms at most): the stopped job, read first, is printed.
    await w.jobs.write(job('S-1', 'failed'));
    const slow = await wait(w.env, ['updated', 'stopped', 'app/S-1', '--timeout', '0.005'], [], { time });
    assert.deepEqual(slow, { code: 0, stdout: `stopped app/S-1\tapp/S-1\tfailed\t${UPDATED}\n`, stderr: [], polls: 0, ended: 0 });

    // A refused ping that takes 30 ms: the next poll starts 100 ms after the last one started.
    fake.answer = 'refuse';
    fake.onPing = () => void (time.now += 30);
    await w.jobs.write(job('S-2', 'working'));
    const sleeps: number[] = [];
    const cadence = await wait(w.env, ['updated', 'stopped', 'app/S-2'], [() => w.jobs.write(job('S-2', 'aborted'))], { time, sleeps });
    assert.deepEqual(cadence, { code: 0, stdout: `stopped app/S-2\tapp/S-2\taborted\t${UPDATED}\n`, stderr: [], polls: 1, ended: 130 });
    assert.deepEqual(sleeps, [70]);

    // The deadline (300 ms) passes while the ping hangs; the job stops after it: the wait times out.
    fake.answer = 'hang';
    await w.jobs.write(job('S-3', 'working'));
    fake.onPing = async () => {
      time.now = START + 350;
      await w.jobs.write(job('S-3', 'failed'));
    };
    const late = await wait(w.env, ['stopped', 'app/S-3', 'updated', '--timeout', '0.005'], [], { time, maxPolls: 1 });
    assert.deepEqual(late, { code: 3, stdout: `stopped app/S-3\tapp/S-3\topen\t${at(350)}\nupdated\t-\topen\t${at(350)}\n`, stderr: [], polls: 1, ended: 350 });
  } finally {
    await fake.close();
  }
});

test('updated stays open when the update marker appears while the ping is answered', async () => {
  const { env } = await world('marker-race');
  let marking = true;
  const socket = await listenSocket(env.state, async () => {
    if (marking) {
      await writeMarker(env.state, newMarker('draining', 'a'.repeat(40)));
    }
    return { pid: process.pid };
  });
  try {
    const result = await wait(env, ['updated'], [async () => {
      marking = false;
      await removeMarker(env.state);
    }]);
    assert.deepEqual(result, { code: 0, stdout: `updated\t-\tup\t${at(POLL)}\n`, stderr: [], polls: 1, ended: POLL });
  } finally {
    await socket.close();
    await removeMarker(env.state);
  }
});

test('sf wait prints every line through a pipe before it exits, past the pipe\'s buffer', E2E, async () => {
  const { env } = await world('pipe');
  const tickets = Array.from({ length: 3000 }, (_, index) => `G-${index}`);
  const result = await runCli(env, ['wait', ...tickets.flatMap((ticket) => ['idle', `app/${ticket}`])]);
  assert.equal(result.code, 0, result.stderr);
  const lines = result.stdout.split('\n');
  assert.equal(lines.pop(), '');
  assert.ok(result.stdout.length > 128 * 1024, `${result.stdout.length} bytes`);
  assert.deepEqual(lines.map((each) => each.split('\t').slice(0, 3).join('\t')), tickets.map((ticket) => `idle app/${ticket}\tapp/${ticket}\tgone`));
});

test('updated waits for no updating marker and an answered ping; the wait goes on through a restart of sf serve and keeps its deadline', E2E, async () => {
  const { env, jobs } = await world('updated');
  let served: Served | undefined = await serve(env);
  try {
    assert.deepEqual(await wait(env, ['updated']), { code: 0, stdout: `updated\t-\tup\t${at(0)}\n`, stderr: [], polls: 0, ended: 0 });
    // An update under way: sf serve answers, the marker keeps it open until it goes.
    await writeMarker(env.state, newMarker('building', 'a'.repeat(40)));
    const marked = await wait(env, ['updated'], [nothing, () => removeMarker(env.state)]);
    assert.deepEqual(marked, { code: 0, stdout: `updated\t-\tup\t${at(2 * POLL)}\n`, stderr: [], polls: 2, ended: 2 * POLL });

    // The update built and restarts sf serve: down for a look, then the new one takes the marker.
    await writeMarker(env.state, newMarker('restart_pending', 'a'.repeat(40)));
    // A job sf serve's recovery leaves as it is.
    await jobs.write(job('W-1', 'ready_for_human_review'));
    const restarted = await wait(env, ['updated', 'stopped', 'app/W-1'], [
      async () => {
        await stop(served!);
        served = undefined;
      },
      async () => {
        served = await serve(env);
        // It answers before it removes the marker, and the fake clock's next look comes at once.
        for (const deadline = Date.now() + 20_000; updateMarked(env.state); await new Promise((resolve) => setTimeout(resolve, 20))) {
          assert.ok(Date.now() < deadline, 'timed out waiting for the marker to go');
        }
      },
    ]);
    assert.deepEqual(restarted, { code: 0, stdout: `updated\t-\tup\t${at(2 * POLL)}\n`, stderr: [], polls: 2, ended: 2 * POLL });

    // While the socket is down, a local condition matches.
    await stop(served!);
    served = undefined;
    const local = await wait(env, ['updated', 'stopped', 'app/W-1'], [() => jobs.write(job('W-1', 'failed', { updated_at: LATER }))]);
    assert.deepEqual(local, { code: 0, stdout: `stopped app/W-1\tapp/W-1\tfailed\t${LATER}\n`, stderr: [], polls: 1, ended: POLL });

    // A restart (and another) inside the wait leaves the deadline set at its start.
    await writeMarker(env.state, newMarker('building', 'a'.repeat(40)));
    const deadline = await wait(env, ['updated', '--timeout', '0.005'], [
      async () => {
        served = await serve(env);
      },
      async () => {
        await stop(served!);
        served = await serve(env);
      },
    ], { maxPolls: 3 });
    assert.deepEqual(deadline, { code: 3, stdout: `updated\t-\topen\t${at(300)}\n`, stderr: [], polls: 3, ended: 300 });
  } finally {
    if (served !== undefined) {
      await stop(served);
    }
    await removeMarker(env.state);
  }
});

const SOME_NEWS = { news: [{ workspace: 'app', ticket: 'T-1', time: UPDATED, words: 'plan ready' }], lines: ['a line'] };
const NO_NEWS = { news: [], lines: ['nothing new'] };

test('news asks sf serve for the untold news: it ends at the first look with news and leaves it untold, and stays open once it was told', E2E, async () => {
  const { env, jobs } = await world('news');
  await jobs.write(job('N-1', 'aborted'));
  const served = await serve(env);
  try {
    assert.deepEqual(await wait(env, ['news', 'held', 'news']), { code: 0, stdout: `news\t-\tnew\t${at(0)}\n`.repeat(2), stderr: [], polls: 0, ended: 0 });
    const told = await runCli(env, ['coordinator', 'news']);
    assert.match(told.stdout, /^\S+ \S+ {2}app\/N-1 {2}aborted: N-1-x\n$/);
    assert.deepEqual(await wait(env, ['news', '--timeout', '0.005'], [], { maxPolls: 3 }), { code: 3, stdout: `news\t-\topen\t${at(300)}\n`, stderr: [], polls: 3, ended: 300 });
  } finally {
    await stop(served);
  }
});

test('news news asks once at the start and once more after 15 seconds; it goes on while sf serve is away or refuses', async () => {
  const { env } = await world('news-interval');
  const time: FakeTime = { now: START };
  const asked: unknown[] = [];
  let answer: unknown = NO_NEWS;
  const listen = () => listenSocket(env.state, async (request) => {
    asked.push([time.now - START, request.command, request.args]);
    if (answer === undefined) {
      throw new FactoryError('queue_invalid', 'a reader failed');
    }
    return answer as object;
  });
  const look = (ms: number): unknown => [ms, 'coordinator-news', ['--look']];
  let socket = await listen();
  try {
    // The news of the first seconds waits for the next question.
    const twice = await wait(env, ['news', 'news'], [async () => void (answer = SOME_NEWS), nothing, nothing], { time, pollMs: 5_000 });
    assert.deepEqual(twice, { code: 0, stdout: `news\t-\tnew\t${at(15_000)}\n`.repeat(2), stderr: [], polls: 3, ended: 15_000 });
    assert.deepEqual(asked.splice(0), [look(0), look(15_000)]);

    // Away at the start, a refusal at the second question, news at the third.
    await socket.close();
    answer = undefined;
    const away = await wait(env, ['news'], [nothing, async () => void (socket = await listen()), nothing, async () => void (answer = SOME_NEWS), nothing, nothing], { time, pollMs: 5_000 });
    assert.deepEqual(away, { code: 0, stdout: `news\t-\tnew\t${at(30_000)}\n`, stderr: [], polls: 6, ended: 30_000 });
    assert.deepEqual(asked, [look(15_000), look(30_000)]);
  } finally {
    await socket.close();
  }
});

test('the 15 seconds between two news requests count from the request and not from its poll, whatever the local looks before it take', async () => {
  const { env } = await world('news-slow-look');
  const queue = new QueueStore(env.state, 1).path;
  const time: FakeTime = { now: START };
  const asked: number[] = [];
  const socket = await listenSocket(env.state, async () => {
    asked.push(time.now - START);
    return asked.length === 1 ? NO_NEWS : SOME_NEWS;
  });
  // The look that reports the unreadable queue takes three seconds. The same report comes once.
  const slow = { time, pollMs: 5_000, onReport: () => void (time.now += 3_000) };
  try {
    await writeFile(queue, '{ broken');
    let sleeps: number[] = [];
    // At 15 seconds only 12 have passed since the request at 3 seconds.
    const later = await wait(env, ['held', 'news'], [nothing, nothing, nothing, nothing], { ...slow, sleeps });
    assert.deepEqual([later.code, later.stdout, later.stderr.length], [0, `news\t-\tnew\t${at(20_000)}\n`, 1]);
    assert.deepEqual([asked.splice(0), sleeps], [[3_000, 20_000], [2_000, 5_000, 5_000, 5_000]]);

    // The look of the poll at 15 seconds takes three seconds too, so the request is due after it.
    sleeps = [];
    const due = await wait(env, ['held', 'news'], [nothing, nothing, async () => {
      await rm(queue);
      await mkdir(queue);
    }], { ...slow, sleeps });
    assert.deepEqual([due.code, due.stdout, due.stderr.length], [0, `news\t-\tnew\t${at(15_000)}\n`, 2]);
    assert.deepEqual([asked, sleeps], [[3_000, 18_000], [2_000, 5_000, 5_000]]);
  } finally {
    await socket.close();
  }
});

test('a news request without an answer is given up after 4 seconds, or at the deadline: a match of the same poll is printed, and the wait goes on', E2E, async () => {
  const { env } = await world('news-hangs');
  const fake = await fakeServe(env);
  const time: FakeTime = { now: START };
  try {
    // News is asked first, then the ping.
    fake.answers = ['hang', 'ok'];
    let began = performance.now();
    const beside = await wait(env, ['news', 'updated'], [], { pollMs: 5_000 });
    assert.deepEqual(beside, { code: 0, stdout: `updated\t-\tup\t${at(0)}\n`, stderr: [], polls: 0, ended: 0 });
    const took = performance.now() - began;
    assert.ok(took >= 3_900 && took < 4_900, `given up after ${took} ms`);

    fake.answers = ['hang', 'ok'];
    fake.result = SOME_NEWS;
    const on = await wait(env, ['news'], [nothing, nothing, nothing], { pollMs: 5_000 });
    assert.deepEqual(on, { code: 0, stdout: `news\t-\tnew\t${at(15_000)}\n`, stderr: [], polls: 3, ended: 15_000 });

    // The wait has 300 ms left.
    fake.answers = ['hang'];
    began = performance.now();
    assert.equal((await wait(env, ['news', '--timeout', '0.005'], [], { maxPolls: 3 })).code, 3);
    assert.ok(performance.now() - began < 2_000);
    // News that comes after the wait has ended.
    fake.answers = ['ok'];
    fake.onPing = () => void (time.now = START + 350);
    const late = await wait(env, ['news', '--timeout', '0.005'], [], { time, maxPolls: 1 });
    assert.deepEqual(late, { code: 3, stdout: `news\t-\topen\t${at(350)}\n`, stderr: [], polls: 1, ended: 350 });
  } finally {
    await fake.close();
  }
});

test('malformed conditions and timeouts, an unregistered workspace and a missing Task file are usage errors (exit 2, no polling)', E2E, async () => {
  assert.deepEqual(parseWait(['stopped', 'any', 'held', 'checked', 'app/T-1.a_b', '--timeout=1.5', 'updated']), {
    conditions: [
      { text: 'stopped any', verb: 'stopped', any: true }, { text: 'held', verb: 'held' }, { text: 'checked app/T-1.a_b', verb: 'checked', workspace: 'app', ticket: 'T-1.a_b' }, { text: 'updated', verb: 'updated' },
    ],
    timeoutMin: 1.5,
  });
  assert.deepEqual(parseWait(['news', 'held']).conditions, [{ text: 'news', verb: 'news' }, { text: 'held', verb: 'held' }]);
  assert.equal(parseWait(['held', '--timeout', '.5']).timeoutMin, 0.5);
  assert.equal(parseWait(['held', '--timeout', '2.']).timeoutMin, 2);
  assert.equal(parseWait(['ready', 'app/T-1']).timeoutMin, undefined);
  const bad = [
    [], ['--timeout', '1'], ['nope'], ['stopped'], ['ready', 'any'], ['landed', 'app'], ['idle', 'app/T-1/x'], ['idle', 'App/T-1'], ['idle', 'app/-T'], ['idle', '/T-1'],
    ['completed'], ['completed', 'any'], ['completed', 'app'], ['completed', 'app/T-1/x'],
    ['held', 'extra'], ['updated', 'app/T-1'], ['news', 'app/T-1'], ['checked', 'app/'], ['held', '--timeout'], ['held', '--timeout', '0'], ['held', '--timeout', '-1'], ['held', '--timeout', 'abc'],
    ['held', '--timeout', '1e3'], ['held', '--timeout', ''], ['held', '--timeout', '1', '--timeout', '2'], ['held', '--wait'], ['held', '-t', '1'], ['stopped app/T-1'],
  ];
  for (const args of bad) {
    assert.throws(() => parseWait(args), UsageError, JSON.stringify(args));
  }

  const w = await world('usage');
  await putTask(w, 'T-1', taskText('T-1'));
  const help = await runCli(w.env, ['help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /^ {2}sf watch <workspace> <ticket> \[--once\] +Show the session live \(Ctrl\+C stops\)$/m);
  assert.match(help.stdout, /^ {2}sf wait <condition>\.\.\. \[--timeout <minutes>\] +Wait until any condition holds.*\(no sf serve needed but for updated and news\).*, completed <workspace>\/<ticket> \(.*, news \(/m);
  for (const args of [['wait'], ['wait', 'stopped', 'app'], ['wait', 'held', '--timeout', '0'], ['wait', 'ready', 'ghost/T-1'], ['wait', 'checked', 'app/T-2'], ['wait', 'ready', 'app/T-1', 'idle', 'ghost/T-1'],
    ['wait', 'completed', 'any'], ['wait', 'completed', 'ghost/T-1']]) {
    const result = await runCli(w.env, args);
    assert.equal(result.code, 2, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^sf: wait.*\n\nUsage:\n/s);
  }
  await assert.rejects(waitCommand(['ready', 'ghost/T-1'], { stateDir: w.env.state, configDir: w.env.config, clock: { now: () => START, sleep: () => Promise.reject(new Error('polled')) } }), UsageError);
  // A checked whose Task file exists polls; the unregistered one never did.
  const exists = await wait(w.env, ['checked', 'app/T-1', '--timeout', '0.001'], [], { maxPolls: 1 });
  assert.deepEqual([exists.code, exists.stdout], [3, `checked app/T-1\tapp/T-1\topen\t${at(60)}\n`]);
  // A Task file removed while the wait runs is a failed read of that look, not a usage error.
  const removed = await wait(w.env, ['checked', 'app/T-1', '--timeout', '0.002'], [() => rm(join(w.repo, '.software-factory', 'T-1.md')), nothing]);
  assert.deepEqual(removed, {
    code: 3, stdout: `checked app/T-1\tapp/T-1\topen\t${at(120)}\n`, stderr: ['sf wait: .software-factory/T-1.md of app: .software-factory/T-1.md does not exist in the work checkout of "app".'], polls: 2, ended: 120,
  });
});
