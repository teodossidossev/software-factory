// last-review.js, the panel above the Stream: the last review's comments, to send or dismiss, or the
// result of a completed workflow without an Implementer.
'use strict';

// The panel's two names for a screen reader. The first is also in dashboard.html, the second is also
// the heading of the result.
const LR_LABEL = 'Last review';
const RESULT_LABEL = 'Result';
const LR_PENDING = "the last review's request is out; waiting for its outcome.";
const LR_NONE_CHOSEN = 'choose a comment first.';
const LR_REST_DISMISSED = 'Sending dismisses the comments not chosen.';
const LR_KINDS: ReadonlyArray<readonly [LastReviewComment['kind'], string]> = [['change', 'Changes'], ['question', 'Questions'], ['follow_up', 'Follow-ups']];

// Comment IDs start over each iteration. Scope checkbox picks to the iteration that showed them.
const lrChosen = new Map<string, { iteration: number; ids: Set<string> }>();
let lrDrawn = '';
let lrDrawnKey: string | null = null;

function lastReviewShown(): { key: string; job: JobRow; view: LastReviewView } | null {
  const detail = shownDetail();
  const job = shownJob();
  const view = detail?.last_review;
  if (job === null || view === null || view === undefined) {
    return null;
  }
  return { key: keyOf(job), job, view };
}

function lastReviewChosen(key: string, view: LastReviewView): string[] {
  const entry = lrChosen.get(key);
  if (entry === undefined || entry.iteration !== view.iteration) {
    return [];
  }
  return view.comments.map((comment) => comment.id).filter((id) => entry.ids.has(id));
}

function lastReviewKeep(key: string, view: LastReviewView): Set<string> {
  let entry = lrChosen.get(key);
  if (entry === undefined || entry.iteration !== view.iteration) {
    entry = { iteration: view.iteration, ids: new Set() };
    lrChosen.set(key, entry);
  }
  const shown = new Set(view.comments.map((comment) => comment.id));
  for (const id of [...entry.ids]) {
    if (!shown.has(id)) {
      entry.ids.delete(id);
    }
  }
  return entry.ids;
}

const lastReviewPending = (key: string): boolean =>
  state.pending.has(pendingId('last-review-send', key)) || state.pending.has(pendingId('last-review-dismiss', key));

const lastReviewSendOff = (key: string, job: JobRow): string => (lastReviewPending(key) ? LR_PENDING : availability('say', job));

// Dismiss is independent of whether the job can take a message.
function lastReviewDismissOff(key: string): string {
  if (lastReviewPending(key)) {
    return LR_PENDING;
  }
  const unresolved = state.unresolved.get(key);
  if (unresolved === undefined) {
    return '';
  }
  return unresolved.failed
    ? "the last action's outcome is unknown and the current state could not be loaded."
    : "the last action's outcome is unknown; waiting for the current state.";
}

// Skip redraws for an unchanged view to preserve focus and scroll.
function lastReviewSignature(): string {
  const shown = lastReviewShown();
  if (shown === null) {
    return '';
  }
  const { key, job, view } = shown;
  const unresolved = state.unresolved.get(key);
  return JSON.stringify([key, view, availability('say', job), state.pending.has(pendingId('last-review-send', key)),
    state.pending.has(pendingId('last-review-dismiss', key)), unresolved === undefined ? null : { failed: unresolved.failed }, lastReviewChosen(key, view)]);
}

function lastReviewOff(node: HTMLButtonElement, reason: string): void {
  node.disabled = reason !== '';
  if (reason !== '') {
    node.setAttribute('title', reason);
  } else {
    node.removeAttribute('title');
  }
}

function lastReviewSendChosen(node: HTMLButtonElement, sendOff: string, chosen: number): void {
  node.textContent = `Send chosen (${chosen})`;
  lastReviewOff(node, sendOff !== '' ? sendOff : chosen === 0 ? LR_NONE_CHOSEN : '');
}

function lastReviewItem(comment: LastReviewComment, chosen: readonly string[]): HTMLElement {
  const node = el('li', 'finding');
  node.dataset.id = comment.id;
  const pick = el('input');
  pick.type = 'checkbox';
  pick.checked = chosen.includes(comment.id);
  pick.dataset.lrpick = comment.id;
  pick.setAttribute('aria-label', `Choose ${comment.id}`);
  const path = pathLink(comment.path, null, comment.line);
  path.append(el('span', 'lrline', `:${comment.line}`));
  const problem = el('div', 'problem');
  problem.append(...prose(comment.text));
  node.append(pick, el('span', 'fid', comment.id), path, problem);
  return node;
}

function lastReviewBlock(key: string, job: JobRow, view: LastReviewView): HTMLElement {
  const block = el('div', 'block');
  const head = el('div', 'bh');
  block.append(head);
  if (view.error !== null) {
    head.append(el('span', 'verdict stop', 'Last review failed'), `iteration ${view.iteration}`);
    block.append(el('pre', 'raw', view.error));
    return block;
  }
  const note = el('span', 'lr-note');
  const summary = view.summary ?? '';
  if (summary.trim() === '') {
    note.textContent = 'No note.';
  } else {
    note.append(...prose(summary));
  }
  head.append(el('span', 'verdict fix', 'Last review'), note);
  const acts = el('div', 'lr-acts');
  acts.append(el('span', 'muted', `iteration ${view.iteration} · ${counted(view.comments.length, 'comment')}`));
  block.append(acts);
  if (view.comments.length === 0) {
    block.append(el('div', 'muted', view.sent + view.dismissed === 0 ? 'No comments.' : `No comment left: ${view.sent} sent, ${view.dismissed} dismissed.`));
    return block;
  }
  const chosen = lastReviewChosen(key, view);
  const sendOff = lastReviewSendOff(key, job);
  const dismissOff = lastReviewDismissOff(key);
  const sendChosen = button('btn small primary', '', { lr: 'send-chosen' });
  sendChosen.id = 'lr-send-chosen';
  lastReviewSendChosen(sendChosen, sendOff, chosen.length);
  const dismissAll = button('btn small', 'Dismiss all', { lr: 'dismiss-all' });
  dismissAll.id = 'lr-dismiss-all';
  lastReviewOff(dismissAll, dismissOff);
  const rest = el('span', 'muted lr-rest', LR_REST_DISMISSED);
  rest.id = 'lr-rest';
  sendChosen.setAttribute('aria-describedby', rest.id);
  acts.append(sendChosen, rest, dismissAll);
  for (const [kind, label] of LR_KINDS) {
    const comments = view.comments.filter((comment) => comment.kind === kind);
    if (comments.length > 0) {
      const list = el('ul', 'findings');
      list.append(...comments.map((comment) => lastReviewItem(comment, chosen)));
      block.append(el('h4', 'lr-kind', `${label} (${comments.length})`), list);
    }
  }
  return block;
}

// The texts are the workflow's own words, so they stand as they are, without links or headings.
function workflowResultBlock(job: JobSummary, { result }: OwnWorkflowView): HTMLElement {
  const took = Date.parse(job.updated_at) - Date.parse(job.created_at);
  const block = el('div', 'block');
  const head = el('div', 'bh', RESULT_LABEL);
  head.append(el('span', 'muted light', Number.isFinite(took) ? `Workflow completed in ${dur(took)}.` : 'Workflow completed.'));
  block.append(head);
  if (result !== null) {
    block.append(el('div', 'summary', result));
  }
  if (typeof job.completion_note === 'string' && job.completion_note.trim() !== '') {
    block.append(el('div', 'summary muted', job.completion_note));
  }
  return block;
}

// False when the shown job has no such result. The panel then belongs to the last review again, with
// its label and without the tab stop that leads the keyboard to a long result.
function renderWorkflowResult(panel: HTMLElement): boolean {
  const job = shownDetail()?.job;
  if (job?.state !== 'completed' || job.own_workflow === undefined) {
    if (panel.getAttribute('role') !== null) {
      panel.setAttribute('aria-label', LR_LABEL);
      panel.removeAttribute('role');
      panel.removeAttribute('tabindex');
      panel.classList.remove('result');
      lrDrawn = '';
    }
    return false;
  }
  if (lrDrawnKey !== null) {
    lrChosen.delete(lrDrawnKey);
    lrDrawnKey = null;
  }
  const signature = JSON.stringify([keyOf(job), job.created_at, job.updated_at, job.own_workflow, job.completion_note]);
  if (signature !== lrDrawn || panel.hidden) {
    panel.replaceChildren(workflowResultBlock(job, job.own_workflow));
    panel.setAttribute('aria-label', RESULT_LABEL);
    panel.setAttribute('role', 'region');
    panel.setAttribute('tabindex', '0');
    panel.classList.add('result');
    panel.hidden = false;
    lrDrawn = signature;
  }
  return true;
}

function renderLastReview(): void {
  const panel = byId('last-review');
  if (renderWorkflowResult(panel)) {
    return;
  }
  const shown = lastReviewShown();
  if (shown === null) {
    if (lrDrawnKey !== null) {
      lrChosen.delete(lrDrawnKey);
    }
    if (ui.job !== null) {
      lrChosen.delete(ui.job);
    }
    lrDrawn = '';
    lrDrawnKey = null;
    panel.hidden = true;
    panel.replaceChildren();
    return;
  }
  if (lrDrawnKey !== null && lrDrawnKey !== shown.key) {
    lrChosen.delete(lrDrawnKey);
  }
  lastReviewKeep(shown.key, shown.view);
  const signature = lastReviewSignature();
  if (signature === lrDrawn && !panel.hidden) {
    return;
  }
  const active = document.activeElement;
  const focused = active !== null && panel.contains(active) && hasDataset(active) ? active.dataset : {};
  keepPlace(() => {
    panel.replaceChildren(lastReviewBlock(shown.key, shown.job, shown.view));
    // The Stream's review link focuses the panel.
    panel.setAttribute('tabindex', '-1');
    panel.hidden = false;
  });
  lrDrawn = signature;
  lrDrawnKey = shown.key;
  const { lr, lrpick } = focused;
  [...panel.querySelectorAll<HTMLElement>('[data-lr],[data-lrpick]')]
    .find((node) => (lr !== undefined && node.dataset.lr === lr) || (lrpick !== undefined && node.dataset.lrpick === lrpick))?.focus({ preventScroll: true });
}

function lastReviewCardLine(job: JobRow): HTMLElement[] {
  const comments = job.last_review?.comments;
  if (!WAITING_STATES.includes(job.state) || typeof comments !== 'number' || comments < 1) {
    return [];
  }
  return [el('div', 'meta note', `Review: ${counted(comments, 'comment')}`)];
}

function lastReviewJump(iteration: string): void {
  const shown = lastReviewShown();
  const panel = byId('last-review');
  if (shown === null || panel.hidden || String(shown.view.iteration) !== iteration) {
    toast({ level: 'info', text: "The last review's comments are no longer shown: the job moved on." });
    return;
  }
  endOpening();
  bringToView(panel);
  panel.focus({ preventScroll: true });
}

// Send includes all shown IDs so the server can dismiss the unchosen ones after sending.
function lastReviewAct(value: string): void {
  if (value.startsWith('panel:')) {
    lastReviewJump(value.slice('panel:'.length));
    return;
  }
  const shown = lastReviewShown();
  if (shown === null || shown.view.error !== null) {
    return;
  }
  const { key, job, view } = shown;
  const ids = view.comments.map((comment) => comment.id);
  if (value !== 'send-chosen' && value !== 'dismiss-all') {
    return;
  }
  const send = value === 'send-chosen';
  const posted = send ? lastReviewChosen(key, view) : ids;
  if ((send ? lastReviewSendOff(key, job) : lastReviewDismissOff(key)) !== '' || posted.length === 0) {
    return;
  }
  void run(send ? 'last-review-send' : 'last-review-dismiss', key, { iteration: view.iteration, ids: posted, ...(send ? { shown_ids: ids } : {}) });
}

// Update Send in place to keep focus on the checkbox. Redraw if the panel's view is stale.
function lastReviewPick(id: string, box: HTMLElement): void {
  const shown = lastReviewShown();
  if (shown === null || !shown.view.comments.some((comment) => comment.id === id)) {
    return;
  }
  const { key, job, view } = shown;
  const current = lastReviewSignature() === lrDrawn;
  const ids = lastReviewKeep(key, view);
  // The browser already toggled the checkbox. Record its state so the click isn't undone.
  if ('checked' in box && box.checked === true) {
    ids.add(id);
  } else {
    ids.delete(id);
  }
  const sendChosen = byId('last-review').querySelector<HTMLButtonElement>('#lr-send-chosen');
  if (!current || sendChosen === null) {
    renderLastReview();
    return;
  }
  lastReviewSendChosen(sendChosen, lastReviewSendOff(key, job), lastReviewChosen(key, view).length);
  lrDrawn = lastReviewSignature();
}
