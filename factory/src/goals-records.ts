// The records the Goals page reads (src/goals.ts), only read: of one job directory (current or
// archived, by its actual name) its events.jsonl, its iterations' classic records and attempt
// sidecars (src/review-result-store.ts), its ledger, its decision rows and its MR findings record
// (src/mr-findings.ts); of one ticket its Task checks (the classic records and their sidecars, each
// by its stem) and its bug links (src/bug-links.ts, read at each computation); of the state
// directory the coordinator's receipts of answered questions. What is read is kept raw:
// the Goals page decides what counts and once. A job file that is missing reads as none; one that
// cannot be read or parsed (a Task check record listed and then gone too) counts once in
// unreadable and adds nothing, but an attempt sidecar or a classic record that cannot be read still
// adds its attempt, of unknown usage, and so does a results or checks directory that cannot be
// listed, for the attempts it hides; an event log over the Stats page's STATS_MAX_EVENTS_BYTES is not read (skipped),
// and each malformed line of a log that is read counts in unreadable too (its readable lines still
// count). A job's facts are kept while a signature of its directory's files holds.
import { constants } from 'node:fs';
import { type FileHandle, lstat, open, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { type AnsweredQuestion, coordinatorFile, stateOf } from './coordinator.js';
import { readOwnFile } from './decision-settings.js';
import { type BugLinksFile, readBugLinks } from './bug-links.js';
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

// The steps whose attempts carry usage: Claude's USD for all but the gate, Codex's tokens for the
// gate and a Task check's Codex part.
export type UsageStep = 'implementer' | 'claude_review' | 'simplify' | 'last_review' | 'codex_gate' | 'task_check';
// The Claude sessions whose tokens the SDK's result events give.
export type TokenRole = 'implementer' | 'claude_review' | 'simplify';

// One attempt of a step and what it measured. usd: present for a Claude step, null when not
// recorded (or its record could not be read); codex: present for the gate and a Task check that had
// a Codex part, null when not recorded (or a Task check whose record could not be read, which may
// have had one); claude: present for a Task check and a last review, the tokens its sidecar holds,
// null when it holds none or the attempt has no sidecar that could be read (a classic record alone,
// a scan gap). started_at: null when the record has no start, could not be read, or stands for
// the sidecars of a directory that could not be listed. iteration:
// the job's iteration it ran on; null for a Task check.
export interface Attempt {
  step: UsageStep;
  source: 'classic' | 'sidecar';
  iteration: number | null;
  started_at: string | null;
  usd?: number | null;
  codex?: GateTokens | null;
  claude?: ResultTokens | null;
}

// An Accept the records name: kind, the iteration, its time, and the findings it went without (a
// gate override's unapplied items, null when its record holds no count of them; 0 for the others).
export interface AcceptMark {
  kind: 'gate_override' | 'tests' | 'e2e' | 'simplify_skip';
  iteration: number;
  ts: string;
  findings: number | null;
}

export interface JobFacts {
  workspace: string;
  dir: string;
  archived: boolean;
  ticket: string;
  created_at: string;
  // The points frozen in job.json; null for an unpointed or legacy job.
  points: TaskPoints | null;
  // The engine frozen in job.json at the claim (ADR 0006); the reader sets it, classic for a
  // job.json without one. A facts object without it counts as classic.
  engine?: 'classic' | 'workflow';
  // job.json says its merge request was merged.
  mr_merged: boolean;
  // That merged merge request (host, number, URL) with the host's merge time when job.json holds a
  // valid one; null when job.json records no merged merge request.
  mr: LandingMr & { merged_at: string | null } | null;
  events: 'read' | 'skipped' | 'unreadable';
  // The landing marks with a time, in the log's order (readLanding, src/landings.ts); undated: such
  // a mark whose time cannot be read.
  landings: Landing[];
  landing_undated: boolean;
  // The directory's MR findings record (src/mr-findings.ts): null without one, 'invalid' when it
  // cannot be read or is no record.
  findings: FindingsRecord | 'invalid' | null;
  // The times of the changes to ready_for_human_review or handed_over, in the log's order.
  ready: string[];
  // Each SDK result event of a session: its tokens (input, cache reads and writes, output), with the
  // iteration and time of its line.
  results: Array<{ role: TokenRole; iteration: number; ts: string; tokens: number }>;
  // The times of the prompts sent to the Implementer that owe a result of their own: each but a message
  // told inside a turn (the attempt of a prompt before it, and no result between the two).
  prompts: string[];
  // job.json says its Say and Settle are recorded as user_action events (absent in a legacy job).
  user_actions: boolean;
  // The job's USER_ACTION_GAP_FILE exists: an action of it could not be recorded.
  actions_gap: boolean;
  // user_action events: the times of the Says (a Say that changed the state: that change's, the
  // time of its decision row), without those of the factory's own attempts, and the Settles.
  says: string[];
  // The Implementer's question stops (state changes to needs_human with implementer_question), at
  // their time and iteration, and the Says that name the stop they answered (question_stop: a time
  // and an iteration), each with its own time, in the log's order.
  question_stops: Array<{ ts: string; iteration: number }>;
  linked_says: Array<{ ts: string; stop: { ts: string; iteration: number } }>;
  settles: Array<{ id: string; ts: string }>;
  // The times of the quick fixes asked.
  quick_fixes: string[];
  // The Accepts of the events, then of the files (gate-override.json, accepted_failing records,
  // simplify.json's skipped_at), each as recorded; the same Accept may be in both.
  accept_events: AcceptMark[];
  accept_files: AcceptMark[];
  attempts: Attempt[];
  // The ledger's settlements made by the user's Settle (not an Accept's, not the Simplify's); a
  // batch's entries once, under their offer (batchSettlements).
  ledger_settlements: Array<{ id: string; at: string }>;
  // The times of the decision rows of a Say the user sent (action say, actor user), as says without
  // those of the factory's own attempts.
  say_decisions: string[];
  // The malformed lines of the event log (see addLine): whatever they held is unknown.
  malformed: number;
  unreadable: number;
}

export type ReadableDir = JobDir & { job: Job };

// The marks of the event lines read for facts; any other line is only checked to be one record.
// A prompt sent to the Implementer, as appendEvent writes it (ts, iteration, then the prompt).
const PROMPT_LINE = /^\{"ts":"[^"]*","iteration":\d+,"prompt":/;
const EVENT_MARKS = ['"type":"result"','"state":{', '"type":"merge_request"', '"type":"merged_on_target"', '"type":"user_action"', '"type":"gate_overridden"', '"type":"quick_fix"', '"type":"tests"', '"type":"e2e"', '"type":"simplify_chosen"', '"type":"technical_retry"'];
const READY_STATES: readonly string[] = ['ready_for_human_review', 'handed_over'];
// The note an Accept over a ledger stop gives the entries it settles (acceptNote of src/accepted-findings.ts).
const ACCEPT_NOTE = /^Accepted over \S+ in iteration \d+\.$/;
const CHECK_FILE = /^([0-9a-f]{16})\.json$/;
const ITERATION_STEMS: ReadonlyArray<[string, UsageStep]> = [['review', 'claude_review'], ['gate', 'codex_gate'], ['simplify', 'simplify'], ['last-review', 'last_review']];

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0);
const costOf = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);
const timeOf = (value: unknown): string | null => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null);

// The id a batch's Settle and its entries are matched by: its offer, never a ledger id.
const batchKey = (offerId: string): string => `offer:${offerId}`;

// The user's settlements of the ledger: one per entry settled alone, one per batch (the entries a
// batch marked, settled.batch, grouped by its offer at their shared time, the first one's).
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

// The ISO start time of an attempt id (yyyymmddThhmmssmmmZ-<hex>).
export function attemptStart(attempt: string): string | null {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z-/.exec(attempt);
  return match === null ? null : `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.${match[7]}Z`;
}

// Whether two stored times name the same millisecond.
export const sameTime = (a: string | null, b: string | null): boolean => a !== null && b !== null && Date.parse(a) === Date.parse(b);

// The steps whose attempts carry Claude tokens from their sidecars (Attempt.claude).
const CLAUDE_TOKEN_STEPS: readonly UsageStep[] = ['task_check', 'last_review'];
const claudeKey = (step: UsageStep): Pick<Attempt, 'claude'> => (CLAUDE_TOKEN_STEPS.includes(step) ? { claude: null } : {});

// The usage of an attempt whose record could not be read: unknown; a Task check's Codex part too,
// since whether it had one cannot be known.
const unknownUsage = (step: UsageStep): Pick<Attempt, 'usd' | 'codex' | 'claude'> => ({
  ...(step === 'codex_gate' ? { codex: null } : step === 'task_check' ? { usd: null, codex: null } : { usd: null }), ...claudeKey(step),
});

// What an attempt measured: its Claude USD, its Codex tokens and its Claude tokens (each key present
// only for a step that carries it).
type Usage = Pick<Attempt, 'usd' | 'codex' | 'claude'>;

// An attempt's Claude USD as known, else null. A USD below zero is unknown, and so is a USD of 0
// unless the attempt's own Claude tokens are known (not all zero): a sidecar's zero cost then is a
// measured one; meta.json, the classic records and the sidecars of the other steps hold no tokens
// beside their cost, so their zero may be a zero cost with zero tokens, and a run that did its work
// cost something.
export function usdOf(attempt: Pick<Attempt, 'usd' | 'claude'>): number | null {
  const { usd, claude } = attempt;
  const tokens = claude !== null && claude !== undefined && claude.input + claude.cached_input + claude.output > 0;
  return typeof usd === 'number' && (usd > 0 || (usd === 0 && tokens)) ? usd : null;
}

// The attempts of one step at one place (a job directory's iteration; a Task check's stem, iteration
// null): each attempt id once, its sidecar's usage, or unknown usage when its sidecar could not be
// read (failed: its attempt id), then the classic record's. The classic record is a copy of the
// attempt of the same step and place that started in the same millisecond: with exactly one such
// attempt, it adds no attempt of its own, and its USD, when known (above zero), stands for that
// attempt's when its sidecar's is unknown (usdOf); a sidecar that could not be read takes the classic usage
// whole (its Claude tokens stay unknown). With more than one, which it copies is not known: it adds
// neither an attempt nor a USD. A classic record that matches none (a start no sidecar shares, or
// none) is an attempt of its own, its Claude tokens unknown; so is a classic record that could not
// be read ('unreadable'), of unknown usage and start: it may copy an attempt whose sidecar was never
// written. unscanned: the place's sidecars could not be listed, so one more attempt of unknown usage
// and start stands for those not seen. usage maps a sidecar's metrics.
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
  // A classic record without a USD (a Task check of Codex alone) has no Claude tokens either.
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

// The Claude usage of a Claude step's sidecar: its USD, and for a step that carries them its Claude tokens.
const sidecarClaude = (step: UsageStep, result: ReviewResult): Usage => ({ usd: result.metrics.cost_usd, ...(CLAUDE_TOKEN_STEPS.includes(step) ? { claude: result.metrics.tokens } : {}) });

// The usage of a Task check's sidecar by its primary's role: a Codex primary's tokens (metrics.tokens,
// metrics.executor codex) and no Claude usage at all; else the Claude primary's (a result without an
// executor is Claude's) and its supplemental Codex part's tokens (metrics.codex.tokens) when it ran.
const checkUsage = (result: ReviewResult): Usage => (result.metrics.executor === 'codex'
  ? { codex: result.metrics.tokens }
  : { ...sidecarClaude('task_check', result), ...(result.metrics.codex !== undefined ? { codex: result.metrics.codex.tokens } : {}) });

// The tokens of an SDK result message (input with the cache reads and writes, and output), or
// undefined when it is not one.
function resultTokens(message: unknown): number | undefined {
  if (!isObject(message) || message.type !== 'result') {
    return undefined;
  }
  const usage = isObject(message.usage) ? message.usage : {};
  return count(usage.input_tokens) + count(usage.cache_read_input_tokens) + count(usage.cache_creation_input_tokens) + count(usage.output_tokens);
}

type EventFacts = Pick<JobFacts, 'landings' | 'landing_undated' | 'ready' | 'results' | 'prompts' | 'says' | 'question_stops' | 'linked_says' | 'settles' | 'quick_fixes' | 'accept_events' | 'malformed'> & {
  // The state changes the factory's own attempts made (src/technical-retry.ts): the first after each
  // technical_retry row started, unless a row failed lies between. retrying: such a change is awaited.
  own_changes: string[];
  retrying: boolean;
  // The attempt of the last prompt counted while its result is awaited.
  open_attempt?: string | undefined;
};
const noEventFacts = (): EventFacts => ({ landings: [], landing_undated: false, ready: [], results: [], prompts: [], says: [], question_stops: [], linked_says: [], settles: [], quick_fixes: [], accept_events: [], malformed: 0, own_changes: [], retrying: false });

// The stop a Say names (its question_stop), when it is a time and a whole iteration; else none.
function stopOf(value: unknown): { ts: string; iteration: number } | undefined {
  const ts = isObject(value) ? timeOf(value.ts) : null;
  return isObject(value) && ts !== null && Number.isSafeInteger(value.iteration) ? { ts, iteration: value.iteration as number } : undefined;
}

// A line's JSON value, or undefined when it is not JSON.
function parsed(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch { // not JSON: the caller counts the line as malformed
    return undefined;
  }
}

// One line of events.jsonl into facts. appendEvent writes each record as one JSON object with a
// ts, so a line that is not one (torn, or glued to the next record: every line is parsed, a line
// without a mark too, since a damaged mark may have been any record), a record without a readable
// ts and a user_action of no known action or a Settle without its entry are malformed: counted, and
// adding nothing more (an undated landing mark still marks the landing undated); so is a gate
// override whose unapplied is no count, whose Accept still counts with its findings unknown (null).
// A landing mark counts whatever the spaces in its JSON, as readLandings (src/landings.ts) reads
// it. A blank line is skipped.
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
    // A message told inside a turn (its attempt, before the turn's result) owes no result of its own.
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
    facts.says.push(ts);
    // A link that is not a time and an iteration links nothing: the Say still counts.
    const stop = stopOf(record.question_stop);
    if (stop !== undefined) {
      facts.linked_says.push({ ts, stop });
    }
  } else if (record.type === 'user_action' && record.action === 'settle' && (typeof record.id === 'string' || typeof record.offer_id === 'string')) {
    // A batch's one Settle is matched to its entries by their offer (ledger_settlements).
    facts.settles.push({ id: typeof record.id === 'string' ? record.id : batchKey(String(record.offer_id)), ts });
  } else if (record.type === 'user_action') {
    facts.malformed += 1;
  } else if (record.type === 'quick_fix' && record.action === 'asked') {
    facts.quick_fixes.push(ts);
  } else if (record.type === 'gate_overridden') {
    // An unapplied that is not a count: the Accept still counts, its findings are unknown.
    const findings = Number.isSafeInteger(record.unapplied) && count(record.unapplied) === record.unapplied ? count(record.unapplied) : null;
    facts.malformed += findings === null ? 1 : 0;
    facts.accept_events.push({ kind: 'gate_override', iteration, ts, findings });
  } else if ((record.type === 'tests' || record.type === 'e2e') && record.outcome === 'accepted_failing') {
    facts.accept_events.push({ kind: record.type, iteration, ts, findings: 0 });
  } else if (record.type === 'simplify_chosen' && record.choice === 'skip' && record.by !== 'rule') { // the automatic landing's Skip is no Accept
    facts.accept_events.push({ kind: 'simplify_skip', iteration, ts, findings: 0 });
  }
}

// The facts of an event log: read line by line up to the size it had when opened, without
// following a symbolic link; skipped when too large, unreadable when it is not a regular file or a
// read fails. A missing log has no facts. A log that is read keeps its malformed lines' count.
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
  } catch { // a read that failed part way: unreadable, its facts dropped
    return { status: 'unreadable', facts: noEventFacts() };
  } finally {
    await handle.close();
  }
}

// mtimeMs:size of a path, 0:0 when it cannot be read.
async function signatureOf(path: string): Promise<string> {
  try {
    const info = await lstat(path);
    return `${info.mtimeMs}:${info.size}`;
  } catch { // missing or unreadable: signature 0:0
    return '0:0';
  }
}

export class GoalsRecords {
  // The full reads of a job directory (tests).
  jobReads = 0;
  readonly #jobs: JobStore;
  readonly #kept = new Map<string, { signature: string; facts: JobFacts }>();

  constructor(jobs: JobStore) {
    this.#jobs = jobs;
  }

  // Forgets the kept facts of the directories not in present (workspace/name keys).
  prune(present: ReadonlySet<string>): void {
    for (const key of this.#kept.keys()) {
      if (!present.has(key)) {
        this.#kept.delete(key);
      }
    }
  }

  // The facts of a job directory: kept while its signature (its own and its files' and
  // iterations' times and sizes) holds, else read again.
  async job(dir: ReadableDir): Promise<JobFacts> {
    const base = this.#jobs.dir(dir.workspace, dir.name);
    const parts = await Promise.all([
      base, ...['job.json', 'events.jsonl', 'ledger.json', 'decisions.jsonl', USER_ACTION_GAP_FILE, FINDINGS_FILE].map((name) => join(base, name)),
      ...Array.from({ length: dir.job.iteration }, (_, index) => this.#jobs.iterationDir(dir.workspace, dir.name, index + 1)),
    ].map(signatureOf));
    const signature = parts.join('|');
    const key = `${dir.workspace}/${dir.name}`;
    const kept = this.#kept.get(key);
    if (kept !== undefined && kept.signature === signature) {
      return kept.facts;
    }
    const facts = await this.#read(dir);
    this.jobReads += 1;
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
    // A classic record of an iteration: undefined when missing, 'unreadable' (counted) when it cannot
    // be read or is not an object.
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
    // A log that cannot be read counts once; each malformed line of one that is read once more.
    unreadable += (events.status === 'unreadable' ? 1 : 0) + events.facts.malformed;
    // The gap file of an action not recorded; one that cannot be looked at may be there too.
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
      // A Skip the automatic landing's rule wrote (skipped_by rule) is no Accept of the user's.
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
      } catch { // a torn or unreadable row: counted once, the others still count
        unreadable += 1;
      }
    }
    const findings = (await readFindings(jobs.dir(workspace, name))) ?? null;
    // A Go on the factory sent by itself is recorded as the user's, at the time of its state change: it counts as no Say.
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

  // The receipts of the coordinator's answered questions (src/coordinator.ts), read once per
  // computation from coordinator.json without following a symbolic link: none without the file; a
  // file that cannot be read or parsed counts once in unreadable and gives none. Text-free: the open
  // questions, which hold text, are not kept.
  async receipts(): Promise<{ receipts: AnsweredQuestion[]; unreadable: number }> {
    try {
      const text = await readOwnFile(coordinatorFile(dirname(this.#jobs.root)));
      return { receipts: text === undefined ? [] : stateOf(JSON.parse(text)).answered_questions, unreadable: 0 };
    } catch { // linked, not a regular file, unreadable or not JSON: counted once, no receipts
      return { receipts: [], unreadable: 1 };
    }
  }

  // The bug links of a ticket (src/bug-links.ts), read at each computation, never kept.
  bugLinks(workspace: string, ticket: string): Promise<BugLinksFile | 'invalid' | undefined> {
    return readBugLinks(dirname(this.#jobs.root), workspace, ticket);
  }

  // The Task check attempts of a ticket: each stored check record and each sidecar of its
  // stem, merged as an iteration's are (mergeAttempts); usd and claude the Claude check's, codex
  // present when the attempt had a Codex part (a record that could not be read: all three unknown,
  // since it may have had one). A check of Codex alone (executor codex: a record's codex_tokens, a
  // sidecar's metrics.tokens) has codex only, no Claude usage. Records and sidecars that cannot be read count in unreadable; so does, once, a checks
  // directory that cannot be listed or is not one of its own (a symbolic link), which adds one
  // attempt of unknown usage for the checks it hides. first_started_at: the earliest valid started_at
  // of the stored check records read (never a sidecar's), null without one.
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
      } catch { // gone, linked or malformed: counted once, an attempt of unknown usage
        unreadable += 1;
        classics.set(stem, 'unreadable');
      }
    }
    const sidecars = await ticketCheckResults(this.#jobs, workspace, ticket);
    // A directory that could not be listed counts once, above, and stands for the checks not seen
    // as one attempt of unknown usage.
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
