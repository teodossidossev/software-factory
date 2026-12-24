// What the job lifecycle writes to a job's stream of events: the runs of the workspace's test
// command and e2e command under their reviewer names, and their tests and e2e events.
import { type E2eEvent } from '../e2e-command.js';
import { type EventRecord, now } from '../jobs.js';
import { EVENT_TAIL_BYTES, EVENT_TAIL_LINES, lastLines, type TestsRecord } from '../test-command.js';

// The reviewer name of the run of a workspace's test command among the running reviews.
export const TESTS_RUNNER = 'tests';
// The reviewer name of the run of a workspace's e2e command among the running reviews.
export const E2E_RUNNER = 'e2e';

// The last lines of a record's output for the Stream, and whether they are not all of it.
function eventTail(record: TestsRecord): { tail: string; tail_truncated?: true } {
  const tail = lastLines(record.output, EVENT_TAIL_LINES, EVENT_TAIL_BYTES);
  const truncated = record.output_truncated || tail !== record.output.replace(/\n+$/u, '');
  return { tail, ...(truncated ? { tail_truncated: true as const } : {}) };
}

// The tests event of a record (run: the tests_started event's): its outcome, its run on GitHub, if
// any, and the last lines of its output for the Stream.
export function testsEvent(iteration: number, run: string, record: TestsRecord): EventRecord {
  return {
    ts: now(), iteration, type: 'tests', run, command: record.command, outcome: record.outcome, exit_code: record.exit_code, timed_out: record.timed_out,
    duration_ms: record.duration_ms, ...(record.reason !== undefined ? { reason: record.reason } : {}), ...(record.github !== undefined ? { github: record.github } : {}), ...eventTail(record),
  };
}

// The e2e event of a record (run: the e2e_started event's), as the tests event of a test run, with
// how many failing tests it named (0 for a record without a list).
export function e2eEvent(iteration: number, run: string, record: TestsRecord & { failed_tests?: readonly string[] }): { ts: string; iteration: number } & Extract<E2eEvent, { type: 'e2e' }> {
  return {
    ts: now(), iteration, type: 'e2e', run, command: record.command, outcome: record.outcome, exit_code: record.exit_code, timed_out: record.timed_out,
    duration_ms: record.duration_ms, ...(record.reason !== undefined ? { reason: record.reason } : {}), failed_tests: record.failed_tests?.length ?? 0, ...eventTail(record),
  };
}
