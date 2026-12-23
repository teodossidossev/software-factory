// The narrow ports of the job lifecycle's parts: each part takes only the ports whose
// members it uses, and the parts it calls as interfaces of just those methods, declared next to it.
// One object implements every port (execution/core.ts); src/execution.ts builds it and wires the
// parts.
//
// Which part uses which port:
// - status: JobStorePort, LivePort, SettingsPort.
// - start: JobStorePort, LockPort, RunnerPort, SettingsPort.
// - turns, reviews, control: JobStorePort, LockPort, LivePort, RunnerPort, SettingsPort, StopPort.
// - mr: JobStorePort, LockPort, LivePort, RunnerPort, NoticePort, SettingsPort, StopPort.
// - handover: JobStorePort, LockPort, SettingsPort.
import type { Config } from '../config.js';
import type { DecisionNote, DecisionRecorder } from '../decision-records.js';
import type { Job, JobAction, JobState, JobStore } from '../jobs.js';
import type { Workspace } from '../registry.js';
import type { Runners } from '../runner.js';
import type { Retired } from './dto.js';
import type { Live, RunningReview } from './shared.js';
import type { EngineSelector } from './workflow-dispatch.js';
import type { WorkflowSteps } from './workflow-dispatch-steps.js';

// The jobs on disk, and every state change after the first.
export interface JobStorePort {
  readonly jobs: JobStore;
  // The decision records beside the state changes (src/decision-records.ts): the new record's, and
  // sf serve's start; absent in a port made by hand (a test's), which records none.
  readonly decisions?: Pick<DecisionRecorder, 'record' | 'reconcile'>;
  // The job; refused for an invalid ticket (invalid_ticket) and for no job (job_not_found).
  job(workspace: string, ticket: string): Promise<Job>;
  // Every state change after the first: refused (illegal_transition) before anything is written
  // unless JOB_TRANSITIONS allows it. note: what the site adds to the change's decision row. at: the
  // change's time, for a site that recorded it with the user's action first; else the time it is made.
  transition(job: Job, to: JobState, action: JobAction, error?: { code: string; message: string }, lines?: string[], note?: DecisionNote, at?: string): Promise<Job>;
}

// The job a mutation is of, for the lock's job-scoped entry (Core.lockedJob).
export interface JobScope {
  workspace: string;
  ticket: string;
  // A Restart's (sf restart): not refused by a failed hook's own pending request (workflow-hook-holds.ts).
  intent?: 'restart';
}

// The operation lock, the per-workspace Git lock, and the /proc the sandbox's config lock check scans.
export interface LockPort {
  locked<T>(work: () => Promise<T>): Promise<T>;
  // The lock given up while work runs and taken again after, by the turn that holds it (a workflow
  // step's after hooks); absent in a port made by hand: work runs as it is.
  unlocked?<T>(work: () => Promise<T>): Promise<T>;
  // The job-scoped entry of a mutation of that job: locked, refused first (invalid_state) while a
  // workflow decision of the job's current run is pending (execution/core.ts). Absent in a port made
  // by hand (a test's): lockedJob falls back to locked. queued: work only queues a request for the
  // job's runner; work's reconciling: a stock command's continuation is not reconciled yet, so sf
  // serve started the runner, which reconciles it before it checks and applies the request.
  lockedJob?<T>(scope: JobScope, work: (reconciling: boolean) => Promise<T>, queued?: boolean): Promise<T>;
  // The stock continuation whose classic handler runs in this process for the job, if any
  // (Core.continueOnFirstChange's). Absent in a port made by hand: none.
  inFlight?(scope: JobScope): string | undefined;
  // That continuation applied now, once (before the workflow gate's first write). Absent: nothing.
  applyInFlight?(scope: JobScope): Promise<void>;
  gitLocked<T>(workspace: string, work: () => Promise<T>): Promise<T>;
  // undefined: the real /proc.
  readonly lockProc: string | undefined;
}

// A mutation of a job under the job-scoped entry of locks (LockPort.lockedJob; locked in a port
// made by hand without one).
export function lockedJob<T>(locks: Pick<LockPort, 'locked' | 'lockedJob'>, scope: JobScope, work: (reconciling: boolean) => Promise<T>, queued = false): Promise<T> {
  return locks.lockedJob === undefined ? locks.locked(() => work(false)) : locks.lockedJob(scope, work, queued);
}

// The live Implementer sessions and the running reviews of this process, by
// "<workspace>/<ticket>", the live events of a running review, and the step after a session ended.
export interface LivePort {
  readonly live: Map<string, Live>;
  readonly reviews: Map<string, RunningReview>;
  appendLive(job: Job, type: 'review_message' | 'gate_event', raw: unknown, reviewer?: string): Promise<void>;
  afterSession(job: Job, iteration?: number): Promise<void>;
}

// sf serve's runners, and runner mode's one job.
export interface RunnerPort {
  // sf serve's runners; throws in runner mode.
  serveRunners(): Runners;
  // Runner mode's job; throws in sf serve.
  runnerJob(): { workspace: string; ticket: string };
  // undefined in runner mode.
  readonly runners: Runners | undefined;
}

// A change of the job's merge request outside a state change, for the listeners.
export interface NoticePort {
  announce(job: Job, lines: string[]): void;
}

// The config, the Handbook's text, the workspaces by name and the run queue's limit.
export interface SettingsPort {
  readonly config: Config;
  readonly handbook: string;
  readonly resolve: (name: string) => Promise<Workspace>;
  // undefined: config.maxJobs.
  readonly maxRunning: (() => Promise<number>) | undefined;
  // ExecutionOptions.archiveTicket; undefined: none (the runner, a test without Setup). landingId: the
  // automatic landing's own Archive of a ticket it owns.
  readonly archiveTicket: ((workspace: string, ticket: string, landingId?: string) => Promise<Retired | undefined>) | undefined;
  // The engine a job runs on: ExecutionOptions.engine, else jobEngine (the claim's frozen engine). Absent in a port
  // made by hand (a test's): classic.
  readonly engine?: EngineSelector;
  // The workflow's gates at the classic boundaries (execution/workflow-dispatch-steps.ts); absent in a
  // port made by hand: every classic continuation runs. override: the effort and session a workflow
  // step resolved for the launch the handler names (undefined: the classic settings); freshAt: the
  // session a step not begun yet (none named: a Guard Fix's) resolves for its launch; takesGuardFix: whether a
  // Guard Fix goes on the run's frozen workflow, asked before it is written (else its run is pinned to
  // classic); enterGuardFix: the saved one's entry into its step (each of the three absent in a port made by hand).
  readonly steps?: Pick<WorkflowSteps, 'gate' | 'override'> & Partial<Pick<WorkflowSteps, 'freshAt' | 'takesGuardFix' | 'enterGuardFix'>>;
}

// Runner mode: once stop() was called, nothing new starts.
export interface StopPort {
  isStopping(): boolean;
  setStopping(): void;
}
