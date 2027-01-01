// A detached sf run keeps the job working across sf serve restarts.
// runner.pid guards ownership. Requests and replies are JSON files with matching names.
// Start's initial turn has no waiter, so it leaves no reply.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { type FSWatcher, mkdirSync, watch } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import { ADVISORY_FILE, AdvisoryMarker, advisoryOnly, JobFolder, markerStuck, RUNNER_REPLACED } from './runner-advisory.js';
import type { ImageRef } from './attachments.js';
import { FactoryError } from './errors.js';
import { internalError } from './http.js';
import { providerMessage, readAttemptResult } from './implementer-results.js';
import type { Job, JobState, JobStore } from './jobs.js';
import type { Decision } from './ledger.js';
import { readOwnSteps } from './own-steps-view.js';
import { isAlive, liveOwner, staleOwner, tryLock } from './pid-lock.js';
import { PreparationLogs } from './preparation-log.js';
import { CHECKPOINT_FILE } from './workflow-checkpoint-schema.js';
import { confirmationStamp, readConfirmation } from './workflow-confirmation.js';
import type { BatchAnswer } from './workflow-decision-records.js';
import {
  childRunning,
  endGroups,
  type Launch,
  POLL_MS,
  runnerLauncher,
  signalAll,
  sleep,
} from './runner-process.js';

export type { Launch } from './runner-process.js';
export { runnerLauncher } from './runner-process.js';

// A Say's reopens carries the accepted risk ID and the user's reason for reopening it.
export type RunnerRequest =
  | { kind: 'turn'; prompt: string; images?: ImageRef[] }
  | { kind: 'say'; message: string; reopens?: { id: string; note: string } }
  | { kind: 'fix'; content: string }
  | { kind: 'clean'; sensitive: string[] }
  | { kind: 'review' }
  | { kind: 'accept' }
  | { kind: 'settle'; id: string; decision: Decision; note: string }
  | ({ kind: 'settle' } & import('./stop-findings.js').StopBatch)
  | { kind: 'simplify' }
  | { kind: 'resume'; message: string }
  | { kind: 'retry' }
  // The answer belongs to the stop that the job had at that time, and to no later one.
  | { kind: 'answer'; answer: 'yes' | 'no'; text: string; at: string }
  | { kind: 'move' }
  // Match paused.at so a reset for an earlier usage limit cannot resume a newly parked job.
  | { kind: 'limit_reset'; parkedAt: string; resume: boolean }
  // A null head means there was no head. The server assigns actor on decision answers.
  | { kind: 'resolve_decision'; request: string; head: string | null; action: string; payload: unknown; reason: string; actor: 'user' }
  | { kind: 'confirm_decision_batch'; batch: string; answer: BatchAnswer; actor: 'user' }
  // Only the automatic landing path may queue this request.
  | { kind: 'recover_landing'; landing_id: string; fix: string };

export type RunnerReply = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } };

const REPLY_TIMEOUT_MS = 120_000;
const STOP_TIMEOUT_MS = 15_000;

export function lockPath(jobDir: string): string {
  return join(jobDir, 'runner.pid');
}

const queueDir = (jobDir: string): string => join(jobDir, 'queue');
const repliesDir = (jobDir: string): string => join(jobDir, 'replies');

let sequence = 0;

// Queue filenames sort by timestamp and sequence. A reset may have archived the job directory.
export async function enqueue(jobDir: string, request: RunnerRequest): Promise<string> {
  sequence += 1;
  const id = `${String(Date.now()).padStart(15, '0')}-${String(sequence).padStart(9, '0')}-${randomUUID().slice(0, 8)}`;
  try {
    await mkdir(queueDir(jobDir), { mode: 0o700 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new FactoryError('job_not_found', 'The job directory is gone; the job was reset.');
    }
    if (code !== 'EEXIST') {
      throw error;
    }
  }
  await writeFileAtomic(join(queueDir(jobDir), `${id}.json`), Buffer.from(JSON.stringify(request)));
  return id;
}

async function queued(jobDir: string): Promise<string[]> {
  try {
    return (await readdir(queueDir(jobDir)))
      .filter((name) => name.endsWith('.json') && !name.startsWith('.'))
      .map((name) => name.slice(0, -'.json'.length))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
}

type Say = Extract<RunnerRequest, { kind: 'say' }>;

// A stored quick_fix request is a message: an earlier release queued it under that kind. Only what
// is read changes, so the file keeps the bytes that a continuation bound.
function parseRequest(text: string): RunnerRequest {
  const stored = JSON.parse(text) as RunnerRequest | { kind: 'quick_fix'; message: string } | null;
  return stored?.kind === 'quick_fix' ? { kind: 'say', message: stored.message } : stored as RunnerRequest;
}

export async function hasRequests(jobDir: string): Promise<boolean> {
  return (await queued(jobDir)).length > 0;
}

export const advisoryPaths = (jobDir: string): { marker: string; queue: string; replies: string } => ({ marker: join(jobDir, ADVISORY_FILE), queue: queueDir(jobDir), replies: repliesDir(jobDir) });

// Rename a Say out of the visible queue before applying it.
// Keep the original bytes after retirement so a continuation can verify the request it bound.
const heldPath = (jobDir: string, id: string): string => join(queueDir(jobDir), `.say-${id}.json`);
const retiredPath = (jobDir: string, id: string): string => join(queueDir(jobDir), `.said-${id}.json`);

// Keep the request ID across async calls so the Implementer's prompt can record it.
export const sayScope = new AsyncLocalStorage<string>();

// The prompt record ties delivery evidence to the request and its optional continuation.
export const sayMarker = (requestId: string, continuation: string | undefined): string =>
  `say: ${requestId}${continuation === undefined ? '' : ` continuation: ${continuation}`}`;
export const sayRequestOf = (marker: unknown): { request: string; continuation?: string } | undefined =>
  (typeof marker === 'string' ? /^say: (?<request>\S+)(?: continuation: (?<continuation>\S+))?$/.exec(marker)?.groups as { request: string; continuation?: string } | undefined : undefined);

// Identify the message by the saved request and its marked prompt.
// For a journaled Say, only the prompt's own attempt can prove delivery with a successful answer
// or a provider message followed by parking. Parking keeps the prompt in the session for Resume.
export async function sayDelivered(jobDir: string, id: string, bound?: { sha256: string; continuation: string; journal?: boolean }): Promise<boolean> {
  const held = (await heldSay(jobDir, id)) ?? (await heldSay(jobDir, id, true));
  if (held === undefined || (bound !== undefined && held.sha256 !== bound.sha256)) {
    return false;
  }
  const events = (await readFile(join(jobDir, 'events.jsonl'), 'utf8').catch(() => '')).split('\n').map((line) => {
    try {
      return JSON.parse(line) as { by?: unknown; prompt?: unknown; say?: unknown; message?: unknown; attempt?: unknown };
    } catch { // A partial event after a crash cannot prove delivery.
      return undefined;
    }
  });
  const own = (marker: ReturnType<typeof sayRequestOf>): boolean => marker?.request === id && (bound === undefined || marker.continuation === bound.continuation);
  const marked = (event: (typeof events)[number]): boolean => event?.by === 'user' && typeof event.prompt === 'string' && own(sayRequestOf(event.say));
  if (bound?.journal !== true) {
    const sent = events.findIndex(marked);
    return sent >= 0 && events.slice(sent + 1).some((event) => typeof event?.message === 'object' && event.message !== null);
  }
  for (const [index, event] of events.entries()) {
    const attempt = marked(event) && typeof event!.attempt === 'string' ? event!.attempt : undefined;
    const messages = attempt === undefined ? [] : events.slice(index + 1).filter((later) => later?.attempt === attempt).map((later) => later!.message);
    if (messages.some(answered) || (messages.some(providerMessage) && (await readAttemptResult(jobDir, attempt!))?.implementer.disposition === 'parked')) {
      return true;
    }
  }
  return false;
}

export function answered(message: unknown): boolean {
  const sdk = typeof message === 'object' && message !== null ? message as { type?: unknown; error?: unknown; subtype?: unknown; is_error?: unknown } : undefined;
  return (sdk?.type === 'assistant' && sdk.error === undefined) || (sdk?.type === 'result' && sdk.subtype === 'success' && sdk.is_error === false);
}

export async function takeRequest(jobDir: string): Promise<{ id: string; request: RunnerRequest } | undefined> {
  for (const id of await queued(jobDir)) {
    const path = join(queueDir(jobDir), `${id}.json`);
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        continue;
      }
      throw error;
    }
    let request: RunnerRequest;
    try {
      request = parseRequest(text);
    } catch { // Invalid JSON gets a bad_request reply.
      await rm(path, { force: true });
      await writeReply(jobDir, id, { ok: false, error: { code: 'bad_request', message: 'The request file is not valid JSON.' } });
      continue;
    }
    if (request?.kind === 'say') {
      await rename(path, heldPath(jobDir, id));
    } else {
      await rm(path, { force: true });
    }
    return { id, request };
  }
  return undefined;
}

export async function heldSay(jobDir: string, id: string, retired = false): Promise<{ request_id: string; sha256: string; message: string; kind: 'say'; reopens?: Say['reopens'] } | undefined> {
  const bytes = await readFile(retired ? retiredPath(jobDir, id) : heldPath(jobDir, id)).catch(() => undefined);
  const request = bytes === undefined ? undefined : (() => {
    try {
      return parseRequest(bytes.toString('utf8'));
    } catch { // Invalid JSON cannot supply a held Say.
      return undefined;
    }
  })();
  return request?.kind !== 'say' ? undefined : { request_id: id, sha256: createHash('sha256').update(bytes!).digest('hex'), message: request.message, kind: request.kind, ...(request.reopens !== undefined ? { reopens: request.reopens } : {}) };
}

// Keep requests that a turn in this process may deliver off the visible queue.
export const handedSays = new Set<string>();
// An open continuation owes these requests and must be allowed to replay them.
export const owedSays = new Set<string>();

export const retireSay = (jobDir: string, id: string): Promise<void> => rename(heldPath(jobDir, id), retiredPath(jobDir, id)).catch((error: unknown) => {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
    throw error;
  }
});

export async function heldSays(jobDir: string): Promise<string[]> {
  return (await readdir(queueDir(jobDir)).catch(() => [] as string[])).filter((name) => name.startsWith('.say-') && name.endsWith('.json')).map((name) => name.slice('.say-'.length, -'.json'.length)).sort();
}

export const requeueSay = (jobDir: string, id: string): Promise<void> => rename(heldPath(jobDir, id), join(queueDir(jobDir), `${id}.json`)).catch((error: unknown) => {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
    throw error;
  }
});

export async function writeReply(jobDir: string, id: string, reply: RunnerReply): Promise<void> {
  await mkdir(repliesDir(jobDir), { recursive: true, mode: 0o700 });
  await writeFileAtomic(join(repliesDir(jobDir), `${id}.json`), Buffer.from(JSON.stringify(reply)));
}

async function takeReply(jobDir: string, id: string): Promise<RunnerReply | undefined> {
  const path = join(repliesDir(jobDir), `${id}.json`);
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
  await rm(path, { force: true });
  return JSON.parse(text) as RunnerReply;
}

const MAX_LAUNCHES = 3;

export class Runners {
  readonly #jobs: JobStore;
  readonly #launch: Launch;
  // Track children that have started but may not have acquired runner.pid yet.
  readonly #spawned = new Map<string, ChildProcess>();

  constructor(jobs: JobStore, launch: Launch = runnerLauncher()) {
    this.#jobs = jobs;
    this.#launch = launch;
  }

  owner(workspace: string, ticket: string): Promise<number | undefined> {
    return liveOwner(lockPath(this.#jobs.dir(workspace, ticket)));
  }

  async #running(workspace: string, ticket: string): Promise<boolean> {
    return childRunning(this.#spawned.get(`${workspace}/${ticket}`)) || (await this.owner(workspace, ticket)) !== undefined;
  }

  async #reap(dir: string): Promise<void> {
    const stale = await staleOwner(lockPath(dir));
    if (stale !== undefined) {
      // A reused PID cannot also be the ID of the old runner's process group.
      if (!isAlive(stale)) {
        await endGroups([stale]);
      }
      await rm(lockPath(dir), { force: true });
    }
  }

  // An advisory-only runner is settled for delivery even while its judgement runs.
  async settled(workspace: string, ticket: string, timeoutMs = 10_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    const dir = this.#jobs.dir(workspace, ticket);
    while (await this.#running(workspace, ticket)) {
      if (await advisoryOnly(advisoryPaths(dir), await this.owner(workspace, ticket))) {
        return true;
      }
      if (Date.now() > deadline) {
        return false;
      }
      await sleep(POLL_MS);
    }
    return !(await hasRequests(this.#jobs.dir(workspace, ticket)));
  }

  async ensure(workspace: string, ticket: string): Promise<boolean> {
    if (await this.#running(workspace, ticket)) {
      return false;
    }
    const dir = this.#jobs.dir(workspace, ticket);
    await this.#reap(dir);
    this.#spawned.set(`${workspace}/${ticket}`, this.#launch(workspace, ticket, join(dir, 'runner.log')));
    return true;
  }

  async queue(workspace: string, ticket: string, request: RunnerRequest): Promise<string> {
    const id = await enqueue(this.#jobs.dir(workspace, ticket), request);
    await this.ensure(workspace, ticket);
    return id;
  }

  // A timeout leaves the request able to run later.
  async reply(workspace: string, ticket: string, id: string): Promise<unknown> {
    const dir = this.#jobs.dir(workspace, ticket);
    const deadline = Date.now() + REPLY_TIMEOUT_MS;
    let launches = 1;
    const failed = (what: string): FactoryError =>
      new FactoryError('runner_failed', `The runner of ${workspace}/${ticket} ${what}; see runner.log in the job directory.`);
    for (;;) {
      const reply = await takeReply(dir, id);
      if (reply !== undefined) {
        if (reply.ok) {
          return reply.result;
        }
        throw new FactoryError(reply.error.code, reply.error.message);
      }
      if (!(await this.#running(workspace, ticket))) {
        if ((await queued(dir)).includes(id)) {
          if (launches >= MAX_LAUNCHES) {
            await rm(join(queueDir(dir), `${id}.json`), { force: true });
            throw failed(`ended ${launches} times without taking the request`);
          }
          launches += 1;
          await this.ensure(workspace, ticket);
        } else if ((await takeReply(dir, id)) === undefined) {
          throw failed('ended without answering');
        }
      }
      if (Date.now() > deadline) {
        throw new FactoryError('runner_timeout', `The runner of ${workspace}/${ticket} did not answer within ${REPLY_TIMEOUT_MS / 1000} s; the request may still run.`);
      }
      await sleep(POLL_MS);
    }
  }

  // Drop the queue first so a runner releasing the lock finds no work to pick up.
  async stop(workspace: string, ticket: string): Promise<void> {
    const key = `${workspace}/${ticket}`;
    const dir = this.#jobs.dir(workspace, ticket);
    await rm(queueDir(dir), { recursive: true, force: true });
    const child = this.#spawned.get(key);
    const pids = new Set<number>();
    const owner = await this.owner(workspace, ticket);
    if (owner !== undefined) {
      pids.add(owner);
    }
    if (childRunning(child) && child!.pid !== undefined) {
      pids.add(child!.pid);
    }
    // kill(0) also sees zombies. Use the child handle to detect its exit.
    const alive = (pid: number): boolean => (child?.pid === pid ? childRunning(child) : isAlive(pid));
    const ended = async (timeoutMs: number): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      while ([...pids].some(alive)) {
        if (Date.now() > deadline) {
          return false;
        }
        await sleep(POLL_MS);
      }
      return true;
    };
    signalAll([...pids], 'SIGTERM');
    if (!(await ended(STOP_TIMEOUT_MS))) {
      signalAll([...pids], 'SIGKILL');
      await ended(2_000);
    }
    // Signal the detached group to catch descendants that outlive the runner.
    await endGroups([...pids]);
    this.#spawned.delete(key);
    await this.#reap(dir);
    await rm(queueDir(dir), { recursive: true, force: true });
    await rm(repliesDir(dir), { recursive: true, force: true });
  }
}

export interface RunnerWork {
  // id is the queue ID and identifies the held file for a Say.
  apply(request: RunnerRequest, id?: string): Promise<unknown>;
  // Resume runs at most once per runner, after draining the initial queue.
  resume(): Promise<void>;
  // Recover after each lock acquisition, before taking requests.
  recover(): Promise<void>;
  // Reconcile interrupted continuations before applying the request.
  reconcile?(request?: RunnerRequest): Promise<void>;
  // Finalize continuations with complete evidence before releasing the lock, without replay.
  finalize?(): Promise<void>;
  // Check the continuation ID and request hash against the checkpoint. Undefined means unbound.
  // An invalid binding throws and leaves the Say held.
  sayBinding?(id: string): Promise<{ sha256: string; continuation: string } | undefined>;
  readonly idle: boolean;
  // True only when advice is the only work in progress.
  readonly advisory?: boolean;
  // Stop current work without applying its outcome.
  stop(): Promise<void>;
}

export interface RunOptions {
  // Drain pending notifications before releasing the lock.
  settle?: () => Promise<void>;
  pollMs?: number;
}

// Check the queue again after release to catch requests queued before sf serve saw us exit.
export async function runJob(jobDir: string, work: RunnerWork, options: RunOptions = {}): Promise<void> {
  const pollMs = options.pollMs ?? 100;
  const first = await tryLock(lockPath(jobDir));
  if ('owner' in first) {
    throw new FactoryError('runner_running', `The job already has a runner (pid ${first.owner}).`);
  }
  let held: typeof first.held | undefined = first.held;
  const folder = await JobFolder.of(jobDir);
  let fatal: string | undefined;
  let stopped: Promise<void> | undefined;
  let wake: (() => void) | undefined;
  const onSignal = (): void => {
    stopped ??= work.stop();
    wake?.();
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  const marker = new AdvisoryMarker(join(jobDir, ADVISORY_FILE));
  const handed = handedSays;
  const bindingOf = async (id: string): Promise<{ sha256: string; continuation: string } | undefined | 'failed'> => {
    try {
      return await work.sayBinding?.(id);
    } catch (error) {
      console.error(error);
      return 'failed';
    }
  };
  // Undefined means the binding check failed. Keep the Say held.
  const delivered = async (id: string): Promise<boolean | undefined> => {
    const binding = await bindingOf(id);
    return binding === 'failed' ? undefined : sayDelivered(jobDir, id, binding === undefined ? undefined : { ...binding, journal: true });
  };
  const retireDelivered = async (): Promise<void> => {
    for (const id of handed) {
      if ((await delivered(id)) === true) {
        await retireSay(jobDir, id);
        handed.delete(id);
      }
    }
  };
  try {
    let resumed = false;
    for (;;) {
      if (stopped === undefined) {
        // Continue after a recovery failure so queued callers can still get replies.
        await marker.beforeWork();
        await work.recover().catch((error: unknown) => console.error(error));
        for (const id of await heldSays(jobDir)) {
          const proved = await delivered(id);
          if (proved === true) {
            await retireSay(jobDir, id);
            handed.delete(id);
            owedSays.delete(id);
          } else if (proved === false && !handed.has(id) && !owedSays.has(id)) {
            await requeueSay(jobDir, id);
          }
        }
      }
      while (stopped === undefined) {
        // Clear the marker before taking a request so settlement cannot miss it while it runs.
        const next = (await hasRequests(jobDir)) ? await folder.check().then(() => marker.beforeWork()).then(() => takeRequest(jobDir)) : undefined;
        if (next !== undefined) {
          let reply: RunnerReply;
          try {
            await work.reconcile?.(next.request).catch((error: unknown) => console.error(error));
            reply = { ok: true, result: (await sayScope.run(next.id, () => work.apply(next.request, next.id))) ?? {} };
          } catch (error) {
            if (!(error instanceof FactoryError)) {
              console.error(error);
            }
            reply = { ok: false, error: error instanceof FactoryError ? { code: error.code, message: error.message } : internalError('The request failed inside the runner.') };
          }
          if (next.request.kind !== 'turn') {
            await writeReply(jobDir, next.id, reply);
          }
          // Without delivery proof, a refusal retires a Say only if no continuation owes it
          // and the journal check confirms it has no binding.
          const say = next.request.kind === 'say';
          const free = say && !reply.ok && !owedSays.has(next.id) && (await bindingOf(next.id)) === undefined;
          if (say && (free || (await delivered(next.id)) === true)) {
            await retireSay(jobDir, next.id);
          } else if (say && reply.ok) {
            handed.add(next.id);
          }
          continue;
        }
        if (!resumed) {
          await marker.beforeWork();
          resumed = true;
          await work.resume();
          continue;
        }
        if (work.idle) {
          break;
        }
        // Publish replies and retire delivered Says before marking advisory.
        // Settlement could miss a request before its reply exists, and a held Say counts as work.
        await (work.advisory !== true ? marker.beforeWork() : marker.isSet ? undefined : retireDelivered().then(() => marker.set()));
        await new Promise<void>((resolve) => {
          wake = resolve;
          setTimeout(resolve, pollMs);
        });
        wake = undefined;
      }
      // Check the folder and clear the marker before normal shutdown work.
      await folder.check().then(() => marker.beforeWork());
      if (stopped !== undefined) {
        await stopped;
        break;
      }
      await retireDelivered();
      await work.finalize?.().catch((error: unknown) => console.error(error));
      await options.settle?.();
      await held.release();
      held = undefined;
      // Recheck after release because sf serve queues before checking for a live runner.
      if (!(await hasRequests(jobDir))) {
        break;
      }
      await folder.check();
      const again = await tryLock(lockPath(jobDir));
      if ('owner' in again) {
        break;
      }
      held = again.held;
    }
  } catch (error) {
    // Stop and drain work before settling or releasing a failed runner.
    fatal = error instanceof FactoryError ? error.code : 'error';
    await (stopped ??= work.stop()).catch((stopError: unknown) => console.error(stopError));
    throw error;
  } finally {
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
    // Retry removal after draining work. If it fails again, leave the lock for recovery.
    // Skip marker cleanup if the folder check detected replacement.
    if (fatal !== RUNNER_REPLACED && !(await marker.clear())) {
      await (stopped ??= work.stop()).catch((error: unknown) => console.error(error));
      throw markerStuck();
    }
    await options.settle?.();
    await held?.release();
  }
}

export interface FollowOptions {
  // While a job is preparing its MR, report new events for its current iteration once per scan.
  onPreparationEvent?: (workspace: string, ticket: string) => void;
  // Reports a change of the confirmation view, or of the steps of a job in running_step, when there
  // is no state listener call for the job.
  onCheckpoint?: (workspace: string, ticket: string) => void;
  watch?: boolean;
}

// Watch for job, checkpoint and preparation updates. Poll as well to catch evidence changes.
// State and checkpoint listeners use the first scan as their baseline.
// A state write appends an event after job.json, so watching both catches the completed write.
export function followJobs(jobs: JobStore, listener: (job: Job, from: JobState | null) => void, intervalMs = 1_000, options: FollowOptions = {}): { close(): void } {
  const seen = new Map<string, { text: string; state: JobState }>();
  const views = new Map<string, { stamp: string; view: string; inputs: string[]; steps: string | undefined }>();
  const logs = new PreparationLogs();
  let first = true;
  let busy = false;
  let again = false;
  let closed = false;
  const look = async (): Promise<void> => {
    const preparing = new Set<string>();
    for (const job of await jobs.list()) {
      const key = `${job.workspace}/${job.ticket}`;
      if (job.state === 'preparing_mr' && options.onPreparationEvent !== undefined) {
        preparing.add(key);
        if (await logs.appended(jobs.eventsPath(job.workspace, job.ticket), key, job.iteration)) {
          options.onPreparationEvent(job.workspace, job.ticket);
        }
      }
      const text = JSON.stringify(job);
      const before = seen.get(key);
      // Corrections can change confirmation views on finished jobs too.
      const kept = views.get(key);
      const stamp = options.onCheckpoint === undefined ? undefined : await confirmationStamp(jobs.dir(job.workspace, job.ticket), kept?.inputs ?? []);
      const fresh = kept?.stamp === stamp && before?.text === text;
      const read = stamp === undefined || fresh ? undefined
        : await readConfirmation(jobs, job).then(({ view, inputs }) => ({ view: JSON.stringify(view), inputs }), () => undefined);
      const steps = fresh ? kept?.steps : stamp !== undefined && job.state === 'running_step' ? JSON.stringify(await readOwnSteps(jobs, job)) : undefined;
      const viewChanged = kept !== undefined && (kept.steps !== steps || (read !== undefined && kept.view !== read.view));
      if (read !== undefined) {
        // Stamp evidence files before reading so the next scan can detect a change during the read.
        // Read again on the next scan if we discovered evidence files that were not stamped.
        const same = JSON.stringify(read.inputs) === JSON.stringify(kept?.inputs ?? []);
        views.set(key, { stamp: same ? stamp! : '', view: read.view, inputs: read.inputs, steps });
      } else if (stamp !== undefined && !fresh) {
        // Retry failed reads and keep the last view as the baseline. Use null if no view was read.
        views.set(key, { ...(kept ?? { view: JSON.stringify(null), inputs: [] }), steps, stamp: '' });
      }
      if (before?.text === text) {
        if (viewChanged && !first) {
          options.onCheckpoint!(job.workspace, job.ticket);
        }
        continue;
      }
      seen.set(key, { text, state: job.state });
      if (!first) {
        listener(job, before?.state ?? null);
      }
    }
    logs.keep(preparing);
    first = false;
  };
  const tick = (): void => {
    if (closed) {
      return;
    }
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    // Retry failed scans on the next tick.
    look().catch(() => undefined).finally(() => {
      setTimeout(() => {
        busy = false;
        if (again) {
          again = false;
          tick();
        }
      }, 100).unref();
    });
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  let watcher: FSWatcher | undefined;
  try {
    mkdirSync(jobs.root, { recursive: true, mode: 0o700 });
    watcher = options.watch === false ? undefined : watch(jobs.root, { recursive: true }, (_event, name) => {
      if (name === null || ['job.json', 'events.jsonl', CHECKPOINT_FILE].includes(basename(name))) {
        tick();
      }
    });
    watcher?.on('error', () => watcher?.close());
    watcher?.unref();
  } catch { // If fs.watch fails to start, polling still follows the jobs.
  }
  tick();
  return {
    close: () => {
      closed = true;
      clearInterval(timer);
      watcher?.close();
    },
  };
}
