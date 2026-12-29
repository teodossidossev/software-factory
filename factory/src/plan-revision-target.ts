// What the plan revision works on: the Task that one revision changes and its checkout, the options of the
// service, and what a look at a queued Task can decide.
import { FactoryError } from './errors.js';
import type { JobStore } from './jobs.js';
import type { CheckGate } from './plan-revision-admission.js';
import { DEPENDENCY_RECHECK_MS, type QueueEntry, type RunQueue } from './queue.js';
import { dependenciesMerged, type DependencyLookup } from './queue-dependencies.js';
import type { RecheckBoundary, RevisionState } from './queue-store.js';
import type { Workspace } from './registry.js';
import { type CheckRecord, checkoutAtCommit, placeImages, type TaskChecks, taskImages } from './task-check.js';
import type { AutoChecks, AutoTimers } from './task-check-auto.js';
import type { CodexCheckSettings, QuestionReason, RevisionCheckout, RevisionFinding, RevisionOutcome, RevisionQuestions } from './task-check-codex.js';
import type { TicketRef } from './task-file.js';
import type { LastWord, TicketHistory } from './ticket-history.js';

export const REVISION_RETRY_MS = 10 * 60_000;
export const MAX_REVISION_FAILURES = 2;
// Poll watched landings even when the queue has no free slots.
export const REVISION_WATCH_MS = DEPENDENCY_RECHECK_MS;

export interface RevisionTarget {
  workspace: Workspace;
  ticket: string;
  task: string;
  textSha: string;
  record: CheckRecord;
  findings: RevisionFinding[];
  rounds: number;
  // Codex returns edits and answers. Set at the launch, and kept whatever the settings say later.
  targeted?: true;
  // Whose the last word on the text is. Set beside targeted.
  lastWord?: LastWord;
}

// Use the exact commit the check read.
export async function prepareRevision(target: RevisionTarget): Promise<RevisionCheckout> {
  const images = await taskImages(target.workspace, target.ticket, target.task);
  const checkout = await checkoutAtCommit(target.workspace.workCheckout, target.record.commit);
  try {
    return { root: checkout.root, images: (await placeImages(checkout.root, target.ticket, images)).map((ref) => ref.path), remove: checkout.remove };
  } catch (error) {
    await checkout.remove();
    throw error;
  }
}

// Clamp delays to Node's timer limit and let the process exit with a timer pending.
export const REAL_TIMERS: AutoTimers = { setTimeout: (callback, ms) => setTimeout(callback, Math.min(ms, 2 ** 31 - 1)).unref(), clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout) };

export interface PlanRevisionOptions {
  stateDir: string;
  // SF_TASK_CHECK_AUTO gates new work. Pending writes are reconciled either way.
  enabled: boolean;
  // With no reader, treat the check gate as on.
  gate?: (workspace: string) => Promise<CheckGate>;
  resolve: (name: string) => Promise<Workspace>;
  entries: () => Promise<QueueEntry[]>;
  queue: Pick<RunQueue, 'reviseEntry' | 'revisionWaits' | 'dependencyLookup' | 'withTicket'>;
  checks: Pick<TaskChecks, 'view' | 'store' | 'isRunning'>;
  // Look up automatic checks at use time because they may be set up later.
  auto: () => Pick<AutoChecks, 'isPending' | 'trigger'> | undefined;
  jobs: JobStore;
  history: TicketHistory;
  // The gate's settings supply defaults for each revision.
  codex: CodexCheckSettings;
  revise: (target: RevisionTarget, settings: CodexCheckSettings, signal: AbortSignal) => Promise<RevisionOutcome>;
  sandboxMissing: () => string | undefined;
  questions: RevisionQuestions;
  // Prevent new revisions during an update. Wake after the update to resume.
  updating?: () => boolean;
  // Observer errors are logged and cannot fail a revision.
  onChange?: () => void;
  // A note that held the plan is answered and gone. The settings can bring that without a check that ends.
  onAnswered?: () => void;
  clock?: () => number;
  timers?: AutoTimers;
}

export interface EndedWatches { landed: TicketRef[]; completed: TicketRef[] }

export type Decision =
  | { kind: 'none'; again?: true }
  | { kind: 'reset' | 'recover' }
  | { kind: 'watch_ended'; ended: EndedWatches; textSha: string }
  | { kind: 'await_check'; reason: RecheckBoundary['reason']; trigger: boolean }
  | { kind: 'defer'; watch: TicketRef[]; textSha: string }
  | { kind: 'retry_wait'; at: number }
  | { kind: 'ask'; reason: QuestionReason; textSha: string }
  | { kind: 'force'; textSha: string; majors: number; at: string }
  | { kind: 'revise'; target: RevisionTarget };

export const keyOf = (ref: TicketRef): string => `${ref.workspace}/${ref.ticket}`;
export const refOf = (ref: TicketRef): TicketRef => ({ workspace: ref.workspace, ticket: ref.ticket });
export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// Undefined where the factory refuses the read, for example without a Task file. Any other error stays one.
export const readable = <T>(read: () => Promise<T>): Promise<T | undefined> => read().catch((error: unknown) => {
  if (error instanceof FactoryError) {
    return undefined;
  }
  throw error;
});

// Confirm merged states with a fresh read before triggering the recheck. The completed state comes
// from job records, which every read takes anew.
export async function endedOf(lookup: DependencyLookup, refs: readonly TicketRef[]): Promise<EndedWatches> {
  const fetched = new Map<string, boolean>();
  const ended: EndedWatches = { landed: [], completed: [] };
  for (const ref of refs) {
    const merged = await dependenciesMerged(lookup, [ref], fetched);
    const state = (await lookup.setup.dependencyStates([ref], { fresh: merged }))[0]?.state;
    if (merged && state === 'merged') {
      ended.landed.push(refOf(ref));
    } else if (state === 'completed') {
      ended.completed.push(refOf(ref));
    }
  }
  return ended;
}

export const boundTo = (forced: RevisionState['forced'] | undefined, final: { textSha: string; majors: number; at: string }): boolean =>
  forced != null && forced.text_sha256 === final.textSha && forced.majors === final.majors && forced.at === final.at;
