// What sf serve's followJobs (src/runner.ts) reads of the logs of the jobs in MR preparation: each
// job's events.jsonl read on from where the last read left it, telling whether a test or e2e run's
// event of the job's iteration came since (the board's Now line names that run, src/dashboard-preparation.ts).
// Per job the file (dev and inode), the bytes read and the line cut at their end are kept; a log seen
// first starts at its current size, a log replaced or cut shorter is read again from byte 0 and its
// cut line dropped, a missing log loses its offset, and so does a job its caller no longer keeps.
import { open } from 'node:fs/promises';

// The events of a test or e2e run in MR preparation that change what the board says the job does.
export const PREPARATION_EVENTS: ReadonlySet<string> = new Set(['tests_waiting', 'tests_started', 'tests', 'tests_reused', 'e2e_waiting', 'e2e_started', 'e2e_progress', 'e2e']);
const LOG_CHUNK_BYTES = 1024 * 1024;

// Where a job's log was read to.
interface LogOffset {
  dev: number;
  ino: number;
  offset: number;
  rest: Buffer;
}

export class PreparationLogs {
  readonly #offsets = new Map<string, LogOffset>();

  // Reads the log at path of the job key on from its offset and tells whether a complete line of
  // PREPARATION_EVENTS of the iteration came; the line cut at the end waits for the next read. A log
  // that cannot be read is logged with its code, read again from its offset next time, and tells false.
  async appended(path: string, key: string, iteration: number): Promise<boolean> {
    try {
      return await this.#read(path, key, iteration);
    } catch (error) {
      console.error(`${key}: its events could not be read: ${(error as NodeJS.ErrnoException).code ?? String(error)}`);
      return false;
    }
  }

  // Drops the offsets of the jobs not kept (no longer in MR preparation, or gone from the list).
  keep(keys: ReadonlySet<string>): void {
    for (const key of this.#offsets.keys()) {
      if (!keys.has(key)) {
        this.#offsets.delete(key);
      }
    }
  }

  async #read(path: string, key: string, iteration: number): Promise<boolean> {
    let handle;
    try {
      handle = await open(path, 'r');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.#offsets.delete(key);
        return false;
      }
      throw error;
    }
    try {
      const { dev, ino, size } = await handle.stat();
      const known = this.#offsets.get(key);
      if (known === undefined) {
        this.#offsets.set(key, { dev, ino, offset: size, rest: Buffer.alloc(0) });
        return false;
      }
      const entry = known.dev !== dev || known.ino !== ino || size < known.offset ? { dev, ino, offset: 0, rest: Buffer.alloc(0) } : known;
      this.#offsets.set(key, entry);
      let found = false;
      while (entry.offset < size) {
        const chunk = Buffer.alloc(Math.min(LOG_CHUNK_BYTES, size - entry.offset));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, entry.offset);
        if (bytesRead === 0) {
          break;
        }
        entry.offset += bytesRead;
        const data = Buffer.concat([entry.rest, chunk.subarray(0, bytesRead)]);
        const end = data.lastIndexOf(10);
        entry.rest = Buffer.from(data.subarray(end + 1));
        found ||= end !== -1 && data.toString('utf8', 0, end).split('\n').some((line) => preparationLine(line, iteration));
      }
      return found;
    } finally {
      await handle.close();
    }
  }
}

// Whether a log line is an event of PREPARATION_EVENTS of the iteration.
function preparationLine(line: string, iteration: number): boolean {
  if (!/"type":"(?:tests|e2e)/u.test(line)) {
    return false;
  }
  try {
    const record = JSON.parse(line) as { type?: unknown; iteration?: unknown } | null;
    return typeof record?.type === 'string' && PREPARATION_EVENTS.has(record.type) && record.iteration === iteration;
  } catch { // a foreign line says nothing
    return false;
  }
}
