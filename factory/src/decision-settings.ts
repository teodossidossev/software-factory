// The settings snapshots of a job's decision records (src/decision-records.ts): the allowlisted
// effective values a classic state change was decided under, in decision-settings/ of the job's
// directory as s<n>.json, versioned (SETTINGS_VERSION) and never rewritten. Each row names the
// snapshot current when it was recorded: the current one (the highest n) while the observed values
// match it, else a new one, also when they match an older one. Observational only: nothing reads a
// snapshot to decide. A value the process cannot observe at a state change (the workspace's entry,
// the job's Task copy, the gate's run) keeps what the current snapshot holds; null is a provider's
// own default, never looked up. No secret, path, command, prompt or raw setting is kept: a
// workspace's test and e2e commands and its last review skill only as whether there is one, the
// gate's full-path globs only as their sha256.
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
// How often a snapshot id taken meanwhile by another process is tried again.
const ID_ATTEMPTS = 20;

type Value = string | number | boolean | string[] | null;

// The process's effective settings that decide a job's steps: caps, timeouts, toggles, the review
// and the gate, models and efforts.
export type ConfigPart = Record<string, Value>;
// The workspace's registry entry, as its toggles (last_review: a last review skill is set).
export interface WorkspacePart {
  handoff: string | null; guard: boolean; product: boolean; test_command: boolean; test_merged: boolean; e2e_command: boolean;
  last_review: boolean; auto_queue: boolean; auto_planner: boolean;
}
// The Task file's overrides of the job, as the job's Task copy holds them (null: not set).
export interface TicketPart { review: string | null; fix_session: string | null; important: boolean }
// The choices the job's start resolved and froze.
export interface JobPart { claude_review: boolean; fix_session: string; important: boolean }
// The gate's model and effort as its run resolved them (gate.json of the job's iteration).
export interface GateRunPart { model: string | null; model_source: string; reasoning_effort: string | null; reasoning_effort_source: string }

export interface Settings {
  config: ConfigPart;
  workspace: WorkspacePart | null;
  ticket: TicketPart | null;
  job: JobPart;
  gate_run: GateRunPart | null;
}

// What one state change observed: undefined for a part it could not observe (kept from the current snapshot).
export type Observed = Omit<Settings, 'workspace' | 'ticket' | 'gate_run'> & {
  workspace: WorkspacePart | undefined;
  ticket: TicketPart | undefined;
  gate_run: GateRunPart | undefined;
};

export interface Snapshot { v: typeof SETTINGS_VERSION; id: string; at: string; settings: Settings }

// The allowlist of Config: every value is copied by name, never the Config as a whole.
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
    // The globs themselves are kept out: their sha256 still tells a change.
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

// The overrides of a Task file's text; undefined when it has no front matter.
export function ticketPart(task: string): TicketPart | undefined {
  const fields = parseFrontMatter(task);
  return fields === undefined ? undefined : { review: taskReview(fields) ?? null, fix_session: taskFixSession(fields) ?? null, important: taskImportant(fields) };
}

export function jobPart(job: Job): JobPart {
  return { claude_review: job.claude_review !== false, fix_session: job.fix_session ?? 'resume', important: job.important === true };
}

// The gate's resolved model and effort of a gate.json record; undefined when it holds none.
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

// JSON with its object keys sorted, so the same values compare equal whatever their order.
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => (item !== null && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : item));
}

// A directory of the job's directory, created when missing; refused when it is a symbolic link or not a directory.
export async function ownDir(path: string): Promise<string> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const found = await lstat(path);
  if (found.isSymbolicLink() || !found.isDirectory()) {
    throw new Error('not a directory of its own');
  }
  return path;
}

// A regular file's bytes, opened without following a symbolic link; undefined when there is none.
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

// A regular file's bytes and their lowercase SHA-256, read through one open that follows no
// symbolic link: the open file must be a regular file with a single link (a hard link elsewhere
// could change it behind the reader). Undefined when there is none; anything else throws.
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

// A result file's bytes and SHA-256: as evidence (readOwnEvidence: a single link), or as the
// classic readers take it (readOwnBytes: a regular file, whatever its links, so a result a crash left
// with its temp link still reads).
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

// What one state change of the job observes: the process's config, the workspace the classic code
// decides with (workspace: the live session's, frozen when it started, else the registry's entry as
// it resolves now), the Task's overrides (ticket: as the start read them; else the job's Task copy),
// the job's frozen choices and the gate run of its iteration. A read that fails is not observed.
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

// The current snapshot: the one with the highest number; undefined when there is none.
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

// Writes the snapshot under its name unless that name exists: a complete, synced temp file linked
// into place. False when another writer took the name first.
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

// The id of the snapshot the observed values belong to: the current one while they match it (the
// parts not observed taken from it), else a new one numbered after it. Safe against another
// process writing the same number: the name is taken once, and the loser compares again.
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
