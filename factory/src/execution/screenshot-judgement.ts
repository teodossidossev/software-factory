// Advisory verdicts for paired screenshots (ADR 0006, "Paired screenshots").
// The session reads frozen approval criteria and read-only copies of the differing PNGs.
// Verdicts only advise. A capture with differences needs the user's confirmation of its SHA-256
// before automatic landing.
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Config } from '../config.js';
import { PNG_SIGNATURE } from '../e2e-artifacts.js';
import { findBwrap, type CodexTask } from '../gate.js';
import { type Job, type JobStore, now } from '../jobs.js';
import { readApprovedAcceptance } from '../ready-to-test.js';
import { Redactor, WITHHELD } from '../redact.js';
import type { ReviewResult } from '../review-results.js';
import { factoryTokens } from '../secrets.js';
import type { VisualRole } from '../visual-result.js';
import type { JobStorePort, LockPort } from './ports.js';
import { currentVisualResult } from './visual-confirm.js';
import { type IsolatedOutcome, registeredCheckouts, runIsolatedCodex } from './workflow-agent-launch.js';

// The reason limit is in UTF-16 code units.
export const MAX_SCREENSHOT_VERDICT_TEXT = 500;
export const JUDGEMENT_DEADLINE_MS = 120_000;
export const JUDGEMENT_VERSION = 1;
export const VISUAL_TAG = '[visual]';

export interface VisualCriterion {
  id: string;
  text: string;
}

export type Verdict = { kind: 'expected'; criterion: string; text: string } | { kind: 'unexpected'; reason: string };
export type CaseVerdict = { id: string; kind: 'expected'; criterion: string } | { id: string; kind: 'unexpected'; reason: string };
export type VisualJudgementView = { sha256: string; verdicts: Record<string, Verdict> } | null;

export function visualCriteria(criteria: readonly string[]): VisualCriterion[] {
  return criteria.filter((text) => text.trimStart().startsWith(VISUAL_TAG)).map((text, index) => ({ id: `V${index + 1}`, text }));
}

// Undefined means no usable approval. An approved Task without visual criteria gives [].
export async function frozenVisualCriteria(jobs: Pick<JobStore, 'dir'>, job: Pick<Job, 'workspace' | 'ticket' | 'created_at'>): Promise<VisualCriterion[] | undefined> {
  const snapshot = await readApprovedAcceptance(jobs, job);
  return snapshot === undefined || (snapshot.gap !== null && snapshot.gap !== 'no_criteria') ? undefined : visualCriteria(snapshot.criteria);
}

export const JUDGEMENT_JSON_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['verdicts'],
  properties: {
    verdicts: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['id', 'kind', 'criterion', 'reason'],
        properties: { id: { type: 'string' }, kind: { type: 'string', enum: ['expected', 'unexpected'] }, criterion: { type: ['string', 'null'] }, reason: { type: ['string', 'null'] } },
      },
    },
  },
} as const;

export const JUDGEMENT_TASK: CodexTask<unknown> = {
  noun: 'screenshot judgement', schema: JUDGEMENT_JSON_SCHEMA as unknown as Record<string, unknown>, schemaFile: 'judgement-schema.json', outputFile: 'judgement-output.json',
  parse: (json) => ({ ok: true, output: json }),
};

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const fitReason = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '' && value.length <= MAX_SCREENSHOT_VERDICT_TEXT;

// Reject the whole batch if any verdict is invalid. Return valid verdicts in capture order.
export function parseJudgement(json: unknown, ids: readonly string[], eligible: readonly string[]): CaseVerdict[] | undefined {
  if (!isObject(json) || !hasKeys(json, ['verdicts']) || !Array.isArray(json.verdicts) || json.verdicts.length !== ids.length) {
    return undefined;
  }
  const byId = new Map<string, CaseVerdict>();
  for (const entry of json.verdicts as unknown[]) {
    if (!isObject(entry) || !hasKeys(entry, ['id', 'kind', 'criterion', 'reason']) || typeof entry.id !== 'string' || !ids.includes(entry.id) || byId.has(entry.id)) {
      return undefined;
    }
    if (entry.kind === 'expected' && typeof entry.criterion === 'string' && eligible.includes(entry.criterion) && entry.reason === null) {
      byId.set(entry.id, { id: entry.id, kind: 'expected', criterion: entry.criterion });
    } else if (entry.kind === 'unexpected' && entry.criterion === null && fitReason(entry.reason)) {
      byId.set(entry.id, { id: entry.id, kind: 'unexpected', reason: entry.reason });
    } else {
      return undefined;
    }
  }
  return ids.map((id) => byId.get(id)!);
}

export interface JudgementSessionInput {
  images: string[];
  readOnly: string[];
  signal: AbortSignal;
  deadlineMs: number;
}
export type JudgementSession = (prompt: string, input: JudgementSessionInput) => Promise<IsolatedOutcome<unknown>>;

// Refuse launch if the registry is unreadable. The sandbox needs its list of checkouts to hide.
export function codexJudgement(config: Pick<Config, 'gate' | 'codexModel' | 'codexEffort' | 'stateDir' | 'worktreeRoot'>, job: Pick<Job, 'worktree'>, env: NodeJS.ProcessEnv = process.env): JudgementSession {
  return async (prompt, input) => {
    const checkouts = await registeredCheckouts(env);
    return runIsolatedCodex(prompt, {
      vendor: 'codex', executable: config.gate.on ? config.gate.codexPath : undefined, bwrapPath: findBwrap(env), model: config.codexModel, effort: config.codexEffort, env,
      hide: [...(job.worktree === null ? [] : [job.worktree]), config.stateDir, config.worktreeRoot, ...checkouts], tmpRoot: tmpdir(),
      signal: input.signal, current: () => !input.signal.aborted, deadlineMs: input.deadlineMs, readOnly: input.readOnly, images: input.images,
    }, JUDGEMENT_TASK);
  };
}

export function heldJudgement(hook: { wait: string; reply: string }): JudgementSession {
  return async (_prompt, input) => {
    const startedAt = now();
    while (!input.signal.aborted && !(await stat(hook.wait).then(() => true, () => false))) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const base = { usage: null, model: null, startedAt, endedAt: now() };
    return input.signal.aborted ? { ok: false, code: 'cancelled', message: 'The judgement was cancelled.', ...base } : { ok: true, reply: JSON.parse(hook.reply) as unknown, ...base };
  };
}

const JUDGED_ROLES: ReadonlyArray<readonly [VisualRole, string]> = [['base', 'Base (the target)'], ['change', 'Change'], ['diff', 'Diff']];

export function judgementPrompt(criteria: readonly VisualCriterion[], ids: readonly string[]): string {
  const lines = [
    'You judge the paired screenshots of a software change. Each differing case below has three images attached in order: Base (the target before the change), Change (after it) and Diff (their difference).',
    'For each case decide whether its difference is what one of the approved visual criteria asks for.',
    '',
    criteria.length === 0 ? 'The approved Task has no visual criteria: every difference is unexpected.' : 'The approved visual criteria:',
    ...criteria.map((criterion) => `${criterion.id}: ${criterion.text}`),
    '',
    'The cases and their attached images:',
    ...ids.map((id, index) => `- Case "${id}": images ${index * 3 + 1} (Base), ${index * 3 + 2} (Change) and ${index * 3 + 3} (Diff).`),
    '',
    `Answer with exactly one verdict per case, by its id: kind "expected" with the id of the criterion the difference fulfils (reason null), or kind "unexpected" with a short reason of at most ${MAX_SCREENSHOT_VERDICT_TEXT} characters (criterion null).`,
    'Reply with the JSON object only.',
  ];
  return `${lines.join('\n')}\n`;
}

// Use the PNG buffers verified at publication so Codex judges the published capture.
// Key the buffers by case index.
export interface JudgementRun {
  jobs: Pick<JobStore, 'dir'>;
  job: Pick<Job, 'workspace' | 'ticket' | 'created_at'>;
  result: ReviewResult;
  pngs: ReadonlyMap<number, Partial<Record<VisualRole, Buffer>>>;
  redactor: Pick<Redactor, 'withholds' | 'freeText'> | undefined;
  session: JudgementSession;
  signal: AbortSignal;
  tmpRoot?: string;
}

export async function judgeScreenshots(run: JudgementRun): Promise<CaseVerdict[] | undefined> {
  const differing = (run.result.visual?.cases ?? []).filter((entry) => entry.status === 'different');
  const ids = differing.map((entry) => entry.id);
  if (differing.length === 0 || new Set(ids).size !== ids.length || run.redactor === undefined) {
    return undefined;
  }
  const scrub = scrubber(run.redactor);
  const frozen = await frozenVisualCriteria(run.jobs, run.job);
  if (frozen === undefined || run.signal.aborted) {
    return undefined;
  }
  const criteria = frozen.map((criterion) => ({ id: criterion.id, text: scrub(criterion.text) }));
  const triples = differing.map((entry) => JUDGED_ROLES.map(([role]) => run.pngs.get(entry.index)?.[role]));
  if (triples.some((triple) => triple.some((png) => png === undefined || !png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)))) {
    return undefined;
  }
  const folder = await mkdtemp(join(run.tmpRoot ?? tmpdir(), 'sf-judgement-'));
  let outcome: IsolatedOutcome<unknown>;
  try {
    await chmod(folder, 0o700);
    const images: string[] = [];
    for (const [at, triple] of triples.entries()) {
      for (const [index, [role]] of JUDGED_ROLES.entries()) {
        const path = join(folder, `case-${at + 1}-${role}.png`);
        await writeFile(path, triple[index]!, { mode: 0o400, flag: 'wx' });
        images.push(path);
      }
    }
    outcome = await run.session(judgementPrompt(criteria, ids), { images, readOnly: [folder], signal: run.signal, deadlineMs: JUDGEMENT_DEADLINE_MS });
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 3 }).catch((error: unknown) => console.error(`The screenshot judgement's folder could not be removed (${(error as NodeJS.ErrnoException).code ?? 'error'}).`));
  }
  if (!outcome.ok) {
    console.error(`${run.job.workspace}/${run.job.ticket}: no screenshot verdicts (${outcome.code}).`);
    return undefined;
  }
  const parsed = parseJudgement(outcome.reply, ids, criteria.map((criterion) => criterion.id));
  if (parsed === undefined) {
    console.error(`${run.job.workspace}/${run.job.ticket}: no screenshot verdicts (the reply did not validate).`);
    return undefined;
  }
  const verdicts = parsed.map((entry): CaseVerdict => (entry.kind === 'expected' ? entry : { ...entry, reason: scrub(entry.reason) }));
  // Check the limit again because redaction can lengthen the reason.
  return verdicts.every((entry) => entry.kind === 'expected' || fitReason(entry.reason)) ? verdicts : undefined;
}

// Withhold the entire text when it may reveal the environment or a file in the home directory.
export const scrubber = (redactor: Pick<Redactor, 'withholds' | 'freeText'>) => (text: string): string => (redactor.withholds(text) ? WITHHELD : redactor.freeText(text));

export interface JudgedCapture {
  workspace: string;
  ticket: string;
  created_at: string;
  iteration: number;
  attempt: string;
  sha256: string;
}

// In strict mode only a missing log counts as empty.
async function judgementEvents(jobs: Pick<JobStore, 'eventsPath'>, job: Pick<Job, 'workspace' | 'ticket'>, events?: string, strict = false): Promise<Array<Record<string, unknown>>> {
  const text = events ?? (await readFile(jobs.eventsPath(job.workspace, job.ticket), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (strict && error.code !== 'ENOENT') {
      throw error;
    }
    return '';
  }));
  return text.split('\n').filter((line) => line.includes('"visual_judgement"')).flatMap((line) => {
    try {
      const record = JSON.parse(line) as unknown;
      return isObject(record) && record.type === 'visual_judgement' ? [record] : [];
    } catch { // Malformed JSON cannot establish a prior verdict.
      return [];
    }
  });
}

const ofCapture = (record: Record<string, unknown>, capture: Omit<JudgedCapture, 'workspace' | 'ticket'>): boolean => record.version === JUDGEMENT_VERSION
  && record.created_at === capture.created_at && record.iteration === capture.iteration && record.attempt === capture.attempt && record.sha256 === capture.sha256;

export function recordJudgement(ports: { store: Pick<JobStorePort, 'jobs'>; locks: Pick<LockPort, 'locked'> }, capture: JudgedCapture, verdicts: readonly CaseVerdict[], owned: () => boolean): Promise<boolean> {
  return ports.locks.locked(async () => {
    const { jobs } = ports.store;
    if (!owned()) {
      return false;
    }
    const job = await jobs.read(capture.workspace, capture.ticket);
    if (job === undefined || job.created_at !== capture.created_at || job.state === 'aborted' || job.iteration !== capture.iteration) {
      return false;
    }
    const current = await currentVisualResult(jobs, job);
    if (current === undefined || current === 'unreadable' || current.result.attempt !== capture.attempt || current.result.iteration !== capture.iteration || current.sha256 !== capture.sha256) {
      return false;
    }
    // An unreadable log could hide a prior verdict. Recheck ownership after the reads
    // so cancellation during them wins.
    if ((await judgementEvents(jobs, capture, undefined, true)).some((record) => ofCapture(record, capture)) || !owned()) {
      return false;
    }
    await jobs.appendEvent(capture.workspace, capture.ticket, {
      ts: now(), iteration: capture.iteration, type: 'visual_judgement', version: JUDGEMENT_VERSION, created_at: capture.created_at, attempt: capture.attempt, sha256: capture.sha256, verdicts: [...verdicts],
    });
    return true;
  });
}

function shownVerdict(value: unknown, criteria: ReadonlyMap<string, string>): ({ id: string } & Verdict) | undefined {
  if (!isObject(value) || typeof value.id !== 'string') {
    return undefined;
  }
  if (value.kind === 'expected' && hasKeys(value, ['id', 'kind', 'criterion']) && typeof value.criterion === 'string' && criteria.has(value.criterion)) {
    return { id: value.id, kind: 'expected', criterion: value.criterion, text: criteria.get(value.criterion)! };
  }
  return value.kind === 'unexpected' && hasKeys(value, ['id', 'kind', 'reason']) && fitReason(value.reason) ? { id: value.id, kind: 'unexpected', reason: value.reason } : undefined;
}

export async function visualJudgement(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration' | 'created_at' | 'worktree'>, events?: string, redactor?: Pick<Redactor, 'withholds' | 'freeText'>): Promise<VisualJudgementView> {
  const current = await currentVisualResult(jobs, job);
  if (current === undefined || current === 'unreadable') {
    return null;
  }
  const ids = (current.result.visual?.cases ?? []).filter((entry) => entry.status === 'different').map((entry) => entry.id);
  const record = (await judgementEvents(jobs, job, events)).find((each) => ofCapture(each, { created_at: job.created_at, iteration: job.iteration, attempt: current.result.attempt, sha256: current.sha256 }));
  if (ids.length === 0 || record === undefined || !Array.isArray(record.verdicts) || record.verdicts.length !== ids.length) {
    return null;
  }
  // Require approval even if every verdict is unexpected.
  const frozen = await frozenVisualCriteria(jobs, job);
  if (frozen === undefined) {
    return null;
  }
  const scrub = scrubber(redactor ?? new Redactor({ cwd: job.worktree ?? jobs.dir(job.workspace, job.ticket), secrets: await factoryTokens({ stateDir: dirname(jobs.root) }) }));
  const criteria = new Map(frozen.map((criterion) => [criterion.id, scrub(criterion.text)]));
  const verdicts = (record.verdicts as unknown[]).map((value) => shownVerdict(value, criteria));
  // Show an all-unexpected batch only when approval has no visual criteria.
  if (verdicts.some((entry, index) => entry === undefined || entry.id !== ids[index]) || (frozen.length > 0 && verdicts.every((entry) => entry?.kind === 'unexpected'))) {
    return null;
  }
  return { sha256: current.sha256, verdicts: Object.fromEntries(verdicts.map((entry) => {
    const { id, ...verdict } = entry!;
    return [id, verdict];
  })) };
}
