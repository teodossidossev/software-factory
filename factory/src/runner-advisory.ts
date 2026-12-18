// The advisory marker: the protocol between a job's runner (runJob, src/runner.ts) and sf serve's
// settlement before a delivery (Runners.settled), so that delivery never waits for advice (a
// screenshot judgement, src/execution/screenshot-judgement.ts) and never runs beside active work.
//
// Invariant: a request that is queued, being applied, or answered and not yet collected is never
// seen as advisory-only, and a runner that cannot prove its marker is cleared does no active work.
//
// - The marker (ADVISORY_FILE in the job's folder) holds the runner's pid and a nonce, fresh each
//   time it is set. A marker whose modification time is the epoch is revoked: never in force.
// - The runner sets it only while nothing but advisory work runs (RunnerWork.advisory), so only
//   after the reply of the last request it applied is published, and only once the Says it handed
//   on and saw delivered are retired. A write that fails leaves the marker unknown; the next set
//   clears it first and writes a fresh nonce.
// - Make before break: before any active work (its recovery after it takes the job's lock, a
//   request taken off the queue, the pickup's resume, and at the loop's end its finalize, its settle
//   and the lock's release) the runner clears the marker: it revokes it (touching only the file, not
//   the folder) and removes it. A removal that fails is tried again (MARKER_TRIES); one that still
//   fails ends the runner with an error (MARKER_STUCK), its work stopped and drained first, without
//   settle and with its lock kept: the revoked marker stays void, it dies with the pid, and the next
//   pickup recovers.
// - The job's folder is the runner's own only while it is the folder the runner started in (its
//   identity, JobFolder): one archived and claimed again (a new run of the ticket, which Start does
//   only after it stopped the old runner) is another run's. The runner then takes none of its
//   requests and never takes its lock: it ends (RUNNER_REPLACED), its work stopped and drained,
//   touching neither that folder's marker nor its lock.
// - A reply is written only for a request somebody waits for: none for Start's initial turn, which
//   nobody collects; every other reply counts as work until sf serve collects it from replies/.
// - advisoryOnly reads the marker, the queue, replies/ and the marker again: the runner is advisory
//   only when both marker reads show the same nonce of the live owner, unrevoked, and the queue (its
//   visible requests and its held Says) and replies/ were empty in between. A request taken,
//   answered and the marker set again during one check shows another nonce.
import { lstat, readdir, readFile, rm, stat, utimes } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';

// The marker's name in the job's folder, and how often a removal is tried before the runner ends.
export const ADVISORY_FILE = 'runner-advisory';
export const MARKER_TRIES = 3;
// The error a runner ends with when its marker cannot be cleared.
export const MARKER_STUCK = 'runner_marker_stuck';
export const markerStuck = (): FactoryError => new FactoryError(MARKER_STUCK, 'The runner could not remove its advisory marker; it ends so that the marker dies with it.');
// The error a runner ends with when its job's folder is another run's now.
export const RUNNER_REPLACED = 'runner_replaced';

// The job's folder as the runner found it when it started (its inode): replaced() tells whether the
// path now names another folder (archived and claimed again) or none.
export class JobFolder {
  readonly #path: string;
  readonly #ino: number;

  private constructor(path: string, ino: number) {
    this.#path = path;
    this.#ino = ino;
  }

  static async of(path: string): Promise<JobFolder> {
    return new JobFolder(path, (await stat(path)).ino);
  }

  async replaced(): Promise<boolean> {
    return (await stat(this.#path).catch(() => undefined))?.ino !== this.#ino;
  }

  // Before taking a request or the lock again: the folder still the runner's own, else RUNNER_REPLACED.
  async check(): Promise<void> {
    if (await this.replaced()) {
      throw new FactoryError(RUNNER_REPLACED, 'The job\'s folder is another run\'s now; its runner ends without taking its requests.');
    }
  }
}

// The nonce of the marker at path when it is a regular file, unrevoked, naming pid; undefined otherwise
// (missing, unreadable, revoked, another pid's).
async function markerNonce(path: string, pid: number): Promise<string | undefined> {
  const found = await lstat(path).catch(() => undefined);
  if (found === undefined || !found.isFile() || found.mtimeMs === 0) {
    return undefined;
  }
  const [owner, nonce] = (await readFile(path, 'utf8').catch(() => '')).trim().split(' ');
  return owner === String(pid) && nonce !== undefined && nonce !== '' ? nonce : undefined;
}

// A folder's entries; [] for a missing one, undefined for one that cannot be read (it may hold work).
const entries = (dir: string): Promise<string[] | undefined> => readdir(dir).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? [] : undefined));

// Whether the job's runner, pid (the lock's live owner), runs nothing but advisory work (the file's
// header): marker, queue, replies, marker again. pause: awaited after each read (a test's interleaving).
export async function advisoryOnly(paths: { marker: string; queue: string; replies: string }, pid: number | undefined, pause: (after: 'marker' | 'queue' | 'replies') => Promise<void> = async () => undefined): Promise<boolean> {
  if (pid === undefined) {
    return false;
  }
  const first = await markerNonce(paths.marker, pid);
  await pause('marker');
  if (first === undefined) {
    return false;
  }
  const queue = await entries(paths.queue);
  await pause('queue');
  // A visible request, or a held Say (.say-<id>.json): one taken and not retired yet.
  if (queue === undefined || queue.some((name) => name.endsWith('.json') && (!name.startsWith('.') || name.startsWith('.say-')))) {
    return false;
  }
  const replies = await entries(paths.replies);
  await pause('replies');
  return replies?.length === 0 && (await markerNonce(paths.marker, pid)) === first;
}

// The runner's side (the file's header): its marker's state, set with a fresh nonce from cleared (an
// unknown one cleared first), and cleared before active work; it changes only once a write or removal
// succeeded (a write that failed leaves it unknown: maybe in force).
export class AdvisoryMarker {
  readonly #path: string;
  #state: 'cleared' | 'set' | 'unknown' = 'unknown';

  constructor(path: string) {
    this.#path = path;
  }

  // Whether the marker is written (and not cleared since).
  get isSet(): boolean {
    return this.#state === 'set';
  }

  // Sets the marker with a fresh nonce, once advisory work alone runs: an unknown one (a write that
  // failed) is cleared first; nothing while it cannot be.
  async set(): Promise<void> {
    if (this.#state === 'set' || (this.#state === 'unknown' && !(await this.clear()))) {
      return;
    }
    this.#state = 'unknown';
    await writeFileAtomic(this.#path, Buffer.from(`${process.pid} ${randomUUID()}\n`)).then(() => (this.#state = 'set'), (error: NodeJS.ErrnoException) => {
      console.error(`The runner's advisory marker could not be written (${error.code ?? 'error'}).`);
    });
  }

  // Clears the marker, tried MARKER_TRIES times: revoked first (its time set to the epoch, which needs
  // no write to the folder, so it is void even while its removal fails), then removed; whether it is
  // proved removed.
  async clear(): Promise<boolean> {
    for (let tries = 0; this.#state !== 'cleared' && tries < MARKER_TRIES; tries += 1) {
      await utimes(this.#path, 0, 0).catch(() => undefined);
      await rm(this.#path, { force: true }).then(() => (this.#state = 'cleared'), (error: NodeJS.ErrnoException) => {
        console.error(`The runner's advisory marker could not be removed (${error.code ?? 'error'}).`);
        return new Promise((resolve) => setTimeout(resolve, 50));
      });
    }
    return this.#state === 'cleared';
  }

  // Before active work: the marker cleared, else the runner ends with MARKER_STUCK.
  async beforeWork(): Promise<void> {
    if (!(await this.clear())) {
      throw markerStuck();
    }
  }
}
