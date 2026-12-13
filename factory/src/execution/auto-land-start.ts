// The start of a landing's update, claimed once across processes: the updater (sf update --landing, src/update.ts runLandingUpdate) claims
// it with its pid and start before it takes the record to updating; the automatic landing's pass (auto-land.ts #plannerWait) claims it as
// interrupted before it declares that the updater did not start. The claim is <id>.start next to the record, made by link() of a complete
// temporary file, so the first claim wins and a later one finds it whole: a live updater stays recorded as updating, and an interrupted landing
// never starts afterwards.
import { randomUUID } from 'node:crypto';
import { link, readFile, rm, writeFile } from 'node:fs/promises';
import { FactoryError } from '../errors.js';

export type StartClaim = { pid: number; start: string } | 'interrupted';

// The claim's file of a record (its <id>.json path): <id>.start, outside listLandings (which reads only <id>.json).
const claimPath = (recordPath: string): string => recordPath.replace(/\.json$/u, '.start');

// The claim made: undefined when this one won; else the claim found (null when it cannot be read: an unknown claimant, followed as one).
export async function claimStart(recordPath: string, claim: StartClaim): Promise<StartClaim | null | undefined> {
  const file = claimPath(recordPath);
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(claim), { mode: 0o600, flag: 'wx' });
  try {
    await link(temporary, file);
    return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally {
    await rm(temporary, { force: true });
  }
  return readClaim(file);
}

// The updater's claim, or a refusal (nothing written) when the start was claimed already: declared interrupted, or another updater's.
export async function claimUpdaterStart(recordPath: string, updater: { pid: number; start: string }): Promise<void> {
  const found = await claimStart(recordPath, updater);
  if (found !== undefined) {
    throw new FactoryError('landing_not_updatable', `The landing's update was claimed already (${found === 'interrupted' ? 'declared interrupted: the updater did not start in time' : 'by another updater'}).`);
  }
}

async function readClaim(file: string): Promise<StartClaim | null> {
  const value: unknown = await readFile(file, 'utf8').then((text) => JSON.parse(text) as unknown, () => null);
  if (value === 'interrupted') return value;
  const updater = value as { pid?: unknown; start?: unknown } | null;
  return typeof updater?.pid === 'number' && Number.isInteger(updater.pid) && updater.pid > 0 && typeof updater.start === 'string' ? { pid: updater.pid, start: updater.start } : null;
}
