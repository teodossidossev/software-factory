// board-cards.js, draws the job, plan and question cards of the Board, the groups of Working and
// Needs you, and the rows of Waiting. Such a row can have several actions, each card has at most one.
'use strict';

function stepOf(job: JobRow): string {
  if (landingOf(job) !== null) {
    return 'Landing';
  }
  const named = ownStepSentence(job);
  if (named !== undefined) {
    return named;
  }
  switch (job.state) {
    case 'starting':
      return 'Starting';
    case 'working':
      return 'Implementing';
    case 'running_step':
      return 'Running a workflow step';
    case 'awaiting_review':
      return 'Reviewing';
    case 'preparing_mr':
      return 'Preparing merge request';
    case 'waiting_limit':
      return 'Waiting for limits';
    case 'paused':
      return 'Paused';
    default:
      return job.state;
  }
}

function limitWords(job: JobRow): string {
  if (job.limit?.reset_seen === true) {
    return job.limit.kind === 'login' ? 'The Claude login retry is due. Open the job to resume.' : 'The usage limit reset. Open the job to resume.';
  }
  if (job.limit?.kind === 'login') {
    return `The Claude login expired; the factory retries at ${limitClock(job) ?? 'its time'}.`;
  }
  const who = LIMIT_PROVIDERS[job.limit?.provider ?? ''] ?? 'The';
  return `${who === 'The' ? 'The' : `The ${who}`} usage limit resets at ${limitClock(job) ?? 'its reset'}; the job holds its slot.`;
}

function thinProgress(job: JobRow): HTMLElement[] {
  const steps = job.progress?.steps ?? [];
  if (steps.length === 0) {
    return [];
  }
  const done = steps.filter((step) => step.done).length;
  const bar = el('progress', 'thin');
  bar.max = steps.length;
  bar.value = done;
  bar.setAttribute('aria-label', `${done} of ${steps.length} steps`);
  return [bar];
}

function jobHead(job: JobRow, extra: HTMLElement | null): HTMLElement {
  const row = el('div', 'row1');
  row.append(el('span', 'key', job.ticket), wsChip(job.workspace));
  if (extra !== null) {
    row.append(extra);
  }
  return row;
}

const FACTORY_ACTORS: readonly string[] = ['Factory', 'MR writer'];

// A missing cost_complete field counts as complete.
const costWords = (job: JobRow, soFar: boolean): string => `${job.cost_complete === false ? 'at least ' : ''}${money(job.cost_usd)}${soFar ? ' so far' : ''}`;

// The server writes the whole line, and only for a job before its end that is out of the usual.
const unusualLine = (job: JobRow): HTMLElement[] => (typeof job.unusual === 'string' ? [el('div', 'unusual', job.unusual)] : []);

function workingCard(job: JobRow): HTMLLIElement {
  const key = keyOf(job);
  const item = boardCard(key, job.workspace);
  item.dataset.open = key;
  const cost = typeof job.cost_usd === 'number' && job.cost_usd > 0 ? el('span', 'money', costWords(job, RUNNING.includes(job.state))) : null;
  item.append(jobHead(job, cost), el('div', 'title', titleOf(job)));
  const step = el('div', 'step');
  step.append(el('b', '', stepOf(job)));
  const position = ownStepPosition(job);
  if (position !== undefined) {
    step.append(document.createTextNode(` · ${position}`));
  }
  const progress = job.progress;
  if (RUNNING.includes(job.state) && landingOf(job) === null && progress !== null && typeof progress === 'object') {
    const [from, to] = [localTime(progress.ready_from).slice(11, 16), localTime(progress.ready_to).slice(11, 16)];
    step.append(document.createTextNode(` · ready around ${from === to ? from : `${from}–${to}`}`));
  }
  item.append(...(landingOf(job) === null ? thinProgress(job) : []), step, ...unusualLine(job));
  if (landingOf(job) !== null) {
    item.append(el('div', 'meta', 'The factory pushes, merges and archives it by itself.'));
  } else if (job.state === 'waiting_limit') {
    item.append(el('div', 'meta parked', limitWords(job)));
  } else if (job.state === 'paused') {
    item.append(el('div', 'meta', pausedWords(job)));
    if (job.task_changed === true) {
      item.append(el('div', 'meta note', 'Task file changed since the job started'));
    }
    if (job.actions.some((shown) => shown.action === 'resume')) {
      const act = el('div', 'act');
      const resume = button('btn small', ACTION_LABELS.resume, { run: 'resume', key });
      const why = availability('resume', job);
      resume.disabled = why !== '';
      if (why !== '') {
        resume.title = why;
      }
      act.append(resume);
      item.append(act);
    }
  } else if (job.state === 'running_step' && job.now !== undefined && job.now !== null) {
    // The step that ended last judged the work. Here `who` is that step's ID, shown as its name.
    item.append(el('div', 'meta judgement', `${wpHuman(job.now.who)} ${job.now.what}`));
  } else if (position === undefined) {
    // In a workflow without an Implementer it is always the factory that works, so its card has no such line.
    const now = nowLine(job);
    const line = el('div', 'meta now');
    line.append(el('b', FACTORY_ACTORS.includes(now.who) ? 'factory' : '', now.who), document.createTextNode(' '), el('span', '', now.what));
    line.setAttribute('title', now.what);
    item.append(line);
    if (job.state === 'preparing_mr' && typeof job.cypress_progress === 'string' && job.cypress_progress !== '') {
      item.append(el('div', 'meta progress', job.cypress_progress));
    }
  }
  item.append(...cardOutcome(key, false));
  return item;
}

function waitingAge(since: string): HTMLElement {
  const at = Date.parse(since);
  const age = el('span', 'money age', Number.isFinite(at) ? `waiting ${dur(Date.now() - at)}` : 'waiting');
  if (Number.isFinite(at)) {
    age.setAttribute('title', `Waiting since ${localTime(since)}`);
  }
  return age;
}

function noticesOf(job: JobRow): HTMLElement[] {
  const notes: HTMLElement[] = [];
  const skipped = skippedNote(job).trim();
  if (skipped !== '') {
    notes.push(el('div', 'meta note', skipped));
  }
  if (job.task_changed === true) {
    notes.push(el('div', 'meta note', 'Task file changed since the job started'));
  }
  if (typeof job.turn_limit === 'string') {
    notes.push(el('div', 'meta note', job.turn_limit));
  }
  return [...notes, ...lastReviewCardLine(job)];
}

function nextStep(job: JobRow): { say: string; sayClass: string; action: HTMLElement | null } {
  const key = keyOf(job);
  const named = ownStepSentence(job);
  if (job.state === 'ready_for_human_review') {
    return { say: 'Reviews are clean and the MR text is written.', sayClass: 'ready', action: button('btn primary small', 'Review', { open: key, screen: 'mr' }) };
  }
  if (job.state === 'handed_over') {
    return { say: 'In your checkout. Review it there and push when you are ready.', sayClass: 'ready', action: button('btn primary small', 'View merge request', { open: key, screen: 'mr' }) };
  }
  if (RESTARTABLE.includes(job.state)) {
    const say = named ?? (job.state === 'aborted' ? 'Aborted by you. The branch stays.' : `Failed${typeof job.error?.message === 'string' ? `: ${job.error.message}` : '.'}`);
    return { say, sayClass: 'err', action: button('btn small', 'Restart or archive', { open: key, focus: 'composer' }) };
  }
  if (job.state === 'completed') {
    // The last line of what the workflow said last, on one line of the card.
    const last = job.own_workflow?.result?.split('\n').findLast((line) => line.trim() !== '');
    return { say: last?.trim() ?? 'Workflow completed.', sayClass: last === undefined ? '' : 'result', action: button('btn small', 'Open the results', { open: key }) };
  }
  if (job.state === 'pushed') {
    return { say: 'Pushed and waiting for merge', sayClass: '', action: discussAction(job) };
  }
  const stop = jobStop(job);
  if (job.stop_code === 'mr_push_failed' || job.stop_code === 'mr_push_protected') {
    return { say: stop.reason, sayClass: 'err', action: button('btn primary small', 'View merge request', { open: key, screen: 'mr' }) };
  }
  if (job.stop_kind === 'error') {
    // A stop before the first change cannot be archived, and only the job's page has all its choices.
    const label = job.early_step === true ? 'Open the job' : 'Restart or archive';
    return { say: named ?? stop.reason, sayClass: 'err', action: button('btn primary small', label, { open: key, focus: 'composer' }) };
  }
  const say = named ?? (job.stop_code === 'implementer_question' ? 'The Implementer waits for your answer.' : stop.reason);
  const focus = (stopCount(job) ?? 0) > 0 ? 'stop' : 'composer';
  return { say, sayClass: 'ask', action: button('btn primary small', 'Open the decision', { open: key, focus }) };
}

function discussAction(job: JobRow): HTMLElement | null {
  const planner = job.planner;
  const discuss = planner?.discuss ?? null;
  if (planner === undefined || planner === null || discuss === null || typeof discuss.message !== 'string') {
    return null;
  }
  const key = keyOf(job);
  if (typeof discuss.url === 'string' && discuss.url.startsWith(CHATGPT_PREFILL_URL)) {
    return tabLink('btn small linkbtn', 'Discuss the result ↗', discuss.url);
  }
  if (planner.owner === 'claude_code') {
    return button('btn small', 'Discuss the result', { open: key, focus: 'planner' });
  }
  const copy = button('btn small', 'Copy the message for the planner');
  const message = discuss.message;
  copy.addEventListener('click', (event) => {
    event.stopPropagation();
    copyValue(message, byIdAs('card-copy-text', 'textarea'), (text) => toast({ level: 'info', text: `${text} The message for the planner of ${key}.` }));
  });
  return copy;
}

// A workflow step before the first change stands in no round, and a measured cost shows also at zero.
function waitingFacts(job: JobRow): string[] {
  const position = ownStepPosition(job);
  return [
    ...(position !== undefined ? [position] : job.early_step === true ? [] : [counted(job.iteration, 'round')]),
    ...(typeof job.cost_usd === 'number' ? [costWords(job, false)] : []),
  ];
}

// The card of a job that stands still. In the open groups of Needs you and with the coordinator it also
// says its rounds, its cost and the comments not sent. The ring dot marks what is the user's.
function needsCard(job: JobRow, place: 'you' | 'coordinator' | 'folded'): HTMLLIElement {
  const key = keyOf(job);
  const item = boardCard(key, job.workspace);
  item.dataset.open = key;
  const head = el('div', 'row1');
  if (place !== 'coordinator') {
    item.classList.add('you');
    head.append(youDot());
  }
  head.append(el('span', 'key', job.ticket), wsChip(job.workspace));
  if (job.state === 'needs_human' && typeof job.error?.code === 'string') {
    const code = el('span', 'tag', job.error.code);
    code.setAttribute('title', 'error code');
    head.append(code);
  }
  head.append(waitingAge(job.updated_at));
  const step = nextStep(job);
  // At a used-up cap the card also says what the job asks: which step, how often, and what Yes means.
  const asked = job.state === 'needs_human' && job.stop_code === 'workflow_edge_question' ? [el('div', 'asked', jobStop(job).sentence(job))] : [];
  item.append(head, el('div', 'title', titleOf(job)), el('div', `say ${step.sayClass}`.trim(), step.say), ...asked, ...unusualLine(job));
  const position = ownStepPosition(job);
  const facts = place !== 'folded' ? waitingFacts(job) : position !== undefined ? [position] : [];
  if (facts.length > 0) {
    item.append(el('div', 'meta', facts.join(' · ')));
  }
  const pending = job.pending_review_comments ?? 0;
  const unsent = pending > 0 ? [el('div', 'meta note', `${counted(pending, 'review comment')} not sent`)] : [];
  if (job.state === 'pushed') {
    if (hasMr(job)) {
      const line = el('div', 'meta');
      line.append(document.createTextNode(`#${job.mr.number} ${job.mr.state} `), mrLink(job.mr));
      item.append(line);
    }
    item.append(...unsent);
  } else if (job.state === 'completed') {
    if (typeof job.completion_note === 'string' && job.completion_note !== '') {
      item.append(el('div', 'meta note', job.completion_note));
    }
  } else {
    item.append(...noticesOf(job), ...(place === 'folded' ? [] : unsent));
  }
  if (step.action !== null) {
    const act = el('div', 'act');
    act.append(step.action);
    item.append(act);
  }
  item.append(...cardOutcome(key, job.state !== 'pushed'));
  return item;
}

function youDot(): HTMLElement {
  const dot = el('i', 'youdot');
  dot.setAttribute('aria-hidden', 'true');
  return dot;
}

function planCard(row: TicketRow): HTMLLIElement {
  const key = keyOf(row);
  const item = boardCard(key, row.workspace);
  item.classList.add('you');
  item.dataset.ticket = key;
  const head = el('div', 'row1');
  head.append(youDot(), el('span', 'key', row.ticket), wsChip(row.workspace), waitingAge(row.planner_waiting_since ?? ''));
  const act = el('div', 'act');
  act.append(button('btn primary small', 'Open the plan', { ticket: key }));
  item.append(head, el('div', 'title', row.title), el('div', 'say ask', 'The planner waits for your answer'), act);
  return item;
}

// The question's text is text, with its own line breaks. All questions share the link of the one chat.
function questionCard(question: CoordinatorQuestion): HTMLLIElement {
  const item = boardCard(question.id, '');
  item.classList.add('you');
  item.dataset.question = question.id;
  const head = el('div', 'row1');
  head.append(youDot(), el('span', 'say ask', 'The coordinator asks'), waitingAge(question.at));
  item.append(head, el('div', 'asked', question.text));
  if (coord.link === null) {
    item.append(el('div', 'meta', 'Answer in the chat where the coordinator asked.'));
  } else {
    const act = el('div', 'act');
    act.append(tabLink('btn primary small linkbtn', 'Answer in the chat', coord.link));
    item.append(act);
  }
  return item;
}

// Says that the questions are not there yet, or that those shown are of an earlier answer.
function questionsLine(): HTMLElement[] {
  return coord.read === 'loading' ? [el('p', 'muted grpnote', 'Loading coordinator questions…')]
    : coord.read === 'failed' ? [el('p', 'err-text grpnote', 'Could not read the coordinator\'s questions.')] : [];
}

function workingGroups(placed: Placed): HTMLElement[] {
  return [
    ...(placed.working.length > 0 ? [groupOf('working', 'main', null, placed.working.map(workingCard), false)] : []),
    ...(placed.coordinator.length > 0 ? [groupOf('working', 'coordinator', 'With the coordinator', placed.coordinator.map((job) => needsCard(job, 'coordinator')), false)] : []),
    ...(placed.paused.length > 0 ? [groupOf('working', 'paused', 'Paused', placed.paused.map(workingCard), true)] : []),
  ];
}

function youGroups(placed: Placed): HTMLElement[] {
  const open: ReadonlyArray<[name: string, label: string, cards: HTMLLIElement[]]> = [
    ['answer', 'Answer', placed.answer.map((entry) => (isPlan(entry) ? planCard(entry) : questionCard(entry)))],
    ['decide', 'Decide', placed.decide.map((job) => needsCard(job, 'you'))],
    ['review', 'Review', placed.review.map((job) => needsCard(job, 'you'))],
    ['checkout', 'In your checkout', placed.checkout.map((job) => needsCard(job, 'you'))],
  ];
  const folded: ReadonlyArray<[name: string, label: string, jobs: JobRow[]]> = [
    ['stopped', 'Stopped, waiting for restart or archive', placed.stopped],
    ['completed', 'Results to read', placed.completed],
    ['pushed', 'Pushed, waiting for merge', placed.pushed],
  ];
  return [
    ...questionsLine(),
    ...open.filter(([, , cards]) => cards.length > 0).map(([name, label, cards]) => groupOf('you', name, label, cards, false)),
    ...folded.filter(([, , jobs]) => jobs.length > 0).map(([name, label, jobs]) => groupOf('you', name, label, jobs.map((job) => needsCard(job, 'folded')), true)),
  ];
}

// A manual start can bypass open dependencies and the global queue.
function startNowText(row: TicketRow): string {
  const open = landsAfter(row).filter(depOpen).map((dep) => depLabel(keyOf(dep), row.workspace));
  const waits = open.length > 0 ? ` It lands after ${open.join(', ')}, not merged yet: a start by hand does not wait for them.` : '';
  if (!isQueued(row)) {
    return waits;
  }
  const ahead = row.queue_position - 1;
  return `${waits} It starts now instead of waiting in the queue, ${ahead === 0 ? 'where it is first' : `passing ${counted(ahead, 'ticket')} ahead of it`}.`;
}

const DEPS_SHOWN = 2;

function cardOutcome(key: string, doubts: boolean): HTMLElement[] {
  const parts: HTMLElement[] = [];
  const outcome = state.outcomes.get(key) ?? null;
  if (outcome !== null) {
    parts.push(el('div', `outcome ${outcome.level}`, outcome.text));
  }
  const doubt = doubts ? state.doubts.get(key) : undefined;
  if (doubt !== undefined && doubt !== '') {
    parts.push(el('div', 'outcome error', doubt));
  }
  return parts;
}

function checkNote(row: TicketRow): string {
  const check = row.check;
  if (check !== null && typeof check === 'object' && check.running === true) {
    return 'checking…';
  }
  if (check?.state === 'not_needed') {
    return 'check not needed';
  }
  if (check === null || typeof check !== 'object' || check.state === 'none') {
    return 'not checked';
  }
  const text = check.state === 'ready' ? 'check: ready' : check.state === 'failed' ? 'check failed' : `not ready: ${check.blockers} blocker, ${check.majors} major`;
  return `${text}${check.stale ? ' · stale' : ''}`;
}

function depsShort(row: TicketRow): HTMLElement | null {
  const deps = landsAfter(row);
  if (deps.length === 0) {
    return null;
  }
  const line = el('div', 'deps waits');
  line.append(el('span', 'lbl', 'Waits for'), ...deps.slice(0, DEPS_SHOWN).map((dep) => depChip(keyOf(dep), row.workspace, depState(dep))));
  if (deps.length > DEPS_SHOWN) {
    line.append(el('span', 'muted', `+ ${deps.length - DEPS_SHOWN} more`));
  }
  return line;
}

function waitingRow(row: TicketRow): HTMLLIElement {
  const key = keyOf(row);
  const item = boardCard(key, row.workspace);
  item.classList.add('wrow');
  if (state.highlight === key) {
    item.classList.add('hl');
  }
  item.dataset.ticket = key;
  const queued = state.queue !== null && isQueued(row);
  const head = el('div', 'row1');
  if (queued) {
    item.setAttribute('draggable', 'true');
    item.dataset.q = String(row.queue_position - 1);
    item.dataset.expand = key;
    item.setAttribute('aria-expanded', String(state.expanded.has(key)));
    const pos = el('span', 'pos', String(row.queue_position));
    pos.title = 'Position in the queue: drag, or Alt+Up / Alt+Down';
    head.append(pos);
  }
  // A click on a queued row expands it, so its ticket number is the way to its plan.
  const ticket = el(queued ? 'a' : 'span', 'key', row.ticket);
  if (queued) {
    ticket.setAttribute('href', `#${jobPath(key)}/ticket`);
    ticket.title = 'Open the plan';
    // A drag that begins on the link moves the row.
    ticket.setAttribute('draggable', 'false');
  }
  head.append(ticket, wsChip(row.workspace));
  if (!row.draft) {
    const note = el('span', 'tag cnote', checkNote(row));
    if (checkNote(row) === 'check not needed' && typeof row.check?.check_reason === 'string') {
      note.title = row.check.check_reason;
    }
    head.append(note);
  }
  item.append(head, el('div', 'title', row.title));
  const short = depsShort(row);
  if (short !== null && !(queued && state.expanded.has(key))) {
    item.append(short);
  }
  if (queued && row.queue_error !== null && typeof row.queue_error === 'object') {
    const failed = el('div', 'waits', `Start failed: ${row.queue_error.message}`);
    failed.title = row.queue_error.code;
    item.append(failed);
  }
  const retry = queued ? row.queue_retry : null;
  if (retry !== null) {
    const line = el('div', 'waits qretry', `start failed (${retry.code}); next try ${localTime(retry.at).slice(11, 16)}`);
    line.title = `The queue tries again by itself (failure ${retry.retries}); Remove from queue stops it`;
    item.append(line);
  }
  const approvalHeld = row.queue_reason === 'plan approval required';
  const unavailable = row.queue_reason === 'plan unavailable';
  if (queued && typeof row.queue_reason === 'string' && row.queue_reason !== '' && (row.queue_force !== true || approvalHeld || unavailable)) {
    const reason = el('div', 'waits qreason', row.queue_reason);
    reason.title = approvalHeld ? 'Approve the saved Task revision to start.' : unavailable ? 'The queue could not read the saved Task file or its workflow; open the ticket to see why'
      : 'The queue starts a ticket once the Task check of its current Task file is ready';
    item.append(reason);
    if (approvalHeld && row.queue_force === true) {
      item.append(el('div', 'waits qreason', 'plan check forced'));
    }
  }
  if (queued && state.expanded.has(key)) {
    item.append(...dependencyLines(key, board.graph, 'div').lines, ...chainLinesOf(key));
  }
  const buttons = waitingButtons(row, queued);
  if (buttons.length > 0) {
    const act = el('div', 'act');
    act.append(...buttons);
    item.append(act);
  }
  return item;
}

// Only what moves the plan on. The rest stands on the plan's page.
function waitingButtons(row: TicketRow, queued: boolean): HTMLElement[] {
  const key = keyOf(row);
  if (queued) {
    if (!state.expanded.has(key)) {
      return [];
    }
    const busy = state.setupPending.has(`ticket:${key}`) || state.ticketConfirm !== null;
    const start = button('btn small', 'Start now…', { qact: 'start', key });
    start.disabled = busy || state.startHolds.has(key);
    const remove = button('btn small', 'Remove from queue…', { qact: 'remove', key });
    remove.disabled = busy || state.setupPending.has(`queue:${key}`);
    return [start, remove];
  }
  if (row.draft || state.queue === null) {
    return [];
  }
  const add = button('btn small', 'Add to queue', { qtoggle: key });
  add.disabled = state.setupPending.has(`queue:${key}`);
  add.title = 'The factory starts it by itself when a slot is free, what it waits for is merged or completed without a change and its plan check is ready';
  return [add];
}
