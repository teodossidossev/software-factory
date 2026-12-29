// Interfaces for job lifecycle operations. Core implements the ports.
import type { Config } from '../config.js';
import type { DecisionNote, DecisionRecorder } from '../decision-records.js';
import type { Job, JobAction, JobState, JobStore } from '../jobs.js';
import type { Workspace } from '../registry.js';
import type { Runners } from '../runner.js';
import type { Retired } from './dto.js';
import type { Live, RunningReview } from './shared.js';
import type { WorkflowSteps } from './workflow-dispatch-steps.js';

export interface JobStorePort {
  readonly jobs: JobStore;
  // Decision records describe transitions without deciding their outcome.
  readonly decisions?: Pick<DecisionRecorder, 'record' | 'reconcile'>;
  // Throws invalid_ticket for a bad ticket and job_not_found for a missing job.
  job(workspace: string, ticket: string): Promise<Job>;
  // Refuse an illegal transition before any write. Provide at when the user action already
  // recorded the time. Otherwise use the current time.
  transition(job: Job, to: JobState, action: JobAction, error?: { code: string; message: string }, lines?: string[], note?: DecisionNote, at?: string): Promise<Job>;
}

export interface JobScope {
  workspace: string;
  ticket: string;
  // Restart can proceed past a failed hook's pending request.
  intent?: 'restart';
}

export interface LockPort {
  locked<T>(work: () => Promise<T>): Promise<T>;
  // If the caller holds the operation lock, release it for work and reacquire it even on failure.
  // Otherwise run work directly, including when this method is absent.
  unlocked?<T>(work: () => Promise<T>): Promise<T>;
  // Check for pending workflow decisions under the lock before calling work. Set queued only
  // for work that enqueues a request. If reconciling is true, the runner will reconcile the
  // saved continuation before checking and applying the queued request.
  lockedJob?<T>(scope: JobScope, work: (reconciling: boolean) => Promise<T>, queued?: boolean): Promise<T>;
  // The stock continuation active in this process, if any.
  inFlight?(scope: JobScope): string | undefined;
  // Apply the staged continuation once before the first job or workflow write.
  applyInFlight?(scope: JobScope): Promise<void>;
  gitLocked<T>(workspace: string, work: () => Promise<T>): Promise<T>;
  // Use the real /proc when undefined.
  readonly lockProc: string | undefined;
}

export function lockedJob<T>(locks: Pick<LockPort, 'locked' | 'lockedJob'>, scope: JobScope, work: (reconciling: boolean) => Promise<T>, queued = false): Promise<T> {
  return locks.lockedJob === undefined ? locks.locked(() => work(false)) : locks.lockedJob(scope, work, queued);
}

// Both maps use "<workspace>/<ticket>" keys.
export interface LivePort {
  readonly live: Map<string, Live>;
  readonly reviews: Map<string, RunningReview>;
  appendLive(job: Job, type: 'review_message' | 'gate_event', raw: unknown, reviewer?: string): Promise<void>;
  afterSession(job: Job, iteration?: number): Promise<void>;
}

export interface RunnerPort {
  // Throws in runner mode.
  serveRunners(): Runners;
  // Throws in serve mode.
  runnerJob(): { workspace: string; ticket: string };
  // Undefined in runner mode.
  readonly runners: Runners | undefined;
}

// Notify listeners of an MR change outside a state transition.
export interface NoticePort {
  announce(job: Job, lines: string[]): void;
}

export interface SettingsPort {
  readonly config: Config;
  readonly handbook: string;
  readonly resolve: (name: string) => Promise<Workspace>;
  // Use config.maxJobs when undefined.
  readonly maxRunning: (() => Promise<number>) | undefined;
  // When absent, Archive only retires the job. landingId identifies the landing that owns it.
  readonly archiveTicket: ((workspace: string, ticket: string, landingId?: string) => Promise<Retired | undefined>) | undefined;
  // Without steps, skip workflow gating. Without an override, use the launch's settings.
  // freshAt checks if the next attempt starts a fresh session. Omit the step for a Guard Fix.
  // Require takesGuardFix to allow a Guard Fix before saving it. Call enterGuardFix after saving.
  // Before the Fix of the marked rules, ask fixAdmission instead. When it is absent, the reviews raise the findings.
  readonly steps?: Pick<WorkflowSteps, 'gate' | 'override'> & Partial<Pick<WorkflowSteps, 'freshAt' | 'takesGuardFix' | 'fixAdmission' | 'enterGuardFix'>>;
}

// Stopping a runner prevents new work from starting.
export interface StopPort {
  isStopping(): boolean;
  setStopping(): void;
}
