// HTTP helpers for the MCP endpoint and dashboard.
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { FactoryError } from './errors.js';

export const LOOPBACK_HOST = '127.0.0.1';

export function listen(server: Server, port: number, setting: string): Promise<AddressInfo> {
  return new Promise<AddressInfo>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      reject(error.code === 'EADDRINUSE'
        ? new FactoryError('port_in_use', `Port ${port} on ${LOOPBACK_HOST} is already in use. Set ${setting} to a free port.`)
        : error);
    };
    server.once('error', onError);
    server.listen(port, LOOPBACK_HOST, () => {
      server.off('error', onError);
      resolve(server.address() as AddressInfo);
    });
  });
}

export function sendJson(res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers }).end(JSON.stringify(value));
}

// timingSafeEqual requires equal lengths. Hash both secrets before comparing their digests.
export function sameSecret(given: string, expected: string): boolean {
  const digest = (text: string): Buffer => createHash('sha256').update(text, 'utf8').digest();
  return timingSafeEqual(digest(given), digest(expected));
}

// Keep internal failure details in logs. Send only a generic message to the client.
export function internalError(message = 'The request failed inside the factory.'): { code: 'internal_error'; message: string } {
  return { code: 'internal_error', message };
}

export const ERROR_STATUS: Readonly<Record<string, number>> = {
  // Use the literal to avoid an import cycle through update.ts and runner.ts.
  update_in_progress: 409,
  invalid_state: 409, turn_running: 409, rebase_in_progress: 409, review_off: 409, runner_active: 409,
  job_exists: 409, job_active: 409, job_limit: 409, task_draft: 409, checkout_dirty: 409, branch_exists: 409, branch_changed: 409, branch_missing: 409, worktree_exists: 409,
  worktree_missing: 409, sensitive_unacknowledged: 409, ticket_exists: 409, workspace_exists: 409, workspace_busy: 409,
  job_not_found: 404, workspace_not_found: 404, task_not_found: 404,
  task_changed: 409,
  plan_approval_required: 409,
  jira_plan_conflict: 409, jira_plan_missing: 409,
  check_running: 409,
  restart_refused: 409,
  checkout_busy: 409, handover_refused: 409, handover_mismatch: 409, checkout_changing: 409, checkout_moved: 409,
  takeback_changed: 409, takeback_switch_failed: 409, branch_in_checkout: 409, not_pushed: 409, handed_over: 409, handover_interrupted: 409, ask_interrupted: 409,
  quick_fix_unavailable: 409,
  screenshots_unconfirmable: 409,
  decision_batch_stale: 409,
  invalid_content: 400, invalid_ticket: 400, invalid_name: 400, workspace_invalid: 400,
  skill_not_installed: 400,
  invalid_request: 400,
  mr_not_mergeable: 409, mr_check_failed: 409, runner_stopping: 409, mr_not_open: 409, mr_token_missing: 409, mr_host_unsupported: 409, mr_host_changed: 409, mr_text_missing: 409,
  continues_no_open_mr: 409,
  mr_auth_failed: 502, mr_host_error: 502, mr_host_unreachable: 502,
  mr_text_invalid: 400, branch_locked: 409, base_unrelated: 409,
  push_check_failed: 502,
  digest_running: 409, invalid_digest_settings: 400,
  builds_on_not_ready: 409, builds_on_not_merged: 409, builds_on_not_moved: 409,
  already_queued: 409, not_queued: 409, invalid_limit: 400, invalid_position: 400, invalid_rule: 400,
  attachment_type: 400, attachment_too_large: 413, attachment_limit: 409, attachment_missing: 400, attachment_invalid: 409,
  rules_over_budget: 409,
  invalid_chat_link: 400,
  planner_starting: 409, planning_copy_missing: 409, planning_copy_unsafe: 409, planning_copy_untrusted: 409,
  issue_import_off: 409, issue_key_invalid: 400, issue_key_not_allowed: 403, issue_import_refused: 403, issue_import_unavailable: 503, issue_not_found: 404, issue_import_failed: 502,
  day_not_found: 404, invalid_row: 400, invalid_date: 400, command_local_only: 403,
  worklog_off: 409, day_not_open: 409, run_busy: 409, worklog_command_missing: 409, invalid_worklog_settings: 400, worklog_unreadable: 409,
  worklog_jira_unset: 409, day_busy: 409,
  overlay_invalid: 400, overlay_unsafe: 409, overlay_changed: 409, overlay_too_large: 413,
};

export function statusOf(code: string, fallback = 500): number {
  return Object.hasOwn(ERROR_STATUS, code) ? ERROR_STATUS[code]! : fallback;
}
