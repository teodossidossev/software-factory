// Detects provider usage limits and expired Claude logins.
// Read only the first line so a quoted failure farther down cannot trigger a park.

export type LimitProvider = 'claude' | 'codex';

export interface UsageLimit {
  provider: LimitProvider;
  // UTC ISO string. Null means no parsed reset.
  resets_at: string | null;
  // Omit kind for a usage limit.
  kind?: 'login';
}

// Queue retry delays when the provider gives no parsed reset time.
export const LIMIT_RETRY_MS = 30 * 60_000;
export const LOGIN_RETRY_MS = 2 * 60_000;

// Resolve once at the ISO observation time so the turn settlement and park record agree.
export function resolveParkLimit(limit: UsageLimit, at: string): { provider: LimitProvider; resets_at: string; kind?: 'login' } {
  const retry = limit.kind === 'login' ? LOGIN_RETRY_MS : LIMIT_RETRY_MS;
  return {
    provider: limit.provider, resets_at: limit.resets_at ?? new Date(Date.parse(at) + retry).toISOString(),
    ...(limit.kind === 'login' ? { kind: 'login' as const } : {}),
  };
}

const LOGIN_PHRASE = 'OAuth token has expired';
const LOGIN_STATUS = 401;
const LOGIN_STATUS_TEXT = /^(?:.*?\bAPI Error:\s*)?401(?!\w|\.\d)/;

// A structured HTTP status wins over the text. Null or missing status falls back to the first line.
export function loginExpired(text: string, status?: number | null): UsageLimit | undefined {
  const first = text.split('\n', 1)[0] ?? '';
  if (!first.includes(LOGIN_PHRASE)) {
    return undefined;
  }
  const statusSeen = status === undefined || status === null ? LOGIN_STATUS_TEXT.test(first.trimStart()) : status === LOGIN_STATUS;
  return statusSeen ? { provider: 'claude', resets_at: null, kind: 'login' } : undefined;
}

const PATTERNS: Record<LimitProvider, RegExp> = {
  claude: /hit your .*limit/i,
  codex: /usage limit|rate limit/i,
};

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

const RESETS = /resets\s+(?:([a-z]{3,9})\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([^)]+)\))?/i;
const TRY_AGAIN = /try again in\s+((?:\d+(?:\.\d+)?\s*[a-z]+(?:\s*,\s*|\s+and\s+|\s+)?)+)/i;
const UNIT_MS: Array<[RegExp, number]> = [
  [/^(d|days?)$/, 86_400_000],
  [/^(h|hrs?|hours?)$/, 3_600_000],
  [/^(m|mins?|minutes?)$/, 60_000],
  [/^(s|secs?|seconds?)$/, 1_000],
  [/^(ms|milliseconds?)$/, 1],
];

export function usageLimit(text: string, now: Date, source: LimitProvider): UsageLimit | undefined {
  const first = text.split('\n', 1)[0] ?? '';
  if (!PATTERNS[source].test(first)) {
    return undefined;
  }
  return { provider: source, resets_at: resetTime(first, now) };
}

// A parsed retry duration takes precedence over a reset time.
// In the named or process zone, roll a passed time to tomorrow or a passed date to next year.
export function resetTime(line: string, now: Date): string | null {
  const again = TRY_AGAIN.exec(line);
  if (again !== null) {
    const ms = durationMs(again[1]!);
    if (ms !== undefined) {
      return new Date(now.getTime() + ms).toISOString();
    }
  }
  const resets = RESETS.exec(line);
  if (resets === null) {
    return null;
  }
  const [, monthName, dayText, hourText, minuteText, meridiem, zoneText] = resets;
  let hour = Number(hourText);
  const minute = minuteText === undefined ? 0 : Number(minuteText);
  if (meridiem !== undefined) {
    if (hour < 1 || hour > 12) {
      return null;
    }
    hour = (hour % 12) + (meridiem.toLowerCase() === 'pm' ? 12 : 0);
  }
  if (hour > 23 || minute > 59) {
    return null;
  }
  const zone = knownZone(zoneText?.trim());
  const today = zonedDate(now, zone);
  if (monthName !== undefined) {
    const month = MONTHS.indexOf(monthName.slice(0, 3).toLowerCase());
    const day = Number(dayText);
    if (month < 0 || day < 1 || day > 31) {
      return null;
    }
    let at = zonedInstant(zone, today.year, month, day, hour, minute);
    if (at <= now.getTime()) {
      at = zonedInstant(zone, today.year + 1, month, day, hour, minute);
    }
    return new Date(at).toISOString();
  }
  let at = zonedInstant(zone, today.year, today.month, today.day, hour, minute);
  if (at <= now.getTime()) {
    at = zonedInstant(zone, today.year, today.month, today.day + 1, hour, minute);
  }
  return new Date(at).toISOString();
}

function durationMs(text: string): number | undefined {
  let total = 0;
  for (const [, amount, unit] of text.matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/gi)) {
    const factor = UNIT_MS.find(([pattern]) => pattern.test(unit!.toLowerCase()))?.[1];
    if (factor === undefined) {
      return undefined;
    }
    total += Number(amount) * factor;
  }
  return total > 0 ? Math.round(total) : undefined;
}

function knownZone(zone: string | undefined): string {
  if (zone !== undefined && zone !== '') {
    try {
      return new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone;
    } catch { // an unknown zone: the process's
    }
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

// Months are zero-based.
function zonedFields(ms: number, zone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
  }).formatToParts(new Date(ms));
  const get = (type: string): number => Number(parts.find((part) => part.type === type)?.value);
  return { year: get('year'), month: get('month') - 1, day: get('day'), hour: get('hour'), minute: get('minute'), second: get('second') };
}

function zonedDate(now: Date, zone: string): { year: number; month: number; day: number } {
  const { year, month, day } = zonedFields(now.getTime(), zone);
  return { year, month, day };
}

function offsetAt(ms: number, zone: string): number {
  const f = zonedFields(ms, zone);
  return Date.UTC(f.year, f.month, f.day, f.hour, f.minute, f.second) - Math.floor(ms / 1000) * 1000;
}

// Date.UTC normalizes overflow when moving to the next day.
function zonedInstant(zone: string, year: number, month: number, day: number, hour: number, minute: number): number {
  const wall = Date.UTC(year, month, day, hour, minute);
  let at = wall - offsetAt(wall, zone);
  // Recheck the offset at the converted instant because it can cross a DST transition.
  at = wall - offsetAt(at, zone);
  return at;
}
