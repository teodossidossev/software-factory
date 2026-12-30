// composer.js, draws the message row at the lower edge with its panels, and Job ▾ with the planning chat.
// A stopped job is decided in its card (job-stop.js), which takes the message field while it stands.
'use strict';

const PLACEHOLDER: Readonly<Partial<Record<JobState, string>>> = {
  starting: 'Message the Implementer; it reads it at its next step (Ctrl+Enter sends)',
  working: 'Message the Implementer; it reads it after the command it runs now, and nothing is stopped (Ctrl+Enter sends)',
  awaiting_review: 'Write a message; the Implementer reads it when the reviews end',
  ready_for_human_review: 'Ask the Implementer for a last change before you push',
  handed_over: 'What should the Implementer change? Your edits in the checkout go with the message.',
  preparing_mr: 'The factory takes no message while it writes the MR text',
};
const PLACEHOLDER_OFF: Readonly<Partial<Record<JobState, string>>> = {
  awaiting_review: 'Write here when the reviews end',
};

// The ready jobs whose message field is open.
const readyAsk = new Set<string>();

function renderComposer(): void {
  const job = state.detail?.job ?? null;
  // Close a confirmation when an unknown outcome blocks its action.
  if (state.confirm !== null && state.unresolved.has(state.confirm.key) && availability(state.confirm.action, job) !== '') {
    closeConfirm();
    return;
  }
  const live = liveStop();
  if (live === null) {
    stopFieldsHome();
  }
  const msg = byIdAs('msg', 'textarea');
  byId('refresh-button').hidden = state.key === null || state.unresolved.get(state.key)?.failed !== true;
  // While the Implementer works, the lower edge is the message row alone, in one line.
  const working = job?.state === 'working';
  byId('composer').classList.toggle('one-line', working);
  byId('composer').classList.toggle('bare', false);
  // A finished workflow has its state in the head and its end in the Result. Its one row says how much there
  // is to read and what Archive does, with the button at the right.
  const done = finishedOwn();
  byId('composer').classList.toggle('done-row', done !== null);
  byId('composer-sentence').hidden = working;
  if (job === null) {
    placeHandoverPanel(null);
    renderReadyPanel(null);
    composerRow().hidden = false;
    renderPlanner(null);
    byId('composer-sentence').replaceChildren(el('span', 'muted', 'Loading the ticket…'));
    byId('acts').replaceChildren();
    msg.disabled = true;
    return;
  }
  const ready = job.state === 'ready_for_human_review';
  // Detail takes precedence. The jobs row supplies stop counts missing from detail.
  const whole = { ...(shownJob() ?? {}), ...job };
  const said = headSentence(whole, reviewersNow(whole, state.detail));
  // The card of a stop says what happened. The row of a ready job has its state, and nothing stands above it:
  // what is known of its merge request is on the Merge request screen.
  const cs = live !== null || ready ? [] : done !== null ? doneWords(done) : [el('b', '', /[?!]$/.test(said) ? said : `${said}.`)];
  if (job.state === 'paused' && job.task_changed === true) {
    cs.push(el('span', 'muted', TASK_CHANGED(job)));
  }
  if (hasMr(job) && !ready) {
    const line = el('span', 'mr-line');
    line.id = 'mr-line';
    line.append(document.createTextNode(`Merge request #${job.mr.number} (${job.mr.state}): `), mrLink(job.mr));
    cs.push(line);
  }
  const read = ready ? [] : mrReadLines(job);
  if (read.length > 0) {
    const status = el('span', 'muted', read.join(' '));
    status.id = 'mr-status-line';
    cs.push(status);
  }
  const finished = TERMINAL_STATES.includes(job.state);
  const own = shownDetail()?.job.own_workflow !== undefined;
  if (finished && !own) {
    cs.push(el('span', 'muted', 'The message box is hidden on a finished ticket.'));
  }
  const earlyStep = job.early_step === true;
  if (earlyStep && live === null) {
    cs.push(el('span', 'muted', 'A workflow step takes no messages.'));
  }
  byId('composer-sentence').replaceChildren(...cs);
  renderPlanner(job);
  if (live === null) {
    msg.hidden = finished || earlyStep || own;
    msg.disabled = !(job.availability?.say === '' || pausedTurn(job));
    const resumeWord = job.state === 'waiting_limit' ? 'Resume now' : 'Resume';
    msg.placeholder = job.availability?.resume === '' ? (pausedTurn(job) ? `${resumeWord} sends this to the Implementer, if you write one` : `${resumeWord}, then message the Implementer`)
      : (msg.disabled ? PLACEHOLDER_OFF[job.state] : undefined) ?? PLACEHOLDER[job.state] ?? 'Message';
  } else if (inStopCard(msg)) {
    refreshSend(live.job);
  } else {
    msg.hidden = true;
  }
  // The card has the choices of a stop. The buttons of the Job menu stand below the Stream too in a workflow without an Implementer.
  const offered = listedActions(job).filter((shown) => live === null || JOB_MENU_ACTIONS.includes(shown.action));
  const shownHere = offered.filter((shown) => !JOB_MENU_ACTIONS.includes(shown.action) && (!ready || shown.action === 'say'));
  const delivery = own ? undefined : shownHere.find((shown) => MR_SCREEN_ACTIONS.includes(shown.action));
  const buttons: HTMLElement[] = own ? ownWorkflowActs(job, offered, live !== null && stopChoices(live.job).length > 0) : shownHere.filter((shown) => !MR_SCREEN_ACTIONS.includes(shown.action))
    .map((shown) => actionButton(job, shown.action, shown.label, `btn${shown.primary ? ' primary' : ''}${shown.danger ? ' danger' : ''}`));
  if (delivery !== undefined) {
    buttons.unshift(mrLinkButton(job, `btn${delivery.primary ? ' primary' : ''}`));
  }
  keepFocus(byId('acts'), () => byId('acts').replaceChildren(...buttons));
  // The hand-over panel gives the message field back to its row before the ready row takes its place below it.
  if (job.state === 'handed_over') {
    renderHandoverPanel(job, state.detail);
  } else {
    placeHandoverPanel(null);
  }
  renderReadyPanel(job);
  composerRow().hidden = job.state === 'handed_over' || (ready && !readyAsk.has(keyOf(job))) || (live !== null && buttons.length === 0);
  if (live !== null || ready) {
    byId('composer-sentence').hidden = cs.length === 0;
  }
  if (live !== null) {
    byId('composer').classList.toggle('bare', cs.length === 0 && buttons.length === 0);
  }
  renderJobTools();
  renderMrChecks();
}

function doneWords(detail: JobDetail): HTMLElement[] {
  return [
    el('b', '', readingCount(detail)),
    ...(listedActions(detail.job).some(({ action }) => action === 'archive') ? [el('span', 'muted', 'Archive takes it off the Board. The results stay in Stats, under Tickets.')] : []),
  ];
}

const PAUSE_NOTES: Readonly<Partial<Record<OwnStepView['kind'], string>>> = {
  skill: 'Pause stops the step; Resume runs it again.',
  command: 'Pause cuts off a running command. Resume then starts it or asks you how to go on.',
};

// All that is offered on a workflow without an Implementer, in the server's order with Abort last. No
// session is there to read a message. Beside a card with choices none of these leads on.
function ownWorkflowActs(job: JobSummary, offered: readonly ShownAction[], card: boolean): HTMLElement[] {
  const shown = offered.filter(({ action }) => action !== 'goon' && action !== 'say').sort((a, b) => Number(a.action === 'abort') - Number(b.action === 'abort'));
  const lead = card ? undefined : shown.find(({ danger }) => !danger);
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
    keepToolsFocus(() => keepFocus(tools, () => tools.replaceChildren(...jobMenuControls(shownDetail()?.job ?? null))));
  }
}

// Another entry can stand in the menu after a new drawing, and a button of the link editor can be off or
// gone. The focus stays in the menu or in the editor.
function keepToolsFocus(work: () => void): void {
  const inside = (selector: string): boolean => closestOf(document.activeElement, selector) !== null;
  const [inMenu, inEditor] = [inside('.job-menu'), inside('.job-chat')];
  withChatFocus(work);
  if (inMenu && state.jobMenu && !inside('.job-menu')) {
    (jobMenuItems()[0] ?? jobMenuToggle())?.focus();
  } else if (inEditor && jobChat !== null && !inside('.job-chat')) {
    $('job-chat-input')?.focus();
  }
}

function renderPlanner(job: JobRow | null): void {
  const block = byId('planner');
  const planner = job?.planner;
  if (job === null || !plansInMenu(job)) {
    jobChat = null;
  }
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
  const claude = planner.owner === 'claude_code' && discuss !== null;
  if (claude) {
    jobPlannerWatch(job);
  } else {
    jobPlannerLeave();
  }
  if (plansInMenu(job)) {
    block.replaceChildren();
    block.hidden = true;
    return;
  }
  if (claude) {
    links.append(...jobPlannerControls(job, false));
  } else if (discuss !== null && typeof discuss.message === 'string') {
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
  content.push(chatLinkField('job', key, typeof planner.chat === 'string' ? planner.chat : null, (what) => ({ act: `chat-${what}` })));
  withChatFocus(() => keepFocus(block, () => block.replaceChildren(...content)));
  block.hidden = false;
}

function composerRow(): HTMLElement {
  const crow = byId('composer').querySelector<HTMLElement>('.crow');
  if (crow === null) {
    throw new Error('The composer has no .crow row');
  }
  return crow;
}

const listedActions = (job: JobRow): readonly ShownAction[] => (Array.isArray(job.actions) ? job.actions : []);

const MR_SCREEN_ACTIONS: readonly string[] = ['review-mr', 'approve', 'mr-create', 'mr-merge', 'mr-status', 'merged-archive', 'handed-done'];

function mrLinkButton(job: JobRow, className: string): HTMLButtonElement {
  const label = job.state === 'ready_for_human_review' ? ACTION_LABELS['review-mr']! : job.state === 'needs_human' ? 'Push again on the Merge request screen' : 'View merge request';
  const node = button(className, label, { goto: 'mr' });
  node.id = 'mr-screen-button';
  return node;
}

function actionButton(job: JobRow, action: string, label: string, className: string): HTMLButtonElement {
  const node = button(className, label, { act: action });
  node.id = `${action}-button`;
  const reason = choiceOff(job, action, byIdAs('msg', 'textarea').value);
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
  keepFocus(row, () => row.replaceChildren(actionButton(job, 'say', 'Ask for changes', 'btn')));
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

function moreMenu(items: readonly HTMLElement[]): HTMLElement {
  const wrap = el('div', 'ho-more');
  const toggle = button('btn small', 'More ▾', { homenu: '' });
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
  takeback.append(el('span', 'muted', 'Your checkout returns to how it was; the ticket goes back to Review.'));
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

// The last refusal of a hand-over that this page asked for, with the ready run that it was asked for.
const handoverRefusals = new Map<string, { run: string; code: string; message: string }>();

function dropHandoverRefusal(job: JobRow): void {
  const held = handoverRefusals.get(keyOf(job));
  if (held !== undefined && (job.created_at > held.run || (job.created_at === held.run && job.state !== 'ready_for_human_review'))) {
    handoverRefusals.delete(keyOf(job));
  }
}

// Why a ready job is not in the checkout: what stands in the way now, else the last refusal. Empty when there is neither.
function handoverReason(job: JobRow): string {
  const off = choiceOff(job, 'handover', '');
  if (off !== '') {
    return `Off: ${off}`;
  }
  const held = handoverRefusals.get(keyOf(job));
  const refusal = held?.run === job.created_at ? held : job.handoff_skipped;
  return typeof refusal?.message !== 'string' ? '' : refusal.code === 'checkout_dirty' ? 'Not in your checkout: it has changes of its own.' : refusal.message;
}

function chatGptLink(job: JobRow): string | null {
  const url = job.planner?.discuss?.url;
  return typeof url === 'string' && url.startsWith(CHATGPT_PREFILL_URL) ? url : null;
}

// The one row of a ready job, under its message field. Open Ask for a change before a pending focus
// request tries to reach the message box.
function renderReadyPanel(job: JobRow | null): void {
  const key = job === null ? null : keyOf(job);
  const ready = job !== null && job.state === 'ready_for_human_review';
  if (key !== null && !ready) {
    readyAsk.delete(key);
  }
  let row = $('ready-panel');
  if (row !== null && (!ready || row.dataset.key !== key)) {
    row.remove();
    row = null;
  }
  if (!ready || key === null) {
    return;
  }
  // The row stays over a redraw, and with it how far it is scrolled.
  if (row === null) {
    row = el('div', 'ready');
    row.id = 'ready-panel';
    row.dataset.key = key;
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', STATE_HEAD.ready_for_human_review);
    composerRow().after(row);
  }
  if (state.wantFocus === 'composer') {
    readyAsk.add(key);
  }
  const handover = listedActions(job).find((shown) => shown.action === 'handover');
  // The server names the action that the workspace prefers. The review leads while the button of the hand-over is off.
  const leads = handover?.primary === true && choiceOff(job, 'handover', '') === '';
  const ask = button('btn', 'Ask for a change', { act: 'ask' });
  ask.id = 'ask-button';
  ask.setAttribute('aria-expanded', String(readyAsk.has(key)));
  const parts: HTMLElement[] = [el('span', 'ready-chip', STATE_HEAD.ready_for_human_review), mrLinkButton(job, `btn${leads ? '' : ' primary'}`), ask];
  if (handover !== undefined) {
    const node = actionButton(job, 'handover', ACTION_LABELS.handover!, `btn rd-hand${leads ? ' primary' : ''}`);
    // The actions card has the other button of this action.
    node.id = 'ready-handover-button';
    const reason = handoverReason(job);
    if (reason !== '') {
      const why = el('span', 'rd-why', reason);
      why.id = 'ready-handover-why';
      why.setAttribute('title', reason);
      node.setAttribute('aria-describedby', why.id);
      parts.push(why);
    }
    parts.push(node);
  }
  const drawn = row;
  keepFocus(drawn, () => drawn.replaceChildren(...parts));
}

// The ways to discuss the result, as entries of a menu.
function discussItems(job: JobRow): HTMLElement[] {
  if (job.planner?.owner === 'claude_code' && job.planner.discuss !== null) {
    return jobPlannerControls(job, true);
  }
  if (typeof job.planner?.discuss?.message !== 'string') {
    return [];
  }
  const url = chatGptLink(job);
  return [url !== null ? Object.assign(tabLink('ho-item', 'Discuss the result ↗', url), { id: 'planner-chatgpt-link' }) : button('ho-item', 'Copy the message for the planner', { act: 'planner-copy' })];
}

const JOB_MENU_ACTIONS: readonly string[] = ['pause', 'resume', 'abort', 'restart', 'archive'];

// The words of the Job menu, also for the buttons below the Stream.
const jobActionLabel = (job: JobSummary | null, { action, label }: ShownAction): string =>
  (action === 'abort' && job?.state !== 'needs_human' ? 'Stop…' : action === 'archive' ? 'Archive…' : label);

// A working, a stopped and a ready job have the planning chat in Job ▾, and so has a finished workflow whose
// one row at the lower edge is Archive's. In every other state it stands where the state has its controls.
const plansInMenu = (job: JobRow): boolean => job.state === 'working' || job.state === 'needs_human' || job.state === 'ready_for_human_review'
  || (job.state === 'completed' && finishedOwn() !== null);
// The job whose link editor stands open beside Job ▾.
let jobChat: string | null = null;

function planningItems(job: JobRow): HTMLElement[] {
  const { planner } = job;
  if (!plansInMenu(job) || planner === undefined || planner === null) {
    return [];
  }
  const items = discussItems(job);
  const chat = planningChatHref(planner.chat);
  if (chat !== null) {
    items.push(Object.assign(tabLink('ho-item', 'Open the planning chat ↗', chat), { id: 'job-chat-open' }));
  }
  items.push(Object.assign(button('ho-item', 'Planning chat link…', { act: 'job-chat' }), { id: 'job-chat-edit' }));
  return items;
}

function jobChatEditor(job: JobRow): HTMLElement[] {
  const key = keyOf(job);
  if (jobChat !== key || !plansInMenu(job) || job.planner === undefined || job.planner === null) {
    return [];
  }
  const box = el('div', 'job-chat');
  box.id = 'job-chat';
  box.setAttribute('role', 'group');
  box.setAttribute('aria-label', 'Planning chat link');
  box.append(chatLinkField('job', key, typeof job.planner.chat === 'string' ? job.planner.chat : null, (what) => ({ act: `chat-${what}` })), button('btn small', 'Close', { act: 'job-chat-close' }));
  return [box];
}

function closeJobChat(): void {
  jobChat = null;
  renderJobTools();
  jobMenuToggle()?.focus();
}

// The menu and the editor close with the page of their job. The field keeps what was typed there.
function leaveJobTools(): void {
  if (jobChat !== ui.job) {
    jobChat = null;
  }
  if (ui.job === null) {
    state.jobMenu = false;
  }
}

function jobMenuControls(job: JobRow | null): HTMLElement[] {
  const listed = job === null ? [] : listedActions(job).filter((item) => JOB_MENU_ACTIONS.includes(item.action));
  const shown = listed.filter((item) => availability(item.action, job) === '');
  const planning = job === null ? [] : planningItems(job);
  const none = shown.length === 0 && planning.length === 0;
  const nodes: HTMLElement[] = [];
  const resume = shown.find((item) => item.action === 'resume');
  // A workflow without an Implementer has its Resume below the Stream.
  if (job !== null && job.own_workflow === undefined && (job.state === 'paused' || job.state === 'waiting_limit') && resume !== undefined) {
    nodes.push(actionButton(job, 'resume', resume.label, 'btn small primary'));
  }
  const wrap = el('div', 'job-more');
  const toggle = button('btn small', 'Job ▾', { jobmenu: '' });
  toggle.setAttribute('aria-haspopup', 'menu');
  toggle.setAttribute('aria-expanded', String(state.jobMenu && !none));
  toggle.disabled = none;
  if (none) {
    toggle.setAttribute('title', job === null ? availability('abort', null) : listed[0] === undefined ? 'Nothing to do on the ticket itself now.' : availability(listed[0].action, job));
  }
  const menu = el('div', 'ho-menu job-menu');
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', 'Job');
  menu.hidden = !state.jobMenu || none;
  for (const item of shown) {
    const entry = button(`ho-item${item.action === 'abort' ? ' danger' : ''}`, jobActionLabel(job, item), { act: item.action });
    entry.id = `job-${item.action}`;
    entry.setAttribute('role', 'menuitem');
    if (state.confirm !== null || archiveAsked() !== null) {
      entry.disabled = true;
      entry.setAttribute('title', CONFIRM_OPEN);
    }
    menu.append(entry);
  }
  if (shown.length > 0 && planning.length > 0) {
    const line = el('div', 'ho-sep');
    line.setAttribute('role', 'separator');
    menu.append(line);
  }
  planning.forEach((item) => item.setAttribute('role', 'menuitem'));
  menu.append(...planning);
  wrap.append(toggle, menu, ...(job === null ? [] : jobChatEditor(job)));
  nodes.push(wrap);
  return nodes;
}

const jobMenuToggle = (): HTMLElement | null => byId('jhead').querySelector<HTMLElement>('[data-jobmenu]');
const jobMenuItems = (): HTMLElement[] => [...byId('jhead').querySelectorAll<HTMLElement>('.job-menu [role="menuitem"]')].filter((item) => !isDisabled(item));

function setJobMenu(open: boolean, focus: 'first' | 'last' | 'toggle' | null = open ? 'first' : null): void {
  if (state.jobMenu === open) {
    return;
  }
  state.jobMenu = open;
  // The menu opens where the link editor stands. What was typed there stays in its field.
  jobChat = open ? null : jobChat;
  renderHead();
  if (focus === 'toggle') {
    jobMenuToggle()?.focus();
  } else if (focus !== null) {
    jobMenuItems().at(focus === 'first' ? 0 : -1)?.focus();
  }
}

// Return true only for the toggle click so routing can stop handling it.
function jobMenuClick(clicked: HTMLElement | null, target: HTMLElement | null): boolean {
  const chosen = clicked?.closest('.job-menu [role="menuitem"]') ?? null;
  if (state.jobMenu && clicked !== null && clicked.closest('[data-jobmenu]') === null && (clicked.closest('.job-menu') === null || chosen !== null)) {
    setJobMenu(false, chosen === null ? null : 'toggle');
  }
  if (target?.dataset.jobmenu === undefined) {
    return false;
  }
  setJobMenu(!state.jobMenu);
  return true;
}

// The keys of a menu (DESIGN.md, The pages and the top bar). In the link editor only Escape is the page's.
function jobMenuKeys(event: KeyboardEvent, target: HTMLElement | null): boolean {
  const { key } = event;
  if (ui.job === null || event.altKey || event.ctrlKey || event.metaKey) {
    return false;
  }
  const inEditor = closestOf(target, '.job-chat') !== null;
  if (jobChat === ui.job && !state.jobMenu && key === 'Escape' && (inEditor || !isField(target))) {
    event.preventDefault();
    closeJobChat();
    return true;
  }
  if (inEditor) {
    return false;
  }
  const inside = closestOf(target, '.job-more') !== null;
  if (!state.jobMenu) {
    if (!inside || (key !== 'ArrowDown' && key !== 'ArrowUp')) {
      return false;
    }
    event.preventDefault();
    setJobMenu(true, key === 'ArrowUp' ? 'last' : 'first');
    return true;
  }
  if (key === 'Escape') {
    event.preventDefault();
    setJobMenu(false, 'toggle');
    return true;
  }
  if (!inside) {
    return false;
  }
  if (key === 'Tab') {
    // From the toggle the browser's own step goes to what stands before or after it.
    setJobMenu(false, 'toggle');
    return true;
  }
  const items = jobMenuItems();
  const at = items.findIndex((item) => item === document.activeElement);
  if (key === ' ' && at >= 0) {
    event.preventDefault();
    items[at]!.click();
    return true;
  }
  const to = menuStep(key, at);
  if (to !== null && items.length > 0) {
    event.preventDefault();
    items.at(to % items.length)?.focus();
  }
  return true;
}

// Opens Job ▾ at the way to discuss the result. False where the job has none.
function focusDiscuss(job: JobRow): boolean {
  if (!plansInMenu(job) || (job.planner?.discuss ?? null) === null) {
    return false;
  }
  setJobMenu(true);
  const [discuss] = planningItems(job).map((item) => jobMenuItems().find((each) => item.id !== '' && each.id === item.id)).filter((item) => item !== undefined);
  discuss?.focus();
  return true;
}

const COMPOSER_ACTS: readonly string[] = ['planner-copy', 'planner-discuss', 'chat-save', 'chat-remove', 'ask', 'job-chat', 'job-chat-close'];

function composerAct(action: string, job: JobRow): void {
  const key = keyOf(job);
  const planner = job.planner;
  if (action === 'job-chat-close') {
    closeJobChat();
  } else if (action === 'job-chat') {
    jobChat = key;
    renderJobTools();
    $('job-chat-input')?.focus();
  } else if (action === 'ask') {
    const opened = !readyAsk.delete(key);
    if (opened) {
      readyAsk.add(key);
    }
    renderComposer();
    $(opened ? 'msg' : 'ask-button')?.focus();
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
