// The findings of human reviews on a landed merge request: the record the Archive stages in the job
// directory (mr-findings.json, src/execution/archive.ts archiveWithFindings) and its drain after
// each scheduled pass of merged jobs (MrFindings.drain, from MergedPass.run).
//
// A record is text-free: the run's created_at, the merge request's canonical key
// (src/landings.ts), the landing's observed time, the cutoff (the host's merge time when known,
// else the observed time), the attempts made and the last one's time, the status (pending,
// complete or gap) and, once complete, the qualifying roots' ids and times. A gap is final: the
// landing named no merge request, or two names of it disagree, or the origin is of another
// project, or the reads failed three times.
//
// The drain reads the archived job directories by their actual names, never inside a job lock and
// one drain at a time (a drain asked while one runs is that one). A record that is pending with
// three attempts made (a drain stopped during its third read) becomes a gap first. Then at most
// DRAIN_BATCH records that are pending with fewer attempts, the oldest cutoff first, ties by
// workspace and directory name, one after the other: a workspace that is not registered, or whose
// merge requests are off (chooseForge: no token, a host not supported), uses an attempt with no
// request; an origin of another kind, host or project than the key's makes the record a gap
// without an attempt or a request. Otherwise the attempt is written first, then one 60-second
// signal bounds the reads, which name the origin's project path decoded (originProject): the merge request's status (merged, of the same key, with its author's
// account id) and its root comments (Forge.threads with snapshot). The roots that count are
// those strictly before the cutoff whose author is not the merge request's (by account id) and
// that are no bot's. A failure leaves the record pending for the next pass; the third makes it a gap.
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
// The one signal of an attempt's reads.
export const FINDINGS_READ_MS = 60_000;

export type FindingsStatus = 'pending' | 'complete' | 'gap';

export interface FindingsRoot {
  id: string;
  created_at: string;
}

export interface FindingsRecord {
  version: 1;
  // The run's created_at (job.json).
  created_at: string;
  // The merge request's canonical key; null when the landing named none usable (a gap).
  mr_key: string | null;
  // The landing mark's time, and the cutoff the roots must come strictly before.
  observed_at: string;
  cutoff: string;
  attempts: number;
  attempted_at: string | null;
  status: FindingsStatus;
  // Complete: the qualifying roots, oldest first; otherwise empty.
  roots: FindingsRoot[];
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isTime = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));
const KEY = /^(github|gitlab):([^/\s]+)\/(.+)#([1-9]\d*)$/;

// A key's parts (src/landings.ts keyOf): undefined when it is no key.
export function keyParts(key: string): Pick<MrIdentity, 'kind' | 'host' | 'project' | 'number'> | undefined {
  const match = KEY.exec(key);
  const number = match === null ? NaN : Number(match[4]);
  return match === null || !Number.isSafeInteger(number) ? undefined : { kind: match[1] as ForgeKind, host: match[2]!, project: match[3]!, number };
}

// A record as stored, or undefined when it is not one (any field missing or malformed).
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

// Whether a record is the one of a run's landing: the run's created_at, the landing's time and the
// canonical key of the merge request the landing names (landingIdentity; null when it names none
// usable), each the same.
export function recordOfLanding(record: FindingsRecord, createdAt: string, landing: Pick<Landing, 'ts' | 'mr'>): boolean {
  return Date.parse(record.created_at) === Date.parse(createdAt) && Date.parse(record.observed_at) === Date.parse(landing.ts)
    && record.mr_key === (landingIdentity(landing.mr)?.key ?? null);
}

// The record of a job directory: undefined without one, 'invalid' when it cannot be read (a
// symbolic link, not a regular file) or is no record.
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

// Written atomically, keys in a fixed order.
export async function writeFindings(dir: string, record: FindingsRecord): Promise<void> {
  const ordered: FindingsRecord = {
    version: 1, created_at: record.created_at, mr_key: record.mr_key, observed_at: record.observed_at, cutoff: record.cutoff,
    attempts: record.attempts, attempted_at: record.attempted_at, status: record.status, roots: record.roots.map((root) => ({ id: root.id, created_at: root.created_at })),
  };
  await writeFileAtomic(join(dir, FINDINGS_FILE), Buffer.from(`${JSON.stringify(ordered, null, 2)}\n`));
}

// What the drain reaches: the job store, the registry and the hosts' settings, read at each drain.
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

  // One drain (see the top of the file); while one runs, that one. Never rejects: a failure is logged.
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

  // One attempt of a due record (see the top of the file).
  async #attempt(ports: FindingsPorts, entry: Due): Promise<void> {
    const parts = keyParts(entry.record.mr_key!)!;
    const workspace = await ports.resolve(entry.workspace).catch(() => undefined);
    const origin = workspace === undefined ? undefined : await originUrl(workspace.workCheckout).catch(() => undefined);
    const choice = workspace === undefined ? undefined : chooseForge(origin, ports.forge);
    const attempted: FindingsRecord = { ...entry.record, attempts: entry.record.attempts + 1, attempted_at: this.#now().toISOString() };
    const exhausted = attempted.attempts >= FINDINGS_MAX_ATTEMPTS;
    // An origin that cannot be read is one chooseForge refuses already.
    if (choice === undefined || !choice.ok || origin === undefined) {
      await this.#write(entry, entry.dir, exhausted ? { ...attempted, status: 'gap' } : attempted);
      return;
    }
    // The project path the requests name: the origin's, decoded as ofProject compared it (a URL
    // origin's path keeps its escapes, which the requests would encode again).
    const project = originProject(choice, origin);
    if (project === undefined || !ofProject(parts, choice, origin)) {
      await this.#write(entry, entry.dir, { ...entry.record, status: 'gap' });
      return;
    }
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

  // The reads of one attempt under one signal: the status, then the roots that qualify.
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
