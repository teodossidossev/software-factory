// Read, preview and save workflows/<workspace>.yaml drafts in the settings folder.
// Pin the workflows directory while accessing an overlay to avoid following a swapped symlink.
// Take the shared lock first so shared and workspace saves cannot race each other's validation.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { type FileHandle, lstat, mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import type { Config } from './config.js';
import { projectWorkflowView, type WorkflowViewProjection } from './dashboard-workflow.js';
import { reachOf, readsShared, workspaceNames } from './dashboard-workflow-choices.js';
import { FactoryError } from './errors.js';
import { withLock } from './pid-lock.js';
import { shownChatGptList } from './planning-skills.js';
import { loadRegistry, resolveWorkspace, WORKSPACE_NAME_PATTERN, type Workspace, type WorkspaceEntry } from './registry.js';
import { skillMembers } from './skills.js';
import { type BuiltWorkflow, loadWorkflow, WorkflowError } from './workflow.js';
import { addWorkflowStep, changeWorkflowText, insertedAction, removeWorkflowStep, type WorkflowEdit, type WorkflowNewStep, type WorkflowValue, workflowPlaces } from './workflow-edit.js';
import { handlerIn, ownStep } from './workflow-graph.js';
import { MESSAGE_HANDLER } from './workflow-schema.js';
import { validateWorkflowLayers } from './workflow-snapshot.js';
import { isOwnFile, readOverlay, settingsLabel, SHARED_BASE, SHARED_FILE } from './workflow-source.js';

// The limit is in UTF-8 bytes.
export const MAX_OVERLAY_BYTES = 65_536;
const WORKFLOWS_DIR = 'workflows';
const SHARED_STARTER = `schema_version: 1\nextends: ${SHARED_BASE}\n`;
const STARTER = 'schema_version: 1\nextends: classic\n';

export interface OverlayService {
  config: Config;
  configRoot: string;
}

// The digest is lowercase hex. Null content and digest mean the overlay file is absent.
export type OverlaySource = { content: string | null; sha256: string | null; starter?: string };
// A null check means Preview threw while opening the overlay.
// When the overlay is missing, opening it always supplies starter text and checks that text.
export type OpenedOverlay = OverlaySource & { check: OverlayPreview | null };
// Coordinates are one-based and point into the draft.
export type OverlayDiagnostic = { code: 'overlay_invalid'; message: string; line?: number; column?: number };
// A null value removes the override.
export type OverlayChange = { at: string; value: WorkflowValue | null };
// Supply at most one edit.
export type OverlayEdit = { change?: OverlayChange | undefined; add?: WorkflowNewStep | undefined; remove?: string | undefined };
// Preview returns content only when it applied an edit.
export type OverlayPreview = { valid: true; projection: WorkflowViewProjection; places: Array<string | null>; content?: string } | { valid: false; diagnostic: OverlayDiagnostic };
export type OverlaySaved = { sha256: string; projection: WorkflowViewProjection };

export const OVERLAY_ERRORS = {
  workspace_invalid: 'The workspace is not a registered workspace.',
  overlay_too_large: `The workflow file must be at most ${MAX_OVERLAY_BYTES} bytes.`,
  overlay_unsafe: 'The workflow file or its folder is a symbolic link, not a regular file or folder, or linked more than once.',
  overlay_changed: 'The workflow file changed since it was read: Reload it.',
} as const;
export const OVERLAY_UNDECODABLE = 'The workflow file is not valid UTF-8.';
const INVALID = 'The workflow does not pass its checks.';
const OTHER_ACTION = 'A step with the action skill would not read the change here: the settings bind that action to something else (bindings.actions.skill).';
const NO_STEP = 'Change it in the YAML: this message goes out after the merge, so it is no step of the job.';
const SHARED_PREVIEW = 'Set per workspace: the shared settings file cannot set a step\'s preview.';

const refusal = (code: keyof typeof OVERLAY_ERRORS): FactoryError => new FactoryError(code, OVERLAY_ERRORS[code]);
const SHARED_LABEL = settingsLabel(SHARED_FILE);
// Replace errors that echo a shared step's preview key so they do not expose the step name.
// Prefix errors from the shared file when checking a workspace draft. An error in the workspace's own
// workflow that the draft extends also says its line and column, because it has no place in the draft.
function firstMessage(error: WorkflowError, workspace: string): string {
  const first = error.diagnostics[0];
  if (first === undefined) {
    return INVALID;
  }
  if (isOwnFile(first.file, workspace)) {
    return `${first.file}${first.line === undefined ? '' : `:${first.line}:${first.column}`}: ${first.message}`;
  }
  if (first.file !== SHARED_LABEL) {
    return first.message;
  }
  const message = first.path.startsWith('steps.') && first.message.includes(first.path) ? SHARED_PREVIEW : first.message;
  return workspace === SHARED_FILE ? message : `${first.file}: ${message}`;
}
const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;
const digest = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

// The shared editor requires at least one registered workspace with a valid name.
async function checkRegistered(workspace: string, configRoot: string): Promise<void> {
  const all = workspace === SHARED_FILE;
  if (!all && !WORKSPACE_NAME_PATTERN.test(workspace)) {
    throw refusal('workspace_invalid');
  }
  const { workspaces } = await loadRegistry(configRoot);
  if (!(all ? workspaceNames(workspaces).length > 0 : Object.hasOwn(workspaces, workspace))) {
    throw refusal('workspace_invalid');
  }
}

// Map a missing registration or invalid checkout to workspace_invalid.
async function floorWorkspace(workspace: string, configRoot: string): Promise<Workspace> {
  try {
    return await resolveWorkspace(workspace, configRoot);
  } catch (error) {
    if (error instanceof FactoryError && (error.code === 'workspace_not_found' || error.code === 'workspace_invalid')) {
      throw refusal('workspace_invalid');
    }
    throw error;
  }
}

function checkSize(content: string): Buffer {
  const bytes = Buffer.from(content, 'utf8');
  if (bytes.length > MAX_OVERLAY_BYTES) {
    throw refusal('overlay_too_large');
  }
  return bytes;
}

// Use the open folder's /proc/self/fd path so replacing its name cannot redirect I/O.
// Without create, a missing folder returns undefined.
async function inWorkflows<T>(configRoot: string, create: boolean, work: (dir: string) => Promise<T>): Promise<T | undefined> {
  const path = join(configRoot, WORKFLOWS_DIR);
  if (create) {
    await mkdir(path, { mode: 0o700 }).catch((error: unknown) => (errorCode(error) === 'EEXIST' ? undefined : Promise.reject(error)));
  }
  let folder: FileHandle;
  try {
    folder = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' && !create) {
      return undefined;
    }
    throw code === 'ELOOP' || code === 'ENOTDIR' ? refusal('overlay_unsafe') : error;
  }
  try {
    return await work(`/proc/self/fd/${folder.fd}`);
  } finally {
    await folder.close();
  }
}

// Reject symlinks and hard links. Open without blocking so a FIFO cannot hang the read.
async function overlayBytes(dir: string, workspace: string): Promise<Buffer | undefined> {
  let handle: FileHandle;
  try {
    handle = await open(join(dir, `${workspace}.yaml`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') {
      return undefined;
    }
    // Opening a symlink can give ELOOP. Opening a socket can give ENXIO.
    throw code === 'ELOOP' || code === 'ENXIO' ? refusal('overlay_unsafe') : error;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.nlink > 1) {
      throw refusal('overlay_unsafe');
    }
    if (stats.size > MAX_OVERLAY_BYTES) {
      throw refusal('overlay_too_large');
    }
    // Read one byte past the limit in case the file grew beyond it after stat.
    const buffer = Buffer.alloc(MAX_OVERLAY_BYTES + 1);
    let length = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      length += bytesRead;
      if (bytesRead === 0 || length === buffer.length) {
        break;
      }
    }
    if (length > MAX_OVERLAY_BYTES) {
      throw refusal('overlay_too_large');
    }
    return buffer.subarray(0, length);
  } finally {
    await handle.close();
  }
}

// Test for an entry without following it. A dangling symlink also counts.
async function hasShared(dir: string): Promise<boolean> {
  try {
    await lstat(join(dir, `${SHARED_FILE}.yaml`));
    return true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

// Decode strictly and keep the BOM so the editor preserves the source bytes.
export async function readWorkflowOverlay(workspace: string, configRoot: string): Promise<OverlaySource> {
  await checkRegistered(workspace, configRoot);
  const found = await inWorkflows(configRoot, false, async (dir) => {
    const own = await overlayBytes(dir, workspace);
    return { own, shared: own === undefined && workspace !== SHARED_FILE && await hasShared(dir) };
  });
  const bytes = found?.own;
  if (bytes === undefined) {
    return { content: null, sha256: null, ...(found?.shared === true ? { starter: SHARED_STARTER } : {}) };
  }
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch { // Invalid UTF-8 gets a fixed refusal to avoid exposing the bytes.
    throw new FactoryError('overlay_invalid', OVERLAY_UNDECODABLE);
  }
  return { content, sha256: digest(bytes) };
}

// The added step names action skill. A draft can bind it to a handler that cannot read the change.
function checkAdded(name: string, { workflow }: BuiltWorkflow, added: string): void {
  if (ownStep(workflow)?.step.id !== added) {
    throw new WorkflowError([{ file: settingsLabel(name), path: 'bindings.actions.skill', message: OTHER_ACTION }]);
  }
}

// Resolve the removed action in the edited workflow. A post-merge message needs a YAML edit.
function checkRemoved(name: string, { workflow }: BuiltWorkflow, removed: string): void {
  if (handlerIn(workflow.bindings.actions, removed) === MESSAGE_HANDLER) {
    throw new WorkflowError([{ file: settingsLabel(name), path: 'insert_after', message: NO_STEP }]);
  }
}

// Check the added step's action binding first so an order error cannot hide a bad binding.
async function checkLayers(resolved: Workspace, entry: WorkspaceEntry, supplied: { text?: string; shared?: string }, { config, configRoot }: OverlayService, added?: string): Promise<BuiltWorkflow> {
  const caps = { rounds: entry.plan_revision?.rounds };
  const members = (): ReturnType<typeof skillMembers> => skillMembers();
  if (added !== undefined) {
    checkAdded(resolved.name, await loadWorkflow(resolved.name, configRoot, undefined, supplied, caps, members), added);
  }
  return (await validateWorkflowLayers(resolved, config, '', undefined, { configRoot, overlay: supplied, caps, members })).loaded;
}

const loadShared = (shared: string, configRoot: string): Promise<BuiltWorkflow> => loadWorkflow(undefined, configRoot, undefined, { shared }, undefined, () => skillMembers());

// If the saved shared file is missing or invalid, use the draft's template for the comparison.
async function savedShared(template: string, configRoot: string): Promise<string> {
  try {
    const text = await readOverlay(configRoot, SHARED_FILE);
    if (text !== undefined) {
      await loadShared(text, configRoot);
      return text;
    }
  } catch (error) {
    if (!(error instanceof WorkflowError)) {
      throw error;
    }
  }
  return `schema_version: 1\nextends: ${template}\n`;
}

const refusedBy = (check: Promise<unknown>): Promise<WorkflowError | undefined> => check.then(() => undefined, (error: unknown) => (error instanceof WorkflowError ? error : Promise.reject(error)));

// Refuse the shared draft at the first workspace that fails with it but passes with saved settings.
async function checkReaders(content: string, template: string, service: OverlayService, added?: string): Promise<void> {
  const { configRoot } = service;
  const { workspaces } = await loadRegistry(configRoot);
  let saved: Promise<string> | undefined;
  for (const name of workspaceNames(workspaces)) {
    // A missing overlay inherits shared settings. An unreadable one does not enter this check.
    const resolved = await readsShared(configRoot, name) !== true ? undefined : await floorWorkspace(name, configRoot).catch((error: unknown) => {
      if (error instanceof FactoryError && error.code === 'workspace_invalid') {
        return undefined;
      }
      throw error;
    });
    if (resolved === undefined) {
      continue;
    }
    const entry = workspaces[name]!;
    const broken = await refusedBy(checkLayers(resolved, entry, { shared: content }, service, added));
    if (broken === undefined || await refusedBy(checkLayers(resolved, entry, { shared: await (saved ??= savedShared(template, configRoot)) }, service)) !== undefined) {
      continue;
    }
    const first = broken.diagnostics[0];
    const inDraft = first?.file === SHARED_LABEL;
    const where = first === undefined || inDraft ? '' : ` (${first.file}${first.line === undefined ? '' : `, line ${first.line}`})`;
    throw new WorkflowError([{
      file: SHARED_LABEL, path: '(root)', message: `${name} would not pass its checks${where}: ${first?.message ?? INVALID}`,
      ...(inDraft && first.line !== undefined && first.column !== undefined ? { line: first.line, column: first.column } : {}),
    }]);
  }
}

async function checkDraft(workspace: string, content: string, service: OverlayService, { added, removed }: { added?: string | undefined; removed?: string | undefined } = {}): Promise<WorkflowViewProjection> {
  const { config, configRoot } = service;
  if (workspace === SHARED_FILE) {
    const loaded = await loadShared(content, configRoot);
    if (added !== undefined) {
      checkAdded(workspace, loaded, added);
    }
    if (removed !== undefined) {
      checkRemoved(workspace, loaded, removed);
    }
    await checkReaders(content, loaded.workflow.id, service, added);
    const projection = projectWorkflowView(workspace, loaded, undefined, config);
    // Compute reach for the draft's choices, including steps that exist only in the draft.
    return { ...projection, reach: await reachOf(projection, workspaceNames((await loadRegistry(configRoot)).workspaces), configRoot) };
  }
  const resolved = await floorWorkspace(workspace, configRoot);
  const { workspaces } = await loadRegistry(configRoot);
  if (!Object.hasOwn(workspaces, workspace)) {
    throw refusal('workspace_invalid');
  }
  const entry = workspaces[workspace]!;
  const loaded = await checkLayers(resolved, entry, { text: content }, service, added);
  if (removed !== undefined) {
    checkRemoved(workspace, loaded, removed);
  }
  return projectWorkflowView(workspace, loaded, entry, config, await shownChatGptList(configRoot));
}

const editedDraft = (content: string, { change, add, remove }: OverlayEdit): WorkflowEdit | undefined => (change !== undefined ? changeWorkflowText(content, change.at, change.value)
  : add !== undefined ? addWorkflowStep(content, add) : remove !== undefined ? removeWorkflowStep(content, remove) : undefined);

// Preview writes nothing. Workspace Preview checks the draft in place of its saved overlay.
// Shared Preview reads workspace overlays and may read saved shared settings for comparison.
export async function previewWorkflowOverlay(workspace: string, content: string, service: OverlayService, edit: OverlayEdit = {}): Promise<OverlayPreview> {
  await checkRegistered(workspace, service.configRoot);
  checkSize(content);
  const edited = editedDraft(content, edit);
  const next = edited ?? { content };
  if ('refused' in next) {
    return { valid: false, diagnostic: { code: 'overlay_invalid', message: next.refused } };
  }
  checkSize(next.content);
  const made = { added: edit.add?.id, removed: edit.remove === undefined ? undefined : insertedAction(content, edit.remove) };
  try {
    return { valid: true, projection: await checkDraft(workspace, next.content, service, made), places: workflowPlaces(next.content), ...(edited === undefined ? {} : { content: next.content }) };
  } catch (error) {
    if (!(error instanceof WorkflowError)) {
      throw error;
    }
    const first = error.diagnostics[0];
    const inDraft = first !== undefined && first.file === settingsLabel(workspace) && first.line !== undefined && first.column !== undefined;
    return {
      valid: false,
      diagnostic: { code: 'overlay_invalid', message: firstMessage(error, workspace), ...(inDraft ? { line: first.line!, column: first.column! } : {}) },
    };
  }
}

// Read errors propagate. If Preview throws, return a null check so the page can ask for its error.
export async function openWorkflowOverlay(workspace: string, service: OverlayService): Promise<OpenedOverlay> {
  const found = await readWorkflowOverlay(workspace, service.configRoot);
  const source = found.content === null ? { ...found, starter: found.starter ?? STARTER } : found;
  let check: OverlayPreview | null;
  try {
    check = await previewWorkflowOverlay(workspace, source.content ?? source.starter!, service);
  } catch { // A checkout or skill read can fail. The page asks Preview for the error.
    check = null;
  }
  return { ...source, check };
}

// Pass the digest from the read, or null if the file was missing.
// Compare under the shared lock and, for workspace saves, the workspace lock too.
// Atomic replacement leaves the previous file intact until rename.
export async function saveWorkflowOverlay(workspace: string, content: string, sha256: string | null, service: OverlayService): Promise<OverlaySaved> {
  await checkRegistered(workspace, service.configRoot);
  const bytes = checkSize(content);
  const lockIn = (dir: string, name: string): string => join(dir, `${name}.yaml.lock`);
  const locked = <T>(dir: string, work: () => Promise<T>): Promise<T> => (workspace === SHARED_FILE ? withLock(lockIn(dir, SHARED_FILE), work)
    : withLock(lockIn(dir, SHARED_FILE), () => withLock(lockIn(dir, workspace), work)));
  const saved = await inWorkflows(service.configRoot, true, (dir) => locked(dir, async () => {
    const current = await overlayBytes(dir, workspace);
    if ((current === undefined ? null : digest(current)) !== sha256) {
      throw refusal('overlay_changed');
    }
    let projection: WorkflowViewProjection;
    try {
      projection = await checkDraft(workspace, content, service);
    } catch (error) {
      if (error instanceof WorkflowError) {
        throw new FactoryError('overlay_invalid', firstMessage(error, workspace));
      }
      throw error;
    }
    await writeFileAtomic(join(dir, `${workspace}.yaml`), bytes, 0o600);
    return { sha256: digest(bytes), projection };
  }));
  return saved!;
}
