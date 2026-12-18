// workflow-confirmation.js, a dashboard script (DASHBOARD_SCRIPTS in src/dashboard.ts) right before
// job-page.js, built from web/workflow-confirmation.ts into dist/web/: the job page's confirmation of
// the workflow's proposals, above the Stream's composer, from the job detail's workflow_confirmation
// (src/workflow-confirmation.ts). Each pending batch shows its proposals in order (what the action does
// in plain words, by its resolved handler, the arbiter's reason and the payload as JSON text) and asks Yes or No; selectors and record
// IDs are under Details. Only a pending batch has controls: both are disabled while its answer is out,
// and a batch the server refused as changed (decision_batch_stale) loses them, the detail read again,
// until a detail of its job read after the refusal omits it or marks it stale, even while another job
// is shown: offered again after that, it has them back for
// a fresh click. Switching jobs empties the panel at once. Answered, manual and changed batches are in the
// folded History, and a corrected dispute that needs a manual follow-up says so. Every string is set as
// text. A classic script, loaded in order with defer, sharing the page's globals with the others. This
// file has no import or export on purpose: the compiler keeps it a script, so its top-level names stay
// the page's globals.
'use strict';

// The batches whose answer is out, by selector, and those the server refused as changed: selector to
// its job's key and its place in wcClock, until a later detail of that job omits the selector or marks
// it stale.
const wcInFlight = new Set<string>();
const wcRefused = new Map<string, { key: string; at: number }>();
// The order of refusals and detail reads: a detail ends only the refusals recorded before its read
// started (a Stream event's, before it arrived).
let wcClock = 0;
// The details a read gave, whose refusals that read already ended.
const wcReads = new WeakSet<JobDetail>();
// What the panel last drew (its signature), so a detail that did not change it leaves it alone.
let wcDrawn = '';

// The proposals' handlers in plain words, by what the action does (never by its local ID: a workflow
// may name any handler's action stop or retry).
const WC_HANDLERS: Readonly<Record<string, string>> = {
  settle_findings: 'Settle the disputed findings', rerun_review: 'Run the review again', accept: 'Accept and go on', skip: 'Skip the simplification',
  simplify: 'Apply the simplification', retry: 'Retry the check', stop: 'Stop the job', select_comments: 'Fix the selected review comments',
};

// A proposal's action in plain words: its resolved handler's text, else the handler's words,
// capitalized; one the request no longer offers says so. The local action ID is under Details.
function wcActionText(proposal: Pick<WorkflowDecisionBatchView['proposals'][number], 'handler'>): string {
  const { handler } = proposal;
  if (handler === null) {
    return 'An action the request no longer offers';
  }
  const words = Object.hasOwn(WC_HANDLERS, handler) ? WC_HANDLERS[handler]! : handler.replaceAll('_', ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// The shown job's confirmation view, when it has a batch or a manual follow-up.
function wcShown(): { key: string; view: WorkflowConfirmationView } | null {
  const detail = state.detail !== null && keyOf(state.detail.job) === state.key ? state.detail : null;
  const view = detail?.workflow_confirmation ?? null;
  return detail === null || view === null || (view.batches.length === 0 && view.manual_follow_up.length === 0) ? null : { key: keyOf(detail.job), view };
}

// A Details fold with lines of text.
function wcDetails(lines: readonly string[]): HTMLElement {
  const fold = el('details', 'wc-details');
  const list = el('ul', 'wc-ids');
  list.append(...lines.map((line) => el('li', '', line)));
  fold.append(el('summary', '', 'Details'), list);
  return fold;
}

// A batch's record lines for Details: its selector, each proposal's request, local action ID and head.
const wcIds = (batch: WorkflowDecisionBatchView): string[] => [
  `Selector: ${batch.selector}`, ...batch.proposals.map((each) => `Request ${each.request_id}, action ${each.action}, head ${each.head ?? 'none'}`),
];

// One proposal: the action in plain words, the reason, the payload as JSON text (none when null).
function wcProposal(proposal: WorkflowDecisionBatchView['proposals'][number]): HTMLElement {
  const item = el('li', 'wc-proposal');
  item.append(el('b', 'wc-action', wcActionText(proposal)), el('p', 'wc-reason', proposal.reason));
  if (proposal.payload !== null) {
    item.append(el('pre', 'wc-payload', JSON.stringify(proposal.payload)));
  }
  return item;
}

// A pending batch with its question and Yes and No (disabled while its answer is out).
function wcPending(batch: WorkflowDecisionBatchView): HTMLElement {
  const box = el('section', 'wc-batch');
  const list = el('ol', 'wc-proposals');
  list.append(...batch.proposals.map(wcProposal));
  const acts = el('div', 'wc-acts');
  const busy = wcInFlight.has(batch.selector);
  for (const answer of ['yes', 'no'] as const) {
    const button = el('button', answer === 'yes' ? 'btn primary' : 'btn', answer === 'yes' ? 'Yes' : 'No');
    button.type = 'button';
    button.dataset.wc = `${answer}:${batch.selector}`;
    button.disabled = busy;
    acts.append(button);
  }
  // An urgent batch holds its one proposal; an ordinary one the run's batch.
  box.append(list, el('p', 'wc-ask', batch.kind === 'urgent' ? 'Approve this proposal?' : 'Approve these proposals?'), acts, wcDetails(wcIds(batch)));
  return box;
}

// What a batch without controls came to: a timestamped Yes or No, Manual resolution, Proposal changed.
function wcOutcome(batch: WorkflowDecisionBatchView): string {
  if (batch.receipt !== null) {
    return `${batch.receipt.answer === 'yes' ? 'Yes' : 'No'} · ${localTime(batch.receipt.answered_at)}`;
  }
  return batch.disposition === 'manual' ? 'Manual resolution' : 'Proposal changed';
}

// The folded History of the batches without controls.
function wcHistory(batches: readonly WorkflowDecisionBatchView[]): HTMLElement {
  const fold = el('details', 'wc-history');
  const list = el('ul', 'wc-past');
  list.append(...batches.map((batch) => {
    const item = el('li', 'wc-pastitem');
    item.append(el('b', '', wcOutcome(batch)), el('span', 'wc-pastwhat', batch.proposals.map((each) => wcActionText(each)).join(', ')), wcDetails(wcIds(batch)));
    return item;
  }));
  fold.append(el('summary', '', `History (${batches.length})`), list);
  return fold;
}

// The panel's parts: the title with the user's ring and tag, the pending batches, the manual
// follow-ups and the History.
function wcBlock(view: WorkflowConfirmationView): HTMLElement[] {
  const head = el('div', 'wc-head');
  head.append(el('span', 'youdot'), el('h3', 'wc-title', 'Confirm workflow proposals'), el('span', 'wc-you', 'You'));
  const open = (batch: WorkflowDecisionBatchView): boolean => batch.disposition === 'pending' && !wcRefused.has(batch.selector);
  const parts: HTMLElement[] = [head, ...view.batches.filter(open).map(wcPending)];
  if (view.manual_follow_up.length > 0) {
    const follow = el('div', 'wc-followup');
    follow.append(el('b', '', 'Manual follow-up required'), wcDetails(view.manual_follow_up.map((id) => `Correction ${id}`)));
    parts.push(follow);
  }
  const past = view.batches.filter((batch) => !open(batch));
  if (past.length > 0) {
    parts.push(wcHistory(past.map((batch) => (wcRefused.has(batch.selector) ? { ...batch, disposition: 'stale' as const } : batch))));
  }
  return parts;
}

// A detail of its job whose read started at since: each refusal of that job recorded before then whose
// selector it no longer lists as pending is over, so the batch's next pending offer has Yes and No
// again. A refusal it still lists as pending, a later one and any other job's stay.
function wcExpire(fresh: JobDetail, since: number): void {
  const key = keyOf(fresh.job);
  const pending = new Set((fresh.workflow_confirmation?.batches ?? []).filter((batch) => batch.disposition === 'pending').map((batch) => batch.selector));
  for (const [selector, refusal] of wcRefused) {
    if (refusal.key === key && refusal.at < since && !pending.has(selector)) {
      wcRefused.delete(selector);
    }
  }
}

// A read of a job's detail, its text asked for now (job-page.js's readDetail): the detail, having
// ended the refusals of its job recorded before now, whichever job is shown when it answers.
async function wcRead(text: Promise<string>): Promise<JobDetail> {
  const since = ++wcClock;
  const detail = payload<JobDetail>(await text);
  wcExpire(detail, since);
  wcReads.add(detail);
  return detail;
}

// The panel drawn again when what it shows changed, hidden and empty without a batch or a follow-up
// or while the shown job's detail loads. job-page.js's renderDetail passes the detail it received:
// a Stream event's ends the refusals it no longer offers (a read's did on its answer, wcRead);
// routing.js's renderJobScreen passes none.
function renderWorkflowConfirmation(fresh?: JobDetail): void {
  if (fresh !== undefined && !wcReads.has(fresh)) {
    wcExpire(fresh, ++wcClock);
  }
  const panel = byId('workflow-confirmation');
  const shown = wcShown();
  const signature = shown === null ? '' : JSON.stringify([shown.key, shown.view, [...wcInFlight], [...wcRefused.keys()]]);
  if (signature === wcDrawn && panel.hidden === (shown === null)) {
    return;
  }
  wcDrawn = signature;
  panel.hidden = shown === null;
  panel.replaceChildren(...(shown === null ? [] : wcBlock(shown.view)));
}

// A click on Yes or No (data-wc: <yes|no>:<selector>) of a pending batch of the shown job, once.
function workflowConfirmationAct(value: string): void {
  const at = value.indexOf(':');
  const answer = value.slice(0, at);
  const selector = value.slice(at + 1);
  const shown = wcShown();
  const pending = shown?.view.batches.some((batch) => batch.selector === selector && batch.disposition === 'pending') === true;
  if (shown === null || !pending || (answer !== 'yes' && answer !== 'no') || wcInFlight.has(selector) || wcRefused.has(selector)) {
    return;
  }
  void wcAnswer(shown.key, selector, answer);
}

// The answer posted (decide), the controls disabled meanwhile; a changed batch loses its controls;
// any other refusal shows on the job's outcome line. The detail is read again after it.
async function wcAnswer(key: string, selector: string, answer: 'yes' | 'no'): Promise<void> {
  wcInFlight.add(selector);
  renderWorkflowConfirmation();
  try {
    await post(`api/jobs/${jobPath(key)}/decide`, { batch_id: selector.slice(selector.lastIndexOf('@') + 1), answer });
  } catch (error) {
    if (error instanceof ActionError && error.code === 'decision_batch_stale') {
      wcRefused.set(selector, { key, at: ++wcClock });
    } else {
      setOutcome(key, { level: 'error', text: error instanceof Error ? error.message : String(error) });
    }
  } finally {
    wcInFlight.delete(selector);
  }
  renderWorkflowConfirmation();
  await refreshDetail(key);
}
