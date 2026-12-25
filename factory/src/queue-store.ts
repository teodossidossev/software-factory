// The run queue's file: <state>/queue.json, its format (queueSchema) and QueueStore, which reads and
// writes it, with the checks and edits of its entries RunQueue makes (checkRef, checkPosition, insert,
// queuedIndex). RunQueue (src/queue.ts) changes it and re-exports what is here. Beside it, the private
// sidecars of the factory's plan revision of the queued entries and its attempt records (RevisionFiles).
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import * as z from 'zod/v4';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';
import { type GateTokens, now } from './jobs.js';
import { sameTicket } from './queue-by-itself.js';
import { WORKSPACE_NAME_DESCRIPTION, WORKSPACE_NAME_PATTERN } from './registry.js';
import type { SkillNames } from './skills.js';
import type { RevisionFinding } from './task-check-codex.js';
import { TICKET_DESCRIPTION, TICKET_PATTERN, type TicketRef } from './task-file.js';

export const QUEUE_FILE = 'queue.json';
export const MIN_RUNNING = 1;
export const MAX_RUNNING = 20;

// What the queue does when a usage limit resets.
export const ON_LIMIT_RULES = ['resume-then-queue', 'resume-only', 'wait'] as const;
export type OnLimitRule = (typeof ON_LIMIT_RULES)[number];
export const DEFAULT_ON_LIMIT: OnLimitRule = 'resume-then-queue';

const timestamp = z.iso.datetime();
const workspaceName = z.string().regex(WORKSPACE_NAME_PATTERN);
const ticketKey = z.string().regex(TICKET_PATTERN);
const count = z.number().int().min(0);
// The factory's plan revision of a queued entry (src/plan-revision.ts); every object strict.
// text_sha256: the Task text this state belongs to (another text on disk is an outside edit, which
// resets it); rounds: the revisions counted; failures: the failed tries since the last round, retried
// at retry_at; recheck_after: the lands_after tickets whose landing re-checks the plan; question_id:
// the coordinator question asked about it; forced: the start of a plan held only by majors after the
// last round, bound to its text, its majors and its check's start (at); apply: a write under way, from
// the text of intent_sha256 to the text of new_sha256, begun at at.
const revisionSchema = z.strictObject({
  text_sha256: z.string(),
  rounds: count,
  failures: count,
  retry_at: timestamp.nullable(),
  recheck_after: z.array(z.strictObject({ workspace: workspaceName, ticket: ticketKey })),
  question_id: z.string().nullable(),
  forced: z.strictObject({ text_sha256: z.string(), majors: count, at: timestamp }).nullable(),
  apply: z.strictObject({ intent_sha256: z.string(), new_sha256: z.string(), at: timestamp }).nullable(),
});
export type RevisionState = z.infer<typeof revisionSchema>;
const queueSchema = z.strictObject({
  version: z.literal(1),
  max_running: z.number().int().min(MIN_RUNNING).max(MAX_RUNNING),
  held: z.boolean(),
  hold_reason: z.string().nullable(),
  // The rule at a usage limit's reset; absent in a queue.json written without it: the default.
  on_limit: z.enum(ON_LIMIT_RULES).default(DEFAULT_ON_LIMIT),
  // force: Start anyway, whatever the plan check says; until the entry leaves the queue.
  // retry_at, retries: a start that could not fetch (RETRY_CODE) is tried again at retry_at, the
  // failures so far in retries; both absent before the first. State format 5 (src/state-version.ts).
  // revision: the factory's plan revision of the entry (revisionSchema), null or absent when unused.
  // State format 15.
  entries: z.array(z.strictObject({
    workspace: workspaceName, ticket: ticketKey, queued_at: timestamp, force: z.literal(true).optional(),
    retry_at: timestamp.optional(), retries: z.number().int().min(1).optional(),
    revision: revisionSchema.nullable().optional(),
  })),
  // The scheduler's start that failed, per ticket (out of the queue): shown on its card.
  errors: z.array(z.strictObject({ workspace: workspaceName, ticket: ticketKey, code: z.string(), message: z.string(), at: timestamp })),
  // When the scheduler last started a queued ticket (the health check queue reads it);
  // absent before the first start. State format 3 (src/state-version.ts).
  last_start: timestamp.optional(),
});
export type QueueFile = z.infer<typeof queueSchema>;
export type QueueEntry = QueueFile['entries'][number];
export type QueueError = QueueFile['errors'][number];

// <state>/queue.json. A missing file reads as an empty queue whose limit is the default
// (SF_MAX_JOBS, within 1-20); an unreadable or invalid one is an error (queue_invalid), which
// sf serve reports at its start.
export class QueueStore {
  readonly path: string;
  readonly #defaultLimit: number;

  constructor(stateDir: string, defaultLimit: number) {
    this.path = join(stateDir, QUEUE_FILE);
    this.#defaultLimit = Math.min(MAX_RUNNING, Math.max(MIN_RUNNING, defaultLimit));
  }

  async read(): Promise<QueueFile> {
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { version: 1, max_running: this.#defaultLimit, held: false, hold_reason: null, on_limit: DEFAULT_ON_LIMIT, entries: [], errors: [] };
      }
      throw new FactoryError('queue_invalid', `${QUEUE_FILE} could not be read (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}).`);
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch { // not JSON: reported as queue_invalid
      throw new FactoryError('queue_invalid', `${QUEUE_FILE} is not valid JSON.`);
    }
    const parsed = queueSchema.safeParse(data);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
      throw new FactoryError('queue_invalid', `${QUEUE_FILE} is invalid: ${issues.join('; ')}.`);
    }
    return parsed.data;
  }

  async write(queue: QueueFile): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    await writeFileAtomic(this.path, Buffer.from(`${JSON.stringify(queue, null, 2)}\n`));
  }
}

// The names of a queue change: invalid_name, invalid_ticket.
export function checkRef(workspace: string, ticket: string): void {
  if (!WORKSPACE_NAME_PATTERN.test(workspace)) {
    throw new FactoryError('invalid_name', `workspace name must be ${WORKSPACE_NAME_DESCRIPTION}.`);
  }
  if (!TICKET_PATTERN.test(ticket)) {
    throw new FactoryError('invalid_ticket', `ticket must be ${TICKET_DESCRIPTION}.`);
  }
}

// A 1-based position, as a 0-based index; invalid_position otherwise.
export function checkPosition(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new FactoryError('invalid_position', `${name} must be a whole number from 1.`);
  }
  return value - 1;
}

// Puts the ticket in the queue at index (0-based; beyond the end: the end) and clears its last start
// error; returns its 1-based position.
export function insert(queue: QueueFile, ref: TicketRef, index: number): number {
  const position = Math.min(index, queue.entries.length);
  queue.entries.splice(position, 0, { workspace: ref.workspace, ticket: ref.ticket, queued_at: now() });
  queue.errors = queue.errors.filter((error) => !sameTicket(error, ref));
  return position + 1;
}

// The 0-based index of a queued ticket; not_queued otherwise.
export function queuedIndex(queue: QueueFile, workspace: string, ticket: string): number {
  const index = queue.entries.findIndex((entry) => sameTicket(entry, { workspace, ticket }));
  if (index < 0) {
    throw new FactoryError('not_queued', `${workspace}/${ticket} is not in the queue.`);
  }
  return index;
}

// ------------------------------------------------------------------ the plan revision's sidecars

// The sidecars' folder under the state directory: <state>/plan-revision/<ws>/<ticket>/.
export const REVISION_DIR = 'plan-revision';
// staged: the text a round is about to save and its intent (from intent_sha256 to new_sha256, the same
// for an unchanged text; the attempt it came from; the check it revised, by its sha256 and start);
// boundary: the re-check a round or a landing awaits, of the text of text_sha256, answered by a full
// check started after at; question: the coordinator question of a held plan, asked at asked_at about
// the text of text_sha256 (id: null until the ask answered).
const stagedSchema = z.strictObject({ intent_sha256: z.string(), new_sha256: z.string(), attempt: z.string(), check_sha256: z.string(), check_started_at: z.string() });
const boundarySchema = z.strictObject({ text_sha256: z.string(), at: timestamp, reason: z.enum(['after_revision', 'after_landing']) });
const questionSchema = z.strictObject({ text_sha256: z.string(), asked_at: timestamp, reason: z.string(), id: z.string().nullable() });
export type StagedRevision = z.infer<typeof stagedSchema>;
export type RecheckBoundary = z.infer<typeof boundarySchema>;
export type QuestionIntent = z.infer<typeof questionSchema>;

// One revision attempt as it is recorded: round, one-based (the round it would count as);
// saved_sha256, the text the round saved (the input's when unchanged), null when it saved none; error,
// redacted; skills and skills_omitted, the skills its session got from the revision's list and those left
// out (both there, also empty, when a list was in force; neither without one or without a session).
export interface RevisionAttempt extends SkillNames {
  at: string;
  round: number;
  findings: RevisionFinding[];
  tokens: GateTokens;
  input_sha256: string;
  saved_sha256: string | null;
  error: string | null;
}

const ATTEMPT_NAME = /^[0-9a-f]{16}\.revision-[1-9]\d*-[0-9a-f]{8}\.json$/;

// A regular file's text; undefined when it is missing, a link or anything else.
async function readRegular(path: string): Promise<string | undefined> {
  const stats = await lstat(path).catch(() => undefined);
  return stats?.isFile() === true ? readFile(path, 'utf8').catch(() => undefined) : undefined;
}

// The plan revision's private sidecars (folders 0700, files 0600, written atomically; a file that is
// missing, a link, not JSON or not of its form reads as none) and its attempts, recorded under the
// check's folder: <state>/checks/<ws>/<ticket>/<checkId>.revision-<round>-<attemptId>.json.
export class RevisionFiles {
  readonly root: string;
  readonly #checks: string;

  constructor(stateDir: string) {
    this.root = join(stateDir, REVISION_DIR);
    this.#checks = join(stateDir, 'checks');
  }

  // The ticket's folder; invalid_name, invalid_ticket for names that are not.
  dir(workspace: string, ticket: string): string {
    if (!WORKSPACE_NAME_PATTERN.test(workspace) || !TICKET_PATTERN.test(ticket)) {
      throw new FactoryError(WORKSPACE_NAME_PATTERN.test(workspace) ? 'invalid_ticket' : 'invalid_name', 'not a workspace name and a ticket key.');
    }
    return join(this.root, workspace, ticket);
  }

  async #write(ref: TicketRef, name: string, text: string): Promise<void> {
    const dir = this.dir(ref.workspace, ref.ticket);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFileAtomic(join(dir, name), Buffer.from(text, 'utf8'));
  }

  async #json<T>(ref: TicketRef, name: string, schema: z.ZodType<T>): Promise<T | undefined> {
    const text = await readRegular(join(this.dir(ref.workspace, ref.ticket), name));
    try {
      const parsed = text === undefined ? undefined : schema.safeParse(JSON.parse(text));
      return parsed?.success === true ? parsed.data : undefined;
    } catch { // not JSON: none, as a missing file
      return undefined;
    }
  }

  async #remove(ref: TicketRef, ...names: string[]): Promise<void> {
    for (const name of names) {
      await rm(join(this.dir(ref.workspace, ref.ticket), name), { force: true });
    }
  }

  async stage(ref: TicketRef, text: string, meta: StagedRevision): Promise<void> {
    await this.#write(ref, 'staged.md', text);
    await this.#write(ref, 'staged.json', `${JSON.stringify(meta, null, 2)}\n`);
  }

  async staged(ref: TicketRef): Promise<{ text: string; meta: StagedRevision } | undefined> {
    const meta = await this.#json(ref, 'staged.json', stagedSchema);
    const text = meta === undefined ? undefined : await readRegular(join(this.dir(ref.workspace, ref.ticket), 'staged.md'));
    return meta === undefined || text === undefined ? undefined : { text, meta };
  }

  unstage = (ref: TicketRef): Promise<void> => this.#remove(ref, 'staged.md', 'staged.json');
  writeBoundary = (ref: TicketRef, boundary: RecheckBoundary): Promise<void> => this.#write(ref, 'boundary.json', `${JSON.stringify(boundary, null, 2)}\n`);
  boundary = (ref: TicketRef): Promise<RecheckBoundary | undefined> => this.#json(ref, 'boundary.json', boundarySchema);
  removeBoundary = (ref: TicketRef): Promise<void> => this.#remove(ref, 'boundary.json');
  writeQuestion = (ref: TicketRef, intent: QuestionIntent): Promise<void> => this.#write(ref, 'question.json', `${JSON.stringify(intent, null, 2)}\n`);
  question = (ref: TicketRef): Promise<QuestionIntent | undefined> => this.#json(ref, 'question.json', questionSchema);
  removeQuestion = (ref: TicketRef): Promise<void> => this.#remove(ref, 'question.json');
  removeAll = (ref: TicketRef): Promise<void> => rm(this.dir(ref.workspace, ref.ticket), { recursive: true, force: true });

  // The tickets that have a sidecar folder.
  async tickets(): Promise<TicketRef[]> {
    const result: TicketRef[] = [];
    for (const workspace of (await readdir(this.root).catch(() => [] as string[])).filter((name) => WORKSPACE_NAME_PATTERN.test(name))) {
      for (const ticket of (await readdir(join(this.root, workspace)).catch(() => [] as string[])).filter((name) => TICKET_PATTERN.test(name))) {
        result.push({ workspace, ticket });
      }
    }
    return result;
  }

  // The name of an attempt's record, from the check sha256 it started from and its round.
  static attemptName(checkSha256: string, round: number, attemptId: string = randomUUID().replaceAll('-', '').slice(0, 8)): string {
    return `${checkSha256.slice(0, 16)}.revision-${round}-${attemptId}.json`;
  }

  #attemptPath(ref: TicketRef, name: string): string {
    this.dir(ref.workspace, ref.ticket);
    if (!ATTEMPT_NAME.test(name)) {
      throw new FactoryError('invalid_name', 'not the name of a revision attempt.');
    }
    return join(this.#checks, ref.workspace, ref.ticket, name);
  }

  async writeAttempt(ref: TicketRef, name: string, attempt: RevisionAttempt): Promise<void> {
    const path = this.#attemptPath(ref, name);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFileAtomic(path, Buffer.from(`${JSON.stringify(attempt, null, 2)}\n`));
  }

  async attempt(ref: TicketRef, name: string): Promise<RevisionAttempt | undefined> {
    const text = await readRegular(this.#attemptPath(ref, name));
    try {
      const value = text === undefined ? undefined : (JSON.parse(text) as Partial<RevisionAttempt> | null);
      // A record without its time, round and input is none, as a missing one.
      return typeof value?.at === 'string' && Number.isInteger(value.round) && typeof value.input_sha256 === 'string' ? (value as RevisionAttempt) : undefined;
    } catch { // not JSON: none, as a missing record
      return undefined;
    }
  }

  // The ticket's attempts, oldest first.
  async attempts(ref: TicketRef): Promise<RevisionAttempt[]> {
    this.dir(ref.workspace, ref.ticket);
    const names = (await readdir(join(this.#checks, ref.workspace, ref.ticket)).catch(() => [] as string[])).filter((name) => ATTEMPT_NAME.test(name));
    const found = await Promise.all(names.map((name) => this.attempt(ref, name)));
    return found.filter((attempt) => attempt !== undefined).sort((a, b) => a.at.localeCompare(b.at));
  }
}
