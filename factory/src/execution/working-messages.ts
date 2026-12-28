// Queue messages for a working workflow job in messages/<request ID>.json.
// Keep each file until the agent answers so an interrupted turn can deliver it again.
// Recover unpublished report text from the log when a message follows it.
import type { SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '../atomic.js';
import type { Job, JobState } from '../jobs.js';
import { checkLastReviewSend } from '../last-review-choices.js';
import { withoutQuickFix } from '../quick-fix.js';
import { answered, retireSay, sayMarker, sayRequestOf, sayScope } from '../runner.js';
import { assistantText, joinedTexts, partText, type WaitingMessage } from '../turn-input.js';
import { recordSay } from '../user-actions.js';
import { type JobScope, type JobStorePort, type LivePort, lockedJob, type LockPort } from './ports.js';

export interface WorkingPorts {
  store: JobStorePort;
  locks: LockPort;
  sessions: Pick<LivePort, 'live'>;
}

const messagesDir = (jobDir: string): string => join(jobDir, 'messages');
const messagePath = (jobDir: string, id: string): string => join(messagesDir(jobDir), `${id}.json`);

// Create just the message folder so a reset job's directory cannot be recreated here.
async function writeMessage(jobDir: string, id: string, message: string): Promise<void> {
  await mkdir(messagesDir(jobDir), { mode: 0o700 }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error;
    }
  });
  await writeFileAtomic(messagePath(jobDir, id), Buffer.from(JSON.stringify({ message })));
}

function messageOf(text: string): string | undefined {
  try {
    const value = JSON.parse(text) as { message?: unknown } | null;
    return typeof value?.message === 'string' ? value.message : undefined;
  } catch { // Invalid JSON yields no message.
    return undefined;
  }
}

// Request IDs sort by time. Skip files that vanish during the read and leave malformed
// messages on disk. Other read errors reject.
export async function waitingMessages(jobDir: string): Promise<WaitingMessage[]> {
  const gone = (error: unknown): undefined => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  };
  const names = (await readdir(messagesDir(jobDir)).catch(gone)) ?? [];
  const waiting: WaitingMessage[] = [];
  for (const id of names.filter((name) => name.endsWith('.json') && !name.startsWith('.')).map((name) => name.slice(0, -'.json'.length)).sort()) {
    const file = await readFile(messagePath(jobDir, id), 'utf8').catch(gone);
    const text = file === undefined ? undefined : messageOf(file);
    if (text !== undefined) {
      waiting.push({ id, text, say: sayMarker(id, undefined) });
    } else if (file !== undefined) {
      console.error(`messages: ${id}.json holds no message; it is left where it is.`);
    }
  }
  return waiting;
}

export async function messageAnswered(jobDir: string, id: string): Promise<void> {
  await rm(messagePath(jobDir, id), { force: true });
}

// Whether the log already holds the prompt of this continuation's Say. A cut before the turn's first
// answer makes the replay send the same prompt again. Messages that wait for a working job have no
// continuation and are not looked for. A log that cannot be read rejects.
export async function promptedBefore(path: string, say: string | undefined): Promise<boolean> {
  if (sayRequestOf(say)?.continuation === undefined) {
    return false;
  }
  const log = await readFile(path, 'utf8').catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
    return '';
  });
  return log.split('\n').map(recordOf).some((record) => typeof record?.prompt === 'string' && record.say === say);
}

// Start with the first successful result that had a Say waiting or was followed by a Say.
// Include later answers so revisions survive. Return newest first and skip MR preparation.
// Pass undefined for left when waiting message IDs could not be read.
export async function unpublishedTexts(path: string, iteration: number, left: readonly string[] | undefined): Promise<string> {
  const records = (await readFile(path, 'utf8')).split('\n').map(recordOf).filter((record) => record !== undefined);
  let texts = '';
  let text = '';
  let result: SDKResultMessage | undefined;
  let attempt: unknown;
  let preparing = false;
  const messages = new LoggedMessages(records, left);
  const partEnds = (followed: boolean): void => {
    if (result !== undefined && !preparing && (followed || messages.waiting || texts !== '')) {
      texts = joinedTexts(partText(text, result), texts);
    }
  };
  for (const record of records) {
    if (record.state !== undefined) {
      partEnds(false);
      [text, result, preparing] = ['', undefined, record.state?.to === 'preparing_mr'];
    } else if (record.type === undefined && record.iteration === iteration) {
      if (typeof record.prompt === 'string') {
        partEnds(record.by === 'user' && record.say !== undefined);
        // Keep text when a prompt arrives inside the same unfinished turn.
        [text, result, attempt] = [result === undefined && record.attempt === attempt ? text : '', undefined, record.attempt];
      } else if (record.message?.type === 'result') {
        result = record.message;
      } else if (record.message !== undefined) {
        text = assistantText(record.message) || text;
      }
    }
    messages.see(record);
  }
  partEnds(false);
  return texts;
}

// Accumulate pending messages from the log. A file can be gone because a later turn answered.
// A marked prompt can identify a delivered message even when its file is gone.
// A continuation's prompt retires that request from the pending set.
class LoggedMessages {
  // Resume can log a Say too. Require a queued file or marked prompt when the files were readable.
  readonly #taken: ReadonlySet<string> | undefined;
  readonly #waiting = new Set<string>();
  // A message delivered immediately can be answered before its user_action is logged.
  readonly #done = new Set<string>();
  readonly #given = new Set<string>();
  #attempt: unknown;
  #working = false;

  constructor(records: readonly LogRecord[], left: readonly string[] | undefined) {
    const told = records.map((record) => sayRequestOf(record.say)).filter((marker) => marker !== undefined).map((marker) => marker.request);
    this.#taken = left === undefined ? undefined : new Set([...left, ...told]);
  }

  get waiting(): boolean {
    return this.#waiting.size > 0;
  }

  see(record: LogRecord): void {
    if (record.state !== undefined) {
      this.#working = record.state?.to === 'working';
    } else if (record.type === 'user_action' && record.action === 'say' && typeof record.request === 'string') {
      if (this.#working && !this.#done.has(record.request) && this.#taken?.has(record.request) !== false) {
        this.#waiting.add(record.request);
      }
    } else if (typeof record.prompt === 'string') {
      this.#prompt(record);
    } else if (answered(record.message)) {
      this.#given.forEach((id) => this.#end(id));
      this.#given.clear();
    }
  }

  #prompt({ say, attempt }: LogRecord): void {
    if (attempt !== this.#attempt) {
      this.#given.clear();
      this.#attempt = attempt;
    }
    const marker = sayRequestOf(say);
    if (marker?.continuation !== undefined) {
      this.#end(marker.request);
    } else if (marker !== undefined) {
      this.#given.add(marker.request);
    }
  }

  #end(id: string): void {
    this.#waiting.delete(id);
    this.#done.add(id);
  }
}

interface LogRecord { type?: unknown; action?: unknown; request?: unknown; iteration?: unknown; state?: { to?: unknown } | null; prompt?: unknown; by?: unknown; say?: unknown; attempt?: unknown; message?: SDKMessage }

function recordOf(line: string): LogRecord | undefined {
  try {
    return (JSON.parse(line) as LogRecord | null) ?? undefined;
  } catch { // Skip malformed log lines, including an empty or torn last line.
    return undefined;
  }
}

// Retire the held request so runner pickup cannot deliver it again.
async function accept({ store }: WorkingPorts, job: Job, id: string): Promise<{ state: JobState; queued: boolean }> {
  const { workspace, ticket } = job;
  if (job.quick_fix !== undefined) {
    await store.jobs.write(withoutQuickFix(job));
  }
  await sayScope.run(id, () => recordSay(store.jobs, workspace, ticket, job.iteration));
  await retireSay(store.jobs.dir(workspace, ticket), id);
  return { state: job.state, queued: false };
}

// Return undefined if the job is outside working. If the session is publishing and declines
// the message, remove its file so no other turn takes it. Wait outside the lock and retry once.
export function tellWorking(ports: WorkingPorts, scope: JobScope, say: { id: string; message: string }): Promise<{ state: JobState; queued: boolean } | undefined> {
  const { store, locks, sessions } = ports;
  const { workspace, ticket } = scope;
  const dir = store.jobs.dir(workspace, ticket);
  return lockedJob(locks, scope, async () => {
    for (let last = false; ; last = true) {
      const job = await store.jobs.read(workspace, ticket);
      if (job?.state !== 'working') {
        return undefined;
      }
      await checkLastReviewSend(store.jobs, job, say.message);
      await writeMessage(dir, say.id, say.message);
      const session = sessions.live.get(`${workspace}/${ticket}`)?.session;
      if (session === undefined || session.wake() || last) {
        return accept(ports, job, say.id);
      }
      await messageAnswered(dir, say.id);
      const ended = session.ended;
      await (locks.unlocked === undefined ? ended : locks.unlocked(() => ended));
    }
  });
}
