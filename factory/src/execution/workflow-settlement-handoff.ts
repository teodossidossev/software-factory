// The handoff of a settlement that workflow-dispute-settlement.ts admitted and planned: its continuation carried out
// (carryNative, carrySettlement), the round it goes back to started (resumeSettledRound), and the pickup of one a cut
// left unfinished (resumeSettlements). The order of its effects, what stops it and what the pickup never does twice
// are in that module's header.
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

// Whether a decision is the user's own Fix, by the entry rule: it stands on neither the round's
// evidence nor its tree.
const usersFix = ({ decision }: WorkflowRecord): boolean => decision.kind !== 'needs_human' && decision.kind !== 'wait' && decision.rule.kind === 'entry';

// The reviewed round of a saved outcome, read and judged again, or why the outcome no longer stands on
// what it was decided on: the settled ledger (keptLedger; the round's own outcome of it too, which the
// stored round writes before it moves on), the round's evidence, and the tree and meta.json saved with
// the handoff (Admitted), never the ones there now alone; and that outcome still the decided one.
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

// The durable stop of a settlement that cannot go on by itself, from the stop it answers or the
// state it published; the ledger, the worktree and the run's engine stay.
async function stopSettlement(ports: WorkflowPorts, given: Job, message: string): Promise<Job> {
  const job = await ports.store.job(given.workspace, given.ticket);
  const error = { code: RECOVERY_INVALID, message: `${RECOVERY_INVALID_MESSAGE} ${message}` };
  await (atDispute(job) ? ports.store.jobs.write({ ...job, error, updated_at: now() }) : stopRecovery(ports, job, error));
  return ports.store.job(job.workspace, job.ticket);
}

// The key of a settlement after which the same round disputes another finding: the stopped attempt's
// own stays the last settlement's, so this one takes that of a reviewer's attempt of the round, or of
// any attempt no settlement was keyed with (a checkpoint's keys name its attempts).
export function againKey(checkpoint: WorkflowCheckpointV1): string | undefined {
  const { attempt } = checkpoint.position;
  const attempts = [...Object.values(checkpoint.joins?.[attempt ?? '']?.childAttempts ?? {}), ...Object.keys(checkpoint.attempts)].filter((each) => each !== attempt);
  return attempts.map((each) => `${SETTLE_KEY}${each}`).find((key) => checkpoint.continuations?.[key] === undefined);
}

export const carryNative = (ports: WorkflowPorts, handlers: SettlementHandlers, job: Job, key: string): Promise<Job> =>
  withJournal(ports.store.jobs, ports.settings.config.stateDir, job, key, () => carrySettlement(ports, handlers, job, key));

// The settlements looked at in this process, by run and key: a launch made or judged here is never
// judged again from what a cut left.
const judged = new Set<string>();
const judgedKey = (job: Job, key: string): string => `${job.workspace}/${job.ticket}/${job.created_at}/${key}`;

// A handoff carried out from its saved input, or carried on after a cut (the file's header), in its
// journal; the job as it leaves it. Only in the runner, under the operation lock.
export async function carrySettlement(ports: WorkflowPorts, handlers: SettlementHandlers, given: Job, key: string): Promise<Job> {
  const job = await ports.store.job(given.workspace, given.ticket);
  const { store, checkpoint } = await validateRecovery(ports, job);
  const record = checkpoint?.continuations?.[key];
  if (checkpoint === undefined || record?.route !== 'workflow' || record.continued_at !== null) {
    return job;
  }
  const first = !judged.has(judgedKey(job, key));
  judged.add(judgedKey(job, key));
  if (checkpoint.superseded !== undefined || TERMINAL_STATES.includes(job.state) || (job.state === 'needs_human' && job.error?.code === RECOVERY_INVALID)) {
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
    // The stop the settled round came to, published: the choices before it stay settled.
    if (first && record.decision.kind === 'needs_human' && atDispute(job) && !(await keptLedger(ports.store.jobs, job, record)).kept) {
      const stopped = await stopSettlement(ports, job, staleRound(LEDGER_CHANGED));
      await release(store, key);
      return stopped;
    }
    await settleJournal(ports, job, store, (await store.load())!, key);
    return job;
  }
  if (!atDispute(job)) {
    return job; // held by another stop published over it: left open, its guard kept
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
    // The destination refused by the frozen budget's final admission: its stop, published at this one.
    await publishBudgetStop(ports, job, error, undefined, { state: 'needs_human' });
    await release(store, key);
    return ports.store.job(job.workspace, job.ticket);
  }
  const moved = await ports.store.job(job.workspace, job.ticket);
  await settleJournal(ports, moved, store, (await store.load())!, key);
  return moved;
}

// The published state change of a Fix that stops instead of being sent, reconciled before that stop: a
// cut right after its job.json write left its state event to the journal. The launch and the saved
// Fix are left as they are (an unreadable launch input keeps no event back).
async function provePublication(ports: WorkflowPorts, job: Job, store: WorkflowCheckpointStore, key: string): Promise<void> {
  const checkpoint = (await store.load())!;
  const record = checkpoint.continuations![key] as WorkflowRecord;
  const effects = record.intent!.effects.filter(({ kind }) => kind === 'job_write' || kind === 'event');
  await reconcileJournal(ports.store.jobs, job, store, { ...checkpoint, continuations: { [key]: { ...record, intent: { ...record.intent!, effects } } } }, key);
}

// Why a settlement stops: its stored round changed, an escalation's settled questions did, or its
// published Fix cannot be sent.
const staleRound = (reason: string): string => `The settled review round (step ${REVIEW_ROUND_GROUP}) changed before its outcome was applied: ${reason}. Nothing went on.`;
const staleQuestions = (reason: string): string => `The settled questions changed before the job went on: ${reason}. Nothing went on.`;
const uncertainFix = (what: string): string => `The Fix turn of the settlement (step ${FIX_STEP}) ${what}`;
const isEscalation = (record: WorkflowRecord): boolean => record.original_stop.code === ESCALATED;

// The guard of a handoff released at a durable stop: the continuation and its request carried out, in
// one write (one without the other would never be picked up again). A decision never applied goes with
// its continuation, so nothing applies it later.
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

// The handoff's effects in order (the file's header), each from the journal's saved input. Why its
// outcome was not applied, when the round it stands on changed since (standsOn) or, judged again, no
// longer comes to the saved decision.
async function handOff(ports: WorkflowPorts, handlers: SettlementHandlers, job: Job, store: WorkflowCheckpointStore, record: WorkflowRecord, key: string): Promise<string | undefined> {
  const { jobs } = ports.store;
  const { decision } = record;
  const { settled: ledger, kept } = await keptLedger(jobs, job, record);
  if (!kept && (usersFix(record) || startsRound(decision) || !record.intent!.effects[0]!.done)) {
    return LEDGER_CHANGED; // a stored round's own outcome of it may be there instead: judged below (standsOn)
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
    // A Fix saved before (a cut one included) goes on as saved, whatever content is given.
    const fix = userFix(job, record.original_stop.code, ledger) ?? { content: '', ledger };
    await handlers.settleFix(marked, fix.content, fix.ledger);
    return undefined;
  }
  if (startsRound(decision)) {
    await applyContinuation(ports, job, key);
    // from: needs_human (atDispute)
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
    const results = await hasStagedFix(jobs, job) ? [] : await saved.record(round, outcome); // one saved before the cut carries its own row
    const note: DecisionNote = { by: 'rule', results, iterationResults: [...(stored === undefined ? [] : ['review.json']), ...(storedGate === undefined ? [] : ['gate.json'])] };
    await handlers.settleFix(marked, outcome.content, outcome.ledger, { counts: fixCounts(job, outcome), note }).catch((error: unknown) => {
      if (!(error instanceof FactoryError) || error.code !== 'iteration_limit') {
        throw error;
      }
      console.error(error); // refused at SF_MAX_ITERATIONS: the Fix published that stop, as an ordinary round's does
    });
  } else {
    // from: needs_human (atDispute)
    await ports.store.transition(marked, 'awaiting_review', 'go_on', undefined, undefined, SETTLED_BY);
  }
  return undefined;
}

// The number of a settled round that asks for a Fix (judgeRound's uses) in its edges' counters, before
// its decision is applied: an ordinary round's gate writes its own before the round completes. The staged
// decision goes from the position with it, by which a recovery knows a stop that holds. A decision a cut
// left applied had its number written.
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

// The stop the settled round comes to instead, its outcome captured: the ledger it leaves, then the
// stop written at the job's stop, with the decision request the decision itself gives, as an ordinary
// round's gate publishes it (WorkflowSteps' stop). judged: a round's that asks for a Fix; the stop then
// has its counts and its message, and the round's result is its open findings instead of the dispute:
// the ways on from this stop (an Accept, a message) leave the round on findings.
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

// A published Fix (the user's or the round's) whose launch has no proof recorded yet, looked at first
// by the pickup of a cut: proved by what its turn left (fixTurn), its launch is done; provably never
// sent, its prompt recorded or not, it is sent now by the Fix's own handler replayed in its journal
// (its saved command and content, the frozen session policy); else the message of its stop. Throws
// when a record it judges by cannot be read, or the Fix cannot be sent as it was saved.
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
  if (!(await keptLedger(jobs, job, record)).kept) { // no turn of it ran: no Report changed the ledger
    return isEscalation(record) ? staleQuestions(LEDGER_CHANGED) : uncertainFix(`was not sent again: ${LEDGER_CHANGED}.`);
  }
  // The job as the handler found it: at the stop it answered, the Fix saved and not applied. Its state
  // change is in the journal, so the replay goes on from job.json as it is.
  const { last_applied_fix: _applied, ...rest } = job;
  await handlers.settleFix({ ...rest, state: 'needs_human', error: record.original_stop }, '', await jobs.readLedger(job.workspace, job.ticket));
  handlers.sent?.();
  return undefined;
}

// The round a settlement went to, applied (a dispute's stored one) or started (an escalation's) through
// the review's own entry point once the handoff is published: outside its journal, as the round's
// effects are its own steps'. Checked first: a stored round's evidence, tree and ledger (standsOn), and
// for a round to start the settled ledger alone (roundUnsettled): changed, the job stops. The runner's
// recovery has no resumeRound: checked here, the round is its own resume's to start. A failure is
// logged (a stop it published stands; the runner's pickup starts the round again). Only under the lock.
export async function resumeSettledRound(ports: WorkflowPorts, handlers: SettlementHandlers, given: Job, key: string): Promise<void> {
  const job = await ports.store.job(given.workspace, given.ticket);
  if (job.state !== 'awaiting_review' || job.workflow_decision !== key) {
    return;
  }
  judged.add(roundKey(job, key));
  const { snapshot, checkpoint, store } = await validateRecovery(ports, job);
  const record = checkpoint?.continuations?.[key];
  const waiting = isSettlement(record, snapshot.payload) && record.intent!.iteration === job.iteration && !usersFix(record) && checkpoint!.superseded === undefined && record.destination_attempt !== null && record.destination_attempt === checkpoint!.position.attempt && checkpoint!.attempts[record.destination_attempt]?.disposition === 'active';
  const starts = waiting && startsRound(record.decision);
  // A round that cannot be checked is neither applied nor started: it stops as a changed one.
  const stands = waiting ? await (starts ? roundUnsettled(ports.store.jobs, job, checkpoint!, record) : standsOn(ports, handlers, job, checkpoint!, record, store.scrub)).catch((error: unknown) => (console.error(error), { reason: `its records cannot be read (${(error as Error).message})` })) : undefined;
  if (stands !== undefined && 'reason' in stands) {
    // A cut right after the publication left its state event to its journal: made before the stop.
    const closed = record!.continued_at !== null || (await settleJournal(ports, job, store, checkpoint!, key).catch((error: unknown) => (console.error(error), false)));
    await stopSettlement(ports, job, starts ? staleQuestions(stands.reason) : staleRound(stands.reason));
    await (closed ? undefined : release(store, key));
    return;
  }
  await handlers.resumeRound?.(job).catch((error: unknown) => console.error(error));
}
const roundKey = (job: Job, key: string): string => `${judgedKey(job, key)}/round`;

// The pickup of the native settlements, before the generic continuations: at every needs_human stop
// (one entry can be settled at each) the settle events a cut left out (an open continuation's are its journal's own effects), then each
// open handoff carried on (a failure logged, left open for the next pickup), then the round a finished
// one, a decision's too, went back to before the cut (resumeSettledRound). In the runner; takes the
// operation lock. The checkpoint as it is then.
export async function resumeSettlements(ports: WorkflowPorts, handlers: SettlementHandlers, given: Job, checkpoint: WorkflowCheckpointV1): Promise<WorkflowCheckpointV1> {
  const open = Object.entries(checkpoint.continuations ?? {}).filter(([key, record]) => key.startsWith(SETTLE_KEY) && record.action === 'settle_findings' && record.continued_at === null).map(([key]) => key);
  const back = given.state === 'awaiting_review' && checkpoint.continuations?.[given.workflow_decision ?? '']?.action === 'settle_findings' && !judged.has(roundKey(given, given.workflow_decision!)) ? given.workflow_decision : undefined;
  if (open.length === 0 && back === undefined && (given.state !== 'needs_human' || given.workflow_superseded !== undefined || checkpoint.superseded !== undefined)) {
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
