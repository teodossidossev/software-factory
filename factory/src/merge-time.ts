// Accept GitHub and GitLab merge timestamps, with a required offset and optional fraction.
const MERGE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/;

const isLeap = (year: number): boolean => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

function daysIn(year: number, month: number): number {
  if (month === 2) {
    return isLeap(year) ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

// Keep the host's timestamp spelling, including its offset and fractional precision.
export function mergeTime(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const match = MERGE_TIME.exec(value);
  if (match === null) {
    return undefined;
  }
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  if (month < 1 || month > 12 || day < 1 || day > daysIn(year, month) || hour > 23 || minute > 59 || second > 59) {
    return undefined;
  }
  if (match[7] !== undefined && (Number(match[7]) > 23 || Number(match[8]) > 59)) {
    return undefined;
  }
  return value;
}
