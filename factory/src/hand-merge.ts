// A job's change merged by the user by hand, as the work checkout's view of origin shows it: a
// commit of origin/<base> after the job's base commit whose message names the job's ticket exactly,
// that is no revert and that changes a path of the job's change (sf serve's pass of merged jobs,
// src/execution/archive.ts). Read only: no fetch, no change of the checkout.
import { runGit } from './git.js';
import type { Job } from './jobs.js';

// A hand merge's commit: its full sha, subject and committer date (ISO, UTC).
export interface HandCommit {
  commit: string;
  subject: string;
  committed_at: string;
}

// The bound on the output of one Git command of the check; an answer past it fails the check, never
// gives a partial answer.
const HAND_GIT_MAX_BYTES = 64 * 1024 * 1024;

// The oldest commit of base_commit..refs/remotes/origin/<base> whose message names the ticket
// exactly (namesTicket), whose subject does not start with `Revert "`, and that changes (against its
// first parent; a root commit: its files) a path the job's change changes: the paths of
// base_commit..prepared_commit, renames as both names. undefined when none does. Throws with Git's
// own words when a Git command fails, does not finish within timeoutMs or writes HAND_GIT_MAX_BYTES
// or more.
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

// A Git command's stdout in the checkout, as text; throws with Git's own words on a failure, on a
// run past timeoutMs and on output that reached HAND_GIT_MAX_BYTES.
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

// The first count - 1 NUL-separated fields of text, then the rest as the last one.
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

// The names of a -z list of paths.
const nulList = (text: string): string[] => text.split('\0').filter((name) => name !== '');

// The characters of a ticket key (src/task-file.ts TICKET_PATTERN).
const KEY_CHAR = '[A-Za-z0-9._-]';

// Whether a commit message names the ticket key exactly, case and all: no key character right
// before it, and right after it neither a letter, digit or "_" nor a "." or "-" that goes on with
// one. ABC-12 is not named by ABC-120 or ABC-12-2, and ABC-12-2 not by ABC-12; "ABC-12." and
// "(ABC-12)" name ABC-12.
export function namesTicket(message: string, ticket: string): boolean {
  const escaped = ticket.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');
  return new RegExp(`(?<!${KEY_CHAR})${escaped}(?![A-Za-z0-9_]|[.-][A-Za-z0-9_])`).test(message);
}
