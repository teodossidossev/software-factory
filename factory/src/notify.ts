// Notify locally via notify-send and remotely via ntfy. Brief mode limits the body
// sent to ntfy, while the desktop shows the full message.
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { sitsOnPart } from './builds-on.js';
import { pushedBranch } from './continues.js';
import { withoutHostTokens } from './forge.js';
import { AUTO_LAND_TITLES, type AutoLandAction } from './job-events.js';
import type { Job, JobState, JobStore } from './jobs.js';
import { now, statesWith } from './jobs.js';
import type { LastReviewRecord } from './last-review.js';
import { localTime } from './local-time.js';
import { HANDOFF_OFF_CODE, type NotifyMode } from './registry.js';
import { type CheckRecord, recordCounts, recordVerdict } from './task-check.js';
import { turnLimitLine } from './turn-limit.js';
import type { WorkflowArbitrationNoticeV1 } from './workflow-decision-records.js';

const DESKTOP_TIMEOUT_MS = 5_000;
const NTFY_TIMEOUT_MS = 10_000;
export const NTFY_RETRY_MS = 3_000;
export const NOTIFIED_STATES = statesWith('notified');
const PROVIDER_NAMES = { claude: 'Claude', codex: 'Codex' } as const;

export interface NotifyConfig {
  desktop: boolean;
  iterations: boolean;
  ntfyUrl: string | undefined;
  ntfyToken: string | undefined;
  ntfyRetryMs?: number;
}

export interface Notification {
  title: string;
  body: string;
  ntfyBody?: string;
  priority: 'high' | 'default' | 'low';
  tags: string;
  click?: string; // Page ntfy opens on tap.
}

const ACT_STATES: readonly JobState[] = [...statesWith('waiting'), 'failed'];

export function jobPriority(state: JobState): 'high' | 'low' {
  return ACT_STATES.includes(state) ? 'high' : 'low';
}

export type NotifyModeOf = (workspace: string) => Promise<NotifyMode>;

// Treat error.code as untrusted text. Send a generic label if it fails the format check.
const ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;

export function briefJobBody(job: Job): string {
  const code = job.error?.code;
  return code === undefined ? job.workspace : `${job.workspace} · ${ERROR_CODE.test(code) ? code : 'error'}`;
}

// Brief mode preserves Click, which carries an opaque planner session URL.
export function withNotifyMode(notification: Notification, mode: NotifyMode, brief: string): Notification | undefined {
  if (mode === 'off') {
    return undefined;
  }
  return mode === 'brief' ? { ...notification, ntfyBody: brief } : notification;
}

export interface ChannelResult {
  channel: 'desktop' | 'ntfy';
  status: 'sent' | 'skipped' | 'failed';
  message: string;
}

export function notifyConfig(env: NodeJS.ProcessEnv = process.env): NotifyConfig {
  return {
    desktop: env.SF_DESKTOP_NOTIFY !== 'off',
    iterations: env.SF_NOTIFY_ITERATIONS === 'on',
    ntfyUrl: env.SF_NTFY_URL || undefined,
    ntfyToken: env.SF_NTFY_TOKEN || undefined,
  };
}

export function notifiedStates(config: NotifyConfig): readonly JobState[] {
  return config.iterations ? [...NOTIFIED_STATES, 'awaiting_review'] : NOTIFIED_STATES;
}

export function jobNotification(job: Job, extra: string[] = [], lastReview?: string): Notification {
  const withNote = (line: string): string => (lastReview === undefined ? line : `${line} · ${lastReview}`);
  const turnLimit = turnLimitLine(job);
  const lines = turnLimit !== undefined ? [turnLimit, ...extra] : extra;
  const readyToSubmit = (job.state === 'ready_for_human_review' || job.state === 'handed_over') && job.builds_on !== null && !sitsOnPart(job);
  if (job.state === 'awaiting_review') {
    return {
      title: `${job.ticket}: ${job.state}`,
      body: [`Report and Patch of iteration ${job.iteration} are ready for the reviewers`, ...lines].slice(0, 3).join('\n'),
      priority: jobPriority(job.state),
      tags: 'eyes',
    };
  }
  if (job.state === 'paused') {
    const step = job.paused?.from === 'running_step' || job.paused?.step === 'workflow_step' ? 'workflow step' : job.paused?.step;
    return {
      title: `${job.ticket}: paused`,
      body: [`branch: ${job.branch}`, step !== undefined && step !== null ? `Paused during the ${step}; Resume goes on from there.` : 'Paused; Resume goes on from there.', ...lines].slice(0, 3).join('\n'),
      priority: jobPriority(job.state),
      tags: 'pause_button',
    };
  }
  if (job.state === 'waiting_limit') {
    const limit = job.limit;
    const until = limit !== undefined ? localTime(limit.resets_at)?.slice(11, 16) : undefined;
    return {
      title: `${job.ticket}: waiting for limits`,
      body: [`Usage limit (${limit !== undefined ? PROVIDER_NAMES[limit.provider] : 'unknown'}): parked until ${until ?? 'the reset'}`, `branch: ${job.branch}`, ...lines].slice(0, 3).join('\n'),
      priority: jobPriority(job.state),
      tags: 'hourglass',
    };
  }
  if (job.state === 'handed_over') {
    return {
      title: readyToSubmit ? `${job.ticket}: ready to submit` : `${job.ticket}: in your checkout`,
      body: [withNote(`in your checkout on ${job.branch}`), ...(job.error !== undefined ? [`${job.error.code}: ${job.error.message}`] : []), ...lines].slice(0, 3).join('\n'),
      priority: jobPriority(job.state),
      tags: 'eyes',
    };
  }
  if (job.state === 'completed') {
    return {
      title: `${job.ticket}: workflow completed`,
      body: job.completion_note ?? 'The results are on the job page.',
      priority: jobPriority(job.state),
      tags: 'white_check_mark',
    };
  }
  // Omit the reason when hand-over is disabled to leave room for file details in the body.
  const skipped = job.state === 'ready_for_human_review' && job.handoff_skipped !== undefined && job.handoff_skipped.code !== HANDOFF_OFF_CODE ? [job.handoff_skipped.message] : [];
  const branch = `branch: ${job.state === 'pushed' ? pushedBranch(job) : job.branch}`;
  const body = [job.state === 'ready_for_human_review' ? withNote(branch) : branch, ...(job.error !== undefined ? [`${job.error.code}: ${job.error.message}`] : []), ...skipped, ...lines].slice(0, 3);
  const mr = job.state === 'pushed' && job.mr !== null && job.mr !== undefined ? job.mr : undefined;
  return {
    title: mr !== undefined ? `${job.ticket}: merge request #${mr.number} ${mr.state === 'open' ? 'opened' : mr.state}` : readyToSubmit ? `${job.ticket}: ready to submit` : `${job.ticket}: ${job.state}`,
    body: body.join('\n'),
    priority: jobPriority(job.state),
    tags: job.state === 'pushed' ? 'white_check_mark' : job.state === 'ready_for_human_review' ? 'eyes' : 'warning',
  };
}

export function testNotification(at: string): Notification {
  const job: Job = {
    workspace: 'test', ticket: 'SF-TEST', branch: 'SF-TEST-notification', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, worktree: null, prepared_commit: null,
    target_commit: null, mr_attempts: 0, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state: 'needs_human', iteration: 0, session_id: null, mr: null, created_at: at, updated_at: at,
  };
  return jobNotification(job, ['A test notification from sf notify-test']);
}

export function limitResetNotification(resumed: number, waiting: number): Notification {
  const jobs = (count: number): string => `${count} job${count === 1 ? '' : 's'}`;
  const parts = [...(resumed > 0 ? [`${jobs(resumed)} resumed`] : []), ...(waiting > 0 ? [`${jobs(waiting)} ${waiting === 1 ? 'waits' : 'wait'} for you`] : [])];
  return { title: 'Usage limit reset', body: `Usage limit reset: ${parts.join(', ')}`, priority: 'low', tags: 'hourglass' };
}

export function taskCheckNotification(record: CheckRecord): Notification | undefined {
  const verdict = recordVerdict(record);
  if (verdict === 'ready') {
    return undefined;
  }
  if (verdict === 'failed') {
    return { title: `${record.ticket}: plan check failed`, body: (record.error ?? 'unknown error').split(/\r?\n/)[0]!, priority: 'default', tags: 'warning' };
  }
  const counts = recordCounts(record);
  return { title: `${record.ticket}: plan not ready`, body: `${counts.blocker} blocker, ${counts.major} major · ${record.workspace}`, priority: 'default', tags: 'warning' };
}

// Failure details may contain repository text. Send only the workspace in a brief failure.
function briefTaskCheckBody(record: CheckRecord, full: Notification): string {
  return recordVerdict(record) === 'failed' ? record.workspace : full.body;
}

// Log send failures without rejecting or appending job events.
export async function notifyTaskCheck(record: CheckRecord, config: NotifyConfig, notifyModeOf: NotifyModeOf, send: typeof sendNotification = sendNotification): Promise<void> {
  const full = taskCheckNotification(record);
  if (full === undefined) {
    return;
  }
  try {
    const notification = withNotifyMode(full, await notifyModeOf(record.workspace), briefTaskCheckBody(record, full));
    if (notification === undefined) {
      return;
    }
    for (const result of await send(notification, config)) {
      if (result.status === 'failed') {
        console.error(`${record.workspace}/${record.ticket}: plan-check notification via ${result.channel} failed: ${result.message}`);
      }
    }
  } catch (error) {
    console.error(error);
  }
}

// Keep digests to counts so they can be sent without revealing project details.
export function digestNotification(counts: { landed: number; impact: number }): Notification {
  return { title: 'Morning digest ready', body: `Morning digest ready: ${counts.landed} landed, ${counts.impact} of mine need attention`, priority: 'default', tags: 'newspaper' };
}

// Supply token-free health details. The notification sends this text as part of its body.
export function healthNotification(check: { label: string; detail: string }, turned: 'down' | 'ok'): Notification {
  const detail = check.detail.replace(/\s+/g, ' ').trim().slice(0, 300);
  return turned === 'down'
    ? { title: `Factory health: ${check.label} is down`, body: detail === '' ? `${check.label} is down` : detail, priority: 'high', tags: 'rotating_light' }
    : { title: `Factory health: ${check.label} is ok again`, body: detail === '' ? `${check.label} is ok again` : detail, priority: 'default', tags: 'white_check_mark' };
}

const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function plannerNotification(workspace: string, permission: boolean, sessionId: string | undefined, ticket?: string): Notification {
  const waits = permission ? 'waits for a permission' : 'waits for you';
  return {
    title: ticket !== undefined ? `${ticket}: planner ${waits}` : `Planner ${waits}`,
    body: workspace,
    priority: 'high',
    tags: 'speech_balloon',
    ...(sessionId !== undefined && SESSION_ID.test(sessionId) ? { click: `https://claude.ai/code/${sessionId}` } : {}),
  };
}

async function findExecutable(name: string, path: string | undefined): Promise<string | undefined> {
  for (const dir of (path ?? '').split(delimiter).filter((entry) => entry !== '')) {
    try {
      await access(join(dir, name), constants.X_OK);
      return join(dir, name);
    } catch { // not here or not executable: the next PATH directory
    }
  }
  return undefined;
}

async function desktop(notification: Notification, config: NotifyConfig): Promise<ChannelResult> {
  if (!config.desktop) {
    return { channel: 'desktop', status: 'skipped', message: 'SF_DESKTOP_NOTIFY=off' };
  }
  const executable = await findExecutable('notify-send', process.env.PATH);
  if (executable === undefined) {
    return { channel: 'desktop', status: 'skipped', message: 'notify-send is not on PATH' };
  }
  const { SF_NTFY_TOKEN: _token, ...env } = withoutHostTokens();
  return new Promise((resolve) => {
    const child = spawn(executable, ['--app-name=Software Factory', notification.title, notification.body], {
      env, stdio: ['ignore', 'ignore', 'pipe'], timeout: DESKTOP_TIMEOUT_MS,
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.once('error', (error) => resolve({ channel: 'desktop', status: 'failed', message: error.message }));
    child.once('close', (code) => {
      resolve(code === 0
        ? { channel: 'desktop', status: 'sent', message: 'notify-send succeeded' }
        : { channel: 'desktop', status: 'failed', message: `notify-send exited with ${code ?? 'a timeout'}: ${stderr.trim().slice(0, 300)}`.trim() });
    });
  });
}

async function ntfyPost(notification: Notification, url: string, token: string | undefined): Promise<{ ok: boolean; status: number } | { error: string }> {
  try {
    const response = await fetch(url, {
      method: 'POST',
      body: notification.ntfyBody ?? notification.body,
      headers: {
        Title: notification.title,
        Priority: notification.priority,
        Tags: notification.tags,
        ...(notification.click !== undefined ? { Click: notification.click } : {}),
        ...(token !== undefined ? { Authorization: `Bearer ${token}` } : {}),
      },
      signal: AbortSignal.timeout(NTFY_TIMEOUT_MS),
    });
    // Keep the HTTP status if cancelling the response body fails. A retry could send twice.
    await response.body?.cancel().catch(() => undefined);
    return { ok: response.ok, status: response.status };
  } catch (error) {
    const cause = (error as { cause?: { code?: string } }).cause?.code;
    return { error: `${(error as Error).message}${cause !== undefined ? ` (${cause})` : ''}`.replace(/\s+/g, ' ').trim() };
  }
}

// Retry once when no HTTP response arrives. Any HTTP status ends the attempt.
async function ntfy(notification: Notification, config: NotifyConfig): Promise<ChannelResult> {
  if (config.ntfyUrl === undefined) {
    return { channel: 'ntfy', status: 'skipped', message: 'SF_NTFY_URL is not set' };
  }
  let attempt = await ntfyPost(notification, config.ntfyUrl, config.ntfyToken);
  const retried = 'error' in attempt;
  if (retried) {
    await sleep(config.ntfyRetryMs ?? NTFY_RETRY_MS);
    attempt = await ntfyPost(notification, config.ntfyUrl, config.ntfyToken);
  }
  if ('error' in attempt) {
    return { channel: 'ntfy', status: 'failed', message: `${attempt.error} (after a retry)` };
  }
  if (!attempt.ok) {
    return { channel: 'ntfy', status: 'failed', message: `HTTP ${attempt.status}${retried ? ' (after a retry)' : ''}` };
  }
  return { channel: 'ntfy', status: 'sent', message: `HTTP ${attempt.status}${retried ? ', after a retry' : ''}` };
}

export async function sendNotification(notification: Notification, config: NotifyConfig, channels: readonly ChannelResult['channel'][] = ['desktop', 'ntfy']): Promise<ChannelResult[]> {
  return Promise.all(channels.map((channel) => (channel === 'desktop' ? desktop(notification, config) : ntfy(notification, config))));
}

export function arbitrationNotification(notice: Pick<WorkflowArbitrationNoticeV1, 'workspace' | 'ticket' | 'category' | 'action' | 'waived_ids' | 'ledger_ids'>): Notification {
  // Prefer ledger IDs because sf settle accepts those.
  const named = notice.waived_ids.map((id) => notice.ledger_ids?.[id] ?? id);
  const waived = named.length === 0 ? [] : [`Waived: ${named.join(', ')}`];
  return { title: 'Workflow arbitration', body: [`${notice.ticket}: ${notice.action} at ${notice.category}`, ...waived, notice.workspace].join('\n'), priority: 'low', tags: 'eyes' };
}

// Resume pending and failed channels without resending channels marked sent. A crash
// mid-send can duplicate a notice. Send failures return channel statuses.
export async function sendArbitrationNotice(notice: WorkflowArbitrationNoticeV1, config: NotifyConfig, notifyModeOf: NotifyModeOf, send: typeof sendNotification = sendNotification): Promise<WorkflowArbitrationNoticeV1['channels']> {
  const channels = { ...notice.channels };
  const due = (['desktop', 'ntfy'] as const).filter((channel) => channels[channel] === 'pending' || channels[channel] === 'failed');
  if (due.length === 0) {
    return channels;
  }
  try {
    const notification = withNotifyMode(arbitrationNotification(notice), await notifyModeOf(notice.workspace), notice.workspace);
    if (notification === undefined) {
      due.forEach((channel) => (channels[channel] = 'off'));
      return channels;
    }
    for (const result of await send(notification, config, due)) {
      channels[result.channel] = result.status === 'sent' ? 'sent' : result.status === 'skipped' ? 'off' : 'failed';
      if (result.status === 'failed') {
        console.error(`${notice.workspace}/${notice.ticket}: the arbiter's notification via ${result.channel} failed: ${result.message}`);
      }
    }
  } catch (error) {
    console.error(error);
    due.forEach((channel) => (channels[channel] = 'failed'));
  }
  return channels;
}

export function lastReviewNote(record: LastReviewRecord | undefined): string | undefined {
  if (record === undefined) {
    return undefined;
  }
  return 'error' in record ? 'last review failed' : `last review: ${record.comments.length} comment${record.comments.length === 1 ? '' : 's'}`;
}

const LANDING_ACT: readonly AutoLandAction[] = ['refused', 'held'];

// The caller supplies detail scrubbed and on one line.
export function landingNotification(workspace: string, ticket: string, action: AutoLandAction, detail: string): Notification {
  const high = LANDING_ACT.includes(action);
  return {
    title: `${ticket}: ${AUTO_LAND_TITLES[action]}`, body: [detail, workspace].filter((line) => line !== '').join('\n'),
    priority: high ? 'high' : 'low', tags: high ? 'warning' : 'rocket',
  };
}

// Send failures are logged and the promise resolves.
export function landingNotifier(config: NotifyConfig, notifyModeOf: NotifyModeOf, send: typeof sendNotification = sendNotification): (workspace: string, ticket: string, action: AutoLandAction, detail: string) => Promise<void> {
  return async (workspace, ticket, action, detail) => {
    try {
      const notification = withNotifyMode(landingNotification(workspace, ticket, action, detail), await notifyModeOf(workspace), `${workspace} · ${action}`);
      if (notification === undefined) {
        return;
      }
      for (const result of await send(notification, config)) {
        if (result.status === 'failed') {
          console.error(`${workspace}/${ticket}: the automatic landing's notification via ${result.channel} failed: ${result.message}`);
        }
      }
    } catch (error) {
      console.error(error);
    }
  };
}

// Pass this exact array to suppress an otherwise eligible notification.
export const SILENT_LINES: string[] = Object.freeze([]) as unknown as string[];

const LAST_REVIEW_STATES: readonly JobState[] = ['handed_over', 'ready_for_human_review'];

// The runner can await this before exit. Failed channels are recorded in events.jsonl,
// and failures in the listener are logged without rejecting.
export function stateNotifier(
  config: NotifyConfig, jobs: Pick<JobStore, 'appendEvent' | 'readLastReview'>, notifyModeOf: NotifyModeOf, send: typeof sendNotification = sendNotification,
): (job: Job, from: JobState | null, lines?: string[]) => Promise<void> {
  const states = notifiedStates(config);
  return (job, _from, lines) => {
    if (!states.includes(job.state) || lines === SILENT_LINES) {
      return Promise.resolve();
    }
    return (async () => {
      const mode = await notifyModeOf(job.workspace);
      const record = mode !== 'off' && LAST_REVIEW_STATES.includes(job.state)
        ? await jobs.readLastReview(job.workspace, job.ticket, job.iteration).catch(() => undefined) : undefined;
      const full = jobNotification(job, lines, lastReviewNote(record));
      // A recovered branch can land automatically, so give it low priority.
      const recovered = job.state === 'ready_for_human_review' && job.landing_recovery !== undefined ? { ...full, priority: 'low' as const } : full;
      const notification = withNotifyMode(recovered, mode, briefJobBody(job));
      if (notification === undefined) {
        return;
      }
      for (const result of await send(notification, config)) {
        if (result.status === 'failed') {
          await jobs.appendEvent(job.workspace, job.ticket, {
            ts: now(), iteration: job.iteration, type: 'notify_failed', channel: result.channel, message: result.message,
          });
        }
      }
    })().catch((error: unknown) => console.error(error));
  };
}
