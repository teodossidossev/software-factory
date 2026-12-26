// A command's or an answer's continuation on the run's frozen workflow (the checkpoint's continuations), from the
// proof of the attempt its edge leaves to its end: that attempt proved (attemptProved); the decision applied at the
// classic handler's first change (applyContinuation) and the continuation settled once the handler ends
// (settleContinuation); what a gate finds open (reconcileAtGate) and what a runner still owes (unreconciled); carried on
// by the same command again (openContinuation) and picked up after a cut (pickUpContinuations).
import { join } from 'node:path';
import { FactoryError } from '../errors.js';
import { type Job, now, TERMINAL_STATES } from '../jobs.js';
import { readBoundResult } from '../review-result-store.js';
import { CHECKPOINT_FILE, type ContinuationRecord, type WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { confirmedMemberKey } from '../workflow-decision-records.js';
import { existsSync } from 'node:fs';
import { jobEngine, runEngine } from './workflow-dispatch.js';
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

// Every bound result of the cursor's attempt and of its joined children reads back verified: the
// proof a stock edge's decision is matched on.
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

// A stock command edge's continuation (src/execution/workflow-dispatch-recovery.ts's command stages
// it with its decision in one write; the classic handler is its adapter, Core.continueOnFirstChange):
// at the handler's first change its decision is applied (charging nothing: a command edge), the
// destination's attempt begun at the cursor (a parallel group with its frozen plan) and recorded
// as its destination_attempt; inert once recorded. While its decision is staged, what its stop left
// running is closed first: a message's entry (workflow-command.ts) proves its request and its source
// again (retireSource); a new round (Retry review, a rerun_review answer) and a settlement leave a round
// that may still be open (settleActive, then closeCursor; inert at a completed attempt). A part's move
// (partMove) is applied with the finished delivery's results gone (applyMove), and its attempt of Clean
// gets the start of that step's last one, since the simplification that ran after it still stands. Only in
// the runner, as the lock's owner.
export async function applyContinuation(ports: WorkflowPorts, job: Job, key: string): Promise<void> {
  const { snapshot, store, checkpoint } = await validateRecovery(ports, job);
  const record = checkpoint?.continuations?.[key];
  if (checkpoint === undefined || record?.route !== 'workflow' || record.destination_attempt !== null || record.continued_at !== null) {
    return;
  }
  const workflow = snapshot.payload.workflow;
  const applied = checkpoint.decisions.applied.includes(key);
  const staged = checkpoint.decisions.pending?.id === key;
  if (staged && messageEntry(record)) {
    await retireSource(ports, job, store, workflow, record);
  } else if (staged && (record.action === 'rerun_review' || record.action === 'settle_findings')) {
    await settleActive(ports.store.jobs, job, store, workflow);
    await closeCursor(store);
  } else if (staged && partMove(record)) {
    await applyMove(store, workflow);
  }
  let current = applied ? checkpoint : await store.applyDecision(key);
  const decision = record.decision;
  if (decision.kind === 'needs_human' || decision.kind === 'wait' || decision.to === null || current.position.stepId !== decision.to) {
    return;
  }
  const at = new Date().toISOString();
  const since = partMove(record) ? Object.values(current.attempts).findLast(({ stepId }) => stepId === decision.to)?.startedAt : undefined;
  current = current.position.attempt === null ? await store.beginAttempt(positionOf(current), since ?? at, usageKeysOf(workflow, decision.to)) : current;
  const node = place(workflow.flow).find((placed) => placed.node.id === decision.to)?.node;
  // A parallel destination's join, begun with it; completed here when a cut came between the two.
  if (node !== undefined && isGroup(node) && node.kind === 'parallel' && current.joins?.[current.position.attempt!] === undefined) {
    current = await store.beginJoin(planParallel(workflow, { ...positionOf(current), attempt: current.position.attempt! }, contextOf(current, Date.now(), budgetOf(snapshot))), at, (childId) => usageKeysOf(workflow, childId));
  }
  await store.setContinuationDestination(key, current.position.attempt!);
}

// A continuation once its classic handler ended (ok: it returned): dropped with its staged decision
// and Accept when no change happened (the handler refused, or changed nothing: withdrawStaged); left open when the
// handler failed after its first change (pickUpContinuations replays it, making only the effects
// still missing); carried out (continued_at) when the handler returned, a Say's only once its message
// reached the Implementer (sayDelivered; until then the pickup leaves it to this process). Only in the runner, as the lock's owner.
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
    // Failed after its first change: effects of it may be missing, so it stays open for the pickup's
    // replay; a Say's held request is owed, kept held (runner.ts's owedSays).
    if (record.input !== undefined) {
      owedSays.add(record.input.request_id);
    }
  } else if (record.intent !== undefined) {
    // Journaled: finalized once every effect has its proof (a Say's once delivered; until then held, handed on here); else left open for the gate barrier or the pickup.
    if (record.input !== undefined) {
      owedSays.delete(record.input.request_id);
      handedSays.add(record.input.request_id);
    }
    // A settlement that fails (a repair's write) is logged and leaves it open, as the legacy repair's.
    await settleJournal(ports, current, store, checkpoint, key).catch((error: unknown) => console.error(error));
  } else if (record.input !== undefined) {
    // Handed on in this process: never put back on the queue while its turn may still start.
    owedSays.delete(record.input.request_id);
    handedSays.add(record.input.request_id);
    if (await sayDelivered(dir, record.input.request_id, { sha256: record.input.sha256, continuation: key })) {
      await store.markContinuation(key, now());
      await retireSay(dir, record.input.request_id);
    }
  } else if (await repairEffects(ports, current, key, record, true).then((done) => done, (error: unknown) => (console.error(error), false))) {
    // Carried out once every keyed effect is there (a best-effort write that failed made now); a
    // repair that fails leaves it open for the gate barrier or the pickup.
    await store.markContinuation(key, now());
  }
}

// The keys of a checkpoint's stock command continuations not reconciled yet: applied, not carried out;
// a dispute's settlement (SETTLE_KEY) from its staging on, its projected ledger saved with it.
const openKeys = (checkpoint: WorkflowCheckpointV1): string[] => Object.entries(checkpoint.continuations ?? {})
  .filter(([key, record]) => key.startsWith('command:') && record.route === 'workflow' && record.continued_at === null && (key.startsWith(SETTLE_KEY) || checkpoint.decisions.applied.includes(key))).map(([key]) => key);

// Whether a continuation is Retry review's: told by its key, since a rerun_review answer's has the same action.
const reviewsAgain = (key: string): boolean => key.startsWith('command:review:');

// The job's unreconciled stock continuations (openKeys), wherever the cursor went since: the guards
// of their stop (refusePendingDecision) hold until the runner reconciles them (pickUpContinuations,
// reconcileAtGate), a Say's only until its delivery is proved (sayDelivered; records: its record
// too, what a pickup still carries out). None for an old run (runEngine: nothing carries out what its journal left open) or a job without a
// checkpoint; a run whose pin stands in the checkpoint alone keeps its journaled ones, and records counts each consumed decision's journal not finalized too (an aborted job's among them), and a message's entry or a
// Retry review (reviewsAgain) cut off between its staging and its first change (its job still at its stop): sf serve's pickup starts its runner.
export async function unreconciled(ports: WorkflowPorts, job: Job, records = false): Promise<string[]> {
  if (runEngine(ports.settings.engine ?? jobEngine, job) !== 'workflow' || !existsSync(join(ports.store.jobs.dir(job.workspace, job.ticket), CHECKPOINT_FILE))) {
    return [];
  }
  const { checkpoint, snapshot } = await validateRecovery(ports, job);
  const pinned = checkpoint?.superseded !== undefined;
  const decisions = Object.entries(checkpoint?.continuations ?? {}).filter(([key, record]) => records && key.startsWith('decision:') && record.intent !== undefined && record.continued_at === null).map(([key]) => key);
  const entries = Object.entries(checkpoint?.continuations ?? {}).filter(([key, record]) => records && !pinned && (messageEntry(record) || reviewsAgain(key)) && record.intent !== undefined && record.continued_at === null
    && checkpoint!.decisions.pending?.id === key && atOriginalStop(job, checkpoint!, record, key)).map(([key]) => key);
  const keys = [...(checkpoint === undefined || TERMINAL_STATES.includes(job.state) ? [] : openKeys(checkpoint)).filter((key) => !pinned || checkpoint!.continuations![key]!.intent !== undefined), ...decisions, ...entries];
  // A legacy Say's record alone waits once delivered (for the turn's gate or a pickup): it guards nothing more. A journaled continuation guards until it is finalized,
  // whatever its recorded effects show (a journal staged a moment ago, or a marked prefix, is unfinished); only a Say handed on in this process is free (its turn can run here; a cut leaves it to the pickup).
  const delivered = await Promise.all(keys.map(async (key) => {
    const { input, intent } = checkpoint!.continuations![key]!;
    return !records && input !== undefined && (intent !== undefined ? handedSays.has(input.request_id) : await sayDelivered(ports.store.jobs.dir(job.workspace, job.ticket), input.request_id, { sha256: input.sha256, continuation: key }));
  }));
  // records: the triage work its runner's pickup still has (a consumed answer not carried out, an answer-time budget stop not fully published) too, and a
  // settlement's (settlementOutstanding: a settle event the log lacks, an answered stop not carried out).
  return [...keys.filter((_key, index) => !delivered[index]), ...(records ? [...await triageOutstanding(ports, job, checkpoint), ...await settlementOutstanding(ports, job, { snapshot, checkpoint })] : [])];
}

// The gate barrier's reconciliation, at every boundary: each open continuation (openKeys) but the one
// whose handler runs here (inFlight) is carried out when it can be: a Say once delivered (its request
// retired), any other once the job left its original stop, its missing keyed effects made first
// (repairEffects). Returns the keys still open: they hold the gate as an open decision request does.
export async function reconcileAtGate(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, inFlight: string | undefined): Promise<string[]> {
  await settleDecisionJournals(ports, job, checkpoint); // the consumed decisions' journals first (their requests then continued)
  const dir = ports.store.jobs.dir(job.workspace, job.ticket);
  const open: string[] = [];
  for (const key of openKeys(checkpoint).filter((each) => each !== inFlight)) {
    const record = checkpoint.continuations![key]!;
    const request = record.input?.request_id;
    if (record.intent !== undefined) {
      // Journaled: reconciled and finalized by its journal once the job left its stop; until then it holds the gate. Only a Say proved delivered (the
      // journal's evidence) with every effect proved goes on when its finalization alone failed (the pickup makes it): a delivered Say guards nothing more.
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

// The command a continuation's action answers (a Skip is the simplification's Accept, a new round Retry review's).
const COMMANDS: Readonly<Record<string, string>> = { skip: 'accept', rerun_review: 'review' };
const commandOfAction = (action: string): string => COMMANDS[action] ?? action;

// A command's unfinished stock continuation, carried on instead of staging another (the command again
// after a runner that ended mid-handler, or the pickup's Say put back on the queue): an applied one
// not carried out, of the same command at the same original stop; a Say's only for its own held
// request, whose bytes must still be those bound (else refused, invalid_state). A staged one whose
// decision was never applied (no change happened) is withdrawn first, on the same condition
// (withdrawStaged). Undefined when there is none.
export async function openContinuation(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, kind: string, stop: { code: string } | undefined, requestId: string | undefined): Promise<string | undefined> {
  const store = await checkpointStore(ports, job);
  for (const [key, record] of Object.entries(checkpoint.continuations ?? {})) {
    if (record.continued_at !== null || record.route !== 'workflow' || key.startsWith(SETTLE_KEY) || (record.intent === undefined && confirmedMemberKey(checkpoint, key))) { // a confirmed batch member's is its replay's, a settlement its pickup's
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

// A Say's held queue request (src/runner.ts's heldSay) as a continuation binds it: its ID and the
// SHA-256 of its bytes; undefined without one.
export async function ownedRequest(jobDir: string, requestId: string | undefined): Promise<{ request_id: string; sha256: string } | undefined> {
  const held = requestId === undefined ? undefined : await heldSay(jobDir, requestId);
  return held === undefined ? undefined : { request_id: held.request_id, sha256: held.sha256 };
}

// Runs a continuation's classic handler again as its adapter (Core.continueOnFirstChange with the
// classic command: the runner's), outside the operation lock, which the handler takes itself.
export type ReplayContinuation = (job: Job, key: string, request: Exclude<RunnerRequest, { kind: 'turn' }>) => Promise<unknown>;

// The native command a continuation re-issues (Retry review by its key, a part's move by its record, a Say,
// or the quick fix it is, with its own held message and the accepted risk that message reopens, if any);
// none for an answer's own, which resumeDecisions carries on.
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

// The pickup's continuations, at any state, before any replay of the checkpoint and outside the
// operation lock (sf serve's runner after a cut):
// - staged, its decision never applied: dropped (with its staged Accept); nothing of it happened;
// - applied, never withdrawn while an effect of it may be missing: while the job is still at its
//   original stop (the publication not made), its classic handler runs again under the continuation
//   (replay): every effect it writes is found by the continuation's key and only the missing ones are
//   made (the waiver, the Skip and its record, the Fix section, fix_added, their events; the
//   destination launched once per destination_attempt), then the publication. A Say re-issues its own held message;
// - applied, the job moved on (the publication made): carried out once (continued_at); a Say's only
//   once the message of its own request (held or retired, its ID and SHA-256 those bound) reached the
//   Implementer (sayDelivered), else replayed with its held message (never one this process handed on:
//   handedSays, which runJob honours too); a request missing or changed proves nothing: left open (refuseLostSay).
// A replay that fails leaves the continuation open (logged): the next pickup, or the same command
// again (openContinuation), carries it on. journaledOnly (a run pinned since): only journaled ones. Only in the runner, as the lock's owner.
export async function pickUpContinuations(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, replay?: ReplayContinuation, journaledOnly = false): Promise<void> {
  const store = await checkpointStore(ports, job);
  const dir = ports.store.jobs.dir(job.workspace, job.ticket);
  for (const [key, record] of Object.entries(checkpoint.continuations ?? {})) {
    // A confirmed batch member's applied in place (no journal) is left to the batch's replay (confirmedMemberKey), which applies it once; a dispute's settlement to its own pickup (resumeSettlements).
    if (record.continued_at !== null || record.route !== 'workflow' || key.startsWith(SETTLE_KEY) || (record.intent === undefined && (journaledOnly || confirmedMemberKey(checkpoint, key)))) {
      continue;
    }
    // A Say its journal proves delivered is carried out, never replayed, at a stop of the same code too (workflow-command.ts's settleAnsweredSay).
    if (await settleAnsweredSay(ports, (await ports.store.jobs.read(job.workspace, job.ticket)) ?? job, store, checkpoint, key)) continue;
    const request = record.input?.request_id;
    const held = request === undefined ? undefined : await heldSay(dir, request);
    const owned = held !== undefined && held.sha256 === record.input!.sha256 ? held : undefined;
    // A journaled one cut before its first change is no refusal: replayed while the job is at its stop.
    const cutBefore = record.intent !== undefined && atOriginalStop((await ports.store.jobs.read(job.workspace, job.ticket)) ?? job, checkpoint, record, key);
    const applied = checkpoint.decisions.applied.includes(key);
    // A request whose bytes are not proved those bound (changed, unreadable, another kind of request) stays held (owed): never queued as a request of its own.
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
    // Journaled and published: its journal reconciled and finalized; a Say not proved delivered is
    // delivered again below, any other effect without its proof left open (its guards hold).
    if (record.intent !== undefined && !atOriginalStop(current, checkpoint, record, key)) {
      if ((await settleJournal(ports, current, store, checkpoint, key).catch((error: unknown) => (console.error(error), false))) || request === undefined) {
        continue;
      }
    } else if (!atOriginalStop(current, checkpoint, record, key) && (request === undefined || (await sayDelivered(dir, request, { sha256: record.input!.sha256, continuation: key })))) {
      // Published: each keyed effect still missing is made now, by the continuation's key, then it is carried out.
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
