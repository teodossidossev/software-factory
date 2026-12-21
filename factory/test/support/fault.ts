// A fault injected into an sf process (sf serve, its runners, sf run) for the continuation replay
// tests: loaded with node --import (NODE_OPTIONS), it patches one writer of the real code so that its
// first matching call fails, once across every process of the test (the marker file; more with
// SF_TEST_FAULT_TIMES): SF_TEST_FAULT=<writer>:<match>, SF_TEST_FAULT_MARK=<marker path>.
//
// The default mode throws before the write. Writers: event (JobStore's appendEvent, by the event's
// type), state (appendEvent of a state change, by <from>><to>, after job.json was written), history
// (TicketHistory's appendLine, by its kind, a continuation's record only), write (JobStore's write of
// job.json, by the job's state), mark (WorkflowCheckpointStore's markContinuation and
// finalizeContinuation, by the key's command kind), link (node:fs's promises.link publishing an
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
// (job.json, by its state), prompt (a Say's marked prompt record: the cut between prompt and
// response), event, state and history as above. attempt, join, ledger, fixledger and fixbody match
// only inside an open journal (the run's own steps, reviews and Fixes write them too). A sequence
// (SF_TEST_FAULT=<writer>:<match>,<writer>:<match>) kills at each cut once, in that order: a
// recovery cut again. SF_TEST_FAULT_SKIP=<n>: the first n matching calls of the first cut pass (a
// later Say's prompt).
import { appendFileSync, existsSync, promises as fsPromises, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname } from 'node:path';
import { journalScope } from '../../src/execution/continuation-journal.js';
import { JobStore } from '../../src/jobs.js';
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

// Patches a method of a prototype: matches decides on its arguments whether the fault fires; before:
// the kill comes before the call (its previous write done), else after it.
function patch<T extends object>(proto: T, method: keyof T & string, matches: (args: any[]) => boolean, before = false): void {
  const original = proto[method] as unknown as (...args: any[]) => Promise<unknown>;
  const order = installing;
  (proto as Record<string, unknown>)[method] = async function (this: unknown, ...args: any[]) {
    if (before) {
      cut(matches(args), order);
    }
    const result = await original.apply(this, args);
    if (!before) {
      cut(matches(args), order);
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

if (!kill && spec !== undefined && mark !== undefined) {
  const [writer, match] = spec.split(':');
  if (writer === 'event') {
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
