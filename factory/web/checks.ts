// checks.js, the page Recurring findings, which belongs to Stats and has the address #settings/checks: the
// recurring kinds of review finding of each workspace, with their numbers, their newest findings and whether a
// check without a model could find them. The row on Stats that opens the page counts them. The view only reads.
'use strict';

// Both pages read it when they open and on Refresh, and the last good answer stays in page memory for both.
// Only the last read can still answer, whichever page asked. waiting: it has no answer yet. error is that of
// the last read that was answered, and does not show while another one waits.
const ck: { data: WorkspaceKinds[] | null; error: string | null; waiting: boolean; load: number } = { data: null, error: null, waiting: false, load: 0 };

const CK_CHECK: Readonly<Record<KindCheck, readonly [words: string, tone: 'ok' | 'off']>> = {
  rule: ['a rule can catch it', 'ok'],
  code: ['a check in code can catch it', 'ok'],
  review: ['only a review can find it', 'off'],
};

// The page takes the entry of the history that its address has already.
function openChecks(): void {
  if (ui.job !== null) {
    leaveJob();
  }
  if (state.drawer !== null) {
    hideDrawer();
  }
  ui.screen = 'checks';
  ui.job = null;
  ui.ticket = null;
  ui.pending = false;
  byId('board').hidden = true;
  byId('job').hidden = true;
  byId('ticket').hidden = true;
  leavePages();
  byId('checks').hidden = false;
  byId('checks-scroll').scrollTop = 0;
  void loadChecks();
  setHash(true);
  focusHeading('checks');
}

// The next visit begins with the explanation closed.
function leaveChecks(): void {
  byId('checks-body').replaceChildren();
}

function drawChecks(): void {
  renderChecks();
  renderStats();
}

// Each of the two pages draws the answer only while it is open.
async function loadChecks(): Promise<void> {
  ck.load += 1;
  const load = ck.load;
  ck.waiting = true;
  drawChecks();
  try {
    const data = payload<WorkspaceKinds[]>(await getText('api/checks'));
    if (load !== ck.load) {
      return;
    }
    ck.data = data;
    ck.error = null;
  } catch (error) {
    if (load !== ck.load) {
      return;
    }
    ck.error = errorMessage(error);
  }
  ck.waiting = false;
  drawChecks();
}

// Retry goes while its read runs, and the heading has its focus. After another failure the new button
// gets it back, unless the user moved it or a later read took over.
async function retryChecks(): Promise<void> {
  const read = loadChecks();
  const load = ck.load;
  await read;
  if (load === ck.load && document.activeElement === byId('checks-title')) {
    byId('checks-body').querySelector<HTMLElement>('[data-ck="retry"]')?.focus();
  }
}

// The row on Stats

// A kind counts once in each workspace that has it. Without a kind, a workspace that could not be read leaves
// it open whether there is one.
function ckCount(): string[] {
  const { data, waiting } = ck;
  const failed = ck.error !== null && !waiting;
  if (data === null) {
    return [failed ? 'Could not be read' : 'Loading…'];
  }
  const kinds = data.reduce((sum, { kinds: { length } }) => sum + length, 0);
  const whole = data.every((row) => row.state !== 'unreadable');
  return [
    ...(kinds > 0 ? [`${counted(kinds, 'kind')} that the reviews keep finding`] : whole ? ['Nothing that the reviews keep finding.'] : []),
    ...(whole ? [] : ['Count incomplete']),
    ...(failed ? ['Could not be refreshed'] : []),
  ];
}

// It follows neither the period nor the workspace of Stats, and says so.
function ckStatsRow(): HTMLElement {
  const row = el('div', 'st-findings');
  const link = el('a', '', 'Recurring findings');
  link.href = '#settings/checks';
  link.dataset.st = 'findings';
  row.append(link, ...ckCount().flatMap((words) => [' ', el('span', 'st-findings-count', words)]),
    ' ', el('span', 'st-findings-scope', 'All workspaces · 30 days at each workspace’s last grouping'));
  return row;
}

// The page

function ckText(className: string, ...parts: Array<string | HTMLElement>): HTMLElement {
  const line = el('p', className);
  line.append(...parts);
  return line;
}

// The sentence and the examples are a model's words: el writes them as text.
function ckKind({ sentence, check, findings, tickets, examples }: RecurringKind): HTMLElement {
  const item = el('li', 'ck-kind');
  const [words, tone] = CK_CHECK[check];
  item.append(el('h4', '', sentence), ckText('ck-facts', el('span', 'muted', `${counted(findings, 'finding')} in ${counted(tickets, 'ticket')}`), ' ', el('span', `st-chip st-chip-${tone}`, words)));
  if (examples.length > 0) {
    const list = el('ul', 'ck-examples');
    list.append(...examples.map(({ ticket, problem }) => {
      const example = el('li');
      example.append(el('b', 'mono', ticket), ' ', el('span', '', problem));
      return example;
    }));
    item.append(list);
  }
  return item;
}

function ckCard(workspace: string, ...content: HTMLElement[]): HTMLElement {
  const section = el('section', 'ck-sec');
  const title = el('h3');
  title.append(wsDot(workspace), workspace);
  section.append(title, ...content);
  return section;
}

function ckFound({ workspace, date, findings, tickets, kinds }: Extract<WorkspaceKinds, { state: 'kinds' }>): HTMLElement {
  const list = el('ul', 'ck-kinds');
  list.append(...kinds.map(ckKind));
  return ckCard(workspace, ckText('muted', `From ${counted(findings, 'fixed finding')} in ${counted(tickets, 'ticket')} of the last 30 days, grouped on ${glDay(date, true)}.`), list);
}

const ckUnread = ({ workspace }: WorkspaceKinds): HTMLElement =>
  ckCard(workspace, ckText('err-text', `The kinds of ${workspace} could not be read. `, el('code', '', `sf findings distill ${workspace}`), ' makes them again.'));

const ckNames = (names: readonly string[]): string => (names.length === 1 ? names[0]! : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

// How the kinds are made (src/findings-checklist.ts).
function ckHelp(open: boolean): HTMLElement {
  const help = el('details', 'ck-help');
  help.open = open;
  const summary = el('summary', '', 'How findings are grouped');
  summary.dataset.ck = 'help';
  help.append(
    summary,
    ckText('', 'Grouping uses the blocker and major findings of the reviews of the last 30 days that were fixed. It needs at least 10 of them to start, and a kind needs at least three findings from two tickets.'),
    ckText('', el('code', '', 'sf findings distill <workspace>'), ' groups a workspace now.'),
  );
  return help;
}

function ckEmpty(): HTMLElement {
  const link = el('a', 'linkish', 'Workspaces');
  link.href = '#settings/workspaces';
  link.dataset.ck = 'workspaces';
  return ckText('', 'There are no workspaces yet. Add one on ', link, '.');
}

// The cards with kinds first, then those of the workspaces that could not be read.
function ckReport(data: readonly WorkspaceKinds[], helpOpen: boolean): HTMLElement[] {
  if (data.length === 0) {
    return [ckEmpty()];
  }
  const none = data.filter((row) => row.state === 'none').map(({ workspace }) => workspace);
  return [
    ...data.flatMap((row) => (row.state === 'kinds' ? [ckFound(row)] : [])), ...data.filter((row) => row.state === 'unreadable').map(ckUnread),
    ...(none.length === 0 ? [] : [ckText('muted ck-none', `Nothing recurring yet in ${ckNames(none)}. It takes 10 fixed findings in 30 days.`)]),
    ckHelp(helpOpen),
  ];
}

function ckStatus(): HTMLElement[] {
  if (ck.error !== null && !ck.waiting) {
    const card = el('div', 'card2');
    const retry = button('btn', 'Retry', { ck: 'retry' });
    retry.addEventListener('click', () => void retryChecks());
    card.append(el('p', 'err-text fs13', `The recurring findings could not be read (${ck.error}).`), retry);
    return [card];
  }
  return ck.error !== null || ck.data === null ? [el('p', 'muted fs13', 'Loading recurring findings…')] : [];
}

// The redraw replaces the controls: what had the focus is found again by data-ck, without a scroll, and the
// heading takes the focus from a control that is gone. The explanation stays as the user left it.
function renderChecks(): void {
  if (ui.screen !== 'checks') {
    return;
  }
  const page = byId('checks-body');
  const active = document.activeElement;
  const focused = active !== null && page.contains(active) && hasDataset(active) ? active.dataset?.ck : undefined;
  const helpOpen = page.querySelector<HTMLDetailsElement>('.ck-help')?.open === true;
  page.replaceChildren(...ckStatus(), ...(ck.data === null ? [] : ckReport(ck.data, helpOpen)));
  if (focused === undefined) {
    return;
  }
  const same = page.querySelector<HTMLElement>(`[data-ck="${focused}"]`);
  if (same === null) {
    byId('checks-title').focus();
  } else {
    same.focus({ preventScroll: true });
  }
}

function initChecks(): void {
  byId('checks-back').addEventListener('click', openStats);
  byId('checks-refresh').addEventListener('click', () => void loadChecks());
}
