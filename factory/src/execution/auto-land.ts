// Land opted-in software-factory jobs under the standing delegation in ADR 0006,
// Decision modes, batches and the arbiter. Claim a revision before changing it.
// An unfinished record owns the landing slot and its ticket through recovery or archive. Before the
// merge the claim is given back when a lands_after ticket is open again.
import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { availableParallelism, loadavg } from 'node:os';
import { join } from 'node:path';
import * as z from 'zod/v4';
import { writeFileAtomic } from '../atomic.js';
import { pushedBranch } from '../continues.js';
import { mergedOnTarget } from '../digest-jobs.js';
import { FactoryError } from '../errors.js';
import { runGit } from '../git.js';
import type { AutoLandAction } from '../job-events.js';
import { type Job, type JobMr, type JobStore, now } from '../jobs.js';
import { Redactor, scrubCredentials } from '../redact.js';
import type { Workspace } from '../registry.js';
import type { MergeCheckObservation } from '../merge-check.js';
import { checkLandsAfter, LANDS_AFTER_OPEN, openLandsAfter } from '../queue-dependencies.js';
import type { DependencyRow } from '../setup.js';
import { publishOnce } from '../review-result-store.js';
import { readTask, type TicketRef } from '../task-file.js';
import { openAttempt, type DeliveryAttempt } from './delivery-effects.js';
import type { MrOutcome, Retired } from './dto.js';
import type { JobStorePort, LockPort } from './ports.js';
import type { EventRecord } from '../job-events.js';
import { recoveryFix } from './auto-land-recovery.js';
import { landingEligibility, landingEvidence } from './auto-land-eligibility.js';
import { claimFields, confirmedMerge, RECOVERED_REVISION } from './workflow-landing-recovery.js';

export const AUTO_LAND_DIR = 'auto-land';
export const LANDING_STATUSES = ['pending', 'retry_wait', 'recovering', 'archiving', 'planner_wait', 'updating', 'finished'] as const;
export type LandingStatus = (typeof LANDING_STATUSES)[number];
// Each unfinished status owns both the slot and the ticket.
export const OWNING_STATUSES: readonly LandingStatus[] = LANDING_STATUSES.filter((status) => status !== 'finished');

export const PASS_EVERY_MS = 5_000, CHECK_RETRY_CAP_MS = 30 * 60_000, LOAD_SAMPLE_MS = 30_000;
export const CONTINUES_REFUSAL = "continues another ticket's MR: lands by hand";
export const LANDED_CODE = 'landed';
const LANDED = { code: LANDED_CODE, reason: 'Merged and archived.' };

const iso = z.iso.datetime();
export const FULL_OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/u, oid = z.string().regex(FULL_OID);
const mrSchema = z.strictObject({ host: z.enum(['github', 'gitlab']), number: z.number().int().min(1), url: z.string().min(1) });
// Keep the update fields readable for saved records. ready_at is the readiness time,
// which can precede the claim.
const recordSchema = z.strictObject({
  key: z.strictObject({ workspace: z.string().min(1), ticket: z.string().min(1), created_at: iso, iteration: z.number().int().min(0), sha: oid }),
  status: z.enum(LANDING_STATUSES), ready_at: iso, retries: z.union([z.literal(0), z.literal(1)]),
  check_deadline: iso.nullable(), update_deadline: iso.nullable(), update_started_at: iso.nullable(), restart_asked_at: iso.optional(),
  request_id: z.string().nullable(), merge_commit: z.string().nullable(), archive_dir: z.string().nullable(), mr: mrSchema.nullable(),
  updater: z.strictObject({ pid: z.number().int().min(1), start: z.string() }).nullable(),
  steps: z.record(z.string(), z.number().int().nullable()), result: z.strictObject({ code: z.string().min(1), reason: z.string() }).nullable(),
});
export type LandingRecord = z.output<typeof recordSchema>;
export type LandingKey = LandingRecord['key'];
export type LandingMr = NonNullable<LandingRecord['mr']>;

// Keep the ID calculation stable so a saved claim continues to cover its revision.
export const landingId = (key: LandingKey): string => createHash('sha256').update(JSON.stringify([key.workspace, key.ticket, key.created_at, key.iteration, key.sha])).digest('hex');
export const LANDING_ID = /^[0-9a-f]{64}$/;
const landingDir = (stateDir: string): string => join(stateDir, AUTO_LAND_DIR);
export const landingPath = (stateDir: string, id: string): string => join(landingDir(stateDir), `${id}.json`);

async function ensureDir(stateDir: string): Promise<string> {
  const dir = landingDir(stateDir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const found = await lstat(dir);
  if (found.isSymbolicLink() || !found.isDirectory()) {
    throw new FactoryError('landing_dir_unsafe', `${AUTO_LAND_DIR} in the state folder is not a folder of its own.`);
  }
  return dir;
}

// Return undefined for a missing record. Malformed JSON throws before schema validation.
export async function readLanding(stateDir: string, id: string): Promise<LandingRecord | undefined> {
  const path = landingPath(stateDir, id);
  const found = await lstat(path).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? undefined : Promise.reject(error)));
  const parsed = found === undefined ? undefined : found.isFile() ? recordSchema.safeParse(JSON.parse(await readFile(path, 'utf8'))) : { success: false as const };
  if (parsed !== undefined && !parsed.success) {
    throw new FactoryError('landing_record_invalid', `The landing record ${id} is ${found?.isFile() === true ? 'invalid' : 'not a regular file'}.`);
  }
  return parsed?.data;
}

// A missing directory has no records. Use AUTO_LAND_DIR in unreadable when the directory
// itself cannot be listed safely. Any unreadable entry leaves ownership unresolved.
export async function listLandings(stateDir: string): Promise<{ records: Array<{ id: string; record: LandingRecord }>; unreadable: string[] }> {
  const dir = landingDir(stateDir);
  const top = await lstat(dir).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? undefined : null));
  const names = top === undefined || top === null || top.isSymbolicLink() || !top.isDirectory() ? undefined : await readdir(dir).catch(() => undefined);
  if (names === undefined) {
    return { records: [], unreadable: top === undefined ? [] : [AUTO_LAND_DIR] };
  }
  const records: Array<{ id: string; record: LandingRecord }> = [], unreadable: string[] = [];
  for (const id of names.sort().filter((name) => !name.startsWith('.') && name.endsWith('.json')).map((name) => name.slice(0, -'.json'.length))) {
    const record = LANDING_ID.test(id) ? await readLanding(stateDir, id).catch(() => undefined) : undefined;
    if (record === undefined) unreadable.push(id); else records.push({ id, record });
  }
  return { records, unreadable };
}

export function landingStore(store: JobStorePort, landingId: string): JobStorePort {
  const mark = (record: EventRecord): EventRecord => ('type' in record && record.type === 'merge_request' ? { ...record, auto_land: { landing_id: landingId } } : record);
  const jobs = new Proxy(store.jobs, { get: (target, name) => (name === 'appendEvent' ? (w: string, t: string, record: EventRecord) => target.appendEvent(w, t, mark(record))
    : ((value: unknown) => (typeof value === 'function' ? value.bind(target) : value))(Reflect.get(target, name, target))) });
  return { jobs, job: (w, t) => store.job(w, t), transition: (...args) => store.transition(...args) };
}

export async function writeLanding(stateDir: string, id: string, record: LandingRecord): Promise<void> {
  await ensureDir(stateDir);
  await writeFileAtomic(landingPath(stateDir, id), Buffer.from(`${JSON.stringify(recordSchema.parse(record), null, 2)}\n`));
}

// Publish the complete record exclusively before any landing effects.
// Check for an existing claim before writing so a full disk can still return false.
export async function claimLanding(stateDir: string, id: string, record: LandingRecord): Promise<boolean> {
  await ensureDir(stateDir);
  const path = landingPath(stateDir, id);
  if (await lstat(path).then(() => true, (error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? false : Promise.reject(error)))) {
    return false;
  }
  try {
    await publishOnce(path, recordSchema.parse(record));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return false;
    }
    throw error;
  }
  return true;
}

export async function landingOwner(stateDir: string, workspace: string, ticket: string): Promise<{ id: string; record: LandingRecord } | 'unresolved' | undefined> {
  return ticketLandingOwner(await listLandings(stateDir), workspace, ticket);
}

export function ticketLandingOwner(listed: Awaited<ReturnType<typeof listLandings>>, workspace: string, ticket: string): { id: string; record: LandingRecord } | 'unresolved' | undefined {
  return listed.unreadable.length > 0 ? 'unresolved' : listed.records.find(({ record }) => OWNING_STATUSES.includes(record.status) && record.key.workspace === workspace && record.key.ticket === ticket);
}

// An unreadable record can own any ticket, so block even actions carrying a landing ID.
export async function checkLandingFence(stateDir: string, workspace: string, ticket: string, landingId?: string, code = 'landing_in_progress'): Promise<void> {
  const owner = await landingOwner(stateDir, workspace, ticket);
  if (owner === 'unresolved' || (owner !== undefined && owner.id !== landingId)) {
    throw new FactoryError(code, owner === 'unresolved' ? `A record of the automatic landing cannot be read, so whether it owns ${workspace}/${ticket} is not known; fix or remove it in the state folder's ${AUTO_LAND_DIR}.`
      : `The automatic landing of ${workspace}/${ticket} is under way (${owner.record.status}); wait for it to finish.`);
  }
}

let redactor: Redactor | undefined;
export function scrubText(text: string): string {
  redactor ??= new Redactor({ cwd: process.cwd() });
  return scrubCredentials(redactor.freeText(text));
}

export function scrubDetail(text: string, stateDir: string): string {
  const scrubbed = scrubText(text).replaceAll(stateDir, '<state>').replace(/\s+/gu, ' ').trim();
  return scrubbed.length > 500 ? `${scrubbed.slice(0, 499)}…` : scrubbed;
}

async function hasExclusion(jobs: JobStore, job: Job, id: string | null, detail: string): Promise<boolean> {
  const text = await readFile(jobs.eventsPath(job.workspace, job.ticket), 'utf8').catch(() => '');
  return text.split('\n').some((line) => {
    if (!line.includes('"type":"landing_exclusion"')) {
      return false;
    }
    try {
      const record = JSON.parse(line) as { iteration?: unknown; created_at?: unknown; landing_id?: unknown; detail?: unknown };
      return record.iteration === job.iteration && record.created_at === job.created_at && record.landing_id === id && record.detail === detail;
    } catch { // Malformed JSON does not count as an exclusion.
      return false;
    }
  });
}

async function hasLandingEvent(jobs: JobStore, workspace: string, name: string, id: string, action: AutoLandAction): Promise<boolean> {
  const text = await readFile(jobs.eventsPath(workspace, name), 'utf8').catch(() => '');
  return text.split('\n').some((line) => line.includes('"type":"auto_land"') && line.includes(`"landing_id":"${id}"`) && line.includes(`"action":"${action}"`));
}

export interface AutoLandPorts {
  stateDir: string; jobs: JobStore; locks: Pick<LockPort, 'locked' | 'gitLocked'>; resolve(name: string): Promise<Workspace>;
  createMergeRequest(workspace: string, ticket: string, landing: { id: string; job: Job; attempt: DeliveryAttempt; approval: { run: string; oid: string } }): Promise<MrOutcome>;
  mergeMergeRequest(workspace: string, ticket: string, landing: { id: string; sha: string; onOutcome: (observed: MergeCheckObservation) => void; beforeMerge: () => Promise<void> }): Promise<{ mr: JobMr }>;
  markLanded(job: Job, id: string, commit: string | null): Promise<Job | undefined>; archive(workspace: string, ticket: string, id: string): Promise<Retired>;
  archiveTask(workspace: string, ticket: string, id: string): Promise<void>; recover(workspace: string, ticket: string, request: { landing_id: string; fix: string }): Promise<unknown>;
  dependencyStates(refs: TicketRef[], options: { fresh: boolean }): Promise<DependencyRow[]>; updating(): boolean | Promise<boolean>; queueHeld(): Promise<boolean>;
  notify(workspace: string, ticket: string, action: AutoLandAction, detail: string): void;
  // An empty remote tip means no readable branch. The base check uses the fetched origin ref.
  remoteTip?: (workspace: Workspace, branch: string) => Promise<string>; baseContains?: (workspace: Workspace, base: string, sha: string) => Promise<boolean>;
  // The clock returns milliseconds. The load port returns the five-minute average.
  clock?: () => number; load?: () => number; parallelism?: () => number; log?: (line: string) => void;
}

type Landed = { kind: 'archive' } | { kind: 'wait' } | { kind: 'retry'; observed: MergeCheckObservation } | { kind: 'recover'; observed: MergeCheckObservation } | { kind: 'release'; code: string; reason: string };
interface Candidate { job: Job; workspace: Workspace; readyAt: string; sha: string }

export class AutoLand {
  readonly #ports: AutoLandPorts;
  #running: Promise<void> | undefined;
  #lastSample = Number.NEGATIVE_INFINITY;
  #again = false; #calm = false; #closed = false;
  readonly #logged = new Set<string>();

  constructor(ports: AutoLandPorts) {
    this.#ports = ports;
  }

  #now = (): number => (this.#ports.clock ?? Date.now)();
  #iso = (offset = 0): string => new Date(this.#now() + offset).toISOString();
  #log = (line: string): void => (this.#ports.log ?? ((text: string) => console.error(text)))(line);

  #logOnce(key: string, line: string): void {
    if (!this.#logged.has(key)) {
      this.#logged.add(key);
      this.#log(line);
    }
  }

  // Closing lets the pass in progress finish and suppresses further passes.
  close = (): void => void (this.#closed = true);

  // Coalesce requests that arrive during a pass into one more pass.
  // Log landing errors here so callers can schedule passes without catching them.
  pass(): Promise<void> {
    if (this.#closed || this.#running !== undefined) {
      this.#again = this.#running !== undefined;
      return this.#running ?? Promise.resolve();
    }
    this.#running = (async () => {
      do {
        this.#again = false;
        try {
          await this.#once();
        } catch (error) {
          this.#log(`The automatic landing's pass failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      } while (this.#again && !this.#closed);
    })().finally(() => void (this.#running = undefined));
    return this.#running;
  }

  async #once(): Promise<void> {
    const { stateDir } = this.#ports;
    const listed = await listLandings(stateDir);
    for (const { id, record } of listed.records) {
      if (OWNING_STATUSES.includes(record.status)) {
        await this.#advance(id, record);
      }
    }
    if (listed.unreadable.length > 0) {
      return this.#logOnce(`unreadable ${listed.unreadable.join(',')}`, `The automatic landing claims nothing: ${listed.unreadable.length} landing record(s) cannot be read (${listed.unreadable.join(', ')}).`);
    }
    const after = await listLandings(stateDir); // Advancing records can change who owns the slot.
    if (after.unreadable.length > 0 || after.records.some(({ record }) => OWNING_STATUSES.includes(record.status)) || (await this.#ports.updating()) || (await this.#ports.queueHeld())) return;
    for (const candidate of await this.candidates()) {
      const claimed = await this.#claim(candidate);
      if (claimed !== undefined) {
        await this.#land(claimed.id, claimed.record);
        return;
      }
    }
  }

  async candidates(): Promise<Candidate[]> {
    const { jobs } = this.#ports;
    const found: Candidate[] = [];
    for (const job of await jobs.list()) {
      if (job.state !== 'ready_for_human_review' && job.state !== 'pushed') {
        continue;
      }
      const workspace = await this.#ports.resolve(job.workspace).catch(() => undefined);
      if (workspace?.autoLand !== true) {
        continue;
      }
      const candidate = await this.#eligible(job, workspace).catch((error: unknown) => {
        this.#logOnce(`eligible ${job.workspace}/${job.ticket}/${job.created_at}/${job.iteration}`, `${job.workspace}/${job.ticket}: not landed by itself: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      });
      if (candidate !== undefined) {
        found.push(candidate);
      }
    }
    return found.sort((a, b) => (a.readyAt < b.readyAt ? -1 : a.readyAt > b.readyAt ? 1 : 0)
      || a.job.workspace.localeCompare(b.job.workspace) || a.job.ticket.localeCompare(b.job.ticket));
  }

  async #eligible(job: Job, workspace: Workspace): Promise<Candidate | undefined> {
    const found = await landingEligibility({ ...this.#ports, evidence: (at, where, sha) => this.evidence(at, where, sha) }, job, workspace);
    switch (found.kind) {
      case 'eligible':
        return { job, workspace, sha: found.sha, readyAt: found.readyAt };
      case 'refused':
        await this.#reportOnce(job, found.id, found.reason);
        return undefined;
      case 'excluded':
        if (found.missing !== undefined) {
          this.#logOnce(`evidence ${found.id}`, `${job.workspace}/${job.ticket}: not landed by itself: ${found.missing}.`);
        }
        await this.#exclude(job, found.id, found.reason);
        return undefined;
      case 'none':
        return undefined;
    }
  }

  // Reread the job under the lock so an exclusion cannot be attached to a changed revision.
  async #exclude(job: Job, id: string | null, reason: string): Promise<void> {
    const { jobs, locks, stateDir } = this.#ports;
    const detail = scrubDetail(reason, stateDir);
    await locks.locked(async () => {
      const current = await jobs.read(job.workspace, job.ticket).catch(() => undefined);
      if (current === undefined || current.created_at !== job.created_at || current.iteration !== job.iteration || current.state !== job.state || current.prepared_commit !== job.prepared_commit) {
        return;
      }
      if (await hasExclusion(jobs, current, id, detail)) {
        return;
      }
      await jobs.appendEvent(job.workspace, job.ticket, { ts: now(), iteration: job.iteration, type: 'landing_exclusion', created_at: job.created_at, landing_id: id, detail });
    });
  }

  evidence(job: Job, workspace: Workspace, sha: string): Promise<string | undefined> {
    return landingEvidence(this.#ports.jobs, job, workspace, sha);
  }

  async #reportOnce(job: Job, id: string, reason: string): Promise<void> {
    const { jobs, stateDir } = this.#ports;
    if (await hasLandingEvent(jobs, job.workspace, job.ticket, id, 'refused')) {
      return;
    }
    const detail = scrubDetail(reason, stateDir);
    await jobs.appendEvent(job.workspace, job.ticket, { ts: now(), iteration: job.iteration, type: 'auto_land', action: 'refused', landing_id: id, detail });
    this.#ports.notify(job.workspace, job.ticket, 'refused', detail);
  }

  // Recheck the updater under the operation lock because it starts under the same lock.
  async #claim(candidate: Candidate): Promise<{ id: string; record: LandingRecord } | undefined> {
    const { jobs, locks, stateDir } = this.#ports;
    const { job, sha } = candidate;
    const key: LandingKey = { workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, iteration: job.iteration, sha };
    const id = landingId(key);
    return locks.locked(async () => {
      const current = await jobs.read(job.workspace, job.ticket).catch(() => undefined);
      // The merge marker blocks a new claim even if the job has yet to be archived.
      if (current === undefined || current.created_at !== job.created_at || current.iteration !== job.iteration || current.state !== job.state || current.prepared_commit !== sha
        || (await mergedOnTarget(jobs.eventsPath(job.workspace, job.ticket)))) {
        return undefined;
      }
      const listed = await listLandings(stateDir);
      if (ticketLandingOwner(listed, job.workspace, job.ticket) !== undefined || (await this.#ports.updating())) {
        return undefined;
      }
      const record: LandingRecord = {
        key, status: 'pending', ready_at: new Date(Date.parse(candidate.readyAt)).toISOString(),
        retries: (await hasLandingEvent(jobs, job.workspace, job.ticket, id, 'retry')) ? 1 : 0, check_deadline: null, update_deadline: null,
        update_started_at: null, request_id: null, merge_commit: null, archive_dir: null,
        updater: null, ...claimFields(current, listed.records), result: null,
      };
      return (await claimLanding(stateDir, id, record)) ? { id, record } : undefined;
    });
  }

  #write = async (id: string, record: LandingRecord): Promise<LandingRecord> => (await writeLanding(this.#ports.stateDir, id, record), record);

  async #advance(id: string, start: LandingRecord): Promise<void> {
    let record = start;
    switch (record.status) {
      case 'pending':
        await this.#land(id, record);
        return;
      case 'retry_wait':
        if (this.#retryDue(record)) {
          await this.#land(id, await this.#write(id, { ...record, status: 'pending', retries: 1, check_deadline: null }));
        }
        return;
      case 'recovering':
        await this.#recoverAgain(id, record);
        return;
      case 'archiving':
        await this.#archive(id, record);
        return;
      case 'planner_wait': // Saved update states finish without an update here.
      case 'updating':
        await this.#finish(id, { ...record, result: record.result ?? LANDED });
        return;
      case 'finished':
        return;
    }
  }

  #retryDue(record: LandingRecord): boolean {
    if (record.check_deadline !== null && this.#now() >= Date.parse(record.check_deadline)) {
      return true;
    }
    if (this.#now() - this.#lastSample >= LOAD_SAMPLE_MS) {
      this.#lastSample = this.#now();
      this.#calm = (this.#ports.load ?? (() => loadavg()[1]!))() < (this.#ports.parallelism ?? availableParallelism)();
    }
    return this.#calm;
  }

  async #keyJob(record: LandingRecord): Promise<Job | undefined> {
    const job = await this.#ports.jobs.read(record.key.workspace, record.key.ticket).catch(() => undefined);
    return job !== undefined && job.created_at === record.key.created_at && job.iteration === record.key.iteration && job.prepared_commit === record.key.sha ? job : undefined;
  }

  async #event(record: LandingRecord, id: string, action: AutoLandAction, detail: string): Promise<void> {
    const { jobs, stateDir } = this.#ports;
    const { workspace, ticket } = record.key;
    const text = scrubDetail(detail, stateDir);
    try {
      await jobs.appendEvent(workspace, ticket, { ts: now(), iteration: record.key.iteration, type: 'auto_land', action, landing_id: id, detail: text });
    } catch (error) {
      this.#log(`${workspace}/${ticket}: the auto_land ${action} event could not be written: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.#ports.notify(workspace, ticket, action, text);
  }

  async #release(id: string, record: LandingRecord, code: string, reason: string): Promise<void> {
    await this.#finish(id, { ...record, result: { code, reason: scrubDetail(reason, this.#ports.stateDir) } });
    await this.#event(record, id, 'refused', `${code}: ${reason}`);
  }

  async #land(id: string, start: LandingRecord): Promise<void> {
    let record = start;
    const outcome = await this.#landing(id, record).catch(async (error: unknown): Promise<Landed> => {
      const reason = error instanceof Error ? error.message : String(error);
      return { kind: 'release', code: error instanceof FactoryError ? error.code : 'landing_failed', reason };
    });
    record = (await readLanding(this.#ports.stateDir, id)) ?? record;
    switch (outcome.kind) {
      case 'archive': return this.#archive(id, await this.#write(id, { ...record, status: 'archiving' }));
      // Give the claim back: the ticket that runs again can need the slot to land. The pass claims
      // this revision anew once lands_after is fulfilled. Its retry event counts a retry already given.
      case 'wait': return rm(landingPath(this.#ports.stateDir, id));
      case 'retry':
        record = await this.#write(id, { ...record, status: 'retry_wait', check_deadline: this.#iso(CHECK_RETRY_CAP_MS) });
        await this.#event(record, id, 'retry', `The merge check ${outcome.observed.outcome === 'timed_out' ? 'timed out' : 'failed'}; it runs once more on a calm machine, at the latest at ${record.check_deadline}.`);
        return;
      case 'recover':
        await this.#recover(id, record, outcome.observed);
        return;
      case 'release':
        await this.#release(id, record, outcome.code, outcome.reason);
    }
  }

  async #landing(id: string, record: LandingRecord): Promise<Landed> {
    const { stateDir, locks } = this.#ports;
    const { workspace: workspaceName, ticket, sha } = record.key;
    let job = await this.#keyJob(record);
    // Validate the recovered revision against its original merge request before proceeding.
    const recovered = record.steps[RECOVERED_REVISION] === 1;
    if (job !== undefined && (job.state === 'ready_for_human_review' || (job.state === 'pushed' && job.mr?.state !== 'merged')) && (await this.#waits(job))) {
      // A stop between the host's merge and its mark leaves a merge that only has to be marked.
      const merged = job.state === 'pushed' && (await this.#baseContains(await this.#ports.resolve(workspaceName), job.base, sha));
      return !merged ? { kind: 'wait' } : recovered ? this.#recoveredMerge(id, record, job) : this.#mark(job, id, null);
    }
    const host = job !== undefined && recovered ? await this.#request(id, record, job) : undefined;
    if (host !== undefined) job = await this.#keyJob(record);
    if (job === undefined || (job.state !== 'ready_for_human_review' && job.state !== 'pushed')) {
      // A missing or replaced run may be archived with its Task file still waiting to move.
      const current = await this.#ports.jobs.read(workspaceName, ticket).catch(() => undefined);
      if (current === undefined || current.created_at !== record.key.created_at) {
        return { kind: 'archive' };
      }
      return { kind: 'release', code: 'job_changed', reason: `The job is ${current.state}, iteration ${current.iteration}; the landing began on iteration ${record.key.iteration}.` };
    }
    if (job.state === 'pushed' && (job.mr?.state === 'merged' || host?.state === 'merged')) return recovered ? this.#recoveredMerge(id, record, job) : this.#mark(job, id, job.mr?.merge_commit ?? null);
    if ((await this.#ports.resolve(workspaceName)).autoLand !== true) return { kind: 'release', code: 'auto_land_off', reason: 'auto_land is off for the workspace.' };
    if (job.state === 'ready_for_human_review' || job.mr === null) {
      await this.#request(id, record, job);
      job = await this.#keyJob(record);
    }
    if (job?.state !== 'pushed' || job.mr?.state !== 'open') return { kind: 'release', code: 'mr_missing', reason: 'The job has no open merge request.' };
    await this.#write(id, { ...record, mr: identity(job.mr) });
    const workspace = await this.#ports.resolve(workspaceName);
    const branch = pushedBranch(job);
    const remoteTip = await (this.#ports.remoteTip ?? ((at: Workspace, name: string) => locks.gitLocked(at.name, async () => {
      const remote = await runGit(at.workCheckout, ['ls-remote', '--heads', 'origin', `refs/heads/${name}`], 1024 * 1024, 60_000);
      return remote.code === 0 ? remote.stdout.toString('utf8').split('\t')[0]!.trim() : '';
    })))(workspace, branch);
    if (remoteTip !== sha) {
      return { kind: 'release', code: 'remote_moved', reason: `origin's ${branch} is ${remoteTip === '' ? 'not readable' : remoteTip}, not the attempted ${sha}.` };
    }
    let observed: MergeCheckObservation | undefined;
    const beforeMerge = async (): Promise<void> => checkLandsAfter(this.#ports, await this.#task(workspace, ticket), workspaceName);
    try {
      const merged = await this.#ports.mergeMergeRequest(workspaceName, ticket, { id, sha, onOutcome: (seen) => void (observed = seen), beforeMerge });
      if (recovered) return await this.#recoveredMerge(id, record, job);
      const marked = await this.#mark((await this.#keyJob(record)) ?? job, id, merged.mr.merge_commit ?? null);
      await this.#write(id, { ...((await readLanding(stateDir, id)) ?? record), merge_commit: merged.mr.merge_commit ?? null });
      return marked;
    } catch (error) {
      if (error instanceof FactoryError && error.code === LANDS_AFTER_OPEN) return { kind: 'wait' };
      const seen = observed as MergeCheckObservation | undefined;
      if (seen?.outcome === 'aborted' || (error instanceof FactoryError && error.code === 'runner_stopping')) {
        return { kind: 'release', code: 'cancelled', reason: 'The merge check was cancelled; the job stays pushed.' };
      }
      if (seen?.outcome === 'conflict') {
        return { kind: 'recover', observed: seen };
      }
      if (seen !== undefined && (seen.outcome === 'failed' || seen.outcome === 'timed_out')) {
        return record.retries === 0 ? { kind: 'retry', observed: seen } : { kind: 'recover', observed: seen };
      }
      // The forge can report a failed merge after accepting it. Verify the base before releasing.
      if (recovered) return this.#recoveredMerge(id, record, job, error);
      if (await this.#baseContains(workspace, job.base, sha)) return this.#mark((await this.#keyJob(record)) ?? job, id, null);
      throw error;
    }
  }

  // A ticket of lands_after that was done at the claim can run again before the merge.
  #waits = async (job: Job): Promise<boolean> =>
    (await openLandsAfter(this.#ports, await this.#task(await this.#ports.resolve(job.workspace), job.ticket), job.workspace)).length > 0;

  // The Task text of a claimed landing. When the Task file is gone, the job's own copy still names the
  // tickets to wait for. Without a copy, or on any other failure, the landing stops.
  #task = (workspace: Workspace, ticket: string): Promise<string> => readTask(workspace, ticket).catch(async (error: unknown) => {
    const copy = error instanceof FactoryError && error.code === 'task_not_found' ? await this.#ports.jobs.readReviewTask(workspace.name, ticket) : undefined;
    if (copy === undefined) throw error;
    return copy;
  });

  async #request(id: string, { key }: LandingRecord, job: Job): Promise<JobMr | undefined> {
    const { error, mr } = await this.#ports.createMergeRequest(key.workspace, key.ticket, { id, job, attempt: openAttempt(), approval: { run: key.created_at, oid: key.sha } });
    if (error !== undefined) throw new FactoryError(error.code, error.message);
    return mr;
  }

  // The merge response omits the target branch. Verify the original request merged into the
  // expected base and the fetched base contains the claimed commit.
  async #recoveredMerge(id: string, record: LandingRecord, job: Job, failure?: unknown): Promise<Landed> {
    const { workspace, sha } = record.key;
    const mr = await confirmedMerge(job, sha, await this.#request(id, record, job), async () => this.#baseContains(await this.#ports.resolve(workspace), job.base, sha), failure);
    await this.#write(id, { ...record, mr: identity(mr), merge_commit: mr.merge_commit ?? null });
    return this.#mark({ ...job, mr }, id, mr.merge_commit ?? null);
  }

  #mark = async (job: Job, id: string, commit: string | null): Promise<Landed> =>
    ((await this.#ports.markLanded(job, id, commit)) === undefined ? { kind: 'release', code: 'job_changed', reason: 'The job changed before its landing could be marked.' } : { kind: 'archive' });

  async #baseContains(workspace: Workspace, base: string, sha: string): Promise<boolean> {
    if (this.#ports.baseContains !== undefined) return this.#ports.baseContains(workspace, base, sha);
    return this.#ports.locks.gitLocked(workspace.name, async () => {
      const fetched = await runGit(workspace.workCheckout, ['fetch', '--no-tags', 'origin', base], 1024 * 1024, 60_000);
      return fetched.code === 0 && (await runGit(workspace.workCheckout, ['merge-base', '--is-ancestor', sha, `refs/remotes/origin/${base}`])).code === 0;
    });
  }

  async #recover(id: string, start: LandingRecord, observed: MergeCheckObservation): Promise<void> {
    const fix = recoveryFix(observed);
    // Save the Fix before writing recovering so a restart can resend the original instructions.
    await writeFileAtomic(`${landingPath(this.#ports.stateDir, id)}.fix`, Buffer.from(fix));
    const record = await this.#write(id, { ...start, status: 'recovering' });
    await this.#event(record, id, 'recovery', observed.outcome === 'conflict' ? 'The merge check conflicted; the base is merged into the branch.' : `The merge check ${observed.outcome === 'timed_out' ? 'timed out' : 'failed'} again; a Fix is sent.`);
    await this.#dispatch(id, record, fix);
  }

  async #dispatch(id: string, record: LandingRecord, fix: string): Promise<void> {
    try {
      await this.#ports.recover(record.key.workspace, record.key.ticket, { landing_id: id, fix });
      await this.#finish(id, { ...record, result: { code: 'recovery', reason: 'The recovery was dispatched.' } });
    } catch (error) {
      await this.#release(id, record, error instanceof FactoryError ? error.code : 'recovery_failed', error instanceof Error ? error.message : String(error));
    }
  }

  // Dispatch is durable once the job leaves pushed with this landing ID in its recovery fields.
  // Otherwise resend the saved Fix. The runner refuses if the record marks the take-back started.
  async #recoverAgain(id: string, record: LandingRecord): Promise<void> {
    const job = await this.#ports.jobs.read(record.key.workspace, record.key.ticket).catch(() => undefined);
    if (job?.landing_recovery?.landing_id === id && job.state !== 'pushed') {
      await this.#finish(id, { ...record, result: { code: 'recovery', reason: 'The recovery was dispatched.' } });
      return;
    }
    const kept = await lstat(`${landingPath(this.#ports.stateDir, id)}.fix`).then((found) => (found.isFile() ? readFile(`${landingPath(this.#ports.stateDir, id)}.fix`, 'utf8') : undefined), () => undefined);
    await this.#dispatch(id, record, kept ?? recoveryFix({ outcome: 'failed', diagnostic: 'The merge check did not pass; its details were not kept.', outputTail: [] }));
  }

  // Match an already archived run by created_at so replay moves that run's Task file.
  async #archive(id: string, record: LandingRecord): Promise<void> {
    const { jobs } = this.#ports;
    const { workspace, ticket, created_at } = record.key;
    try {
      const current = await jobs.read(workspace, ticket).catch(() => undefined);
      let archived: string | undefined;
      if (current !== undefined && current.created_at === created_at) {
        if (!(await hasLandingEvent(jobs, workspace, ticket, id, 'archived'))) {
          await jobs.appendEvent(workspace, ticket, { ts: now(), iteration: current.iteration, type: 'auto_land', action: 'archived', landing_id: id, detail: scrubDetail(`Merged into ${current.base} and archived.`, this.#ports.stateDir) });
        }
        archived = (await this.#ports.archive(workspace, ticket, id)).archived;
      } else {
        const dirs = await jobs.listAll();
        archived = dirs.find((dir) => dir.archived && dir.workspace === workspace && dir.job?.ticket === ticket && dir.job.created_at === created_at)?.name;
        if (archived === undefined) {
          await this.#release(id, record, 'job_gone', 'The job is gone and no archived job of it was found.');
          return;
        }
        archived = `jobs/${workspace}/${archived}`;
        await this.#ports.archiveTask(workspace, ticket, id);
      }
      await this.#finish(id, { ...record, archive_dir: archived, result: LANDED });
      this.#ports.notify(workspace, ticket, 'archived', scrubDetail(`Merged and archived (${archived}).`, this.#ports.stateDir));
    } catch (error) {
      this.#logOnce(`archive ${id}`, `${workspace}/${ticket}: the landed job could not be archived yet: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Re-read the record to keep recovery markers written by the runner during dispatch.
  async #finish(id: string, record: LandingRecord): Promise<void> {
    const written = await readLanding(this.#ports.stateDir, id);
    await this.#write(id, { ...record, steps: { ...written?.steps, ...record.steps }, status: 'finished' });
  }
}

export const identity = (mr: JobMr): LandingMr => ({ host: mr.host, number: mr.number, url: mr.url });
