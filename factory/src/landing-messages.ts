// A workspace's messages after the merge (landing.steps of its workflow, src/workflow.ts): what the
// Archive stores of them in the job's folder (landing-messages.json, src/execution/archive.ts
// archiveWithFindings), and the sender that sf serve makes (src/auto-land-serve.ts).
//
// The record holds each message with its finished text, the name of its address, the tries made, the last
// one's time, the status (pending, sent or failed) and the reason of the last failure. The address itself
// stands in the environment file alone: it is read there when a message goes out (messageAddress), and no
// log, record, notification or error holds it. An error of a request is never logged as it came, because
// Node repeats the address in it; what may be said of a failure is one of the sentences of this file.
//
// The sender (LandingMessages) looks at the names of the archived job folders, reads each folder's record
// once and keeps in memory what is pending of a run whose log has its merge. A message is tried at once, five
// minutes later and fifteen minutes after that; the messages of one run go one after another, and one that
// fails does not hold the next. A try is written before its request begins, and without that line none
// begins: a message is sent three times at most. It can arrive twice, when sf serve ends between the answer
// and its line, or when the receiver took it and did not answer in time. After the third failure the user is
// told once.
import { constants } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { writeFileAtomic } from './atomic.js';
import { envFilePath, loadConfig, parseEnvFile } from './config.js';
import { FactoryError } from './errors.js';
import { scrubText } from './execution/auto-land.js';
import { verifyClaimHooks } from './execution/workflow-hooks.js';
import type { Job, JobStore } from './jobs.js';
import { type Landing, readLandings } from './landings.js';
import { type Notification, type NotifyConfig, type NotifyModeOf, type sendNotification, withNotifyMode } from './notify.js';
import { configDir, loadRegistry, type Workspace, type WorkspaceEntry } from './registry.js';
import { skillMembers } from './skills.js';
import { parseFrontMatter } from './task-file.js';
import { type EffectiveWorkflow, loadWorkflow, WorkflowError } from './workflow.js';
import { ADDRESS_NAME, MESSAGE_WORD } from './workflow-places.js';
import { validateWorkflowLayers, workflowSnapshotBytes } from './workflow-snapshot.js';
import { readEngineSettings } from './workspace-engine.js';

export const MESSAGES_FILE = 'landing-messages.json';
const MINUTE_MS = 60_000;
// The wait before the next try, by the tries made: from the last one's time.
const WAITS_MS = [0, 5 * MINUTE_MS, 15 * MINUTE_MS];
const MAX_TRIES = WAITS_MS.length;
// The one limit of a request, the reading of its answer included.
const REQUEST_MS = 10_000;
const MAX_ANSWER_BYTES = 1000;
const MAX_ANSWER_CHARS = 200;
// The shortest part of an address's user, password, path, query or fragment that is masked by itself.
const MIN_PART_CHARS = 8;
const REDACTED = '[redacted]';
// The name of an archived job folder (JobStore.archive): <ticket>.<stamp>.
const ARCHIVED_NAME = /\.\d{8}T\d{6}Z$/;
// The field that turns one of the two reviews off, as a refusal of the reviewers names it.
const REVIEW_SWITCH = /^steps\.(claude_review|codex_gate)\.enabled$/;

const time = z.string().refine((value) => Number.isFinite(Date.parse(value)));
const messageSchema = z.object({
  step: z.string().min(1), to: z.string().regex(ADDRESS_NAME), text: z.string(), attempts: z.int().min(0).max(MAX_TRIES), attempted_at: time.nullable(),
  status: z.enum(['pending', 'sent', 'failed']), reason: z.string().nullable(),
}).refine(({ attempts, attempted_at: at }) => (attempts === 0) === (at === null));
// created_at: the run's (job.json). Each step stands once, as in the workflow file (messageProblems): the
// tries are counted by entry, so a step with two entries would be sent more than MAX_TRIES times.
const recordSchema = z.object({
  version: z.literal(1), created_at: time, messages: z.array(messageSchema).refine((messages) => new Set(messages.map(({ step }) => step)).size === messages.length),
});
// What binds a record to its run, of the run's job.json.
const runSchema = z.object({ workspace: z.string(), ticket: z.string(), created_at: time });
type Message = z.output<typeof messageSchema>;
export type MessagesRecord = z.output<typeof recordSchema>;

// The code of an error, in brackets after a space; nothing for an error without one.
const inBrackets = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^\w+$/.test(code) ? ` (${code})` : '';
};

// The text of a regular file, opened without waiting for a writer; undefined for anything that is no
// regular file. Throws what the opening or the reading throws.
async function regularFile(path: string, flags = 0): Promise<string | undefined> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | flags);
  try {
    return (await file.stat()).isFile() ? await file.readFile('utf8') : undefined;
  } finally {
    await file.close();
  }
}

// An address with its value in the environment file as it is written there, which URL normalizes.
interface Address { url: URL; written: string }

async function readAddress(name: string): Promise<Address | undefined> {
  try {
    const path = envFilePath();
    const text = path === undefined ? undefined : await regularFile(path);
    const written = text === undefined ? undefined : parseEnvFile(text)[name];
    const url = written === undefined ? null : URL.parse(written);
    return url?.protocol === 'https:' ? { url, written: written! } : undefined;
  } catch { // no file, one that cannot be read or one with a malformed line: there is no address
    return undefined;
  }
}

// The https address under a name in the environment file (envFilePath), read each time, so a new line
// counts at once; a variable that only the environment has does not count. undefined for a file that is
// missing, turned off, unreadable or holds a line that is no KEY=VALUE, and for a value that is no https
// address.
export const messageAddress = async (name: string): Promise<URL | undefined> => (await readAddress(name))?.url;

type WorkspaceMessage = Pick<Message, 'step' | 'to' | 'text'>;

// A loaded workflow's messages in the file's order: the loader has checked that to and text are texts
// (messageProblems).
const messagesOf = ({ landing }: EffectiveWorkflow): WorkspaceMessage[] => (landing?.steps ?? []).map(({ id, to, text }) => ({ step: id, to: to as string, text: text as string }));

// The messages of a workspace's workflow as its files are at this moment, after the loader's own checks
// alone: enough for the warnings (src/workflow-warnings.ts), which stand beside the check that refuses a
// file, and to see whether there is a message at all (checkedMessages). Throws what loadWorkflow throws.
export const workspaceMessages = async (workspace: string, configRoot?: string): Promise<WorkspaceMessage[]> => messagesOf((await loadWorkflow(workspace, configRoot)).workflow);

// The same messages, once the files pass what sf workflow validate checks of them for an empty Task, on the
// workspace's engine and with its registry entry: also the plan revision's cap, the installed skills, the
// reviewers, the order of the steps and the quality floor (validateWorkflowLayers) and, on the workflow
// engine, each hook's script (verifyClaimHooks). A workspace without a message is asked for none of this; one
// that is not registered is checked as an entry without settings. Throws the WorkflowError of a refused file,
// and what the reading of the registry, of the engine's settings and of this process's settings throws.
async function checkedMessages(name: string, stateRoot: string): Promise<WorkspaceMessage[]> {
  const configRoot = configDir();
  if ((await workspaceMessages(name, configRoot)).length === 0) {
    return [];
  }
  const { workspaces } = await loadRegistry(configRoot);
  const entry: Partial<WorkspaceEntry> = Object.hasOwn(workspaces, name) ? workspaces[name]! : {};
  const { mode } = await readEngineSettings(name, stateRoot);
  const onWorkflow = mode === 'workflow';
  // The checkouts are not looked at.
  const workspace: Workspace = {
    name, readCheckout: entry.read_checkout ?? '', workCheckout: entry.read_checkout ?? '', ...(entry.test_command !== undefined ? { testCommand: entry.test_command } : {}),
    ...(entry.e2e_command !== undefined ? { e2eCommand: entry.e2e_command } : {}), ...(entry.last_review_skill !== undefined ? { lastReviewSkill: entry.last_review_skill } : {}),
  };
  const { loaded, settled, floorGaps } = await validateWorkflowLayers(workspace, loadConfig(), '', undefined, { configRoot, caps: { rounds: entry.plan_revision?.rounds }, members: () => skillMembers(), workflow: onWorkflow });
  if (onWorkflow) {
    const last = settled.layers.at(-1)!;
    await verifyClaimHooks(workflowSnapshotBytes(last.workflow, settled.reports.at(-1)!, floorGaps, workspace), configRoot).catch((error: unknown) => {
      throw error instanceof FactoryError && error.code === 'invalid_content' ? new WorkflowError([last.cite(['bindings', 'hooks'], error.message)]) : error;
    });
  }
  return messagesOf(loaded.workflow);
}

// The text with each {word} replaced by its value, the three characters that Slack reads as a link or a
// call escaped in the values alone, and without the spaces at its end.
export function finishedText(text: string, values: Readonly<Record<string, string>>): string {
  const escaped = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return text.replace(MESSAGE_WORD, (_word, name: string) => escaped(values[name] ?? '')).trimEnd();
}

// A JSON file of a job folder: undefined without one, 'broken' for a symbolic link, for anything else that
// is no regular file and for a file of another shape. Throws when the file could not be read.
async function readJson<T>(path: string, schema: z.ZodType<T>): Promise<T | 'broken' | undefined> {
  let text: string | undefined;
  try {
    text = await regularFile(path, constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return undefined;
    }
    if (code === 'ELOOP' || code === 'ENXIO') { // a symbolic link, a socket
      return 'broken';
    }
    throw error;
  }
  try {
    return text === undefined ? 'broken' : schema.parse(JSON.parse(text));
  } catch { // not JSON, or JSON of another shape: broken
    return 'broken';
  }
}

// The record of a job folder, as readJson gives it.
export const readMessages = (dir: string): Promise<MessagesRecord | 'broken' | undefined> => readJson(join(dir, MESSAGES_FILE), recordSchema);

// Whether the messages of an archived folder may go out: the record is of the run that the folder holds
// (its job.json), and the log of that run has a merge mark with a date. An archive that was cut off can
// leave a record that a later one, finding no such mark, moved along. Throws when job.json or the log could
// not be read, a log that readLandings skips for its size included.
async function ofMergedRun(dir: string, workspace: string, ticket: string, record: MessagesRecord): Promise<boolean> {
  const run = await readJson(join(dir, 'job.json'), runSchema);
  if (typeof run !== 'object' || run.workspace !== workspace || run.ticket !== ticket || Date.parse(run.created_at) !== Date.parse(record.created_at)) {
    return false;
  }
  const { status, landings } = await readLandings(join(dir, 'events.jsonl'));
  if (status !== 'read') {
    throw new Error('the job\'s log could not be read');
  }
  return landings.length > 0;
}

const writeMessages = (dir: string, record: MessagesRecord): Promise<void> => writeFileAtomic(join(dir, MESSAGES_FILE), Buffer.from(`${JSON.stringify(record, null, 2)}\n`));

// Stores the messages of the job's workspace in the job's folder, right before it moves to the archive.
// landing: the merge mark that the run's findings record goes by, 'unreadable' when the job's log could
// not be read; without one nothing is stored. A record of the same run that is there stays, and so does a
// broken one. Never throws: the archive goes on, with one line in the log.
export async function storeMessages(jobs: JobStore, job: Job, landing: Landing | 'unreadable' | undefined): Promise<void> {
  if (landing === undefined) {
    return;
  }
  try {
    const messages = await checkedMessages(job.workspace, dirname(jobs.root)).catch((error: unknown) => {
      if (landing === 'unreadable') { // no merge is known, so nothing is due
        return [];
      }
      throw error;
    });
    if (messages.length === 0) {
      return;
    }
    if (landing === 'unreadable') {
      throw new Error('the job\'s log could not be read');
    }
    const dir = jobs.dir(job.workspace, job.ticket);
    const kept = await readMessages(dir);
    if (kept === 'broken' || (kept !== undefined && Date.parse(kept.created_at) === Date.parse(job.created_at))) {
      return;
    }
    const task = await jobs.readTaskCopy(job.workspace, job.ticket);
    const values = { ticket: job.ticket, title: parseFrontMatter(task ?? '')?.get('title') ?? '', link: landing.mr?.url ?? job.mr?.url ?? '' };
    await writeMessages(dir, {
      version: 1, created_at: job.created_at,
      messages: messages.map(({ step, to, text }) => ({ step, to, text: finishedText(text, values), attempts: 0, attempted_at: null, status: 'pending', reason: null })),
    });
  } catch (error) {
    // Of a mistake in a workflow file only its place: a field's name there may be an address put in the wrong
    // place, so of the fields only a review's switch is named, whose refusal has no line.
    const place = error instanceof WorkflowError ? error.diagnostics[0] : undefined;
    const field = place?.line === undefined && REVIEW_SWITCH.test(place?.path ?? '') ? `: ${place!.path}` : '';
    console.error(place === undefined ? `The message after the merge of ${job.ticket} could not be stored${inBrackets(error)}.`
      : `The message after the merge of ${job.ticket} is not sent: the workflow file has a mistake at ${[place.file, place.line, place.column].filter((part) => part !== undefined).join(':')}${field}.`);
  }
}

// A text with its percent escapes decoded: a malformed one stays as it stands, and bytes that are no UTF-8
// become U+FFFD.
const decoded = (text: string): string => text.replace(/(?:%[0-9a-f]{2})+/gi, (escapes) => Buffer.from(escapes.replaceAll('%', ''), 'hex').toString('utf8'));

// The user and password of an address as an HTTP Basic credential; undefined without them. fetch refuses
// an address that holds them.
function basicCredential({ username, password }: URL): string | undefined {
  return username === '' && password === '' ? undefined : Buffer.from(`${decoded(username)}:${decoded(password)}`).toString('base64');
}

// What an answer must not repeat of an address: the address, its user, password, path and query, and of
// these and its fragment each part of MIN_PART_CHARS or more, split as it stands and once decoded: at the
// slashes, at & and =, and at every separator. Read from the text and not with URL, which normalizes it.
function addressSecrets(address: string): string[] {
  const [, authority = '', path = '', query = '', fragment = ''] = /^[^:]*:[/\\]*([^/\\?#]*)([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/s.exec(address) ?? [];
  const [, user = '', password = ''] = /^([^:]*):?(.*)@/s.exec(authority) ?? [];
  const parts = [user, password, path, query, fragment].flatMap((text) => [text, decoded(text)])
    .flatMap((text) => [text.replace(/^[/\\]+/, ''), ...[/[/\\]/, /[&=]/, /[/\\&=:;,?@#|]/].flatMap((separator) => text.split(separator))]);
  return [address, user, password, path === '/' ? '' : path, query, ...parts.filter((part) => part.length >= MIN_PART_CHARS)];
}

// The expression that finds a text in any spelling: each character as it stands or as its percent escape,
// and a + and a space as the same, as a form has them.
const anySpelling = (text: string): string => [...text].map((char) => (char === '+' || char === ' ' ? '(?:[ +]|%20|%2B)'
  : `(?:${char.replace(/[.*+?^${}()|[\]\\]/, '\\$&')}|${Buffer.from(char).toString('hex').replace(/../g, '%$&')})`)).join('');

// A text without the address it may repeat: its secrets (addressSecrets) as the environment file writes
// them and as URL does, and the credential the request carried, each as it stands and decoded, in any
// spelling and in capitals or not.
function masked(text: string, { url, written }: Address): string {
  const secrets = [...addressSecrets(written), ...addressSecrets(url.href), basicCredential(url) ?? ''].flatMap((secret) => [secret, decoded(secret)]).filter((secret) => secret !== '');
  // Each secret is looked for in the whole text, so that nothing is left of one that overlaps another.
  const hidden = new Array<boolean>(text.length).fill(false);
  for (const secret of new Set(secrets)) {
    for (const { 0: found, index } of text.matchAll(new RegExp(anySpelling(secret), 'gi'))) {
      hidden.fill(true, index, index + found.length);
    }
  }
  return hidden.map((hide, index) => (!hide ? text[index] : hidden[index - 1] === true ? '' : REDACTED)).join('');
}

// The whole answer when it is one line of at most MAX_ANSWER_CHARS; undefined for any other one and for one
// that breaks off. No more than MAX_ANSWER_BYTES are taken from the body, and an answer that fills them has
// more than MAX_ANSWER_CHARS, so its end is not looked for. late rejects when the request's time is over.
async function shortAnswer(response: Response, late: Promise<never>): Promise<string | undefined> {
  const chunks: Uint8Array[] = [];
  let whole = false;
  let reader: ReadableStreamBYOBReader | undefined;
  try {
    reader = response.body?.getReader({ mode: 'byob' });
    for (let left = MAX_ANSWER_BYTES; reader !== undefined && left > 0;) {
      const { done, value } = await Promise.race([reader.read(new Uint8Array(left)), late]);
      if (done) {
        whole = true;
        break;
      }
      chunks.push(value);
      left -= value.byteLength;
    }
  } catch { // broke off, or too late: the answer is not told
  }
  if (!whole) {
    void reader?.cancel().catch(() => undefined);
    return undefined;
  }
  const line = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
  // No control character but a tab, and no line or paragraph separator.
  return line.trim() === '' || line.length > MAX_ANSWER_CHARS || /[^\P{Cc}\t]|[\p{Zl}\p{Zp}]/u.test(line) ? undefined : line;
}

// One request: the text POSTed to the address, no redirect followed, REQUEST_MS in all. undefined for an
// answer 2xx, else the reason of the failure. An error's code that repeats a part of the address is left out.
async function post(send: typeof fetch, address: Address, text: string): Promise<string | undefined> {
  const url = new URL(address.url);
  [url.username, url.password] = ['', ''];
  const credential = basicCredential(address.url);
  const controller = new AbortController();
  const late = new Promise<never>((_resolve, reject) => controller.signal.addEventListener('abort', () => reject(new Error('late')), { once: true }));
  late.catch(() => undefined);
  const timer = setTimeout(() => controller.abort(), REQUEST_MS);
  try {
    const response = await Promise.race([late, send(url, {
      method: 'POST', redirect: 'manual', signal: controller.signal, body: JSON.stringify({ text }),
      headers: { 'content-type': 'application/json', ...(credential === undefined ? {} : { authorization: `Basic ${credential}` }) },
    })]);
    if (response.status >= 200 && response.status < 300) {
      void response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const answer = await shortAnswer(response, late);
    return `The address answered ${response.status}${answer === undefined ? '.' : `: ${scrubText(masked(answer, address))}`}`;
  } catch (error) {
    if (controller.signal.aborted) {
      return 'No answer within ten seconds.';
    }
    const { code, cause } = (error ?? {}) as { code?: unknown; cause?: { code?: unknown } | null };
    const named = [code, cause?.code].find((each): each is string => typeof each === 'string' && /^[A-Z0-9_]+$/.test(each) && masked(each, address) === each);
    return `The address could not be reached${named === undefined ? '' : ` (${named})`}.`;
  } finally {
    clearTimeout(timer);
  }
}

// The folders in a folder, by name; none when it does not exist.
async function folders(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
}

// What the sender uses: the folder of the jobs, the request, the clock, and the notifications' setting of a
// workspace, configuration and sending.
export interface MessagePorts {
  jobsDir: string;
  fetch: typeof fetch;
  now: () => Date;
  notifyModeOf: NotifyModeOf;
  notifyConfig: NotifyConfig;
  sendNotification: typeof sendNotification;
}

// A record with a message that is pending. unsaved: the message whose outcome record holds and the file
// does not, while its line could not be written.
interface Pending { workspace: string; name: string; dir: string; record: MessagesRecord; unsaved?: number | undefined }

export class LandingMessages {
  readonly #ports: MessagePorts;
  // By workspace, the archived folders whose record was read or that have none.
  readonly #met = new Map<string, ReadonlySet<string>>();
  // By folder.
  readonly #pending = new Map<string, Pending>();
  // The failures that were logged and hold on, each logged once until what failed works.
  readonly #failing = new Set<string>();
  #looking: Promise<void> | undefined;
  #stopped = false;

  constructor(ports: MessagePorts) {
    this.#ports = ports;
  }

  // One look: the records of new archived folders read, and every try that is due made. While one runs,
  // that one. Never rejects.
  look(): Promise<void> {
    if (this.#stopped) {
      return Promise.resolve();
    }
    this.#looking ??= this.#look().finally(() => {
      this.#looking = undefined;
    });
    return this.#looking;
  }

  // No further request begins, also not one whose try is written.
  stop(): void {
    this.#stopped = true;
  }

  async #look(): Promise<void> {
    const { jobsDir } = this.#ports;
    for (const workspace of await this.#attempt(jobsDir, 'The folder of the jobs could not be read for the messages after the merge', () => folders(jobsDir)) ?? []) {
      await this.#find(workspace);
    }
    for (const [dir, entry] of [...this.#pending]) {
      await this.#send(entry);
      if (entry.unsaved === undefined && entry.record.messages.every(({ status }) => status !== 'pending')) {
        this.#pending.delete(dir);
      }
    }
  }

  // work's result; undefined when it failed, which is logged once until it works. what: the line, without
  // its code. No work here touches the address.
  async #attempt<T>(key: string, what: string, work: () => Promise<T>): Promise<T | undefined> {
    try {
      const result = await work();
      this.#failing.delete(key);
      return result;
    } catch (error) {
      if (!this.#failing.has(key)) {
        this.#failing.add(key);
        console.error(`${what}${inBrackets(error)}.`);
      }
      return undefined;
    }
  }

  // The workspace's archived folders not met yet: a record with a pending message is kept when it is of a
  // merged run (ofMergedRun), a folder without a record or with a broken one is left alone, and one that
  // could not be read is read again at the next look.
  async #find(workspace: string): Promise<void> {
    const root = join(this.#ports.jobsDir, workspace);
    const names = await this.#attempt(root, `The archived jobs of ${workspace} could not be read for the messages after the merge`, () => folders(root));
    if (names === undefined) {
      return;
    }
    const before = this.#met.get(workspace);
    const met = new Set<string>();
    for (const name of names.filter((each) => ARCHIVED_NAME.test(each))) {
      const dir = join(root, name);
      if (before?.has(name) !== true) {
        const read = await this.#attempt(dir, `${workspace}/${name}: its messages after the merge could not be read`, async () => {
          const record = await readMessages(dir);
          return { due: typeof record === 'object' && record.messages.some(({ status }) => status === 'pending')
            && await ofMergedRun(dir, workspace, name.replace(ARCHIVED_NAME, ''), record) ? record : undefined };
        });
        if (read === undefined) {
          continue;
        }
        if (read.due !== undefined) {
          this.#pending.set(dir, { workspace, name, dir, record: read.due });
        }
      }
      met.add(name);
    }
    this.#met.set(workspace, met);
    for (const [dir, entry] of this.#pending) { // a folder that is gone has nothing to send
      if (entry.workspace === workspace && !met.has(entry.name)) {
        this.#pending.delete(dir);
      }
    }
  }

  // The record with a message changed.
  #with(entry: Pending, index: number, change: Partial<Message>): MessagesRecord {
    return { ...entry.record, messages: entry.record.messages.map((message, at) => (at === index ? { ...message, ...change } : message)) };
  }

  // The record written; whether it was.
  async #write(entry: Pending, record: MessagesRecord): Promise<boolean> {
    return await this.#attempt(entry.dir, `${entry.workspace}/${entry.name}: the record of its messages after the merge could not be written`, () => writeMessages(entry.dir, record).then(() => true)) === true;
  }

  // The messages of one record in their order, each tried when it is due. After a line that could not be
  // written nothing more of the record is sent: the next look begins with that line.
  async #send(entry: Pending): Promise<void> {
    if (!(await this.#save(entry))) {
      return;
    }
    for (const [index, { step, to, text, status, attempts, attempted_at: at }] of entry.record.messages.entries()) {
      if (this.#stopped) {
        return;
      }
      const now = this.#ports.now();
      const cutOff = attempts >= MAX_TRIES; // sf serve ended during the last try
      if (status !== 'pending' || (!cutOff && at !== null && now.getTime() < Date.parse(at) + WAITS_MS[attempts]!)) {
        continue;
      }
      if (cutOff) {
        entry.record = this.#with(entry, index, { status: 'failed', reason: 'It may have been sent.' });
      } else {
        const tried = this.#with(entry, index, { attempts: attempts + 1, attempted_at: now.toISOString() });
        if (!(await this.#write(entry, tried))) {
          return;
        }
        entry.record = tried;
        const address = await readAddress(to);
        if (this.#stopped) {
          return;
        }
        const reason = address === undefined ? `${to} has no https address in auth.env.` : await post(this.#ports.fetch, address, text);
        if (reason !== undefined) {
          console.error(`${entry.workspace}/${entry.name}: the message ${step} was not sent, try ${attempts + 1} of ${MAX_TRIES}: ${reason}`);
        }
        entry.record = this.#with(entry, index, reason === undefined ? { status: 'sent', reason: null } : { status: attempts + 1 < MAX_TRIES ? 'pending' : 'failed', reason });
      }
      entry.unsaved = index;
      if (!(await this.#save(entry))) {
        return;
      }
    }
  }

  // The outcome that is not in the file yet, written, and the user told of a failed message once it is.
  // Whether nothing is left to write.
  async #save(entry: Pending): Promise<boolean> {
    const { unsaved } = entry;
    if (unsaved === undefined) {
      return true;
    }
    if (!(await this.#write(entry, entry.record))) {
      return false;
    }
    entry.unsaved = undefined;
    const message = entry.record.messages[unsaved]!;
    if (message.status === 'failed') {
      await this.#tell(entry, message);
    }
    return true;
  }

  // The one notification of a message that was not sent, as the workspace's notify setting has it. A
  // failure is logged, never thrown.
  async #tell({ workspace, name }: Pending, { step, reason }: Message): Promise<void> {
    const full: Notification = { title: `${name.replace(ARCHIVED_NAME, '')}: Message not sent`, body: `${step}: ${reason}\n${workspace}`, priority: 'high', tags: 'warning' };
    try {
      const notification = withNotifyMode(full, await this.#ports.notifyModeOf(workspace), `${workspace} · message`);
      for (const result of notification === undefined ? [] : await this.#ports.sendNotification(notification, this.#ports.notifyConfig)) {
        if (result.status === 'failed') {
          console.error(`${workspace}/${name}: the notification of its message via ${result.channel} failed: ${result.message}`);
        }
      }
    } catch (error) {
      console.error(`${workspace}/${name}: the notification of its message failed${inBrackets(error)}.`);
    }
  }
}
