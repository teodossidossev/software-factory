// A factory state on disk the size of a busy box, for the startup timings of the queue view and
// the dashboard's payloads: one workspace "app" (a real Git checkout with an origin), JOBS jobs
// J-1..J-<n> (three running, a few waiting for the user, the rest pushed: most merged and archived,
// some pushed without a recorded merge, so the merged check asks Git), each with its iterations,
// reviews, gates and an events.jsonl with tool calls; QUEUED queued tickets Q-1..Q-<n> whose Task
// files land after the one before them and after a job's ticket (chains of lands_after); and CHECKS
// stored Task checks (the queued tickets' current ones, the rest older versions). One generator for
// the queue's and the payloads' tests.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FactoryError } from '../../src/errors.js';
import type { ExclusiveScope } from '../../src/execution.js';
import { type EventRecord, type Job, type JobState, JobStore } from '../../src/jobs.js';
import { checkPlanApproval } from '../../src/plan-approval.js';
import { RunQueue } from '../../src/queue.js';
import { lookWorkspace } from '../../src/queue-reads.js';
import { QueueStore } from '../../src/queue-store.js';
import { resolveWorkspace, type Workspace } from '../../src/registry.js';
import { Setup } from '../../src/setup.js';
import { CheckStore, TaskChecks, taskSha256 } from '../../src/task-check.js';
import { planCheck } from '../../src/task-check-auto.js';
import { TicketHistory } from '../../src/ticket-history.js';
import { type Env, newEnv, newRepo, task } from './harness.js';

export interface StartupSizes {
  jobs: number;
  queued: number;
  checks: number;
}

export const STARTUP_SIZES: StartupSizes = { jobs: 400, queued: 25, checks: 400 };

export interface StartupFixture {
  env: Env;
  repo: string;
  jobs: JobStore;
  store: QueueStore;
  checks: CheckStore;
  sizes: StartupSizes;
}

const DAY_MS = 24 * 60 * 60_000;

// The state of job J-<n>: three running, five waiting for the user, the rest pushed.
function stateOf(n: number): JobState {
  if (n <= 3) {
    return 'working';
  }
  return n <= 8 ? 'ready_for_human_review' : 'pushed';
}

function jobOf(n: number, at: string): Job {
  const ticket = `J-${n}`;
  const state = stateOf(n);
  // Every tenth pushed job has no recorded merge: the merged check asks Git for it.
  const merged = state === 'pushed' && n % 10 !== 0;
  return {
    workspace: 'app', ticket, branch: `${ticket}-branch`, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, state, worktree: null,
    prepared_commit: state === 'pushed' ? 'a'.repeat(40) : null, iteration: 2, fixes: 1, gate_fixes: 0, gate_tokens: 0, session_id: `s-${n}`,
    mr: merged ? { host: 'github', number: n, url: `https://example.invalid/mr/${n}`, state: 'merged', merged_at: at } : null,
    target_commit: null, mr_attempts: 0, mr_conflict_turn: false, created_at: at, updated_at: at,
  };
}

// The job's log: its state changes and lines of Implementer messages with tool calls.
function eventsOf(job: Job, lines: number): string {
  const records: EventRecord[] = [
    { ts: job.created_at, iteration: 0, state: { from: null, to: 'starting' } },
    { ts: job.created_at, iteration: 0, state: { from: 'starting', to: 'working' } },
  ];
  for (let index = 0; index < lines; index += 1) {
    records.push({
      ts: job.created_at, iteration: 1,
      message: { type: 'assistant', message: { content: [{ type: 'text', text: `Step ${index}` }, { type: 'tool_use', name: 'Bash', input: { command: `npm test -- ${index}` } }] } },
    } as EventRecord);
  }
  return `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}

function taskOf(ticket: string, landsAfter: string[]): string {
  const text = task(ticket, `Work ${ticket}`);
  return landsAfter.length === 0 ? text : text.replace('base: main\n', `base: main\nlands_after: [${landsAfter.join(', ')}]\n`);
}

export async function startupFixture(name: string, sizes: StartupSizes = STARTUP_SIZES): Promise<StartupFixture> {
  const env = await newEnv(name);
  const repo = await newRepo(env, `${name}-repo`, true);
  const workspace = await resolveWorkspace('app', env.config);
  const tasks = join(workspace.workCheckout, '.software-factory');
  await mkdir(join(tasks, 'archive'), { recursive: true });
  const jobs = new JobStore(env.state);
  const checks = new CheckStore(env.state);
  const base = Date.parse('2026-12-10T08:00:00.000Z');
  let written = 0;
  const check = async (ticket: string, text: string): Promise<void> => {
    const at = new Date(base + written * 1000).toISOString();
    written += 1;
    await checks.write({
      workspace: 'app', ticket, sha256: taskSha256(text), commit: null, status: 'checked', output: { paraphrase: 'Ready.', findings: [], files: [], verdict: 'ready' },
      error: null, model: null, cost_usd: 0.1, started_at: at, ended_at: at,
    });
  };
  for (let n = 1; n <= sizes.jobs; n += 1) {
    const at = new Date(base + (n - sizes.jobs) * DAY_MS / 20).toISOString();
    const job = jobOf(n, at);
    const dir = jobs.dir('app', job.ticket);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'job.json'), `${JSON.stringify(job, null, 2)}\n`);
    await writeFile(jobs.eventsPath('app', job.ticket), eventsOf(job, n <= 3 ? 2000 : 20));
    for (let number = 1; number <= job.iteration; number += 1) {
      const iteration = jobs.iterationDir('app', job.ticket, number);
      await mkdir(iteration, { recursive: true });
      await writeFile(join(iteration, 'meta.json'), JSON.stringify({
        iteration: number, started_at: at, ended_at: at, denials: [], changed_files: [{ path: 'README.md', added: 1, removed: 1 }], patch_truncated: false, submodule_changed: [],
        cost_usd: 0.5, cost_usd_total: 0.5 * number, duration_ms: 1000,
      }));
      await writeFile(join(iteration, 'review.json'), JSON.stringify({ verdict: number === 1 ? 'fix' : 'clean', items: [], cost_usd: 0.2, ended_at: at }));
      await writeFile(join(iteration, 'gate.json'), JSON.stringify({ verdict: number === 1 ? 'fix' : 'clean', items: [] }));
    }
    // A merged job's Task file is archived; the others stay active.
    const text = taskOf(job.ticket, []);
    await writeFile(join(tasks, job.mr === null ? '' : 'archive', `${job.ticket}.md`), text);
    if (written < sizes.checks - sizes.queued) {
      await check(job.ticket, text);
    }
  }
  const entries = [];
  for (let n = 1; n <= sizes.queued; n += 1) {
    const ticket = `Q-${n}`;
    // A chain: each lands after the one before it and after a pushed job's ticket (merged or not).
    const text = taskOf(ticket, [...(n > 1 ? [`Q-${n - 1}`] : []), `J-${10 * n}`, `J-${10 * n + 1}`]);
    await writeFile(join(tasks, `${ticket}.md`), text);
    await check(ticket, text);
    entries.push({ workspace: 'app', ticket, queued_at: new Date(base + n * 1000).toISOString() });
  }
  // The rest of the checks: older versions of the queued tickets' Task files.
  for (let n = 0; written < sizes.checks; n += 1) {
    const ticket = `Q-${(n % sizes.queued) + 1}`;
    await check(ticket, `${taskOf(ticket, [])}\nOlder version ${n}.\n`);
  }
  const store = new QueueStore(env.state, 3);
  await store.write({ version: 1, max_running: 3, held: false, hold_reason: null, on_limit: 'resume-then-queue', entries, errors: [] });
  return { env, repo, jobs, store, checks, sizes };
}

// The readers sf serve builds over the fixture's state: a real Setup, TaskChecks and a read-only
// RunQueue whose plan checks and plan approvals read through a view's shared reads, as sf serve's do.
export function startupReaders(fixture: StartupFixture): { setup: Setup; checks: TaskChecks; queue: RunQueue } {
  const { env, jobs, store } = fixture;
  const resolve = (name: string): Promise<Workspace> => resolveWorkspace(name, env.config);
  const setup = new Setup({ configDir: env.config, jobs, exclusive: (work) => work({} as ExclusiveScope) });
  const checks = new TaskChecks({
    resolve, claudePath: undefined, sandbox: undefined, model: undefined, maxTurns: 1, rulesMaxBytes: 49152, stateDir: env.state, configDir: env.config, worktreeRoot: join(env.state, 'worktrees'),
  });
  const history = new TicketHistory(env.state);
  const refused = (): Promise<never> => Promise.reject(new FactoryError('read_only', 'The startup fixture starts nothing.'));
  const queue = new RunQueue(store, { start: refused, fetchBase: refused, limitReset: refused }, setup, jobs, {
    resolve,
    planCheck: (workspace, ticket, _entry, reads) => planCheck(checks, undefined, workspace, ticket, undefined, reads),
    planApproval: async (workspace, ticket, reads) => void (await checkPlanApproval(await lookWorkspace(reads, workspace, resolve), ticket, env.config, history, undefined, reads)),
  });
  return { setup, checks, queue };
}

// One measured run of work: its milliseconds by the clock (ms), which count the time other processes
// take on a busy machine too, and the CPU milliseconds this process used meanwhile (cpuMs), which do
// not; those hold what else the process ran beside it, and no child process.
export interface Timed<T> { ms: number; cpuMs: number; value: T }

export async function timed<T>(work: () => Promise<T>): Promise<Timed<T>> {
  const start = performance.now();
  const before = process.cpuUsage();
  const value = await work();
  const { user, system } = process.cpuUsage(before);
  return { ms: performance.now() - start, cpuMs: (user + system) / 1000, value };
}

// How many cold builds a cold timing takes the fastest of.
export const COLD_TRIES = 3;

// The fastest of COLD_TRIES cold builds, each made by build with readers of its own (no cache of an
// earlier build), so a burst of load on a shared machine is not taken for the build's own time.
export async function coldest<T>(build: () => Promise<T>): Promise<Timed<T>> {
  let best: Timed<T> | undefined;
  for (let tries = 0; tries < COLD_TRIES; tries += 1) {
    const measured = await timed(build);
    if (best === undefined || measured.ms < best.ms) {
      best = measured;
    }
  }
  return best!;
}
