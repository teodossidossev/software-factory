// review-results.js, a dashboard script (DASHBOARD_SCRIPTS in src/dashboard.ts) right after
// last-review.js, built from web/review-results.ts into dist/web/: the job page's Review results
// section on the Stream screen (#review-results), folded by default: the unified results of the
// review steps' and the command steps' attempts (the detail's review_results,
// src/review-results.ts), grouped by step in the pipeline's order, the Task check's as
// ticket-level; each attempt with its iteration, its status, its findings by severity and its
// measurements; a command step's with its duration, reason, omitted files and a link to each kept
// file (output log; an e2e attempt's summary and failed-spec screenshots; the dashboard capture's
// screenshots, under "Dashboard screenshots", each by its page and theme), and an e2e attempt's
// excluded known failures. Hidden while the job has none; drawn again
// only when what it shows changed. Also the Merge request screen's ready-to-test card, which
// renderMrChecks puts first in its side panel (readyToTestCards). Also the words of who made a Task
// check's primary check and what it spent, for the ticket page's Plan check card and the job's Task
// toggle (checkPrimaryText, checkSpentText). A classic script, loaded in order with defer, sharing the page's
// globals with the others. This file has no import or export on purpose: the compiler keeps it a
// script, so its top-level names stay the page's globals.
'use strict';

// Who made a check's primary check, in words: "checked by Claude" or "checked by Codex" (a record
// without an executor is Claude's), with its model and effort (unknown on an older record).
function checkPrimaryText(record: NonNullable<CheckView['check']>): string {
  const codex = record.executor === 'codex';
  const model = record.model ?? (codex ? 'Codex\'s configured model' : 'default model');
  const effort = record.effort === undefined ? 'effort unknown' : record.effort === null ? 'no effort set' : `effort ${record.effort}`;
  return `checked by ${codex ? 'Codex' : 'Claude'} (${model}, ${effort})`;
}

// What a check spent: a Codex primary's tokens, else Claude's cost (money).
function checkSpentText(record: NonNullable<CheckView['check']>): string {
  const tokens = record.codex_tokens;
  return record.executor === 'codex' ? (tokens === undefined ? 'tokens not known' : `${tokens.input + tokens.output} tokens`) : money(record.cost_usd);
}

type ReviewResultRow = NonNullable<JobDetail['review_results']>[number];
type ReviewResultFindingRow = ReviewResultRow['findings'][number];
type ReviewResultMetricsRow = NonNullable<ReviewResultRow['metrics']['codex']>;

// The steps in the pipeline's order, with their headings.
const RR_STEPS: ReadonlyArray<readonly [ReviewResultRow['step'], string]> = [
  ['task_check', 'Task check (ticket-level)'], ['claude_review', 'Claude review'], ['codex_gate', 'Codex gate'], ['simplify', 'Simplification pass'], ['last_review', 'Last review'],
  ['tests', 'Workspace tests'], ['e2e', 'E2E specs'], ['dashboard_screenshots', 'Dashboard screenshots'], ['merge_check', 'Merge check'],
];
// The steps that run a command: their attempts show a reason and their files, no findings (the
// dashboard's capture: its screenshots).
const RR_COMMAND_STEPS: ReadonlySet<ReviewResultRow['step']> = new Set(['tests', 'e2e', 'dashboard_screenshots', 'merge_check']);
// The severities in their fixed order.
const RR_SEVERITIES: ReadonlyArray<ReviewResultFindingRow['severity']> = ['blocker', 'major', 'nit', 'advice'];
// Each status's words and its verdict chip's class.
const RR_STATUS: Readonly<Record<ReviewResultRow['status'], readonly [string, string]>> = {
  pass: ['pass', 'clean'], findings: ['findings', 'fix'], needs_human: ['needs you', 'fix'], fail: ['failed', 'stop'],
};

// The signature of the section as drawn ('' while hidden).
let rrDrawn = '';

// The shown job's results, its ticket's Task checks aside (the progress strip's Plan step shows the
// last one before the start); none while its detail has not arrived or has none.
function reviewResultsShown(): ReviewResultRow[] {
  const results = shownDetail()?.review_results;
  return Array.isArray(results) ? results.filter((result) => result.step !== 'task_check') : [];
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

// The link that opens an attempt's evidence file (GET api/jobs/<ws>/<ticket>/evidence) in a tab
// of its own, with text as its words and the file's note as its title.
function rrEvidenceLink(result: ReviewResultRow, file: ReviewResultRow['evidence'][number], text: string): HTMLElement {
  const link = el('a', 'mono', text);
  link.href = `api/jobs/${jobPath(ui.job ?? '')}/evidence?attempt=${encodeURIComponent(result.attempt)}&path=${encodeURIComponent(file.path)}`;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.title = file.note;
  return link;
}

// One kept file of an attempt on a line of its own: an output log by its name with its note after
// it, an e2e summary as "Summary", a dashboard screenshot by its page and theme (its note, as
// "#board [light]"), a failed spec's screenshot by its spec's label (its note), or by its file's name
// when the label is empty or blank, so every screenshot has a link to click.
function rrEvidenceLine(result: ReviewResultRow, file: ReviewResultRow['evidence'][number]): HTMLElement {
  const line = el('div', 'expected');
  const name = file.path.slice(file.path.lastIndexOf('/') + 1);
  if (file.kind === 'summary') {
    line.append(rrEvidenceLink(result, file, 'Summary'));
  } else if (file.kind === 'screenshot' && result.step === 'dashboard_screenshots') {
    line.append(rrEvidenceLink(result, file, file.note.trim() === '' ? name : file.note));
  } else if (file.kind === 'screenshot') {
    line.append(el('span', 'muted', 'Failed: '), rrEvidenceLink(result, file, file.note.trim() === '' ? name : file.note));
  } else {
    line.append(rrEvidenceLink(result, file, name), el('span', 'muted', ` (${file.note})`));
  }
  return line;
}

// A command step's attempt after its status and iteration: its duration and the run a reuse took
// over, its reason and the classic one when it says more, each omitted file with why, each kept
// file as a link that opens it in a tab of its own (rrEvidenceLine), and an e2e attempt's
// exclusions as a list.
function rrCommandFacts(node: HTMLElement, result: ReviewResultRow): void {
  const facts = [result.metrics.seconds === null ? 'duration unknown' : rrSeconds(result.metrics.seconds)];
  if (result.reused_from !== null) {
    facts.push(`reused the pass of iteration ${result.reused_from}`);
  }
  node.append(el('span', 'muted', facts.join(' · ')));
  if (result.reason !== null) {
    node.append(el('div', 'problem', result.reason));
  }
  if (result.classic_reason !== null && result.classic_reason !== result.reason) {
    node.append(el('div', 'expected', `Classic reason: ${result.classic_reason}`));
  }
  for (const omission of result.omissions) {
    node.append(el('div', 'expected', `No ${omission.kind}: ${omission.reason}`));
  }
  for (const file of result.evidence) {
    node.append(rrEvidenceLine(result, file));
  }
  if (Array.isArray(result.exclusions)) {
    const box = el('div', 'expected');
    box.dataset.exclusions = '';
    box.append(el('span', 'muted', result.exclusions.length === 0 ? 'Excluded known failures: none' : 'Excluded known failures:'));
    if (result.exclusions.length > 0) {
      const list = el('ul', 'exclusions');
      list.append(...result.exclusions.map((spec) => el('li', 'mono', spec)));
      box.append(list);
    }
    node.append(box);
  }
}

// One attempt: its status, its iteration (ticket-level for a Task check), the counts by severity
// and the measurements (a Task check's led by its primary checker, Claude or Codex; the supplemental
// Codex part's on a line of its own), then its findings by severity; a
// command step's: its facts instead (rrCommandFacts).
function rrAttempt(result: ReviewResultRow): HTMLElement {
  const node = el('li', 'finding');
  node.dataset.attempt = result.attempt;
  const [words, chip] = RR_STATUS[result.status] ?? [String(result.status), 'stop'];
  node.append(el('span', `verdict ${chip}`, words), el('span', 'fid', result.iteration === null ? 'ticket-level' : `iteration ${result.iteration}`));
  if (RR_COMMAND_STEPS.has(result.step)) {
    rrCommandFacts(node, result);
    return node;
  }
  node.append(el('span', 'muted', rrCounts(result.findings)));
  // A Task check's primary line names its checker (metrics.executor; none: Claude), as the
  // supplemental Codex line below names Codex.
  const facts = el('div', 'expected', rrMetricsLine(result.metrics, result.step === 'task_check' ? (result.metrics.executor === 'codex' ? 'Codex: ' : 'Claude: ') : ''));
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

// ---------- The ready-to-test card of the Merge request screen ----------

type ReadyToTestRow = NonNullable<JobDetail['ready_to_test']>;
type ReadyGapRow = ReadyToTestRow['gaps'][number];
type ReadyEvidenceRow = ReadyToTestRow['evidence'][number];

// Each status's title.
const RT_STATUS: Readonly<Record<ReadyToTestRow['status'], string>> = {
  ready: 'Ready to test', handed_over: 'Handed over', awaiting: 'Awaiting IDE hand-over', interrupted: 'Hand-over needs attention',
};
// Each gap's words.
const RT_GAPS: Readonly<Record<ReadyGapRow['code'], string>> = {
  command_unavailable: 'Required command unavailable.',
  command_failed: 'Required command failed.',
  proof_missing: 'Command proof is missing.',
  tree_changed: 'The checked tree differs from the delivered snapshot.',
  proof_ambiguous: 'More than one command attempt matches.',
  tree_unavailable: 'The delivered tree could not be resolved.',
  evidence_unavailable: 'Evidence file unavailable.',
  no_approval: 'No approval for this Task revision.',
  history_unreadable: 'Approval history could not be read.',
  no_criteria: 'The approved Task has no acceptance criteria.',
  checklist_unavailable: 'The saved checklist is unavailable.',
  package_unavailable: 'The saved delivery package is unavailable.',
};
// The command steps' names.
const RT_STEPS: Readonly<Record<ReadyEvidenceRow['step'], string>> = { tests: 'Workspace tests', e2e: 'E2E specs' };

// The criteria ticked on this page, per job and run ("<ws>/<ticket> <run>"): kept across redraws,
// never sent or stored; a reload starts unticked.
const rtMarks = new Map<string, Set<number>>();

// Whether the card shows a delivered package: a finished hand-over with its package.
const rtFinalized = (ready: ReadyToTestRow): boolean => (ready.status === 'ready' || ready.status === 'handed_over') && !ready.gaps.some((gap) => gap.code === 'package_unavailable');

// One approved criterion: an unticked box (ticked only by the user, on this page) and the text as
// approved, never read as Markdown.
function rtCriterion(marks: Set<number>, text: string, index: number): HTMLElement {
  const item = el('li');
  const box = el('input');
  box.type = 'checkbox';
  box.checked = marks.has(index);
  box.addEventListener('change', () => {
    if (box.checked) {
      marks.add(index);
    } else {
      marks.delete(index);
    }
  });
  const words = el('span', 'criterion', text);
  words.style.setProperty('white-space', 'pre-wrap');
  const label = el('label');
  label.append(box, words);
  item.append(label);
  return item;
}

// One evidence file: its step, then a link that opens it (only of a delivered package, and only
// when it is readable now; run names the job it was drawn for), else its name as text; an Accept
// over a proved failure marked.
function rtEvidence(key: string, ready: ReadyToTestRow, ref: ReadyEvidenceRow): HTMLElement {
  const line = el('div', 'expected');
  line.dataset.evidence = ref.step;
  line.append(el('span', 'muted', `${RT_STEPS[ref.step]}: `));
  if (rtFinalized(ready) && ref.available) {
    const link = el('a', 'mono', ref.label);
    link.href = `api/jobs/${jobPath(key)}/evidence?attempt=${encodeURIComponent(ref.attempt)}&path=${encodeURIComponent(ref.path)}&run=${encodeURIComponent(ready.run)}`;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    line.append(link);
  } else {
    line.append(el('span', 'mono', ref.label), el('span', 'muted', ' (unavailable)'));
  }
  if (ref.accepted_failure) {
    line.append(el('span', 'err-text', ' Accepted failure'));
  }
  return line;
}

// The card of the job's hand-over (key: "<ws>/<ticket>"): its status, why it waits or needs
// attention, "Snapshot delivered by the factory" with the tree for a delivered package, the
// approved criteria as unticked boxes, each gap in words with its step, and the evidence files.
function readyToTestCard(key: string, ready: ReadyToTestRow): HTMLElement {
  const card = el('div', 'card2');
  card.dataset.readyToTest = ready.status;
  card.append(el('h3', '', RT_STATUS[ready.status]));
  if (ready.reason !== null) {
    card.append(el('span', 'hint', ready.reason));
  }
  if (rtFinalized(ready)) {
    const delivered = el('span', 'hint', 'Snapshot delivered by the factory');
    if (ready.tree !== null) {
      delivered.append(el('span', 'mono', ` · tree ${ready.tree.slice(0, 12)}`));
    }
    card.append(delivered);
  }
  const markKey = `${key} ${ready.run}`;
  const marks = rtMarks.get(markKey) ?? new Set<number>();
  rtMarks.set(markKey, marks);
  if (ready.criteria.length > 0) {
    const list = el('ul', 'checks');
    list.dataset.criteria = '';
    list.append(...ready.criteria.map((text, index) => rtCriterion(marks, text, index)));
    card.append(list);
  }
  if (ready.gaps.length > 0) {
    const list = el('ul', 'checks');
    list.dataset.gaps = '';
    list.append(...ready.gaps.map((gap) => {
      const item = el('li', '', RT_GAPS[gap.code]);
      item.prepend(el('span', 'no', '✕'));
      if (gap.step !== null) {
        item.append(el('span', 'muted', ` (${RT_STEPS[gap.step]})`));
      }
      return item;
    }));
    card.append(list);
  }
  card.append(...ready.evidence.map((ref) => rtEvidence(key, ready, ref)));
  return card;
}

// The Merge request screen's side panel starts with the job's ready-to-test card while its detail
// has one (renderMrChecks); none otherwise.
function readyToTestCards(job: { workspace: string; ticket: string }, ready: ReadyToTestRow | undefined): HTMLElement[] {
  return ready === undefined ? [] : [readyToTestCard(keyOf(job), ready)];
}
