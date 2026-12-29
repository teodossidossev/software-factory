// checks.js, the page Checks of Settings: the recurring kinds of review finding of each workspace, with
// their numbers, their newest findings and whether a check without a model could find them. The view
// only reads.
'use strict';

// Read on demand, with the last answer in page memory. waiting: the last read has no answer yet. The
// error of the one before it stays meanwhile, because the menu's line needs it.
const ck: { data: WorkspaceKinds[] | null; error: string | null; waiting: boolean; load: number } = { data: null, error: null, waiting: false, load: 0 };

const CK_CHECK: Readonly<Record<KindCheck, string>> = {
  rule: 'A rule can check it.',
  code: 'It needs a check in code. Open an ordinary ticket for it.',
  review: 'Only a review can find it.',
};

// The menu's line changes with the answer even if the user left the page during the read.
async function loadChecks(): Promise<void> {
  ck.load += 1;
  const load = ck.load;
  ck.waiting = true;
  renderChecks();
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
  renderSettingsMenu();
  renderChecks();
}

// Retry goes while its read runs, and the heading has its focus. After another failure the new button
// gets it back, unless the user moved it or a later read took over.
async function retryChecks(): Promise<void> {
  const read = loadChecks();
  const load = ck.load;
  await read;
  if (load === ck.load && document.activeElement === byId('set-checks-title')) {
    byId('set-checks-body').querySelector<HTMLElement>('[data-ck="retry"]')?.focus();
  }
}

// Whether the last answer could read the kinds of none of its workspaces.
const checksUnread = (): boolean => ck.data !== null && ck.data.length > 0 && ck.data.every(({ state: read }) => read === 'unreadable');

// The menu's second line, null while no kinds could be read.
function checksLine(): string | null {
  if (ck.data === null || checksUnread()) {
    return null;
  }
  const kinds = ck.data.reduce((sum, { kinds: { length } }) => sum + length, 0);
  return kinds === 0 ? 'None yet' : counted(kinds, 'kind');
}

function ckText(className: string, ...parts: Array<string | HTMLElement>): HTMLElement {
  const line = el('p', className);
  line.append(...parts);
  return line;
}

// The sentence and the examples are a model's words: el writes them as text.
function ckKind({ sentence, check, findings, tickets, examples }: RecurringKind): HTMLElement {
  const item = el('li', 'ck-kind');
  const list = el('ul', 'ck-examples');
  list.append(...examples.map(({ ticket, problem }) => {
    const example = el('li');
    example.append(el('b', 'mono', ticket), ' ', el('span', '', problem));
    return example;
  }));
  item.append(el('h4', '', sentence), el('p', 'muted', `${counted(findings, 'finding')} in ${counted(tickets, 'ticket')}`), el('p', '', CK_CHECK[check]), list);
  return item;
}

function ckContent(row: WorkspaceKinds): HTMLElement[] {
  if (row.state !== 'kinds') {
    const distill = el('code', '', `sf findings distill ${row.workspace}`);
    return [row.state === 'unreadable' ? ckText('err-text', `The kinds of ${row.workspace} could not be read. `, distill, ' makes them again.')
      : ckText('muted', 'No recurring kinds yet. It takes 10 fixed findings of the last 30 days. ', distill, ' looks for them now.')];
  }
  const kinds = el('ul', 'ck-kinds');
  kinds.append(...row.kinds.map(ckKind));
  return [ckText('muted', `From ${counted(row.findings, 'fixed finding')} in ${counted(row.tickets, 'ticket')} of the last 30 days, grouped on ${glDay(row.date, true)}.`), kinds];
}

function ckSection(row: WorkspaceKinds): HTMLElement {
  const section = el('section', 'set-sec ck-sec');
  const title = el('h3');
  title.append(wsDot(row.workspace), row.workspace);
  section.append(title, ...ckContent(row));
  return section;
}

function ckEmpty(): HTMLElement {
  const link = el('a', 'linkish', 'Workspaces');
  link.href = '#settings/workspaces';
  link.dataset.ck = 'workspaces';
  return ckText('', 'There are no workspaces yet. Add one on ', link, '.');
}

function renderChecks(): void {
  if (!settingsShows('checks')) {
    return;
  }
  const parts: HTMLElement[] = [];
  if (ck.error !== null && !ck.waiting) {
    const card = el('div', 'card2');
    const retry = button('btn', 'Retry', { ck: 'retry' });
    retry.addEventListener('click', () => void retryChecks());
    card.append(el('p', 'err-text fs13', `The checks could not be read (${ck.error}).`), retry);
    parts.push(card);
  } else if (ck.error !== null || ck.data === null) {
    parts.push(el('p', 'muted fs13', 'Loading the checks…'));
  }
  if (ck.data !== null) {
    parts.push(...(ck.data.length === 0 ? [ckEmpty()] : ck.data.map(ckSection)));
  }
  // The redraw replaces the controls: what had the focus is found again by data-ck, and the heading
  // takes it from a Retry that is gone.
  const page = byId('set-checks-body');
  const active = document.activeElement;
  const focused = active !== null && page.contains(active) && hasDataset(active) ? active.dataset?.ck : undefined;
  page.replaceChildren(...parts);
  if (focused !== undefined) {
    (page.querySelector<HTMLElement>(`[data-ck="${focused}"]`) ?? byId('set-checks-title')).focus();
  }
}
