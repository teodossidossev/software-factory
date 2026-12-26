// Record human review roots on landed merge requests without keeping comment text.
// Archive stages the record before moving the job. The drain works on archived jobs
// outside the job lock.
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import { readOwnFile } from './decision-settings.js';
import { FactoryError } from './errors.js';
import { chooseForge, type Forge, type ForgeKind, forgeOfChoice, type ForgeSettings } from './forge.js';
import type { JobDir, JobStore } from './jobs.js';
import { type Landing, landingIdentity, mrIdentity, type MrIdentity, ofProject, originProject } from './landings.js';
import { originUrl } from './mr.js';
import type { Workspace } from './registry.js';

export const FINDINGS_FILE = 'mr-findings.json';
export const FINDINGS_MAX_ATTEMPTS = 3;
export const DRAIN_BATCH = 10;
export const FINDINGS_READ_MS = 60_000;

export type FindingsStatus = 'pending' | 'complete' | 'gap';

export interface FindingsRoot {
  id: string;
  created_at: string;
}

export interface FindingsRecord {
  version: 1;
  created_at: string;
  // Null if the landing has no usable MR key.
  mr_key: string | null;
  observed_at: string;
  // Host merge time, or observed_at if unknown.
  cutoff: string;
  attempts: number;
  attempted_at: string | null;
  status: FindingsStatus;
  // Only complete records have roots, oldest first. A complete record can have none.
  roots: FindingsRoot[];
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isTime = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));
const KEY = /^(github|gitlab):([^/\s]+)\/(.+)#([1-9]\d*)$/;

export function keyParts(key: string): Pick<MrIdentity, 'kind' | 'host' | 'project' | 'number'> | undefined {
  const match = KEY.exec(key);
  const number = match === null ? NaN : Number(match[4]);
  return match === null || !Number.isSafeInteger(number) ? undefined : { kind: match[1] as ForgeKind, host: match[2]!, project: match[3]!, number };
}

export function findingsRecord(value: unknown): FindingsRecord | undefined {
  if (!isObject(value) || value.version !== 1 || !isTime(value.created_at) || !isTime(value.observed_at) || !isTime(value.cutoff)) {
    return undefined;
  }
  const { mr_key: key, attempts, attempted_at: attemptedAt, status, roots } = value;
  if ((key !== null && (typeof key !== 'string' || keyParts(key) === undefined)) || !Number.isSafeInteger(attempts) || (attempts as number) < 0
    || (attemptedAt !== null && !isTime(attemptedAt)) || (status !== 'pending' && status !== 'complete' && status !== 'gap') || !Array.isArray(roots)) {
    return undefined;
  }
  if ((key === null && status !== 'gap') || (status !== 'complete' && roots.length > 0)) {
    return undefined;
  }
  const kept: FindingsRoot[] = [];
  for (const root of roots) {
    if (!isObject(root) || typeof root.id !== 'string' || root.id === '' || !isTime(root.created_at)) {
      return undefined;
    }
    kept.push({ id: root.id, created_at: root.created_at });
  }
  return { version: 1, created_at: value.created_at, mr_key: key as string | null, observed_at: value.observed_at, cutoff: value.cutoff, attempts: attempts as number, attempted_at: attemptedAt as string | null, status, roots: kept };
}

// Compare times by instant so equivalent offsets match.
export function recordOfLanding(record: FindingsRecord, createdAt: string, landing: Pick<Landing, 'ts' | 'mr'>): boolean {
  return Date.parse(record.created_at) === Date.parse(createdAt) && Date.parse(record.observed_at) === Date.parse(landing.ts)
    && record.mr_key === (landingIdentity(landing.mr)?.key ?? null);
}

// Return undefined for a missing file and 'invalid' for an unreadable or malformed one.
export async function readFindings(dir: string): Promise<FindingsRecord | 'invalid' | undefined> {
  let text: string | undefined;
  try {
    text = await readOwnFile(join(dir, FINDINGS_FILE));
  } catch { // linked, not a regular file or unreadable: invalid
    return 'invalid';
  }
  if (text === undefined) {
    return undefined;
  }
  try {
    return findingsRecord(JSON.parse(text)) ?? 'invalid';
  } catch { // not JSON: invalid
    return 'invalid';
  }
}

export async function writeFindings(dir: string, record: FindingsRecord): Promise<void> {
  const ordered: FindingsRecord = {
    version: 1, created_at: record.created_at, mr_key: record.mr_key, observed_at: record.observed_at, cutoff: record.cutoff,
    attempts: record.attempts, attempted_at: record.attempted_at, status: record.status, roots: record.roots.map((root) => ({ id: root.id, created_at: root.created_at })),
  };
  await writeFileAtomic(join(dir, FINDINGS_FILE), Buffer.from(`${JSON.stringify(ordered, null, 2)}\n`));
}

export interface FindingsPorts {
  jobs: JobStore;
  resolve(name: string): Promise<Workspace>;
  forge: ForgeSettings;
}

interface Due {
  workspace: string;
  name: string;
  dir: string;
  record: FindingsRecord;
}

const errorCode = (error: unknown): string => (error instanceof FactoryError ? error.code : 'read_failed');

export class MrFindings {
  readonly #ports: () => FindingsPorts;
  readonly #now: () => Date;
  #running: Promise<void> | undefined;

  constructor(ports: () => FindingsPorts, now: () => Date = () => new Date()) {
    this.#ports = ports;
    this.#now = now;
  }

  // Concurrent calls share one drain. Failures are logged and the promise resolves.
  drain(): Promise<void> {
    if (this.#running === undefined) {
      this.#running = this.#drain().catch((error: unknown) => {
        console.error(`The drain of the MR findings records failed (${errorCode(error)}); the next pass tries again.`);
      }).finally(() => {
        this.#running = undefined;
      });
    }
    return this.#running;
  }

  async #drain(): Promise<void> {
    const ports = this.#ports();
    const due: Due[] = [];
    for (const dir of await ports.jobs.listAll()) {
      if (!dir.archived) {
        continue;
      }
      const path = ports.jobs.dir(dir.workspace, dir.name);
      const record = await readFindings(path);
      if (record === undefined || record === 'invalid' || record.status !== 'pending') {
        continue;
      }
      // A crash during the final read can leave an exhausted record pending.
      if (record.attempts >= FINDINGS_MAX_ATTEMPTS) {
        await this.#write(dir, path, { ...record, status: 'gap' });
        continue;
      }
      due.push({ workspace: dir.workspace, name: dir.name, dir: path, record });
    }
    const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
    due.sort((a, b) => Date.parse(a.record.cutoff) - Date.parse(b.record.cutoff) || order(a.workspace, b.workspace) || order(a.name, b.name));
    for (const entry of due.slice(0, DRAIN_BATCH)) {
      await this.#attempt(ports, entry);
    }
  }

  async #write(dir: Pick<JobDir, 'workspace' | 'name'>, path: string, record: FindingsRecord): Promise<boolean> {
    try {
      await writeFindings(path, record);
      return true;
    } catch (error) {
      console.error(`${dir.workspace}/${dir.name}: its MR findings record could not be written (${(error as NodeJS.ErrnoException).code ?? 'write_failed'}).`);
      return false;
    }
  }

  async #attempt(ports: FindingsPorts, entry: Due): Promise<void> {
    const parts = keyParts(entry.record.mr_key!)!;
    const workspace = await ports.resolve(entry.workspace).catch(() => undefined);
    const origin = workspace === undefined ? undefined : await originUrl(workspace.workCheckout).catch(() => undefined);
    const choice = workspace === undefined ? undefined : chooseForge(origin, ports.forge);
    const attempted: FindingsRecord = { ...entry.record, attempts: entry.record.attempts + 1, attempted_at: this.#now().toISOString() };
    const exhausted = attempted.attempts >= FINDINGS_MAX_ATTEMPTS;
    if (choice === undefined || !choice.ok || origin === undefined) {
      await this.#write(entry, entry.dir, exhausted ? { ...attempted, status: 'gap' } : attempted);
      return;
    }
    // Decode the origin path before the forge encodes it for API requests.
    const project = originProject(choice, origin);
    if (project === undefined || !ofProject(parts, choice, origin)) {
      await this.#write(entry, entry.dir, { ...entry.record, status: 'gap' });
      return;
    }
    // Persist the attempt before calling the host so a crash cannot reset the retry count.
    if (!(await this.#write(entry, entry.dir, attempted))) {
      return;
    }
    let roots: FindingsRoot[];
    try {
      roots = await this.#read(forgeOfChoice({ ...choice, path: project }), entry.record, parts.number);
    } catch (error) {
      console.error(`${entry.workspace}/${entry.name}: the findings read of its merge request failed (${errorCode(error)}), attempt ${attempted.attempts} of ${FINDINGS_MAX_ATTEMPTS}.`);
      if (exhausted) {
        await this.#write(entry, entry.dir, { ...attempted, status: 'gap' });
      }
      return;
    }
    await this.#write(entry, entry.dir, { ...attempted, status: 'complete', roots });
  }

  // Share one timeout across the status and comment requests.
  async #read(forge: Forge, record: FindingsRecord, number: number): Promise<FindingsRoot[]> {
    const signal = AbortSignal.timeout(FINDINGS_READ_MS);
    const status = await forge.status(number, { signal });
    if (status.state !== 'merged' || mrIdentity(status.url)?.key !== record.mr_key || status.author_id === undefined) {
      throw new FactoryError('mr_host_error', 'The host answered for another merge request, one not merged, or without its author.');
    }
    const cutoff = Date.parse(record.cutoff);
    const roots = new Map<string, FindingsRoot>();
    for (const root of await forge.threads(number, { snapshot: true, signal })) {
      if (!root.bot && root.author_id !== status.author_id && Date.parse(root.created_at) < cutoff && !roots.has(root.id)) {
        roots.set(root.id, { id: root.id, created_at: root.created_at });
      }
    }
    return [...roots.values()].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id.localeCompare(b.id));
  }
}
