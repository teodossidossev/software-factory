// The Stream's entries of the runs of a job's test command (TestsEvent, src/test-command.ts) and, by the
// same code, of its e2e command (E2eEvent, src/e2e-command.ts), for src/job-stream.ts. A run on
// GitHub's machines carries github: where it is and, of its result, what the page says of it.

// tests when a run starts, tests_result when it ends or the user accepts it, joined by the client by
// run (the run's start) and check ('e2e' for the e2e command); a tests_result without its tests shows on
// its own. failing: how many failing specs an e2e run named. note: a line in words of its own.
export type TestEntryBody =
  | { t: 'tests'; run: string; command: string; check?: 'e2e'; github?: { url: string } }
  | { t: 'tests_result'; run: string; command: string; outcome: string; exit_code: number | null; timed_out: boolean; ms: number | null; reason: string | null; tail: string; tail_truncated: boolean; check?: 'e2e'; failing?: number | null; github?: GithubResult }
  | { t: 'note'; text: string };
export type TestEntry = { who: 'factory' } & TestEntryBody;

// The result of a run on GitHub. failed: the jobs that failed ("Part 3 and Part 7"). The other three are
// of a run that counts for nothing while the tests go on: no_result, why GitHub gave none (they run on
// this machine now); replaced, a newer run of the same commit counts instead; moved, the branch that
// moved on after a pass (they run again).
interface GithubResult {
  url: string;
  failed?: string;
  no_result?: string;
  replaced?: true;
  moved?: string;
}

// The reasons the test step gives such a run (#goOn, src/execution/test-step.ts), each known by its
// whole text: the first two begin alike.
const NO_RESULT = /^GitHub gave no result: (.+); they run on this machine now$/su;
const REPLACED = 'GitHub gave no result: a newer run of the same commit counts instead';
const MOVED = /^passed on GitHub, but origin\/(.+) moved meanwhile; they run again$/su;

const numberOrNull = (value: unknown): number | null => (typeof value === 'number' ? value : null);

// The run on GitHub an event is about, by its github; undefined for one without the address as a text.
function githubOf(record: Record<string, unknown>): { url: string; failed?: unknown } | undefined {
  const github = record.github as { url?: unknown; failed?: unknown } | null | undefined;
  return typeof github?.url === 'string' ? { url: github.url, failed: github.failed } : undefined;
}

function githubResult({ url, failed }: { url: string; failed?: unknown }, reason: string | null): GithubResult {
  const why = NO_RESULT.exec(reason ?? '')?.[1];
  const branch = MOVED.exec(reason ?? '')?.[1];
  return {
    url, ...(typeof failed === 'string' && failed !== '' ? { failed } : {}), ...(why !== undefined ? { no_result: why } : {}),
    ...(reason === REPLACED ? { replaced: true as const } : {}), ...(branch !== undefined ? { moved: branch } : {}),
  };
}

// The entry of a test event or an e2e event; undefined for every other event, and for a wait with
// another holder than GitHub.
export function testEntry(record: Record<string, unknown>): TestEntry | undefined {
  // An e2e run never runs on GitHub.
  const e2e = record.type === 'e2e_started' || record.type === 'e2e';
  const github = e2e ? undefined : githubOf(record);
  switch (record.type) {
    case 'tests_waiting':
      return record.holder === 'GitHub' ? { t: 'note', who: 'factory', text: 'Waiting for GitHub to start the tests' } : undefined;
    case 'tests_github_skipped':
      return { t: 'note', who: 'factory', text: `The tests run on the factory machine, not on GitHub: ${String(record.reason ?? 'no reason given')}` };
    case 'tests_started':
    case 'e2e_started':
      return {
        t: 'tests', who: 'factory', run: String(record.run ?? ''), command: String(record.command ?? ''), ...(e2e ? { check: 'e2e' as const } : {}),
        ...(github !== undefined ? { github: { url: github.url } } : {}),
      };
    case 'tests':
    case 'e2e': {
      const reason = typeof record.reason === 'string' ? record.reason : null;
      return {
        t: 'tests_result', who: 'factory', run: String(record.run ?? ''), command: String(record.command ?? ''), outcome: String(record.outcome ?? ''),
        exit_code: numberOrNull(record.exit_code), timed_out: record.timed_out === true, ms: numberOrNull(record.duration_ms),
        reason, tail: typeof record.tail === 'string' ? record.tail : '', tail_truncated: record.tail_truncated === true,
        ...(e2e ? { check: 'e2e' as const, failing: numberOrNull(record.failed_tests) } : {}), ...(github !== undefined ? { github: githubResult(github, reason) } : {}),
      };
    }
    default:
      return undefined;
  }
}
