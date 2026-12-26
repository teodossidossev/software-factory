// Counts lines for file citations in a Fix contest. Refuses a symlink at the file itself.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

const MAX_EVIDENCE_BYTES = 1024 * 1024;

// Pass a path resolved within the worktree. Only the final component is checked for symlinks.
// An unreadable, oversized or non-regular file gives no count. A close error rejects.
export async function evidenceLines(file: string): Promise<number | undefined> {
  // Open without blocking so a FIFO cannot stall the runner. Check the opened file's type.
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW).catch(() => undefined);
  try {
    const buffer = Buffer.alloc(MAX_EVIDENCE_BYTES + 1);
    const read = handle !== undefined && (await handle.stat()).isFile() ? (await handle.read(buffer, 0, buffer.length, 0)).bytesRead : buffer.length;
    const text = buffer.subarray(0, read).toString('utf8');
    return read > MAX_EVIDENCE_BYTES ? undefined : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
  } catch { // A stat or read error leaves the citation without a line count.
    return undefined;
  } finally {
    await handle?.close();
  }
}
