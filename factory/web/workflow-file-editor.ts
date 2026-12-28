// workflow-file-editor.js, the editor of a workspace's own workflow file at
// #workflows?ws=<workspace>&id=<id>&mode=edit, a mode of the page of one workflow (workflow-file.ts):
// the saved text in the textarea of Workflow settings, with Check and Save, also of a file that fails
// its checks. A draft that a read could not replace without a loss stays when the page is left.
'use strict';

interface WfeDraft {
  workspace: string;
  id: string;
  // The label that a diagnostic of this file has.
  file: string;
  description: string;
  // The byte order mark that the file begins with, or nothing. It is kept out of the textarea, where a
  // person could type before it, and sent with the text.
  mark: string;
  // The last text that was read or confirmed, and the digest of its file.
  saved: string;
  sha256: string;
  text: string;
  edits: number;
  // The Check under way. A new object for each, so that a reply knows whether it is still waited for.
  checking: object | null;
  saving: boolean;
  conflict: boolean;
  // Write unconfirmed. Reload first.
  uncertain: boolean;
  // What the conflict or the unconfirmed Save says. It stays beside the note of a later Check.
  lost: string;
  note: { level: 'we-ok' | 'err-text'; text: string } | null;
  // The fault that the last Check found in this file.
  fault: WorkflowFileDiagnostic | null;
}

// view: 'text' shows the draft of the page's workflow. from: the address of the page whose link opened
// the editor. back: the address of the editor that was left, while the page after it may still give
// its link the focus.
const wfe: YamlPlace & EdArm & { drafts: Map<string, WfeDraft>; view: 'reading' | 'failed' | 'text' | { description: string; problem: string }; from: string | null; back: string | null } = {
  area: null, layer: null, at: 0, drawn: null, armed: false, armTimer: null, drafts: new Map(), view: 'reading', from: null, back: null,
};

const WFE_EFFECT = 'Running jobs keep the workflow they started with. Plan checks for Tasks that use this workflow become stale when the saved text changes.';
const WFE_DIGEST = /^[0-9a-f]{64}$/;
const WFE_BOM = String.fromCharCode(0xfeff);

const wfeKey = ({ workspace, id }: { workspace: string; id: string }): string => `${workspace}/${id}`;
const wfeHash = (workspace: string, id: string): string => `workflows?${new URLSearchParams({ ws: workspace, id, mode: 'edit' }).toString()}`;
const wfePath = (workspace: string): string => `api/workspaces/${encodeURIComponent(workspace)}/workflow-file`;
const wfeOpened = (): boolean => ui.screen === 'workflow-file' && wff.edit;
const wfeDraft = (): WfeDraft | undefined => (wfeOpened() && wfe.view === 'text' ? wfe.drafts.get(wfeKey(wff)) : undefined);
// A Save under way counts too: its text is not the saved one yet.
const wfeHeld = (draft: WfeDraft): boolean => draft.text !== draft.saved || edLost(draft);
const wfeBusy = (draft: WfeDraft): boolean => draft.checking !== null || draft.saving;
const wfeCanSave = (draft: WfeDraft): boolean => draft.text !== draft.saved && !wfeBusy(draft) && !edLost(draft);
const wfeUnsaved = (): boolean => [...wfe.drafts.values()].some(wfeHeld);

// The way in. The entry of the history keeps the address of the page with the link, so that Back leads
// there also after a reload. leave runs before that address is read.
function wfeLink(className: string, text: string, leave: () => void = () => undefined): HTMLAnchorElement {
  const link = el('a', className, text);
  link.addEventListener('click', (event) => {
    if (event.defaultPrevented || browserClick(event)) {
      return;
    }
    event.preventDefault();
    leave();
    history.pushState({ ...navMark(), sfFrom: shownHash }, '', link.getAttribute('href') ?? '');
    route();
  });
  return link;
}
const wfeAim = (link: HTMLAnchorElement, workspace: string, id: string): void => link.setAttribute('href', `#${wfeHash(workspace, id)}`);

// Once the page that opened the editor has settled, its link takes the focus that is still on the
// first crumb.
function wfeReturned(): void {
  if (wfe.back === null) {
    return;
  }
  const page = byId(ui.screen === 'workflow' ? 'workflow' : 'workflow-file');
  const link = [...page.querySelectorAll<HTMLAnchorElement>('a')].find((node) => node.getAttribute('href') === wfe.back && !node.hidden);
  if (link === undefined) {
    return;
  }
  wfe.back = null;
  if (document.activeElement === page.querySelector('.crumbs .back')) {
    link.focus({ preventScroll: true });
  }
}

// A draft that would be lost is shown as it is. Any other one is read again.
function wfeOpen(): void {
  const from = fieldOf(history.state, 'sfFrom');
  wfe.from = typeof from === 'string' ? from : null;
  const draft = wfe.drafts.get(wfeKey(wff));
  if (draft === undefined || !wfeHeld(draft)) {
    void wfeRead();
    return;
  }
  wfe.view = 'text';
  wfeDraw();
}

// edited: the editor is what is left. The reply of a Check is dropped; that of a Save belongs to its
// draft, which stays locked until it comes.
function wfeLeave(edited: boolean): void {
  wfe.back = edited && wfe.from !== null ? `#${wfeHash(wff.workspace, wff.id)}` : null;
  const draft = wfe.drafts.get(wfeKey(wff));
  if (!edited || draft === undefined) {
    return;
  }
  draft.checking = null;
  edArmIn(wfe, false, wfeFill);
  wfe.area = null;
  wfe.layer = null;
  if (!wfeHeld(draft)) {
    wfe.drafts.delete(wfeKey(draft));
  }
}

function wfeBack(): void {
  if (wfe.from === null) {
    openWorkflows();
    return;
  }
  history.pushState(navMark(), '', wfe.from);
  route();
}

// A short message goes before the page does. A drawer and a question have the key for themselves.
function wfeEscape(): boolean {
  if (!wfeOpened() || state.drawer !== null || state.ticketConfirm !== null || state.confirm !== null) {
    return false;
  }
  if (byId('toast').hidden) {
    wfeBack();
  } else {
    toast(null);
  }
  return true;
}

// 'page' and 'settings' name where a workflow that comes with the factory is shown.
function wfeFound(answer: unknown, { workspace, id }: { workspace: string; id: string }): WfeDraft | { description: string; problem: string } | 'failed' | 'page' | 'settings' {
  const usual = fieldOf(answer, 'default') === true;
  if (!usual && wffAnswer(answer, workspace, id) === 'failed') {
    return 'failed';
  }
  const [file, description, full, sha256, problem] = ['file', 'description', 'saved_text', 'saved_sha256', 'edit_problem'].map((name) => fieldOf(answer, name));
  if (sha256 === undefined && problem === undefined) {
    return usual ? 'settings' : 'page';
  }
  if (typeof file !== 'string' || typeof description !== 'string' || typeof full !== 'string' || typeof sha256 !== 'string' || !WFE_DIGEST.test(sha256)) {
    return 'failed';
  }
  if (typeof problem === 'string') {
    return { description, problem };
  }
  const mark = full.startsWith(WFE_BOM) ? WFE_BOM : '';
  const text = full.slice(mark.length);
  return problem !== null ? 'failed' : {
    workspace, id, file, description, mark, saved: text, sha256, text, edits: 0, checking: null, saving: false, conflict: false, uncertain: false, lost: '', note: null, fault: null,
  };
}

async function wfeRead(): Promise<void> {
  wff.reads += 1;
  const { reads, workspace, id } = wff;
  wfe.drafts.delete(wfeKey(wff));
  wfe.view = 'reading';
  wfeDraw();
  let answer: unknown = null;
  try {
    answer = await edAnswer(getJson(`api/workflow?${new URLSearchParams({ workspace, id }).toString()}`));
  } catch { // A fetch or JSON error, or no answer in time: the page says so and offers Retry.
  }
  if (reads !== wff.reads || !wfeOpened()) {
    return;
  }
  const found = answer === null ? 'failed' : wfeFound(answer, { workspace, id });
  if (found === 'settings') {
    openWorkflow(null, workspace, 'steps', true);
  } else if (found === 'page') {
    openWorkflowFile(workspace, id, 'steps');
  } else {
    if (typeof found === 'object' && 'saved' in found) {
      wfe.drafts.set(wfeKey(found), found);
      wfe.view = 'text';
    } else {
      wfe.view = found;
    }
    wfeDraw();
    wfeEnter();
  }
}

// The text takes the focus that is still on the first crumb.
function wfeEnter(): void {
  if (wfeDraft() !== undefined && document.activeElement === wffPage().querySelector('.crumbs .back')) {
    yamlEnter(wfe);
  }
}

function wfeTyped(): void {
  const { area } = wfe;
  const draft = wfeDraft();
  if (area === null || draft === undefined) {
    return;
  }
  if (draft.saving) {
    area.value = yamlLf(draft.text);
    return;
  }
  wfe.at = area.selectionEnd;
  // A text that was cut down to one line has no line endings left to follow, and one that was taken
  // back is the saved one again: both follow the saved text.
  const { value } = area;
  draft.text = yamlTyped(value === yamlLf(draft.saved) || !draft.text.includes('\n') ? draft.saved : draft.text, value);
  draft.edits += 1;
  draft.note = null;
  draft.fault = null;
  edArmIn(wfe, false, wfeFill);
  wfeFill();
}

function wfeCursor(): void {
  const { area } = wfe;
  const draft = wfeDraft();
  if (area === null || draft === undefined) {
    return;
  }
  const at = yamlHead(area.selectionStart, area.selectionEnd, area.selectionDirection);
  if (at !== wfe.at) {
    wfe.at = at;
    yamlMarks(wfe, draft.fault);
  }
}
document.addEventListener('selectionchange', wfeCursor);

function wfeToError(): void {
  const draft = wfeDraft();
  if (draft?.fault?.line == null) {
    return;
  }
  const { line, column } = draft.fault;
  // The server counts the byte order mark as a character of the first line.
  wfe.at = yamlOffset(yamlLf(draft.text), line, Math.max(1, (column ?? 1) - (line === 1 ? draft.mark.length : 0)));
  yamlMarks(wfe, draft.fault);
  yamlPoint(wfe);
  yamlEnter(wfe);
}

function wfeDiagnostic(answer: unknown): WorkflowFileDiagnostic | null {
  if (fieldOf(answer, 'valid') === true) {
    return null;
  }
  const diagnostic = fieldOf(answer, 'diagnostic');
  const place = (name: string): boolean => fieldOf(diagnostic, name) === null || typeof fieldOf(diagnostic, name) === 'number';
  if (fieldOf(answer, 'valid') !== false || typeof fieldOf(diagnostic, 'file') !== 'string' || typeof fieldOf(diagnostic, 'message') !== 'string' || !place('line') || !place('column')) {
    throw new Error('the answer is not a check');
  }
  return diagnostic as WorkflowFileDiagnostic;
}

// The bar has the focus while a request runs, because the button that sent it is off then.
const wfeParkFocus = (): void => wffPage().querySelector<HTMLElement>('.fm-bar')?.focus({ preventScroll: true });

// A reply for older text, a replaced draft or a page that was left says nothing about this draft.
async function wfeCheck(): Promise<void> {
  const draft = wfeDraft();
  if (draft === undefined || wfeBusy(draft)) {
    return;
  }
  const { edits, id } = draft;
  const checking = {};
  Object.assign(draft, { checking, note: null, fault: null } satisfies Partial<WfeDraft>);
  edArmIn(wfe, false, wfeFill);
  wfeParkFocus();
  wfeFill();
  let found: WorkflowFileDiagnostic | null = null;
  let failure: string | null = null;
  try {
    found = wfeDiagnostic(await edAnswer(post(`${wfePath(draft.workspace)}/validate`, { id, content: `${draft.mark}${draft.text}` })));
  } catch (error) {
    failure = errorMessage(error);
  }
  if (draft.checking !== checking) {
    return;
  }
  draft.checking = null;
  if (draft.edits === edits) {
    if (failure !== null) {
      draft.note = { level: 'err-text', text: `The draft could not be checked (${failure}).` };
    } else if (found === null) {
      draft.note = { level: 'we-ok', text: 'The draft passes its checks.' };
    } else {
      const at = found.line === null ? '' : `:${found.line}${found.column === null ? '' : `:${found.column}`}`;
      draft.note = { level: 'err-text', text: `${found.file}${at}: ${found.message}` };
      draft.fault = found.file === draft.file ? found : null;
    }
  }
  wfeFill();
}

// The draft takes the answer also when its page was left. Nothing sends it again by itself.
async function wfeSave(): Promise<void> {
  const draft = wfeDraft();
  if (draft === undefined || !wfeCanSave(draft)) {
    return;
  }
  const { id, text, sha256 } = draft;
  Object.assign(draft, { saving: true, note: null, fault: null } satisfies Partial<WfeDraft>);
  wfeParkFocus();
  wfeFill();
  let arrived = false;
  try {
    const answer = await edAnswer(post(wfePath(draft.workspace), { id, content: `${draft.mark}${text}`, sha256 }));
    arrived = true;
    const digest = fieldOf(answer, 'sha256');
    if (typeof digest !== 'string' || !WFE_DIGEST.test(digest)) {
      throw new Error('no digest in the answer');
    }
    Object.assign(draft, { saved: text, sha256: digest, note: { level: 'we-ok', text: `Saved ${draft.file}.` } } satisfies Partial<WfeDraft>);
    edOwnWrote(draft.workspace);
  } catch (error) {
    if (error instanceof ActionError && error.code === 'workflow_file_conflict') {
      draft.conflict = true;
      draft.lost = ED_CONFLICT;
    } else if (error instanceof ActionError) {
      draft.note = { level: 'err-text', text: `Not saved. ${error.message}` };
    } else {
      draft.uncertain = true;
      draft.lost = edUnconfirmed(arrived, error);
      edOwnWrote(draft.workspace);
    }
  }
  draft.saving = false;
  if (wfeDraft() === draft) {
    wfeFill();
  } else if (!wfeHeld(draft)) {
    // The next visit reads the saved file.
    wfe.drafts.delete(wfeKey(draft));
  }
}

function wfeReload(): void {
  const draft = wfeDraft();
  if (draft === undefined || draft.saving || !edDiscards(wfe, true, wfeFill)) {
    return;
  }
  edArmIn(wfe, false, wfeFill);
  void wfeRead();
}

function wfeBody(): HTMLElement[] {
  const { view } = wfe;
  const draft = wfeDraft();
  if (view === 'reading') {
    return [el('p', 'muted fs13', ED_READING)];
  }
  if (typeof view === 'object') {
    const card = el('div', 'card2');
    card.append(el('p', 'err-text fs13', 'This workflow cannot be edited here.'), el('p', 'fs13', view.problem));
    return [card];
  }
  if (draft === undefined) {
    return [wfRetryCard([el('p', 'err-text fs13', 'The workflow file could not be read.')], () => void wfeRead())];
  }
  const file = el('section', 'wy-file');
  file.setAttribute('aria-label', draft.file);
  file.append(el('h3', '', draft.file), yamlField(wfe, draft.file, wfeTyped, wfeCursor));
  return [file];
}

function wfeButton(className: string, name: string, text: string, run: () => void): HTMLButtonElement {
  const node = button(className, text, { wfe: name });
  node.addEventListener('click', run);
  return node;
}

// Its nodes stay while the text is shown, so that a reader hears each new status.
function wfeBar(): HTMLElement {
  const bar = el('div', 'composer fm-bar');
  bar.setAttribute('role', 'region');
  bar.setAttribute('tabindex', '-1');
  const acts = el('div', 'acts');
  const back = wfeButton('btn', 'back', 'Back', wfeBack);
  if (wfe.view !== 'text') {
    bar.setAttribute('aria-label', 'Leave the editor');
    acts.append(back);
    bar.append(acts);
    return bar;
  }
  bar.setAttribute('aria-label', 'Check and save');
  const status = (name: string): HTMLElement => {
    const line = el('p');
    line.id = `wfe-${name}`;
    line.setAttribute('role', 'status');
    return line;
  };
  const reload = wfeButton('btn', 'reload', FM_RELOAD, wfeReload);
  reload.setAttribute('title', FM_RELOAD_TITLE);
  const effect = el('p', 'muted', WFE_EFFECT);
  effect.style.setProperty('flex', '1 1 20rem');
  acts.append(wfeButton('btn', 'check', 'Check', () => void wfeCheck()), wfeButton('btn primary', 'save', 'Save', () => void wfeSave()), wfeButton('btn', 'line', '', wfeToError), reload, back, effect);
  bar.append(status('lost'), status('status'), acts);
  return bar;
}

// What had the focus keeps it when it is still there. Else the first crumb takes the focus that was on
// the page.
function wfeDraw(): void {
  const page = wffPage();
  const active = document.activeElement;
  const held = active !== null && page.contains(active) && hasDataset(active) ? active.dataset.wfe ?? '' : null;
  Object.assign(wfe, { area: null, layer: null, at: 0, drawn: null } satisfies Partial<YamlPlace>);
  page.setAttribute('aria-label', workflowFileName());
  const body = el('div', 'st-body wf-body');
  body.append(...wfeBody());
  const wrap = el('div', 'form2');
  wrap.append(body);
  page.replaceChildren(wffHead(typeof wfe.view === 'object' ? wfe.view.description : wfeDraft()?.description ?? '', []), wrap, wfeBar());
  wfeFill();
  if (held !== null) {
    const same = [...page.querySelectorAll<HTMLElement>('[data-wfe]')].find((node) => node.dataset.wfe === held && !node.hidden);
    (same ?? page.querySelector<HTMLElement>('.crumbs .back'))?.focus({ preventScroll: true });
  }
}

// Brings the mounted text and its bar up to date without a new textarea, which would lose the
// selection and the browser's undo.
function wfeFill(): void {
  const draft = wfeDraft();
  if (draft === undefined || wfe.area === null) {
    return;
  }
  yamlShow(wfe, draft.text, draft.saving, draft.fault === null ? null : 'wfe-status');
  yamlMarks(wfe, draft.fault);
  const say = (name: string, level: string, text: string): void => {
    const line = byId(`wfe-${name}`);
    line.className = `fm-status ${level}`;
    line.hidden = text === '';
    setText(line, text);
  };
  say('lost', draft.conflict ? 'err-text' : 'we-warn', edLost(draft) ? draft.lost : '');
  say('status', wfeBusy(draft) ? 'muted' : draft.note?.level ?? 'muted', draft.saving ? 'Saving…' : draft.checking !== null ? 'Checking the draft…' : draft.note?.text ?? '');
  const part = (name: string): HTMLButtonElement => wffPage().querySelector<HTMLButtonElement>(`button[data-wfe="${name}"]`)!;
  part('check').disabled = wfeBusy(draft);
  part('save').disabled = !wfeCanSave(draft);
  setText(part('save'), draft.saving ? 'Saving…' : 'Save');
  const line = draft.fault?.line ?? null;
  part('line').hidden = line === null;
  setText(part('line'), line === null ? '' : `Go to line ${line}`);
  part('reload').hidden = !edLost(draft);
  part('reload').classList.toggle('primary', draft.conflict || wfe.armed);
  setText(part('reload'), wfe.armed ? FM_DISCARD : FM_RELOAD);
}
