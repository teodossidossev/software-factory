// Collects delivered and in-progress factory jobs for the daily digest.
// Delivered work counts even if the user has yet to commit a handover.
import { readFile, stat } from 'node:fs/promises';
import type { Span } from './digest-run.js';
import type { LiveBranch, MyCommit } from './digest.js';
import { type Job, type JobState, type JobStore, TERMINAL_STATES } from './jobs.js';
import { mergeTime } from './merge-time.js';
import { FileCache } from './setup-display.js';
import { parseFrontMatter } from './task-file.js';

export interface DigestInProgress {
  workspace: string;
  app: string;
  ticket: string;
  title: string;
  state: JobState;
  stop_code: string | null;
  iteration: number;
  // Time of the last job update.
  since: string;
}

const PROGRESS_GROUPS: ReadonlyArray<readonly JobState[]> = [
  ['needs_human', 'ready_for_human_review', 'handed_over'],
  ['starting', 'working', 'running_step', 'awaiting_review', 'preparing_mr'],
  ['paused', 'waiting_limit'],
];
const progressGroup = (state: JobState): number => PROGRESS_GROUPS.findIndex((group) => group.includes(state));

async function titleOf(store: JobStore, workspace: string, dir: string, ticket: string): Promise<string> {
  const task = await store.readTaskCopy(workspace, dir).catch(() => undefined);
  return (task === undefined ? undefined : parseFrontMatter(task)?.get('title')) ?? ticket;
}

export async function inProgressOf(store: JobStore, current: Job[], workspaces: ReadonlyArray<{ name: string; app: string }>): Promise<DigestInProgress[]> {
  const rows: DigestInProgress[] = [];
  for (const job of current) {
    if (TERMINAL_STATES.includes(job.state)) {
      continue;
    }
    rows.push({
      workspace: job.workspace, app: workspaces.find((workspace) => workspace.name === job.workspace)?.app ?? job.workspace,
      ticket: job.ticket, title: await titleOf(store, job.workspace, job.ticket, job.ticket), state: job.state,
      stop_code: job.state === 'needs_human' ? job.error?.code ?? null : null, iteration: job.iteration, since: job.updated_at,
    });
  }
  return rows.sort((a, b) => progressGroup(a.state) - progressGroup(b.state) || Date.parse(a.since) - Date.parse(b.since));
}

export interface DailyJob {
  workspace: string;
  ticket: string;
  title: string;
  state: 'handed_over' | 'pushed' | 'merged';
  at: string;
  branch: string;
}

type Days = { yesterday: Span; today: Span };

export interface DailyJobs {
  done: DailyJob[];
  current: Job[];
}

export const within = (date: string, span: Span): boolean => {
  const time = Date.parse(date);
  return time >= Date.parse(span.from) && time <= Date.parse(span.to);
};
const inDays = (date: string, days: Days): boolean => within(date, days.yesterday) || within(date, days.today);

interface EventLine {
  ts?: unknown;
  type?: unknown;
  mr_state?: unknown;
  state?: { to?: unknown };
  how?: unknown;
  merged_at?: unknown;
}

async function events(path: string): Promise<EventLine[]> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch { // Missing or unreadable logs give no events.
    return [];
  }
  return eventLines(text);
}

function eventLines(text: string): EventLine[] {
  const lines: EventLine[] = [];
  for (const line of text.split('\n')) {
    if (!line.includes('"state"') && !line.includes('"merge_request"') && !line.includes('"merged_on_target"')) {
      continue;
    }
    try {
      const record = JSON.parse(line) as unknown;
      if (typeof record === 'object' && record !== null) {
        lines.push(record as EventLine);
      }
    } catch { // Skip malformed lines and keep the readable events.
    }
  }
  return lines;
}

const onTarget = (line: EventLine): boolean => line.type === 'merged_on_target';

export const targetMarks = new FileCache((text) => eventLines(text).some(onTarget));

// Missing or unreadable logs give false. Cached answers expire when the file changes.
export async function mergedOnTarget(path: string): Promise<boolean> {
  return targetMarks.get(path).catch(() => false);
}

// Use the committer date for a detected manual merge so it counts on the commit's date.
// Fall back to the event timestamp if that date is absent or invalid.
function lastTs(lines: EventLine[], matches: (line: EventLine) => boolean): string | undefined {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    if (matches(line) && typeof line.ts === 'string') {
      return (onTarget(line) && line.how === 'hand' ? mergeTime(line.merged_at) : undefined) ?? line.ts;
    }
  }
  return undefined;
}

export async function jobsOf(store: JobStore, workspaces: string[], days: Days): Promise<DailyJobs> {
  const done: DailyJob[] = [];
  const current: Job[] = [];
  const since = Date.parse(days.yesterday.from);
  for (const dir of await store.listAll()) {
    const job = dir.job;
    if (job === undefined || !workspaces.includes(dir.workspace)) {
      continue;
    }
    if (!dir.archived) {
      current.push(job);
    }
    if (job.state !== 'handed_over' && job.state !== 'pushed') {
      continue;
    }
    const path = store.eventsPath(dir.workspace, dir.name);
    // The handover event uses job.updated_at, so that timestamp can rule out an old handover.
    // A merge can follow the last state write. Check the log's age before skipping a pushed job.
    if (job.state === 'pushed' ? await stat(path).then((info) => info.mtimeMs < since, () => false) : Date.parse(job.updated_at) < since) {
      continue;
    }
    const lines = await events(path);
    const merged = job.state === 'pushed' && (job.mr?.state === 'merged' || lines.some(onTarget));
    const at = (merged
      ? lastTs(lines, (line) => (line.type === 'merge_request' && line.mr_state === 'merged') || onTarget(line))
      : lastTs(lines, (line) => typeof line.state === 'object' && line.state !== null && line.state.to === job.state)) ?? job.updated_at;
    if (!inDays(at, days)) {
      continue;
    }
    const title = await titleOf(store, dir.workspace, dir.name, job.ticket);
    done.push({ workspace: job.workspace, ticket: job.ticket, title, state: merged ? 'merged' : job.state, at, branch: job.branch });
  }
  return { done: done.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)), current };
}

// A pushed job keeps its branch live while its merge request is open or absent.
export function liveBranch(branch: LiveBranch, workspace: string, myCommits: MyCommit[], current: Job[], days: Days): boolean {
  const recent = myCommits.some((commit) => (commit.ref === branch.name || commit.ref === `${branch.name} (local)`) && inDays(commit.date, days));
  return recent || current.some((job) => job.workspace === workspace && (job.branch === branch.name || job.continues === branch.name)
    && job.state !== 'failed' && job.state !== 'aborted' && (job.state !== 'pushed' || job.mr === null || job.mr.state === 'open'));
}
