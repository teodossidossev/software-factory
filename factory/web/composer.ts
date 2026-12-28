// composer.js, draws the job composer, its panels and the live stop's controls.
// The live stop card supplies its own message field and takes over shared actions.
'use strict';

const PLACEHOLDER: Readonly<Partial<Record<JobState, string>>> = {
  starting: 'Message the Implementer; it reads it at its next step (Ctrl+Enter sends)',
  working: 'Message the Implementer; it reads it after the command it runs now, and nothing is stopped (Ctrl+Enter sends)',
  awaiting_review: 'Message the job; the Implementer reads it when the reviews end',
  needs_human: 'Or tell the Implementer what to do instead',
  ready_for_human_review: 'Ask the Implementer for a last change before you push',
  handed_over: 'What should the Implementer change? Your edits in the checkout go with the message.',
  preparing_mr: 'The factory takes no message while it writes the MR text',
};
const PLACEHOLDER_OFF: Readonly<Partial<Record<JobState, string>>> = {
  awaiting_review: 'Write here when the reviews end',
};

const readyAsk = new Set<string>();
const readyChat = new Set<string>();

const READY_NOTES: Readonly<Record<string, string>> = {
  handover: "Puts the branch in your IDE's checkout; you push from there.",
};

function renderComposer(): void {
  const job = state.detail?.job ?? null;
  // Close a confirmation when an unknown outcome blocks its action.
  if (state.confirm !== null && state.unresolved.has(state.confirm.key) && availability(state.confirm.action, job) !== '') {
    closeConfirm();
    return;
  }
  const msg = byIdAs('msg', 'textarea');
  byId('refresh-button').hidden = state.key === null || state.unresolved.get(state.key)?.failed !== true;
  if (job === null) {
    renderReadyPanel(null);
    placeHandoverPanel(null);
    composerRow().hidden = false;
    renderPlanner(null);
    byId('composer-sentence').replaceChildren(el('span', 'muted', 'Loading the job…'));
    byId('acts').replaceChildren();
    msg.disabled = true;
    return;
  }
  const ready = job.state === 'ready_for_human_review';
  // Detail takes precedence. The jobs row supplies stop counts missing from detail.
  const whole = { ...(shownJob() ?? {}), ...job };
  const said = headSentence(whole, reviewersNow(whole, state.detail));
  const cs = [ready ? readyStatus() : el('b', '', /[?!]$/.test(said) ? said : `${said}.`)];
  if (job.state === 'paused' && job.task_changed === true) {
    cs.push(el('span', 'muted', TASK_CHANGED(job)));
  }
  if (ready && skippedNote(job) !== '') {
    cs.push(el('span', 'muted ready-note', skippedNote(job).trim()));
  }
  if (hasMr(job)) {
    const line = el('span', 'mr-line');
    line.id = 'mr-line';
    line.append(document.createTextNode(`Merge request #${job.mr.number} (${job.mr.state}): `), mrLink(job.mr));
    cs.push(line);
  }
  const read = mrReadLines(job);
  if (read.length > 0) {
    const status = el('span', 'muted', read.join(' '));
    status.id = 'mr-status-line';
    cs.push(status);
  }
  const finished = TERMINAL_STATES.includes(job.state);
  const own = shownDetail()?.job.own_workflow !== undefined;
  if (finished && !own) {
    cs.push(el('span', 'muted', 'The message box is hidden on a finished job.'));
  }
  const earlyStep = job.early_step === true;
  // At a stop that a person answers, the box holds the words that go with the answer.
  const answers = takesAnswer(job);
  if (earlyStep && !answers) {
    cs.push(el('span', 'muted', 'A workflow step takes no messages.'));
  }
  byId('composer-sentence').replaceChildren(...cs);
  renderPlanner(job);
  const card = cardOffer() !== null;
  cardOwned = card;
  msg.hidden = finished || card || ((earlyStep || own) && !answers);
  msg.disabled = !(job.availability?.say === '' || pausedTurn(job) || answers);
  const resumeWord = job.state === 'waiting_limit' ? 'Resume now' : 'Resume';
  msg.placeholder = answers ? 'Words with your answer, if you write any' : job.availability?.resume === '' ? (pausedTurn(job) ? `${resumeWord} sends this to the Implementer, if you write one` : `${resumeWord}, then message the Implementer`)
    : (msg.disabled ? PLACEHOLDER_OFF[job.state] : undefined) ?? PLACEHOLDER[job.state] ?? 'Message';
  const offered = listedActions(job).filter((shown) => !(card && CARD_ACTIONS.includes(shown.action)) && !(TRY_AGAIN.includes(shown.action) && job.availability?.[shown.action] !== ''));
  const shownHere = offered.filter((shown) => !JOB_MENU_ACTIONS.includes(shown.action) && (!ready || MESSAGE_ACTIONS.includes(shown.action)));
  const delivery = own ? undefined : shownHere.find((shown) => MR_SCREEN_ACTIONS.includes(shown.action));
  // The server's label stands at a step before the first change, and on Retry review at a step after
  // Implement, where the sentence names the button by it.
  const keepsLabel = (action: string): boolean => earlyStep || (action === 'review' && afterImplement(job.stop_code, job.error?.message) !== undefined);
  const buttons: HTMLElement[] = own ? ownWorkflowActs(job, offered, answers) : shownHere.filter((shown) => !MR_SCREEN_ACTIONS.includes(shown.action))
    .map((shown) => actionButton(job, shown.action, TRY_AGAIN.includes(shown.action) && !keepsLabel(shown.action) ? 'Try again' : shown.label, `btn${shown.primary ? ' primary' : ''}${shown.danger ? ' danger' : ''}`));
  if (delivery !== undefined) {
    buttons.unshift(mrLinkButton(job, `btn${delivery.primary ? ' primary' : ''}`));
  }
  keepFocus(byId('acts'), () => byId('acts').replaceChildren(...buttons));
  // Remove the ready panel first so its open More menu cannot carry over to hand-over.
  renderReadyPanel(job);
  if (job.state === 'handed_over') {
    renderHandoverPanel(job, state.detail);
  } else {
    placeHandoverPanel(null);
  }
  composerRow().hidden = job.state === 'handed_over' || (ready && !readyAsk.has(keyOf(job))) || (card && buttons.length === 0);
  renderJobTools();
  renderMrChecks();
}

const PAUSE_NOTES: Readonly<Partial<Record<OwnStepView['kind'], string>>> = {
  skill: 'Pause stops the step; Resume runs it again.',
  command: 'Pause cuts off a running command. Resume then starts it or asks you how to go on.',
};

// All that is offered on a workflow without an Implementer, in the server's order but for two things:
// what leads on from a stop comes first, and Abort last. Restart gives way to the answers of a stop,
// which lead on without starting again. No session is there to read a message.
function ownWorkflowActs(job: JobSummary, offered: readonly ShownAction[], answers: boolean): HTMLElement[] {
  const rank = ({ action }: ShownAction): number => (action === 'abort' ? 2 : job.state === 'needs_human' && (action === 'retry' || (action === 'restart' && !answers)) ? 0 : 1);
  const shown = offered.filter(({ action }) => answers || (action !== 'goon' && !MESSAGE_ACTIONS.includes(action))).sort((a, b) => rank(a) - rank(b));
  const lead = shown.find(({ danger }) => !danger);
  const note = job.state === 'running_step' && job.own_step !== undefined ? PAUSE_NOTES[job.own_step.kind] : undefined;
  return shown.flatMap((each) => {
    const node = actionButton(job, each.action, jobActionLabel(job, each), `btn${each === lead ? ' primary' : ''}${each.danger ? ' danger' : ''}`);
    if (each.action !== 'pause' || note === undefined) {
      return [node];
    }
    const line = el('span', 'muted pause-note', note);
    line.id = 'pause-note';
    node.setAttribute('aria-describedby', line.id);
    return [node, line];
  });
}

function renderJobTools(): void {
  const tools = byId('jhead').querySelector<HTMLElement>('.tools');
  if (tools !== null && shownJob() !== null) {
    keepFocus(tools, () => tools.replaceChildren(...jobMenuControls(shownDetail()?.job ?? null)));
  }
}

function renderPlanner(job: JobRow | null): void {
  const block = byId('planner');
  const planner = job?.planner;
  if (job === null || planner === undefined || planner === null) {
    jobPlannerLeave();
    withChatFocus(() => block.replaceChildren());
    block.hidden = true;
    return;
  }
  const key = keyOf(job);
  const content: HTMLElement[] = [];
  const links = el('div', 'planner-links');
  const discuss = planner.discuss;
  const ready = job.state === 'ready_for_human_review';
  const claude = planner.owner === 'claude_code' && discuss !== null;
  if (claude) {
    jobPlannerWatch(job);
  } else {
    jobPlannerLeave();
  }
  if (claude && !ready) {
    links.append(...jobPlannerControls(job, false));
  } else if (!ready && discuss !== null && typeof discuss.message === 'string') {
    if (typeof discuss.url === 'string' && discuss.url.startsWith(CHATGPT_PREFILL_URL)) {
      links.append(tabLink('fs13', 'Discuss the result ↗', discuss.url));
    } else {
      links.append(button('btn small', 'Copy the message for the planner', { act: 'planner-copy' }));
    }
  }
  const chat = planningChatHref(planner.chat);
  if (chat !== null) {
    links.append(tabLink('fs13', 'Open the planning chat ↗', chat));
  }
  if (links.children.length > 0) {
    content.push(links);
  }
  if (!ready) {
    content.push(chatLinkField('job', key, typeof planner.chat === 'string' ? planner.chat : null, (what) => ({ act: `chat-${what}` })));
  }
  withChatFocus(() => keepFocus(block, () => block.replaceChildren(...content)));
  block.hidden = content.length === 0;
}

function composerRow(): HTMLElement {
  const crow = byId('composer').querySelector<HTMLElement>('.crow');
  if (crow === null) {
    throw new Error('The composer has no .crow row');
  }
  return crow;
}

const MESSAGE_ACTIONS: readonly string[] = ['say', 'quickfix'];

const listedActions = (job: JobRow): readonly ShownAction[] => (Array.isArray(job.actions) ? job.actions : []);

const MR_SCREEN_ACTIONS: readonly string[] = ['review-mr', 'approve', 'mr-create', 'mr-merge', 'mr-status', 'merged-archive', 'handed-done'];

function mrLinkButton(job: JobRow, className: string): HTMLButtonElement {
  const label = job.state === 'ready_for_human_review' ? 'Review the merge request' : job.state === 'needs_human' ? 'Push again on the Merge request screen' : 'View merge request';
  const node = button(className, label, { goto: 'mr' });
  node.id = 'mr-screen-button';
  return node;
}

function actionButton(job: JobRow, action: string, label: string, className: string): HTMLButtonElement {
  const node = button(className, label, { act: action });
  node.id = `${action}-button`;
  let reason = availability(action === 'goon' ? 'say' : action, job);
  if (reason === '' && state.confirm !== null) {
    reason = 'a confirmation is open: confirm or cancel it first.';
  }
  // Send may use an empty box only when it means “Go on.”
  if (reason === '' && MESSAGE_ACTIONS.includes(action) && byIdAs('msg', 'textarea').value.trim() === '' && !(action === 'say' && goOnOffered(job))) {
    reason = 'write a message first.';
  }
  node.disabled = reason !== '';
  if (reason !== '') {
    node.setAttribute('title', reason);
  }
  return armable(node, action, keyOf(job));
}

function placeHandoverPanel(key: string): HTMLElement;
function placeHandoverPanel(key: null): null;
function placeHandoverPanel(key: string | null): HTMLElement | null {
  const crow = composerRow();
  const msg = byId('msg');
  const status = byId('action-status');
  let panel = $('handover-panel');
  if (panel !== null && panel.dataset.key !== key) {
    // Move the message and status nodes back first so later draws can still find them by ID.
    byId('acts').before(msg);
    crow.after(status);
    panel.remove();
    panel = null;
    state.moreMenu = false;
    crow.hidden = false;
    if (key === null) {
      renderOutcome(outcomeOf(state.key));
    }
  }
  if (key === null || panel !== null) {
    return panel;
  }
  panel = el('div', 'handover');
  panel.id = 'handover-panel';
  panel.dataset.key = key;
  panel.setAttribute('role', 'group');
  panel.setAttribute('aria-labelledby', 'handover-title');
  const ask = el('div', 'ho-ask');
  ask.append(msg, el('div', 'ho-askrow'));
  panel.append(el('div', 'ho-top'), ask, status);
  composerRow().before(panel);
  crow.hidden = true;
  renderOutcome(outcomeOf(state.key));
  return panel;
}

const outcomeOf = (key: string | null): Outcome | null => (key === null ? null : state.outcomes.get(key) ?? null);

const lastIteration = (detail: JobDetail | null): IterationRow | null => (detail?.iterations ?? []).reduce<IterationRow | null>((last, iteration) => (last === null || iteration.number > last.number ? iteration : last), null);

function renderHandoverPanel(job: JobRow, detail: JobDetail | null): void {
  const panel = placeHandoverPanel(keyOf(job));
  const top = panel.querySelector<HTMLElement>('.ho-top');
  const row = panel.querySelector<HTMLElement>('.ho-askrow');
  if (top === null || row === null) {
    throw new Error('The hand-over panel has no .ho-top or .ho-askrow');
  }
  const parts: HTMLElement[] = [];
  if (job.error) {
    parts.push(el('div', 'ho-error', `${job.error.code}: ${job.error.message}`));
  }
  const head = el('div', 'ho-head');
  const title = el('b', '', 'It is in your checkout. How do you finish it?');
  title.id = 'handover-title';
  head.append(title, handoverMenu(job));
  parts.push(head, handoverFacts(job, detail));
  const next = el('div', 'ho-next');
  next.append(mrLinkButton(job, 'btn primary'), el('span', 'muted', 'Review and run it in the IDE, then push it from there or have the factory push it from the Merge request screen.'));
  parts.push(next);
  keepFocus(top, () => top.replaceChildren(...parts));
  keepFocus(row, () => row.replaceChildren(actionButton(job, 'say', 'Ask for changes', 'btn'), actionButton(job, 'quickfix', 'Quick fix', 'btn'),
    el('span', 'muted', 'Ask for changes: the full loop. Quick fix: one turn and the checks, no review while the change stays small.')));
}

function handoverFacts(job: JobRow, detail: JobDetail | null): HTMLElement {
  const facts = el('div', 'ho-facts');
  facts.append(el('span', 'mono', job.branch));
  const since = clock(job.handover?.at);
  if (since !== '') {
    facts.append(el('span', '', `In your checkout since ${since}`));
  }
  const files = lastIteration(detail)?.files;
  if (Array.isArray(files)) {
    const sum = (field: 'additions' | 'deletions'): number => files.reduce((total, file) => total + (Number(file[field]) || 0), 0);
    facts.append(el('span', '', `${files.length} ${files.length === 1 ? 'file' : 'files'}, +${sum('additions')} −${sum('deletions')} as Local Changes`));
  }
  // The ledger also stores deliberate simplifications as accepted risks. Keep those off this list.
  const risks = (detail?.ledger ?? []).filter((entry) => entry.status === 'accepted_risk' && entry.reviewer !== 'simplify');
  if (risks.length > 0) {
    const line = el('span', 'ho-risks', 'Accepted risks:');
    for (const entry of risks) {
      const chip = el('span', 'ho-chip', entry.id);
      chip.setAttribute('title', entry.problem ?? '');
      line.append(chip);
    }
    facts.append(line);
  }
  return facts;
}

function moreMenu(items: readonly HTMLElement[], toggleClass = 'btn small'): HTMLElement {
  const wrap = el('div', 'ho-more');
  const toggle = button(toggleClass, 'More ▾', { homenu: '' });
  toggle.setAttribute('aria-haspopup', 'menu');
  toggle.setAttribute('aria-expanded', String(state.moreMenu));
  const menu = el('div', 'ho-menu');
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', 'More');
  menu.hidden = !state.moreMenu;
  for (const item of items) {
    if (item.getAttribute('role') !== 'separator') {
      item.setAttribute('role', 'menuitem');
    }
  }
  menu.append(...items);
  wrap.append(toggle, menu);
  return wrap;
}

function handoverMenu(job: JobRow): HTMLElement {
  const takeback = actionButton(job, 'takeback', 'Take it back', 'ho-item');
  takeback.append(el('span', 'muted', 'Your checkout returns to how it was; the job stays ready.'));
  return moreMenu([takeback]);
}

const moreItems = (): HTMLButtonElement[] => [...byId('composer').querySelectorAll<HTMLButtonElement>('.ho-menu [role="menuitem"]')];

function setMoreMenu(open: boolean): void {
  if (state.moreMenu === open) {
    return;
  }
  state.moreMenu = open;
  renderComposer();
  if (open) {
    moreItems().find((item) => !item.disabled)?.focus();
  }
}

function moreMenuKey(event: KeyboardEvent): void {
  const items = moreItems().filter((item) => !item.disabled);
  if (items.length === 0) {
    return;
  }
  const at = items.findIndex((item) => item === document.activeElement);
  const step = event.key === 'ArrowDown' ? 1 : -1;
  items[at < 0 ? (step === 1 ? 0 : items.length - 1) : (at + step + items.length) % items.length]?.focus();
}

function readyStatus(): HTMLElement {
  const status = el('span', 'ready-status');
  status.append(el('span', 'ready-chip', 'Ready to push'), el('span', '', 'Reviews are clean and the MR text is written.'));
  return status;
}

function chatGptLink(job: JobRow): string | null {
  const url = job.planner?.discuss?.url;
  return typeof url === 'string' && url.startsWith(CHATGPT_PREFILL_URL) ? url : null;
}

// Offer the empty planning chat field for Claude Code or a result with a ChatGPT prefill link.
// Long ChatGPT messages have to be copied because they would make the prefill URL too long.
const takesChatLink = (job: JobRow): boolean => (chatGptLink(job) !== null || job.planner?.owner === 'claude_code') && job.planner?.chat === null;

// Open Ask for a change before a pending focus request tries to reach the message box.
function renderReadyPanel(job: JobRow | null): void {
  const key = job === null ? null : keyOf(job);
  const ready = job !== null && job.state === 'ready_for_human_review';
  if (key !== null && !ready) {
    readyAsk.delete(key);
    readyChat.delete(key);
  }
  let panel = $('ready-panel');
  if (panel !== null && (!ready || panel.dataset.key !== key)) {
    panel.remove();
    panel = null;
    state.moreMenu = false;
  }
  if (!ready || key === null) {
    return;
  }
  if (panel === null) {
    panel = el('div', 'ready');
    panel.id = 'ready-panel';
    panel.dataset.key = key;
    panel.setAttribute('role', 'group');
    panel.setAttribute('aria-label', 'Ready to push');
    composerRow().before(panel);
  }
  if (state.wantFocus === 'composer') {
    readyAsk.add(key);
  }
  const row = el('div', 'rd-row');
  row.append(mrLinkButton(job, 'btn primary'));
  const ask = button('btn', 'Ask for a change', { act: 'ask' });
  ask.id = 'ask-button';
  ask.setAttribute('aria-expanded', String(readyAsk.has(key)));
  row.append(ask, moreMenu(readyMenuItems(job), 'btn'));
  const parts: HTMLElement[] = [row];
  if (readyChat.has(key) && takesChatLink(job)) {
    const chat = el('div', 'rd-chat');
    chat.append(chatLinkField('job', key, null, (what) => ({ act: `chat-${what}` })));
    parts.push(chat);
  } else {
    readyChat.delete(key);
  }
  const drawn = panel;
  withChatFocus(() => keepFocus(drawn, () => drawn.replaceChildren(...parts)));
}

function readyMenuItems(job: JobRow): HTMLElement[] {
  const items: HTMLElement[] = [];
  for (const shown of listedActions(job)) {
    if (shown.danger || MESSAGE_ACTIONS.includes(shown.action) || JOB_MENU_ACTIONS.includes(shown.action) || MR_SCREEN_ACTIONS.includes(shown.action)) {
      continue;
    }
    const item = actionButton(job, shown.action, shown.label, 'ho-item');
    const note = item.disabled ? item.getAttribute('title') ?? '' : READY_NOTES[shown.action] ?? '';
    if (note !== '') {
      item.append(el('span', 'muted', note));
    }
    items.push(item);
  }
  if (job.planner?.owner === 'claude_code' && job.planner.discuss !== null) {
    items.push(...jobPlannerControls(job, true));
  } else if (typeof job.planner?.discuss?.message === 'string') {
    const url = chatGptLink(job);
    items.push(url !== null ? tabLink('ho-item', 'Discuss the result ↗', url) : button('ho-item', 'Copy the message for the planner', { act: 'planner-copy' }));
  }
  if (takesChatLink(job)) {
    const open = button('ho-item', 'Planning chat link…', { act: 'chat-open' });
    open.id = 'chat-open-button';
    items.push(open);
  }
  return items;
}

// Keep the draft and ticks per stop. Apply initial ticks only the first time a finding appears.
const stopCards = new Map<string, { draft: string; ticked: Set<string>; seen: Set<string> }>();
const CARD_ACTIONS: readonly string[] = ['say', 'goon', 'accept'];
const TRY_AGAIN: readonly string[] = ['review', 'retry'];

// Keep the message controls in the composer until the Stream has a stop entry to host the card.
function cardOffer(): StopFindings | null {
  const detail = shownDetail();
  return detail?.job.state === 'needs_human' && detail.stop_findings !== null && detail.stop_findings !== undefined && stopKey() !== null ? detail.stop_findings : null;
}
let cardOwned = false;

function syncCardOwner(): void {
  if ((cardOffer() !== null) !== cardOwned && shownDetail() !== null) {
    renderComposer();
  }
}

function cardState(offer: StopFindings): { draft: string; ticked: Set<string>; seen: Set<string> } {
  const card = stopCards.get(offer.stop_id) ?? { draft: '', ticked: new Set<string>(), seen: new Set<string>() };
  stopCards.set(offer.stop_id, card);
  const offered = new Set(offer.findings.map((finding) => finding.id));
  offer.findings.filter((each) => !card.seen.has(each.id) && each.initially_ticked).forEach((each) => card.ticked.add(each.id));
  offer.findings.forEach((each) => card.seen.add(each.id));
  [...card.ticked].filter((id) => !offered.has(id)).forEach((id) => card.ticked.delete(id));
  return card;
}

const cardText = (): string => (cardOffer() === null ? '' : cardState(cardOffer()!).draft);

function stopCard(job: JobRow, detail: JobDetail, offer: StopFindings): HTMLElement[] {
  const card = cardState(offer);
  const fixes = job.stop_code !== 'review_churn';
  const review = iterationOf(detail, job.iteration)?.review;
  const clean = claudeOn(job) && review?.verdict === 'clean' && !(review.items ?? []).some((item) => item.severity !== 'nit');
  const lead = el('div', 'sf-lead', cardLead(job, clean));
  const list = el('ul', 'sf-findings');
  const settleOff = availability('settle', job) || (state.confirm === null ? '' : 'a confirmation is open: confirm or cancel it first.');
  list.append(...offer.findings.map((finding) => cardFinding(finding, job.iteration, fixes && !offer.saved_fix ? card.ticked.has(finding.id) : null,
    !fixes && detail.settle_ids.includes(finding.id) ? settleOff : null)));
  const note = el('textarea', 'sf-note');
  Object.assign(note, { id: 'sf-note', rows: 2, value: card.draft, placeholder: fixes ? 'How to fix them (optional)' : 'Note (optional)' });
  note.setAttribute('aria-label', fixes ? 'How to fix them, or a message for Send' : 'A note for the settlement, or a message for Send');
  const acts = el('div', 'sf-acts');
  if (fixes) {
    const fix = button('btn primary', batchLabel(offer, card.ticked.size, job.stop_code), { sf: 'batch' });
    acts.append(offButton(Object.assign(fix, { id: 'sf-batch' }), settleOff || batchTickOff(offer, card.ticked.size, job.stop_code)));
  }
  const listed = listedActions(job).map((shown) => shown.action);
  if (listed.includes('accept') && job.availability?.accept === '') {
    acts.append(actionButton(job, 'accept', 'Accept the risk…', 'btn'));
  }
  acts.append(offButton(Object.assign(button('btn', 'Send', { sf: 'send' }), { id: 'sf-send' }), cardSendOff(job)), ...(listed.includes('goon') ? [actionButton(job, 'goon', 'Tell it to go on', 'btn')] : []));
  const acceptOff = job.availability?.accept;
  const why = typeof acceptOff === 'string' && acceptOff !== '' ? [el('div', 'muted fs12', `Accept the risk is off: ${acceptOff}`)] : [];
  return [lead, list, ...(fixes ? [el('div', 'muted fs12', batchNote(offer))] : []), note, acts, ...why];
}

const cardSendOff = (job: JobRow): string => availability('say', job) || (state.confirm !== null ? 'a confirmation is open: confirm or cancel it first.'
  : cardText().trim() === '' && !goOnOffered(job) ? 'write a message first.' : '');

// Redraw the escalation card when the first finding is ticked or the last is unticked.
// With none ticked, the button accepts remaining findings and applies any earlier fixes.
function cardAct(target: HTMLElement): void {
  const offer = cardOffer();
  const job = shownDetail()?.job ?? null;
  const card = offer === null ? null : cardState(offer);
  const fix = $('sf-batch');
  if (offer === null || job === null || card === null) {
    return;
  }
  if (target.dataset.sfpick !== undefined) {
    const was = card.ticked.size;
    card.ticked[isTag(target, 'input') && target.checked ? 'add' : 'delete'](target.dataset.sfpick);
    if (job.stop_code === 'escalated' && (was === 0) !== (card.ticked.size === 0)) {
      state.stopSig = null;
      refreshStop();
    } else if (fix !== null && isTag(fix, 'button')) {
      offButton(Object.assign(fix, { textContent: batchLabel(offer, card.ticked.size, job.stop_code) }), availability('settle', job) || batchTickOff(offer, card.ticked.size, job.stop_code));
    }
  } else if (target.dataset.sf === 'send') {
    sendSay();
  } else if (target.dataset.sf === 'batch' && availability('settle', job) === '' && state.confirm === null && batchTickOff(offer, card.ticked.size, job.stop_code) === '') {
    // Send no finding IDs when applying the saved fix. The server uses the saved selection.
    const ids = offer.saved_fix ? [] : offer.findings.map((finding) => finding.id).filter((id) => card.ticked.has(id));
    void run('settle', keyOf(job), { offer_id: offer.offer_id, selected_ids: ids, ...(card.draft.trim() === '' ? {} : { note: card.draft }) });
  }
}

const JOB_MENU_ACTIONS: readonly string[] = ['pause', 'resume', 'abort', 'restart', 'archive'];

// The words of the Job menu, also for the buttons below the Stream.
const jobActionLabel = (job: JobSummary | null, { action, label }: ShownAction): string =>
  (action === 'abort' && job?.state !== 'needs_human' ? 'Stop…' : action === 'archive' ? 'Archive…' : label);

function jobMenuControls(job: JobRow | null): HTMLElement[] {
  const listed = job === null ? [] : listedActions(job).filter((item) => JOB_MENU_ACTIONS.includes(item.action));
  const shown = listed.filter((item) => availability(item.action, job) === '');
  const nodes: HTMLElement[] = [];
  const resume = shown.find((item) => item.action === 'resume');
  // A workflow without an Implementer has its Resume below the Stream.
  if (job !== null && job.own_workflow === undefined && (job.state === 'paused' || job.state === 'waiting_limit') && resume !== undefined) {
    nodes.push(actionButton(job, 'resume', resume.label, 'btn small primary'));
  }
  const wrap = el('div', 'job-more');
  const toggle = button('btn small', 'Job ▾', { jobmenu: '' });
  toggle.setAttribute('aria-haspopup', 'menu');
  toggle.setAttribute('aria-expanded', String(state.jobMenu && shown.length > 0));
  toggle.disabled = shown.length === 0;
  if (shown.length === 0) {
    toggle.setAttribute('title', job === null ? availability('abort', null) : listed[0] === undefined ? 'Nothing to do on the job itself now.' : availability(listed[0].action, job));
  }
  const menu = el('div', 'ho-menu job-menu');
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', 'Job');
  menu.hidden = !state.jobMenu || shown.length === 0;
  for (const item of shown) {
    const entry = button(`ho-item${item.action === 'abort' ? ' danger' : ''}`, jobActionLabel(job, item), { act: item.action });
    entry.id = `job-${item.action}`;
    entry.setAttribute('role', 'menuitem');
    if (state.confirm !== null) {
      entry.disabled = true;
      entry.setAttribute('title', 'a confirmation is open: confirm or cancel it first.');
    }
    menu.append(entry);
  }
  wrap.append(toggle, menu);
  nodes.push(wrap);
  return nodes;
}

const jobMenuItems = (): HTMLButtonElement[] => [...byId('jhead').querySelectorAll<HTMLButtonElement>('.job-menu [role="menuitem"]')];

function setJobMenu(open: boolean, focusToggle = false): void {
  if (state.jobMenu === open) {
    return;
  }
  state.jobMenu = open;
  renderHead();
  if (open) {
    jobMenuItems()[0]?.focus();
  } else if (focusToggle) {
    byId('jhead').querySelector<HTMLElement>('[data-jobmenu]')?.focus();
  }
}

// Return true only for the toggle click so routing can stop handling it.
function jobMenuClick(clicked: HTMLElement | null, target: HTMLElement | null): boolean {
  if (state.jobMenu && clicked !== null && clicked.closest('[data-jobmenu]') === null
    && (clicked.closest('.job-menu') === null || clicked.closest('[role="menuitem"]') !== null)) {
    setJobMenu(false);
  }
  if (target?.dataset.jobmenu === undefined) {
    return false;
  }
  setJobMenu(!state.jobMenu);
  return true;
}

function jobMenuKeys(event: KeyboardEvent, target: HTMLElement | null): boolean {
  const arrow = event.key === 'ArrowDown' || event.key === 'ArrowUp';
  if (!state.jobMenu || !(event.key === 'Escape' || (arrow && target?.closest('.job-more') !== null && target !== null))) {
    return false;
  }
  event.preventDefault();
  if (!arrow) {
    setJobMenu(false, true);
    return true;
  }
  const items = jobMenuItems();
  const at = items.findIndex((item) => item === document.activeElement);
  const step = event.key === 'ArrowDown' ? 1 : -1;
  items[at < 0 ? (step === 1 ? 0 : items.length - 1) : (at + step + items.length) % items.length]?.focus();
  return true;
}

const COMPOSER_ACTS: readonly string[] = ['planner-copy', 'planner-discuss', 'chat-save', 'chat-remove', 'ask', 'chat-open'];

function composerAct(action: string, job: JobRow): void {
  const key = keyOf(job);
  const planner = job.planner;
  if (action === 'ask' || action === 'chat-open') {
    const open = action === 'ask' ? readyAsk : readyChat;
    const opened = !open.delete(key);
    if (opened) {
      open.add(key);
    }
    renderComposer();
    const focus = action === 'ask' ? $(opened ? 'msg' : 'ask-button')
      : opened ? $('job-chat-input') : document.querySelector<HTMLElement>('#ready-panel [data-homenu]');
    focus?.focus();
  } else if (action === 'planner-copy') {
    const message = planner?.discuss?.message;
    if (typeof message === 'string') {
      copyValue(message, byIdAs('planner-copy-text', 'textarea'), (text) => toast({ level: 'info', text: `${text} The message for the planner.` }));
    }
  } else if (action === 'planner-discuss') {
    void jobPlannerDiscuss(key);
  } else {
    void saveChatLink('job', key, action === 'chat-remove');
  }
}
