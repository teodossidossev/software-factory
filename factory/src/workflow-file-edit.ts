// Check and save one of a workspace's own workflows, workflows/<workspace>/<id>.yaml (ADR 0006,
// Checking an own file and Saving an own file). Both ask what the claim of a Task that names it asks.
import { type FileHandle, stat } from 'node:fs/promises';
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
import { prepareClaim } from './workflow-snapshot.js';
import { hasTemplate, isOwnId, lookForEdit, openFolder, ownFileLabel, pinnedFolder, readForEdit, UnsafeEntry } from './workflow-source.js';

export const WORKFLOW_FILE_ERRORS = {
  workspace_invalid: OVERLAY_ERRORS.workspace_invalid,
  workflow_id_unavailable: 'The factory uses this ID itself. Choose another.',
  workflow_file_too_large: `The workflow file must be at most ${MAX_OVERLAY_BYTES} bytes.`,
  workflow_file_unsafe: 'The workflow file or its folder is a symbolic link, not a regular file or folder, or linked more than once.',
  workflow_file_conflict: 'The workflow file is not the one that was read, or a file has this name already. Load it again.',
} as const;
const INVALID = 'The workflow does not pass its checks.';

// The text is well-formed, without a lone surrogate, and has the size limit of a settings file.
export type WorkflowFileDraft = { id: string; content: string };
// file is a label relative to the settings folder. Coordinates are one-based.
export type WorkflowFileDiagnostic = { code: 'workflow_file_invalid'; file: string; line: number | null; column: number | null; message: string };
export type WorkflowFileCheck = { valid: true; projection: WorkflowViewProjection } | { valid: false; diagnostic: WorkflowFileDiagnostic };
export type WorkflowFileSaved = { sha256: string; projection: WorkflowViewProjection };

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

// Refuse what no check of the workflow has to see. templates is the folder of the installed ones.
// The read of an own file asks it too, so that the page says before a save what the save would refuse.
export async function admitted(workspace: string, { id, content }: WorkflowFileDraft, configRoot: string, templates: string | undefined): Promise<Buffer> {
  await registered(workspace, configRoot);
  if (!isOwnId(id) || await hasTemplate(id, templates)) {
    throw refusal('workflow_id_unavailable');
  }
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

// Compare the file in the folder with the one that the editor read, by its digest, or by null that
// there was none. A file over the limit has no digest to compare. The entry is looked at first: what
// that shows needs no right to read the file. The read refuses an unsafe entry and a size over the
// limit again, on the file that it opened.
async function compared(home: FileHandle | undefined, id: string, sha256: string | null): Promise<'same' | 'other' | 'too_large'> {
  const size = home === undefined ? undefined : await lookForEdit(fileIn(home, id));
  if (sha256 === null) {
    return size === undefined ? 'same' : 'other';
  }
  if (home === undefined || size === undefined) {
    return 'other';
  }
  const found = size > MAX_OVERLAY_BYTES ? 'too_large' : await readForEdit(fileIn(home, id), MAX_OVERLAY_BYTES);
  if (found === 'too_large') {
    return found;
  }
  return found !== undefined && digest(found) === sha256 ? 'same' : 'other';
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
    // Both names must still lead to the folders that are open. While no workspace folder is open, one
    // may appear, and it only has to be safe.
    const refuseMovedFolders = async (): Promise<void> => {
      await refuseUnlessNamed(workflowsPath(configRoot), dir);
      if (home !== undefined) {
        await refuseUnlessNamed(path, pinnedFolder(home));
        return;
      }
      const appeared = await openFolder(path);
      await appeared?.close();
    };
    try {
      const found = await compared(home, draft.id, sha256);
      if (found !== 'same') {
        throw refusal(found === 'too_large' ? 'workflow_file_too_large' : 'workflow_file_conflict');
      }
      const projection = await checked(workspace, draft, service).catch(async (error: unknown) => {
        if (!(error instanceof WorkflowError)) {
          throw error;
        }
        // The check reads the settings by the folders' names, so its fault can be another folder's.
        await refuseMovedFolders();
        const { code, file, line, column, message } = diagnosticOf(error, workspace, draft.id);
        throw new FactoryError(code, `${file}${line === null ? '' : `:${line}:${column}`}: ${message}`);
      });
      if (home === undefined) {
        // A deleted folder that is still open takes no new entry, so this look comes before one is made.
        await refuseMovedFolders();
        await makeFolder(path);
        home = await openFolder(path);
      }
      if (home === undefined) {
        throw refusal('workflow_file_conflict');
      }
      await refuseMovedFolders();
      // The first look read the file. One that is over the limit or may not be read here has changed.
      const last = await compared(home, draft.id, sha256).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === 'EACCES') {
          return 'other';
        }
        throw error;
      });
      if (last !== 'same') {
        throw refusal('workflow_file_conflict');
      }
      await writeFileAtomic(fileIn(home, draft.id), bytes, 0o600);
      return { sha256: digest(bytes), projection };
    } finally {
      await home?.close();
    }
  })).catch(unsafeRefused);
  return saved!;
}
