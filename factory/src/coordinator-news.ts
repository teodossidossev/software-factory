// What is new for the coordinating chat: what holds now and was not told yet (docs/adr/0009).
// It reads what the Board reads. What a reader of the Board skips is missing here too, leaves the told
// news and is told again by the next call that can read it. A reader that fails ends the call before
// anything is remembered.
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as z from 'zod/v4';
import { writeFileAtomic } from './atomic.js';
import type { Serve } from './commands.js';
import { type DeliveryView, deliveryView } from './dashboard-delivery.js';
import { landingsOf } from './dashboard-landings.js';
import { jobMerged, landingOf } from './dashboard-payloads.js';
import { FactoryError } from './errors.js';
import { listLandings } from './execution/auto-land.js';
import { type Job, JobStore, statesWith, TERMINAL_STATES } from './jobs.js';
import { localTime } from './local-time.js';
import type { QueueRow, QueueView } from './queue.js';
import { PLAN_NOT_CHECKED, planReason, revisionReason } from './queue-plan.js';
import type { TicketRow } from './setup.js';
import { type CheckRecord, recordCounts, recordVerdict } from './task-check.js';
import { DRAFT_MARKER, readTaskVersion, TASK_DIR } from './task-file.js';
import { readMarker, type UpdateMarker, updaterAlive } from './update.js';

// new answers what was not told, look does so without remembering it, all answers everything that holds.
export type NewsMode = 'new' | 'look' | 'all';

const itemSchema = z.strictObject({ workspace: z.string(), ticket: z.string(), time: z.string(), words: z.string() });
const fileSchema = z.strictObject({ version: z.literal(1), told: z.array(itemSchema) });
// The time is ISO 8601 UTC with its milliseconds. Two items are the same when all four fields are.
export type NewsItem = z.output<typeof itemSchema>;

interface NewsAnswer {
  news: NewsItem[];
  lines: string[];
}

type NewsServe = Pick<Serve, 'setup' | 'queue' | 'checks'>;
type Listed = Awaited<ReturnType<typeof listLandings>>;

export const newsFile = (stateDir: string): string => join(stateDir, 'coordinator-news.json');

const IDLE_STATES = statesWith('idle');
const refOf = ({ workspace, ticket }: { workspace: string; ticket: string }): string => `${workspace}/${ticket}`;
const keyOf = ({ workspace, ticket, time, words }: NewsItem): string => JSON.stringify([workspace, ticket, time, words]);

function timeOf(value: unknown): string | undefined {
  const at = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isFinite(at) ? new Date(at).toISOString() : undefined;
}

function firstLine(text: string | null | undefined): string | undefined {
  const line = (text ?? '').trim().split(/[\r\n]/)[0]!.trimEnd();
  return line === '' ? undefined : line;
}

// landingsOf keeps its listing for each store, so the calls share one.
const stores = new Map<string, JobStore>();
function storeOf(stateDir: string): JobStore {
  const store = stores.get(stateDir) ?? new JobStore(stateDir);
  stores.set(stateDir, store);
  return store;
}

// The jobs that the update resumes without a person. A dead updater has sf serve resume them in draining
// and resuming. In the other phases a person has to restart or mend something first.
function resumedByUpdate(marker: UpdateMarker | undefined): string[] {
  const goesOn = marker !== undefined && (marker.phase === 'draining' || marker.phase === 'resuming' || (marker.phase !== 'rollback_failed' && updaterAlive(marker)));
  return goesOn ? marker.paused.map(refOf) : [];
}

// These reasons pass without a person. They come from queue-plan.ts, two of them with counts.
const PASSING: ReadonlySet<string | null> = new Set([planReason({ state: 'checking', blockers: 0, majors: 0 }), PLAN_NOT_CHECKED, revisionReason({ state: 'revising' }), revisionReason({ state: 'retry' })]);
const PASSING_COUNTS = [/^plan revised \d+\/\d+$/, /^forced after \d+ revisions?: \d+ majors?$/];
const passesByItself = (reason: string): boolean => PASSING.has(reason) || PASSING_COUNTS.some((pattern) => pattern.test(reason));

// Archived since it was listed, or no Task that a plan check could read: there is no present text.
const NO_TEXT: readonly unknown[] = ['task_not_found', 'ENOENT', 'invalid_content', 'forbidden_path'];
async function ifReadable<T>(read: Promise<T>): Promise<T | undefined> {
  try {
    return await read;
  } catch (error) {
    if (NO_TEXT.includes((error as { code?: unknown }).code)) {
      return undefined;
    }
    throw error;
  }
}

// Undefined when the Task file was archived meanwhile.
async function lastWrite(serve: NewsServe, { workspace, ticket }: { workspace: string; ticket: string }): Promise<string | undefined> {
  const { workCheckout } = await serve.setup.deliveryWorkspace(workspace);
  return (await ifReadable(lstat(join(workCheckout, TASK_DIR, `${ticket}.md`))))?.mtime.toISOString();
}

// What a Task file without a live job says by itself, before the queue and its job are looked at.
interface Plan {
  row: TicketRow;
  // The last write of a Task file that waits for the coordinator's text.
  waitsSince?: string;
  check?: CheckRecord;
}

async function planOf(serve: NewsServe, row: TicketRow): Promise<Plan> {
  if (!row.draft) {
    const check = (await ifReadable(serve.checks.current(row.workspace, row.ticket)))?.record;
    return { row, ...(check === undefined ? {} : { check }) };
  }
  // A draft can also have the older mark alone. It waits for screenshots.
  const file = await ifReadable(draftFile(serve, row));
  const waits = file?.text.split(/\r?\n/).some((line) => line.trim() === DRAFT_MARKER) === true;
  return { row, ...(waits ? { waitsSince: file.mtime } : {}) };
}

// The Board also lists a draft whose front matter the Task reader refuses. Its text is then read unchecked.
async function draftFile(serve: NewsServe, { workspace, ticket }: TicketRow): Promise<{ text: string; mtime: string }> {
  try {
    return await serve.setup.taskFile(workspace, ticket);
  } catch (error) {
    if (!(error instanceof FactoryError) || error.code !== 'invalid_content') {
      throw error;
    }
    const { bytes, mtime } = await readTaskVersion(await serve.setup.deliveryWorkspace(workspace), ticket, false);
    return { text: bytes.toString('utf8'), mtime: mtime.toISOString() };
  }
}

function checkWords(check: CheckRecord): string {
  const verdict = recordVerdict(check);
  if (verdict === 'failed') {
    return `plan check failed: ${firstLine(check.error) ?? 'unknown error'}`;
  }
  const counts = recordCounts(check);
  return planReason({ state: verdict, blockers: counts.blocker, majors: counts.major }) ?? 'plan ready';
}

async function planNews(serve: NewsServe, { row, waitsSince, check }: Plan, view: QueueView, job: Job | undefined): Promise<NewsItem[]> {
  const { workspace, ticket } = row;
  if (waitsSince !== undefined) {
    return [{ workspace, ticket, time: waitsSince, words: `waits for the coordinator: ${row.title}` }];
  }
  if (check === undefined || view.entries.some((entry) => refOf(entry) === refOf(row))) {
    return [];
  }
  // A check without a readable start counts as one after the job: rather twice than never.
  if (job !== undefined && (!TERMINAL_STATES.includes(job.state) || Date.parse(job.updated_at) >= Date.parse(check.started_at))) {
    return [];
  }
  const time = timeOf(check.ended_at) ?? (await lastWrite(serve, row));
  return time === undefined ? [] : [{ workspace, ticket, time, words: checkWords(check) }];
}

async function queuedNews(serve: NewsServe, entry: QueueRow): Promise<NewsItem[]> {
  const { workspace, ticket } = entry;
  const reason = firstLine(entry.plan_reason);
  if (reason === undefined || passesByItself(reason)) {
    return [];
  }
  const time = timeOf((await serve.checks.store.last(workspace, ticket))?.ended_at) ?? (await lastWrite(serve, entry));
  return time === undefined ? [] : [{ workspace, ticket, time, words: reason }];
}

// A workspace that was removed lands nothing: its pushed jobs can still be there. Any other failure leaves
// open whether the factory lands the job.
async function landsByItself(serve: NewsServe, workspace: string): Promise<boolean> {
  try {
    return (await serve.setup.deliveryWorkspace(workspace)).autoLand === true;
  } catch (error) {
    if (error instanceof FactoryError && error.code === 'workspace_not_found') {
      return false;
    }
    throw error;
  }
}

// Only for a ready or pushed job of a workspace that lands by itself.
async function deliveryOf(serve: NewsServe, jobs: JobStore, job: Job, landings: Listed): Promise<Pick<DeliveryView, 'mode' | 'reason'> | undefined> {
  const lands = (job.state === 'ready_for_human_review' || job.state === 'pushed') && (await landsByItself(serve, job.workspace));
  // The events and the merge request text decide neither the mode nor the reason.
  return lands ? deliveryView(jobs, job, serve.setup, { events: '', landings, mrText: false }) : undefined;
}

async function jobNews(serve: NewsServe, jobs: JobStore, job: Job, landings: Listed): Promise<NewsItem[]> {
  const { workspace, ticket } = job;
  if (!IDLE_STATES.includes(job.state) || (await jobMerged(jobs, job))) {
    return [];
  }
  const delivery = await deliveryOf(serve, jobs, job, landings);
  if (delivery?.mode === 'automatic') {
    return [];
  }
  const why = firstLine(delivery?.reason) ?? firstLine(job.error?.message) ?? (await serve.setup.taskTitle(workspace, ticket)) ?? job.branch;
  const code = job.error === undefined ? '' : ` ${job.error.code}`;
  return [{ workspace, ticket, time: timeOf(job.updated_at)!, words: `${job.state}${code}: ${why}` }];
}

// Everything that holds now, the oldest first.
async function newsNow(serve: NewsServe, stateDir: string): Promise<NewsItem[]> {
  const jobs = storeOf(stateDir);
  // The update writes a job into the marker before it pauses it, and takes it off after it resumed it.
  // A landing owns its job before and until it changes it. So both are read on both sides of the jobs.
  const before = await readMarker(stateDir);
  const landingBefore = await listLandings(stateDir);
  // A plan goes from its check to the queue and from there to its job. In this order a plan that moves
  // on during the reads is seen where it went.
  const plans = await Promise.all((await serve.setup.tickets()).map((row) => planOf(serve, row)));
  const view = await serve.queue.view();
  const current = await jobs.list();
  const resumed = new Set([before, await readMarker(stateDir)].flatMap(resumedByUpdate));
  const landings = await listLandings(stateDir);
  const owned = new Set(current.filter((job) => landingOf([...landingBefore.records, ...landings.records], job) !== null));
  const jobOf = new Map(current.map((job) => [refOf(job), job]));
  const found = await Promise.all([
    landingsOf(jobs).recent(serve.setup, current).then((rows) => rows.flatMap(({ workspace, ticket, title, merged_at }) => {
      const time = timeOf(merged_at);
      return time === undefined ? [] : [{ workspace, ticket, time, words: `landed: ${title}` }];
    })),
    ...current.filter((job) => !owned.has(job) && !(job.state === 'paused' && resumed.has(refOf(job)))).map((job) => jobNews(serve, jobs, job, landings)),
    ...view.entries.map((entry) => queuedNews(serve, entry)),
    view.errors.map(({ workspace, ticket, at, message }) => ({ workspace, ticket, time: timeOf(at)!, words: `start failed: ${firstLine(message) ?? 'unknown error'}` })),
    ...plans.map((plan) => planNews(serve, plan, view, jobOf.get(refOf(plan.row)))),
  ]);
  const items = new Map(found.flat().map((item) => [keyOf(item), item]));
  return [...items.values()].sort((a, b) => Date.parse(a.time) - Date.parse(b.time) || refOf(a).localeCompare(refOf(b)) || a.words.localeCompare(b.words));
}

// Undefined means that nothing was told: the file is missing or cannot be used.
async function readTold(stateDir: string): Promise<NewsItem[] | undefined> {
  try {
    return fileSchema.parse(JSON.parse(await readFile(newsFile(stateDir), 'utf8'))).told;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error(`warning: ${newsFile(stateDir)} cannot be used; all news counts as not told`);
    }
    return undefined;
  }
}

const newsLines = (news: readonly NewsItem[]): string[] =>
  (news.length === 0 ? ['nothing new'] : news.map((item) => `${localTime(item.time) ?? item.time}  ${refOf(item)}  ${item.words}`));

// One call after another, so that two at the same time tell each piece of news once. A failed call
// leaves the queue usable.
let calls: Promise<unknown> = Promise.resolve();
export function coordinatorNews(serve: NewsServe, stateDir: string, mode: NewsMode): Promise<NewsAnswer> {
  const done = calls.then(async (): Promise<NewsAnswer> => {
    const holds = await newsNow(serve, stateDir);
    const told = await readTold(stateDir);
    const known = new Set(told?.map(keyOf));
    const fresh = holds.filter((item) => !known.has(keyOf(item)));
    const news = mode === 'all' ? holds : fresh;
    const answer = { news, lines: newsLines(news) };
    // The last step that can fail. What holds now counts as told; the rest leaves the file.
    if (mode !== 'look' && (told === undefined || fresh.length > 0 || told.length !== holds.length)) {
      await writeFileAtomic(newsFile(stateDir), Buffer.from(`${JSON.stringify({ version: 1, told: holds } satisfies z.input<typeof fileSchema>, null, 2)}\n`));
    }
    return answer;
  });
  calls = done.catch(() => undefined);
  return done;
}
