// A workspace's engine (ADR 0006's switch): <state>/workspace-engines/<workspace>.json, strict JSON
// {schema_version: 1, workspace, mode, revision, history}. A missing file is the classic engine at
// revision 0 (under the test hook defaultEngine, the workflow engine); a file that is not a regular
// file of its own (a link, at the file or at its folder), not JSON or not that shape is refused (engine_settings_invalid), never read as classic, except by
// the advisory readWorkspaceEngine, which never answers workflow for it. Each write raises the revision by one and appends the switch to
// the history (mode, revision, UTC time, the user as actor, via, a workflow switch's exact canary
// references), written whole to a 0600 file in a 0700 folder. Only sf workflow engine records a
// switch, with via "cli"; the schema also takes "dashboard", which older records carry. The history
// is never cut, so the first activation stays recorded across a rollback.
//
// Writers and claims hold <state>/workspace-engines.lock (pid-lock.ts's withLock), inside Core's
// operation lock in sf serve (Execution.exclusive; Start and Restart are under it already); sf
// workflow engine's standalone rollback takes the file lock alone. Inspection takes no lock and
// writes nothing.
//
// Switching to workflow (setWorkspaceEngine) needs the user's yes and two or three distinct workflow
// canaries of the workspace, each a job claimed by sf start --workflow-canary at the current classic
// revision, not replaced by a later run of its ticket (its created_at), not superseded (its run never
// left the workflow) and in ready_for_human_review, handed_over or pushed, and the digest of the
// preview the user approved (inspection_sha256), computed again under the lock over the runs'
// evidence as it is then (canary_inspection_changed when it differs). A workspace other than
// software-factory needs a recorded first activation of the registered software-factory workspace.
// Switching to classic always goes at once (a no-op when classic already), whatever runs and
// whatever the workflow's files hold. A switch decides only the engine of later claims: a running
// job keeps the engine frozen in its job.json (engine, canary_revision).
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { writeFileAtomic } from './atomic.js';
import { stateDir } from './config.js';
import { FactoryError } from './errors.js';
import { type Job, type JobState, JobStore } from './jobs.js';
import { withLock } from './pid-lock.js';
import { configDir, loadRegistry, type Registry, WORKSPACE_NAME_DESCRIPTION, WORKSPACE_NAME_PATTERN, type Workspace } from './registry.js';
import type { ReviewResult } from './review-results.js';
// Read only inside functions: task-file.ts imports this module too.
import { TICKET_PATTERN } from './task-file.js';
import type { TaskOverride, TaskWorkflow } from './task-workflow.js';
import { type TestHooks, testHooks } from './test-hooks.js';
import type { EffectiveWorkflow } from './workflow.js';

export type WorkspaceEngine = 'classic' | 'workflow';
export const WORKSPACE_ENGINES_DIR = 'workspace-engines';
export const WORKSPACE_ENGINES_LOCK = 'workspace-engines.lock';
// The workspace that switches first (ADR 0006).
export const FACTORY_WORKSPACE = 'software-factory';

// Whether a workspace's dashboard changes carry screenshots: the factory's own, unless it is
// registered as a product.
export function screenshotsApply(workspace: Pick<Workspace, 'name' | 'product'>): boolean {
  return workspace.name === FACTORY_WORKSPACE && workspace.product !== true;
}

// The states a canary's job must have reached.
export const CANARY_STATES: readonly JobState[] = ['ready_for_human_review', 'handed_over', 'pushed'];
export const MIN_CANARIES = 2;
export const MAX_CANARIES = 3;

// The HTTP status of each refusal of this module (the dashboard's Start of a ticket).
export const ENGINE_STATUS: Readonly<Record<string, number>> = {
  engine_settings_invalid: 409, registry_invalid: 409, workspace_not_classic: 409, factory_first_required: 409, canary_not_eligible: 409,
  workflow_routing_variant: 409, canary_inspection_changed: 409, confirmation_required: 400, canary_invalid: 400, canary_count: 400, bad_request: 400,
};

const timestamp = z.iso.datetime();
const mode = z.enum(['classic', 'workflow']);
const reference = z.string().refine((text) => parseCanaryReference(text) !== undefined);
const entrySchema = z.strictObject({
  mode, revision: z.number().int().min(1), at: timestamp, actor: z.literal('user'), via: z.enum(['cli', 'dashboard']),
  canaries: z.array(reference).min(MIN_CANARIES).max(MAX_CANARIES).optional(),
});
const settingsSchema = z.strictObject({
  schema_version: z.literal(1), workspace: z.string(), mode, revision: z.number().int().min(0), history: z.array(entrySchema),
});

export type EngineHistoryEntry = z.infer<typeof entrySchema>;
export type EngineSettings = z.infer<typeof settingsSchema>;
export type EngineVia = EngineHistoryEntry['via'];

// A canary's exact reference: <ticket>@<created_at>, the run's creation time as job.json holds it.
export function parseCanaryReference(text: string): { ticket: string; createdAt: string } | undefined {
  const at = text.indexOf('@');
  const ticket = text.slice(0, at);
  const createdAt = text.slice(at + 1);
  return at > 0 && TICKET_PATTERN.test(ticket) && timestamp.safeParse(createdAt).success ? { ticket, createdAt } : undefined;
}

export const canaryReference = (job: Pick<Job, 'ticket' | 'created_at'>): string => `${job.ticket}@${job.created_at}`;

const invalid = (workspace: string, why: string): FactoryError => new FactoryError('engine_settings_invalid', `${WORKSPACE_ENGINES_DIR}/${workspace}.json ${why}; fix or remove it (missing is classic).`);

// The history must be the revisions 1..revision in order, its last entry the mode (none: classic),
// a workflow switch with its canaries and a classic one without.
function consistent(settings: EngineSettings): boolean {
  const last = settings.history.at(-1);
  return settings.revision === settings.history.length
    && settings.history.every((entry, index) => entry.revision === index + 1 && (entry.mode === 'workflow') === (entry.canaries !== undefined))
    && settings.mode === (last?.mode ?? 'classic');
}

// The workspace's settings, strictly (the file's header); the classic engine at revision 0 when
// there is no file, or the engine of the test hook defaultEngine (src/test-hooks.ts), at revision 0
// too. root: the state directory.
export async function readEngineSettings(workspace: string, root = stateDir(), hooks: Pick<TestHooks, 'defaultEngine'> = testHooks()): Promise<EngineSettings> {
  if (!WORKSPACE_NAME_PATTERN.test(workspace)) {
    throw new FactoryError('invalid_name', `workspace name must be ${WORKSPACE_NAME_DESCRIPTION}.`);
  }
  const missing: EngineSettings = { schema_version: 1, workspace, mode: hooks.defaultEngine ?? 'classic', revision: 0, history: [] };
  const dir = join(root, WORKSPACE_ENGINES_DIR);
  let text: string;
  try {
    if (!(await lstat(dir)).isDirectory()) {
      throw invalid(workspace, 'is not in a folder of its own');
    }
    const handle = await open(join(dir, `${workspace}.json`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) {
        throw invalid(workspace, 'is not a regular file');
      }
      text = await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return missing;
    }
    throw error instanceof FactoryError ? error : invalid(workspace, `cannot be read (${(error as NodeJS.ErrnoException).code ?? 'error'})`);
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch { // not JSON: refused below with the fixed message
    throw invalid(workspace, 'is not JSON');
  }
  const parsed = settingsSchema.safeParse(data);
  if (!parsed.success || parsed.data.workspace !== workspace || !consistent(parsed.data)) {
    throw invalid(workspace, 'is not valid');
  }
  return parsed.data;
}

// The workspace's engine, advisory (the Task check's, the plan's and the issue import's wording):
// the strict settings' mode (readEngineSettings), classic for a name that fails
// WORKSPACE_NAME_PATTERN (before any file is touched) and for settings that are refused (a link, not
// a regular file, not JSON, not the schema), so it never answers workflow where a claim would refuse
// the file.
export async function readWorkspaceEngine(workspace: string, root = stateDir()): Promise<WorkspaceEngine> {
  if (!WORKSPACE_NAME_PATTERN.test(workspace)) {
    return 'classic';
  }
  try {
    return (await readEngineSettings(workspace, root)).mode;
  } catch { // advisory: refused settings read as classic here; every claim, inspection and switch refuses them
    return 'classic';
  }
}

// Work under the engines' file lock.
const engineLocked = <T>(root: string, work: () => Promise<T>): Promise<T> => withLock(join(root, WORKSPACE_ENGINES_LOCK), work);

// The registry's entry of a registered workspace: invalid_name, registry_invalid or workspace_not_found.
async function registered(workspace: string, configRoot: string): Promise<{ registry: Registry; entry: Registry['workspaces'][string] }> {
  if (!WORKSPACE_NAME_PATTERN.test(workspace)) {
    throw new FactoryError('invalid_name', `workspace name must be ${WORKSPACE_NAME_DESCRIPTION}.`);
  }
  let registry: Registry;
  try {
    registry = await loadRegistry(configRoot);
  } catch { // any failure of the registry is the one refusal below, without its details
    throw new FactoryError('registry_invalid', 'workspaces.json is unreadable or invalid.');
  }
  if (!Object.hasOwn(registry.workspaces, workspace)) {
    throw new FactoryError('workspace_not_found', `workspace "${workspace}" is not registered.`);
  }
  return { registry, entry: registry.workspaces[workspace]! };
}

export interface EngineOptions {
  // The state directory and the settings folder; stateDir() and configDir() by default.
  root?: string;
  configRoot?: string;
}

// ------------------------------------------------------------------ the canaries

// Why the job cannot be a canary of the settings now; undefined when it can. createdAt: the run
// the user's reference names, when there is one.
function canaryProblem(job: Job | undefined, settings: EngineSettings, createdAt?: string): string | undefined {
  if (job === undefined) {
    return 'there is no job of the ticket';
  }
  if (createdAt !== undefined && job.created_at !== createdAt) {
    return `the ticket's job is now ${canaryReference(job)}: the referenced run was replaced`;
  }
  if (job.engine !== 'workflow' || job.canary_revision === undefined) {
    return 'its job is no workflow canary (sf start --workflow-canary)';
  }
  if (job.canary_revision !== settings.revision) {
    return `it was claimed at revision ${job.canary_revision}; the workspace is at revision ${settings.revision}`;
  }
  if (job.workflow_superseded !== undefined) {
    return `its run left the workflow for the classic engine (${job.workflow_superseded})`;
  }
  if (!CANARY_STATES.includes(job.state)) {
    return `its job is ${job.state}; a canary must be ${CANARY_STATES.join(', ')}`;
  }
  return undefined;
}

// What the canaries show of a shape, advisory: seen, none, or unavailable (the record that would
// tell is missing or unreadable).
export type CanaryEvidence = 'seen' | 'none' | 'unavailable';

const NO_SCRUB = { freeText: (text: string) => text };

// The applied uses of the frozen workflow's review_fix edge (the checkpoint's counters.edgeUses at
// the edge's index in the snapshot's transitions, WorkflowCheckpointStore.load); null when the
// snapshot or the checkpoint cannot be read or verified, or the workflow has no such edge.
async function reviewFixUses(jobs: JobStore, job: Job): Promise<number | null> {
  try {
    const { WorkflowCheckpointStore } = await import('./workflow-checkpoint.js');
    const store = new WorkflowCheckpointStore(jobs.dir(job.workspace, job.ticket), job, NO_SCRUB);
    const snapshot = await store.snapshot();
    const checkpoint = await store.load();
    const index = snapshot?.payload.workflow.transitions?.findIndex((transition) => transition.id === 'review_fix') ?? -1;
    return checkpoint === undefined || index < 0 ? null : checkpoint.counters.edgeUses[index] ?? 0;
  } catch { // a snapshot or checkpoint that cannot be read or verified: the evidence is unavailable
    return null;
  }
}

// The nonblank strings of a list; none when it is not a list.
const nonblank = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim() !== '') : []);

// A failed e2e spec: an e2e result whose command proof failed and that names one, by its retained
// failed_tests; without them (an older result), by a named screenshot, or else by the nonblank
// failed_tests of the classic e2e record of its iteration that its workflow_result binds to that
// attempt (legacy: those names by attempt, in the record's order, as the fallback read them). Every
// result is read, so a later pass, of the same iteration too, keeps an earlier failure's evidence.
// When failures there are but none names a spec (no names, or a record that binds another
// attempt), the evidence is unavailable. Without a failure, an e2e result file of the job's folder that could not be read (a
// link, not JSON, not a result: jobReviewResults leaves it out) makes it unavailable, not none.
async function e2eFailureOf(jobs: JobStore, job: Job, results: readonly ReviewResult[]): Promise<{ evidence: CanaryEvidence; legacy: Record<string, string[]> }> {
  const e2e = results.filter((result) => result.step === 'e2e');
  const failed = e2e.filter((result) => result.command_proof?.outcome === 'failed');
  const legacy: Record<string, string[]> = {};
  let seen = false;
  for (const result of failed) {
    if (nonblank(result.failed_tests).length > 0 || result.evidence.some((item) => item.kind === 'screenshot' && item.note.trim() !== '')) {
      seen = true;
      continue;
    }
    const record = result.iteration === null ? undefined
      : await jobs.readTests<{ workflow_result?: { attempt?: unknown }; failed_tests?: unknown } & Parameters<JobStore['writeTests']>[3]>(job.workspace, job.ticket, result.iteration, 'e2e').catch(() => undefined);
    const names = record?.workflow_result?.attempt === result.attempt ? nonblank(record.failed_tests) : [];
    if (names.length > 0) {
      legacy[result.attempt] = names;
      seen = true;
    }
  }
  if (seen || failed.length > 0) {
    return { evidence: seen ? 'seen' : 'unavailable', legacy };
  }
  const files = await readdir(jobs.dir(job.workspace, job.ticket)).catch(() => [] as string[]);
  return { evidence: files.filter((name) => E2E_RESULT.test(name)).length > e2e.length ? 'unavailable' : 'none', legacy };
}

// An e2e attempt's result file in the job's folder (review-result-store.ts's resultPath of e2e-<N>.json).
const E2E_RESULT = /^e2e-\d+\.result-.+\.json$/;

// One read of a run's evidence, which both its preview line and the approval's digest come from:
// its parsed results (jobReviewResults) without the ticket's Task checks, by attempt id, then step,
// then iteration; on a workflow run the review_fix edge's applied uses and the legacy e2e names the
// fallback read; and the coverage they give (unavailable on any other run).
interface RunEvidence {
  results: ReviewResult[];
  reviewFixUses: number | null;
  legacy: Record<string, string[]>;
  reviewFix: CanaryEvidence;
  // null when the workspace has no e2e command.
  e2eFailure: CanaryEvidence | null;
}

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const byAttempt = (a: ReviewResult, b: ReviewResult): number => byCodeUnit(a.attempt, b.attempt) || byCodeUnit(a.step, b.step) || (a.iteration ?? 0) - (b.iteration ?? 0);

async function readEvidence(jobs: JobStore, job: Job, e2e: boolean): Promise<RunEvidence> {
  const { jobReviewResults } = await import('./review-result-store.js');
  const results = (await jobReviewResults(jobs, job)).filter((result) => result.step !== 'task_check').sort(byAttempt);
  if (job.engine !== 'workflow') {
    return { results, reviewFixUses: null, legacy: {}, reviewFix: 'unavailable', e2eFailure: e2e ? 'unavailable' : null };
  }
  const uses = await reviewFixUses(jobs, job);
  const failure = e2e ? await e2eFailureOf(jobs, job, results) : undefined;
  return {
    results, reviewFixUses: uses, legacy: failure?.legacy ?? {}, reviewFix: uses === null ? 'unavailable' : uses > 0 ? 'seen' : 'none', e2eFailure: failure?.evidence ?? null,
  };
}

// The approval's digest (workflow-snapshot.ts's canonicalSha256) of the workspace's view and its
// canaries' runs, sorted by exact reference so the selection's order does not count: each run's
// reference, state, iteration, prepared commit, coverage, review_fix uses, results and legacy names.
async function inspectionSha256(view: EngineView & { e2e_configured: boolean }, runs: ReadonlyArray<{ job: Job; evidence: RunEvidence }>): Promise<string> {
  const { canonicalSha256 } = await import('./workflow-snapshot.js');
  const entries = runs.map(({ job, evidence }) => ({
    reference: canaryReference(job), state: job.state, iteration: job.iteration, prepared_commit: job.prepared_commit,
    review_fix: evidence.reviewFix, e2e_failure: evidence.e2eFailure, review_fix_uses: evidence.reviewFixUses, results: evidence.results, legacy_failed_tests: evidence.legacy,
  })).sort((a, b) => byCodeUnit(a.reference, b.reference));
  return canonicalSha256({ workspace: view.workspace, mode: view.mode, revision: view.revision, e2e_configured: view.e2e_configured, runs: entries });
}

// The form of the approval's digest: 64 lowercase hexadecimal digits.
export const INSPECTION_SHA256 = /^[0-9a-f]{64}$/;

// One attempt of a canary's run as the preview shows it.
export interface CanaryOutcome {
  step: ReviewResult['step'];
  attempt: string;
  status: ReviewResult['status'];
}

export interface CanaryPreview {
  ticket: string;
  // The job's exact reference (ticket@created_at); null without a job.
  reference: string | null;
  state: JobState | null;
  engine: WorkspaceEngine | null;
  canary_revision: number | null;
  eligible: boolean;
  // Why it is not eligible; null when it is.
  problem: string | null;
  review_fix: CanaryEvidence;
  // null when the workspace has no e2e command.
  e2e_failure: CanaryEvidence | null;
  // Each parsed attempt of the run but the Task checks (tests, e2e, reviews and the others), by
  // attempt id, then step, then iteration; none without a job.
  outcomes: CanaryOutcome[];
}

export interface EngineView {
  workspace: string;
  mode: WorkspaceEngine;
  revision: number;
}

export interface EngineInspection extends EngineView {
  // The first switch to workflow, kept across rollbacks; null before.
  first_activation: { revision: number; at: string } | null;
  history: EngineHistoryEntry[];
  e2e_configured: boolean;
  canaries: CanaryPreview[];
  // The advisory coverage gaps of the selected canaries (none without a selection).
  gaps: string[];
  // The digest a switch to workflow must bring (inspectionSha256): set only on a classic workspace
  // whose selection is two or three tickets, each run a canary now; null otherwise.
  inspection_sha256: string | null;
}

const firstActivation = (settings: EngineSettings): EngineInspection['first_activation'] => {
  const first = settings.history.find((entry) => entry.mode === 'workflow');
  return first === undefined ? null : { revision: first.revision, at: first.at };
};

// The workspace's mode and revision and the user's selected tickets as canaries, read-only and
// without a lock (sf workflow engine). tickets: the selection, in order; a ticket given twice is
// shown once. Each run's evidence is read once: its line, the gaps
// and the digest all come from that read.
export async function inspectWorkspaceEngine(workspace: string, tickets: readonly string[] = [], options: EngineOptions = {}): Promise<EngineInspection> {
  const root = options.root ?? stateDir();
  const { entry } = await registered(workspace, options.configRoot ?? configDir());
  for (const ticket of tickets) {
    if (!TICKET_PATTERN.test(ticket)) {
      throw new FactoryError('invalid_ticket', 'A canary must be a ticket name.');
    }
  }
  const settings = await readEngineSettings(workspace, root);
  const jobs = new JobStore(root);
  const e2e = entry.e2e_command !== undefined;
  const canaries: CanaryPreview[] = [];
  const runs: Array<{ job: Job; evidence: RunEvidence }> = [];
  for (const ticket of [...new Set(tickets)]) {
    const job = await jobs.read(workspace, ticket).catch(() => undefined);
    const problem = canaryProblem(job, settings);
    const evidence = job === undefined ? undefined : await readEvidence(jobs, job, e2e);
    if (job !== undefined && evidence !== undefined && problem === undefined) {
      runs.push({ job, evidence });
    }
    canaries.push({
      ticket, reference: job === undefined ? null : canaryReference(job), state: job?.state ?? null, engine: job === undefined ? null : job.engine ?? 'classic',
      canary_revision: job?.canary_revision ?? null, eligible: problem === undefined, problem: problem ?? null,
      review_fix: evidence?.reviewFix ?? 'unavailable', e2e_failure: e2e ? evidence?.e2eFailure ?? 'unavailable' : null,
      outcomes: (evidence?.results ?? []).map(({ step, attempt, status }) => ({ step, attempt, status })),
    });
  }
  const view = { workspace, mode: settings.mode, revision: settings.revision, e2e_configured: e2e };
  const approvable = settings.mode === 'classic' && runs.length === canaries.length && runs.length >= MIN_CANARIES && runs.length <= MAX_CANARIES;
  const gaps: string[] = [];
  if (canaries.length > 0) {
    const eligible = canaries.filter((canary) => canary.eligible);
    if (eligible.length < MIN_CANARIES || eligible.length > MAX_CANARIES) {
      gaps.push(`${eligible.length} of the selected runs can be canaries; a switch needs ${MIN_CANARIES} or ${MAX_CANARIES}.`);
    }
    const shape = (key: 'review_fix' | 'e2e_failure', what: string): void => {
      if (!eligible.some((canary) => canary[key] === 'seen')) {
        gaps.push(`No eligible canary shows ${what}.`);
      }
      const unknown = eligible.filter((canary) => canary[key] === 'unavailable').map((canary) => canary.ticket);
      if (unknown.length > 0) {
        gaps.push(`The evidence of ${what} is unavailable for ${unknown.join(', ')}.`);
      }
    };
    shape('review_fix', 'a review Fix');
    if (e2e) {
      shape('e2e_failure', 'a failed e2e spec');
    }
  }
  return {
    workspace, mode: settings.mode, revision: settings.revision, first_activation: firstActivation(settings), history: settings.history, e2e_configured: e2e, canaries, gaps,
    inspection_sha256: approvable ? await inspectionSha256(view, runs) : null,
  };
}

// ------------------------------------------------------------------ the switch

// A switch to workflow brings the preview's digest the user approved (inspection_sha256, 64
// lowercase hexadecimal digits).
export type EngineRequest = { mode: 'classic' } | { mode: 'workflow'; yes: boolean; canaries: readonly string[]; inspection_sha256: string };

export interface EngineWrite extends EngineView {
  // Whether this call recorded a switch (false: classic already).
  changed: boolean;
}

// The settings written whole: 0600 in a 0700 folder of its own (a link or a file in its place refused).
async function writeSettings(root: string, settings: EngineSettings): Promise<void> {
  const dir = join(root, WORKSPACE_ENGINES_DIR);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(dir)).isDirectory()) {
    throw invalid(settings.workspace, 'is not in a folder of its own');
  }
  await writeFileAtomic(join(dir, `${settings.workspace}.json`), Buffer.from(`${JSON.stringify(settings, null, 2)}\n`, 'utf8'), 0o600);
}

// The checks of a switch to workflow, against the settings and the jobs as they are now (under the
// lock); returns the canaries' jobs as read.
async function checkActivation(workspace: string, request: Extract<EngineRequest, { mode: 'workflow' }>, settings: EngineSettings, root: string, configRoot: string): Promise<Job[]> {
  if (request.yes !== true) {
    throw new FactoryError('confirmation_required', 'A switch to the workflow engine needs your explicit yes.');
  }
  if (settings.mode !== 'classic') {
    throw new FactoryError('workspace_not_classic', `${workspace} runs the workflow engine already (revision ${settings.revision}).`);
  }
  if (typeof request.inspection_sha256 !== 'string' || !INSPECTION_SHA256.test(request.inspection_sha256)) {
    throw new FactoryError('bad_request', 'A switch to the workflow engine needs the preview\'s inspection_sha256: 64 lowercase hexadecimal digits.');
  }
  const refs = request.canaries.map((text) => ({ text, ref: parseCanaryReference(text) }));
  const bad = refs.find(({ ref }) => ref === undefined);
  if (bad !== undefined) {
    throw new FactoryError('canary_invalid', 'A canary must be <ticket>@<created_at>, as the preview shows it.');
  }
  const tickets = new Set(refs.map(({ ref }) => ref!.ticket));
  if (tickets.size !== refs.length || refs.length < MIN_CANARIES || refs.length > MAX_CANARIES) {
    throw new FactoryError('canary_count', `A switch needs ${MIN_CANARIES} or ${MAX_CANARIES} canaries of distinct tickets; ${refs.length} given, ${tickets.size} distinct.`);
  }
  if (workspace !== FACTORY_WORKSPACE) {
    const factory = (await loadRegistry(configRoot).catch(() => undefined))?.workspaces;
    const first = factory !== undefined && Object.hasOwn(factory, FACTORY_WORKSPACE) ? firstActivation(await readEngineSettings(FACTORY_WORKSPACE, root)) : null;
    if (first === null) {
      throw new FactoryError('factory_first_required', `The registered ${FACTORY_WORKSPACE} workspace switches to the workflow engine first.`);
    }
  }
  const jobs = new JobStore(root);
  const read: Job[] = [];
  for (const { text, ref } of refs) {
    const job = await jobs.read(workspace, ref!.ticket);
    const problem = canaryProblem(job, settings, ref!.createdAt);
    if (problem !== undefined) {
      throw new FactoryError('canary_not_eligible', `${text}: ${problem}.`);
    }
    read.push(job!);
  }
  return read;
}

// Records a switch of the workspace (the file's header), under the engines' file lock. The caller
// holds Core's operation lock in sf serve (Execution.exclusive); the standalone rollback holds none
// and gives guard (the update marker's gate and the state version check), run under the file lock
// before the settings are read.
export async function setWorkspaceEngine(workspace: string, request: EngineRequest, via: EngineVia, options: EngineOptions & { guard?: () => Promise<void> } = {}): Promise<EngineWrite> {
  const root = options.root ?? stateDir();
  const configRoot = options.configRoot ?? configDir();
  const { entry: registeredEntry } = await registered(workspace, configRoot);
  return engineLocked(root, async () => {
    await options.guard?.();
    const settings = await readEngineSettings(workspace, root);
    if (request.mode === 'classic' && settings.mode === 'classic') {
      return { workspace, mode: settings.mode, revision: settings.revision, changed: false };
    }
    if (request.mode === 'workflow') {
      // The approval stands for what the preview showed: the digest of the posted runs' evidence
      // as it is now must be the one the user approved, else nothing is written.
      const canaries = await checkActivation(workspace, request, settings, root, configRoot);
      const jobs = new JobStore(root);
      const e2e = registeredEntry.e2e_command !== undefined;
      const runs = [];
      for (const job of canaries) {
        runs.push({ job, evidence: await readEvidence(jobs, job, e2e) });
      }
      if (await inspectionSha256({ workspace, mode: settings.mode, revision: settings.revision, e2e_configured: e2e }, runs) !== request.inspection_sha256) {
        throw new FactoryError('canary_inspection_changed', 'The canaries\' runs changed since the preview you approved; preview them again and give a fresh yes.');
      }
    }
    const revision = settings.revision + 1;
    const entry: EngineHistoryEntry = {
      mode: request.mode, revision, at: new Date().toISOString(), actor: 'user', via, ...(request.mode === 'workflow' ? { canaries: [...request.canaries] } : {}),
    };
    await writeSettings(root, { schema_version: 1, workspace, mode: request.mode, revision, history: [...settings.history, entry] });
    return { workspace, mode: request.mode, revision, changed: true };
  });
}

// ------------------------------------------------------------------ the claim

// The engine a claim freezes in its job.json: workflow with the classic revision for a canary.
export interface ClaimEngine {
  engine: WorkspaceEngine;
  canary_revision?: number;
}

export interface ClaimRequest {
  root: string;
  workspace: string;
  // sf start --workflow-canary.
  canary: boolean;
  // The Task file's text the claim reads.
  content: string;
  configRoot?: string;
}

// The steps of a flow, groups opened.
type FlowNode = { id: string; executor?: string; enabled?: boolean; skills?: string[]; children?: FlowNode[] };
const stepsOf = (node: FlowNode): FlowNode[] => (node.children === undefined ? [node] : node.children.flatMap(stepsOf));

// Whether a Task's override could decide whether the last review runs.
export const decidesLastReview = ({ step, field }: TaskOverride): boolean => step === 'last_review' && (field === 'skills' || field === 'enabled');

// The claim's rules on what a Task may change of the files' workflow (files: without the Task):
// checkLastReview on either engine, then checkRouting on a workflow claim. The claim's snapshot asks it
// of the files it has read and validated (src/workflow-snapshot.ts's validateClaim), so no snapshot
// holds a Task's choice that its own files refuse.
export function checkTaskOverrides(engine: WorkspaceEngine, task: TaskWorkflow, files: EffectiveWorkflow): void {
  checkLastReview(engine, task, files);
  if (engine === 'workflow') {
    checkRouting(task, files);
  }
}

// Only the workflow files decide whether the last review runs: refused (workflow_routing_variant) are
// the Task's skills for it, whatever their value, and on a classic claim its enabled where the files
// give the step a list and another enabled (absent: true), since the classic engine reads no enabled
// without one (src/skills.ts's stepLists). On a workflow claim enabled is checkRouting's to judge.
function checkLastReview(engine: WorkspaceEngine, { overrides }: TaskWorkflow, files: EffectiveWorkflow): void {
  const step = stepsOf(files.flow as FlowNode).find(({ id }) => id === 'last_review');
  const own = overrides.filter(decidesLastReview);
  const enabled = own.find(({ field }) => field === 'enabled')?.value;
  const refused = [
    ...(own.some(({ field }) => field === 'skills') ? ['last_review:skills'] : []),
    ...(engine === 'classic' && step?.skills !== undefined && enabled !== undefined && enabled !== (step.enabled !== false) ? ['last_review:enabled'] : []),
  ];
  if (refused.length > 0) {
    throw new FactoryError('workflow_routing_variant', `Only the workflow files decide whether the last review runs; remove ${refused.join(', ')} from the Task's overrides.`);
  }
}

// The routing checked on the files as they are when a workflow claim selects its engine: the first
// answer on Start, and Restart's last one, after its snapshot. A front matter or a file with a fault
// (its skills are the snapshot's to check), and another template than the shared settings file's, is
// invalid_content. A Task that sets the last review's skills is left to the snapshot, which refuses it
// before the routing and after a fault of the files or of its other overrides.
async function checkRoutingNow(workspace: string, content: string, configRoot: string): Promise<void> {
  const { loadWorkflow, otherTemplate, WorkflowError } = await import('./workflow.js');
  const { taskWorkflow } = await import('./task-workflow.js');
  const { taskLabel } = await import('./workflow-snapshot.js');
  const read = async (): Promise<[TaskWorkflow, EffectiveWorkflow]> => {
    const task = taskWorkflow(content);
    const { workflow, shared } = await loadWorkflow(workspace, configRoot);
    if (shared !== undefined && task.workflow !== undefined && task.workflow !== workflow.id) {
      throw otherTemplate(taskLabel(content), true);
    }
    return [task, workflow];
  };
  const [task, defaults] = await read().catch((error: unknown) => {
    throw error instanceof WorkflowError ? new FactoryError('invalid_content', error.message) : error;
  });
  if (!task.overrides.some((override) => decidesLastReview(override) && override.field === 'skills')) {
    checkRouting(task, defaults);
  }
}

// A workflow claim runs the workspace's routing: a Task whose workflow names another template, or
// whose overrides change a step's executor or turn an optional step on or off against the
// workspace's defaults (the files' workflow, without the Task), is refused (workflow_routing_variant).
// Model, effort and skills overrides are allowed: a step's skills never change the routing, but the
// last review's, which checkLastReview judges first.
function checkRouting(task: TaskWorkflow, defaults: EffectiveWorkflow): void {
  const steps = new Map(stepsOf(defaults.flow as FlowNode).map((step) => [step.id, step]));
  const changes = [
    ...(task.workflow !== undefined && task.workflow !== defaults.id ? ['workflow'] : []),
    ...task.overrides.filter(({ step, field, value }) => (field === 'executor' && value !== steps.get(step)?.executor)
      || (field === 'enabled' && value !== (steps.get(step)?.enabled !== false))).map(({ step, field }) => `${step}:${field}`),
  ];
  if (changes.length > 0) {
    throw new FactoryError('workflow_routing_variant', `A workflow claim runs the workspace's routing; the Task changes ${changes.join(', ')} (only model, effort and skills overrides are allowed).`);
  }
}

// The claim's engine, selected and checked under the engines' file lock, and work (the archive of
// the ticket's old job and the new claim's publication) run while it is held, so no switch lands
// between the selection and the claim. A canary is refused (workspace_not_classic) unless the
// workspace is classic; an ordinary claim takes the workspace's mode. Refused or corrupt settings
// refuse the claim. A release of the lock that fails after a refusal or a failed work would replace
// that error (withLock): the refusal or the work's error is kept and the release's failure logged.
export async function withClaimEngine<T>(claim: ClaimRequest, work: (engine: ClaimEngine) => Promise<T>): Promise<T> {
  const select = async (): Promise<T> => {
    const settings = await readEngineSettings(claim.workspace, claim.root);
    if (claim.canary && settings.mode !== 'classic') {
      throw new FactoryError('workspace_not_classic', `A workflow canary is claimed on a classic workspace; ${claim.workspace} runs the workflow engine (revision ${settings.revision}).`);
    }
    const engine: WorkspaceEngine = claim.canary ? 'workflow' : settings.mode;
    if (engine === 'workflow') {
      await checkRoutingNow(claim.workspace, claim.content, claim.configRoot ?? configDir());
    }
    return work(claim.canary ? { engine, canary_revision: settings.revision } : { engine });
  };
  let own: { error: unknown } | undefined;
  try {
    return await engineLocked(claim.root, () => select().catch((error: unknown) => {
      own = { error };
      throw error;
    }));
  } catch (error) {
    if (own !== undefined && own.error !== error) {
      console.error(`${claim.workspace}: the workspace engines' lock could not be released: ${error instanceof Error ? error.message : String(error)}`);
      throw own.error;
    }
    throw error;
  }
}
