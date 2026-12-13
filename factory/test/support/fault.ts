// A fault injected into an sf process (sf serve, its runners, sf run) for the continuation replay
// tests: loaded with node --import (NODE_OPTIONS), it patches one writer of the real code so that its
// first matching call throws, once across every process of the test (the marker file; more with
// SF_TEST_FAULT_TIMES): SF_TEST_FAULT=<writer>:<match>, SF_TEST_FAULT_MARK=<marker path>. Writers: event (JobStore's
// appendEvent, by the event's type), state (appendEvent of a state change, by <from>><to>, after
// job.json was written), history (TicketHistory's appendLine, by its kind, a continuation's record only), write (JobStore's
// write of job.json, by the job's state), mark (WorkflowCheckpointStore's markContinuation, by the key's
// command kind).
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { JobStore } from '../../src/jobs.js';
import { TicketHistory } from '../../src/ticket-history.js';
import { WorkflowCheckpointStore } from '../../src/workflow-checkpoint.js';

const spec = process.env.SF_TEST_FAULT;
const mark = process.env.SF_TEST_FAULT_MARK;
const times = Number(process.env.SF_TEST_FAULT_TIMES ?? '1');

// Throws the injected fault on the first matching calls across the test's processes
// (SF_TEST_FAULT_TIMES of them, one by default), one line of the marker file each.
function fault(matches: boolean): void {
  if (matches && mark !== undefined && (existsSync(mark) ? readFileSync(mark, 'utf8').split('\n').length - 1 : 0) < times) {
    appendFileSync(mark, `${process.pid}\n`);
    throw new Error('injected fault');
  }
}

if (spec !== undefined && mark !== undefined) {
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
  } else if (writer === 'mark') {
    const markContinuation = WorkflowCheckpointStore.prototype.markContinuation;
    WorkflowCheckpointStore.prototype.markContinuation = async function (this: WorkflowCheckpointStore, ...args: Parameters<WorkflowCheckpointStore['markContinuation']>) {
      fault(args[0].startsWith(`command:${match}:`));
      return markContinuation.apply(this, args);
    };
  }
}
