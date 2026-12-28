// The explainer describes a job's stop in the user's language using a tool-free session.
// It writes only explanation.json. The user answers through the stop's own actions.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as z from 'zod/v4';
import { acceptedBy } from './accepted-findings.js';
import { writeFileAtomic } from './atomic.js';
import { MAX_MODEL_INPUT_CHARS } from './digest.js';
import { digestSessionOptions } from './digest-run.js';
import { atEarlyOwnStep, WORKFLOW_EDGE_QUESTION, WORKFLOW_QUESTION } from './execution/workflow-step-control.js';
import { jobUserMessages } from './job-stream.js';
import { claudeReviews, type Job, type JobStore, oldRun } from './jobs.js';
import { DECISIONS, type LedgerEntry, unsettled } from './ledger.js';
import { explainPrompt } from './prompts.js';
import { configDir as defaultConfigDir, explainSettings, type ExplainSettings, loadRegistry } from './registry.js';
import { runStructuredSession, type StructuredOutcome } from './review.js';
import { type ActionId, canonicalStop, designHold, type JobFacts, jobActions, SETTLE_LABELS, settleEntries } from './stops.js';
import { parseFrontMatter } from './task-file.js';

export const EXPLANATION_FILE = 'explanation.json';
export const EXPLAIN_TIMEOUT_MS = 120_000;
export const EXPLAIN_ATTEMPTS = 2;
export const EXPLAIN_PARALLEL = 2;
export const MAX_HEADLINE_CHARS = 140;
export const MAX_EXPLANATION_WORDS = 120;

const explainOutput = z.strictObject({
  headline: z.string().min(1).max(MAX_HEADLINE_CHARS).describe('One sentence: what is needed from the user.'),
  explanation: z.string().min(1).describe(`At most ${MAX_EXPLANATION_WORDS} words, short sentences: what the user would see, what was planned, what happened, why the job cannot decide alone.`),
  choices: z.array(z.strictObject({
    choice: z.string().min(1).describe('What the user can do, in plain words.'),
    effect: z.string().min(1).describe('What then happens.'),
    recommended: z.boolean().describe('True for exactly one choice.'),
  })).min(1).max(4),
  recommendation: z.string().min(1).describe('One sentence: which choice and why.'),
});
export type ExplainOutput = z.output<typeof explainOutput>;
const { $schema: _draft, ...explainSchema } = z.toJSONSchema(explainOutput, { target: 'draft-7' });
export const EXPLAIN_SCHEMA: Record<string, unknown> = explainSchema;

// JSON Schema only describes the word limit. Check it before accepting the model output.
export function outputProblem(output: ExplainOutput): string | null {
  const words = output.explanation.split(/\s+/u).filter((word) => word !== '').length;
  if (words > MAX_EXPLANATION_WORDS) {
    return `The explanation has ${words} words; at most ${MAX_EXPLANATION_WORDS} are allowed.`;
  }
  const recommended = output.choices.filter((choice) => choice.recommended).length;
  return recommended === 1 ? null : `The explanation recommends ${recommended} choices; exactly one must be recommended.`;
}

export interface StopId {
  at: string;
  code: string;
}

export function stopId(job: Job): StopId | null {
  // A question explains itself.
  return job.state === 'needs_human' && job.error?.code !== WORKFLOW_QUESTION && job.error?.code !== WORKFLOW_EDGE_QUESTION ? { at: job.updated_at, code: job.error?.code ?? '' } : null;
}

export const sameStop = (a: StopId, b: StopId): boolean => a.at === b.at && a.code === b.code;
const stopKey = (stop: StopId): string => `${stop.at}\n${stop.code}`;
const jobKey = (job: Job): string => `${job.workspace}/${job.ticket}`;

// Usage limits need no explanation because the dashboard shows when to try Go on.
export function usageLimitStop(job: Job, now: Date): boolean {
  return job.error !== undefined && canonicalStop(job.error.code, job.error.message, now) === 'usage_limit';
}

const recordSchema = z.strictObject({
  stop: z.strictObject({ at: z.string(), code: z.string() }),
  model: z.string(),
  language: z.string(),
  started_at: z.string(),
  ended_at: z.string().nullable(),
  cost_usd: z.number().nullable(),
  output: explainOutput.nullable(),
  error: z.string().nullable(),
});
// A pending record has null output, error and ended_at.
export type ExplanationRecord = z.output<typeof recordSchema>;

export function explanationPath(jobs: JobStore, workspace: string, ticket: string): string {
  return join(jobs.dir(workspace, ticket), EXPLANATION_FILE);
}

// Never throws. A missing, unreadable or invalid record gives undefined.
export async function readExplanation(jobs: JobStore, workspace: string, ticket: string): Promise<ExplanationRecord | undefined> {
  try {
    const parsed = recordSchema.safeParse(JSON.parse(await readFile(explanationPath(jobs, workspace, ticket), 'utf8')));
    return parsed.success ? parsed.data : undefined;
  } catch { // Read or JSON parse failure means no explanation.
    return undefined;
  }
}

// Only show a record for the current stop. Hide pending records for old runs, which cannot finish.
export async function currentExplanation(jobs: JobStore, job: Job): Promise<ExplanationRecord | null> {
  const stop = stopId(job);
  if (stop === null) {
    return null;
  }
  const record = await readExplanation(jobs, job.workspace, job.ticket);
  return record !== undefined && sameStop(record.stop, stop) && !(record.ended_at === null && oldRun(job)) ? record : null;
}

// Keep entries settled by this iteration's Accept in the list for review_disputed and
// review_churn. MR preparation can fail after Accept settles them, leaving the same stop.
// Null means this stop has no ledger list.
export function ledgerStopEntries(code: string, ledger: LedgerEntry[], iteration?: number): LedgerEntry[] | null {
  const settledHere = (entry: LedgerEntry): boolean => iteration !== undefined && acceptedBy(entry, code, iteration);
  if (code === 'escalated' || code === 'review_disputed') {
    const waiting = new Set(unsettled(ledger));
    return ledger.filter((entry) => waiting.has(entry) || settledHere(entry));
  }
  if (code === 'iteration_limit') {
    return ledger.filter((entry) => entry.status === 'open' && entry.severity !== 'nit');
  }
  return code === 'review_churn' ? ledger.filter((entry) => entry.status === 'open' || settledHere(entry)) : null;
}

export interface StopAnswer {
  label: string;
  command: string;
}

export type StopFacts = Pick<JobFacts, 'ledger' | 'review' | 'earlyStep'>;

export function actionCommand(job: Pick<Job, 'workspace' | 'ticket'>, action: ActionId): string {
  const args = action === 'goon' ? ['say', '"Go on."'] : action === 'say' ? ['say', '"<message>"'] : action === 'answer-yes' || action === 'answer-no' ? action.split('-') : [action];
  return ['sf', args[0]!, job.workspace, job.ticket, ...args.slice(1)].join(' ');
}

export function stopAnswers(job: Job, facts: StopFacts, now = new Date()): StopAnswer[] {
  const answer = (label: string, command: string): StopAnswer => ({ label, command });
  if (job.state === 'needs_human' && job.error?.code === 'decision_requested') {
    return [answer('List the decisions', `sf decision list ${job.workspace} ${job.ticket}`), answer('Abort', actionCommand(job, 'abort'))];
  }
  if (designHold(job) || (job.state === 'needs_human' && job.error?.code === 'hook_failed')) {
    return [answer('Restart', actionCommand(job, 'restart')), answer('Abort', actionCommand(job, 'abort'))];
  }
  const actions = jobActions(job, { ...facts, gate: undefined, mrHost: null }, now).actions
    .filter((shown) => shown.action !== 'abort' && !(shown.action === 'say' && shown.label === 'Send'))
    .map((shown) => answer(shown.label.replace(/…$/u, ''), actionCommand(job, shown.action)));
  const settle = settleEntries(job, facts.ledger, now).flatMap((entry) => DECISIONS.map((decision) => (
    answer(`${SETTLE_LABELS[decision]} (${entry.id})`, `${actionCommand(job, 'settle')} ${entry.id} ${decision}`))));
  // Before the first published change there is no Implementer to read a message.
  const send = facts.earlyStep === true ? [] : [answer('Send a message', actionCommand(job, 'say'))];
  return [...actions, ...settle, ...send, answer('Abort', actionCommand(job, 'abort'))];
}

export interface ExplainInput {
  task: { title: string; goal: string };
  stop: { code: string; message: string };
  entries: Array<{ id: string; severity: string; status: string; path: string; problem: string; expected: string; response: string; dispute: { reviewer: string; reason: string } | null }>;
  report: { done: string; open_questions: string };
  your_messages: Array<{ iteration: number; at: string | null; text: string }>;
  answers: StopAnswer[];
}

// Only lines starting with three backticks toggle fence handling.
function sections(text: string): Array<{ heading: string; level: number; body: string }> {
  const found: Array<{ heading: string; level: number; lines: string[] }> = [];
  let fenced = false;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('```')) {
      fenced = !fenced;
    }
    const heading = fenced ? null : /^(#{1,2}) (.*)$/.exec(line);
    if (heading !== null) {
      found.push({ heading: heading[2]!.trim(), level: heading[1]!.length, lines: [] });
    } else {
      found.at(-1)?.lines.push(line);
    }
  }
  return found.map(({ heading, level, lines }) => ({ heading, level, body: lines.join('\n').trim() }));
}

export function taskGoal(task: string | undefined): { title: string; goal: string } {
  if (task === undefined) {
    return { title: '', goal: '' };
  }
  // Use the same front matter boundary as parseFrontMatter.
  const lines = task.split(/\r?\n/);
  const end = lines[0] === '---' ? lines.indexOf('---', 1) : -1;
  const all = sections(end < 0 ? task : lines.slice(end + 1).join('\n'));
  const title = parseFrontMatter(task)?.get('title') || (all.find((section) => section.level === 1)?.heading ?? '');
  const levelTwo = all.filter((section) => section.level === 2);
  const goal = levelTwo.find((section) => section.heading.startsWith('Goal')) ?? levelTwo[0];
  return { title, goal: goal === undefined ? '' : `## ${goal.heading}\n\n${goal.body}`.trim() };
}

export function reportSections(report: string | undefined): { done: string; open_questions: string } {
  const all = sections(report ?? '').filter((section) => section.level === 2);
  const body = (name: string): string => all.find((section) => section.heading === name || section.heading.startsWith(`${name} `))?.body ?? '';
  return { done: body('Done'), open_questions: body('Open questions') };
}

// Use the recorded user messages with the factory's additions removed.
export async function userMessages(jobs: JobStore, job: Job): Promise<ExplainInput['your_messages']> {
  const from = Math.max(1, job.iteration - 1);
  return (await jobUserMessages(jobs, job.workspace, job.ticket)).filter((m) => m.iteration >= from);
}

// Read the saved Task copy, which reflects what the Implementer received.
export async function explainInput(jobs: JobStore, job: Job, now = new Date()): Promise<ExplainInput> {
  const ledger = await jobs.readLedger(job.workspace, job.ticket);
  const review = job.iteration >= 1 && claudeReviews(job) ? await jobs.readReview(job.workspace, job.ticket, job.iteration) : undefined;
  let report: string | undefined;
  if (job.iteration >= 1) {
    report = await jobs.readIteration(job.workspace, job.ticket, job.iteration).then(({ report: text }) => text, () => undefined);
  }
  const code = job.error?.code ?? '';
  return {
    task: taskGoal(await jobs.readTaskCopy(job.workspace, job.ticket)),
    stop: { code, message: job.error?.message ?? '' },
    entries: (ledgerStopEntries(code, ledger, job.iteration) ?? []).map((entry) => ({
      id: entry.id, severity: entry.severity, status: entry.status, path: entry.path, problem: entry.problem, expected: entry.expected, response: entry.response,
      dispute: entry.dispute === null ? null : { reviewer: entry.dispute.reviewer, reason: entry.dispute.reason },
    })),
    report: reportSections(report),
    your_messages: await userMessages(jobs, job),
    answers: stopAnswers(job, { ledger, review, earlyStep: await atEarlyOwnStep(jobs, job) }, now),
  };
}

// If text needs cutting and the limit is at most one, return empty. Keep surrogate pairs intact.
function shorten(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }
  if (limit <= 1) {
    return '';
  }
  let end = limit - 1;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return `${text.slice(0, end)}…`;
}

// Trim a copy, starting with the oldest user messages, then the Report's Open questions and
// Done, then each finding's expected text from last to first. If the untrimmed fields alone
// exceed the JSON character cap, return null.
export function capExplainInput(input: ExplainInput, max: number): ExplainInput | null {
  const capped: ExplainInput = structuredClone(input);
  const size = (): number => JSON.stringify(capped).length;
  while (size() > max && capped.your_messages.length > 0) {
    capped.your_messages.shift();
  }
  // JSON escapes can make the text longer, so check the serialized size again after each cut.
  const cut = (get: () => string, set: (text: string) => void): void => {
    while (size() > max && get() !== '') {
      set(shorten(get(), get().length - (size() - max) - 1));
    }
  };
  cut(() => capped.report.open_questions, (text) => { capped.report.open_questions = text; });
  cut(() => capped.report.done, (text) => { capped.report.done = text; });
  for (const entry of [...capped.entries].reverse()) {
    cut(() => entry.expected, (text) => { entry.expected = text; });
  }
  return size() > max ? null : capped;
}

// Never throws. A failed session returns a failed outcome.
export type ExplainModel = (prompt: string, options: { model: string; cwd: string; signal: AbortSignal }) => Promise<StructuredOutcome<ExplainOutput>>;

// Pass an empty working directory. Keep the session's output structured and settings disabled
// so it cannot pick up project or user instructions.
export function sdkExplainModel(claudePath: string | undefined): ExplainModel {
  return (prompt, { model, cwd, signal }) => runStructuredSession(prompt, digestSessionOptions(cwd, model, claudePath, signal), {
    schema: EXPLAIN_SCHEMA, output: explainOutput, noun: 'explanation', outputNoun: 'explanation',
  });
}

export interface ExplainerOptions {
  jobs: JobStore;
  configDir?: string;
  claudePath?: string | undefined;
  model?: ExplainModel;
  now?: () => Date;
  timeoutMs?: number;
  parallel?: number;
  // Called after each write, including the pending record.
  onWritten?: (workspace: string, ticket: string) => void;
}

interface Queued {
  job: Job;
  stop: StopId;
  settings: ExplainSettings;
}

interface Running {
  key: string;
  stop: StopId;
  controller: AbortController;
}

export class Explainer {
  readonly #jobs: JobStore;
  readonly #configDir: string;
  readonly #model: ExplainModel;
  readonly #now: () => Date;
  readonly #timeoutMs: number;
  readonly #parallel: number;
  readonly #onWritten: ExplainerOptions['onWritten'];
  readonly #seen = new Map<string, string>();
  // At most one queued explanation per job, in arrival order.
  readonly #queue = new Map<string, Queued>();
  readonly #running = new Set<Running>();
  readonly #tasks = new Set<Promise<unknown>>();
  readonly #writes = new Map<string, Promise<void>>();
  #closed = false;

  constructor(options: ExplainerOptions) {
    this.#jobs = options.jobs;
    this.#configDir = options.configDir ?? defaultConfigDir();
    this.#model = options.model ?? sdkExplainModel(options.claudePath);
    this.#now = options.now ?? (() => new Date());
    this.#timeoutMs = options.timeoutMs ?? EXPLAIN_TIMEOUT_MS;
    this.#parallel = options.parallel ?? EXPLAIN_PARALLEL;
    this.#onWritten = options.onWritten;
  }

  // Never throws. Errors are logged by the tracked task.
  jobChanged(job: Job): void {
    this.#track(this.#consider(job));
  }

  // On startup, retry pending explanations. A saved error ends retries for that stop.
  async start(): Promise<void> {
    for (const job of await this.#jobs.list()) {
      if (job.state === 'needs_human') {
        await this.#consider(job);
      }
    }
  }

  close(): void {
    this.#closed = true;
    this.#queue.clear();
    for (const run of this.#running) {
      run.controller.abort();
    }
  }

  async idle(): Promise<void> {
    while (this.#tasks.size > 0) {
      await Promise.allSettled([...this.#tasks]);
    }
  }

  #track(task: Promise<unknown>): void {
    const tracked = task.catch((error: unknown) => console.error(error)).finally(() => this.#tasks.delete(tracked));
    this.#tasks.add(tracked);
  }

  #cancel(key: string): void {
    this.#queue.delete(key);
    for (const run of this.#running) {
      if (run.key === key) {
        run.controller.abort();
      }
    }
  }

  async #consider(job: Job): Promise<void> {
    const key = jobKey(job);
    const stop = oldRun(job) ? null : stopId(job);
    if (stop === null) {
      if (this.#seen.delete(key)) {
        this.#cancel(key);
      }
      return;
    }
    const id = stopKey(stop);
    if (this.#seen.get(key) === id) {
      return;
    }
    this.#seen.set(key, id);
    this.#cancel(key);
    const current = (): boolean => !this.#closed && this.#seen.get(key) === id;
    if (this.#closed || usageLimitStop(job, this.#now())) {
      return;
    }
    // Reread settings for each stop so edits take effect without restarting.
    const settings = explainSettings(await loadRegistry(this.#configDir));
    if (!settings.on || !current()) {
      return;
    }
    const stored = await readExplanation(this.#jobs, job.workspace, job.ticket);
    if (!current() || (stored !== undefined && sameStop(stored.stop, stop) && stored.ended_at !== null)) {
      return;
    }
    this.#queue.set(key, { job, stop, settings });
    this.#pump();
  }

  #pump(): void {
    while (!this.#closed && this.#running.size < this.#parallel && this.#queue.size > 0) {
      const [key, queued] = this.#queue.entries().next().value!;
      this.#queue.delete(key);
      const run: Running = { key, stop: queued.stop, controller: new AbortController() };
      this.#running.add(run);
      this.#track(this.#explain(queued, run).finally(() => {
        this.#running.delete(run);
        this.#pump();
      }));
    }
  }

  #live(run: Running): boolean {
    return !this.#closed && !run.controller.signal.aborted && this.#seen.get(run.key) === stopKey(run.stop);
  }

  // Serialize each job's check and write so a stale explanation cannot overwrite a newer one.
  #write(job: Job, record: ExplanationRecord, allowed: () => Promise<boolean>): Promise<void> {
    const key = jobKey(job);
    const step = (this.#writes.get(key) ?? Promise.resolve()).then(async () => {
      if (!(await allowed())) {
        return;
      }
      await writeFileAtomic(explanationPath(this.#jobs, job.workspace, job.ticket), Buffer.from(`${JSON.stringify(record, null, 2)}\n`));
      try {
        this.#onWritten?.(job.workspace, job.ticket);
      } catch (error) {
        console.error(error);
      }
    });
    const settled = step.catch(() => undefined);
    this.#writes.set(key, settled);
    void settled.then(() => {
      if (this.#writes.get(key) === settled) {
        this.#writes.delete(key);
      }
    });
    return step;
  }

  async #explain({ job, stop, settings }: Queued, run: Running): Promise<void> {
    const pending: ExplanationRecord = {
      stop, model: settings.model, language: settings.language, started_at: this.#now().toISOString(), ended_at: null, cost_usd: null, output: null, error: null,
    };
    await this.#write(job, pending, async () => this.#live(run));
    if (!this.#live(run)) {
      return;
    }
    const result = await this.#call(job, settings, run).catch((error: unknown) => ({ output: null, cost: null, error: error instanceof Error ? error.message : String(error) }));
    // Finish only if the file on disk belongs to this stop.
    await this.#write(job, { ...pending, ended_at: this.#now().toISOString(), cost_usd: result.cost, output: result.output, error: result.error }, async () => {
      if (!this.#live(run)) {
        return false;
      }
      const stored = await readExplanation(this.#jobs, job.workspace, job.ticket);
      return stored !== undefined && sameStop(stored.stop, stop) && this.#live(run);
    });
  }

  async #call(job: Job, settings: ExplainSettings, run: Running): Promise<{ output: ExplainOutput | null; cost: number | null; error: string | null }> {
    const input = await explainInput(this.#jobs, job, this.#now());
    // Count the prompt's own text against the input cap.
    const overhead = explainPrompt(settings.language, null).length - 'null'.length;
    const capped = capExplainInput(input, MAX_MODEL_INPUT_CHARS - overhead);
    if (capped === null) {
      return { output: null, cost: null, error: `The stop's data is longer than ${MAX_MODEL_INPUT_CHARS} characters even without the user's messages, the Report and the expected texts; no explanation was made.` };
    }
    const prompt = explainPrompt(settings.language, capped);
    let error = 'The explanation was not made.';
    for (let attempt = 1; attempt <= EXPLAIN_ATTEMPTS && !run.controller.signal.aborted; attempt += 1) {
      const timeout = AbortSignal.timeout(this.#timeoutMs);
      const cwd = await mkdtemp(join(tmpdir(), 'sf-explain-'));
      let outcome: StructuredOutcome<ExplainOutput>;
      try {
        outcome = await this.#model(prompt, { model: settings.model, cwd, signal: AbortSignal.any([run.controller.signal, timeout]) });
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
      if (outcome.ok) {
        const problem = outputProblem(outcome.output);
        if (problem === null) {
          return { output: outcome.output, cost: outcome.costUsd, error: null };
        }
        error = problem;
      } else {
        error = timeout.aborted ? `The model call timed out after ${this.#timeoutMs / 1000} seconds.` : outcome.message;
      }
    }
    return { output: null, cost: null, error };
  }
}

export function explanationLines(record: ExplanationRecord | null): string[] {
  if (record === null || record.output === null) {
    const why = record === null ? [] : record.error !== null ? [`The explanation failed: ${record.error}`] : ['It is being written.'];
    return ['No explanation for the current stop.', ...why];
  }
  const { headline, explanation, choices, recommendation } = record.output;
  return [
    headline, '', explanation, '', 'Choices:',
    ...choices.map((choice) => `- ${choice.choice}${choice.recommended ? ' (recommended)' : ''}: ${choice.effect}`),
    '', `Recommendation: ${recommendation}`, '', `Explained by ${record.model}${record.cost_usd !== null ? ` · $${record.cost_usd.toFixed(2)}` : ''}`,
  ];
}
