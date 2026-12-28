// Read, preview and save workflows/<workspace>.yaml drafts in the settings folder, and change the one
// value in it that names the workspace's default.
// Pin the workflows directory while accessing an overlay to avoid following a swapped symlink.
// Take the shared lock first so shared and workspace saves cannot race each other's validation.
import { createHash } from 'node:crypto';
import { lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import type { Config } from './config.js';
import { projectWorkflowView, type WorkflowViewProjection } from './dashboard-workflow.js';
import { followsShared } from './dashboard-workflow-catalog.js';
import { reachOf, readsShared, workspaceNames } from './dashboard-workflow-choices.js';
import { FactoryError } from './errors.js';
import { withLock } from './pid-lock.js';
import { shownChatGptList } from './planning-skills.js';
import { loadRegistry, resolveWorkspace, WORKSPACE_NAME_PATTERN, type Workspace, type WorkspaceEntry } from './registry.js';
import { skillMembers } from './skills.js';
import { type BuiltWorkflow, loadWorkflow, WorkflowError } from './workflow.js';
import { addWorkflowStep, changeWorkflowBase, changeWorkflowText, insertedStep, removeWorkflowStep, type WorkflowEdit, type WorkflowNewStep, type WorkflowValue, workflowPlaces } from './workflow-edit.js';
import { handlerIn } from './workflow-graph.js';
import { missingBindings } from './workflow-own.js';
import { readersAfter, readersBefore } from './workflow-readers.js';
import { MESSAGE_HANDLER, OWN_COMMAND_HANDLER, OWN_QUESTION_HANDLER, OWN_STEP_HANDLER, type Template } from './workflow-schema.js';
import { validateWorkflowLayers } from './workflow-snapshot.js';
import { CLASSIC, type Diagnostic, diagnostic, hasOwnWorkflow, isOwnFile, openFolder, parseSource, pinnedFolder, readForEdit, readOverlay, settingsLabel, SHARED_BASE, SHARED_FILE, UnsafeEntry } from './workflow-source.js';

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
const ONLY_READERS = 'Change it in the YAML: the form changes and removes only a step that reads by a skill.';
const NO_STEP = 'Change it in the YAML: this message goes out after the merge, so it is no step of the job.';
const SHARED_PREVIEW = 'Set per workspace: the shared settings file cannot set a step\'s preview.';

const refusal = (code: keyof typeof OVERLAY_ERRORS): FactoryError => new FactoryError(code, OVERLAY_ERRORS[code]);
const SHARED_LABEL = settingsLabel(SHARED_FILE);
// Replace errors that echo a shared step's preview key so they do not expose the step name.
const shownMessage = ({ file, path, message }: Diagnostic): string => (file === SHARED_LABEL && path.startsWith('steps.') && message.includes(path) ? SHARED_PREVIEW : message);
// The first fault with its file, line and column.
function locatedMessage({ diagnostics: [first] }: WorkflowError): string {
  if (first === undefined) {
    return INVALID;
  }
  const at = [first.line, first.column].filter((part) => part !== undefined).map((part) => `:${part}`).join('');
  return `${first.file}${at}: ${shownMessage(first)}`;
}
// Prefix errors from the shared file when checking a workspace draft. An error in the workspace's own
// workflow that the draft extends also says its line and column, because it has no place in the draft.
function firstMessage(error: WorkflowError, workspace: string): string {
  const first = error.diagnostics[0];
  if (first === undefined) {
    return INVALID;
  }
  if (isOwnFile(first.file, workspace)) {
    return locatedMessage(error);
  }
  return first.file === SHARED_LABEL && workspace !== SHARED_FILE ? `${first.file}: ${shownMessage(first)}` : shownMessage(first);
}
const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;
export const digest = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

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

export const workflowsPath = (configRoot: string): string => join(configRoot, WORKFLOWS_DIR);

// Make a private folder unless something has its name already. The open that follows judges that.
export async function makeFolder(path: string): Promise<void> {
  await mkdir(path, { mode: 0o700 }).catch((error: unknown) => (errorCode(error) === 'EEXIST' ? undefined : Promise.reject(error)));
}

// Use the open folder's /proc/self/fd path so replacing its name cannot redirect I/O.
// Without create, a missing folder returns undefined. A folder that must not be used throws UnsafeEntry.
export async function inWorkflows<T>(configRoot: string, create: boolean, work: (dir: string) => Promise<T>): Promise<T | undefined> {
  const path = workflowsPath(configRoot);
  if (create) {
    await makeFolder(path);
  }
  const folder = await openFolder(path);
  if (folder === undefined) {
    if (create) {
      throw new Error('The workflows folder was removed while it was opened.');
    }
    return undefined;
  }
  try {
    return await work(pinnedFolder(folder));
  } finally {
    await folder.close();
  }
}

const lockIn = (dir: string, name: string): string => join(dir, `${name}.yaml.lock`);

// Every writer takes the shared lock before a workspace's, so two of them cannot wait for each other.
export const withWorkflowLocks = <T>(dir: string, workspace: string, work: () => Promise<T>): Promise<T> => withLock(lockIn(dir, SHARED_FILE), () => (workspace === SHARED_FILE ? work() : withLock(lockIn(dir, workspace), work)));

const unsafeRefused = (error: unknown): never => {
  throw error instanceof UnsafeEntry ? refusal('overlay_unsafe') : error;
};

async function overlayBytes(dir: string, workspace: string): Promise<Buffer | undefined> {
  const found = await readForEdit(join(dir, `${workspace}.yaml`), MAX_OVERLAY_BYTES);
  if (found === 'too_large') {
    throw refusal('overlay_too_large');
  }
  return found;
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
function decoded(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch { // Invalid UTF-8 gets a fixed refusal to avoid exposing the bytes.
    throw new FactoryError('overlay_invalid', OVERLAY_UNDECODABLE);
  }
}

export async function readWorkflowOverlay(workspace: string, configRoot: string): Promise<OverlaySource> {
  await checkRegistered(workspace, configRoot);
  const found = await inWorkflows(configRoot, false, async (dir) => {
    const own = await overlayBytes(dir, workspace);
    return { own, shared: own === undefined && workspace !== SHARED_FILE && await hasShared(dir) };
  }).catch(unsafeRefused);
  const bytes = found?.own;
  if (bytes === undefined) {
    return { content: null, sha256: null, ...(found?.shared === true ? { starter: SHARED_STARTER } : {}) };
  }
  return { content: decoded(bytes), sha256: digest(bytes) };
}

// The added step names action skill. A draft can bind it to a handler that cannot read the change. Before
// Implement the settings themselves refuse such a binding.
function checkAdded(name: string, { workflow }: BuiltWorkflow, added: string): void {
  if (![...readersBefore(workflow), ...readersAfter(workflow).readers].some(({ step, handler }) => step.id === added && handler === OWN_STEP_HANDLER)) {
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

// Check a workspace's settings. Without content they are what its file says, or what it inherits
// without one.
async function checkSettings(workspace: string, content: string | undefined, service: OverlayService, added?: string): Promise<{ loaded: BuiltWorkflow; entry: WorkspaceEntry }> {
  const resolved = await floorWorkspace(workspace, service.configRoot);
  const { workspaces } = await loadRegistry(service.configRoot);
  if (!Object.hasOwn(workspaces, workspace)) {
    throw refusal('workspace_invalid');
  }
  const entry = workspaces[workspace]!;
  return { loaded: await checkLayers(resolved, entry, content === undefined ? {} : { text: content }, service, added), entry };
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
  const { loaded, entry } = await checkSettings(workspace, content, service, added);
  if (removed !== undefined) {
    checkRemoved(workspace, loaded, removed);
  }
  return projectWorkflowView(workspace, loaded, entry, config, await shownChatGptList(configRoot));
}

// The workflow of a draft, or undefined where the draft does not load. The check of the edited draft says
// what is wrong with one.
async function draftWorkflow(workspace: string, content: string, configRoot: string): Promise<Template | undefined> {
  try {
    return (await (workspace === SHARED_FILE ? loadShared(content, configRoot) : loadWorkflow(workspace, configRoot, undefined, { text: content }, undefined, () => skillMembers()))).workflow;
  } catch (error) {
    if (error instanceof WorkflowError) {
      return undefined;
    }
    throw error;
  }
}

// The steps that stand behind the Implement that an added step names.
async function rowOf(workspace: string, content: string, { after }: WorkflowNewStep, configRoot: string): Promise<string[]> {
  const workflow = after === undefined ? undefined : await draftWorkflow(workspace, content, configRoot);
  const { implement, readers } = workflow === undefined ? { readers: [] } : readersAfter(workflow);
  return implement === after ? readers.map(({ step }) => step.id) : [];
}

async function editedDraft(workspace: string, content: string, { change, add, remove }: OverlayEdit, configRoot: string): Promise<WorkflowEdit | undefined> {
  return change !== undefined ? changeWorkflowText(content, change.at, change.value)
    : add !== undefined ? addWorkflowStep(content, add, await rowOf(workspace, content, add, configRoot)) : remove !== undefined ? removeWorkflowStep(content, remove) : undefined;
}

// Refuse a change, a reset or a removal of a command or a question beside Implement. The step is looked
// up in the draft before the edit: a removal takes it out, and a value that its kind does not take would
// be refused by another check. Where that draft does not load, the edited one says it, and for a removed
// step its entry together with the bindings that such an entry brings. For a change this comes before the
// check of the edited draft, for the reason above, and for a removal after it: what the workflow without
// the step breaks is said first.
async function checkKind(workspace: string, before: string, edited: string, { change, remove }: OverlayEdit, configRoot: string): Promise<void> {
  const [part, named] = change?.at.split('.') ?? [];
  const id = part === 'steps' ? named : remove;
  if (id === undefined) {
    return;
  }
  const workflow = await draftWorkflow(workspace, before, configRoot) ?? await draftWorkflow(workspace, edited, configRoot);
  const entry = insertedStep(before, id);
  const row = workflow === undefined ? [] : [...readersBefore(workflow), ...readersAfter(workflow).readers];
  const action = row.find(({ step }) => step.id === id)?.step.action ?? entry?.action;
  if (workflow === undefined || action === undefined) {
    return;
  }
  const { bindings } = workflow;
  const handler = handlerIn({ ...missingBindings(bindings, action).actions, ...bindings.actions }, action);
  if (handler !== OWN_COMMAND_HANDLER && handler !== OWN_QUESTION_HANDLER) {
    return;
  }
  // A new value of a step of a file below stands only in the edited text, and a former one only before.
  const text = change === undefined || change.value === null ? before : edited;
  const path = entry === undefined ? ['steps', id] : [entry.list, entry.index];
  throw new WorkflowError([diagnostic({ source: parseSource(settingsLabel(workspace), text), path }, ONLY_READERS)]);
}

// Preview writes nothing. Workspace Preview checks the draft in place of its saved overlay.
// Shared Preview reads workspace overlays and may read saved shared settings for comparison.
export async function previewWorkflowOverlay(workspace: string, content: string, service: OverlayService, edit: OverlayEdit = {}): Promise<OverlayPreview> {
  await checkRegistered(workspace, service.configRoot);
  checkSize(content);
  const edited = await editedDraft(workspace, content, edit, service.configRoot);
  const next = edited ?? { content };
  if ('refused' in next) {
    return { valid: false, diagnostic: { code: 'overlay_invalid', message: next.refused } };
  }
  checkSize(next.content);
  const made = { added: edit.add?.id, removed: edit.remove === undefined ? undefined : insertedStep(content, edit.remove)?.action };
  try {
    if (edit.change !== undefined) {
      await checkKind(workspace, content, next.content, edit, service.configRoot);
    }
    const projection = await checkDraft(workspace, next.content, service, made);
    if (edit.remove !== undefined) {
      await checkKind(workspace, content, next.content, edit, service.configRoot);
    }
    return { valid: true, projection, places: workflowPlaces(next.content), ...(edited === undefined ? {} : { content: next.content }) };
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
  const saved = await inWorkflows(service.configRoot, true, (dir) => withWorkflowLocks(dir, workspace, async () => {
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
  })).catch(unsafeRefused);
  return saved!;
}

// id: a workflow of the list, for which the save decides what extends has to say. extends: that value
// itself, which Undo brings back as it was.
export type WorkflowDefaultChoice = { id: string } | { extends: string };
// id is the one that a Task selects the default by. previous_extends is what extends said before, or
// what the workspace followed without a file.
export type WorkflowDefaultSaved = { id: string; sha256: string; previous_extends: string };

// Whether the file is still the one with this digest, or still absent for null. One that has become
// too large, may not be read or is no file to edit is another one.
async function isUnchanged(dir: string, workspace: string, sha256: string | null): Promise<boolean> {
  try {
    const found = await readForEdit(join(dir, `${workspace}.yaml`), MAX_OVERLAY_BYTES);
    return found !== 'too_large' && (found === undefined ? null : digest(found)) === sha256;
  } catch (error) {
    if (error instanceof UnsafeEntry || errorCode(error) === 'EACCES') {
      return false;
    }
    throw error;
  }
}

// Change only what a workspace's settings extend, or make the settings file with nothing else in it.
// The settings have to pass their check before the change and after it. A person's editor takes no
// lock, so the file is compared once more right before it is replaced.
export async function setWorkflowDefault(workspace: string, choice: WorkflowDefaultChoice, sha256: string | null, service: OverlayService): Promise<WorkflowDefaultSaved> {
  const { configRoot } = service;
  if (workspace === SHARED_FILE) {
    throw refusal('workspace_invalid');
  }
  await checkRegistered(workspace, configRoot);
  const saved = await inWorkflows(configRoot, true, (dir) => withWorkflowLocks(dir, workspace, async () => {
    const current = await overlayBytes(dir, workspace);
    if ((current === undefined ? null : digest(current)) !== sha256) {
      throw refusal('overlay_changed');
    }
    const text = current === undefined ? undefined : decoded(current);
    const { loaded: before } = await checkSettings(workspace, text, service);
    const base = 'extends' in choice ? choice.extends
      : await followsShared(configRoot, choice.id, await hasOwnWorkflow(configRoot, workspace, choice.id)) ? SHARED_BASE : choice.id;
    const edited = changeWorkflowBase(text ?? STARTER, base);
    if ('refused' in edited) {
      throw new WorkflowError([{ file: settingsLabel(workspace), line: edited.line, path: 'extends', message: edited.refused }]);
    }
    const bytes = checkSize(edited.content);
    const { loaded } = await checkSettings(workspace, edited.content, service);
    if (!await isUnchanged(dir, workspace, sha256)) {
      throw refusal('overlay_changed');
    }
    await writeFileAtomic(join(dir, `${workspace}.yaml`), bytes, 0o600);
    return { id: loaded.id, sha256: digest(bytes), previous_extends: text !== undefined ? edited.previous : before.shared === undefined ? CLASSIC : SHARED_BASE };
  })).catch((error: unknown) => {
    throw error instanceof WorkflowError ? new FactoryError('overlay_invalid', locatedMessage(error)) : error;
  }).catch(unsafeRefused);
  return saved!;
}
