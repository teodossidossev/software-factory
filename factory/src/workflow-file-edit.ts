// Check and save one of a workspace's own workflows, workflows/<workspace>/<id>.yaml (ADR 0006,
// Checking an own file and Saving an own file). Both ask what the claim of a Task that names it asks.
// Delete it to a copy beside it and bring that copy back (Deleting an own workflow from Workflows).
// Neither of these two asks what the file says.
import { type FileHandle, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import { projectWorkflowView, type WorkflowViewProjection } from './dashboard-workflow.js';
import { FactoryError } from './errors.js';
import { claimHookProblem } from './execution/workflow-hooks.js';
import { shownChatGptList } from './planning-skills.js';
import { loadRegistry, WORKSPACE_NAME_PATTERN, type Workspace, type WorkspaceEntry } from './registry.js';
import { skillMembers } from './skills.js';
import { type BuiltWorkflow, WorkflowError } from './workflow.js';
import { digest, inWorkflows, makeFolder, MAX_OVERLAY_BYTES, OVERLAY_ERRORS, type OverlayService, withWorkflowLocks, workflowsPath } from './workflow-overlay.js';
import { ID_PATTERN } from './workflow-schema.js';
import { prepareClaim } from './workflow-snapshot.js';
import { hasTemplate, isOwnId, lookForEdit, openFolder, ownFileLabel, parseSource, pinnedFolder, readForEdit, settingsLabel, UnsafeEntry } from './workflow-source.js';

export const WORKFLOW_FILE_ERRORS = {
  workspace_invalid: OVERLAY_ERRORS.workspace_invalid,
  workflow_id_unavailable: 'The factory uses this ID itself. Choose another.',
  workflow_file_too_large: `The workflow file must be at most ${MAX_OVERLAY_BYTES} bytes.`,
  workflow_file_unsafe: 'The workflow file or its folder is a symbolic link, not a regular file or folder, or linked more than once.',
  workflow_file_conflict: 'The workflow file is not the one that was read, or a file has this name already. Load it again.',
  workflow_is_default: 'This workflow is the default. Make another workflow the default first.',
  workflow_default_unknown: 'The default cannot be told. Repair the workspace\'s settings first.',
} as const;
const INVALID = 'The workflow does not pass its checks.';

// The text is well-formed, without a lone surrogate, and has the size limit of a settings file.
export type WorkflowFileDraft = { id: string; content: string };
// file is a label relative to the settings folder. Coordinates are one-based.
export type WorkflowFileDiagnostic = { code: 'workflow_file_invalid'; file: string; line: number | null; column: number | null; message: string };
export type WorkflowFileCheck = { valid: true; projection: WorkflowViewProjection } | { valid: false; diagnostic: WorkflowFileDiagnostic };
export type WorkflowFileSaved = { sha256: string; projection: WorkflowViewProjection };
// The digest is the one of the file's bytes, which a move leaves as they are.
export type WorkflowFileMoved = { id: string; sha256: string };

const refusal = (code: keyof typeof WORKFLOW_FILE_ERRORS): FactoryError => new FactoryError(code, WORKFLOW_FILE_ERRORS[code]);
const unsafeRefused = (error: unknown): never => {
  throw error instanceof UnsafeEntry ? refusal('workflow_file_unsafe') : error;
};

async function registered(workspace: string, configRoot: string): Promise<WorkspaceEntry> {
  const { workspaces } = await loadRegistry(configRoot);
  if (!WORKSPACE_NAME_PATTERN.test(workspace) || !Object.hasOwn(workspaces, workspace)) {
    throw refusal('workspace_invalid');
  }
  return workspaces[workspace]!;
}

// Refuse a workspace that is not registered and an ID that none of its own workflows can have.
// templates is the folder of the installed ones.
async function refuseId(workspace: string, id: string, configRoot: string, templates: string | undefined): Promise<void> {
  await registered(workspace, configRoot);
  if (!isOwnId(id) || await hasTemplate(id, templates)) {
    throw refusal('workflow_id_unavailable');
  }
}

// Refuse what no check of the workflow has to see.
// The read of an own file asks it too, so that the page says before a save what the save would refuse.
export async function admitted(workspace: string, { id, content }: WorkflowFileDraft, configRoot: string, templates: string | undefined): Promise<Buffer> {
  await refuseId(workspace, id, configRoot, templates);
  const bytes = Buffer.from(content, 'utf8');
  if (bytes.length > MAX_OVERLAY_BYTES) {
    throw refusal('workflow_file_too_large');
  }
  return bytes;
}

// The entry's facts that a claim reads. The checkout is a condition of a job and none of a workflow.
const claiming = (name: string, entry: WorkspaceEntry): Workspace => ({
  name, readCheckout: entry.read_checkout, workCheckout: entry.read_checkout, ...(entry.test_command === undefined ? {} : { testCommand: entry.test_command }),
  ...(entry.e2e_command === undefined ? {} : { e2eCommand: entry.e2e_command }), ...(entry.last_review_skill === undefined ? {} : { lastReviewSkill: entry.last_review_skill }),
});

// Check the text as the claim of a Task that names it, and give what the page would show of it. The
// workspace's default is first checked alone, so that its settings cannot hide a fault of the file.
// For a file of differences the cap of the settings' plan revision is asked too, which no claim asks.
async function checked(workspace: string, { id, content }: WorkflowFileDraft, { config, configRoot }: OverlayService): Promise<WorkflowViewProjection> {
  const entry = await registered(workspace, configRoot);
  const claim = async (alone: boolean): Promise<BuiltWorkflow> => {
    const { loaded, snapshot } = await prepareClaim(claiming(workspace, entry), config, `---\nworkflow: ${id}\n---\n`, undefined, configRoot, { members: () => skillMembers() }, { own: { id, text: content, alone } }, { rounds: entry.plan_revision?.rounds });
    // Start asks this of each claim. A file of differences can give a step of the template a hook;
    // in a complete definition the rules of own steps refuse every hook before this look.
    const hook = await claimHookProblem(snapshot, configRoot);
    if (hook !== undefined) {
      throw new WorkflowError([loaded.layers().at(-1)!.cite(['bindings', 'hooks', hook.id], hook.message)]);
    }
    return loaded;
  };
  const alone = await claim(true);
  const loaded = alone.extended === true ? await claim(false) : alone;
  return projectWorkflowView(workspace, loaded, entry, config, await shownChatGptList(configRoot));
}

function diagnosticOf(error: WorkflowError, workspace: string, id: string): WorkflowFileDiagnostic {
  const { file, line, column, message } = error.diagnostics[0] ?? { file: ownFileLabel(workspace, id), message: INVALID };
  return { code: 'workflow_file_invalid', file, line: line ?? null, column: column ?? null, message };
}

const fileIn = (home: FileHandle, id: string): string => join(pinnedFolder(home), `${id}.yaml`);

// Refuse an unsafe folder or an unsafe entry in the file's place. The saved file is never opened.
const refuseUnsafePlace = (workspace: string, id: string, configRoot: string): Promise<unknown> => inWorkflows(configRoot, false, async (dir) => {
  const home = await openFolder(join(dir, workspace));
  try {
    await (home === undefined ? undefined : lookForEdit(fileIn(home, id)));
  } finally {
    await home?.close();
  }
}).catch(unsafeRefused);

// Check the text given. A refused check looks at the place again, because a folder that became
// unsafe meanwhile can be what the settings failed on.
export async function checkWorkflowFile(workspace: string, draft: WorkflowFileDraft, service: OverlayService, templates?: string): Promise<WorkflowFileCheck> {
  await admitted(workspace, draft, service.configRoot, templates);
  await refuseUnsafePlace(workspace, draft.id, service.configRoot);
  try {
    return { valid: true, projection: await checked(workspace, draft, service) };
  } catch (error) {
    if (error instanceof WorkflowError) {
      await refuseUnsafePlace(workspace, draft.id, service.configRoot);
      return { valid: false, diagnostic: diagnosticOf(error, workspace, draft.id) };
    }
    throw error;
  }
}

// Refuse unless the name leads to the folder that is open under the other path.
async function refuseUnlessNamed(path: string, opened: string): Promise<void> {
  const named = await openFolder(path);
  if (named === undefined) {
    throw refusal('workflow_file_conflict');
  }
  try {
    const [there, open] = await Promise.all([named.stat({ bigint: true }), stat(opened, { bigint: true })]);
    if (there.dev !== open.dev || there.ino !== open.ino) {
      throw refusal('workflow_file_conflict');
    }
  } finally {
    await named.close();
  }
}

// Refuse unless both names still lead to the folders that are open. While no workspace folder is open,
// one may appear, and it only has to be safe.
async function refuseMovedFolders(configRoot: string, dir: string, workspace: string, home: FileHandle | undefined): Promise<void> {
  await refuseUnlessNamed(workflowsPath(configRoot), dir);
  const path = join(dir, workspace);
  if (home !== undefined) {
    await refuseUnlessNamed(path, pinnedFolder(home));
    return;
  }
  const appeared = await openFolder(path);
  await appeared?.close();
}

// The bytes at a path. The entry is looked at first: what that shows needs no right to read the file.
// The read refuses an unsafe entry and a size over the limit again, on the file that it opened.
async function bytesAt(path: string): Promise<Buffer | 'too_large' | undefined> {
  const size = await lookForEdit(path);
  return size === undefined ? undefined : size > MAX_OVERLAY_BYTES ? 'too_large' : await readForEdit(path, MAX_OVERLAY_BYTES);
}

// Compare the file in the folder with the one that the editor read, by its digest, or by null that
// there was none. A file over the limit has no digest to compare.
async function compared(path: string | undefined, sha256: string | null): Promise<'same' | 'other' | 'too_large'> {
  if (sha256 === null) {
    return path === undefined || await lookForEdit(path) === undefined ? 'same' : 'other';
  }
  const found = path === undefined ? undefined : await bytesAt(path);
  if (found === 'too_large') {
    return found;
  }
  return found !== undefined && digest(found) === sha256 ? 'same' : 'other';
}

// The look right before a rename, at a file that was read before. One that is over the limit or may
// not be read here has changed.
async function refuseUnlessSame(path: string, sha256: string | null): Promise<void> {
  const last = await compared(path, sha256).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'EACCES') {
      return 'other';
    }
    throw error;
  });
  if (last !== 'same') {
    throw refusal('workflow_file_conflict');
  }
}

// Pass the digest of the file that was read, or null for a new one. The check runs under the locks
// that a save of the settings takes. A person's editor takes none, so the place is looked at once
// more right before the bytes are published by a rename.
export async function saveWorkflowFile(workspace: string, draft: WorkflowFileDraft, sha256: string | null, service: OverlayService, templates?: string): Promise<WorkflowFileSaved> {
  const { configRoot } = service;
  const bytes = await admitted(workspace, draft, configRoot, templates);
  const saved = await inWorkflows(configRoot, true, (dir) => withWorkflowLocks(dir, workspace, async () => {
    const path = join(dir, workspace);
    let home = await openFolder(path);
    const refuseMoved = (): Promise<void> => refuseMovedFolders(configRoot, dir, workspace, home);
    try {
      const found = await compared(home === undefined ? undefined : fileIn(home, draft.id), sha256);
      if (found !== 'same') {
        throw refusal(found === 'too_large' ? 'workflow_file_too_large' : 'workflow_file_conflict');
      }
      const projection = await checked(workspace, draft, service).catch(async (error: unknown) => {
        if (!(error instanceof WorkflowError)) {
          throw error;
        }
        // The check reads the settings by the folders' names, so its fault can be another folder's.
        await refuseMoved();
        const { code, file, line, column, message } = diagnosticOf(error, workspace, draft.id);
        throw new FactoryError(code, `${file}${line === null ? '' : `:${line}:${column}`}: ${message}`);
      });
      if (home === undefined) {
        // A deleted folder that is still open takes no new entry, so this look comes before one is made.
        await refuseMoved();
        await makeFolder(path);
        home = await openFolder(path);
      }
      if (home === undefined) {
        throw refusal('workflow_file_conflict');
      }
      await refuseMoved();
      await refuseUnlessSame(fileIn(home, draft.id), sha256);
      await writeFileAtomic(fileIn(home, draft.id), bytes, 0o600);
      return { sha256: digest(bytes), projection };
    } finally {
      await home?.close();
    }
  })).catch(unsafeRefused);
  return saved!;
}

// The name of a deleted workflow's copy. No list of workflows reads it, because it does not end in .yaml.
const copyIn = (home: FileHandle, id: string): string => `${fileIn(home, id)}.deleted`;

// Run work under the locks of a save, in the workspace's open folder. Neither folder is made: without
// one of them there is no file. look refuses when a name leads to another folder than the open one.
async function inHome(workspace: string, { configRoot }: OverlayService, work: (home: FileHandle, dir: string, look: () => Promise<void>) => Promise<WorkflowFileMoved>): Promise<WorkflowFileMoved> {
  const done = await inWorkflows(configRoot, false, (dir) => withWorkflowLocks(dir, workspace, async () => {
    const home = await openFolder(join(dir, workspace));
    try {
      return home === undefined ? undefined : await work(home, dir, () => refuseMovedFolders(configRoot, dir, workspace, home));
    } finally {
      await home?.close();
    }
  })).catch(unsafeRefused);
  if (done === undefined) {
    throw refusal('workflow_file_conflict');
  }
  return done;
}

// Rename in the open folder, and sync the folder to make that durable.
async function move(home: FileHandle, from: string, to: string): Promise<void> {
  await rename(from, to);
  // Some filesystems reject the sync of a folder. The file has its new name also there.
  await home.sync().catch(() => undefined);
}

// What the workspace's settings extend, or undefined without a settings file. Read as a save of them
// reads it. Settings that name no default refuse, whatever the reason: only what they say can tell
// that a workflow is not the default.
async function settingsBase(dir: string, workspace: string): Promise<string | undefined> {
  const unknown = refusal('workflow_default_unknown');
  const found = await readForEdit(join(dir, `${workspace}.yaml`), MAX_OVERLAY_BYTES).catch(() => Promise.reject(unknown));
  if (found === undefined) {
    return undefined;
  }
  if (found === 'too_large') {
    throw unknown;
  }
  let value: unknown;
  try {
    ({ value } = parseSource(settingsLabel(workspace), new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(found)));
  } catch { // No UTF-8 or no valid YAML: the settings name no default.
    throw unknown;
  }
  const base = typeof value === 'object' && value !== null && Object.hasOwn(value, 'extends') ? (value as { extends: unknown }).extends : undefined;
  if (typeof base !== 'string' || !ID_PATTERN.test(base)) {
    throw unknown;
  }
  return base;
}

// Delete a workflow, whatever its file says, by a rename to <id>.yaml.deleted. An earlier copy of that
// name is replaced. The default stays, by what the workspace's settings say under the locks.
export async function deleteWorkflowFile(workspace: string, id: string, service: OverlayService, templates?: string): Promise<WorkflowFileMoved> {
  await refuseId(workspace, id, service.configRoot, templates);
  return inHome(workspace, service, async (home, dir, look) => {
    const [file, copy] = [fileIn(home, id), copyIn(home, id)];
    const bytes = await bytesAt(file);
    if (bytes === undefined || bytes === 'too_large') {
      throw refusal(bytes === undefined ? 'workflow_file_conflict' : 'workflow_file_too_large');
    }
    if (await settingsBase(dir, workspace) === id) {
      throw refusal('workflow_is_default');
    }
    await look();
    await lookForEdit(copy).catch((error: unknown) => {
      // An earlier copy with a second hard link keeps its bytes under the other name.
      if (!(error instanceof UnsafeEntry && error.reason === 'links')) {
        throw error;
      }
    });
    const sha256 = digest(bytes);
    await refuseUnlessSame(file, sha256);
    await move(home, file, copy);
    return { id, sha256 };
  });
}

// Give the copy of a deleted workflow its name back, when it is the one with this digest and nothing
// has the name.
export async function restoreWorkflowFile(workspace: string, { id, sha256 }: WorkflowFileMoved, service: OverlayService, templates?: string): Promise<WorkflowFileMoved> {
  await refuseId(workspace, id, service.configRoot, templates);
  return inHome(workspace, service, async (home, _dir, look) => {
    const [file, copy] = [fileIn(home, id), copyIn(home, id)];
    await look();
    await refuseUnlessSame(copy, sha256);
    // An entry of any kind has the name, a dangling link too.
    if (await hasTemplate(id, pinnedFolder(home))) {
      throw refusal('workflow_file_conflict');
    }
    await move(home, copy, file);
    return { id, sha256 };
  });
}
