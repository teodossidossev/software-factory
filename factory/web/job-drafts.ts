// job-drafts.js, the card of a question that offers the drafts of an earlier step: its headline, a tick for
// each draft, its three answers with the words that they send, and what the Stream and the row of steps
// say of the visit that wrote the drafts.
'use strict';

type OwnQuestion = NonNullable<JobDetail['question']>;
type DraftOffer = NonNullable<OwnQuestion['source']>;
type SavedDraft = DraftOffer['drafts'][number];

// One draft as the card shows it. points is null where the comment has no estimate in the usual form.
interface Draft {
  name: string;
  title: string;
  points: number | null;
  reason: string;
  place: string;
}

const DRAFT_MARK = '[change] ';
const MAX_DRAFT_NAME = 20;
// "Keep one copy of the greeting · 3 points. The page and the card each hold their own." The full stop
// in "т." is that of the sentence too.
const DRAFT_BODY = /^(\S.*?) · (\d+) (?:points?|т)\. +(\S.*)$/su;
const DRAFT_BREAK = /[\r\n\v\f\u0085\p{Zl}\p{Zp}]/u;

// A comment that has only a part of the form is read as a plain one.
function readDraft({ text, path, line }: SavedDraft): Omit<Draft, 'name'> & { name: string | null } {
  const whole = (text.startsWith(DRAFT_MARK) ? text.slice(DRAFT_MARK.length) : text).trim();
  const place = path === null ? '' : line === null ? path : `${path}:${line}`;
  const at = whole.indexOf('. ');
  const name = at === -1 ? '' : whole.slice(0, at);
  const body = [...name].length <= MAX_DRAFT_NAME && /\d$/u.test(name) ? DRAFT_BODY.exec(whole.slice(at + 2).trimStart()) : null;
  const [, title = '', points = '', reason = ''] = body ?? [];
  return body === null ? { name: null, title: whole, points: null, reason: '', place } : { name, title, points: Number(points), reason, place };
}

// The names stand in the answer on one line, separated by a comma and a space, so each is its own and has
// neither a comma with a space nor a line break. A row without such a name has its position.
function draftRows(saved: readonly SavedDraft[]): Draft[] {
  const read = saved.map(readDraft);
  return read.map((draft, index) => {
    const { name } = draft;
    const other = (each: { name: string | null }, at: number): boolean => at !== index && (each.name === name || String(at + 1) === name);
    return { ...draft, name: name === null || name.includes(', ') || DRAFT_BREAK.test(name) || read.some(other) ? String(index + 1) : name };
  });
}

// The visit of a question. A stop that comes again, because its answer could not be saved, is the same one.
const questionVisit = ({ job, question }: JobDetail): string | null =>
  (question === undefined ? null : JSON.stringify([keyOf(job), job.created_at, question.step, question.answers]));

// What the reader did in the card of a visit. The ticks belong to the offer that they were set in, and wait
// here while that offer cannot be shown. The words are those of the message field.
interface DraftTicks {
  offer: string;
  ticked: Set<number>;
  wholeOpen: boolean;
}
const draftTicks = new Map<string, DraftTicks>();
const forgetTicks = (visit: string): void => void draftTicks.delete(visit);

function ticksOf(visit: string, offer: DraftOffer): DraftTicks {
  const signature = JSON.stringify([offer.step, offer.attempt, offer.drafts]);
  const kept = draftTicks.get(visit);
  if (kept?.offer === signature) {
    return kept;
  }
  const fresh = { offer: signature, ticked: new Set<number>(), wholeOpen: kept?.wholeOpen ?? false };
  draftTicks.set(visit, fresh);
  return fresh;
}

// The card in sight. An answer sends the names and the time of the stop that this card was drawn from.
interface DraftCard {
  at: string;
  rows: Draft[];
  ticks: DraftTicks;
}
let draftCard: DraftCard | null = null;
const dropDraftCard = (): void => {
  draftCard = null;
};

const tickedRows = ({ rows, ticks }: DraftCard): Draft[] => rows.filter((_row, index) => ticks.ticked.has(index));

function yesLabel(chosen: readonly Draft[]): string {
  if (chosen.length === 0) {
    return 'Yes, the ticked ones';
  }
  const points = chosen.reduce<number | null>((sum, draft) => (sum === null || draft.points === null ? null : sum + draft.points), 0);
  return `Yes, ${chosen.length === 1 ? 'this one' : `these ${chosen.length}`}${points === null ? '' : `: ${counted(points, 'point')}`}`;
}
const TICK_FIRST = 'Tick a draft first.';

// A tick changes only the first button and its line, so the card keeps its nodes.
function refreshYes(card: DraftCard, job: JobRow, yes: HTMLButtonElement, line: HTMLElement): void {
  const chosen = tickedRows(card);
  yes.textContent = yesLabel(chosen);
  offButton(yes, choiceOff(job, 'answer-yes', '') || (chosen.length === 0 ? TICK_FIRST : ''));
  line.hidden = chosen.length > 0;
  // A hidden line would still be read out as the button's description.
  if (line.hidden) {
    yes.removeAttribute('aria-describedby');
  } else {
    yes.setAttribute('aria-describedby', line.id);
  }
}

function noLine({ again, source }: OwnQuestion): string {
  if (again === undefined || source === undefined) {
    return ANSWER_EFFECTS.workflow_question!['answer-no']!;
  }
  const name = wpHuman(source.step);
  return again.spent ? `The limit of ${counted(again.cap, 'automatic return')} to ${name} is reached. No opens another question.`
    : `No runs the step ${name} again with your words. This route can return automatically up to ${counted(again.cap, 'time')}.`;
}

function draftRow(card: DraftCard, draft: Draft, index: number, ticked: () => void): HTMLElement {
  const row = el('li', 'dr-row');
  const tick = Object.assign(el('input'), { type: 'checkbox', id: `draft-tick-${index}`, checked: card.ticks.ticked.has(index) });
  tick.addEventListener('change', () => {
    card.ticks.ticked[tick.checked ? 'add' : 'delete'](index);
    ticked();
  });
  const label = el('label', 'dr-title');
  label.htmlFor = tick.id;
  const title = el('b');
  title.append(...prose(draft.title));
  label.append(el('span', 'mono', draft.name), ' ', title);
  row.append(tick, label);
  if (draft.points !== null) {
    row.append(el('span', 'dr-points', counted(draft.points, 'point')));
  }
  if (draft.reason !== '' || draft.place !== '') {
    const why = el('div', 'dr-why');
    why.id = `draft-why-${index}`;
    tick.setAttribute('aria-describedby', why.id);
    const reason = el('span', 'dr-reason');
    reason.append(...prose(draft.reason));
    why.append(reason, ...(draft.place === '' ? [] : [el('span', 'dr-place mono', draft.place)]));
    row.append(why);
  }
  return row;
}

// The question up to its first question mark, the whole question, and how the last answer ended. The stop's
// first line has the question, and only its second one that status.
function askedWords(job: JobRow, step: string): { headline: string; whole: string; status: string } {
  const [first = '', ...rest] = (job.error?.message ?? '').split('\n');
  const lead = `The step ${step} asks: `;
  const whole = first.startsWith(lead) ? first.slice(lead.length) : first;
  const end = whole.indexOf('?');
  return { headline: end === -1 ? whole : whole.slice(0, end + 1), whole, status: rest.join('\n') };
}

// The headline of the card and its other nodes. Undefined for every stop that has no drafts to offer, whose
// card is the plain one.
function draftNodes({ job, detail }: LiveStop): { headline: string; nodes: HTMLElement[] } | undefined {
  const { question } = detail;
  const visit = questionVisit(detail);
  if (visit === null || question?.source === undefined || !takesAnswer(job)) {
    dropDraftCard();
    return undefined;
  }
  const ticks = ticksOf(visit, question.source);
  const card: DraftCard = { at: job.updated_at, rows: draftRows(question.source.drafts), ticks };
  draftCard = card;
  const { headline, whole, status } = askedWords(job, question.step);
  const nodes: HTMLElement[] = [];
  if (headline !== whole) {
    const box = Object.assign(el('details', 'stop-message'), { id: 'draft-question', open: ticks.wholeOpen });
    box.append(el('summary', '', 'The whole question'), el('div', 'stop-sentence', whole));
    box.addEventListener('toggle', () => {
      ticks.wholeOpen = box.open;
    });
    nodes.push(box);
  }
  if (status !== '') {
    nodes.push(el('div', 'stop-sentence', status));
  }
  // The server knows one Yes, so both have its reason for being off.
  const answer = (id: string, label: string, primary = false): HTMLButtonElement =>
    offButton(Object.assign(button(`btn${primary ? ' primary' : ''}`, label, { act: id }), { id: `${id}-button` }), choiceOff(job, id === 'answer-none' ? 'answer-yes' : id, ''));
  const [yes, none, no] = [answer('answer-yes', '', true), answer('answer-none', 'Yes, but none of them'), answer('answer-no', question.again?.spent === false ? 'No, write them again' : 'No')];
  const [first, way] = [el('span', '', TICK_FIRST), el('span', '', noLine(question))];
  first.id = `${yes.id}-does`;
  way.id = `${no.id}-does`;
  no.setAttribute('aria-describedby', way.id);
  refreshYes(card, job, yes, first);
  const list = el('ul', 'dr-list');
  list.setAttribute('aria-label', 'Drafts');
  list.append(...card.rows.map((draft, index) => draftRow(card, draft, index, () => refreshYes(card, liveStop()?.job ?? job, yes, first))));
  const lines = el('span', 'stop-does');
  lines.append(first, way);
  const row = el('div', 'dr-answers');
  row.append(yes, none, no, lines);
  nodes.push(list, wordsNode(job, [], false), row);
  return { headline, nodes };
}

// What an answer sends from the card in sight: for a Yes the names of the ticked drafts, or “none”, on the
// first line and the reader's words after it, for a No the words alone. Undefined sends nothing. Without
// drafts it is the words of the plain card.
function answerBody(action: string, job: JobRow, typed: string): Record<string, unknown> | undefined {
  const card = draftCard;
  const chosen = card === null || action !== 'answer-yes' ? [] : tickedRows(card).map(({ name }) => name);
  if (action === 'answer-none' ? card === null : action === 'answer-yes' && card !== null && chosen.length === 0) {
    return undefined;
  }
  const lead = action === 'answer-none' ? 'none' : chosen.join(', ');
  const text = lead === '' ? typed : typed.trim() === '' ? lead : `${lead}\n${typed.trim()}`;
  // The time names the stop that these buttons were drawn from.
  return { answer: action === 'answer-no' ? 'no' : 'yes', at: card?.at ?? job.updated_at, ...(text.trim() === '' ? {} : { text }) };
}

// The visit in the Stream

// The drafts that the question in sight offers from this visit. The Stream asks only for a visit that left
// files: the comments of one without files stay in the Stream too, also where its entry names its session.
function offeredOf(entry: Extract<ShownEntry, { t: 'own_step' }>): readonly SavedDraft[] {
  const source = shownDetail()?.question?.source;
  return source !== undefined && entry.attempt === source.attempt && entry.step === source.step ? source.drafts : [];
}

const offeredLine = (drafts: readonly SavedDraft[]): string => (drafts.length === 1 ? 'Its draft stands in the question below.' : `Its ${drafts.length} drafts stand in the question below.`);

const isOffered = (drafts: readonly SavedDraft[], finding: SavedDraft): boolean =>
  drafts.some(({ text, path, line }) => text === finding.text && path === finding.path && line === finding.line);

// The note in the cell of the step that wrote the drafts. Undefined for every other step.
function draftCount(step: OwnStepView): string | undefined {
  const source = shownDetail()?.question?.source;
  return source?.step === step.id ? counted(source.drafts.length, 'draft') : undefined;
}
