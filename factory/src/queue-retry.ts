// Backoff for a queued start whose fetch failed.
import { type Notification, withNotifyMode } from './notify.js';
import type { NotifyMode } from './registry.js';

export const RETRY_CODE = 'fetch_failed';
// Repeat the last delay until the start succeeds or the entry leaves the queue.
const RETRY_MINUTES = [5, 10, 15] as const;

// retries counts failed attempts from one. The delay is in milliseconds.
export function retryDelayMs(retries: number): number {
  return RETRY_MINUTES[Math.min(Math.max(retries, 1), RETRY_MINUTES.length) - 1]! * 60_000;
}

export function retryPending(entry: { retry_at?: string | undefined }, now: number): boolean {
  return entry.retry_at !== undefined && Date.parse(entry.retry_at) > now;
}

export function fetchRetryNotification(workspace: string, ticket: string, base: string, mode: NotifyMode): Notification | undefined {
  const full: Notification = { title: `${ticket}: start failed`, body: `${ticket} could not fetch ${base}; the queue tries again`, priority: 'default', tags: 'warning' };
  return withNotifyMode(full, mode, `${workspace} · ${RETRY_CODE}`);
}
