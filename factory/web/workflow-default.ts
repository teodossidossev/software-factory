// workflow-default.js, "Make default" in the rows of the page Workflows (workflows.ts): the question
// under a row with the read that it needs, the save, the way back, and what each of them says there.
'use strict';

// The question under one row. node stays the same while it is open, so that a change of its words
// leaves the focus and a screen reader where they are. sha256 is what a confirmation in the state
// 'ready' sends. fault is the first one of settings that do not pass their check.
interface WfdQuestion extends WorkflowPair {
  state: 'reading' | 'unread' | 'changed' | 'ready';
  sha256: string | null;
  fault: string;
  node: HTMLElement;
  confirm: HTMLButtonElement;
  says: HTMLElement;
  about: HTMLElement;
  again: HTMLButtonElement;
  reload: HTMLButtonElement;
  settings: HTMLAnchorElement;
}

// reads numbers the reads of the settings, so that a reply is dropped once its question is gone.
// writing: the row of the write whose answer is awaited. One write goes at a time in this tab.
// hold: a write that met other settings, or whose answer is unknown. No other write goes in any row
//   until a person had the list read again with the rows of that workspace. at is the row that says so.
// receipt: the last confirmed change, with what its Undo sends, or null after an Undo. No read of the
//   list takes an Undo away: when the settings changed since, its digest meets the conflict.
// problem: the server's refusal of the last write.
// seen: the page showed it, so it goes when the page is left. An Undo stays.
const wfd: {
  question: WfdQuestion | null;
  reads: number;
  writing: WorkflowPair | null;
  hold: { workspace: string; text: string; at: WorkflowPair } | null;
  receipt: (WorkflowPair & { undo: { extends: string; sha256: string } | null; seen: boolean }) | null;
  problem: (WorkflowPair & { text: string; settings: boolean; seen: boolean }) | null;
} = { question: null, reads: 0, writing: null, hold: null, receipt: null, problem: null };

const WFD_CONFLICT = 'The settings changed meanwhile. Reload the workflows and choose again.';
const WFD_UNKNOWN = 'The default may have changed. Reload the workflows before trying again.';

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

// The action of a row.
function wfdAction(workspace: string, row: WorkflowListRow): HTMLElement[] {
  if (row.problem !== null || row.default) {
    return [];
  }
  const node = wfdButton('btn small', 'Make default', `default ${workspace} ${row.id}`, () => wfdOpen(workspace, row));
  node.setAttribute('aria-label', `Make default: ${workflowName(row)} in ${workspace}`);
  return [wfdWaiting(node, wfdWaits())];
}

function wfdSettingsLink(workspace: string, key: string): HTMLAnchorElement {
  return wflLink('Workflow settings', `${wflSettings(workspace)}&view=yaml`, key);
}

// The question

function wfdOpen(workspace: string, row: WorkflowListRow): void {
  const place = { workspace, id: row.id };
  if (wfdWaits()) {
    return;
  }
  if (wfd.hold !== null) {
    wfd.hold.at = place;
    drawWorkflowList();
    return;
  }
  if (!wfdAt(wfd.question, place)) {
    wfd.problem = null;
    wfd.question = wfdQuestion(place, row);
    drawWorkflowList();
    void wfdRead(wfd.question);
  }
  wfd.question?.node.focus();
}

function wfdQuestion(place: WorkflowPair, row: WorkflowListRow): WfdQuestion {
  const { workspace, id } = place;
  const key = (what: string): string => `${what} ${workspace} ${id}`;
  const node = el('div', 'wfl-ask');
  const title = el('b', '', `Make ${workflowName(row)} the default of ${workspace}?`);
  title.id = 'wfd-title';
  node.setAttribute('role', 'group');
  node.setAttribute('aria-labelledby', title.id);
  node.setAttribute('tabindex', '-1');
  node.dataset.wfl = key('ask');
  const says = el('p', 'muted');
  says.setAttribute('role', 'status');
  const question: WfdQuestion = {
    ...place, state: 'reading', sha256: null, fault: '', node, says, about: el('p', 'nt-err'),
    confirm: wfdButton('btn primary small', 'Make default', key('confirm'), wfdConfirm),
    again: wfdButton('btn small', 'Try again', key('reread'), () => void wfdRead(question)),
    reload: wfdButton('btn small', 'Reload', key('reload'), wfdReload),
    settings: wfdSettingsLink(workspace, key('repair')),
  };
  const actions = el('div');
  actions.append(question.confirm, question.again, question.reload, question.settings, wfdButton('btn small', 'Cancel', key('cancel'), wfdCancel));
  node.append(title, el('p', '', 'New ticket opens with it chosen, and this workspace’s settings then apply to it. Tasks that name no workflow and have not started use it, after a new plan check where they need one. Running jobs keep their steps.'));
  if (row.follows_shared) {
    node.append(el('p', '', 'It follows the settings for all workspaces.'));
  }
  node.append(says, question.about, actions);
  return question;
}

const WFD_SAYS: Readonly<Record<WfdQuestion['state'], string>> = {
  reading: 'Reading workflow settings…',
  unread: 'Workflow settings could not be read.',
  changed: 'The default changed. Reload the workflows and choose again.',
  ready: '',
};

// Puts the state of the question into its node. A focused control that goes gives its focus to the question.
function wfdShow(question: WfdQuestion): void {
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
async function wfdRead(question: WfdQuestion): Promise<void> {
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

// Closes the question. Its row's action takes the focus.
function wfdCancel(): void {
  const { question } = wfd;
  if (question === null) {
    return;
  }
  wfdDrop();
  drawWorkflowList();
  wflFocus(`default ${question.workspace} ${question.id}`);
}

// Escape closes the question before it leaves the page. What lies over the page comes first.
function wfdEscape(): boolean {
  if (wfd.question === null || ui.screen !== 'workflows' || state.drawer !== null || state.ticketConfirm !== null || state.confirm !== null || !byId('toast').hidden) {
    return false;
  }
  wfdCancel();
  return true;
}

// The save and the way back

function wfdConfirm(): void {
  const { question } = wfd;
  if (question === null || question.state !== 'ready' || wfdWaits() || wfd.hold !== null) {
    return;
  }
  const { workspace, id, sha256 } = question;
  void wfdSend({ workspace, id }, { id, sha256 });
  wflFocus(`default ${workspace} ${id}`);
}

function wfdUndo(): void {
  const { receipt } = wfd;
  if (receipt === null || receipt.undo === null || wfd.writing !== null) {
    return;
  }
  const { workspace, id, undo } = receipt;
  wfd.receipt = null;
  void wfdSend({ workspace, id }, undo);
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

// The write goes on when the page is left, and its answer is kept for the next visit.
async function wfdSend(at: WorkflowPair, choice: { id: string; sha256: string | null } | { extends: string; sha256: string }): Promise<void> {
  const { workspace } = at;
  const undo = 'extends' in choice;
  wfdDrop();
  wfd.problem = null;
  wfd.writing = at;
  drawWorkflowList();
  let confirmed = false;
  try {
    const saved = wfdSaved(await edAnswer(post(`${overlayPath(workspace)}/default`, choice)), undo ? choice.extends : choice.id);
    wfd.receipt = { workspace, id: saved.id, undo: undo ? null : { extends: saved.previous_extends, sha256: saved.sha256 }, seen: false };
    confirmed = true;
    edWrote(workspace);
  } catch (error) {
    if (!(error instanceof ActionError)) {
      wfdHold(at, WFD_UNKNOWN);
      edWrote(workspace);
    } else if (error.code === 'overlay_changed') {
      wfdHold(at, WFD_CONFLICT);
    } else {
      wfd.problem = { ...at, text: error.message, settings: error.code.startsWith('overlay_'), seen: false };
    }
  }
  wfd.writing = null;
  // Workflow settings that were opened during the write read again what it changed.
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
  if (row === undefined || row.default || row.problem !== null || (wfl.filter !== '' && wfl.filter !== question.workspace)) {
    wfdDrop();
  }
}

// A read of the list ended. asked: a person asked for it, after the hold began. Only its rows for the
// workspace of the hold end it. A list without that workspace says nothing about its default.
function wfdListRead(asked: boolean): void {
  if (wfd.hold !== null && asked && wfdRows(wfd.hold.workspace) !== null) {
    wfd.hold = null;
  }
}

// The page is left.
function wfdLeave(): void {
  wfdDrop();
  if (wfd.problem?.seen === true) {
    wfd.problem = null;
  }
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

// The question and the notes of the places that are meant.
function wfdUnder(meant: (place: WorkflowPair) => boolean): HTMLElement[] {
  const { question, writing, hold, problem, receipt } = wfd;
  const items: HTMLElement[] = [];
  if (question !== null && meant(question)) {
    const item = el('li', 'wfl-under');
    item.append(question.node);
    items.push(item);
  }
  if (writing !== null && meant(writing)) {
    items.push(wfdNote('muted', 'status', 'Saving default workflow…'));
  }
  if (hold !== null && meant(hold.at)) {
    items.push(wfdNote('err-text', 'alert', hold.text, wfdWaiting(wfdButton('btn small', 'Reload', `reload ${hold.at.workspace} ${hold.at.id}`, wfdReload), wfl.kept)));
  }
  if (problem !== null && meant(problem)) {
    problem.seen = true;
    items.push(wfdNote('err-text', 'alert', problem.text, ...(problem.settings ? [wfdSettingsLink(problem.workspace, `repair ${problem.workspace} ${problem.id}`)] : [])));
  }
  if (receipt !== null && meant(receipt)) {
    const { workspace, id, undo } = receipt;
    receipt.seen = true;
    items.push(wfdNote('', 'status', `${workflowName(receipt)} is now the default of ${workspace}.`,
      ...(undo === null ? [] : [wfdWaiting(wfdButton('btn small', 'Undo', `undo ${workspace} ${id}`, wfdUndo), writing !== null)])));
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
