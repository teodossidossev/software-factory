// A quick fix's judgement (ReviewsPart's): the change from the tree the user had (quick_fix.tree) to
// the new iteration's commit_tree is read and judged (quickFixDecision, src/quick-fix.ts).
// Small: the event, then MR preparation with the paths accepted before the quick fix, with no review,
// gate, gate level record, simplification pass or last review; the guard's scan, the test step, the MR
// text turn and the commit-tree check still run. Full: the event with its reasons, quick_fix removed,
// and the round runs as for any iteration.
//
// On a classic run it is judged first in startReview (decide). A workflow run plans its round at the
// gate before that, so there it is judged once, as its iteration is published (published): the job
// keeps quick_fix only when the change is small, and that is what the gates' facts
// (workflow-gate-reads.ts), decide and every replay go by, whatever the settings say since. The
// iteration goes into job.json with it, before anything else can stop the job: that stop, or the
// pickup after a cut, takes the job from there, at the iteration that was judged.
import { type FileChange, type Job, now } from '../jobs.js';
import { type DeltaEntry, quickFixDecision, readDelta, withoutQuickFix } from '../quick-fix.js';
import { readVerifiedSnapshot } from '../workflow-snapshot.js';
import type { JobStorePort, SettingsPort } from './ports.js';
import { jobEngine, runEngine } from './workflow-dispatch.js';
import { disputeRoutes } from './workflow-dispute-settlement.js';
import { reviewRules } from './workflow-step-model.js';

// What QuickFixStep uses: ReviewsPart's ports, the Task's may_touch as the gate level reads it
// (undefined when it cannot be read), and MR preparation with the accepted paths (MrPart's
// prepareMr, reached late, its failure handed to the user as a verdict's is).
export interface QuickFixStepPorts {
  store: JobStorePort;
  settings: SettingsPort;
  mayTouch: (job: Job) => Promise<string[] | undefined>;
  prepare: (job: Job, accepted: string[]) => Promise<void>;
}

// The quick fix's judgement of one iteration, owned by ReviewsPart.
export class QuickFixStep {
  readonly #ports: QuickFixStepPorts;

  constructor(ports: QuickFixStepPorts) {
    this.#ports = ports;
  }

  #onWorkflow(job: Job): boolean {
    return runEngine(this.#ports.settings.engine ?? jobEngine, job) === 'workflow';
  }

  // The job of an iteration just published, before anything is planned for it: a workflow run's quick
  // fix judged (the file's header), any other job as it is. The judged job is in job.json before its event,
  // so a cut or a failure right after leaves it. In MR preparation (a conflict turn's end, an unreviewed
  // change) no gate comes before the state change that follows, so until then job.json marks the iteration as
  // code no reviewer saw (mr_conflict_turn): a stop there takes no Retry. The job given back has the flag as
  // it was, and that state change writes it: there neither the write nor the event throws, a failure of either
  // is reported only, since a throw could bring back the job from before the judgement. Only under the lock.
  async published(job: Job): Promise<Job> {
    if (job.quick_fix === undefined || !this.#onWorkflow(job)) {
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

  // The decision on the job's last iteration (a job awaiting review with quick_fix): undefined when
  // it was small and no round is to run: MR preparation took the job on, or a workflow run's gate
  // stopped it; else the job without quick_fix, as written, for the review round. On a workflow run it
  // was judged small already (published): its round, planned without a reviewer, passes at that gate.
  // Only under the lock.
  async decide(job: Job): Promise<Job | undefined> {
    const { accepted } = job.quick_fix!;
    if (this.#onWorkflow(job)) {
      const gated = await this.#ports.settings.steps?.gate(job, 'review', { status: 'pass' }, { expect: ['clean'] });
      await (gated?.go === false ? undefined : this.#ports.prepare(job, accepted));
      return undefined;
    }
    const { small, event } = await this.#judge(job);
    if (small) {
      await event();
      await this.#ports.prepare(job, accepted);
      return undefined;
    }
    const full = withoutQuickFix(job);
    await this.#ports.store.jobs.write(full);
    await event();
    return full;
  }

  // Why no change is small on the job's frozen workflow: one without the stock review routes may plan its
  // reviewers whatever the facts say. One that cannot be read says nothing of its steps (the gate then stops the run).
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

  // Whether the change of the job's last iteration is small, and the writer of its event. others: the caller's own reasons why it is not.
  async #judge(job: Job, others: string[] = []): Promise<{ small: boolean; event: () => Promise<void> }> {
    const { workspace, ticket, iteration } = job;
    const { config } = this.#ports.settings;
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
      delta, files, mayTouch: await this.#ports.mayTouch(job), ...(await reviewRules(this.#ports, job)),
      maxLines: config.quickFixMaxLines, maxFiles: config.quickFixMaxFiles,
    });
    const reasons = [...decision.reasons, ...others];
    const small = reasons.length === 0;
    return {
      small,
      event: () => this.#ports.store.jobs.appendEvent(workspace, ticket, { ts: now(), iteration, type: 'quick_fix', ...(small ? { action: 'quick', files: decision.files, lines: decision.lines } : { action: 'full', reasons }) }),
    };
  }
}
