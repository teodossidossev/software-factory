// Read the job and Task records for Goals and budget calibration.
// Keep attempts with unknown usage when their records are unreadable.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { type FileHandle, lstat, open, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { type AnsweredQuestion, coordinatorFile, stateOf } from './coordinator.js';
import { readOwnFile } from './decision-settings.js';
import { type BugLinksFile, readBugLinks } from './bug-links.js';
import { readSavedFacts, saveFacts } from './goals-facts.js';
import type { RequestSender } from './job-events.js';
import type { GateTokens, Job, JobDir, JobStore, TaskPoints } from './jobs.js';
import { type Landing, type LandingMr, readLanding } from './landings.js';
import { type LedgerEntry, SIMPLIFIER } from './ledger.js';
import { mergeTime } from './merge-time.js';
import { FINDINGS_FILE, type FindingsRecord, readFindings } from './mr-findings.js';
import { IMPLEMENTER_QUESTION } from './question-stop.js';
import { REVIEWER } from './review.js';
import { iterationResults, type StemmedResult, ticketCheckResults } from './review-result-store.js';
import type { ResultTokens, ReviewResult } from './review-results.js';
import { STATS_MAX_EVENTS_BYTES } from './stats.js';
import { USER_ACTION_GAP_FILE } from './user-actions.js';

export type UsageStep = 'implementer' | 'claude_review' | 'simplify' | 'last_review' | 'codex_gate' | 'task_check';
export type TokenRole = 'implementer' | 'claude_review' | 'simplify';

// Omit usage keys that do not apply. Null means the measurement is unknown.
export interface Attempt {
  step: UsageStep;
  source: 'classic' | 'sidecar';
  iteration: number | null; // Null for Task checks.
  started_at: string | null;
  usd?: number | null;
  codex?: GateTokens | null;
  claude?: ResultTokens | null;
}

export interface AcceptMark {
  kind: 'gate_override' | 'tests' | 'e2e' | 'simplify_skip';
  iteration: number;
  ts: string;
  findings: number | null; // Null for an override with no count.
}

export interface JobFacts {
  workspace: string;
  dir: string;
  archived: boolean;
  ticket: string;
  created_at: string;
  // Use the points frozen in job.json at claim time. Null means no saved estimate.
  points: TaskPoints | null;
  // The stored engine label (ADR 0006), 'classic' when job.json has none. No number is computed
  // from it. It stays part of the facts, so the saved ones of archived jobs still count.
  engine?: 'classic' | 'workflow';
  mr_merged: boolean;
  // From job.json when the MR is marked merged.
  mr: LandingMr & { merged_at: string | null } | null;
  events: 'read' | 'skipped' | 'unreadable';
  // In log order. An undated landing has a separate flag.
  landings: Landing[];
  landing_undated: boolean;
  // Null means missing. 'invalid' means the findings record is unreadable or malformed.
  findings: FindingsRecord | 'invalid' | null;
  // Times of transitions to ready_for_human_review or handed_over.
  ready: string[];
  // SDK totals add cache reads and writes to uncached input and output.
  results: Array<{ role: TokenRole; iteration: number; ts: string; tokens: number }>;
  // Prompts that start a turn and owe an SDK result.
  prompts: string[];
  // Whether job.json expects Say and Settle events.
  user_actions: boolean;
  // Treat an unreadable gap marker as present.
  actions_gap: boolean;
  // A state-changing Say shares its decision row's time.
  says: string[];
  // Question stops and linked Says in log order.
  question_stops: Array<{ ts: string; iteration: number }>;
  linked_says: Array<{ ts: string; stop: { ts: string; iteration: number } }>;
  settles: Array<{ id: string; ts: string }>;
  quick_fixes: string[];
  // Who sent which command, of every command whose sender the log has.
  acted: Array<{ command: string; by: RequestSender; ts: string }>;
  // Both sources may record the same Accept.
  accept_events: AcceptMark[];
  accept_files: AcceptMark[];
  attempts: Attempt[];
  // Count one settlement per batch offer. Exclude Accept and Simplify settlements.
  ledger_settlements: Array<{ id: string; at: string }>;
  // User Say rows, excluding factory retries.
  say_decisions: string[];
  malformed: number;
  unreadable: number;
}

export type ReadableDir = JobDir & { job: Job };

// Keep ts, iteration and prompt first in the log JSON so the reader counts the prompt.
const PROMPT_LINE = /^\{"ts":"[^"]*","iteration":\d+,"prompt":/;
const EVENT_MARKS = ['"type":"result"','"state":{', '"type":"merge_request"', '"type":"merged_on_target"', '"type":"user_action"', '"type":"gate_overridden"', '"type":"quick_fix"', '"type":"acted"', '"type":"tests"', '"type":"e2e"', '"type":"simplify_chosen"', '"type":"technical_retry"'];
const READY_STATES: readonly string[] = ['ready_for_human_review', 'handed_over'];
// Keep this in sync with acceptNote in accepted-findings.ts.
const ACCEPT_NOTE = /^Accepted over \S+ in iteration \d+\.$/;
const CHECK_FILE = /^([0-9a-f]{16})\.json$/;
const ITERATION_STEMS: ReadonlyArray<[string, UsageStep]> = [['review', 'claude_review'], ['gate', 'codex_gate'], ['simplify', 'simplify'], ['last-review', 'last_review']];

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0);
const costOf = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);
const timeOf = (value: unknown): string | null => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null);

// Match a batch Settle to its ledger entries by offer ID so the batch counts once.
const batchKey = (offerId: string): string => `offer:${offerId}`;

// Pass only settled entries. Each batch uses its first entry's time.
function batchSettlements(entries: readonly LedgerEntry[]): Array<{ id: string; at: string }> {
  const seen = new Set<string>();
  return entries.flatMap((entry) => {
    const offer = entry.settled?.batch?.offer_id;
    if (offer === undefined) {
      return [{ id: entry.id, at: entry.settled!.at }];
    }
    if (seen.has(offer)) {
      return [];
    }
    seen.add(offer);
    return [{ id: batchKey(offer), at: entry.settled!.at }];
  });
}
const tokensOf = (value: unknown): GateTokens | null => (isObject(value) ? { input: count(value.input), cached_input: count(value.cached_input), output: count(value.output) } : null);

// The attempt ID starts with a UTC timestamp (yyyymmddThhmmssmmmZ).
export function attemptStart(attempt: string): string | null {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z-/.exec(attempt);
  return match === null ? null : `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.${match[7]}Z`;
}

export const sameTime = (a: string | null, b: string | null): boolean => a !== null && b !== null && Date.parse(a) === Date.parse(b);

const CLAUDE_TOKEN_STEPS: readonly UsageStep[] = ['task_check', 'last_review'];
const claudeKey = (step: UsageStep): Pick<Attempt, 'claude'> => (CLAUDE_TOKEN_STEPS.includes(step) ? { claude: null } : {});

// An unreadable Task check may have used both providers.
const unknownUsage = (step: UsageStep): Pick<Attempt, 'usd' | 'codex' | 'claude'> => ({
  ...(step === 'codex_gate' ? { codex: null } : step === 'task_check' ? { usd: null, codex: null } : { usd: null }), ...claudeKey(step),
});

type Usage = Pick<Attempt, 'usd' | 'codex' | 'claude'>;

// Zero USD counts only with a positive Claude token total.
// The attempt's own tokens distinguish a measured zero from a default cost.
export function usdOf(attempt: Pick<Attempt, 'usd' | 'claude'>): number | null {
  const { usd, claude } = attempt;
  const tokens = claude !== null && claude !== undefined && claude.input + claude.cached_input + claude.output > 0;
  return typeof usd === 'number' && (usd > 0 || (usd === 0 && tokens)) ? usd : null;
}

// A summary and a sidecar with the same start millisecond can describe the same attempt.
// With one match, the summary replaces an unreadable sidecar or can fill in unknown USD.
// Ignore the summary if several sidecars match. An unlisted directory adds one unknown attempt.
function mergeAttempts(step: UsageStep, iteration: number | null, classic: Pick<Attempt, 'started_at' | 'usd' | 'codex'> | 'unreadable' | undefined, sidecars: readonly ReviewResult[], failed: readonly string[], usage: (result: ReviewResult) => Usage, unscanned = false): Attempt[] {
  const unknown = (source: Attempt['source'], started_at: string | null): Attempt => ({ step, source, iteration, started_at, ...unknownUsage(step) });
  const seen = new Set<string>();
  const once = (attempt: string): boolean => {
    const fresh = !seen.has(attempt);
    seen.add(attempt);
    return fresh;
  };
  const read = new Set<Attempt>();
  const attempts: Attempt[] = [];
  for (const result of sidecars.filter((entry) => once(entry.attempt))) {
    const own: Attempt = { step, source: 'sidecar', iteration, started_at: attemptStart(result.attempt), ...usage(result) };
    read.add(own);
    attempts.push(own);
  }
  attempts.push(...failed.filter(once).map((attempt) => unknown('sidecar', attemptStart(attempt))), ...(unscanned ? [unknown('sidecar', null)] : []));
  if (classic === 'unreadable') {
    return [...attempts, unknown('classic', null)];
  }
  if (classic === undefined) {
    return attempts;
  }
  const own: Attempt = { step, source: 'classic', iteration, ...classic, ...('usd' in classic ? claudeKey(step) : {}) };
  const matches = classic.started_at === null ? [] : attempts.flatMap((attempt, index) => (sameTime(attempt.started_at, classic.started_at) ? [index] : []));
  if (matches.length === 0) {
    attempts.push(own);
  } else if (matches.length === 1) {
    const index = matches[0]!;
    const match = attempts[index]!;
    const usd = typeof classic.usd === 'number' && classic.usd > 0 ? classic.usd : undefined;
    if (!read.has(match)) {
      attempts[index] = own;
    } else if ('usd' in match && usdOf(match) === null && usd !== undefined) {
      attempts[index] = { ...match, usd };
    }
  }
  return attempts;
}

const sidecarClaude = (step: UsageStep, result: ReviewResult): Usage => ({ usd: result.metrics.cost_usd, ...(CLAUDE_TOKEN_STEPS.includes(step) ? { claude: result.metrics.tokens } : {}) });

// A missing executor means the primary was Claude.
const checkUsage = (result: ReviewResult): Usage => (result.metrics.executor === 'codex'
  ? { codex: result.metrics.tokens }
  : { ...sidecarClaude('task_check', result), ...(result.metrics.codex !== undefined ? { codex: result.metrics.codex.tokens } : {}) });

function resultTokens(message: unknown): number | undefined {
  if (!isObject(message) || message.type !== 'result') {
    return undefined;
  }
  const usage = isObject(message.usage) ? message.usage : {};
  return count(usage.input_tokens) + count(usage.cache_read_input_tokens) + count(usage.cache_creation_input_tokens) + count(usage.output_tokens);
}

type EventFacts = Pick<JobFacts, 'landings' | 'landing_undated' | 'ready' | 'results' | 'prompts' | 'says' | 'question_stops' | 'linked_says' | 'settles' | 'quick_fixes' | 'acted' | 'accept_events' | 'malformed'> & {
  // Attribute the next state change to a retry while its latest outcome is 'started'.
  own_changes: string[];
  retrying: boolean;
  // The prompt's attempt until the Implementer reports a result.
  open_attempt?: string | undefined;
};
const noEventFacts = (): EventFacts => ({ landings: [], landing_undated: false, ready: [], results: [], prompts: [], says: [], question_stops: [], linked_says: [], settles: [], quick_fixes: [], acted: [], accept_events: [], malformed: 0, own_changes: [], retrying: false });

function stopOf(value: unknown): { ts: string; iteration: number } | undefined {
  const ts = isObject(value) ? timeOf(value.ts) : null;
  return isObject(value) && ts !== null && Number.isSafeInteger(value.iteration) ? { ts, iteration: value.iteration as number } : undefined;
}

function parsed(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch { // invalid JSON: count the line as malformed
    return undefined;
  }
}

// Parse even unmarked lines to catch damage to the event marker.
// Landing records count regardless of JSON spacing.
function addLine(facts: EventFacts, line: string): void {
  const marked = PROMPT_LINE.test(line) || EVENT_MARKS.some((mark) => line.includes(mark));
  if (!marked && line.trim() === '') {
    return;
  }
  const record = parsed(line);
  if (!isObject(record)) {
    facts.malformed += 1;
    return;
  }
  if (!marked && record.type !== 'merge_request' && record.type !== 'merged_on_target') {
    facts.malformed += timeOf(record.ts) === null ? 1 : 0;
    return;
  }
  const ts = timeOf(record.ts);
  facts.malformed += ts === null ? 1 : 0;
  const iteration = typeof record.iteration === 'number' && Number.isSafeInteger(record.iteration) ? record.iteration : 0;
  if (record.type === 'merge_request' || record.type === 'merged_on_target') {
    const landing = readLanding(record);
    if (landing === 'undated') {
      facts.landing_undated = true;
    } else if (landing !== undefined) {
      facts.landings.push(landing);
    }
    return;
  }
  if (ts === null) {
    return;
  }
  if (record.type === 'technical_retry') {
    facts.retrying = record.outcome === 'started';
    return;
  }
  if (record.type === undefined && isObject(record.state) && typeof record.state.to === 'string') {
    if (facts.retrying) {
      facts.own_changes.push(ts);
      facts.retrying = false;
    }
    if (READY_STATES.includes(record.state.to)) {
      facts.ready.push(ts);
    }
    if (record.state.to === 'needs_human' && isObject(record.state.error) && record.state.error.code === IMPLEMENTER_QUESTION && Number.isSafeInteger(record.iteration)) {
      facts.question_stops.push({ ts, iteration });
    }
    return;
  }
  if (record.type === undefined && typeof record.prompt === 'string') {
    // Prompts sharing an open attempt owe a single result.
    const attempt = typeof record.attempt === 'string' ? record.attempt : undefined;
    if (attempt === undefined || attempt !== facts.open_attempt) {
      facts.prompts.push(ts);
    }
    facts.open_attempt = attempt;
    return;
  }
  const tokens = record.type === undefined && 'message' in record ? resultTokens(record.message) : record.type === 'review_message' ? resultTokens(record.message) : undefined;
  if (tokens !== undefined) {
    const role: TokenRole | undefined = record.type === undefined ? 'implementer' : record.reviewer === REVIEWER ? 'claude_review' : record.reviewer === SIMPLIFIER ? 'simplify' : undefined;
    if (role !== undefined) {
      facts.results.push({ role, iteration, ts, tokens });
    }
    if (role === 'implementer') {
      facts.open_attempt = undefined;
    }
    return;
  }
  if (record.type === 'user_action' && record.action === 'say') {
    // A Say counts as an action even if its question link is invalid.
    facts.says.push(ts);
    const stop = stopOf(record.question_stop);
    if (stop !== undefined) {
      facts.linked_says.push({ ts, stop });
    }
  } else if (record.type === 'user_action' && record.action === 'settle' && (typeof record.id === 'string' || typeof record.offer_id === 'string')) {
    facts.settles.push({ id: typeof record.id === 'string' ? record.id : batchKey(String(record.offer_id)), ts });
  } else if (record.type === 'user_action') {
    facts.malformed += 1;
  } else if (record.type === 'quick_fix' && record.action === 'asked') {
    facts.quick_fixes.push(ts);
  } else if (record.type === 'acted' && typeof record.command === 'string' && (record.by === 'user' || record.by === 'chat')) {
    facts.acted.push({ command: record.command, by: record.by, ts });
  } else if (record.type === 'gate_overridden') {
    const findings = Number.isSafeInteger(record.unapplied) && count(record.unapplied) === record.unapplied ? count(record.unapplied) : null;
    facts.malformed += findings === null ? 1 : 0;
    facts.accept_events.push({ kind: 'gate_override', iteration, ts, findings });
  } else if ((record.type === 'tests' || record.type === 'e2e') && record.outcome === 'accepted_failing') {
    facts.accept_events.push({ kind: record.type, iteration, ts, findings: 0 });
  } else if (record.type === 'simplify_chosen' && record.choice === 'skip' && record.by !== 'rule') { // the automatic landing's Skip is no Accept
    facts.accept_events.push({ kind: 'simplify_skip', iteration, ts, findings: 0 });
  }
}

// Read up to the size measured after opening so ongoing appends cannot extend the scan.
// Open without following symbolic links. Missing logs count as read and empty.
async function readEvents(path: string): Promise<{ status: JobFacts['events']; facts: EventFacts }> {
  const facts = noEventFacts();
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    return { status: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'read' : 'unreadable', facts };
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      return { status: 'unreadable', facts: noEventFacts() };
    }
    if (info.size > STATS_MAX_EVENTS_BYTES) {
      return { status: 'skipped', facts: noEventFacts() };
    }
    if (info.size > 0) {
      for await (const line of handle.readLines({ start: 0, end: info.size - 1, autoClose: false })) {
        addLine(facts, line);
      }
    }
    return { status: 'read', facts };
  } catch { // read failed: discard partial facts
    return { status: 'unreadable', facts: noEventFacts() };
  } finally {
    await handle.close();
  }
}

// Begins the part of a link, which some readers follow and others refuse, and is the whole part of a
// file that cannot be looked at. A signature with such a part counts in memory only, never on disk.
const UNSURE = '?';
const MISSING = 'missing';

async function signatureOf(path: string): Promise<string> {
  try {
    const info = await lstat(path);
    return `${info.isSymbolicLink() ? UNSURE : ''}${info.ino}:${info.mtimeMs}:${info.ctimeMs}:${info.size}`;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? MISSING : UNSURE;
  }
}

export class GoalsRecords {
  // Counts the readings of a job's records, for tests.
  jobReads = 0;
  readonly #jobs: JobStore;
  readonly #kept = new Map<string, { signature: string; facts: JobFacts }>();

  constructor(jobs: JobStore) {
    this.#jobs = jobs;
  }

  // Keys in present use workspace/name, including archived directory names.
  prune(present: ReadonlySet<string>): void {
    for (const key of this.#kept.keys()) {
      if (!present.has(key)) {
        this.#kept.delete(key);
      }
    }
  }

  // What a job's facts come from. The iteration directories' own metadata stands for the records in
  // them, because each of those is replaced or linked into place, never changed in place. An archived
  // job has its test records here instead of its directory, whose times saved facts and sums change.
  async #signature(dir: ReadableDir): Promise<{ signature: string; sure: boolean }> {
    const base = this.#jobs.dir(dir.workspace, dir.name);
    const numbers = Array.from({ length: dir.job.iteration }, (_, index) => index + 1);
    const names = ['job.json', 'events.jsonl', 'ledger.json', 'decisions.jsonl', USER_ACTION_GAP_FILE, FINDINGS_FILE];
    const tests = numbers.flatMap((number) => [`tests-${number}.json`, `e2e-${number}.json`]);
    const parts = await Promise.all([
      ...(dir.archived ? tests : ['.']).concat(names).map((name) => join(base, name)),
      ...numbers.map((number) => this.#jobs.iterationDir(dir.workspace, dir.name, number)),
    ].map(signatureOf));
    const job = createHash('sha256').update(JSON.stringify(dir.job)).digest('hex');
    return { signature: [dir.workspace, dir.name, job, ...parts].join('|'), sure: !parts.some((part) => part.startsWith(UNSURE)) };
  }

  // Facts come from memory, else for an archived job from its saved file, else from its records.
  async job(dir: ReadableDir): Promise<JobFacts> {
    const { signature, sure } = await this.#signature(dir);
    const key = `${dir.workspace}/${dir.name}`;
    const kept = this.#kept.get(key);
    if (kept !== undefined && kept.signature === signature) {
      return kept.facts;
    }
    const base = this.#jobs.dir(dir.workspace, dir.name);
    const onDisk = dir.archived && sure;
    let facts = onDisk ? await readSavedFacts(base, signature) : undefined;
    if (facts === undefined) {
      facts = await this.#read(dir);
      this.jobReads += 1;
      // Damaged log lines stay as they are, so their count can be saved. After any other unreadable
      // record, or a change while the job was read, the next start reads the job again.
      const whole = facts.events === 'read' && facts.unreadable === facts.malformed && facts.findings !== 'invalid';
      if (onDisk && whole && (await this.#signature(dir)).signature === signature) {
        await saveFacts(base, signature, facts);
      }
    }
    this.#kept.set(key, { signature, facts });
    return facts;
  }

  async #read(dir: ReadableDir): Promise<JobFacts> {
    const { workspace, name, job } = dir;
    const jobs = this.#jobs;
    let unreadable = 0;
    const attempt = async <T>(read: () => Promise<T>): Promise<T | undefined> => {
      try {
        return await read();
      } catch (error) { // counted in the job's unreadable, unless it is only missing
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          unreadable += 1;
        }
        return undefined;
      }
    };
    const classicOf = async (read: () => Promise<unknown>): Promise<Record<string, unknown> | 'unreadable' | undefined> => {
      try {
        const record = await read();
        if (record === undefined || isObject(record)) {
          return record;
        }
      } catch (error) { // missing: none; any other failure: unreadable, below
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return undefined;
        }
      }
      unreadable += 1;
      return 'unreadable';
    };
    const events = await readEvents(jobs.eventsPath(workspace, name));
    unreadable += (events.status === 'unreadable' ? 1 : 0) + events.facts.malformed;
    // An unreadable gap marker can hide a missing action.
    const gap = await lstat(join(jobs.dir(workspace, name), USER_ACTION_GAP_FILE)).then(() => true, (error: NodeJS.ErrnoException) => {
      unreadable += error.code === 'ENOENT' ? 0 : 1;
      return error.code !== 'ENOENT';
    });
    const attempts: Attempt[] = [];
    const acceptFiles: AcceptMark[] = [];
    for (let number = 1; number <= job.iteration; number += 1) {
      const meta = await attempt(() => jobs.readMeta(workspace, name, number));
      attempts.push({ step: 'implementer', source: 'classic', iteration: number, started_at: timeOf(meta?.started_at), usd: costOf(meta?.cost_usd) });
      const sidecars = await iterationResults(jobs, workspace, name, number);
      unreadable += sidecars.unreadable;
      const of = (stem: string): ReviewResult[] => sidecars.results.filter((entry: StemmedResult) => entry.stem === stem).map((entry) => entry.result);
      const failedOf = (stem: string): string[] => sidecars.failed.filter((entry) => entry.stem === stem).map((entry) => entry.attempt);
      const classics: Record<string, Record<string, unknown> | 'unreadable' | undefined> = {
        review: await classicOf(() => jobs.readReview(workspace, name, number)),
        gate: await classicOf(() => jobs.readGate(workspace, name, number)),
        simplify: await classicOf(() => jobs.readSimplify(workspace, name, number)),
        'last-review': await classicOf(() => jobs.readLastReview(workspace, name, number)),
      };
      for (const [stem, step] of ITERATION_STEMS) {
        const record = classics[stem];
        const gate = step === 'codex_gate';
        const classic = isObject(record) ? { started_at: timeOf(record.started_at), ...(gate ? { codex: tokensOf(record.tokens) } : { usd: costOf(record.cost_usd) }) } : record;
        attempts.push(...mergeAttempts(step, number, classic, of(stem), failedOf(stem), (result) => (gate ? { codex: result.metrics.tokens } : sidecarClaude(step, result)), sidecars.unlisted));
      }
      const simplify = classics.simplify;
      const skipped = isObject(simplify) && simplify.skipped_by !== 'rule' ? timeOf(simplify.skipped_at) : null;
      if (skipped !== null) {
        acceptFiles.push({ kind: 'simplify_skip', iteration: number, ts: skipped, findings: 0 });
      }
      const override = await attempt(() => jobs.readGateOverride(workspace, name, number));
      const at = isObject(override) ? timeOf(override.at) : null;
      if (override !== undefined && at !== null) {
        acceptFiles.push({ kind: 'gate_override', iteration: number, ts: at, findings: Array.isArray(override.unapplied) ? override.unapplied.length : null });
      }
      for (const kind of ['tests', 'e2e'] as const) {
        const record: unknown = await attempt(() => jobs.readTests(workspace, name, number, kind));
        const accepted = isObject(record) && record.outcome === 'accepted_failing' ? timeOf(record.accepted_at) : null;
        if (accepted !== null) {
          acceptFiles.push({ kind, iteration: number, ts: accepted, findings: 0 });
        }
      }
    }
    const ledger = await attempt(() => jobs.readLedger(workspace, name));
    const settlements = batchSettlements((ledger ?? []).flatMap((entry) => (entry.settled === null || entry.reviewer === SIMPLIFIER || ACCEPT_NOTE.test(entry.settled.note) ? [] : [entry])));
    const decisions = await attempt(() => readOwnFile(join(jobs.dir(workspace, name), 'decisions.jsonl')));
    const sayDecisions: string[] = [];
    for (const line of (decisions ?? '').split('\n')) {
      try {
        const row: unknown = line.trim() === '' ? undefined : JSON.parse(line);
        if (isObject(row) && row.action === 'say' && row.actor === 'user' && timeOf(row.ts) !== null) {
          sayDecisions.push(row.ts as string);
        }
      } catch { // malformed JSON row: count it and keep reading
        unreadable += 1;
      }
    }
    const findings = (await readFindings(jobs.dir(workspace, name))) ?? null;
    // Exclude automatic retries by state-change time, even when a decision names the user.
    const { own_changes: ownChanges, retrying: _retrying, open_attempt: _open, ...eventFacts } = events.facts;
    const byUser = (ts: string): boolean => !ownChanges.some((change) => sameTime(change, ts));
    return {
      findings,
      workspace, dir: name, archived: dir.archived, ticket: job.ticket, created_at: job.created_at, points: job.points ?? null,
      engine: job.engine ?? 'classic', mr_merged: job.mr?.state === 'merged',
      mr: job.mr?.state === 'merged' ? { host: job.mr.host, number: job.mr.number, url: job.mr.url, merged_at: mergeTime(job.mr.merged_at) ?? null } : null, user_actions: job.user_actions === true, actions_gap: gap,
      events: events.status, ...eventFacts, says: eventFacts.says.filter(byUser), accept_files: acceptFiles, attempts, ledger_settlements: settlements, say_decisions: sayDecisions.filter(byUser), unreadable,
    };
  }

  // Read coordinator.json without following a symbolic link. Keep only text-free receipts.
  async receipts(): Promise<{ receipts: AnsweredQuestion[]; unreadable: number }> {
    try {
      const text = await readOwnFile(coordinatorFile(dirname(this.#jobs.root)));
      return { receipts: text === undefined ? [] : stateOf(JSON.parse(text)).answered_questions, unreadable: 0 };
    } catch { // read or JSON parse failed: count one gap and return no receipts
      return { receipts: [], unreadable: 1 };
    }
  }

  bugLinks(workspace: string, ticket: string): Promise<BugLinksFile | 'invalid' | undefined> {
    return readBugLinks(dirname(this.#jobs.root), workspace, ticket);
  }

  // first_started_at uses summary records only, even when a sidecar is earlier.
  async checks(workspace: string, ticket: string): Promise<{ attempts: Attempt[]; unreadable: number; first_started_at: string | null }> {
    const dir = join(dirname(this.#jobs.root), 'checks', workspace, ticket);
    let unreadable = 0;
    let firstStartedAt: string | null = null;
    const classics = new Map<string, Pick<Attempt, 'started_at' | 'usd' | 'codex'> | 'unreadable'>();
    let names: string[] = [];
    try {
      const info = await lstat(dir);
      names = info.isDirectory() ? await readdir(dir) : [];
      if (!info.isDirectory()) {
        unreadable += 1;
      }
    } catch (error) { // no checks directory: no checks; any other failure counts once
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        unreadable += 1;
      }
    }
    const listed = unreadable === 0;
    for (const name of names.sort()) {
      const stem = CHECK_FILE.exec(name)?.[1];
      if (stem === undefined) {
        continue;
      }
      try {
        const record: unknown = JSON.parse((await readOwnFile(join(dir, name))) ?? 'null');
        if (!isObject(record)) {
          throw new Error('not a check record');
        }
        const startedAt = timeOf(record.started_at);
        if (startedAt !== null && (firstStartedAt === null || Date.parse(startedAt) < Date.parse(firstStartedAt))) {
          firstStartedAt = startedAt;
        }
        classics.set(stem, record.executor === 'codex'
          ? { started_at: startedAt, codex: tokensOf(record.codex_tokens) }
          : { started_at: startedAt, usd: costOf(record.cost_usd), ...(isObject(record.codex) ? { codex: tokensOf(record.codex.tokens) } : {}) });
      } catch { // missing, unreadable or invalid record: count one unknown attempt
        unreadable += 1;
        classics.set(stem, 'unreadable');
      }
    }
    const sidecars = await ticketCheckResults(this.#jobs, workspace, ticket);
    // If either listing fails, count one unknown attempt for the checks it may hide.
    unreadable += listed ? sidecars.unreadable : 0;
    const stems = new Set([...classics.keys(), ...sidecars.results.map((entry) => entry.stem), ...sidecars.failed.map((entry) => entry.stem)]);
    const attempts: Attempt[] = !listed || sidecars.unlisted ? mergeAttempts('task_check', null, undefined, [], [], () => ({}), true) : [];
    for (const stem of [...stems].sort()) {
      const own = sidecars.results.filter((entry) => entry.stem === stem).map((entry) => entry.result);
      const failed = sidecars.failed.filter((entry) => entry.stem === stem).map((entry) => entry.attempt);
      attempts.push(...mergeAttempts('task_check', null, classics.get(stem), own, failed, checkUsage));
    }
    return { attempts, unreadable, first_started_at: firstStartedAt };
  }
}
