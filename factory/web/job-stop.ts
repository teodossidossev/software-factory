// job-stop.js, the decision card of a stopped job at the end of its Stream, the stops of the past, and what
// belongs to one stop: its choices, its words, its confirmation and the link that leads back to the card.
'use strict';

// The current stop

interface LiveStop {
  job: JobRow;
  detail: JobDetail;
}
const stopId = (job: JobSummary): string => JSON.stringify([keyOf(job), job.created_at, job.updated_at, job.error?.code ?? null]);

// The selected detail says which stop it is. Only the Board's row has the counts of a stop, and it can be
// of another stop.
function liveStop(): LiveStop | null {
  const detail = shownDetail();
  if (detail === null || detail.job.state !== 'needs_human') {
    return null;
  }
  const row = jobByKey(keyOf(detail.job));
  const { stop: _own, ...job }: JobRow = detail.job;
  return { job: row !== null && row.stop !== undefined && stopId(row) === stopId(job) ? { ...job, stop: row.stop } : job, detail };
}

// The stop that the opening of the page keeps in sight. The jobs row knows it before the detail comes.
function openingStop(): string | null {
  const job = [shownDetail()?.job, shownJob()].find((each) => each?.state === 'needs_human');
  return job === undefined || job === null ? null : stopId(job);
}

// The Stream's entry of a stop, also of one that the job has left. Null while the record does not have it.
function stopEntryOf(stop: string): StateEntry | null {
  const run = shownDetail()?.job;
  return run === undefined ? null : shownEntries().findLast((entry): entry is StateEntry => entry.t === 'state' && entry.to === 'needs_human'
    && JSON.stringify([keyOf(run), run.created_at, entry.ts, entry.code ?? null]) === stop) ?? null;
}
function stopEntryNow(): StateEntry | null {
  const live = liveStop();
  return live === null ? null : stopEntryOf(stopId(live.job));
}
const stopKey = (): string | null => stopEntryNow()?.k ?? null;

// The words of a stop

// Counts what the user typed. A late answer clears only the words that it sent, also when the same words
// were typed again since.
const draftEdits = new Map<string, number>();
const noteDraft = (key: string): void => {
  draftEdits.set(key, (draftEdits.get(key) ?? 0) + 1);
};
// The draft and the ticks of the findings belong to one stop. Apply initial ticks only the first time a
// finding appears.
interface FindingsDraft {
  draft: string;
  edits: number;
  ticked: Set<string>;
  seen: Set<string>;
}
const findingsDrafts = new Map<string, FindingsDraft>();
const cardOffer = (): StopFindings | null => liveStop()?.detail.stop_findings ?? null;

function cardState(offer: StopFindings): FindingsDraft {
  const card = findingsDrafts.get(offer.stop_id) ?? { draft: '', edits: 0, ticked: new Set<string>(), seen: new Set<string>() };
  findingsDrafts.set(offer.stop_id, card);
  const offered = new Set(offer.findings.map((finding) => finding.id));
  offer.findings.filter((each) => !card.seen.has(each.id) && each.initially_ticked).forEach((each) => card.ticked.add(each.id));
  offer.findings.forEach((each) => card.seen.add(each.id));
  [...card.ticked].filter((id) => !offered.has(id)).forEach((id) => card.ticked.delete(id));
  return card;
}

function cardText(): string {
  const offer = cardOffer();
  return offer === null ? '' : cardState(offer).draft;
}

interface SentWords {
  key: string;
  words: string;
  edits: number;
  // The stop whose findings the words stood under. Null for the message field.
  findings: string | null;
  // The visit of a question whose ticks a saved answer ends.
  visit?: string | null;
}
function wordsSent(action: string, key: string, body: Readonly<Record<string, unknown>>): SentWords | null {
  if (action === 'answer') {
    // An answer can begin with the names of drafts, so the words of the reader are those of the field.
    const visit = state.detail !== null && keyOf(state.detail.job) === key ? questionVisit(state.detail) : null;
    return { key, words: state.drafts.get(key) ?? '', edits: draftEdits.get(key) ?? 0, findings: null, visit };
  }
  const offer = key === state.key && (action === 'say' || action === 'settle') ? cardOffer() : null;
  const words = action === 'say' || action === 'resume' ? body.message : action === 'settle' ? body.note : undefined;
  if (typeof words !== 'string') {
    return null;
  }
  return offer === null ? { key, words, edits: draftEdits.get(key) ?? 0, findings: null } : { key, words, edits: cardState(offer).edits, findings: offer.stop_id };
}

function clearSent(sent: SentWords | null): void {
  if (sent === null) {
    return;
  }
  if (typeof sent.visit === 'string') {
    forgetTicks(sent.visit);
  }
  if (sent.findings !== null) {
    const card = findingsDrafts.get(sent.findings);
    if (card !== undefined && card.draft === sent.words && card.edits === sent.edits) {
      card.draft = '';
      const note = $('sf-note');
      if (cardOffer()?.stop_id === sent.findings && isTag(note, 'textarea')) {
        note.value = '';
      }
    }
  } else if (state.drafts.get(sent.key) === sent.words && (draftEdits.get(sent.key) ?? 0) === sent.edits) {
    state.drafts.delete(sent.key);
    if (sent.key === state.key) {
      byIdAs('msg', 'textarea').value = '';
    }
  }
}

// The binding of a confirmation

const STOP_CHANGED = 'the stop changed while the confirmation was open; choose again.';
// The stop that an action of the job is sent for. Undefined for a job that is not stopped.
function boundStop(key: string): string | undefined {
  const job = state.detail !== null && keyOf(state.detail.job) === key ? state.detail.job : jobByKey(key);
  return job?.state === 'needs_human' ? stopId(job) : undefined;
}
let confirmedStop: { action: string; stop: string } | null = null;
function bindConfirm(action: string, key: string): void {
  const stop = boundStop(key);
  confirmedStop = stop === undefined ? null : { action, stop };
}
// True when the open confirmation asked about another stop than the one that the job stands at.
const confirmOutdated = ({ action, key }: { action: string; key: string }): boolean => confirmedStop !== null && (confirmedStop.action !== action || boundStop(key) !== confirmedStop.stop);

// The choices

const CONFIRM_OPEN = 'a confirmation is open: confirm or cancel it first.';
const TRY_AGAIN: readonly string[] = ['review', 'retry'];
const WORD_ACTIONS: readonly string[] = ['say', 'goon', 'answer-yes', 'answer-no'];
const goOnOffered = (job: JobRow | null): boolean => job !== null && offers(job, 'goon');
const offButton = (node: HTMLButtonElement, reason: string): HTMLButtonElement => (lastReviewOff(node, reason), node);

// What the card offers, in the server's order. Restart and Abort stand in Job ▾.
function stopChoices(job: JobRow): ShownAction[] {
  const answers = takesAnswer(job);
  return listedActions(job).filter(({ action }) => !JOB_MENU_ACTIONS.includes(action) && !(TRY_AGAIN.includes(action) && job.availability?.[action] !== '')
    && !(job.own_workflow !== undefined && !answers && (action === 'say' || action === 'goon')));
}

// The server's label stands at a step before the first change, in a workflow without an Implementer, and
// on Retry review at a step after Implement, whose sentence names the button by it.
function choiceLabel(job: JobRow, { action, label }: ShownAction): string {
  if (action === 'retry' && missingTestCommand(job)) {
    return 'Run the tests';
  }
  const keeps = job.early_step === true || job.own_workflow !== undefined || (action === 'review' && ownStepWords(job.stop_code, job.error?.message) !== undefined);
  return TRY_AGAIN.includes(action) && !keeps ? 'Try again' : label;
}

function choiceOff(job: JobRow, action: string, words: string): string {
  return availability(action === 'goon' ? 'say' : action, job) || (state.confirm !== null ? CONFIRM_OPEN
    // Send may use an empty box only when it means “Go on.”
    : action === 'say' && words.trim() === '' && !goOnOffered(job) ? 'write a message first.' : '');
}

function choiceRow(node: HTMLElement, line: string): HTMLElement {
  const row = el('div', 'stop-choice');
  const does = el('span', 'stop-does', line);
  if (node.id !== '') {
    does.id = `${node.id}-does`;
    node.setAttribute('aria-describedby', does.id);
  }
  row.append(node, does);
  return row;
}

function choiceNode(job: JobRow, shown: ShownAction, primary: boolean): HTMLElement {
  const className = `btn${primary ? ' primary' : ''}`;
  const label = choiceLabel(job, shown);
  const node = MR_SCREEN_ACTIONS.includes(shown.action) ? mrLinkButton(job, className)
    : offButton(Object.assign(button(className, label, { act: shown.action }), { id: `${shown.action}-button` }), choiceOff(job, shown.action, byIdAs('msg', 'textarea').value));
  return choiceRow(node, choiceEffect(job, shown.action, label));
}

// Typing changes only whether Send can be pressed, so the card keeps its nodes.
function refreshSend(job: JobRow): void {
  const send = $('say-button');
  if (isTag(send, 'button')) {
    offButton(send, choiceOff(job, 'say', byIdAs('msg', 'textarea').value));
  }
}

const MESSAGE_LABEL = 'Message to the Implementer';
function wordsNode(job: JobRow, words: readonly ShownAction[], alone: boolean): HTMLElement {
  const answers = takesAnswer(job);
  const label = el('label', 'stop-label', job.stop_code === 'workflow_question' ? 'Words with your answer, if you like' : answers ? 'Words with your answer, if you write any' : !alone ? 'Or tell the Implementer what to do instead'
    : job.stop_code === 'implementer_question' ? 'Your answer to the Implementer' : 'Tell the Implementer what to do');
  label.htmlFor = 'msg';
  const choices = el('div', 'stop-choices');
  choices.append(...words.map((shown, index) => choiceNode(job, shown, alone && index === 0)));
  const msg = byIdAs('msg', 'textarea');
  msg.hidden = false;
  msg.disabled = !answers && job.availability?.say !== '';
  msg.placeholder = !answers && goOnOffered(job) ? 'Without words it gets “Go on.”' : '';
  msg.setAttribute('aria-label', label.textContent ?? '');
  const box = el('div', `stop-words${words.length === 1 ? ' one' : ''}`);
  box.append(label, msg, ...(words.length === 0 ? [] : [choices]));
  return box;
}

// The message field and the outcome of the last action are one set of nodes for the whole page. They stand
// in the card while the job is stopped and go back to the row below the Stream before it goes.
function stopFieldsHome(): void {
  const msg = byId('msg');
  const status = byId('action-status');
  const inside = (node: HTMLElement): boolean => stopAnchor?.contains(node) === true;
  if (!inside(msg) && !inside(status)) {
    return;
  }
  const focused = document.activeElement === msg;
  byId('acts').before(msg);
  composerRow().after(status, doubtLine());
  msg.setAttribute('aria-label', MESSAGE_LABEL);
  if (focused) {
    msg.focus({ preventScroll: true });
  }
  stopDrawn = null;
}
function doubtLine(): HTMLElement {
  const line = byId('action-doubt').closest<HTMLElement>('.doubt');
  if (line === null) {
    throw new Error('The page has no .doubt line');
  }
  return line;
}

const EXAMPLE_LINE = '"test_command": "npm test"';
function firstNodes(job: JobRow): HTMLElement[] {
  if (missingTestCommand(job)) {
    const line = el('div', 'stop-line');
    const copied = Object.assign(el('textarea', 'copy-fallback'), { id: 'stop-copy-text', readOnly: true, hidden: true, rows: 1 });
    copied.setAttribute('aria-label', 'The line for workspaces.json');
    line.append(el('code', '', EXAMPLE_LINE), Object.assign(button('btn small', 'Copy the line', { act: 'stop-copy' }), { id: 'stop-copy-button' }), copied);
    return [el('div', 'stop-note', `Add a test_command for ${job.workspace} to workspaces.json on the factory’s machine.`), line];
  }
  const refused = refusedCommand(job);
  if (refused !== undefined) {
    return [el('div', 'stop-note', refused)];
  }
  return job.stop_code === 'worktree_remove_failed' && typeof job.worktree === 'string' ? [el('div', 'mono fs12', job.worktree)] : [];
}

// The other tickets that the same line lets go on, also those that the coordinator has.
function waitingBeside(job: JobRow): number {
  const others = state.jobs.filter((each) => keyOf(each) !== keyOf(job));
  return missingTestCommand(job) ? (sameStops([job, ...others])[0]?.length ?? 1) - 1 : 0;
}

function partsNode(first: string, before: readonly HTMLElement[], after: readonly HTMLElement[]): HTMLElement {
  const parts = el('div', 'stop-parts');
  parts.append(...([[`1. ${first}`, before], ['2. Go on', after]] as const).map(([title, nodes]) => {
    const part = el('div', 'stop-part');
    part.append(el('h4', '', title), ...nodes);
    return part;
  }));
  return parts;
}

// The choices and what comes before them.
function choiceNodes(job: JobRow): HTMLElement[] {
  const first = cardWords(job).first?.(job) ?? '';
  const choices = stopChoices(job);
  const words = choices.filter(({ action }) => WORD_ACTIONS.includes(action));
  const plain = choices.filter((shown) => !words.includes(shown));
  const buttons = plain.map((shown, index) => choiceNode(job, shown, index === 0));
  const field = words.length === 0 ? [] : [wordsNode(job, words, plain.length === 0)];
  if (first === '') {
    return [...buttons, ...field];
  }
  if (choices.length === 0) {
    const alone = el('div', 'stop-first', first);
    alone.append(...firstNodes(job));
    return [alone];
  }
  const more = waitingBeside(job);
  const wait = more === 0 || plain.length === 0 ? [] : [el('div', 'stop-note', more === 1 ? `1 more ticket of ${job.workspace} waits for the same line.` : `${more} more tickets of ${job.workspace} wait for the same line.`)];
  // A message leads on without the first part. An answer comes after it.
  const beside = plain.length > 0 && !takesAnswer(job);
  return [partsNode(first, firstNodes(job), [...buttons, ...wait, ...(beside ? [] : field)]), ...(beside ? field : [])];
}

// Findings with their own controls

const settlesOnly = (job: JobRow): boolean => job.stop_code === 'review_churn';
const ticksOffered = (job: JobRow, offer: StopFindings): boolean => !settlesOnly(job) && !offer.saved_fix;

// The findings that the card shows with tick boxes and the round that they were found in, also while the
// record does not have the entry of the stop yet. Null where the card has none: at another stop, where it
// settles alone, with a saved Fix, and at a question that shows drafts.
function tickOffer(): { it: number; findings: StopFindings['findings'] } | null {
  const live = liveStop();
  const offer = live?.detail.stop_findings ?? null;
  if (live === null || offer === null || !ticksOffered(live.job, offer) || (live.detail.question?.source !== undefined && takesAnswer(live.job))) {
    return null;
  }
  return { it: live.job.iteration, findings: offer.findings };
}

function findingsNodes({ job, detail }: LiveStop, offer: StopFindings): HTMLElement[] {
  const card = cardState(offer);
  const fixes = !settlesOnly(job);
  const review = iterationOf(detail, job.iteration)?.review;
  const clean = claudeOn(job) && review?.verdict === 'clean' && !(review.items ?? []).some((item) => item.severity !== 'nit');
  const list = el('ul', 'sf-findings');
  const settleOff = availability('settle', job) || (state.confirm === null ? '' : CONFIRM_OPEN);
  list.append(...offer.findings.map((finding) => cardFinding(finding, job.iteration, ticksOffered(job, offer) ? card.ticked.has(finding.id) : null,
    !fixes && detail.settle_ids.includes(finding.id) ? settleOff : null)));
  const label = el('label', 'stop-label', fixes ? 'How to fix them, or a message for Send' : 'A note for the settlement, or a message for Send');
  label.htmlFor = 'sf-note';
  const note = Object.assign(el('textarea', 'sf-note'), { id: 'sf-note', rows: 2, value: card.draft });
  const acts = el('div', 'stop-choices sf-acts');
  if (fixes) {
    const fix = Object.assign(button('btn primary', batchLabel(offer, card.ticked.size, job.stop_code), { sf: 'batch' }), { id: 'sf-batch' });
    acts.append(choiceRow(offButton(fix, settleOff || batchTickOff(offer, card.ticked.size, job.stop_code)), batchNote(offer)));
  }
  const choice = (action: string, text: string): HTMLElement => choiceRow(
    offButton(Object.assign(button('btn', text, { act: action }), { id: `${action}-button` }), choiceOff(job, action, card.draft)), choiceEffect(job, action, text));
  if (offers(job, 'accept') && job.availability?.accept === '') {
    acts.append(choice('accept', 'Accept the risk…'));
  }
  const send = Object.assign(button('btn', 'Send', { sf: 'send' }), { id: 'sf-send' });
  acts.append(choiceRow(offButton(send, choiceOff(job, 'say', card.draft)), choiceEffect(job, 'say', 'Send')), ...(goOnOffered(job) ? [choice('goon', 'Tell it to go on')] : []));
  const acceptOff = job.availability?.accept;
  return [el('div', 'sf-lead', cardLead(job, clean)), list, label, note, acts,
    ...(typeof acceptOff === 'string' && acceptOff !== '' ? [el('div', 'muted fs12', `Accept the risk is off: ${acceptOff}`)] : [])];
}

function cardInput(text: string): void {
  const live = liveStop();
  const offer = cardOffer();
  const send = $('sf-send');
  if (offer === null || live === null) {
    return;
  }
  const card = cardState(offer);
  card.draft = text;
  card.edits += 1;
  if (isTag(send, 'button')) {
    offButton(send, choiceOff(live.job, 'say', text));
  }
}

function settle(id: string, decision: string): void {
  const job = state.detail?.job ?? null;
  if (job !== null && availability('settle', job) === '') {
    void run('settle', keyOf(job), { id, decision, note: cardText() });
  }
}

// Redraw the escalation card when the first finding is ticked or the last is unticked.
// With none ticked, the button accepts remaining findings and applies any earlier fixes.
function cardAct(target: HTMLElement): void {
  const job = liveStop()?.job;
  const offer = cardOffer();
  if (offer === null || job === undefined) {
    return;
  }
  const card = cardState(offer);
  const fix = $('sf-batch');
  if (target.dataset.sfpick !== undefined) {
    const was = card.ticked.size;
    card.ticked[isTag(target, 'input') && target.checked ? 'add' : 'delete'](target.dataset.sfpick);
    if (job.stop_code === 'escalated' && (was === 0) !== (card.ticked.size === 0)) {
      state.stopSig = null;
      stopDrawn = null;
      refreshStop();
    } else if (isTag(fix, 'button')) {
      offButton(Object.assign(fix, { textContent: batchLabel(offer, card.ticked.size, job.stop_code) }), availability('settle', job) || batchTickOff(offer, card.ticked.size, job.stop_code));
    }
  } else if (target.dataset.sf === 'send') {
    sendStopWords(job);
  } else if (target.dataset.sf === 'batch' && availability('settle', job) === '' && state.confirm === null && batchTickOff(offer, card.ticked.size, job.stop_code) === '') {
    // Send no finding IDs when applying the saved fix. The server uses the saved selection.
    const ids = offer.saved_fix ? [] : offer.findings.map((finding) => finding.id).filter((id) => card.ticked.has(id));
    void run('settle', keyOf(job), { offer_id: offer.offer_id, selected_ids: ids, ...(card.draft.trim() === '' ? {} : { note: card.draft }) });
  }
}

// Only a stop that offers Tell it to go on takes an empty field for “Go on.”
function sendStopWords(job: JobRow): void {
  const text = cardOffer() === null ? byIdAs('msg', 'textarea').value : cardText();
  const offered = offers(job, 'say') || goOnOffered(job);
  if (offered && availability('say', job) === '' && state.confirm === null && (text.trim() !== '' || goOnOffered(job))) {
    void run('say', keyOf(job), { message: text.trim() === '' ? 'Go on.' : text });
  }
}

// Returns true for what the card of a stopped job sends by itself.
function stopAct(action: string, job: JobRow): boolean {
  if (action === 'stop-copy') {
    copyValue(EXAMPLE_LINE, byIdAs('stop-copy-text', 'textarea'), (text) => toast({ level: 'info', text: `${text} The line for workspaces.json.` }));
    return true;
  }
  if (action === 'answer-yes' || action === 'answer-none' || action === 'answer-no') {
    const body = availability(action === 'answer-none' ? 'answer-yes' : action, job) === '' ? answerBody(action, job, byIdAs('msg', 'textarea').value) : undefined;
    if (body !== undefined) {
      void run('answer', keyOf(job), body);
    }
    return true;
  }
  if (job.state !== 'needs_human' || (action !== 'say' && action !== 'goon')) {
    return false;
  }
  sendStopWords(job);
  return true;
}

// The card

// What the user needs in sight to decide, where the findings have no controls of their own.
function contentNodes({ job, detail }: LiveStop): HTMLElement[] {
  const last = iterationOf(detail, job.iteration);
  const findings = (items: readonly FindingLike[]): HTMLElement[] => {
    const list = el('ul', 'findings');
    list.append(...items.map((item, index) => findingHtml(item, index, job.iteration)));
    return items.length === 0 ? [] : [list];
  };
  switch (job.stop_code) {
    case 'simplify_offered': {
      const { items } = offeredSuggestions(detail);
      return items.length === 0 ? [] : [suggestionItems(items, job.iteration)];
    }
    case 'gate_rounds':
      return findings(Array.isArray(last?.gate?.items) ? last.gate.items : (job.stop?.items ?? []));
    case 'iteration_limit':
      // Prefer the stop's recorded items over the latest verdicts.
      return findings(Array.isArray(job.stop?.items) ? job.stop.items : [...(last?.review?.items ?? []), ...(last?.gate?.items ?? [])]);
    case 'mr_conflict': {
      const files = /conflicts in (.+?);/.exec(job.error?.message ?? '')?.[1];
      const list = el('div', 'flinks');
      list.append(...(files ?? '').split(', ').map((path) => el('span', 'mono fs12', path)));
      return files === undefined ? [] : [list];
    }
    default:
      return [];
  }
}

function messageNode({ job, detail }: LiveStop): HTMLElement {
  const last = iterationOf(detail, job.iteration);
  const message = job.error?.message ?? '';
  // At a step after Implement the error of the iteration's own review is not what stopped the job.
  const cause = job.stop_code === 'gate_failed' ? last?.gate?.error : job.stop_code === 'review_failed' && ownStepWords(job.stop_code, message) === undefined ? last?.review?.error : undefined;
  const box = el('details', 'stop-message');
  box.id = 'stop-message';
  box.open = messageOpen === stopId(job);
  box.append(el('summary', '', 'The factory’s message'),
    ...(job.stop_code === 'gate_budget' ? [el('div', '', `The Codex check used ${typeof job.gate_tokens === 'number' ? job.gate_tokens.toLocaleString('en-US') : 'its'} tokens.`)] : []),
    ...(typeof cause === 'string' && cause !== message ? [el('pre', 'raw', cause)] : []),
    ...(message === '' ? [el('div', 'muted', 'The factory recorded no message.')] : [el('pre', 'raw', message)]),
    ...(job.error === null ? [] : [el('div', 'stop-code mono fs12', job.error.code)]));
  return box;
}

function cardNodes(live: LiveStop): HTMLElement[] {
  const { job, detail } = live;
  const words = cardWords(job);
  const text = (className: string, said: string | undefined): HTMLElement[] => (said === undefined || said === '' ? [] : [el('div', className, said)]);
  const choice = draftNodes(live);
  const head = el('div', 'stop-head');
  const title = el('h3', '', choice?.headline ?? jobStop(job).reason);
  title.id = 'stop-title';
  const position = ownStepPosition(job);
  head.append(title, ...(position === undefined ? [] : [el('span', 'muted fs12', upperFirst(position))]));
  const explained = stopExplanation(job, detail);
  if (choice !== undefined) {
    return [head, ...choice.nodes, ...(explained === null ? [] : [explanationBox(explained)]), byId('action-status'), doubtLine(), messageNode(live)];
  }
  const offer = detail.stop_findings ?? null;
  const aside = text('stop-note', words.aside?.(job));
  // Without a choice in the card the way on is the one elsewhere, after what has to be done first.
  const ways = offer !== null ? [...aside, ...findingsNodes(live, offer)] : [...contentNodes(live), ...(stopChoices(job).length === 0 ? [...choiceNodes(job), ...aside] : [...aside, ...choiceNodes(job)])];
  return [head, ...text('stop-sentence', words.happened(job)), ...(explained === null ? [] : [explanationBox(explained)]), ...ways,
    byId('action-status'), doubtLine(), messageNode(live)];
}
const upperFirst = (text: string): string => `${text.slice(0, 1).toUpperCase()}${text.slice(1)}`;

let stopAnchor: HTMLElement | null = null;
// What the card was drawn from. Null asks for a new drawing.
let stopDrawn: string | null = null;
let messageOpen: string | null = null;

const STOP_CONTROLS = 'button, input, textarea, summary, a[href]';
const controlName = (node: HTMLElement): string => (node.id !== '' ? node.id
  : JSON.stringify([node.tagName, { ...node.dataset }, node.closest<HTMLElement>('[data-id]')?.dataset.id, node.getAttribute('href'), node.closest('details')?.id]));

// A control that a new drawing takes away or turns off gives the focus to the card.
function keepCardFocus(block: HTMLElement, work: () => void): void {
  const active = document.activeElement;
  if (active === null || active === undefined || active === block || !block.contains(active) || !hasDataset(active)) {
    work();
    return;
  }
  const name = controlName(active);
  const { selectionStart, selectionEnd } = active as Partial<HTMLTextAreaElement>;
  work();
  const again = [...block.querySelectorAll<HTMLElement>(STOP_CONTROLS)].find((node) => controlName(node) === name);
  if (again === undefined || isDisabled(again) || again.hidden) {
    block.focus({ preventScroll: true });
    return;
  }
  again.focus({ preventScroll: true });
  const field = again as Partial<HTMLTextAreaElement>;
  if (typeof selectionStart === 'number' && typeof selectionEnd === 'number' && typeof field.setSelectionRange === 'function') {
    field.setSelectionRange(selectionStart, selectionEnd);
  }
}

// The card is one node for as long as the job is stopped. An entry of the record that comes later gives it
// its key and its address, and the card stays where it is.
function drawCard(live: LiveStop): HTMLElement {
  if (stopAnchor === null) {
    stopAnchor = el('li', 'e e-state who-factory stop-now');
    const block = el('div', 'block stop-card');
    block.id = 'stopblock';
    block.tabIndex = -1;
    block.setAttribute('role', 'group');
    block.setAttribute('aria-labelledby', 'stop-title');
    const body = el('div', 'body');
    body.append(block);
    stopAnchor.append(el('span', 'ts'), el('span', 'who', 'Factory'), body);
  }
  const anchor = stopAnchor;
  const entry = stopEntryNow();
  anchor.dataset.k = entry?.k ?? 'stop';
  anchor.id = entry !== null && ownEntryStep(entry) !== undefined ? ownEntryId(entry.k) : '';
  anchor.tabIndex = -1;
  const signature = stopSignature();
  if (stopDrawn !== signature) {
    const before = anchor.querySelector<HTMLDetailsElement>('#stop-message');
    if (before !== null) {
      messageOpen = before.open ? anchor.dataset.stop ?? null : null;
    }
    anchor.dataset.stop = stopId(live.job);
    anchor.querySelector('.ts')!.textContent = clock(live.job.updated_at);
    const block = anchor.querySelector<HTMLElement>('.stop-card')!;
    const msg = byId('msg');
    keepCardFocus(block, () => {
      const drawn = cardNodes(live);
      // Without a choice that takes words the field goes back to the row below the Stream.
      if (block.contains(msg)) {
        byId('acts').before(msg);
        msg.hidden = true;
      }
      block.replaceChildren(...drawn);
    });
    stopDrawn = signature;
  }
  return anchor;
}

// The rounds of the Stream and after them the card. The card stays in the page, with its focus.
function drawStream(rounds: readonly HTMLElement[]): void {
  const stream = byId('stream');
  const live = liveStop();
  if (live === null) {
    const focused = stopAnchor !== null && stopAnchor.contains(document.activeElement);
    stopFieldsHome();
    stream.replaceChildren(...rounds);
    stopAnchor = null;
    stopDrawn = null;
    if (focused && !byId('job').contains(document.activeElement)) {
      byId('streamwrap').focus({ preventScroll: true });
    }
    return;
  }
  const card = drawCard(live);
  if (card.parentNode !== stream) {
    stream.replaceChildren(...rounds, card);
    return;
  }
  [...stream.children].filter((node) => node !== card).forEach((node) => node.remove());
  card.before(...rounds);
}
const inStopCard = (node: Element | null): boolean => node !== null && stopAnchor?.contains(node) === true;

// Include explanation and action changes so the stop redraws even if the job row is unchanged.
function stopSignature(): string {
  const live = liveStop();
  const detail = shownDetail();
  const last = detail === null ? null : iterationOf(detail, detail.job.iteration);
  const job = live?.job;
  return JSON.stringify([stopKey(), shownJob()?.state, detail?.ledger, last?.simplify, last?.review, last?.gate,
    job === undefined ? null : [stopId(job), job.error, job.stop, job.stop_code, job.gate_tokens, job.worktree, job.iteration, job.branch, job.base, job.own_step, job.early_step, job.own_workflow !== undefined,
      job.actions, job.availability, ['settle', 'say', ...listedActions(job).map(({ action }) => action)].map((action) => availability(action, job)), waitingBeside(job)],
    detail?.explanation ?? null, detail?.stop_findings ?? null, detail?.settle_ids ?? null, detail?.question ?? null, state.confirm !== null]);
}

function refreshStop(): void {
  if (stopSignature() !== state.stopSig) {
    if (liveStop() !== null || stopAnchor !== null || shownEntries().some((entry) => entry.t === 'state' && entry.to === 'needs_human')) {
      renderRounds();
    } else {
      state.stopSig = stopSignature();
    }
  }
}

// An explanation belongs to the stop with the same timestamp and code.
// Null means none is usable. A null output with no error or end time is pending.
function stopExplanation(job: JobRow, detail: JobDetail): ExplanationRecord | null {
  const explained = detail.explanation;
  if (explained === null || explained === undefined || typeof explained !== 'object'
    || explained.stop?.at !== job.updated_at || explained.stop?.code !== (job.error?.code ?? '')) {
    return null;
  }
  if (explained.output === null || explained.output === undefined) {
    return typeof explained.error === 'string' || explained.ended_at !== null ? null : { ...explained, output: null };
  }
  return explained;
}

function explanationBox(explained: ExplanationRecord): HTMLElement {
  const box = el('div', 'explain');
  if (explained.output === null) {
    box.append(el('div', 'muted', 'Explaining…'));
    return box;
  }
  const { headline, explanation, choices, recommendation } = explained.output;
  box.append(el('b', 'explain-head', String(headline ?? '')), el('div', 'explain-text', String(explanation ?? '')));
  const list = el('ul', 'explain-choices');
  for (const choice of Array.isArray(choices) ? choices : []) {
    const item = el('li', '');
    item.append(el('span', 'explain-choice', String(choice.choice ?? '')));
    if (choice.recommended === true) {
      item.append(el('span', 'tag rec', 'Recommended'));
    }
    item.append(el('span', 'explain-effect', String(choice.effect ?? '')));
    list.append(item);
  }
  box.append(list);
  if (typeof recommendation === 'string' && recommendation !== '') {
    box.append(el('div', 'explain-rec', recommendation));
  }
  box.append(el('div', 'muted fs12', `Explained by ${String(explained.model ?? '')} · ${money(explained.cost_usd)}`));
  return box;
}

// Attribute settlements to a stop by time, through the next state entry if one is loaded.
function stopOutcome(entry: StateEntry, detail: JobDetail | null): string {
  const entries = shownEntries();
  const next = entries.slice(entries.indexOf(entry) + 1).find((later): later is StateEntry => later.t === 'state');
  const until = next?.ts ?? '￿';
  const settled = (detail?.ledger ?? []).filter((item) => item.settled !== null && item.settled !== undefined && item.settled.at >= String(entry.ts) && item.settled.at <= until);
  const ids = (decision: 'accept' | 'fix'): string[] => settled.filter((item) => item.settled?.decision === decision).map((item) => item.id);
  return [next === undefined ? '' : `Then: ${STATE_TEXT(next)}.`, ids('fix').length > 0 ? `You had ${ids('fix').join(', ')} fixed.` : '',
    ids('accept').length > 0 ? `Accepted risks: ${ids('accept').join(', ')}.` : ''].filter((part) => part !== '').join(' ');
}

// A stop of the past keeps its words and its outcome.
function pastStop(entry: StateEntry): HTMLElement {
  const decision = entry.stop_kind === 'decision';
  const block = el('div', 'block stop');
  const head = el('div', 'bh');
  head.append(el('span', decision ? 'verdict fix' : 'verdict stop', decision ? 'Your decision' : 'Stopped'), stopEntry(entry.stop_code, entry.msg).reason,
    ...(typeof entry.code === 'string' ? [el('span', 'tag', entry.code)] : []));
  block.append(head, ...[entry.msg, stopOutcome(entry, shownDetail())].filter((text): text is string => typeof text === 'string' && text !== '').map((text) => el('div', 'muted', text)));
  return block;
}

// The way back to the card

// What is higher than the window shows its beginning. A control that has the focus stays in sight.
function showStop(): boolean {
  const block = $('stopblock');
  if (block === null) {
    return false;
  }
  bringToView(block);
  const active = document.activeElement;
  if (active !== null && active !== undefined && active !== block && block.contains(active) && hasDataset(active)) {
    bringToView(active);
  }
  return true;
}

function noteStop(): void {
  const link = byId('to-stop');
  const card = streamShown() && reading.opened ? $('stopblock')?.getBoundingClientRect() : undefined;
  const { top, bottom } = jobScroll().getBoundingClientRect();
  const away = card !== undefined && card.height > 0 && (card.bottom <= top || card.top >= bottom);
  // A link that goes must not take the focus with it.
  if (!away && document.activeElement === link) {
    byId('streamwrap').focus({ preventScroll: true });
  }
  link.hidden = !away;
}

document.addEventListener('click', (event) => {
  const block = $('stopblock');
  if (closestOf(event.target, '#to-stop') !== null && block !== null) {
    endOpening();
    block.focus({ preventScroll: true });
    showStop();
    noteScroll();
  }
}, true);

// What a link into the job asked for: the field of the card, or its first choice, or the card itself.
// False while the card is not there yet.
function focusStop(focus: 'composer' | 'stop'): boolean {
  const block = $('stopblock');
  if (block === null) {
    return false;
  }
  if (focus === 'stop') {
    endOpening();
    block.scrollIntoView({ block: block.getBoundingClientRect().height > jobScroll().clientHeight ? 'start' : 'center' });
    block.focus({ preventScroll: true });
    noteScroll();
    return true;
  }
  const usable = [...block.querySelectorAll<HTMLElement>('textarea:not(.copy-fallback), .btn.primary, .stop-choice .btn')].filter((node) => !node.hidden && !isDisabled(node));
  (usable.find((node) => isTag(node, 'textarea')) ?? usable[0] ?? block).focus({ preventScroll: true });
  // Before the opening the page still makes its move to the card.
  if (reading.opened && streamShown()) {
    showStop();
    noteScroll();
  }
  return true;
}
