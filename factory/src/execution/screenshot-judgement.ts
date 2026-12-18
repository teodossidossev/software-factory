// The advisory screenshot verdicts (ADR 0006, "Paired screenshots"): after VisualStep published a
// capture with differences (src/execution/workflow-visual.ts), Codex judges each differing case
// against the approved Task's [visual] criteria, in the background. The verdicts only advise the user,
// who still confirms the capture by its SHA-256 (src/execution/visual-confirm.ts); they never stop,
// hold or gate anything.
//
// The criteria: the approval snapshot frozen at the claim (approved-acceptance.json, read with
// readApprovedAcceptance of src/ready-to-test.ts), so a Task edited since, a Resume or a Fix changes
// nothing. Its criteria blocks that begin with [visual] are numbered V1 onward, each kept whole (its
// continuation lines and nested items). A validated snapshot with gap null or no_criteria is
// available (no [visual] block: every difference may only be unexpected); a missing or invalid one,
// or the gaps history_unreadable and no_approval, start no session: every differing row shows
// "No verdict".
//
// The session (judgeScreenshots): one fresh Codex session per capture (runIsolatedCodex of
// src/execution/workflow-isolated-session.ts: the arbiter's isolated launch with the configured
// executable, model and effort, its flag probe and acknowledgement) with JUDGEMENT_DEADLINE_MS. It
// gets only the numbered criteria (scrubbed with the Redactor) and, for each differing case by its
// id, its Base, Change and Diff PNGs: private copies of the buffers recordVisualResult verified,
// written into a private folder outside the session's writable scratch, bound read-only and attached
// as images. The home, the job's worktree, the state folder, the worktree root and every registered
// checkout stay hidden. The copies and the scratch are removed when it ends. Its reply must hold
// exactly one verdict per differing id: expected with an eligible criterion id, or unexpected with a
// nonblank reason of at most MAX_SCREENSHOT_VERDICT_TEXT UTF-16 code units (scrubbed, and still
// within it); anything else rejects the whole batch, nothing truncated.
//
// The record (recordJudgement): under the operation lock, one visual_judgement event per capture
// (version JUDGEMENT_VERSION), keyed by the run's created_at, the iteration, the attempt and the
// capture's exact SHA-256, its verdicts in capture order (an expected one by its V-number only, an
// unexpected one with its scrubbed reason); written only when the job exists unarchived and
// unaborted with the same created_at, its current visual result (currentVisualResult) is that
// iteration's, attempt's and SHA-256's, no event of that capture is there yet, and, checked again
// right before the append, the judgement's handle is still owned and not cancelled. What the job did
// meanwhile (commit, push, MR, needs_human) does not matter. The dashboard shows the event while its
// capture is current (visualJudgement): each expected verdict checked against the run's frozen
// criteria and shown with that criterion's text, scrubbed when read; a batch that does not check out
// is no verdict.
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

// The bound of an unexpected verdict's reason, in UTF-16 code units.
export const MAX_SCREENSHOT_VERDICT_TEXT = 500;
// One session's deadline: its acknowledgement and its validated reply.
export const JUDGEMENT_DEADLINE_MS = 120_000;
// The version of the visual_judgement event.
export const JUDGEMENT_VERSION = 1;
// What a criteria block begins with to be judged against.
export const VISUAL_TAG = '[visual]';

// A numbered [visual] criterion: its id (V1 onward) and its block as frozen.
export interface VisualCriterion {
  id: string;
  text: string;
}

// One case's verdict as the job's detail shows it: expected under an eligible criterion (its id and
// its scrubbed frozen text), or unexpected with a reason.
export type Verdict = { kind: 'expected'; criterion: string; text: string } | { kind: 'unexpected'; reason: string };
// One case's verdict as the visual_judgement event keeps it: expected by its criterion's id only,
// unexpected with its scrubbed reason.
export type CaseVerdict = { id: string; kind: 'expected'; criterion: string } | { id: string; kind: 'unexpected'; reason: string };
// What the job's detail shows (dashboard-payloads.ts): the current capture's SHA-256 and its verdicts by case id; null otherwise.
export type VisualJudgementView = { sha256: string; verdicts: Record<string, Verdict> } | null;

// The [visual] blocks of the frozen criteria, numbered V1 onward in their order.
export function visualCriteria(criteria: readonly string[]): VisualCriterion[] {
  return criteria.filter((text) => text.trimStart().startsWith(VISUAL_TAG)).map((text, index) => ({ id: `V${index + 1}`, text }));
}

// The job's frozen [visual] criteria (the file's header); undefined when they are unavailable.
export async function frozenVisualCriteria(jobs: Pick<JobStore, 'dir'>, job: Pick<Job, 'workspace' | 'ticket' | 'created_at'>): Promise<VisualCriterion[] | undefined> {
  const snapshot = await readApprovedAcceptance(jobs, job);
  return snapshot === undefined || (snapshot.gap !== null && snapshot.gap !== 'no_criteria') ? undefined : visualCriteria(snapshot.criteria);
}

// The reply's schema (Codex's strict output schema: every field required, none other).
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

// The judgement's Codex task: its schema and private files; the reply is validated by judgeScreenshots.
export const JUDGEMENT_TASK: CodexTask<unknown> = {
  noun: 'screenshot judgement', schema: JUDGEMENT_JSON_SCHEMA as unknown as Record<string, unknown>, schemaFile: 'judgement-schema.json', outputFile: 'judgement-output.json',
  parse: (json) => ({ ok: true, output: json }),
};

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
// A reason as the verdicts keep it: nonblank, within the bound.
const fitReason = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '' && value.length <= MAX_SCREENSHOT_VERDICT_TEXT;

// A reply checked against the differing ids (in capture order) and the eligible criterion ids:
// exactly one verdict per id, in capture order (a reason not scrubbed yet); undefined for anything
// else (the whole batch).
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

// What a judgement session is given: its prompt, the images it attaches (mounted read-only at the
// same paths), the folders bound read-only, the cancellation and the deadline.
export interface JudgementSessionInput {
  images: string[];
  readOnly: string[];
  signal: AbortSignal;
  deadlineMs: number;
}
export type JudgementSession = (prompt: string, input: JudgementSessionInput) => Promise<IsolatedOutcome<unknown>>;

// The default session: one isolated Codex session with the configured executable, model and
// effort, the job's worktree, the state folder, the worktree root and every registered checkout
// hidden (a registry that cannot be read refuses it).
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

// The test hook's session (src/test-hooks.ts judgement), never Codex: it waits until the file hook.wait exists, then
// answers hook.reply, parsed; a cancellation while it waits ends it as cancelled.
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

// The three PNGs of a differing case shown to the session, in this order.
const JUDGED_ROLES: ReadonlyArray<readonly [VisualRole, string]> = [['base', 'Base (the target)'], ['change', 'Change'], ['diff', 'Diff']];

// The session's prompt: the numbered criteria and each differing case's attached images by id.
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

// What judgeScreenshots reads: the job's folder and run, the published result and the PNG buffers
// recordVisualResult verified (by case index), the Redactor, the session and its cancellation, and
// where the private copies go (default: os.tmpdir()).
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

// The verdicts of a published capture's differing cases in capture order (the file's header);
// undefined when there is none to give: no difference, unavailable criteria, unusable inputs, a
// refused, failed, timed-out or cancelled session, or a reply that does not validate.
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
  // A scrubbed reason past the bound rejects the batch too: nothing is truncated.
  return verdicts.every((entry) => entry.kind === 'expected' || fitReason(entry.reason)) ? verdicts : undefined;
}

// A text scrubbed as the verdicts keep it: withheld whole when it may show the environment or a home
// file, else with every secret redacted.
export const scrubber = (redactor: Pick<Redactor, 'withholds' | 'freeText'>) => (text: string): string => (redactor.withholds(text) ? WITHHELD : redactor.freeText(text));

// The capture a judgement belongs to: the run, its iteration, its attempt and the SHA-256 of its result.
export interface JudgedCapture {
  workspace: string;
  ticket: string;
  created_at: string;
  iteration: number;
  attempt: string;
  sha256: string;
}

// The job's events.jsonl lines that are visual_judgement events, parsed; a line that is not JSON says
// nothing. A missing log holds none; strict: any other read failure throws (else it holds none too).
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
    } catch { // a line that is not JSON says nothing
      return [];
    }
  });
}

// Whether a visual_judgement event belongs to the capture: its version, run, iteration, attempt and SHA-256.
const ofCapture = (record: Record<string, unknown>, capture: Omit<JudgedCapture, 'workspace' | 'ticket'>): boolean => record.version === JUDGEMENT_VERSION
  && record.created_at === capture.created_at && record.iteration === capture.iteration && record.attempt === capture.attempt && record.sha256 === capture.sha256;

// The visual_judgement event of a capture written under the operation lock (the file's header) while
// owned() holds, checked again right before the append; whether it was written.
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
    // One event per capture (a log that cannot be read, but is missing, throws: nothing is published); and a
    // cancellation that came during the reads above wins.
    if ((await judgementEvents(jobs, capture, undefined, true)).some((record) => ofCapture(record, capture)) || !owned()) {
      return false;
    }
    await jobs.appendEvent(capture.workspace, capture.ticket, {
      ts: now(), iteration: capture.iteration, type: 'visual_judgement', version: JUDGEMENT_VERSION, created_at: capture.created_at, attempt: capture.attempt, sha256: capture.sha256, verdicts: [...verdicts],
    });
    return true;
  });
}

// A stored verdict as the detail shows it: an expected one under a criterion of the run's frozen
// [visual] criteria (criteria: their ids and scrubbed texts), with that text; an unexpected one with
// a nonblank reason within the bound; undefined for anything else.
function shownVerdict(value: unknown, criteria: ReadonlyMap<string, string>): ({ id: string } & Verdict) | undefined {
  if (!isObject(value) || typeof value.id !== 'string') {
    return undefined;
  }
  if (value.kind === 'expected' && hasKeys(value, ['id', 'kind', 'criterion']) && typeof value.criterion === 'string' && criteria.has(value.criterion)) {
    return { id: value.id, kind: 'expected', criterion: value.criterion, text: criteria.get(value.criterion)! };
  }
  return value.kind === 'unexpected' && hasKeys(value, ['id', 'kind', 'reason']) && fitReason(value.reason) ? { id: value.id, kind: 'unexpected', reason: value.reason } : undefined;
}

// The job's current capture's verdicts (the file's header): its visual_judgement event (its run,
// iteration, attempt and SHA-256), when its verdicts name exactly the current result's differing cases
// in capture order and each expected one an eligible criterion of the run's frozen approval (shown
// with that criterion's text, scrubbed now); null without a current result with differences, without
// such an event, or when it does not check out: an unavailable approval, or an all-unexpected batch
// while the approval has eligible criteria (one is shown only when it has none).
// events: the job's events.jsonl when the caller read it already; redactor: the scrubbing of the
// criteria (default: the factory's, with its tokens).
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
  // No validated approval snapshot: no verdict at all, unexpected ones included.
  const frozen = await frozenVisualCriteria(jobs, job);
  if (frozen === undefined) {
    return null;
  }
  const scrub = scrubber(redactor ?? new Redactor({ cwd: job.worktree ?? jobs.dir(job.workspace, job.ticket), secrets: await factoryTokens({ stateDir: dirname(jobs.root) }) }));
  const criteria = new Map(frozen.map((criterion) => [criterion.id, scrub(criterion.text)]));
  const verdicts = (record.verdicts as unknown[]).map((value) => shownVerdict(value, criteria));
  // An all-unexpected batch shows only when the approval has no eligible criterion; with eligible ones it is no verdict.
  if (verdicts.some((entry, index) => entry === undefined || entry.id !== ids[index]) || (frozen.length > 0 && verdicts.every((entry) => entry?.kind === 'unexpected'))) {
    return null;
  }
  return { sha256: current.sha256, verdicts: Object.fromEntries(verdicts.map((entry) => {
    const { id, ...verdict } = entry!;
    return [id, verdict];
  })) };
}
