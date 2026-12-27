// Archived jobs keep what Goals and the budget calibration read from them beside events.jsonl, so a
// restart does not read their logs again. The file has no other writer, so its checksum is the whole
// check of its content.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import type { JobFacts } from './goals-records.js';

export const GOALS_FACTS_FILE = 'goals-facts.json';
// Raise this when JobFacts changes, or what goals-records.ts or a reader that it calls takes from a
// job's files. Otherwise archived jobs keep the facts of the old reading.
export const GOALS_FACTS_VERSION = 1;

interface SavedFacts {
  version: number;
  signature: string; // Of what the facts were read from.
  sha256: string; // Of the facts as JSON.
  facts: JobFacts;
}

const hashOf = (facts: unknown): string => createHash('sha256').update(JSON.stringify(facts) ?? '').digest('hex');

// Undefined when the file is missing, unreadable, damaged, or holds another version or signature.
export async function readSavedFacts(dir: string, signature: string): Promise<JobFacts | undefined> {
  try {
    // Skip links and do not wait for the writer of a FIFO.
    const handle = await open(join(dir, GOALS_FACTS_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) {
        return undefined;
      }
      const saved = JSON.parse(await handle.readFile('utf8')) as SavedFacts | null;
      const fits = saved?.version === GOALS_FACTS_VERSION && saved.signature === signature && saved.sha256 === hashOf(saved.facts);
      return fits ? saved.facts : undefined;
    } finally {
      await handle.close();
    }
  } catch { // missing, unreadable or not JSON: the job is read again
    return undefined;
  }
}

export async function saveFacts(dir: string, signature: string, facts: JobFacts): Promise<void> {
  try {
    const saved: SavedFacts = { version: GOALS_FACTS_VERSION, signature, sha256: hashOf(facts), facts };
    await writeFileAtomic(join(dir, GOALS_FACTS_FILE), Buffer.from(`${JSON.stringify(saved)}\n`), 0o600);
  } catch { // no space or no permission to write: the next start reads the job again
  }
}
