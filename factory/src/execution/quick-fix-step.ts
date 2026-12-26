// Judge quick fixes at publication, before the workflow plans review.
// The saved quick_fix field tells later gates and replays whether the change qualified.
import { type FileChange, type Job, now } from '../jobs.js';
import { type DeltaEntry, quickFixDecision, readDelta, withoutQuickFix } from '../quick-fix.js';
import { readVerifiedSnapshot } from '../workflow-snapshot.js';
import type { JobStorePort, SettingsPort } from './ports.js';
import { disputeRoutes } from './workflow-dispute-settlement.js';
import { quickFixLimits, reviewRules } from './workflow-step-model.js';

export interface QuickFixStepPorts {
  store: JobStorePort;
  settings: SettingsPort;
  // Read the work checkout's may_touch. The Implementer can edit its worktree copy.
  mayTouch: (job: Job) => Promise<string[] | undefined>; // Undefined when unreadable.
  prepare: (job: Job, accepted: string[]) => Promise<void>;
}

export class QuickFixStep {
  readonly #ports: QuickFixStepPorts;

  constructor(ports: QuickFixStepPorts) {
    this.#ports = ports;
  }

  // Call under the lock. Save the iteration with its quick-fix decision before appending the event.
  // During MR preparation, save mr_conflict_turn to block Retry on unreviewed code. Log write
  // and event failures there because throwing can restore the job from before the decision.
  async published(job: Job): Promise<Job> {
    if (job.quick_fix === undefined) {
      return job;
    }
    const { small, event } = await this.#judge(job, await this.#ownReview(job));
    const judged = small ? job : withoutQuickFix(job);
    const { jobs } = this.#ports.store;
    const report = (error: unknown): void => console.error(error);
    if (job.state === 'working') {
      await jobs.write(judged);
      await event();
    } else {
      await jobs.write({ ...judged, mr_conflict_turn: true }).catch(report);
      await event().catch(report);
    }
    return judged;
  }

  // Call under the lock after published confirms the quick fix is small.
  async decide(job: Job): Promise<void> {
    const { accepted } = job.quick_fix!;
    const gated = await this.#ports.settings.steps?.gate(job, 'review', { status: 'pass' }, { expect: ['clean'] });
    await (gated?.go === false ? undefined : this.#ports.prepare(job, accepted));
  }

  // Require full review if custom routes can launch reviewers despite the quick-fix decision.
  async #ownReview(job: Job): Promise<string[]> {
    try {
      const snapshot = await readVerifiedSnapshot(this.#ports.store.jobs.dir(job.workspace, job.ticket));
      if (snapshot === undefined) return ['unknown: the job has no frozen workflow'];
      return disputeRoutes(snapshot.payload) ? [] : ['review: the workflow has review steps of its own'];
    } catch (error) {
      console.error(error);
      return ['unknown: the frozen workflow could not be read'];
    }
  }

  async #judge(job: Job, others: string[]): Promise<{ small: boolean; event: () => Promise<void> }> {
    const { workspace, ticket, iteration } = job;
    let files: FileChange[] | undefined;
    let delta: DeltaEntry[] | { error: string };
    try {
      const meta = await this.#ports.store.jobs.readMeta(workspace, ticket, iteration);
      files = meta.files;
      if (meta.commit_tree === undefined || job.worktree === null) {
        throw new Error(meta.commit_tree === undefined ? `iteration ${iteration} has no commit tree` : 'the job has no worktree');
      }
      delta = await readDelta(job.worktree, job.quick_fix!.tree, meta.commit_tree);
    } catch (error) {
      console.error(error);
      delta = { error: (error as Error).message.slice(0, 300) };
    }
    const decision = quickFixDecision({
      delta, files, mayTouch: await this.#ports.mayTouch(job), ...(await reviewRules(this.#ports, job)), ...(await quickFixLimits(this.#ports, job)),
    });
    const reasons = [...decision.reasons, ...others];
    const small = reasons.length === 0;
    return {
      small,
      event: () => this.#ports.store.jobs.appendEvent(workspace, ticket, { ts: now(), iteration, type: 'quick_fix', ...(small ? { action: 'quick', files: decision.files, lines: decision.lines } : { action: 'full', reasons }) }),
    };
  }
}
