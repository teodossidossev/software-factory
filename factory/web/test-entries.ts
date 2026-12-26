// test-entries.js, test and E2E entries for the job Stream.
'use strict';

const testsRes = (entry: TestsEntry | TestsResultEntry): TestsResultEntry | undefined => (entry.t === 'tests_result' ? entry : entry.res);

// A stop can end a GitHub run without repeating the GitHub metadata from its start.
const testsGithub = (entry: TestsEntry | TestsResultEntry): TestsResultEntry['github'] => testsRes(entry)?.github ?? entry.github;

// Long E2E timeouts use whole minutes, the unit of their limit.
const testsDur = (ms: unknown, minutes: boolean): string | null => (typeof ms !== 'number' ? null
  : ms < 60000 ? `${Math.max(0, Math.round(ms / 1000))} s` : minutes ? `${Math.round(ms / 60000)} min` : dur(ms));

// An Accept may carry a reason for either a failed or an unavailable run.
// Use the last run result before the Accept for the same iteration and check.
// Return false if the Stream lacks that result.
function acceptedUnrun(accept: TestsResultEntry): boolean {
  const lineOf = (res: TestsResultEntry): number => Number.parseInt(res.k, 10);
  const before = shownEntries().map((entry) => (entry.t === 'tests' ? entry.res : entry.t === 'tests_result' ? entry : null))
    .filter((res): res is TestsResultEntry => res !== null && res !== undefined && res.check === accept.check && res.it === accept.it
      && res.outcome !== 'accepted_failing' && lineOf(res) < lineOf(accept));
  // Joined runs appear where they started. Sort by result line to recover the finish order.
  return before.sort((a, b) => lineOf(a) - lineOf(b)).at(-1)?.outcome === 'unavailable';
}

function githubWords(res: TestsResultEntry | undefined, github: NonNullable<TestsResultEntry['github']>): { line: string; detail: string } {
  if (res === undefined) {
    return { line: 'Tests running on GitHub', detail: '' };
  }
  const time = testsDur(res.ms, false);
  const after = time === null ? '' : ` after ${time}`;
  const failed = github.failed === undefined ? '' : `Failed: ${github.failed}`;
  const reason = res.reason ?? '';
  switch (res.outcome) {
    case 'passed':
      return { line: `Tests passed on GitHub${after}`, detail: '' };
    case 'failed':
      return { line: `Tests failed on GitHub${after}`, detail: failed };
    case 'accepted_failing':
      return { line: 'Tests accepted by you without passing', detail: failed === '' ? reason : failed };
    case 'unavailable':
      if (github.no_result !== undefined) {
        return { line: 'GitHub gave no result, so the tests run on the factory machine now', detail: `${github.no_result.charAt(0).toUpperCase()}${github.no_result.slice(1)}` };
      }
      if (github.replaced === true) {
        return { line: 'A newer run on GitHub replaced this one', detail: '' };
      }
      if (github.moved !== undefined) {
        return { line: `Tests passed on GitHub, but ${github.moved} moved on, so they run again`, detail: '' };
      }
      return { line: 'The run on GitHub does not count', detail: reason };
    default:
      return { line: `Tests ended on GitHub (${String(res.outcome ?? '')})`, detail: '' };
  }
}

function testsLine(entry: TestsEntry | TestsResultEntry): string {
  const res = testsRes(entry);
  const github = testsGithub(entry);
  if (github !== undefined) {
    return githubWords(res, github).line;
  }
  const e2e = entry.check === 'e2e';
  const what = e2e ? 'E2E specs' : 'Tests';
  if (res === undefined) {
    return `${what} running`;
  }
  const reason = typeof res.reason === 'string' ? res.reason : null;
  const failure = e2e ? reason : null;
  const time = testsDur(res.ms, e2e && res.timed_out === true);
  const after = time === null ? '' : ` after ${time}`;
  const ending = failure ?? (res.timed_out === true ? 'timed out' : `exit ${res.exit_code ?? '?'}`);
  const failing = typeof res.failing === 'number' && res.failing > 0 ? `, ${counted(res.failing, 'failing spec')} listed` : '';
  switch (res.outcome) {
    case 'passed':
      return `${what} passed${after}`;
    case 'failed':
      return `${what} ${res.timed_out === true && failure === null ? 'timed out' : `failed (${ending})`}${after}${failing}`;
    case 'unavailable':
      return `${what} could not run (${reason ?? 'unknown reason'})`;
    case 'accepted_failing':
      return reason !== null && (!e2e || acceptedUnrun(res)) ? `${what} accepted by you without running (${reason})` : `${what} accepted by you without passing (${ending})`;
    default:
      return `${what} ended (${String(res.outcome ?? '')})`;
  }
}

// Only link to HTTPS runs on github.com.
function testsWhere(entry: TestsEntry | TestsResultEntry): HTMLElement | null {
  const github = testsGithub(entry);
  if (github === undefined) {
    return null;
  }
  const { detail } = githubWords(testsRes(entry), github);
  const parts: Array<Node | string> = detail === '' ? [] : [detail];
  if (/^https:\/\/github\.com\/\S+$/.test(github.url)) {
    parts.push(...(detail === '' ? [] : [' · ']), tabLink('', 'Open the run on GitHub ↗', github.url));
  }
  if (parts.length === 0) {
    return null;
  }
  const line = el('div', 'muted fs12 run-place');
  line.append(...parts);
  return line;
}

function testsUnder(entry: TestsEntry | TestsResultEntry): HTMLElement[] {
  const where = testsWhere(entry);
  return [...(where === null ? [] : [where]), el('div', 'mono fs12', String(entry.command ?? ''))];
}

function testsBody(entry: TestsEntry | TestsResultEntry, open: boolean): HTMLElement[] {
  const res = testsRes(entry);
  const tail = typeof res?.tail === 'string' ? res.tail : '';
  const words = testsLine(entry);
  const line = tail === '' ? el('div', 'line', words) : button('line', words, { toggle: entry.k });
  const nodes = [line, ...testsUnder(entry)];
  if (open && tail !== '') {
    const more = el('div', 'more');
    more.append(el('span', 'lbl', res?.tail_truncated === true ? 'Output, its last lines' : 'Output'), el('pre', '', tail));
    nodes.push(more);
  }
  return nodes;
}

// The Accept confirmation names the regular test command even if an E2E run came later.
function testsCommand(key: string): string {
  if (key === state.key) {
    for (let index = state.entries.length - 1; index >= 0; index -= 1) {
      const entry = shownEntries()[index];
      if ((entry?.t === 'tests' || entry?.t === 'tests_result') && entry.check === undefined && typeof entry.command === 'string' && entry.command !== '') {
        return `\`${entry.command}\``;
      }
    }
  }
  return "the workspace's test command";
}
