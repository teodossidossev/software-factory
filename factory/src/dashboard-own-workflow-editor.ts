// The POST routes that check, save and delete one of a workspace's own workflows and bring a deleted one
// back, and what the read of its file says about a save. Each changes only the file: no job, queue or
// plan check hears of it.
// Unexpected errors use a fixed reply and log line to protect private values.
import * as z from 'zod/v4';
import type { Post, WorkflowFileWay } from './dashboard-context.js';
import type { WorkflowEditor } from './dashboard-workflow-editor.js';
import { FactoryError } from './errors.js';
import { internalError } from './http.js';
import { admitted, checkWorkflowFile, deleteWorkflowFile, restoreWorkflowFile, saveWorkflowFile, type WORKFLOW_FILE_ERRORS } from './workflow-file-edit.js';
import { MAX_OVERLAY_BYTES } from './workflow-overlay.js';
import { ID_PATTERN } from './workflow-schema.js';
import { SHA256 } from './workflow-snapshot.js';

// JSON can write a byte of the text as six. The rest is for the ID, the digest and the other fields.
export const WORKFLOW_FILE_BODY_BYTES = 6 * MAX_OVERLAY_BYTES + 2048;
// A save writes a temporary file first, whose name is longer than the ID and must fit too.
const MAX_WORKFLOW_ID = 100;

const STATUSES = {
  workspace_invalid: 400, workflow_id_unavailable: 400, workflow_file_invalid: 400, workflow_file_too_large: 413, workflow_file_unsafe: 409, workflow_file_conflict: 409, workflow_is_default: 409, workflow_default_unknown: 409,
} as const satisfies Record<keyof typeof WORKFLOW_FILE_ERRORS | 'workflow_file_invalid', number>;

const DRAFT = {
  id: z.string().regex(ID_PATTERN).max(MAX_WORKFLOW_ID),
  // UTF-8 cannot hold a lone surrogate, and no text file holds a NUL.
  content: z.string().refine((value) => !/[\0\p{Cs}]/u.test(value)),
};
const CHECK_BODY = z.strictObject(DRAFT);
const sha256 = z.string().regex(SHA256);
const SAVE_BODY = z.strictObject({ ...DRAFT, sha256: sha256.nullable() });
const DELETE_BODY = z.strictObject({ id: DRAFT.id });
const RESTORE_BODY = z.strictObject({ id: DRAFT.id, sha256 });
const ID_SHAPE = `<workflow ID, at most ${MAX_WORKFLOW_ID} characters>`;
const SHA256_SHAPE = '<64 lowercase hexadecimal digits>';
const CHECK_SHAPE = `{"id": ${ID_SHAPE}, "content": string}`;
const SAVE_SHAPE = `{"id": ${ID_SHAPE}, "content": string, "sha256": ${SHA256_SHAPE} | null}`;
const DELETE_SHAPE = `{"id": ${ID_SHAPE}}`;
const RESTORE_SHAPE = `{"id": ${ID_SHAPE}, "sha256": ${SHA256_SHAPE}}`;

const BY_HAND = 'A workflow with this name is changed by hand in the settings folder.';
const NOT_TEXT = `It must be UTF-8 text without NUL characters, at most ${MAX_OVERLAY_BYTES.toLocaleString('en-US')} bytes.`;

// Why a save would refuse this ID or this text, whatever the workflow says, or null.
export async function workflowFileProblem(workspace: string, id: string, bytes: Buffer, configRoot: string): Promise<string | null> {
  if (!DRAFT.id.safeParse(id).success) {
    return BY_HAND;
  }
  const content = bytes.toString('utf8');
  try {
    await admitted(workspace, { id, content }, configRoot, undefined);
  } catch (error) {
    const code = error instanceof FactoryError ? error.code : undefined;
    if (code === 'workflow_id_unavailable') {
      return BY_HAND;
    }
    if (code === 'workflow_file_too_large') {
      return NOT_TEXT;
    }
    throw error;
  }
  // Bytes that are no UTF-8 become replacement characters, which a save would write in their place.
  return DRAFT.content.safeParse(content).success && Buffer.from(content, 'utf8').equals(bytes) ? null : NOT_TEXT;
}

async function guarded<T>(what: 'check' | 'save' | 'deletion' | 'restore', work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof FactoryError && Object.hasOwn(STATUSES, error.code)) {
      throw error;
    }
    console.error(`dashboard: the workflow file's ${what} failed inside the factory.`);
    const failure = internalError();
    throw new FactoryError(failure.code, failure.message);
  }
}

export function workflowFilePost(service: WorkflowEditor, workspace: string, way: WorkflowFileWay): Post {
  if (way === 'delete') {
    return {
      route: 'workflow-file-delete', shape: DELETE_SHAPE, statuses: STATUSES,
      call: (data) => {
        const parsed = DELETE_BODY.safeParse(data);
        return parsed.success ? () => guarded('deletion', () => deleteWorkflowFile(workspace, parsed.data.id, service)) : undefined;
      },
    };
  }
  if (way === 'restore') {
    return {
      route: 'workflow-file-restore', shape: RESTORE_SHAPE, statuses: STATUSES,
      call: (data) => {
        const parsed = RESTORE_BODY.safeParse(data);
        return parsed.success ? () => guarded('restore', () => restoreWorkflowFile(workspace, parsed.data, service)) : undefined;
      },
    };
  }
  const validate = way === 'validate';
  const [route, shape] = validate ? ['workflow-file-validate', CHECK_SHAPE] : ['workflow-file', SAVE_SHAPE];
  return {
    route, shape, bodyLimit: WORKFLOW_FILE_BODY_BYTES, statuses: STATUSES,
    invalidBodyMessage: `${route} expects ${shape}; no other keys, and the content must be well-formed text without a NUL.`,
    call: (data) => {
      if (validate) {
        const parsed = CHECK_BODY.safeParse(data);
        return parsed.success ? () => guarded('check', () => checkWorkflowFile(workspace, parsed.data, service)) : undefined;
      }
      const parsed = SAVE_BODY.safeParse(data);
      return parsed.success ? () => guarded('save', () => saveWorkflowFile(workspace, parsed.data, parsed.data.sha256, service)) : undefined;
    },
  };
}
