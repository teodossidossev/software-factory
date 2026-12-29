// watcher.js, why a job was expensive or had stopped: the explanation with its quotes, on top of "Rounds and
// waiting" of the job page (round-causes.js), and the card "Expensive and stopped jobs" of Stats
// (stats-page.js). Every text of it is shown as text.
'use strict';

const WT_KINDS: Readonly<Record<WatcherClaim['kind'], string>> = {
  new_request: 'New request', repeated_work: 'Repeated work', refused_tool: 'Refused tool', missing_in_text: 'Missing in the text', other: 'Other cause',
};
const WT_SHOWN = 10;

const wtAmount = ({ usd, complete }: RoundCost, unknown: string): string => (usd === null ? unknown : `${complete ? '' : 'at least '}${money(usd)}`);
const wtFailure = (error: string | null): string => `No explanation: ${error ?? 'the reason is not known'}`;

function wtClaim({ kind, text, quote, guess, round, at }: WatcherClaim): HTMLElement {
  const item = el('li', 'wt-claim');
  const line = el('div', 'wt-cause');
  line.append(el('span', 'wt-kind', WT_KINDS[kind]), ...(guess ? [' ', el('span', 'wt-kind wt-guess', 'Guess')] : []), ' ', el('span', '', text));
  const from = [...(round === null ? [] : [`Round ${round}`]), ...(at === null ? [] : [rcWhen(at)])].join(' · ');
  item.append(line, el('blockquote', 'wt-quote', quote), ...(from === '' ? [] : [el('div', 'wt-from', from)]));
  return item;
}

// The whole explanation, or why there is none, and who read it.
function wtExplanation(shown: WatcherShown): HTMLElement {
  const block = el('div', 'wt');
  block.append(el('p', 'wt-summary', shown.summary ?? wtFailure(shown.error)));
  if (shown.claims.length > 0) {
    const claims = el('ul', 'wt-claims');
    claims.setAttribute('aria-label', 'Causes, each with its proof');
    claims.append(...shown.claims.map(wtClaim));
    block.append(claims);
  }
  block.append(el('p', 'muted', `Read by ${shown.model}${shown.round === 0 ? '' : ` after round ${shown.round}`} · ${wtAmount(shown.cost, 'price not known')}`));
  return block;
}

// The card on Stats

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

// It leads where the ticket of the table of the jobs leads: to the job, or to the archived ticket's Task.
function wtTicket({ workspace, ticket, archived }: WatcherReading, focus: string): HTMLElement {
  const key = `${workspace}/${ticket}`;
  if (!archived) {
    const link = el('a', 'st-tkey', ticket);
    link.href = `#${jobPath(key)}`;
    link.dataset.st = focus;
    return link;
  }
  return state.archived.some((entry) => entry.workspace === workspace && entry.ticket === ticket) ? button('st-tkey st-tkey-task', ticket, { task: key, st: focus }) : el('span', 'st-tkey', ticket);
}

function wtRow(reading: WatcherReading): HTMLElement {
  // A ticket can have several runs.
  const run = JSON.stringify([reading.workspace, reading.ticket, reading.run]);
  const row = el('li');
  const line = el('div', 'wt-line');
  line.append(
    wtTicket(reading, `watch-ticket-${run}`), el('span', 'st-jtitle', reading.title ?? ''),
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
