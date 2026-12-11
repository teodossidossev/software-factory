// review-results.js, a dashboard script (DASHBOARD_SCRIPTS in src/dashboard.ts) right after
// last-review.js, built from web/review-results.ts into dist/web/: the job page's Review results
// section on the Stream screen (#review-results), folded by default: the unified results of the
// review steps' attempts (the detail's review_results, src/review-results.ts), grouped by step in
// the pipeline's order, the Task check's as ticket-level; each attempt with its iteration, its
// status, its findings by severity and its measurements. Hidden while the job has none; drawn again
// only when what it shows changed. A classic script, loaded in order with defer, sharing the page's
// globals with the others. This file has no import or export on purpose: the compiler keeps it a
// script, so its top-level names stay the page's globals.
'use strict';

type ReviewResultRow = NonNullable<JobDetail['review_results']>[number];
type ReviewResultFindingRow = ReviewResultRow['findings'][number];
type ReviewResultMetricsRow = NonNullable<ReviewResultRow['metrics']['codex']>;

// The steps in the pipeline's order, with their headings.
const RR_STEPS: ReadonlyArray<readonly [ReviewResultRow['step'], string]> = [
  ['task_check', 'Task check (ticket-level)'], ['claude_review', 'Claude review'], ['codex_gate', 'Codex gate'], ['simplify', 'Simplification pass'], ['last_review', 'Last review'],
];
// The severities in their fixed order.
const RR_SEVERITIES: ReadonlyArray<ReviewResultFindingRow['severity']> = ['blocker', 'major', 'nit', 'advice'];
// Each status's words and its verdict chip's class.
const RR_STATUS: Readonly<Record<ReviewResultRow['status'], readonly [string, string]>> = {
  pass: ['pass', 'clean'], findings: ['findings', 'fix'], needs_human: ['needs you', 'fix'], fail: ['failed', 'stop'],
};

// The signature of the section as drawn ('' while hidden).
let rrDrawn = '';

// The shown job's results; none while its detail has not arrived or has none.
function reviewResultsShown(): ReviewResultRow[] {
  const results = shownDetail()?.review_results;
  return Array.isArray(results) ? results : [];
}

// A duration in seconds as "42 s", "3 min 5 s" or "1 h 2 min".
function rrSeconds(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  if (whole < 60) {
    return `${whole} s`;
  }
  const minutes = Math.floor(whole / 60);
  return minutes < 60 ? `${minutes} min ${whole % 60} s` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

// The measurements of an attempt on one line: time, cost, tokens, model (its reported version
// after it), effort and role; what is unknown is left out.
function rrMetricsLine(metrics: ReviewResultMetricsRow, lead = ''): string {
  const parts: string[] = [];
  if (metrics.seconds !== null) {
    parts.push(rrSeconds(metrics.seconds));
  }
  if (metrics.cost_usd !== null) {
    parts.push(`${money(metrics.cost_usd)} (est.)`);
  }
  if (metrics.tokens !== null) {
    const { input, cached_input: cached, output } = metrics.tokens;
    parts.push(`${input.toLocaleString('en-US')} in, ${cached.toLocaleString('en-US')} cached, ${output.toLocaleString('en-US')} out tokens`);
  }
  const model = [metrics.model, metrics.model_version].filter((name) => name !== null).join(' → ');
  parts.push(model === '' ? 'default model' : model);
  if (metrics.effort !== null) {
    parts.push(`effort ${metrics.effort}`);
  }
  parts.push(metrics.role);
  return `${lead}${parts.join(' · ')}`;
}

// The counts of an attempt's findings by severity, in the fixed order: "1 blocker · 2 nit".
function rrCounts(findings: readonly ReviewResultFindingRow[]): string {
  const parts = RR_SEVERITIES.map((severity) => [severity, findings.filter((finding) => finding.severity === severity).length] as const)
    .filter(([, n]) => n > 0).map(([severity, n]) => `${n} ${severity}`);
  return parts.length === 0 ? 'no findings' : parts.join(' · ');
}

// One finding: its severity, its location (a file of the job's change opens in Changes, shown as
// stored but opened without a leading "./", as Changes lists it; a Task check's, of the
// repository, is text only), its text and who gave it.
function rrFinding(finding: ReviewResultFindingRow, iteration: number | null): HTMLElement {
  const node = el('li', 'finding');
  node.append(el('span', `sev sev-${finding.severity === 'advice' ? 'note' : finding.severity}`, finding.severity));
  if (finding.path === null) {
    node.append(el('span', 'muted', '—'));
  } else if (iteration === null) {
    node.append(el('span', 'path', finding.line === null ? finding.path : `${finding.path}:${finding.line}`));
  } else {
    const link = pathLink(finding.path, iteration, finding.line ?? undefined);
    link.dataset.cfile = finding.path.replace(/^(?:\.\/)+/u, '');
    node.append(link);
  }
  const text = el('div', 'problem');
  text.append(...prose(finding.text), el('span', 'muted', ` (${finding.source})`));
  node.append(text);
  return node;
}

// One attempt: its status, its iteration (ticket-level for a Task check), the counts by severity
// and the measurements (the Codex part's on a line of its own), then its findings by severity.
function rrAttempt(result: ReviewResultRow): HTMLElement {
  const node = el('li', 'finding');
  node.dataset.attempt = result.attempt;
  const [words, chip] = RR_STATUS[result.status] ?? [String(result.status), 'stop'];
  node.append(el('span', `verdict ${chip}`, words), el('span', 'fid', result.iteration === null ? 'ticket-level' : `iteration ${result.iteration}`));
  node.append(el('span', 'muted', rrCounts(result.findings)));
  const facts = el('div', 'expected', rrMetricsLine(result.metrics));
  node.append(facts);
  if (result.metrics.codex !== undefined) {
    node.append(el('div', 'expected', rrMetricsLine(result.metrics.codex, 'Codex: ')));
  }
  if (result.findings.length > 0) {
    const list = el('ul', 'findings');
    const ordered = RR_SEVERITIES.flatMap((severity) => result.findings.filter((finding) => finding.severity === severity));
    list.append(...ordered.map((finding) => rrFinding(finding, result.iteration)));
    const box = el('div', 'problem');
    box.append(list);
    node.append(box);
  }
  return node;
}

// The blocks of the steps that have attempts, in the pipeline's order; the attempts of a step in
// the order they started.
function reviewResultBlocks(results: readonly ReviewResultRow[]): HTMLElement[] {
  return RR_STEPS.flatMap(([step, label]) => {
    const attempts = results.filter((result) => result.step === step);
    if (attempts.length === 0) {
      return [];
    }
    const block = el('div', 'block');
    block.dataset.step = step;
    const head = el('div', 'bh');
    head.append(el('span', '', label), el('span', 'muted', counted(attempts.length, 'attempt')));
    const list = el('ul', 'findings');
    list.append(...attempts.map(rrAttempt));
    block.append(head, list);
    return [block];
  });
}

// The section of the shown job's results: hidden without any; drawn again only when the job or
// its results changed, so its fold and its scroll stay on every detail event.
function renderReviewResults(): void {
  const panel = byId('review-results');
  const results = reviewResultsShown();
  const signature = results.length === 0 ? '' : JSON.stringify([ui.job, results]);
  if (signature === rrDrawn) {
    return;
  }
  rrDrawn = signature;
  const body = byId('review-results-body');
  if (results.length === 0) {
    panel.hidden = true;
    body.replaceChildren();
    return;
  }
  byId('review-results-title').textContent = `Review results (${counted(results.length, 'attempt')})`;
  body.replaceChildren(...reviewResultBlocks(results));
  panel.hidden = false;
}
