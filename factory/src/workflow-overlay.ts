// The dashboard's workflow editor's storage (src/dashboard-workflow-editor.ts): a registered
// workspace's overlay, workflows/<workspace>.yaml in the settings folder, read as its exact UTF-8
// text, a draft checked without writing anything (Preview), and a draft written over the version
// read (Save). Each call first checks the name (WORKSPACE_NAME_PATTERN) and that the registry has it
// as its own key; anything else is the fixed workspace_invalid. A source of more than
// MAX_OVERLAY_BYTES is overlay_too_large.
//
// The read and Save reach the file only through the workflows folder opened without following a
// link (/proc/self/fd/<fd>, as src/prototypes.ts reaches a prototype): a folder that is a link or
// no folder, and a file that is a link, no regular file or linked more than once, are
// overlay_unsafe; the file is opened without following a link or blocking on a FIFO, and read up
// to one byte past the bound. (A job's claim reads the overlay through src/workflow.ts readOverlay,
// which keeps taking a hard-linked file.)
//
// Preview and Save check the draft as a job's claim would (src/workflow-snapshot.ts
// validateWorkflowLayers: every layer settled under the service's Config, an empty Task without a
// review key, for the workspace's engine (readWorkspaceEngine: on the workflow engine a draft that leaves
// the review round without a reviewer is refused, and so is one whose steps stand where no job can go on,
// src/workflow-order.ts), the quality floor at each layer, the registry's commands for the floor's facts), with
// the plan revision's cap checked against the registered entry (loadWorkflow's caps) and each
// layer's skills against the installed ones (its members), and answer the declared effective
// workflow's projection (src/dashboard-workflow.ts projectWorkflowView, with the workspace's registry
// entry, the service's Config and the shared settings file's list for ChatGPT), the one the Workflow page reads. Preview reads no file of the workspace's; a draft that extends the shared
// settings file (workflows/_shared.yaml) is checked over that file as it is.
// A refused draft is overlay_invalid with the first diagnostic's message only (Preview adds its
// one-based line and column when they point into the overlay itself; a problem in the shared file
// names that file before the message); never a supplied value.
//
// The answer of a draft that passes has the place each of its lines belongs to (places:
// src/workflow-edit.ts workflowPlaces). openWorkflowOverlay reads the file and answers Preview's check
// of it along with it, or without a file the text to start from and that text's check.
//
// Save makes the workflows folder (0700) when it is missing and, under the folder's lock file
// <workspace>.yaml.lock, reads the file's bytes again, compares their SHA-256 with the digest the
// page read (null: no file; a file created, changed or removed since is overlay_changed), checks
// the draft and writes its exact UTF-8 bytes whole (mode 0600, a temporary file renamed over the
// overlay). Any failure before the rename leaves the previous file as it was.
//
// The name SHARED_FILE, while a workspace is registered, is the settings all workspaces share
// (workflows/_shared.yaml): read, checked and saved the same way, but its draft is checked alone over
// its template first and then under each registered workspace that reads it, in the order of the
// page's list, by the check of that workspace's own Save. The first workspace that the draft breaks
// refuses it by its name; one that has a fault anyway, by the same check over the saved shared file,
// and one whose checkout is gone do not (checkReaders). So its Preview reads the workspaces' files and
// the saved shared one; a problem in the draft is told without the file's name before it, one in
// a workspace's file names that file. The projection of a draft that passes has no registry entry, and
// ChatGPT's list is the draft's own; it also says who gets the draft's values (reach:
// src/dashboard-workflow-choices.ts reachOf), by the workspaces' files as they are then. A Save of it
// holds its lock while it checks and writes; a workspace's Save takes that lock before its own, so the later of two Saves is checked over
// what the earlier one wrote.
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
import { addWorkflowStep, changeWorkflowText, insertedAs, removeWorkflowStep, type WorkflowEdit, type WorkflowNewStep, type WorkflowValue, workflowPlaces } from './workflow-edit.js';
import { handlerIn, ownStep, place } from './workflow-graph.js';
import { insertPlace } from './workflow-places.js';
import { MESSAGE_HANDLER } from './workflow-schema.js';
import { validateWorkflowLayers } from './workflow-snapshot.js';
import { readOverlay, settingsLabel, SHARED_BASE, SHARED_FILE } from './workflow-source.js';
import { readWorkspaceEngine } from './workspace-engine.js';

// The largest overlay source the editor reads, checks or writes, in UTF-8 bytes.
export const MAX_OVERLAY_BYTES = 65_536;
const WORKFLOWS_DIR = 'workflows';
// The text a workspace without a file of its own starts from beside a shared settings file.
const SHARED_STARTER = `schema_version: 1\nextends: ${SHARED_BASE}\n`;
// The one it starts from without a shared settings file, and the shared settings file itself.
const STARTER = 'schema_version: 1\nextends: classic\n';

// The service's settings Preview and Save check a draft with, and the settings folder.
export interface OverlayService {
  config: Config;
  configRoot: string;
}

// The overlay as it is read: its text and the lowercase SHA-256 of its bytes, both null when there is
// none; then starter, the text to start from, when there is a shared settings file.
export type OverlaySource = { content: string | null; sha256: string | null; starter?: string };
// The overlay as the page opens it: starter whenever there is no file, and the check of the text or
// of the starter; null after an error that is no refusal of the workflow.
export type OpenedOverlay = OverlaySource & { check: OverlayPreview | null };
// A refused draft: the first problem's message, and where it is in the draft when it is there.
export type OverlayDiagnostic = { code: 'overlay_invalid'; message: string; line?: number; column?: number };
// One value to change in a draft: its place (src/workflow-edit.ts WORKFLOW_VALUE_PATTERN) and its new
// value, null to give it back.
export type OverlayChange = { at: string; value: WorkflowValue | null };
// What a draft is changed by before its check, one of the three at most: a value, a step to add, by which
// Claude reads the change (checkAdded), or the ID of a step that the draft adds to the job, to remove
// (checkRemoved).
export type OverlayEdit = { change?: OverlayChange | undefined; add?: WorkflowNewStep | undefined; remove?: string | undefined };
type RemovedStep = ReturnType<typeof insertedAs>;
// places: the place of each line of the text checked; content: that text, for a draft sent with an
// edit.
export type OverlayPreview = { valid: true; projection: WorkflowViewProjection; places: Array<string | null>; content?: string } | { valid: false; diagnostic: OverlayDiagnostic };
export type OverlaySaved = { sha256: string; projection: WorkflowViewProjection };

// The editor's refusals, each with its fixed message.
export const OVERLAY_ERRORS = {
  workspace_invalid: 'The workspace is not a registered workspace.',
  overlay_too_large: `The workflow file must be at most ${MAX_OVERLAY_BYTES} bytes.`,
  overlay_unsafe: 'The workflow file or its folder is a symbolic link, not a regular file or folder, or linked more than once.',
  overlay_changed: 'The workflow file changed since it was read: Reload it.',
} as const;
// overlay_invalid's message for an overlay whose bytes are not UTF-8.
export const OVERLAY_UNDECODABLE = 'The workflow file is not valid UTF-8.';
const INVALID = 'The workflow does not pass its checks.';
const OTHER_ACTION = 'A step with the action skill would not read the change here: the settings bind that action to something else (bindings.actions.skill).';
// Why an entry of insert_after is not removed as a step of the job, by where it stands instead (checkRemoved).
const NO_STEP = {
  landing: 'Change it in the YAML: this message goes out after the merge, so it is no step of the job.',
  planning: 'Change it in the YAML: this step reads the plan with the plan check, so it is no step of the job.',
} as const;
const SHARED_PREVIEW = 'Set per workspace: the shared settings file cannot set a step\'s preview.';

const refusal = (code: keyof typeof OVERLAY_ERRORS): FactoryError => new FactoryError(code, OVERLAY_ERRORS[code]);
const SHARED_LABEL = settingsLabel(SHARED_FILE);
// A refused workflow's first problem, by its message only; one in the shared settings file under a
// workspace's draft, which has no place for it, after that file's name. The one message that repeats a
// key of the file, the refusal of a step's preview (src/workflow.ts checkShared: it has the field's
// path, so the step's name), is SHARED_PREVIEW instead. workspace: the draft's.
function firstMessage(error: WorkflowError, workspace: string): string {
  const first = error.diagnostics[0];
  if (first === undefined) {
    return INVALID;
  }
  if (first.file !== SHARED_LABEL) {
    return first.message;
  }
  const message = first.path.startsWith('steps.') && first.message.includes(first.path) ? SHARED_PREVIEW : first.message;
  return workspace === SHARED_FILE ? message : `${first.file}: ${message}`;
}
const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;
const digest = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

// The name checked, and the registry's own key, or SHARED_FILE with a workspace in the registry:
// workspace_invalid otherwise.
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

// The registered workspace, for the floor's facts (its test and e2e commands, its last review); a
// registration gone since or a checkout that is no longer valid is workspace_invalid.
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

// Runs work with the workflows folder open, given the path that reaches into it through its handle
// (/proc/self/fd/<fd>); undefined when the folder is missing. create: the folder is
// made first (0700) when missing. A link or no folder is overlay_unsafe; any other failure is thrown.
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

// The overlay's bytes in the opened folder, or undefined when there is no file. A link, a file that
// is not regular or has more than one link is overlay_unsafe; more than MAX_OVERLAY_BYTES is
// overlay_too_large; any other failure is thrown.
async function overlayBytes(dir: string, workspace: string): Promise<Buffer | undefined> {
  let handle: FileHandle;
  try {
    handle = await open(join(dir, `${workspace}.yaml`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') {
      return undefined;
    }
    // ELOOP: a link; ENXIO: a socket.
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
    // One byte more than the bound tells a file that grew since its size was read.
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

// Whether the opened folder has an entry with the shared settings file's name, whatever it is (a
// broken file, a dangling link): the entry is neither opened nor followed.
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

// The workspace's overlay: its text decoded strictly (a byte order mark kept as U+FEFF) and the
// digest of its bytes; both null without a file, with SHARED_STARTER as its starter when the folder
// has a shared settings file. Bytes that are not UTF-8 are overlay_invalid.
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
  } catch { // not UTF-8: the fixed refusal, without the bytes
    throw new FactoryError('overlay_invalid', OVERLAY_UNDECODABLE);
  }
  return { content, sha256: digest(bytes) };
}

// Refuses an addition whose step (added: its ID) does not read the change in the workflow of this file
// (name): the addition writes the action skill, which the settings can bind to another handler.
function checkAdded(name: string, { workflow }: BuiltWorkflow, added: string): void {
  if (ownStep(workflow)?.step.id !== added) {
    throw new WorkflowError([{ file: settingsLabel(name), path: 'bindings.actions.skill', message: OTHER_ACTION }]);
  }
}

// Refuses a removal whose entry (removed) is a message or a step with the plan check, in the workflow of
// this file (name) without it. The entry's action, by the handler that the files bind it to, says whether
// it is a message, which is never a step of the job, also where a later entry gives the job a step named
// merge. Any other entry stands where the rule of the entries puts it (insertPlace), by the steps that the
// job has at the entry's turn: those of the files below this one and of the entries above it, never one
// that a later entry adds. So one after a step named merge that another file adds is a step of the job, and
// one after the plan check stays with it, also where a later entry gives the job a step named task_check.
// An entry that can stand nowhere may go: the file does not pass its checks with it.
function checkRemoved(name: string, { workflow }: BuiltWorkflow, removed: RemovedStep): void {
  const inJob = !removed.later.includes(removed.after) && place(workflow.flow).some(({ node }) => node.id === removed.after);
  const stands = handlerIn(workflow.bindings.actions, removed.step.action) === MESSAGE_HANDLER ? 'landing' : insertPlace(workflow, removed, inJob);
  if (stands === 'landing' || stands === 'planning') {
    throw new WorkflowError([{ file: settingsLabel(name), path: 'insert_after', message: NO_STEP[stands] }]);
  }
}

// The check of a workspace's Save, on its files with the texts supplied in the place of theirs. The
// registered entry checks the plan revision's cap. added: the step that an addition put into one of the
// texts, checked before the order of the steps, whose refusal would not name the binding.
async function checkLayers(resolved: Workspace, entry: WorkspaceEntry, supplied: { text?: string; shared?: string }, { config, configRoot }: OverlayService, added?: string): Promise<BuiltWorkflow> {
  const caps = { rounds: entry.plan_revision?.rounds };
  const members = (): ReturnType<typeof skillMembers> => skillMembers();
  if (added !== undefined) {
    checkAdded(resolved.name, await loadWorkflow(resolved.name, configRoot, undefined, supplied, caps, members), added);
  }
  const workflow = (await readWorkspaceEngine(resolved.name, config.stateDir)) === 'workflow';
  return (await validateWorkflowLayers(resolved, config, '', undefined, { configRoot, overlay: supplied, caps, members, workflow })).loaded;
}

// A shared settings text alone over its template: its form, its graph and its skills, no rule of one
// workspace.
const loadShared = (shared: string, configRoot: string): Promise<BuiltWorkflow> => loadWorkflow(undefined, configRoot, undefined, { shared }, undefined, () => skillMembers());

// The shared settings that a workspace stands on without the draft: the saved text while it passes its
// own checks, else (no file, or a broken one) nothing but the template named.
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

// The error of a check that refused a workflow; undefined: it passes. Any other failure is thrown.
const refusedBy = (check: Promise<unknown>): Promise<WorkflowError | undefined> => check.then(() => undefined, (error: unknown) => (error instanceof WorkflowError ? error : Promise.reject(error)));

// A shared draft checked under every registered workspace that reads the shared settings. The first one
// that the draft breaks refuses it, as a problem of the draft that says the workspace's name: with the
// place in the draft, else with the file that holds the fault in its words. added: checkLayers'.
async function checkReaders(content: string, template: string, service: OverlayService, added?: string): Promise<void> {
  const { configRoot } = service;
  const { workspaces } = await loadRegistry(configRoot);
  let saved: Promise<string> | undefined;
  for (const name of workspaceNames(workspaces)) {
    // One whose own file cannot be read has a fault anyway.
    const resolved = await readsShared(configRoot, name) !== true ? undefined : await floorWorkspace(name, configRoot).catch((error: unknown) => {
      if (error instanceof FactoryError && error.code === 'workspace_invalid') { // its checkout or its registration is gone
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

// The draft checked as the workspace's overlay, or as the shared settings (SHARED_FILE); the declared
// effective workflow's projection, with the same entry and Config as the page's read
// (readWorkflowView), so the revision's limits and the inherited values project alike. added: the ID of
// the step that an addition put into the draft, which must read the change (checkAdded); removed: the
// entry that a removal took out of it, which must be no message and no step with the plan check (checkRemoved).
async function checkDraft(workspace: string, content: string, service: OverlayService, { added, removed }: { added?: string | undefined; removed?: RemovedStep | undefined } = {}): Promise<WorkflowViewProjection> {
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
    // Of the draft's own values, which may be of a step that no saved file has.
    return { ...projection, reach: await reachOf(projection, workspaceNames((await loadRegistry(configRoot)).workspaces), configRoot, config.stateDir) };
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

// The draft after its edit (src/workflow-edit.ts), or why the edit is refused; undefined without one.
const editedDraft = (content: string, { change, add, remove }: OverlayEdit): WorkflowEdit | undefined => (change !== undefined ? changeWorkflowText(content, change.at, change.value)
  : add !== undefined ? addWorkflowStep(content, add) : remove !== undefined ? removeWorkflowStep(content, remove) : undefined);

// The draft checked without reading or writing the workspace's overlay: its projection, or the
// first problem as an OverlayDiagnostic. With an edit, the draft is changed first, and the changed text
// is what is checked and answered.
export async function previewWorkflowOverlay(workspace: string, content: string, service: OverlayService, edit: OverlayEdit = {}): Promise<OverlayPreview> {
  await checkRegistered(workspace, service.configRoot);
  checkSize(content);
  const edited = editedDraft(content, edit);
  const next = edited ?? { content };
  if ('refused' in next) {
    return { valid: false, diagnostic: { code: 'overlay_invalid', message: next.refused } };
  }
  checkSize(next.content);
  const made = { added: edit.add?.id, removed: edit.remove === undefined ? undefined : insertedAs(content, edit.remove) };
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

// The overlay read and checked, with the text to start from and its check where there is no file. A
// refusal of the name or of the file is the read's own; an error of the check that is no refusal of
// the workflow (a checkout that is gone, a skill folder that cannot be read) leaves the check null.
export async function openWorkflowOverlay(workspace: string, service: OverlayService): Promise<OpenedOverlay> {
  const found = await readWorkflowOverlay(workspace, service.configRoot);
  const source = found.content === null ? { ...found, starter: found.starter ?? STARTER } : found;
  let check: OverlayPreview | null;
  try {
    check = await previewWorkflowOverlay(workspace, source.content ?? source.starter!, service);
  } catch { // the checkout is gone or a skill folder cannot be read: the page asks for the check itself, and says why it fails
    check = null;
  }
  return { ...source, check };
}

// The draft written as the workspace's overlay over the version read (sha256: its digest, null when
// there was no file), under the shared settings' lock and then the workspace's own (of SHARED_FILE the
// one it has): the new bytes' digest and the projection. A draft
// refused by its checks is overlay_invalid with the first problem's message, without coordinates.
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
  // inWorkflows answers undefined only for a missing folder, which create has just made.
  return saved!;
}
