// Find a hand merge using the checkout's existing origin/<base> ref.
// The caller must fetch first to check the latest target.
import { runGit } from './git.js';
import type { Job } from './jobs.js';

export interface HandCommit {
  commit: string;
  subject: string;
  committed_at: string; // ISO UTC committer date.
}

const HAND_GIT_MAX_BYTES = 64 * 1024 * 1024;

// Take the first match in reverse rev-list order, excluding subjects that start with Revert ".
// Compare paths against the first parent. Disable rename detection to compare both names.
// A Git failure or truncated output throws.
export async function handMergeCommit(
  checkout: string, job: Pick<Job, 'ticket' | 'base'> & { base_commit: string; prepared_commit: string }, timeoutMs: number,
): Promise<HandCommit | undefined> {
  const git = (args: string[]): Promise<string> => gitOut(checkout, args, timeoutMs);
  const listed = await git(['rev-list', '--reverse', '--fixed-strings', `--grep=${job.ticket}`, `${job.base_commit}..refs/remotes/origin/${job.base}`, '--']);
  let paths: Set<string> | undefined;
  for (const sha of listed.split('\n').filter((line) => line !== '')) {
    const [time = '', subject = '', message = ''] = splitNul(await git(['show', '-s', '--format=%ct%x00%s%x00%B', sha, '--']), 3);
    if (!namesTicket(message, job.ticket) || subject.startsWith('Revert "')) {
      continue;
    }
    paths ??= new Set(nulList(await git(['diff', '--name-only', '--no-renames', '-z', job.base_commit, job.prepared_commit, '--'])));
    const changed = nulList(await git(['diff-tree', '-r', '--root', '-m', '--first-parent', '--no-commit-id', '--name-only', '--no-renames', '-z', sha, '--']));
    if (changed.some((path) => paths!.has(path))) {
      return { commit: sha, subject, committed_at: new Date(Number(time) * 1000).toISOString() };
    }
  }
  return undefined;
}

async function gitOut(checkout: string, args: string[], timeoutMs: number): Promise<string> {
  const result = await runGit(checkout, args, HAND_GIT_MAX_BYTES, timeoutMs);
  if (result.truncated) {
    throw new Error(`git ${args[0]!} wrote ${HAND_GIT_MAX_BYTES} bytes or more.`);
  }
  if (result.code !== 0) {
    throw new Error(`git ${args[0]!} ${result.code === null ? 'did not finish in time' : `failed: ${result.stderr.trim().slice(0, 500)}`}`);
  }
  return result.stdout.toString('utf8');
}

// Split only the leading fields and keep the entire commit message as the last field.
function splitNul(text: string, count: number): string[] {
  const fields: string[] = [];
  let rest = text;
  for (let index = 1; index < count; index += 1) {
    const at = rest.indexOf('\0');
    if (at < 0) {
      break;
    }
    fields.push(rest.slice(0, at));
    rest = rest.slice(at + 1);
  }
  return [...fields, rest];
}

const nulList = (text: string): string[] => text.split('\0').filter((name) => name !== '');

// Keep these characters in sync with TICKET_PATTERN in task-file.ts.
const KEY_CHAR = '[A-Za-z0-9._-]';

// Allow trailing punctuation in prose while keeping longer ticket keys distinct.
// For example, ABC-12. and (ABC-12) match ABC-12, and ABC-12-2 does not.
export function namesTicket(message: string, ticket: string): boolean {
  const escaped = ticket.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');
  return new RegExp(`(?<!${KEY_CHAR})${escaped}(?![A-Za-z0-9_]|[.-][A-Za-z0-9_])`).test(message);
}
