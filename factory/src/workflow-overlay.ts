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
// the review round without a reviewer is refused), the quality floor at each layer, the registry's commands for the floor's facts), with
// the plan revision's cap checked against the registered entry (loadWorkflow's caps) and each
// layer's skills against the installed ones (its members), and answer the declared effective
// workflow's projection (src/dashboard-workflow.ts projectWorkflowView, with the workspace's registry
// entry, the service's Config, each role's skills and the shared settings file's list for ChatGPT), the one the Workflow page reads. Preview reads no file of the workspace's; a draft that extends the shared
// settings file (workflows/_shared.yaml) is checked over that file as it is.
// A refused draft is overlay_invalid with the first diagnostic's message only (Preview adds its
// one-based line and column when they point into the overlay itself; a problem in the shared file
// names that file before the message); never a supplied value.
//
// Save makes the workflows folder (0700) when it is missing and, under the folder's lock file
// <workspace>.yaml.lock, reads the file's bytes again, compares their SHA-256 with the digest the
// page read (null: no file; a file created, changed or removed since is overlay_changed), checks
// the draft and writes its exact UTF-8 bytes whole (mode 0600, a temporary file renamed over the
// overlay). Any failure before the rename leaves the previous file as it was.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { type FileHandle, lstat, mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import type { Config } from './config.js';
import { projectWorkflowView, type WorkflowViewProjection } from './dashboard-workflow.js';
import { FactoryError } from './errors.js';
import { withLock } from './pid-lock.js';
import { shownSharedSkills } from './planning-skills.js';
import { loadRegistry, resolveWorkspace, WORKSPACE_NAME_PATTERN, type Workspace } from './registry.js';
import { readRoles } from './skill-roles.js';
import { skillMembers } from './skills.js';
import { WorkflowError } from './workflow.js';
import { changeWorkflowText, type WorkflowValue } from './workflow-edit.js';
import { validateWorkflowLayers } from './workflow-snapshot.js';
import { settingsLabel, SHARED_BASE, SHARED_FILE } from './workflow-source.js';
import { readWorkspaceEngine } from './workspace-engine.js';

// The largest overlay source the editor reads, checks or writes, in UTF-8 bytes.
export const MAX_OVERLAY_BYTES = 65_536;
const WORKFLOWS_DIR = 'workflows';
// The text a workspace without a file of its own starts from beside a shared settings file.
const SHARED_STARTER = `schema_version: 1\nextends: ${SHARED_BASE}\n`;

// The service's settings Preview and Save check a draft with, and the settings folder.
export interface OverlayService {
  config: Config;
  configRoot: string;
}

// The overlay as the editor opens it: its text and the lowercase SHA-256 of its bytes, both null
// when there is none; then starter, the text to start from, when there is a shared settings file
// (without it the editor has its own).
export type OverlaySource = { content: string | null; sha256: string | null; starter?: string };
// A refused draft: the first problem's message, and where it is in the draft when it is there.
export type OverlayDiagnostic = { code: 'overlay_invalid'; message: string; line?: number; column?: number };
// One value to change in a draft: its place (src/workflow-edit.ts WORKFLOW_VALUE_PATTERN) and its new
// value, null to give it back.
export type OverlayChange = { at: string; value: WorkflowValue | null };
// content: the changed text, for a draft sent with a change.
export type OverlayPreview = { valid: true; projection: WorkflowViewProjection; content?: string } | { valid: false; diagnostic: OverlayDiagnostic };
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
const SHARED_PREVIEW = 'Set per workspace: the shared settings file cannot set a step\'s preview.';

const refusal = (code: keyof typeof OVERLAY_ERRORS): FactoryError => new FactoryError(code, OVERLAY_ERRORS[code]);
// A refused workflow's first problem, by its message only; one in the shared settings file, which the
// draft has no place for, after that file's name. The one message that repeats a key of the file, the
// refusal of a step's preview (src/workflow.ts checkShared: it has the field's path, so the step's
// name), is SHARED_PREVIEW instead.
function firstMessage(error: WorkflowError): string {
  const first = error.diagnostics[0];
  if (first === undefined) {
    return INVALID;
  }
  if (first.file !== settingsLabel(SHARED_FILE)) {
    return first.message;
  }
  const namesStep = first.path.startsWith('steps.') && first.message.includes(first.path);
  return `${first.file}: ${namesStep ? SHARED_PREVIEW : first.message}`;
}
const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;
const digest = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

// The name checked, and the registry's own key: workspace_invalid otherwise.
async function checkRegistered(workspace: string, configRoot: string): Promise<void> {
  if (!WORKSPACE_NAME_PATTERN.test(workspace) || !Object.hasOwn((await loadRegistry(configRoot)).workspaces, workspace)) {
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
    return { own, shared: own === undefined && await hasShared(dir) };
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

// The draft checked as the workspace's overlay; the declared effective workflow's projection.
// The registered entry checks the plan revision's cap and projects with the same Config as the
// page's read (readWorkflowView), so the revision's limits and the inherited values project alike.
async function checkDraft(workspace: string, content: string, { config, configRoot }: OverlayService): Promise<WorkflowViewProjection> {
  const resolved = await floorWorkspace(workspace, configRoot);
  const { workspaces } = await loadRegistry(configRoot);
  if (!Object.hasOwn(workspaces, workspace)) {
    throw refusal('workspace_invalid');
  }
  const entry = workspaces[workspace]!;
  const { loaded } = await validateWorkflowLayers(resolved, config, '', undefined, { configRoot, overlay: { text: content }, caps: { rounds: entry.plan_revision?.rounds }, members: () => skillMembers(), workflow: (await readWorkspaceEngine(workspace, config.stateDir)) === 'workflow' });
  return projectWorkflowView(workspace, loaded, entry, config, await readRoles(config.stateDir), await shownSharedSkills(configRoot));
}

// The draft checked without reading or writing the workspace's overlay: its projection, or the
// first problem as an OverlayDiagnostic. With a change, the draft is changed first
// (src/workflow-edit.ts), and the changed text is what is checked and answered.
export async function previewWorkflowOverlay(workspace: string, content: string, service: OverlayService, change?: OverlayChange): Promise<OverlayPreview> {
  await checkRegistered(workspace, service.configRoot);
  checkSize(content);
  const next = change === undefined ? { content } : changeWorkflowText(content, change.at, change.value);
  if ('refused' in next) {
    return { valid: false, diagnostic: { code: 'overlay_invalid', message: next.refused } };
  }
  checkSize(next.content);
  try {
    return { valid: true, projection: await checkDraft(workspace, next.content, service), ...(change === undefined ? {} : { content: next.content }) };
  } catch (error) {
    if (!(error instanceof WorkflowError)) {
      throw error;
    }
    const first = error.diagnostics[0];
    const inDraft = first !== undefined && first.file === `workflows/${workspace}.yaml` && first.line !== undefined && first.column !== undefined;
    return {
      valid: false,
      diagnostic: { code: 'overlay_invalid', message: firstMessage(error), ...(inDraft ? { line: first.line!, column: first.column! } : {}) },
    };
  }
}

// The draft written as the workspace's overlay over the version read (sha256: its digest, null when
// there was no file), under the folder's lock: the new bytes' digest and the projection. A draft
// refused by its checks is overlay_invalid with the first problem's message, without coordinates.
export async function saveWorkflowOverlay(workspace: string, content: string, sha256: string | null, service: OverlayService): Promise<OverlaySaved> {
  await checkRegistered(workspace, service.configRoot);
  const bytes = checkSize(content);
  const saved = await inWorkflows(service.configRoot, true, (dir) => withLock(join(dir, `${workspace}.yaml.lock`), async () => {
    const current = await overlayBytes(dir, workspace);
    if ((current === undefined ? null : digest(current)) !== sha256) {
      throw refusal('overlay_changed');
    }
    let projection: WorkflowViewProjection;
    try {
      projection = await checkDraft(workspace, content, service);
    } catch (error) {
      if (error instanceof WorkflowError) {
        throw new FactoryError('overlay_invalid', firstMessage(error));
      }
      throw error;
    }
    await writeFileAtomic(join(dir, `${workspace}.yaml`), bytes, 0o600);
    return { sha256: digest(bytes), projection };
  }));
  // inWorkflows answers undefined only for a missing folder, which create has just made.
  return saved!;
}
