// Apply a planned settlement and resume it after an interruption.
// Replay the journal's saved inputs. Resend a Fix only with proof it was never sent.
import type { DecisionNote } from '../decision-records.js';
import { FactoryError } from '../errors.js';
import { hasStagedFix } from '../fix-history.js';
import { type Job, now, TERMINAL_STATES } from '../jobs.js';
import type { Scrub } from '../review-results.js';
import type { RoundOutcome } from '../round.js';
import { BudgetRefusal } from '../workflow-checkpoint-budget.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import type { WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import type { WorkflowDecision } from '../workflow-evaluator.js';
import { REVIEW_ROUND_GROUP } from '../workflow-review-input.js';
import { canonical } from '../workflow-snapshot.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { digestOf, journaledJobWrite, journaledLedger, reconcileJournal, withJournal } from './continuation-journal.js';
import { fixTurn, launchProved, settleJournal } from './continuation-effects.js';
import { admittedNow, keptLedger, LEDGER_CHANGED, roundProof, roundRecords } from './settled-round-evidence.js';
import type { PreparedRound } from './review-round.js';
import { worktreeProofTree } from './test-result-hooks.js';
import { publishBudgetStop } from './workflow-budget.js';
import { decisionRequestFor } from './workflow-decisions.js';
import { applyContinuation } from './workflow-continuations.js';
import { RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE, stopRecovery, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { workflowStop } from './workflow-dispatch.js';
import { roundUnsettled, startsRound } from './workflow-escalation-settlement.js';
import { fixCounts, judgedAgain, openFindings, type RoundJudgement, stalledUses } from './workflow-settled-round.js';
import { type WorkflowRecord, type SettlementHandlers, type SavedRound, atDispute, SETTLE_KEY, published, FIX_STEP, ESCALATED, judgedFix, repairSettles, userFix, isSettlement } from './workflow-dispute-settlement.js';

const SETTLED_BY: DecisionNote = { by: { command: 'settle', actor: 'user' } };

// A user-directed Fix uses the entry rule and requires no saved review outcome.
const usersFix = ({ decision }: WorkflowRecord): boolean => decision.kind !== 'needs_human' && decision.kind !== 'wait' && decision.rule.kind === 'entry';

// Verify the evidence, worktree and iteration metadata against the saved review before
// reusing its outcome. After a crash, the current ledger may match that outcome.
async function standsOn(ports: WorkflowPorts, handlers: SettlementHandlers, job: Job, checkpoint: WorkflowCheckpointV1, record: WorkflowRecord, scrub: Scrub): Promise<{ saved: SavedRound; round: PreparedRound; outcome: RoundOutcome } | { reason: string }> {
  const { jobs } = ports.store;
  const { decision } = record;
  const { settled, admitted, kept, now: current } = await keptLedger(jobs, job, record);
  if (current === null) {
    return { reason: LEDGER_CHANGED };
  }
  const proof = await roundProof(jobs, job, checkpoint, decision.source.attempt!, scrub);
  if ('reason' in proof) {
    return proof;
  }
  if (admitted === undefined || (await worktreeProofTree(ports.locks, job, undefined)) !== admitted.tree) {
    return { reason: 'the worktree is not the one the reviewers read' };
  }
  const saved = await handlers.savedRound?.(job);
  if (saved === undefined || !roundRecords(proof.captured, saved.round)) {
    return { reason: 'the round now needs the verdict of a reviewer that did not judge it' };
  }
  if (canonical(await admittedNow(jobs, job, proof.captured) ?? null) !== canonical(admitted)) {
    return { reason: 'the iteration\'s meta.json is not the one the reviewers read' };
  }
  const { round, outcome } = judgedAgain(saved.round, checkpoint, decision.source.attempt!, settled);
  if (!kept && (outcome.kind === 'park' || outcome.ledger === undefined || current !== digestOf(outcome.ledger))) {
    return { reason: LEDGER_CHANGED };
  }
  return decision.kind === 'needs_human' || outcome.kind === (decision.kind === 'back' ? 'fix' : 'clean') ? { saved, round, outcome } : { reason: 'judged again, it no longer comes to the saved decision' };
}

async function stopSettlement(ports: WorkflowPorts, given: Job, message: string): Promise<Job> {
  const job = await ports.store.job(given.workspace, given.ticket);
  const error = { code: RECOVERY_INVALID, message: `${RECOVERY_INVALID_MESSAGE} ${message}` };
  await (atDispute(job) ? ports.store.jobs.write({ ...job, error, updated_at: now() }) : stopRecovery(ports, job, error));
  return ports.store.job(job.workspace, job.ticket);
}

// Keep the first settlement under the round attempt's key. If the round disputes another
// finding, use an unused attempt key so recovery can tell the settlements apart.
export function againKey(checkpoint: WorkflowCheckpointV1): string | undefined {
  const { attempt } = checkpoint.position;
  const attempts = [...Object.values(checkpoint.joins?.[attempt ?? '']?.childAttempts ?? {}), ...Object.keys(checkpoint.attempts)].filter((each) => each !== attempt);
  return attempts.map((each) => `${SETTLE_KEY}${each}`).find((key) => checkpoint.continuations?.[key] === undefined);
}

export const carryNative = (ports: WorkflowPorts, handlers: SettlementHandlers, job: Job, key: string): Promise<Job> =>
  withJournal(ports.store.jobs, ports.settings.config.stateDir, job, key, () => carrySettlement(ports, handlers, job, key));

// Check a published Fix for an interrupted launch only once per run and key in this process.
const judged = new Set<string>();
const judgedKey = (job: Job, key: string): string => `${job.workspace}/${job.ticket}/${job.created_at}/${key}`;

// Call in the runner, under the operation lock and with the settlement journal open.
export async function carrySettlement(ports: WorkflowPorts, handlers: SettlementHandlers, given: Job, key: string): Promise<Job> {
  const job = await ports.store.job(given.workspace, given.ticket);
  const { store, checkpoint } = await validateRecovery(ports, job);
  const record = checkpoint?.continuations?.[key];
  if (checkpoint === undefined || record?.route !== 'workflow' || record.continued_at !== null) {
    return job;
  }
  const first = !judged.has(judgedKey(job, key));
  judged.add(judgedKey(job, key));
  if (TERMINAL_STATES.includes(job.state) || (job.state === 'needs_human' && job.error?.code === RECOVERY_INVALID)) {
    await release(store, key);
    return job;
  }
  if (published(job, record, key)) {
    const uncertain = first ? await recoverLaunch(ports, handlers, job, store, checkpoint, record, key).catch((error: unknown) => {
      console.error(error);
      return uncertainFix(`could not be reconciled: ${(error as Error).message}`.slice(0, 500));
    }) : undefined;
    if (uncertain !== undefined) {
      await provePublication(ports, job, store, key).catch((error: unknown) => console.error(error));
      const stopped = await stopSettlement(ports, job, uncertain);
      await release(store, key);
      return stopped;
    }
    if (first && record.decision.kind === 'needs_human' && atDispute(job) && !(await keptLedger(ports.store.jobs, job, record)).kept) {
      const stopped = await stopSettlement(ports, job, staleRound(LEDGER_CHANGED));
      await release(store, key);
      return stopped;
    }
    await settleJournal(ports, job, store, (await store.load())!, key);
    return job;
  }
  if (!atDispute(job)) {
    return job; // Another stop is active. Keep the settlement open.
  }
  try {
    const changed = await handOff(ports, handlers, job, store, record, key);
    if (changed !== undefined) {
      const stopped = await stopSettlement(ports, job, isEscalation(record) ? staleQuestions(changed) : staleRound(changed));
      await release(store, key);
      return stopped;
    }
  } catch (error) {
    if (!(error instanceof BudgetRefusal)) {
      throw error;
    }
    await publishBudgetStop(ports, job, error, undefined, { state: 'needs_human' });
    await release(store, key);
    return ports.store.job(job.workspace, job.ticket);
  }
  const moved = await ports.store.job(job.workspace, job.ticket);
  await settleJournal(ports, moved, store, (await store.load())!, key);
  return moved;
}

// Recover the Fix's state event before stopping, even if its launch input cannot be read.
async function provePublication(ports: WorkflowPorts, job: Job, store: WorkflowCheckpointStore, key: string): Promise<void> {
  const checkpoint = (await store.load())!;
  const record = checkpoint.continuations![key] as WorkflowRecord;
  const effects = record.intent!.effects.filter(({ kind }) => kind === 'job_write' || kind === 'event');
  await reconcileJournal(ports.store.jobs, job, store, { ...checkpoint, continuations: { [key]: { ...record, intent: { ...record.intent!, effects } } } }, key);
}

const staleRound = (reason: string): string => `The settled review round (step ${REVIEW_ROUND_GROUP}) changed before its outcome was applied: ${reason}. Nothing went on.`;
const staleQuestions = (reason: string): string => `The settled questions changed before the job went on: ${reason}. Nothing went on.`;
const uncertainFix = (what: string): string => `The Fix turn of the settlement (step ${FIX_STEP}) ${what}`;
const isEscalation = (record: WorkflowRecord): boolean => record.original_stop.code === ESCALATED;

// Release the continuation and its request in one write so recovery cannot miss either.
// Drop a pending decision with its continuation to prevent its replay.
async function release(store: WorkflowCheckpointStore, key: string): Promise<void> {
  await store.amend((next) => {
    if (next.decisions.pending?.id === key) {
      next.decisions.pending = null;
      delete next.continuations![key];
    } else {
      next.continuations![key]!.continued_at ??= now();
    }
    const request = Object.values(next.decision_requests ?? {}).find((entry) => entry.consumed !== null && `decision:${entry.consumed}` === key);
    if (request !== undefined) {
      request.continued = true;
    }
    return true;
  });
}

// Returns a reason when the evidence or outcome cannot support the saved decision.
async function handOff(ports: WorkflowPorts, handlers: SettlementHandlers, job: Job, store: WorkflowCheckpointStore, record: WorkflowRecord, key: string): Promise<string | undefined> {
  const { jobs } = ports.store;
  const { decision } = record;
  const { settled: ledger, kept } = await keptLedger(jobs, job, record);
  if (!kept && (usersFix(record) || startsRound(decision) || !record.intent!.effects[0]!.done)) {
    return LEDGER_CHANGED;
  }
  await journaledLedger(jobs, job, 'settle', () => ({ ledger }));
  const checkpoint = (await store.load())!;
  await repairSettles(ports, job, checkpoint, decision.source.attempt, ledger);
  const marked: Job = { ...job, workflow_decision: key };
  if (handlers.settleFix === undefined) {
    throw new FactoryError('invalid_state', 'The settlement\'s Fix is not available here.');
  }
  if (usersFix(record)) {
    await applyContinuation(ports, job, key);
    // The Fix handler reuses a saved prompt even if the supplied content differs.
    const fix = userFix(job, record.original_stop.code, ledger) ?? { content: '', ledger };
    await handlers.settleFix(marked, fix.content, fix.ledger);
    return undefined;
  }
  if (startsRound(decision)) {
    await applyContinuation(ports, job, key);
    await ports.store.transition(marked, 'awaiting_review', 'go_on', undefined, undefined, SETTLED_BY);
    return undefined;
  }
  const stands = await standsOn(ports, handlers, job, checkpoint, checkpoint.continuations![key] as WorkflowRecord, store.scrub);
  if ('reason' in stands) {
    return stands.reason;
  }
  const { saved, round, outcome } = stands;
  const fixJudged = await judgedFix(ports, job, round, outcome);
  await (fixJudged === undefined ? undefined : countRound(store, (await validateRecovery(ports, job)).snapshot.payload.workflow, key, fixJudged.uses));
  await applyContinuation(ports, job, key);
  if (decision.kind === 'needs_human') {
    await saved.record(round, outcome);
    await publishStop(ports, store, marked, decision, outcome, fixJudged);
  } else if (outcome.kind === 'fix') {
    const { stored, storedGate } = round;
    // A staged Fix carries its own decision row.
    const results = await hasStagedFix(jobs, job) ? [] : await saved.record(round, outcome);
    const note: DecisionNote = { by: 'rule', results, iterationResults: [...(stored === undefined ? [] : ['review.json']), ...(storedGate === undefined ? [] : ['gate.json'])] };
    await handlers.settleFix(marked, outcome.content, outcome.ledger, { counts: fixCounts(job, outcome), note }).catch((error: unknown) => {
      if (!(error instanceof FactoryError) || error.code !== 'iteration_limit') {
        throw error;
      }
      console.error(error); // The Fix handler published the iteration limit stop.
    });
  } else {
    await ports.store.transition(marked, 'awaiting_review', 'go_on', undefined, undefined, SETTLED_BY);
  }
  return undefined;
}

// Write the stalled count before applying the decision. Copy it into the decision's source
// so pickup can verify the position that produced the stop.
async function countRound(store: WorkflowCheckpointStore, workflow: EffectiveWorkflow, key: string, uses: number): Promise<void> {
  await store.amend((next) => {
    const { pending } = next.decisions;
    if (pending?.id !== key) {
      return false;
    }
    const edgeUses = stalledUses(workflow, REVIEW_ROUND_GROUP, next.counters.edgeUses, uses);
    next.counters.edgeUses = edgeUses;
    pending.decision = { ...pending.decision, source: { ...pending.decision.source, edgeUses: { ...edgeUses } } };
    return true;
  });
}

// For a Fix stopped at its limit, record findings so Accept or Say can leave on that status.
async function publishStop(ports: WorkflowPorts, store: WorkflowCheckpointStore, given: Job, decision: Extract<WorkflowDecision, { kind: 'needs_human' }>, outcome: RoundOutcome, judged: RoundJudgement | undefined): Promise<void> {
  const job: Job = { ...given, ...judged?.counts };
  if (outcome.kind !== 'park' && outcome.ledger !== undefined) {
    const left = outcome.ledger;
    await journaledLedger(ports.store.jobs, job, 'fix', () => ({ ledger: left }));
  }
  if (outcome.kind === 'fix') {
    await store.amend((next) => {
      next.results[REVIEW_ROUND_GROUP] = { stepId: REVIEW_ROUND_GROUP, attempt: decision.source.attempt!, status: 'findings', findings: openFindings(outcome.ledger, store.scrub) };
      return true;
    });
  }
  const stop = workflowStop(decision.reason, decision.at, outcome.kind === 'stop' ? { code: outcome.code, message: outcome.message } : undefined, judged?.message);
  const native = stop.kind === 'stop' ? stop.error : { code: 'workflow_result_needs_human', message: 'A workflow result needs your decision.' };
  const error = (await decisionRequestFor(ports, job, decision, native)) ?? native;
  await journaledJobWrite(ports.store.jobs, 'publish', { ...job, error, updated_at: now() });
}

// A saved prompt alone cannot prove a launch. Replay a provably unsent Fix through its original
// handler. An uncertain launch stops for the user to check.
async function recoverLaunch(ports: WorkflowPorts, handlers: SettlementHandlers, job: Job, store: WorkflowCheckpointStore, checkpoint: WorkflowCheckpointV1, record: WorkflowRecord, key: string): Promise<string | undefined> {
  const { jobs } = ports.store;
  const launch = record.intent!.effects.find((effect) => effect.kind === 'launch' && effect.selector === 'fix');
  if (job.state !== 'working' || launch === undefined || launch.done) {
    return undefined;
  }
  const binding = record.destination_attempt;
  if (binding === null || handlers.settleFix === undefined) {
    throw new FactoryError('invalid_state', 'The settlement\'s Fix has no step to be sent at.');
  }
  if (await launchProved(jobs, job, checkpoint, key, 'fix', { binding })) {
    await store.markContinuationEffect(key, 'launch', 'fix');
    return undefined;
  }
  if ((await fixTurn(jobs, job, checkpoint, key, binding)) !== 'unsent') {
    return uncertainFix('may have run already and left no record of its launch; nothing was sent again.');
  }
  if (!(await keptLedger(jobs, job, record)).kept) {
    return isEscalation(record) ? staleQuestions(LEDGER_CHANGED) : uncertainFix(`was not sent again: ${LEDGER_CHANGED}.`);
  }
  // Pass the original stop to the handler. The journal supplies the saved Fix and state change.
  const { last_applied_fix: _applied, ...rest } = job;
  await handlers.settleFix({ ...rest, state: 'needs_human', error: record.original_stop }, '', await jobs.readLedger(job.workspace, job.ticket));
  handlers.sent?.();
  return undefined;
}

// Resume the review under the operation lock, outside the settlement journal. Check the saved
// round's proof or the new round's settled ledger first. With no handler, pickup can resume
// the round through its own entry point.
export async function resumeSettledRound(ports: WorkflowPorts, handlers: SettlementHandlers, given: Job, key: string): Promise<void> {
  const job = await ports.store.job(given.workspace, given.ticket);
  if (job.state !== 'awaiting_review' || job.workflow_decision !== key) {
    return;
  }
  judged.add(roundKey(job, key));
  const { snapshot, checkpoint, store } = await validateRecovery(ports, job);
  const record = checkpoint?.continuations?.[key];
  const waiting = isSettlement(record, snapshot.payload) && record.intent!.iteration === job.iteration && !usersFix(record) && record.destination_attempt !== null && record.destination_attempt === checkpoint!.position.attempt && checkpoint!.attempts[record.destination_attempt]?.disposition === 'active';
  const starts = waiting && startsRound(record.decision);
  const stands = waiting ? await (starts ? roundUnsettled(ports.store.jobs, job, checkpoint!, record) : standsOn(ports, handlers, job, checkpoint!, record, store.scrub)).catch((error: unknown) => (console.error(error), { reason: `its records cannot be read (${(error as Error).message})` })) : undefined;
  if (stands !== undefined && 'reason' in stands) {
    // Recover the publication's state event before writing the stop.
    const closed = record!.continued_at !== null || (await settleJournal(ports, job, store, checkpoint!, key).catch((error: unknown) => (console.error(error), false)));
    await stopSettlement(ports, job, starts ? staleQuestions(stands.reason) : staleRound(stands.reason));
    await (closed ? undefined : release(store, key));
    return;
  }
  await handlers.resumeRound?.(job).catch((error: unknown) => console.error(error));
}
const roundKey = (job: Job, key: string): string => `${judgedKey(job, key)}/round`;

// Recover native settlements before generic continuations. Repair missing settle events only
// when no continuation is open, since an open journal owns its own events.
export async function resumeSettlements(ports: WorkflowPorts, handlers: SettlementHandlers, given: Job, checkpoint: WorkflowCheckpointV1): Promise<WorkflowCheckpointV1> {
  const open = Object.entries(checkpoint.continuations ?? {}).filter(([key, record]) => key.startsWith(SETTLE_KEY) && record.action === 'settle_findings' && record.continued_at === null).map(([key]) => key);
  const back = given.state === 'awaiting_review' && checkpoint.continuations?.[given.workflow_decision ?? '']?.action === 'settle_findings' && !judged.has(roundKey(given, given.workflow_decision!)) ? given.workflow_decision : undefined;
  if (open.length === 0 && back === undefined && given.state !== 'needs_human') {
    return checkpoint;
  }
  return ports.locks.locked(async () => {
    const job = await ports.store.job(given.workspace, given.ticket);
    const current = (await validateRecovery(ports, job)).checkpoint;
    if (current !== undefined && job.state === 'needs_human' && Object.values(current.continuations ?? {}).every((record) => record.continued_at !== null)) {
      await ports.store.jobs.readLedger(job.workspace, job.ticket).then((ledger) => repairSettles(ports, job, current, current.position.attempt, ledger)).catch((error: unknown) => console.error(error));
    }
    for (const key of open) {
      try {
        await carryNative(ports, handlers, job, key);
        await resumeSettledRound(ports, handlers, job, key);
      } catch (error) {
        console.error(error);
      }
    }
    await (back === undefined || open.includes(back) ? undefined : resumeSettledRound(ports, handlers, job, back));
    return (await (await validateRecovery(ports, await ports.store.job(job.workspace, job.ticket))).store.load())!;
  });
}
