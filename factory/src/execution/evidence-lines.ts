// The line count of a file a Fix contest cites as evidence: what TurnsPart answers the ledger's
// EvidenceContext.lines (src/ledger.ts) with, for a path inside the job's worktree. The read is
// bounded and follows no link, as readSteps reads the steps file (src/progress.ts).
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

const MAX_EVIDENCE_BYTES = 1024 * 1024; // the largest file a Fix contest may cite by line; a larger one counts as none

// The lines of file: none when it is missing, a link, not a regular file, unreadable or larger
// than MAX_EVIDENCE_BYTES.
export async function evidenceLines(file: string): Promise<number | undefined> {
  // As readSteps reads: no-follow, non-blocking (a FIFO must not hold the runner), checked on the handle.
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW).catch(() => undefined);
  try {
    const buffer = Buffer.alloc(MAX_EVIDENCE_BYTES + 1);
    const read = handle !== undefined && (await handle.stat()).isFile() ? (await handle.read(buffer, 0, buffer.length, 0)).bytesRead : buffer.length;
    const text = buffer.subarray(0, read).toString('utf8');
    return read > MAX_EVIDENCE_BYTES ? undefined : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
  } catch { // missing, a link, unreadable: no line count
    return undefined;
  } finally {
    await handle?.close();
  }
}
