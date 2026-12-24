// A fault injected into an sf process (sf serve, its runners, sf run) for the continuation replay
// tests: loaded with node --import (NODE_OPTIONS), it patches one writer of the real code so that its
// first matching call fails, once across every process of the test (the marker file; more with
// SF_TEST_FAULT_TIMES): SF_TEST_FAULT=<writer>:<match>, SF_TEST_FAULT_MARK=<marker path>.
//
// The default mode throws before the write. Writers: event (JobStore's appendEvent, by the event's
// type), state (appendEvent of a state change, by <from>><to>, after job.json was written), history
// (TicketHistory's appendLine, by its kind, a continuation's record only), write (JobStore's write of
// job.json, by the job's state), mark (WorkflowCheckpointStore's markContinuation and
// finalizeContinuation, by the key's command kind), complete (WorkflowCheckpointStore's
// completeAttempt, by the attempt's step), link (node:fs's promises.link publishing an
// Implementer turn's result, implementer.result-<id>.json, in the job folder of the ticket given).
//
// SF_TEST_FAULT_MODE=kill: the process kills itself with SIGKILL right after the matching write
// completed (a runner cut between two writes). Writers: sidecar (a journal's saved input, by its
// kind: killed as its effect is about to be recorded, the sidecar written), intent (stageContinuation,
// by the key's command kind, or consumeDecisionResolution: decision), apply (applyDecision, by the
// key's command kind or decision), attempt (beginAttempt), join (beginJoin), record
// (recordContinuationEffect, by its kind), effect (markContinuationEffect, by its kind), final
// (finalizeContinuation), ledger (writeLedger), override (writeGateOverride), simplify
// (writeSimplify), tests (writeTests, by its kind), fixledger (writeFixLedger), fixbody (writeFix),
// task (the Task file: killed as its fix_added is about to be appended, the Task written), write
// (job.json, by its state), supersede (the checkpoint's pin to classic, by its kind), launched (a
// prompt record keyed with a continuation's launch), prompt (a Say's marked prompt record: the cut
// between prompt and response), guard (a Guard Fix's entry into its step, after each part: closed, the
// first interruption that leaves no attempt active, whoever made it; facts, killed as the entry's decision is about to be
// staged; staged and applied, that decision; begun, the first attempt after it), review (the way back from the commit
// to the review of a change no reviewer has seen: staged, applied and begun as guard's), begun (beginAttempt of the step
// given), session (an
// Implementer turn's session: prompted, the turn's prompt record, its session not started; logged, the
// start's record in events.jsonl, which has no type, while a reviewer's has one; saved, the write that
// gives it to job.json, its scratch's reference not written yet), event, state and history as above. attempt, join, ledger, fixledger and fixbody match only inside an open journal (the
// run's own steps, reviews and Fixes write them too). A sequence
// (SF_TEST_FAULT=<writer>:<match>,<writer>:<match>) kills at each cut once, in that order: a recovery
// cut again. SF_TEST_FAULT_SKIP=<n>: the first n matching calls of the first cut pass (a later Say's
// prompt).
//
// SF_TEST_FAULT_MODE=probe: sf serve's first checkpoint read once it started a runner fails, and every
// other process (that runner) starts 3 s late.
//
// The default mode's unread:<branch>: the checkpoint's first read after that branch choice was saved
// fails. SF_TEST_FAULT_REFUSE=clean, beside any mode: the guarded Clean refused once.
import { appendFileSync, existsSync, promises as fsPromises, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname } from 'node:path';
import { journalScope } from '../../src/execution/continuation-journal.js';
import { BUILTIN_CAPABILITIES } from '../../src/execution/workflow-builtin-guards.js';
import { FactoryError } from '../../src/errors.js';
import { JobStore } from '../../src/jobs.js';
import { Runners } from '../../src/runner.js';
import { TicketHistory } from '../../src/ticket-history.js';
import { WorkflowCheckpointStore } from '../../src/workflow-checkpoint.js';

const spec = process.env.SF_TEST_FAULT;
const mark = process.env.SF_TEST_FAULT_MARK;
const times = Number(process.env.SF_TEST_FAULT_TIMES ?? '1');
const kill = process.env.SF_TEST_FAULT_MODE === 'kill';
const skip = Number(process.env.SF_TEST_FAULT_SKIP ?? '0');

// Whether the fault fires now: the first matching calls across the test's processes
// (SF_TEST_FAULT_TIMES of them, one by default) after the SF_TEST_FAULT_SKIP first, one line of the
// marker file each (a skipped one: a line starting with "skip"). A cut of a sequence (order) fires
// only as the sequence's order-th, the ones before it fired.
function fires(matches: boolean, order?: number): boolean {
  const lines = mark !== undefined && existsSync(mark) ? readFileSync(mark, 'utf8').split('\n').filter((line) => line !== '') : [];
  const skipped = lines.filter((line) => line.startsWith('skip')).length;
  if (matches && mark !== undefined && skipped < skip && (order ?? 0) === 0) {
    appendFileSync(mark, `skip ${process.pid}\n`);
    return false;
  }
  if (matches && mark !== undefined && (order === undefined ? lines.length - skipped < times : lines.length - skipped === order)) {
    appendFileSync(mark, `${process.pid}\n`);
    return true;
  }
  return false;
}

// Throws the injected fault on the first matching calls.
function fault(matches: boolean): void {
  if (fires(matches)) {
    throw new Error('injected fault');
  }
}

// Kills this process at once, as a crash would, when the fault fires.
function cut(matches: boolean, order?: number): void {
  if (fires(matches, order)) {
    process.kill(process.pid, 'SIGKILL');
  }
}

// The place in the sequence of the cut being installed (undefined: a single cut).
let installing: number | undefined;

// Patches a method of a prototype: matches decides on its arguments (and, after the call, its result)
// whether the fault fires; before: the kill comes before the call (its previous write done), else after it.
function patch<T extends object>(proto: T, method: keyof T & string, matches: (args: any[], result?: any) => boolean, before = false): void {
  const original = proto[method] as unknown as (...args: any[]) => Promise<unknown>;
  const order = installing;
  (proto as Record<string, unknown>)[method] = async function (this: unknown, ...args: any[]) {
    if (before) {
      cut(matches(args), order);
    }
    const result = await original.apply(this, args);
    if (!before) {
      cut(matches(args, result), order);
    }
    return result;
  };
}

// Whether the write is made inside a journaled continuation's run.
const journaled = (): boolean => journalScope.getStore()?.open === true;
const commandOf = (key: unknown): string | undefined => (typeof key !== 'string' ? undefined : key.startsWith('decision:') ? 'decision' : key.split(':')[1]);

// A sequence of kill cuts (writer:match,writer:match): each fires once, in that order, the next one
// in the restarted runner's replay (a recovery cut again).
const cuts = kill && spec !== undefined && mark !== undefined ? spec.split(',') : [];
for (const [index, each] of cuts.entries()) {
  installing = cuts.length > 1 ? index : undefined;
  install(each);
}

// The patches of one kill cut.
function install(each: string): void {
  const [writer, match] = each.split(':') as [string, string | undefined];
  const store = WorkflowCheckpointStore.prototype;
  const jobs = JobStore.prototype;
  switch (writer) {
    case 'sidecar':
      patch(store, 'recordContinuationEffect', (args) => args[1]?.kind === match, true);
      break;
    case 'intent':
      patch(store, 'stageContinuation', (args) => commandOf(args[0]) === match);
      patch(store, 'consumeDecisionResolution', () => match === 'decision');
      break;
    case 'apply':
      patch(store, 'applyDecision', (args) => commandOf(args[0]) === match);
      break;
    case 'attempt':
      patch(store, 'beginAttempt', journaled);
      break;
    case 'join':
      patch(store, 'beginJoin', journaled);
      break;
    case 'record':
      patch(store, 'recordContinuationEffect', (args) => args[1]?.kind === match);
      break;
    case 'effect':
      patch(store, 'markContinuationEffect', (args) => args[1] === match);
      break;
    case 'final':
      patch(store, 'finalizeContinuation', () => true);
      break;
    case 'ledger':
      patch(jobs, 'writeLedger', journaled);
      break;
    case 'override':
      patch(jobs, 'writeGateOverride', () => true);
      break;
    case 'simplify':
      patch(jobs, 'writeSimplify', (args) => typeof args[3]?.skipped_at === 'string');
      break;
    case 'tests':
      patch(jobs, 'writeTests', (args) => (args[4] ?? 'tests') === match && args[3]?.outcome === 'accepted_failing');
      break;
    case 'fixledger':
      patch(jobs, 'writeFixLedger', journaled);
      break;
    case 'fixbody':
      patch(jobs, 'writeFix', journaled);
      break;
    case 'task':
      patch(TicketHistory.prototype, 'appendLine', (args) => args[2]?.kind === 'fix_added' && args[2]?.continuation !== undefined, true);
      break;
    case 'write':
      patch(jobs, 'write', (args) => args[0]?.state === match);
      break;
    case 'supersede':
      patch(store, 'supersede', (args) => args[0] === match);
      break;
    case 'guard':
    case 'review': {
      const own = (id: unknown): boolean => String(id).startsWith(writer === 'guard' ? 'guard-fix:' : 'unreviewed-review:');
      switch (match) {
        case 'closed':
          patch(store, 'interruptAttempt', (_args, left) => !Object.values(left.attempts).some((attempt) => (attempt as { disposition: string }).disposition === 'active'));
          break;
        case 'facts':
          patch(store, 'stageDecision', (args) => own(args[0]), true);
          break;
        case 'staged':
          patch(store, 'stageDecision', (args) => own(args[0]));
          break;
        case 'applied':
          patch(store, 'applyDecision', (args) => own(args[0]));
          break;
        case 'begun':
          patch(store, 'beginAttempt', (_args, begun) => own(begun.decisions.last?.id));
          break;
      }
      break;
    }
    case 'begun':
      patch(store, 'beginAttempt', (_args, begun) => begun.position.stepId === match);
      break;
    case 'launched':
      patch(jobs, 'appendEvent', (args) => typeof args[2]?.prompt === 'string' && typeof args[2]?.launch === 'string');
      break;
    case 'session': {
      // The session whose start was logged last, until job.json has it.
      let begun: string | undefined;
      patch(jobs, 'appendEvent', ([, , event]) => {
        if (event.type !== undefined || event.message?.type !== 'system' || event.message.subtype !== 'init') {
          return match === 'prompted' && event.type === undefined && typeof event.prompt === 'string';
        }
        begun = event.message.session_id;
        return match === 'logged';
      });
      patch(jobs, 'write', ([job]) => {
        const saved = begun !== undefined && job.session_id === begun;
        begun = saved ? undefined : begun;
        return saved && match === 'saved';
      });
      break;
    }
    case 'event':
      patch(jobs, 'appendEvent', (args) => args[2]?.type === match);
      break;
    case 'prompt':
      patch(jobs, 'appendEvent', (args) => typeof args[2]?.prompt === 'string' && typeof args[2]?.say === 'string');
      break;
    case 'state':
      patch(jobs, 'appendEvent', (args) => args[2]?.state !== undefined && `${String(args[2].state.from)}>${String(args[2].state.to)}` === match);
      break;
    case 'history':
      patch(TicketHistory.prototype, 'appendLine', (args) => args[2]?.kind === match && args[2]?.continuation !== undefined);
      break;
  }
}

const probe = process.env.SF_TEST_FAULT_MODE === 'probe';
if (probe && mark !== undefined && process.argv.includes('serve')) {
  let started = false;
  const ensure = Runners.prototype.ensure;
  Runners.prototype.ensure = async function (this: Runners, ...args: Parameters<Runners['ensure']>) {
    const fresh = await ensure.apply(this, args);
    started ||= fresh;
    return fresh;
  };
  const load = WorkflowCheckpointStore.prototype.load;
  WorkflowCheckpointStore.prototype.load = async function (this: WorkflowCheckpointStore) {
    if (started && fires(true)) {
      throw new FactoryError('checkpoint_unreadable', 'injected fault');
    }
    return load.apply(this);
  };
} else if (probe) {
  await new Promise((resolve) => setTimeout(resolve, 3_000));
}

// SF_TEST_FAULT_REFUSE=clean: the guarded Clean refused once across the test's processes, for a
// capability it lacks (runGuardedBuiltin's own check of what the handler needs).
if (process.env.SF_TEST_FAULT_REFUSE === 'clean' && mark !== undefined) {
  Object.defineProperty(BUILTIN_CAPABILITIES.clean, 'every', { value: () => {
    if (existsSync(`${mark}.refused`)) {
      return true;
    }
    appendFileSync(`${mark}.refused`, `${process.pid}\n`);
    return false;
  } });
}

if (!kill && !probe && spec !== undefined && mark !== undefined) {
  const [writer, match] = spec.split(':');
  if (writer === 'unread') {
    // The checkpoint's first read after a continuation's prepare branch (the guard's scan) was saved.
    let scanned = false;
    const markContinuationEffect = WorkflowCheckpointStore.prototype.markContinuationEffect;
    WorkflowCheckpointStore.prototype.markContinuationEffect = async function (this: WorkflowCheckpointStore, ...args: Parameters<WorkflowCheckpointStore['markContinuationEffect']>) {
      const marked = await markContinuationEffect.apply(this, args);
      scanned ||= args[1] === 'branch' && args[2] === match;
      return marked;
    };
    const load = WorkflowCheckpointStore.prototype.load;
    WorkflowCheckpointStore.prototype.load = async function (this: WorkflowCheckpointStore) {
      if (scanned) {
        scanned = false;
        if (fires(true)) {
          throw new FactoryError('checkpoint_unreadable', 'injected fault');
        }
      }
      return load.apply(this);
    };
  } else if (writer === 'event') {
    const appendEvent = JobStore.prototype.appendEvent;
    JobStore.prototype.appendEvent = async function (this: JobStore, ...args: Parameters<JobStore['appendEvent']>) {
      fault((args[2] as { type?: unknown }).type === match);
      return appendEvent.apply(this, args);
    };
  } else if (writer === 'state') {
    const appendEvent = JobStore.prototype.appendEvent;
    JobStore.prototype.appendEvent = async function (this: JobStore, ...args: Parameters<JobStore['appendEvent']>) {
      const state = (args[2] as { state?: { from?: unknown; to?: unknown } }).state;
      fault(state !== undefined && `${String(state.from)}>${String(state.to)}` === match);
      return appendEvent.apply(this, args);
    };
  } else if (writer === 'history') {
    const appendLine = TicketHistory.prototype.appendLine;
    TicketHistory.prototype.appendLine = async function (this: TicketHistory, ...args: Parameters<TicketHistory['appendLine']>) {
      // Only a record a continuation writes (it carries the continuation's key).
      fault(args[2].kind === match && args[2].continuation !== undefined);
      return appendLine.apply(this, args);
    };
  } else if (writer === 'write') {
    const write = JobStore.prototype.write;
    JobStore.prototype.write = async function (this: JobStore, ...args: Parameters<JobStore['write']>) {
      fault(args[0].state === match);
      return write.apply(this, args);
    };
  } else if (writer === 'complete') {
    const completeAttempt = WorkflowCheckpointStore.prototype.completeAttempt;
    WorkflowCheckpointStore.prototype.completeAttempt = async function (this: WorkflowCheckpointStore, ...args: Parameters<WorkflowCheckpointStore['completeAttempt']>) {
      fault(args[0].stepId === match);
      return completeAttempt.apply(this, args);
    };
  } else if (writer === 'link') {
    // An Implementer turn's result published in the ticket's job folder (jobs/<workspace>/<match>/):
    // publishOnce's link of its temp file to implementer.result-<id>.json fails, the temp file then removed.
    const link = fsPromises.link;
    fsPromises.link = async function (...args: Parameters<typeof fsPromises.link>) {
      const target = String(args[1]);
      const folder = dirname(target);
      fault(/^implementer\.result-.+\.json$/.test(basename(target)) && basename(folder) === match && basename(dirname(dirname(folder))) === 'jobs');
      return link.apply(this, args);
    };
    syncBuiltinESMExports();
  } else if (writer === 'mark') {
    const markContinuation = WorkflowCheckpointStore.prototype.markContinuation;
    WorkflowCheckpointStore.prototype.markContinuation = async function (this: WorkflowCheckpointStore, ...args: Parameters<WorkflowCheckpointStore['markContinuation']>) {
      fault(args[0].startsWith(`command:${match}:`));
      return markContinuation.apply(this, args);
    };
    // A journaled continuation is carried out by its finalization.
    const finalizeContinuation = WorkflowCheckpointStore.prototype.finalizeContinuation;
    WorkflowCheckpointStore.prototype.finalizeContinuation = async function (this: WorkflowCheckpointStore, ...args: Parameters<WorkflowCheckpointStore['finalizeContinuation']>) {
      fault(args[0].startsWith(`command:${match}:`));
      return finalizeContinuation.apply(this, args);
    };
  }
}
