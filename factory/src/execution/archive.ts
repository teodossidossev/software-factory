// The Archive of a finished job with its active Task file, Merged — archive, and sf serve's pass of
// merged jobs: the helpers of ControlPart's archiveFinished, markMerged and archiveMergedJobs. The
// Archive is reset for a finished job (the branch and its commits stay); with an active Task file it
// is Setup's ticket archive (SettingsPort.archiveTicket), which moves the Task file to the archive
// too. Merged — archive and the pass mark a job merged (merged_on_target) before its Archive; neither
// deletes a branch or a commit, and the pass sends only GET requests to the Git host and only
// `git fetch --no-tags origin <base>` to origin. The pass also finds a job the user merged by hand
// (handMerge): a commit of origin's base that names the job's ticket and changes one of its paths;
// such a job is archived without a notification. Then the parts phase (moveParts): every part waiting
// for review whose change sits on a ticket now merged is asked to move onto its base, in its runner
// (a handed-over part on the workflow engine is taken back from the checkout first);
// the move fetches and rebases as MR preparation does. Every move of a job directory to its archive
// name goes through archiveWithFindings, which stages the run's MR findings record and the workspace's
// messages after the merge first (sf serve sends those, src/landing-messages.ts); each scheduled pass
// then starts the drain of the findings records (src/mr-findings.ts) without awaiting it.
import { join } from 'node:path';
import { releaseAllAgentScratch } from '../agent-scratch.js';
import { MOVE_STATES, sitsOnPart } from '../builds-on.js';
import { pushedBranch } from '../continues.js';
import { FactoryError } from '../errors.js';
import { chooseForge, type Forge, type ForgeKind, forgeFor } from '../forge.js';
import { mergedOnTarget } from '../digest-jobs.js';
import { runGit } from '../git.js';
import { handMergeCommit } from '../hand-merge.js';
import { type Job, type JobMr, type JobState, now, sameMr } from '../jobs.js';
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
import { jobEngine, runEngine } from './workflow-dispatch.js';

// How long the pass waits for the fetch of one target.
const FETCH_TIMEOUT_MS = 60_000;
// sf serve runs the pass a minute after its start, then every 10 minutes.
export const MERGED_FIRST_MS = 60_000;
export const MERGED_EVERY_MS = 10 * 60_000;

// Setup's ticket archive of a finished job whose Task file is active in the work checkout: the job
// it retired with it, in Setup's own lock acquisition. undefined when it does not apply (no Setup
// bound, a workspace that cannot be resolved, no active Task file), or when no job was left to
// retire: the caller then retires the job alone (and refuses a job that is gone).
// landingId: the automatic landing's own Archive, passed on to Setup's (src/execution/auto-land.ts).
export async function archiveWithTask(settings: SettingsPort, job: Job, landingId?: string): Promise<Retired | undefined> {
  const archive = settings.archiveTicket;
  const workspace = archive === undefined ? undefined : await settings.resolve(job.workspace).catch(() => undefined);
  if (archive === undefined || workspace === undefined || !(await exists(join(workspace.workCheckout, TASK_DIR, `${job.ticket}.md`)))) {
    return undefined;
  }
  return archive(job.workspace, job.ticket, landingId);
}

// The automatic landing's mark of its landing (src/execution/auto-land.ts): merged_on_target once,
// through logMerged with the landing's id: how host with the job's recorded merge request and its
// merge commit when known; without a recorded merge request, how base with the prepared commit. The
// job when marked, else undefined.
export function markLanded(ports: Pick<MergedPorts, 'store' | 'locks' | 'settings'>, job: Job, landingId: string, commit: string | null): Promise<Job | undefined> {
  const found: Found = job.mr !== null ? recordedMerge(job.mr, commit ?? job.mr.merge_commit ?? null, job.mr.merged_at) : { how: 'base', commit: job.prepared_commit };
  return logMerged(ports, job, found, landingId);
}

// Whether the automatic landing owns the ticket (its records, src/execution/auto-land.ts); a record
// that cannot be read leaves it owned (the pass and Merged — archive leave it alone).
async function owned(settings: SettingsPort, job: Pick<Job, 'workspace' | 'ticket'>, landingId?: string): Promise<boolean> {
  const owner = await landingOwner(settings.config.stateDir, job.workspace, job.ticket);
  return owner === 'unresolved' || (owner !== undefined && owner.id !== landingId);
}

// The move of a job directory to its archive name (JobStore.archive), its MR findings record staged
// first (src/mr-findings.ts), under the caller's lock with the job read in it: for the run's first
// dated landing only (none: nothing staged), pending with the canonical key of the merge request
// the mark names and the cutoff (the host's merge time, landingMergeTime, else the mark's time); a
// gap when the mark names none or its names disagree (landingIdentity). A record already there of
// the same run and landing (recordOfLanding: created_at, the mark's time and the key; a retry)
// stays as it is. A staging that fails is logged in fixed words
// and the archive goes on: Goals counts the archived run without a record as a gap. Then, for the same
// landing and whether or not that record was written, the workspace's messages after the merge are stored
// beside it (src/landing-messages.ts storeMessages, which never throws). Returns the archive name.
export async function archiveWithFindings(store: JobStorePort, job: Job): Promise<string> {
  const landing = await datedLanding(store, job).catch(() => 'unreadable' as const);
  try {
    await stageFindings(store, job, landing);
  } catch { // the record is optional: the archive goes on, Goals shows the gap
    console.error(`${job.workspace}/${job.ticket}: the MR findings record could not be staged; the job is archived without it.`);
  }
  await storeMessages(store.jobs, job, landing);
  // Reset and archive: the agents' scratch released for good, never archived with the job.
  await releaseAllAgentScratch(store.jobs.dir(job.workspace, job.ticket)).catch((error: unknown) => console.error(error));
  return store.jobs.archive(job.workspace, job.ticket);
}

// The run's first dated landing, which both records go by; undefined without one, 'unreadable' when the
// job's event log could not be read.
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

// What the pass and Merged — archive use of ControlPart: its stores, locks and settings, the Archive
// (archiveFinished), the hand-over's step to pushed (markHandedDone, with its refusals; silent: no
// notification) and the drain of the MR findings records (MrFindings.drain: started, never awaited).
export interface MergedPorts {
  store: JobStorePort;
  locks: LockPort;
  settings: SettingsPort;
  archive(workspace: string, ticket: string): Promise<Retired>;
  markHandedDone(workspace: string, ticket: string, silent?: boolean, still?: (job: Job) => boolean): Promise<unknown>;
  // A handed-over job back from the user's checkout (HandoverPart.takeback); silent: without a notification;
  // still: whether the job read under the lock is still the one to take back.
  takeback(workspace: string, ticket: string, silent?: boolean, still?: (job: Job) => boolean): Promise<unknown>;
  // The move of a part onto its base, asked of its runner (ControlPart.request, kind move).
  move(workspace: string, ticket: string): Promise<unknown>;
  drainFindings(): void;
}

// How a merge was found (merged_on_target's how, mr, mr_host, mr_url, merged_at, commit and
// subject); recorded: the job's merge request record the host's merge is of (absent for a merge
// request found by the job's branch, and for base, user and hand). A hand merge has its commit's
// subject and committer date (merged_at).
type Found = {
  how: 'base' | 'host' | 'user' | 'hand'; commit: string | null; mr?: number; mr_host?: ForgeKind; mr_url?: string; merged_at?: string;
  subject?: string; recorded?: JobMr;
};

// The host mark of the recorded merge request, with the host's merge time and merge commit when known.
const recordedMerge = (mr: JobMr, commit: string | null, mergedAt: string | undefined): Found => ({
  how: 'host', mr: mr.number, mr_host: mr.host, mr_url: mr.url, commit, ...(mergedAt !== undefined ? { merged_at: mergedAt } : {}), recorded: mr,
});

// The state of sf serve's pass of merged jobs across its runs (ControlPart holds one), and Merged —
// archive: the fetch targets and host reads whose failure was logged, when each workspace was last
// checked for hand merges, and whether a run is under way; a run started meanwhile does nothing and
// returns no job. ports: ControlPart's, read at each call.
export class MergedPass {
  readonly #failures = new Set<string>();
  // Per workspace, the start (Date.now()) of the last run that checked it for hand merges.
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
      // A workspace is checked for hand merges at most once every MERGED_EVERY_MS: decided at its
      // first job of the run, and the same for all its jobs in the run.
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
        // After every archive phase, an empty or failed one too: the drain runs on its own, outside the locks.
        ports.drainFindings();
      }
      await moveParts(ports, this.#failures);
      return archived;
    } finally {
      this.#running = false;
    }
  }

  // Merged — archive: the user says the job's change is merged (any way; the branch may be gone).
  // A handed_over job first goes to pushed through markHandedDone (its refusals too); a
  // ready_for_human_review job goes to pushed in logMerged, in the lock acquisition of its mark; then
  // the pushed job gets merged_on_target (how user, once) and the Archive, which removes a worktree
  // and keeps the branch, as sf reset does. Neither origin nor the host is asked. When the Archive
  // fails, the job stays pushed and marked: a second call archives it. After the Archive, the parts
  // phase (moveParts), unless a run is under way: the run asks them.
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

// The parts phase of the pass of merged jobs and of Merged — archive: every job in MOVE_STATES whose
// change sits on the prepared commit of the ticket it builds on (sitsOnPart), with no step of the
// hand-over in progress, whose workspace resolves and whose builds_on ticket is merged (ticketMerged,
// in the workspace's checkout), is asked to move onto its base (ports.move, in its runner). A
// handed-over part on the workflow engine is taken back from the user's checkout first, without a
// notification, only while it is still the part listed (samePart, under its lock): its move starts from its own
// worktree, and the preparation hands it over again. A part
// on the classic engine is taken back by the move itself. A refusal or failure is logged once per job
// until a move of it works; a part taken back then waits ready, for the next pass; the next job is
// tried. Nothing is asked while the factory is being updated. Never throws.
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
    if (!MOVE_STATES.includes(job.state) || !sitsOnPart(job) || (job.handover?.step ?? null) !== null) {
      continue;
    }
    const key = `${job.workspace}/${job.ticket} move`;
    try {
      const workspace = await ports.settings.resolve(job.workspace).catch(() => undefined);
      if (workspace === undefined || !(await ticketMerged(ports.store.jobs, { workspace: job.workspace, ticket: job.builds_on! }, workspace.workCheckout))) {
        continue;
      }
      const onWorkflow = (current: Job): boolean => runEngine(ports.settings.engine ?? jobEngine, current) === 'workflow';
      if (job.state === 'handed_over' && onWorkflow(job)) {
        await ports.takeback(job.workspace, job.ticket, true, (current) => samePart(job, current) && onWorkflow(current));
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

// Whether the ticket's job is still the run the parts phase listed, its change still on the same commit of the
// same ticket: one replaced, revised or moved since stays as it is, in the user's checkout too.
const samePart = (found: Job, current: Job): boolean => sitsOnPart(current) && current.created_at === found.created_at && current.iteration === found.iteration
  && current.builds_on === found.builds_on && current.builds_on_commit === found.builds_on_commit;

// What one run of the pass reads once: the fetch of each target, the Forge of each workspace; and
// whether a workspace is due for the check for hand merges (MergedPass.run).
interface Run {
  fetched: Map<string, Promise<boolean>>;
  forges: Map<string, Promise<Forge | undefined>>;
  handDue(workspace: string): boolean;
}

// The jobs the pass looks at, with a base that is no option: every pushed job; every handed_over
// job with no step of the hand-over in progress (one with continues for a hand merge only: a
// continued branch's merge request was open before the job and may be merged without its change);
// every ready_for_human_review job with no cut-off step of the hand-over, for its recorded merge
// request (signals 1 and 2) and a hand merge.
const candidate = (job: Job): boolean => !job.base.startsWith('-')
  && (job.state === 'pushed' || ((job.state === 'handed_over' || job.state === 'ready_for_human_review') && (job.handover?.step ?? null) === null));

// sf serve's pass of merged jobs. The signals of each candidate, in order; the first that says
// merged decides (signal). A merged handed_over job first goes to pushed through markHandedDone (a
// refusal leaves it for the next run, logged; silent for a hand merge); a ready_for_human_review
// one in logMerged; then merged_on_target in its event log and the Archive (its Task file too). A
// workspace that cannot be resolved is skipped. Returns the jobs archived, as they were when
// archived (pushed).
async function archiveMerged(ports: MergedPorts, failures: Set<string>, handDue: (workspace: string) => boolean): Promise<Job[]> {
  const run: Run = { fetched: new Map(), forges: new Map(), handDue };
  const archived: Job[] = [];
  for (const job of await ports.store.jobs.list()) {
    if (!candidate(job)) {
      continue;
    }
    try {
      // A job the automatic landing owns is its own to mark and archive (checked again in logMerged).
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

// Whether the job is merged, and how:
// 1. host, without a request: the merge request the factory recorded is merged, with its merge
//    time. Without a valid time, when the workspace's forge is on and of the record's host, one
//    status read (through askHost, its failures logged as signal 2's) asks for it; a read that fails
//    or does not confirm leaves the time unknown, and the recorded merge still counts.
// 2. host, when the workspace's forge is on: the recorded merge request (of the origin's host) the
//    host reports merged; without a record, the latest merged merge request of the job's branch
//    into its base merged at or after the job's created_at (an older job's branch of the same name
//    does not count). A host error is logged once per workspace until a host read of it works.
// Both are skipped for a job with continues, and for a ready_for_human_review job without a recorded
// merge request (its branch is not looked up).
// 3. hand, for each of the three states (handMerge), when the workspace is due (Run.handDue): one
//    `git fetch --no-tags origin <base>` per workspace and target in the work checkout under its Git
//    lock (it moves refs/remotes/origin/<base> and FETCH_HEAD only), then a commit of origin/<base>
//    that names the ticket and changes a path of the job's change. Before the base signal, so a
//    pushed job merged by hand is marked with that commit, its subject and its committer date.
// 4. base, for a pushed job only, when it can have a hand-merge check after one in the same run that
//    worked and found none: the same fetch, then branchMerged (src/setup.ts): the job's tip is an
//    ancestor of origin/<base>. A squash or rebase merge is not: only the host, a hand merge or
//    Merged — archive finds it. For a handed_over job no ancestor is read: its commits are the
//    user's, and no ref shows its change on the base.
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
      // askHost reads only a forge of the record's host.
      const enriched = forge === undefined ? undefined : await askHost(forge, job, workspace, failures);
      return enriched ?? recorded;
    }
    const forge = await forgeOfRun();
    const found = forge === undefined ? undefined : await askHost(forge, job, workspace, failures);
    if (found !== undefined) {
      return found;
    }
  }
  // The fetch of the job's target, once per run.
  const fetched = (): Promise<boolean> => {
    const target = `${job.workspace}/${job.base}`;
    if (!run.fetched.has(target)) {
      run.fetched.set(target, fetchTarget(ports.locks, workspace, job.base, failures));
    }
    return run.fetched.get(target)!;
  };
  // A merge request the factory tracks as merged is that path's to mark (signal 1, or none for a
  // job with continues): never a hand merge besides. A job without a base or prepared commit is not
  // checked for one, and fetches nothing for it. A job that can be checked waits for a run its
  // workspace is due in: the base signal never decides before its hand merge was looked for.
  if (job.mr?.state !== 'merged' && job.base_commit !== null && job.prepared_commit !== null) {
    if (!run.handDue(job.workspace) || !(await fetched())) {
      return undefined;
    }
    // A check that failed could not tell: the base signal waits for one that works.
    const hand = await handMerge(ports, failures, job, workspace);
    if (hand !== undefined) {
      return hand === 'failed' ? undefined : hand;
    }
  }
  if (job.state !== 'pushed' || !(await fetched())) {
    return undefined;
  }
  const commit = await ports.locks.gitLocked(job.workspace, () => branchMerged(workspace.workCheckout, job));
  return commit === undefined ? undefined : { how: 'base', commit };
}

// Signal 3 (no fetch of its own; the caller fetched the target): handMergeCommit (src/hand-merge.ts)
// under the workspace's Git lock, read only: the merge found, undefined when the check found none,
// 'failed' when it could not tell (a Git failure, logged once per job until a check of it works).
// A job without a base or prepared commit is not checked: undefined.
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

// The workspace's Forge when its merge requests are on (its origin's host and token), else undefined.
async function forgeOf(settings: SettingsPort, workspace: Workspace): Promise<Forge | undefined> {
  const origin = await originUrl(workspace.workCheckout).catch(() => undefined);
  return chooseForge(origin, settings.config.forge).ok ? forgeFor(origin, settings.config.forge) : undefined;
}

// Signal 2 (GET only); undefined when the host says not merged or fails, which is logged once per
// workspace until a host read of it works again.
async function askHost(forge: Forge, job: Job, workspace: Workspace, failures: Set<string>): Promise<Found | undefined> {
  const key = `${workspace.name} host`;
  // A merge request of another host than the origin's is not read (and no read clears the logged failure).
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

// The host's word on the job (GET only): its recorded merge request's state, else the latest merged
// merge request of its branch into its base merged at or after the job's created_at. A status of
// another host, number or URL than the record's says nothing: undefined, as not merged. A recorded
// one keeps its own merge commit and merge time; the host's fill them when missing.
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

// The fetch of a target before the pass reads it; whether it worked. A failure is logged once per
// target until a fetch of it works again.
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

// Whether the job read now (current) is still the one a hand merge was found for (found): the same
// run and iteration, base, base and prepared commits (the range and the paths the check read), and
// no merge request the factory tracks as merged (that path's to mark). A stale finding is dropped;
// the next due check looks again.
const sameHandEvidence = (found: Job, current: Job): boolean => current.created_at === found.created_at && current.iteration === found.iteration
  && current.base === found.base && current.base_commit === found.base_commit && current.prepared_commit === found.prepared_commit && current.mr?.state !== 'merged';

// merged_on_target in the job's event log, under the lock and only while the ticket's job is still
// this one and pushed (no new job since it was read); written once: a log that has one gets no
// second, and keeps its own. A host merge also needs the job still without continues and the merge
// request it was found by unchanged: the same record (host, number, URL), or, found by the branch,
// still no record on the same pushed branch and base. A recorded merge request is written merged
// first, with the merge commit (a null one counts as missing) and the host's merge time it lacked;
// the mark then carries the record's commit and time as written, so a time recorded meanwhile (the
// first one) is the mark's too. A ticket the automatic landing owns is marked only by that landing
// (landingId). A job read ready_for_human_review (its recorded merge request merged, a hand merge, or
// the user's Merged — archive) that still is, with no cut-off step of the hand-over, goes to pushed
// (marked_done) in the same lock acquisition (its job-scoped entry) once the checks of its finding
// hold (a host merge's merge request, a hand merge's evidence: sameHandEvidence), silent for a hand
// merge (SILENT_LINES), so it is never pushed without its mark. The current job when it is marked,
// else undefined.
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
      // from: ready_for_human_review (checked above)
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

// The recorded merge request as the host's merge leaves it: merged, its missing merge commit (null
// or absent) and merge time filled from the host's; the record itself when nothing changes.
function mergedRecord(mr: JobMr, found: Found): JobMr {
  const commit = typeof mr.merge_commit === 'string' ? undefined : found.commit ?? undefined;
  const mergedAt = mr.merged_at === undefined ? found.merged_at : undefined;
  if (mr.state === 'merged' && commit === undefined && mergedAt === undefined) {
    return mr;
  }
  return { ...mr, state: 'merged', ...(commit !== undefined ? { merge_commit: commit } : {}), ...(mergedAt !== undefined ? { merged_at: mergedAt } : {}) };
}
