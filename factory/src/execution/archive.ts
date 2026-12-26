// Archive finished jobs and find jobs already merged. The merge mark precedes the archive.
// The pass reads the Git host with GET and fetches targets. Archive keeps the branch and commits.
import { join } from 'node:path';
import { releaseAllAgentScratch } from '../agent-scratch.js';
import { MOVE_STATES, sitsOnPart } from '../builds-on.js';
import { pushedBranch } from '../continues.js';
import { FactoryError } from '../errors.js';
import { chooseForge, type Forge, type ForgeKind, forgeFor } from '../forge.js';
import { mergedOnTarget } from '../digest-jobs.js';
import { runGit } from '../git.js';
import { handMergeCommit } from '../hand-merge.js';
import { type Job, type JobMr, type JobState, now, oldRun, sameMr } from '../jobs.js';
import { storeMessages } from '../landing-messages.js';
import { firstLanding, type Landing, landingIdentity, landingMergeTime, readLandings } from '../landings.js';
import { originUrl } from '../mr.js';
import { readFindings, recordOfLanding, writeFindings } from '../mr-findings.js';
import { SILENT_LINES } from '../notify.js';
import type { Workspace } from '../registry.js';
import { branchMerged, ticketMerged } from '../setup.js';
import { TASK_DIR } from '../task-file.js';
import { updateMarked } from '../update.js';
import { checkLandingFence, landingOwner } from './auto-land.js';
import type { Retired } from './dto.js';
import { cutOffError } from './errors.js';
import { sameRequest } from './mr-landing.js';
import { type JobStorePort, type LockPort, lockedJob, type SettingsPort } from './ports.js';
import { exists } from './shared.js';

const FETCH_TIMEOUT_MS = 60_000;
export const MERGED_FIRST_MS = 60_000;
export const MERGED_EVERY_MS = 10 * 60_000;

// Setup takes its own lock. Undefined lets the caller try archiving the job alone.
export async function archiveWithTask(settings: SettingsPort, job: Job, landingId?: string): Promise<Retired | undefined> {
  const archive = settings.archiveTicket;
  const workspace = archive === undefined ? undefined : await settings.resolve(job.workspace).catch(() => undefined);
  if (archive === undefined || workspace === undefined || !(await exists(join(workspace.workCheckout, TASK_DIR, `${job.ticket}.md`)))) {
    return undefined;
  }
  return archive(job.workspace, job.ticket, landingId);
}

export function markLanded(ports: Pick<MergedPorts, 'store' | 'locks' | 'settings'>, job: Job, landingId: string, commit: string | null): Promise<Job | undefined> {
  const found: Found = job.mr !== null ? recordedMerge(job.mr, commit ?? job.mr.merge_commit ?? null, job.mr.merged_at) : { how: 'base', commit: job.prepared_commit };
  return logMerged(ports, job, found, landingId);
}

// An unreadable landing record blocks archiving because it may own the ticket.
async function owned(settings: SettingsPort, job: Pick<Job, 'workspace' | 'ticket'>, landingId?: string): Promise<boolean> {
  const owner = await landingOwner(settings.config.stateDir, job.workspace, job.ticket);
  return owner === 'unresolved' || (owner !== undefined && owner.id !== landingId);
}

// Read the job under the caller's lock. Stage findings and messages before moving the folder.
// Both use the first dated landing. If staging fails, log it and keep archiving.
// storeMessages handles its own failures without throwing.
export async function archiveWithFindings(store: JobStorePort, job: Job): Promise<string> {
  const landing = await datedLanding(store, job).catch(() => 'unreadable' as const);
  try {
    await stageFindings(store, job, landing);
  } catch { // Findings could not be staged. Goals reports a gap after archive.
    console.error(`${job.workspace}/${job.ticket}: the MR findings record could not be staged; the job is archived without it.`);
  }
  await storeMessages(store.jobs, job, landing);
  // Release agent scratch before moving the job folder so its references can be cleared.
  await releaseAllAgentScratch(store.jobs.dir(job.workspace, job.ticket)).catch((error: unknown) => console.error(error));
  return store.jobs.archive(job.workspace, job.ticket);
}

// Undefined means no dated landing. Unreadable includes logs skipped for size.
async function datedLanding(store: JobStorePort, job: Job): Promise<Landing | 'unreadable' | undefined> {
  const read = await readLandings(store.jobs.eventsPath(job.workspace, job.ticket));
  return read.status === 'read' ? firstLanding([{ created_at: job.created_at, dir: job.ticket, landings: read.landings }])?.landing : 'unreadable';
}

async function stageFindings(store: JobStorePort, job: Job, landing: Landing | 'unreadable' | undefined): Promise<void> {
  if (landing === 'unreadable') {
    throw new Error('the event log could not be read');
  }
  if (landing === undefined) {
    return;
  }
  const dir = store.jobs.dir(job.workspace, job.ticket);
  // Preserve any progress already recorded for this landing when archive is retried.
  const kept = await readFindings(dir);
  if (kept !== undefined && kept !== 'invalid' && recordOfLanding(kept, job.created_at, landing)) {
    return;
  }
  const identity = landingIdentity(landing.mr);
  const cutoff = landingMergeTime(landing, job.mr) ?? landing.ts;
  await writeFindings(dir, {
    version: 1, created_at: job.created_at, mr_key: identity?.key ?? null, observed_at: landing.ts, cutoff,
    attempts: 0, attempted_at: null, status: identity === undefined ? 'gap' : 'pending', roots: [],
  });
}

export interface MergedPorts {
  store: JobStorePort;
  locks: LockPort;
  settings: SettingsPort;
  archive(workspace: string, ticket: string): Promise<Retired>;
  markHandedDone(workspace: string, ticket: string, silent?: boolean, still?: (job: Job) => boolean): Promise<unknown>;
  // Silent suppresses notification. The predicate checks the job again under the lock.
  takeback(workspace: string, ticket: string, silent?: boolean, still?: (job: Job) => boolean): Promise<unknown>;
  move(workspace: string, ticket: string): Promise<unknown>;
  drainFindings(): void;
}

// A merge request found by branch has no `recorded` job record to match under the lock.
type Found = {
  how: 'base' | 'host' | 'user' | 'hand'; commit: string | null; mr?: number; mr_host?: ForgeKind; mr_url?: string; merged_at?: string;
  subject?: string; recorded?: JobMr;
};

const recordedMerge = (mr: JobMr, commit: string | null, mergedAt: string | undefined): Found => ({
  how: 'host', mr: mr.number, mr_host: mr.host, mr_url: mr.url, commit, ...(mergedAt !== undefined ? { merged_at: mergedAt } : {}), recorded: mr,
});

export class MergedPass {
  readonly #failures = new Set<string>();
  readonly #handChecked = new Map<string, number>();
  readonly #ports: () => MergedPorts;
  #running = false;

  constructor(ports: () => MergedPorts) {
    this.#ports = ports;
  }

  async run(): Promise<Job[]> {
    if (this.#running) {
      return [];
    }
    this.#running = true;
    try {
      const ports = this.#ports();
      const started = Date.now();
      // Cache whether each workspace is due for a hand-merge check so all its jobs get checked.
      const decided = new Map<string, boolean>();
      const handDue = (workspace: string): boolean => {
        let due = decided.get(workspace);
        if (due === undefined) {
          const last = this.#handChecked.get(workspace);
          due = last === undefined || started - last >= MERGED_EVERY_MS;
          if (due) {
            this.#handChecked.set(workspace, started);
          }
          decided.set(workspace, due);
        }
        return due;
      };
      let archived: Job[];
      try {
        archived = await archiveMerged(ports, this.#failures, handDue);
      } finally {
        // Start the findings drain even if archiving found nothing or failed. Do not wait for it.
        ports.drainFindings();
      }
      await moveParts(ports, this.#failures);
      return archived;
    } finally {
      this.#running = false;
    }
  }

  // Merged — archive trusts the user's report, even if the branch is gone.
  // The saved mark lets a retry archive the job if retirement fails.
  // Moving the Task files can fail after the job is archived.
  async markMerged(workspaceName: string, ticket: string): Promise<Retired & { state: JobState }> {
    const ports = this.#ports();
    const job = await ports.store.job(workspaceName, ticket);
    await checkLandingFence(ports.settings.config.stateDir, workspaceName, ticket);
    if (job.state === 'handed_over') {
      await ports.markHandedDone(workspaceName, ticket);
    } else if (job.state === 'ready_for_human_review') {
      if ((job.handover?.step ?? null) !== null) {
        throw cutOffError(job, job.handover!.step!);
      }
    } else if (job.state !== 'pushed') {
      throw new FactoryError('invalid_state', `Merged — archive needs a job ready for review, handed over or pushed; it is ${job.state}.`);
    }
    const marked = await logMerged(ports, job, { how: 'user', commit: null });
    if (marked === undefined) {
      const current = await ports.store.jobs.read(workspaceName, ticket).catch(() => undefined);
      throw new FactoryError('invalid_state', `The job changed meanwhile; it is ${current?.state ?? 'gone'}. Nothing was archived.`);
    }
    const archived = await ports.archive(workspaceName, ticket);
    if (!this.#running) {
      await moveParts(ports, this.#failures);
    }
    return { state: marked.state, ...archived };
  }
}

// Never throws. A failed move can leave a part taken back and ready for the next pass.
// Take back a handed-over part first so its runner can move it from its own worktree.
// Log failures once per job until a move succeeds.
export async function moveParts(ports: MergedPorts, failures: Set<string>): Promise<void> {
  if (updateMarked(ports.settings.config.stateDir)) {
    return;
  }
  let jobs: Job[];
  try {
    jobs = await ports.store.jobs.list();
  } catch (error) {
    console.error(`The parts phase of the pass of merged jobs could not list the jobs: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  for (const job of jobs) {
    if (oldRun(job) || !MOVE_STATES.includes(job.state) || !sitsOnPart(job) || (job.handover?.step ?? null) !== null) {
      continue;
    }
    const key = `${job.workspace}/${job.ticket} move`;
    try {
      const workspace = await ports.settings.resolve(job.workspace).catch(() => undefined);
      if (workspace === undefined || !(await ticketMerged(ports.store.jobs, { workspace: job.workspace, ticket: job.builds_on! }, workspace.workCheckout))) {
        continue;
      }
      if (job.state === 'handed_over') {
        await ports.takeback(job.workspace, job.ticket, true, (current) => samePart(job, current) && !oldRun(current));
      }
      await ports.move(job.workspace, job.ticket);
      failures.delete(key);
    } catch (error) {
      if (!failures.has(key)) {
        failures.add(key);
        console.error(`${job.workspace}/${job.ticket}: not moved onto ${job.base}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}

const samePart = (found: Job, current: Job): boolean => sitsOnPart(current) && current.created_at === found.created_at && current.iteration === found.iteration
  && current.builds_on === found.builds_on && current.builds_on_commit === found.builds_on_commit;

interface Run {
  fetched: Map<string, Promise<boolean>>;
  forges: Map<string, Promise<Forge | undefined>>;
  handDue(workspace: string): boolean;
}

// Reject bases starting with a dash before passing them to Git.
const candidate = (job: Job): boolean => !job.base.startsWith('-')
  && (job.state === 'pushed' || ((job.state === 'handed_over' || job.state === 'ready_for_human_review') && (job.handover?.step ?? null) === null));

async function archiveMerged(ports: MergedPorts, failures: Set<string>, handDue: (workspace: string) => boolean): Promise<Job[]> {
  const run: Run = { fetched: new Map(), forges: new Map(), handDue };
  const archived: Job[] = [];
  for (const job of await ports.store.jobs.list()) {
    if (!candidate(job)) {
      continue;
    }
    try {
      // Check ownership again under the lock in logMerged, before writing the mark.
      if (await owned(ports.settings, job)) {
        continue;
      }
      const workspace = await ports.settings.resolve(job.workspace).catch(() => undefined);
      const found = workspace === undefined ? undefined : await signal(ports, failures, run, job, workspace);
      if (found === undefined) {
        continue;
      }
      if (job.state === 'handed_over') {
        await ports.markHandedDone(job.workspace, job.ticket, found.how === 'hand', found.how === 'hand' ? (current) => sameHandEvidence(job, current) : undefined);
      }
      const marked = await logMerged(ports, job, found);
      if (marked !== undefined) {
        await ports.archive(job.workspace, job.ticket);
        archived.push(marked);
      }
    } catch (error) {
      console.error(`${job.workspace}/${job.ticket}: the pass of merged jobs failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return archived;
}

// The first proof wins. A recorded host merge survives a failed lookup for its merge time.
// Skip host checks for continued jobs. Their merge request may predate the job's changes.
// Check for a hand merge before ancestry so the mark can carry the actual merge commit and date.
async function signal(ports: MergedPorts, failures: Set<string>, run: Run, job: Job, workspace: Workspace): Promise<Found | undefined> {
  if (job.continues === null && (job.state !== 'ready_for_human_review' || job.mr !== null)) {
    const forgeOfRun = (): Promise<Forge | undefined> => {
      if (!run.forges.has(workspace.name)) {
        run.forges.set(workspace.name, forgeOf(ports.settings, workspace));
      }
      return run.forges.get(workspace.name)!;
    };
    if (job.mr?.state === 'merged') {
      const recorded = recordedMerge(job.mr, job.mr.merge_commit ?? null, job.mr.merged_at);
      if (job.mr.merged_at !== undefined) {
        return recorded;
      }
      const forge = await forgeOfRun();
      const enriched = forge === undefined ? undefined : await askHost(forge, job, workspace, failures);
      return enriched ?? recorded;
    }
    const forge = await forgeOfRun();
    const found = forge === undefined ? undefined : await askHost(forge, job, workspace, failures);
    if (found !== undefined) {
      return found;
    }
  }
  const fetched = (): Promise<boolean> => {
    const target = `${job.workspace}/${job.base}`;
    if (!run.fetched.has(target)) {
      run.fetched.set(target, fetchTarget(ports.locks, workspace, job.base, failures));
    }
    return run.fetched.get(target)!;
  };
  // If a job qualifies for a hand-merge check, defer ancestry until that check finds no merge.
  if (job.mr?.state !== 'merged' && job.base_commit !== null && job.prepared_commit !== null) {
    if (!run.handDue(job.workspace) || !(await fetched())) {
      return undefined;
    }
    // A failed hand-merge check cannot rule one out, so defer the ancestry check.
    const hand = await handMerge(ports, failures, job, workspace);
    if (hand !== undefined) {
      return hand === 'failed' ? undefined : hand;
    }
  }
  // Branch ancestry cannot prove that a handed-over job's IDE changes reached the target.
  if (job.state !== 'pushed' || !(await fetched())) {
    return undefined;
  }
  const commit = await ports.locks.gitLocked(job.workspace, () => branchMerged(workspace.workCheckout, job));
  return commit === undefined ? undefined : { how: 'base', commit };
}

// The caller must fetch the target. Undefined means no hand merge was found or checked.
// A Git failure returns 'failed' and is logged once per job until a successful check.
async function handMerge(ports: MergedPorts, failures: Set<string>, job: Job, workspace: Workspace): Promise<Found | 'failed' | undefined> {
  const { base_commit: baseCommit, prepared_commit: prepared } = job;
  if (baseCommit === null || prepared === null) {
    return undefined;
  }
  const key = `${job.workspace}/${job.ticket} hand`;
  try {
    const found = await ports.locks.gitLocked(job.workspace, () => handMergeCommit(workspace.workCheckout, { ...job, base_commit: baseCommit, prepared_commit: prepared }, FETCH_TIMEOUT_MS));
    failures.delete(key);
    return found === undefined ? undefined : { how: 'hand', commit: found.commit, subject: found.subject, merged_at: found.committed_at };
  } catch (error) {
    if (!failures.has(key)) {
      failures.add(key);
      console.error(`${job.workspace}/${job.ticket}: the check for a merge by hand on ${job.base} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return 'failed';
  }
}

async function forgeOf(settings: SettingsPort, workspace: Workspace): Promise<Forge | undefined> {
  const origin = await originUrl(workspace.workCheckout).catch(() => undefined);
  return chooseForge(origin, settings.config.forge).ok ? forgeFor(origin, settings.config.forge) : undefined;
}

// A host read failure returns undefined. Log it once per workspace until a read succeeds.
async function askHost(forge: Forge, job: Job, workspace: Workspace, failures: Set<string>): Promise<Found | undefined> {
  const key = `${workspace.name} host`;
  if (job.mr !== null && job.mr.host !== forge.kind) {
    return undefined;
  }
  try {
    const found = await hostMerge(forge, job);
    failures.delete(key);
    return found;
  } catch (error) {
    if (!failures.has(key)) {
      failures.add(key);
      console.error(`${workspace.name}: the pass of merged jobs could not read ${forge.name}: ${error instanceof Error ? error.message : String(error)} Until a read works, a pushed job is checked on its base only.`);
    }
    return undefined;
  }
}

// When searching by branch, ignore merges older than this run. Branch names can be reused.
async function hostMerge(forge: Forge, job: Job): Promise<Found | undefined> {
  if (job.mr !== null) {
    const status = await forge.status(job.mr.number);
    if (status.state !== 'merged' || !sameRequest(job.mr, forge.kind, status)) {
      return undefined;
    }
    return recordedMerge(job.mr, job.mr.merge_commit ?? status.merge_commit ?? null, job.mr.merged_at ?? status.merged_at);
  }
  const created = Date.parse(job.created_at);
  const merged = (await forge.findMerged(pushedBranch(job), job.base)).find((mr) => Date.parse(mr.merged_at) >= created);
  return merged === undefined ? undefined : {
    how: 'host', mr: merged.number, mr_host: forge.kind, mr_url: merged.url, merged_at: merged.merged_at, commit: merged.merge_commit ?? null,
  };
}

// Log a fetch failure once per target until its next successful fetch.
async function fetchTarget(locks: LockPort, workspace: Workspace, base: string, failures: Set<string>): Promise<boolean> {
  const key = `${workspace.name}/${base}`;
  const fetch = await locks.gitLocked(workspace.name, () => runGit(workspace.workCheckout, ['fetch', '--no-tags', 'origin', base], 1024 * 1024, FETCH_TIMEOUT_MS));
  if (fetch.code === 0) {
    failures.delete(key);
    return true;
  }
  if (!failures.has(key)) {
    failures.add(key);
    const why = fetch.code === null ? 'did not finish in time' : `failed: ${fetch.stderr.trim().slice(0, 500)}`;
    console.error(`${key}: git fetch --no-tags origin ${base} ${why}. Its jobs are not checked for a merge on their base until a fetch works.`);
  }
  return false;
}

const sameHandEvidence = (found: Job, current: Job): boolean => current.created_at === found.created_at && current.iteration === found.iteration
  && current.base === found.base && current.base_commit === found.base_commit && current.prepared_commit === found.prepared_commit && current.mr?.state !== 'merged';

// Recheck ownership and merge evidence under the lock before changing the job.
// A ready job moves to pushed under this lock before the mark. A crash can split the writes.
// Write the MR record before the mark so the mark uses the merge commit and time the job kept.
function logMerged(ports: Pick<MergedPorts, 'store' | 'locks' | 'settings'>, job: Job, found: Found, landingId?: string): Promise<Job | undefined> {
  const { store, locks } = ports;
  const fromReady = job.state === 'ready_for_human_review';
  const lock = <T>(work: () => Promise<T>): Promise<T> => (fromReady ? lockedJob(locks, { workspace: job.workspace, ticket: job.ticket }, work) : locks.locked(work));
  return lock(async () => {
    let current = await store.jobs.read(job.workspace, job.ticket).catch(() => undefined);
    if (current === undefined || current.created_at !== job.created_at || (await owned(ports.settings, job, landingId))
      || (found.how === 'hand' && !sameHandEvidence(job, current))) {
      return undefined;
    }
    if (found.how === 'host') {
      const recorded = found.recorded;
      const same = recorded === undefined
        ? current.mr === null && pushedBranch(current) === pushedBranch(job) && current.base === job.base
        : current.mr !== null && sameMr(current.mr, recorded);
      if (!same || current.continues !== null) {
        return undefined;
      }
    }
    if (fromReady && current.state === 'ready_for_human_review' && (current.handover?.step ?? null) === null) {
      current = await store.transition(current, 'pushed', 'marked_done', undefined, found.how === 'hand' ? SILENT_LINES : undefined);
    }
    if (current.state !== 'pushed') {
      return undefined;
    }
    let mark = found;
    if (found.how === 'host') {
      if (current.mr !== null) {
        const mr = mergedRecord(current.mr, found);
        if (mr !== current.mr) {
          current = { ...current, mr };
          await store.jobs.write(current);
        }
        mark = recordedMerge(mr, mr.merge_commit ?? null, mr.merged_at);
      }
    }
    if (!(await mergedOnTarget(store.jobs.eventsPath(job.workspace, job.ticket)))) {
      await store.jobs.appendEvent(job.workspace, job.ticket, {
        ts: now(), iteration: current.iteration, type: 'merged_on_target', commit: mark.commit, target: current.base, how: mark.how, ...(mark.mr !== undefined ? { mr: mark.mr } : {}),
        ...(mark.mr_host !== undefined ? { mr_host: mark.mr_host } : {}), ...(mark.mr_url !== undefined ? { mr_url: mark.mr_url } : {}),
        ...(mark.merged_at !== undefined ? { merged_at: mark.merged_at } : {}), ...(mark.subject !== undefined ? { subject: mark.subject } : {}),
      });
    }
    return current;
  });
}

function mergedRecord(mr: JobMr, found: Found): JobMr {
  const commit = typeof mr.merge_commit === 'string' ? undefined : found.commit ?? undefined;
  const mergedAt = mr.merged_at === undefined ? found.merged_at : undefined;
  if (mr.state === 'merged' && commit === undefined && mergedAt === undefined) {
    return mr;
  }
  return { ...mr, state: 'merged', ...(commit !== undefined ? { merge_commit: commit } : {}), ...(mergedAt !== undefined ? { merged_at: mergedAt } : {}) };
}
