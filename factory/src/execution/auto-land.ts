// sf serve's automatic landing of the factory's own ready jobs (auto_land in workspaces.json, only software-factory without product: src/registry.ts), under
// the user's standing approval of 2026-12-13 (the push, the merge request's creation and merge, the simplification Skip; that workspace alone; autoLand read live
// by both engines). Passes run after sf serve's recovery, on every ready or pushed state change and every five seconds, never overlapping: the records are
// reconciled, then, unless a record owns the slot or cannot be read, sf update runs or the run queue is held, at most one job is claimed.
// Eligible: an opted-in workspace's job, ready_for_human_review or pushed, that auto-land-eligibility.ts finds eligible: without continues, not a workflow
// canary (canary_revision) while its workspace is classic (readWorkspaceEngine at each pass and claim; each refusal reported once per revision), in its
// current iteration, not pushed from handed_over, no cut-off hand-over step; every lands_after ticket merged (Setup.dependencyStates, fresh), a builds_on
// ticket merged and moved off; its prepared commit's tree the reviewed commit_tree, or its change from the target it was prepared on exactly the reviewed
// change (auto-land-evidence.ts); the review proved by the iteration's unified results (a gate's Accept waives the findings it named, no other); the test
// and e2e commands, when configured, proved passed with the command configured now: on classic by the iteration's record and its embedded output, on the
// reviewed tree or the prepared commit's (the record and its attachment on one tree), else on the reviewed tree by the unified results (a pass, a reuse on
// the same tree and command, or a failure the user accepted) and a readable evidence file; on the workflow engine by those results alone, a pass on either
// tree, an Accept on the reviewed tree only.
// Anything missing stays with the user, its reason recorded once as the job's landing_exclusion event (never notified). Order: the latest readiness, oldest first (else the push's time, else updated_at), then workspace and ticket.
// The claim, under the operation lock with the job read again, creates <stateDir>/auto-land/<id>.json exclusively before any effect (id: the SHA-256 hex of
// [workspace, ticket, created_at, iteration, sha]); a record not finished owns the slot and its ticket (Start, Reset, the Archive, Merged — archive, the pass of
// merged jobs and the merge request actions refuse it). Landing: the push and the merge request, origin's branch the attempted commit, the merge check and the
// merge (MrPart); a forge error is a landing only when the fetched base contains the commit; marked once (merged_on_target), then archived with its Task file.
// A conflict goes to recovery at once; a failed or timed-out check retries once on a calm machine (the 5-minute load below availableParallelism, sampled every
// 30 s) or after 30 minutes, then goes to recovery with its diagnostic and output tail (auto-land-recovery.ts); a cancelled check leaves the job pushed; any
// other refusal leaves the revision to the user. After the archive: ten quiet planner minutes (at most two hours), then a detached `sf update --landing <id>`
// (src/update.ts); a failure holds the run queue on a free queue only, and the landing's own hold (ownHold) is released by the landing alone. With
// auto_land_update false (read live after the archive and at every pass of the wait, until the updater is launched) the landing finishes at once instead.
import { createHash } from 'node:crypto';
import { appendFile, lstat, mkdir, open, readdir, readFile } from 'node:fs/promises';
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
import { landingUpdatesOff, loadRegistry, type Workspace } from '../registry.js';
import type { MergeCheckObservation } from '../merge-check.js';
import type { DependencyRow } from '../setup.js';
import type { TicketRef } from '../task-file.js';
import { readWorkspaceEngine } from '../workspace-engine.js';
import { openAttempt, type DeliveryAttempt } from './delivery-effects.js';
import type { MrOutcome, Retired } from './dto.js';
import type { JobStorePort, LockPort } from './ports.js';
import type { EventRecord } from '../job-events.js';
import { recoveryFix } from './auto-land-recovery.js';
import { ownHold, releaseStaleHold } from './auto-land-holds.js';
import { claimStart } from './auto-land-start.js';
import { landingEligibility, landingEvidence } from './auto-land-eligibility.js';
import { claimFields, confirmedMerge, cutOffSteps, RECOVER_TRIGGERS, RECOVERED_REVISION, waitsForPin } from './workflow-landing-recovery.js';

export const AUTO_LAND_DIR = 'auto-land'; // the records' folder in the state directory
export const LANDING_STATUSES = ['pending', 'retry_wait', 'recovering', 'archiving', 'planner_wait', 'updating', 'finished'] as const; // a record's steps, in order
export type LandingStatus = (typeof LANDING_STATUSES)[number];
export const OWNING_STATUSES: readonly LandingStatus[] = LANDING_STATUSES.filter((status) => status !== 'finished'); // they own the slot and the ticket

// The pass's timer, the retry's waits, the update's waits; a spawned updater that has not taken its record after UPDATER_START_MS is interrupted.
export const PASS_EVERY_MS = 5_000, CHECK_RETRY_CAP_MS = 30 * 60_000, LOAD_SAMPLE_MS = 30_000, PLANNER_QUIET_MS = 10 * 60_000, UPDATE_CAP_MS = 2 * 60 * 60_000, UPDATER_START_MS = 60_000;
// What the reports (once per revision) of a job that continues another ticket's merge request and of a workflow canary of a classic workspace say.
export const CONTINUES_REFUSAL = "continues another ticket's MR: lands by hand", CANARY_REFUSAL = 'a workflow canary of a classic workspace: waits for the switch to the workflow engine, or lands by hand';
// The updater's outcomes that hold the queue and finish the landing: a failed build, rollback or smoke, a restart not come back, an interruption.
const HOLD_CODES: readonly string[] = ['update_failed', 'rollback_failed', 'smoke_failed', 'serve_not_started', 'update_interrupted'];
// The result of a landing finished without an update (auto_land_update false).
export const UPDATE_OFF_CODE = 'auto_land_update_off', UPDATE_OFF_REASON = 'Automatic landing updates are off.';

const iso = z.iso.datetime();
export const FULL_OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/u, oid = z.string().regex(FULL_OID);
const mrSchema = z.strictObject({ host: z.enum(['github', 'gitlab']), number: z.number().int().min(1), url: z.string().min(1) });
// A landing record: its key; status; ready_at, the readiness it was sorted by; retries of the merge check (0 or 1); the retry's and the update's deadlines and the
// update's start (and when it asked for a restart by hand: update.ts smokeAfterRestart); request_id (unused: null); merge_commit and archive_dir once known; the merge
// request; the updater's pid and start; each update step's exit code; the result.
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

// The landing's id: the SHA-256 (hex) of the JSON array [workspace, ticket, created_at, iteration, sha] (LANDING_ID its form); its record's path.
export const landingId = (key: LandingKey): string => createHash('sha256').update(JSON.stringify([key.workspace, key.ticket, key.created_at, key.iteration, key.sha])).digest('hex');
export const LANDING_ID = /^[0-9a-f]{64}$/;
const landingDir = (stateDir: string): string => join(stateDir, AUTO_LAND_DIR);
export const landingPath = (stateDir: string, id: string): string => join(landingDir(stateDir), `${id}.json`);

// The records' folder, made when missing; refused (landing_dir_unsafe) when it is a link or no folder.
async function ensureDir(stateDir: string): Promise<string> {
  const dir = landingDir(stateDir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const found = await lstat(dir);
  if (found.isSymbolicLink() || !found.isDirectory()) {
    throw new FactoryError('landing_dir_unsafe', `${AUTO_LAND_DIR} in the state folder is not a folder of its own.`);
  }
  return dir;
}

// One record: undefined when there is none; refused (landing_record_invalid) when it is a link, no regular file, or does not parse.
export async function readLanding(stateDir: string, id: string): Promise<LandingRecord | undefined> {
  const path = landingPath(stateDir, id);
  const found = await lstat(path).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? undefined : Promise.reject(error)));
  const parsed = found === undefined ? undefined : found.isFile() ? recordSchema.safeParse(JSON.parse(await readFile(path, 'utf8'))) : { success: false as const };
  if (parsed !== undefined && !parsed.success) {
    throw new FactoryError('landing_record_invalid', `The landing record ${id} is ${found?.isFile() === true ? 'invalid' : 'not a regular file'}.`);
  }
  return parsed?.data;
}

// Every record, and the ids of the files that could not be read (a link, a non-regular file, an invalid one; the folder itself when it is a link, no
// folder, or its lstat or listing fails but for ENOENT, EACCES among them): those leave the ownership unresolved. No folder (ENOENT): none.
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

// The job store port of the landing's transition-free MR creation and merge: each merge_request event marked as the landing's (auto_land), no decision row.
export function landingStore(store: JobStorePort, landingId: string): JobStorePort {
  const mark = (record: EventRecord): EventRecord => ('type' in record && record.type === 'merge_request' ? { ...record, auto_land: { landing_id: landingId } } : record);
  const jobs = new Proxy(store.jobs, { get: (target, name) => (name === 'appendEvent' ? (w: string, t: string, record: EventRecord) => target.appendEvent(w, t, mark(record))
    : ((value: unknown) => (typeof value === 'function' ? value.bind(target) : value))(Reflect.get(target, name, target))) });
  return { jobs, job: (w, t) => store.job(w, t), transition: (...args) => store.transition(...args) };
}

// The record replaced atomically (a temporary file renamed over it, never through a link).
export async function writeLanding(stateDir: string, id: string, record: LandingRecord): Promise<void> {
  await ensureDir(stateDir);
  await writeFileAtomic(landingPath(stateDir, id), Buffer.from(`${JSON.stringify(recordSchema.parse(record), null, 2)}\n`));
}

// The claim: the record created exclusively (O_EXCL: an existing file or link refuses); false when
// the id has a record already (a revision is attempted once).
export async function claimLanding(stateDir: string, id: string, record: LandingRecord): Promise<boolean> {
  await ensureDir(stateDir);
  let handle;
  try {
    handle = await open(landingPath(stateDir, id), 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return false;
    }
    throw error;
  }
  try {
    await handle.writeFile(`${JSON.stringify(recordSchema.parse(record), null, 2)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  return true;
}

// The record that owns the ticket (a status of OWNING_STATUSES), if any; 'unresolved' while a record or the folder cannot be read (it might).
export async function landingOwner(stateDir: string, workspace: string, ticket: string): Promise<{ id: string; record: LandingRecord } | 'unresolved' | undefined> {
  return ticketLandingOwner(await listLandings(stateDir), workspace, ticket);
}

// landingOwner's rule over one listLandings result (the dashboard reads it once per payload): an unreadable record or folder first.
export function ticketLandingOwner(listed: Awaited<ReturnType<typeof listLandings>>, workspace: string, ticket: string): { id: string; record: LandingRecord } | 'unresolved' | undefined {
  return listed.unreadable.length > 0 ? 'unresolved' : listed.records.find(({ record }) => OWNING_STATUSES.includes(record.status) && record.key.workspace === workspace && record.key.ticket === ticket);
}

// The fence of an action on the ticket while the automatic landing owns it, failing closed: refused with code (landing_in_progress
// by default) unless the action is the owning landing's own (landingId), and while the ownership cannot be resolved.
export async function checkLandingFence(stateDir: string, workspace: string, ticket: string, landingId?: string, code = 'landing_in_progress'): Promise<void> {
  const owner = await landingOwner(stateDir, workspace, ticket);
  if (owner === 'unresolved' || (owner !== undefined && owner.id !== landingId)) {
    throw new FactoryError(code, owner === 'unresolved' ? `A record of the automatic landing cannot be read, so whether it owns ${workspace}/${ticket} is not known; fix or remove it in the state folder's ${AUTO_LAND_DIR}.`
      : `The automatic landing of ${workspace}/${ticket} is under way (${owner.record.status}); wait for it to finish.`);
  }
}

// The landing's texts redacted: every key by its form, every environment value of 8+ characters (the forge tokens) and Claude Code's credentials (Redactor.freeText).
let redactor: Redactor | undefined;
export function scrubText(text: string): string {
  redactor ??= new Redactor({ cwd: process.cwd() });
  return scrubCredentials(redactor.freeText(text));
}

// A detail as an event, a notification and the Stream show it: scrubbed, the state folder as <state>, one line, at most 500 characters.
export function scrubDetail(text: string, stateDir: string): string {
  const scrubbed = scrubText(text).replaceAll(stateDir, '<state>').replace(/\s+/gu, ' ').trim();
  return scrubbed.length > 500 ? `${scrubbed.slice(0, 499)}…` : scrubbed;
}

// Whether the job's log holds a landing_exclusion of the run and iteration with the landing's ID and detail.
async function hasExclusion(jobs: JobStore, job: Job, id: string | null, detail: string): Promise<boolean> {
  const text = await readFile(jobs.eventsPath(job.workspace, job.ticket), 'utf8').catch(() => '');
  return text.split('\n').some((line) => {
    if (!line.includes('"type":"landing_exclusion"')) {
      return false;
    }
    try {
      const record = JSON.parse(line) as { iteration?: unknown; created_at?: unknown; landing_id?: unknown; detail?: unknown };
      return record.iteration === job.iteration && record.created_at === job.created_at && record.landing_id === id && record.detail === detail;
    } catch { // a line that is not JSON is no exclusion
      return false;
    }
  });
}

// Whether the job's log holds an auto_land event of the landing with the action.
async function hasLandingEvent(jobs: JobStore, workspace: string, name: string, id: string, action: AutoLandAction): Promise<boolean> {
  const text = await readFile(jobs.eventsPath(workspace, name), 'utf8').catch(() => '');
  return text.split('\n').some((line) => line.includes('"type":"auto_land"') && line.includes(`"landing_id":"${id}"`) && line.includes(`"action":"${action}"`));
}

// What the automatic landing needs of sf serve.
export interface AutoLandPorts {
  stateDir: string; jobs: JobStore; locks: Pick<LockPort, 'locked' | 'gitLocked'>; resolve(name: string): Promise<Workspace>;
  // MrPart.createMergeRequest and mergeMergeRequest with the landing's id (and the job and attempt it began on, and its push's approval under the user's standing delegation: the run and the prepared commit it verified; the attempted commit and the check's observer).
  createMergeRequest(workspace: string, ticket: string, landing: { id: string; job: Job; attempt: DeliveryAttempt; approval: { run: string; oid: string } }): Promise<MrOutcome>;
  mergeMergeRequest(workspace: string, ticket: string, landing: { id: string; sha: string; onOutcome: (observed: MergeCheckObservation) => void }): Promise<{ mr: JobMr }>;
  // The landing marked once (archive.ts markLanded; the job when marked); the job archived with its Task file (ControlPart.archiveFinished); an archived
  // job's Task file moved (Setup.archiveTicket); the runner's recover_landing request (ControlPart.request).
  markLanded(job: Job, id: string, commit: string | null): Promise<Job | undefined>; archive(workspace: string, ticket: string, id: string): Promise<Retired>;
  archiveTask(workspace: string, ticket: string, id: string): Promise<void>; recover(workspace: string, ticket: string, request: { landing_id: string; fix: string }): Promise<unknown>;
  dependencyStates(refs: TicketRef[], options: { fresh: boolean }): Promise<DependencyRow[]>; updating(): boolean; queueHeld(): Promise<boolean>;
  // RunQueue.holdIfFree, releaseIfOwn and replaceHoldIfOwn (auto-land-holds.ts: a user's hold never changed), and the queue's hold reason now.
  holdIfFree(reason: string): Promise<'taken' | 'own' | 'other'>; releaseIfOwn(reason: string): Promise<boolean>; holdReason(): Promise<string | null>;
  replaceHoldIfOwn(own: string, failure: string): Promise<'replaced' | 'taken' | 'other'>;
  // A restart_pending update verified (update.ts smokeAfterRestart): waiting while the build's sf serve runs, else the installed smoke's outcome.
  verifyRestart?: (id: string) => Promise<'waiting' | 'updated' | 'smoke_failed'>;
  // The newest planner activity (plannerActivity, ms); the detached sf update --landing <id> and whether it lives; an action's notification (landingNotifier).
  plannerActivity(): Promise<number | undefined>; spawnUpdater(id: string): void; updaterAlive(updater: { pid: number; start: string }): boolean;
  notify(workspace: string, ticket: string, action: AutoLandAction, detail: string): void;
  // origin's tip of the branch ('' when unreadable) and whether origin's fetched base contains the commit; default: Git in the checkout under its Git lock.
  remoteTip?: (workspace: Workspace, branch: string) => Promise<string>; baseContains?: (workspace: Workspace, base: string, sha: string) => Promise<boolean>;
  // Whether the landing updates are off now (landingUpdatesOff); default: the registry file, read without its checkouts.
  updatesOff?: () => Promise<boolean>;
  // The clock (ms), the 5-minute load average and the parallelism it is compared with, the log.
  clock?: () => number; load?: () => number; parallelism?: () => number; log?: (line: string) => void;
}

// What became of the merge, for the record's next step; a candidate: the job, its workspace, the time it is sorted by and its attempted commit.
type Landed = { kind: 'archive' } | { kind: 'wait'; reason: string } | { kind: 'retry'; observed: MergeCheckObservation } | { kind: 'recover'; observed: MergeCheckObservation } | { kind: 'release'; code: string; reason: string };
interface Candidate { job: Job; workspace: Workspace; readyAt: string; sha: string }

// sf serve's automatic landing: its serialized passes (pass), the eligible jobs (candidates) and their evidence (evidence), each record's steps.
export class AutoLand {
  readonly #ports: AutoLandPorts;
  #running: Promise<void> | undefined;
  #lastSample = Number.NEGATIVE_INFINITY;
  #again = false; #calm = false; #closed = false;
  readonly #logged = new Set<string>(); readonly #heldFor = new Set<string>(); // the problems logged; the restart_pending landings held

  constructor(ports: AutoLandPorts) {
    this.#ports = ports;
  }

  #now = (): number => (this.#ports.clock ?? Date.now)();
  #iso = (offset = 0): string => new Date(this.#now() + offset).toISOString();
  #log = (line: string): void => (this.#ports.log ?? ((text: string) => console.error(text)))(line);

  // Once per key until it clears: a repeated problem is logged once.
  #logOnce(key: string, line: string): void {
    if (!this.#logged.has(key)) {
      this.#logged.add(key);
      this.#log(line);
    }
  }

  // No pass starts after close; one under way ends on its own.
  close = (): void => void (this.#closed = true);

  // One pass, serialized: a pass asked while one runs runs once more after it. Never rejects.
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
    if (listed.unreadable.length > 0) { // ownership unresolved: no claim
      return this.#logOnce(`unreadable ${listed.unreadable.join(',')}`, `The automatic landing claims nothing: ${listed.unreadable.length} landing record(s) cannot be read (${listed.unreadable.join(', ')}).`);
    }
    const after = await listLandings(stateDir); // an interrupted finish's own hold released; a slot owned or unresolved, sf update or a held queue: no claim
    await releaseStaleHold(after, await this.#ports.holdReason(), (reason) => this.#ports.releaseIfOwn(reason));
    if (after.unreadable.length > 0 || after.records.some(({ record }) => OWNING_STATUSES.includes(record.status)) || this.#ports.updating() || (await this.#ports.queueHeld())) return;
    for (const candidate of await this.candidates()) {
      const claimed = await this.#claim(candidate);
      if (claimed !== undefined) {
        await this.#land(claimed.id, claimed.record);
        return;
      }
    }
  }

  // The eligible jobs, in the order they land.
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

  // The job's eligibility (auto-land-eligibility.ts): an eligible job is a candidate; a continues refusal is reported once (notified);
  // an exclusion stays with the user, recorded once (#exclude, never notified), a missing proof logged once as well.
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

  // An exclusion recorded: under the operation lock, with the job read again and still the same run, iteration, state and prepared
  // commit, a landing_exclusion event unless the log has one of the run and iteration with the same ID and detail. Never notified.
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

  // Why the job's iteration lacks the evidence a landing needs, or undefined when it has it all.
  evidence(job: Job, workspace: Workspace, sha: string): Promise<string | undefined> {
    return landingEvidence(this.#ports.jobs, job, workspace, sha);
  }

  // A refusal of a revision reported once: its auto_land event (refused), unless the log has one of
  // the landing, and its notification.
  async #reportOnce(job: Job, id: string, reason: string): Promise<void> {
    const { jobs, stateDir } = this.#ports;
    if (await hasLandingEvent(jobs, job.workspace, job.ticket, id, 'refused')) {
      return;
    }
    const detail = scrubDetail(reason, stateDir);
    await jobs.appendEvent(job.workspace, job.ticket, { ts: now(), iteration: job.iteration, type: 'auto_land', action: 'refused', landing_id: id, detail });
    this.#ports.notify(job.workspace, job.ticket, 'refused', detail);
  }

  // The claim: under the operation lock, with the job read again and still the candidate (state,
  // created_at, iteration, prepared commit), not marked merged (merged_on_target: the pass of merged jobs or Merged — archive,
  // before its Archive), not a canary whose workspace went back to classic, and no record owning the ticket, the record created exclusively. undefined when it was not claimed.
  async #claim(candidate: Candidate): Promise<{ id: string; record: LandingRecord } | undefined> {
    const { jobs, locks, stateDir } = this.#ports;
    const { job, sha } = candidate;
    const key: LandingKey = { workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, iteration: job.iteration, sha };
    const id = landingId(key);
    return locks.locked(async () => {
      const current = await jobs.read(job.workspace, job.ticket).catch(() => undefined);
      if (current === undefined || current.created_at !== job.created_at || current.iteration !== job.iteration || current.state !== job.state || current.prepared_commit !== sha
        || (await mergedOnTarget(jobs.eventsPath(job.workspace, job.ticket))) || (await this.#waitingCanary(current))) {
        return undefined;
      }
      const listed = await listLandings(stateDir);
      if (ticketLandingOwner(listed, job.workspace, job.ticket) !== undefined) {
        return undefined;
      }
      const record: LandingRecord = {
        key, status: 'pending', ready_at: new Date(Date.parse(candidate.readyAt)).toISOString(), retries: 0, check_deadline: null, update_deadline: null,
        update_started_at: null, request_id: null, merge_commit: null, archive_dir: null,
        updater: null, ...claimFields(current, listed.records), result: null,
      };
      return (await claimLanding(stateDir, id, record)) ? { id, record } : undefined;
    });
  }

  #write = async (id: string, record: LandingRecord): Promise<LandingRecord> => (await writeLanding(this.#ports.stateDir, id, record), record);
  // A workflow canary whose workspace's engine is not workflow now: the advisory reader (a file it cannot read is classic) on this state directory, never cached.
  #waitingCanary = async (job: Job): Promise<boolean> => job.canary_revision !== undefined && (await readWorkspaceEngine(job.workspace, this.#ports.stateDir)) !== 'workflow';

  // The record's next step, by its status.
  async #advance(id: string, start: LandingRecord): Promise<void> {
    let record = start;
    switch (record.status) {
      case 'pending': // cut off (a pass takes its own claim and retry on at once): said on the record first
        await this.#land(id, await this.#write(id, { ...record, steps: cutOffSteps(record.steps) }));
        return;
      case 'retry_wait':
        if (this.#retryDue(record)) {
          await this.#land(id, await this.#write(id, { ...record, status: 'pending', retries: 1, check_deadline: null })); // its retry event went out with retry_wait
        }
        return;
      case 'recovering':
        await this.#recoverAgain(id, record);
        return;
      case 'archiving':
        await this.#archive(id, record);
        return;
      case 'planner_wait':
        await this.#plannerWait(id, record);
        return;
      case 'updating':
        await this.#updating(id, record);
        return;
      case 'finished':
        return;
    }
  }

  // The retry is due at the deadline, or once the 5-minute load is below the parallelism (sampled
  // at most every LOAD_SAMPLE_MS).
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

  // The job of the record's key, as it is now; undefined when gone or another job or revision.
  async #keyJob(record: LandingRecord): Promise<Job | undefined> {
    const job = await this.#ports.jobs.read(record.key.workspace, record.key.ticket).catch(() => undefined);
    return job !== undefined && job.created_at === record.key.created_at && job.iteration === record.key.iteration && job.prepared_commit === record.key.sha ? job : undefined;
  }

  // An auto_land event of the record's job (current, else its archived directory), and its notification.
  async #event(record: LandingRecord, id: string, action: AutoLandAction, detail: string, archivedName?: string): Promise<void> {
    const { jobs, stateDir } = this.#ports;
    const { workspace, ticket } = record.key;
    const text = scrubDetail(detail, stateDir);
    const name = archivedName ?? ticket;
    try {
      await jobs.appendEvent(workspace, name, { ts: now(), iteration: record.key.iteration, type: 'auto_land', action, landing_id: id, detail: text });
    } catch (error) {
      this.#log(`${workspace}/${ticket}: the auto_land ${action} event could not be written: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.#ports.notify(workspace, ticket, action, text);
  }

  // The revision left to the user: the record finished with the reason, its refused event.
  async #release(id: string, record: LandingRecord, code: string, reason: string): Promise<void> {
    await this.#finish(id, { ...record, result: { code, reason: scrubDetail(reason, this.#ports.stateDir) } });
    await this.#event(record, id, 'refused', `${code}: ${reason}`);
  }

  // The landing of a pending record: the push and the merge request, the remote branch, the check
  // and the merge; then the archive, a retry, the recovery or the release; still pending for the next pass while a runner holds off its pin (waitsForPin).
  async #land(id: string, start: LandingRecord): Promise<void> {
    let record = start;
    const outcome = await this.#landing(id, record).catch(async (error: unknown): Promise<Landed> => {
      const reason = error instanceof Error ? error.message : String(error);
      return waitsForPin(await this.#keyJob(start), start.steps, error) ? { kind: 'wait', reason } : { kind: 'release', code: error instanceof FactoryError ? error.code : 'landing_failed', reason };
    });
    record = (await readLanding(this.#ports.stateDir, id)) ?? record;
    switch (outcome.kind) {
      case 'wait': return this.#logOnce(`pin ${id}`, outcome.reason);
      case 'archive': return this.#archive(id, await this.#write(id, { ...record, status: 'archiving' }));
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
    // A recovered revision's is taken up under the operation lock before anything else, however far it came (workflow-landing-recovery.ts, takeUpLanding).
    const recovered = record.steps[RECOVERED_REVISION] === 1;
    const host = job !== undefined && recovered ? await this.#request(id, record, job) : undefined;
    if (host !== undefined) job = await this.#keyJob(record);
    if (job === undefined || (job.state !== 'ready_for_human_review' && job.state !== 'pushed')) {
      // A job archived before an interruption goes on to its archive's replay; anything else is released.
      const current = await this.#ports.jobs.read(workspaceName, ticket).catch(() => undefined);
      if (current === undefined || current.created_at !== record.key.created_at) {
        return { kind: 'archive' };
      }
      return { kind: 'release', code: 'job_changed', reason: `The job is ${current.state}, iteration ${current.iteration}; the landing began on iteration ${record.key.iteration}.` };
    }
    // Merged already (before an interruption, or on the host): marked once (logMerged writes no second mark), then archived; a recovered revision's once confirmed.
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
    try {
      const merged = await this.#ports.mergeMergeRequest(workspaceName, ticket, { id, sha, onOutcome: (seen) => void (observed = seen) });
      if (recovered) return await this.#recoveredMerge(id, record, job); // the merge's answer names no base; not confirmed: looked up once more below, then thrown
      const marked = await this.#mark((await this.#keyJob(record)) ?? job, id, merged.mr.merge_commit ?? null);
      await this.#write(id, { ...((await readLanding(stateDir, id)) ?? record), merge_commit: merged.mr.merge_commit ?? null });
      return marked;
    } catch (error) {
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
      // A forge error on the merge (or before it): a landing only when the base contains the commit, and a recovered revision's exact request is merged too.
      if (recovered) return this.#recoveredMerge(id, record, job, error);
      if (await this.#baseContains(workspace, job.base, sha)) return this.#mark((await this.#keyJob(record)) ?? job, id, null);
      throw error;
    }
  }

  // The push and the merge request, approved by the standing delegation (decided by rule); a failure throws, which releases the landing.
  async #request(id: string, { key }: LandingRecord, job: Job): Promise<JobMr | undefined> {
    const { error, mr } = await this.#ports.createMergeRequest(key.workspace, key.ticket, { id, job, attempt: openAttempt(), approval: { run: key.created_at, oid: key.sha } });
    if (error !== undefined) throw new FactoryError(error.code, error.message);
    return mr;
  }

  // A recovered revision's merge, confirmed on the host and on the base now (confirmedMerge), then marked; failure: what its own merge failed with.
  async #recoveredMerge(id: string, record: LandingRecord, job: Job, failure?: unknown): Promise<Landed> {
    const { workspace, sha } = record.key;
    const mr = await confirmedMerge(job, sha, await this.#request(id, record, job), async () => this.#baseContains(await this.#ports.resolve(workspace), job.base, sha), failure);
    await this.#write(id, { ...record, mr: identity(mr), merge_commit: mr.merge_commit ?? null });
    return this.#mark({ ...job, mr }, id, mr.merge_commit ?? null);
  }

  // The landing marked, then to be archived; released when the job changed meanwhile.
  #mark = async (job: Job, id: string, commit: string | null): Promise<Landed> =>
    ((await this.#ports.markLanded(job, id, commit)) === undefined ? { kind: 'release', code: 'job_changed', reason: 'The job changed before its landing could be marked.' } : { kind: 'archive' });

  // `git fetch --no-tags origin <base>` under the Git lock, then whether origin/<base> contains sha (the port's own answer, when given).
  async #baseContains(workspace: Workspace, base: string, sha: string): Promise<boolean> {
    if (this.#ports.baseContains !== undefined) return this.#ports.baseContains(workspace, base, sha);
    return this.#ports.locks.gitLocked(workspace.name, async () => {
      const fetched = await runGit(workspace.workCheckout, ['fetch', '--no-tags', 'origin', base], 1024 * 1024, 60_000);
      return fetched.code === 0 && (await runGit(workspace.workCheckout, ['merge-base', '--is-ancestor', sha, `refs/remotes/origin/${base}`])).code === 0;
    });
  }

  // The recovery: the runner's recover_landing request with the Fix; the record finished either way
  // (dispatched, or the refusal), which releases the ticket.
  async #recover(id: string, start: LandingRecord, observed: MergeCheckObservation): Promise<void> {
    const fix = recoveryFix(observed);
    await writeFileAtomic(`${landingPath(this.#ports.stateDir, id)}.fix`, Buffer.from(fix)); // kept for a dispatch after a restart
    // The retry's outcome on the record lets the runner keep a workflow run on its engine (workflow-landing-recovery.ts); a conflict sets none.
    const trigger = observed.outcome === 'failed' || observed.outcome === 'timed_out' ? { [RECOVER_TRIGGERS[observed.outcome]]: 1 } : {};
    const record = await this.#write(id, { ...start, status: 'recovering', steps: { ...start.steps, ...trigger } });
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

  // A recovering record found by a later pass (sf serve restarted before the dispatch's answer): done when the job left pushed with this
  // landing's record (dispatched); else dispatched again with the Fix kept beside the record (the runner takes up a cut-off attempt once, or refuses one begun on the workflow engine).
  async #recoverAgain(id: string, record: LandingRecord): Promise<void> {
    const job = await this.#ports.jobs.read(record.key.workspace, record.key.ticket).catch(() => undefined);
    if (job?.landing_recovery?.landing_id === id && job.state !== 'pushed') { // dispatched: the job left pushed; still pushed, it is taken up again
      await this.#finish(id, { ...record, result: { code: 'recovery', reason: 'The recovery was dispatched.' } });
      return;
    }
    const kept = await lstat(`${landingPath(this.#ports.stateDir, id)}.fix`).then((found) => (found.isFile() ? readFile(`${landingPath(this.#ports.stateDir, id)}.fix`, 'utf8') : undefined), () => undefined);
    await this.#dispatch(id, record, kept ?? recoveryFix({ outcome: 'failed', diagnostic: 'The merge check did not pass; its details were not kept.', outputTail: [] }));
  }

  // The archive: the job (still of the key) archived with its Task file; one archived before an
  // interruption is found by its created_at and its Task file's move resumed. Then the planner wait, or the finish when updates are off.
  async #archive(id: string, start: LandingRecord): Promise<void> {
    const { jobs } = this.#ports;
    const { workspace, ticket, created_at } = start.key;
    let record = start;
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
      record = await this.#write(id, { ...record, status: 'planner_wait', archive_dir: archived, update_deadline: record.update_deadline ?? this.#iso(UPDATE_CAP_MS) });
      this.#ports.notify(workspace, ticket, 'archived', scrubDetail(`Merged and archived (${archived}).`, this.#ports.stateDir));
    } catch (error) {
      this.#logOnce(`archive ${id}`, `${workspace}/${ticket}: the landed job could not be archived yet: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    await this.#withoutUpdate(id, record);
  }

  // An archived landing whose updater is not launched, by the workspace's auto_land_update now: off, its result recorded first (a later pass completes
  // it whatever the setting says then), its update_skipped event once, then finished. Whether the update must not start in this pass: finished, or tried
  // again at the next pass, as the registry (the setting is not known) or the job's log (the event is not known to be there) cannot be read or written.
  // The registry alone is read, never the checkout. A workspace no longer registered has no setting: updates on.
  async #withoutUpdate(id: string, start: LandingRecord): Promise<boolean> {
    const { workspace, ticket } = start.key;
    let record = start;
    if (record.result?.code !== UPDATE_OFF_CODE) {
      try {
        if (!(await (this.#ports.updatesOff ?? (async () => landingUpdatesOff(await loadRegistry())))())) return false;
      } catch (error) {
        this.#logOnce(`update setting ${id}`, `${workspace}/${ticket}: the update waits, auto_land_update cannot be read: ${error instanceof Error ? error.message : String(error)}`);
        return true;
      }
      record = await this.#write(id, { ...record, result: { code: UPDATE_OFF_CODE, reason: UPDATE_OFF_REASON } });
    }
    try {
      await this.#tellSkipped(id, record);
    } catch (error) {
      this.#logOnce(`update skipped ${id}`, `${workspace}/${ticket}: the landing waits, its update_skipped event could not be confirmed or written: ${error instanceof Error ? error.message : String(error)}`);
      return true;
    }
    await this.#finish(id, record);
    return true;
  }

  // The archived job's update_skipped event, unless its log has it already; a last line without its newline is closed first, the event itself too, as the
  // Stream shows closed lines only (followLines). Throws while the log cannot be read or written; an archived job whose directory is gone has no Stream.
  async #tellSkipped(id: string, record: LandingRecord): Promise<void> {
    const { jobs } = this.#ports;
    const { workspace, ticket, iteration } = record.key;
    const name = archivedName(record) ?? ticket;
    const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';
    const text = await readFile(jobs.eventsPath(workspace, name), 'utf8').catch((error: unknown) => (missing(error) ? '' : Promise.reject(error)));
    const told = text.split('\n').some((line) => {
      try {
        const event = JSON.parse(line) as { type?: unknown; action?: unknown; landing_id?: unknown } | null;
        return event?.type === 'auto_land' && event.action === 'update_skipped' && event.landing_id === id;
      } catch { // an empty or cut-off line is no event
        return false;
      }
    });
    try {
      if (text !== '' && !text.endsWith('\n')) await appendFile(jobs.eventsPath(workspace, name), '\n');
      if (told) return;
      await jobs.appendEvent(workspace, name, { ts: now(), iteration, type: 'auto_land', action: 'update_skipped', landing_id: id, detail: UPDATE_OFF_REASON });
    } catch (error) {
      if (!missing(error)) throw error;
      this.#log(`${workspace}/${ticket}: the archived job is gone, so its update_skipped event is written nowhere.`);
    }
  }

  // Ten quiet planner minutes (or the cap), then the updater, spawned once (update_started_at); one that never took its record to updating counts as
  // interrupted once the start is claimed as such (claimStart, exclusive of the updater's claim): an updater's claim is followed while it lives.
  async #plannerWait(id: string, record: LandingRecord): Promise<void> {
    if (record.update_started_at !== null) {
      const now = await readLanding(this.#ports.stateDir, id); // read again: an updater that took the record meanwhile is followed
      if (now?.status === 'planner_wait' && this.#now() - Date.parse(record.update_started_at) >= UPDATER_START_MS) {
        const found = await claimStart(landingPath(this.#ports.stateDir, id), 'interrupted'); // undefined: ours; 'interrupted': a replay
        const dead = typeof found === 'object' && found !== null && !this.#ports.updaterAlive(found) && (await readLanding(this.#ports.stateDir, id))?.status === 'planner_wait';
        await (found === undefined || found === 'interrupted' || dead ? this.#held(id, now, 'update_interrupted', 'The updater did not start.') : undefined);
      }
      return;
    }
    if (await this.#withoutUpdate(id, record)) return;
    // Quiet since the archive (the deadline less the cap) and since the planners' last activity, whichever is later.
    const deadline = record.update_deadline === null ? this.#now() : Date.parse(record.update_deadline);
    const quietSince = Math.max(deadline - UPDATE_CAP_MS, (await this.#ports.plannerActivity()) ?? Number.NEGATIVE_INFINITY);
    if (this.#now() < deadline && this.#now() - quietSince < PLANNER_QUIET_MS) {
      return;
    }
    await this.#ports.holdIfFree(ownHold(record, id)); // kept through the whole update, a rollback's marker removal included (auto-land-holds.ts)
    await this.#write(id, { ...record, update_started_at: this.#iso() });
    this.#ports.spawnUpdater(id);
  }

  // The updater's outcome: one of HOLD_CODES, or an updater that ended without one, finishes the landing with a failure hold (#held); restart_pending
  // keeps the record (the slot) and its own hold (ownHold: taken at the spawn, again once per sf serve) until a restarted sf serve's smoke passed or failed.
  async #updating(id: string, record: LandingRecord): Promise<void> {
    if (record.result?.code === 'restart_pending') {
      if (!this.#heldFor.has(id) && this.#heldFor.add(id)) { // once per sf serve (sf serve's start took it already: serveStartHolds, own)
        const taken = await this.#ports.holdIfFree(ownHold(record, id));
        const text = `The automatic landing's update restart_pending: ${record.result.reason} ${taken === 'other' ? 'The run queue was held by someone else already: that hold stays as it is, and the landing took none.' : 'The run queue is held until then.'}`;
        await ((await hasLandingEvent(this.#ports.jobs, record.key.workspace, archivedName(record) ?? record.key.ticket, id, 'held')) ? undefined : this.#event(record, id, 'held', text, archivedName(record)));
      }
      return ((await this.#ports.verifyRestart?.(id)) ?? 'waiting') === 'waiting' ? undefined : this.#updating(id, (await readLanding(this.#ports.stateDir, id)) ?? record);
    }
    if (record.result !== null) {
      if (!HOLD_CODES.includes(record.result.code)) { // installed, up to date, or refused before anything was pulled (a replay too): finished, its own hold released
        await this.#finish(id, record);
        await this.#event(record, id, record.result.code === 'updated' || record.result.code === 'up_to_date' ? 'updated' : 'refused', record.result.reason, archivedName(record));
        return;
      }
      return this.#held(id, record, record.result.code, record.result.reason);
    }
    if (record.updater !== null && !this.#ports.updaterAlive(record.updater)) {
      await this.#held(id, record, 'update_interrupted', 'The updater ended without an outcome.');
    }
  }

  // A failed update: the landing's own hold swapped for a failure hold (the user releases it) in one step with no queue pass (replaceHoldIfOwn;
  // a free queue takes it); a user's hold stays as it is, which the landing's record and event say. Then the landing finished.
  async #held(id: string, record: LandingRecord, code: string, reason: string): Promise<void> {
    const text = `The automatic landing's update ${code}: ${reason}`;
    const swap = await this.#ports.replaceHoldIfOwn(ownHold(record, id), `auto_land:${record.key.workspace}/${record.key.ticket} ${scrubDetail(text, this.#ports.stateDir)}`);
    const kept = swap === 'other' ? ' The run queue was held by someone else already: that hold stays as it is.' : '';
    await this.#finish(id, { ...record, result: { code, reason: `${scrubDetail(reason, this.#ports.stateDir)}${kept}` } });
    await this.#event(record, id, 'held', `${text}${kept}`, archivedName(record));
  }

  // Every path that finishes a landing ends here: its own hold released if still its own (idempotent), then the record finished, so a stop in
  // between replays the release (and a finished record's hold left over goes at the next pass: releaseStaleHold). The steps the job's runner
  // wrote on the record meanwhile (its recovery's marker) stay on it.
  async #finish(id: string, record: LandingRecord): Promise<void> {
    await this.#ports.releaseIfOwn(ownHold(record, id));
    const written = await readLanding(this.#ports.stateDir, id);
    await this.#write(id, { ...record, steps: { ...written?.steps, ...record.steps }, status: 'finished' });
  }
}

// The archived directory's name of a record (jobs/<workspace>/<name>), for its events.
function archivedName(record: LandingRecord): string | undefined {
  return record.archive_dir === null ? undefined : record.archive_dir.split('/').at(-1);
}

export const identity = (mr: JobMr): LandingMr => ({ host: mr.host, number: mr.number, url: mr.url });
