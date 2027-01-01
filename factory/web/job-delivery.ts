// job-delivery.js, the live and archived Merge request screens. Keep the live draft when refreshing status.
'use strict';

const MR_POLL_MS = 30_000;
const LANDING_REFRESH_MS = 5_000;

// Missing delivery data falls back to manual mode.
const NO_DELIVERY: DeliveryView = {
  auto_land: false, update_pending: false, merged_outside_factory: false, mode: 'manual', reason: null, test_passed_at: null, conflict_files: [], steps: [], evidence: { tests: 'not_required', e2e: 'not_required' },
};
const deliveryOf = (detail: JobDetail): DeliveryView => detail.delivery ?? NO_DELIVERY;

const MR_INPUTS: ReadonlyMap<string, MrField> = new Map([['mrTitle', 'title'], ['mrBranch', 'branch'], ['mrBase', 'base'], ['mrBody', 'body']]);

function mrTyped(target: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement): boolean {
  const field = MR_INPUTS.get(target.id);
  if (field === undefined || ui.screen !== 'mr' || state.key === null) {
    return false;
  }
  const m = mrState(state.key);
  m[field] = target.value;
  m.outcome = null;
  renderMrChecks();
  return true;
}

// Push and MR creation require saved text.
const mrUnsaved = (key: string): boolean => {
  const m = MR.get(key);
  return m !== undefined && mrDirty(m);
};

// Reuse the form for the same job and mode so a refresh keeps the draft intact.
function showMr(): void {
  const key = state.key;
  const detail = state.detail;
  if (key === null || detail === null || keyOf(detail.job) !== key || !mrAvailable()) {
    renderMr();
    syncDeliveryTimers();
    return;
  }
  const node = byId('scrMr');
  if ($('mrSide') !== null && node.dataset.key === key && node.dataset.mode === deliveryOf(detail).mode) {
    renderMrChecks();
  } else {
    renderMr();
  }
  syncDeliveryTimers();
  void loadMr(key);
}

function renderMr(): void {
  const key = state.key;
  const detail = state.detail;
  const node = byId('scrMr');
  if (key === null || detail === null || keyOf(detail.job) !== key) {
    return;
  }
  if (!mrAvailable()) {
    node.dataset.key = key;
    node.dataset.mode = '';
    node.replaceChildren(noMr(detail.job));
    placeConfirm();
    return;
  }
  const j = detail.job;
  const m = mrState(key);
  if (!mrLoaded(m)) {
    node.replaceChildren(el('div', 'dempty', m.error !== null ? `Could not read the MR text: ${m.error}` : 'Reading the MR text…'));
    placeConfirm();
    return;
  }
  const v = m.view;
  const delivery = deliveryOf(detail);
  const left = el('div', 'stack');
  left.id = 'mrMain';
  if (delivery.mode === 'automatic') {
    left.append(readOnlyText(m.saved.title, m.saved.body, m.saved.branch, m.saved.base));
  } else {
    left.append(textCard(j, m), ...readyToTestCards(j, detail.ready_to_test));
  }
  // Keep the factory’s internal notes out of the MR text that gets pushed.
  if (v.notes !== '') {
    left.append(notesCard(v.notes));
  }
  const side = el('div', 'stack');
  side.id = 'mrSide';
  const grid = el('div', 'grid');
  grid.append(left, side);
  const form = el('div', 'form2');
  form.append(grid);
  node.dataset.key = key;
  node.dataset.mode = delivery.mode;
  // The actions come back only with the checks, and a question in them can have the focus.
  keepField(() => {
    node.replaceChildren(form);
    renderMrChecks();
  });
}

function notesCard(notes: string): HTMLElement {
  const card = mrCard('Not in the MR text', el('span', 'hint', 'The factory\'s notes for you: they stay on this page and are never committed or pushed.'), md(notes));
  card.id = 'mrNotes';
  return card;
}

function readOnlyText(title: string, body: string, branch: string, base: string): HTMLElement {
  const card = mrCard('The merge request text', branchLine(branch, base));
  card.id = 'mrText';
  const head = el('div', 'mr-title', title);
  head.id = 'mrTitleShown';
  const text = md(body);
  text.id = 'mrPreview';
  card.append(head, text);
  return card;
}

function renderMrChecks(): void {
  syncArchiveQuestion();
  const key = state.key;
  const detail = state.detail;
  const m = key === null ? undefined : MR.get(key);
  if (key === null || m === undefined || !mrLoaded(m) || detail === null || keyOf(detail.job) !== key || $('mrSide') === null) {
    return;
  }
  const delivery = deliveryOf(detail);
  placePreview(detail, delivery.mode !== 'automatic');
  const probs = mrShownProblems(detail.job, m);
  document.querySelectorAll<HTMLElement>('#scrMr [data-err]').forEach((s) => {
    s.textContent = probs.filter((p) => p.field === s.dataset.err).map((p) => p.message).join(' ');
  });
  $('mrEdited')?.replaceChildren(...(mrEdited(m) ? [el('span', 'edited', 'edited by you')] : []));
  const saveRow = $('mrSaveRow');
  keepField(() => {
    saveRow?.replaceChildren(...saveRowNodes(m, probs));
    byId('mrSide').replaceChildren(...(delivery.mode === 'automatic' ? [landingCard(delivery, true)] : [beforeYouPush(detail, delivery, m), actionsCard(detail, m, probs)]));
    placeConfirm();
  });
}

// The question of the actions card

const MR_CONFIRMS: readonly string[] = ['approve', 'mr-create', 'mr-merge', 'archive'];
const MR_OPENERS: Readonly<Record<string, string>> = { approve: 'mr-push-button', 'mr-create': 'mr-open-button', 'mr-merge': 'mr-merge-button', archive: 'archive-button', 'merged-archive': 'merged-archive-button' };
// The ID of the control that opened the question of the card. Null for Job ▾, whose entries go when it closes.
let mrOpener: string | null = null;
function noteMrOpener(action: string): void {
  mrOpener = closestOf(document.activeElement, '.job-more') !== null ? null : MR_OPENERS[action] ?? null;
}

// A question that is gone gives the focus back on its own screen only. Another page places the focus itself.
function focusMrOpener(asked: { action: string; key: string }): void {
  if (ui.screen !== 'mr' || ui.job !== asked.key || state.key !== asked.key || !(MR_CONFIRMS.includes(asked.action) || asked.action === 'merged-archive')) {
    return;
  }
  // The Board can have a newer state than the drawn card, whose button then goes with the next detail.
  const gone = asked.action === 'merged-archive' && !archiveStands({ key: asked.key, run: latestJob(asked.key)?.created_at ?? '' });
  const opener = gone ? null : mrOpener === null ? jobMenuToggle() : $(mrOpener);
  (opener !== null && !isDisabled(opener) ? opener : $('mrActions') ?? byId('jhead').querySelector<HTMLElement>('[data-goto="mr"]'))?.focus();
}

// An open confirmation stands in the slot of the Merge request screen when that screen asks, otherwise at
// the end of the record, right above the message row. Closed, it waits in the composer. Keep the element,
// because a redraw of the Merge request screen detaches it before it can be placed again.
let confirmBox: HTMLElement | null = null;
function placeConfirm(): void {
  const confirm = (confirmBox ??= byId('confirm'));
  if (state.confirm === null) {
    if (confirm.parentNode !== byId('composer')) {
      byId('planner-copy-text').after(confirm);
    }
    return;
  }
  const slot = (ui.screen === 'mr' && MR_CONFIRMS.includes(state.confirm.action) ? $('mrConfirmSlot') : null) ?? byId('stream-confirm-slot');
  if (confirm.parentNode === slot) {
    return;
  }
  slot.append(confirm);
  // A question that waits for its answer comes into sight, also after a change of tabs.
  if (streamShown()) {
    endOpening();
    bringToView(confirm);
  }
}

function closeArchiveQuestion(back = false): void {
  const asked = archiveAsked();
  if (asked === null) {
    return;
  }
  const held = back || holdsFocus($('archive-question'));
  setArmed(null);
  if (held) {
    focusMrOpener({ action: 'merged-archive', key: asked.key });
  }
}

function syncArchiveQuestion(): void {
  const asked = archiveAsked();
  if (asked !== null && !archiveStands(asked)) {
    closeArchiveQuestion();
  }
}

// The page of a destination takes the focus.
function leaveMrQuestion(): void {
  const asked = archiveAsked();
  if (asked !== null && (ui.screen !== 'mr' || ui.job !== asked.key)) {
    setArmed(null, false);
  }
}

// Escape answers an open question before it leaves the screen.
function escapeQuestion(): boolean {
  const { confirm } = state;
  if (confirm !== null) {
    closeConfirm();
    focusMrOpener(confirm);
  } else if (archiveAsked() !== null) {
    closeArchiveQuestion(true);
  } else {
    return false;
  }
  return true;
}

// Show the commit the push request will approve, when known and before the branch is pushed.
function mrActionBlock(node: HTMLButtonElement, hint: HTMLElement | string | null): HTMLElement {
  const block = el('div', 'mr-act');
  block.append(node, ...(['open', 'push', 'push-as-is'].includes(node.dataset.mr ?? '') && state.key !== null && state.detail?.job.state !== 'pushed' ? approvedCommitTag(state.key, node.dataset.mr === 'push-as-is') : []));
  if (hint !== null) {
    block.append(typeof hint === 'string' ? el('span', 'hint', hint) : hint);
  }
  const reason = node.disabled ? node.getAttribute('title') ?? '' : '';
  if (reason !== '') {
    block.append(el('span', 'mr-off', `Off: ${reason}`));
  }
  return block;
}

function mrButton(className: string, label: string, action: string, reason: string): HTMLButtonElement {
  const node = button(className, label, { mr: action });
  node.id = `mr-${action}-button`;
  node.disabled = reason !== '';
  if (reason !== '') {
    node.setAttribute('title', reason);
  }
  return node;
}

function pushHint(text: string, branch: string, rest: string): HTMLElement {
  const hint = el('span', 'hint');
  hint.append(document.createTextNode(`${text} `), el('code', '', branch), document.createTextNode(` ${rest}`));
  return hint;
}

function deliverReason(j: JobRow, m: LoadedMr, probs: readonly MrProblem[], action: string): string {
  if (probs.length > 0) {
    return 'fix the problems of the text first.';
  }
  if (m.busy !== null) {
    return 'wait for the save to end.';
  }
  if (state.confirm !== null) {
    return CONFIRM_OPEN;
  }
  return availability(action, j);
}

function actionsCard(detail: JobDetail, m: LoadedMr, probs: readonly MrProblem[]): HTMLElement {
  const j = detail.job;
  const key = keyOf(j);
  const card = el('div', 'card2 mr-actions');
  card.id = 'mrActions';
  card.setAttribute('tabindex', '-1');
  const slot = el('div', 'mr-confirm');
  slot.id = 'mrConfirmSlot';
  card.append(slot);
  // A question has the card to itself. placeConfirm puts a confirmation into the slot.
  if (archiveAsked()?.key === key) {
    slot.append(archiveQuestion(j));
    return card;
  }
  if (state.confirm?.key === key && MR_CONFIRMS.includes(state.confirm.action)) {
    return card;
  }
  const off = mrOff(j);
  const outcome = state.outcomes.get(key) ?? null;
  const pushedBranch = typeof j.continues === 'string' ? j.continues : m.saved.branch;
  // Show a failed push even when its action is disabled so the user can see why.
  if ((canApprove(j) || j.stop_code === 'mr_push_failed') && !(j.state === 'handed_over' && hasMr(j))) {
    if (off === '') {
      card.append(mrActionBlock(mrButton('btn primary wide', 'Open merge request', 'open', deliverReason(j, m, probs, 'mr-create')),
        pushHint('Pushes', pushedBranch, `and opens a merge request into ${m.saved.base} with this text.`)));
    } else {
      card.append(mrActionBlock(mrButton('btn primary wide', 'Push branch only', 'push', deliverReason(j, m, probs, 'approve')),
        pushHint('Pushes', pushedBranch, `to origin. The factory cannot open the merge request: ${off}`)));
    }
    if (outcome?.level === 'error' && outcome.text.startsWith('branch_changed:')) {
      card.append(mrActionBlock(mrButton('btn', 'Push it as it is', 'push-as-is', deliverReason(j, m, [], 'approve')), 'The tip of the branch was edited by hand: this pushes it as it is.'));
    }
  }
  if (j.state === 'ready_for_human_review') {
    const handover = actionButton(j, 'handover', ACTION_LABELS.handover!, 'btn');
    const block = mrActionBlock(handover, "Puts the branch in your IDE's checkout instead; you push from there.");
    const refusal = handover.disabled ? '' : handoverReason(j);
    if (refusal !== '') {
      block.append(el('span', 'hint mr-why', refusal));
    }
    card.append(...readyMr(j), el('hr'), block, mrActionBlock(archiveAsMerged(j), 'Its changes are merged another way: the job is archived.'));
  }
  if (j.state === 'handed_over') {
    card.append(el('hr'));
    if (hasMr(j)) {
      card.append(...recordedMr(j));
    } else {
      card.append(mrActionBlock(actionButton(j, 'handed-done', 'I opened the MR', 'btn'), 'You pushed from your IDE and opened the merge request: the factory finds your push on origin.'), refreshBlock(j));
    }
    card.append(mrActionBlock(actionButton(j, 'merged-archive', ACTION_LABELS['merged-archive']!, 'btn'), 'Its changes are merged another way: the job is archived.'));
  }
  if (j.state === 'pushed') {
    card.append(...pushedActions(j, m, probs));
  }
  if (outcome !== null && outcome.level !== 'pending') {
    // Keep the returned link inert for copying.
    const line = el('div', `status ${outcome.level}`, typeof outcome.link === 'string' ? `${outcome.text} ${outcome.link}` : outcome.text);
    line.id = 'mrOutcome';
    card.append(line);
  } else if (outcome?.level === 'pending') {
    card.append(el('div', 'status pending', outcome.text));
  }
  if (card.children.length === 1 && j.state !== 'pushed') {
    card.append(el('p', 'muted', m.view.readonly_reason ?? `Nothing to push while the job is ${j.state}.`));
  }
  return card;
}

function pushedActions(j: JobRow, m: LoadedMr, probs: readonly MrProblem[]): HTMLElement[] {
  const parts: HTMLElement[] = [];
  const off = mrOff(j);
  if (!hasMr(j)) {
    parts.push(off === ''
      ? mrActionBlock(mrButton('btn primary wide', 'Open merge request', 'open', deliverReason(j, m, probs, 'mr-create')),
        `The branch is pushed; this opens the merge request into ${m.saved.base} without pushing it again.`)
      : el('p', 'muted', `The branch is pushed. Open the merge request by hand: ${off}`), refreshBlock(j));
  } else if (j.mr.state === 'merged') {
    return recordedMr(j);
  } else {
    parts.push(...recordedMr(j));
  }
  parts.push(el('hr'), mrActionBlock(archiveAsMerged(j), 'Its changes are on the target already: the job is archived.'));
  return parts;
}

function recordedMr(j: JobRow & { mr: JobMr }): HTMLElement[] {
  const key = keyOf(j);
  // Include the run start so a restarted job cannot inherit its predecessor’s status.
  const status = state.mrStatus.get(`${key}@${j.created_at}`);
  const parts: HTMLElement[] = [mrHost(j)];
  if (j.mr.state === 'merged') {
    if (j.state === 'pushed') {
      parts.push(mrActionBlock(actionButton(j, 'archive', 'Archive', 'btn primary wide'), 'The merge request is merged: the job leaves the board, the branch stays.'));
    }
    return parts;
  }
  if (j.mr.state === 'open') {
    // Merge needs a cached yes from the host for this exact open MR and run.
    // A status read in progress blocks Merge until the new answer arrives.
    const merge = actionButton(j, 'mr-merge', 'Merge…', 'btn primary wide');
    const current = status !== undefined && status.number === j.mr.number && status.state === 'open';
    const gate = state.pending.has(pendingId('mr-status', key)) ? 'its status is being read from the host.'
      : !current ? 'the host has not said yet whether it can be merged: Refresh MR status reads it.'
        : status.mergeable === false ? `the host says it cannot be merged${typeof status.reason === 'string' ? `: ${status.reason}` : ''}.`
          : status.mergeable !== true ? 'the host does not know yet whether it can be merged: Refresh MR status reads it again.' : '';
    if (!merge.disabled && gate !== '') {
      merge.disabled = true;
      merge.setAttribute('title', gate);
    }
    parts.push(mrActionBlock(merge, `Merges it into ${j.base} on the Git host, as a merge commit.`));
  }
  return [...parts, refreshBlock(j)];
}

function refreshBlock(j: JobRow): HTMLElement {
  const off = state.pending.has(pendingId('mr-status', keyOf(j))) ? PENDING_REASONS['mr-status'] ?? 'its request is out.' : mrOff(j);
  return mrActionBlock(mrButton('btn', 'Refresh MR status', 'refresh', off), hasMr(j) ? 'Read every 30 seconds while this screen shows.' : 'Looks the branch up on the host; read every 30 seconds while this screen shows.');
}

function landingRail(delivery: DeliveryView): HTMLElement[] {
  const rail = el('ol', 'rail');
  rail.id = 'landingRail';
  for (const step of delivery.steps) {
    const item = el('li', `rstep ${step.state}`);
    const body = el('div', 'rbody');
    body.append(el('b', '', step.label));
    // Only a proved test pass gets a pass time.
    const time = delivery.evidence.tests === 'passed' && step.label === 'Tests passed' && typeof delivery.test_passed_at === 'string' ? clock(delivery.test_passed_at) : '';
    const detail = step.detail ?? (time === '' ? null : time);
    if (detail !== null) {
      body.append(el('span', 'rdetail', detail));
    }
    item.append(el('span', 'rdot'), body);
    if (step.state === 'current') {
      item.setAttribute('aria-current', 'step');
    }
    rail.append(item);
  }
  const parts: HTMLElement[] = [rail];
  if (delivery.conflict_files.length > 0) {
    const files = el('div', 'rconflicts', `Files in conflict (${delivery.conflict_files.length}): `);
    delivery.conflict_files.forEach((file, index) => files.append(...(index > 0 ? [document.createTextNode(', ')] : []), el('code', '', file)));
    parts.push(files);
  }
  return parts;
}

function landingCard(delivery: DeliveryView, live: boolean): HTMLElement {
  const automatic = delivery.steps.length > 0;
  const title = delivery.merged_outside_factory ? 'Merged outside the factory' : live ? 'The factory lands it on its own' : automatic ? 'The factory landed it on its own' : 'Landed by hand';
  const card = mrCard(title, ...(automatic ? landingRail(delivery) : []));
  card.id = 'mrLanding';
  if (live) {
    card.append(el('p', 'hint', 'This workspace lands its own jobs. To stop it, use Stop in the Job menu.'));
  } else if (delivery.update_pending) {
    card.append(el('p', 'hint', 'The factory is still updating its install; this page reads it again every five seconds.'));
  } else if (!automatic) {
    card.append(el('p', 'hint', delivery.reason ?? 'The merge request was pushed and merged by hand.'));
  }
  return card;
}

const confirmOpened = (): string | null => state.confirm?.action ?? null;

// Save edits before asking for approval because a save can rewrite the prepared commit.
// Edits made during the save keep the draft dirty, so wait for another save before confirming.
async function mrDeliver(key: string, action: 'approve' | 'mr-create', asIs = false): Promise<void> {
  const m = mrState(key);
  const job = state.detail?.job ?? null;
  if (job === null || keyOf(job) !== key || !mrLoaded(m) || m.busy !== null || state.confirm !== null || archiveAsked() !== null) {
    return;
  }
  if (m.view.editable && mrDirty(m) && !(await mrSave(key))) {
    return;
  }
  const now = state.detail?.job ?? null;
  if (now === null || keyOf(now) !== key || state.key !== key || ui.screen !== 'mr' || !mrLoaded(m) || mrDirty(m) || mrShownProblems(now, m).length > 0) {
    return;
  }
  openConfirm(action);
  if (asIs && confirmOpened() === 'approve') {
    byIdAs('as-is', 'input').checked = true;
    mrOpener = 'mr-push-as-is-button';
    renderConfirmButton();
  }
}

function mrAction(a: string | undefined): void {
  const key = state.key;
  if (key === null || ui.screen !== 'mr') {
    return;
  }
  if (a === 'save') {
    void mrSave(key);
  } else if (a === 'reset') {
    void mrReset(key);
  } else if (a === 'open') {
    void mrDeliver(key, 'mr-create');
  } else if (a === 'push' || a === 'push-as-is') {
    void mrDeliver(key, 'approve', a === 'push-as-is');
  } else if (a === 'refresh') {
    refreshMrStatus(key);
  } else if (a === 'archive-cancel') {
    closeArchiveQuestion(true);
  }
}

function mrTab(target: HTMLElement): void {
  const m = state.key === null ? undefined : MR.get(state.key);
  if (m?.view) {
    if (target.dataset.mrtab !== undefined) {
      m.tab = target.dataset.mrtab === 'preview' ? 'preview' : 'edit';
      m.showChanges = false;
    } else {
      m.showChanges = target.dataset.mrdiff === 'on' ? true : !m.showChanges;
    }
    renderMr();
  }
}

// MR status polling.

// Manual refresh and polling share a pending read so their results cannot race.
const MR_READS = new Map<string, Promise<void>>();
interface MrPoll { key: string; run: string; timer: ReturnType<typeof setTimeout> | null }
let mrPoll: MrPoll | null = null;
let landingTimer: ReturnType<typeof setTimeout> | null = null;

const mrShown = (key: string): boolean => ui.screen === 'mr' && state.key === key && !byId('job').hidden && document.visibilityState !== 'hidden';

function mrPollWanted(detail: JobDetail): boolean {
  if (!mrShown(keyOf(detail.job)) || !mrAvailable() || deliveryOf(detail).mode !== 'manual') {
    return false;
  }
  const j = detail.job;
  return mrOff(j) === '' && (j.state === 'handed_over' || j.state === 'pushed') && (!hasMr(j) || j.mr.state === 'open');
}

// Skip automatic reads when the server requires the remote user to type the ticket.
// A failed read clears the cached status so it cannot authorize Merge.
function readMrStatus(key: string, run: string): Promise<void> {
  const held = MR_READS.get(key);
  if (held !== undefined) {
    return held;
  }
  const id = pendingId('mr-status', key);
  if (state.pending.has(id) || (state.remote && (state.detail?.confirm_actions ?? []).includes('mr-status'))) {
    return Promise.resolve();
  }
  state.pending.add(id);
  renderMrChecks();
  const read = (async () => {
    try {
      const result = await post(`api/jobs/${jobPath(key)}/mr-status`, {});
      noteMrRead(key, run, actionResult(result));
    } catch { // status request failed, so drop the old host approval
      state.mrStatus.delete(`${key}@${run}`);
    }
    state.pending.delete(id);
    MR_READS.delete(key);
    renderMrChecks();
    await refreshDetail(key);
  })();
  MR_READS.set(key, read);
  return read;
}

function refreshMrStatus(key: string): void {
  if (MR_READS.has(key)) {
    return;
  }
  void run('mr-status', key, {});
  renderMrChecks();
}

// Bind the MR poll to this run so restarting the job replaces its poll.
function syncDeliveryTimers(): void {
  const detail = state.detail;
  const wanted = detail !== null && mrPollWanted(detail);
  if (mrPoll !== null && (detail === null || !wanted || mrPoll.key !== keyOf(detail.job) || mrPoll.run !== detail.job.created_at)) {
    if (mrPoll.timer !== null) {
      clearTimeout(mrPoll.timer);
    }
    mrPoll = null;
  }
  if (detail !== null && wanted && mrPoll === null) {
    const poll: MrPoll = { key: keyOf(detail.job), run: detail.job.created_at, timer: null };
    mrPoll = poll;
    void pollMrStatus(poll);
  }
  const automatic = detail !== null && mrShown(keyOf(detail.job)) && deliveryOf(detail).mode === 'automatic';
  if (!automatic && landingTimer !== null) {
    clearTimeout(landingTimer);
    landingTimer = null;
  }
  if (automatic && landingTimer === null) {
    const key = keyOf(detail.job);
    landingTimer = setTimeout(() => {
      landingTimer = null;
      if (mrShown(key)) {
        void refreshDetail(key).then(syncDeliveryTimers);
      }
    }, LANDING_REFRESH_MS);
  }
  syncArchiveTimer();
}

async function pollMrStatus(poll: MrPoll): Promise<void> {
  await readMrStatus(poll.key, poll.run);
  if (mrPoll !== poll || poll.timer !== null) {
    return;
  }
  poll.timer = setTimeout(() => {
    poll.timer = null;
    if (mrPoll === poll && state.detail !== null && mrPollWanted(state.detail)) {
      void pollMrStatus(poll);
    } else {
      syncDeliveryTimers();
    }
  }, MR_POLL_MS);
}

// The page of an archived run: its merge request, or the results of its steps (archived-results.js).

interface ArchivedShown {
  workspace: string;
  ticket: string;
  run: string;
  // The last answer. It stays while a later read fails.
  view: ArchivedMrView | ArchivedResultsView | null;
  error: string | null;
  load: object | null;
  timer: ReturnType<typeof setTimeout> | null;
}
let archived: ArchivedShown | null = null;

const archivedMr = (view: ArchivedShown['view']): ArchivedMrView | null => (view === null || 'kind' in view ? null : view);
const archivedHash = (shown: Pick<ArchivedShown, 'workspace' | 'ticket' | 'run'>): string => `archive/${encodeURIComponent(shown.workspace)}/${encodeURIComponent(shown.ticket)}/${encodeURIComponent(shown.run)}/mr`;

// Return false for an unrelated hash or malformed URL escape.
function archiveRoute(raw: string): boolean {
  const match = /^archive\/([^/]+)\/([^/]+)\/([^/]+)\/mr$/.exec(raw);
  if (match === null) {
    return false;
  }
  let parts: string[];
  try {
    parts = [match[1] ?? '', match[2] ?? '', match[3] ?? ''].map(decodeURIComponent);
  } catch { // a malformed escape: the hash names no archived run
    return false;
  }
  const [workspace = '', ticket = '', run = ''] = parts;
  if (ui.screen !== 'archive-mr' || archived?.workspace !== workspace || archived.ticket !== ticket || archived.run !== run) {
    openArchivedMr(workspace, ticket, run);
  }
  return true;
}

function openArchivedMr(workspace: string, ticket: string, run: string): void {
  if (ui.job !== null) {
    leaveJob();
  }
  if (state.drawer !== null) {
    hideDrawer();
  }
  ui.screen = 'archive-mr';
  ui.job = null;
  ui.ticket = null;
  ui.pending = false;
  byId('board').hidden = true;
  byId('job').hidden = true;
  byId('ticket').hidden = true;
  leavePages();
  if (archived !== null) {
    leaveArchived(archived);
  }
  archived = { workspace, ticket, run, view: null, error: null, load: null, timer: null };
  byId('archived-mr').hidden = false;
  renderArchivedMr();
  setHash();
  byId('archived-mr').querySelector<HTMLElement>('[data-back]')?.focus();
  void loadArchivedMr(archived);
}

function leaveArchived(shown: ArchivedShown): void {
  if (shown.timer !== null) {
    clearTimeout(shown.timer);
  }
  if (shown.view !== null && 'kind' in shown.view) {
    leaveArchivedResults(shown);
  }
}

function syncArchivedPage(): void {
  const page = $('archived-mr');
  if (page !== null) {
    page.hidden = ui.screen !== 'archive-mr';
  }
  if (ui.screen !== 'archive-mr' && archived !== null) {
    leaveArchived(archived);
    archived = null;
  }
}

// Only the latest read for the shown archive counts, can redraw it or schedule another read.
async function loadArchivedMr(shown: ArchivedShown): Promise<void> {
  const token = {};
  shown.load = token;
  let view = shown.view;
  let failure: string | null = null;
  try {
    view = payload<ArchivedMrView | ArchivedResultsView>(await getText(`api/jobs/${jobPath(`${shown.workspace}/${shown.ticket}`)}/archived-mr?run=${encodeURIComponent(shown.run)}`));
  } catch (error) {
    failure = errorMessage(error);
  }
  if (shown.load !== token || archived !== shown) {
    return;
  }
  shown.view = view;
  shown.error = failure;
  shown.load = null;
  renderArchivedMr();
  syncArchiveTimer();
}

// Skip the read if the archive timer fires in a hidden tab. Visibility can trigger a read.
// Skip it also while a read runs, such as Retry's: that one sets the next timer when it ends.
// An answer with nothing pending cancels the timer.
function syncArchiveTimer(): void {
  const shown = archived;
  if (shown === null) {
    return;
  }
  const pending = (): boolean => archivePending(archivedMr(shown.view));
  if (shown.timer !== null && !pending()) {
    clearTimeout(shown.timer);
    shown.timer = null;
  }
  if (shown.timer !== null || ui.screen !== 'archive-mr' || document.visibilityState === 'hidden' || !pending()) {
    return;
  }
  shown.timer = setTimeout(() => {
    shown.timer = null;
    if (archived === shown && shown.load === null && pending() && ui.screen === 'archive-mr' && document.visibilityState !== 'hidden') {
      void loadArchivedMr(shown);
    }
  }, LANDING_REFRESH_MS);
}

// The ID keeps the focus over a redraw. Two of these can stand on one page.
function archivedRetry(id: string): HTMLButtonElement {
  const retry = button('btn small', 'Retry');
  retry.id = id;
  retry.addEventListener('click', () => {
    if (archived !== null && archived.load === null) {
      void loadArchivedMr(archived);
    }
  });
  return retry;
}

function renderArchivedMr(): void {
  const shown = archived;
  const page = $('archived-mr');
  if (shown === null || page === null) {
    return;
  }
  const { view, error } = shown;
  const crumbs = el('nav', 'crumbs');
  crumbs.setAttribute('aria-label', 'Breadcrumb');
  crumbs.append(button('linkish back', 'Board', { back: '' }), el('span', 'muted', '›'), el('span', '', shown.ticket));
  const head = el('div', 'arc-head');
  const what = view === null ? 'an archived run' : 'kind' in view ? 'results of an archived run' : 'the merge request of an archived run';
  head.append(crumbs, el('h2', '', `${shown.ticket}: ${what}`), el('p', 'lede', `The run started ${localTime(shown.run)} in ${shown.workspace}; the job is archived.`));
  const form = el('div', 'form2');
  form.append(head);
  if (view !== null) {
    form.append('kind' in view ? archivedResultsBody(view, archivedRetry('arc-retry-results')) : archivedMrBody(view));
  } else if (error === null) {
    form.append(el('div', 'dempty', 'Reading the archived run…'));
  }
  const focused = document.activeElement?.id ?? '';
  redrawArchived(page, form);
  // The other controls have their IDs by their place among each other, so this one comes after them.
  if (error !== null) {
    const why = el('p', 'err-text calm', `The archived run cannot be read: ${error}. It may have been removed from the state folder.`);
    why.setAttribute('role', 'status');
    head.append(archivedFailure(why, archivedRetry('arc-retry')));
  }
  if (focused.startsWith('arc-retry')) {
    ($(focused) ?? form.querySelector<HTMLElement>('[data-back]'))?.focus();
  }
}

function archivedMrBody(view: ArchivedMrView): HTMLElement {
  const left = el('div', 'stack');
  if (view.text === null) {
    left.append(mrCard('The merge request text', branchLine(view.branch, view.base), el('p', 'muted', 'The run kept no MR text: it ended before Clean wrote one.')));
  } else {
    const [title = '', ...rest] = view.text.replace(/\r/g, '').split('\n');
    left.append(readOnlyText(title, rest.join('\n').replace(/^\n+/, ''), view.branch, view.base));
  }
  if (view.notes !== '') {
    left.append(notesCard(view.notes));
  }
  const side = el('div', 'stack');
  side.append(landingCard(view.delivery, false));
  if (view.mr !== null) {
    side.append(mrCard('Merge request', el('div', '', `#${view.mr.number}, ${view.mr.state}`), mrLink(view.mr), ...messageLines(view)));
  } else {
    side.append(...messagesCard(view));
  }
  const grid = el('div', 'grid');
  grid.append(left, side);
  return grid;
}

function onDeliveryVisibility(): void {
  syncDeliveryTimers();
  if (document.visibilityState !== 'hidden' && archived !== null && archived.timer === null && archivePending(archivedMr(archived.view))) {
    void loadArchivedMr(archived);
  }
}
