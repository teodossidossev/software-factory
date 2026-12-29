// The watcher says why a job was expensive or had stopped, and proposes what to change (ADR 0008). It reads
// the records of ended jobs in a tool-free session outside those jobs and writes only watcher.json and
// watcher-proposals.json. It looks at one workspace at a time and reads one job at a time, in no slot, queue
// or lock of the jobs. When no look is left, it renews the proposals, at most once a day.
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as otherWork } from 'node:timers/promises';
import { digestSessionOptions } from './digest-run.js';
import { costSum, type JobCost, keptJobCosts } from './job-cost.js';
import { comparedJobs, jobsToMeasure, type MeasuredJob, sameRun, unusualJob } from './job-usual.js';
import { type Job, type JobState, type JobStore, TERMINAL_STATES } from './jobs.js';
import { configDir as defaultConfigDir, explainSettings, type ExplainSettings, loadRegistry } from './registry.js';
import { runStructuredSession, type StructuredOutcome } from './review.js';
import { type RoundCauses, roundCauses } from './round-causes.js';
import { STATS_MAX_EVENTS_BYTES } from './stats.js';
import { loginExpired, usageLimit } from './usage-limit.js';
import { readAnswers, toldAnswers } from './watcher-answers.js';
import {
  askedJobs, checkedProposals, hasNews, mayTry, PROPOSALS_SCHEMA, proposalsAsk, proposalsOutput, type ProposalsOutput, readProposals, recentRuns, withoutAnswered, writeProposals,
} from './watcher-proposals.js';
import {
  checkedAnswer, type EndedRun, errorLine, readWatcher, WATCHER_SCHEMA, watcherAsk, type WatcherAttempt, watcherInput, type WatcherInput, watcherOutput, type WatcherOutput, type WatcherRecord, writeWatcher,
} from './watcher-records.js';

// A look goes through this many of the last ended jobs of a workspace.
export const WATCHED_JOBS = 30;
export const WATCHER_ATTEMPTS = 2;
const TIMEOUT_MINUTES = 4;
// How long a session that was told to end has for it. The SDK kills the process of an aborted session
// after 7 seconds at the latest, so one that is given up here runs no more when the next one begins.
const SETTLE_MS = 10_000;
// A job can work on or be archived while its input is gathered. It is gathered at most this many times.
const GATHER_TIMES = 5;
// How long the end of the service waits for a session that it broke off.
const CLOSE_MS = 2_000;

// Never throws. A failed session returns a failed outcome.
type SessionModel<T> = (prompt: string, options: { model: string; cwd: string; signal: AbortSignal }) => Promise<StructuredOutcome<T>>;
export type WatcherModel = SessionModel<WatcherOutput>;
export type ProposalsModel = SessionModel<ProposalsOutput>;

// The working directory is empty, and no setting of a project or of the user is read.
export function sdkWatcherModel(claudePath: string | undefined): WatcherModel {
  return (prompt, { model, cwd, signal }) => runStructuredSession(prompt, digestSessionOptions(cwd, model, claudePath, signal), {
    schema: WATCHER_SCHEMA, output: watcherOutput, noun: 'explanation', outputNoun: 'explanation',
  });
}

export function sdkProposalsModel(claudePath: string | undefined): ProposalsModel {
  return (prompt, { model, cwd, signal }) => runStructuredSession(prompt, digestSessionOptions(cwd, model, claudePath, signal), {
    schema: PROPOSALS_SCHEMA, output: proposalsOutput, noun: 'renewal', outputNoun: 'answer',
  });
}

export interface WatcherOptions {
  jobs: JobStore;
  // The folder of watcher-proposals.json.
  stateDir: string;
  configDir?: string;
  claudePath?: string | undefined;
  model?: WatcherModel;
  proposalsModel?: ProposalsModel;
  now?: () => Date;
  timeoutMs?: number;
  settleMs?: number;
  // Called after each write, with the ticket of the run also when it is archived.
  onWritten?: (workspace: string, ticket: string) => void;
}

interface MeasuredRun extends MeasuredJob {
  dir: EndedRun;
}

interface Gathered {
  run: MeasuredRun;
  expensive: boolean;
  causes: RoundCauses | undefined;
  input: WatcherInput;
}

const isEnded = (archived: boolean, state: JobState): boolean => archived || TERMINAL_STATES.includes(state);
const runKey = ({ workspace, ticket, created_at: run }: Job): string => JSON.stringify([workspace, ticket, run]);

// A session that never began has no usage and cost nothing. Null means that the price is not known.
function priceOf(outcome: StructuredOutcome<unknown>): number | null {
  return outcome.ok ? outcome.costUsd : outcome.usage === undefined ? 0 : outcome.usage?.costUsd ?? null;
}

// A usage limit or an expired login: every session after this one would meet it too. Both are 'limit' below.
const limitOrLogin =(message: string, now: Date): boolean => usageLimit(message, now, 'claude') !== undefined || loginExpired(message) !== undefined;

// What the attempts gave together. model is the one that the last session named, or the asked one.
interface Asked<R> {
  result: R | { error: string };
  attempts: WatcherAttempt[];
  model: string;
}

function sumOf(attempts: readonly WatcherAttempt[]): JobCost {
  const known = attempts.flatMap(({ usd }) => usd ?? []);
  return { usd: known.length === 0 && attempts.length > 0 ? null : known.reduce((sum, usd) => sum + usd, 0), complete: known.length === attempts.length };
}

// The list of all jobs takes the names of the directories first and reads each job after that. A run that
// is archived in between is in the list under neither name, so one that is not found is looked for again.
const twice = async <T>(find: () => Promise<T | undefined>): Promise<T | undefined> => (await find()) ?? find();

// What the session gives, or undefined when it has not ended this long after the signal told it to.
async function settled<T>(session: Promise<T>, signal: AbortSignal, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  let told = (): void => undefined;
  const over = new Promise<undefined>((resolve) => {
    told = () => {
      timer = setTimeout(() => resolve(undefined), ms);
    };
  });
  if (signal.aborted) {
    told();
  } else {
    signal.addEventListener('abort', told, { once: true });
  }
  try {
    return await Promise.race([session, over]);
  } finally {
    signal.removeEventListener('abort', told);
    clearTimeout(timer);
  }
}

export class Watcher {
  readonly #jobs: JobStore;
  readonly #stateDir: string;
  readonly #configDir: string;
  readonly #model: WatcherModel;
  readonly #proposalsModel: ProposalsModel;
  readonly #now: () => Date;
  readonly #timeoutMs: number;
  readonly #settleMs: number;
  readonly #onWritten: WatcherOptions['onWritten'];
  // The workspaces to look at, each once.
  readonly #waiting = new Set<string>();
  // The runs without a stop because of a problem, with the size and time of the log that said so.
  readonly #unstopped = new Map<string, string>();
  // The runs whose result could not be saved. This service does not read them again.
  readonly #unsaved = new Set<string>();
  // The proposals could not be saved. This service does not renew them again.
  #unrenewed = false;
  readonly #ending = new AbortController();
  #looking: Promise<void> | undefined;

  constructor(options: WatcherOptions) {
    this.#jobs = options.jobs;
    this.#stateDir = options.stateDir;
    this.#configDir = options.configDir ?? defaultConfigDir();
    this.#model = options.model ?? sdkWatcherModel(options.claudePath);
    this.#proposalsModel = options.proposalsModel ?? sdkProposalsModel(options.claudePath);
    this.#now = options.now ?? (() => new Date());
    this.#timeoutMs = options.timeoutMs ?? TIMEOUT_MINUTES * 60_000;
    this.#settleMs = options.settleMs ?? SETTLE_MS;
    this.#onWritten = options.onWritten;
  }

  // Looks at every registered workspace.
  async start(): Promise<void> {
    for (const workspace of Object.keys((await loadRegistry(this.#configDir)).workspaces)) {
      this.#wait(workspace);
    }
  }

  // Never throws. from is the state before this one, null when it is not known.
  jobChanged(job: Job, from: JobState | null): void {
    if (TERMINAL_STATES.includes(job.state) && job.state !== from) {
      this.#wait(job.workspace);
    }
  }

  // Breaks a reading or a renewal off. It leaves nothing behind, and a later look begins it again.
  async close(): Promise<void> {
    this.#ending.abort();
    this.#waiting.clear();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.idle(), new Promise<void>((resolve) => {
      timer = setTimeout(resolve, CLOSE_MS);
    })]);
    clearTimeout(timer);
  }

  async idle(): Promise<void> {
    while (this.#looking !== undefined) {
      await this.#looking;
    }
  }

  get #closed(): boolean {
    return this.#ending.signal.aborted;
  }

  // A workspace whose look runs waits for one more.
  #wait(workspace: string): void {
    if (this.#closed) {
      return;
    }
    this.#waiting.add(workspace);
    this.#looking ??= this.#lookAll();
  }

  async #lookAll(): Promise<void> {
    // The caller goes on first.
    await otherWork();
    do {
      let end: 'limit' | void = undefined;
      for (let next = this.#waiting.values().next(); next.done !== true && !this.#closed; next = this.#waiting.values().next()) {
        this.#waiting.delete(next.value);
        end = await this.#look(next.value).catch((error: unknown) => console.error(error));
      }
      if (end !== 'limit') {
        await this.#renew().catch((error: unknown) => console.error(error));
      }
      // A workspace can have come during the renewal.
    } while (this.#waiting.size > 0 && !this.#closed);
    // In the same turn as the last question for one that waits, so that none is missed.
    this.#looking = undefined;
  }

  async #look(workspace: string): Promise<'limit' | undefined> {
    if (await this.#settings(workspace) === undefined) {
      return undefined;
    }
    const { runs, compared } = await this.#ended(workspace);
    for (const run of runs) {
      if (this.#closed) {
        return undefined;
      }
      // A run whose reading breaks does not keep the look from the next one.
      const end = await this.#consider(run, compared).catch((error: unknown) => console.error(error));
      if (end === 'limit') {
        this.#waiting.clear();
        return end;
      }
      await otherWork();
    }
    return undefined;
  }

  // Makes the proposals anew when they are due. A usage limit, an expired login and the end of the service
  // leave nothing behind. Without a readable file of the answers none are made, because the refused ones
  // would come back. An answer that comes after it was read counts too: a proposal with an answered claim is
  // not open.
  async #renew(): Promise<void> {
    if (this.#closed || this.#unrenewed || !explainSettings(await loadRegistry(this.#configDir)).on) {
      return;
    }
    const began = this.#now();
    const kept = await readProposals(this.#stateDir);
    const before = typeof kept === 'object' ? kept : undefined;
    if (!mayTry(before, began)) {
      return;
    }
    const recent = await recentRuns(this.#jobs, began);
    const answers = await readAnswers(this.#stateDir);
    if (answers === 'unreadable') {
      return;
    }
    const runs = withoutAnswered(recent, answers);
    const told = await toldAnswers(answers, this.#jobs);
    // The settings as they stand right before the session.
    const registry = await loadRegistry(this.#configDir);
    const { on, language, model } = explainSettings(registry);
    if (this.#closed || !on || !hasNews(before, runs)) {
      return;
    }
    const ask = proposalsAsk(language, runs, told, Object.keys(registry.workspaces));
    const asked = 'error' in ask ? { result: ask, attempts: [], model } : await this.#ask(this.#proposalsModel, ask.prompt, model, (output) => ({ jobs: askedJobs(ask), proposals: checkedProposals(output, ask) }));
    if (asked === 'limit') {
      this.#waiting.clear();
    }
    if (typeof asked !== 'object') {
      return;
    }
    const { result, attempts } = asked;
    const tried = { tried_at: began.toISOString(), attempts };
    try {
      await writeProposals(this.#stateDir, before, 'error' in result ? { ...tried, error: result.error } : {
        ...tried, error: null, renewed_at: tried.tried_at, model: asked.model, cost: sumOf(attempts), ...result,
      }, this.#now());
    } catch (error) {
      this.#unrenewed = true;
      console.error(error);
    }
  }

  // Undefined when the explanations are turned off or the workspace is not registered.
  async #settings(workspace: string): Promise<ExplainSettings | undefined> {
    const registry = await loadRegistry(this.#configDir);
    const settings = explainSettings(registry);
    return settings.on && Object.hasOwn(registry.workspaces, workspace) ? settings : undefined;
  }

  // The last ended jobs of the workspace, the one whose state changed last first, and those that they are
  // compared with: the last of every size, and the last of the points of each of these jobs.
  async #ended(workspace: string): Promise<{ runs: MeasuredRun[]; compared: MeasuredRun[] }> {
    const ended = (await this.#jobs.listAll()).flatMap(({ job, ...dir }): EndedRun[] => (
      job !== undefined && dir.workspace === workspace && isEnded(dir.archived, job.state) ? [{ ...dir, job }] : []))
      .sort((a, b) => b.job.updated_at.localeCompare(a.job.updated_at));
    const last = ended.slice(0, WATCHED_JOBS);
    const reference = new Set(jobsToMeasure(ended.map(({ job }) => job), new Set(last.map(({ job }) => job.points))));
    const measured = new Map<EndedRun, MeasuredRun>();
    for (const dir of ended.filter((one) => last.includes(one) || reference.has(one.job))) {
      measured.set(dir, { ...dir.job, cost: costSum(await keptJobCosts(this.#jobs, workspace, dir.name, dir.job)), dir });
    }
    return { runs: last.map((dir) => measured.get(dir)!), compared: comparedJobs([...measured.values()]) };
  }

  // Reads the run when it was expensive or had stopped and has no reading since its last round.
  async #consider(run: MeasuredRun, compared: readonly MeasuredRun[]): Promise<'limit' | undefined> {
    if (this.#unsaved.has(runKey(run.dir.job))) {
      return undefined;
    }
    const ready = await this.#gather(run, compared);
    if (ready === undefined || this.#closed) {
      return undefined;
    }
    const reading = await this.#read(ready.gathered, ready.settings);
    if (typeof reading !== 'object') {
      return reading === 'limit' ? 'limit' : undefined;
    }
    await this.#save(ready.gathered.run.dir.job, reading);
    return undefined;
  }

  // The input of a run and the settings, both as they stand right before the session. Undefined leaves the
  // run out of this look. An earlier reading is asked for in each directory in which the run stands: in
  // one that it has left, its file is missing.
  async #gather(first: MeasuredRun, among: readonly MeasuredRun[]): Promise<{ gathered: Gathered; settings: ExplainSettings } | undefined> {
    let run = first;
    let compared = among;
    for (let time = 1; time <= GATHER_TIMES && !this.#closed; time += 1) {
      const earlier = await readWatcher(this.#jobs, run.dir.workspace, run.dir.name, run.dir.job.created_at);
      if (typeof earlier === 'object' && earlier.round === run.dir.job.iteration) {
        return undefined;
      }
      const gathered = await this.#records(run, compared);
      const settings = await this.#settings(run.dir.workspace);
      if (settings === undefined) {
        return undefined;
      }
      const held = await this.#heldBy(run.dir);
      if (held !== undefined && sameRun(held, run.dir.job)) {
        if (!isEnded(run.dir.archived, held.state)) {
          return undefined;
        }
        if (held.iteration === run.dir.job.iteration) {
          return gathered === undefined ? undefined : { gathered, settings };
        }
      }
      const again = await twice(async () => {
        const ended = await this.#ended(first.dir.workspace);
        const found = ended.runs.find(({ dir }) => sameRun(dir.job, first.dir.job));
        return found === undefined ? undefined : { found, among: ended.compared };
      });
      if (again === undefined) {
        return undefined;
      }
      run = again.found;
      compared = again.among;
    }
    return undefined;
  }

  // The job whose directory it is by now.
  async #heldBy({ workspace, name }: EndedRun): Promise<Job | undefined> {
    try {
      return JSON.parse(await readFile(join(this.#jobs.dir(workspace, name), 'job.json'), 'utf8')) as Job;
    } catch { // moved or unreadable: the list of all jobs says where the run stands
      return undefined;
    }
  }

  // Undefined for a run that was neither expensive nor stopped, or whose log cannot be read.
  async #records(run: MeasuredRun, compared: readonly MeasuredRun[]): Promise<Gathered | undefined> {
    const { workspace, name, job } = run.dir;
    const expensive = unusualJob(run, compared) !== undefined;
    const path = this.#jobs.eventsPath(workspace, name);
    let log: string;
    let events: string;
    try {
      const { size, mtimeMs } = await stat(path);
      log = `${mtimeMs}:${size}`;
      if (size > STATS_MAX_EVENTS_BYTES || (!expensive && this.#unstopped.get(runKey(job)) === log)) {
        return undefined;
      }
      events = await readFile(path, 'utf8');
    } catch { // missing or unreadable: the next look asks again
      return undefined;
    }
    const causes = await roundCauses(this.#jobs, workspace, name, job, events);
    if ((causes?.stops ?? []).length === 0) {
      this.#unstopped.set(runKey(job), log);
      if (!expensive) {
        return undefined;
      }
    }
    return { run, expensive, causes, input: await watcherInput(this.#jobs, run.dir, events, causes) };
  }

  // 'limit' and 'closed' leave nothing behind.
  async #read({ run, expensive, causes, input: whole }: Gathered, settings: ExplainSettings): Promise<WatcherRecord | 'limit' | 'closed'> {
    const { created_at, iteration } = run.dir.job;
    const ask = watcherAsk(settings.language, whole);
    const asked: Asked<Pick<WatcherRecord, 'summary' | 'claims'>> | 'limit' | 'closed' = 'error' in ask ? { result: ask, attempts: [], model: settings.model }
      : await this.#ask(this.#model, ask.prompt, settings.model, (output) => checkedAnswer(output, ask.input, causes));
    if (typeof asked !== 'object') {
      return asked;
    }
    const { result, attempts, model } = asked;
    const read = 'error' in result ? { summary: null, claims: [], error: result.error } : { ...result, error: null };
    return {
      run: created_at, round: iteration, expensive, stopped: (causes?.stops ?? []).length > 0, job: run.cost, model, read_at: this.#now().toISOString(), cost: sumOf(attempts), ...read, attempts,
    };
  }

  // Asks until an answer counts, at most WATCHER_ATTEMPTS times. 'limit' and 'closed' leave nothing behind.
  async #ask<T, R extends object>(session: SessionModel<T>, prompt: string, name: string, check: (output: T) => R | { error: string }): Promise<Asked<R> | 'limit' | 'closed'> {
    const attempts: WatcherAttempt[] = [];
    let model = name;
    let result: R | { error: string };
    do {
      const { outcome, late } = await this.#attempt(session, prompt, name);
      if (this.#closed) {
        return 'closed';
      }
      if (!outcome.ok && limitOrLogin(outcome.message, this.#now())) {
        return 'limit';
      }
      attempts.push({ at: this.#now().toISOString(), usd: priceOf(outcome) });
      model = outcome.model ?? model;
      if (late) {
        result = { error: `it took longer than ${TIMEOUT_MINUTES} minutes` };
      } else {
        result = outcome.ok ? check(outcome.output) : { error: errorLine(outcome.message) };
      }
    } while ('error' in result && attempts.length < WATCHER_ATTEMPTS);
    return { result, attempts, model };
  }

  // Never throws. A failure without usage cost nothing, one with null has no known price. late means that
  // the time was over before the session answered: its answer does not count, but its price does.
  async #attempt<T>(begin: SessionModel<T>, prompt: string, model: string): Promise<{ outcome: StructuredOutcome<T>; late: boolean }> {
    const startedAt = new Date().toISOString();
    const failed = (message: string, usage?: null): StructuredOutcome<T> => (
      { ok: false, message, ...(usage === undefined ? {} : { usage }), model: null, startedAt, endedAt: new Date().toISOString() });
    let cwd: string;
    try {
      cwd = await mkdtemp(join(tmpdir(), 'sf-watcher-'));
    } catch (error) {
      console.error(error);
      return { outcome: failed(`the session could not make its empty folder (${(error as NodeJS.ErrnoException).code ?? 'unknown error'})`), late: false };
    }
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), this.#timeoutMs);
    const signal = AbortSignal.any([this.#ending.signal, timeout.signal]);
    const session = begin(prompt, { model, cwd, signal });
    const outcome = await settled(session, signal, this.#settleMs).catch((error: unknown) => failed(error instanceof Error ? error.message : String(error), null));
    clearTimeout(timer);
    // What the session gave is held already, so a folder that stays behind takes nothing from it.
    await rm(cwd, { recursive: true, force: true }).catch((error: unknown) => console.error(error));
    return { outcome: outcome ?? failed('the session did not end', null), late: timeout.signal.aborted };
  }

  // The run can have been archived meanwhile, also between the look for its directory and the write. Then
  // it is looked up once more.
  async #save(job: Job, record: WatcherRecord): Promise<void> {
    try {
      const first = await this.#nameOf(job);
      try {
        await writeWatcher(this.#jobs, job.workspace, first, record);
      } catch (error) {
        const second = await this.#nameOf(job);
        if (second === first) {
          throw error;
        }
        await writeWatcher(this.#jobs, job.workspace, second, record);
      }
    } catch (error) {
      this.#unsaved.add(runKey(job));
      console.error(error);
      return;
    }
    try {
      this.#onWritten?.(job.workspace, job.ticket);
    } catch (error) {
      console.error(error);
    }
  }

  async #nameOf(job: Job): Promise<string> {
    const dir = await twice(async () => (await this.#jobs.listAll()).find((one) => one.job !== undefined && sameRun(one.job, job)));
    if (dir === undefined) {
      throw new Error(`The run of ${job.workspace}/${job.ticket} from ${job.created_at} is gone, so what it was read for is not saved.`);
    }
    return dir.name;
  }
}
