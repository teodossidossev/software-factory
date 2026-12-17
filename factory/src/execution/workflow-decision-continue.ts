// A consumed decision's continuation carried out (src/execution/workflow-decisions.ts's header: the
// stop, classic and workflow routes), and the pickup's resumption of one a cut left.
//
// A continuation kept with an intent runs in its journal (src/execution/continuation-journal.ts):
// the Abort's state change, the classic route's restored stop (job_write restore_stop) and the
// native command run pinned (job_write pin), a settlement's ledger (ledger settle) and its events
// (event user_action/settle/<id>), the going on's restored stop and its publication. It is finalized
// (continued_at and the request's continued, in one write) once its saved branch reached
// publication and every effect has its proof. The pickup resumes it from the saved resolution
// (resumeDecisions), with no answer given again; a second pickup finds it finalized and adds nothing.
// One kept without intent goes on as before: replayed when the same answer is given again. The last
// review's triage (select_comments, dismiss_comments) is carried out by continueTriage
// (src/execution/workflow-last-review-triage.ts), its pickup replay replayTriage's.
import { FactoryError } from '../errors.js';
import { type Job, now } from '../jobs.js';
import type { LedgerEntry } from '../ledger.js';
import { recordSettle } from '../user-actions.js';
import { positionOf } from '../workflow-checkpoint.js';
import { budgetOf } from '../workflow-checkpoint-budget.js';
import type { ContinuationRecord, WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import type { SettleItem } from '../workflow-decision-policy.js';
import { settleItems, type WorkflowDecisionRequestV1, type WorkflowDecisionResolution } from '../workflow-decision-records.js';
import { evaluateCommand } from '../workflow-evaluator.js';
import { journaledJobWrite, journaledLedger, journalOf, savedEffect, withJournal } from './continuation-journal.js';
import { settleJournal } from './continuation-effects.js';
import type { ReplayAdapters } from './workflow-dispatch-pickup.js';
import { contextOf, pinClassic, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import type { ReplayContinuation } from './workflow-dispatch-adapters.js';
import type { CommandRoute } from './workflow-dispatch.js';
import type { CommandKind } from '../workflow-graph.js';
import { continueTriage, TRIAGE_HANDLERS } from './workflow-last-review-triage.js';
import { refuseWorkPastBudget } from './workflow-budget.js';
import { workflowRetryRequest } from './e2e-baseline.js';
import { carryingDecisions, CLASSIC_ROUTES, causeCode, DECISION_REQUESTED, type DecisionContinuations, decisionMessage, type Resolved } from './workflow-decisions.js';

const refused = (message: string): FactoryError => new FactoryError('invalid_state', message);
const handlerOf = (request: WorkflowDecisionRequestV1, action: string): string | undefined => request.offers.find((offer) => offer.action === action)?.handler;

// The user command a settlement or a rerun goes on as.
export const goingOn = (handler: string): 'settle' | 'review' | undefined => (handler === 'settle_findings' ? 'settle' : handler === 'rerun_review' ? 'review' : undefined);

type Store = Awaited<ReturnType<typeof validateRecovery>>['store'];

// The continuation carried out once it ran: a journaled one reconciled and finalized when every
// effect has its proof (else left open for the pickup); one without intent marked, with its request.
async function finish(ports: WorkflowPorts, job: Job, store: Store, key: string, staged: ContinuationRecord | undefined, requestId: string): Promise<void> {
  if (staged?.intent !== undefined) {
    const checkpoint = await store.load();
    await settleJournal(ports, (await ports.store.jobs.read(job.workspace, job.ticket)) ?? job, store, checkpoint!, key);
    return;
  }
  if (staged !== undefined) {
    await store.markContinuation(key, now());
  }
  await store.markDecisionContinued(requestId);
}

// The consumed resolution's continuation (the file's header), marked continued once it ran.
export async function continueWith(ports: WorkflowPorts, continuations: DecisionContinuations, job: Job, store: Store, request: WorkflowDecisionRequestV1, resolution: WorkflowDecisionResolution, result: Resolved['result']): Promise<Resolved> {
  const key = `decision:${resolution.id}`;
  return withJournal(ports.store.jobs, ports.settings.config.stateDir, job, key, () => carryOut(ports, continuations, job, store, request, resolution, result));
}

async function carryOut(ports: WorkflowPorts, continuations: DecisionContinuations, job: Job, store: Store, request: WorkflowDecisionRequestV1, resolution: WorkflowDecisionResolution, result: Resolved['result']): Promise<Resolved> {
  const handler = handlerOf(request, resolution.action)!;
  const key = `decision:${resolution.id}`;
  const staged = (await store.load())?.continuations?.[key];
  const journal = journalOf(job);
  if (handler === 'stop') {
    // Core's Abort (the worktree kept), from needs_human (the decision's stop); a replay after the
    // abort was written aborts nothing and only carries the continuation out (a journaled one's
    // missing state event appended by Core.transition from its saved write).
    const saved = journal === undefined ? undefined : await savedEffect(journal, 'job_write', 'transition/aborted/1');
    const aborted = job.state === 'aborted' && saved === undefined ? job : await ports.store.transition(job, 'aborted', 'abort');
    await finish(ports, job, store, key, staged, request.id);
    return { result: { ...result, state: aborted.state } };
  }
  if (TRIAGE_HANDLERS.includes(handler)) {
    // The last review's triage, never a classic route (CLASSIC_ROUTES has none for it): settled with
    // its consumption, its decision applied and carried out here (continueTriage: a selection's Fix, a dismissal's commit).
    return { result: { ...result, state: (await continueTriage(ports, continuations, job, store, request, resolution, handler)).state } };
  }
  const going = goingOn(handler);
  if (going === undefined) {
    // The classic route: the job back at the stop the request saved (no state event), and the native
    // command handed to the dispatch, which runs it pinned and then carries the continuation out.
    const current = await ports.store.job(job.workspace, job.ticket);
    const saved = journal === undefined ? undefined : await savedEffect(journal, 'job_write', 'restore_stop');
    // At the hold: restored; a restore recorded and not proved (a cut after its write): proved by its tag, or made again.
    if ((current.state === 'needs_human' && current.error?.code === DECISION_REQUESTED) || saved?.entry.done === false) {
      const restored: Job = { ...current, error: { code: request.stop_code, message: staged?.original_stop.message ?? decisionMessage(current) } };
      // A native command that refused put the hold back (classicRouteEnded): the restore, done before, is made again.
      await (saved?.entry.done === true ? ports.store.jobs.write(restored) : journaledJobWrite(ports.store.jobs, 'restore_stop', restored));
    }
    return { result, classic: { key, kind: CLASSIC_ROUTES[handler]!.kind } };
  }
  // A settlement in one ledger write (replayed as applied once written; in a journal, the saved
  // ledger), then the job goes on as the user's settle command would; a rerun goes on with the ledger
  // as it is.
  let ledger = await ports.store.jobs.readLedger(job.workspace, job.ticket);
  if (handler === 'settle_findings') {
    const note = `Settled by workflow decision ${resolution.id}.`;
    let changed: string[] = [];
    const written = await journaledLedger(ports.store.jobs, job, 'settle', () => {
      const outcome = settleItems(ledger, resolution.payload as SettleItem[], note, resolution.at);
      if (typeof outcome === 'string') {
        throw refused(outcome);
      }
      changed = outcome.changed;
      return { ledger: outcome.changed.length > 0 ? outcome.ledger : ledger };
    });
    ledger = written.ledger;
    // A replay's settled entries: the resolution's own, settled at its time in the saved ledger.
    const ids = journal !== undefined && changed.length === 0
      ? (resolution.payload as SettleItem[]).map((item) => item.id).filter((id) => ledger.find((entry) => entry.id === id)?.settled?.at === resolution.at) : changed;
    for (const id of ids) {
      await recordSettle(ports.store.jobs, job.workspace, job.ticket, job.iteration, ledger, id);
    }
  }
  await goOn(ports, continuations, job, store, ledger, going, causeCode(request.cause), resolution.id);
  // Carried out once published (a replay finds the job gone on and only marks it).
  await finish(ports, job, store, key, staged, request.id);
  return { result: { ...result, state: (await ports.store.jobs.read(job.workspace, job.ticket))?.state ?? job.state } };
}

// A classic-route continuation once its native command ended (the dispatch's; only under the lock).
// key given: it ran, so it and its request are carried out (a consumption from before continuations
// were kept has none to mark; a journaled one is finalized once every effect has its proof). key
// absent: it refused; a job still at the stop the request saved, on a run its handler did not pin,
// goes back to decision_requested (no state event), so the consumed answer can be repeated; a pinned
// run is the classic engine's, at its native stop.
export async function classicRouteEnded(ports: WorkflowPorts, given: Job, requestId: string, key?: string): Promise<void> {
  const job = (await ports.store.jobs.read(given.workspace, given.ticket)) ?? given;
  const { store, checkpoint } = await validateRecovery(ports, job);
  const entry = checkpoint?.decision_requests?.[requestId];
  if (key !== undefined) {
    await finish(ports, job, store, key, checkpoint?.continuations?.[key], requestId);
    return;
  }
  if (entry !== undefined && checkpoint!.superseded === undefined && job.workflow_superseded === undefined && job.state === 'needs_human' && job.error?.code === entry.request.stop_code) {
    await ports.store.jobs.write({ ...job, error: { code: DECISION_REQUESTED, message: decisionMessage(job, entry.request) } });
  }
}

// The job going on after a settlement or for the round again: a declared command's decision
// (staged with the consumption under decision:<resolution ID>, applied and published once), else
// the classic going on (TurnsPart.goOn) with the run's pin. Only once: a job no longer at its
// decision stop (nor at the stop's own code, restored by a going on that was cut off) went on
// already.
async function goOn(ports: WorkflowPorts, continuations: DecisionContinuations, job: Job, store: Store, ledger: LedgerEntry[], kind: 'settle' | 'review', code: string, resolutionId: string): Promise<void> {
  const current = await ports.store.job(job.workspace, job.ticket);
  if (current.state !== 'needs_human' || (current.error?.code !== DECISION_REQUESTED && current.error?.code !== code)) {
    return;
  }
  const restored: Job = { ...current, error: { code, message: decisionMessage(current) } };
  await journaledJobWrite(ports.store.jobs, 'restore_stop', restored);
  const { snapshot, checkpoint } = await validateRecovery(ports, restored);
  const id = `decision:${resolutionId}`;
  const { pending, last } = checkpoint!.decisions;
  let decision = pending?.id === id ? pending.decision : last?.id === id ? last.decision : undefined;
  const evaluated = decision === undefined ? evaluateCommand(snapshot.payload.workflow, positionOf(checkpoint!), kind, contextOf(checkpoint!, Date.now(), budgetOf(snapshot))) : undefined;
  if (evaluated?.kind === 'decision') {
    decision = evaluated.decision;
    await store.stageDecision(id, decision);
  }
  if (decision !== undefined) {
    await store.applyDecision(id);
    await continuations.publish(restored, snapshot.payload.workflow, id, decision);
  } else {
    // Every miss of the workflow (evaluateCommand's fallback) is the classic going on, pinned.
    await continuations.goOn(await pinClassic(ports, restored, 'command'), ledger);
  }
}

// An arbiter's classic-route answer as the live arbiter carries it (WorkflowDispatch's #carryOut): the
// command's declared edge (WorkflowRecovery.command, its checks), the native handler that edge's
// continuation's adapter (replay), never pinned; a command the workflow routes by no edge is refused.
export function arbiterRoute(command: (job: Job, request: { kind: 'accept' | 'simplify' | 'retry' }, kind: CommandKind) => Promise<CommandRoute>, replay: ReplayContinuation): NonNullable<ReplayAdapters['replayClassic']> {
  return async (job, _key, kind) => {
    const routed = await command(job, { kind }, kind);
    if (routed.kind === 'fallback') {
      throw refused('The workflow declares no edge for the arbiter\'s answer at this stop: it is left to the user.');
    }
    return routed.kind === 'decided' ? routed.result : replay(job, routed.key, { kind });
  };
}

// Whether a consumed continuation of handler, its job still held at the stop request answers, is
// refused by the frozen budget (its budget stop then published at the stop); a Stop never is.
async function refusedPastBudget(ports: WorkflowPorts, job: Job, request: WorkflowDecisionRequestV1, handler: string | undefined): Promise<boolean> {
  const held = job.state === 'needs_human' && (job.error?.code === request.stop_code || job.error?.code === DECISION_REQUESTED);
  if (!held || handler === undefined || handler === 'stop') {
    return false;
  }
  const { snapshot, checkpoint } = await validateRecovery(ports, job);
  return refuseWorkPastBudget(ports, job, snapshot, checkpoint, handler).then(() => false, (error: unknown) => {
    if (error instanceof FactoryError && error.code === 'invalid_state') {
      return true;
    }
    throw error;
  });
}

// The pickup's resumption of the consumed decisions whose journaled continuation a cut left, nothing
// answered again, on a run pinned to classic or an aborted job too: a stop or workflow route carried on
// from its saved resolution (one whose effects all have their proof only finalized); a classic route
// held at the stop it restored (or at the hold) has its native command run again pinned in its journal
// (replayClassic, outside the lock), the arbiter's answer (and any Retry of an opted-in e2e step's
// e2e_unavailable request: workflowRetryRequest) through the workflow's own command edge as the live
// dispatch carries it (arbiterRoute: never pinned, its gates and floor holding delivery), then
// is finalized, or put back at the hold when the command refuses (an arbiter's the workflow routes by no
// edge among them); one the job has left is finalized. A failure is logged and leaves it, guarded, for
// the next pickup. In the runner; takes the operation lock for each step that changes the job.
export async function resumeDecisions(ports: WorkflowPorts, continuations: DecisionContinuations, job: Job, checkpoint: WorkflowCheckpointV1, replayClassic?: ReplayAdapters['replayClassic'],
  arbiterRoute?: ReplayAdapters['replayClassic']): Promise<void> {
  for (const entry of Object.values(checkpoint.decision_requests ?? {})) {
    const resolution = entry.consumed === null || entry.continued ? undefined : entry.resolutions.find((each) => each.id === entry.consumed);
    const key = `decision:${resolution?.id}`;
    const record = resolution === undefined ? undefined : checkpoint.continuations?.[key];
    if (resolution === undefined || record?.intent === undefined) {
      continue;
    }
    const read = async (): Promise<Job> => (await ports.store.jobs.read(job.workspace, job.ticket)) ?? job;
    const carry = (): Promise<Resolved> => ports.locks.locked(async () => {
      const current = await read();
      return continueWith(ports, continuations, current, (await validateRecovery(ports, current)).store, entry.request, resolution, { request_id: entry.request.id, resolution_id: resolution.id, state: current.state });
    });
    try {
      // A continuation that dispatches work, its job still at the stop it answers, past the frozen budget:
      // not carried out; the budget stop published there instead (refuseWorkPastBudget), and it is left.
      if (await ports.locks.locked(async () => refusedPastBudget(ports, await read(), entry.request, handlerOf(entry.request, resolution.action)))) {
        continue;
      }
      // A native command's route (Accept, Skip, Simplify, Retry); any other (a settlement or a rerun going on classic, a stop) is carried on here.
      if (CLASSIC_ROUTES[handlerOf(entry.request, resolution.action) ?? ''] === undefined) {
        await carry();
        continue;
      }
      const current = await read();
      const held = current.state === 'needs_human' && (current.error?.code === entry.request.stop_code || current.error?.code === DECISION_REQUESTED);
      // The arbiter's answer, and a Retry of an opted-in e2e step's e2e_unavailable request (workflowRetryRequest), through the workflow's own edge; any other pinned.
      const workflowRoute = resolution.actor === 'arbiter' || (handlerOf(entry.request, resolution.action) === 'retry' && (await workflowRetryRequest(ports, current, entry.request)));
      const route = workflowRoute ? arbiterRoute : replayClassic;
      if (held && route !== undefined) {
        // The stop restored (its journaled write), then the native command as the dispatch runs it
        // (the arbiter's through the workflow's edge, the decision counted as carried out meanwhile).
        const classic = (await carry()).classic;
        if (classic === undefined) {
          continue;
        }
        carryingDecisions.add(key);
        await route(await read(), key, classic.kind).catch(async (error: unknown) => {
          await ports.locks.locked(async () => classicRouteEnded(ports, await read(), entry.request.id));
          throw error;
        }).finally(() => carryingDecisions.delete(key));
      }
      if (held && route === undefined) {
        continue;
      }
      await ports.locks.locked(async () => classicRouteEnded(ports, await read(), entry.request.id, key));
    } catch (error) {
      console.error(error);
    }
  }
}
