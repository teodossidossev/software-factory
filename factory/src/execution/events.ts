// Builds test and e2e completion events for the job stream.
import { type E2eEvent } from '../e2e-command.js';
import { type EventRecord, now } from '../jobs.js';
import { EVENT_TAIL_BYTES, EVENT_TAIL_LINES, lastLines, type TestsRecord } from '../test-command.js';

// Reviewer names used in the running-review map.
export const TESTS_RUNNER = 'tests';
export const E2E_RUNNER = 'e2e';

function eventTail(record: TestsRecord): { tail: string; tail_truncated?: true } {
  const tail = lastLines(record.output, EVENT_TAIL_LINES, EVENT_TAIL_BYTES);
  const truncated = record.output_truncated || tail !== record.output.replace(/\n+$/u, '');
  return { tail, ...(truncated ? { tail_truncated: true as const } : {}) };
}

// Use the same run ID as tests_started if a start event was written.
export function testsEvent(iteration: number, run: string, record: TestsRecord): EventRecord {
  return {
    ts: now(), iteration, type: 'tests', run, command: record.command, outcome: record.outcome, exit_code: record.exit_code, timed_out: record.timed_out,
    duration_ms: record.duration_ms, ...(record.reason !== undefined ? { reason: record.reason } : {}), ...(record.github !== undefined ? { github: record.github } : {}), ...eventTail(record),
  };
}

// Use the same run ID as e2e_started if a start event was written.
// The failure count measures named specs. An unavailable run can have a count of zero.
export function e2eEvent(iteration: number, run: string, record: TestsRecord & { failed_tests?: readonly string[] }): { ts: string; iteration: number } & Extract<E2eEvent, { type: 'e2e' }> {
  return {
    ts: now(), iteration, type: 'e2e', run, command: record.command, outcome: record.outcome, exit_code: record.exit_code, timed_out: record.timed_out,
    duration_ms: record.duration_ms, ...(record.reason !== undefined ? { reason: record.reason } : {}), failed_tests: record.failed_tests?.length ?? 0, ...eventTail(record),
  };
}
