// sf wait <condition>... [--timeout <minutes>]: waits until a job, a Task check, the run queue or
// sf serve reaches a state the coordinator waits for. The whole command is checked first (a bad
// form, an unregistered workspace, or for checked a Task file that does not exist is a usage error,
// exit 2); then every condition is looked at at once, and again at every poll (one every five
// seconds by default, counted from the start of the one before) on the records as they are then:
// the local records first, in argument order, then the pings of sf serve, so a slow ping never
// delays a local look. A look that ends once the deadline has passed counts as open. The first poll
// with a match prints every match in argument order and exits 0; the deadline prints every
// condition open and exits 3. A line is <condition>\t<workspace/ticket or ->\t<state>\t<UTC time>.
// The wait writes nothing: it reads job records, events logs, Task check records, queue.json and the
// updating marker, and pings sf serve. A record that cannot be read or parsed leaves its condition
// open and is named on stderr by its path in the state directory, once per record and error.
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
// The longest a ping of sf serve may take before the look counts it as unanswered.
export const PING_MS = 1_000;
export const WAIT_TIMEOUT_EXIT = 3;

// The verbs that name one ticket (stopped also takes any), and those that take no operand.
const TICKET_VERBS = ['stopped', 'ready', 'landed', 'checked', 'idle'] as const;
const BARE_VERBS = ['held', 'updated'] as const;
type TicketVerb = (typeof TICKET_VERBS)[number];
type BareVerb = (typeof BARE_VERBS)[number];

// One condition as given: its text (the verb and operand joined by one space) and what it names.
export type Condition =
  | { text: string; verb: TicketVerb; workspace: string; ticket: string }
  | { text: string; verb: 'stopped'; any: true }
  | { text: string; verb: BareVerb };

// The clock of the wait: the time now in milliseconds and a sleep; tests pass a fake one.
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
  // stdout's text (whole lines) and one stderr line.
  out?: (text: string) => void;
  err?: (line: string) => void;
}

// What one look found of a condition: a match with its ticket (or -), state and time, or open.
type Look = { ticket: string; state: string; time: string } | undefined;

const isTicketVerb = (verb: string): verb is TicketVerb => (TICKET_VERBS as readonly string[]).includes(verb);
const isBareVerb = (verb: string): verb is BareVerb => (BARE_VERBS as readonly string[]).includes(verb);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const utc = (value: string | number): string => new Date(value).toISOString();
const STOPPED = statesWith('stopped');
const READY = statesWith('ready');
const IDLE = statesWith('idle');
// An archived job directory: <ticket>.<YYYYMMDDTHHMMSSZ> (JobStore.archive).
const ARCHIVED_NAME = /\.\d{8}T\d{6}Z$/;
const ARCHIVE_STAMP = /^\d{8}T\d{6}Z$/;
// The registry's file in the settings folder (src/registry.ts).
const REGISTRY_FILE = 'workspaces.json';

// The conditions and the timeout in minutes (undefined: none) of the command line; UsageError for
// any form the command does not take.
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

// What a failed read says on stderr: a factory error's message, an operating system error's code
// (its message would hold a local path), else the message.
function errorText(error: unknown): string {
  if (error instanceof FactoryError) {
    return error.message;
  }
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === 'string' ? code : error instanceof Error ? error.message : String(error);
}

const invalid = (message: string): FactoryError => new FactoryError('record_invalid', message);

// The checks before the first look that need the registry and the Task files: every named workspace
// is registered, and every Task file checked names exists.
async function checkNamed(conditions: readonly Condition[], config: string): Promise<void> {
  const named = conditions.filter((condition): condition is Extract<Condition, { workspace: string }> => 'workspace' in condition);
  if (named.length === 0) {
    return;
  }
  // A registry loadRegistry would wait on is refused here (exit 1), before any look.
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
      // Any other failure is the looks' to report: the Task file may become readable.
    }
  }
}

// The records of an events log, each line a JSON object (blank lines skipped); none when the log
// is missing. A log that is a link or no regular file, is over the Stats page's size limit, cannot
// be read or has a line that is not a JSON object is an error.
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

// A record's text, undefined when it is missing: opened without blocking and read only when it is a
// regular file, so a FIFO or a device in its place is an error, never a wait.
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

// Before a store's own read of path (JobStore, QueueStore, the registry), which would wait on a
// FIFO: the path is missing or a regular file. (A file swapped in between the two is the read's.)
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

// A check record's JSON as the wait reads it: the check of this workspace and ticket, finished
// (checked or failed) with a readable end time, its outputs (primary and Codex's) null or a verdict
// with findings, and its builds_on entries well formed; anything else cannot be read.
function checkRecord(text: string, workspace: string, ticket: string): CheckRecord {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch { // not JSON: a check record that cannot be read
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
  // A check's status and output together, as the writers store them: checked with a verdict and its
  // findings, failed with a null output.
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

// The reads of one look, with the failure reporter.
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

  // A record's name on stderr: its path under the state directory.
  #name(path: string): string {
    return relative(this.#state, path);
  }

  #jobName(workspace: string, name: string): string {
    return this.#name(join(this.#jobs.root, workspace, name, 'job.json'));
  }

  // The current job, undefined when it has none, or 'unread' when its record failed (reported).
  async #job(workspace: string, ticket: string): Promise<Job | undefined | 'unread'> {
    try {
      await regularOrMissing(join(this.#jobs.dir(workspace, ticket), 'job.json'));
      return await this.#jobs.read(workspace, ticket);
    } catch (error) {
      this.#report(this.#jobName(workspace, ticket), error);
      return 'unread';
    }
  }

  // The directory names under dir, sorted; undefined when it cannot be listed (reported).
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

  // The current jobs in sf status's order (JobStore.list's rule: archived names and a job.json
  // naming another ticket are skipped), each read as a named one is, so a record that cannot be
  // read is 'unread' and reported under the same name; undefined when a directory cannot be listed.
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
        } catch { // not JSON (or null): read below, which reports it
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

  // A named job in one of states: its state and last change; gone: the time a missing job matches at.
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

  // The first current job in sf status's order when it is stopped; open when a record before it
  // cannot be read (it may be the first).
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

  // The newest archived run of the ticket whose job.json can be read (setup-dependencies'
  // lastArchivedJob's rule); each newer one that cannot is reported. 'unread' when the
  // workspace's directory cannot be listed.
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

  // The dated landing marks of an events log in its order; undefined when it cannot be read or
  // parsed (reported).
  async #landings(path: string): Promise<Landing[] | undefined> {
    try {
      return (await readEvents(path)).map((record) => readLanding(record)).filter((landing): landing is Landing => landing !== undefined && landing !== 'undated');
    } catch (error) {
      this.#report(this.#name(path), error);
      return undefined;
    }
  }

  // The current run, else the newest readable archived one: landed by its earliest dated landing
  // mark (its merge time, else its time), else by its merged merge request (its merge time, else now).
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

  // Whether the records CheckStore.holds reads of the ticket a check builds on can be read: the
  // job of its first entry, and for a prepared entry of a pushed job its events log. holds() takes a
  // failed read for an absent record; here it is reported and the check waits.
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

  // The finished check of the current Task file (its images and builds_on chain folded in) while it
  // counts: the combined verdict, its blocker and major counts, its end.
  async #checked(name: string, ticket: string): Promise<Look> {
    let sha256: string;
    try {
      await regularOrMissing(join(this.#config, REGISTRY_FILE));
      const workspace = await resolveWorkspace(name, this.#config);
      const task = await readTask(workspace, ticket);
      // The digest opens each referenced image (it waits on a FIFO): such an image is refused here.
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

  // The saved hold (saved, also when both apply), else the usage-limit hold of a parked job.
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
    // A parked job that can be read holds the queue whatever the records that cannot.
    return ((await this.#current()) ?? []).some(({ job }) => job !== 'unread' && job.state === 'waiting_limit') ? { ticket: '-', state: 'usage_limit', time: at } : undefined;
  }

  // No updating marker, before the ping and after its answer, and sf serve answers within limitMs.
  async updated(at: string, limitMs: number): Promise<Look> {
    if (updateMarked(this.#state) || limitMs <= 0) {
      return undefined;
    }
    try {
      const response = await callSocket(this.#state, { command: socketName(COMMANDS.ping), args: [] }, { timeoutMs: limitMs });
      return response.ok && !updateMarked(this.#state) ? { ticket: '-', state: 'up', time: at } : undefined;
    } catch { // not running, refused, unanswered or unreadable: open until a later look
      return undefined;
    }
  }

  // A local condition (all but updated).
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
      case 'landed':
        return this.#landed(workspace, ticket, at);
      case 'checked':
        return this.#checked(workspace, ticket);
    }
  }
}

const line = (condition: Condition, look: { ticket: string; state: string; time: string }): string => `${condition.text}\t${look.ticket}\t${look.state}\t${look.time}\n`;
const named = (condition: Condition): string => ('workspace' in condition ? `${condition.workspace}/${condition.ticket}` : '-');

// sf wait: the exit code, 0 on a match and 3 on the timeout; UsageError for a bad command line.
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
      if (condition.verb !== 'updated' && !expired()) {
        const look = await looker.look(condition, at);
        looks[index] = expired() ? undefined : look;
      }
    }
    if (pings.length > 0 && !expired()) {
      const limitMs = deadline === undefined ? PING_MS : Math.min(PING_MS, deadline - clock.now());
      // Each ping counts by when it ends: a late one never takes a timely one's answer with it.
      const answers = await Promise.all(pings.map(() => looker.updated(at, limitMs).then((look) => (expired() ? undefined : look))));
      pings.forEach((index, n) => (looks[index] = answers[n]));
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
