// Convert test and end-to-end events into Stream entries.

// The client joins a result to the last start with the same run and check.
// A result without a matching start displays on its own.
export type TestEntryBody =
  | { t: 'tests'; run: string; command: string; check?: 'e2e'; github?: { url: string } }
  | { t: 'tests_result'; run: string; command: string; outcome: string; exit_code: number | null; timed_out: boolean; ms: number | null; reason: string | null; tail: string; tail_truncated: boolean; check?: 'e2e'; failing?: number | null; github?: GithubResult }
  | { t: 'note'; text: string };
export type TestEntry = { who: 'factory' } & TestEntryBody;

// no_result means local fallback. replaced means a newer GitHub run took over.
// moved names the target branch that invalidated a pass.
interface GithubResult {
  url: string;
  failed?: string;
  no_result?: string;
  replaced?: true;
  moved?: string;
}

// Match the full reasons from the test step. The first two share a prefix.
const NO_RESULT = /^GitHub gave no result: (.+); they run on this machine now$/su;
const REPLACED = 'GitHub gave no result: a newer run of the same commit counts instead';
const MOVED = /^passed on GitHub, but origin\/(.+) moved meanwhile; they run again$/su;

const numberOrNull = (value: unknown): number | null => (typeof value === 'number' ? value : null);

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

export function testEntry(record: Record<string, unknown>): TestEntry | undefined {
  // End-to-end runs are local, so their events never carry GitHub metadata in the Stream.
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
