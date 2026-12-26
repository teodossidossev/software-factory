// Stage messages in landing-messages.json before archiving and send them after a verified merge.
// Resolve addresses from the environment files for every try. Store only the address name.
// Keep webhook URLs out of logs, records, notifications and errors.
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import { loadConfig } from './config.js';
import { FactoryError } from './errors.js';
import { scrubText } from './execution/auto-land.js';
import { verifyClaimHooks } from './execution/workflow-hooks.js';
import type { Job, JobStore } from './jobs.js';
import {
  type Address, ARCHIVED_NAME, finishedText, folders, MAX_TRIES, type Message, messageAddress, messageNextAt, MESSAGES_FILE, type MessagesRecord, noAddressReason, readAddress, readJson, readMessages,
  runSchema,
} from './landing-message-parts.js';
import { type Landing, readLandings } from './landings.js';
import { type Notification, type NotifyConfig, type NotifyModeOf, type sendNotification, withNotifyMode } from './notify.js';
import { configDir, loadRegistry, type Workspace, type WorkspaceEntry } from './registry.js';
import { skillMembers } from './skills.js';
import { parseFrontMatter } from './task-file.js';
import { type EffectiveWorkflow, loadWorkflow, WorkflowError } from './workflow.js';
import { validateWorkflowLayers, workflowSnapshotBytes } from './workflow-snapshot.js';

export { finishedText, messageAddress, MESSAGES_FILE, type MessagesRecord, readMessages };

// The deadline includes reading the response body.
const REQUEST_MS = 10_000;
const MAX_ANSWER_BYTES = 1000;
const MAX_ANSWER_CHARS = 200;
// Minimum length for redacting a piece of a URL component on its own.
const MIN_PART_CHARS = 8;
const REDACTED = '[redacted]';
const REVIEW_SWITCH = /^steps\.(claude_review|codex_gate)\.enabled$/;

const inBrackets = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^\w+$/.test(code) ? ` (${code})` : '';
};

type WorkspaceMessage = Pick<Message, 'step' | 'to' | 'text'>;

// messageProblems checks that to and text are strings before the loader returns.
const messagesOf = ({ landing }: EffectiveWorkflow): WorkspaceMessage[] => (landing?.steps ?? []).map(({ id, to, text }) => ({ step: id, to: to as string, text: text as string }));

// Read messages with the loader's checks only. Full workflow and hook validation is separate.
export const workspaceMessages = async (workspace: string, configRoot?: string): Promise<WorkspaceMessage[]> => messagesOf((await loadWorkflow(workspace, configRoot)).workflow);

// Apply workflow and hook checks for an empty Task only when there are messages.
async function checkedMessages(name: string): Promise<WorkspaceMessage[]> {
  const configRoot = configDir();
  if ((await workspaceMessages(name, configRoot)).length === 0) {
    return [];
  }
  const { workspaces } = await loadRegistry(configRoot);
  const entry: Partial<WorkspaceEntry> = Object.hasOwn(workspaces, name) ? workspaces[name]! : {};
  const workspace: Workspace = {
    name, readCheckout: entry.read_checkout ?? '', workCheckout: entry.read_checkout ?? '', ...(entry.test_command !== undefined ? { testCommand: entry.test_command } : {}),
    ...(entry.e2e_command !== undefined ? { e2eCommand: entry.e2e_command } : {}), ...(entry.last_review_skill !== undefined ? { lastReviewSkill: entry.last_review_skill } : {}),
  };
  const { loaded, settled, floorGaps } = await validateWorkflowLayers(workspace, loadConfig(), '', undefined, { configRoot, caps: { rounds: entry.plan_revision?.rounds }, members: () => skillMembers() });
  const last = settled.layers.at(-1)!;
  await verifyClaimHooks(workflowSnapshotBytes(last.workflow, settled.reports.at(-1)!, floorGaps, workspace), configRoot).catch((error: unknown) => {
    throw error instanceof FactoryError && error.code === 'invalid_content' ? new WorkflowError([last.cite(['bindings', 'hooks'], error.message)]) : error;
  });
  return messagesOf(loaded.workflow);
}

// An interrupted archive can leave messages from an earlier run in the same job directory.
// Require a matching run and a dated merge mark. Retry the check if the log cannot be scanned.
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

// Call before moving the job into the archive. Keep a broken record or one for the same run.
// An unreadable merge log blocks staging. Report it only if workflow checks found messages.
// Staging failures never interrupt archiving.
export async function storeMessages(jobs: JobStore, job: Job, landing: Landing | 'unreadable' | undefined): Promise<void> {
  if (landing === undefined) {
    return;
  }
  try {
    const messages = await checkedMessages(job.workspace).catch((error: unknown) => {
      if (landing === 'unreadable') {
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
    // A diagnostic path can contain a misplaced address. Allow only the known review switches.
    const place = error instanceof WorkflowError ? error.diagnostics[0] : undefined;
    const field = place?.line === undefined && REVIEW_SWITCH.test(place?.path ?? '') ? `: ${place!.path}` : '';
    console.error(place === undefined ? `The message after the merge of ${job.ticket} could not be stored${inBrackets(error)}.`
      : `The message after the merge of ${job.ticket} is not sent: the workflow file has a mistake at ${[place.file, place.line, place.column].filter((part) => part !== undefined).join(':')}${field}.`);
  }
}

// Decode valid escapes even next to malformed ones. Replace invalid UTF-8.
const decoded = (text: string): string => text.replace(/(?:%[0-9a-f]{2})+/gi, (escapes) => Buffer.from(escapes.replaceAll('%', ''), 'hex').toString('utf8'));

// fetch rejects URLs with credentials, so pass them in the Authorization header.
function basicCredential({ username, password }: URL): string | undefined {
  return username === '' && password === '' ? undefined : Buffer.from(`${decoded(username)}:${decoded(password)}`).toString('base64');
}

// Use the original text to find address components that URL normalization can change.
function addressSecrets(address: string): string[] {
  const [, authority = '', path = '', query = '', fragment = ''] = /^[^:]*:[/\\]*([^/\\?#]*)([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/s.exec(address) ?? [];
  const [, user = '', password = ''] = /^([^:]*):?(.*)@/s.exec(authority) ?? [];
  const parts = [user, password, path, query, fragment].flatMap((text) => [text, decoded(text)])
    .flatMap((text) => [text.replace(/^[/\\]+/, ''), ...[/[/\\]/, /[&=]/, /[/\\&=:;,?@#|]/].flatMap((separator) => text.split(separator))]);
  return [address, user, password, path === '/' ? '' : path, query, ...parts.filter((part) => part.length >= MIN_PART_CHARS)];
}

// Match literal and percent-encoded characters. Allow spaces and plus signs to match each other.
const anySpelling = (text: string): string => [...text].map((char) => (char === '+' || char === ' ' ? '(?:[ +]|%20|%2B)'
  : `(?:${char.replace(/[.*+?^${}()|[\]\\]/, '\\$&')}|${Buffer.from(char).toString('hex').replace(/../g, '%$&')})`)).join('');

// Redact both URL forms, the Basic credential, user, password, path, query and long fragments.
// Include decoded forms.
function masked(text: string, { url, written }: Address): string {
  const secrets = [...addressSecrets(written), ...addressSecrets(url.href), basicCredential(url) ?? ''].flatMap((secret) => [secret, decoded(secret)]).filter((secret) => secret !== '');
  // Match against the original text so overlapping secrets are fully covered.
  const hidden = new Array<boolean>(text.length).fill(false);
  for (const secret of new Set(secrets)) {
    for (const { 0: found, index } of text.matchAll(new RegExp(anySpelling(secret), 'gi'))) {
      hidden.fill(true, index, index + found.length);
    }
  }
  return hidden.map((hide, index) => (!hide ? text[index] : hidden[index - 1] === true ? '' : REDACTED)).join('');
}

// Only report a complete short line. Stop reading at the byte cap or the request deadline.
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
  } catch { // The read failed or timed out. Omit the response body.
  }
  if (!whole) {
    void reader?.cancel().catch(() => undefined);
    return undefined;
  }
  const line = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
  return line.trim() === '' || line.length > MAX_ANSWER_CHARS || /[^\P{Cc}\t]|[\p{Zl}\p{Zp}]/u.test(line) ? undefined : line;
}

// Return undefined on success. Never follow redirects.
// A thrown request error can include the webhook URL, so keep only a safe code if available.
// HTTP refusals give the status and may include a redacted response line.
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

export interface MessagePorts {
  jobsDir: string;
  fetch: typeof fetch;
  now: () => Date;
  notifyModeOf: NotifyModeOf;
  notifyConfig: NotifyConfig;
  sendNotification: typeof sendNotification;
}

// unsaved is the index of the message whose outcome could not be written to disk.
interface Pending { workspace: string; name: string; dir: string; record: MessagesRecord; unsaved?: number | undefined }

export class LandingMessages {
  readonly #ports: MessagePorts;
  // By workspace, folders whose records need no further reads while present.
  readonly #met = new Map<string, ReadonlySet<string>>();
  readonly #pending = new Map<string, Pending>();
  readonly #failing = new Set<string>();
  #looking: Promise<void> | undefined;
  #stopped = false;

  constructor(ports: MessagePorts) {
    this.#ports = ports;
  }

  // Share an in-flight scan so two callers cannot send the same pending message.
  // Read and write failures are logged without rejecting the scan.
  look(): Promise<void> {
    if (this.#stopped) {
      return Promise.resolve();
    }
    this.#looking ??= this.#look().finally(() => {
      this.#looking = undefined;
    });
    return this.#looking;
  }

  // Stop new requests even if the attempt has already been written to disk.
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

  // Log each failure once until it clears. Use only for work whose errors contain no webhook URL.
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
    for (const [dir, entry] of this.#pending) {
      if (entry.workspace === workspace && !met.has(entry.name)) {
        this.#pending.delete(dir);
      }
    }
  }

  #with(entry: Pending, index: number, change: Partial<Message>): MessagesRecord {
    return { ...entry.record, messages: entry.record.messages.map((message, at) => (at === index ? { ...message, ...change } : message)) };
  }

  async #write(entry: Pending, record: MessagesRecord): Promise<boolean> {
    return await this.#attempt(entry.dir, `${entry.workspace}/${entry.name}: the record of its messages after the merge could not be written`, () => writeMessages(entry.dir, record).then(() => true)) === true;
  }

  // Persist each try before sending to cap requests across restarts. A lost outcome can duplicate
  // delivery, as can a timeout after receipt. Retry a failed outcome write before another send.
  async #send(entry: Pending): Promise<void> {
    if (!(await this.#save(entry))) {
      return;
    }
    for (const [index, { step, to, text, status, attempts, attempted_at: at }] of entry.record.messages.entries()) {
      if (this.#stopped) {
        return;
      }
      const now = this.#ports.now();
      const cutOff = attempts >= MAX_TRIES;
      const next = cutOff ? null : messageNextAt(attempts, at);
      if (status !== 'pending' || (next !== null && now.getTime() < next)) {
        continue;
      }
      if (cutOff) {
        // A pending message at the cap has no final outcome on disk.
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
        const reason = address === undefined ? noAddressReason(to) : await post(this.#ports.fetch, address, text);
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

  // Record failure before notifying so a restart cannot repeat the notification.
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
