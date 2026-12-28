// The queue lives in <state>/queue.json. Plan revision sidecars and attempts support recovery.
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import * as z from 'zod/v4';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';
import { type GateTokens, now } from './jobs.js';
import type { RevisionAnswer } from './plan-revision-targeted.js';
import { sameTicket } from './queue-by-itself.js';
import { WORKSPACE_NAME_DESCRIPTION, WORKSPACE_NAME_PATTERN } from './registry.js';
import type { SkillNames } from './skills.js';
import type { RevisionFinding } from './task-check-codex.js';
import { TICKET_DESCRIPTION, TICKET_PATTERN, type TicketRef } from './task-file.js';

export const QUEUE_FILE = 'queue.json';
export const MIN_RUNNING = 1;
export const MAX_RUNNING = 20;

export const ON_LIMIT_RULES = ['resume-then-queue', 'resume-only', 'wait'] as const;
export type OnLimitRule = (typeof ON_LIMIT_RULES)[number];
export const DEFAULT_ON_LIMIT: OnLimitRule = 'resume-then-queue';

const timestamp = z.iso.datetime();
const workspaceName = z.string().regex(WORKSPACE_NAME_PATTERN);
const ticketKey = z.string().regex(TICKET_PATTERN);
const count = z.number().int().min(0);
// An outside Task edit resets this state. forced binds to the text, major count and check start.
// recheck_after tracks the lands_after dependencies whose landing requires a new check.
// Save apply before writing the Task so recovery can tell if the new text reached disk.
// asked_text_sha256 names the last text whose waiting findings were asked about.
const revisionSchema = z.strictObject({
  text_sha256: z.string(),
  rounds: count,
  failures: count,
  retry_at: timestamp.nullable(),
  recheck_after: z.array(z.strictObject({ workspace: workspaceName, ticket: ticketKey })),
  question_id: z.string().nullable(),
  asked_text_sha256: z.string().optional(),
  forced: z.strictObject({ text_sha256: z.string(), majors: count, at: timestamp }).nullable(),
  apply: z.strictObject({ intent_sha256: z.string(), new_sha256: z.string(), at: timestamp }).nullable(),
});
export type RevisionState = z.infer<typeof revisionSchema>;
const queueSchema = z.strictObject({
  version: z.literal(1),
  max_running: z.number().int().min(MIN_RUNNING).max(MAX_RUNNING),
  held: z.boolean(),
  hold_reason: z.string().nullable(),
  on_limit: z.enum(ON_LIMIT_RULES).default(DEFAULT_ON_LIMIT),
  entries: z.array(z.strictObject({
    workspace: workspaceName, ticket: ticketKey, queued_at: timestamp, force: z.literal(true).optional(),
    retry_at: timestamp.optional(), retries: z.number().int().min(1).optional(),
    revision: revisionSchema.nullable().optional(),
  })),
  errors: z.array(z.strictObject({ workspace: workspaceName, ticket: ticketKey, code: z.string(), message: z.string(), at: timestamp })),
  // Health uses this timestamp to detect a stalled queue. Set it before a queued start attempt.
  last_start: timestamp.optional(),
});
export type QueueFile = z.infer<typeof queueSchema>;
export type QueueEntry = QueueFile['entries'][number];
export type QueueError = QueueFile['errors'][number];

// A missing file means an empty queue at the configured limit. An invalid file blocks reads.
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
    } catch { // Invalid JSON is reported as queue_invalid.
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

export function checkRef(workspace: string, ticket: string): void {
  if (!WORKSPACE_NAME_PATTERN.test(workspace)) {
    throw new FactoryError('invalid_name', `workspace name must be ${WORKSPACE_NAME_DESCRIPTION}.`);
  }
  if (!TICKET_PATTERN.test(ticket)) {
    throw new FactoryError('invalid_ticket', `ticket must be ${TICKET_DESCRIPTION}.`);
  }
}

// Convert a one-based position to a zero-based index.
export function checkPosition(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new FactoryError('invalid_position', `${name} must be a whole number from 1.`);
  }
  return value - 1;
}

// Take a zero-based index and return a one-based position.
export function insert(queue: QueueFile, ref: TicketRef, index: number): number {
  const position = Math.min(index, queue.entries.length);
  queue.entries.splice(position, 0, { workspace: ref.workspace, ticket: ref.ticket, queued_at: now() });
  queue.errors = queue.errors.filter((error) => !sameTicket(error, ref));
  return position + 1;
}

export function queuedIndex(queue: QueueFile, workspace: string, ticket: string): number {
  const index = queue.entries.findIndex((entry) => sameTicket(entry, { workspace, ticket }));
  if (index < 0) {
    throw new FactoryError('not_queued', `${workspace}/${ticket} is not in the queue.`);
  }
  return index;
}

// Sidecars live in <state>/plan-revision/<workspace>/<ticket>/.
export const REVISION_DIR = 'plan-revision';
// Staging ties the intended write to the exact check it revises, even if the text is unchanged.
// A recheck boundary needs a check of text_sha256 started after at: a full one, or a follow-up where
// allow_follow_up stands and targeted revisions act.
// The question ID is null until the coordinator returns it.
const stagedSchema = z.strictObject({ intent_sha256: z.string(), new_sha256: z.string(), attempt: z.string(), check_sha256: z.string(), check_started_at: z.string() });
// The findings of a targeted revision that need a decision: how many, the queue row and the question.
// While they count, only a ready check answers the boundary. Both texts are finished and redacted, so
// a restart words them the same.
const waitsSchema = z.strictObject({ blockers: count, majors: count, row: z.string(), question: z.string() });
export type RevisionWaits = z.infer<typeof waitsSchema>;
// waits and allow_follow_up stand only on the note of an after_revision boundary, the second one when
// the revision was targeted.
const boundarySchema = z.strictObject({
  text_sha256: z.string(), at: timestamp, reason: z.enum(['after_revision', 'after_landing']), waits: waitsSchema.optional(), allow_follow_up: z.literal(true).optional(),
});
const questionSchema = z.strictObject({ text_sha256: z.string(), asked_at: timestamp, reason: z.string(), id: z.string().nullable() });
export type StagedRevision = z.infer<typeof stagedSchema>;
export type RecheckBoundary = z.infer<typeof boundarySchema>;
export type QuestionIntent = z.infer<typeof questionSchema>;

// round is one-based. saved_sha256 is null if no text was saved, or the input digest if kept.
// error is redacted. A session with a skill list records both lists, even when either is empty.
// A targeted revision that Codex answered has answers, and waits when a blocker or a major waits.
export interface RevisionAttempt extends SkillNames {
  at: string;
  round: number;
  findings: RevisionFinding[];
  tokens: GateTokens;
  input_sha256: string;
  saved_sha256: string | null;
  error: string | null;
  answers?: RevisionAnswer[];
  waits?: RevisionWaits;
}

const ATTEMPT_NAME = /^[0-9a-f]{16}\.revision-[1-9]\d*-[0-9a-f]{8}\.json$/;

async function readRegular(path: string): Promise<string | undefined> {
  const stats = await lstat(path).catch(() => undefined);
  return stats?.isFile() === true ? readFile(path, 'utf8').catch(() => undefined) : undefined;
}

// Missing, linked or invalid sidecars read as absent. Writes are atomic.
// Attempts live in <state>/checks/<workspace>/<ticket>/<checkId>.revision-<round>-<attemptId>.json.
export class RevisionFiles {
  readonly root: string;
  readonly #checks: string;

  constructor(stateDir: string) {
    this.root = join(stateDir, REVISION_DIR);
    this.#checks = join(stateDir, 'checks');
  }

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
    } catch { // Invalid JSON counts as an absent sidecar.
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

  async tickets(): Promise<TicketRef[]> {
    const result: TicketRef[] = [];
    for (const workspace of (await readdir(this.root).catch(() => [] as string[])).filter((name) => WORKSPACE_NAME_PATTERN.test(name))) {
      for (const ticket of (await readdir(join(this.root, workspace)).catch(() => [] as string[])).filter((name) => TICKET_PATTERN.test(name))) {
        result.push({ workspace, ticket });
      }
    }
    return result;
  }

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

  // The note of a revision takes waits as it stands here, so malformed waits make the attempt unreadable.
  async attempt(ref: TicketRef, name: string): Promise<RevisionAttempt | undefined> {
    const text = await readRegular(this.#attemptPath(ref, name));
    try {
      const value = text === undefined ? undefined : (JSON.parse(text) as Partial<RevisionAttempt> | null);
      return typeof value?.at === 'string' && Number.isInteger(value.round) && typeof value.input_sha256 === 'string' && waitsSchema.optional().safeParse(value.waits).success ? (value as RevisionAttempt) : undefined;
    } catch { // Invalid JSON counts as an absent attempt.
      return undefined;
    }
  }

  async attempts(ref: TicketRef): Promise<RevisionAttempt[]> {
    this.dir(ref.workspace, ref.ticket);
    const names = (await readdir(join(this.#checks, ref.workspace, ref.ticket)).catch(() => [] as string[])).filter((name) => ATTEMPT_NAME.test(name));
    const found = await Promise.all(names.map((name) => this.attempt(ref, name)));
    return found.filter((attempt) => attempt !== undefined).sort((a, b) => a.at.localeCompare(b.at));
  }
}
