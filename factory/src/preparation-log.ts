// Watch for new test and e2e events during MR preparation.
// Start at EOF on first sight so existing events do not count as new.
// Start at zero if the file is replaced or shrunk, and drop the previous partial line.
// Forget the offset when the log disappears or the caller drops the job.
import { open } from 'node:fs/promises';

export const PREPARATION_EVENTS: ReadonlySet<string> = new Set(['tests_waiting', 'tests_started', 'tests', 'tests_reused', 'e2e_waiting', 'e2e_started', 'e2e_progress', 'e2e']);
const LOG_CHUNK_BYTES = 1024 * 1024;

interface LogOffset {
  dev: number;
  ino: number;
  offset: number;
  rest: Buffer;
}

export class PreparationLogs {
  readonly #offsets = new Map<string, LogOffset>();

  // Hold a partial line for the next read. Log read failures and report no new event.
  // Keep the offset after a read error so the next call can continue from it.
  async appended(path: string, key: string, iteration: number): Promise<boolean> {
    try {
      return await this.#read(path, key, iteration);
    } catch (error) {
      console.error(`${key}: its events could not be read: ${(error as NodeJS.ErrnoException).code ?? String(error)}`);
      return false;
    }
  }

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

function preparationLine(line: string, iteration: number): boolean {
  if (!/"type":"(?:tests|e2e)/u.test(line)) {
    return false;
  }
  try {
    const record = JSON.parse(line) as { type?: unknown; iteration?: unknown } | null;
    return typeof record?.type === 'string' && PREPARATION_EVENTS.has(record.type) && record.iteration === iteration;
  } catch { // Invalid JSON cannot be a preparation event.
    return false;
  }
}
