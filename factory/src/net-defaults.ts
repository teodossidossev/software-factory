// Give Node's IPv4 fallback time to connect on slow links when IPv6 is unreachable.
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';

export const CONNECT_ATTEMPT_MS = 2500;

export function applyNetDefaults(): void {
  setDefaultAutoSelectFamilyAttemptTimeout(CONNECT_ATTEMPT_MS);
}
