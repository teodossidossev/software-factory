// review-results.js, render the part Reviews above the Stream, a verdict in the short view of the Stream and
// the Merge request screen's ready-to-test card.
// Keep this a classic script so its top-level names are shared with the job page.
'use strict';

// A missing executor means Claude. A missing effort means unknown, while null means none was set.
function checkPrimaryText(record: NonNullable<CheckView['check']>): string {
  const codex = record.executor === 'codex';
  const model = record.model ?? (codex ? 'Codex\'s configured model' : 'default model');
  const effort = record.effort === undefined ? 'effort unknown' : record.effort === null ? 'no effort set' : `effort ${record.effort}`;
  return `checked by ${codex ? 'Codex' : 'Claude'} (${model}, ${effort})`;
}

function checkSpentText(record: NonNullable<CheckView['check']>): string {
  const tokens = record.codex_tokens;
  return record.executor === 'codex' ? (tokens === undefined ? 'tokens not known' : `${tokens.input + tokens.output} tokens`) : money(record.cost_usd);
}

type ReviewResultRow = NonNullable<JobDetail['review_results']>[number];
type ReviewResultFindingRow = ReviewResultRow['findings'][number];
type ReviewResultMetricsRow = NonNullable<ReviewResultRow['metrics']['codex']>;

// Use a fixed display order across workflows.
const RR_STEPS: ReadonlyArray<readonly [ReviewResultRow['step'], string]> = [
  ['task_check', 'Task check (ticket-level)'], ['claude_review', 'Claude review'], ['codex_gate', 'Codex gate'], ['simplify', 'Simplification pass'], ['last_review', 'Last review'],
  ['visual', 'Paired screenshots'], ['tests', 'Workspace tests'], ['e2e', 'E2E specs'], ['dashboard_screenshots', 'Dashboard screenshots'], ['merge_check', 'Merge check'],
  ['design_review', 'Design review'],
];
const RR_COMMAND_STEPS: ReadonlySet<ReviewResultRow['step']> = new Set(['tests', 'e2e', 'dashboard_screenshots', 'merge_check', 'visual']);
const RR_SEVERITIES: ReadonlyArray<ReviewResultFindingRow['severity']> = ['blocker', 'major', 'nit', 'advice'];
const RR_STATUS: Readonly<Record<ReviewResultRow['status'], readonly [string, string]>> = {
  pass: ['pass', 'clean'], findings: ['findings', 'fix'], needs_human: ['needs you', 'fix'], fail: ['failed', 'stop'],
};

let rrDrawn = '';

function reviewResultsShown(): ReviewResultRow[] {
  const results = shownDetail()?.review_results;
  return Array.isArray(results) ? results.filter((result) => result.step !== 'task_check') : [];
}

function rrSeconds(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  if (whole < 60) {
    return `${whole} s`;
  }
  const minutes = Math.floor(whole / 60);
  return minutes < 60 ? `${minutes} min ${whole % 60} s` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

const rrTokens = ({ input, cached_input: cached, output }: NonNullable<ReviewResultMetricsRow['tokens']>): string =>
  `${input.toLocaleString('en-US')} in, ${cached.toLocaleString('en-US')} cached, ${output.toLocaleString('en-US')} out tokens`;

function rrMetricsLine(metrics: ReviewResultMetricsRow, lead = ''): string {
  const parts: string[] = [];
  if (metrics.seconds !== null) {
    parts.push(rrSeconds(metrics.seconds));
  }
  if (metrics.cost_usd !== null) {
    parts.push(`${money(metrics.cost_usd)} (est.)`);
  }
  if (metrics.tokens !== null) {
    parts.push(rrTokens(metrics.tokens));
  }
  const model = [metrics.model, metrics.model_version].filter((name) => name !== null).join(' → ');
  parts.push(model === '' ? 'default model' : model);
  if (metrics.effort !== null) {
    parts.push(`effort ${metrics.effort}`);
  }
  parts.push(metrics.role);
  return `${lead}${parts.join(' · ')}`;
}

function rrCounts(findings: readonly ReviewResultFindingRow[]): string {
  const parts = RR_SEVERITIES.map((severity) => [severity, findings.filter((finding) => finding.severity === severity).length] as const)
    .filter(([, n]) => n > 0).map(([severity, n]) => `${n} ${severity}`);
  return parts.length === 0 ? 'no findings' : parts.join(' · ');
}

// Only a workflow step before the first change leaves a result in iteration 0.
const rrIteration = (iteration: number): string => (iteration === 0 ? 'before the first change' : `iteration ${iteration}`);

// The mark that commentFindings of src/review-results.ts puts before the text of a comment.
const RR_KIND = /^\[(change|question|follow_up)\]\s*/u;
const RR_KINDS: Readonly<Record<string, string>> = { change: 'Change', question: 'Question', follow_up: 'Follow-up' };

// Display the recorded path. Strip leading ./ for the Changes lookup so it can find the file.
// A workspace step's heading gives its name, so omit the step ID from its findings. kinds is for the
// saved comments of a step or of the last review, whose text begins with the kind of the comment: the kind
// stands as a tag in place of the severity, and the text without it.
function rrFinding(finding: ReviewResultFindingRow, iteration: number | null, showSource = true, kinds = !showSource): HTMLElement {
  const node = el('li', 'finding');
  const mark = kinds ? RR_KIND.exec(finding.text) : null;
  const kind = RR_KINDS[mark?.[1] ?? ''];
  if (kind === undefined) {
    node.append(el('span', `sev sev-${finding.severity === 'advice' ? 'note' : finding.severity}`, finding.severity));
  } else {
    node.classList.add('of-kind');
    node.append(el('span', `kind kind-${mark?.[1]}`, kind));
  }
  if (finding.path === null) {
    // Beside a tag the text itself takes the free place.
    node.append(...(kind === undefined ? [el('span', 'muted', '—')] : []));
  } else if (iteration === null || iteration === 0) {
    // A Task check is ticket-level and iteration 0 has no changes, so there is no Changes view to link to.
    node.append(el('span', 'path', finding.line === null ? finding.path : `${finding.path}:${finding.line}`));
  } else {
    const link = pathLink(finding.path, iteration, finding.line ?? undefined);
    link.dataset.cfile = finding.path.replace(/^(?:\.\/)+/u, '');
    node.append(link);
  }
  const text = el('div', 'problem');
  text.append(...prose(kind === undefined ? finding.text : finding.text.slice(mark?.[0].length)), ...(showSource ? [el('span', 'muted', ` (${finding.source})`)] : []));
  node.append(text);
  return node;
}

function rrEvidenceLink(result: ReviewResultRow, file: ReviewResultRow['evidence'][number], text: string): HTMLElement {
  const link = el('a', 'mono', text);
  link.href = `api/jobs/${jobPath(ui.job ?? '')}/evidence?attempt=${encodeURIComponent(result.attempt)}&path=${encodeURIComponent(file.path)}`;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.title = file.note;
  return link;
}

// Fall back to the filename for a blank caption so the screenshot link has a visible label.
function rrEvidenceLine(result: ReviewResultRow, file: ReviewResultRow['evidence'][number]): HTMLElement {
  const line = el('div', 'expected');
  const name = file.path.slice(file.path.lastIndexOf('/') + 1);
  if (file.kind === 'summary') {
    line.append(rrEvidenceLink(result, file, 'Summary'));
  } else if (file.kind === 'comparison') {
    line.append(rrEvidenceLink(result, file, 'Baseline comparison'));
  } else if (file.kind === 'screenshot' && result.step === 'dashboard_screenshots') {
    line.append(rrEvidenceLink(result, file, file.note.trim() === '' ? name : file.note));
  } else if (file.kind === 'screenshot') {
    line.append(el('span', 'muted', 'Failed: '), rrEvidenceLink(result, file, file.note.trim() === '' ? name : file.note));
  } else {
    line.append(rrEvidenceLink(result, file, name), el('span', 'muted', ` (${file.note})`));
  }
  return line;
}

type VisualCaseRow = NonNullable<VisualFactsRow['cases']>[number];
type VisualRoleRow = keyof VisualCaseRow['files'];

const RR_VISUAL_ROLES: ReadonlyArray<readonly [VisualRoleRow, string]> = [['base', 'Base'], ['change', 'Change'], ['diff', 'Diff'], ['failure', 'Failure']];
const RR_VISUAL_SIDES: Readonly<Record<NonNullable<VisualCaseRow['side']>, string>> = { base: 'on the target', change: 'on the change', both: 'on both sides' };
const RR_VISUAL_FAILURES: Readonly<Record<NonNullable<VisualCaseRow['reason']>, string>> = {
  setup_failed: 'its setup failed', capture_failed: 'its capture failed', timeout: 'it timed out', artifact_invalid: 'a screenshot was not a valid PNG',
  dimension_mismatch: 'the screenshots are not the same size',
};

// Open Reviews once per job and capture digest when screenshots need confirmation.
// After that, honor the user's choice to close it.
const rrOpenedFor = new Set<string>();

function rrCaseWords(entry: VisualCaseRow): string {
  if (entry.status === 'equal') {
    return 'the same on both sides';
  }
  if (entry.status === 'different') {
    return 'differs';
  }
  return `failed ${entry.side === null ? '' : `${RR_VISUAL_SIDES[entry.side]} `}(${entry.reason === null ? 'no reason given' : RR_VISUAL_FAILURES[entry.reason]})`;
}

// Only link files listed as evidence for this attempt. The evidence endpoint checks the same list.
function rrVisualCase(result: ReviewResultRow, entry: VisualCaseRow): HTMLElement {
  const line = el('div', 'expected');
  line.dataset.case = String(entry.index);
  const name = el('span', '', entry.label.trim() === '' ? `Case ${entry.index}` : entry.label);
  name.title = entry.id;
  line.append(name, el('span', 'muted', `: ${rrCaseWords(entry)}`));
  for (const [role, words] of RR_VISUAL_ROLES) {
    const path = entry.files[role];
    if (path === undefined) {
      continue;
    }
    const file = result.evidence.find((each) => each.path === path);
    line.append(el('span', 'muted', ' · '), file === undefined ? el('span', 'muted', `${words} (not listed)`) : rrEvidenceLink(result, file, words));
  }
  const advice = rrVerdict(result, entry);
  if (advice !== undefined) {
    line.append(advice);
  }
  return line;
}

// Codex's verdict is advisory and survives confirmation.
// Match the judgement digest to the confirmation digest so an old verdict cannot label a new diff.
function rrVerdict(result: ReviewResultRow, entry: VisualCaseRow): HTMLElement | undefined {
  const confirmation = entry.status === 'different' ? rrConfirmationOf(result) : undefined;
  if (confirmation === undefined) {
    return undefined;
  }
  const judgement = shownDetail()?.visual_judgement;
  const verdict = judgement !== null && judgement !== undefined && judgement.sha256 === confirmation.sha256 && Object.hasOwn(judgement.verdicts, entry.id) ? judgement.verdicts[entry.id] : undefined;
  const line = el('div', 'muted');
  line.dataset.verdict = verdict?.kind ?? 'none';
  if (verdict === undefined) {
    line.append(el('span', 'muted', 'No verdict'));
  } else if (verdict.kind === 'expected') {
    line.append(el('span', 'verdict clean', 'Expected'), el('span', 'muted', ` ${verdict.criterion}: ${verdict.text}`));
  } else {
    line.append(el('span', 'verdict fix', 'Unexpected'), el('span', 'muted', ` ${verdict.reason}`));
  }
  return line;
}

// Results arrive in start order. Match confirmation to the latest visual attempt of this iteration.
function rrConfirmationOf(result: ReviewResultRow): NonNullable<JobDetail['visual_confirmation']> | undefined {
  const detail = shownDetail();
  const confirmation = detail?.visual_confirmation;
  if (detail === null || confirmation === null || confirmation === undefined || !(result.visual?.cases ?? []).some((entry) => entry.status === 'different')) {
    return undefined;
  }
  const current = reviewResultsShown().filter((each) => each.step === 'visual' && each.iteration === detail.job.iteration).at(-1);
  return current?.attempt === result.attempt ? confirmation : undefined;
}

// Send the digest of the displayed result so the server can reject confirmation of a stale capture.
// On another device, run asks for the ticket first.
function rrConfirmation(confirmation: NonNullable<JobDetail['visual_confirmation']>): HTMLElement {
  const line = el('div', 'expected');
  line.dataset.confirmation = confirmation.confirmed === null ? 'open' : 'confirmed';
  if (confirmation.confirmed !== null) {
    line.append(el('span', 'verdict clean', 'Confirmed'), el('span', 'muted', ' '), timeEl(confirmation.confirmed.at),
      el('span', 'muted', confirmation.confirmed.actor === 'cli' ? ' (from sf)' : ' (on the job page)'));
    return line;
  }
  const action = 'screenshots-confirm';
  const detail = shownDetail()!;
  const key = keyOf(detail.job);
  const pending = state.pending.has(pendingId(action, key));
  const go = el('button', 'btn btn-sm btn-primary', pending ? PENDING_TEXT[action] ?? '' : ACTION_LABELS[action] ?? '');
  go.type = 'button';
  go.disabled = pending;
  go.addEventListener('click', () => {
    go.disabled = true;
    go.textContent = PENDING_TEXT[action] ?? '';
    void run(action, key, { sha256: confirmation.sha256 }).finally(() => {
      rrDrawn = '';
      renderReviewResults();
    });
  });
  line.append(el('span', 'muted', 'The screenshots differ: judge them against the Task\'s [visual] criteria. Automatic landing waits until you confirm them. '), go);
  return line;
}

function rrVisualFacts(node: HTMLElement, result: ReviewResultRow): void {
  const cases = result.visual?.cases ?? [];
  const paired = cases.filter((entry) => entry.status !== 'failed');
  const failed = cases.filter((entry) => entry.status === 'failed');
  if (paired.length === 0) {
    node.append(el('div', 'problem', result.reason ?? 'No pairs were captured.'), el('div', 'expected', 'Restart after correcting the capture setup.'));
  } else if (result.reason !== null) {
    node.append(el('div', 'problem', result.reason));
  }
  for (const omission of result.omissions) {
    node.append(el('div', 'expected', `No ${omission.kind}: ${omission.reason}`));
  }
  node.append(...paired.map((entry) => rrVisualCase(result, entry)));
  if (failed.length > 0) {
    node.append(el('div', 'expected muted', 'Failed cases:'), ...failed.map((entry) => rrVisualCase(result, entry)));
  }
  const confirmation = rrConfirmationOf(result);
  if (confirmation !== undefined) {
    node.append(rrConfirmation(confirmation));
  }
}

// For E2E, omit the exclusions row if no list was recorded. An empty list reports no exclusions.
function rrCommandFacts(node: HTMLElement, result: ReviewResultRow): void {
  const facts = [result.metrics.seconds === null ? 'duration unknown' : rrSeconds(result.metrics.seconds)];
  if (result.reused_from !== null) {
    facts.push(`reused the pass of iteration ${result.reused_from}`);
  }
  node.append(el('span', 'muted', facts.join(' · ')));
  if (result.step === 'visual') {
    rrVisualFacts(node, result);
    return;
  }
  if (result.reason !== null) {
    node.append(el('div', 'problem', result.reason));
  }
  if (result.classic_reason !== null && result.classic_reason !== result.reason) {
    node.append(el('div', 'expected', `Reason in the record: ${result.classic_reason}`));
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

// How a workflow step without a session ended, in the words of Reviews. Undefined for a session. Keep these words in sync with the own_step lines of src/watch.ts.
function ownEnd({ exit_code: code, answer }: { exit_code?: number | null; answer?: 'yes' | 'no' }): string | undefined {
  if (answer !== undefined) {
    return `the answer is ${answer === 'yes' ? 'Yes' : 'No'}`;
  }
  return code === undefined ? undefined : code === null ? 'no exit code' : `exit code ${code}`;
}

// In Reviews and in the Result the files stand on the last visit of their step alone, which the
// detail names. An earlier visit keeps its result and shows none.
function latestFileRows(result: ReviewResultRow, list: StepFileList = 'results'): HTMLElement[] {
  const latest = shownDetail()?.step_files?.latest ?? {};
  const id = result.step_id ?? '';
  return Object.hasOwn(latest, id) && latest[id] === result.attempt ? stepFileRows(list, result.attempt, result.iteration, result.own?.files) : [];
}

function rrAttempt(result: ReviewResultRow): HTMLElement {
  const node = el('li', 'finding');
  node.dataset.attempt = result.attempt;
  const [status, chip] = RR_STATUS[result.status] ?? [String(result.status), 'stop'];
  const words = ownJudgementWords(result.own?.changes_requested) ?? status;
  node.append(el('span', `verdict ${chip}`, words), el('span', 'fid', result.iteration === null ? 'ticket-level' : rrIteration(result.iteration)));
  if (RR_COMMAND_STEPS.has(result.step)) {
    rrCommandFacts(node, result);
    return node;
  }
  const end = ownEnd(result.own ?? {});
  if (end !== undefined) {
    // Without a session there is no model to name and there are no comments to count. Exit code 0 does
    // not say why a command failed, so its sentence stands beside it.
    const why = result.own?.exit_code === 0 && result.status === 'fail' && result.own.error !== null ? [result.own.error] : [];
    node.append(el('span', 'muted', [end, ...why, ...(result.metrics.seconds === null ? [] : [rrSeconds(result.metrics.seconds)])].join(' · ')), ...latestFileRows(result));
    return node;
  }
  node.append(el('span', 'muted', rrCounts(result.findings)));
  // A workflow step names its reader only where Codex read.
  const reader = result.metrics.executor === 'codex' ? 'Codex: ' : result.step === 'task_check' ? 'Claude: ' : '';
  const facts = el('div', 'expected', rrMetricsLine(result.metrics, reader));
  node.append(facts);
  if (result.metrics.codex !== undefined) {
    node.append(el('div', 'expected', rrMetricsLine(result.metrics.codex, 'Codex: ')));
  }
  node.append(...latestFileRows(result));
  if (result.findings.length > 0) {
    const list = el('ul', 'findings');
    const ordered = RR_SEVERITIES.flatMap((severity) => result.findings.filter((finding) => finding.severity === severity));
    list.append(...ordered.map((finding) => rrFinding(finding, result.iteration, result.step !== 'skill', result.step === 'skill' || result.step === 'last_review')));
    const box = el('div', 'problem');
    box.append(list);
    node.append(box);
  }
  return node;
}

function rrStepBlock(step: ReviewResultRow['step'], label: string, attempts: readonly ReviewResultRow[]): HTMLElement[] {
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
}

function reviewResultBlocks(results: readonly ReviewResultRow[]): HTMLElement[] {
  const own = results.filter((result) => result.step === 'skill');
  const ids = [...new Set(own.map((result) => result.step_id ?? ''))];
  return RR_STEPS.flatMap(([step, label]) => [
    ...(step === 'claude_review' ? ids.flatMap((id) => rrStepBlock('skill', wpHuman(id), own.filter((result) => (result.step_id ?? '') === id))) : []),
    ...rrStepBlock(step, label, results.filter((result) => result.step === step)),
  ]);
}

// A verdict in the short view of the Stream

type VerdictEntry = Extract<ShownEntry, { t: 'verdict' }>;
type OfferedFinding = StopFindings['findings'][number];

// The findings of a verdict that the card of the stop offers with tick boxes. Only the latest verdict of a
// reviewer in the round of the stop can have some, and a page of the record that is not read yet can hold
// a later one. The same recorded ID leads, with the same words. Without one the words and the severity must
// be the same. What fits more than once stays in the verdict.
function offeredItems(entry: VerdictEntry): ReadonlySet<StreamItem> {
  const offer = tickOffer();
  const latest = shownEntries().findLast((each) => each.t === 'verdict' && each.who === entry.who && each.it === entry.it);
  if (offer === null || !state.streamEnd || offer.it !== entry.it || latest !== entry) {
    return new Set();
  }
  const recorded = (id: string | null): boolean => typeof id === 'string' && /^R\d+$/.test(id);
  const pairs = (items: readonly StreamItem[], findings: readonly OfferedFinding[], same: (item: StreamItem, finding: OfferedFinding) => boolean): Array<readonly [StreamItem, OfferedFinding]> =>
    items.flatMap((item) => findings.filter((finding) => item.path === finding.path && item.problem === finding.problem && (item.expected ?? '') === finding.expected && same(item, finding))
      .map((finding) => [item, finding] as const));
  const items = verdictItems(entry);
  const findings = offer.findings.filter((finding) => finding.reviewers.includes(entry.who));
  const byId = pairs(items, findings, (item, finding) => recorded(item.id) && item.id === finding.id);
  const byWords = pairs(items.filter((item) => !byId.some(([each]) => each === item)), findings.filter((finding) => !byId.some(([, each]) => each === finding)),
    (item, finding) => item.severity === finding.severity && !(recorded(item.id) && recorded(finding.id)));
  return new Set([byId, byWords].flatMap((found) => found.filter(([item, finding]) => found.filter(([a, b]) => a === item || b === finding).length === 1).map(([item]) => item)));
}

function readVerdict(entry: VerdictEntry): HTMLElement {
  const items = verdictItems(entry);
  const effective = entry.effective ?? entry.verdict;
  const block = el('div', 'block');
  const head = el('div', 'bh', `${WHO[entry.who]} · round ${entry.it} `);
  head.append(el('span', `verdict ${effective === 'clean' ? 'clean' : 'fix'}`, effective === 'clean' ? 'clean' : 'asks for fixes'),
    el('span', 'muted light', items.length > 0 ? counted(items.length, 'finding') : 'no findings'));
  block.append(head);
  if (typeof entry.summary === 'string' && entry.summary !== '') {
    const summary = el('div', 'summary');
    summary.append(...prose(firstLine(entry.summary)));
    block.append(summary);
  }
  const offered = offeredItems(entry);
  if (offered.size > 0) {
    block.append(el('div', 'muted', offered.size === 1 ? 'Its finding stands in the decision below.' : `Its ${offered.size} findings stand in the decision below.`));
  }
  const listed = items.map((item, index) => ({ item, index })).filter(({ item }) => !offered.has(item));
  const serious = listed.filter(({ item }) => isSerious(item));
  const notes = listed.filter(({ item }) => !isSerious(item));
  if (serious.length > 0) {
    const list = el('ul', 'findings');
    list.append(...serious.map(({ item, index }) => findingHtml(item, index, entry.it)));
    block.append(list);
  }
  if (notes.length > 0) {
    const key = `${entry.k}/notes`;
    const open = ui.open.has(key);
    block.append(toggleButton(key, open ? 'Hide the notes' : `Show the notes (${notes.length})`));
    if (open) {
      const list = el('ul', 'findings');
      list.append(...notes.map(({ item, index }) => findingHtml(item, index, entry.it)));
      block.append(list);
    }
  }
  return block;
}

// Keep these words in sync with ownStepCounts in src/watch.ts.
function ownStepCounts(comments: number, toFix: number): string {
  const lead = comments === 0 ? 'no comments' : counted(comments, 'comment');
  return toFix === 0 ? lead : `${lead}, ${comments === 1 ? 'it goes' : toFix === 1 ? '1 goes' : `${toFix} go`} to a fix`;
}

// Keep these words in sync with judgementWords in src/own-step-result.ts.
const ownJudgementWords = (changes: number | undefined): string | undefined =>
  (changes === undefined ? undefined : `asks for ${counted(changes, 'change')}`);

// A judgement takes the place of the failure's words and always has its block, for the comments. A
// workflow without an Implementer makes no change to the code and no fix, so its entries name no
// iteration and no fix, and an answer there is what the reader said. The tokens that Codex told stand
// behind how the step ended.
// The page of an archived run has no job: such a workflow is the only one it shows. Every step has its
// block there, a failed command says its exit code too, and no comment leads to a job's changes. Its
// files stand in the list of the results, because rows of the list 'stream' outlive a change of the run.
function ownStepBlock(entry: Extract<ShownEntry, { t: 'own_step' }>, { inArchive }: { inArchive: boolean } = { inArchive: false }): HTMLElement {
  const name = wpHuman(entry.step);
  const alone = inArchive || shownDetail()?.job.own_workflow !== undefined;
  const end = ownEnd(entry);
  const said = entry.answer === undefined ? undefined : alone ? `You said ${entry.answer === 'yes' ? 'Yes' : 'No'}` : end;
  const why = typeof entry.error === 'string' ? `failed: ${firstLine(entry.error)}` : undefined;
  const failed = why !== undefined && end !== undefined && inArchive ? `${why} · ${end}` : why;
  const judgement = ownJudgementWords(entry.changes_requested);
  const used = entry.tokens === undefined ? '' : ` · ${(entry.tokens.input + entry.tokens.output).toLocaleString('en-US')} tokens`;
  if (!inArchive && judgement === undefined && entry.summary === '' && (said ?? failed) !== undefined) {
    return el('div', 'line', said === undefined ? `${name} ${failed}${used}` : `${name}: ${said}`);
  }
  const block = el('div', 'block');
  block.dataset.ownStep = entry.step;
  const head = el('div', 'bh', alone ? `${name} ` : `${name} · ${rrIteration(entry.it)} `);
  head.append(el('span', 'muted light', `${judgement ?? said ?? failed ?? end ?? ownStepCounts(entry.comments, alone ? 0 : entry.to_fix)}${used}`));
  block.append(head);
  if (entry.exit_code !== undefined && entry.summary !== '') {
    block.append(el('pre', 'raw', entry.summary));
  } else if (entry.summary !== '') {
    const summary = el('div', 'summary');
    summary.append(...prose(entry.summary));
    block.append(summary);
  }
  block.append(...stepFileRows(inArchive ? 'results' : 'stream', entry.attempt, entry.it, entry.files));
  // The question that offers the drafts of a visit with files shows them, so here they stand with Show
  // everything alone. Those of a visit without files stay here too.
  const offered = inArchive || entry.files === undefined || entry.files.length === 0 ? [] : offeredOf(entry);
  if (offered.length > 0) {
    block.append(el('div', 'muted', offeredLine(offered)));
  }
  const findings = offered.length === 0 || everythingShown() ? entry.findings : entry.findings.filter((finding) => !isOffered(offered, finding));
  if (findings.length > 0) {
    const list = el('ul', 'findings');
    list.append(...findings.map((finding) => rrFinding(finding, inArchive ? null : entry.it, false)));
    block.append(list);
  }
  return block;
}

// Skip redraws when the content of Reviews is unchanged to preserve its open state and scroll.
// Every draw first says which job and run the page shows, for the files of its steps. A detail can come
// late from a run before the shown one, by any way that sets it: that draw changes nothing. While the
// page of an archived run is open, the files are that run's, and a late draw of the hidden job page
// leaves them.
function renderReviewResults(): void {
  if (ui.screen === 'archive-mr') {
    return;
  }
  const panel = byId('review-results');
  const detail = shownDetail();
  const run = detail?.job.created_at ?? null;
  if (olderStepFilesRun(ui.job, run)) {
    return;
  }
  const another = showStepFilesOf(ui.job, run);
  // Another job or run begins with the part closed.
  if (another) {
    byIdAs('review-results', 'details').open = false;
  }
  const results = reviewResultsShown();
  const confirmation = detail?.visual_confirmation ?? null;
  const pending = detail !== null && state.pending.has(pendingId('screenshots-confirm', keyOf(detail.job)));
  const judgement = detail?.visual_judgement ?? null;
  const signature = results.length === 0 ? '' : JSON.stringify([ui.job, run, results, detail?.step_files ?? null, confirmation, judgement, pending]);
  if (!another && signature === rrDrawn) {
    return;
  }
  rrDrawn = signature;
  settleStepFiles();
  const body = byId('review-results-body');
  if (results.length === 0) {
    panel.hidden = true;
    body.replaceChildren();
    return;
  }
  const blocks = reviewResultBlocks(results);
  const asked = confirmation !== null && confirmation.confirmed === null && results.some((result) => result.step === 'visual' && rrConfirmationOf(result) !== undefined);
  byId('review-results-title').textContent = `Reviews (${results.length})${asked ? ' · screenshots to confirm' : ''}`;
  body.replaceChildren(...blocks);
  const opened = `${ui.job ?? ''} ${confirmation?.sha256 ?? ''}`;
  if (asked && !rrOpenedFor.has(opened)) {
    rrOpenedFor.add(opened);
    byIdAs('review-results', 'details').open = true;
  }
  panel.hidden = false;
}

type ReadyToTestRow = NonNullable<JobDetail['ready_to_test']>;
type ReadyGapRow = ReadyToTestRow['gaps'][number];
type ReadyEvidenceRow = ReadyToTestRow['evidence'][number];

const RT_STATUS: Readonly<Record<ReadyToTestRow['status'], string>> = {
  ready: 'Ready to test', handed_over: 'Handed over', awaiting: 'Awaiting IDE hand-over', interrupted: 'Hand-over needs attention',
};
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
const RT_STEPS: Readonly<Record<ReadyEvidenceRow['step'], string>> = { tests: 'Workspace tests', e2e: 'E2E specs' };

// Keep marks on this page per job and run across redraws. Reloading clears them.
const rtMarks = new Map<string, Set<number>>();

const rtFinalized = (ready: ReadyToTestRow): boolean => (ready.status === 'ready' || ready.status === 'handed_over') && !ready.gaps.some((gap) => gap.code === 'package_unavailable');

// Show the approved criterion verbatim without parsing it as Markdown.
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

// Bind links to the delivered run so a restart cannot serve evidence from a replacement run.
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

function readyToTestCards(job: { workspace: string; ticket: string }, ready: ReadyToTestRow | undefined): HTMLElement[] {
  return ready === undefined ? [] : [readyToTestCard(keyOf(job), ready)];
}
