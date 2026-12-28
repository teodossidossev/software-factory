// Workflow overlay read, Preview, Save and Make default routes. Other pages see saves on their next read.
// Unexpected editor errors use a fixed reply and log line to protect private values.
import type { ServerResponse } from 'node:http';
import * as z from 'zod/v4';
import type { DashboardContext, Post, WorkflowOverlayWay } from './dashboard-context.js';
import { FactoryError } from './errors.js';
import { internalError, statusOf } from './http.js';
import { WORKFLOW_VALUE_PATTERN } from './workflow-edit.js';
import { ID_PATTERN } from './workflow-schema.js';
import { SHA256 } from './workflow-snapshot.js';
import { MAX_OVERLAY_BYTES, OVERLAY_ERRORS, openWorkflowOverlay, type OverlayService, previewWorkflowOverlay, saveWorkflowOverlay, setWorkflowDefault } from './workflow-overlay.js';
import { SHARED_BASE } from './workflow-source.js';

export type WorkflowEditor = OverlayService;

// Allow six bytes per byte of source for JSON escaping, plus the digest and other fields.
export const WORKFLOW_OVERLAY_BODY_BYTES = 6 * MAX_OVERLAY_BYTES + 1024;

const PASSED: ReadonlySet<string> = new Set([...Object.keys(OVERLAY_ERRORS), 'overlay_invalid']);

// Reject lone surrogates so the source survives UTF-8 encoding.
const text = z.string().refine((value) => !/\p{Cs}/u.test(value));
const id = z.string().regex(ID_PATTERN);
const VALIDATE_BODY = z.strictObject({
  content: text, change: z.strictObject({ at: z.string().regex(WORKFLOW_VALUE_PATTERN), value: z.union([text, z.number(), z.boolean()]).nullable() }).optional(),
  add: z.union([z.strictObject({ after: id, id, skill: id }), z.strictObject({ before: z.literal('implement'), id, skill: id })]).optional(), remove: id.optional(),
}).refine(({ change, add, remove }) => [change, add, remove].filter((edit) => edit !== undefined).length <= 1);
const sha256 = z.string().regex(SHA256).nullable();
const SAVE_BODY = z.strictObject({ content: text, sha256 });
// A row names a workflow and never the shared settings, which only a former value of extends can be.
const DEFAULT_BODY = z.union([z.strictObject({ id: id.refine((value) => value !== SHARED_BASE), sha256 }), z.strictObject({ extends: id, sha256 })]);
const VALIDATE_SHAPE = '{"content": string} with at most one of "change": {"at": <the place of a value of the form>, "value": string | number | boolean | null}, "add": {"after": <step ID> or "before": "implement", "id": <step ID>, "skill": <skill name>} and "remove": <step ID>';
const SAVE_SHAPE = '{"content": string, "sha256": <64 lowercase hexadecimal digits> | null}';
const DEFAULT_SHAPE = 'either {"id": <workflow ID, not shared>, "sha256": <64 lowercase hexadecimal digits> | null} or {"extends": <workflow ID> | "shared", "sha256": <64 lowercase hexadecimal digits> | null}';

function sanitized(error: unknown, what: 'read' | 'preview' | 'save'): FactoryError {
  if (error instanceof FactoryError && PASSED.has(error.code)) {
    return error;
  }
  console.error(`dashboard: the workflow editor's ${what} failed inside the factory.`);
  const failure = internalError();
  return new FactoryError(failure.code, failure.message);
}

// A missing overlay returns starter text. A null check asks the page to retry Preview.
export function workflowOverlayRead(editor: WorkflowEditor, sendJson: DashboardContext['sendJson']): (res: ServerResponse, workspace: string) => Promise<void> {
  return async (res, workspace) => {
    let found;
    try {
      found = await openWorkflowOverlay(workspace, editor);
    } catch (error) {
      const refused = sanitized(error, 'read');
      await sendJson(res, statusOf(refused.code), { ok: false, error: { code: refused.code, message: refused.message } });
      return;
    }
    await sendJson(res, 200, found);
  };
}

export function workflowOverlayPost(service: WorkflowEditor, workspace: string, way: WorkflowOverlayWay): Post {
  const guarded = <T>(what: 'preview' | 'save', work: () => Promise<T>) => async (): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      throw sanitized(error, what);
    }
  };
  if (way === 'default') {
    return {
      route: 'workflow-overlay-default', shape: DEFAULT_SHAPE,
      invalidBodyMessage: `workflow-overlay-default expects ${DEFAULT_SHAPE}; no other keys.`,
      call: (data) => {
        const parsed = DEFAULT_BODY.safeParse(data);
        return parsed.success ? guarded('save', () => setWorkflowDefault(workspace, parsed.data, parsed.data.sha256, service)) : undefined;
      },
    };
  }
  if (way === 'validate') {
    return {
      route: 'workflow-overlay-validate', shape: VALIDATE_SHAPE, bodyLimit: WORKFLOW_OVERLAY_BODY_BYTES,
      invalidBodyMessage: `workflow-overlay-validate expects ${VALIDATE_SHAPE}; no other keys, and the strings must be well-formed.`,
      call: (data) => {
        const parsed = VALIDATE_BODY.safeParse(data);
        return parsed.success ? guarded('preview', () => previewWorkflowOverlay(workspace, parsed.data.content, service, parsed.data)) : undefined;
      },
    };
  }
  return {
    route: 'workflow-overlay', shape: SAVE_SHAPE, bodyLimit: WORKFLOW_OVERLAY_BODY_BYTES,
    invalidBodyMessage: `workflow-overlay expects ${SAVE_SHAPE}; no other keys, and the content's text must be well-formed.`,
    call: (data) => {
      const parsed = SAVE_BODY.safeParse(data);
      return parsed.success ? guarded('save', () => saveWorkflowOverlay(workspace, parsed.data.content, parsed.data.sha256, service)) : undefined;
    },
  };
}
