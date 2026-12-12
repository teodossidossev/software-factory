// The reads of a job's merge request on the Git host, for sf mr status and the dashboard's Refresh
// MR status: the recorded one's state now (a merge or close done on the host is recorded), or, for a
// job without a record in MR_LOOKUP_STATES (the user pushed it and opened its merge request by hand),
// the open ones of its branch into its base; and whether the merge request actions are on
// for a workspace. Nothing here writes to the host: a read-only token is enough.
import { FactoryError } from '../errors.js';
import { chooseForge, type Forge, type ForgeKind, type MergeRequestStatus } from '../forge.js';
import { pushedBranch } from '../continues.js';
import { type Job, type JobMr, sameMr } from '../jobs.js';
import { originUrl } from '../mr.js';
import { MR_LOOKUP_STATES } from '../stops.js';
import type { MrStatusOutcome } from './dto.js';
import { sameRequest } from './mr-landing.js';
import type { JobStorePort, LockPort, SettingsPort } from './ports.js';

export interface MrHostPorts {
  store: JobStorePort;
  locks: LockPort;
  settings: SettingsPort;
  // The Forge of the job's workspace (MrPart's, refused when the recorded host is not the origin's).
  forge: (job: Job) => Promise<Forge>;
  // Appends the job's merge_request event.
  event: (job: Job, action: 'updated' | 'found') => Promise<void>;
}

// The record after the host's status of it: a new state (open, merged or closed) with the merge
// commit the host gives; a merged record stays merged. The host's merge time fills a record
// without one, from a merged status; the first one recorded stays. A status of another host,
// number or URL changes nothing. The record itself when nothing changes.
export function updatedMr(mr: JobMr, host: ForgeKind, status: MergeRequestStatus): JobMr {
  if (!sameRequest(mr, host, status)) {
    return mr;
  }
  const mergedAt = mr.merged_at === undefined && status.state === 'merged' ? status.merged_at : undefined;
  if (mr.state === 'merged' || mr.state === status.state) {
    return mr.state === 'merged' && mergedAt !== undefined ? { ...mr, merged_at: mergedAt } : mr;
  }
  return {
    ...mr, state: status.state, ...(status.merge_commit !== undefined ? { merge_commit: status.merge_commit } : {}),
    ...(mergedAt !== undefined ? { merged_at: mergedAt } : {}),
  };
}

export class MrHostReads {
  readonly #ports: MrHostPorts;

  constructor(ports: MrHostPorts) {
    this.#ports = ports;
  }

  // sf mr status: what the host says of the job's merge request now. A merge request the
  // host has merged or closed meanwhile (by hand) is recorded so, a merged one with the host's merge
  // time (updatedMr); nobody is notified. Without a record, in MR_LOOKUP_STATES, the job's branch is
  // looked up.
  async status(workspaceName: string, ticket: string): Promise<MrStatusOutcome> {
    const { store, locks, forge, event } = this.#ports;
    const job = await store.job(workspaceName, ticket);
    if (job.mr === null && MR_LOOKUP_STATES.includes(job.state)) {
      return this.#find(job);
    }
    if (job.mr === null) {
      throw new FactoryError('invalid_state', `No merge request is recorded for ${workspaceName}/${ticket}; sf mr create opens one.`);
    }
    const recorded = job.mr;
    const host = await forge(job);
    const status = await host.status(recorded.number);
    return locks.locked(async () => {
      const current = await store.job(workspaceName, ticket);
      // Another run, or another merge request recorded meanwhile, or a reply of another host,
      // number or URL than the record's: the reply is stale or not of it, left out.
      if (current.created_at !== job.created_at || current.mr === null || !sameMr(current.mr, recorded) || !sameRequest(current.mr, host.kind, status)) {
        return { state: current.state, branch: current.branch, mr: current.mr };
      }
      const mr = updatedMr(current.mr, host.kind, status);
      if (mr === current.mr) {
        return { state: current.state, branch: current.branch, mr: current.mr, status };
      }
      const next: Job = { ...current, mr };
      await store.jobs.write(next);
      // A new state is an update; a merged record that only gains its merge time writes no event.
      if (mr.state !== current.mr.state) {
        await event(next, 'updated');
      }
      return { state: next.state, branch: next.branch, mr, status };
    });
  }

  // The open merge requests from the job's branch on origin into its base, with GET only: the newest
  // is recorded (a found event) and read as a recorded one; none records nothing. found counts them.
  async #find(job: Job): Promise<MrStatusOutcome> {
    const { store, locks, event } = this.#ports;
    const forge = await this.#ports.forge(job);
    const branch = pushedBranch(job);
    const open = await forge.findOpen(branch, job.base);
    const found = { count: open.length };
    if (open[0] === undefined) {
      return { state: job.state, branch, mr: null, found };
    }
    const listed = open[0];
    const status = await forge.status(listed.number);
    return locks.locked(async () => {
      const current = await store.job(job.workspace, job.ticket);
      const sameRun = current.created_at === job.created_at;
      // Recorded meanwhile (sf mr create, another refresh): that record stays, with the status only
      // when it is of that record. A job that left the lookup states, or whose run, branch or base
      // changed meanwhile, gets no record; a status of another merge request than the listed one
      // records nothing either.
      if (current.mr !== null || !sameRun || !MR_LOOKUP_STATES.includes(current.state) || pushedBranch(current) !== branch || current.base !== job.base
        || status.number !== listed.number || status.url !== listed.url) {
        const ofRecord = sameRun && current.mr !== null && sameRequest(current.mr, forge.kind, status);
        return { state: current.state, branch: pushedBranch(current), mr: current.mr, ...(ofRecord ? { status } : {}), found };
      }
      // A merge on the host between the list and the status is recorded merged, with its time.
      const mr: JobMr = {
        host: forge.kind, number: status.number, url: status.url, state: status.state, ...(status.merge_commit !== undefined ? { merge_commit: status.merge_commit } : {}),
        ...(status.state === 'merged' && status.merged_at !== undefined ? { merged_at: status.merged_at } : {}),
      };
      const next: Job = { ...current, mr };
      await store.jobs.write(next);
      await event(next, 'found');
      return { state: next.state, branch, mr, status, found };
    });
  }

  // Whether the merge request actions are on for a workspace: its host, or why they are off (the
  // variable missing, an origin on no supported host, the workspace gone). No request is sent.
  async host(workspaceName: string): Promise<{ host: ForgeKind | null; reason: string | null }> {
    const { settings } = this.#ports;
    let origin: string | undefined;
    try {
      origin = await originUrl((await settings.resolve(workspaceName)).workCheckout);
    } catch (error) {
      if (error instanceof FactoryError) {
        return { host: null, reason: error.message };
      }
      throw error;
    }
    const choice = chooseForge(origin, settings.config.forge);
    return choice.ok ? { host: choice.kind, reason: null } : { host: choice.kind, reason: choice.reason };
  }
}
