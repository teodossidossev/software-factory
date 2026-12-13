// The classic steps both engines run as they are, shared by the classic parts and the workflow's
// dispatch: the simplification pass's material (simplifyInput, ReviewsPart's) and the end of MR
// preparation, the branch ready for the user's review (readyStep, MrPart's). Each does exactly what
// the classic step did; the classic parts call them where the step was.
import { sitsOnPart } from '../builds-on.js';
import { handoffOffNotice } from '../config.js';
import { FactoryError } from '../errors.js';
import { simplifyFixRows } from '../fix-history.js';
import { targetBranch } from '../continues.js';
import { runGit } from '../git.js';
import { handoffSensitive, partHandoffSensitive } from '../handoff-sensitive.js';
import type { FileChange, Job, JobStore } from '../jobs.js';
import { mrMessage } from '../mr.js';
import { notificationLine } from '../patch.js';
import { withoutQuickFix } from '../quick-fix.js';
import type { Workspace } from '../registry.js';
import { endSession } from '../session.js';
import { changedBetween, type FixFiles, fixNumbers, type SimplifyInput } from '../simplify.js';
import { TASK_DIR } from '../task-file.js';
import { type DeliveryAttempt, handoverOutcome } from './delivery-effects.js';
import type { MrContent } from './dto.js';
import { pinClassic } from './workflow-dispatch-recovery.js';
import type { WorkflowSteps } from './workflow-dispatch-steps.js';
import type { JobStorePort, LivePort, SettingsPort } from './ports.js';

// The material of the simplification pass: the factory's copy of the Task file, the final Patch,
// the ledger and, per Fix section N the job appended, the files iteration N+1 changed against
// iteration N (their Patches compared). Its Fixes are its saved ones (src/fix-history.ts), those the
// Task file no longer points to included, the legacy ones with files unknown; a job without them
// reads the Task copy's Fix headings.
export async function simplifyInput(jobs: JobStore, job: Job): Promise<SimplifyInput> {
  const { workspace, ticket, iteration } = job;
  const { patch } = await jobs.readIteration(workspace, ticket, iteration);
  const meta = await jobs.readMeta(workspace, ticket, iteration);
  const task = await jobs.readReviewTask(workspace, ticket);
  if (task === undefined) {
    throw new Error(`the job has no copy of ${TASK_DIR}/${ticket}.md`);
  }
  const fixes: FixFiles[] = [];
  const rows = (await simplifyFixRows(jobs, job)) ?? fixNumbers(task).map((fix) => ({ fix, legacy: false }));
  for (const { fix, legacy } of rows) {
    let files: string[] | undefined;
    if (legacy) {
      fixes.push({ fix, files: undefined, legacy: true });
      continue;
    }
    if (fix >= 1 && fix + 1 <= iteration) {
      try {
        const before = (await jobs.readIteration(workspace, ticket, fix)).patch.toString('utf8');
        const after = (await jobs.readIteration(workspace, ticket, fix + 1)).patch.toString('utf8');
        files = changedBetween(before, after);
      } catch { // an iteration that cannot be read: its files are unknown
        files = undefined;
      }
    }
    fixes.push({ fix, files });
  }
  return { ticket, iteration, task, patch, patchTruncated: meta.patch_truncated, ledger: await jobs.readLedger(workspace, ticket), fixes };
}

// A full Git object ID: 40 (SHA-1) or 64 (SHA-256) lowercase hexadecimal characters.
const FULL_OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

// The recorded commits an explicit Approve or Create MR pushes from (MrPart's #approve, before the
// send): the push target, the prepared commit and the hand-over's saved commit, each when there is
// one, must be full object IDs; refused (invalid_state) otherwise, before anything is sent or
// recorded.
export function checkPushOids(job: Pick<Job, 'prepared_commit' | 'handover'>, target: string): void {
  for (const oid of [target, job.prepared_commit, job.handover?.saved]) {
    if (oid !== null && oid !== undefined && !FULL_OID.test(oid)) {
      throw new FactoryError('invalid_state', 'The recorded commit is not a full object id.');
    }
  }
}

// What readyStep uses of MrPart's ports and peers.
export interface ReadyPorts {
  store: JobStorePort;
  sessions: Pick<LivePort, 'live'>;
  settings: Pick<SettingsPort, 'config' | 'resolve'> & Partial<Pick<SettingsPort, 'engine'>>;
  lastFiles(job: Job): Promise<FileChange[] | undefined>;
  handOver(job: Job, workspace: Workspace, content: MrContent, attempt?: DeliveryAttempt): Promise<{ ok: true; job: Job } | { ok: false; job: Job; error: { code: string; message: string } }>;
  // The workflow's gates (workflow-dispatch-steps.ts): the commit's and the hand-over's.
  steps?: Pick<WorkflowSteps, 'gate'>;
}

// The branch holds the one commit on top of the target. With hand-over on (the workspace's
// handoff in workspaces.json, else SF_HANDOFF) the factory hands it over to the workspace's
// checkout at once (handed_over); a refusal leaves it in ready_for_human_review with the reason
// (handoff_skipped), and so do hand-over off, naming the setting, and a change to a file the
// user's IDE or tools run (handoff_sensitive), which a person hands over; for a part on a part,
// counted from the protected base, so the parts below count too. The worktree stays.
// A quick fix's record goes here, either way; one from handed_over hands over again whatever
// those settings say: the user had this change in the checkout, and the fix added no sensitive path.
// A branch the automatic landing recovers (landing_recovery) is never handed over: it is ready again,
// with a fresh readiness, for the landing's next pass (handoff_skipped landing_recovery).
export async function readyStep(ports: ReadyPorts, job: Job, cwd: string, workspace: Workspace, mrText: string): Promise<void> {
  // core: the job store port Core implements (the call form the transitions test finds).
  const { store: core, settings } = ports;
  const tip = (await runGit(cwd, ['rev-parse', '--verify', `refs/heads/${job.branch}`])).stdout.toString('utf8').trim();
  const content = mrMessage(mrText);
  await endSession(ports.sessions.live, `${job.workspace}/${job.ticket}`);
  const lines = [content.title, notificationLine((await ports.lastFiles(job)) ?? [])];
  let ready: Job = { ...withoutQuickFix(job), base_commit: job.target_commit, prepared_commit: tip };
  // The registry as it is now (its handoff may have changed while the job ran); when it cannot be
  // read, the setting from the job's start (the hand-over then answers the checkout's problem).
  const own = (await settings.resolve(job.workspace).catch(() => workspace)).handoff;
  // A branch the automatic landing recovers is ready for its next landing, fresh, never handed over
  // (src/execution/auto-land-recovery.ts): its push goes on top of what was pushed.
  const skip = job.landing_recovery !== undefined ? { code: 'landing_recovery', message: 'The automatic landing pushes the recovered branch; it is not handed over.' }
    : job.quick_fix?.from === 'handed_over' ? undefined
    : handoffOffNotice(own, settings.config.handoff, job.ticket) ?? (sitsOnPart(job) ? await partHandoffSensitive(cwd, targetBranch(job), tip, settings.config.sensitivePaths)
      : await handoffSensitive(cwd, job.target_commit!, tip, settings.config.sensitivePaths));
  // A workflow job's gate: the commit settled, the hand-over begun when due (its attempt recorded by it).
  const committed = await ports.steps?.gate(job, 'commit', { status: 'pass' }, { handoverDue: skip === undefined, expect: ['handover'] });
  if (committed?.go === false) {
    return;
  }
  if (skip !== undefined) {
    ready = { ...ready, handoff_skipped: skip };
  } else {
    const outcome = await ports.handOver(ready, workspace, content, committed?.attempt);
    // The hand-over's outcome: a pass ends the flow; a refusal or a failure goes the classic way. The
    // classic outcome stands whatever the gate answers (ADR 0006's delivery exception): a pass whose
    // result cannot be bound pins the run (delivery) on the job as the hand-over left it, its record kept,
    // and so does any answer other than go (a stop, recovery data that no longer matches), so nothing
    // of the workflow goes on from the checkpoint; the classic state change below publishes the outcome.
    const settled = await ports.steps?.gate(outcome.ok ? outcome.job : job, 'handover', { status: handoverOutcome(outcome.ok ? undefined : outcome.error.code).status });
    if (settled?.go === false) {
      // readyStep runs under the operation lock; the pin takes no other.
      await pinClassic({ store: core, settings, locks: { locked: (work) => work(), gitLocked: (_workspace, work) => work() } }, settled.job, 'delivery');
    }
    if (outcome.ok) {
      // from: preparing_mr (mrIdle; handOver writes the job in the same state)
      await core.transition(outcome.job, 'handed_over', 'ready', undefined, lines);
      console.log(`${job.workspace}/${job.ticket}: branch ${job.branch} ready (${content.title}), in the checkout`);
      return;
    }
    if (outcome.error.code === 'handover_interrupted') {
      // from: preparing_mr (mrIdle; handOver writes the job in the same state)
      await core.transition(outcome.job, 'needs_human', 'ready', outcome.error);
      return;
    }
    ready = { ...outcome.job, handoff_skipped: outcome.error };
  }
  // from: preparing_mr (mrIdle; handOver writes the job in the same state)
  await core.transition(ready, 'ready_for_human_review', 'ready', undefined, lines);
  console.log(`${job.workspace}/${job.ticket}: branch ${job.branch} ready (${content.title})`);
}
