// The dashboard's start screen, server side: the workspaces of the registry (list, add, remove)
// and the tickets of each workspace (list the Task files without a live job, write a ticket draft
// from the User's request, read a Task file's text and title for the board). It uses the same
// registry file, validation and Task file reader and writer as `sf workspace add` and
// `write_task`, so the CLI and the page agree; a job is started through the Execution, never from
// here.
import { lstat, mkdir, readdir, readFile, realpath, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { addAttachment, type Attachment, canHaveAttachments, listAttachments, readAttachment, removeAttachment } from './attachments.js';
import { writeFileAtomic } from './atomic.js';
import { chainRows, type ChainRow } from './chains.js';
import { ownerOf, planningChatUrl, storedChatUrl, type TicketOwner } from './conversation.js';
import { FactoryError } from './errors.js';
import type { ExclusiveScope, Retired } from './execution.js';
import { runGit } from './git.js';
import { type JobState, type JobStore, TERMINAL_STATES } from './jobs.js';
import { derivedDescription } from './digest.js';
import { mergedOnTarget } from './digest-jobs.js';
import {
  AUTO_LAND_WORKSPACE, checkWorkspaceText, type DigestSettings, digestSettings, digestTimesSchema, editedEntry, type HandoffMode, loadRegistry, MAX_DIGEST_TIMES, MAX_LANGUAGE_CHARS, type Registry, resolveWorkspace, saveRegistry, verifyCheckout,
  type Workspace, workspaceApp, type WorkspaceColor, workspaceColor, workspaceDigest, type WorkspaceEdit, type WorkspaceEntry, WORKSPACE_NAME_DESCRIPTION, WORKSPACE_NAME_PATTERN,
} from './registry.js';
import { jobDirsByWorkspace, liveJobCount, type NewTicketFields, newTicketFields } from './setup-ticket-keys.js';
import { approvePlan, type PlanApproval } from './plan-approval.js';
import { type IssueImporter, type PlanningSourceState, readPlanningSource } from './planning-source.js';
import { FileCache, taskDisplay } from './setup-display.js';
import { displayOf, jobOf, shared, type SetupReads, taskFileTicket, taskFiles, taskFolderFiles, usableOf } from './setup-reads.js';
import { type CreatedTicket, createTicket, type RefreshedPlan, refreshPlan, type TicketDeps } from './setup-ticket.js';
import { ARCHIVE_DIR, checkTaskFolders, landsAfter, MAX_TASK_BYTES, parseFrontMatter, readTask, TASK_DIR, taskSha256, TICKET_DESCRIPTION, TICKET_PATTERN, type TicketRef, writeTask, type WriteTaskResult } from './task-file.js';
import type { TicketHistory } from './ticket-history.js';
import type { PlanningSource } from './workflow-schema.js';

export const MAX_TITLE_CHARS = 200;
export const MAX_REQUEST_BYTES = 64 * 1024;
// The line that marks a Task file written from the dashboard and not yet rewritten by the
// Context owner.
export { DRAFT_MARKER, DRAFT_NOTE, draftContent, isDraft } from './task-file.js';

export interface WorkspaceRow extends NewTicketFields {
  name: string;
  // The registered checkout, as registered (the page shows what the User typed).
  path: string;
  // The jobs of the workspace that are not pushed, aborted or failed.
  liveJobs: number;
  // Why the checkout cannot be used right now (missing, not a Git work tree), or null.
  problem: string | null;
  // The workspace's own hand-over setting, or null: SF_HANDOFF applies.
  handoff: HandoffMode | null;
  // The workspace's colour on the board: its configured color, else the hash of its name.
  color: WorkspaceColor;
  // The label its cards show instead of the name (workspaces.json label); absent when it has none.
  label?: string;
  // The morning digest: its app (its own, else its name), its own description or null, the
  // description derived from the repository (the edit form's placeholder) or null, and its switches.
  app: string;
  description: string | null;
  derived_description: string | null;
  digest: { track: boolean; my_work: boolean };
  // auto_land of workspaces.json, read at each call, as resolveWorkspace's autoLand; else absent.
  auto_land?: true;
  // Its workflow's plan source, and why that workflow does not load (planner then) or null (src/planning-source.ts).
  planning_source: PlanningSource;
  planning_problem: string | null;
}

// The workspaces payload's settings: the hand-over default (SF_HANDOFF) and the morning
// digest's times, weekdays only and language (its model only in workspaces.json).
export interface WorkspaceSettings {
  handoff_default: HandoffMode;
  digest: Omit<DigestSettings, 'model'>;
}

// Add workspace's optional fields; absent: SF_HANDOFF applies, the colour
// by the name, no description, the name as the app, both digest switches off.
export interface AddWorkspaceOptions {
  handoff?: HandoffMode;
  color?: WorkspaceColor;
  description?: string;
  app?: string;
  digest?: { track: boolean; my_work: boolean };
}

// The state of a ticket another one lands after, one rule for the board and the job page:
// merged: its last job (live or archived) is pushed and merged into its base (the merge request
// state the factory recorded, else Git: the branch tip is an ancestor of origin/<base> in the
// workspace's checkout, only when no merge request state is recorded); pushed: pushed, not merged
// by that rule, its Task file active or gone; running: a live job in any other state; planned: a
// Task file (active or archived) and no live job, its job not merged (an archived Task file with a
// pushed job not merged too); missing: none of these.
export const DEPENDENCY_STATES = ['merged', 'pushed', 'running', 'planned', 'missing'] as const;
export type DependencyState = (typeof DEPENDENCY_STATES)[number];

export interface DependencyRow {
  workspace: string;
  ticket: string;
  state: DependencyState;
}

// The Git answer of whether a pushed job's branch is merged is kept this long per ticket, so the
// payload, built on every state change and page connect, runs no Git command beyond it.
export const MERGE_CHECK_TTL_MS = 30_000;

// A live job's Task file and the tickets it lands after: the job page's Waits for, and the
// board's Needed by of the tickets it waits for.
export interface JobDependencies {
  workspace: string;
  ticket: string;
  lands_after: DependencyRow[];
}

export interface TicketRow {
  workspace: string;
  ticket: string;
  title: string;
  base: string;
  // True while the file still carries the draft marker.
  draft: boolean;
  // The User's words of New ticket, kept for the conversation (not in the Task file), or null;
  // owner: who plans it, from its .owner file next to them (chatgpt without one).
  request: string | null;
  owner: TicketOwner;
  // The ticket's planning chat link, from its .chat file next to them (a https://chatgpt.com/ URL
  // or a Claude planner session link https://claude.ai/code/<session>), or null.
  planning_chat: string | null;
  // The state of the ticket's last job when it ended, or null without a job.
  job: JobState | null;
  // The tickets it lands after, with their states, in the order of the Task file.
  lands_after: DependencyRow[];
  // Its images: .software-factory/<ticket>/, as listAttachments sees them.
  attachments: Attachment[];
}

// An archived Task file: .software-factory/archive/<ticket>.md.
export interface ArchivedRow {
  workspace: string;
  ticket: string;
  title: string;
}

export { ARCHIVE_DIR } from './task-file.js';

export interface TicketInput {
  workspace: string;
  ticket: string;
  title: string;
  request: string;
  owner?: TicketOwner;
  // The Jira estimate that Fill from the issue read for this ticket (a planner skeleton of a workflow workspace only).
  jira_points?: { issue: string; raw: number };
  // The source the form shows (src/planning-source.ts createSource); absent: the workspace's.
  planning_source?: PlanningSource;
}

export interface SetupOptions {
  configDir: string;
  jobs: JobStore;
  // Runs work under the Execution's lock, so a registry or ticket change and a job start never
  // interleave. Its scope retires a finished job of the ticket within the same lock acquisition
  // when the Task file is archived or deleted: the job leaves the Jobs list (archived in the state
  // directory) and its worktree, if one was kept, is removed. sf serve binds it to
  // Execution.exclusive.
  exclusive: <T>(work: (scope: ExclusiveScope) => Promise<T>) => Promise<T>;
  // The clock of the merge check's cache (tests); Date.now by default.
  now?: () => number;
  // The tickets' history: New ticket records "created", Save "edited"; without it
  // nothing is recorded.
  history?: TicketHistory;
  // SF_HANDOFF (the workspaces payload's handoff_default); checkout by default.
  handoffDefault?: HandoffMode;
  // The issue read of a Jira Create and Refresh (none: both refused), and the run queue's lock of a
  // ticket Refresh commits under (none: no queue lock).
  importer?: IssueImporter;
  withTicket?: <T>(workspace: string, ticket: string, work: () => Promise<T>) => Promise<T>;
}

// What the dependency rule reads of a job, current or archived; eventsPath: its events.jsonl.
interface JobFacts {
  state: string;
  branch: string;
  base: string;
  prepared_commit: string | null;
  mr: { state: string } | null;
  eventsPath: string;
}

// An archived job directory of the ticket: <ticket>.<YYYYMMDDTHHMMSSZ> (JobStore.archive).
const ARCHIVED_JOB_STAMP = /^\d{8}T\d{6}Z$/;

// The commit a ref names in the checkout, or undefined.
async function commitOf(checkout: string, ref: string): Promise<string | undefined> {
  const result = await runGit(checkout, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  const sha = result.stdout.toString('utf8').trim();
  return result.code === 0 && /^[0-9a-f]{40,64}$/.test(sha) ? sha : undefined;
}

// Whether a pushed job's branch is merged into its base by Git: its tip (origin's branch, else the
// commit the factory prepared and pushed, else the local branch, which the user may have moved) is
// an ancestor of origin/<base> as the checkout last fetched it; that tip when it is, else undefined.
// No fetch, no change of the checkout: its own view of origin, read only.
export async function branchMerged(checkout: string, job: Omit<JobFacts, 'eventsPath'>): Promise<string | undefined> {
  try {
    const tip = (await commitOf(checkout, `refs/remotes/origin/${job.branch}`)) ?? job.prepared_commit ?? (await commitOf(checkout, `refs/heads/${job.branch}`));
    if (tip === undefined) {
      return undefined;
    }
    return (await runGit(checkout, ['merge-base', '--is-ancestor', tip, `refs/remotes/origin/${job.base}`])).code === 0 ? tip : undefined;
  } catch { // Git fails: not taken as merged
    return undefined;
  }
}

// The newest archived job of the ticket (JobStore.archive's <ticket>.<stamp> directories), or
// undefined. reads: a build's shared reads, which list the workspace's job directories once.
async function lastArchivedJob(jobs: JobStore, ref: TicketRef, reads?: SetupReads): Promise<JobFacts | undefined> {
  let names: string[];
  try {
    names = await shared(reads, `jobdirs:${ref.workspace}`, () => readdir(join(jobs.root, ref.workspace)));
  } catch { // no job directory of the workspace: no archived job
    return undefined;
  }
  const prefix = `${ref.ticket}.`;
  const archived = names.filter((name) => name.startsWith(prefix) && ARCHIVED_JOB_STAMP.test(name.slice(prefix.length))).sort();
  for (const name of archived.reverse()) {
    try {
      const data = JSON.parse(await readFile(join(jobs.root, ref.workspace, name, 'job.json'), 'utf8')) as Record<string, unknown>;
      const mr = data.mr as Record<string, unknown> | null | undefined;
      if (data.workspace === ref.workspace && data.ticket === ref.ticket && typeof data.state === 'string' && typeof data.branch === 'string' && typeof data.base === 'string') {
        return {
          state: data.state, branch: data.branch, base: data.base, prepared_commit: typeof data.prepared_commit === 'string' ? data.prepared_commit : null,
          mr: mr !== null && typeof mr === 'object' && typeof mr.state === 'string' ? { state: mr.state } : null, eventsPath: jobs.eventsPath(ref.workspace, name),
        };
      }
    } catch { // not a readable job record: the one before it
    }
  }
  return undefined;
}

// Whether a pushed job is merged by what the factory recorded: a job with merged_on_target is
// (written by the pass of merged jobs, from its base or its Git host, and by Merged — archive);
// else the merge request state the factory recorded decides when there is one (merged or not:
// open and closed are not merged); undefined without either, when Git decides.
async function recordedMerge(job: JobFacts): Promise<boolean | undefined> {
  if (await mergedOnTarget(job.eventsPath)) {
    return true;
  }
  return job.mr === null ? undefined : job.mr.state === 'merged';
}

// Whether the ticket is merged by the dependency rule (DependencyState's merged), asked now
// without the merge check's cache: its last job (live or archived) is pushed and merged, by what
// the factory recorded, else by Git in checkout (branchMerged). A live job in any other state
// is not merged; a job record that cannot be read counts as none.
export async function ticketMerged(jobs: JobStore, ref: TicketRef, checkout: string): Promise<boolean> {
  const current = await jobs.read(ref.workspace, ref.ticket).catch(() => undefined);
  if (current !== undefined && !TERMINAL_STATES.includes(current.state)) {
    return false;
  }
  const last: JobFacts | undefined = current !== undefined ? { ...current, eventsPath: jobs.eventsPath(ref.workspace, ref.ticket) } : await lastArchivedJob(jobs, ref);
  if (last?.state !== 'pushed') {
    return false;
  }
  return (await recordedMerge(last)) ?? (await branchMerged(checkout, last)) !== undefined;
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile();
  } catch { // lstat fails: not a file
    return false;
  }
}

// The names of an action: invalid_name, then (with a ticket) invalid_ticket.
export function checkNames(name: string, ticket?: string): void {
  if (!WORKSPACE_NAME_PATTERN.test(name)) {
    throw new FactoryError('invalid_name', `workspace name must be ${WORKSPACE_NAME_DESCRIPTION}.`);
  }
  if (ticket !== undefined && !TICKET_PATTERN.test(ticket)) {
    throw new FactoryError('invalid_ticket', `ticket must be ${TICKET_DESCRIPTION}.`);
  }
}

// A ticket's images for its row; none when they cannot be listed (the row still shows).
async function attachmentsOf(workspace: Workspace, ticket: string): Promise<Attachment[]> {
  if (!canHaveAttachments(ticket)) {
    return [];
  }
  try {
    return await listAttachments(workspace, ticket);
  } catch (error) {
    console.error(error);
    return [];
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch { // lstat fails: not a directory
    return false;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch { // lstat fails: nothing exists there
    return false;
  }
}

// The checkout's default branch: the branch origin/HEAD points at, else "main".
export async function defaultBranch(checkout: string): Promise<string> {
  const result = await runGit(checkout, ['symbolic-ref', '--short', '--quiet', 'refs/remotes/origin/HEAD']);
  const ref = result.stdout.toString('utf8').trim();
  const match = /^origin\/(.+)$/.exec(ref);
  return result.code === 0 && match !== null ? match[1]! : 'main';
}

// A workspace's row of the Setup (the page shows the path as registered), with New ticket's fields.
function rowOf(name: string, entry: WorkspaceEntry, liveJobs: number, problem: string | null, derived: string | null, source: PlanningSourceState, ticket: NewTicketFields): WorkspaceRow {
  return {
    name, path: entry.read_checkout, liveJobs, problem, handoff: entry.handoff ?? null, color: workspaceColor(name, entry.color),
    ...(entry.label !== undefined ? { label: entry.label } : {}), ...(entry.auto_land === true && name === AUTO_LAND_WORKSPACE && entry.product !== true ? { auto_land: true as const } : {}),
    app: workspaceApp(name, entry), description: entry.description ?? null, derived_description: derived, digest: workspaceDigest(entry), ...source, ...ticket,
  };
}

// A row's plan source; another failure than the workflow's is logged and shown as planner with a problem.
const rowSource = (name: string, configRoot: string): Promise<PlanningSourceState> => readPlanningSource(name, configRoot).catch((error: unknown) => (
  console.error(error), { planning_source: 'planner' as const, planning_problem: 'The workspace\'s workflow could not be read.' }));

// The User's words of New ticket for a ticket: <state dir>/requests/<workspace>/<ticket>.<ext>.
export function requestFile(stateDir: string, workspace: string, ticket: string, ext = 'md'): string {
  return join(stateDir, 'requests', workspace, `${ticket}.${ext}`);
}

export class Setup {
  readonly #configDir: string;
  readonly #jobs: JobStore;
  readonly #exclusive: SetupOptions['exclusive'];
  readonly #now: () => number;
  readonly #history: TicketHistory | undefined;
  readonly #handoffDefault: HandoffMode;
  readonly #importer: IssueImporter | undefined;
  readonly #withTicket: SetupOptions['withTicket'];
  // "<workspace>/<ticket>" -> the Git answer of branchMerged for the job's branch, and when.
  readonly #mergeChecks = new Map<string, { at: number; branch: string; merged: boolean }>();
  // The lists' reads of Task files (tickets, jobDependencies, chains, archivedTickets, taskTitle),
  // one entry per path, read again when the file changed (src/setup-display.ts); its reads count
  // the content reads (tests).
  readonly display = new FileCache(taskDisplay);

  constructor(options: SetupOptions) {
    this.#configDir = options.configDir;
    this.#jobs = options.jobs;
    this.#exclusive = options.exclusive;
    this.#now = options.now ?? Date.now;
    this.#history = options.history;
    this.#handoffDefault = options.handoffDefault ?? 'checkout';
    this.#importer = options.importer;
    this.#withTicket = options.withTicket;
  }

  // The history record of a write by the User, or none without a history.
  #record(name: string, ticket: string, kind: 'created' | 'edited'): ((sha256: string) => Promise<void>) | undefined {
    const history = this.#history;
    return history === undefined ? undefined : (sha256) => history.append(name, ticket, { kind, by: 'you', sha256 });
  }

  // The registry's workspaces, sorted, from one read of every job directory, by workspace: its live
  // jobs (liveJobCount) and New ticket's fields.
  async workspaces(): Promise<WorkspaceRow[]> {
    const { workspaces } = await loadRegistry(this.#configDir);
    const dirs = await jobDirsByWorkspace(this.#jobs);
    const rows: WorkspaceRow[] = [];
    for (const name of Object.keys(workspaces).sort()) {
      const entry = workspaces[name]!;
      const own = dirs.get(name) ?? [];
      let problem: string | null = null;
      let derived: string | null = null;
      let checkout: string | null = null;
      try {
        checkout = await verifyCheckout(entry.read_checkout, 'checkout');
        derived = await derivedDescription(checkout);
      } catch (error) {
        problem = error instanceof FactoryError ? error.message : 'The checkout could not be verified.';
      }
      rows.push(rowOf(name, entry, liveJobCount(own), problem, derived, await rowSource(name, this.#configDir), await newTicketFields(entry, problem === null ? checkout : null, own)));
    }
    return rows;
  }

  // The workspaces payload's settings.
  async workspaceSettings(): Promise<WorkspaceSettings> {
    const { model: _model, ...digest } = digestSettings(await loadRegistry(this.#configDir));
    return { handoff_default: this.#handoffDefault, digest };
  }

  // The hand-over setting of the workspace: its own handoff in workspaces.json (an own property of
  // a valid name, as resolveWorkspace reads it), else SF_HANDOFF (checkout when none was given),
  // also for a name the registry does not hold. A registry that cannot be read throws as
  // loadRegistry throws.
  async handoffOf(name: string): Promise<HandoffMode> {
    const { workspaces } = await loadRegistry(this.#configDir);
    const entry = WORKSPACE_NAME_PATTERN.test(name) && Object.hasOwn(workspaces, name) ? workspaces[name] : undefined;
    return entry?.handoff ?? this.#handoffDefault;
  }

  // The same rules as `sf workspace add <name> --read <path> [--handoff ...] [--color ...]`: the name
  // pattern, an absolute path that is the root of a non-bare Git work tree, a name not registered
  // yet. handoff: the workspace's own hand-over setting; undefined: SF_HANDOFF applies. color: its
  // colour on the board; undefined: the hash of its name. description, app and digest: the morning
  // digest's.
  addWorkspace(name: string, path: string, options: AddWorkspaceOptions = {}): Promise<WorkspaceRow> {
    return this.#exclusive(async () => {
      checkNames(name);
      if (!isAbsolute(path) || path.includes('\0')) {
        throw new FactoryError('workspace_invalid', 'The path must be absolute.');
      }
      checkWorkspaceText(options.description ?? '', options.app ?? '');
      const registry = await loadRegistry(this.#configDir);
      if (Object.hasOwn(registry.workspaces, name)) {
        throw new FactoryError('workspace_exists', `workspace "${name}" is already registered; remove it first.`);
      }
      const real = await verifyCheckout(path, 'path');
      const entry = editedEntry({ read_checkout: real }, {
        read_checkout: real, description: options.description ?? '', app: options.app ?? '', handoff: options.handoff ?? 'default', color: options.color ?? 'auto',
        digest: options.digest ?? { track: false, my_work: false },
      });
      registry.workspaces[name] = entry;
      await saveRegistry(registry, this.#configDir);
      return rowOf(name, entry, 0, null, await derivedDescription(real), await rowSource(name, this.#configDir), await newTicketFields(entry, real, (await jobDirsByWorkspace(this.#jobs)).get(name) ?? []));
    });
  }

  // Edit of an existing workspace: the form's fields replace the entry's (src/registry.ts
  // editedEntry); work_checkout, rules_skip, guard and test_command stay. The path is validated as
  // Add does; changing it is refused while the workspace has a live job (workspace_busy), the other
  // fields change at any time. The name cannot change.
  editWorkspace(name: string, edit: Omit<WorkspaceEdit, 'read_checkout'> & { path: string }): Promise<WorkspaceRow> {
    return this.#exclusive(async () => {
      checkNames(name);
      const registry = await loadRegistry(this.#configDir);
      if (!Object.hasOwn(registry.workspaces, name)) {
        throw new FactoryError('workspace_not_found', `workspace "${name}" is not registered.`);
      }
      const entry = registry.workspaces[name]!;
      if (!isAbsolute(edit.path) || edit.path.includes('\0')) {
        throw new FactoryError('workspace_invalid', 'The path must be absolute.');
      }
      checkWorkspaceText(edit.description, edit.app);
      const real = await verifyCheckout(edit.path, 'path');
      const current = await realpath(entry.read_checkout).catch(() => entry.read_checkout);
      if (real !== current && real !== entry.read_checkout) {
        const live = (await this.#jobs.list()).filter((job) => job.workspace === name && !TERMINAL_STATES.includes(job.state));
        if (live.length > 0) {
          throw new FactoryError('workspace_busy', `workspace "${name}" has a live job (${live.map((job) => `${job.ticket} ${job.state}`).join(', ')}); its checkout path cannot change until it is finished or aborted.`);
        }
      }
      const { path: _path, ...fields } = edit;
      const edited = editedEntry(entry, { ...fields, read_checkout: real === current ? entry.read_checkout : real });
      registry.workspaces[name] = edited;
      await saveRegistry(registry, this.#configDir);
      const dirs = (await jobDirsByWorkspace(this.#jobs)).get(name) ?? [];
      return rowOf(name, edited, liveJobCount(dirs), null, await derivedDescription(real), await rowSource(name, this.#configDir), await newTicketFields(edited, real, dirs));
    });
  }

  // The morning digest's settings of the Setup and the Digest page: the times (1 to 4 distinct
  // HH:MM, written sorted, replacing a stored `at`), weekdays only and the language; only the keys
  // given change, and the model stays as workspaces.json has it.
  saveDigestSettings(input: { times?: string[]; weekdays_only?: boolean; language?: string }): Promise<WorkspaceSettings['digest']> {
    return this.#exclusive(async () => {
      if (input.times !== undefined && !digestTimesSchema.safeParse(input.times).success) {
        throw new FactoryError('invalid_digest_settings', `1 to ${MAX_DIGEST_TIMES} times, each HH:MM from 00:00 to 23:59, no time twice.`);
      }
      const language = input.language?.trim();
      if (language !== undefined && (language === '' || language.length > MAX_LANGUAGE_CHARS)) {
        throw new FactoryError('invalid_digest_settings', `The language must be 1 to ${MAX_LANGUAGE_CHARS} characters.`);
      }
      const registry: Registry = await loadRegistry(this.#configDir);
      // A save that writes times removes a stored at.
      const { at: _at, ...withoutAt } = registry.digest ?? {};
      registry.digest = {
        ...(input.times !== undefined ? { ...withoutAt, times: [...input.times].sort() } : registry.digest),
        ...(input.weekdays_only !== undefined ? { weekdays_only: input.weekdays_only } : {}),
        ...(language !== undefined ? { language } : {}),
      };
      await saveRegistry(registry, this.#configDir);
      const { model: _model, ...digest } = digestSettings(registry);
      return digest;
    });
  }

  // Refused while a job of the workspace is live: its session and branch belong to the checkout.
  removeWorkspace(name: string): Promise<{ removed: string }> {
    return this.#exclusive(async () => {
      checkNames(name);
      const registry = await loadRegistry(this.#configDir);
      if (!Object.hasOwn(registry.workspaces, name)) {
        throw new FactoryError('workspace_not_found', `workspace "${name}" is not registered.`);
      }
      const live = (await this.#jobs.list()).filter((job) => job.workspace === name && !TERMINAL_STATES.includes(job.state));
      if (live.length > 0) {
        throw new FactoryError('workspace_busy', `workspace "${name}" has a live job (${live.map((job) => `${job.ticket} ${job.state}`).join(', ')}); finish or abort it first.`);
      }
      delete registry.workspaces[name];
      await saveRegistry(registry, this.#configDir);
      return { removed: name };
    });
  }

  // The Task files of every usable workspace, sorted by workspace and ticket, each with its fields,
  // its text and its job. A file that is not a Task file (no front matter, another ticket, no
  // title) is skipped, as `start` would refuse it anyway. With withArchived, the archived ones too
  // (.software-factory/archive/, archived: true), after the active ones of each workspace. A folder
  // that is not plain (checkTaskFolders: a link out of the checkout) is skipped. The files are read
  // through the display cache; reads: the build's shared reads (src/setup-reads.ts taskFiles).
  #taskFiles(withArchived = false, reads?: SetupReads): ReturnType<typeof taskFiles> {
    return taskFiles(this.#configDir, this.#jobs, this.display, withArchived, reads);
  }

  // The Task files whose ticket has no live job, sorted by workspace and ticket, each with the
  // tickets it lands after and their states. reads: the build's shared reads (src/setup-reads.ts),
  // its workspaces, folders, job records and dependency states shared with the build's other lists.
  async tickets(reads?: SetupReads): Promise<TicketRow[]> {
    const states = this.#dependencyStates(false, reads);
    const rows: TicketRow[] = [];
    for (const { name, workspace, ticket, fields, draft, job } of await this.#taskFiles(false, reads)) {
      if (job !== undefined && !TERMINAL_STATES.includes(job.state)) {
        continue;
      }
      rows.push({
        workspace: name, ticket, title: fields.get('title')!, base: fields.get('base')!, draft, request: await this.#readRequest(name, ticket), owner: ownerOf(await this.#readRequest(name, ticket, 'owner')),
        planning_chat: storedChatUrl(await this.#readRequest(name, ticket, 'chat')), job: job?.state ?? null,
        lands_after: await states(landsAfter(fields, name)), attachments: await attachmentsOf(workspace, ticket),
      });
    }
    return rows;
  }

  // The Task files whose ticket has a live job and lands after another ticket, with the
  // states of those tickets. reads: the build's shared reads, as for tickets.
  async jobDependencies(reads?: SetupReads): Promise<JobDependencies[]> {
    const states = this.#dependencyStates(false, reads);
    const rows: JobDependencies[] = [];
    for (const { name, ticket, fields, job } of await this.#taskFiles(false, reads)) {
      const refs = landsAfter(fields, name);
      if (job !== undefined && !TERMINAL_STATES.includes(job.state) && refs.length > 0) {
        rows.push({ workspace: name, ticket, lands_after: await states(refs) });
      }
    }
    return rows;
  }

  // The chains of parts of the Task files, active and archived (src/chains.ts), with the
  // dependency rule's states. reads: the build's shared reads, as for tickets.
  async chains(reads?: SetupReads): Promise<ChainRow[]> {
    return chainRows(await this.#taskFiles(true, reads), this.#dependencyStates(false, reads));
  }

  // The states of the tickets refs names (the run queue's merged check), in their order;
  // fresh: the Git answer of whether a pushed job is merged is asked again, not taken from the
  // MERGE_CHECK_TTL_MS cache (and the cache gets the new answer). reads: a build's shared reads
  // (the queue view's), whose states are worked out once for the build; never with fresh.
  dependencyStates(refs: TicketRef[], { fresh }: { fresh: boolean }, reads?: SetupReads): Promise<DependencyRow[]> {
    return this.#dependencyStates(fresh, fresh ? undefined : reads)(refs);
  }

  // The base of the ticket's last job, live or archived (the branch it is merged into), or
  // undefined without one: where the run queue fetches before it checks again whether the ticket is
  // merged.
  async lastJobBase(ref: TicketRef): Promise<string | undefined> {
    const current = await this.#jobs.read(ref.workspace, ref.ticket).catch(() => undefined);
    return (current ?? (await this.#lastArchivedJob(ref)))?.base;
  }

  // The states of tickets, each worked out once per call of the returned function's owner (one
  // payload), or with reads once per build, the registry read once. fresh: see dependencyStates.
  #dependencyStates(fresh = false, reads?: SetupReads): (refs: TicketRef[]) => Promise<DependencyRow[]> {
    const known = new Map<string, Promise<DependencyState>>();
    let registry: Promise<Registry> | undefined;
    return async (refs) => {
      const rows: DependencyRow[] = [];
      for (const ref of refs) {
        const key = `${ref.workspace}/${ref.ticket}`;
        if (!known.has(key)) {
          registry ??= reads?.registry(this.#configDir) ?? loadRegistry(this.#configDir);
          const loaded = registry;
          known.set(key, shared(reads, `state:${key}`, () => loaded.then((found) => this.#dependencyState(ref, Object.hasOwn(found.workspaces, ref.workspace) ? found.workspaces[ref.workspace] : undefined, fresh, reads))));
        }
        rows.push({ ...ref, state: await known.get(key)! });
      }
      return rows;
    };
  }

  // The dependency rule (DependencyState) for one ticket; entry: its workspace's registration, if
  // any. A job record that cannot be read counts as none. fresh: see dependencyStates.
  async #dependencyState(ref: TicketRef, entry: WorkspaceEntry | undefined, fresh: boolean, reads?: SetupReads): Promise<DependencyState> {
    const current = await jobOf(this.#jobs, ref.workspace, ref.ticket, reads).catch(() => undefined);
    if (current !== undefined && !TERMINAL_STATES.includes(current.state)) {
      return 'running';
    }
    const dir = entry === undefined ? undefined : join(entry.read_checkout, TASK_DIR);
    const active = dir !== undefined && (await isFile(join(dir, `${ref.ticket}.md`)));
    const archived = dir !== undefined && !active && (await isFile(join(dir, ARCHIVE_DIR, `${ref.ticket}.md`)));
    const last: JobFacts | undefined = current !== undefined ? { ...current, eventsPath: this.#jobs.eventsPath(ref.workspace, ref.ticket) } : await lastArchivedJob(this.#jobs, ref, reads);
    if (last?.state === 'pushed') {
      if (await this.#merged(ref, last, entry, fresh)) {
        return 'merged';
      }
      // An archived Task file whose job was not merged counts as planned (the Task's rule).
      return archived ? 'planned' : 'pushed';
    }
    return active || archived ? 'planned' : 'missing';
  }

  #lastArchivedJob(ref: TicketRef): Promise<JobFacts | undefined> {
    return lastArchivedJob(this.#jobs, ref);
  }

  // Merged by recordedMerge; only without a recorded answer does Git decide, its answer kept
  // MERGE_CHECK_TTL_MS per ticket (fresh: asked again).
  async #merged(ref: TicketRef, job: JobFacts, entry: WorkspaceEntry | undefined, fresh: boolean): Promise<boolean> {
    const recorded = await recordedMerge(job);
    if (recorded !== undefined) {
      return recorded;
    }
    if (entry === undefined) {
      return false;
    }
    const key = `${ref.workspace}/${ref.ticket}`;
    const now = this.#now();
    const cached = this.#mergeChecks.get(key);
    if (!fresh && cached !== undefined && cached.branch === job.branch && now - cached.at < MERGE_CHECK_TTL_MS) {
      return cached.merged;
    }
    const merged = (await branchMerged(entry.read_checkout, job)) !== undefined;
    this.#mergeChecks.set(key, { at: now, branch: job.branch, merged });
    return merged;
  }

  // The workspace of an attachment action, with its name checked; the ticket's rules are
  // the attachments module's.
  async #attachmentWorkspace(name: string): Promise<Workspace> {
    checkNames(name);
    return resolveWorkspace(name, this.#configDir);
  }

  // Adds one image to the ticket under file, or the next number; under the Execution's
  // lock, so a job cannot start between the guard and the write.
  addAttachment(name: string, ticket: string, data: Uint8Array, file?: string): Promise<Attachment> {
    return this.#exclusive(async () => addAttachment(await this.#attachmentWorkspace(name), ticket, data, this.#jobs, file));
  }

  // Removes one image of the ticket, under the same lock and guard.
  removeAttachment(name: string, ticket: string, file: string): Promise<{ name: string }> {
    return this.#exclusive(async () => removeAttachment(await this.#attachmentWorkspace(name), ticket, file, this.#jobs));
  }

  // One image of the ticket with its bytes.
  async readAttachment(name: string, ticket: string, file: string): Promise<Attachment & { data: Buffer }> {
    return readAttachment(await this.#attachmentWorkspace(name), ticket, file);
  }

  // The User's words of New ticket live in the state directory, next to the jobs, never in the
  // repository: <state dir>/requests/<workspace>/<ticket>.md; who plans the ticket next to them,
  // in <ticket>.owner (ext "owner"), and its planning chat link in <ticket>.chat (ext "chat").
  #requestPath(name: string, ticket: string, ext = 'md'): string {
    return requestFile(dirname(this.#jobs.root), name, ticket, ext);
  }

  async #readRequest(name: string, ticket: string, ext = 'md'): Promise<string | null> {
    try {
      return await readFile(this.#requestPath(name, ticket, ext), 'utf8');
    } catch { // no request file: null
      return null;
    }
  }

  // The ticket page's switch of who plans the ticket: its .owner file, rewritten; the same name and
  // live-job checks as the other ticket actions, and a Task file listed as a ticket. Its row.
  setTicketOwner(name: string, ticket: string, owner: TicketOwner): Promise<TicketRow> {
    return this.#exclusive(async () => {
      await this.#ticketTarget(name, ticket);
      const row = (await this.tickets()).find((each) => each.workspace === name && each.ticket === ticket);
      if (row === undefined) {
        throw new FactoryError('task_not_found', `${TASK_DIR}/${ticket}.md does not exist in workspace "${name}".`);
      }
      await this.#writeOwner(name, ticket, owner);
      return { ...row, owner };
    });
  }

  async #writeOwner(name: string, ticket: string, owner: TicketOwner): Promise<void> {
    await mkdir(dirname(this.#requestPath(name, ticket)), { recursive: true, mode: 0o700 });
    await writeFileAtomic(this.#requestPath(name, ticket, 'owner'), Buffer.from(ownerOf(owner), 'utf8'));
  }

  // The ticket's planning chat link: its .chat file next to the request (ext "chat"), saved as
  // planningChatUrl returns it, or removed with null. Unlike the owner's switch it is allowed while a
  // job of the ticket is live (the job's card shows it); the ticket's active Task file must exist.
  async setPlanningChat(name: string, ticket: string, url: string | null): Promise<{ workspace: string; ticket: string; planning_chat: string | null }> {
    checkNames(name, ticket);
    const link = url === null ? null : planningChatUrl(url);
    const workspace = await resolveWorkspace(name, this.#configDir);
    if (!(await isFile(join(workspace.workCheckout, TASK_DIR, `${ticket}.md`)))) {
      throw new FactoryError('task_not_found', `${TASK_DIR}/${ticket}.md does not exist in workspace "${name}".`);
    }
    if (link === null) {
      await rm(this.#requestPath(name, ticket, 'chat'), { force: true });
    } else {
      await mkdir(dirname(this.#requestPath(name, ticket)), { recursive: true, mode: 0o700 });
      await writeFileAtomic(this.#requestPath(name, ticket, 'chat'), Buffer.from(link, 'utf8'));
    }
    return { workspace: name, ticket, planning_chat: link };
  }

  // Who plans the ticket and its planning chat link, for a job's planner block; names that are
  // not a workspace's and a ticket's read as chatgpt without a link.
  // reads: a build's shared reads, which list the workspace's request folder once: a file it does not list is read as none.
  async planningOf(name: string, ticket: string, reads?: SetupReads): Promise<{ owner: TicketOwner; planning_chat: string | null }> {
    if (!WORKSPACE_NAME_PATTERN.test(name) || !TICKET_PATTERN.test(ticket)) {
      return { owner: 'chatgpt', planning_chat: null };
    }
    const listed = reads === undefined ? undefined : await reads.value(`requests:${name}`, () => readdir(dirname(this.#requestPath(name, ticket))).then((names) => new Set(names), () => new Set<string>()));
    const read = (ext: string): Promise<string | null> => (listed?.has(`${ticket}.${ext}`) === false ? Promise.resolve(null) : this.#readRequest(name, ticket, ext));
    return { owner: ownerOf(await read('owner')), planning_chat: storedChatUrl(await read('chat')) };
  }

  // The workspace of a ticket action, with both names checked; a live job refuses it, and so does
  // a .software-factory or archive folder that is not plain (checkTaskFolders). jobEnded:
  // the ticket has a finished job, read under the lock of the action that retires it.
  async #ticketTarget(name: string, ticket: string): Promise<{ workspace: Workspace; dir: string; jobEnded: boolean }> {
    checkNames(name, ticket);
    const workspace = await resolveWorkspace(name, this.#configDir);
    await checkTaskFolders(workspace.workCheckout, true);
    const job = await this.#jobs.read(name, ticket);
    if (job !== undefined && !TERMINAL_STATES.includes(job.state)) {
      throw new FactoryError('job_active', `The job for ${name}/${ticket} is ${job.state}; abort it first.`);
    }
    return { workspace, dir: join(workspace.workCheckout, TASK_DIR), jobEnded: job !== undefined };
  }

  // A finished job of the ticket leaves the Jobs list before its Task file goes, in the same lock
  // acquisition as the check that found it: its Retired, undefined without one.
  async #retire(scope: ExclusiveScope, name: string, ticket: string, jobEnded: boolean, landingId?: string): Promise<Retired | undefined> {
    return jobEnded ? scope.retireFinished(name, ticket, landingId) : undefined;
  }

  // Moves <ticket>.md (and <ticket>.mr.md) into .software-factory/archive/, replacing an older
  // archived copy, then the ticket's images (the folder <ticket>/, replacing an older archive/<ticket>/);
  // a finished job of the ticket is archived first (retired: its Retired). All under one lock
  // acquisition: check, retire the job, then move the files. A failed retirement moves nothing; a
  // file operation that fails after it leaves the job archived and the files as far as they got.
  // landingId: the automatic landing's own archive (src/execution/auto-land.ts; without it an owned ticket is refused,
  // landing_in_progress), which also finishes one cut off after the Task file moved (its MR text and images).
  archiveTicket(name: string, ticket: string, landingId?: string): Promise<{ workspace: string; ticket: string; path: string; jobArchived: boolean; retired?: Retired }> {
    return this.#exclusive(async (scope) => {
      const target = await this.#ticketTarget(name, ticket);
      // The landing's replay of an archive cut off after its Task file moved: the MR text and the images still active follow it.
      const replay = landingId !== undefined && !(await isFile(join(target.dir, `${ticket}.md`))) && (await isFile(join(target.dir, ARCHIVE_DIR, `${ticket}.md`)));
      if (!replay && !(await isFile(join(target.dir, `${ticket}.md`)))) {
        throw new FactoryError('task_not_found', `${TASK_DIR}/${ticket}.md does not exist in workspace "${name}".`);
      }
      const files: string[] = [];
      for (const file of [`${ticket}.md`, `${ticket}.mr.md`]) {
        if (await isFile(join(target.dir, file))) {
          files.push(file);
        }
      }
      const retired = await this.#retire(scope, name, ticket, target.jobEnded, landingId);
      await mkdir(join(target.dir, ARCHIVE_DIR), { recursive: true, mode: 0o700 });
      for (const file of files) {
        await rename(join(target.dir, file), join(target.dir, ARCHIVE_DIR, file));
      }
      // The older archived images go with the older archived Task file, images or not now; a replay only when it has images to move.
      if (canHaveAttachments(ticket) && (!replay || (await isDirectory(join(target.dir, ticket))))) {
        await rm(join(target.dir, ARCHIVE_DIR, ticket), { recursive: true, force: true });
        if (await isDirectory(join(target.dir, ticket))) {
          await rename(join(target.dir, ticket), join(target.dir, ARCHIVE_DIR, ticket));
        }
      }
      return { workspace: name, ticket, path: `${TASK_DIR}/${ARCHIVE_DIR}/${ticket}.md`, jobArchived: retired !== undefined, ...(retired !== undefined ? { retired } : {}) };
    });
  }

  // Moves an archived Task file (and its MR text) back, then its images; refused when the
  // ticket has a Task file or an images folder.
  restoreTicket(name: string, ticket: string): Promise<{ workspace: string; ticket: string; path: string }> {
    return this.#exclusive(async () => {
      const { dir } = await this.#ticketTarget(name, ticket);
      if (await isFile(join(dir, `${ticket}.md`))) {
        throw new FactoryError('ticket_exists', `${TASK_DIR}/${ticket}.md already exists in workspace "${name}".`);
      }
      if (!(await isFile(join(dir, ARCHIVE_DIR, `${ticket}.md`)))) {
        throw new FactoryError('task_not_found', `${TASK_DIR}/${ARCHIVE_DIR}/${ticket}.md does not exist in workspace "${name}".`);
      }
      const hasImages = canHaveAttachments(ticket);
      if (hasImages && (await exists(join(dir, ticket)))) {
        throw new FactoryError('ticket_exists', `${TASK_DIR}/${ticket}/ already exists in workspace "${name}"; remove it first.`);
      }
      for (const file of [`${ticket}.md`, `${ticket}.mr.md`]) {
        if (await isFile(join(dir, ARCHIVE_DIR, file))) {
          await rename(join(dir, ARCHIVE_DIR, file), join(dir, file));
        }
      }
      if (hasImages && (await isDirectory(join(dir, ARCHIVE_DIR, ticket)))) {
        await rename(join(dir, ARCHIVE_DIR, ticket), join(dir, ticket));
      }
      return { workspace: name, ticket, path: `${TASK_DIR}/${ticket}.md` };
    });
  }

  // Deletes the Task file and the MR text of the ticket, active or archived, its images (<ticket>/
  // and archive/<ticket>/) and the stored request; a finished job of the ticket is archived first
  // (its history stays in the state directory, and so does the ticket's history file, on purpose).
  // The same order and failure behaviour as archiveTicket.
  deleteTicket(name: string, ticket: string): Promise<{ workspace: string; ticket: string; deleted: string[]; jobArchived: boolean }> {
    return this.#exclusive(async (scope) => {
      const target = await this.#ticketTarget(name, ticket);
      const paths = [`${ticket}.md`, `${ticket}.mr.md`, `${ARCHIVE_DIR}/${ticket}.md`, `${ARCHIVE_DIR}/${ticket}.mr.md`];
      const found: string[] = [];
      for (const path of paths) {
        if (await isFile(join(target.dir, path))) {
          found.push(path);
        }
      }
      if (!found.some((path) => path.endsWith(`${ticket}.md`) && !path.endsWith('.mr.md'))) {
        throw new FactoryError('task_not_found', `There is no Task file for ${ticket} in workspace "${name}".`);
      }
      const folders: string[] = [];
      if (canHaveAttachments(ticket)) {
        for (const folder of [ticket, `${ARCHIVE_DIR}/${ticket}`]) {
          if (await isDirectory(join(target.dir, folder))) {
            folders.push(folder);
          }
        }
      }
      const jobArchived = (await this.#retire(scope, name, ticket, target.jobEnded)) !== undefined;
      for (const path of found) {
        await rm(join(target.dir, path));
      }
      for (const folder of folders) {
        await rm(join(target.dir, folder), { recursive: true, force: true });
        found.push(`${folder}/`);
      }
      await Promise.all(['md', 'owner', 'chat'].map((ext) => rm(this.#requestPath(name, ticket, ext), { force: true })));
      return { workspace: name, ticket, deleted: found.map((path) => `${TASK_DIR}/${path}`), jobArchived };
    });
  }

  // The text of a ticket's Task file (archived: its copy in the archive), through the Task file
  // reader: both names checked, a regular file of valid Task content, else a refusal.
  async taskText(name: string, ticket: string, archived = false): Promise<string> {
    checkNames(name, ticket);
    return readTask(await resolveWorkspace(name, this.#configDir), ticket, archived);
  }

  // The planned ticket page's Task file: its text through the Task file reader (as
  // taskText), its sha256 (the version a Save starts from) and its modification time.
  async taskFile(name: string, ticket: string): Promise<{ text: string; sha256: string; mtime: string }> {
    const text = await this.taskText(name, ticket);
    const workspace = await resolveWorkspace(name, this.#configDir);
    const stats = await lstat(join(workspace.workCheckout, TASK_DIR, `${ticket}.md`));
    return { text, sha256: taskSha256(text), mtime: stats.mtime.toISOString() };
  }

  // Save on the planned ticket page: the whole Task file through the Task file writer (its
  // validation, its refusal while a job of the ticket runs), only over the version the page read
  // (sha256; another one is task_changed), recorded as "edited" by you.
  saveTask(name: string, ticket: string, content: string, sha256: string): Promise<WriteTaskResult> {
    return this.#exclusive(async () => {
      checkNames(name, ticket);
      const workspace = await resolveWorkspace(name, this.#configDir);
      return writeTask(workspace, ticket, content, this.#jobs, { expectedSha256: sha256, record: this.#record(name, ticket, 'edited') });
    });
  }

  // Approve plan (sf plan approve, the ticket page): refused as a ticket action (a live job too), then src/plan-approval.ts.
  approvePlan(name: string, ticket: string, expectedSha256?: string, proposalId?: string): Promise<PlanApproval> {
    return this.#exclusive(async () => {
      if (this.#history === undefined) throw new FactoryError('setup_unavailable', 'The ticket history is not available.');
      return approvePlan((await this.#ticketTarget(name, ticket)).workspace, ticket, this.#history, this.#jobs, expectedSha256, proposalId);
    });
  }

  // The title of a ticket's Task file, read from the active file or, when it is not there, from
  // its archived copy; null when there is none to read (a deleted Task file, an
  // unregistered workspace, a folder that is not plain): the card falls back to the branch. Read for every job on
  // every refresh, so only the registry and the file are read (no Git check of the checkout); the
  // title is display text, never a decision. reads: a build's shared reads (the registry and each
  // checkout's folder check once).
  async taskTitle(name: string, ticket: string, reads?: SetupReads): Promise<string | null> {
    try {
      const { workspaces } = await (reads?.registry(this.#configDir) ?? loadRegistry(this.#configDir));
      const entry = WORKSPACE_NAME_PATTERN.test(name) && TICKET_PATTERN.test(ticket) && Object.hasOwn(workspaces, name) ? workspaces[name] : undefined;
      if (entry === undefined) {
        return null;
      }
      const dir = join(entry.read_checkout, TASK_DIR);
      for (const [path, archived] of [[join(dir, `${ticket}.md`), false], [join(dir, ARCHIVE_DIR, `${ticket}.md`), true]] as const) {
        await shared(reads, `title-folders:${entry.read_checkout}:${archived}`, () => checkTaskFolders(entry.read_checkout, archived));
        const info = await lstat(path).catch(() => undefined);
        if (info?.isFile() === true) {
          return info.size > MAX_TASK_BYTES ? null : (await this.display.get(path)).fields?.get('title') || null;
        }
      }
      return null;
    } catch { // none to read (an unregistered workspace, a deleted Task file): the card falls back to the branch
      return null;
    }
  }

  // The archived Task files of every usable workspace, sorted by workspace and ticket, each titled
  // by its front matter, else by its ticket. reads: the build's shared reads, as for tickets.
  async archivedTickets(reads?: SetupReads): Promise<ArchivedRow[]> {
    const rows: ArchivedRow[] = [];
    for (const { name, workspace } of await usableOf(this.#configDir, reads)) {
      const dir = join(workspace.workCheckout, TASK_DIR, ARCHIVE_DIR);
      let names: string[];
      try {
        names = await taskFolderFiles(workspace, true, reads);
      } catch { // no archive directory, or one that is not plain (a link out of the checkout): nothing archived in it
        continue;
      }
      for (const file of names) {
        const ticket = taskFileTicket(file);
        if (ticket === undefined) {
          continue;
        }
        // An archived file over MAX_TASK_BYTES is not parsed by the cache: read whole (with reads, their shared read) for its title.
        const shown = await displayOf(this.display, workspace, ticket, true, reads);
        const text = shown.bytes <= MAX_TASK_BYTES ? undefined : reads === undefined ? await readFile(join(dir, file), 'utf8') : (await reads.taskVersion(workspace, ticket, true)).bytes.toString('utf8');
        const fields = text === undefined ? shown.fields : parseFrontMatter(text);
        rows.push({ workspace: name, ticket, title: fields?.get('title') || ticket });
      }
    }
    return rows;
  }

  // What New ticket and Refresh need of the Setup (src/setup-ticket.ts).
  #ticketDeps(): TicketDeps {
    return { configDir: this.#configDir, jobs: this.#jobs, exclusive: this.#exclusive, withTicket: this.#withTicket, importer: this.#importer, record: (name, ticket, kind) => this.#record(name, ticket, kind),
      writeOwner: (name, ticket, owner) => this.#writeOwner(name, ticket, owner), requestPath: (name, ticket) => this.#requestPath(name, ticket) };
  }

  // New ticket: the planner skeleton or the Jira plan, by the workspace's plan source (src/setup-ticket.ts).
  createTicket(input: TicketInput): Promise<CreatedTicket> {
    return createTicket(this.#ticketDeps(), input);
  }

  // Refresh of a Jira plan (sf plan refresh, the ticket page), over the version expectedSha256 when given.
  refreshPlan(name: string, ticket: string, expectedSha256?: string): Promise<RefreshedPlan> {
    return refreshPlan(this.#ticketDeps(), name, ticket, expectedSha256);
  }
}
