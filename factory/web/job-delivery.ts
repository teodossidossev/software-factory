// job-delivery.js, a dashboard script (DASHBOARD_SCRIPTS in src/dashboard.ts) right after
// job-screens.js, built from web/job-delivery.ts into dist/web/: the job's Merge request screen and
// the archived run's. Manual: the text with its checks and Save, "Before you push" and the one main
// action (Open merge request, or Push branch only without a Git host), the merge request's status read
// every 30 seconds while it is open, its Merge and the Archive after it. Automatic (the workspace
// lands its own jobs): the read-only text and the landing's rail, read again every five seconds. The
// draft's state, its reads and its saves are job-screens.js's (mrState, loadMr, mrSave, mrReset). A
// classic script, loaded in order with defer, sharing the page's globals with the others. This file
// has no import or export on purpose: the compiler keeps it a script, so its top-level names stay
// the page's globals.
'use strict';

// How often an open merge request's status is read while its screen shows, and how often an
// automatic landing's detail (and a pending archived update) is read again.
const MR_POLL_MS = 30_000;
const LANDING_REFRESH_MS = 5_000;

// A job's delivery when its detail has none (older fixtures): manual, nothing known.
const NO_DELIVERY: DeliveryView = {
  auto_land: false, update_pending: false, mode: 'manual', reason: null, test_passed_at: null, conflict_files: [], steps: [], evidence: { tests: 'not_required', e2e: 'not_required' },
};
const deliveryOf = (detail: JobDetail): DeliveryView => detail.delivery ?? NO_DELIVERY;

// The actions a confirmation opened on this screen asks for, in place (the composer's otherwise).
const MR_CONFIRMS: readonly string[] = ['approve', 'mr-create', 'mr-merge', 'archive'];

// The Merge request screen's fields and the draft's field each one types into.
const MR_INPUTS: ReadonlyMap<string, MrField> = new Map([['mrTitle', 'title'], ['mrBranch', 'branch'], ['mrBase', 'base'], ['mrBody', 'body']]);

// Typing in a field of the screen: the draft and the checks after it; false for any other field.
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

// Whether the job's MR text has changes not saved yet (a push or a merge request waits for the save).
const mrUnsaved = (key: string): boolean => {
  const m = MR.get(key);
  return m !== undefined && mrDirty(m);
};

// The screen of the selected job: "No merge request yet" before Clean, else its last view at once
// (the form kept when it is already drawn in the same mode, so a refresh of the job does not take
// the typing away) and a fresh read.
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

// The screen before Clean: what is missing and when the factory writes it.
function noMrYet(): HTMLElement {
  const box = el('div', 'dempty mr-none');
  box.append(el('b', '', 'No merge request yet'), el('p', '', 'The factory writes the merge request text at Clean, once the reviews are clean or you accept the iteration. It shows here then.'));
  return box;
}

// The screen (the prototype's renderMr): the text on the left (the form, or the read-only text of
// an automatic landing), the ready-to-test hand-over and the factory's notes under it; the side
// panel and the Preview card drawn by renderMrChecks.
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
    node.replaceChildren(noMrYet());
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
  // The factory's notes (the nits not applied, the skipped simplifications, the review findings not
  // fixed, an Accept over a stop): under the text, never in it.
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
  keepField(() => node.replaceChildren(form));
  renderMrChecks();
}

// The factory's notes in their own card, verbatim.
function notesCard(notes: string): HTMLElement {
  const card = mrCard('Not in the MR text', el('span', 'hint', 'The factory\'s notes for you: they stay on this page and are never committed or pushed.'), md(notes));
  card.id = 'mrNotes';
  return card;
}

// The text read only (an automatic landing, an archived run): the title in bold and the description drawn.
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

// What follows the draft as it is typed or the job refreshed: the Preview card, the .bad lines,
// "edited by you", the row of Save and the side panel; the confirmation in its place.
function renderMrChecks(): void {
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

// "Before you push": why the job was not handed over, the one reason it stays with the user, the
// missing proof, the accepted failures and findings; with none of them, clean reviews and proved
// passes, "Nothing needs your attention". Then the ## Testing lines and the way to the changes.
function beforeYouPush(detail: JobDetail, delivery: DeliveryView, m: LoadedMr): HTMLElement {
  const j = detail.job;
  const card = mrCard('Before you push');
  card.id = 'mrAttention';
  const lines: HTMLElement[] = [];
  if (j.handoff_skipped !== null && typeof j.handoff_skipped === 'object') {
    lines.push(el('li', '', `Not handed over to your IDE: ${j.handoff_skipped.message}`));
  }
  if (delivery.reason !== null) {
    lines.push(el('li', '', delivery.auto_land ? `The factory leaves this one to you: ${delivery.reason}` : delivery.reason));
  }
  for (const check of ['tests', 'e2e'] as const) {
    const words = PROOF_WORDS[check][delivery.evidence[check]];
    if (words !== '') {
      lines.push(el('li', delivery.evidence[check] === 'accepted_failure' ? 'proof accepted' : 'proof', words));
    }
  }
  const accepted = acceptedFindings(detail);
  if (accepted.length > 0) {
    const item = el('li', '', `You accepted ${counted(accepted.length, 'finding')}:`);
    const list = el('ol', 'review-items');
    list.append(...accepted.map((finding) => itemEntry({ ...finding, expected: '' }, false)));
    item.append(list);
    lines.push(item);
  }
  const proved = (['tests', 'e2e'] as const).every((check) => delivery.evidence[check] === 'passed' || delivery.evidence[check] === 'not_required');
  if (lines.length > 0) {
    const list = el('ul', 'attention');
    list.append(...lines);
    card.append(list);
  } else if (reviewsClean(detail) && proved) {
    const passed = typeof delivery.test_passed_at === 'string' ? ` and the tests passed at ${clock(delivery.test_passed_at)}` : '';
    card.append(el('p', 'calm', `Nothing needs your attention: ${claudeOn(j) ? 'both reviews are' : 'the review is'} clean${passed}.`));
  } else {
    card.append(el('p', '', 'The last review of this iteration is not clean: its findings are in the Stream.'));
  }
  // The ## Testing lines: what was not checked, and a manual check claimed as run.
  const testing = section(m.body, '## Testing');
  const claim = manualClaim(m.view.rules);
  for (const line of testing.filter((entry) => NOT_CHECKED.test(entry))) {
    const n = el('div', 'notline');
    n.append(...inl(line.replace(/^\s*[-*+]\s+/, '')));
    card.append(n);
  }
  for (const line of testing.filter((entry) => claim.test(entry) && !/not/i.test(entry))) {
    const n = el('div', 'notline bad');
    n.append(el('b', '', 'Testing claim:'), document.createTextNode(' '), ...inl(line.replace(/^\s*[-*+]\s+/, '')));
    card.append(n);
  }
  const files = el('div', 'muted fs13', `${typeof j.files === 'number' ? j.files : 0} files changed · `);
  const open = button('linkish', 'Open Changes ', { goto: 'changes' });
  open.append(el('span', 'kbd', 'c'));
  files.append(open);
  card.append(files);
  return card;
}

// An action of the screen with its hint under it and, when it is off, why (always shown, not only as its title); a push
// beside the commit it approves, which its request carries (push-approval.ts's approvedCommitTag; none once pushed).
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

// A button of the screen's own (data-mr), off with its reason as its title.
function mrButton(className: string, label: string, action: string, reason: string): HTMLButtonElement {
  const node = button(className, label, { mr: action });
  node.id = `mr-${action}-button`;
  node.disabled = reason !== '';
  if (reason !== '') {
    node.setAttribute('title', reason);
  }
  return node;
}

// "Pushes <branch> and opens a merge request into <base> with this text."
function pushHint(text: string, branch: string, rest: string): HTMLElement {
  const hint = el('span', 'hint');
  hint.append(document.createTextNode(`${text} `), el('code', '', branch), document.createTextNode(` ${rest}`));
  return hint;
}

// Why a push or a merge request of this screen is off: the problems of the text, a save under way,
// an open confirmation, the job's own availability.
function deliverReason(j: JobRow, m: LoadedMr, probs: readonly MrProblem[], action: string): string {
  if (probs.length > 0) {
    return 'fix the problems of the text first.';
  }
  if (m.busy !== null) {
    return 'wait for the save to end.';
  }
  if (state.confirm !== null) {
    return 'a confirmation is open: confirm or cancel it first.';
  }
  return availability(action, j);
}

// The actions' card: the confirmation's place, then by the job's state the main action (Open merge request, or Push branch
// only without a Git host to open one on), Push it as it is after a tip edited by hand, a ready job's Hand over to the IDE
// and Merged — archive; a handed-over job's merge request once one is recorded (else I opened the MR) and Merged — archive;
// a pushed job's merge request (its status, Merge…, Refresh MR status, the Archive after the merge).
function actionsCard(detail: JobDetail, m: LoadedMr, probs: readonly MrProblem[]): HTMLElement {
  const j = detail.job;
  const key = keyOf(j);
  const card = el('div', 'card2 mr-actions');
  card.id = 'mrActions';
  const slot = el('div', 'mr-confirm');
  slot.id = 'mrConfirmSlot';
  card.append(slot);
  const off = mrOff(j);
  const outcome = state.outcomes.get(key) ?? null;
  const pushedBranch = typeof j.continues === 'string' ? j.continues : m.saved.branch;
  // A handed-over job whose merge request was found is past opening one: its merge request instead. A
  // failed push's stop shows the push even off (no branch prepared), with why.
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
    card.append(el('hr'), mrActionBlock(actionButton(j, 'handover', 'Hand over to the IDE', 'btn'), "Puts the branch in your IDE's checkout instead; you push from there."),
      mrActionBlock(actionButton(j, 'merged-archive', ACTION_LABELS['merged-archive']!, 'btn'), 'Its changes are merged another way: the job is archived.'));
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
    // The link stays inert text to copy, as on the composer's outcome line.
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

// A pushed job's actions: without a merge request, Open merge request (the branch is not pushed
// again); with one, its link and status, Merge… (on only once the host says it can merge), Refresh
// MR status and, after the merge, Archive; Merged — archive until then.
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
  parts.push(el('hr'), mrActionBlock(actionButton(j, 'merged-archive', ACTION_LABELS['merged-archive']!, 'btn'), 'Its changes are on the target already: the job is archived.'));
  return parts;
}

// A recorded merge request (a pushed job's, or one a handed-over job's status read found): its link,
// what the host said (state, checks, whether it merges), Merge… while it is open (on only once a
// current status of it says it can merge, and as the job's own rules say), Refresh MR status; once
// merged, a pushed job's Archive.
function recordedMr(j: JobRow & { mr: JobMr }): HTMLElement[] {
  const key = keyOf(j);
  // Only a status read for this run counts (noteMrRead keeps each run's apart).
  const status = state.mrStatus.get(`${key}@${j.created_at}`);
  const head = el('div', 'mr-host');
  head.id = 'mrHost';
  head.append(mrLink(j.mr), ...hostWords(status, j.mr).map((text) => el('div', '', text)));
  const parts: HTMLElement[] = [head];
  if (j.mr.state === 'merged') {
    if (j.state === 'pushed') {
      parts.push(mrActionBlock(actionButton(j, 'archive', 'Archive', 'btn primary wide'), 'The merge request is merged: the job leaves the board, the branch stays.'));
    }
    return parts;
  }
  if (j.mr.state === 'open') {
    // Merge… needs the host's own yes: a status of this merge request, open, read since the page
    // opened and not failed since, that says it can be merged.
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

// Refresh MR status (with a merge request recorded, or the branch looked up on the host without one),
// off while a read of it, the timer's or its own, is out (mrAction joins it) or without the Git host.
function refreshBlock(j: JobRow): HTMLElement {
  const off = state.pending.has(pendingId('mr-status', keyOf(j))) ? PENDING_REASONS['mr-status'] ?? 'its request is out.' : mrOff(j);
  return mrActionBlock(mrButton('btn', 'Refresh MR status', 'refresh', off), hasMr(j) ? 'Read every 30 seconds while this screen shows.' : 'Looks the branch up on the host; read every 30 seconds while this screen shows.');
}

// The landing's rail: each step with its state and detail; the files in conflict under it.
function landingRail(delivery: DeliveryView): HTMLElement[] {
  const rail = el('ol', 'rail');
  rail.id = 'landingRail';
  for (const step of delivery.steps) {
    const item = el('li', `rstep ${step.state}`);
    const body = el('div', 'rbody');
    body.append(el('b', '', step.label));
    // The pass's time only by a proved pass (an accepted failure or no test has none).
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

// The automatic landing's card: live, "The factory lands it on its own" with how to stop it;
// archived, how it landed.
function landingCard(delivery: DeliveryView, live: boolean): HTMLElement {
  const automatic = delivery.steps.length > 0;
  const card = mrCard(live ? 'The factory lands it on its own' : automatic ? 'The factory landed it on its own' : 'Landed by hand', ...(automatic ? landingRail(delivery) : []));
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

// ---------- The screen's actions ----------

// The action of the open confirmation, read now (openConfirm may have opened one).
const confirmOpened = (): string | null => state.confirm?.action ?? null;

// Open merge request and Push branch only (Push it as it is with as_is): unsaved text is saved first and the confirmation opens only after the
// save succeeded with the draft as saved (typing during the save leaves it unsaved, mrSave says so, and opens nothing); the confirmation
// (job-page.js, here on the screen) sends the one request, its Cancel nothing.
async function mrDeliver(key: string, action: 'approve' | 'mr-create', asIs = false): Promise<void> {
  const m = mrState(key);
  const job = state.detail?.job ?? null;
  if (job === null || keyOf(job) !== key || !mrLoaded(m) || m.busy !== null || state.confirm !== null) {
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
    renderConfirmButton();
  }
}

// A button of the screen (and Ctrl+S): save, reset (Use the factory's text), open, push,
// push-as-is or refresh.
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
  }
}

// Edit | Preview and the diff against the factory's text.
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

// The confirmation (#confirm, job-page.js) shows where it was asked for: on this screen in its place
// in the actions' card, else in the composer, right before its row.
// The element is held from its first use: a redraw of the screen takes it out of the document for
// a moment, where getElementById cannot find it.
let confirmBox: HTMLElement | null = null;
function placeConfirm(): void {
  const confirm = (confirmBox ??= byId('confirm'));
  const slot = $('mrConfirmSlot');
  if (state.confirm !== null && ui.screen === 'mr' && slot !== null && MR_CONFIRMS.includes(state.confirm.action)) {
    if (confirm.parentNode !== slot) {
      slot.append(confirm);
    }
    return;
  }
  if (confirm.parentNode !== byId('composer')) {
    byId('planner-copy-text').after(confirm);
  }
}

// ---------- The merge request's status, read while the screen shows ----------

// The reads under way, by job: Refresh MR status joins the read the timer started, and the other way.
const MR_READS = new Map<string, Promise<void>>();
// The timer of the status read: its job and run, and its next read.
interface MrPoll { key: string; run: string; timer: ReturnType<typeof setTimeout> | null }
let mrPoll: MrPoll | null = null;
// The timer of the next read of an automatic landing's detail.
let landingTimer: ReturnType<typeof setTimeout> | null = null;

// The screen shows now, in the open tab.
const mrShown = (key: string): boolean => ui.screen === 'mr' && state.key === key && !byId('job').hidden && document.visibilityState !== 'hidden';

// Whether the shown job's merge request is read on a timer: a manual screen, a Git host to read, a
// handed-over or pushed job without a merge request or with an open one.
function mrPollWanted(detail: JobDetail): boolean {
  if (!mrShown(keyOf(detail.job)) || !mrAvailable() || deliveryOf(detail).mode !== 'manual') {
    return false;
  }
  const j = detail.job;
  return mrOff(j) === '' && (j.state === 'handed_over' || j.state === 'pushed') && (!hasMr(j) || j.mr.state === 'open');
}

// The timer's read of the job's merge request (mr-status), quiet: none while Refresh MR status (run,
// as pending) or another read of the job is out, and none from another device when the server asks
// for the ticket there (a timer cannot type it). Its answer is kept for the run that asked
// (noteMrRead), so a later run never reads it; a failure forgets that run's last status (Merge…
// waits for a new one). The job's detail is read again after it; the draft stays as it is.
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
    } catch { // the host or the page could not answer: the next read tries again; the run's old status proves nothing now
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

// Refresh MR status: joins the timer's read under way, else one mr-status with its outcome (run:
// the ticket asked for from another device when the server says so).
function refreshMrStatus(key: string): void {
  if (MR_READS.has(key)) {
    return;
  }
  void run('mr-status', key, {});
  renderMrChecks();
}

// The timers follow what shows: the status read of an open merge request (at once, then every 30
// seconds) and the read of an automatic landing (every five seconds); each stops when the screen
// hides, the page goes to the background, the job moves on or the landing is no longer automatic.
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

// A read of the poll's merge request, then the next one in 30 seconds while it is still wanted.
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

// ---------- An archived run's merge request (#archive/<ws>/<ticket>/<run>/mr) ----------

// The archived run shown: its job, its run, the last answer (or the read's error) and the read under way.
interface ArchivedShown {
  workspace: string;
  ticket: string;
  run: string;
  view: ArchivedMrView | null;
  error: string | null;
  load: object | null;
  timer: ReturnType<typeof setTimeout> | null;
}
let archived: ArchivedShown | null = null;

// The hash of the shown archived run, its parts encoded.
const archivedHash = (shown: ArchivedShown): string => `archive/${encodeURIComponent(shown.workspace)}/${encodeURIComponent(shown.ticket)}/${encodeURIComponent(shown.run)}/mr`;

// A hash #archive/<ws>/<ticket>/<encoded run>/mr opens that run's page (routing.js route asks first);
// false for any other hash.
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

// Opens an archived run's merge request in place of every other view.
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
  if (archived?.timer !== null && archived?.timer !== undefined) {
    clearTimeout(archived.timer);
  }
  archived = { workspace, ticket, run, view: null, error: null, load: null, timer: null };
  byId('archived-mr').hidden = false;
  renderArchivedMr();
  setHash();
  byId('archived-mr').querySelector<HTMLElement>('[data-back]')?.focus();
  void loadArchivedMr(archived);
}

// The page of every view change (routing.js setHash): the archived run's page shows only on its own
// view, and its timer stops with it.
function syncArchivedPage(): void {
  const page = $('archived-mr');
  if (page !== null) {
    page.hidden = ui.screen !== 'archive-mr';
  }
  if (ui.screen !== 'archive-mr' && archived !== null) {
    if (archived.timer !== null) {
      clearTimeout(archived.timer);
    }
    archived = null;
  }
}

// One read of the archived run; an answer a later read or another page overtook is dropped.
async function loadArchivedMr(shown: ArchivedShown): Promise<void> {
  const token = {};
  shown.load = token;
  try {
    shown.view = payload<ArchivedMrView>(await getText(`api/jobs/${jobPath(`${shown.workspace}/${shown.ticket}`)}/archived-mr?run=${encodeURIComponent(shown.run)}`));
    shown.error = null;
  } catch (error) {
    shown.error = errorMessage(error);
  }
  if (shown.load !== token || archived !== shown) {
    return;
  }
  shown.load = null;
  renderArchivedMr();
  syncArchiveTimer();
}

// A pending update of the install is read again every five seconds while the page shows.
function syncArchiveTimer(): void {
  const shown = archived;
  if (shown === null || shown.timer !== null || ui.screen !== 'archive-mr' || document.visibilityState === 'hidden' || shown.view?.delivery.update_pending !== true) {
    return;
  }
  shown.timer = setTimeout(() => {
    shown.timer = null;
    if (archived === shown && ui.screen === 'archive-mr') {
      void loadArchivedMr(shown);
    }
  }, LANDING_REFRESH_MS);
}

// The archived run's page: the way back, its title and lede, the text read only, how it landed,
// its merge request and the factory's notes.
function renderArchivedMr(): void {
  const shown = archived;
  const page = $('archived-mr');
  if (shown === null || page === null) {
    return;
  }
  const crumbs = el('nav', 'crumbs');
  crumbs.setAttribute('aria-label', 'Breadcrumb');
  crumbs.append(button('linkish back', 'Board', { back: '' }), el('span', 'muted', '›'), el('span', '', shown.ticket));
  const head = el('div', 'arc-head');
  head.append(crumbs, el('h2', '', `${shown.ticket}: the merge request of an archived run`), el('p', 'lede', `The run started ${localTime(shown.run)} in ${shown.workspace}; the job is archived.`));
  const view = shown.view;
  if (view === null) {
    page.replaceChildren(head, el('div', 'dempty', shown.error !== null ? `The archived run cannot be read: ${shown.error}. It may have been removed from the state folder.` : 'Reading the archived run…'));
    return;
  }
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
    const mr = mrCard('Merge request');
    mr.append(el('div', '', `#${view.mr.number}, ${view.mr.state}`), mrLink(view.mr));
    side.append(mr);
  }
  const grid = el('div', 'grid');
  grid.append(left, side);
  const form = el('div', 'form2');
  form.append(head, grid);
  page.replaceChildren(form);
}

// Every timer of the screens follows the tab's visibility.
function onDeliveryVisibility(): void {
  syncDeliveryTimers();
  if (document.visibilityState !== 'hidden' && archived !== null && archived.timer === null && archived.view?.delivery.update_pending === true) {
    void loadArchivedMr(archived);
  }
}
