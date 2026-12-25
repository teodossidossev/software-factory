// The Workflow page's editor routes (src/workflow-overlay.ts does the work): GET
// api/workspaces/<ws>/workflow-overlay reads the overlay and checks what it read, POST on it saves a
// draft, and POST .../workflow-overlay/validate checks one (Preview), after changing one value in it,
// adding one step or removing one when the body says so (the page's form). startDashboard (src/dashboard.ts) answers them on both listeners
// (the remote one only for its listed Tailscale logins), behind the token or that listener's cookie,
// with the editor configured and without a query; anything else there is an empty 404, before the
// method's 405. The GET goes through the reads' route table (src/dashboard-reads.ts), the POSTs through handlePost's checks (that listener's exact Origin, the
// updating marker, JSON, the body's bound) with the Posts built here. Save tells no open page:
// another page sees the overlay at its next read of the workflow.
//
// The bodies are strict, their strings well-formed (no lone surrogate: each must encode to UTF-8 as
// it is). A refusal is {ok: false, error: {code, message}} with the editor's codes and fixed
// messages (OVERLAY_ERRORS, and overlay_invalid's); any other failure is internal_error, logged as one
// fixed line, so no exception, source text, path or other private value reaches the answer or the log.
import type { ServerResponse } from 'node:http';
import * as z from 'zod/v4';
import type { Post } from './dashboard-context.js';
import { FactoryError } from './errors.js';
import { internalError, sendJson, statusOf } from './http.js';
import { WORKFLOW_VALUE_PATTERN } from './workflow-edit.js';
import { ID_PATTERN } from './workflow-schema.js';
import { SHA256 } from './workflow-snapshot.js';
import { MAX_OVERLAY_BYTES, OVERLAY_ERRORS, openWorkflowOverlay, type OverlayService, previewWorkflowOverlay, saveWorkflowOverlay } from './workflow-overlay.js';

// The editor's settings: the service's Config, which Preview and Save check a draft with, and the
// settings folder (configDir()).
export type WorkflowEditor = OverlayService;

// The raw body of Preview and Save: the source's bound as a JSON string whose every character may
// take a six-byte escape, and room for the digest and the keys.
export const WORKFLOW_OVERLAY_BODY_BYTES = 6 * MAX_OVERLAY_BYTES + 1024;

// The refusals that reach the page as they are; any other failure is internal_error.
const PASSED: ReadonlySet<string> = new Set([...Object.keys(OVERLAY_ERRORS), 'overlay_invalid']);

// A string that encodes to UTF-8 as it is: no lone surrogate.
const text = z.string().refine((value) => !/\p{Cs}/u.test(value));
const id = z.string().regex(ID_PATTERN);
const VALIDATE_BODY = z.strictObject({
  content: text, change: z.strictObject({ at: z.string().regex(WORKFLOW_VALUE_PATTERN), value: z.union([text, z.number(), z.boolean()]).nullable() }).optional(),
  add: z.strictObject({ after: id, id, skill: id }).optional(), remove: id.optional(),
}).refine(({ change, add, remove }) => [change, add, remove].filter((edit) => edit !== undefined).length <= 1);
const SAVE_BODY = z.strictObject({ content: text, sha256: z.string().regex(SHA256).nullable() });
const VALIDATE_SHAPE = '{"content": string} with at most one of "change": {"at": <the place of a value of the form>, "value": string | number | boolean | null}, "add": {"after": <step ID>, "id": <step ID>, "skill": <skill name>} and "remove": <step ID>';
const SAVE_SHAPE = '{"content": string, "sha256": <64 lowercase hexadecimal digits> | null}';

// The editor's refusal as it is, or internal_error with one fixed log line for anything else.
function sanitized(error: unknown, what: 'read' | 'preview' | 'save'): FactoryError {
  if (error instanceof FactoryError && PASSED.has(error.code)) {
    return error;
  }
  console.error(`dashboard: the workflow editor's ${what} failed inside the factory.`);
  const failure = internalError();
  return new FactoryError(failure.code, failure.message);
}

// GET api/workspaces/<ws>/workflow-overlay: 200 {content, sha256, starter?, check}, or the refusal.
export function workflowOverlayRead(editor: WorkflowEditor): (res: ServerResponse, workspace: string) => Promise<void> {
  return async (res, workspace) => {
    let found;
    try {
      found = await openWorkflowOverlay(workspace, editor);
    } catch (error) {
      const refused = sanitized(error, 'read');
      sendJson(res, statusOf(refused.code), { ok: false, error: { code: refused.code, message: refused.message } });
      return;
    }
    sendJson(res, 200, found);
  };
}

// POST api/workspaces/<ws>/workflow-overlay/validate (validate) and POST
// api/workspaces/<ws>/workflow-overlay (Save), as handlePost runs them.
export function workflowOverlayPost(service: WorkflowEditor, workspace: string, validate: boolean): Post {
  const guarded = <T>(what: 'preview' | 'save', work: () => Promise<T>) => async (): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      throw sanitized(error, what);
    }
  };
  if (validate) {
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
