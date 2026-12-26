// Allow delivery during advice only if the live owner's marker stays valid across both reads
// and the check finds no queued requests, held Says or unread replies.
// The runner must clear the marker before starting active work.
import { lstat, readdir, readFile, rm, stat, utimes } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';

export const ADVISORY_FILE = 'runner-advisory';
export const MARKER_TRIES = 3;
export const MARKER_STUCK = 'runner_marker_stuck';
export const markerStuck = (): FactoryError => new FactoryError(MARKER_STUCK, 'The runner could not remove its advisory marker; it ends so that the marker dies with it.');
export const RUNNER_REPLACED = 'runner_replaced';

// An inode check keeps a runner from taking work in a replacement job directory.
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

  async check(): Promise<void> {
    if (await this.replaced()) {
      throw new FactoryError(RUNNER_REPLACED, 'The job\'s folder is another run\'s now; its runner ends without taking its requests.');
    }
  }
}

// On disk the marker is '<pid> <nonce>'. An epoch mtime revokes it.
async function markerNonce(path: string, pid: number): Promise<string | undefined> {
  const found = await lstat(path).catch(() => undefined);
  if (found === undefined || !found.isFile() || found.mtimeMs === 0) {
    return undefined;
  }
  const [owner, nonce] = (await readFile(path, 'utf8').catch(() => '')).trim().split(' ');
  return owner === String(pid) && nonce !== undefined && nonce !== '' ? nonce : undefined;
}

// A missing directory is empty. An unreadable one may contain work.
const entries = (dir: string): Promise<string[] | undefined> => readdir(dir).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? [] : undefined));

// Pass the live lock owner's PID. Read the nonce again after inspecting the queue and replies.
// A request can start and finish between reads, but the new marker then has a different nonce.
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
  // A held Say counts as work, even though the runner has taken it off the visible queue.
  if (queue === undefined || queue.some((name) => name.endsWith('.json') && (!name.startsWith('.') || name.startsWith('.say-')))) {
    return false;
  }
  const replies = await entries(paths.replies);
  await pause('replies');
  return replies?.length === 0 && (await markerNonce(paths.marker, pid)) === first;
}

export class AdvisoryMarker {
  readonly #path: string;
  #state: 'cleared' | 'set' | 'unknown' = 'unknown';

  constructor(path: string) {
    this.#path = path;
  }

  get isSet(): boolean {
    return this.#state === 'set';
  }

  // Call only when advice is the only work. After a failed write the marker is uncertain,
  // so clear it before publishing another nonce.
  async set(): Promise<void> {
    if (this.#state === 'set' || (this.#state === 'unknown' && !(await this.clear()))) {
      return;
    }
    this.#state = 'unknown';
    await writeFileAtomic(this.#path, Buffer.from(`${process.pid} ${randomUUID()}\n`)).then(() => (this.#state = 'set'), (error: NodeJS.ErrnoException) => {
      console.error(`The runner's advisory marker could not be written (${error.code ?? 'error'}).`);
    });
  }

  // Set mtime to the epoch first so the marker can be revoked even if removal fails.
  // Only removal or confirmed absence allows active work.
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

  async beforeWork(): Promise<void> {
    if (!(await this.clear())) {
      throw markerStuck();
    }
  }
}
