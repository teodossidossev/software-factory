// Builds <state>/findings/<workspace>.md, the developer's list, and the workspace's recurring kinds
// (findings-kinds.ts) from fixed review findings in current and archived jobs. One grouping makes both.
// A kind needs findings of multiple tickets. A run with no qualifying kind keeps the saved files.
import { constants, mkdir, open, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import * as z from 'zod/v4';
import { writeFileAtomic } from './atomic.js';
import type { Answer, Command, Result } from './commands.js';
import { type Config, loadConfig, stateDir as serveStateDir } from './config.js';
import { FactoryError } from './errors.js';
import {
  FINDINGS_DIR, findingsPath, isGeneric, type Kind, KIND_CHECKS, kindId, MAX_EXAMPLES, MAX_KINDS, MAX_PLACES, MAX_PROBLEM_CHARS, readKinds, sha256, writeKinds,
} from './findings-kinds.js';
import { GATE_REVIEWER } from './gate.js';
import { JobStore } from './jobs.js';
import { isFactoryProblem, type LedgerEntry } from './ledger.js';
import { loadRegistry } from './registry.js';
import { REVIEWER, runStructuredSession, type StructuredOutcome } from './review.js';

export const SOURCE_DAYS = 30;
export const MIN_FINDINGS = 10;
export const MIN_CHECK_ENTRIES = 3;
// The distinct tickets.
export const MIN_CHECK_JOBS = 2;
export const MAX_SOURCE_CHARS = 600;
export const REFRESH_AFTER_DAYS = 7;
export const REFRESH_EVERY_MS = 24 * 60 * 60_000;
// Delay before the first refresh after startup.
export const REFRESH_FIRST_MS = 10 * 60_000;
export const MODEL_TIMEOUT_MS = 10 * 60_000;
const MAX_TURNS = 3;
const DAY = 24 * 60 * 60_000;

export interface SourceFinding {
  // The ticket. Its archived runs and its present one count as one.
  job: string;
  // The creation time of the run, the version and the ID in the run's ledger.
  run: string;
  iteration: number;
  finding: string;
  path: string;
  problem: string;
  expected: string;
  at: string;
}

const REVIEWERS: readonly string[] = [REVIEWER, GATE_REVIEWER];

// Exclude clean-verdict closures, the factory's scope and sensitive-path findings, and what a rule of
// the workspace found, because a check for that exists already.
export function isRealFinding(entry: LedgerEntry): boolean {
  return REVIEWERS.includes(entry.reviewer) && entry.severity !== 'nit' && entry.status === 'fixed'
    && entry.fixed_by_clean === undefined && !isFactoryProblem(entry.problem);
}

const validTime = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value));

// Date findings by the iteration's end, falling back to the job's last update.
export async function sourceFindings(jobs: JobStore, workspace: string, now: Date): Promise<SourceFinding[]> {
  const from = now.getTime() - SOURCE_DAYS * DAY;
  const found: SourceFinding[] = [];
  for (const dir of await jobs.listAll()) {
    if (dir.workspace !== workspace || dir.job === undefined) {
      continue;
    }
    let ledger: LedgerEntry[];
    try {
      ledger = await jobs.readLedger(workspace, dir.name);
    } catch { // Invalid or unreadable ledger. Skip this job.
      continue;
    }
    const times = new Map<number, string>();
    for (const entry of ledger.filter(isRealFinding)) {
      let at = times.get(entry.iteration);
      if (at === undefined) {
        const ended = await jobs.readMeta(workspace, dir.name, entry.iteration).then((meta) => meta.ended_at, () => undefined);
        at = validTime(ended) ? ended : dir.job.updated_at;
        times.set(entry.iteration, at);
      }
      if (Date.parse(at) >= from && Date.parse(at) <= now.getTime()) {
        found.push({ job: dir.job.ticket, run: dir.job.created_at, iteration: entry.iteration, finding: entry.id, path: entry.path, problem: entry.problem, expected: entry.expected, at });
      }
    }
  }
  return found.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

const findingsOutput = z.strictObject({
  checks: z.array(z.strictObject({
    text: z.string().describe('One imperative line a developer can verify before handing work over; generic: no ticket ids, file paths, slashes or code.'),
    entries: z.array(z.string()).describe('The ids (E<n>) of the findings this check would have caught.'),
    check: z.enum(KIND_CHECKS).describe('What could find the kind without a model: a rule on an added line or an added file, only code, or neither (review).'),
    continues: z.string().describe('The id (K<n>) of the kind of the last time that this check is about. Empty for none.'),
  })).max(MAX_KINDS),
});
export type FindingsOutput = z.output<typeof findingsOutput>;
const { $schema: _draft, ...findingsSchema } = z.toJSONSchema(findingsOutput, { target: 'draft-7' });
export const FINDINGS_SCHEMA: Record<string, unknown> = findingsSchema;

// Findings models return session failures as failed outcomes and never throw.
export type FindingsModel = (prompt: string, options: { model: string | undefined; cwd: string; signal: AbortSignal }) => Promise<StructuredOutcome<FindingsOutput>>;

// Use a dedicated state directory with no configured tools or setting sources.
export function sdkFindingsModel(claudePath: string | undefined): FindingsModel {
  return (prompt, { model, cwd, signal }) => runStructuredSession(prompt, { cwd, claudePath, sandbox: undefined, model, maxTurns: MAX_TURNS, signal, tools: [], settingSources: [] }, {
    schema: FINDINGS_SCHEMA, output: findingsOutput, noun: 'findings checklist', outputNoun: 'checklist',
  });
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();
const cut = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

export function findingsInput(findings: readonly SourceFinding[]): Array<{ id: string; job: string; problem: string; expected: string }> {
  const keys = new Map<string, string>();
  return findings.map((finding, index) => {
    const job = keys.get(finding.job) ?? `J${keys.size + 1}`;
    keys.set(finding.job, job);
    return { id: `E${index + 1}`, job, problem: cut(oneLine(finding.problem), MAX_SOURCE_CHARS), expected: cut(oneLine(finding.expected), MAX_SOURCE_CHARS) };
  });
}

// last: the sentences of the kinds of the last time, which the prompt numbers K1, K2 and so on.
export function distillPrompt(findings: readonly SourceFinding[], last: readonly string[] = []): string {
  return [
    'Below are review findings that code reviewers raised on a team\'s changes and that turned out real: the developer had to fix each. You have no tools besides the structured output.',
    '',
    'Distil them into a short checklist the developer goes through before handing the next change over, so the same kinds of finding do not come back.',
    '',
    'Rules:',
    `- checks: at most ${MAX_KINDS}, the kinds of finding that recur most first. Each covers one kind of mistake that several findings share, from more than one ticket. The field job (J<m>) of a finding stands for its ticket.`,
    '- text: one imperative line the developer can verify on their own change, such as "Cover every new error path with a test that triggers it.".',
    '- text is generic: no ticket ids, no file or directory paths, no slashes, no names of files, functions, variables, types or settings, no code, no quotes and no backticks. Plain English words only, ordinary words such as if, return or class included: a capital letter only at the start of a sentence and in short acronyms such as API.',
    '- text has only letters, digits, spaces and the punctuation , . : ? ! ( ) and -; no other symbol.',
    '- entries: the ids (E<n>) of every finding the check would have caught, exactly as given. A check with fewer than three findings, or with findings of only one ticket, is left out.',
    '- No check for a finding that only one ticket had.',
    '- check: what could find the kind without a model. rule: a pattern on one added line, or on the path of an added file, can find it. code: only a program that looks at more than that can find it. review: neither can.',
    ...(last.length === 0 ? ['- continues: an empty string.'] : [
      '- continues: the id (K<n>) of the kind of the last time, given under last_kinds, that the check is about, or an empty string when it is about none of them. No two checks continue the same kind.',
      '',
      '<last_kinds>',
      ...last.map((text, index) => JSON.stringify({ id: `K${index + 1}`, text })),
      '</last_kinds>',
    ]),
    '',
    '<findings>',
    ...findingsInput(findings).map((finding) => JSON.stringify(finding)),
    '</findings>',
  ].join('\n');
}

export interface Check {
  text: string;
  findings: number;
  // The distinct tickets.
  jobs: number;
}

interface Group {
  sentence: string;
  check: Kind['check'];
  // The indexes of its findings, each once.
  cited: Set<number>;
  answers: number;
}

// Joins the answers that belong to one kind. last: the sentences of the kinds of the last time. An
// answer with the sentence of a last kind or of an earlier answer belongs to that kind. Else the last
// kind that it names takes it, unless an earlier answer that names it is in that kind already. Any other
// answer is a new kind.
function grouped(output: FindingsOutput, count: number, last: readonly string[]): Group[] {
  const groups = new Map<string, Group>();
  // The kind's sentence, by every sentence that belongs to it.
  const kindOf = new Map(last.map((sentence) => [sentence, sentence]));
  const names = new Map(last.map((sentence, index) => [`K${index + 1}`, sentence]));
  const indexes = new Map(Array.from({ length: count }, (_, index) => [`E${index + 1}`, index]));
  const continued = new Set<string>();
  for (const answer of output.checks) {
    const own = oneLine(answer.text);
    if (!isGeneric(own)) {
      continue;
    }
    const named = names.get(answer.continues.trim());
    const sentence = kindOf.get(own) ?? (named !== undefined && !continued.has(named) ? named : own);
    if (sentence === named) {
      continued.add(named);
    }
    kindOf.set(own, sentence);
    const group = groups.get(sentence) ?? { sentence, check: answer.check, cited: new Set(), answers: 0 };
    groups.set(sentence, group);
    group.answers += 1;
    // IDs that the model never received count for nothing.
    answer.entries.map((id) => indexes.get(id.trim())).filter((index) => index !== undefined).forEach((index) => group.cited.add(index));
  }
  return [...groups.values()];
}

// The kinds with enough findings and tickets, the most frequent first, and the developer's checks that
// they make. findings has the oldest first, so the highest indexes are the newest.
export function keptChecks(output: FindingsOutput, findings: readonly SourceFinding[], last: readonly string[] = []): { kinds: Kind[]; checks: Check[]; dropped: number } {
  const kept = grouped(output, findings.length, last)
    .map((group) => ({ ...group, newest: [...group.cited].sort((a, b) => b - a).map((index) => findings[index]!) }))
    .map((group) => ({ ...group, tickets: new Set(group.newest.map(({ job }) => job)).size }))
    .filter(({ newest, tickets }) => newest.length >= MIN_CHECK_ENTRIES && tickets >= MIN_CHECK_JOBS)
    .sort((a, b) => b.newest.length - a.newest.length)
    .slice(0, MAX_KINDS);
  return {
    kinds: kept.map(({ sentence, check, newest, tickets }) => ({
      id: kindId(sentence), sentence, check, findings: newest.length, tickets,
      examples: newest.slice(0, MAX_EXAMPLES).map(({ job, problem }) => ({ ticket: job, problem: cut(problem, MAX_PROBLEM_CHARS) })),
      places: newest.slice(0, MAX_PLACES).map(({ job, run, iteration, finding, path }) => ({ ticket: job, run, iteration, finding, path })),
    })),
    checks: kept.map(({ sentence, newest, tickets }) => ({ text: sentence, findings: newest.length, jobs: tickets })),
    dropped: output.checks.length - kept.reduce((sum, { answers }) => sum + answers, 0),
  };
}

export const checklistPath = (stateDir: string, workspace: string): string => findingsPath(stateDir, workspace, 'md');

export function checklistText(day: string, findings: number, jobs: number, checks: readonly Check[]): string {
  return [`<!-- generated ${day} from ${findings} findings in ${jobs} jobs -->`, ...checks.map((check) => `- ${check.text} (${check.findings})`), ''].join('\n');
}

export interface DistillOptions {
  stateDir: string;
  // Undefined uses Claude Code's default model.
  model: string | undefined;
  claudePath: string | undefined;
  call?: FindingsModel;
  now?: () => Date;
  timeoutMs?: number;
}

export interface DistillResult {
  workspace: string;
  path: string;
  written: boolean;
  reason?: 'too_few_findings' | 'no_check';
  findings: number;
  // The distinct tickets.
  jobs: number;
  checks: number;
  // The proposed checks that became part of no saved one.
  dropped: number;
  // Whether the file existed before distillation.
  existing: boolean;
}

const running = new Set<string>();

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

// Keep the saved kinds and checklist when there is too little evidence or the model fails.
export async function distill(workspace: string, options: DistillOptions): Promise<DistillResult> {
  const path = checklistPath(options.stateDir, workspace);
  if (running.has(workspace)) {
    throw new FactoryError('findings_running', `The findings checklist of ${workspace} is being distilled already.`);
  }
  running.add(workspace);
  try {
    const now = (options.now ?? (() => new Date()))();
    const findings = await sourceFindings(new JobStore(options.stateDir), workspace, now);
    const jobs = new Set(findings.map((finding) => finding.job)).size;
    const result = { workspace, path, written: false, findings: findings.length, jobs, checks: 0, dropped: 0, existing: await exists(path) };
    if (findings.length < MIN_FINDINGS) {
      return { ...result, reason: 'too_few_findings' };
    }
    const session = join(options.stateDir, FINDINGS_DIR, 'session');
    await mkdir(session, { recursive: true, mode: 0o700 });
    const timeoutMs = options.timeoutMs ?? MODEL_TIMEOUT_MS;
    const signal = AbortSignal.timeout(timeoutMs);
    const before = await readKinds(options.stateDir, workspace);
    const last = before.state === 'kinds' ? before.saved.kinds.map(({ sentence }) => sentence) : [];
    const outcome = await (options.call ?? sdkFindingsModel(options.claudePath))(distillPrompt(findings, last), { model: options.model, cwd: session, signal });
    if (!outcome.ok) {
      const message = signal.aborted ? `the model call timed out after ${Math.round(timeoutMs / 60_000)} minutes` : outcome.message;
      throw new FactoryError('findings_failed', `The findings checklist of ${workspace} could not be distilled (${message}); the saved list and its kinds are left as they were.`);
    }
    const { kinds, checks, dropped } = keptChecks(outcome.output, findings, last);
    if (checks.length === 0) {
      return { ...result, reason: 'no_check', dropped };
    }
    const date = now.toISOString().slice(0, 10);
    const text = Buffer.from(checklistText(date, findings.length, jobs, checks), 'utf8');
    // The kinds first, with the hash of the list that they belong to: when a list with another text is
    // not saved after them, refreshDue sees that the saved one has another hash and is not newer.
    await writeKinds(options.stateDir, workspace, { date, list_sha256: sha256(text), findings: findings.length, tickets: jobs, kinds });
    await writeFileAtomic(path, text, 0o600);
    return { ...result, written: true, checks: checks.length, dropped };
  } finally {
    running.delete(workspace);
  }
}

export function distillOptions(config: Pick<Config, 'stateDir' | 'reviewModel' | 'claudePath'>): DistillOptions {
  return { stateDir: config.stateDir, model: config.reviewModel, claudePath: config.claudePath };
}

export interface ShownChecklist {
  workspace: string;
  path: string;
  text: string | null;
  // File modification time and age in whole days.
  written_at: string | null;
  age_days: number | null;
}

export async function showChecklist(stateDir: string, workspace: string, now: Date = new Date()): Promise<ShownChecklist> {
  const path = checklistPath(stateDir, workspace);
  const [text, info] = await Promise.all([readFile(path, 'utf8').catch(() => null), stat(path).catch(() => null)]);
  if (text === null || info === null) {
    return { workspace, path, text: null, written_at: null, age_days: null };
  }
  return { workspace, path, text, written_at: info.mtime.toISOString(), age_days: Math.max(0, Math.floor((now.getTime() - info.mtimeMs) / DAY)) };
}

// The bytes of a regular file. O_NONBLOCK keeps a pipe from holding up the refresh of every workspace.
async function regularBytes(path: string): Promise<Buffer | null> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    return (await handle.stat()).isFile() ? await handle.readFile() : null;
  } finally {
    await handle.close();
  }
}

// When the list was written, or null when both files have to be made again: one of them is missing, the
// list is no regular file, the kinds cannot be read, or the kinds belong to a list that was not saved
// after them. A list that is newer than the kinds was changed by hand and stays, also as a link to a
// file: the developer's prompt follows it too.
async function listWritten(stateDir: string, workspace: string): Promise<number | null> {
  const path = checklistPath(stateDir, workspace);
  const [info, text, kinds] = await Promise.all([stat(path).catch(() => null), regularBytes(path).catch(() => null), readKinds(stateDir, workspace)]);
  if (info === null || !info.isFile() || kinds.state !== 'kinds') {
    return null;
  }
  const belongs = text !== null && sha256(text) === kinds.saved.list_sha256;
  return belongs || info.mtimeMs > kinds.mtimeMs ? info.mtimeMs : null;
}

export async function refreshDue(stateDir: string, workspace: string, now: Date): Promise<boolean> {
  const written = await listWritten(stateDir, workspace);
  if (written !== null && now.getTime() - written <= REFRESH_AFTER_DAYS * DAY) {
    return false;
  }
  const findings = await sourceFindings(new JobStore(stateDir), workspace, now);
  const newer = written === null ? findings : findings.filter((finding) => Date.parse(finding.at) > written);
  return newer.length >= MIN_FINDINGS;
}

const messageOf = (failure: unknown): string => (failure instanceof Error ? failure.message : String(failure));

export interface RefreshOptions {
  stateDir: string;
  workspaces: () => Promise<string[]>;
  distill: (workspace: string) => Promise<DistillResult>;
  now?: () => Date;
  firstMs?: number;
  everyMs?: number;
  log?: (line: string) => void;
  error?: (line: string) => void;
}

export class FindingsRefresh {
  readonly #options: RefreshOptions;
  #timers: NodeJS.Timeout[] = [];
  #passing = false;

  constructor(options: RefreshOptions) {
    this.#options = options;
  }

  async pass(): Promise<void> {
    if (this.#passing) {
      return;
    }
    this.#passing = true;
    const { log = console.log, error = console.error } = this.#options;
    try {
      const now = (this.#options.now ?? (() => new Date()))();
      for (const workspace of await this.#options.workspaces()) {
        try {
          if (await refreshDue(this.#options.stateDir, workspace, now)) {
            const result = await this.#options.distill(workspace);
            log(`findings checklist of ${workspace}: ${result.written ? `${result.checks} checks from ${result.findings} findings` : `not written (${result.reason ?? 'nothing'})`}`);
          }
        } catch (failure) {
          error(`findings refresh: ${messageOf(failure)}`);
        }
      }
    } catch (failure) {
      error(`findings refresh: ${messageOf(failure)}`);
    } finally {
      this.#passing = false;
    }
  }

  start(): void {
    const run = (): void => void this.pass();
    this.#timers = [setTimeout(run, this.#options.firstMs ?? REFRESH_FIRST_MS).unref(), setInterval(run, this.#options.everyMs ?? REFRESH_EVERY_MS).unref()];
  }

  close(): void {
    this.#timers.forEach((timer) => clearTimeout(timer));
    this.#timers = [];
  }
}

export function startFindingsRefresh(config: Config): FindingsRefresh | undefined {
  if (config.findingsChecklist === false) {
    console.log('findings checklist: refresh off (SF_FINDINGS_CHECKLIST=off)');
    return undefined;
  }
  const refresh = new FindingsRefresh({
    stateDir: config.stateDir,
    workspaces: async () => Object.keys((await loadRegistry()).workspaces),
    distill: (workspace) => distill(workspace, distillOptions(config)),
  });
  refresh.start();
  return refresh;
}

export const FINDINGS_COMMANDS = {
  findingsDistill: {
    name: 'findings distill', args: ['<workspace>'],
    description: `Distil the workspace's findings checklist now (one model call): the checks the review findings of its jobs of the last ${SOURCE_DAYS} days that were fixed have in common, each backed by at least ${MIN_CHECK_ENTRIES} findings from ${MIN_CHECK_JOBS} jobs, where a restarted ticket counts once; with fewer than ${MIN_FINDINGS} findings or no such check nothing is written and the old checklist stays. sf serve refreshes it once a day when it is older than ${REFRESH_AFTER_DAYS} days (SF_FINDINGS_CHECKLIST)`,
    run: (_s, [workspace = '']) => distill(workspace, distillOptions(loadConfig())),
  },
  findingsShow: {
    name: 'findings show', args: ['<workspace>'],
    description: 'Print the workspace\'s findings checklist and its age, or that it has none',
    run: (_s, [workspace = '']) => showChecklist(serveStateDir(), workspace),
  },
} satisfies Record<string, Command>;

function distilledLines(result: DistillResult): string[] {
  const source = `${result.findings} findings in ${result.jobs} jobs of the last ${SOURCE_DAYS} days`;
  if (result.written) {
    return [`Wrote the findings checklist of ${result.workspace}: ${result.checks} checks from ${source}${result.dropped > 0 ? ` (${result.dropped} proposed checks dropped)` : ''}.`, `file: ${result.path}`];
  }
  const why = result.reason === 'too_few_findings'
    ? `only ${source}; it takes ${MIN_FINDINGS}`
    : `no proposed check was generic and backed by ${MIN_CHECK_ENTRIES} findings from ${MIN_CHECK_JOBS} jobs (${source})`;
  return [`Nothing written for ${result.workspace}: ${why}.`, result.existing ? `The checklist from before is kept: ${result.path}` : 'It has no checklist.'];
}

function shownLines(shown: ShownChecklist): string[] {
  if (shown.text === null) {
    return [`${shown.workspace} has no findings checklist (sf findings distill ${shown.workspace} makes one).`];
  }
  const age = shown.age_days === 0 ? 'written today' : `${shown.age_days} ${shown.age_days === 1 ? 'day' : 'days'} old`;
  return [...shown.text.trimEnd().split('\n'), '', `${shown.path} (${age})`];
}

export const FINDINGS_ANSWERS: ReadonlyArray<[Command, (result: Result) => Answer]> = [
  [FINDINGS_COMMANDS.findingsDistill, (result) => ({ lines: distilledLines(result as unknown as DistillResult), failed: false })],
  [FINDINGS_COMMANDS.findingsShow, (result) => ({ lines: shownLines(result as unknown as ShownChecklist), failed: false })],
];
