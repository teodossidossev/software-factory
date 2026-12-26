// Replace a file atomically with a synced temporary file in the same directory.
import { randomUUID } from 'node:crypto';
import { type FileHandle, open, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export function writeFileAtomic(target: string, data: Buffer, mode = 0o600): Promise<void> {
  return writeFileAtomicWith(target, (handle) => handle.writeFile(data), mode);
}

// If the write callback fails, the target remains untouched.
export async function writeFileAtomicWith(target: string, write: (handle: FileHandle) => Promise<void>, mode = 0o600): Promise<void> {
  const dir = dirname(target);
  const tempPath = join(dir, `.${basename(target)}.${randomUUID()}.tmp`);
  try {
    const handle = await open(tempPath, 'wx', mode);
    try {
      await write(handle);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tempPath, target);
  } finally {
    await rm(tempPath, { force: true });
  }
  // Sync the directory to make the rename durable.
  try {
    const dirHandle = await open(dir, 'r');
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  } catch { // Some filesystems reject directory sync. The renamed file is complete.
  }
}
