// Small helpers of MR preparation and the push (src/execution/mr-steps.ts).
import { realpath } from 'node:fs/promises';
import { resolve as resolvePath } from 'node:path';

// "10:05" of a timestamp, in the local time of sf serve.
export function hhmm(ts: string): string {
  const date = new Date(ts);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

// Whether two paths name the same directory (a worktree Git lists, the job's), symlinks resolved.
export async function samePath(a: string, b: string | null): Promise<boolean> {
  if (b === null) {
    return false;
  }
  const real = (path: string): Promise<string> => realpath(path).catch(() => resolvePath(path));
  return (await real(a)) === (await real(b));
}
