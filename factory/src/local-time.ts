// The local time of a stored timestamp, and the local days and weeks it falls in. The factory stores
// every time as ISO 8601 UTC (jobs.ts now()); what it prints for the user is the time of the zone the
// sf process runs in.
const pad = (value: number): string => String(value).padStart(2, '0');

// The local day of a time as "YYYY-MM-DD".
export const dateOf = (date: Date): string => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

// The Monday that starts the local week of a time, as "YYYY-MM-DD".
export function mondayOf(ts: string | Date): string {
  const date = new Date(ts);
  return dateOf(new Date(date.getFullYear(), date.getMonth(), date.getDate() - ((date.getDay() + 6) % 7)));
}

// The first Monday of a window of weeks that ends with the local week of a time, which counts as one.
export function firstMonday(ts: string | Date, weeks: number): string {
  const [year, month, day] = mondayOf(ts).split('-').map(Number) as [number, number, number];
  return dateOf(new Date(year, month - 1, day - 7 * (weeks - 1)));
}

// "YYYY-MM-DD HH:MM:SS" of a stored timestamp in local time; undefined when it is not a string
// that parses as a time.
export function localTime(ts: unknown): string | undefined {
  if (typeof ts !== 'string') {
    return undefined;
  }
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) {
    return undefined;
  }
  return `${dateOf(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
