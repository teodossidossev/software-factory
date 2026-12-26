// workflow-confirmation.js, render workflow proposals and their confirmation history on the job page.
// A stale refusal blocks another click until a fresh detail stops listing the batch as pending.
'use strict';

const wcInFlight = new Set<string>();
const wcRefused = new Map<string, { key: string; at: number }>();
// Record refusals on receipt and reads on start. Stream details count on arrival.
let wcClock = 0;
// Mark fetched details so rendering them cannot expire refusals that arrived during the fetch.
const wcReads = new WeakSet<JobDetail>();
// Keep the DOM when the signature matches so open folds and focus survive.
let wcDrawn = '';

// Use resolved handlers because a workflow can give any local action ID to a handler.
const WC_HANDLERS: Readonly<Record<string, string>> = {
  settle_findings: 'Settle the disputed findings', rerun_review: 'Run the review again', accept: 'Accept and go on', skip: 'Skip the simplification',
  simplify: 'Apply the simplification', retry: 'Retry the check', stop: 'Stop the job', select_comments: 'Fix the selected review comments',
};

function wcActionText(proposal: Pick<WorkflowDecisionBatchView['proposals'][number], 'handler'>): string {
  const { handler } = proposal;
  if (handler === null) {
    return 'An action the request no longer offers';
  }
  const words = Object.hasOwn(WC_HANDLERS, handler) ? WC_HANDLERS[handler]! : handler.replaceAll('_', ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function wcShown(): { key: string; view: WorkflowConfirmationView } | null {
  const detail = state.detail !== null && keyOf(state.detail.job) === state.key ? state.detail : null;
  const view = detail?.workflow_confirmation ?? null;
  return detail === null || view === null || (view.batches.length === 0 && view.manual_follow_up.length === 0) ? null : { key: keyOf(detail.job), view };
}

function wcDetails(lines: readonly string[]): HTMLElement {
  const fold = el('details', 'wc-details');
  const list = el('ul', 'wc-ids');
  list.append(...lines.map((line) => el('li', '', line)));
  fold.append(el('summary', '', 'Details'), list);
  return fold;
}

const wcIds = (batch: WorkflowDecisionBatchView): string[] => [
  `Selector: ${batch.selector}`, ...batch.proposals.map((each) => `Request ${each.request_id}, action ${each.action}, head ${each.head ?? 'none'}`),
];

// Render the proposal reason and payload as text so neither can insert page markup.
function wcProposal(proposal: WorkflowDecisionBatchView['proposals'][number]): HTMLElement {
  const item = el('li', 'wc-proposal');
  item.append(el('b', 'wc-action', wcActionText(proposal)), el('p', 'wc-reason', proposal.reason));
  if (proposal.payload !== null) {
    item.append(el('pre', 'wc-payload', JSON.stringify(proposal.payload)));
  }
  return item;
}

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
  box.append(list, el('p', 'wc-ask', batch.kind === 'urgent' ? 'Approve this proposal?' : 'Approve these proposals?'), acts, wcDetails(wcIds(batch)));
  return box;
}

function wcOutcome(batch: WorkflowDecisionBatchView): string {
  if (batch.receipt !== null) {
    return `${batch.receipt.answer === 'yes' ? 'Yes' : 'No'} · ${localTime(batch.receipt.answered_at)}`;
  }
  return batch.disposition === 'manual' ? 'Manual resolution' : 'Proposal changed';
}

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

// A fetch started before the refusal cannot clear it, even if it finishes later.
// Require a newer detail from the same job with the batch absent or no longer pending.
function wcExpire(fresh: JobDetail, since: number): void {
  const key = keyOf(fresh.job);
  const pending = new Set((fresh.workflow_confirmation?.batches ?? []).filter((batch) => batch.disposition === 'pending').map((batch) => batch.selector));
  for (const [selector, refusal] of wcRefused) {
    if (refusal.key === key && refusal.at < since && !pending.has(selector)) {
      wcRefused.delete(selector);
    }
  }
}

// Timestamp before awaiting text. Expire refusals even if the job is no longer shown.
async function wcRead(text: Promise<string>): Promise<JobDetail> {
  const since = ++wcClock;
  const detail = payload<JobDetail>(await text);
  wcExpire(detail, since);
  wcReads.add(detail);
  return detail;
}

// Stream details have no read timestamp. Process them on arrival.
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

// A stale refusal hides the controls immediately while the detail refreshes.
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
