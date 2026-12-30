// board-cards.js, draws the job, plan and question cards of the Board, the card that matching stops
// share, the groups of Working and Needs you, and the rows of Waiting. Such a row can have several
// actions, each card has at most one.
'use strict';

const pausedWords = (job: JobRow): string => `Paused by you during ${ownStepName(job) ?? (job.early_step === true ? 'a workflow step' : `round ${shownIteration(job)}`)}`;

function nowLine(job: JobRow): { who: string; what: string } {
  if (job.now !== null && typeof job.now === 'object' && typeof job.now.who === 'string') {
    return { who: job.now.who, what: String(job.now.what ?? '') };
  }
  if (job.state === 'awaiting_review') {
    return { who: !claudeOn(job) || job.review === 'clean' ? 'Codex check' : 'Claude\'s review', what: `reviewing round ${job.iteration}` };
  }
  if (job.state === 'preparing_mr') {
    return { who: 'MR writer', what: 'writing the MR text' };
  }
  if (job.state === 'running_step') {
    return { who: 'Factory', what: 'running a workflow step' };
  }
  return { who: 'Implementer', what: 'starting' };
}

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
      return 'Working';
    case 'running_step':
      return 'Running a workflow step';
    case 'awaiting_review':
      return 'In review';
    case 'preparing_mr':
      return 'Writing the MR';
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
    return job.limit.kind === 'login' ? 'The Claude login retry is due. Open the ticket to resume.' : 'The usage limit reset. Open the ticket to resume.';
  }
  if (job.limit?.kind === 'login') {
    return `The Claude login expired; the factory retries at ${limitClock(job) ?? 'its time'}.`;
  }
  const who = LIMIT_PROVIDERS[job.limit?.provider ?? ''] ?? 'The';
  return `${who === 'The' ? 'The' : `The ${who}`} usage limit resets at ${limitClock(job) ?? 'its reset'}; the ticket holds its slot.`;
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
      item.append(el('div', 'meta note', 'The plan changed since the ticket started'));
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

// In one unit, and only whole ones.
function ageWords(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  const hours = Math.floor(minutes / 60);
  return minutes < 60 ? `${minutes} min` : hours < 24 ? `${hours} h` : counted(Math.floor(hours / 24), 'day');
}

function waitingAge(since: string, words: (ms: number) => string = ageWords): HTMLElement {
  const at = Date.parse(since);
  const age = el('span', 'money age', Number.isFinite(at) ? words(Date.now() - at) : 'waiting');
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
    notes.push(el('div', 'meta note', 'The plan changed since the ticket started'));
  }
  if (typeof job.turn_limit === 'string') {
    notes.push(el('div', 'meta note', job.turn_limit));
  }
  return [...notes, ...lastReviewCardLine(job)];
}

// Where a card stands: in an open group of Needs you, in a folded one, or with the coordinator.
type CardPlace = 'you' | 'folded' | 'coordinator';

const SENTENCES = new Intl.Segmenter('en', { granularity: 'sentence' });
const firstSentence = (text: string): string => [...SENTENCES.segment(text)][0]?.segment.trim() ?? '';

// What a step's question asks. The first recorded line is the question, a later one tells what became
// of the last answer. At a used-up cap the whole question stands on the card, with its step's name.
function stepQuestion(job: JobRow): { asks: string; note: string } | undefined {
  if (!asksUser(job) || job.stop_code === 'implementer_question') {
    return undefined;
  }
  const [question = '', ...rest] = jobStop(job).sentence(job).split('\n').map((line) => line.trim());
  const asks = job.stop_code === 'workflow_edge_question' ? question : firstSentence(question.replace(/^The step [a-z][a-z0-9_-]* asks: /, ''));
  return { asks, note: rest.filter((line) => line !== '').join(' ') };
}

// Only a job that still has its worktree has a branch to promise.
const abortWords = (job: JobRow): string => (typeof job.worktree === 'string' && job.worktree !== '' ? 'Aborted by you. The branch stays.' : 'Aborted by you.');

// In Needs you the button has the name of its group. With the coordinator it says where it leads.
function nextStep(job: JobRow, place: CardPlace): { say: string; sayClass: string; action: HTMLElement | null } {
  const key = keyOf(job);
  const named = ownStepSentence(job);
  const label = (elsewhere: string): string => (place !== 'you' ? elsewhere : asksUser(job) ? 'Answer' : 'Decide');
  if (job.state === 'ready_for_human_review' || job.state === 'handed_over') {
    return { say: job.state === 'handed_over' ? 'In your checkout' : 'Review', sayClass: 'ready', action: button('btn primary small', 'Review', { open: key, screen: 'mr' }) };
  }
  if (RESTARTABLE.includes(job.state)) {
    const say = named ?? (job.state === 'aborted' ? abortWords(job) : `Failed${typeof job.error?.message === 'string' ? `: ${job.error.message}` : '.'}`);
    return { say, sayClass: 'err', action: button(place === 'you' ? 'btn primary small' : 'btn small', label('Restart or archive'), { open: key, focus: 'composer' }) };
  }
  if (job.state === 'completed') {
    // The last line of what the workflow said last, on one line of the card.
    const last = job.own_workflow?.result?.split('\n').findLast((line) => line.trim() !== '');
    return { say: last?.trim() ?? 'Results', sayClass: last === undefined ? '' : 'result', action: button('btn small', 'Results', { open: key }) };
  }
  if (job.state === 'pushed') {
    return { say: 'Pushed and waiting for merge', sayClass: '', action: discussAction(job) };
  }
  const stop = jobStop(job);
  if (job.stop_code === 'mr_push_failed' || job.stop_code === 'mr_push_protected') {
    return { say: stop.reason, sayClass: 'err', action: button('btn primary small', label('View merge request'), { open: key, screen: 'mr' }) };
  }
  if (job.stop_kind === 'error') {
    // A stop before the first change cannot be archived, and only the ticket's page has all its choices.
    return { say: named ?? stop.reason, sayClass: 'err', action: button('btn primary small', label(job.early_step === true ? 'Open the ticket' : 'Restart or archive'), { open: key, focus: 'composer' }) };
  }
  const say = stepQuestion(job)?.asks ?? named ?? (job.stop_code === 'implementer_question' ? 'The Implementer waits for your answer.' : stop.reason);
  const focus = (stopCount(job) ?? 0) > 0 ? 'stop' : 'composer';
  return { say, sayClass: 'ask', action: button('btn primary small', label('Open the decision'), { open: key, focus }) };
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

function unsentFacts(job: JobRow, word: string): string[] {
  const pending = job.pending_review_comments ?? 0;
  return pending > 0 ? [`${counted(pending, word)} not sent`] : [];
}

// A folded card says less: its step, and after a push the comments not sent.
function factsOf(job: JobRow, place: 'you' | 'folded'): string[] {
  const position = ownStepPosition(job);
  return place === 'folded' ? [...(job.state === 'pushed' ? unsentFacts(job, 'comment') : []), ...(position === undefined ? [] : [position])]
    : [...unsentFacts(job, 'comment'), ...waitingFacts(job)];
}

// The last main line of a card: its words at the left, its one action at the right.
function actionLine(words: readonly HTMLElement[], facts: readonly string[], action: HTMLElement | null): HTMLElement {
  const said = el('div', 'said');
  said.append(...words);
  if (facts.length > 0) {
    said.append(document.createTextNode(' '), el('span', 'facts', facts.join(' · ')));
  }
  const line = el('div', 'actline');
  line.append(said, ...(action === null ? [] : [action]));
  return line;
}

const sayOf = ({ say, sayClass }: { say: string; sayClass: string }): HTMLElement => el('span', `say ${sayClass}`.trim(), say);

// The card of a job in Needs you, in an open or a folded group: three lines, then the notices. The ring
// dot marks what is the user's.
function needsCard(job: JobRow, place: 'you' | 'folded'): HTMLLIElement {
  const key = keyOf(job);
  const item = boardCard(key, job.workspace);
  item.classList.add('you');
  item.dataset.open = key;
  const head = el('div', 'row1');
  head.append(youDot(), el('span', 'key', job.ticket), wsChip(job.workspace), waitingAge(job.updated_at));
  const step = nextStep(job, place);
  item.append(head, el('div', 'title', titleOf(job)), actionLine([sayOf(step)], factsOf(job, place), step.action), ...unusualLine(job));
  if (job.state === 'pushed') {
    if (hasMr(job)) {
      const line = el('div', 'meta');
      line.append(document.createTextNode(`#${job.mr.number} ${job.mr.state} `), mrLink(job.mr));
      item.append(line);
    }
  } else if (job.state === 'completed') {
    if (typeof job.completion_note === 'string' && job.completion_note !== '') {
      item.append(el('div', 'meta note', job.completion_note));
    }
  } else {
    const note = stepQuestion(job)?.note ?? '';
    item.append(...(note === '' ? [] : [el('div', 'meta note', note)]), ...noticesOf(job));
  }
  item.append(...cardOutcome(key, job.state !== 'pushed'));
  return item;
}

// A stop that the connected coordinator answers: no ring dot, each thing on a line of its own.
function coordinatorCard(job: JobRow): HTMLLIElement {
  const key = keyOf(job);
  const item = boardCard(key, job.workspace);
  item.dataset.open = key;
  const step = nextStep(job, 'coordinator');
  const facts = waitingFacts(job);
  item.append(jobHead(job, waitingAge(job.updated_at, (ms) => `waiting ${dur(ms)}`)), el('div', 'title', titleOf(job)), el('div', `say ${step.sayClass}`.trim(), step.say), ...unusualLine(job));
  if (facts.length > 0) {
    item.append(el('div', 'meta', facts.join(' · ')));
  }
  item.append(...noticesOf(job), ...unsentFacts(job, 'review comment').map((words) => el('div', 'meta note', words)));
  if (step.action !== null) {
    const act = el('div', 'act');
    act.append(step.action);
    item.append(act);
  }
  item.append(...cardOutcome(key, true));
  return item;
}

// The stops of one workspace with the same recorded code and message, in the order of the first of each.
// A stop without either and an abort stand alone.
function sameStops(jobs: readonly JobRow[]): JobRow[][] {
  const groups = new Map<string, JobRow[]>();
  for (const job of jobs) {
    const id = job.state === 'needs_human' && job.error?.code && job.error.message ? JSON.stringify([job.workspace, job.error.code, job.error.message]) : keyOf(job);
    groups.set(id, [...(groups.get(id) ?? []), job]);
  }
  return [...groups.values()];
}

const TICKET_ORDER = new Intl.Collator('en', { numeric: true });
const byTicket = (a: JobRow, b: JobRow): number => TICKET_ORDER.compare(keyOf(a), keyOf(b)) || (keyOf(a) < keyOf(b) ? -1 : 1);

// The row of one ticket in a shared card, with the notices that are its own.
function memberRow(job: JobRow): HTMLLIElement {
  const key = keyOf(job);
  const row = el('li', 'member');
  row.setAttribute('tabindex', '0');
  row.dataset.key = key;
  row.dataset.open = key;
  const line = el('div', 'memberline');
  line.append(el('span', 'key', job.ticket), el('span', 'name', titleOf(job)), el('span', 'facts', factsOf(job, 'you').join(' · ')));
  row.append(line, ...unusualLine(job), ...noticesOf(job), ...cardOutcome(key, true));
  return row;
}

// One card for the tickets that stopped for the same thing. jobs has the one that waits longest first.
// The card and its button lead to the ticket of the first row.
function sharedCard(jobs: readonly JobRow[]): HTMLLIElement {
  const members = [...jobs].sort(byTicket);
  const first = members[0]!;
  const steps = members.map((job) => nextStep(job, 'you'));
  const { say, sayClass, action } = steps[0]!;
  // Headlines that differ name each its own step or visit, so the card takes the reason of the code.
  const reason = steps.every((step) => step.say === say) ? say : stopReason(first.stop_code);
  const item = boardCard(null, first.workspace);
  item.classList.add('you', 'shared');
  item.dataset.open = keyOf(first);
  const head = el('div', 'row1');
  head.append(youDot(), sayOf({ say: reason, sayClass }), wsChip(first.workspace), waitingAge(jobs[0]!.updated_at));
  const rows = el('ul', 'members');
  rows.append(...members.map(memberRow));
  item.append(head, actionLine([el('span', '', `${members.length} tickets wait for the same thing`)], [], action), rows);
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
  item.append(head, el('div', 'title', row.title), actionLine([sayOf({ say: 'The planner asks', sayClass: 'ask' })], [], button('btn primary small', 'Answer', { ticket: key })));
  return item;
}

// The question's text is text, with its own line breaks. All questions share the link of the one chat.
function questionCard(question: CoordinatorQuestion): HTMLLIElement {
  const item = boardCard(question.id, '');
  item.classList.add('you');
  item.dataset.question = question.id;
  const head = el('div', 'row1');
  head.append(youDot(), el('span', 'say ask', 'The coordinator asks'), waitingAge(question.at));
  item.append(head, actionLine([el('div', 'asked', question.text)], [], coord.link === null ? null : tabLink('btn primary small linkbtn', 'Answer ↗', coord.link)));
  if (coord.link === null) {
    item.append(el('div', 'meta', 'Answer in the chat where the coordinator asked.'));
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
    ...(placed.coordinator.length > 0 ? [groupOf('working', 'coordinator', 'With the coordinator', placed.coordinator.map(coordinatorCard), false)] : []),
    ...(placed.paused.length > 0 ? [groupOf('working', 'paused', 'Paused', placed.paused.map(workingCard), true)] : []),
  ];
}

function youGroups(placed: Placed): HTMLElement[] {
  const card = (job: JobRow): HTMLLIElement => needsCard(job, 'you');
  // A shared card of Decide counts once for each of its tickets.
  const open: ReadonlyArray<[name: string, label: string, count: number, cards: HTMLLIElement[]]> = [
    ['answer', 'Answer', placed.answer.length, placed.answer.map((entry) => (isQuestion(entry) ? questionCard(entry) : isJob(entry) ? card(entry) : planCard(entry)))],
    ['decide', 'Decide', placed.decide.length, sameStops(placed.decide).map((jobs) => (jobs.length > 1 ? sharedCard(jobs) : card(jobs[0]!)))],
    ['review', 'Review', placed.review.length, placed.review.map(card)],
    ['checkout', 'In your checkout', placed.checkout.length, placed.checkout.map(card)],
  ];
  const folded: ReadonlyArray<[name: string, label: string, jobs: JobRow[]]> = [
    ['stopped', 'Stopped, restart or archive', placed.stopped],
    ['completed', 'Results to read', placed.completed],
    ['pushed', 'Pushed, waits for the merge', placed.pushed],
  ];
  return [
    ...questionsLine(),
    ...open.filter(([, , count]) => count > 0).map(([name, label, count, cards]) => groupOf('you', name, label, cards, false, count)),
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
    reason.title = approvalHeld ? 'Approve the saved plan to start.' : unavailable ? 'The queue could not read the saved plan or its workflow; open the ticket to see why'
      : 'The queue starts a ticket once the plan check of its current plan is ready';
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
