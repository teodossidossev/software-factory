// test-entries.js, a dashboard script (DASHBOARD_SCRIPTS in src/dashboard.ts) right after
// job-screens.js, built from web/test-entries.ts into dist/web/: the Stream's entries of the runs of the
// workspace's test command and of its e2e command: how a run ended, where it ran when that was GitHub,
// the command and the output. A classic script, loaded in order with defer, sharing the page's globals
// with the others. This file has no import or export on purpose: the compiler keeps it a script, so its
// top-level names stay the page's globals.
'use strict';

// The result of a run's entry, undefined while it runs; a tests_result shown on its own is its own.
const testsRes = (entry: TestsEntry | TestsResultEntry): TestsResultEntry | undefined => (entry.t === 'tests_result' ? entry : entry.res);

// The run on GitHub an entry is about, undefined for a run on the factory machine: its result's, else its
// start's (a stop can end such a run without it).
const testsGithub = (entry: TestsEntry | TestsResultEntry): TestsResultEntry['github'] => testsRes(entry)?.github ?? entry.github;

// A run's duration: "12 s" under a minute, else as dur, or in minutes only (minutes: "75 min", as an
// e2e run's limit is given).
const testsDur = (ms: unknown, minutes: boolean): string | null => (typeof ms !== 'number' ? null
  : ms < 60000 ? `${Math.max(0, Math.round(ms / 1000))} s` : minutes ? `${Math.round(ms / 60000)} min` : dur(ms));

// Whether an accepted e2e run is one that could not run: the last result of its iteration's e2e runs
// before the Accept says so. The Accept's own entry has the run's reason, but not its outcome, and a
// failed run can have a reason too. False when the page has no such result.
function acceptedUnrun(accept: TestsResultEntry): boolean {
  const lineOf = (res: TestsResultEntry): number => Number.parseInt(res.k, 10);
  const before = shownEntries().map((entry) => (entry.t === 'tests' ? entry.res : entry.t === 'tests_result' ? entry : null))
    .filter((res): res is TestsResultEntry => res !== null && res !== undefined && res.check === accept.check && res.it === accept.it
      && res.outcome !== 'accepted_failing' && lineOf(res) < lineOf(accept));
  // In the order they ended: a run stands in the Stream where it started.
  return before.sort((a, b) => lineOf(a) - lineOf(b)).at(-1)?.outcome === 'unavailable';
}

// The words of a run on GitHub: its first line, and what the second one says before the link (detail,
// '' when the first line says it all).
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
      // In the first three nothing is broken: the tests go on.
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

// The line of a run of the workspace's test command, or of its e2e command (check: 'e2e'): running,
// or how it ended (a failed e2e run with its reason, when it has one, in place of its exit or timeout,
// and with how many failing specs it named), or the user's Accept of it.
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

// The second line of a run on GitHub: its details and the link to it, only to an address on github.com;
// null for a run on the factory machine, and when there is neither.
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

// What stands under a run's first line: where it ran, when that was GitHub, and the command.
function testsUnder(entry: TestsEntry | TestsResultEntry): HTMLElement[] {
  const where = testsWhere(entry);
  return [...(where === null ? [] : [where]), el('div', 'mono fs12', String(entry.command ?? ''))];
}

// The body of a test or e2e run's entry: its line, what stands under it, and the output's last lines
// behind the toggle (collapsed).
function testsBody(entry: TestsEntry | TestsResultEntry, open: boolean): HTMLElement[] {
  const res = testsRes(entry);
  const tail = typeof res?.tail === 'string' ? res.tail : '';
  const words = testsLine(entry);
  const line = tail === '' ? el('div', 'line', words) : button('line', words, { toggle: entry.k });
  const nodes = [line, ...testsUnder(entry)];
  if (open && tail !== '') {
    const more = el('div', 'more');
    // A tail is there only with res.
    more.append(el('span', 'lbl', res?.tail_truncated === true ? 'Output, its last lines' : 'Output'), el('pre', '', tail));
    nodes.push(more);
  }
  return nodes;
}

// The command of the open job's last run of the test command (no e2e run's), as inline code, for the
// Accept confirmation.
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
