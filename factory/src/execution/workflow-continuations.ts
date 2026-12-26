// Apply and recover workflow continuations for commands and decisions.
// A handler can stop after its first write. Keep the continuation open until effects are proved.
import { join } from 'node:path';
import { FactoryError } from '../errors.js';
import { type Job, now, oldRun, TERMINAL_STATES } from '../jobs.js';
import { readBoundResult } from '../review-result-store.js';
import { CHECKPOINT_FILE, type ContinuationRecord, type WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { confirmedMemberKey } from '../workflow-decision-records.js';
import { existsSync } from 'node:fs';
import { place } from '../workflow-graph.js';
import { isGroup } from '../workflow-schema.js';
import { applyMove, closeCursor, messageEntry, partMove, retireSource, settleAnsweredSay, withdrawStaged } from './workflow-command.js';
import { handedSays, heldSay, owedSays, requeueSay, retireSay, type RunnerRequest, sayDelivered, sayScope } from '../runner.js';
import { atOriginalStop, repairEffects, settleDecisionJournals, settleJournal } from './continuation-effects.js';
import { journalDone } from './continuation-journal.js';
import { positionOf } from '../workflow-checkpoint.js';
import { budgetOf } from '../workflow-checkpoint-budget.js';
import { planParallel } from '../workflow-parallel.js';
import { checkpointStore, contextOf, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { SETTLE_KEY, settlementOutstanding } from './workflow-dispute-settlement.js';
import { settleActive } from './workflow-sessions.js';
import { triageOutstanding } from './workflow-last-review-triage.js';
import { usageKeysOf } from './workflow-dispatch-adapters.js';

// Before matching a command edge, verify bound results from the cursor and its joined descendants.
export async function attemptProved(jobDir: string, checkpoint: WorkflowCheckpointV1): Promise<boolean> {
  const attempt = checkpoint.position.attempt;
  const children = attempt === null ? [] : checkpoint.joins?.[attempt]?.completions.flatMap((done) => [done.result, ...done.descendantResults].map((result) => result.attempt)) ?? [];
  for (const each of attempt === null ? [] : [attempt, ...children]) {
    const ref = checkpoint.attempts[each]?.resultRef;
    if (ref !== undefined && (await readBoundResult(jobDir, ref)) === undefined) {
      return false;
    }
  }
  return true;
}

// Hold the job's runner lock. Apply the decision at the handler's first change.
// Charge open review sessions before moving the cursor so the departed round keeps its usage.
export async function applyContinuation(ports: WorkflowPorts, job: Job, key: string): Promise<void> {
  const { snapshot, store, checkpoint } = await validateRecovery(ports, job);
  const record = checkpoint?.continuations?.[key];
  if (checkpoint === undefined || record?.route !== 'workflow' || record.destination_attempt !== null || record.continued_at !== null) {
    return;
  }
  const workflow = snapshot.payload.workflow;
  const applied = checkpoint.decisions.applied.includes(key);
  const staged = checkpoint.decisions.pending?.id === key;
  // A message entry must verify its held request and source again before closing the source.
  if (staged && messageEntry(record)) {
    await retireSource(ports, job, store, workflow, record);
  } else if (staged && (record.action === 'rerun_review' || record.action === 'settle_findings')) {
    await settleActive(ports.store.jobs, job, store, workflow);
    await closeCursor(store);
  } else if (staged && partMove(record)) {
    // Drop the finished delivery's results in the same write as the move.
    await applyMove(store, workflow);
  }
  let current = applied ? checkpoint : await store.applyDecision(key);
  const decision = record.decision;
  if (decision.kind === 'needs_human' || decision.kind === 'wait' || decision.to === null || current.position.stepId !== decision.to) {
    return;
  }
  const at = new Date().toISOString();
  // Reuse Clean's start time after a part moves so the simplification session remains in scope.
  const since = partMove(record) ? Object.values(current.attempts).findLast(({ stepId }) => stepId === decision.to)?.startedAt : undefined;
  current = current.position.attempt === null ? await store.beginAttempt(positionOf(current), since ?? at, usageKeysOf(workflow, decision.to)) : current;
  const node = place(workflow.flow).find((placed) => placed.node.id === decision.to)?.node;
  // Pick up a parallel join if the runner died after starting its attempt but before opening it.
  if (node !== undefined && isGroup(node) && node.kind === 'parallel' && current.joins?.[current.position.attempt!] === undefined) {
    current = await store.beginJoin(planParallel(workflow, { ...positionOf(current), attempt: current.position.attempt! }, contextOf(current, Date.now(), budgetOf(snapshot))), at, (childId) => usageKeysOf(workflow, childId));
  }
  await store.setContinuationDestination(key, current.position.attempt!);
}

// Hold the job's runner lock. ok means the handler returned. Its effects still need proof.
// Mark a Say complete only with proof its message reached the Implementer.
export async function settleContinuation(ports: WorkflowPorts, job: Job, key: string, ok: boolean): Promise<void> {
  const current = (await ports.store.jobs.read(job.workspace, job.ticket)) ?? job;
  const { store, checkpoint } = await validateRecovery(ports, current);
  const record = checkpoint?.continuations?.[key];
  if (checkpoint === undefined || record === undefined || record.continued_at !== null) {
    return;
  }
  const dir = ports.store.jobs.dir(job.workspace, job.ticket);
  if (!checkpoint.decisions.applied.includes(key)) {
    await withdrawStaged(store, dir, key, record.input);
  } else if (!ok) {
    // If the handler failed after applying its decision, keep the continuation open for replay.
    // Keep its Say held so the runner cannot retire it.
    if (record.input !== undefined) {
      owedSays.add(record.input.request_id);
    }
  } else if (record.intent !== undefined) {
    // Mark the Say as handed off so pickup cannot requeue it while this runner can deliver it.
    if (record.input !== undefined) {
      owedSays.delete(record.input.request_id);
      handedSays.add(record.input.request_id);
    }
    // Log settlement errors and leave unfinished work for the gate or pickup.
    await settleJournal(ports, current, store, checkpoint, key).catch((error: unknown) => console.error(error));
  } else if (record.input !== undefined) {
    // Pickup must leave a Say handed off here alone while this runner can still deliver it.
    owedSays.delete(record.input.request_id);
    handedSays.add(record.input.request_id);
    if (await sayDelivered(dir, record.input.request_id, { sha256: record.input.sha256, continuation: key })) {
      await store.markContinuation(key, now());
      await retireSay(dir, record.input.request_id);
    }
  } else if (await repairEffects(ports, current, key, record, true).then((done) => done, (error: unknown) => (console.error(error), false))) {
    // Repair keyed effects before marking completion so the gate cannot pass missing writes.
    await store.markContinuation(key, now());
  }
}

// Count staged dispute settlements too. Their staging already saved the projected ledger.
const openKeys = (checkpoint: WorkflowCheckpointV1): string[] => Object.entries(checkpoint.continuations ?? {})
  .filter(([key, record]) => key.startsWith('command:') && record.route === 'workflow' && record.continued_at === null && (key.startsWith(SETTLE_KEY) || checkpoint.decisions.applied.includes(key))).map(([key]) => key);

// Retry review and a rerun_review answer share an action, so distinguish them by key.
const reviewsAgain = (key: string): boolean => key.startsWith('command:review:');

// Return the continuations whose guards block new commands. With records, count pickup work too,
// including consumed journals on aborted jobs and message entries or Retry review cut before apply.
// Old runs and jobs without a checkpoint have no work to reconcile.
export async function unreconciled(ports: WorkflowPorts, job: Job, records = false): Promise<string[]> {
  if (oldRun(job) || !existsSync(join(ports.store.jobs.dir(job.workspace, job.ticket), CHECKPOINT_FILE))) {
    return [];
  }
  const { checkpoint, snapshot } = await validateRecovery(ports, job);
  const decisions = Object.entries(checkpoint?.continuations ?? {}).filter(([key, record]) => records && key.startsWith('decision:') && record.intent !== undefined && record.continued_at === null).map(([key]) => key);
  const entries = Object.entries(checkpoint?.continuations ?? {}).filter(([key, record]) => records && (messageEntry(record) || reviewsAgain(key)) && record.intent !== undefined && record.continued_at === null
    && checkpoint!.decisions.pending?.id === key && atOriginalStop(job, checkpoint!, record, key)).map(([key]) => key);
  const keys = [...(checkpoint === undefined || TERMINAL_STATES.includes(job.state) ? [] : openKeys(checkpoint)), ...decisions, ...entries];
  // A Say without a journal stops blocking commands once delivery is proved. A journaled Say
  // stays blocking until finalized, except when this runner has taken over delivery.
  const delivered = await Promise.all(keys.map(async (key) => {
    const { input, intent } = checkpoint!.continuations![key]!;
    return !records && input !== undefined && (intent !== undefined ? handedSays.has(input.request_id) : await sayDelivered(ports.store.jobs.dir(job.workspace, job.ticket), input.request_id, { sha256: input.sha256, continuation: key }));
  }));
  // Pickup also owes incomplete triage stops and settlements, including missing events.
  return [...keys.filter((_key, index) => !delivered[index]), ...(records ? [...await triageOutstanding(ports, job, checkpoint), ...await settlementOutstanding(ports, job, { snapshot, checkpoint })] : [])];
}

// Skip the current handler's continuation so it cannot block itself. Returned keys block routing.
export async function reconcileAtGate(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, inFlight: string | undefined): Promise<string[]> {
  // Finalize consumed answers before checking command continuations.
  await settleDecisionJournals(ports, job, checkpoint);
  const dir = ports.store.jobs.dir(job.workspace, job.ticket);
  const open: string[] = [];
  for (const key of openKeys(checkpoint).filter((each) => each !== inFlight)) {
    const record = checkpoint.continuations![key]!;
    const request = record.input?.request_id;
    if (record.intent !== undefined) {
      // A Say that left its stop can pass if delivery and all effects are proved, even when
      // saving finalization failed. Pickup can finish that write.
      const store = await checkpointStore(ports, job);
      const said = async (): Promise<boolean> => request !== undefined && journalDone((await store.load())?.continuations?.[key]) && (await sayDelivered(dir, request, { sha256: record.input!.sha256, continuation: key, journal: true }));
      if (atOriginalStop(job, checkpoint, record, key) || (!(await settleJournal(ports, job, store, checkpoint, key).catch((error: unknown) => (console.error(error), false))) && !(await said()))) {
        open.push(key);
      }
      continue;
    }
    if (request !== undefined ? !(await sayDelivered(dir, request, { sha256: record.input!.sha256, continuation: key })) : atOriginalStop(job, checkpoint, record, key) || !(await repairEffects(ports, job, key, record, true))) {
      open.push(key);
      continue;
    }
    await (await checkpointStore(ports, job)).markContinuation(key, now());
    if (request !== undefined) {
      await retireSay(dir, request);
      handedSays.delete(request);
      owedSays.delete(request);
    }
  }
  return open;
}

const COMMANDS: Readonly<Record<string, string>> = { skip: 'accept', rerun_review: 'review' };
const commandOfAction = (action: string): string => COMMANDS[action] ?? action;

// Reuse an applied continuation for the same command at the same stop code or for the same Say ID.
// Reject missing or changed bytes for that Say, even before its decision applies.
export async function openContinuation(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, kind: string, stop: { code: string } | undefined, requestId: string | undefined): Promise<string | undefined> {
  const store = await checkpointStore(ports, job);
  for (const [key, record] of Object.entries(checkpoint.continuations ?? {})) {
    // Settlement and unjournaled batch members have their own replay paths.
    if (record.continued_at !== null || record.route !== 'workflow' || key.startsWith(SETTLE_KEY) || (record.intent === undefined && confirmedMemberKey(checkpoint, key))) {
      continue;
    }
    if (!checkpoint.decisions.applied.includes(key)) {
      await withdrawStaged(store, ports.store.jobs.dir(job.workspace, job.ticket), key, record.input, requestId);
      continue;
    }
    if (commandOfAction(record.action) !== kind || (record.input === undefined ? record.original_stop.code !== stop?.code : record.input.request_id !== requestId)) {
      continue;
    }
    if (record.input !== undefined && (await ownedRequest(ports.store.jobs.dir(job.workspace, job.ticket), requestId))?.sha256 !== record.input.sha256) {
      throw new FactoryError('invalid_state', 'The message this continuation delivers is no longer the one it was staged with.');
    }
    return key;
  }
  return undefined;
}

export async function ownedRequest(jobDir: string, requestId: string | undefined): Promise<{ request_id: string; sha256: string } | undefined> {
  const held = requestId === undefined ? undefined : await heldSay(jobDir, requestId);
  return held === undefined ? undefined : { request_id: held.request_id, sha256: held.sha256 };
}

// Call outside the operation lock. The command handler takes it.
export type ReplayContinuation = (job: Job, key: string, request: Exclude<RunnerRequest, { kind: 'turn' }>) => Promise<unknown>;

// Replay a message from its held request, with the original reopen approval if present.
function replayRequest(key: string, record: ContinuationRecord, held: Awaited<ReturnType<typeof heldSay>>): Exclude<RunnerRequest, { kind: 'turn' }> | undefined {
  if (reviewsAgain(key)) {
    return { kind: 'review' };
  }
  if (partMove(record)) {
    return { kind: 'move' };
  }
  if (record.action === 'say') {
    return held === undefined ? undefined : { kind: held.kind, message: held.message, ...(held.reopens !== undefined ? { reopens: held.reopens } : {}) };
  }
  return record.action === 'accept' || record.action === 'skip' ? { kind: 'accept' } : record.action === 'simplify' || record.action === 'retry' ? { kind: record.action } : undefined;
}

// Hold the job's runner lock and pick up continuations before replaying the checkpoint.
// Call outside the operation lock so command handlers can take it. Repair only missing effects by
// key. Reissue Say only with its bound bytes, and never after this runner has handed it on.
export async function pickUpContinuations(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, replay?: ReplayContinuation): Promise<void> {
  const store = await checkpointStore(ports, job);
  const dir = ports.store.jobs.dir(job.workspace, job.ticket);
  for (const [key, record] of Object.entries(checkpoint.continuations ?? {})) {
    // Leave unjournaled batch members and dispute settlements to their own recovery.
    if (record.continued_at !== null || record.route !== 'workflow' || key.startsWith(SETTLE_KEY) || (record.intent === undefined && confirmedMemberKey(checkpoint, key))) {
      continue;
    }
    // Delivery proof ends replay of a journaled Say, even at the same stop code.
    if (await settleAnsweredSay(ports, (await ports.store.jobs.read(job.workspace, job.ticket)) ?? job, store, checkpoint, key)) continue;
    const request = record.input?.request_id;
    const held = request === undefined ? undefined : await heldSay(dir, request);
    const owned = held !== undefined && held.sha256 === record.input!.sha256 ? held : undefined;
    // A journal cut before its first change can replay if the job is at its original stop.
    const cutBefore = record.intent !== undefined && atOriginalStop((await ports.store.jobs.read(job.workspace, job.ticket)) ?? job, checkpoint, record, key);
    const applied = checkpoint.decisions.applied.includes(key);
    // Keep unreadable or changed requests held so their bytes cannot start an unrelated turn.
    if ((applied || cutBefore) && request !== undefined && owned === undefined) owedSays.add(request);
    if (!applied && !cutBefore) {
      await withdrawStaged(store, dir, key, record.input);
      if (owned !== undefined) {
        handedSays.delete(request!);
        owedSays.delete(request!);
        await requeueSay(dir, request!);
      }
      continue;
    }
    const current = (await ports.store.jobs.read(job.workspace, job.ticket)) ?? job;
    // After publication, leave unproved effects open. A Say without proof can retry below.
    if (record.intent !== undefined && !atOriginalStop(current, checkpoint, record, key)) {
      if ((await settleJournal(ports, current, store, checkpoint, key).catch((error: unknown) => (console.error(error), false))) || request === undefined) {
        continue;
      }
    } else if (!atOriginalStop(current, checkpoint, record, key) && (request === undefined || (await sayDelivered(dir, request, { sha256: record.input!.sha256, continuation: key })))) {
      await repairEffects(ports, current, key, record, true);
      await store.markContinuation(key, now());
      if (request !== undefined) {
        await retireSay(dir, request);
        handedSays.delete(request);
        owedSays.delete(request);
      }
      continue;
    }
    const again = replayRequest(key, record, owned);
    if (again === undefined || (request !== undefined && handedSays.has(request))) {
      continue;
    }
    if (replay === undefined) {
      if (owned !== undefined) {
        await requeueSay(dir, request!);
      }
      continue;
    }
    await (request === undefined ? replay(current, key, again) : sayScope.run(request, () => replay(current, key, again))).catch((error: unknown) => console.error(error));
  }
}
