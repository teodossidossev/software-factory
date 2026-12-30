// watcher.js, why a job was expensive or had stopped, and what to change: the explanation with its quotes, on
// top of "Rounds and waiting" of the job page (round-causes.js), and the cards "Proposals" and "Expensive and
// stopped tickets" of Stats (stats-page.js), with the user's answers to the proposals. Every text of it is shown
// as text.
'use strict';

const WT_KINDS: Readonly<Record<WatcherClaim['kind'], string>> = {
  new_request: 'New request', repeated_work: 'Repeated work', refused_tool: 'Refused tool', missing_in_text: 'Missing in the text', other: 'Other cause',
};
const WT_SHOWN = 10;

const wtAmount = ({ usd, complete }: RoundCost, unknown: string): string => (usd === null ? unknown : `${complete ? '' : 'at least '}${money(usd)}`);
const wtFailure = (error: string | null): string => `No explanation: ${error ?? 'the reason is not known'}`;

// head stands above the cause.
function wtClaim({ kind, text, quote, guess, round, at }: WatcherClaim, ...head: Node[]): HTMLElement {
  const item = el('li', 'wt-claim');
  const line = el('div', 'wt-cause');
  line.append(el('span', 'wt-kind', WT_KINDS[kind]), ...(guess ? [' ', el('span', 'wt-kind wt-guess', 'Guess')] : []), ' ', el('span', '', text));
  const from = [...(round === null ? [] : [`Round ${round}`]), ...(at === null ? [] : [rcWhen(at)])].join(' · ');
  item.append(...head, line, el('blockquote', 'wt-quote', quote), ...(from === '' ? [] : [el('div', 'wt-from', from)]));
  return item;
}

function wtClaims(items: readonly HTMLElement[]): HTMLElement {
  const claims = el('ul', 'wt-claims');
  claims.setAttribute('aria-label', 'Causes, each with its proof');
  claims.append(...items);
  return claims;
}

// The whole explanation, or why there is none, and who read it.
function wtExplanation(shown: WatcherShown): HTMLElement {
  const block = el('div', 'wt');
  block.append(el('p', 'wt-summary', shown.summary ?? wtFailure(shown.error)));
  if (shown.claims.length > 0) {
    block.append(wtClaims(shown.claims.map((claim) => wtClaim(claim))));
  }
  block.append(el('p', 'muted', `Read by ${shown.model}${shown.round === 0 ? '' : ` after round ${shown.round}`} · ${wtAmount(shown.cost, 'price not known')}`));
  return block;
}

// The card "Expensive and stopped tickets" on Stats

// What the readings cost and, when both sums are known in full, their share of what the jobs cost.
function wtPrice({ cost, job, readings }: WatcherPayload): string {
  const jobs = counted(readings.length, 'job');
  if (cost.usd === null) {
    return `What reading ${jobs} cost is not known.`;
  }
  const start = `Reading ${jobs} cost ${wtAmount(cost, '')}`;
  if (job.usd === null || job.usd === 0) {
    return `${start}.`;
  }
  const one = readings.length === 1;
  if (!cost.complete || !job.complete) {
    return `${start}. ${one ? 'The job' : 'The jobs'} cost ${wtAmount(job, '')}.`;
  }
  const share = cost.usd / job.usd * 100;
  return `${start}, ${share > 0 && share < 0.1 ? 'less than 0.1' : share.toFixed(1).replace(/\.0$/, '')}% of the ${money(job.usd)} that ${one ? 'it' : 'they'} cost.`;
}

const wtFirstSentence = (text: string): string => /^.*?[.!?](?=\s|$)/su.exec(text)?.[0] ?? text;

// It leads where the ticket of the table Tickets leads: to the job, or to the archived ticket's plan. The
// ticket of a run that is gone leads nowhere, because the ticket can have another run.
function wtTicket({ workspace, ticket }: { workspace: string; ticket: string }, standing: WatcherProof['standing'], focus: string): HTMLElement {
  const key = `${workspace}/${ticket}`;
  if (standing === 'current') {
    const link = el('a', 'st-tkey', ticket);
    link.href = `#${jobPath(key)}`;
    link.dataset.st = focus;
    return link;
  }
  return standing === 'archived' && state.archived.some((entry) => entry.workspace === workspace && entry.ticket === ticket) ? button('st-tkey st-tkey-task', ticket, { task: key, st: focus }) : el('span', 'st-tkey', ticket);
}

function wtRow(reading: WatcherReading): HTMLElement {
  // A ticket can have several runs.
  const run = JSON.stringify([reading.workspace, reading.ticket, reading.run]);
  const row = el('li');
  const line = el('div', 'wt-line');
  line.append(
    wtTicket(reading, reading.archived ? 'archived' : 'current', `watch-ticket-${run}`), el('span', 'st-jtitle', reading.title ?? ''),
    ...(state.filter === '' ? [el('span', 'st-ws', reading.workspace)] : []),
    ...(reading.expensive ? [el('span', 'st-chip st-chip-off', 'Expensive')] : []), ...(reading.stopped ? [el('span', 'st-chip st-chip-off', 'Stopped')] : []),
    el('span', 'wt-cost', wtAmount(reading.job, 'cost not known')),
  );
  row.append(line, stDisclosure(`watch-${run}`, reading.summary === null ? wtFailure(reading.error) : wtFirstSentence(reading.summary), wtExplanation(reading)));
  return row;
}

// proposals: what stands here about them while none of them is open. Without the readings, and with nothing
// about the proposals, only the words of the wait or of the failure stand here.
function wtReadings(proposals: readonly HTMLElement[]): HTMLElement[] {
  const { data } = st.watcher;
  if (data === null && proposals.length === 0) {
    return stStatus('watcher');
  }
  const card = stCard(ST_PARTS.watcher.title, data === null ? null : data.readings.length, 'Why tickets cost far more than usual, or had to wait for a person.', 'st-watcher');
  card.append(...stStatus('watcher'), ...(data === null ? [] : wtReadingRows(data)), ...proposals);
  return [card];
}

function wtReadingRows(data: WatcherPayload): HTMLElement[] {
  const { readings } = data;
  const off = data.on ? [] : [el('p', 'fs13', 'Explanations are turned off.')];
  if (readings.length === 0) {
    return [...off, el('p', 'fs13', 'No expensive or stopped job was read in this period.')];
  }
  const list = el('ul', 'wt-rows');
  list.append(...(st.watcherAll ? readings : readings.slice(0, WT_SHOWN)).map(wtRow));
  const rows: HTMLElement[] = [...off, list];
  if (!st.watcherAll && readings.length > WT_SHOWN) {
    const more = button('btn small', `Show all ${readings.length}`, { st: 'watch-all' });
    more.addEventListener('click', () => {
      st.watcherAll = true;
      renderStats();
    });
    rows.push(more);
  }
  return [...rows, el('p', 'fs13', wtPrice(data))];
}

// The answers to the proposals

// A proposal that is shown, open or answered.
type WtProposal = Omit<WatcherProposal, 'open'>;

// By the ID of the proposal. sending: its answer is on the way. saved: its answer is saved, and the proposals
// are still those of the reading before it, which drawn holds; those of the next reading are another object.
// lines: the open lines of Yes, each with the field that takes the text without a clipboard, so that a redraw
// keeps it.
const wt: { sending: Set<string>; saved: Set<string>; drawn: WatcherPayload['proposals'] | undefined; lines: Map<string, HTMLTextAreaElement> } = {
  sending: new Set(), saved: new Set(), drawn: undefined, lines: new Map(),
};
const wtOff = (id: string): boolean => wt.sending.has(id) || wt.saved.has(id);

// send answers the proposal: by itself, or with the ticket that is created from it, whose result can say that
// the answer was not saved. The buttons of the proposal are off meanwhile, and after a saved answer until the
// next reading has come. While Stats is not open, that is the one with which it opens.
async function wtAnswering(id: string, send: () => Promise<unknown>): Promise<unknown> {
  wt.sending.add(id);
  renderStats();
  try {
    const result = await send();
    if (fieldOf(result, 'proposal_error') === undefined) {
      wt.saved.add(id);
      wt.lines.delete(id);
    }
    return result;
  } finally {
    wt.sending.delete(id);
    if (ui.screen === 'stats') {
      stReadPart('watcher');
      renderStats();
    }
  }
}

async function wtAnswer(proposal: string, answer: 'yes' | 'no'): Promise<void> {
  const sent = wtAnswering(proposal, () => post('api/watcher/answers', { proposal, answer }));
  (stFind('st-proposals') ?? stFind('prop-answered'))?.focus();
  try {
    await sent;
  } catch (error) {
    toast({ level: 'error', text: error instanceof ActionError ? `${error.code}: ${error.message}` : `The request failed (${errorMessage(error)}); it may have taken effect. Refresh on Stats shows the current state.` });
  }
}

const WT_PROOF_LINES = 10;

// The change and its proof: a line for each of the first WT_PROOF_LINES claims of its own workspace. All other
// claims are only counted.
function wtRequest({ change, workspace, proof }: WtProposal): string {
  const own = proof.filter((one) => one.workspace === workspace).slice(0, WT_PROOF_LINES);
  const others = proof.length - own.length;
  return [
    change, '', 'Proof:', ...own.map(({ ticket, round, quote }) => `- ${ticket}${round === null ? '' : `, round ${round}`}: “${quote.replace(/\s+/g, ' ')}”`),
    ...(others === 0 ? [] : [`- ${counted(others, 'other claim')} on the page Stats`]),
  ].join('\n');
}

const wtWorkspace = ({ workspace }: WtProposal): WorkspaceRow | undefined => (state.workspaces ?? []).find(({ name }) => name === workspace);
// Whether Yes opens a line, because New ticket cannot take the change.
const wtByHand = (proposal: WtProposal): boolean => proposal.where === 'setting' || wtWorkspace(proposal)?.planning_source === 'jira';

// It sends nothing: the ticket that is created answers the proposal, or Done in the line.
function wtYes(proposal: WtProposal): void {
  const { id, title, workspace } = proposal;
  if (wt.lines.delete(id)) {
    renderStats();
  } else if (wtByHand(proposal)) {
    const field = Object.assign(el('textarea', 'copy-fallback'), { rows: 4, readOnly: true, hidden: true });
    field.setAttribute('aria-label', `The text to copy: ${title}`);
    field.dataset.st = `prop-text-${id}`;
    wt.lines.set(id, field);
    renderStats();
  } else if (workspace === null || wtWorkspace(proposal) === undefined) {
    toast({ level: 'error', text: `The workspace ${workspace ?? ''} is not registered, or the page has not read it yet.` });
  } else {
    openFilledTicket(id, workspace, title, wtRequest(proposal));
  }
}

function wtButton(kind: string, text: string, { id, title }: WtProposal, press: () => void): HTMLButtonElement {
  const node = button('btn small', text, { st: `prop-${kind}-${id}` });
  node.setAttribute('aria-label', `${text}: ${title}`);
  node.disabled = wtOff(id);
  node.addEventListener('click', press);
  return node;
}

function wtYesButton(proposal: WtProposal): HTMLButtonElement {
  const yes = wtButton('yes', 'Yes', proposal, () => wtYes(proposal));
  if (wtByHand(proposal)) {
    yes.setAttribute('aria-expanded', String(wt.lines.has(proposal.id)));
  }
  return yes;
}

// Where the user puts the text by hand. Done takes their word for it.
function wtHandLine(proposal: WtProposal): HTMLElement[] {
  const field = wt.lines.get(proposal.id);
  if (field === undefined) {
    return [];
  }
  const { id, where, title, change, workspace, place } = proposal;
  const setting = where === 'setting';
  const text = setting ? change : `${title}\n\n${wtRequest(proposal)}`;
  const line = el('div', 'wt-hand');
  line.append(
    el('span', '', setting ? `Put the change into: ${place ?? ''}.` : `Put the text into a new Jira issue of ${workspace ?? ''}.`),
    wtButton('copy', 'Copy', proposal, () => copyValue(text, field, (said) => toast({ level: 'info', text: said }))),
    wtButton('done', 'Done', proposal, () => void wtAnswer(id, 'yes')), field,
  );
  return [line];
}

function wtOpenButtons(proposal: WtProposal): HTMLElement[] {
  const line = el('div', 'wt-answer');
  line.append(wtYesButton(proposal), wtButton('no', 'No', proposal, () => void wtAnswer(proposal.id, 'no')));
  return [line, ...wtHandLine(proposal)];
}

// What the user answered, and when. A no can become a yes.
function wtAnsweredLine(proposal: WatcherAnswered): HTMLElement[] {
  const { id, answer, at, ticket } = proposal;
  const line = el('div', 'wt-answer');
  const said = el('span', 'wt-said', `${answer === 'yes' ? 'Yes' : 'No'} on ${localDay(at)}`);
  if (ticket !== null) {
    // Without a current job the page's list of the archived tickets says whether there is one to open.
    said.append(' · ', wtTicket(ticket, ticket.standing === 'current' ? 'current' : 'archived', `prop-made-${id}`));
  }
  line.append(said, ...(answer === 'no' ? [wtYesButton(proposal)] : []));
  return [line, ...(answer === 'no' ? wtHandLine(proposal) : [])];
}

// The card "Proposals" on Stats

// What the page would show as zero is left out.
function wtSaving({ usd, complete, waited_ms: waited }: WtProposal): string {
  const parts = [...(money(usd) === money(0) ? [] : [money(usd)]), ...(dur(waited) === dur(0) ? [] : [`${dur(waited)} of waiting`])];
  if (parts.length === 0) {
    return complete ? 'No saving was counted.' : 'The cost of its rounds is not fully known.';
  }
  return `Could have saved up to ${parts.join(' and ')}${complete ? '' : ', without the costs that are not known'}.`;
}

const wtPlace = ({ where, workspace, place }: WtProposal): string => (
  where === 'ticket' ? `A ticket in ${workspace ?? ''}` : `A setting${workspace === null ? '' : ` of ${workspace}`}: ${place ?? ''}`);

// Each ticket of a workspace once, in the order of the claims, with its run in the proof that began last.
function wtTickets(proof: readonly WatcherProof[]): WatcherProof[] {
  const last = new Map<string, WatcherProof>();
  for (const one of proof) {
    const key = JSON.stringify([one.workspace, one.ticket]);
    const other = last.get(key);
    if (other === undefined || Date.parse(one.run) > Date.parse(other.run)) {
      last.set(key, one);
    }
  }
  return [...last.values()];
}

// id is the same until the next renewal that succeeded, whichever proposals show, so an opened proof stays
// open until then. foot stands under the proof.
function wtProposal(proposal: WtProposal, id: string, foot: readonly HTMLElement[]): HTMLElement {
  const { title, change, last_seen: seen, proof } = proposal;
  const several = new Set(proof.map(({ workspace }) => workspace)).size > 1;
  const at = ({ workspace }: WatcherProof): HTMLElement[] => (several ? [el('span', 'st-ws', workspace)] : []);
  const row = el('li', 'wt-proposal');
  const from = el('div', 'wt-line');
  from.append(...wtTickets(proof).map((one, index) => {
    const ticket = el('span', 'wt-of');
    ticket.append(wtTicket(one, one.standing, `${id}-ticket-${index}`), ...at(one));
    return ticket;
  }), el('span', 'st-when', `Last seen ${localDay(seen)}`));
  const claims = el('div', 'wt');
  claims.append(wtClaims(proof.map((one, index) => {
    const of = el('div', 'wt-line');
    of.append(wtTicket(one, one.standing, `${id}-claim-${index}`), ...(one.title === null ? [] : [el('span', 'st-jtitle', one.title)]), ...at(one));
    return wtClaim(one, of);
  })));
  row.append(el('h4', 'wt-title', title), el('p', 'wt-saving', wtSaving(proposal)), from, el('p', 'wt-change', change), el('p', 'wt-place', wtPlace(proposal)), stDisclosure(id, 'Proof', claims), ...foot);
  return row;
}

// Why no open proposal shows. Undefined when one does.
function wtNoProposal(kept: WatcherPayload['proposals'], shown: number): string | undefined {
  if (kept === 'unreadable') {
    return 'The proposals could not be read.';
  }
  if (kept === null || kept.proposals === null) {
    return 'No proposals yet. They come once a day, after an expensive or stopped job was read.';
  }
  if (kept.proposals.length === 0) {
    return 'No proposal for the jobs of the 30 days up to the last renewal.';
  }
  if (!kept.proposals.some(({ open }) => open)) {
    return 'Every proposal is answered.';
  }
  return shown === 0 ? `No proposal has a ticket of ${state.filter}.` : undefined;
}

const wtOfFilter = ({ proof }: WtProposal): boolean => state.filter === '' || proof.some(({ workspace }) => workspace === state.filter);

// The closed part with the answered proposals, the newest answer first. Not there without one.
function wtAnswered({ renewed_at: renewed, answered }: WatcherProposals): HTMLElement[] {
  const shown = answered.filter(wtOfFilter);
  if (shown.length === 0) {
    return [];
  }
  const list = el('ul', 'wt-answered');
  list.append(...shown.map((proposal) => wtProposal(proposal, `prop-answered-${renewed}-${proposal.id}`, wtAnsweredLine(proposal))));
  return [stDisclosure('prop-answered', `Answered ${shown.length}`, list)];
}

// The cards of the watcher: "Proposals" while an open one shows, then the explanations. The proposals are the
// same for all weeks and workspaces, so those of the last answer stay while another one is awaited and when
// it does not come. Before the first nothing is said about them. Without an open one their notices, the
// answered ones and the renewal stand in the card of the explanations.
function wtCards(): HTMLElement[] {
  const kept = st.proposals;
  if (kept !== wt.drawn) {
    wt.drawn = kept;
    wt.saved.clear();
  }
  if (kept === undefined) {
    return wtReadings([]);
  }
  const made = kept === null || kept === 'unreadable' ? null : kept;
  const shown = (made?.proposals ?? []).map((proposal, index) => ({ proposal, id: `prop-${made?.renewed_at}-${index}` }))
    .filter(({ proposal }) => proposal.open && wtOfFilter(proposal));
  const none = wtNoProposal(kept, shown.length);
  const failed = made === null || made.error === null ? [] : [el('p', 'err-text fs13 wt-tried', `Could not renew the proposals on ${localDay(made.tried_at)}: ${made.error}`)];
  const answered = made === null || made.proposals === null ? [] : wtAnswered(made);
  const renewed = (start: 'Renewed' | 'Proposals renewed'): HTMLElement[] => (made === null || made.renewed_at === null ? []
    : [el('p', 'muted fs13', `${start} ${localTime(made.renewed_at).slice(0, 16)} from ${counted(made.jobs ?? 0, 'job')} by ${made.model ?? ''} · ${wtAmount(made.cost ?? { usd: null, complete: false }, 'price not known')}`)]);
  const others = state.filter === '' ? '' : ' The amounts include the jobs of other workspaces.';
  if (none !== undefined) {
    // An answered proposal can be of an earlier renewal than the last one.
    const about = answered.length === 0 ? [] : [el('p', 'muted fs13', `Each answered proposal is from the jobs of the 30 days up to its renewal, whatever weeks are chosen.${others}`)];
    return wtReadings([...failed, el('p', 'fs13', none), ...about, ...answered, ...renewed('Proposals renewed')]);
  }
  const card = stCard('Proposals', shown.length, `From the jobs of the 30 days up to the last renewal, whatever weeks are chosen.${others}`, 'st-proposals');
  const list = el('ol', 'wt-proposals');
  list.append(...shown.map(({ proposal, id }) => wtProposal(proposal, id, wtOpenButtons(proposal))));
  card.append(...failed, list, ...answered, ...renewed('Renewed'));
  return [card, ...wtReadings([])];
}
