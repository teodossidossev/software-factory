// Stores immutable settings snapshots for decision rows in decision-settings/s<n>.json.
// Snapshots describe the settings used and never supply execution settings.
// A null model or effort records the provider's default without looking it up.
// Copy only allowlisted fields. Record only the presence of workspace commands and the last
// review skill. Hash the gate's full-path globs to detect changes without storing the paths.
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { type Config, DEFAULT_E2E_TIMEOUT_MS, DEFAULT_TEST_TIMEOUT_MS, DEFAULT_TOOL_STALL_MIN } from './config.js';
import type { Job, JobStore } from './jobs.js';
import type { Workspace } from './registry.js';
import { parseFrontMatter, taskFixSession, taskImportant, taskReview } from './task-file.js';

export const SETTINGS_VERSION = 1;
export const SETTINGS_DIR = 'decision-settings';
const SNAPSHOT_NAME = /^s([1-9][0-9]*)\.json$/;
const ID_ATTEMPTS = 20;

type Value = string | number | boolean | string[] | null;

export type ConfigPart = Record<string, Value>;
export interface WorkspacePart {
  handoff: string | null; guard: boolean; product: boolean; test_command: boolean; test_merged: boolean; e2e_command: boolean;
  last_review: boolean; auto_queue: boolean; auto_planner: boolean;
}
// Null overrides are unset.
export interface TicketPart { review: string | null; fix_session: string | null; important: boolean }
export interface JobPart { claude_review: boolean; fix_session: string; important: boolean }
export interface GateRunPart { model: string | null; model_source: string; reasoning_effort: string | null; reasoning_effort_source: string }

export interface Settings {
  config: ConfigPart;
  workspace: WorkspacePart | null;
  ticket: TicketPart | null;
  job: JobPart;
  gate_run: GateRunPart | null;
}

// An undefined part carries forward the previous snapshot's value.
export type Observed = Omit<Settings, 'workspace' | 'ticket' | 'gate_run'> & {
  workspace: WorkspacePart | undefined;
  ticket: TicketPart | undefined;
  gate_run: GateRunPart | undefined;
};

export interface Snapshot { v: typeof SETTINGS_VERSION; id: string; at: string; settings: Settings }

export function configPart(config: Config): ConfigPart {
  return {
    max_turns: config.maxTurns,
    turn_limit_continues: config.turnLimitContinues,
    max_iterations: config.maxIterations,
    quick_fix_max_lines: config.quickFixMaxLines,
    quick_fix_max_files: config.quickFixMaxFiles,
    max_jobs: config.maxJobs,
    review_max_turns: config.reviewMaxTurns,
    gate_max_rounds: config.gateMaxRounds,
    gate_max_tokens: config.gateMaxTokens,
    rules_max_bytes: config.rulesMaxBytes,
    check_after_start_min: config.checkAfterStartMin,
    check_after_fix_min: config.checkAfterFixMin,
    tool_stall_min: config.toolStallMin ?? DEFAULT_TOOL_STALL_MIN,
    gate_timeout_ms: config.gateTimeoutMs,
    test_timeout_ms: config.testTimeoutMs ?? DEFAULT_TEST_TIMEOUT_MS,
    e2e_timeout_ms: config.e2eTimeoutMs ?? DEFAULT_E2E_TIMEOUT_MS,
    sandbox: config.sandbox !== undefined,
    review: config.review,
    claude_review: config.claudeReview ?? 'always',
    fix_session: config.fixSession ?? 'resume',
    simplify: config.simplify,
    handoff: config.handoff,
    test_lane: config.testLane ?? false,
    gate: config.gate.on,
    gate_level: config.gateLevel,
    gate_full_paths_sha256: createHash('sha256').update(JSON.stringify(config.gateFullPaths)).digest('hex'),
    model: config.model ?? null,
    review_model: config.reviewModel ?? null,
    review_effort: config.reviewEffort ?? null,
    codex_model: config.codexModel ?? null,
    codex_effort: config.codexEffort ?? null,
  };
}

export function workspacePart(workspace: Workspace): WorkspacePart {
  return {
    handoff: workspace.handoff ?? null,
    guard: workspace.guard === true,
    product: workspace.product === true,
    test_command: workspace.testCommand !== undefined,
    test_merged: workspace.testMerged === true,
    e2e_command: workspace.e2eCommand !== undefined,
    last_review: workspace.lastReviewSkill !== undefined,
    auto_queue: workspace.autoQueue === true,
    auto_planner: workspace.autoPlanner === true,
  };
}

export function ticketPart(task: string): TicketPart | undefined {
  const fields = parseFrontMatter(task);
  return fields === undefined ? undefined : { review: taskReview(fields) ?? null, fix_session: taskFixSession(fields) ?? null, important: taskImportant(fields) };
}

export function jobPart(job: Job): JobPart {
  return { claude_review: job.claude_review !== false, fix_session: job.fix_session ?? 'resume', important: job.important === true };
}

export function gateRunPart(record: unknown): GateRunPart | undefined {
  if (record === null || typeof record !== 'object') {
    return undefined;
  }
  const { model, model_source: modelSource, reasoning_effort: effort, reasoning_effort_source: effortSource } = record as Record<string, unknown>;
  const name = (value: unknown): value is string | null => value === null || typeof value === 'string';
  return name(model) && typeof modelSource === 'string' && name(effort) && typeof effortSource === 'string'
    ? { model, model_source: modelSource, reasoning_effort: effort, reasoning_effort_source: effortSource }
    : undefined;
}

// Ignore object key order when comparing snapshots.
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => (item !== null && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : item));
}

export async function ownDir(path: string): Promise<string> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const found = await lstat(path);
  if (found.isSymbolicLink() || !found.isDirectory()) {
    throw new Error('not a directory of its own');
  }
  return path;
}

// Returns undefined for a missing file. Other failures throw.
export async function readOwnBytes(path: string): Promise<Buffer | undefined> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
  try {
    if (!(await handle.stat()).isFile()) {
      throw new Error('not a regular file');
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

// Reject hard links so a writer cannot change the evidence through another path.
// Returns undefined for a missing file. Other failures throw.
export async function readOwnEvidence(path: string): Promise<{ bytes: Buffer; sha256: string } | undefined> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
  try {
    const found = await handle.stat();
    if (!found.isFile() || found.nlink !== 1) {
      throw new Error('not a regular file of a single link');
    }
    const bytes = await handle.readFile();
    return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
  } finally {
    await handle.close();
  }
}

// Ordinary reads accept files left with a temporary hard link after a crash.
export async function readResultBytes(path: string, evidence: boolean): Promise<{ bytes: Buffer; sha256: string } | undefined> {
  if (evidence) {
    return readOwnEvidence(path);
  }
  const bytes = await readOwnBytes(path);
  return bytes === undefined ? undefined : { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}

export async function readOwnFile(path: string): Promise<string | undefined> {
  return (await readOwnBytes(path))?.toString('utf8');
}

// Prefer the Task overrides used to start the job. Otherwise read its saved Task copy.
export async function observeSettings(config: Config, workspace: () => Promise<Workspace>, jobs: JobStore, job: Job, ticket?: TicketPart): Promise<Observed> {
  const task = ticket === undefined ? await jobs.readTaskCopy(job.workspace, job.ticket).catch(() => undefined) : undefined;
  return {
    config: configPart(config),
    workspace: await workspace().then(workspacePart, () => undefined),
    ticket: ticket ?? (task === undefined ? undefined : ticketPart(task)),
    job: jobPart(job),
    gate_run: job.iteration > 0 ? await jobs.readGate(job.workspace, job.ticket, job.iteration).then(gateRunPart, () => undefined) : undefined,
  };
}

export async function currentSnapshot(jobDir: string): Promise<Snapshot | undefined> {
  const dir = await ownDir(join(jobDir, SETTINGS_DIR));
  const numbers = (await readdir(dir)).map((name) => SNAPSHOT_NAME.exec(name)?.[1]).filter((n) => n !== undefined).map(Number);
  if (numbers.length === 0) {
    return undefined;
  }
  const id = `s${Math.max(...numbers)}`;
  const text = await readOwnFile(join(dir, `${id}.json`));
  const snapshot = text === undefined ? undefined : JSON.parse(text) as Snapshot;
  if (snapshot?.v !== SETTINGS_VERSION || snapshot.id !== id || snapshot.settings === null || typeof snapshot.settings !== 'object') {
    throw new Error('the current settings snapshot is invalid');
  }
  return snapshot;
}

// Link the synced temp file into place so competing writers cannot overwrite it.
async function createOnce(dir: string, snapshot: Snapshot): Promise<boolean> {
  const temp = join(dir, `.${snapshot.id}.${randomUUID()}.tmp`);
  try {
    const handle = await open(temp, 'wx', 0o400);
    try {
      await handle.writeFile(`${JSON.stringify(snapshot)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await link(temp, join(dir, `${snapshot.id}.json`));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return false;
    }
    throw error;
  } finally {
    await rm(temp, { force: true });
  }
}

// Compare only with the latest snapshot so a return to older settings gets a new ID.
// If another writer takes the number first, read the latest snapshot and compare again.
export async function settingsId(jobDir: string, observed: Observed, at: string): Promise<string> {
  const dir = await ownDir(join(jobDir, SETTINGS_DIR));
  for (let attempt = 0; attempt < ID_ATTEMPTS; attempt += 1) {
    const current = await currentSnapshot(jobDir);
    const settings: Settings = {
      config: observed.config,
      workspace: observed.workspace ?? current?.settings.workspace ?? null,
      ticket: observed.ticket ?? current?.settings.ticket ?? null,
      job: observed.job,
      gate_run: observed.gate_run ?? current?.settings.gate_run ?? null,
    };
    if (current !== undefined && canonical(current.settings) === canonical(settings)) {
      return current.id;
    }
    const id = `s${current === undefined ? 1 : Number(current.id.slice(1)) + 1}`;
    if (await createOnce(dir, { v: SETTINGS_VERSION, id, at, settings })) {
      return id;
    }
  }
  throw new Error('no settings snapshot id could be taken');
}
