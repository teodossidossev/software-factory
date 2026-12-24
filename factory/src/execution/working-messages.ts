// A message of the user to a job in working on the workflow engine: no command, no stop and no turn of
// its own by the workflow. The runner takes it (WorkflowDispatch.apply, then tellWorking), writes it to
// messages/<request ID>.json of the job's folder and wakes the live session, which puts it into the turn
// that runs or makes it the job's next turn before the iteration is published (src/turn-input.ts,
// src/session.ts). The file goes once the agent answered after the message (messageAnswered, called by
// the session's hooks: implementer-adapter.ts), so a Pause, a limit, a failed turn or a dead runner
// loses none: the job's next turn in working takes what waits here. A Report that a message
// followed, or that was out while one waited, is not lost by such a cut either: the iteration's outcome
// gets it from the job's log (unpublishedTexts). A job that is not in working takes a message by its own
// route (user-turns.ts), as does every classic run.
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

// The folder is made, never the job's own: a job reset meanwhile is not made again.
async function writeMessage(jobDir: string, id: string, message: string): Promise<void> {
  await mkdir(messagesDir(jobDir), { mode: 0o700 }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error;
    }
  });
  await writeFileAtomic(messagePath(jobDir, id), Buffer.from(JSON.stringify({ message })));
}

// The message of a file's text; undefined when it is none.
function messageOf(text: string): string | undefined {
  try {
    const value = JSON.parse(text) as { message?: unknown } | null;
    return typeof value?.message === 'string' ? value.message : undefined;
  } catch { // not JSON: no message
    return undefined;
  }
}

// The messages that wait in the job's folder, the oldest first (a request's ID starts with its time). A
// file that holds no message is logged and left; a folder or file that cannot be read rejects.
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

// The agent answered after the message: it waits no more. One already gone is nothing.
export async function messageAnswered(jobDir: string, id: string): Promise<void> {
  await rm(messagePath(jobDir, id), { force: true });
}

// The texts of an iteration not published yet (a Report, perhaps), as the job's events.jsonl (at path) has them
// before a run of its session: from the first text that a message of the user followed on, each text of a
// successful result, the newest first, as in the outcome of a turn that was not cut off (EarlierParts), so an
// answer the message changed never comes back without the newer one. A message followed a text when its prompt
// is the next one after the successful result, or when it was waiting as the part ended (LoggedMessages):
// a turn that is not cut off tells it before the texts are published. Empty when none did: the turn's end was
// handled, or it was cut off with no message waiting. The turns of MR preparation have the same iteration and
// count for nothing. left: the IDs of the messages that wait now, undefined when they cannot be read. A torn
// line is passed over; a log that cannot be read rejects.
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
        // A message told inside a part, before its result, leaves the part's text.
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

// Whether a message that accept() took waits, as the log tells it line by line: from its user_action, recorded
// while the job is in working, to the first answer after its prompt in the turn it was told in. Its file
// tells that only for now, not for an earlier cut: it is gone once a later turn answered. Not one of these: a
// message with a continuation in its prompt's marker (a stop's, sent by the workflow), and one that neither
// has a marked prompt nor is left (a Resume's message, whose user_action is recorded in working too).
class LoggedMessages {
  // The requests that can be such messages; undefined when those left are not known: every one can.
  readonly #taken: ReadonlySet<string> | undefined;
  readonly #waiting = new Set<string>();
  // Those that wait no more; the user_action of a message told at once can come after its answer.
  readonly #done = new Set<string>();
  // Those the turn under way was given, as the adapter's #unanswered.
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
  } catch { // the empty end of the log, or a line cut off by a crash
    return undefined;
  }
}

// The message is the job's: a quick fix ends, the Say is recorded once for its request, and the held
// request is retired, so the next runner does not carry it out again.
async function accept({ store }: WorkingPorts, job: Job, id: string): Promise<{ state: JobState; queued: boolean }> {
  const { workspace, ticket } = job;
  if (job.quick_fix !== undefined) {
    await store.jobs.write(withoutQuickFix(job));
  }
  await sayScope.run(id, () => recordSay(store.jobs, workspace, ticket, job.iteration));
  await retireSay(store.jobs.dir(workspace, ticket), id);
  return { state: job.state, queued: false };
}

// Takes a message (say: its request's ID and words) for a job in working, under the job's lock; undefined,
// and nothing changed, for a job in any other state. A session that takes no message any more (wake() is
// false: its last turn is being published, with the lock given up for its hooks) is waited for without the
// lock, the file removed so that no other turn takes it meanwhile; then the job is read once more. A job
// still in working then, or without a live session, keeps the message for its next turn.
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
