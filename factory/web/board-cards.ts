// board-cards.js, a dashboard script (DASHBOARD_SCRIPTS in src/dashboard.ts) right after board.js,
// built from web/board-cards.ts into dist/web/: the board's job cards and plan cards (board.js
// places them). A Working card says the step, a thin progress bar, the ready estimate and the cost
// so far; a Needs you card the user's ring dot, how long it waits, what it waits for, the notices
// that apply and one button; a waiting plan's card Open the plan. Every card opens the job's Stream
// (or the plan) and holds at most one button. Also Start now…'s words. A classic script, loaded in
// order with defer, sharing the page's globals with the others. This file has no import or export
// on purpose: the compiler keeps it a script, so its top-level names stay the page's globals.
'use strict';

// The step a working job is on, in words.
function stepOf(job: JobRow): string {
  if (landingOf(job) !== null) {
    return 'Landing';
  }
  switch (job.state) {
    case 'starting':
      return 'Starting';
    case 'working':
      return 'Implementing';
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

// A working job's limit in words: the login retry or the usage limit's reset, and once it passed,
// that the user resumes it on the job's page.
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

// The thin progress bar of a working job: the steps done of all, none without steps.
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

// The first line of a job card: the key and the workspace chip, then right-aligned extra.
function jobHead(job: JobRow, extra: HTMLElement | null): HTMLElement {
  const row = el('div', 'row1');
  row.append(el('span', 'key', job.ticket), wsChip(job.workspace));
  if (extra !== null) {
    row.append(extra);
  }
  return row;
}

// The actors of a Now line drawn in the factory's colour.
const FACTORY_ACTORS: readonly string[] = ['Factory', 'MR writer'];

// A job's known cost in words, for its Working card, its page's header and its Home card: "$1.23",
// "at least $1.23" while a part of it is not known (a row without the field, of an older server,
// counts as complete), each with " so far" when soFar (the card and the header, while the job runs).
const costWords = (job: JobRow, soFar: boolean): string => `${job.cost_complete === false ? 'at least ' : ''}${money(job.cost_usd)}${soFar ? ' so far' : ''}`;

// A Working card: the step, the thin progress, the ready estimate and the cost so far (only a
// positive one); a parked job's limit in words; Paused's Resume, the one button, while the job's
// actions offer it.
function workingCard(job: JobRow): HTMLLIElement {
  const key = keyOf(job);
  const item = boardCard(key, job.workspace);
  item.dataset.open = key;
  const cost = typeof job.cost_usd === 'number' && job.cost_usd > 0 ? el('span', 'money', costWords(job, RUNNING.includes(job.state))) : null;
  item.append(jobHead(job, cost), el('div', 'title', titleOf(job)));
  const step = el('div', 'step');
  step.append(el('b', '', stepOf(job)));
  const progress = job.progress;
  if (RUNNING.includes(job.state) && landingOf(job) === null && progress !== null && typeof progress === 'object') {
    const [from, to] = [localTime(progress.ready_from).slice(11, 16), localTime(progress.ready_to).slice(11, 16)];
    step.append(document.createTextNode(` · ready around ${from === to ? from : `${from}–${to}`}`));
  }
  item.append(...(landingOf(job) === null ? thinProgress(job) : []), step);
  if (landingOf(job) !== null) {
    item.append(el('div', 'meta', 'The factory pushes, merges and archives it by itself.'));
  } else if (job.state === 'waiting_limit') {
    item.append(el('div', 'meta parked', limitWords(job)));
  } else if (job.state === 'paused') {
    item.append(el('div', 'meta', `Paused by you during iteration ${shownIteration(job)}`));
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
  } else {
    const now = nowLine(job);
    const line = el('div', 'meta now');
    // The actor in its colour: the factory's for the Factory and the MR writer, else the Implementer's.
    line.append(el('b', FACTORY_ACTORS.includes(now.who) ? 'factory' : '', now.who), document.createTextNode(` ${now.what}`));
    line.setAttribute('title', now.what);
    item.append(line);
    // MR preparation's running e2e run: its Cypress progress below.
    if (job.state === 'preparing_mr' && typeof job.cypress_progress === 'string' && job.cypress_progress !== '') {
      item.append(el('div', 'meta progress', job.cypress_progress));
    }
  }
  item.append(...cardOutcome(key, false));
  return item;
}

// A Needs you card's first line, with how long it waits ("waiting 14 min"; "waiting" alone for a
// time that does not parse).
function waitingAge(since: string): HTMLElement {
  const at = Date.parse(since);
  const age = el('span', 'money age', Number.isFinite(at) ? `waiting ${dur(Date.now() - at)}` : 'waiting');
  age.setAttribute('title', `Waiting since ${localTime(since)}`);
  return age;
}

// The notices of a waiting job that apply: a refused hand-over, a changed Task file, the turn
// limit, the last review's comments.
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

// The one button of a Needs you job card and what the card says above it.
function nextStep(job: JobRow): { say: string; sayClass: string; action: HTMLElement | null } {
  const key = keyOf(job);
  if (job.state === 'ready_for_human_review') {
    return { say: 'Reviews are clean and the MR text is written.', sayClass: 'ready', action: button('btn primary small', 'Review', { open: key, screen: 'mr' }) };
  }
  if (job.state === 'handed_over') {
    return { say: 'In your checkout. Review it there and push when you are ready.', sayClass: 'ready', action: button('btn primary small', 'View merge request', { open: key, screen: 'mr' }) };
  }
  if (RESTARTABLE.includes(job.state)) {
    const say = job.state === 'aborted' ? 'Aborted by you. The branch stays.' : `Failed${typeof job.error?.message === 'string' ? `: ${job.error.message}` : '.'}`;
    return { say, sayClass: 'err', action: button('btn small', 'Restart or archive', { open: key, focus: 'composer' }) };
  }
  if (job.state === 'pushed') {
    return { say: 'Pushed and waiting for merge', sayClass: '', action: discussAction(job) };
  }
  // A stop: a failed push points at the Merge request screen, which pushes again; a decision with
  // findings to decide at the stop block, any other at the box.
  const stop = stopEntry(job.stop_code, job.error?.message);
  if (job.stop_code === 'mr_push_failed' || job.stop_code === 'mr_push_protected') {
    return { say: stop.reason, sayClass: 'err', action: button('btn primary small', 'View merge request', { open: key, screen: 'mr' }) };
  }
  if (conflictHeld(job)) {
    // A hold of a rebase conflict's turn at Commit: its saved instructions; only Restart or Abort go on.
    return { say: stop.sentence(job), sayClass: 'err', action: button('btn primary small', stop.button(job), { open: key, focus: 'composer' }) };
  }
  if (job.stop_kind === 'error') {
    return { say: stop.reason, sayClass: 'err', action: button('btn primary small', 'Restart or archive', { open: key, focus: 'composer' }) };
  }
  const say = job.stop_code === 'implementer_question' ? 'The Implementer waits for your answer.' : stop.reason;
  const focus = (stopCount(job) ?? 0) > 0 ? 'stop' : 'composer';
  return { say, sayClass: 'ask', action: button('btn primary small', 'Open the decision', { open: key, focus }) };
}

// Discuss the result of a pushed job, while the server offers it (planner.discuss): the ChatGPT
// link, Claude Code's Discuss (the job page's planner block), or the message to copy.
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

// A Needs you job card (also Stopped and Pushed): the user's ring dot, how long it waits, what it
// waits for, the notices that apply, the one button, and its last outcome.
function needsCard(job: JobRow): HTMLLIElement {
  const key = keyOf(job);
  const item = boardCard(key, job.workspace);
  item.classList.add('you');
  item.dataset.open = key;
  const head = el('div', 'row1');
  head.append(youDot(), el('span', 'key', job.ticket), wsChip(job.workspace));
  if (job.state === 'needs_human' && typeof job.error?.code === 'string') {
    const code = el('span', 'tag', job.error.code);
    code.setAttribute('title', 'error code');
    head.append(code);
  }
  head.append(waitingAge(job.updated_at));
  const step = nextStep(job);
  item.append(head, el('div', 'title', titleOf(job)), el('div', `say ${step.sayClass}`.trim(), step.say));
  if (job.state === 'pushed') {
    if (hasMr(job)) {
      const line = el('div', 'meta');
      line.append(document.createTextNode(`#${job.mr.number} ${job.mr.state} `), mrLink(job.mr));
      item.append(line);
    }
    const pending = job.pending_review_comments ?? 0;
    if (pending > 0) {
      item.append(el('div', 'meta note', `${counted(pending, 'review comment')} not sent`));
    }
  } else {
    item.append(...noticesOf(job));
  }
  if (step.action !== null) {
    const act = el('div', 'act');
    act.append(step.action);
    item.append(act);
  }
  item.append(...cardOutcome(key, job.state !== 'pushed'));
  return item;
}

// The user's own step: the prototype's ring dot.
function youDot(): HTMLElement {
  const dot = el('i', 'youdot');
  dot.setAttribute('aria-hidden', 'true');
  return dot;
}

// A plan whose planner waits for the user's answer: Open the plan, its one button.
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

// What Start now… adds to the start's text: the tickets it waits for that are not merged (a start
// by hand does not wait for them), and for a queued ticket how many tickets ahead of it in the
// global queue it passes.
function startNowText(row: TicketRow): string {
  const open = landsAfter(row).filter((dep) => depState(dep) !== 'merged').map((dep) => depLabel(keyOf(dep), row.workspace));
  const waits = open.length > 0 ? ` It lands after ${open.join(', ')}, not merged yet: a start by hand does not wait for them.` : '';
  if (!isQueued(row)) {
    return waits;
  }
  const ahead = row.queue_position - 1;
  return `${waits} It starts now instead of waiting in the queue, ${ahead === 0 ? 'where it is first' : `passing ${counted(ahead, 'ticket')} ahead of it`}.`;
}
