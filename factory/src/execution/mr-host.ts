// Refresh or find a job's merge request using only read access to the Git host.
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
  // Refuse a recorded host that differs from origin.
  forge: (job: Job) => Promise<Forge>;
  event: (job: Job, action: 'updated' | 'found') => Promise<void>;
}

// A merged record is final, but a later refresh can fill in its missing merge time.
// Return the original object when nothing changes.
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
      // The host was read outside the lock. Discard a reply if its job or MR changed.
      if (current.created_at !== job.created_at || current.mr === null || !sameMr(current.mr, recorded) || !sameRequest(current.mr, host.kind, status)) {
        return { state: current.state, branch: current.branch, mr: current.mr };
      }
      const mr = updatedMr(current.mr, host.kind, status);
      if (mr === current.mr) {
        return { state: current.state, branch: current.branch, mr: current.mr, status };
      }
      const next: Job = { ...current, mr };
      await store.jobs.write(next);
      // Filling in a merge time alone does not count as a state change.
      if (mr.state !== current.mr.state) {
        await event(next, 'updated');
      }
      return { state: next.state, branch: next.branch, mr, status };
    });
  }

  // Use the newest listed request. found counts all open matches.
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
      // Keep any MR recorded during the host read. Skip the write if the lookup is stale.
      if (current.mr !== null || !sameRun || !MR_LOOKUP_STATES.includes(current.state) || pushedBranch(current) !== branch || current.base !== job.base
        || status.number !== listed.number || status.url !== listed.url) {
        const ofRecord = sameRun && current.mr !== null && sameRequest(current.mr, forge.kind, status);
        return { state: current.state, branch: pushedBranch(current), mr: current.mr, ...(ofRecord ? { status } : {}), found };
      }
      // The status can show a merge that happened after the list read.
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

  // Check host and token configuration without contacting the host.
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
