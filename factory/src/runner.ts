// The job's runner: `sf run <workspace> <ticket>`, one detached process per job that runs
// the job's Implementer turns, its reviews and its gate and writes its state, so a restart of
// sf serve leaves a working job alone. One runner per job, guarded by runner.pid in the job
// directory (src/pid-lock.ts). sf serve talks to it only through files: each request is a JSON
// file in queue/ (taken oldest first), the runner's answer to it a file of the same name in
// replies/ (none for Start's initial turn, which nobody waits for); abort, pause, restart and reset
// stop it with SIGTERM. A runner that runs nothing but advisory work counts as settled for sf serve's
// delivery and is left running (the advisory marker's protocol: src/runner-advisory.ts). The runner
// exits when nothing is left to run: the job waits for a person or has ended. Its output goes to
// runner.log in the job directory.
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

// What sf serve asks of a job's runner. turn: the first turn of a started job (its prompt, and the
// image blocks that go with it), sent without a reply being awaited; the others are the user's and the
// reviewers' requests. say's reopens: the risk the arbiter accepted that the message reopens, with the user's note (ReviewsPart.settle).
export type RunnerRequest =
  | { kind: 'turn'; prompt: string; images?: ImageRef[] }
  | { kind: 'say'; message: string; reopens?: { id: string; note: string } }
  // The user's quick fix (sf quickfix): one turn, then MR preparation without a review round
  // while its change stays small (src/quick-fix.ts).
  | { kind: 'quick_fix'; message: string }
  | { kind: 'fix'; content: string }
  | { kind: 'clean'; sensitive: string[] }
  | { kind: 'review' }
  | { kind: 'accept' }
  // The user's settlement of a ledger entry, or of a stop's offered findings in one batch
  // (src/stop-findings.ts).
  | { kind: 'settle'; id: string; decision: Decision; note: string }
  | ({ kind: 'settle' } & import('./stop-findings.js').StopBatch)
  // The user's Simplify on the offer of the simplification pass.
  | { kind: 'simplify' }
  // The user's Resume of a paused job, with the message for the Implementer ('' for none).
  | { kind: 'resume'; message: string }
  // The user's Retry of a transient MR preparation failure: MR preparation runs again,
  // without a new review.
  | { kind: 'retry' }
  // The pass of merged jobs (and Merged — archive): the move of a part onto its base once the
  // ticket it builds on is merged (MrPart.moveInRunner).
  | { kind: 'move' }
  // The run queue's reset of a workflow job parked on a usage limit (ControlPart.limitReset):
  // parkedAt its paused.at; resume: the queue's policy resumes it (else the reset is only marked).
  | { kind: 'limit_reset'; parkedAt: string; resume: boolean }
  // The user's answer to a workflow decision request (sf decision resolve): the request, the head the
  // user saw (null for none), the action, its payload and the reason (redacted when kept); actor is set
  // by sf serve, never taken from the command line.
  | { kind: 'resolve_decision'; request: string; head: string | null; action: string; payload: unknown; reason: string; actor: 'user' }
  // The user's Yes or No to a frozen decision batch (sf decide, the dashboard's answer): its ID; actor
  // set by sf serve, as above.
  | { kind: 'confirm_decision_batch'; batch: string; answer: BatchAnswer; actor: 'user' }
  // sf serve's automatic landing only (src/execution/auto-land.ts), never a user's command: the
  // recovery of a pushed job whose merge check failed twice or conflicted, with the landing's id and
  // the Fix's text (src/execution/auto-land-recovery.ts).
  | { kind: 'recover_landing'; landing_id: string; fix: string };

export type RunnerReply = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } };

// How long sf serve waits for the runner's reply to a request; how long a stopped runner has to end
// before it is killed.
const REPLY_TIMEOUT_MS = 120_000;
const STOP_TIMEOUT_MS = 15_000;

// The job's runner lock: the pid (and start time) of its runner.
export function lockPath(jobDir: string): string {
  return join(jobDir, 'runner.pid');
}

// sf serve's requests to the job's runner, and the runner's replies.
const queueDir = (jobDir: string): string => join(jobDir, 'queue');
const repliesDir = (jobDir: string): string => join(jobDir, 'replies');

let sequence = 0;

// Queues a request and returns its id; the names sort in the order the requests were queued. The
// job directory must exist (job_not_found otherwise: a reset may have archived it).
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

// The ids of the queued requests, oldest first (the temp files of a write in progress start with
// a dot and are skipped).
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
// Whether a request is a message of the user's to the Implementer: a Say or a quick fix, held alike.
const carriesMessage = (request: RunnerRequest | undefined): request is Extract<RunnerRequest, { kind: 'say' | 'quick_fix' }> => request?.kind === 'say' || request?.kind === 'quick_fix';

// Whether a request waits in the job's queue.
export async function hasRequests(jobDir: string): Promise<boolean> {
  return (await queued(jobDir)).length > 0;
}

// The paths the advisory marker's protocol reads (src/runner-advisory.ts).
export const advisoryPaths = (jobDir: string): { marker: string; queue: string; replies: string } => ({ marker: join(jobDir, ADVISORY_FILE), queue: queueDir(jobDir), replies: repliesDir(jobDir) });

// A Say (here and below: a quick fix too) taken off the queue is held, its file kept as enqueue wrote
// it (mode 0600) under a name the queue skips (.say-<id>.json), so it is taken once and a workflow continuation can bind its bytes
// (heldSay). It is retired (retireSay) once refused, or once its message reached the Implementer
// (sayDelivered), its bytes kept under a name nothing takes (.said-<id>.json): the durable proof of
// the message a continuation bound. A held Say an earlier runner left undelivered is put back on the
// queue (requeueSay), as is a workflow continuation's whose delivery is not proved.
const heldPath = (jobDir: string, id: string): string => join(queueDir(jobDir), `.say-${id}.json`);
const retiredPath = (jobDir: string, id: string): string => join(queueDir(jobDir), `.said-${id}.json`);

// The held Say the runner is applying (runJob, or a continuation's replay of it): its queue ID, which
// the prompt that hands its message on is recorded with (sayMarker).
export const sayScope = new AsyncLocalStorage<string>();

// A Say's delivery evidence, recorded by the session with the prompt that carries its message (the
// prompt record's say, written as the turn starts): its request's ID and, sent by a workflow
// continuation (its classic handler, continueOnFirstChange), that continuation's ID. sayRequestOf reads both back; undefined: no such marker.
export const sayMarker = (requestId: string, continuation: string | undefined): string =>
  `say: ${requestId}${continuation === undefined ? '' : ` continuation: ${continuation}`}`;
export const sayRequestOf = (marker: unknown): { request: string; continuation?: string } | undefined =>
  (typeof marker === 'string' ? /^say: (?<request>\S+)(?: continuation: (?<continuation>\S+))?$/.exec(marker)?.groups as { request: string; continuation?: string } | undefined : undefined);

// Whether a Say reached the Implementer, by its own evidence alone, never its text: a prompt of the
// user's (events.jsonl's prompt record with by user) recorded with its marker (sayMarker: its request's
// ID; bound, a continuation's: that continuation's ID too, and the request's bytes, held or retired,
// still those it bound), and after it a message of the session (an SDK message record: the turn ran).
// A request neither held nor retired proves nothing. journal: a journaled continuation's Say
// (src/execution/continuation-journal.ts) is proved only by an answer of the same attempt as its
// marked prompt (both records' attempt, StartedTurn.attempt): an SDK assistant message without error,
// or a result of subtype success that is no error; an initialization, a tool result, an error, an
// unrelated attempt's or a follow-up attempt's message proves nothing. One more proof: that attempt
// parked, by its own record (readAttemptResult), after any message of the provider on the prompt
// (providerMessage): the session keeps the message, and Resume goes on in it.
export async function sayDelivered(jobDir: string, id: string, bound?: { sha256: string; continuation: string; journal?: boolean }): Promise<boolean> {
  const held = (await heldSay(jobDir, id)) ?? (await heldSay(jobDir, id, true));
  if (held === undefined || (bound !== undefined && held.sha256 !== bound.sha256)) {
    return false;
  }
  const events = (await readFile(join(jobDir, 'events.jsonl'), 'utf8').catch(() => '')).split('\n').map((line) => {
    try {
      return JSON.parse(line) as { by?: unknown; prompt?: unknown; say?: unknown; message?: unknown; attempt?: unknown };
    } catch { // a line cut off by a crash proves nothing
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

// An SDK message that answers a turn: an assistant message without error, or a successful result.
export function answered(message: unknown): boolean {
  const sdk = typeof message === 'object' && message !== null ? message as { type?: unknown; error?: unknown; subtype?: unknown; is_error?: unknown } : undefined;
  return (sdk?.type === 'assistant' && sdk.error === undefined) || (sdk?.type === 'result' && sdk.subtype === 'success' && sdk.is_error === false);
}

// Takes the oldest request off the queue (carriesMessage: held; any other: removed); an unreadable one is
// answered with an error and skipped.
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
      request = JSON.parse(text) as RunnerRequest;
    } catch { // not JSON: answered with bad_request
      await rm(path, { force: true });
      await writeReply(jobDir, id, { ok: false, error: { code: 'bad_request', message: 'The request file is not valid JSON.' } });
      continue;
    }
    if (carriesMessage(request)) {
      await rename(path, heldPath(jobDir, id));
    } else {
      await rm(path, { force: true });
    }
    return { id, request };
  }
  return undefined;
}

// A held Say's (a quick fix's too: kind) ID, the SHA-256 of its bytes, its message and, when it has one, its
// reopens (retired: a retired one's); undefined when it is not held (retired).
export async function heldSay(jobDir: string, id: string, retired = false): Promise<{ request_id: string; sha256: string; message: string; kind: 'say' | 'quick_fix'; reopens?: { id: string; note: string } } | undefined> {
  const bytes = await readFile(retired ? retiredPath(jobDir, id) : heldPath(jobDir, id)).catch(() => undefined);
  const request = bytes === undefined ? undefined : (() => {
    try {
      return JSON.parse(bytes.toString('utf8')) as RunnerRequest;
    } catch { // a held file that is not JSON holds no Say
      return undefined;
    }
  })();
  return !carriesMessage(request) ? undefined : { request_id: id, sha256: createHash('sha256').update(bytes!).digest('hex'), message: request.message, kind: request.kind, ...(request.kind === 'say' && request.reopens !== undefined ? { reopens: request.reopens } : {}) };
}

// The held Says of this process, shared by runJob and the workflow's continuations
// (src/execution/workflow-continuations.ts): handed, those handed to the classic Say whose
// message has not been seen delivered (their turn may still start here: never put back on the queue);
// owed, those an open continuation still owes after its handler failed or its turn ended at an agent's
// hold (kept held, not retired with a refusal: a pickup off the hold replays the continuation).
export const handedSays = new Set<string>();
export const owedSays = new Set<string>();

// A held Say retired (once its reply is written, or its continuation carried it out): its bytes kept
// as the proof of what was delivered (.said-<id>.json).
export const retireSay = (jobDir: string, id: string): Promise<void> => rename(heldPath(jobDir, id), retiredPath(jobDir, id)).catch((error: unknown) => {
  // A Say already retired (or never held) has nothing more to retire.
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
    throw error;
  }
});

// The IDs of the held Says.
export async function heldSays(jobDir: string): Promise<string[]> {
  return (await readdir(queueDir(jobDir)).catch(() => [] as string[])).filter((name) => name.startsWith('.say-') && name.endsWith('.json')).map((name) => name.slice('.say-'.length, -'.json'.length)).sort();
}

// A held Say put back on the queue under its own ID, taken again by the next runner loop.
export const requeueSay = (jobDir: string, id: string): Promise<void> => rename(heldPath(jobDir, id), join(queueDir(jobDir), `${id}.json`)).catch((error: unknown) => {
  // A held Say already gone (retired, or put back by another pickup) has nothing to put back.
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
    throw error;
  }
});

// The runner's answer to the request id.
export async function writeReply(jobDir: string, id: string, reply: RunnerReply): Promise<void> {
  await mkdir(repliesDir(jobDir), { recursive: true, mode: 0o700 });
  await writeFileAtomic(join(repliesDir(jobDir), `${id}.json`), Buffer.from(JSON.stringify(reply)));
}

// The reply to a request, removed once read; undefined while there is none.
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

// How often sf serve starts a runner again for one request that no runner took.
const MAX_LAUNCHES = 3;

// sf serve's side of the runners: starts one when a job needs it, queues requests for it and waits
// for the replies, and stops it.
export class Runners {
  readonly #jobs: JobStore;
  readonly #launch: Launch;
  // The runner this process started last for each job, by "<workspace>/<ticket>"; it may not hold
  // the lock yet.
  readonly #spawned = new Map<string, ChildProcess>();

  constructor(jobs: JobStore, launch: Launch = runnerLauncher()) {
    this.#jobs = jobs;
    this.#launch = launch;
  }

  // The pid of the job's live runner, the one holding the lock.
  owner(workspace: string, ticket: string): Promise<number | undefined> {
    return liveOwner(lockPath(this.#jobs.dir(workspace, ticket)));
  }

  async #running(workspace: string, ticket: string): Promise<boolean> {
    return childRunning(this.#spawned.get(`${workspace}/${ticket}`)) || (await this.owner(workspace, ticket)) !== undefined;
  }

  // A runner that ended without releasing its lock (killed, crashed): what it started and left
  // behind (its process group: Claude Code, Codex) ends, and the lock goes.
  async #reap(dir: string): Promise<void> {
    const stale = await staleOwner(lockPath(dir));
    if (stale !== undefined) {
      // A pid now in use again names another process; the kernel does not hand out a pid still used
      // as a group id, so its group is not the runner's.
      if (!isAlive(stale)) {
        await endGroups([stale]);
      }
      await rm(lockPath(dir), { force: true });
    }
  }

  // Whether the job is left to sf serve: its runner, if one runs, has ended within timeoutMs (a
  // runner exits once the job waits for a person) and no request waits for one. A runner that runs
  // nothing but advisory work (a screenshot judgement: advisoryOnly) counts as settled at once and is
  // left running, its advice free to come later: advice never holds the job.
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

  // Starts a runner for the job unless one runs or is starting; true when it started one.
  async ensure(workspace: string, ticket: string): Promise<boolean> {
    if (await this.#running(workspace, ticket)) {
      return false;
    }
    const dir = this.#jobs.dir(workspace, ticket);
    await this.#reap(dir);
    this.#spawned.set(`${workspace}/${ticket}`, this.#launch(workspace, ticket, join(dir, 'runner.log')));
    return true;
  }

  // Queues a request for the job's runner and starts one when none runs; returns the request's id.
  async queue(workspace: string, ticket: string, request: RunnerRequest): Promise<string> {
    const id = await enqueue(this.#jobs.dir(workspace, ticket), request);
    await this.ensure(workspace, ticket);
    return id;
  }

  // The runner's reply to a queued request: its result, or its refusal thrown. A request that no
  // runner takes after MAX_LAUNCHES starts, or that a runner took and ended without answering, is
  // runner_failed; no reply within REPLY_TIMEOUT_MS is runner_timeout.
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
          // The runner ended before it took the request (it had found nothing else to do, or failed).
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

  // Stops the job's runner (SIGTERM; SIGKILL after STOP_TIMEOUT_MS) and drops the requests it did
  // not take: first, so a runner letting go of the job finds none to take it again for. Resolves
  // once it and its process group have ended.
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
    // Our own child is alive until it has exited (a zombie still answers kill 0).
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
    // The runner leads its own process group (detached): what it started and left behind (Claude
    // Code within the SDK's grace period after the turn was aborted, Codex) ends with the group.
    await endGroups([...pids]);
    this.#spawned.delete(key);
    await this.#reap(dir);
    await rm(queueDir(dir), { recursive: true, force: true });
    await rm(repliesDir(dir), { recursive: true, force: true });
  }
}

// What the runner drives: the Execution of one job in runner mode.
export interface RunnerWork {
  // Applies one request (id: its queue ID, a held Say's); its result or refusal is the reply.
  apply(request: RunnerRequest, id?: string): Promise<unknown>;
  // Picks up what the job was doing when its last runner ended (a review or gate to run).
  resume(): Promise<void>;
  // The workflow's recovery of the job (src/execution/workflow-dispatch.ts), after each lock the
  // runner takes and before it takes a request; nothing for a classic job.
  recover(): Promise<void>;
  // The workflow's stock command continuations a cut left unreconciled, reconciled (the pickup's
  // first step) before each request is applied (request: that one); absent or nothing for a classic job.
  reconcile?(request?: RunnerRequest): Promise<void>;
  // The journaled continuations that left their stop and whose effects all have their proof now,
  // finalized (no handler run again), before the runner lets go; absent or nothing for a classic job.
  finalize?(): Promise<void>;
  // The journaled workflow continuation a held Say is bound to, validated against the job's checkpoint
  // (its key and the SHA-256 of the request's bytes it saved): its delivery is then proved by the
  // journal's stricter evidence (sayDelivered's journal); undefined for a legacy or unbound Say; a
  // check that fails throws, and the Say stays held. Absent: none is bound.
  sayBinding?(id: string): Promise<{ sha256: string; continuation: string } | undefined>;
  // Nothing runs: no turn, no review or gate, no state change in progress.
  readonly idle: boolean;
  // Nothing runs but advisory work (a screenshot judgement): sf serve counts such a runner as settled
  // for delivery and leaves it running (Runners.settled). Absent: never.
  readonly advisory?: boolean;
  // Ends the turn, the review and the gate without applying their outcome.
  stop(): Promise<void>;
}

export interface RunOptions {
  // Awaited before the runner releases the job: the notifications sent so far.
  settle?: () => Promise<void>;
  pollMs?: number;
}

// The runner's loop: takes the lock (runner_running when another runner holds it), recovers the
// workflow (work.recover; a failure is logged and the loop goes on) after each lock it takes,
// before any request, applies the queued
// requests in order, resumes the job, and returns when nothing runs and nothing is queued.
// A request queued while it releases the lock is taken by taking the lock again. SIGTERM (and
// SIGINT) stop the work and end the loop without applying any outcome.
export async function runJob(jobDir: string, work: RunnerWork, options: RunOptions = {}): Promise<void> {
  const pollMs = options.pollMs ?? 100;
  const first = await tryLock(lockPath(jobDir));
  if ('owner' in first) {
    throw new FactoryError('runner_running', `The job already has a runner (pid ${first.owner}).`);
  }
  let held: typeof first.held | undefined = first.held;
  const folder = await JobFolder.of(jobDir); // the folder it took the lock in: another run's once replaced (src/runner-advisory.ts)
  let fatal: string | undefined;
  let stopped: Promise<void> | undefined;
  let wake: (() => void) | undefined;
  const onSignal = (): void => {
    stopped ??= work.stop();
    wake?.();
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  // The advisory marker (src/runner-advisory.ts): cleared before any active work, set only while advice alone runs.
  const marker = new AdvisoryMarker(join(jobDir, ADVISORY_FILE));
  // The Says handed on in this process whose message has not been seen delivered yet (shared with the
  // continuations' pickup and replay).
  const handed = handedSays;
  // A held Say's journal binding (work.sayBinding): 'failed' when its check failed (the Say stays held).
  const bindingOf = async (id: string): Promise<{ sha256: string; continuation: string } | undefined | 'failed'> => {
    try {
      return await work.sayBinding?.(id);
    } catch (error) {
      console.error(error);
      return 'failed';
    }
  };
  // Whether a held Say's message reached the Implementer, by its journal binding's evidence when it has
  // one; undefined when that binding's check failed: the Say stays held.
  const delivered = async (id: string): Promise<boolean | undefined> => {
    const binding = await bindingOf(id);
    return binding === 'failed' ? undefined : sayDelivered(jobDir, id, binding === undefined ? undefined : { ...binding, journal: true });
  };
  // The Says this runner handed on whose message has been delivered meanwhile, retired (before it lets go, and before it
  // sets its advisory marker: a held Say is work to sf serve).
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
        // A recovery that fails is logged with its own reason and the loop goes on: the queued
        // requests are answered all the same (the work stops the job itself when it can). Like all
        // active work, only with the advisory marker proved cleared.
        await marker.beforeWork();
        await work.recover().catch((error: unknown) => console.error(error));
        // The held Says: one delivered is retired; one handed on in this process (a pickup's replay
        // among them) stays while its turn may still start, as does one an open continuation owes
        // (its pickup replays it); one an earlier runner left undelivered goes back on the queue,
        // taken once more.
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
        // The queue checked, the marker cleared, then the request taken off the queue.
        const next = (await hasRequests(jobDir)) ? await folder.check().then(() => marker.beforeWork()).then(() => takeRequest(jobDir)) : undefined;
        if (next !== undefined) {
          let reply: RunnerReply;
          try {
            // A continuation a cut left (in this runner too) is reconciled before the request is judged.
            await work.reconcile?.(next.request).catch((error: unknown) => console.error(error));
            reply = { ok: true, result: (await sayScope.run(next.id, () => work.apply(next.request, next.id))) ?? {} };
          } catch (error) {
            if (!(error instanceof FactoryError)) {
              console.error(error);
            }
            reply = { ok: false, error: error instanceof FactoryError ? { code: error.code, message: error.message } : internalError('The request failed inside the runner.') };
          }
          // Start's initial turn has nobody waiting for its reply (the outcome is the job's state): none is left behind.
          if (next.request.kind !== 'turn') {
            await writeReply(jobDir, next.id, reply);
          }
          // A refused Say delivered nothing: retired, unless an open continuation still owes it or a
          // journal binds it (or that check fails: held); an accepted one stays held until its message
          // reached the Implementer (sayDelivered).
          const say = carriesMessage(next.request);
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
        // The marker set (a fresh nonce) while advice alone runs, after every reply was published and the
        // delivered Says retired (a held one is work to sf serve); cleared otherwise.
        await (work.advisory !== true ? marker.beforeWork() : marker.isSet ? undefined : retireDelivered().then(() => marker.set()));
        await new Promise<void>((resolve) => {
          wake = resolve;
          setTimeout(resolve, pollMs);
        });
        wake = undefined;
      }
      // No finalize, settle or release while the marker may be in force, nor in another run's folder.
      await folder.check().then(() => marker.beforeWork());
      if (stopped !== undefined) {
        await stopped;
        break;
      }
      await retireDelivered();
      // The journaled continuations whose last proof came after their handler ended (a turn's keyed
      // prompt; a pinned run has no gate to settle them) finalized before the runner lets go; nothing replayed.
      await work.finalize?.().catch((error: unknown) => console.error(error));
      await options.settle?.();
      await held.release();
      held = undefined;
      // sf serve queues first and looks for a runner second: a request it queued after this runner
      // last looked is seen here.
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
    // Every exceptional end (its marker stuck, its folder another run's, a queue or reply it could not read or write): its work
    // stopped and drained as at a shutdown (a judgement's copies and scratch removed) before the error, whatever the clearance below proves.
    fatal = error instanceof FactoryError ? error.code : 'error';
    await (stopped ??= work.stop()).catch((stopError: unknown) => console.error(stopError));
    throw error;
  } finally {
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
    // A marker that cannot be cleared: no settle and no release (MARKER_STUCK, its lock left to its dead pid); another run's
    // folder: its marker never touched (this runner's went with its own folder).
    if (fatal !== RUNNER_REPLACED && !(await marker.clear())) {
      await (stopped ??= work.stop()).catch((error: unknown) => console.error(error));
      throw markerStuck();
    }
    await options.settle?.();
    await held?.release();
  }
}

// What followJobs tells besides the state changes: onPreparationEvent, once per look for a job in
// MR preparation whose events.jsonl got a complete line of PREPARATION_EVENTS (src/preparation-log.ts)
// of its current iteration since the last look; onCheckpoint, once per look for a job whose
// job.json did not change but whose confirmation view (src/workflow-confirmation.ts, read from its
// workflow.checkpoint.json) did since the last look; watch: whether fs.watch starts looks too
// (default: true; false: the interval alone).
export interface FollowOptions {
  onPreparationEvent?: (workspace: string, ticket: string) => void;
  onCheckpoint?: (workspace: string, ticket: string) => void;
  watch?: boolean;
}

// sf serve's view of the state the runners write: the jobs whose job.json changed since the last
// look go to the listener with their previous state; for each job in MR preparation, its log is read
// on from where the last look left it (src/preparation-log.ts: also when its job.json did not change),
// and a run's event there goes to options.onPreparationEvent once per look; a job that left MR
// preparation or the list loses its offset. With options.onCheckpoint, each job's (a finished one's too)
// confirmation view (src/workflow-confirmation.ts's readConfirmation: read again only when its job.json,
// its checkpoint file or an evidence file the last read named changed (confirmationStamp), or
// that read failed) is compared with the last look's, serialized: a change of it alone (job.json the
// same) goes there, a job.json change goes to the listener only (it refreshes the job anyway), and a
// view that cannot be read is skipped for that look and read again at the next, the job's other news
// unaffected (a job whose view was never read compared as null, as the dashboard shows it then); an
// evidence file's change is seen by the interval's look. A look follows each change under the
// jobs directory to a job.json, an events.jsonl or a workflow.checkpoint.json (fs.watch, unless
// options.watch is false; every state change appends its line to events.jsonl after job.json is
// written, so the look after it sees the new state), at most every 100 ms, and runs every interval
// regardless.
export function followJobs(jobs: JobStore, listener: (job: Job, from: JobState | null) => void, intervalMs = 1_000, options: FollowOptions = {}): { close(): void } {
  const seen = new Map<string, { text: string; state: JobState }>();
  const views = new Map<string, { stamp: string; view: string; inputs: string[] }>();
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
      // A finished job's too (a correction recorded on it afterwards adds a manual follow-up). The view
      // is read again only when job.json, its checkpoint file or an input the last read named
      // (confirmationStamp) changed since the last look, or that read failed.
      const kept = views.get(key);
      const stamp = options.onCheckpoint === undefined ? undefined : await confirmationStamp(jobs.dir(job.workspace, job.ticket), kept?.inputs ?? []);
      const fresh = kept?.stamp === stamp && before?.text === text;
      const read = stamp === undefined || fresh ? undefined
        : await readConfirmation(jobs, job).then(({ view, inputs }) => ({ view: JSON.stringify(view), inputs }), () => undefined);
      const viewChanged = read !== undefined && kept !== undefined && kept.view !== read.view;
      if (read !== undefined) {
        // Stamped before the read, so a change during it is read again; inputs new to this read are
        // stamped only by the next look (read again then).
        const same = JSON.stringify(read.inputs) === JSON.stringify(kept?.inputs ?? []);
        views.set(key, { stamp: same ? stamp! : '', view: read.view, inputs: read.inputs });
      } else if (stamp !== undefined && !fresh) {
        // A failed read: read again at the next look, the last view kept for the comparison (none read
        // yet: null, the dashboard's view of it, so the first view read later is news).
        views.set(key, { ...(kept ?? { view: JSON.stringify(null), inputs: [] }), stamp: '' });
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
    // An unreadable job.json is shown by the dashboard itself; the next look tries again.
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
  } catch { // no fs.watch here: the interval alone follows the jobs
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
