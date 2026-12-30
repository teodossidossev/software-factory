// workflow-default.js, the menu More in the rows of the page Workflows (workflows.ts), and two of its
// actions, "Make default" and "Delete": the question under a row, with the read that a new default needs
// and the waiting Tasks that the change concerns, the write, the way back, and what each of them says there.
'use strict';

// The question under one row, of either action. action names the button that opened it. node stays the
// same while the question is open, so that a change of its words leaves the focus and a screen reader
// where they are.
interface WfdAsked extends WorkflowPair {
  node: HTMLElement;
  confirm: HTMLButtonElement;
}
// sha256 is what a confirmation in the state 'ready' sends. fault is the first one of settings that do
// not pass their check.
interface WfdDefaultQuestion extends WfdAsked {
  action: 'default';
  state: 'reading' | 'unread' | 'changed' | 'ready';
  sha256: string | null;
  fault: string;
  says: HTMLElement;
  about: HTMLElement;
  again: HTMLButtonElement;
  reload: HTMLButtonElement;
  settings: HTMLAnchorElement;
}
// It reads nothing: the server looks at the file and at the default when the write comes.
interface WfdDeleteQuestion extends WfdAsked { action: 'delete' }
type WfdQuestion = WfdDefaultQuestion | WfdDeleteQuestion;

// One write. 'default' goes from a row by its ID, or from an Undo with the former value of extends.
// 'restore' is the Undo of 'delete', over the digest of the deleted file.
type WfdWrite = WorkflowPair & (
  | { kind: 'default'; sends: { id: string; sha256: string | null } | { extends: string; sha256: string } }
  | { kind: 'delete' }
  | { kind: 'restore'; sha256: string }
);
type WfdReceipt = WorkflowPair & { text: string; undo: WfdWrite | null };

// reads numbers the reads of the settings, so that a reply is dropped once its question is gone.
// writing: the write whose answer is awaited. One write goes at a time in this tab.
// hold: a write that met other settings or another file, or whose answer is unknown. No other write goes
//   in any row until a person had the list read again with the rows of that workspace. at is the row that
//   says so.
// receipt: the last confirmed change, with what its Undo sends, or null after an Undo. No read of the
//   list takes an Undo away: when the settings or the file changed since, its digest meets the conflict.
// problems: the server's refusals. One that was seen goes with the next question or write. One that came
//   while the page or its workspace was not shown waits for that place, whatever is done elsewhere.
//   settings: whether the way on is in the settings of the workspace, 'unread' when their default cannot
//   be told.
// seen: the page showed it, so it goes when the page is left. An Undo stays.
// more: the row whose menu is open. It stays open over a redraw while its row has one.
const wfd: {
  question: WfdQuestion | null;
  reads: number;
  writing: WfdWrite | null;
  hold: { workspace: string; text: string; at: WorkflowPair } | null;
  receipt: (WfdReceipt & { seen: boolean }) | null;
  problems: Array<WorkflowPair & { text: string; settings: boolean | 'unread'; seen: boolean }>;
  more: WorkflowPair | null;
} = { question: null, reads: 0, writing: null, hold: null, receipt: null, problems: [], more: null };

const WFD_CONFLICT = 'The settings changed meanwhile. Reload the workflows and choose again.';
const WFD_UNKNOWN = 'The default may have changed. Reload the workflows before trying again.';
const WFD_FILE_CONFLICT = 'The workflow changed meanwhile. Reload the workflows and choose again.';
const WFD_FILE_UNKNOWN = 'The workflow may have changed. Reload the workflows before trying again.';
// How many of the waiting Tasks a question names.
const WFD_TASKS_SHOWN = 5;

// What a reply says is taken only as it is: a value of another type is not turned into text.
const wfdIsDigest = (value: unknown): value is string => typeof value === 'string' && WFE_DIGEST.test(value);
const wfdIsBase = (value: unknown): value is string => typeof value === 'string' && WFS_ID.test(value);
// The settings for all workspaces are a value of extends and no workflow.
const wfdIsId = (value: unknown): value is string => wfdIsBase(value) && value !== 'shared';

const wfdAt = (place: WorkflowPair | null, { workspace, id }: WorkflowPair): boolean => place !== null && place.workspace === workspace && place.id === id;
// While a write or a new read of the list is under way, the rows can be out of date.
const wfdWaits = (): boolean => wfd.writing !== null || wfl.kept;

function wfdButton(className: string, text: string, key: string, act: () => void): HTMLButtonElement {
  const node = button(className, text, { wfl: key });
  node.addEventListener('click', act);
  return node;
}

// A button that waits keeps its focus and does nothing.
function wfdWaiting(node: HTMLButtonElement, waits: boolean): HTMLButtonElement {
  setAttr(node, 'aria-disabled', waits ? 'true' : null);
  return node;
}

// Which rows have each action. A workflow that starts from the default cannot be it. A file of the
// workspace can be deleted whatever its fault is.
const WFD_OFFERS: Readonly<Record<WfdQuestion['action'], (row: WorkflowListRow) => boolean>> = {
  default: (row) => row.problem === null && !row.default && !row.follows_default,
  delete: (row) => row.source === 'own' && !row.default,
};

// The button of an action in a row that has it.
function wfdAction(action: WfdQuestion['action'], workspace: string, row: WorkflowListRow): HTMLElement[] {
  if (!WFD_OFFERS[action](row)) {
    return [];
  }
  const node = wfdButton('btn small', action === 'default' ? 'Make default' : 'Delete', `${action} ${workspace} ${row.id}`, () => wfdOpen(action, workspace, row));
  node.setAttribute('aria-label', action === 'default' ? `Make default: ${workflowName(row)} in ${workspace}` : `Delete ${workflowName(row)} from ${workspace}`);
  return [wfdWaiting(node, wfdWaits())];
}

// The way to the YAML of settings that need a repair. id is their default, undefined while it cannot be told.
function wfdSettingsLink(workspace: string, id: string | undefined, key: string): HTMLAnchorElement {
  return wflLink(wfSettingsName(workspace, id), `${wflSettings(workspace)}&view=yaml`, key);
}

// The menu More

// The menu of a row, which a redraw replaces, and its button. Undefined when the row is gone or has none.
type WfdMore = { toggle: HTMLElement; menu: HTMLElement };
function wfdMoreOf({ workspace, id }: WorkflowPair): WfdMore | undefined {
  const toggle = [...byId('workflows-list').querySelectorAll<HTMLElement>('.wfl-more > button')].find((node) => node.dataset.wfl === `more ${workspace} ${id}`);
  return toggle === undefined ? undefined : { toggle, menu: toggle.parentElement!.querySelector<HTMLElement>('[role="menu"]')! };
}
const wfdMoreItems = ({ menu }: WfdMore): HTMLElement[] => [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')];
function wfdMoreShow({ toggle, menu }: WfdMore, open: boolean): void {
  toggle.setAttribute('aria-expanded', String(open));
  menu.hidden = !open;
}

// These actions of a row in a menu under its button.
function wfdMore(place: WorkflowPair, actions: readonly HTMLElement[]): HTMLElement {
  const { workspace, id } = place;
  const name = `More for ${workflowName(place)} in ${workspace}`;
  const wrap = el('span', 'wfl-more');
  const toggle = wfdButton('btn small', 'More', `more ${workspace} ${id}`, () => void (wfdAt(wfd.more, place) ? wfdMoreClose(true) : wfdMoreOpen(place)));
  toggle.setAttribute('aria-haspopup', 'menu');
  toggle.setAttribute('aria-label', name);
  const menu = el('span', 'navmenu');
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', name);
  for (const action of actions) {
    action.className = '';
    action.setAttribute('role', 'menuitem');
    action.setAttribute('tabindex', '-1');
    menu.append(action);
  }
  wrap.append(toggle, menu);
  wfdMoreShow({ toggle, menu }, wfdAt(wfd.more, place));
  wrap.addEventListener('keydown', (event) => wfdMoreKey(event, place));
  return wrap;
}

function wfdMoreOpen(place: WorkflowPair, last = false): void {
  wfdMoreClose(false);
  const more = wfdMoreOf(place);
  if (more !== undefined) {
    wfd.more = place;
    wfdMoreShow(more, true);
    wfdMoreItems(more).at(last ? -1 : 0)?.focus();
  }
}

// Returns whether a menu was open. With focus its button takes the focus.
function wfdMoreClose(focus: boolean): boolean {
  const more = wfd.more === null ? undefined : wfdMoreOf(wfd.more);
  wfd.more = null;
  if (more === undefined) {
    return false;
  }
  if (focus) {
    more.toggle.focus();
  }
  wfdMoreShow(more, false);
  return true;
}

// The keys are those of the menu in the bar. Escape is with the page's other keys (wfdEscape).
function wfdMoreKey(event: KeyboardEvent, place: WorkflowPair): void {
  const { key } = event;
  const more = wfdMoreOf(place);
  if (more === undefined || event.altKey || event.ctrlKey || event.metaKey) {
    return;
  }
  const items = wfdMoreItems(more);
  const at = items.findIndex((item) => item === document.activeElement);
  if (!wfdAt(wfd.more, place)) {
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      event.preventDefault();
      wfdMoreOpen(place, key === 'ArrowUp');
    }
  } else if (key === 'Tab') {
    // From the button the browser's own step goes on.
    wfdMoreClose(true);
  } else if (key === ' ' && at >= 0) {
    event.preventDefault();
    items[at]!.click();
  } else {
    const to = menuStep(key, at);
    if (to !== null) {
      event.preventDefault();
      items.at(to % items.length)?.focus();
    }
  }
}

document.addEventListener('click', (event) => {
  if (wfd.more !== null && closestOf(event.target, '.wfl-more') === null) {
    wfdMoreClose(false);
  }
});

// The question

function wfdOpen(action: WfdQuestion['action'], workspace: string, row: WorkflowListRow): void {
  const place = { workspace, id: row.id };
  if (wfdWaits()) {
    return;
  }
  wfdMoreClose(true);
  if (wfd.hold !== null) {
    wfd.hold.at = place;
    drawWorkflowList();
    return;
  }
  if (wfd.question?.action !== action || !wfdAt(wfd.question, place)) {
    // The read of a question that this one takes over is dropped with it.
    wfdDrop();
    wfdForget();
    const question = action === 'default' ? wfdDefaultQuestion(place, row) : wfdDeleteQuestion(place);
    wfd.question = question;
    drawWorkflowList();
    if (question.action === 'default') {
      void wfdRead(question);
    }
  }
  wfd.question?.node.focus();
}

// The node of a question, with its title.
function wfdAsk({ workspace, id }: WorkflowPair, words: string): HTMLElement {
  const node = el('div', 'wfl-ask');
  const title = el('b', '', words);
  title.id = 'wfd-title';
  node.setAttribute('role', 'group');
  node.setAttribute('aria-labelledby', title.id);
  node.setAttribute('tabindex', '-1');
  node.dataset.wfl = `ask ${workspace} ${id}`;
  node.append(title);
  return node;
}

// The waiting Tasks of a workspace that name one of these workflows, or none for null, as the page knows
// them. Drafts, Tasks with a job and Tasks whose workflow is unknown are left out.
const wfdTasks = (workspace: string, workflows: ReadonlyArray<string | null>): TicketRow[] =>
  (state.tickets ?? []).filter((row) => row.workspace === workspace && row.draft === false && row.workflow !== undefined && workflows.includes(row.workflow) && lastJobState(row) === null);

// Their list, or nothing without one.
function wfdTaskList(tasks: readonly TicketRow[]): HTMLElement[] {
  if (tasks.length === 0) {
    return [];
  }
  const list = el('ul', 'wfl-tasks');
  list.setAttribute('aria-label', 'Waiting Tasks');
  list.append(...tasks.slice(0, WFD_TASKS_SHOWN).map(({ ticket, title }) => el('li', '', `${ticket}: ${title}`)));
  if (tasks.length > WFD_TASKS_SHOWN) {
    list.append(el('li', 'muted', `and ${tasks.length - WFD_TASKS_SHOWN} more`));
  }
  return [list];
}

function wfdDeleteQuestion(place: WorkflowPair): WfdDeleteQuestion {
  const { workspace, id } = place;
  const node = wfdAsk(place, `Delete ${workflowName(place)}?`);
  const confirm = wfdButton('btn danger small', 'Delete', `confirm ${workspace} ${id}`, wfdConfirm);
  const tasks = wfdTaskList(wfdTasks(workspace, [id]));
  const actions = el('div');
  actions.append(confirm, wfdButton('btn small', 'Keep it', `cancel ${workspace} ${id}`, wfdCancel));
  node.append(el('p', '', `Running jobs keep their steps. The file stays in the settings folder as ${id}.yaml.deleted until you delete a workflow of that name again.`),
    ...(tasks.length === 0 ? [] : [el('p', '', 'These Tasks cannot start until they name another workflow:'), ...tasks]), actions);
  return { ...place, action: 'delete', node, confirm };
}

function wfdDefaultQuestion(place: WorkflowPair, row: WorkflowListRow): WfdDefaultQuestion {
  const { workspace, id } = place;
  const key = (what: string): string => `${what} ${workspace} ${id}`;
  const node = wfdAsk(place, `Make ${workflowName(row)} the default of ${workspace}?`);
  const says = el('p', 'muted');
  says.setAttribute('role', 'status');
  const question: WfdDefaultQuestion = {
    ...place, action: 'default', state: 'reading', sha256: null, fault: '', node, says, about: el('p', 'nt-err'),
    confirm: wfdButton('btn primary small', 'Make default', key('confirm'), wfdConfirm),
    again: wfdButton('btn small', 'Try again', key('reread'), () => void wfdRead(question)),
    reload: wfdButton('btn small', 'Reload', key('reload'), wfdReload),
    // It shows only for settings that do not pass their check, which name no default.
    settings: wfdSettingsLink(workspace, undefined, key('repair')),
  };
  const actions = el('div');
  actions.append(question.confirm, question.again, question.reload, question.settings, wfdButton('btn small', 'Cancel', key('cancel'), wfdCancel));
  // A workflow that starts from the default changes with it, and so do the Tasks that name one.
  const following = wfdTasks(workspace, (wfdRows(workspace) ?? []).filter((each) => each.follows_default).map((each) => each.id));
  node.append(el('p', '', `New ticket opens with it chosen, and this workspace’s settings then apply to it. Tasks that name no workflow and have not started use it, after a new plan check where they need one. Running jobs keep their steps.${following.length === 0 ? '' : ' Tasks on a workflow that starts from the default change with it.'}`),
    ...wfdTaskList([...wfdTasks(workspace, [null]), ...following]));
  if (row.follows_shared) {
    node.append(el('p', '', 'It follows the settings for all workspaces.'));
  }
  node.append(says, question.about, actions);
  return question;
}

const WFD_SAYS: Readonly<Record<WfdDefaultQuestion['state'], string>> = {
  reading: 'Reading workflow settings…',
  unread: 'Workflow settings could not be read.',
  changed: 'The default changed. Reload the workflows and choose again.',
  ready: '',
};

// Puts the state of the question into its node. A focused control that goes gives its focus to the question.
function wfdShow(question: WfdDefaultQuestion): void {
  const { state: now, fault, node, says, about } = question;
  const active = document.activeElement;
  setText(says, WFD_SAYS[now]);
  says.className = now === 'reading' ? 'muted' : 'err-text';
  setText(about, fault);
  about.hidden = fault === '';
  question.confirm.disabled = now !== 'ready';
  question.again.hidden = now !== 'unread' || fault !== '';
  question.reload.hidden = now !== 'changed';
  question.settings.hidden = fault === '';
  if ([question.confirm, question.again, question.reload, question.settings].some((control) => control === active && (control.hidden || (isTag(control, 'button') && control.disabled)))) {
    node.focus({ preventScroll: true });
  }
}

// Reads the saved settings: their digest, and the default that they name, which has to be the one of
// the list. Settings that do not pass their check name none, so nothing can be confirmed over them.
async function wfdRead(question: WfdDefaultQuestion): Promise<void> {
  const { workspace } = question;
  wfd.reads += 1;
  const read = wfd.reads;
  question.state = 'reading';
  question.fault = '';
  wfdShow(question);
  let found: WorkflowOverlaySource | null = null;
  let named: string | null = null;
  try {
    found = wfSource(await edAnswer(getText(overlayPath(workspace))), workspace);
    if (found.content === null ? found.sha256 !== null : typeof found.content !== 'string' || !wfdIsDigest(found.sha256)) {
      found = null;
    } else if (found.check?.valid === true) {
      named = wfdNamed(found.check.projection, workspace);
    }
  } catch { // No answer, or one that is no settings file: the question says so and offers another read.
    found = null;
  }
  if (read !== wfd.reads || wfd.question !== question) {
    return;
  }
  const check = found?.check ?? null;
  if (found === null || check === null) {
    question.state = 'unread';
  } else if (!check.valid) {
    question.state = 'unread';
    question.fault = wfdFault(check.diagnostic);
  } else {
    question.state = named === wfdListed(workspace) ? 'ready' : 'changed';
    question.sha256 = found.sha256;
  }
  wfdShow(question);
}

// The ID of the default that these settings name: the one of the workspace's own file, else the
// template's. Throws when it is none.
function wfdNamed(projection: unknown, workspace: string): string {
  const file = fieldOf(projection, 'own_file');
  const id = typeof file === 'string' ? yamlOwnId(file) : fieldOf(projection, 'template_id');
  if (!wfdIsId(id) || (file !== undefined && file !== `workflows/${workspace}/${id}.yaml`)) {
    throw new Error('the settings name no default');
  }
  return id;
}

function wfdFault({ message, line, column }: WorkflowOverlayDiagnostic): string {
  return line === undefined ? message : `Line ${line}${column === undefined ? '' : `, column ${column}`}: ${message}`;
}

const wfdRows = (workspace: string): WorkflowListRow[] | null => (typeof wfl.data !== 'object' ? null : wfl.data.workspaces.find((each) => each.workspace === workspace)?.rows ?? null);
const wfdListed = (workspace: string): string | undefined => wfdRows(workspace)?.find((row) => row.default)?.id;

function wfdDrop(): void {
  wfd.question = null;
  wfd.reads += 1;
}

// Drops the refusals that were seen.
function wfdForget(): void {
  wfd.problems = wfd.problems.filter(({ seen }) => !seen);
}

// Closes the question. What opened it takes the focus: the row's action, or More where that is in the menu.
function wfdCancel(): void {
  const { question } = wfd;
  if (question === null) {
    return;
  }
  wfdDrop();
  drawWorkflowList();
  wflFocus(`${question.action} ${question.workspace} ${question.id}`);
}

// Escape closes the menu, then the question, before it leaves the page. What lies over the page comes
// before the question.
function wfdEscape(): boolean {
  if (wfdMoreClose(true)) {
    return true;
  }
  if (wfd.question === null || ui.screen !== 'workflows' || state.drawer !== null || state.ticketConfirm !== null || state.confirm !== null || !byId('toast').hidden) {
    return false;
  }
  wfdCancel();
  return true;
}

// The write and the way back

function wfdConfirm(): void {
  const { question } = wfd;
  if (question === null || (question.action === 'default' && question.state !== 'ready') || wfdWaits() || wfd.hold !== null) {
    return;
  }
  const { workspace, id, action } = question;
  void wfdSend(question.action === 'default' ? { workspace, id, kind: 'default', sends: { id, sha256: question.sha256 } } : { workspace, id, kind: 'delete' });
  wflFocus(`${action} ${workspace} ${id}`);
}

function wfdUndo(): void {
  const { receipt } = wfd;
  if (receipt === null || receipt.undo === null || wfd.writing !== null) {
    return;
  }
  wfd.receipt = null;
  void wfdSend(receipt.undo);
}

// asked: what the write named. The shared settings can lead to another workflow than the list last had,
// so with 'shared' any ID of a workflow is taken.
function wfdSaved(answer: unknown, asked: string): WorkflowDefaultSaved {
  const [id, sha256, previous] = ['id', 'sha256', 'previous_extends'].map((name) => fieldOf(answer, name));
  if (!wfdIsId(id) || (asked !== 'shared' && id !== asked) || !wfdIsDigest(sha256) || !wfdIsBase(previous)) {
    throw new Error('it is not one to a change of the default');
  }
  return { id, sha256, previous_extends: previous };
}

function wfdMoved(answer: unknown, asked: string): WorkflowFileMoved {
  const [id, sha256] = ['id', 'sha256'].map((name) => fieldOf(answer, name));
  if (id !== asked || !wfdIsDigest(sha256)) {
    throw new Error('it is not one to a deletion or its Undo');
  }
  return { id: asked, sha256 };
}

// Sends the write and gives what its confirmation says, with the write of its Undo.
async function wfdAnswer(write: WfdWrite): Promise<WfdReceipt> {
  const { workspace, id } = write;
  const sent = (path: string, body: object): Promise<unknown> => edAnswer(post(path, body));
  if (write.kind === 'default') {
    const { sends } = write;
    const undo = 'extends' in sends;
    const saved = wfdSaved(await sent(`${overlayPath(workspace)}/default`, sends), undo ? sends.extends : sends.id);
    const place = { workspace, id: saved.id };
    return { ...place, text: `${workflowName(place)} is now the default of ${workspace}.`, undo: undo ? null : { ...place, kind: 'default', sends: { extends: saved.previous_extends, sha256: saved.sha256 } } };
  }
  if (write.kind === 'restore') {
    wfdMoved(await sent(`${wfePath(workspace)}/restore`, { id, sha256: write.sha256 }), id);
    return { workspace, id, text: `${workflowName(write)} is back.`, undo: null };
  }
  const { sha256 } = wfdMoved(await sent(`${wfePath(workspace)}/delete`, { id }), id);
  return { workspace, id, text: `${workflowName(write)} is deleted.`, undo: { workspace, id, kind: 'restore', sha256 } };
}

// The write goes on when the page is left, and its answer is kept for the next visit.
async function wfdSend(write: WfdWrite): Promise<void> {
  const { workspace, id } = write;
  const at = { workspace, id };
  const settings = write.kind === 'default';
  // What the page of the settings has to check again after a change that is certain or possible.
  const wrote = settings ? edWrote : edOwnWrote;
  wfdDrop();
  wfdForget();
  wfd.writing = write;
  drawWorkflowList();
  let confirmed = false;
  try {
    wfd.receipt = { ...await wfdAnswer(write), seen: false };
    confirmed = true;
    wrote(workspace);
  } catch (error) {
    if (!(error instanceof ActionError)) {
      wfdHold(at, settings ? WFD_UNKNOWN : WFD_FILE_UNKNOWN);
      wrote(workspace);
    } else if (error.code === (settings ? 'overlay_changed' : 'workflow_file_conflict')) {
      wfdHold(at, settings ? WFD_CONFLICT : WFD_FILE_CONFLICT);
    } else {
      wfd.problems.push({ ...at, text: error.message, settings: error.code === 'workflow_default_unknown' ? 'unread' : error.code.startsWith('overlay_'), seen: false });
    }
  }
  wfd.writing = null;
  // Settings that were opened during the write read again what it changed.
  void edFollow();
  if (ui.screen !== 'workflows') {
    return;
  }
  if (confirmed) {
    void readWorkflowList({ keep: true });
  } else {
    drawWorkflowList();
  }
}

function wfdHold(at: WorkflowPair, text: string): void {
  wfd.hold = { workspace: at.workspace, text, at };
  wfd.receipt = null;
  // A read that a person asked for before this answer shows nothing about it.
  wfl.asked = false;
}

function wfdReload(): void {
  if (wfl.kept) {
    return;
  }
  wfdCancel();
  void readWorkflowList({ keep: true, asked: true });
}

// Before every redraw: the question goes with its row, and when the row has no such action any more.
function wfdFollow(): void {
  const { question } = wfd;
  if (question === null) {
    return;
  }
  const row = wfdRows(question.workspace)?.find(({ id }) => id === question.id);
  if (row === undefined || !WFD_OFFERS[question.action](row) || (wfl.filter !== '' && wfl.filter !== question.workspace)) {
    wfdDrop();
  }
}

// A read of the list ended. asked: a person asked for it, after the hold began. Only its rows for the
// workspace of the hold end it. A list without that workspace says nothing about its workflows.
function wfdListRead(asked: boolean): void {
  if (wfd.hold !== null && asked && wfdRows(wfd.hold.workspace) !== null) {
    wfd.hold = null;
  }
}

// The page is left.
function wfdLeave(): void {
  wfdMoreClose(false);
  wfdDrop();
  wfdForget();
  if (wfd.receipt?.seen === true && wfd.receipt.undo === null) {
    wfd.receipt = null;
  }
}

// What stands under the rows

function wfdNote(className: string, role: 'status' | 'alert', text: string, ...actions: HTMLElement[]): HTMLElement {
  const item = el('li', 'wfl-note');
  const words = el('span', className, text);
  words.setAttribute('role', role);
  item.append(words, ...actions);
  return item;
}

const wfdWriting = (write: WfdWrite): string =>
  (write.kind === 'default' ? 'Saving default workflow…' : `${write.kind === 'delete' ? 'Deleting' : 'Restoring'} ${workflowName(write)}…`);

// The question and the notes of the places that are meant.
function wfdUnder(meant: (place: WorkflowPair) => boolean): HTMLElement[] {
  const { question, writing, hold, problems, receipt } = wfd;
  const items: HTMLElement[] = [];
  if (question !== null && meant(question)) {
    const item = el('li', 'wfl-under');
    item.append(question.node);
    items.push(item);
  }
  if (writing !== null && meant(writing)) {
    items.push(wfdNote('muted', 'status', wfdWriting(writing)));
  }
  if (hold !== null && meant(hold.at)) {
    items.push(wfdNote('err-text', 'alert', hold.text, wfdWaiting(wfdButton('btn small', 'Reload', `reload ${hold.at.workspace} ${hold.at.id}`, wfdReload), wfl.kept)));
  }
  for (const problem of problems.filter(meant)) {
    problem.seen = true;
    const { workspace, id, settings } = problem;
    items.push(wfdNote('err-text', 'alert', problem.text, ...(settings === false ? [] : [wfdSettingsLink(workspace, settings === 'unread' ? undefined : wfdListed(workspace), `repair ${workspace} ${id}`)])));
  }
  if (receipt !== null && meant(receipt)) {
    const { workspace, id, text, undo } = receipt;
    receipt.seen = true;
    items.push(wfdNote('', 'status', text, ...(undo === null ? [] : [wfdWaiting(wfdButton('btn small', 'Undo', `undo ${workspace} ${id}`, wfdUndo), writing !== null)])));
  }
  return items;
}

// The same for places without a row on the page, in a list of their own.
function wfdLoose(meant: (place: WorkflowPair) => boolean): HTMLElement[] {
  const items = wfdUnder(meant);
  if (items.length === 0) {
    return [];
  }
  const list = el('ul', 'wfl-rows');
  list.append(...items);
  return [list];
}
