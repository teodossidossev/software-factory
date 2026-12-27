// Operations MR preparation needs from the runner's other parts.
import type { DecisionNote } from '../decision-records.js';
import type { FileChange, Handover, Job, JobState, PauseStep } from '../jobs.js';
import type { UsageLimit } from '../usage-limit.js';
import type { Patch } from '../patch.js';
import type { Workspace } from '../registry.js';
import type { ReviewItem } from '../review.js';
import type { RunnerRequest } from '../runner.js';
import type { IdleOutcome, ImplementerSession } from '../session.js';
import type { DeliveryAttempt } from './delivery-effects.js';
import type { MrContent } from './dto.js';
import type { FixOptions, Live } from './shared.js';

export interface MrControl {
  request(workspaceName: string, ticket: string, request: Exclude<RunnerRequest, { kind: 'turn' }>, byFactory?: boolean): Promise<unknown>;
  // at is the settled turn's time. result is its job-relative result path.
  park(job: Job, step: PauseStep, limit: UsageLimit, options?: { at?: string; result?: string }): Promise<void>;
}

export interface MrHandover {
  checkHandedOverJob(job: Job, command: string): Handover;
  handOver(job: Job, workspace: Workspace, content: MrContent, attempt?: DeliveryAttempt): Promise<{ ok: true; job: Job } | { ok: false; job: Job; error: { code: string; message: string } }>;
  handoverNote(job: Job, note: string): Promise<void>;
  leaveCheckout(job: Job, workspace: Workspace, pushed: boolean): Promise<Job>;
}

export interface MrReviews {
  startReview(job: Job): Promise<void>;
  unaccepted(job: Job, accepted: string[]): Promise<ReviewItem[]>;
  holdsMr?(job: Job, resume: (job: Job) => Promise<void>, startRun: boolean, reached?: string): Promise<boolean>;
}

export interface MrStart {
  syncTask(workspace: Workspace, job: Job): Promise<Job>;
}

export interface MrStatus {
  lastFiles(job: Job): Promise<FileChange[] | undefined>;
}

export interface MrTurns {
  fix(current: Job, content: string, options?: FixOptions, note?: DecisionNote): Promise<{ iteration: number; check_after_minutes: number }>;
  publish(job: Job, live: Live, outcome: Extract<IdleOutcome, { ok: true }>, built: Patch, extraSections: string[]): Promise<{ job: Job; changes: FileChange[] }>;
  session(job: Job, workspace: Workspace): ImplementerSession;
  resumeFix?(job: Job): Promise<boolean>;
  sayInRunner?(workspaceName: string, ticket: string, message: string): Promise<{ state: JobState; queued: boolean }>;
}
