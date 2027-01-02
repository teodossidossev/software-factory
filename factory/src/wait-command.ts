// sf wait checks local records before asking sf serve so a slow answer cannot delay them.
// Checks that finish at or after the deadline leave their conditions open.
// The first poll with a match prints every match from that poll.
// A timeout prints every condition as open.
// Output is <condition>\t<workspace/ticket or ->\t<state>\t<UTC time>, in argument order.
// Read errors go to stderr once per record and error. The wait writes nothing.
import { constants } from 'node:fs';
import { lstat, open, readdir, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { parseArgs } from 'node:util';
import { attachmentReferences } from './attachments.js';
import type { BuildsOnRecord } from './builds-on.js';
import { COMMANDS, socketName, UsageError } from './commands.js';
import { stateDir } from './config.js';
import { FactoryError } from './errors.js';
import { callSocket } from './ipc.js';
import { type Job, type JobState, JobStore, statesWith } from './jobs.js';
import { firstLanding, type Landing, readLanding } from './landings.js';
import { positiveDecimal } from './live-smoke.js';
import { mergeTime } from './merge-time.js';
import { QueueStore } from './queue.js';
import { configDir, loadRegistry, resolveWorkspace, WORKSPACE_NAME_PATTERN } from './registry.js';
import { STATS_MAX_EVENTS_BYTES } from './stats.js';
import { type CheckRecord, CheckStore, currentCheckSha256, recordCounts, recordVerdict } from './task-check.js';
import { readTask, TASK_DIR, TICKET_PATTERN } from './task-file.js';
import { updateMarked } from './update.js';

export const POLL_MS = 5_000;
export const PING_MS = 1_000;
// News reads far more than a ping. Its limit stays under POLL_MS so the polls keep their pace.
export const NEWS_MS = 4_000;
export const NEWS_EVERY_MS = 15_000;
export const WAIT_TIMEOUT_EXIT = 3;

const TICKET_VERBS = ['stopped', 'ready', 'landed', 'checked', 'idle', 'completed'] as const;
const BARE_VERBS = ['held', 'updated', 'news'] as const;
type TicketVerb = (typeof TICKET_VERBS)[number];
type BareVerb = (typeof BARE_VERBS)[number];

export type Condition =
  | { text: string; verb: TicketVerb; workspace: string; ticket: string }
  | { text: string; verb: 'stopped'; any: true }
  | { text: string; verb: BareVerb };

// The clock returns milliseconds since the Unix epoch.
export interface WaitClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const REAL_CLOCK: WaitClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export interface WaitOptions {
  stateDir?: string;
  configDir?: string;
  pollMs?: number;
  clock?: WaitClock;
  // out receives whole lines. err receives one line without its newline.
  out?: (text: string) => void;
  err?: (line: string) => void;
}

// Undefined means the condition is open.
type Look = { ticket: string; state: string; time: string } | undefined;

const isTicketVerb = (verb: string): verb is TicketVerb => (TICKET_VERBS as readonly string[]).includes(verb);
const isBareVerb = (verb: string): verb is BareVerb => (BARE_VERBS as readonly string[]).includes(verb);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const utc = (value: string | number): string => new Date(value).toISOString();
const STOPPED = statesWith('stopped');
const READY = statesWith('ready');
const IDLE = statesWith('idle');
// JobStore.archive uses <ticket>.<YYYYMMDDTHHMMSSZ>.
const ARCHIVED_NAME = /\.\d{8}T\d{6}Z$/;
const ARCHIVE_STAMP = /^\d{8}T\d{6}Z$/;
const REGISTRY_FILE = 'workspaces.json';

export function parseWait(args: readonly string[]): { conditions: Condition[]; timeoutMin: number | undefined } {
  let parsed: { values: { timeout?: string }; positionals: string[]; tokens: Array<{ kind: string }> };
  try {
    parsed = parseArgs({ args: [...args], allowPositionals: true, strict: true, tokens: true, options: { timeout: { type: 'string' } } }) as typeof parsed;
  } catch (error) {
    throw new UsageError(`wait: ${(error as Error).message}`);
  }
  if (parsed.tokens.filter((token) => token.kind === 'option').length > 1) {
    throw new UsageError('wait takes --timeout once.');
  }
  let timeoutMin: number | undefined;
  if (parsed.values.timeout !== undefined) {
    timeoutMin = positiveDecimal(parsed.values.timeout);
    if (timeoutMin === undefined) {
      throw new UsageError(`wait: --timeout must be a positive decimal number of minutes, got "${parsed.values.timeout}".`);
    }
  }
  const conditions: Condition[] = [];
  const words = parsed.positionals;
  for (let index = 0; index < words.length; index += 1) {
    const verb = words[index]!;
    if (isBareVerb(verb)) {
      conditions.push({ text: verb, verb });
      continue;
    }
    if (!isTicketVerb(verb)) {
      throw new UsageError(`wait: unknown condition "${verb}".`);
    }
    const operand = words[index + 1];
    index += 1;
    const form = `<workspace>/<ticket>${verb === 'stopped' ? ' or any' : ''}`;
    if (operand === undefined) {
      throw new UsageError(`wait: ${verb} needs ${form}.`);
    }
    const text = `${verb} ${operand}`;
    if (verb === 'stopped' && operand === 'any') {
      conditions.push({ text, verb, any: true });
      continue;
    }
    const parts = operand.split('/');
    if (parts.length !== 2 || !WORKSPACE_NAME_PATTERN.test(parts[0]!) || !TICKET_PATTERN.test(parts[1]!)) {
      throw new UsageError(`wait: ${verb} needs ${form}, got "${operand}".`);
    }
    conditions.push({ text, verb, workspace: parts[0]!, ticket: parts[1]! });
  }
  if (conditions.length === 0) {
    throw new UsageError('wait needs at least one condition.');
  }
  return { conditions, timeoutMin };
}

// Use OS error codes because their messages can expose absolute paths.
function errorText(error: unknown): string {
  if (error instanceof FactoryError) {
    return error.message;
  }
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === 'string' ? code : error instanceof Error ? error.message : String(error);
}

const invalid = (message: string): FactoryError => new FactoryError('record_invalid', message);

// Before polling, reject unregistered workspaces and missing Task files for `checked`.
async function checkNamed(conditions: readonly Condition[], config: string): Promise<void> {
  const named = conditions.filter((condition): condition is Extract<Condition, { workspace: string }> => 'workspace' in condition);
  if (named.length === 0) {
    return;
  }
  // Reject a FIFO before loadRegistry can block on it.
  await regularOrMissing(join(config, REGISTRY_FILE)).catch((error: unknown) => {
    throw error instanceof FactoryError ? new FactoryError('registry_invalid', `${REGISTRY_FILE} is not a regular file.`) : error;
  });
  const { workspaces } = await loadRegistry(config);
  for (const condition of named) {
    if (!Object.hasOwn(workspaces, condition.workspace)) {
      throw new UsageError(`wait: workspace "${condition.workspace}" is not registered.`);
    }
  }
  for (const condition of named.filter((each) => each.verb === 'checked')) {
    try {
      await readTask(await resolveWorkspace(condition.workspace, config), condition.ticket);
    } catch (error) {
      if (error instanceof FactoryError && error.code === 'task_not_found') {
        throw new UsageError(`wait: ${TASK_DIR}/${condition.ticket}.md does not exist in workspace "${condition.workspace}".`);
      }
      // Let the poll report other failures. The Task file may become readable.
    }
  }
}

// Missing logs have no events. Each nonblank line must be a JSON object.
// Use the Stats page's size limit. Open without following links or waiting on a FIFO.
async function readEvents(path: string): Promise<Array<Record<string, unknown>>> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw invalid('the events log is not a regular file.');
    }
    if (info.size > STATS_MAX_EVENTS_BYTES) {
      throw invalid('the events log is too large to read.');
    }
    const records: Array<Record<string, unknown>> = [];
    for (const [index, line] of (await handle.readFile('utf8')).split(/\r\n|\n|\r/).entries()) {
      if (line.trim() === '') {
        continue;
      }
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch { // not JSON: the log cannot be parsed
        throw invalid(`line ${index + 1} of the events log is not valid JSON.`);
      }
      if (!isObject(record)) {
        throw invalid(`line ${index + 1} of the events log is not an event record.`);
      }
      records.push(record);
    }
    return records;
  } finally {
    await handle.close();
  }
}

const notRegular = (): FactoryError => invalid('it is not a regular file.');

// Returns undefined for a missing file. Open without blocking so a FIFO can be rejected.
async function readRegular(path: string): Promise<string | undefined> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
  try {
    if (!(await handle.stat()).isFile()) {
      throw notRegular();
    }
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

// Stores can block on a FIFO. This stat check cannot catch a swap before the open.
async function regularOrMissing(path: string): Promise<void> {
  let regular: boolean;
  try {
    regular = (await stat(path)).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    throw error;
  }
  if (!regular) {
    throw notRegular();
  }
}

function checkRecord(text: string, workspace: string, ticket: string): CheckRecord {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch { // invalid JSON: refuse the check record
    throw invalid('the check record is not valid JSON.');
  }
  const fail = (what: string): never => {
    throw invalid(`the check record ${what}.`);
  };
  if (!isObject(data)) {
    return fail('is not an object');
  }
  if (data.workspace !== workspace || data.ticket !== ticket || typeof data.sha256 !== 'string') {
    fail(`does not name ${workspace}/${ticket} and a sha256`);
  }
  if ((data.status !== 'checked' && data.status !== 'failed') || typeof data.ended_at !== 'string' || !Number.isFinite(Date.parse(data.ended_at))) {
    fail('is not a finished check with its end time');
  }
  const output = (value: unknown): boolean => isObject(value) && (value.verdict === 'ready' || value.verdict === 'not_ready') && Array.isArray(value.findings)
    && value.findings.every((item) => isObject(item) && (item.severity === 'blocker' || item.severity === 'major' || item.severity === 'nit')
      && typeof item.kind === 'string' && typeof item.where === 'string' && typeof item.problem === 'string');
  const finished = (check: Record<string, unknown>): boolean => (check.status === 'checked' && output(check.output)) || (check.status === 'failed' && check.output === null);
  if (!finished(data)) {
    fail('has no readable output for its status');
  }
  if (data.codex !== undefined && !(isObject(data.codex) && finished(data.codex))) {
    fail('has no readable Codex check');
  }
  const buildsOn = (item: unknown): boolean => isObject(item) && typeof item.ticket === 'string' && TICKET_PATTERN.test(item.ticket)
    && (['sent', 'left_out', 'merged'].includes(item.how as string) || (item.how === 'prepared' && typeof item.commit === 'string'));
  if (data.builds_on !== undefined && !(Array.isArray(data.builds_on) && data.builds_on.every(buildsOn))) {
    fail('has no readable builds_on');
  }
  return data as unknown as CheckRecord;
}

class Looker {
  readonly #state: string;
  readonly #config: string;
  readonly #jobs: JobStore;
  readonly #report: (record: string, error: unknown) => void;

  constructor(state: string, config: string, report: (record: string, error: unknown) => void) {
    this.#state = state;
    this.#config = config;
    this.#jobs = new JobStore(state);
    this.#report = report;
  }

  #name(path: string): string {
    return relative(this.#state, path);
  }

  #jobName(workspace: string, name: string): string {
    return this.#name(join(this.#jobs.root, workspace, name, 'job.json'));
  }

  // Undefined means no job. Unreadable records are reported and return "unread".
  async #job(workspace: string, ticket: string): Promise<Job | undefined | 'unread'> {
    try {
      await regularOrMissing(join(this.#jobs.dir(workspace, ticket), 'job.json'));
      return await this.#jobs.read(workspace, ticket);
    } catch (error) {
      this.#report(this.#jobName(workspace, ticket), error);
      return 'unread';
    }
  }

  // A missing directory is empty. Other listing failures return undefined and are reported.
  async #dirs(dir: string): Promise<string[] | undefined> {
    try {
      return (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      this.#report(this.#name(dir) || '.', error);
      return undefined;
    }
  }

  // Keep sf status order, including unreadable jobs. Skip archives and records
  // whose ticket does not match the directory name. A failed listing returns undefined.
  async #current(): Promise<Array<{ ref: string; job: Job | 'unread' }> | undefined> {
    const workspaces = await this.#dirs(this.#jobs.root);
    if (workspaces === undefined) {
      return undefined;
    }
    const entries: Array<{ ref: string; job: Job | 'unread' }> = [];
    for (const workspace of workspaces) {
      const names = await this.#dirs(join(this.#jobs.root, workspace));
      if (names === undefined) {
        return undefined;
      }
      for (const name of names.filter((each) => !ARCHIVED_NAME.test(each))) {
        let text: string | undefined;
        try {
          text = await readRegular(join(this.#jobs.dir(workspace, name), 'job.json'));
        } catch (error) {
          this.#report(this.#jobName(workspace, name), error);
          entries.push({ ref: `${workspace}/${name}`, job: 'unread' });
          continue;
        }
        if (text === undefined) {
          continue;
        }
        let named: unknown = name;
        try {
          named = (JSON.parse(text) as { ticket?: unknown }).ticket;
        } catch { // invalid JSON or null: let the job read report it
        }
        if (named !== name) {
          continue;
        }
        const job = await this.#job(workspace, name);
        if (job !== undefined) {
          entries.push({ ref: `${workspace}/${name}`, job });
        }
      }
    }
    return entries.sort((a, b) => a.ref.localeCompare(b.ref));
  }

  // A missing job matches as gone only when given a timestamp.
  async #inStates(workspace: string, ticket: string, states: readonly JobState[], gone: string | undefined): Promise<Look> {
    const job = await this.#job(workspace, ticket);
    if (job === 'unread') {
      return undefined;
    }
    if (job === undefined) {
      return gone === undefined ? undefined : { ticket: `${workspace}/${ticket}`, state: 'gone', time: gone };
    }
    return states.includes(job.state) ? { ticket: `${workspace}/${ticket}`, state: job.state, time: utc(job.updated_at) } : undefined;
  }

  // An unreadable job before the first match may itself be the first stopped job.
  async #anyStopped(): Promise<Look> {
    for (const { ref, job } of (await this.#current()) ?? []) {
      if (job === 'unread') {
        return undefined;
      }
      if (STOPPED.includes(job.state)) {
        return { ticket: ref, state: job.state, time: utc(job.updated_at) };
      }
    }
    return undefined;
  }

  // Report and skip unreadable archives. Return "unread" if the directory cannot be listed.
  async #archived(workspace: string, ticket: string): Promise<{ mr: { state: unknown; merged_at?: string | undefined } | null; eventsPath: string } | undefined | 'unread'> {
    const names = await this.#dirs(join(this.#jobs.root, workspace));
    if (names === undefined) {
      return 'unread';
    }
    const prefix = `${ticket}.`;
    for (const name of names.filter((each) => each.startsWith(prefix) && ARCHIVE_STAMP.test(each.slice(prefix.length))).reverse()) {
      try {
        let data: unknown;
        try {
          const text = await readRegular(join(this.#jobs.root, workspace, name, 'job.json'));
          if (text === undefined) {
            throw invalid(`the archived run ${name} has no job.json.`);
          }
          data = JSON.parse(text);
        } catch (error) {
          throw error instanceof SyntaxError ? invalid(`job.json of the archived run ${name} is not valid JSON.`) : error;
        }
        if (!isObject(data) || data.workspace !== workspace || data.ticket !== ticket || typeof data.state !== 'string' || typeof data.branch !== 'string' || typeof data.base !== 'string') {
          throw invalid(`job.json of the archived run ${name} is invalid.`);
        }
        const mr = isObject(data.mr) && typeof data.mr.state === 'string' ? { state: data.mr.state, merged_at: mergeTime(data.mr.merged_at) } : null;
        return { mr, eventsPath: this.#jobs.eventsPath(workspace, name) };
      } catch (error) {
        this.#report(this.#jobName(workspace, name), error);
      }
    }
    return undefined;
  }

  // Undefined means a read error was reported. An empty list has no dated landing marks.
  async #landings(path: string): Promise<Landing[] | undefined> {
    try {
      return (await readEvents(path)).map((record) => readLanding(record)).filter((landing): landing is Landing => landing !== undefined && landing !== 'undated');
    } catch (error) {
      this.#report(this.#name(path), error);
      return undefined;
    }
  }

  // The current run takes precedence over archives. An unreadable log prevents the MR fallback.
  // Use the earliest mark by event time, preferring its merge time for output.
  // A merged MR without a timestamp uses the poll time.
  async #landed(workspace: string, ticket: string, at: string): Promise<Look> {
    const current = await this.#job(workspace, ticket);
    if (current === 'unread') {
      return undefined;
    }
    const run = current !== undefined ? { mr: current.mr, eventsPath: this.#jobs.eventsPath(workspace, ticket) } : await this.#archived(workspace, ticket);
    if (run === undefined || run === 'unread') {
      return undefined;
    }
    const landings = await this.#landings(run.eventsPath);
    if (landings === undefined) {
      return undefined;
    }
    const first = firstLanding([{ created_at: '', dir: '', landings }]);
    const ref = `${workspace}/${ticket}`;
    if (first !== undefined) {
      return { ticket: ref, state: 'merged', time: utc(first.landing.merged_at ?? first.landing.ts) };
    }
    if (run.mr?.state === 'merged') {
      return { ticket: ref, state: 'merged', time: run.mr.merged_at === undefined ? at : utc(run.mr.merged_at) };
    }
    return undefined;
  }

  // CheckStore.holds treats failed reads as absent records. Report them here and keep checked open.
  async #holdsReadable(workspace: string, entry: BuildsOnRecord | undefined): Promise<boolean> {
    if (entry === undefined || entry.how === 'merged') {
      return true;
    }
    const job = await this.#job(workspace, entry.ticket);
    if (job === 'unread') {
      return false;
    }
    if (entry.how === 'prepared' && job?.state === 'pushed') {
      return (await this.#landings(this.#jobs.eventsPath(workspace, entry.ticket))) !== undefined;
    }
    return true;
  }

  // Changes to referenced images or the builds_on chain can invalidate a saved check.
  async #checked(name: string, ticket: string): Promise<Look> {
    let sha256: string;
    try {
      await regularOrMissing(join(this.#config, REGISTRY_FILE));
      const workspace = await resolveWorkspace(name, this.#config);
      const task = await readTask(workspace, ticket);
      // Reject FIFOs and devices before the digest opens referenced images.
      for (const { name: image } of attachmentReferences(ticket, task)) {
        const info = await lstat(join(workspace.workCheckout, TASK_DIR, ticket, image)).catch(() => undefined);
        if (info !== undefined && (info.isFIFO() || info.isCharacterDevice() || info.isBlockDevice())) {
          throw invalid(`the image ${ticket}/${image} is not a regular file.`);
        }
      }
      sha256 = await currentCheckSha256(workspace, ticket, task);
    } catch (error) {
      this.#report(`${TASK_DIR}/${ticket}.md of ${name}`, error);
      return undefined;
    }
    const store = new CheckStore(this.#state);
    const path = store.path(name, ticket, sha256);
    try {
      const text = await readRegular(path);
      if (text === undefined) {
        return undefined;
      }
      const record = checkRecord(text, name, ticket);
      if (record.sha256 !== sha256 || !(await this.#holdsReadable(name, record.builds_on?.[0])) || !(await store.holds(record))) {
        return undefined;
      }
      const counts = recordCounts(record);
      return { ticket: `${name}/${ticket}`, state: `${recordVerdict(record)} ${counts.blocker}/${counts.major}`, time: utc(record.ended_at) };
    } catch (error) {
      this.#report(this.#name(path), error);
      return undefined;
    }
  }

  // A saved hold wins over a usage-limit hold.
  async #held(at: string): Promise<Look> {
    let held: boolean;
    try {
      const queue = new QueueStore(this.#state, 1);
      await regularOrMissing(queue.path);
      held = (await queue.read()).held;
    } catch (error) {
      this.#report('queue.json', error);
      return undefined;
    }
    if (held) {
      return { ticket: '-', state: 'saved', time: at };
    }
    // A readable parked job is enough even if another job record is unreadable.
    return ((await this.#current()) ?? []).some(({ job }) => job !== 'unread' && job.state === 'waiting_limit') ? { ticket: '-', state: 'usage_limit', time: at } : undefined;
  }

  // Check the marker again after the ping to catch an update that began during it.
  async updated(at: string, limitMs: number): Promise<Look> {
    if (updateMarked(this.#state) || limitMs <= 0) {
      return undefined;
    }
    try {
      const response = await callSocket(this.#state, { command: socketName(COMMANDS.ping), args: [] }, { timeoutMs: limitMs });
      return response.ok && !updateMarked(this.#state) ? { ticket: '-', state: 'up', time: at } : undefined;
    } catch { // failed or timed-out ping: keep the condition open
      return undefined;
    }
  }

  // --look leaves the news untold, so the chat that reads it after the wait still gets it.
  async news(at: string, limitMs: number): Promise<Look> {
    if (limitMs <= 0) {
      return undefined;
    }
    try {
      const response = await callSocket(this.#state, { command: socketName(COMMANDS.coordinatorNews), args: ['--look'] }, { timeoutMs: limitMs });
      const news = response.ok && isObject(response.result) ? response.result.news : undefined;
      return Array.isArray(news) && news.length > 0 ? { ticket: '-', state: 'new', time: at } : undefined;
    } catch { // failed or timed-out request, as during a restart: keep the condition open
      return undefined;
    }
  }

  look(condition: Condition, at: string): Promise<Look> {
    if ('any' in condition) {
      return this.#anyStopped();
    }
    if (!('workspace' in condition)) {
      return this.#held(at);
    }
    const { workspace, ticket } = condition;
    switch (condition.verb) {
      case 'stopped':
        return this.#inStates(workspace, ticket, STOPPED, undefined);
      case 'ready':
        return this.#inStates(workspace, ticket, READY, undefined);
      case 'idle':
        return this.#inStates(workspace, ticket, IDLE, at);
      case 'completed':
        return this.#inStates(workspace, ticket, ['completed'], undefined);
      case 'landed':
        return this.#landed(workspace, ticket, at);
      case 'checked':
        return this.#checked(workspace, ticket);
    }
  }
}

const line = (condition: Condition, look: { ticket: string; state: string; time: string }): string => `${condition.text}\t${look.ticket}\t${look.state}\t${look.time}\n`;
const named = (condition: Condition): string => ('workspace' in condition ? `${condition.workspace}/${condition.ticket}` : '-');

// Returns 0 on a match or 3 at timeout. UsageError exits 2 before polling.
export async function waitCommand(args: readonly string[], options: WaitOptions = {}): Promise<number> {
  const { conditions, timeoutMin } = parseWait(args);
  const state = options.stateDir ?? stateDir();
  const config = options.configDir ?? configDir();
  await checkNamed(conditions, config);
  const clock = options.clock ?? REAL_CLOCK;
  const pollMs = options.pollMs ?? POLL_MS;
  const out = options.out ?? ((text: string) => void process.stdout.write(text));
  const err = options.err ?? ((text: string) => void process.stderr.write(`${text}\n`));
  const reported = new Set<string>();
  const looker = new Looker(state, config, (record, error) => {
    const text = `sf wait: ${record}: ${errorText(error)}`;
    if (!reported.has(text)) {
      reported.add(text);
      err(text);
    }
  });
  const deadline = timeoutMin === undefined ? undefined : clock.now() + timeoutMin * 60_000;
  const expired = (): boolean => deadline !== undefined && clock.now() >= deadline;
  const pings = conditions.flatMap((condition, index) => (condition.verb === 'updated' ? [index] : []));
  const wantsNews = conditions.some((condition) => condition.verb === 'news');
  let newsAsked: number | undefined;
  for (;;) {
    const start = clock.now();
    if (expired()) {
      const at = utc(start);
      out(conditions.map((condition) => line(condition, { ticket: named(condition), state: 'open', time: at })).join(''));
      return WAIT_TIMEOUT_EXIT;
    }
    const at = utc(start);
    const looks: Look[] = conditions.map(() => undefined);
    for (const [index, condition] of conditions.entries()) {
      if (condition.verb !== 'updated' && condition.verb !== 'news' && !expired()) {
        const look = await looker.look(condition, at);
        looks[index] = expired() ? undefined : look;
      }
    }
    // Counted from request to request: the local looks before each can take different times.
    const now = clock.now();
    const asksNews = wantsNews && (newsAsked === undefined || now - newsAsked >= NEWS_EVERY_MS);
    if ((pings.length > 0 || asksNews) && !expired()) {
      const within = (ms: number): number => (deadline === undefined ? ms : Math.min(ms, deadline - clock.now()));
      // A late answer cannot discard another one that came in time.
      const inTime = (look: Look): Look => (expired() ? undefined : look);
      if (asksNews) {
        newsAsked = now;
      }
      const [news, ...answers] = await Promise.all([
        asksNews ? looker.news(at, within(NEWS_MS)).then(inTime) : undefined,
        ...pings.map(() => looker.updated(at, within(PING_MS)).then(inTime)),
      ]);
      pings.forEach((index, n) => (looks[index] = answers[n]));
      conditions.forEach((condition, index) => {
        if (condition.verb === 'news') {
          looks[index] = news;
        }
      });
    }
    const matches = conditions.flatMap((condition, index) => {
      const look = looks[index];
      return look === undefined ? [] : [line(condition, look)];
    });
    if (matches.length > 0) {
      out(matches.join(''));
      return 0;
    }
    const next = deadline === undefined ? start + pollMs : Math.min(start + pollMs, deadline);
    await clock.sleep(Math.max(0, next - clock.now()));
  }
}
