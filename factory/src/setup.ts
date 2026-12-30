// Server-side workspace and ticket actions for the dashboard.
// Use the Execution lock for changes that could race a job start.
import type { Stats } from 'node:fs';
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
import {
  AUTO_LAND_WORKSPACE, autoLandEligible, checkWorkspaceText, type DigestSettings, digestSettings, digestTimesSchema, editedEntry, type HandoffMode, loadRegistry, MAX_DIGEST_TIMES, MAX_LANGUAGE_CHARS, type Registry, resolveWorkspace,
  saveRegistry, verifyCheckout, type Workspace, type WorkspaceColor, type WorkspaceEdit, type WorkspaceEntry, WORKSPACE_NAME_DESCRIPTION, WORKSPACE_NAME_PATTERN,
} from './registry.js';
import { jobDirsByWorkspace, liveJobCount, newTicketFields } from './setup-ticket-keys.js';
import { approvePlan, type PlanApproval } from './plan-approval.js';
import { type IssueImporter, type PlanningSourceState, readPlanningSource } from './planning-source.js';
import { branchMerged, decidingRun, type JobFacts, recordedMerge } from './setup-dependencies.js';
import { FileCache, rowOf, taskDisplay, type WorkspaceRow } from './setup-display.js';
import { displayOf, jobOf, shared, type SetupReads, taskFileTicket, taskFiles, taskFolderFiles, usableOf } from './setup-reads.js';
import { type CreatedTicket, createTicket, type RefreshedPlan, refreshPlan, type TicketDeps } from './setup-ticket.js';
import { ARCHIVE_DIR, checkTaskFolders, landsAfter, MAX_TASK_BYTES, parseFrontMatter, readTask, TASK_DIR, taskSha256, TICKET_DESCRIPTION, TICKET_PATTERN, type TicketRef, writeTask, type WriteTaskResult } from './task-file.js';
import type { TicketHistory } from './ticket-history.js';
import type { PlanningSource } from './workflow-schema.js';

export const MAX_TITLE_CHARS = 200;
export const MAX_REQUEST_BYTES = 64 * 1024;
export { DRAFT_MARKER, DRAFT_NOTE, draftContent, isDraft } from './task-file.js';

export type { WorkspaceRow } from './setup-display.js';

export interface WorkspaceSettings {
  handoff_default: HandoffMode;
  digest: Omit<DigestSettings, 'model'>;
}

export interface AddWorkspaceOptions {
  handoff?: HandoffMode;
  color?: WorkspaceColor;
  description?: string;
  app?: string;
  digest?: { track: boolean; my_work: boolean };
}

export const DEPENDENCY_STATES = ['merged', 'pushed', 'running', 'completed', 'planned', 'missing'] as const;
export type DependencyState = (typeof DEPENDENCY_STATES)[number];

export interface DependencyRow {
  workspace: string;
  ticket: string;
  state: DependencyState;
}

// Cache the Git merge check so dashboard refreshes can reuse it.
export const MERGE_CHECK_TTL_MS = 30_000;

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
  draft: boolean;
  // The original request, stored outside the checkout.
  request: string | null;
  owner: TicketOwner;
  planning_chat: string | null;
  // The finished job's state, or null if no unarchived job record exists.
  job: JobState | null;
  lands_after: DependencyRow[];
  attachments: Attachment[];
  // The workflow that the Task names, null when it names none. Absent when its header is refused.
  workflow?: string | null;
}

export interface ArchivedRow {
  workspace: string;
  ticket: string;
  title: string;
}

export { ARCHIVE_DIR } from './task-file.js';

export interface TicketInput {
  workflow?: string;
  outcome?: string;
  // The Task stays a draft until a later save names its screenshots.
  draft?: boolean;
  workspace: string;
  ticket: string;
  title: string;
  request: string;
  owner?: TicketOwner;
  // The Jira estimate from Fill from the issue, used only for the planner draft.
  jira_points?: { issue: string; raw: number };
  // Omit to use the workspace's planning source.
  planning_source?: PlanningSource;
}

export interface SetupOptions {
  configDir: string;
  jobs: JobStore;
  // Share the job start lock so a start cannot race a registry or ticket change.
  // Retire finished jobs under the same lock as the ticket action.
  exclusive: <T>(work: (scope: ExclusiveScope) => Promise<T>) => Promise<T>;
  now?: () => number;
  history?: TicketHistory;
  // The SF_HANDOFF setting.
  handoffDefault?: HandoffMode;
  // Required for Jira Create and Refresh.
  importer?: IssueImporter;
  // The optional queue lock wraps the Refresh write.
  withTicket?: <T>(workspace: string, ticket: string, work: () => Promise<T>) => Promise<T>;
}

export { branchMerged, type JobFacts, recordedMerge, ticketMerged } from './setup-dependencies.js';

async function isFile(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile();
  } catch { // lstat failed, so the file check fails.
    return false;
  }
}

export function checkNames(name: string, ticket?: string): void {
  if (!WORKSPACE_NAME_PATTERN.test(name)) {
    throw new FactoryError('invalid_name', `workspace name must be ${WORKSPACE_NAME_DESCRIPTION}.`);
  }
  if (ticket !== undefined && !TICKET_PATTERN.test(ticket)) {
    throw new FactoryError('invalid_ticket', `ticket must be ${TICKET_DESCRIPTION}.`);
  }
}

// Keep the ticket visible if listing its attachments fails.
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
  } catch { // lstat failed, so the directory check fails.
    return false;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch { // lstat failed, so treat the path as absent.
    return false;
  }
}

// Only a path that is not there counts as absent. Any other failure is the caller's to refuse.
async function lstatOrMissing(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

export async function defaultBranch(checkout: string): Promise<string> {
  const result = await runGit(checkout, ['symbolic-ref', '--short', '--quiet', 'refs/remotes/origin/HEAD']);
  const ref = result.stdout.toString('utf8').trim();
  const match = /^origin\/(.+)$/.exec(ref);
  return result.code === 0 && match !== null ? match[1]! : 'main';
}

const rowSource = (name: string, configRoot: string): Promise<PlanningSourceState> => readPlanningSource(name, configRoot).catch((error: unknown) => (
  console.error(error), { planning_source: 'planner' as const, planning_problem: 'The workspace\'s workflow could not be read.' }));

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
  readonly #mergeChecks = new Map<string, { at: number; branch: string; merged: boolean }>();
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

  #record(name: string, ticket: string, kind: 'created' | 'edited'): ((sha256: string) => Promise<void>) | undefined {
    const history = this.#history;
    return history === undefined ? undefined : (sha256) => history.append(name, ticket, { kind, by: 'you', sha256 });
  }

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

  async workspaceSettings(): Promise<WorkspaceSettings> {
    const { model: _model, ...digest } = digestSettings(await loadRegistry(this.#configDir));
    return { handoff_default: this.#handoffDefault, digest };
  }

  // Unregistered names also use the default handoff.
  async handoffOf(name: string): Promise<HandoffMode> {
    const { workspaces } = await loadRegistry(this.#configDir);
    const entry = WORKSPACE_NAME_PATTERN.test(name) && Object.hasOwn(workspaces, name) ? workspaces[name] : undefined;
    return entry?.handoff ?? this.#handoffDefault;
  }

  // The path must be the root of a non-bare Git worktree.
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

  editWorkspace(name: string, edit: Omit<WorkspaceEdit, 'read_checkout'> & { path?: string }): Promise<WorkspaceRow> {
    return this.#exclusive(async () => {
      checkNames(name);
      const registry = await loadRegistry(this.#configDir);
      if (!Object.hasOwn(registry.workspaces, name)) {
        throw new FactoryError('workspace_not_found', `workspace "${name}" is not registered.`);
      }
      const entry = registry.workspaces[name]!;
      if (edit.path !== undefined && (!isAbsolute(edit.path) || edit.path.includes('\0'))) {
        throw new FactoryError('workspace_invalid', 'The path must be absolute.');
      }
      checkWorkspaceText(edit.description ?? '', edit.app ?? '');
      if (edit.auto_land === true && !autoLandEligible(name, entry)) {
        throw new FactoryError('workspace_invalid', `Landing on its own is only for the workspace ${AUTO_LAND_WORKSPACE} without product.`);
      }
      if (edit.auto_land === true && edit.handoff !== 'off') {
        throw new FactoryError('workspace_invalid', 'Landing on its own needs "handoff": "off".');
      }
      const current = await realpath(entry.read_checkout).catch(() => entry.read_checkout);
      const real = edit.path === undefined ? current : await verifyCheckout(edit.path, 'path');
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

  // A live job needs its workspace to keep its session and branch.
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

  #taskFiles(withArchived = false, reads?: SetupReads): ReturnType<typeof taskFiles> {
    return taskFiles(this.#configDir, this.#jobs, this.display, withArchived, reads);
  }

  async tickets(reads?: SetupReads): Promise<TicketRow[]> {
    const states = this.#dependencyStates(false, reads);
    const rows: TicketRow[] = [];
    for (const { name, workspace, ticket, fields, draft, workflow, job } of await this.#taskFiles(false, reads)) {
      if (job !== undefined && !TERMINAL_STATES.includes(job.state)) {
        continue;
      }
      rows.push({
        workspace: name, ticket, title: fields.get('title')!, base: fields.get('base')!, draft, request: await this.#readRequest(name, ticket), owner: ownerOf(await this.#readRequest(name, ticket, 'owner')),
        planning_chat: storedChatUrl(await this.#readRequest(name, ticket, 'chat')), job: job?.state ?? null,
        lands_after: await states(landsAfter(fields, name)), attachments: await attachmentsOf(workspace, ticket), ...(workflow === undefined ? {} : { workflow }),
      });
    }
    return rows;
  }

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

  async chains(reads?: SetupReads): Promise<ChainRow[]> {
    return chainRows(await this.#taskFiles(true, reads), this.#dependencyStates(false, reads));
  }

  // Fresh checks reread job and Task records and bypass the cached Git merge result.
  // Save the new Git result for later dashboard refreshes.
  dependencyStates(refs: TicketRef[], { fresh }: { fresh: boolean }, reads?: SetupReads): Promise<DependencyRow[]> {
    return this.#dependencyStates(fresh, fresh ? undefined : reads)(refs);
  }

  deliveryWorkspace(name: string): Promise<Workspace> {
    return resolveWorkspace(name, this.#configDir);
  }

  async lastJobBase(ref: TicketRef): Promise<string | undefined> {
    const current = await this.#jobs.read(ref.workspace, ref.ticket).catch(() => undefined);
    return (await decidingRun(this.#jobs, ref, current)).run?.base;
  }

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

  async #dependencyState(ref: TicketRef, entry: WorkspaceEntry | undefined, fresh: boolean, reads?: SetupReads): Promise<DependencyState> {
    const current = await jobOf(this.#jobs, ref.workspace, ref.ticket, reads).catch(() => undefined);
    if (current !== undefined && !TERMINAL_STATES.includes(current.state)) {
      return 'running';
    }
    const dir = entry === undefined ? undefined : join(entry.read_checkout, TASK_DIR);
    const active = dir !== undefined && (await isFile(join(dir, `${ref.ticket}.md`)));
    const archived = dir !== undefined && !active && (await isFile(join(dir, ARCHIVE_DIR, `${ref.ticket}.md`)));
    const { run, passedCompleted } = await decidingRun(this.#jobs, ref, current, reads);
    if (run?.state === 'pushed') {
      if (await this.#merged(ref, run, entry, fresh)) {
        return 'merged';
      }
      // An archived Task without a merge counts as planned even with a pushed job.
      return archived ? 'planned' : 'pushed';
    }
    return passedCompleted ? 'completed' : active || archived ? 'planned' : 'missing';
  }

  // The landing event and recorded MR state take precedence over local Git refs, in that order.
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

  async #attachmentWorkspace(name: string): Promise<Workspace> {
    checkNames(name);
    return resolveWorkspace(name, this.#configDir);
  }

  // Hold the lock so no job starts between the attachment check and write.
  addAttachment(name: string, ticket: string, data: Uint8Array, file?: string): Promise<Attachment> {
    return this.#exclusive(async () => addAttachment(await this.#attachmentWorkspace(name), ticket, data, this.#jobs, file));
  }

  // Hold the lock across the attachment check and removal.
  removeAttachment(name: string, ticket: string, file: string): Promise<{ name: string }> {
    return this.#exclusive(async () => removeAttachment(await this.#attachmentWorkspace(name), ticket, file, this.#jobs));
  }

  async readAttachment(name: string, ticket: string, file: string): Promise<Attachment & { data: Buffer }> {
    return readAttachment(await this.#attachmentWorkspace(name), ticket, file);
  }

  // The request and its .owner and .chat sidecars live in the state directory.
  #requestPath(name: string, ticket: string, ext = 'md'): string {
    return requestFile(dirname(this.#jobs.root), name, ticket, ext);
  }

  async #readRequest(name: string, ticket: string, ext = 'md'): Promise<string | null> {
    try {
      return await readFile(this.#requestPath(name, ticket, ext), 'utf8');
    } catch { // A missing or unreadable request counts as absent.
      return null;
    }
  }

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

  // A live job can receive a chat link while its active Task file exists. Null removes the link.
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

  // Shared reads list the request folder once and treat unlisted files as absent.
  async planningOf(name: string, ticket: string, reads?: SetupReads): Promise<{ owner: TicketOwner; planning_chat: string | null }> {
    if (!WORKSPACE_NAME_PATTERN.test(name) || !TICKET_PATTERN.test(ticket)) {
      return { owner: 'chatgpt', planning_chat: null };
    }
    const listed = reads === undefined ? undefined : await reads.value(`requests:${name}`, () => readdir(dirname(this.#requestPath(name, ticket))).then((names) => new Set(names), () => new Set<string>()));
    const read = (ext: string): Promise<string | null> => (listed?.has(`${ticket}.${ext}`) === false ? Promise.resolve(null) : this.#readRequest(name, ticket, ext));
    return { owner: ownerOf(await read('owner')), planning_chat: storedChatUrl(await read('chat')) };
  }

  // Call under the Execution lock to keep the job check valid through the ticket action.
  // Check for linked Task folders before any file change.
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

  async #retire(scope: ExclusiveScope, name: string, ticket: string, jobEnded: boolean, landingId?: string): Promise<Retired | undefined> {
    return jobEnded ? scope.retireFinished(name, ticket, landingId) : undefined;
  }

  // Retire the job before moving files. A failed move can leave the job archived.
  // Pass the owning landing's ID to retire its job or resume an interrupted archive.
  archiveTicket(name: string, ticket: string, landingId?: string): Promise<{ workspace: string; ticket: string; path: string; jobArchived: boolean; retired?: Retired }> {
    return this.#exclusive(async (scope) => {
      const target = await this.#ticketTarget(name, ticket);
      // If the Task already moved, finish archiving the MR text and attachments.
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
      // A fresh archive clears old images. A replay preserves images it already moved.
      if (canHaveAttachments(ticket) && (!replay || (await isDirectory(join(target.dir, ticket))))) {
        await rm(join(target.dir, ARCHIVE_DIR, ticket), { recursive: true, force: true });
        if (await isDirectory(join(target.dir, ticket))) {
          await rename(join(target.dir, ticket), join(target.dir, ARCHIVE_DIR, ticket));
        }
      }
      return { workspace: name, ticket, path: `${TASK_DIR}/${ARCHIVE_DIR}/${ticket}.md`, jobArchived: retired !== undefined, ...(retired !== undefined ? { retired } : {}) };
    });
  }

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

  // Use the same retirement order as archiveTicket. Keep the job and ticket histories.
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

  // The dashboard's delete: only a plan that stands in the archive alone. What stands outside the archive
  // stays, the merge request text and the images too. The Task file goes last, so that a delete that
  // failed on the way can be asked for again.
  deleteArchivedTicket(name: string, ticket: string): Promise<{ workspace: string; ticket: string; deleted: string[]; jobArchived: boolean }> {
    return this.#exclusive(async (scope) => {
      checkNames(name, ticket);
      const missing = (): FactoryError => new FactoryError('task_not_found', `${TASK_DIR}/${ARCHIVE_DIR}/${ticket}.md does not exist in workspace "${name}".`);
      // The name of a merge request text is no ticket.
      if (taskFileTicket(`${ticket}.md`) === undefined) {
        throw missing();
      }
      const target = await this.#ticketTarget(name, ticket);
      if ((await lstatOrMissing(join(target.dir, `${ticket}.md`))) !== undefined) {
        throw new FactoryError('ticket_exists', `${TASK_DIR}/${ticket}.md exists in workspace "${name}": only a plan that stands in the archive alone is deleted.`);
      }
      const archive = join(target.dir, ARCHIVE_DIR);
      if ((await lstatOrMissing(join(archive, `${ticket}.md`)))?.isFile() !== true) {
        throw missing();
      }
      const text = (await lstatOrMissing(join(archive, `${ticket}.mr.md`)))?.isFile() === true;
      const images = canHaveAttachments(ticket) && (await lstatOrMissing(join(archive, ticket)))?.isDirectory() === true;
      const jobArchived = (await this.#retire(scope, name, ticket, target.jobEnded)) !== undefined;
      if (images) {
        await rm(join(archive, ticket), { recursive: true, force: true });
      }
      if (text) {
        await rm(join(archive, `${ticket}.mr.md`));
      }
      await Promise.all(['md', 'owner', 'chat'].map((ext) => rm(this.#requestPath(name, ticket, ext), { force: true })));
      await rm(join(archive, `${ticket}.md`));
      const deleted = [`${ticket}.md`, ...(text ? [`${ticket}.mr.md`] : []), ...(images ? [`${ticket}/`] : [])];
      return { workspace: name, ticket, deleted: deleted.map((path) => `${TASK_DIR}/${ARCHIVE_DIR}/${path}`), jobArchived };
    });
  }

  async taskText(name: string, ticket: string, archived = false): Promise<string> {
    checkNames(name, ticket);
    return readTask(await resolveWorkspace(name, this.#configDir), ticket, archived);
  }

  async taskFile(name: string, ticket: string): Promise<{ text: string; sha256: string; mtime: string }> {
    const text = await this.taskText(name, ticket);
    const workspace = await resolveWorkspace(name, this.#configDir);
    const stats = await lstat(join(workspace.workCheckout, TASK_DIR, `${ticket}.md`));
    return { text, sha256: taskSha256(text), mtime: stats.mtime.toISOString() };
  }

  // Pass the SHA-256 of the version the edit started from to prevent overwrites.
  saveTask(name: string, ticket: string, content: string, sha256: string): Promise<WriteTaskResult> {
    return this.#exclusive(async () => {
      checkNames(name, ticket);
      const workspace = await resolveWorkspace(name, this.#configDir);
      return writeTask(workspace, ticket, content, this.#jobs, { expectedSha256: sha256, keepWorkflow: false, record: this.#record(name, ticket, 'edited') });
    });
  }

  approvePlan(name: string, ticket: string, expectedSha256?: string, proposalId?: string): Promise<PlanApproval> {
    return this.#exclusive(async () => {
      if (this.#history === undefined) throw new FactoryError('setup_unavailable', 'The ticket history is not available.');
      return approvePlan((await this.#ticketTarget(name, ticket)).workspace, ticket, this.#history, this.#jobs, expectedSha256, proposalId);
    });
  }

  // Use only for display. Skip Git checkout verification on refresh and return null for no title.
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
    } catch { // A read or folder check failed, so the card falls back to the branch.
      return null;
    }
  }

  async archivedTickets(reads?: SetupReads): Promise<ArchivedRow[]> {
    const rows: ArchivedRow[] = [];
    for (const { name, workspace } of await usableOf(this.#configDir, reads)) {
      let names: string[];
      try {
        names = await taskFolderFiles(workspace, true, reads);
      } catch { // Skip missing, unreadable or linked archive folders.
        continue;
      }
      for (const ticket of names.map(taskFileTicket).filter((each) => each !== undefined)) {
        rows.push(await this.#archivedRow(name, workspace, ticket, reads));
      }
    }
    return rows;
  }

  // The archived plans of one workspace, or of all with null. A workspace that cannot be used has none.
  // An archive that is not there is empty, and one that cannot be read fails the search.
  async searchArchivedTickets(only: string | null): Promise<ArchivedRow[]> {
    const absent = (error: NodeJS.ErrnoException): undefined => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
      return undefined;
    };
    const rows: ArchivedRow[] = [];
    for (const { name, workspace } of await usableOf(this.#configDir)) {
      const names = only === null || only === name ? (await taskFolderFiles(workspace, true).catch(absent)) ?? [] : [];
      for (const ticket of names.map(taskFileTicket).filter((each) => each !== undefined)) {
        // A plan restored or deleted since the folder was listed is not in the archive.
        const row = await this.#archivedRow(name, workspace, ticket).catch(absent);
        if (row !== undefined) {
          rows.push(row);
        }
      }
    }
    return rows;
  }

  // Reads an oversized archived Task in full because the display cache skips parsing it.
  async #archivedRow(name: string, workspace: Workspace, ticket: string, reads?: SetupReads): Promise<ArchivedRow> {
    const shown = await displayOf(this.display, workspace, ticket, true, reads);
    const text = shown.bytes <= MAX_TASK_BYTES ? undefined
      : reads === undefined ? await readFile(join(workspace.workCheckout, TASK_DIR, ARCHIVE_DIR, `${ticket}.md`), 'utf8') : (await reads.taskVersion(workspace, ticket, true)).bytes.toString('utf8');
    const fields = text === undefined ? shown.fields : parseFrontMatter(text);
    return { workspace: name, ticket, title: fields?.get('title') || ticket };
  }

  #ticketDeps(): TicketDeps {
    return { configDir: this.#configDir, jobs: this.#jobs, exclusive: this.#exclusive, withTicket: this.#withTicket, importer: this.#importer, record: (name, ticket, kind) => this.#record(name, ticket, kind),
      writeOwner: (name, ticket, owner) => this.#writeOwner(name, ticket, owner), requestPath: (name, ticket, ext) => this.#requestPath(name, ticket, ext) };
  }

  createTicket(input: TicketInput): Promise<CreatedTicket> {
    return createTicket(this.#ticketDeps(), input);
  }

  // Pass the loaded Task's SHA-256 to reject a refresh from a stale page.
  refreshPlan(name: string, ticket: string, expectedSha256?: string): Promise<RefreshedPlan> {
    return refreshPlan(this.#ticketDeps(), name, ticket, expectedSha256);
  }
}
