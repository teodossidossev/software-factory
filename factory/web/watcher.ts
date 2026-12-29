// watcher.js, why a job was expensive or had stopped, and what to change: the explanation with its quotes, on
// top of "Rounds and waiting" of the job page (round-causes.js), and the cards "Proposals" and "Expensive and
// stopped jobs" of Stats (stats-page.js). Every text of it is shown as text.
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

// The card "Expensive and stopped jobs" on Stats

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

// It leads where the ticket of the table of the jobs leads: to the job, or to the archived ticket's Task. The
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

// Before the first answer only the words of the wait or of the failure stand there.
function wtCard(): HTMLElement {
  const { data } = st.watcher;
  if (data === null) {
    return stStatus('watcher');
  }
  const { readings } = data;
  const card = stCard(ST_PARTS.watcher.title, readings.length, 'Why jobs cost far more than usual, or had to wait for a person.', 'st-watcher');
  card.append(stStatus('watcher'), ...(data.on ? [] : [el('p', 'fs13', 'Explanations are turned off.')]), el('p', 'fs13', readings.length === 0 ? 'No expensive or stopped job was read in this period.' : wtPrice(data)));
  if (readings.length > 0) {
    const list = el('ul', 'wt-rows');
    list.append(...(st.watcherAll ? readings : readings.slice(0, WT_SHOWN)).map(wtRow));
    card.append(list);
  }
  if (!st.watcherAll && readings.length > WT_SHOWN) {
    const more = button('btn small', `Show all ${readings.length}`, { st: 'watch-all' });
    more.addEventListener('click', () => {
      st.watcherAll = true;
      renderStats();
    });
    card.append(more);
  }
  return card;
}

// The card "Proposals" on Stats

// What the page would show as zero is left out.
function wtSaving({ usd, complete, waited_ms: waited }: WatcherProposal): string {
  const parts = [...(money(usd) === money(0) ? [] : [money(usd)]), ...(dur(waited) === dur(0) ? [] : [`${dur(waited)} of waiting`])];
  if (parts.length === 0) {
    return complete ? 'No saving was counted.' : 'The cost of its rounds is not fully known.';
  }
  return `Could have saved up to ${parts.join(' and ')}${complete ? '' : ', without the costs that are not known'}.`;
}

const wtPlace = ({ where, workspace, place }: WatcherProposal): string => (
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
// open until then.
function wtProposal(proposal: WatcherProposal, id: string): HTMLElement {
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
  row.append(el('h4', 'wt-title', title), el('p', 'wt-saving', wtSaving(proposal)), from, el('p', 'wt-change', change), el('p', 'wt-place', wtPlace(proposal)), stDisclosure(id, 'Proof', claims));
  return row;
}

// Why no proposal shows. Undefined when one does.
function wtNoProposal(kept: WatcherPayload['proposals'], shown: number): string | undefined {
  if (kept === 'unreadable') {
    return 'The proposals could not be read.';
  }
  if (kept === null || kept.proposals === null) {
    return 'No proposals yet. They come once a day, after an expensive or stopped job was read.';
  }
  if (kept.proposals.length === 0) {
    return 'No proposal for the jobs of these days.';
  }
  return shown === 0 ? `No proposal has a ticket of ${state.filter}.` : undefined;
}

// The proposals are the same for all weeks and workspaces, so those of the last answer stay while another one
// is awaited and when it does not come. Nothing stands here before the first.
function wtProposals(): HTMLElement[] {
  const kept = st.proposals;
  if (kept === undefined) {
    return [];
  }
  const made = kept === null || kept === 'unreadable' ? null : kept;
  const shown = (made?.proposals ?? []).map((proposal, index) => ({ proposal, id: `prop-${made?.renewed_at}-${index}` }))
    .filter(({ proposal }) => state.filter === '' || proposal.proof.some(({ workspace }) => workspace === state.filter));
  const card = stCard('Proposals', shown.length, `From the jobs of the 30 days up to the last renewal, whatever weeks are chosen.${state.filter === '' ? '' : ' The amounts include the jobs of other workspaces.'}`, 'st-proposals');
  const none = wtNoProposal(kept, shown.length);
  if (kept === 'unreadable') {
    card.querySelector('.st-count')?.remove();
  }
  if (made !== null && made.error !== null) {
    card.append(el('p', 'err-text fs13 wt-tried', `Could not renew the proposals on ${localDay(made.tried_at)}: ${made.error}`));
  }
  if (none !== undefined) {
    card.append(el('p', 'fs13', none));
  } else {
    const list = el('ol', 'wt-proposals');
    list.append(...shown.map(({ proposal, id }) => wtProposal(proposal, id)));
    card.append(list);
  }
  if (made !== null && made.renewed_at !== null) {
    card.append(el('p', 'muted fs13', `Renewed ${localTime(made.renewed_at).slice(0, 16)} from ${counted(made.jobs ?? 0, 'job')} by ${made.model ?? ''} · ${wtAmount(made.cost ?? { usd: null, complete: false }, 'price not known')}`));
  }
  return [card];
}
